// The access language. A rule is plain data: it always terminates, and it can be read back as a sentence.
//   who, not   "everyone" | "role:<role>" | path to a person: "by" (who added it), "assignee", "project.members"
//   when, to   {field: [values it may have before / after]}   null = empty, "me" = the person acting
//   set        [fields that may change]; left out = all
// `notify` says who gets a message: {who, not, on: "create" | "update", when, to, text} or {who, not, before: <date or time field>, days, when, text}
// Nothing is allowed unless a rule allows it. One matching rule is enough.

export class Refused extends Error {}

export const SYSTEM = ['id', 'kind', 'by', 'at', 'rev'];
const OPS = { read: 'see', create: 'add', update: 'change', delete: 'delete' };
const PARTS = { read: ['when'], create: ['set', 'to'], update: ['when', 'set', 'to'], delete: ['when'] };

export const own = (o, k) => (o != null && Object.hasOwn(o, k) ? o[k] : undefined);
export const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const words = name => name.replaceAll('_', ' ');
const list = (a, word = 'or') => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} ${word} ${a.at(-1)}`);
// Date.parse accepts 31 February, so compare with what the date turns into.
const instant = v => (typeof v === 'string' && !isNaN(new Date(v)) ? new Date(v).toISOString() : '');

const LONG = 'Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft ' + 'and so on '.repeat(20);
const day = i => ['1999-12-31', '2024-02-29', '2099-01-01'][i] ?? new Date(Date.now() + (i - 3) * 864e5).toISOString().slice(0, 10);
// type: [is this value right?, what it is in words, the i-th made-up value]
const TYPES = {
  text: [(v, f) => typeof v === 'string' && v.length <= (f.max ?? 2000), f => `text up to ${f.max ?? 2000} characters`,
    (f, i) => `${i} ${['ä', LONG, `<b>"x"</b> & 'y'`, '=1+1'][i % 4]}`.slice(0, f.max ?? 2000)],
  number: [(v, f) => Number.isFinite(v) && v >= (f.min ?? -Infinity) && v <= (f.max ?? Infinity),
    f => 'a number' + (f.min != null ? ` from ${f.min}` : '') + (f.max != null ? ` up to ${f.max}` : ''),
    (f, i) => Math.min(Math.max([f.min ?? -1234567.89, f.max ?? 1234567.89, i / 10][i % 3], f.min ?? -Infinity), f.max ?? Infinity)],
  bool: [v => typeof v === 'boolean', () => 'yes or no', (f, i) => i % 2 === 1],
  date: [v => typeof v === 'string' && v.length === 10 && instant(v).startsWith(v), () => 'a day', (f, i) => day(i)],
  time: [v => instant(v) === v, () => 'a day and time', (f, i) => `${day(i)}T23:59:59.999Z`],
  choice: [(v, f) => f.of.includes(v), f => list(f.of), (f, i) => f.of[i % f.of.length]],
  person: [(v, f, find) => find.person(v), () => 'a person', (f, i, people) => people[(i + 1) % people.length].id],
  people: [(v, f, find) => Array.isArray(v) && v.length <= 1000 && v.every(find.person), () => 'people', (f, i, people) => people.slice(-1 - i).map(p => p.id)],
  ref: [(v, f, find) => find.record(f.to, v), f => `${/^[aeiou]/.test(f.to) ? 'an' : 'a'} ${words(f.to)} you can see`, (f, i) => `${f.to}-${(i + 5) % 6}`], // the one before, so that records of one kind never form a circle
};

export function checkValue(def, name, v, find) {
  const f = def.fields[name];
  if (v == null) { if (f.required) throw new Refused(`"${name}" cannot be empty.`); }
  else if (!TYPES[f.type][0](v, f, find)) throw new Refused(`"${name}" must be ${TYPES[f.type][1](f)}.`);
}

export const is = (who, me, rec, get) => {
  if (who === 'everyone') return true;
  if (who.startsWith('role:')) return me.roles.includes(who.slice(5));
  const path = who.split('.'), last = path.pop();
  for (const step of path) rec = rec?.[step] && get(rec[step]);
  return [rec?.[last]].flat().includes(me.id);
};
export const holds = (cond, rec, me, def) => Object.entries(cond ?? {}).every(([f, values]) =>
  values.some(v => same(v === 'me' && def.fields[f].type === 'person' ? me.id : v, rec[f])));

export const allows = (def, op, me, old, next, get) => (def[op] ?? []).some(r =>
  is(r.who, me, old ?? next, get) && !(r.not && is(r.not, me, old ?? next, get))
  // Authority that comes from another record must also hold where the record is being moved to.
  && !(op === 'update' && r.who.includes('.') && !is(r.who, me, next, get))
  && holds(r.when, old, me, def) && holds(r.to, next, me, def)
  && (!r.set || Object.keys(def.fields).every(f => r.set.includes(f) || same(old?.[f], next[f]))));

// The same as `allows(def, 'read', …)`, as a condition in SQL for a row r of the table record: [text, values]. IS, because = gives NULL for what is missing, and NOT NULL is not true.
export const readable = (def, me) => {
  const put = [], value = v => { put.push(v); return '?'; };
  const isSql = who => {
    if (who === 'everyone') return '1';
    if (who.startsWith('role:')) return me.roles.includes(who.slice(5)) ? '1' : '0';
    const path = who.split('.'), last = path.pop();
    const from = (r, [step, ...rest], n) => step ? `EXISTS(SELECT 1 FROM record r${n} WHERE r${n}.id=${r}.data->>'$.${step}' AND ${from(`r${n}`, rest, n + 1)})`
      : last === 'by' ? `${r}.by IS ${value(me.id)}`
      : `(${r}.data->>'$.${last}' IS ${value(me.id)} OR (json_type(${r}.data,'$.${last}') IS 'array' AND EXISTS(SELECT 1 FROM json_each(${r}.data,'$.${last}') WHERE value IS ${value(me.id)})))`;
    return from('r', path, 1);
  };
  const holdsSql = cond => Object.entries(cond ?? {}).map(([f, values]) => `coalesce(r.data->'$.${f}','null') IN (${values.map(v => value(JSON.stringify(v === 'me' && def.fields[f].type === 'person' ? me.id : v))).join()})`);
  const any = (def.read ?? []).map(r => `(${[isSql(r.who), ...(r.not ? [`NOT ${isSql(r.not)}`] : []), ...holdsSql(r.when), ...holdsSql(r.to)].join(' AND ')})`);
  return [`(${any.join(' OR ') || '0'})`, put];
};

// What an app asks for, as the same kind of condition: {where: {field: value, [values] or {from, to}}, search}. It comes from a browser, so nothing in it is trusted.
export function wanted(def, { where, search } = {}, me) {
  const put = [], and = [], no = text => { throw new Refused(text); };
  if (where != null && (typeof where !== 'object' || Array.isArray(where))) no('"where" must be an object.');
  for (const [f, want] of Object.entries(where ?? {})) {
    const type = column(def, f)[1], sql = column(def, f)[0];
    if (want && typeof want === 'object' && !Array.isArray(want)) {
      if (!['number', 'date', 'time'].includes(type) || !Object.keys(want).every(k => k === 'from' || k === 'to')) no(`"${f}" cannot be asked for like this.`);
      for (const [k, op] of [['from', '>='], ['to', '<=']]) if (want[k] != null) {
        const v = type === 'time' ? instant(want[k]) : want[k];
        if (!v && v !== 0 || typeof v !== (type === 'number' ? 'number' : 'string')) no(`"${f}" cannot be compared with this.`);
        and.push(`${sql}${op}?`); put.push(v);
      }
      continue;
    }
    const values = [want].flat().map(v => (v === 'me' && ['person', 'people'].includes(type) ? me.id : v ?? null));
    if (values.length > 5000 || values.some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) no(`"${f}" cannot be compared with this.`);
    const marks = values.map(() => '?').join();
    if (SYSTEM.includes(f)) { and.push(`${sql} IN (${marks})`); put.push(...values.map(String)); continue; }
    and.push(type === 'people' ? `(coalesce(r.data->'$.${f}','null') IN (${marks}) OR EXISTS(SELECT 1 FROM json_each(r.data,'$.${f}') WHERE json_quote(value) IN (${marks})))` : `coalesce(r.data->'$.${f}','null') IN (${marks})`);
    for (let i = type === 'people' ? 2 : 1; i--;) put.push(...values.map(v => JSON.stringify(v)));
  }
  const words = String(search ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 20), texts = Object.keys(def.fields).filter(f => ['text', 'choice'].includes(def.fields[f].type));
  if (words.length) { and.push(`holds_words(concat_ws(' ', ''${texts.map(f => `, r.data->>'$.${f}'`).join('')}), ?)`); put.push(words.join(' ')); }
  return [and.join(' AND ') || '1', put];
}
export function column(def, f) {
  const type = f === 'id' ? 'text' : f === 'by' ? 'person' : f === 'at' ? 'time' : own(def.fields, f)?.type;
  if (!type) throw new Refused(`There is no field "${String(f).slice(0, 40)}".`);
  return [SYSTEM.includes(f) ? `r.${f}` : `r.data->>'$.${f}'`, type];
}

// Two days that touch are both taken, while a meeting can begin at the moment or number where another one ends.
export const overlap = (def, { from, to, same: keys = [], when }, a, b) => {
  const before = (x, y) => (def.fields[from].type === 'date' ? x <= y : x < y), all = [a, b];
  return all.every(r => r[from] != null && r[to] != null && holds(when, r, {}, def)) && keys.every(f => a[f] != null && same(a[f], b[f])) && before(a[from], b[to]) && before(b[from], a[to]);
};

// Everything wrong with a model. Unknown words are errors: a misspelt condition must not silently widen access.
export function problems(model) {
  const bad = [];
  const name = n => /^[a-z][a-zA-Z0-9_]{0,39}$/.test(n) && !(n in {});
  const shape = (o, keys, at) => {
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return bad.push(`${at}: must be an object`), false;
    for (const k of Object.keys(o)) if (keys && !keys.includes(k)) bad.push(`${at}: "${k}" does not exist, use only ${keys.join(', ')}`);
    return true;
  };
  if (!shape(model, ['name', 'lang', 'roles', 'kinds'], 'model')) return bad;
  if (typeof model.name !== 'string' || !model.name || model.name.length > 60) bad.push('model.name: must be a short text');
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(model.lang)) bad.push('model.lang: must be a language code such as "en"');
  if (!Array.isArray(model.roles) || !model.roles.every(r => name(r) && !['owner', 'member', 'other'].includes(r)))
    bad.push('model.roles: must be a list of names; owner, member and other always exist');
  if (!shape(model.kinds, null, 'model.kinds')) return bad;
  for (const [kind, def] of Object.entries(model.kinds)) {
    if (!name(kind)) bad.push(`${kind}: is not a valid name`);
    if (!shape(def, ['fields', ...Object.keys(OPS), 'unique', 'noOverlap', 'notify'], kind) || !shape(def.fields, null, `${kind}.fields`)) continue;
    for (const [f, d] of Object.entries(def.fields)) {
      const at = `${kind}.${f}`;
      if (!name(f) || SYSTEM.includes(f)) bad.push(`${at}: is not a valid name`);
      if (!shape(d, ['type', 'required', 'min', 'max', 'of', 'to'], at)) continue;
      if (!own(TYPES, d.type)) bad.push(`${at}: type must be ${list(Object.keys(TYPES))}`);
      if (d.type === 'choice' && !(Array.isArray(d.of) && d.of.length && d.of.every(v => v && typeof v === 'string'))) bad.push(`${at}: "of" must list the choices`);
      if (d.type === 'ref' && !own(model.kinds, d.to)) bad.push(`${at}: "to" must name a kind`);
      if (![d.min, d.max].every(n => n === undefined || Number.isFinite(n))) bad.push(`${at}: min and max must be numbers`);
      if (![undefined, true, false].includes(d.required)) bad.push(`${at}: required must be true or false`);
    }
  }
  if (bad.length) return bad;

  const who = (w, kind) => {
    if (w === 'everyone' || ['owner', ...model.roles].some(r => w === 'role:' + r)) return true;
    const path = String(w).split('.'), last = path.pop();
    for (const step of path) { const f = own(model.kinds[kind].fields, step); if (f?.type !== 'ref') return false; kind = f.to; }
    return last === 'by' || ['person', 'people'].includes(own(model.kinds[kind].fields, last)?.type);
  };
  for (const [kind, def] of Object.entries(model.kinds)) {
    const constant = (f, v) => v === null || (f.type === 'person' ? v === 'me' : !['people', 'ref'].includes(f.type) && TYPES[f.type][0](v, f));
    for (const op of Object.keys(OPS)) {
      if (!Array.isArray(def[op] ?? [])) { bad.push(`${kind}.${op}: must be a list of rules`); continue; }
      for (const [i, r] of (def[op] ?? []).entries()) {
        const at = `${kind}.${op}[${i}]`;
        if (!shape(r, ['who', 'not', ...PARTS[op]], at)) continue;
        for (const k of ['who', 'not']) if ((k === 'who' || r.not !== undefined) && !who(r[k], kind))
          bad.push(`${at}.${k}: must be "everyone", "role:<role>", or a path that ends in a person field or "by"`);
        for (const k of ['when', 'to']) if (r[k] !== undefined && shape(r[k], Object.keys(def.fields), `${at}.${k}`))
          for (const [f, vs] of Object.entries(r[k])) if (own(def.fields, f) && !(Array.isArray(vs) && vs.length && vs.every(v => constant(def.fields[f], v))))
            bad.push(`${at}.${k}.${f}: must be a list of values this field can have`);
        if (r.set !== undefined && !(Array.isArray(r.set) && r.set.length && r.set.every(f => own(def.fields, f)))) bad.push(`${at}.set: must be a list of fields`);
      }
    }
    if (!Array.isArray(def.unique ?? []) || !(def.unique ?? []).every(u => Array.isArray(u) && u.length && u.every(f => f === 'by' || own(def.fields, f))))
      bad.push(`${kind}.unique: must be a list of lists of fields`);
    if (!Array.isArray(def.notify ?? [])) bad.push(`${kind}.notify: must be a list`);
    else for (const [i, n] of (def.notify ?? []).entries()) {
      const at = `${kind}.notify[${i}]`;
      if (!shape(n, ['who', 'not', 'when', 'text', ...(n?.before === undefined ? ['on', 'to'] : ['before', 'days'])], at)) continue;
      for (const k of ['who', 'not']) if ((k === 'who' || n.not !== undefined) && !who(n[k], kind)) bad.push(`${at}.${k}: must be "everyone", "role:<role>", or a path that ends in a person field or "by"`);
      for (const k of ['when', 'to']) if (n[k] !== undefined && shape(n[k], Object.keys(def.fields), `${at}.${k}`))
        for (const [f, vs] of Object.entries(n[k])) if (own(def.fields, f) && !(Array.isArray(vs) && vs.length && vs.every(v => v !== 'me' && constant(def.fields[f], v)))) bad.push(`${at}.${k}.${f}: must be a list of values this field can have`);
      if (typeof n.text !== 'string' || !/^[^\r\n]{3,120}$/.test(n.text)) bad.push(`${at}.text: must be one sentence of up to 120 characters`);
      if (n.before !== undefined) {
        if (!['date', 'time'].includes(own(def.fields, n.before)?.type)) bad.push(`${at}.before: must name a date or time field`);
        if (!Number.isInteger(n.days) || Math.abs(n.days) > 365) bad.push(`${at}.days: must be a whole number of days`);
      } else if (!['create', 'update'].includes(n.on)) bad.push(`${at}: needs "on": "create" or "update", or "before": a field`);
      else if (n.on === 'update' && !Object.keys(n.to ?? {}).length) bad.push(`${at}.to: must say which values the record gets`);
      else if (n.on === 'create' && n.when) bad.push(`${at}.when: a new record has no values before, use "to"`);
    }
    if (!Array.isArray(def.noOverlap ?? [])) bad.push(`${kind}.noOverlap: must be a list`);
    else for (const [i, o] of (def.noOverlap ?? []).entries()) {
      const at = `${kind}.noOverlap[${i}]`, type = k => own(def.fields, o[k])?.type;
      if (!shape(o, ['from', 'to', 'same', 'when'], at)) continue;
      if (!['date', 'time', 'number'].includes(type('from')) || type('from') !== type('to') || o.from === o.to) bad.push(`${at}: from and to must name two fields that are both date, time or number`);
      if (!Array.isArray(o.same ?? []) || !(o.same ?? []).every(f => f === 'by' || own(def.fields, f))) bad.push(`${at}.same: must be a list of fields`);
      if (o.when !== undefined && shape(o.when, Object.keys(def.fields), `${at}.when`))
        for (const [f, vs] of Object.entries(o.when)) if (own(def.fields, f) && !(Array.isArray(vs) && vs.length && vs.every(v => v !== 'me' && constant(def.fields[f], v)))) bad.push(`${at}.when.${f}: must be a list of values this field can have`);
    }
  }
  return bad;
}

// Which of these messages a change sets off. `old` is nothing for a new record.
export const news = (def, old, next) => (def.notify ?? []).filter(n => n.before === undefined && n.on === (old ? 'update' : 'create') && holds(n.when, old, {}, def) && holds(n.to, next, {}, def) && !(old && holds(n.to, old, {}, def)));
// Which reminders are due now, as [message, what makes it happen only once]. One that is more than a day late is not sent any more: sharing a version must not send hundreds.
export const due = (def, r, now) => (def.notify ?? []).filter(n => n.before !== undefined && r[n.before] && holds(n.when, r, {}, def)).flatMap(n => {
  const at = def.fields[n.before].type === 'date' ? new Date(`${r[n.before]}T08:00:00`) : new Date(r[n.before]);
  at.setDate(at.getDate() - n.days);
  return now >= at && now - at < 864e5 ? [[n, `${r.id} ${n.before} ${n.days} ${r[n.before]} ${n.text}`]] : [];
});

// The model as sentences. This is what an owner approves, so it is made from the rules, never from what the AI says about them.
export function facts(model) {
  const people = w => (w === 'everyone' ? 'everyone' : w.startsWith('role:') ? `anyone with the role ${words(w.slice(5))}`
    : w === 'by' ? 'the person who added it' : `whoever is in “${w.split('.').map(words).join(' → ')}”`);
  const value = (f, v) => (v === null ? 'empty' : v === true ? 'yes' : v === false ? 'no' : f.type === 'person' ? 'themselves' : `“${v}”`);
  return Object.entries(model.kinds).flatMap(([kind, def]) => {
    const cond = (c, before, after) => Object.entries(c ?? {}).map(([f, vs]) => `${before} ${words(f)}${after} ${list(vs.map(v => value(def.fields[f], v)))}`);
    return [
      `${words(kind)} keeps ${list(Object.entries(def.fields).map(([f, d]) => `${words(f)} (${TYPES[d.type][1](d)})`), 'and')}.`,
      ...Object.keys(OPS).flatMap(op => (def[op] ?? []).map(r => [
        `${words(kind)}: ${people(r.who)} can ${OPS[op]} ${r.set ? (op === 'create' ? 'it with only ' : '') + list(r.set.map(words), 'and') : 'it'}`,
        ...cond(r.when, 'when', ' is'), ...(op === 'create' ? cond(r.to, 'with', '') : cond(r.to, 'setting', ' to')), ...(r.not ? [`but not ${people(r.not)}`] : []),
      ].join(', ') + '.')),
      ...(def.unique ?? []).map(u => `${words(kind)}: no two can have the same ${list(u.map(f => (f === 'by' ? 'person who added it' : words(f))), 'and')}.`),
      ...(def.notify ?? []).map(n => `${words(kind)}: ${people(n.who)}${n.not ? `, but not ${people(n.not)},` : ''} gets the message “${n.text}” ${n.before === undefined
        ? [`when one is ${n.on === 'create' ? 'added' : 'changed'}`, ...cond(n.when, 'when', ' is'), ...(n.on === 'create' ? cond(n.to, 'with', '') : cond(n.to, 'setting', ' to'))].join(', ')
        : [`${n.days ? `${Math.abs(n.days)} ${Math.abs(n.days) === 1 ? 'day' : 'days'} ${n.days > 0 ? 'before' : 'after'}` : 'on the day of'} ${words(n.before)}`, ...cond(n.when, 'when', ' is')].join(', ')}.`),
      ...(def.noOverlap ?? []).map(o => `${words(kind)}: no two${o.same?.length ? ` with the same ${list(o.same.map(f => (f === 'by' ? 'person who added it' : words(f))), 'and')}` : ''} can overlap between ${words(o.from)} and ${words(o.to)}${cond(o.when, ', when', ' is').join('')}.`),
    ];
  });
}

// Made-up records to try a version on. What the rules let people save, someone will: so these have the longest, the oldest and the strangest of everything.
// A field is empty in some of them unless every version so far required it, and a record that could be deleted has been. Whatever would break on
// real records should break here first, because this is what the AI may be told about.
// `given`: test data of other systems, which is used as it is.
export function samples(model, past, people, given = {}) {
  const ever = kind => [model, ...past].map(m => own(m.kinds, kind)).filter(Boolean);
  return Object.entries(model.kinds).flatMap(([kind, def]) => {
    if (own(given, kind)) return given[kind];
    const fields = Object.entries(def.fields).map(([f, d]) => {
      const all = ever(kind).map(k => own(k.fields, f));
      return [f, { ...d, required: all.every(x => x?.required), of: [...new Set(all.flatMap(x => x?.of ?? []))], gone: d.to && ever(d.to).some(k => k.delete?.length) }];
    });
    const value = (d, i, j) => (!d.required && (!i || (i > 1 && (i + j) % 3 === 0)) ? null : d.gone && i === 4 ? 'deleted' : own(given, d.to) ? given[d.to][(i + 5) % given[d.to].length].id : TYPES[d.type][2](d, i, people));
    return Array.from({ length: Math.min(20, Math.max(6, ...fields.map(([, d]) => d.of.length))) }, (_, i) => ({ id: `${kind}-${i}`, kind, by: people[i % people.length].id,
      at: new Date(Date.now() - i * 4e9).toISOString(), rev: 1, data: JSON.stringify(Object.fromEntries(fields.map(([f, d], j) => [f, value(d, i, j)]))) }));
  });
}
