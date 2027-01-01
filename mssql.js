// How db.js talks to Microsoft SQL Server, 2016 or later, and to Azure SQL Database.
import tedious from 'tedious';

const { Connection, Request, TYPES } = tedious, q = name => `[${name}]`, type = c => (c.type === 'INTEGER' ? 'BIGINT' : 'NVARCHAR(MAX)');
export async function connect(url, lost) {
  const u = new URL(url), yes = name => u.searchParams.get(name) === 'true';
  const client = new Connection({ server: u.hostname, authentication: { type: 'default', options: { userName: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } },
    options: { port: Number(u.port || 1433), database: decodeURIComponent(u.pathname.slice(1)), encrypt: u.searchParams.get('encrypt') !== 'false', trustServerCertificate: yes('trustServerCertificate'),
      appName: 'as-you-wish', requestTimeout: 60000, useColumnNames: true, rowCollectionOnRequestCompletion: true } });
  await new Promise((done, fail) => client.connect(e => (e ? fail(e) : done())));
  client.on('error', lost);
  client.on('end', () => lost(new Error('the connection was closed')));
  const query = (text, sent = {}) => new Promise((done, fail) => {
    const request = new Request(text, (e, n, rows) => (e ? fail(e) : done(rows)));
    for (const [name, value] of Object.entries(sent)) request.addParameter(name, TYPES.NVarChar, value, { length: Infinity });
    client.execSql(request);
  });
  return {
    lock: async () => (await query(`DECLARE @r INT; EXEC @r = sp_getapplock @Resource='as-you-wish', @LockMode='Exclusive', @LockOwner='Session', @LockTimeout=0; SELECT @r ok`))[0].ok.value >= 0,
    async table(name, columns) {
      await query(`IF OBJECT_ID('${name}') IS NULL CREATE TABLE ${q(name)}(n BIGINT PRIMARY KEY)`);
      for (const c of columns) await query(`IF COL_LENGTH('${name}', '${c.name}') IS NULL ALTER TABLE ${q(name)} ADD ${q(c.name)} ${type(c)} NULL`);
    },
    // BIGINT comes as text, because not every one fits into a number here. All of ours do.
    rows: async (name, columns, last) => (await query(`SELECT ${last ? 'TOP 1' : ''} * FROM ${q(name)} ORDER BY n ${last ? 'DESC' : ''}`)).map(r => Object.fromEntries([{ name: 'n', type: 'INTEGER' }, ...columns]
      .map(c => [c.name, c.type === 'INTEGER' && r[c.name].value !== null ? Number(r[c.name].value) : r[c.name].value]))),
    async write(work) {
      const sent = {}, steps = work.flatMap(({ name, columns, rows, gone }, i) => {
        const all = [{ name: 'n', type: 'INTEGER' }, ...columns], out = [];
        if (gone.length) { sent[`g${i}`] = JSON.stringify(gone); out.push(`DELETE FROM ${q(name)} WHERE n IN (SELECT CAST(value AS BIGINT) FROM OPENJSON(@g${i}))`); }
        if (rows) {
          sent[`r${i}`] = rows;
          if (name !== 'app_log') out.push(`DELETE FROM ${q(name)} WHERE n IN (SELECT n FROM OPENJSON(@r${i}) WITH (n BIGINT))`);
          out.push(`INSERT INTO ${q(name)}(${all.map(c => q(c.name))}) SELECT ${all.map(c => q(c.name))} FROM OPENJSON(@r${i}) WITH (${all.map(c => `${q(c.name)} ${type(c)}`)})`);
        }
        return out;
      });
      await query(`SET XACT_ABORT ON; BEGIN TRANSACTION; ${steps.join(';\n')}; COMMIT`, sent);
    },
    ping: () => query('SELECT 1'),
    end: () => new Promise(done => { client.on('end', done); client.close(); }),
  };
}
