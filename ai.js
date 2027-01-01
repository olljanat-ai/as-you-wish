// What the AI is told, how its answer is applied, and what is checked before anyone runs it.
// To this server the answer is only data: it is stored and sent to a locked frame, never executed here.
// The AI gets the app, the wishes and what went wrong with made-up records. It never gets the records people have saved.
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { Refused, own, problems, same } from './rules.js';
import { mismatch } from './sources.js';
import { usesTailwind } from './tailwind.js';

export const PROMPT = readFileSync(new URL('prompt.md', import.meta.url), 'utf8');
const IDEAS = [['Approve', '“Everyone sends their travel plans, and managers approve them.”'], ['Book', '“We share three cars. Show who has which one, and when.”'], ['Keep track', '“A list of our customers’ problems, who works on each, and what is late.”']];
export const EMPTY = {
  model: { name: 'New app', lang: 'en', roles: [], kinds: {} }, js: '', checks: {},
  page: `<body class="grid min-h-dvh place-content-center gap-8 bg-back p-6 text-text">
<div class="mx-auto grid max-w-2xl gap-3 text-center"><h1 class="text-3xl font-bold tracking-tight text-balance sm:text-4xl">What should this app do?</h1><p class="text-lg text-pretty text-dim">Describe it in the box below: who uses it, what they do with it, and what must never happen. You can use the first version in a minute or two, and change it whenever you get a new idea.</p></div>
<ul class="mx-auto grid max-w-4xl gap-4 sm:grid-cols-3">${IDEAS.map(([title, text]) => `<li class="card"><h2 class="font-semibold">${title}</h2><p class="mt-1 text-sm text-dim">${text}</p></li>`).join('')}</ul>`,
};

const block = (tag, body) => `<${tag}>\n${body}\n</${tag}>`;
const show = app => [block('model', JSON.stringify(app.model)), block('page', app.page), block('js', app.js), block('checks', JSON.stringify(app.checks, null, 1))].join('\n');

let claude, model;
// Dollars for a million tokens: read, read and remembered, read from memory, written. Only an estimate: prices change, and AI_PRICE is how to keep up.
const PRICE = (process.env.AI_PRICE ?? '4,5,0.2,20').split(',').map(Number);
if (PRICE.length !== 4 || !PRICE.every(n => n >= 0)) throw new Error('AI_PRICE must be four numbers, such as 4,5,0.2,20');
const cost = u => Math.round([u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens].reduce((sum, n, i) => sum + (n ?? 0) * PRICE[i], 0)); // in millionths of a dollar

// `paid` is told what it cost, also when the answer is of no use. `mine` asks the Claude of the person instead of the one of the app.
export async function think({ app, previous, wishes, taken, request, problems, sources = {}, paid, mine }) {
  const text = [
    block('app', show(app)), previous && block('previous', show(previous)),
    wishes.length && block('wishes', wishes.map((w, i) => `${i + 1}. ${w}`).join('\n')), taken.length && block('taken', taken.join(', ')),
    Object.keys(sources).length && block('sources', Object.values(sources).map(s => `${s.name}: ${s.about}\n${JSON.stringify(s.fields)}${s.test?.length ? `\nTest records: ${s.test.slice(0, 5).map(r => r.data.slice(0, 1000)).join('\n')}` : ''}`).join('\n')),
    block('request', request), problems.length && block('problems', problems.map(p => `- ${p}`).join('\n')),
  ].filter(Boolean).join('\n\n');
  if (mine) return mine({ system: PROMPT, prompt: text });
  claude ??= new Anthropic({ maxRetries: 4 });
  // The newest Opus the key can use, so the same wishes get better code over time. Set ANTHROPIC_MODEL to pin one.
  model ??= process.env.ANTHROPIC_MODEL ?? (await claude.models.list()).data.find(m => m.id.startsWith('claude-opus-')).id;
  const reply = await claude.beta.messages.stream({
    model, max_tokens: 64000, output_config: { effort: 'medium' }, fallbacks: 'default', betas: ['server-side-fallback-2026-07-01'],
    system: [{ type: 'text', text: PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: text }],
  }).finalMessage();
  paid?.(cost(reply.usage));
  if (reply.stop_reason === 'refusal') throw new Refused('The AI declined this request.');
  if (reply.stop_reason !== 'end_turn') throw new Refused('The change was too large to make in one go. Ask for a smaller step.');
  return reply.content.filter(b => b.type === 'text').map(b => b.text).join('');
}

// The text in the first <tag>…</tag>. No regular expressions here: an odd answer must not be able to keep the server busy.
const inside = (s, tag) => {
  const at = s.indexOf(`<${tag}>`), start = at + tag.length + 2, end = at < 0 ? -1 : s.indexOf(`</${tag}>`, start);
  return end < 0 ? undefined : s.slice(start, end).replace(/^\n/, '').replace(/\n$/, '');
};

export function apply(app, answer) {
  const next = structuredClone(app), bad = [], [, ...edits] = answer.split('<edit part="');
  const part = Object.fromEntries(['note', 'model', 'page', 'js', 'checks', 'datasource'].map(tag => [tag, inside(answer, tag)]));
  for (const tag in part) if (part[tag] === undefined && answer.includes(`<${tag}>`)) bad.push(`<${tag}> has no end`);
  const json = tag => { try { return JSON.parse(part[tag]); } catch (e) { bad.push(`<${tag}> is not valid JSON: ${e.message}`); } };
  next.page = part.page ?? next.page;
  next.js = part.js ?? next.js;
  if (part.model) next.model = json('model') ?? next.model;
  if (part.checks) for (const [name, steps] of Object.entries(json('checks') ?? {})) if (steps === null) delete next.checks[name]; else next.checks[name] = steps;
  for (const edit of edits) {
    const where = ['js', 'page'].find(p => edit.startsWith(p + '">')), old = inside(edit, 'old'), now = inside(edit, 'new');
    if (!where || !old || now === undefined) { bad.push(`an <edit> is not written as described: ${edit.slice(0, 200)}`); continue; }
    const found = next[where].split(old).length - 1;
    if (found === 1) next[where] = next[where].replace(old, () => now);
    else bad.push(`an <edit> of ${where} was not made, because its <old> text occurs ${found} times instead of once: ${old.slice(0, 200)}`);
  }
  const changed = bad.length > 0 || !same(next, app);
  return { app: next, note: part.note?.trim(), bad, changed, need: !changed && part.datasource?.trim() };
}

const WORDS = { as: 2, click: 2, type: 3, see: 2, gone: 2 };
export const names = m => Object.entries(m.kinds).flatMap(([k, d]) => [[k, 'kind'], ...Object.entries(d.fields).map(([f, x]) => [`${k}.${f}`, x.type + (x.to ?? '')])]);

// `base` is the app this change builds on, `mine` every model its author has had, `theirs` the ones of other people not in `base`.
export const taken = (base, theirs) => { const ours = new Set(names(base.model).map(n => n[0])); return [...new Set(theirs.flatMap(m => names(m).map(n => n[0])))].filter(n => !ours.has(n)); };

export function review(app, base, mine, theirs, sources = {}) {
  const bad = problems(app.model);
  if (!bad.length) bad.push(...mismatch(app.model, sources));
  if (bad.length) return bad;
  // A name keeps one meaning in every version, past and future. That is why data never needs migrating, and any version can come back.
  const used = new Map([...mine, ...theirs].flatMap(names)), reserved = taken(base, theirs);
  for (const [n, type] of names(app.model)) {
    if (reserved.includes(n)) bad.push(`model: the name ${n} is taken, choose another`);
    else if (used.has(n) && used.get(n) !== type) bad.push(`model: ${n} has been ${used.get(n)} before and cannot become ${type}, choose another name`);
  }
  if (usesTailwind(base.page) && !usesTailwind(app.page)) bad.push('page: it must begin with <body class="…">, or its Tailwind classes do nothing');
  if (JSON.stringify(app).length > 5e5) bad.push('the app is too large');
  for (const [name, steps] of Object.entries(app.checks)) {
    if (!Array.isArray(steps) || !steps.every(s => Array.isArray(s) && own(WORDS, s[0]) === s.length && s.every(w => typeof w === 'string'))) bad.push(`check "${name}": every step must be one of ${Object.keys(WORDS).join(', ')} with its texts`);
    else if (!steps.every(s => s[0] !== 'as' || ['member', 'other', 'owner', ...app.model.roles].includes(s[1]))) bad.push(`check "${name}": "as" names someone who does not exist`);
    else if (!steps.some(s => s[0] === 'see')) bad.push(`check "${name}": needs at least one "see"`);
  }
  // Messages cannot be checked in a browser, so a wish for only those needs no check.
  const shown = m => ({ ...m, kinds: Object.fromEntries(Object.entries(m.kinds).map(([k, { notify, ...def }]) => [k, def])) });
  if (same(app.checks, base.checks) && !(app.js === base.js && same(shown(app.model), shown(base.model)))) bad.push('checks: add or change a check that proves this request works');
  return bad;
}
