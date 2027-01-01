// Makes the CSS for the Tailwind classes in a text. This happens when a page is served, so styles need no build step either.
import { readFileSync } from 'node:fs';
import { compile } from 'tailwindcss';

const TAILWIND = readFileSync(new URL(import.meta.resolve('tailwindcss/index.css')), 'utf8');
// Tailwind takes away what browsers do here, and people would miss it.
const BASE = '@import "tailwindcss"; @layer base { :root { color-scheme: light dark; } button, summary, select { cursor: pointer; } dialog { margin: auto; } }';
const made = new Map();

// Pages made before Tailwind was here have CSS of their own, which its reset would break. So a page has to ask for it.
export const usesTailwind = page => page.trimStart().startsWith('<body class="');

// `css` may only come from the framework: one line of Tailwind's own language can keep the server busy for seconds. Classes cannot.
export async function styles(text, css = '') {
  if (made.has(text)) return made.get(text);
  const { build } = await compile(BASE + css, { loadStylesheet: async () => ({ path: 'tailwindcss', base: '', content: TAILWIND }) });
  // The second pattern is for content-['x']. Tailwind runs out of stack on a class that never ends.
  const out = build([/[^\s"'`<]+/g, /[^\s"`<]+/g].flatMap(words => text.match(words) ?? []).filter(word => word.length < 300));
  if (made.size > 50) made.clear();
  made.set(text, out);
  return out;
}
