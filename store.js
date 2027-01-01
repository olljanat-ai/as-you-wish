// The data, and the only three ways to touch it. Whatever code is calling, the rules decide here.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Refused, SYSTEM, allows, checkValue, column, is, overlap, own, readable, same, wanted } from './rules.js';

export function open(records) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS record(id TEXT PRIMARY KEY, kind TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS record_kind ON record(kind, at, by);
    CREATE TABLE IF NOT EXISTS log(at TEXT NOT NULL, user TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, before TEXT, after TEXT);`);
  db.function('holds_words', { deterministic: true }, (text, words) => { text = text.toLowerCase(); return words.split(' ').every(w => text.includes(w)) ? 1 : 0; });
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
  const condition = (kind, ask) => {
    const parts = [['r.kind=?', [kind]], ...say(kind).map(def => readable(def, me)), ...(ask ? [wanted(say(kind)[0], ask, me)] : [])];
    return [parts.map(p => p[0]).join(' AND '), parts.flatMap(p => p[1])];
  };
  const like = f => `coalesce(data->'$.${f}','null')=?`, text = (rec, f) => JSON.stringify(rec[f] ?? null);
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

    // `ask`: {where, search, sort, limit, skip, sum}. SQL finds the records, and rules.js still looks at each one that goes out.
    // shortcut: `count` and `sum` look at every record of the kind, 0.1 s or so for 100,000; add an index when an app has some millions
    list(kind, ask) {
      seen.clear();
      const [mine] = say(kind), { sort, limit, skip, sum } = ask ?? {}, [what, put] = condition(kind, ask ?? undefined);
      for (const n of [limit, skip]) if (n != null && !(Number.isSafeInteger(n) && n >= 0)) throw new Refused('"limit" and "skip" must be whole numbers.');
      const down = String(sort ?? '').startsWith('-'), [by, type] = sort == null ? [] : column(mine, String(sort).replace(/^-/, ''));
      if (['ref', 'person', 'people'].includes(type)) throw new Refused('It can only be sorted by what the record itself says.');
      const sums = [sum ?? []].flat();
      if (sums.some(f => column(mine, f)[1] !== 'number')) throw new Refused('Only numbers can be added up.');
      // shortcut: sorts text by its codes, so Å comes after Z; use a collation of its own when people miss it
      const rows = limit === 0 ? [] : db.prepare(`SELECT * FROM record r WHERE ${what} ORDER BY ${by ? `${by}${type === 'text' ? ' COLLATE NOCASE' : ''} ${down ? 'DESC' : ''}, ` : ''}rowid ${down ? 'DESC' : ''} LIMIT ? OFFSET ?`)
        .all(...put, limit ?? -1, skip ?? 0).map(load).filter(r => sees(kind, r)).map(r => view(kind, r));
      if (limit == null && !skip && !sums.length) return { rows, count: rows.length, sum: {} };
      const all = Object.values(db.prepare(`SELECT count(*)${sums.map(f => `, total(${column(mine, f)[0]})`).join('')} FROM record r WHERE ${what}`).get(...put));
      return { rows, count: all[0], sum: Object.fromEntries(sums.map((f, i) => [f, Number(all[i + 1].toPrecision(15))])) };
    },
    // Every text this person can see in a kind.
    texts(kind) {
      const [what, put] = condition(kind), fields = Object.entries(say(kind)[0].fields).filter(([, d]) => d.type === 'text');
      return fields.flatMap(([f]) => db.prepare(`SELECT DISTINCT r.data->>'$.${f}' v FROM record r WHERE ${what}`).all(...put)).map(r => r.v ?? '');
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
          && db.prepare(`SELECT 1 FROM record WHERE kind=? AND id<>? AND ${u.map(like).join(' AND ')} LIMIT 1`).get(kind, old?.id ?? '', ...u.map(f => text(next, f))))
          throw new Refused(`There already is one with the same ${u.join(' and ')}.`);
        for (const o of def.noOverlap ?? []) if (!old || [o.from, o.to, ...o.same ?? [], ...Object.keys(o.when ?? {})].some(f => !same(old[f], next[f]))) {
          if (next[o.from] != null && next[o.to] != null && (next[o.from] > next[o.to] || (next[o.from] === next[o.to] && def.fields[o.from].type !== 'date'))) throw new Refused(`"${o.to}" must be after "${o.from}".`);
          const keys = o.same ?? [];
          if (next[o.from] != null && next[o.to] != null && db.prepare(`SELECT * FROM record WHERE kind=? AND id<>? AND data->>'$.${o.from}'<=? AND data->>'$.${o.to}'>=?${keys.map(f => ` AND ${like(f)}`).join('')}`)
            .all(kind, old?.id ?? '', next[o.to], next[o.from], ...keys.map(f => text(next, f))).map(load).some(r => overlap(def, o, next, r)))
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
