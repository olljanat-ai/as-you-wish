// The part of the page people can trust: signing in, asking for changes and sharing them. Code written by the AI runs in a
// locked frame inside it. That code can only send messages, and everything it may ask for is in `serve` below.

const $ = id => document.getElementById(id);
const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.flat().filter(k => k || k === 0)); return e; };
const initials = name => name.split(/\s+/).filter(Boolean).map(w => [...w][0]).slice(0, 2).join('');
const avatar = (name, cls = '') => { const e = el('span', { className: `avatar ${cls}`, textContent: initials(name) }); e.setAttribute('aria-hidden', 'true'); return e; }; // the name is always next to it
const ROW = 'flex flex-wrap items-center gap-x-3 gap-y-2', KEY = 'btn btn-primary', LABEL = 'inline-flex flex-wrap items-center gap-1.5', CARD = 'card mb-3 grid gap-3 p-4';
const button = (text, act, key) => el('button', { type: 'button', textContent: text, className: key ? KEY : 'btn', onclick: () => attempt(act) });
const attempt = async act => { try { await act(); } catch (e) { $('panel').close(); notice = e.message; } await update(); };

let state, shown, trying, testing, stuck, sharing, notice, link, fetching, disturbed = 0, touched = 0;
const links = {};

async function call(fn, sent = {}) {
  let res, got;
  try { res = await fetch('/' + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sent) }); got = await res.json(); } catch { disturbed = Date.now(); throw new Error('There is no connection right now.'); }
  if (!res.ok) throw Object.assign(new Error(got.error), { status: res.status, sso: got.sso });
  return got;
}

// Code that never ends can freeze this page too. So while a version opens or is being tried out, it is noted down for as long as this page is alive.
// A page that finds an old note when it opens knows which version froze.
let opened = 0;
const beat = () => {
  const risky = testing ?? (Date.now() - opened < 3000 && (trying ?? shown)?.version);
  if (risky && !document.hidden) localStorage.running = `${Date.now()} ${risky}`; else delete localStorage.running;
};
const [at, last, onReal] = (localStorage.running ?? '').split(' ');
let froze = Date.now() - at > 2500 ? Number(last) : 0;

// ---- Frames

// The AI must not see people's records. What comes out of a version that runs on them could carry them along, however its code is written.
// So all of it goes through here, and what is left is one of these phrases and the number of a line in the script.
const PHRASES = ['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'the script did not start', 'this has no label or aria-label', 'the page is wider than the screen', 'this text is hard to read', 'this is too small to touch', 'nothing shows that this has the focus', 'this dialog cannot be closed', 'not possible here', 'only work right after a click'];
const safe = text => (PHRASES.find(p => String(text).includes(p)) ?? 'an error') + (/ in line \d{1,4} of the script/.exec(text)?.[0] ?? '');

// mode: 'use' by a person, 'idle' to see what it does by itself, 'driven' by a check. `made`: it only gets made-up records.
function mount(box, version, { me, people, on, mode = 'use', made, wide }) {
  const trial = made && mode !== 'use', frame = el('iframe', { title: state.name, src: `/app/${version}${trial ? (wide ? '?dark' : '?light') : ''}` });
  frame.setAttribute('sandbox', 'allow-scripts allow-forms');
  frame.classList.toggle('wide', !!wide);
  const { port1: port, port2 } = new MessageChannel();
  const it = { version, frame, brand: state.brand, roles: String(me.roles), dirty: false, tick: 0, send: m => port.postMessage(m), close: () => { port.close(); frame.remove(); },
    run: steps => new Promise(done => { it.done = done; port.postMessage({ steps }); setTimeout(done, 60000, 'it did not finish within a minute'); }) };
  // Nothing happens to people's data unless a person is doing something in the app, however its code is written. Browsers let a click count
  // for 5 seconds and for the whole page, so one on the buttons around the app must not help a version that has just opened.
  const acting = () => {
    const person = navigator.userActivation.isActive && (document.activeElement === frame || Date.now() - touched > 5000);
    if (mode !== 'driven' && (mode === 'idle' || !person)) throw Object.assign(new Error('saving, removing, downloading and opening links only work right after a click or a key press'), { fault: true });
  };
  const serve = {
    list: async (kind, ask) => { const { tick, ...got } = await call('list', { kind, ask, on }); it.tick = tick; return got; },
    save: async (kind, record) => { acting(); const saved = await call('save', { kind, record, on }); it.dirty = false; return saved; },
    remove: async (kind, id) => { acting(); await call('remove', { kind, id, on }); },
    download: async (name, text) => {
      acting();
      if (mode !== 'use') return;
      name = /\.(csv|txt|json|md|ics|vcf)$/i.test(name) ? String(name) : name + '.txt';
      const href = URL.createObjectURL(new Blob([/csv$/i.test(name) ? '\ufeff' : '', String(text)])); // Excel needs the mark to read ä and €
      el('a', { href, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(href), 10000);
    },
    // A link could carry data away, so the person sees all of it first and opens it from here.
    open: async href => {
      acting();
      const url = new URL(href);
      if (mode === 'use' && ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) { link = url.href; news(); }
    },
    dirty: () => { it.dirty = true; },
    error: text => { if (it === shown || it.as) it.error = made ? String(text).slice(0, 500) : safe(text); },
    done: problem => it.done?.(problem && (made ? String(problem) : safe(problem))),
  };
  port.onmessage = async ({ data: { n, fn, args = [] } }) => {
    if (!Object.hasOwn(serve, fn)) return;
    try { const value = await serve[fn](...args); if (n) port.postMessage({ n, value }); } catch (e) { if (it === trying && it.as && e.message.startsWith('This copy is gone')) return void attempt(testData); if (n) port.postMessage({ n, error: e.message, fault: e.fault }); }
  };
  frame.addEventListener('load', () => frame.contentWindow.postMessage({ me, people }, '*', [port2]), { once: true });
  box.append(frame);
  return it;
}

function swap() {
  const old = shown;
  shown = mount($('stage'), state.version, state);
  if (froze === state.version) froze = 0;
  opened = Date.now();
  beat();
  if (old) shown.frame.addEventListener('load', old.close, { once: true });
}

// Tries a version the way people will use it: opens it as everyone it knows on made-up records, and runs every check from the beginning.
// The AI gets to know what went wrong there. Only if nothing did, it is opened on a copy of today's records. What goes wrong then is `real`, and not for the AI.
// The browser that does this belongs to the person who would suffer if it was done badly.
// A few at a time, so that people wait less. Each has its own copy of the records.
async function check(version) {
  const bad = [], box = $('preview');
  const visit = async (label, steps, who) => {
    const it = mount(box, version, who), from = Date.now(), problem = await it.run(steps);
    it.close();
    if (problem && disturbed >= from) throw new Error('Trying it out was interrupted. Try again.'); // not the app's fault
    if (problem) bad.push(`${label}: ${problem}`);
    return !problem;
  };
  testing = version;
  beat();
  box.hidden = false;
  try {
    const made = await call('copy', { version, filled: true });
    const todo = made.people.filter(p => !p.gone && p.id !== 'other').flatMap(me => [false, true].map(wide => () => visit(`With made-up records, as ${me.id}${wide ? ', on a wide screen in dark mode' : ''}`, [], { me, people: made.people, on: { id: made.id, as: me.id }, mode: 'idle', made: true, wide })));
    for (const [name, steps] of Object.entries(made.checks)) todo.push(async () => {
      const { id, people } = await call('copy', { version });
      let as = 'member', part = [];
      for (const step of [...steps, ['as']]) {
        if (step[0] !== 'as') { part.push(step); continue; }
        if (part.length && !await visit(`Check "${name}", as ${as}`, part, { me: people.find(p => p.id === as), people, on: { id, as }, mode: 'driven', made: true })) break;
        [as, part] = [step[1], []];
      }
    });
    await Promise.all(Array.from({ length: 4 }, async () => { try { while (todo.length) await todo.shift()(); } catch (e) { todo.length = 0; throw e; } }));
    if (bad.length) return { bad };
    testing = `${version} real`;
    beat();
    await visit('With real records', [], { ...state, on: { id: (await call('copy', { version, real: true })).id }, mode: 'idle' });
    return { bad, real: bad.length > 0 };
  } finally { testing = null; box.hidden = true; beat(); }
}

// `back`: everyone had it before. Its rules hold again from now on, but what was saved in between may lack something it counts on. The owner may
// still want it, because the version everyone has now can be worse.
async function share(version, back) {
  if (testing) throw new Error('Another version is being tried out right now. Try again in a moment.');
  $('panel').close();
  sharing = true;
  say(back ? 'Trying it with what has been saved since.' : 'Trying it once more before everyone gets it.');
  try {
    const { bad } = await check(version);
    if (bad.length && !(back && confirm(`This version does not work with everything that may have been saved since. ${bad[0]}\n\nGo back to it anyway?`))) throw new Error(`Not shared, because it did not pass: ${bad[0]}`);
    await call('share', { version });
    leave();
    notice = 'Everyone has this version now. You can go back under Manage.';
  } finally { sharing = false; }
}
const leave = () => { trying?.close(); trying = null; $('stage').classList.remove('copy'); $('as').hidden = true; $('mode').ariaPressed = 'false'; };
// The same data and people that new versions are tried with, so this is what the AI hears about. Real records are not in it.
async function testData(as = trying?.as ?? 'member', version = trying?.wish ? trying.version : state.version, wish = trying?.wish) {
  const { id, people } = await call('copy', { version, filled: true }), here = people.filter(p => !p.gone), me = here.find(p => p.id === as) ?? here[0];
  leave();
  trying = Object.assign(mount($('stage'), version, { me, people, on: { id, as: me.id }, made: true }), { as: me.id, wish });
  opened = Date.now();
  beat();
  $('as').replaceChildren(...here.map(p => el('option', { value: p.id, textContent: `as ${p.id}`, selected: p === me })));
  $('as').hidden = false; $('mode').ariaPressed = 'true';
  $('stage').classList.add('copy');
}
async function tryOut({ version, name }) {
  leave();
  const { id } = await call('copy', { version, real: true });
  trying = Object.assign(mount($('stage'), version, { ...state, on: { id } }), { name });
  opened = Date.now();
  beat();
  $('stage').classList.add('copy');
  $('panel').close();
}

// ---- What is going on, in one line

function say(text = '', ...actions) {
  $('timer').textContent = '';
  $('busy').hidden = true;
  const key = text + actions.map(a => a && a.textContent);
  if (say.key === key) return; // leave it alone, so that it is read out once and keeps the focus. So buttons must look up what they act on when clicked.
  say.key = key;
  $('said').textContent = text;
  $('actions').replaceChildren(...actions.filter(Boolean));
}

// Puts words into the request box instead of sending them: only the person knows what they were doing, and they see what the AI will get.
const suggest = text => { $('request').value = text; $('request').focus(); };

function news() {
  const { job, result, owner, personal, version, queued } = state, named = x => { const wish = x.request.split('\n').at(-1); return `“${wish.length > 70 ? wish.slice(0, 70) + '…' : wish}”`; };
  const only = (owner ? 'Only you have this version so far.' : 'Only you have this version until the owner shares it.') + (state.held.length ? ` It shows nothing from ${state.held.join(' and ')} until then.` : '');
  const own = personal ? [button('Undo', () => call('undo')), owner && button('Share…', () => $('panel').showModal(), true)] : [];
  if (sharing) return;
  if (notice) return say(notice, button('OK', () => { notice = null; }));
  if (link) return say(`The app wants to open ${link}`, el('a', { className: KEY, href: link, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open', onclick: () => setTimeout(() => { link = null; news(); }) }), button('Do not open', () => { link = null; }));
  if (trying?.name) return say(`This is ${trying.name}'s version on a copy of the data. Nothing you do here is kept.`, button('Share with everyone', () => share(trying.version), true), button('Close', leave));
  if (trying?.error) return say(`This went wrong: ${trying.error}`, button('Ask for a fix', () => { suggest(`This went wrong in the app with test data, as ${trying.as}: ${trying.error}\nIt happened when I `); trying.error = null; }), button('OK', () => { trying.error = null; }));
  if (trying?.wish) return say(`This is the wish of ${trying.wish}, with test data. Nothing you do here is kept.`, button('Close', leave));
  if (trying && trying.version !== version) return say('A new version is ready.', button('Show it', () => testData(), true));
  if (!trying && !shown) return say('The app seems to have frozen here last time.', button('Open it anyway', swap), button('Ask for a fix', () => suggest('The app froze the browser when I ')), ...own);
  if (!trying && shown.version !== version) return say('A new version is ready.', button('Show it', swap, true));
  if (!trying && shown.error) return say('Something went wrong in the app.', button('Ask for a fix', () => { suggest(`This went wrong in the app: ${shown.error}\nIt happened when I `); shown.error = null; }), button('OK', () => { shown.error = null; }));
  if (result) {
    const ok = button('OK', () => call('ok', { id: state.result.id })), again = button('Try again', () => call('again', { id: state.result.id }), true);
    if (result.state === 'done') return say(personal ? `${result.note} ${only}` : result.note, ok, ...own);
    if (result.state === 'answered') return say(result.note, ok);
    if (result.state === 'source') return say(`${named(result)} is with the owners now. ${result.note}`, ok);
    if (result.state === 'declined') return say(`The owner did not take ${named(result)}. You are back on the version everyone has.`, ok);
    return say((result.update ? 'Your version could not be brought up to date with what everyone has, so you still have the old one. ' : `${named(result)} was not done, and nothing has changed. `) + result.note, again, ok);
  }
  if (job && stuck?.draft === job.draft) return say(`${named(job)} works with made-up records, but not with yours. The AI never sees yours. May it be told only this? “${stuck.problem}”`,
    button('Tell the AI', () => call('checked', { ...stuck, failures: [stuck.problem] }), true), button('Drop it', () => call('checked', { ...stuck, failures: [], stop: true })));
  if (job?.state === 'building' && state.own?.on && !state.own.here) return say(`${named(job)} waits for the AI on your computer, which is not connected. Start my-ai.mjs there.`, button('Use the one of the app', () => call('own', { on: false })));
  if (job?.state === 'building') {
    say((job.update ? 'Bringing your version up to date with what everyone has.' : `${job.again ? 'Fixing a problem found while trying out' : 'Working on'} ${named(job)}. You can keep using the app.`) + (queued ? ` ${queued} more after this.` : ''));
    $('busy').hidden = false;
    return void ($('timer').textContent = `${Math.round((Date.now() - job.from) / 1000)} s`);
  }
  if (job) { say(`Trying out ${job.update ? 'your updated version' : named(job)} before you get it.`); return void ($('busy').hidden = false); }
  if (state.broke && queued) return say(`${queued === 1 ? 'Your wish waits' : `Your ${queued} wishes wait`}, because ${state.broke === 'app' ? 'this app has' : 'you have'} used up what wishes may cost this month. ${owner ? 'You can raise the limit under Manage.' : 'An owner can raise the limit.'} Everything else works as before.`, ...own);
  if (trying) return say('This is test data, the same the AI works with. Nothing you do here is kept.');
  if (personal) return say(only, ...own);
  say();
}

// ---- You, and for owners everything else

function panel() {
  const o = state.owner, key = JSON.stringify([o, links, state.me, state.own, state.mine, state.others, state.mail]), others = o && o.waiting.filter(w => w.user !== state.me.id).length + o.wanted.length;
  const label = [!o ? state.me.name : 'Manage', others, state.others.length];
  if (String(panel.label) !== String(label)) $('manage').replaceChildren(avatar(state.me.name, 'size-7 text-xs'), el('span', { className: 'truncate', textContent: label[0] }), others ? el('span', { className: 'badge badge-key', textContent: `${others} waiting` }) : !o && state.others.length ? el('span', { className: 'badge badge-key', textContent: `${state.others.length} ${state.others.length === 1 ? 'wish' : 'wishes'} to support` }) : '');
  panel.label = label;
  if (panel.key === key || document.activeElement?.matches('dialog textarea, dialog input:not([type=checkbox]), dialog details input')) return;
  panel.key = key;
  $('title').textContent = o ? 'Manage' : state.me.name;
  const mine = state.own && el('section', { className: `${CARD} mt-3` }, el('h3', { textContent: 'Your own AI subscription' }),
    el('p', { textContent: state.own.on ? (state.own.here ? 'Your wishes go to the AI tool on your computer. It is connected.' : 'Your wishes wait for the AI tool on your computer. It is not connected now.') : 'If you pay for Claude, ChatGPT, GitHub Copilot or another AI yourself, your wishes can go to its tool on your own computer instead. This app never sees your sign-in.' }),
    links.own && [el('label', { className: 'label' }, 'Your tool', el('select', { className: 'field', onchange: e => { const { value } = e.target; e.target.blur(); links.tool = value; panel.key = null; panel(); } },
        ...Object.entries({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', copilot: 'GitHub Copilot CLI' }).map(([value, textContent]) => el('option', { value, textContent, selected: links.tool === value })))),
      el('p', {}, 'Install it with Node and sign in there once. Save ', el('a', { href: '/my-ai.mjs', download: 'my-ai.mjs', className: 'underline', textContent: 'my-ai.mjs' }), ', and keep this running where you saved it:'), el('code', { className: 'block rounded-lg bg-soft px-3 py-2 wrap-anywhere', textContent: `node my-ai.mjs ${location.origin} ${links.tool ?? 'claude'}` }),
      el('label', { className: 'label' }, 'It asks for this key, which is shown only now. Keep it to yourself.', el('input', { readOnly: true, className: 'field', value: links.own, onfocus: e => e.target.select() }))],
    el('div', { className: ROW }, button(state.own.on ? 'Get a new key' : 'Use my own subscription', async () => { links.own = (await call('own', { on: true })).key; }, !state.own.on), state.own.on && button('Use the AI of the app again', async () => { await call('own', { on: false }); delete links.own; })));
  const support = n => `${n} ${n === 1 ? 'other supports' : 'others support'} this`;
  const wishes = [...(state.others.length ? [el('h2', { textContent: 'What others wish for' })] : []), ...state.others.map(w => el('article', { className: CARD }, el('h3', { textContent: `${w.name} wishes` }), el('blockquote', { textContent: w.request }),
      el('div', { className: ROW }, button(w.mine ? 'Do not support it any more' : 'Support', () => call('support', { version: w.version, on: !w.mine }), !w.mine), w.ready && button('Try it with test data', async () => { await testData('member', w.version, w.name); $('panel').close(); }), el('span', { className: 'text-dim', textContent: `Supporters: ${w.supporters}` })))),
    ...(state.mine.length ? [el('h2', { textContent: 'Your wishes' })] : []), ...state.mine.map(w => el('article', { className: CARD }, el('blockquote', { textContent: w.request }),
      el('label', { className: LABEL }, el('input', { type: 'checkbox', className: 'size-4 accent-key', checked: w.shown, onchange: e => attempt(() => call('show', { version: w.version, shown: e.target.checked })).then(() => { panel.key = null; }) }), 'Everyone here may read this wish, support it and try it with test data'), w.part && el('p', { className: 'text-dim', textContent: `They see only this part of it, and cannot try it: ${w.part}` }), w.supporters > 0 && el('p', { className: 'text-dim', textContent: support(w.supporters) })))];
  const post = state.mail && el('form', { className: `${CARD} mt-3`, onsubmit: e => { e.preventDefault(); const address = e.target.elements.address.value; document.activeElement.blur(); attempt(() => call('mail', { address })); } }, el('h3', { textContent: 'Messages by email' }),
    state.mail.fixed ? el('p', { textContent: state.mail.address ? `They go to ${state.mail.address}.` : 'Your company account has no email address, so you get none.' }) : el('div', { className: ROW }, el('input', { className: 'field w-auto flex-1 basis-40', type: 'email', name: 'address', maxLength: 200, value: state.mail.address ?? '', ariaLabel: 'Your email address', placeholder: 'Your email address' }), el('button', { className: 'btn', textContent: 'Save' })),
    el('label', { className: LABEL }, el('input', { type: 'checkbox', className: 'size-4 accent-key', checked: state.mail.on, onchange: e => attempt(() => call('mail', { on: e.target.checked })).then(() => { panel.key = null; }) }), 'Send me messages from this app'));
  const you = [el('p', { className: 'mb-3',  textContent: `You are signed in as ${state.me.name}.` }), ...(post ? [post] : []), ...(mine ? [mine] : []), button('Sign out', () => confirm(`Sign out on all your devices?${state.sso ? '' : ' To come back you need a new link from an owner.'}`) && call('leave'))];
  if (!o) return $('content').replaceChildren(...wishes, el('h2', { textContent: 'You' }), ...you);

  const lines = (list, cls, sign) => list.map(t => el('li', { className: cls, textContent: `${sign} ${t}` }));
  const more = (title, list) => list.length > 0 && el('details', {}, el('summary', { textContent: title }), el('ul', {}, list));
  const changes = (w, pick) => [...lines(w.added.filter(pick), 'text-good', 'New:'), ...lines(w.removed.filter(pick), 'text-bad', 'No longer:')], isCheck = t => t.startsWith('Checked: ');
  const waiting = w => {
    const access = changes(w, t => !isCheck(t));
    return el('article', { className: CARD }, el('h3', { textContent: w.user === state.me.id ? 'You asked' : `${w.name} asked` }), w.supporters > 0 && el('p', {}, el('span', { className: 'badge badge-key', textContent: support(w.supporters) })), w.requests.map(r => el('blockquote', { textContent: r })),
      more('Problems their browser reported to the AI', w.reports.map(r => el('li', { textContent: r }))),
      el('p', { className: 'text-dim', textContent: `The AI says: ${w.note}${w.cost ? ` It cost ${dollars(w.cost)}.` : ''}` }),
      w.ready ? [el('h4', { textContent: 'What changes in what is kept and who may do what' }), access.length ? el('ul', {}, access) : el('p', { textContent: 'Nothing.' }),
        w.early.length > 0 && el('p', { textContent: `Something is stored under these new names already, and it may have been put there under other rules: ${w.early.join(', ')}. Try it on a copy to see it.` }),
        more('What changes in what is checked', changes(w, isCheck)), w.own && el('p', { className: 'text-warn', textContent: `This was made by an AI on ${w.user === state.me.id ? 'your' : 'their'} own computer. The app cannot see whether anyone has changed its answer.` })]
        : el('p', { textContent: `The version everyone has is newer. This is brought up to date when ${w.name} has the app open.` }),
      el('div', { className: ROW }, w.ready && [button('Try it on a copy', () => tryOut(w)), button('Share with everyone', () => share(w.version), true)], button('Decline', () => call('decline', { user: w.user }))));
  };
  const person = p => el('article', { className: CARD, ariaLabel: p.name }, el('div', { className: ROW }, avatar(p.name),
    el('input', { className: 'field w-auto flex-1 basis-40', value: p.name, maxLength: 60, ariaLabel: `Name of ${p.name}`, onchange: e => attempt(() => call('rename', { user: p.id, name: e.target.value })) }),
    o.roles.map(r => el('label', { className: LABEL }, el('input', { type: 'checkbox', className: 'size-4 accent-key', disabled: !!o.groups?.[r]?.length, checked: p.roles.includes(r),
      onchange: e => attempt(() => call('roles', { user: p.id, roles: e.target.checked ? [...p.roles, r] : p.roles.filter(x => x !== r) })).then(() => { panel.key = null; }) }), r))),
    el('label', { className: LABEL }, el('input', { type: 'checkbox', className: 'size-4 accent-key', checked: p.own, onchange: e => attempt(() => call('allowOwn', { user: p.id, allowed: e.target.checked })).then(() => { panel.key = null; }) }), 'may use their own AI subscription. They can then read all wishes, and could change what the AI answers'),
    el('div', { className: ROW }, !state.sso && button('New sign-in link', async () => { links[p.id] = `${location.origin}/#join=${(await call('link', { user: p.id })).link}`; }),
      p.id !== state.me.id && [button('Sign out', () => call('signout', { user: p.id })), button('Remove', () => confirm(`Remove ${p.name}? What they have added stays.`) && call('dismiss', { user: p.id }))]),
    links[p.id] && el('label', { className: LABEL }, 'It works once, within a week. Send it only to them.', el('input', { readOnly: true, className: 'field', value: links[p.id], ariaLabel: `Sign-in link for ${p.name}`, onfocus: e => e.target.select() })));
  const invite = el('form', { className: ROW, onsubmit: e => { e.preventDefault(); const name = e.target.elements.who.value; e.target.reset(); document.activeElement.blur();
    attempt(async () => { const { link, user } = await call('invite', { name }); links[user] = `${location.origin}/#join=${link}`; }); } },
    el('input', { className: 'field w-auto flex-1 basis-40', name: 'who', required: true, maxLength: 60, placeholder: 'Name', ariaLabel: 'Name of the person to invite' }), el('button', { className: KEY, textContent: 'Invite' }));
  const groups = o.groups && el('form', { className: CARD, onsubmit: e => { e.preventDefault(); const sent = Object.fromEntries([...e.target.querySelectorAll('textarea')].map(t => [t.name, t.value.split('\n')])); document.activeElement.blur(); attempt(() => call('groups', { groups: sent })); } },
    el('h3', { textContent: 'Roles from company groups' }), el('p', { className: 'text-dim', textContent: 'Whoever is in one of these groups has the role, and nobody else. It is looked at again at each sign-in. Write the groups as the company sends them, one on each line.' }),
    o.roles.map(r => el('label', { className: 'label' }, r, el('textarea', { className: 'field', name: r, rows: 1, value: (o.groups[r] ?? []).join('\n') }))), el('div', {}, el('button', { className: 'btn', textContent: 'Set groups' })));
  const past = (h, i) => el('li', { className: `${ROW} py-3` }, el('div', { className: 'flex-1 basis-60 wrap-anywhere' }, el('p', { className: 'font-medium', textContent: h.requests.join(' / ') || (h.by ? 'Went back to an earlier version' : 'The empty app') }), el('p', { className: 'text-xs text-dim', textContent: `${new Date(h.at).toLocaleString()}${h.by ? `, ${h.by}` : ''}` })),
    i > 0 ? button('Go back to this', () => share(h.version, true)) : el('span', { className: 'badge badge-good', textContent: 'Now' }));
  const wanted = w => el('article', { className: CARD }, el('h3', { textContent: `${w.name} asked` }), el('blockquote', { textContent: w.request }), el('p', { className: 'whitespace-pre-line', textContent: `The AI says it needs: ${w.need}` }),
    el('div', { className: ROW }, button('It is connected, build it', () => call('connected', { version: w.version }), true), button('Do not connect', () => call('refuse', { version: w.version }))));
  const reader = r => el('article', { className: CARD }, el('h3', { textContent: r.name }), el('ul', {}, Object.entries(r.may).map(([kind, fields]) => el('li', { textContent: `${location.origin}/read/${kind}.json (or .csv): ${fields.join(', ')}` }))),
    links[r.id] && el('label', { className: 'label' }, 'Send it as “Authorization: Bearer <key>”. It is shown only now.', el('input', { readOnly: true, className: 'field', value: links[r.id], ariaLabel: `Key of ${r.name}`, onfocus: e => e.target.select() })),
    el('div', { className: ROW }, el('span', { className: 'text-dim', textContent: r.used ? `Last used ${new Date(r.used).toLocaleString()}` : 'Not used yet' }), button('Remove', () => confirm(`Remove the key of ${r.name}? It stops working at once.`) && call('removeReader', { id: r.id }))));
  const addReader = el('form', { className: CARD, onsubmit: e => { e.preventDefault(); const f = e.target, may = {}, name = f.elements.system.value; for (const x of f.querySelectorAll(':checked')) (may[x.name] ??= []).push(x.value); document.activeElement.blur();
    attempt(async () => { const { user, key } = await call('addReader', { name, may }); links[user] = key; }); } },
    el('label', { className: 'label' }, 'Which system is it for?', el('input', { className: 'field', name: 'system', required: true, maxLength: 60 })),
    Object.entries(o.kinds).map(([kind, fields]) => el('fieldset', { className: ROW }, el('legend', { className: 'text-sm font-medium', textContent: kind }), fields.map(f => el('label', { className: LABEL }, el('input', { type: 'checkbox', className: 'size-4 accent-key', name: kind, value: f }), { by: 'who added it', at: 'when it was added' }[f] ?? f)))),
    el('div', {}, el('button', { className: 'btn', textContent: 'Make a key' })));
  const logoOf = async file => { const bytes = new Uint8Array(await file.arrayBuffer()); let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
  const look = el('form', { className: CARD, onsubmit: e => { e.preventDefault(); const { called, color, logo } = e.target.elements; document.activeElement.blur();
    attempt(async () => { await call('brand', { name: called.value, color: color.touched || o.look.color ? color.value : undefined, logo: logo.files[0] && await logoOf(logo.files[0]) }); }); } },
    el('div', { className: 'grid gap-3 sm:grid-cols-2' }, el('label', { className: 'label' }, 'Name', el('input', { className: 'field', name: 'called', maxLength: 60, value: o.look.name, placeholder: state.name })),
      el('label', { className: 'label' }, 'Colour', el('input', { className: 'field h-11 p-1', name: 'color', type: 'color', value: o.look.color ?? '#4338ca', onchange: e => { e.target.touched = true; } }))),
    el('label', { className: 'label' }, 'Logo (PNG, JPEG or WebP, up to 300 KB)', el('input', { className: 'field', name: 'logo', type: 'file', accept: 'image/png,image/jpeg,image/webp' })),
    el('p', { className: 'text-dim', textContent: 'A colour that would be hard to read is made darker or lighter until it is not.' }),
    el('div', { className: ROW }, el('button', { className: 'btn', textContent: 'Use this look' }), button('Back to the usual look', () => call('brand', { name: '', color: null, logo: null }))));
  const dollars = n => `about ${(n / 1e6).toLocaleString('en', { style: 'currency', currency: 'USD' })}`;
  const limit = (name, label) => el('label', { className: 'label' }, label, el('input', { className: 'field', name, type: 'number', min: 0, step: 'any', placeholder: 'No limit', value: o.limits[name] ?? '' }));
  const limits = el('form', { className: CARD, onsubmit: e => { e.preventDefault(); const { app, person } = e.target.elements, n = x => x.value === '' ? null : Number(x.value); document.activeElement.blur(); attempt(() => call('limits', { app: n(app), person: n(person) })); } },
    el('p', { textContent: `This month wishes have cost ${dollars(o.spent.all)}.` }), o.spent.people.length > 1 && el('ul', {}, o.spent.people.map(p => el('li', { textContent: `${p.name}: ${dollars(p.cost)}` }))),
    el('div', { className: 'grid gap-3 sm:grid-cols-2' }, limit('app', 'Most for the whole app in a month, in dollars'), limit('person', 'Most for each person in a month, in dollars')), el('div', {}, el('button', { className: 'btn', textContent: 'Set limits' })));
  const source = s => el('li', {}, `${s.name}: ${s.about}. `, s.error ? el('strong', { textContent: `Could not be read: ${s.error}. ` }) : '', s.at ? `${s.rows} records, read ${new Date(s.at).toLocaleString()}` : 'Not read yet', s.testError ? el('strong', { textContent: `. Its test data is not used: ${s.testError}` }) : s.test ? `. The AI works with ${s.test} test records.` : '. The AI works with made-up records.');
  const from = o.git && el('p', { className: o.git.error ? '' : 'text-dim', textContent: o.git.error ? `The latest version is not in Git yet: ${o.git.error}` : o.git.version ? `Version ${o.git.version} is in Git.` : 'Git gets the app when a version is shared.' });
  const unsent = o.mail?.error ? `Emails cannot be sent: ${o.mail.error}` : o.messages && !o.mail ? 'This app should send messages by email, but no mail server is set up (SMTP_URL).' : '';
  $('content').replaceChildren(...(unsent ? [el('p', { className: 'mt-4 text-warn', textContent: unsent })] : []), el('h2', { textContent: 'Waiting for you' }), ...(o.waiting.length ? o.waiting.map(waiting) : [el('p', { className: 'text-dim', textContent: 'Nothing. When someone asks for a change, it appears here.' })]),
    ...wishes, el('h2', { textContent: 'Data from other systems' }), ...o.wanted.map(wanted), ...(o.wanted.length ? [el('p', { className: 'text-dim', textContent: 'To connect one, add a file to sources/ in the repository of this app and deploy the container again.' })] : []),
    o.sources.length ? el('ul', {}, o.sources.map(source)) : el('p', { className: 'text-dim', textContent: 'Nothing is connected.' }),
    el('h2', { textContent: 'What other systems may read' }), ...o.readers.map(reader), Object.keys(o.kinds).length ? el('details', {}, el('summary', { textContent: 'Give a system read access' }), addReader) : el('p', { className: 'text-dim', textContent: 'The app keeps nothing yet.' }),
    el('h2', { textContent: 'People' }), ...o.people.map(person), ...(state.sso ? [el('p', { className: 'text-dim', textContent: 'People appear here when they have signed in with their company account.' }), groups] : [invite]),
    ...o.removed.map(p => el('div', { className: ROW }, el('span', { textContent: `${p.name} was removed.` }), button('Let back in', () => call('readmit', { user: p.id })))),
    el('h2', { textContent: 'What wishes cost' }), limits,
    el('h2', { textContent: 'Name, colour and logo' }), look,
    el('h2', { textContent: 'What everyone has had' }), ...(from ? [from] : []), el('ol', { className: 'card divide-y divide-line px-4 py-0' }, o.history.map(past)), el('h2', { textContent: 'You' }), ...you);
}

// ---- Keeping up

// The server says when something has changed. While that connection is missing or blocked, this page asks every 1.5 seconds instead.
let line, heard = 0, tried = 0, asked = 0, stale = true;
function connect() {
  line?.close();
  tried = Date.now();
  line = new EventSource('/events');
  line.addEventListener('beat', () => { heard = Date.now(); });
  line.addEventListener('tick', e => { heard = Date.now(); if (state) { state.tick = Number(e.data); refresh(); } });
  // Many pages hear the same at once, so they do not all ask at once.
  line.addEventListener('state', () => { heard = Date.now(); setTimeout(update, Math.random() * 300); });
  line.onerror = () => { heard = 0; };
}
function keepUp() {
  if (document.hidden || !timer) return;
  const live = Date.now() - heard < 60000;
  if (!live && Date.now() - tried > 15000) connect();
  if (stale || !live || Date.now() - asked > 60000) update(); else refresh();
}

async function update() {
  stale = true;
  if (fetching || document.hidden) return;
  fetching = true; stale = false; asked = Date.now();
  try { state = await call('state'); if (state.job) state.job.from = Date.now() - state.job.seconds * 1000; } catch (e) { stale = true; if (e.status === 401) return signIn(e.sso); if (state) say(e.message); return; } finally { fetching = false; }
  await refresh();
}

// Shows what is known, without asking the server.
async function refresh() {
  if (!state || document.hidden) return;
  document.title = $('name').textContent = state.name;
  if (refresh.brand !== state.brand) {
    refresh.brand = state.brand;
    $('brand').href = `/brand.css?${state.brand}`;
  }
  const mark = state.logo ? `/logo?${state.brand}` : [...state.name.trim()][0] ?? '';
  if (refresh.mark !== mark) {
    refresh.mark = mark;
    $('logo').replaceChildren(state.logo ? el('img', { src: mark, alt: '', className: 'size-full object-contain' }) : mark);
    for (const c of ['bg-key', 'rounded-lg']) $('logo').classList.toggle(c, !state.logo);
  }
  $('own').hidden = !state.personal;
  $('bar').hidden = $('foot').hidden = false;
  if (!trying) {
    const old = !shown || shown.version !== state.version || shown.roles !== String(state.me.roles) || shown.brand !== state.brand;
    if (old && froze !== state.version && !(shown && (shown.dirty || document.activeElement === shown.frame))) swap();
    else if (shown?.tick && shown.tick !== state.tick) { shown.tick = state.tick; shown.send({ changed: true }); }
  }
  news();
  panel();
  const { job } = state;
  if (job?.state !== 'checking' || testing || trying?.name || stuck?.draft === job.draft) return;
  let tried;
  try { tried = froze === job.id ? { bad: [`${onReal ? 'With real records: ' : ''}it froze the browser: something in it never ends, or takes far too long`], real: onReal } : await check(job.id); } catch (e) { if (e.status) notice = e.message; return; }
  froze = 0;
  const { id, draft } = job;
  if (tried.real) { stuck = { id, draft, problem: tried.bad[0] }; return news(); }
  await attempt(() => call('checked', { id, draft, failures: tried.bad }));
}

async function signIn(sso) {
  clearInterval(timer);
  timer = null;
  line?.close();
  shown = trying = null;
  $('panel').close();
  $('bar').hidden = $('foot').hidden = true;
  const token = location.hash.match(/^#join=(.+)/)?.[1], said = el('p', { role: 'alert', className: 'text-bad empty:hidden' });
  let name;
  try { name = token && (await call('join', { token, look: true })).name; } catch (e) { said.textContent = e.message; }
  $('stage').replaceChildren(el('div', { className: 'grid h-full place-items-center overflow-auto p-4' }, el('form', { className: 'card grid w-full max-w-sm justify-items-center gap-4 p-8 text-center shadow-xl', onsubmit: async e => {
    e.preventDefault();
    try { await call('join', { token }); location.replace('/'); } catch (e) { said.textContent = e.message; }
  } }, avatar(name || '→', 'size-12 text-lg'), el('h1', { textContent: name ? `Hello ${name}` : 'Sign in' }), el('p', { className: 'text-dim', textContent: name ? `This link signs you in as ${name} on this device.` : sso ? 'Use your company account.' : 'Open the sign-in link you got. If you have none, ask the owner for a new one.' }),
    name && el('button', { className: `${KEY} w-full`, textContent: 'Continue' }), !name && sso && el('a', { className: `${KEY} w-full`, href: '/sso', textContent: 'Sign in with your company' }), said)));
}

$('ask').onsubmit = e => {
  e.preventDefault();
  attempt(async () => {
    const request = $('request').value, { stored } = await call('ask', { request });
    if (stored) {
      if (!confirm(`The AI will read this, and it contains what is stored in the app: ${stored.map(s => `“${s}”`).join(', ')}. Send it anyway?`)) return;
      await call('ask', { request, sure: true });
    }
    $('request').value = '';
    notice = null;
    if (['done', 'answered'].includes(state.result?.state)) await call('ok', { id: state.result.id }); // they have read it, and now want to see what happens to this
  });
};
$('request').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('ask').requestSubmit(); } };
$('mode').onclick = () => attempt(async () => { if (trying?.as) leave(); else await testData(); });
$('as').onchange = e => attempt(() => testData(e.target.value));
$('manage').onclick = () => $('panel').showModal();
document.addEventListener('visibilitychange', () => { disturbed = Date.now(); beat(); if (document.hidden) { line?.close(); heard = tried = 0; } else { stale = true; keepUp(); } }); // browsers slow down pages in the background, so what was being checked may have failed for that reason
addEventListener('pagehide', () => { delete localStorage.running; });
for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { touched = Date.now(); }, true);
setInterval(beat, 1000);
let timer = setInterval(keepUp, 1500);
if (location.hash.startsWith('#join=')) signIn(); else keepUp();
