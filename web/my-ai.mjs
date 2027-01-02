// Runs on your own computer. Fetches your wishes from the app and lets an AI tool you have here answer them, with the sign-in that tool has. The app never sees that sign-in.
//   node my-ai.mjs https://app.example.com [claude | codex | opencode | copilot] [model]
// It then asks for the key, or takes it from AS_YOU_WISH_KEY.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

// How to ask each tool. The AI gets only the text: no files, no commands, no other tools, so a wish can do nothing on this computer.
// `without`: variables the tool must not see, such as API keys that would be billed instead of your subscription. Arguments hold no spaces, because Windows needs a shell to start these.
const pick = (name, model) => (model ? [name, model] : []);
const TOOLS = {
  claude: { name: 'Claude Code', from: 'https://code.claude.com', without: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    args: model => ['-p', '--model', model ?? 'opus', '--system-prompt-file', 'system.md', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'json'],
    read: out => { let got; try { got = JSON.parse(out); } catch { return; } if (got.is_error) throw new Error(String(got.result || got.subtype)); return got.result; } },
  // --disable stops with an error when Codex does not know the name, so a later version cannot bring a tool back unnoticed by renaming it.
  codex: { name: 'Codex', from: 'https://developers.openai.com/codex', without: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    args: model => ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', '--web-search', 'disabled', '--no-subagents',
      ...['shell_tool', 'unified_exec', 'view_image', 'image_generation', 'browser_use', 'computer_use', 'apps', 'plugins', 'hooks', 'goals'].flatMap(f => ['--disable', f]),
      '-c', 'model_instructions_file=system.md', ...pick('--model', model), '--output-last-message', 'answer.md', '-'],
    read: (out, dir) => readFileSync(join(dir, 'answer.md'), 'utf8') },
  // It keeps your providers and the model you have chosen. Everything is denied twice, in case it ever uses another agent than this one.
  opencode: { name: 'OpenCode', from: 'https://opencode.ai', without: ['OPENCODE_PERMISSION'],
    env: dir => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: 'disabled', permission: { '*': 'deny' }, agent: { wish: { mode: 'primary', prompt: `{file:${join(dir, 'system.md')}}`, permission: { '*': 'deny' } } } }) }),
    args: model => ['run', '--pure', '--agent', 'wish', '--title', 'wish', ...pick('--model', model)], read: out => out },
  // It has no way to replace its own instructions, so ours come first in the question.
  copilot: { name: 'GitHub Copilot CLI', from: 'https://docs.github.com/copilot/how-tos/copilot-cli', without: ['COPILOT_ALLOW_ALL'], together: true,
    args: model => ['--silent', '--available-tools=', '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user', '--no-color', ...pick('--model', model)], read: out => out },
};

const [address = 'http://localhost:3000', chosen = 'claude', model] = process.argv.slice(2), app = new URL(address), tool = Object.hasOwn(TOOLS, chosen) && TOOLS[chosen];
if (app.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(app.hostname)) throw new Error('The address must begin with https://');
if (!tool) throw new Error(`Choose one of ${Object.keys(TOOLS).join(', ')}`);
if (model !== undefined && !/^\w[\w.:/@-]*$/.test(model)) throw new Error('This is not the name of a model');
const asking = createInterface({ input: process.stdin, output: process.stdout }), key = process.env.AS_YOU_WISH_KEY ?? (await asking.question('The key that the app has shown you: ')).trim();
asking.close();

async function think({ system, prompt }) {
  const dir = mkdtempSync(join(tmpdir(), 'wish-')), env = { ...process.env, ...tool.env?.(dir) }, windows = process.platform === 'win32', args = tool.args(model);
  for (const name of ['AS_YOU_WISH_KEY', ...tool.without]) delete env[name];
  try {
    writeFileSync(join(dir, 'system.md'), system);
    const p = windows ? spawn([chosen, ...args.map(a => a || '""')].join(' '), { cwd: dir, env, shell: true }) : spawn(chosen, args, { cwd: dir, env });
    let out = '', err = '';
    p.stdout.setEncoding('utf8').on('data', d => { out += d; }); p.stderr.setEncoding('utf8').on('data', d => { err += d; });
    p.stdin.on('error', () => {}); p.stdin.end(tool.together ? `${system}\n\nAnswer exactly in the form described above, in full length.\n\n${prompt}` : prompt);
    const code = await new Promise((done, fail) => { p.on('close', done); p.on('error', e => fail(e.code === 'ENOENT' ? new Error(`${tool.name} is not installed here. See ${tool.from}`) : e)); });
    const answer = code && chosen !== 'claude' ? '' : tool.read(out, dir)?.trim();
    if (!answer) throw new Error(stripVTControlCharacters(err || out).trim().slice(-300) || 'it gave no answer');
    return { answer };
  } catch (e) { return { error: e.message.slice(0, 300) }; } finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(`Waiting for your wishes at ${app.origin}, for ${tool.name} to answer. Stop with Ctrl+C.`);
for (let done = {}, away = false; ;) {
  try {
    const res = await fetch(new URL('/my-ai', app), { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(done) });
    if (res.status === 401) { console.error('The app does not know this key any more. Get a new one there.'); process.exit(1); }
    if (!res.ok) throw new Error(`the app answered ${res.status}`);
    if (away) console.log('Connected again.');
    done = {}; away = false;
    const job = await res.json();
    if (!job.id) continue;
    console.log(`${new Date().toLocaleTimeString()} Working on a wish…`);
    done = { id: job.id, ...await think(job) };
    console.log(done.error ?? 'Done.');
  } catch (e) { if (!away) console.error(`No connection, trying again: ${e.message}`); away = true; await sleep(5000); }
}
