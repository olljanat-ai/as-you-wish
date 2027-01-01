// How db.js talks to PostgreSQL.
import pg from 'pg';

const q = name => `"${name}"`;
export async function connect(url, lost) {
  const client = new pg.Client({ connectionString: url, keepAlive: true, query_timeout: 60000, application_name: 'as-you-wish' });
  client.on('error', lost);
  await client.connect();
  client.on('end', () => lost(new Error('the connection was closed')));
  await client.query('SET tcp_keepalives_idle=30; SET tcp_keepalives_interval=10; SET tcp_keepalives_count=3'); // frees the lock soon after a machine has died
  return {
    lock: async () => (await client.query('SELECT pg_try_advisory_lock(20270101) ok')).rows[0].ok,
    async table(name, columns) {
      await client.query(`CREATE TABLE IF NOT EXISTS ${q(name)}(n BIGINT PRIMARY KEY)`);
      for (const c of columns) await client.query(`ALTER TABLE ${q(name)} ADD COLUMN IF NOT EXISTS ${q(c.name)} ${c.type === 'INTEGER' ? 'BIGINT' : 'TEXT'}`);
    },
    rows: async (name, columns, last) => (await client.query(`SELECT row_to_json(x) r FROM ${q(name)} x ORDER BY n ${last ? 'DESC LIMIT 1' : ''}`)).rows.map(x => x.r),
    async write(work) {
      await client.query('BEGIN');
      for (const { name, columns, rows, gone } of work) {
        if (gone.length) await client.query(`DELETE FROM ${q(name)} WHERE n = ANY($1::bigint[])`, [gone]);
        if (rows) await client.query(`INSERT INTO ${q(name)} SELECT * FROM json_populate_recordset(NULL::${q(name)}, $1)
          ON CONFLICT (n) DO UPDATE SET ${columns.map(c => `${q(c.name)}=excluded.${q(c.name)}`)}`, [rows]);
      }
      await client.query('COMMIT');
    },
    ping: () => client.query('SELECT 1'),
    end: () => client.end(),
  };
}
