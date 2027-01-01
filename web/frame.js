'use strict';
// Runs inside the locked frame, before the AI's script. It is there to help that script, not to guard it:
// what the script may do is decided by the browser (sandbox, CSP) and by the server (rules.js).
const start = (() => {
  // The one way out that CSP does not close.
  for (const k of Object.getOwnPropertyNames(window)) if (k.includes('RTC')) delete window[k];

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const open = new Map(), watches = [], errors = [];
  let port, code, calls = 0, typed = 0, waiting;

  const ask = (fn, ...args) => new Promise((yes, no) => { open.set(++calls, { yes, no }); port.postMessage({ n: calls, fn, args }); });
  const refresh = async w => { const { rows, people } = await ask('list', w.kind); app.people = people; w.show(rows); };
  const refreshAll = () => Promise.all(watches.map(refresh));
  const change = async (...call) => { const result = await ask(...call); typed = 0; await refreshAll(); return result; };
  // Someone else's change waits until this person has not typed for a while, so a redraw never eats half a sentence.
  const changed = () => { clearTimeout(waiting); const wait = typed + 30000 - Date.now(); if (wait > 0) waiting = setTimeout(changed, wait); else refreshAll(); };

  // Where numbers are written 1,5 a spreadsheet splits columns at semicolons. Text that looks like a formula stays text, because anyone may have typed it.
  const comma = (1.5).toLocaleString().includes(',');
  const cell = v => `"${(typeof v === 'number' ? String(v).replace('.', comma ? ',' : '.') : String(v ?? '').replace(/^[=+\-@\t\r]/, "'$&")).replaceAll('"', '""')}"`;
  const csv = rows => rows.map(row => row.map(cell).join(comma ? ';' : ',')).join('\r\n');

  const app = {
    watch: (kind, show) => { const w = { kind, show }; watches.push(w); return refresh(w); },
    save: (kind, record) => change('save', kind, record),
    remove: (kind, id) => change('remove', kind, id),
    download: (name, content) => ask('download', name, Array.isArray(content) ? csv(content) : content),
  };
  const SVG = new Set('svg g path rect circle ellipse line polyline polygon text tspan defs linearGradient stop clipPath'.split(' '));
  const PROPS = new Set(['value', 'checked', 'selected', 'className', 'htmlFor', 'textContent']);
  const h = (tag, props, ...kids) => {
    const e = SVG.has(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    e.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
    for (const [k, v] of Object.entries(props ?? {})) {
      if (k.startsWith('on')) e[k.toLowerCase()] = v;
      else if (k === 'style' && v && typeof v === 'object') Object.assign(e.style, v);
      else if (PROPS.has(k)) e[k] = v;
      else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    return e;
  };

  const fail = (e, lineno) => {
    if (e?.refused) return toast(e.message);
    const script = document.getElementById('js'), lines = script?.textContent.split('\n').length - 1; // the first and the last one are not the AI's
    const line = [...(e?.stack ?? '').matchAll(/:(\d+):\d+\)?\s*$/gm)].map(m => m[1]).concat(lineno).map(n => n - script?.dataset.line).find(n => n > 0 && n < lines);
    const text = String(e) + (line ? ` in line ${line} of the script` : '');
    errors.push(text);
    port?.postMessage({ fn: 'error', args: [text] });
  };
  addEventListener('error', e => fail(e.error ?? e.message, e.lineno));
  addEventListener('unhandledrejection', e => fail(e.reason));
  addEventListener('securitypolicyviolation', e => errors.push(`not possible here: ${e.effectiveDirective} ${e.blockedURI}`));
  addEventListener('input', e => { if (e.isTrusted) { typed = Date.now(); port?.postMessage({ fn: 'dirty' }); } });
  addEventListener('click', e => {
    const href = e.target.closest?.('a[href]')?.getAttribute('href');
    if (/^(https?|mailto|tel):/i.test(href)) { e.preventDefault(); ask('open', href); }
  });
  const toast = text => {
    const e = h('p', { role: 'alert', style: { position: 'fixed', insetInline: '1rem', bottom: '1rem', zIndex: 9999, margin: 'auto', maxWidth: '30rem', padding: '.75rem 1rem', borderRadius: '.5rem', background: '#8c1d18', color: '#fff', font: '1rem/1.4 system-ui' } }, text);
    ([...document.querySelectorAll('dialog:modal')].at(-1) ?? document.body).append(e);
    setTimeout(() => e.remove(), 6000);
  };

  // Checks: find things the way someone using a screen reader does, by their name.
  const flat = s => s.toLowerCase().replace(/\s+/g, '');
  const textOf = e => { const c = e.cloneNode(true); for (const x of c.querySelectorAll('input,select,textarea')) x.remove(); return c.textContent; };
  const nameOf = e => [
    e.getAttribute('aria-label'),
    (e.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' '),
    [...(e.labels ?? [])].map(textOf).join(' '),
    e.matches('input[type=submit],input[type=button],input[type=reset]') && e.value,
    !e.matches('input,select,textarea') && e.textContent,
    [...e.querySelectorAll('[alt],[aria-label]')].map(x => x.getAttribute('alt') ?? x.getAttribute('aria-label')).join(' '),
    e.title,
  ].find(s => s && s.trim())?.trim() ?? '';
  const FIELD = 'textarea,select,input:not([type=checkbox],[type=radio],[type=submit],[type=button],[type=reset],[type=hidden])';
  const CONTROL = 'button,a[href],summary,[role=button],[role=tab],[role=link],[role=menuitem],[role=switch],[role=option],input[type=checkbox],input[type=radio],input[type=submit],input[type=button],input[type=reset]';
  const visible = what => [...(([...document.querySelectorAll('dialog:modal')].at(-1)) ?? document).querySelectorAll(what)].filter(e => e.checkVisibility({ visibilityProperty: true }));
  const find = (name, what) => { const all = visible(what).filter(e => !e.disabled), is = e => flat(nameOf(e)); return all.find(e => is(e) === flat(name)) ?? all.find(e => is(e).includes(flat(name))); };
  const screen = () => {
    const out = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const p = walk.currentNode.parentElement; if (!p.closest('script,style,template,option') && p.checkVisibility({ visibilityProperty: true })) out.push(walk.currentNode.data); }
    for (const e of visible(FIELD)) out.push(e.tagName === 'SELECT' ? e.selectedOptions[0]?.text ?? '' : e.value);
    return out.join(' ');
  };
  const until = async test => { for (const end = Date.now() + 3000; ; await sleep(40)) { const found = test(); if (found || Date.now() > end) return found; } };
  const settle = async () => { for (let calm = 0; calm < 2; await sleep(25)) calm = open.size ? 0 : calm + 1; };
  const must = (ok, problem) => { if (!ok) throw new Error(problem); };
  const STEP = {
    async click(name) {
      const e = await until(() => find(name, CONTROL));
      must(e, `there is no "${name}" to click, only: ${visible(CONTROL).map(e => nameOf(e) + (e.disabled ? ' (disabled)' : '')).join(', ') || 'nothing'}`);
      e.click();
    },
    async type(name, text) {
      const e = await until(() => find(name, FIELD));
      must(e, `there is no field "${name}", only: ${visible(FIELD).map(nameOf).join(', ') || 'none'}`);
      const option = e.tagName === 'SELECT' && [...e.options].find(o => flat(o.text) === flat(text));
      must(e.tagName !== 'SELECT' || option, `"${name}" has no option "${text}"`);
      e.value = option ? option.value : text;
      must(option || e.value === text, `"${name}" does not accept "${text}"`);
      for (const type of ['input', 'change']) e.dispatchEvent(new Event(type, { bubbles: true }));
    },
    async see(text) { must(await until(() => flat(screen()).includes(flat(text))), `"${text}" is not on the screen`); },
    async gone(text) { await settle(); must(await until(() => !flat(screen()).includes(flat(text))), `"${text}" is on the screen`); },
  };
  const show = e => e.cloneNode().outerHTML.slice(0, 150);
  const tidy = () => {
    must(!errors.length, errors[0]);
    const nameless = visible(`${CONTROL},${FIELD},img`).find(e => (e.tagName === 'IMG' ? !e.hasAttribute('alt') : !nameOf(e)));
    must(!nameless, `this has no label or aria-label: ${nameless && show(nameless)}`);
    if (document.documentElement.scrollWidth <= innerWidth + 1) return;
    const wide = [...document.body.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).at(-1);
    must(false, `the page is wider than the screen because of ${wide ? show(wide) : 'its margins'}`);
  };
  const run = async steps => {
    let doing = 'opening the app';
    try {
      must(await until(() => code), 'the script did not start: something in <page> is left open');
      await sleep(50); await settle(); tidy();
      for (const [word, ...args] of steps) { doing = `${word} ${args.join(' = ')}`; await STEP[word](...args); await settle(); tidy(); }
    } catch (e) { return `${doing}: ${errors[0] ?? e.message}. On the screen: ${screen().replace(/\s+/g, ' ').trim().slice(0, 600)}`; }
  };

  const begin = () => port && code && code(app, h).catch(fail);
  // Only the page around it can talk to this frame, and only once. Otherwise a version that runs on real records could pass them to one that is being
  // tried out next to it, and what happens in that one is reported to the AI.
  addEventListener('message', e => {
    e.stopImmediatePropagation();
    if (port || e.source !== parent || !e.ports[0]) return;
    Object.assign(app, { me: e.data.me, people: e.data.people });
    port = e.ports[0];
    port.onmessage = async ({ data }) => {
      if (data.steps) return port.postMessage({ fn: 'done', args: [await run(data.steps)] });
      if (data.changed) return changed();
      const { yes, no } = open.get(data.n);
      open.delete(data.n);
      if (data.error) no(Object.assign(new Error(data.error), { refused: !data.fault, fault: data.fault })); else yes(data.value);
    };
    begin();
  }, true);
  return f => { code = f; begin(); };
})();
