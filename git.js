// Writes the app everyone has to its Git repository, so a container can be built from there. Only the app: no records, people or wishes.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const { GIT_REMOTE: remote, GIT_BRANCH: branch = 'main' } = process.env;
const PARTS = { model: 'model.json', page: 'page.html', js: 'script.js', checks: 'checks.json' }, isJson = f => f.endsWith('.json');

export function readApp(dir) {
  if (!existsSync(join(dir, PARTS.model))) return;
  return Object.fromEntries(Object.entries(PARTS).map(([part, f]) => { const s = readFileSync(join(dir, f), 'utf8'); return [part, isJson(f) ? JSON.parse(s) : s]; }));
}
function writeApp(dir, app) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  for (const [part, f] of Object.entries(PARTS)) writeFileSync(join(dir, f), isJson(f) ? JSON.stringify(app[part], null, 1) + '\n' : app[part]);
}

// The token comes from the environment, so it is in no command line, file or message.
const HELPER = '!f() { echo username="${GIT_USER:-git}"; echo password="$GIT_TOKEN"; }; f';
const run = promisify(execFile);
const git = (cwd, ...args) => run('git', ['-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, '-c', 'user.name=As You Wish', '-c', 'user.email=as-you-wish@localhost', ...args],
  { cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

async function push({ id, app, note }) {
  const dir = mkdtempSync(join(tmpdir(), 'git-'));
  try {
    await git(dir, 'clone', '-q', '--depth=1', `--branch=${branch}`, '--', remote, '.');
    writeApp(join(dir, 'app'), app);
    await git(dir, 'add', '-A', '-f', 'app');
    if (!(await git(dir, 'status', '--porcelain', 'app')).stdout) return;
    await git(dir, 'commit', '-q', '-m', `${note}\n\nApp version ${id}`);
    await git(dir, 'push', '-q', 'origin', `HEAD:${branch}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// `current` says what everyone has. A share never waits for Git: what could not be written is tried again every minute, and owners see why.
// shortcut: several shares while Git is away become one commit; write them one by one when the history must show each
export function repository(current) {
  const status = remote && { version: null, error: null };
  let busy = false;
  async function sync() {
    const v = remote && !busy && current();
    if (!v || v.id === status.version) return;
    busy = true;
    try { await push(v); Object.assign(status, { version: v.id, error: null }); } catch (e) {
      status.error = String(e.stderr || e.message).trim().split('\n').at(-1).slice(0, 300);
      console.error(`Git: ${status.error}`);
    }
    busy = false;
    setTimeout(sync, status.error ? 60000 : 0).unref();
  }
  return { status, sync };
}
