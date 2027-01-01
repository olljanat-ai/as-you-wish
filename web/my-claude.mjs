// Runs on your own computer. Fetches your wishes from the app and lets Claude Code answer them, with the sign-in Claude Code has here. The app never sees that sign-in.
//   node my-claude.mjs https://app.example.com
// It then asks for the key, or takes it from AS_YOU_WISH_KEY.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const app = new URL(process.argv[2] ?? 'http://localhost:3000');
if (app.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(app.hostname)) throw new Error('The address must begin with https://');
const asking = createInterface({ input: process.stdin, output: process.stdout }), key = process.env.AS_YOU_WISH_KEY ?? (await asking.question('The key that the app has shown you: ')).trim();
asking.close();

// Claude gets only the text: no tools, no files, nothing you have set up. And no API key, because that would be billed instead of your subscription.
const { ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, AS_YOU_WISH_KEY, ...env } = process.env;
async function claude({ system, prompt }) {
  const dir = mkdtempSync(join(tmpdir(), 'wish-'));
  try {
    writeFileSync(join(dir, 'system.md'), system);
    // shortcut: on Windows this finds claude.exe but not claude.cmd, which npm makes; use the installer of Claude Code there
    const p = spawn('claude', ['-p', '--model', 'opus', '--system-prompt-file', join(dir, 'system.md'), '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'json'], { cwd: dir, env });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.stdin.on('error', () => {}); p.stdin.end(prompt);
    await new Promise((done, fail) => { p.on('close', done); p.on('error', e => fail(e.code === 'ENOENT' ? new Error('Claude Code is not installed here. See https://code.claude.com') : e)); });
    let got;
    try { got = JSON.parse(out); } catch { throw new Error((err || out || 'it gave no answer').trim().slice(0, 300)); }
    if (got.is_error) throw new Error(String(got.result || got.subtype).slice(0, 300));
    return { answer: got.result };
  } catch (e) { return { error: e.message }; } finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(`Waiting for your wishes at ${app.origin}. Stop with Ctrl+C.`);
for (let done = {}, away = false; ;) {
  try {
    const res = await fetch(new URL('/my-claude', app), { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(done) });
    if (res.status === 401) { console.error('The app does not know this key any more. Get a new one there.'); process.exit(1); }
    if (!res.ok) throw new Error(`the app answered ${res.status}`);
    if (away) console.log('Connected again.');
    done = {}; away = false;
    const job = await res.json();
    if (!job.id) continue;
    console.log(`${new Date().toLocaleTimeString()} Working on a wish…`);
    done = { id: job.id, ...await claude(job) };
    console.log(done.error ?? 'Done.');
  } catch (e) { if (!away) console.error(`No connection, trying again: ${e.message}`); away = true; await sleep(5000); }
}
