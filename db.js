// All data lives in PostgreSQL or Microsoft SQL Server. This process works on a copy in memory and sends every change there before it answers anyone.
// So the rules can look at the data without waiting, and a container can be thrown away at any moment.
// shortcut: all records must fit into memory and only one container can run per app; query the database directly when either is not enough
import { setTimeout as sleep } from 'node:timers/promises';

const DRIVERS = { postgres: './postgres.js', postgresql: './postgres.js', mssql: './mssql.js' };
const q = name => `"${name}"`, there = name => `app_${name}`; // there, "user" and "record" mean something else
const clean = (key, v) => (typeof v === 'string' ? v.replaceAll('\0', '').toWellFormed() : v); // databases refuse these, and one such name must not stop the app

export async function mirror(db, url) {
  if (!url) throw new Error('Set DATABASE_URL, such as postgres://user:password@host/database');
  const driver = DRIVERS[url.split(':')[0]];
  if (!driver) throw new Error('DATABASE_URL must begin with postgres:// or mssql://');
  let closing = false;
  // Without the connection the lock below is gone too. Starting again is the one way to be sure that memory and database are the same.
  const stop = e => { if (closing) return; console.error(`Lost the database, so this server stops and has to be started again: ${e.message}`); process.exit(1); };
  const remote = await (await import(driver)).connect(url, stop);

  // Two containers would overwrite each other. All writing goes through the connection that holds the lock, so a container that lost it cannot write.
  for (let n = 0; !await remote.lock(); n++) {
    if (!n) console.log('Another container is using this database. Waiting for it to stop.');
    await sleep(500);
  }

  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'`).all().map(({ name }) => ({ name, columns: db.prepare(`PRAGMA table_info(${q(name)})`).all() }));
  for (const { name, columns } of tables) {
    await remote.table(there(name), columns);
    // The log is only written here, never read. Its last row is enough to know the next number.
    const rows = await remote.rows(there(name), columns, name === 'log');
    db.exec('BEGIN');
    for (const r of rows) {
      const known = columns.filter(c => r[c.name] !== null && !(c.pk && c.type === 'INTEGER')).map(c => c.name); // an INTEGER key is the row number itself
      db.prepare(`INSERT INTO ${q(name)}(rowid${known.map(c => ', ' + q(c)).join('')}) VALUES(?${', ?'.repeat(known.length)})`).run(r.n, ...known.map(c => r[c]));
    }
    db.exec('COMMIT');
  }
  db.exec('CREATE TABLE dirty(t TEXT, n INTEGER, PRIMARY KEY(t, n))');
  for (const { name } of tables) for (const [event, row] of [['INSERT', 'new'], ['UPDATE', 'new'], ['DELETE', 'old']]) {
    if (name === 'log' && event !== 'INSERT') continue; // so nothing here can ever change or remove what has been logged
    db.exec(`CREATE TRIGGER ${q(`${name} ${event}`)} AFTER ${event} ON ${q(name)} BEGIN INSERT OR IGNORE INTO dirty VALUES('${name}', ${row}.rowid); END`);
  }

  let asked = false; // whether to hear from the database even if there is nothing to write
  async function write() {
    const changed = db.prepare('SELECT t, n FROM dirty').all(), ping = asked;
    asked = false;
    if (!changed.length) return ping ? void await remote.ping().catch(stop) : undefined;
    // Everything is taken from memory before the first wait: requests run in one go, so this is always a whole number of them.
    const work = tables.map(({ name, columns }) => {
      const rows = [], gone = [], get = db.prepare(`SELECT rowid n, * FROM ${q(name)} WHERE rowid=?`);
      for (const { n } of changed.filter(c => c.t === name)) { const row = get.get(n); if (row) rows.push(row); else gone.push(n); }
      return { name: there(name), columns, rows: rows.length && JSON.stringify(rows, clean), gone };
    }).filter(w => w.rows || w.gone.length);
    db.exec('DELETE FROM dirty; DELETE FROM log WHERE rowid < (SELECT max(rowid) FROM log)');
    try { await remote.write(work); } catch (e) { stop(e); await new Promise(() => {}); }
  }
  let last = Promise.resolve(), next;
  // Resolves when everything that is in memory now is safe. Calls that come while one is being written share the next one.
  const flush = ping => (asked ||= ping === true, next ??= last = last.then(() => { next = null; return write(); }));
  return { flush, close: async () => { await flush(); closing = true; await remote.end(); } };
}
