// The data, and the only three ways to touch it. Whatever code is calling, the rules decide here.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Refused, SYSTEM, allows, checkValue, is, overlap, own, same } from './rules.js';

export function open(records) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS record(id TEXT PRIMARY KEY, kind TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS record_kind ON record(kind);
    CREATE TABLE IF NOT EXISTS log(at TEXT NOT NULL, user TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, before TEXT, after TEXT);`);
  const put = records && db.prepare('INSERT INTO record VALUES(?,?,?,?,?,?)');
  for (const r of records ?? []) put.run(...Object.values(r));
  return db;
}

const load = r => r && { ...JSON.parse(r.data), id: r.id, kind: r.kind, by: r.by, at: r.at, rev: r.rev };

// `models` are all versions that have a say: the caller's own first, then the one everybody has. Every one that knows
// the kind must agree, so a private version can add to the app but never do more than everybody's version allows.
export function access({ db, models, me, people }) {
  const seen = new Map(); // records read during one call; the next call must look again
  const get = id => seen.get(id) ?? (seen.set(id, load(db.prepare('SELECT * FROM record WHERE id=?').get(id))), seen.get(id));
  const say = kind => {
    const defs = models.map(m => own(m.kinds, kind));
    if (!defs[0]) throw new Refused(`There is no "${kind}" here.`);
    return defs.filter(Boolean);
  };
  const sees = (kind, rec) => say(kind).every(def => allows(def, 'read', me, rec, rec, get));
  const find = {
    person: id => people.some(p => p.id === id && !p.gone),
    record: (kind, id) => typeof id === 'string' && get(id)?.kind === kind && sees(kind, get(id)),
  };
  const existing = (kind, id) => { if (!find.record(kind, id)) throw new Refused('It is not there any more.'); return get(id); };
  const agree = (kind, judge) => say(kind).forEach((def, i) => {
    try { judge(def); } catch (e) { throw i && e instanceof Refused ? new Refused('This part works once the change is shared with everyone.') : e; }
  });
  const view = (kind, r) => ({ id: r.id, by: r.by, at: r.at, rev: r.rev,
    ...Object.fromEntries(Object.entries(say(kind)[0].fields).map(([f, d]) => [f, r[f] ?? (d.type === 'people' ? [] : null)])) });
  const write = (kind, id, before, after) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (after) db.prepare('INSERT INTO record VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET rev=excluded.rev, data=excluded.data')
        .run(id, kind, after.by, after.at, after.rev, JSON.stringify(Object.fromEntries(Object.entries(after).filter(([k]) => !SYSTEM.includes(k)))));
      else db.prepare('DELETE FROM record WHERE id=?').run(id);
      db.prepare('INSERT INTO log VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), me.id, kind, id, before && JSON.stringify(before), after && JSON.stringify(after));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  return {
    // Whether a message about this record is for this person: they are meant by it, and may see the record right now.
    hears(kind, id, n) {
      seen.clear();
      return !!own(models[0].kinds, kind) && find.record(kind, id) && is(n.who, me, get(id), get) && !(n.not && is(n.not, me, get(id), get));
    },

    // shortcut: reads every record of the kind; turn the rules into SQL conditions when a kind passes some 10,000 records
    list(kind) {
      seen.clear();
      say(kind);
      return db.prepare('SELECT * FROM record WHERE kind=? ORDER BY rowid').all(kind).map(load).filter(r => sees(kind, r)).map(r => view(kind, r));
    },

    save(kind, input) {
      seen.clear();
      const [mine] = say(kind), old = input?.id == null ? null : existing(kind, input.id);
      if (old && input.rev != null && input.rev !== old.rev) throw new Refused('Someone else changed this a moment ago. Open it again to see the latest.');
      const next = { ...old, by: old?.by ?? me.id, at: old?.at ?? new Date().toISOString(), rev: (old?.rev ?? 0) + 1 };
      for (const [f, v] of Object.entries(input ?? {})) {
        if (own(mine.fields, f)) next[f] = v === '' || (Array.isArray(v) && !v.length) ? null : v;
        else if (!SYSTEM.includes(f)) throw new Refused(`"${kind}" has no field "${f}".`);
      }
      if (old && Object.keys(mine.fields).every(f => same(old[f], next[f]))) return view(kind, old);
      agree(kind, def => {
        const changed = Object.keys(def.fields).filter(f => !old || !same(old[f], next[f]));
        if (old && !changed.length) return; // only fields this version does not have were changed
        for (const f of changed) checkValue(def, f, next[f], find);
        if (!allows(def, old ? 'update' : 'create', me, old, next, get)) throw new Refused('You are not allowed to do this.');
        for (const u of def.unique ?? []) if (u.every(f => next[f] != null) && !(old && u.every(f => same(old[f], next[f])))
          && db.prepare('SELECT * FROM record WHERE kind=? AND id<>?').all(kind, old?.id ?? '').map(load).some(r => u.every(f => same(r[f], next[f]))))
          throw new Refused(`There already is one with the same ${u.join(' and ')}.`);
        for (const o of def.noOverlap ?? []) if (!old || [o.from, o.to, ...o.same ?? [], ...Object.keys(o.when ?? {})].some(f => !same(old[f], next[f]))) {
          if (next[o.from] != null && next[o.to] != null && (next[o.from] > next[o.to] || (next[o.from] === next[o.to] && def.fields[o.from].type !== 'date'))) throw new Refused(`"${o.to}" must be after "${o.from}".`);
          if (db.prepare('SELECT * FROM record WHERE kind=? AND id<>?').all(kind, old?.id ?? '').map(load).some(r => overlap(def, o, next, r)))
            throw new Refused(`This overlaps with another one${o.same?.length ? ` that has the same ${o.same.join(' and ')}` : ''}.`);
        }
      });
      const id = old?.id ?? randomUUID();
      write(kind, id, old, next);
      return view(kind, { ...next, id });
    },

    remove(kind, id) {
      seen.clear();
      const old = existing(kind, id);
      agree(kind, def => { if (!allows(def, 'delete', me, old, old, get)) throw new Refused('You are not allowed to do this.'); });
      write(kind, id, old, null);
    },
  };
}
