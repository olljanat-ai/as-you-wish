// For those who run the app: numbers that monitoring tools read, and a log they can search. No names, wishes or records are in either.
import { createHash, timingSafeEqual } from 'node:crypto';

// LOG=json makes every line of the log an object, whoever writes it.
if (process.env.LOG === 'json') for (const [fn, level] of [['log', 'info'], ['error', 'error']]) {
  const out = fn === 'log' ? process.stdout : process.stderr;
  console[fn] = (...parts) => out.write(JSON.stringify({ at: new Date().toISOString(), level, text: parts.map(p => (p instanceof Error ? p.stack : String(p))).join(' ') }) + '\n');
}

const key = process.env.METRICS_KEY, digest = s => createHash('sha256').update(s).digest();
if (key !== undefined && key.length < 16) throw new Error('METRICS_KEY must have at least 16 characters');
export const mayRead = req => !!key && timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${key}`));

// numbers: [name, 'gauge' or 'counter', what it is, value or [[labels, value], …]]. What has no value yet is left out.
export const metrics = numbers => numbers.map(([name, type, about, values]) => {
  const full = `as_you_wish_${name}`, label = l => Object.entries(l).map(([k, v]) => `${k}=${JSON.stringify(String(v))}`).join(',');
  const lines = (Array.isArray(values) ? values : [[{}, values]]).filter(([, v]) => v != null).map(([l, v]) => `${full}${Object.keys(l).length ? `{${label(l)}}` : ''} ${Number(v)}\n`);
  return lines.length ? `# HELP ${full} ${about}\n# TYPE ${full} ${type}\n${lines.join('')}` : '';
}).join('');
