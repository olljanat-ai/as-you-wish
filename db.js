// All data lives in PostgreSQL. This process works on a copy in memory and sends every change there before it answers anyone.
// So the rules can look at the data without waiting, and a container can be thrown away at any moment.
// shortcut: all records must fit into memory and only one container can run per app; query PostgreSQL directly when either is not enough
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

const q = name => `"${name}"`, pgq = name => q(`app_${name}`); // there, "user" and "record" mean something else
const clean = (key, v) => (typeof v === 'string' ? v.replaceAll('\0', '').toWellFormed() : v); // PostgreSQL refuses these, and one such name must not stop the app

export async function mirror(db, url) {
  if (!url) throw new Error('Set DATABASE_URL, such as postgres://user:password@host/database');
  let closing = false;
  // Without the connection the lock below is gone too. Starting again is the one way to be sure that memory and database are the same.
  const stop = e => { if (closing) return; console.error(`Lost the database, so this server stops and has to be started again: ${e.message}`); process.exit(1); };
  const client = new pg.Client({ connectionString: url, keepAlive: true, query_timeout: 60000, application_name: 'as-you-wish' });
  client.on('error', stop);
  await client.connect();
  client.on('end', () => stop(new Error('the connection was closed')));
  await client.query('SET tcp_keepalives_idle=30; SET tcp_keepalives_interval=10; SET tcp_keepalives_count=3'); // frees the lock soon after a machine has died

  // Two containers would overwrite each other. All writing goes through the connection that holds the lock, so a container that lost it cannot write.
  for (let n = 0; !(await client.query('SELECT pg_try_advisory_lock(20270101) ok')).rows[0].ok; n++) {
    if (!n) console.log('Another container is using this database. Waiting for it to stop.');
    await sleep(500);
  }

  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'`).all().map(({ name }) => ({ name, columns: db.prepare(`PRAGMA table_info(${q(name)})`).all() }));
  for (const { name, columns } of tables) {
    await client.query(`CREATE TABLE IF NOT EXISTS ${pgq(name)}(n BIGINT PRIMARY KEY)`);
    for (const c of columns) await client.query(`ALTER TABLE ${pgq(name)} ADD COLUMN IF NOT EXISTS ${q(c.name)} ${c.type === 'INTEGER' ? 'BIGINT' : 'TEXT'}`);
    // The log is only written here, never read. Its last row is enough to know the next number.
    const { rows } = await client.query(`SELECT row_to_json(x) r FROM ${pgq(name)} x ORDER BY n ${name === 'log' ? 'DESC LIMIT 1' : ''}`);
    db.exec('BEGIN');
    for (const { r } of rows) {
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
    if (!changed.length) return ping ? void await client.query('SELECT 1').catch(stop) : undefined;
    // Everything is taken from memory before the first wait: requests run in one go, so this is always a whole number of them.
    const work = tables.map(({ name, columns }) => {
      const rows = [], gone = [], get = db.prepare(`SELECT rowid n, * FROM ${q(name)} WHERE rowid=?`);
      for (const { n } of changed.filter(c => c.t === name)) { const row = get.get(n); if (row) rows.push(row); else gone.push(n); }
      return { name, columns, rows, gone };
    });
    db.exec('DELETE FROM dirty; DELETE FROM log WHERE rowid < (SELECT max(rowid) FROM log)');
    try {
      await client.query('BEGIN');
      for (const { name, columns, rows, gone } of work) {
        if (gone.length) await client.query(`DELETE FROM ${pgq(name)} WHERE n = ANY($1::bigint[])`, [gone]);
        if (rows.length) await client.query(`INSERT INTO ${pgq(name)} SELECT * FROM json_populate_recordset(NULL::${pgq(name)}, $1)
          ON CONFLICT (n) DO UPDATE SET ${columns.map(c => `${q(c.name)}=excluded.${q(c.name)}`)}`, [JSON.stringify(rows, clean)]);
      }
      await client.query('COMMIT');
    } catch (e) { stop(e); await new Promise(() => {}); }
  }
  let last = Promise.resolve(), next;
  // Resolves when everything that is in memory now is safe. Calls that come while one is being written share the next one.
  const flush = ping => (asked ||= ping === true, next ??= last = last.then(() => { next = null; return write(); }));
  return { flush, close: async () => { await flush(); closing = true; await client.end(); } };
}
