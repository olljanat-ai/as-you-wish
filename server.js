// The fixed part: who you are, which version you get, and what it takes for a change to reach everyone.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { EMPTY, apply, names, review, taken, think } from './ai.js';
import { colours, image } from './brand.js';
import { mirror } from './db.js';
import { readApp, repository } from './git.js';
import { mayRead, metrics } from './health.js';
import { mail, send as post } from './mail.js';
import { Refused, due, facts, news as messages, own, same, samples } from './rules.js';
import { connect, mismatch, read, readTest } from './sources.js';
import { begin, finish, sso } from './sso.js';
import { access, open } from './store.js';
import { styles, usesTailwind } from './tailwind.js';

const FILES_OF_APP = process.env.APP_DIR ?? import.meta.dirname; // where app/ and sources/ are: what the repository of this app adds to the framework
const sources = await connect(join(FILES_OF_APP, 'sources'));
const db = open();
db.exec(`
  CREATE TABLE IF NOT EXISTS user(id TEXT PRIMARY KEY, name TEXT NOT NULL, roles TEXT NOT NULL, version INTEGER, gone INTEGER NOT NULL DEFAULT 0, sub TEXT, own INTEGER, email TEXT, quiet INTEGER);
  CREATE TABLE IF NOT EXISTS outbox(user TEXT NOT NULL, line TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reminded(what TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS reminded_what ON reminded(what);
  CREATE TABLE IF NOT EXISTS session(hash TEXT PRIMARY KEY, user TEXT NOT NULL, link INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS version(id INTEGER PRIMARY KEY, parent INTEGER, source INTEGER, user TEXT, request TEXT NOT NULL, state TEXT NOT NULL, app TEXT,
    note TEXT, problems TEXT NOT NULL DEFAULT '[]', reports TEXT NOT NULL DEFAULT '[]', tries INTEGER NOT NULL DEFAULT 0, started INTEGER, seen INTEGER NOT NULL DEFAULT 0, need TEXT, own INTEGER, shown TEXT);
  CREATE TABLE IF NOT EXISTS support(version INTEGER NOT NULL, user TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS live(version INTEGER NOT NULL, user TEXT, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS spent(month TEXT NOT NULL, version INTEGER NOT NULL, user TEXT NOT NULL, cost INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reader(id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL, may TEXT NOT NULL, at TEXT NOT NULL, used TEXT);
  CREATE TABLE IF NOT EXISTS setting(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
const { flush, close } = await mirror(db, process.env.DATABASE_URL);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);

// ---- People. There are no passwords: they sign in with their company account, or with a link that works once. Both turn into a session cookie.

const MINUTE = 60e3, DAY = 1440 * MINUTE, SESSION = 30 * DAY;
// session.link: 0 is a session, 1 a link, 2 a session from the company account, 3 the key for someone's own AI tool. Number 2 ends after 12 hours however much it is used, so whoever leaves the company is out.
const COMPANY = DAY / 2;
const hash = token => createHash('sha256').update(String(token)).digest('hex');
const token = (user, link, lasts) => {
  const t = randomBytes(32).toString('base64url');
  run('DELETE FROM session WHERE expires<?', Date.now());
  run('INSERT INTO session VALUES(?,?,?,?)', hash(t), user, link, Date.now() + lasts);
  return t;
};
const person = u => u && { ...u, roles: JSON.parse(u.roles), gone: !!u.gone };
const user = id => person(one('SELECT * FROM user WHERE id=?', id));
const people = () => all('SELECT * FROM user').map(person);
const named = list => list.map(({ id, name, gone }) => ({ id, name, gone }));
const addUser = (name, roles, sub = null) => { const id = randomUUID(); run('INSERT INTO user(id, name, roles, sub) VALUES(?,?,?,?)', id, name, JSON.stringify(roles), sub); return id; };
const isOwner = me => me.roles.includes('owner');

// Roles that come with a group of the company. They are looked at again at every sign-in, so they end at most 12 hours after the group does.
// The last owner stays one: otherwise a mistake in the directory could leave the app without any.
const withGroups = (u, groups, boss) => {
  const map = setting('groups') ?? {}, roles = new Set(u.roles);
  for (const [role, from] of Object.entries(map)) if (from.length) { if (groups.some(g => from.includes(g))) roles.add(role); else if (role !== 'owner' || people().some(p => p.id !== u.id && !p.gone && isOwner(p))) roles.delete(role); }
  if (boss) roles.add('owner');
  return [...roles];
};

// ---- Versions. A version is a row that builds on a parent. Releasing, undoing and going back only move pointers:
// `live` is what everybody has, and user.version is what one person has instead.

const version = id => one('SELECT * FROM version WHERE id=?', Number(id));
const app = id => JSON.parse(version(id).app);
const live = () => one('SELECT version FROM live ORDER BY rowid DESC LIMIT 1').version;
// A version and everything it builds on, newest first. Ids do not tell the order: a wish can be built again long after it was made.
const line = id => all(`WITH RECURSIVE up(id, parent, depth) AS (SELECT id, parent, 0 FROM version WHERE id=? UNION ALL SELECT v.id, v.parent, depth+1 FROM version v JOIN up ON v.id=up.parent)
  SELECT v.id, v.user, v.request, v.reports FROM up JOIN version v USING(id) ORDER BY depth`, id ?? 0);
const includes = (id, earlier) => line(id).some(v => v.id === earlier);
const since = (id, base) => { const known = new Set(line(base).map(v => v.id)); return line(id).filter(v => !known.has(v.id)).reverse(); };
const pending = u => since(u.version, live()).filter(v => v.user === u.id);
// Can be shared as it is: nothing everybody has is missing, and nothing of someone else's that the owner took back is in it.
const fits = id => includes(id, live()) && since(id, live()).every(v => v.user === version(id).user);
const addVersion = v => run(`INSERT INTO version(${Object.keys(v)}) VALUES(${Object.keys(v).map(() => '?')})`, ...Object.values(v)).lastInsertRowid;

// A wish others may see: version.shown is the text they see. It differs from the request when this was built again together with a wish that is private.
const WAITING = ['queued', 'building', 'checking', 'source', 'done'];
const shownBy = u => all(`SELECT * FROM version WHERE user=? AND shown IS NOT NULL AND state IN (${WAITING.map(s => `'${s}'`)}) ORDER BY id`, u.id).filter(v => !v.source || v.state === 'done').filter(v => v.state !== 'done' || pending(u).some(p => p.id === v.id));
// A version holds all wishes before it as well, so others can try it only if none of those is private.
const whole = v => v.state === 'done' && since(v.id, live()).every(x => { const { request, shown } = version(x.id); return request === shown; });
const supporters = id => one('SELECT count(*) n FROM support s JOIN user u ON u.id=s.user WHERE s.version=? AND NOT u.gone', id).n;
const tryable = (me, v) => { const u = user(v.user); return !!u && !u.gone && shownBy(u).some(s => s.id === v.id) && whole(v); };

// `made`: it is opened without any real records.
const openable = (me, id, made) => {
  const v = version(id);
  if (!v?.app || !(v.user === me.id || isOwner(me) || (made && tryable(me, v)) || one('SELECT 1 FROM live WHERE version=?', v.id))) throw new Refused('There is no such version.');
  return v;
};
// The models of all versions anyone has used or is about to: those its author had or `id` builds on, and the private ones of other people.
const models = (id, author) => {
  const base = new Set(line(id).map(v => v.id)), mine = [], theirs = [];
  for (const v of all(`SELECT id, user, app->'$.model' model FROM version WHERE state IN ('done', 'declined') OR state='checking' AND user<>?`, author))
    (base.has(v.id) || v.user === author ? mine : theirs).push(JSON.parse(v.model));
  return { mine, theirs };
};
// Starts wishes over, on top of what their author has by now. A rebuild is dropped instead: advance() makes a new one if it is still needed.
const restart = (who, states, id = null) => run(`UPDATE version SET state=CASE WHEN source IS NULL THEN 'queued' ELSE 'dropped' END, tries=0, problems='[]', seen=0
  WHERE user=? AND state IN (${states}) AND id=ifnull(?, id)`, who, id);

// A person whose private changes everybody has by now is back on everybody's version.
const rejoin = u => { if (u.version && !pending(u).length) { run('UPDATE user SET version=NULL WHERE id=?', u.id); u.version = null; } };

// What owners have set under Manage.
const setting = name => { const s = one('SELECT value FROM setting WHERE name=?', name); return s && JSON.parse(s.value); };
const set = (name, value) => { run('INSERT INTO setting VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value', name, JSON.stringify(value)); };

const brand = () => setting('brand') ?? {};

// What the AI costs, in millionths of a dollar. Every call counts, also those that came to nothing.
const month = () => new Date().toISOString().slice(0, 7);
const spent = id => one('SELECT ifnull(sum(cost), 0) n FROM spent WHERE month=? AND user=ifnull(?, user)', month(), id ?? null).n;
// Whose limit for this month is used up, if any. A wish the AI is working on is finished, so the last one can go a little over it.
const broke = me => { const { app: whole, person: each } = setting('limits') ?? {}; return whole != null && spent() >= whole * 1e6 ? 'app' : each != null && spent(me.id) >= each * 1e6 ? 'person' : null; };

// The AI tool of a person, such as Claude Code or Codex, on their own computer and with their own subscription: user.own is 1 when an owner allows it, and 2 when the person has switched it on.
// Their wishes then wait for it and never go to the AI of the app. It is asked over a connection it opens itself and learns nothing but the texts the AI gets.
const helpers = new Map(); // person: { seen, job, give }
const helper = id => helpers.get(id) ?? helpers.set(id, { seen: 0 }).get(id);
const here = id => Date.now() - helper(id).seen < 60000;
const askOwn = id => text => new Promise((done, fail) => { const h = helper(id); h.job?.fail(new Refused('This was started over.')); h.job = { id: randomUUID(), ...text, done, fail }; h.give?.(); });
async function work(u, { id, answer, error }, res) {
  const h = helper(u.id), job = h.job;
  h.seen = Date.now();
  if (job && id === job.id) { h.job = null; if (typeof answer === 'string') job.done(answer); else job.fail(new Refused(`The AI on your computer could not do this: ${String(error).slice(0, 300)}`)); }
  h.give?.();
  if (!h.job) await new Promise(done => { const t = setTimeout(done, 20000); h.give = () => { clearTimeout(t); done(); }; res.on('close', h.give); });
  h.give = null;
  h.seen = Date.now();
  return h.job ? { id: h.job.id, system: h.job.system, prompt: h.job.prompt } : {};
}

// Gives a person's next wish to the AI. One at a time per person, always on top of what everybody has by now.
function advance(me) {
  rejoin(me);
  if (one(`SELECT 1 FROM version WHERE user=? AND state IN ('building', 'checking')`, me.id)) return;
  if (me.own !== 2 && broke(me)) return;
  const base = live(), started = Date.now();
  // Everybody's version moved on under a private one. Code is not merged: the same wishes are built again on the new version.
  if (me.version && !fits(me.version) && !one(`SELECT 1 FROM version WHERE parent=? AND source=? AND state<>'dropped'`, base, me.version))
    return void build(addVersion({ user: me.id, request: pending(me).map(v => v.request).join('\n\n'), reports: JSON.stringify(pending(me).flatMap(v => JSON.parse(v.reports))),
      shown: pending(me).map(v => version(v.id).shown).filter(Boolean).join('\n\n') || null, parent: base, source: me.version, state: 'building', app: version(base).app, started }));
  const next = one(`SELECT id FROM version WHERE user=? AND state='queued' ORDER BY id LIMIT 1`, me.id);
  if (!next) return;
  const parent = me.version ?? base;
  run(`UPDATE version SET state='building', parent=?, app=?, started=? WHERE id=?`, parent, version(parent).app, started, next.id);
  build(next.id);
}

const calls = { ok: 0, failed: 0, last: null }; // to the AI, since this process started

// One round with the AI. Everything it needs is in the row, so a restart of the server simply runs it again.
async function build(id) {
  const v = version(id), ownAi = user(v.user).own === 2 && askOwn(v.user), base = app(v.parent), draft = JSON.parse(v.app);
  const settle = (state, note) => run('UPDATE version SET state=?, note=? WHERE id=?', state, note, id);
  // While the AI was busy, the person may have undone what this builds on, or the owner may have declined it.
  const obsolete = () => { const now = version(id); return now.state !== 'building' || now.started !== v.started; };
  run('UPDATE version SET own=? WHERE id=?', ownAi || v.own ? 1 : null, id);
  try {
    const answer = await think({ mine: ownAi, app: draft, previous: v.source && app(v.source), wishes: line(v.parent).reverse().map(x => x.request).filter(Boolean),
      taken: taken(base, models(v.parent, v.user).theirs), request: v.request, problems: JSON.parse(v.problems), sources,
      paid: cost => run('INSERT INTO spent VALUES(?,?,?,?)', month(), id, v.user, cost) });
    calls.ok++; calls.last = Date.now();
    if (obsolete()) return;
    const result = apply(draft, answer);
    // Nothing is connected because someone wished for it. The wish waits until an owner has decided.
    if (result.need && !v.source) { run('UPDATE version SET need=? WHERE id=?', result.need, id); return settle('source', result.note ?? 'This needs data from another system.'); }
    run('UPDATE version SET app=?, note=?, tries=tries+1 WHERE id=?', JSON.stringify(result.app), result.note ?? v.note ?? 'Done.', id);
    if (!result.changed && !v.tries) {
      if (v.source) run('UPDATE user SET version=NULL WHERE id=? AND version=?', v.user, v.source); // everybody's version already does what this person wanted
      return settle('answered', result.note ?? 'The AI had no answer to this.');
    }
    // Looked up again after the wait: two people must never end up with the same new name, or one could read what the other keeps under it.
    const { mine, theirs } = models(v.parent, v.user), bad = [...result.bad, ...review(result.app, base, mine, theirs, sources)];
    if (bad.length) retry(id, bad); else run(`UPDATE version SET state='checking', problems='[]' WHERE id=?`, id);
  } catch (e) {
    if (!(e instanceof Refused)) calls.failed++;
    if (obsolete()) return;
    if (!(e instanceof Refused)) console.error(e);
    settle('failed', e instanceof Refused ? e.message : 'The AI could not be reached. The owner can find the reason in the server log.');
  } finally { tell(v.user); }
}
function retry(id, problems) {
  if (version(id).tries >= 4) return run(`UPDATE version SET state='failed', note=? WHERE id=?`, `This did not pass its checks: ${problems[0]}`, id);
  run(`UPDATE version SET state='building', problems=? WHERE id=?`, JSON.stringify(problems), id);
  build(id);
}

// ---- What a signed-in person can ask for. Each function gets who is asking and what they sent.

// Whose rules count while someone uses a model: its own and those of everybody's version. For a name everybody's version has dropped,
// the last shared version that had it still decides. Otherwise a private version could bring the name back and open up the old data.
function judges(model) {
  const left = new Set(names(model).map(n => n[0])), models = [model];
  for (const shared of all(`SELECT v.app->'$.model' model FROM live JOIN version v ON v.id=live.version ORDER BY live.rowid DESC`).map(l => JSON.parse(l.model))) {
    const kinds = {};
    for (const [n] of names(shared)) if (left.delete(n)) { const kind = n.split('.')[0]; kinds[kind] = shared.kinds[kind]; }
    if (Object.keys(kinds).length) models.push({ kinds });
  }
  // Nobody entered these records here, so what is in them may be news to everyone. Until an owner has shared a version with it, only owners see it.
  for (const kind of held(model)) models.push({ kinds: { [kind]: { ...model.kinds[kind], read: [{ who: 'role:owner' }] } } });
  return models;
}
// Kinds filled by another system, now or earlier, and those of them with something in them that no shared version has had.
const sourced = kind => !!own(sources, kind) || !!one(`SELECT 1 FROM record WHERE kind=? AND by=''`, kind);
function held(model) {
  const shared = new Set(all(`SELECT DISTINCT v.app->'$.model' model FROM live JOIN version v ON v.id=live.version`).flatMap(l => names(JSON.parse(l.model)).map(n => n[0])));
  return [...new Set(names(model).filter(([n]) => !shared.has(n)).map(([n]) => n.split('.')[0]))].filter(sourced);
}
const law = new Map(); // what judges() says about every version in use; emptied when everybody's version changes
const lawOf = id => { if (!law.has(id)) { const { model } = app(id); law.set(id, id === live() ? [model] : judges(model)); } return law.get(id); };

// Copies to try versions on. The same rules count there, so no version shows anyone more real data before it is shared.
const copies = new Map();
const drop = key => { copies.get(key)?.db.close(); copies.delete(key); };
const reach = (me, on) => {
  if (!on) return access({ db, me, people: people(), models: lawOf(me.version ?? live()) });
  const copy = copies.get(on.id);
  if (copy?.for !== me.id) throw new Refused('This copy is gone. Open it again.');
  return access({ ...copy, me: copy.real ? me : copy.people.find(p => p.id === on.as) ?? copy.people[0] }); // real data only ever as yourself
};
let tick = Date.now(); // changes whenever any record does
const text = (s, max) => { s = typeof s === 'string' ? s.trim() : ''; if (!s || s.length > max) throw new Refused(`Write something, up to ${max} characters.`); return s; };
// People describe a problem with what they see on the screen. This finds the names and whole texts in a wish that are stored here, as far as they can see them.
const plain = s => ` ${s.match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? ''} `;
const storedIn = (wish, me) => {
  const data = reach(me), { kinds } = lawOf(me.version ?? live())[0], all = plain(wish);
  const texts = Object.keys(kinds).flatMap(kind => data.texts(kind));
  return [...new Set([...people().map(p => p.name), ...texts])].filter(v => v !== 'Owner' && plain(v).length > 4 && all.includes(plain(v)));
};
const someone = id => { const u = user(String(id)); if (!u || u.gone) throw new Refused('There is no such person.'); return u; };
// An owner can hand out the roles of their own private version too. Nobody else's version knows them yet, so they give nothing until it is shared.
const roles = me => [...new Set(['owner', ...lawOf(live())[0].roles, ...lawOf(me.version ?? live())[0].roles])];
// What a browser reports names a line of the script by its number. What the line says comes from here, so a report cannot pass off anything else as code.
const quote = (text, id) => {
  const lines = app(id).js.split(/\r\n?|\n/);
  return text.replace(/line (\d+) of the script/g, (s, n) => { const line = lines[n - 1]?.trim(); return line ? `${s} (${line.slice(0, 200)})` : 'the script'; });
};
const draftOf = v => `${v.started}.${v.tries}`; // the same row holds a new draft after every round with the AI

// Every open page keeps one connection, over which it only hears that something has changed: `tick` for records, `state` for the rest. It then asks as before,
// so nothing is decided here. Pages also ask by themselves once a minute, and more often when something on the way blocks this connection.
const pages = new Set(), news = { tick: false, all: false, users: new Set() };
let telling;
// `who`: 'tick', 'all', or the person whose wishes moved on. Owners see everybody's wishes.
// Every change makes all open pages read again. With very many records that is work, so the more of it there was, the longer the next change waits to be told: reading for others takes a quarter of the time at most.
let listing = 0, told = 0, later;
function changed() {
  tick++;
  later ??= setTimeout(() => { later = null; told = Date.now(); listing = 0; tell('tick'); }, Math.max(0, told + Math.min(4 * listing, MINUTE) - Date.now()));
}
function tell(who) {
  if (who === 'tick') news.tick = true; else if (who === 'all') news.all = true; else news.users.add(who);
  telling ??= setTimeout(async () => {
    telling = null;
    const { tick: records, all: everyone, users } = { ...news, users: new Set(news.users) };
    Object.assign(news, { tick: false, all: false }); news.users.clear();
    await flush(); // nobody hears of anything that could still be lost
    hangUp();
    for (const p of pages) {
      if (everyone || users.has(p.user) || users.size && isOwner(user(p.user))) p.res.write('event: state\ndata: \n\n');
      if (records) p.res.write(`event: tick\ndata: ${tick}\n\n`);
    }
  }, 50);
}
const hang = p => { pages.delete(p); p.res.end(); }; // writing to one that has ended would stop the server
// A connection must not outlive the session it was opened with.
const hangUp = () => { for (const p of pages) if (!one('SELECT 1 FROM session WHERE hash=? AND expires>?', p.session, Date.now())) hang(p);
  for (const [id, h] of helpers) if (!one('SELECT 1 FROM session WHERE user=? AND link=3 AND expires>?', id, Date.now())) h.give?.(); };
setInterval(() => { hangUp(); for (const p of pages) p.res.write('event: beat\ndata: \n\n'); }, 25000).unref();
function listen(req, res, me) {
  const page = { res, user: me.id, session: hash(crumb(req, cookie(req))) }, mine = [...pages].filter(p => p.user === me.id);
  if (mine.length >= 20) hang(mine[0]);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' });
  res.write('event: beat\ndata: \n\n');
  pages.add(page);
  res.on('close', () => pages.delete(page));
}

// ---- Messages. Only the version everyone has sends any, so an owner has approved each of them. Trying something on a copy never does.

const WAIT = Number(process.env.MAIL_WAIT ?? 60) * 1000; // so that ten changes become one email
function notify(kind, id, n, but) {
  if (!mail) return;
  for (const p of people()) if (!p.gone && p.email && !p.quiet && p.id !== but && access({ db, me: p, people: people(), models: lawOf(live()) }).hears(kind, id, n)) run('INSERT INTO outbox VALUES(?,?,?)', p.id, n.text, Date.now());
}
const day = (now, days) => new Date(Number(now) + days * DAY).toISOString().slice(0, 10); // roughly, `due` knows exactly
function remind() {
  const now = new Date();
  run('DELETE FROM reminded WHERE at<?', now - 3 * DAY); // none is due for longer than a day
  for (const [kind, def] of Object.entries(lawOf(live())[0].kinds)) if (def.notify?.some(n => n.before !== undefined))
    for (const r of all(`SELECT id, by, data FROM record WHERE kind=? AND (${def.notify.filter(n => n.before !== undefined).map(n => `data->>'$.${n.before}' BETWEEN '${day(now, n.days - 3)}' AND '${day(now, n.days + 3)}'`).join(' OR ')})`, kind)) for (const [n, what] of due(def, { ...JSON.parse(r.data), id: r.id, by: r.by }, now))
      if (!one('SELECT 1 FROM reminded WHERE what=?', what)) { run('INSERT INTO reminded VALUES(?,?)', what, Number(now)); notify(kind, r.id, n); }
}
let posting;
async function deliver() {
  if (posting) return;
  posting = true;
  try {
    remind();
    for (const { user: id, last } of all('SELECT user, max(rowid) last FROM outbox GROUP BY user HAVING min(at)<?', Date.now() - WAIT)) {
      const u = user(id), lines = [...new Set(all('SELECT line FROM outbox WHERE user=? AND rowid<=? ORDER BY rowid', id, last).map(l => l.line))];
      if (!u || u.gone || u.quiet || !u.email || await post(u.email, brand().name || lawOf(live())[0].name, lines)) run('DELETE FROM outbox WHERE user=? AND rowid<=?', id, last);
      // shortcut: what cannot be sent for two days is dropped; keep it longer when a mail server is ever away for that long
      else run('DELETE FROM outbox WHERE user=? AND at<?', id, Date.now() - 2 * DAY);
      await flush();
    }
  } catch (e) { console.error(e); } finally { posting = false; }
}

const api = {
  state(me) {
    advance(me);
    const now = live(), mine = me.version ?? now, first = which => one(`SELECT * FROM version WHERE user=? AND ${which} ORDER BY id LIMIT 1`, me.id);
    const job = first(`state IN ('building', 'checking')`), result = first(`state IN ('done', 'answered', 'failed', 'declined', 'source') AND NOT seen`);
    return {
      me: { id: me.id, name: me.name, roles: me.roles }, people: named(people()), name: brand().name || lawOf(mine)[0].name, brand: brand().v ?? 0, logo: !!brand().logo, version: mine, personal: !!me.version, tick, sso, held: me.version && !isOwner(me) ? held(app(mine).model) : [],
      mail: mail && { address: me.email, on: !me.quiet, fixed: !!sso },
      own: me.own && { on: me.own === 2, here: here(me.id) }, broke: me.own === 2 ? null : broke(me), queued: one(`SELECT COUNT(*) n FROM version WHERE user=? AND state='queued'`, me.id).n,
      job: job && { id: job.id, state: job.state, draft: draftOf(job), request: job.request, again: job.tries > 0, update: !!job.source, seconds: Math.round((Date.now() - job.started) / 1000) },
      result: result && { id: result.id, state: result.state, request: result.request, note: result.note, update: !!result.source },
      mine: [...pending(me), ...all(`SELECT id, request FROM version WHERE user=? AND state IN ('queued', 'building', 'checking', 'source') AND source IS NULL ORDER BY id`, me.id)].map(v => [v, version(v.id).shown]).map(([v, shown]) => ({ version: v.id, request: v.request, shown: !!shown, part: shown && shown !== v.request ? shown : undefined, supporters: supporters(v.id) })),
      others: people().filter(p => !p.gone && p.id !== me.id).flatMap(p => shownBy(p).map(v => ({ version: v.id, name: p.name, request: v.shown, supporters: supporters(v.id), mine: !!one('SELECT 1 FROM support WHERE version=? AND user=?', v.id, me.id), ready: whole(v) }))),
      owner: isOwner(me) && {
        roles: roles(me),
        readers: all('SELECT id, name, may, at, used FROM reader ORDER BY at').map(r => ({ ...r, may: JSON.parse(r.may) })), kinds: Object.fromEntries(Object.entries(lawOf(now)[0].kinds).map(([k, d]) => [k, [...Object.keys(d.fields), 'by', 'at']])),
        people: people().filter(p => !p.gone).map(({ id, name, roles, own }) => ({ id, name, roles, own: !!own })),
        removed: people().filter(p => p.gone).map(({ id, name }) => ({ id, name })),
        groups: sso ? setting('groups') ?? {} : undefined, mail: mail && { error: mail.error }, messages: Object.values(lawOf(now)[0].kinds).some(d => d.notify?.length), look: { name: brand().name ?? '', color: brand().color ?? null }, git: git.status, limits: setting('limits') ?? {}, spent: { month: month(), all: spent(), people: people().map(p => ({ name: p.name, cost: spent(p.id) })).filter(p => p.cost) },
        sources: Object.values(sources).map(({ name, about, at, error, rows, test, testError }) => ({ name, about, at, error, rows, test: test.length, testError })),
        wanted: all(`SELECT v.id version, v.request, v.need, u.name FROM version v JOIN user u ON u.id=v.user WHERE v.state='source' AND NOT u.gone ORDER BY v.id`),
        // Everything a person got to tell the AI is shown word for word, check reports included: it is the only way in for a hidden instruction.
        waiting: people().filter(p => pending(p).length).map(p => ({ supporters: Math.max(...pending(p).map(v => supporters(v.id))), user: p.id, name: p.name, version: p.version, ready: fits(p.version), own: pending(p).some(v => version(v.id).own), note: version(p.version).note,
          cost: pending(p).reduce((sum, v) => sum + one('SELECT ifnull(sum(cost), 0) n FROM spent WHERE version=?', v.id).n, 0), requests: pending(p).map(v => v.request), reports: pending(p).flatMap(v => JSON.parse(v.reports)), ...difference(p.version, now) })).sort((a, b) => b.supporters - a.supporters),
        history: all('SELECT version, user, at FROM live ORDER BY rowid DESC LIMIT 50').map((l, i, a) => ({ version: l.version, at: l.at, by: l.user && user(l.user).name,
          requests: a[i + 1] ? since(l.version, a[i + 1].version).map(v => v.request) : [] })),
      },
    };
  },

  list(me, { kind, ask, on }) {
    const began = performance.now(), got = reach(me, on).list(kind, ask);
    listing += performance.now() - began;
    return { ...got, people: named(on ? copies.get(on.id).people : people()), tick };
  },
  save(me, { kind, record, on }) {
    const load = id => { const r = one('SELECT * FROM record WHERE id=?', String(id ?? '')); return r && { ...JSON.parse(r.data), id: r.id, by: r.by }; }, old = on ? null : load(record?.id);
    const saved = reach(me, on).save(kind, record);
    if (on) return saved;
    changed();
    const def = own(lawOf(live())[0].kinds, kind);
    if (def) for (const n of messages(def, old, load(saved.id))) notify(kind, saved.id, n, me.id);
    return saved;
  },
  remove: (me, { kind, id, on }) => { reach(me, on).remove(kind, id); if (!on) changed(); },

  // Answers with what is `stored` instead, if the wish would show any of that to the AI and the person has not said that they are `sure`.
  ask(me, { request, sure }) {
    if (one(`SELECT COUNT(*) n FROM version WHERE user=? AND state='queued'`, me.id).n >= 10) throw new Refused('Ten wishes are waiting already. Let some of them finish first.');
    // When the AI only answered last time, it may have asked something. What was said then is part of this wish, for the AI and for the owner.
    const last = one(`SELECT * FROM version WHERE user=? AND state<>'dropped' ORDER BY id DESC LIMIT 1`, me.id), wish = quote(text(request, 20000), me.version ?? live()), stored = sure ? [] : storedIn(wish, me);
    if (stored.length) return { stored: stored.slice(0, 5) };
    const said = last?.state === 'answered' && !last.source ? `${last.request}\n\nThe AI answered: ${last.note}\n\n` : '';
    addVersion({ user: me.id, request: (said.length < 20000 ? said : '') + wish, state: 'queued' });
    advance(me);
  },
  // The browser of the person who will get the version has tried it. Lying here only breaks the liar's own app: an owner's browser checks again before sharing.
  // `stop`: it failed on real records only, and the person does not want the AI to hear about it.
  checked(me, { id, draft, failures, stop }) {
    const v = version(id);
    if (v?.user !== me.id || v.state !== 'checking' || draftOf(v) !== draft || !Array.isArray(failures)) return;
    if (stop) return void run(`UPDATE version SET state='failed', note='It works with made-up records, but not with yours.' WHERE id=?`, v.id);
    const bad = failures.slice(0, 10).map(f => quote(String(f).slice(0, 1500), v.id));
    if (bad.length) { run('UPDATE version SET reports=? WHERE id=?', JSON.stringify([...JSON.parse(v.reports), ...bad]), v.id); return void retry(v.id, bad); }
    run(`UPDATE version SET state='done', seen=? WHERE id=?`, v.source ? 1 : 0, v.id);
    if (v.source) for (const p of pending(me)) run('UPDATE support SET version=? WHERE version=? AND user NOT IN (SELECT user FROM support WHERE version=?)', v.id, p.id, v.id);
    run('UPDATE user SET version=? WHERE id=?', v.id, me.id);
  },
  // Nobody sees a wish of someone else unless they show it, one at a time.
  show(me, { version: id, shown }) {
    const v = version(id);
    if (v?.user !== me.id || !WAITING.includes(v.state)) throw new Refused('There is no such wish.');
    run('UPDATE version SET shown=? WHERE id=?', shown ? v.request : null, v.id);
    tell('all');
  },
  support(me, { version: id, on }) {
    const v = version(id);
    if (v?.user === me.id) throw new Refused('This is your own wish.');
    if (!v?.user || user(v.user).gone || !shownBy(user(v.user)).some(s => s.id === v.id)) throw new Refused('There is no such wish.');
    run('DELETE FROM support WHERE version=? AND user=?', v.id, me.id);
    if (on) run('INSERT INTO support VALUES(?,?)', v.id, me.id);
    tell('all');
  },
  ok: (me, { id }) => { run('UPDATE version SET seen=1 WHERE id=? AND user=?', Number(id), me.id); },
  again: (me, { id }) => { restart(me.id, `'failed'`, Number(id)); },
  undo(me) {
    if (!me.version) return;
    run('UPDATE version SET seen=1 WHERE id=?', me.version);
    run('UPDATE user SET version=? WHERE id=?', version(me.version).parent, me.id);
    restart(me.id, `'building', 'checking'`);
  },
  // The key works for this one person's wishes only. Whoever has it can read them and answer in place of the AI, but never reaches a record.
  own(me, { on }) {
    if (!me.own) throw new Refused('An owner has to allow this first.');
    run('DELETE FROM session WHERE user=? AND link=3', me.id);
    run('UPDATE user SET own=? WHERE id=?', on ? 2 : 1, me.id);
    if (!on) restart(me.id, `'building'`);
    return on && { key: token(me.id, 3, sso ? COMPANY : SESSION) };
  },
  mail(me, { address, on }) {
    if (address !== undefined) {
      if (sso) throw new Refused('The address comes from your company account.');
      if (address && !(String(address).length < 200 && /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(address))) throw new Refused('This is not an email address.');
      run('UPDATE user SET email=? WHERE id=?', address || null, me.id);
    }
    if (on !== undefined) run('UPDATE user SET quiet=? WHERE id=?', on ? null : 1, me.id);
  },
  leave: me => { run('DELETE FROM session WHERE user=?', me.id); },

  // A copy has today's records if it is `real`, made-up ones if it is `filled`, and none otherwise. Test data of other systems is in both of the last two.
  // shortcut: copies all records into memory; copy the newest only when that takes too long
  copy(me, { version: id, filled, ...sent }) {
    const v = openable(me, id, !sent.real), { model, checks } = JSON.parse(v.app), key = randomUUID(), real = !!sent.real;
    const fakes = ['member', 'other', 'owner', ...model.roles].map(p => ({ id: p, name: p[0].toUpperCase() + p.slice(1), roles: ['member', 'other'].includes(p) ? [] : [p] }));
    if (filled) fakes.push({ id: 'gone', name: 'Someone who left', roles: [], gone: true });
    const tests = Object.fromEntries(Object.values(sources).filter(s => s.test.length).map(s => [s.name, s.test]));
    const records = real ? db.prepare('SELECT * FROM record').iterate()
      : filled ? samples(model, all(`SELECT DISTINCT app->'$.model' model FROM version WHERE state IN ('done', 'declined')`).map(x => JSON.parse(x.model)), fakes, tests) : Object.keys(model.kinds).flatMap(k => own(tests, k) ?? []);
    // Someone can have the app open on several devices, and each of them tries the version on copies of its own.
    for (const [old] of [...copies].filter(([, c]) => c.for === me.id && c.real === real).slice(0, real ? -3 : -20)) drop(old);
    // Large copies of everyone together must not fill the memory.
    const large = [...copies].filter(([, c]) => c.real), size = one('SELECT count(*) n FROM record').n;
    if (real) for (const [old] of large.slice(0, Math.max(0, large.length + 1 - Math.max(2, Math.floor(1e6 / (size + 1)))))) drop(old);
    copies.set(key, { for: me.id, real, db: open(records), people: real ? people() : fakes, models: real ? judges(model) : [model] });
    setTimeout(drop, 30 * MINUTE, key).unref();
    return { id: key, checks, people: real ? undefined : fakes };
  },
};

// What an owner approves: the rules and checks a version changes, and what is already stored in its new parts,
// because that may have been put there under looser rules than the ones proposed now.
function difference(id, base) {
  const a = app(id), b = app(base), known = new Set(names(b.model).map(n => n[0]));
  const lines = x => [...facts(x.model), ...Object.entries(x.checks).map(([n, steps]) => `Checked: ${n} — ${steps.map(s => s.join(' ')).join(' · ')}`)], after = lines(a), before = lines(b);
  const early = names(a.model).map(([n]) => [n, ...n.split('.')]).filter(([n, kind, field]) => !known.has(n) && (!field || known.has(kind)) && !sourced(kind))
    .map(([n, kind, field]) => [n, one(`SELECT COUNT(*) n FROM record WHERE kind=?${field ? ` AND data->>'$.${field}' IS NOT NULL` : ''}`, kind).n]).filter(x => x[1]).map(x => x.join(': '));
  return { added: after.filter(l => !before.includes(l)), removed: before.filter(l => !after.includes(l)), early };
}

// Only owners can do these, and the log keeps who did what.
const owners = {
  share(me, { version: id }) {
    if (version(id)?.state !== 'done') throw new Refused('There is no such version.');
    if (!one('SELECT 1 FROM live WHERE version=?', Number(id)) && !fits(id)) throw new Refused('This version is being brought up to date first. Try again in a moment.');
    run('INSERT INTO live VALUES(?,?,?)', Number(id), me.id, new Date().toISOString());
    law.clear();
    people().forEach(rejoin);
    git.sync();
  },
  // The wish goes back to the AI, which now finds the source if the container has it. If not, the wish comes back to the queue.
  connected(me, { version: id }) {
    const v = version(id);
    if (v?.state !== 'source') throw new Refused('This wish is not waiting any more.');
    restart(v.user, `'source'`, v.id);
    advance(user(v.user));
  },
  refuse: (me, { version: id }) => { run(`UPDATE version SET state='failed', seen=0, note='An owner decided not to connect this data.' WHERE id=? AND state='source'`, Number(id)); },
  decline(me, { user: id }) {
    const u = someone(id);
    for (const v of pending(u)) run(`UPDATE version SET state='declined', seen=0 WHERE id=? AND id NOT IN (SELECT version FROM live)`, v.id);
    run('UPDATE user SET version=NULL WHERE id=?', u.id);
    restart(u.id, `'building', 'checking'`);
  },
  invite(me, { name }) { byLink(); const id = addUser(text(name, 60), []); return { user: id, link: token(id, 1, 7 * DAY) }; },
  link(me, { user: id }) { byLink(); return { link: token(someone(id).id, 1, 7 * DAY) }; },
  rename: (me, { user: id, name }) => { run('UPDATE user SET name=? WHERE id=?', text(name, 60), someone(id).id); },
  roles(me, { user: id, roles: wanted }) {
    const u = someone(id), known = roles(me);
    if (!Array.isArray(wanted) || !wanted.every(r => known.includes(r) || u.roles.includes(r))) throw new Refused('There is no such role.');
    const fixed = Object.entries(sso && setting('groups') || {}).find(([r, from]) => from.length && wanted.includes(r) !== u.roles.includes(r));
    if (fixed) throw new Refused(`The role ${fixed[0]} comes from a group of the company.`);
    if (u.id === me.id && !wanted.includes('owner')) throw new Refused('You cannot stop being an owner yourself. Ask another owner.');
    run('UPDATE user SET roles=? WHERE id=?', JSON.stringify([...new Set(wanted)]), u.id);
  },
  signout: (me, { user: id }) => { run('DELETE FROM session WHERE user=?', someone(id).id); },
  dismiss(me, { user: id }) {
    const u = someone(id);
    if (u.id === me.id) throw new Refused('You cannot remove yourself. Ask another owner.');
    run('UPDATE user SET gone=1, roles=?, version=NULL, own=NULL, email=NULL WHERE id=?', '[]', u.id);
    run('DELETE FROM session WHERE user=?', u.id);
    restart(u.id, `'building', 'checking'`);
  },
  groups(me, { groups }) {
    if (!sso) throw new Refused('There is no company sign-in here.');
    const known = roles(me), clean = Object.fromEntries(Object.entries(Object(groups)).map(([r, from]) => [r, Array.isArray(from) ? [...new Set(from.map(g => String(g).trim()).filter(Boolean))] : []]));
    if (!Object.keys(clean).every(r => known.includes(r) || setting('groups')?.[r])) throw new Refused('There is no such role.');
    if (JSON.stringify(clean).length > 20000) throw new Refused('These are too many groups.');
    set('groups', clean);
  },
  // Whoever may use their own AI tool sees the wishes the app was made from, and could send another answer than it gave. So this is for people an owner trusts with that.
  allowOwn(me, { user: id, allowed }) {
    const u = someone(id);
    if (!!u.own === !!allowed) return;
    run('UPDATE user SET own=? WHERE id=?', allowed ? 1 : null, u.id);
    run('DELETE FROM session WHERE user=? AND link=3', u.id);
    if (u.own === 2) restart(u.id, `'building'`);
  },
  // What is left out stays as it is.
  brand(me, { name, color, logo }) {
    const old = brand();
    if (color != null && !colours(color)) throw new Refused('The colour must be written like #4338ca.');
    set('brand', { v: (old.v ?? 0) + 1, name: name === undefined ? old.name : name && text(name, 60), color: color === undefined ? old.color : color, logo: logo === undefined ? old.logo : logo && image(logo) });
  },
  // `may`: { kind: [fields] }. The log keeps who made it, and each time it is used.
  addReader(me, { name, may }) {
    const { kinds } = lawOf(live())[0], chosen = Object.entries(Object(may)).filter(([, fields]) => fields?.length), key = randomBytes(32).toString('base64url'), id = randomUUID();
    if (!chosen.length) throw new Refused('Choose what this key may read.');
    for (const [kind, fields] of chosen) if (!own(kinds, kind) || !Array.isArray(fields) || !fields.every(f => ['by', 'at'].includes(f) || own(kinds[kind].fields, f))) throw new Refused('There is no such field.');
    run('INSERT INTO reader VALUES(?,?,?,?,?,NULL)', id, text(name, 60), hash(key), JSON.stringify(Object.fromEntries(chosen)), new Date().toISOString());
    return { user: id, key };
  },
  removeReader: (me, { id }) => { run('DELETE FROM reader WHERE id=?', String(id)); },
  limits(me, sent) {
    const limits = Object.fromEntries(['app', 'person'].map(k => [k, sent[k] ?? null]));
    if (!Object.values(limits).every(n => n === null || Number.isFinite(n) && n >= 0)) throw new Refused('A limit must be a number of dollars, or empty for none.');
    set('limits', limits);
  },
  readmit: (me, { user: id }) => { run('UPDATE user SET gone=0 WHERE id=?', String(id)); },
};
// With company accounts there is no second way in that the company does not control.
const byLink = () => { if (sso) throw new Refused('People sign in with their company account here.'); };

// What everyone has, for Git. Not before someone has shared it: a new database has only what its container came with, and that may be older than what Git has.
const git = repository(() => { const l = one('SELECT version, user FROM live ORDER BY rowid DESC LIMIT 1'); if (l.user) { const v = version(l.version); return { id: v.id, app: JSON.parse(v.app), note: v.note }; } });

async function refresh(s) {
  const failed = (what, e) => { s[what] = String(e.message).slice(0, 300); console.error(`sources/${s.name}.js${what === 'error' ? '' : ', test data'}: ${s[what]}`); };
  // Without the real records nobody can tell whether the test data is really something else.
  try { if (await read(s, db)) changed(); Object.assign(s, { at: new Date().toISOString(), error: null }); } catch (e) { failed('error', e); s.test = []; }
  if (!s.error) try { s.test = await readTest(s, db) ?? []; s.testError = null; } catch (e) { s.test = []; failed('testError', e); }
  flush();
  setTimeout(refresh, s.minutes * MINUTE, s).unref();
}

// ---- The web

const file = name => readFileSync(new URL('web/' + name, import.meta.url), 'utf8');
const FRAME = file('frame.js');
const FILES = { '/': ['text/html', file('shell.html')], '/shell.js': ['text/javascript', file('shell.js')], '/my-ai.mjs': ['text/javascript', file('my-ai.mjs')], '/shell.css': ['text/css', await styles(file('shell.html') + file('shell.js'), file('shell.css'))] };
const SHELL = `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'`;
// Code written by the AI gets a screen and nothing else. It cannot reach any server, this one included, nor see who is signed in.
// The two scripts are named by their hashes: with a nonce, import() inside them could fetch from anywhere, because it passes the nonce on.
const LOCKED = scripts => `sandbox allow-scripts allow-forms; default-src 'none'; script-src ${scripts.map(s => `'sha256-${createHash('sha256').update(s).digest('base64')}'`).join(' ')}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; require-trusted-types-for 'script'; trusted-types 'none'`;

// `look`: 'light' or 'dark' whatever the device prefers, to try a version in both.
async function page(v, look) {
  const html = look ? `<html style="color-scheme:${look}" ` : '<html ', forced = css => (look ? css.replace(/\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/g, (s, l) => (l === look ? '(min-width: 0)' : '(max-width: 0)')) : css);
  const { model, page, js } = JSON.parse(v.app), top = `<!doctype html>${html}lang="${model.lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">${usesTailwind(page) ? `<style>${forced(await styles(`${page}\n${js}`))}${colours(brand().color)}</style>` : ''}<script>${FRAME}</script><body>${forced(page)}\n`;
  // What HTML would read differently from how it is written here would change the hash, or end the script early.
  const code = `start(async (app, h) => {\n${js.replace(/\r\n?/g, '\n').replaceAll('\0', '').replace(/<(?=\/script|!--)/gi, '\\x3c')}\n})`;
  return [LOCKED([FRAME, code]), `${top}<script id="js" data-line="${top.split('\n').length}">${code}</script>`];
}

const local = req => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '');
const cookie = req => (local(req) ? 's' : '__Host-s');
function signedIn(req) {
  const t = crumb(req, cookie(req));
  const s = t && one('SELECT * FROM session WHERE hash=? AND link IN (0, 2) AND expires>?', hash(t), Date.now());
  if (s && !s.link && s.expires < Date.now() + SESSION - DAY) run('UPDATE session SET expires=? WHERE hash=?', Date.now() + SESSION, s.hash);
  return s && user(s.user);
}
function byKey(req) {
  const t = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1], s = t && one('SELECT * FROM session WHERE hash=? AND link=3 AND expires>?', hash(t), Date.now());
  if (s && !sso && s.expires < Date.now() + SESSION - DAY) run('UPDATE session SET expires=? WHERE hash=?', Date.now() + SESSION, s.hash);
  return s && user(s.user);
}
async function body(req) {
  let s = '';
  for await (const part of req.setEncoding('utf8')) if ((s += part).length > 1e6) throw new Refused('This is too much at once.');
  try { return Object(JSON.parse(s || '{}')); } catch { throw new Refused('This is not valid JSON.'); }
}

const crumb = (req, name) => (req.headers.cookie ?? '').split(/;\s*/).find(c => c.startsWith(name + '='))?.slice(name.length + 1);
const setCookie = (req, name, value, seconds, site = 'Strict') => `${name}=${value}; Path=/; HttpOnly; SameSite=${site}; Max-Age=${seconds}${local(req) ? '' : '; Secure'}`;

// The two steps of signing in with a company account: off to the provider, and back with its answer.
async function company(req, res, path) {
  const origin = `${local(req) ? 'http' : 'https'}://${req.headers.host}`, name = local(req) ? 'o' : '__Host-o', go = (to, ...cookies) => res.writeHead(302, { location: to, 'set-cookie': cookies }).end();
  try {
    if (path === '/sso') { const { url, keep } = await begin(origin); return go(url, setCookie(req, name, keep, 600, 'Lax')); } // a stricter cookie would not come back with the answer
    const who = await finish(origin, req.url.slice(path.length), crumb(req, name)), known = person(one('SELECT * FROM user WHERE sub=?', who.sub));
    if (known?.gone) throw new Refused('An owner has removed you from this app.');
    const id = known?.id ?? addUser(who.name, [], who.sub);
    run('UPDATE user SET email=? WHERE id=?', who.email, id);
    const before = user(id).roles, after = withGroups(user(id), who.groups, who.owner);
    if (!same(before, after)) {
      run('UPDATE user SET roles=? WHERE id=?', JSON.stringify(after), id);
      run('INSERT INTO log VALUES(?,?,?,?,?,?)', new Date().toISOString(), id, '/sso', id, JSON.stringify(before), JSON.stringify(after));
    }
    const t = token(id, 2, COMPANY);
    run('UPDATE session SET expires=? WHERE user=? AND link=3', Date.now() + COMPANY, id); // so it ends with the sign-in, but nobody has to set it up every day
    tell('all');
    await flush();
    go('/', setCookie(req, cookie(req), t, COMPANY / 1000), setCookie(req, name, '', 0, 'Lax'));
  } catch (e) {
    if (!(e instanceof Refused)) console.error(`Sign-in failed: ${e.message}${e.cause ? ` (${e.cause.message ?? JSON.stringify(e.cause)})` : ''}`);
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(`${e instanceof Refused ? e.message : 'Signing in did not work.'}\n\nOpen ${origin} to try again.`);
  }
}

// ---- Other systems may read what an owner has chosen, with a key that opens nothing else.

const cell = v => { const s = v == null ? '' : [v].flat().join(', '); return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
// A spreadsheet would run a text that begins like a formula, and anyone who can add a record could have written it.
const inert = v => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
function readBy(req, kind, csv) {
  const t = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1], key = t && one('SELECT * FROM reader WHERE hash=?', hash(t));
  if (!key) return [401, { error: 'This needs a key that an owner has made.' }];
  // What everybody's version no longer has cannot be read any more either.
  const fields = own(lawOf(live())[0].kinds, kind)?.fields, chosen = own(JSON.parse(key.may), kind)?.filter(f => ['by', 'at'].includes(f) || own(fields, f));
  if (!fields || !chosen?.length) return [404, { error: 'This key does not open anything with that name.' }];
  const now = new Date().toISOString(), who = new Map(people().map(p => [p.id, p.name])), names = v => (Array.isArray(v) ? v.map(names) : who.get(v) ?? null);
  run('UPDATE reader SET used=? WHERE id=?', now, key.id);
  run('INSERT INTO log VALUES(?,?,?,?,NULL,NULL)', now, `key ${key.id}`, '/read', kind);
  const rows = all('SELECT id, by, at, data FROM record WHERE kind=? ORDER BY rowid', kind).map(r => { const data = JSON.parse(r.data);
    return { id: r.id, ...Object.fromEntries(chosen.map(f => [f, f === 'by' ? names(r.by) : f === 'at' ? r.at : ['person', 'people'].includes(fields[f].type) ? names(data[f] ?? null) : data[f] ?? null])) }; });
  return [200, csv ? [['id', ...chosen], ...rows.map(r => Object.values(r).map(inert))].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n' : rows];
}

const seconds = at => at && new Date(at).getTime() / 1000;
const health = () => metrics([
  ['source_read_time_seconds', 'gauge', 'When a source was last read without an error.', Object.values(sources).map(s => [{ source: s.name }, seconds(s.at)])],
  ['source_failing', 'gauge', '1 if a source could not be read the last time.', Object.values(sources).map(s => [{ source: s.name }, s.error ? 1 : 0])],
  ['git_failing', 'gauge', '1 if the latest version could not be written to Git.', git.status && (git.status.error ? 1 : 0)],
  ['ai_calls_total', 'counter', 'Calls to the AI since the start. Failed ones got no answer.', [[{ result: 'ok' }, calls.ok], [{ result: 'failed' }, calls.failed]]],
  ['ai_answer_time_seconds', 'gauge', 'When the AI last answered.', seconds(calls.last)],
  ['ai_cost_dollars', 'gauge', 'What wishes have cost this month, estimated.', spent() / 1e6],
  ['mail_failing', 'gauge', '1 if the last email could not be sent.', mail && (mail.error ? 1 : 0)],
  ['wishes', 'gauge', 'Wishes by what happens to them now.', ['queued', 'building', 'checking', 'source'].map(state => [{ state }, one('SELECT count(*) n FROM version WHERE state=?', state).n])],
  ['records', 'gauge', 'Records kept.', one('SELECT count(*) n FROM record').n],
  ['open_pages', 'gauge', 'Pages people have open now.', pages.size],
  ['memory_bytes', 'gauge', 'Memory in use.', process.memoryUsage.rss()],
]);

// On every answer, whatever it is. There are no CORS headers on purpose: without them browsers let no other site read anything from here.
// Origin-Agent-Cluster is left out as well: with it, a version that never ends also froze the page around it in Chromium.
const HEADERS = { 'cache-control': 'no-store', 'content-security-policy': `default-src 'none'; frame-ancestors 'none'`, 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'x-dns-prefetch-control': 'off', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'x-permitted-cross-domain-policies': 'none',
  'permissions-policy': ['accelerometer', 'bluetooth', 'camera', 'display-capture', 'geolocation', 'gyroscope', 'hid', 'magnetometer', 'microphone', 'midi', 'payment', 'publickey-credentials-get', 'screen-wake-lock', 'serial', 'usb'].map(f => `${f}=()`).join(', ') };

const server = createServer(async (req, res) => {
  for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
  if (!local(req)) res.setHeader('strict-transport-security', 'max-age=31536000'); // other names are only reached over HTTPS
  const send = (status, type, content, headers = {}) => res.writeHead(status, { 'content-type': type + '; charset=utf-8', ...headers }).end(content);
  // Nobody hears of anything that could still be lost, not even of what someone else has just done.
  const reply = async (status, value, headers) => { const text = JSON.stringify(value ?? {}); await flush(); send(status, 'application/json', text, headers); };
  try {
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && own(FILES, path)) return send(200, ...FILES[path], { 'content-security-policy': SHELL });
    // Waits for the database, so a database that hangs is noticed too.
    if (path === '/metrics' && mayRead(req)) { await flush(true); return send(200, 'text/plain; version=0.0.4', health()); }
    if (sso && req.method === 'GET' && ['/sso', '/sso/back'].includes(path)) return await company(req, res, path);
    if (req.method === 'GET' && path.startsWith('/read/')) {
      const [, kind, type] = /^\/read\/(\w+)\.(json|csv)$/.exec(path) ?? [], [status, value] = readBy(req, kind, type === 'csv');
      if (status !== 200 || type === 'json') return reply(status, value);
      await flush();
      return send(200, 'text/csv', value);
    }
    if ((path === '/my-ai' || path === '/my-claude') && req.method === 'POST') {
      const u = byKey(req);
      if (!u) return reply(401, { error: 'This key does not work any more.' });
      const job = await work(u, await body(req), res);
      return byKey(req) ? reply(200, job) : reply(401, { error: 'This key does not work any more.' }); // it may have ended while waiting
    }
    const me = signedIn(req);
    if (req.method === 'GET') {
      // Only for people who have signed in: others need not know whose app this is.
      if (me && path === '/brand.css') return send(200, 'text/css', colours(brand().color));
      if (me && path === '/logo' && brand().logo) return send(200, brand().logo.type, Buffer.from(brand().logo.data, 'base64'), { 'content-type': brand().logo.type, 'content-security-policy': `default-src 'none'; sandbox` });
      if (me && path === '/events') return listen(req, res, me);
      if (!me || !/^\/app\/\d+$/.test(path)) return reply(404, { error: 'Not found' });
      const [csp, html] = await page(openable(me, Number(path.slice(5)), true), /\?(light|dark)$/.exec(req.url)?.[1]);
      return send(200, 'text/html', html, { 'content-security-policy': csp, 'x-frame-options': 'SAMEORIGIN' });
    }
    // Browsers send this header with every request from a page, and no page can fake it.
    if (req.method !== 'POST' || req.headers['sec-fetch-site'] !== 'same-origin') return reply(403, { error: 'Only the app itself can do this.' });
    const sent = await body(req);
    if (path === '/join') {
      const link = one('SELECT * FROM session WHERE hash=? AND link=1 AND expires>?', hash(sent.token), Date.now());
      if (!link) throw new Refused('This link has been used already or is too old. Ask the owner for a new one.');
      if (sent.look) return reply(200, { name: user(link.user).name });
      run('DELETE FROM session WHERE hash=?', link.hash);
      return reply(200, {}, { 'set-cookie': setCookie(req, cookie(req), token(link.user, 0, SESSION), SESSION / 1000) });
    }
    if (!me) return reply(401, { error: 'Sign in first.', sso });
    const name = path.slice(1), privileged = own(owners, name), act = privileged ?? own(api, name);
    if (!act) return reply(404, { error: 'Not found' });
    if (privileged && !isOwner(me)) throw new Refused('Only an owner can do this.');
    const result = act(me, sent);
    if (privileged) run('INSERT INTO log VALUES(?,?,?,?,NULL,?)', new Date().toISOString(), me.id, path, String(sent.user ?? sent.version ?? sent.id ?? result?.user), JSON.stringify(sent, (k, v) => (k === 'logo' && v ? `a picture of ${String(v).length} characters` : v)));
    if (privileged) tell('all'); else if (!['state', 'list', 'save', 'remove', 'copy'].includes(name)) tell(me.id);
    reply(200, result);
  } catch (e) {
    if (!(e instanceof Refused)) console.error(e);
    reply(e instanceof Refused ? 400 : 500, { error: e instanceof Refused ? e.message : 'Something went wrong on the server.' });
  }
});

// ---- Start

const port = Number(process.env.PORT ?? 3000);
const invite = () => console.log(`Sign in as the owner (works once, within an hour): http://localhost:${server.address().port}/#join=${token(people().find(p => isOwner(p) && !p.gone)?.id ?? addUser('Owner', ['owner']), 1, 60 * MINUTE)}`);

// A new database starts with the app this container was built with. After that the database decides: the container may be older than what everyone has.
const built = readApp(join(FILES_OF_APP, 'app')), first = !one('SELECT 1 FROM live');
if (first) {
  const bad = built ? review(built, { ...EMPTY, page: built.page }, [], [], sources) : [];
  if (bad.length) throw new Error(`app/ cannot be used: ${bad[0]}`);
  run('INSERT INTO live VALUES(?,?,?)', addVersion({ request: '', state: 'done', app: JSON.stringify(built ?? EMPTY) }), null, new Date().toISOString());
} else if (built && !all('SELECT DISTINCT v.app FROM live JOIN version v ON v.id=live.version').some(l => same(built, JSON.parse(l.app)))) {
  console.log('app/ in this container is not a version people have had here, so it is ignored. Changes are made as wishes in the app.');
}
// Records people entered must never mix with those of another system, and a name keeps its meaning.
for (const { model } of all(`SELECT DISTINCT app->'$.model' model FROM version WHERE state IN ('done', 'declined')`)) {
  const bad = mismatch(JSON.parse(model), sources);
  if (bad.length) throw new Error(`sources/: the app has used this name for something else. Give the source another one. (${bad[0]})`);
}
Object.values(sources).forEach(refresh);
for (const v of all(`SELECT id FROM version WHERE state='building'`)) build(v.id);
git.sync();
if (mail) setInterval(deliver, Math.min(30000, Math.max(50, WAIT))).unref();

server.listen(port, process.env.HOST ?? '127.0.0.1', async () => {
  console.log(`Running at http://localhost:${server.address().port}`);
  if (first && !sso) invite();
  await flush();
});
// A new link for an owner who cannot get in. Whoever can send a signal to this process can reach the data anyway.
process.on('SIGUSR2', () => { invite(); flush(); });
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  setTimeout(() => process.exit(1), 8000).unref();
  for (const h of helpers.values()) h.give?.();
  pages.forEach(hang); // or they would keep it from stopping
  server.close(async () => { await close(); process.exit(0); });
  server.closeIdleConnections();
});
