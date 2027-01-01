// Data from other systems. People connect a source by adding a file to sources/, which is reviewed in Git and comes with the next container.
// The server reads it from time to time and keeps the records like any other. So the same rules decide who sees them, and nobody can change them here.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkValue, own, problems, same } from './rules.js';

const PLAIN = ['text', 'number', 'bool', 'date', 'time', 'choice'];

export async function connect(dir) {
  const sources = {};
  for (const file of existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.js')) : []) {
    const name = file.slice(0, -3), s = (await import(pathToFileURL(join(dir, file)))).default;
    const bad = typeof s?.about !== 'string' || typeof s.read !== 'function' || !['undefined', 'function'].includes(typeof s.readTest) ? ['it must export default { about, fields, read } and can add readTest'] : problems({ name, lang: 'en', roles: [], kinds: { [name]: { fields: s.fields } } });
    if (!bad.length && !Object.values(s.fields).every(f => PLAIN.includes(f.type))) bad.push(`its fields can only be ${PLAIN.join(', ')}`);
    if (bad.length) throw new Error(`sources/${file}: ${bad[0]}`);
    sources[name] = { ...s, name, minutes: Math.max(1, s.minutes ?? 15), at: null, error: null, rows: 0, test: [], testError: null };
  }
  return sources;
}

// A kind that comes from a source must look exactly like it, and the app only reads it.
export const mismatch = (model, sources) => Object.entries(model.kinds).filter(([kind]) => own(sources, kind)).flatMap(([kind, def]) => [
  ...Object.entries(def.fields).filter(([f, d]) => { const s = own(sources[kind].fields, f); return !s || ![...Object.keys(s), ...Object.keys(d)].every(k => same(s[k], d[k])); }).map(([f]) => `model: ${kind}.${f} must be exactly as in <sources>`),
  ...(def.notify ?? []).filter(n => n?.before === undefined).map(() => `model: ${kind} comes from another system, so it can only have reminders ("before")`),
  ...['create', 'update', 'delete'].filter(op => def[op]?.length).map(op => `model: ${kind} comes from another system, so it cannot have ${op} rules`),
]);

// Everything or nothing: one wrong row means the other system has changed, and then the last good records are better than half of the new ones.
async function fetched(s, from) {
  let timer;
  const late = new Promise((ok, fail) => { timer = setTimeout(fail, 5 * 60e3, new Error('it did not answer within 5 minutes')); });
  const rows = await Promise.race([s[from](), late]).finally(() => clearTimeout(timer));
  if (!Array.isArray(rows)) throw new Error('read() must give a list');
  const fresh = new Map(), def = { fields: s.fields };
  for (const row of rows) {
    if (row?.id == null || row.id === '') throw new Error('every row needs an id');
    const data = Object.fromEntries(Object.keys(s.fields).map(f => [f, row[f] === '' ? null : row[f] ?? null])), id = `${s.name}:${row.id}`;
    for (const f in data) checkValue(def, f, data[f]);
    if (fresh.has(id)) throw new Error('two rows have the same id');
    fresh.set(id, JSON.stringify(data));
  }
  return fresh;
}

// What the other system has for testing. The AI may see it, so it is kept apart from the real records and only in memory. Someone may have set up
// the real system here by mistake: if even one record is the same as a real one, none is used.
// shortcut: the first 200 are enough to try a version on; take more when people miss some
export async function readTest(s, db) {
  if (!s.readTest) return;
  const fresh = await fetched(s, 'readTest'), real = new Set(db.prepare('SELECT data FROM record WHERE kind=?').all(s.name).map(r => r.data));
  if ([...fresh.values()].some(data => real.has(data))) throw new Error('these are the same as real records');
  return [...fresh].slice(0, 200).map(([id, data]) => ({ id, kind: s.name, by: '', at: new Date().toISOString(), rev: 1, data }));
}

export async function read(s, db) {
  const fresh = await fetched(s, 'read'), count = fresh.size;
  const now = new Date().toISOString(), put = db.prepare(`INSERT INTO record VALUES(?,?,'',?,1,?) ON CONFLICT(id) DO UPDATE SET rev=rev+1, data=excluded.data`);
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const old of db.prepare('SELECT id, data FROM record WHERE kind=?').all(s.name)) {
      if (!fresh.has(old.id)) { db.prepare('DELETE FROM record WHERE id=?').run(old.id); changed++; } else if (fresh.get(old.id) === old.data) fresh.delete(old.id);
    }
    for (const [id, data] of fresh) { put.run(id, s.name, now, data); changed++; }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  s.rows = count;
  return changed > 0;
}
