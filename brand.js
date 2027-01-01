// The accent colour and logo of an app. An owner picks one colour. What is used is the nearest one that people can read, in light and in dark.
import { readFileSync } from 'node:fs';
import { Refused } from './rules.js';

const LOOK = readFileSync(new URL('web/look.css', import.meta.url), 'utf8');
const rgb = hex => (hex.length === 4 ? [...hex.slice(1)].map(c => c + c) : hex.match(/[0-9a-f]{2}/gi)).map(c => parseInt(c, 16));
const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
const mix = (a, b, part) => a.map((v, i) => v * (1 - part) + b[i] * part);
const light = c => { const [r, g, b] = c.map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [a, b].map(c => light(rgb(c))).sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
export const token = (name, dark) => LOOK.match(new RegExp(`--color-${name}: light-dark\\((#\\w+), (#\\w+)\\)`))[dark ? 2 : 1];

// [the colour, the text on it]: made darker, or in the dark lighter, until it can be read everywhere look.css uses it.
export function readable(colour, dark) {
  const on = dark ? '#14163a' : '#ffffff', panel = rgb(token('panel', dark));
  for (let part = 0; ; part += 0.02) {
    const key = mix(rgb(colour), rgb(dark ? '#ffffff' : '#000000'), Math.min(part, 1)), pairs = [...['back', 'panel', 'soft'].map(t => token(t, dark)), hex(mix(panel, key, 0.1))].map(back => [hex(key), back]);
    if (part >= 1 || [...pairs, [on, hex(key)], [on, hex(mix(panel, key, 0.85))]].every(([a, b]) => contrast(a, b) >= 4.5)) return [hex(key), on];
  }
}
export function colours(colour) {
  if (!/^#[0-9a-f]{6}$/i.test(colour ?? '')) return '';
  const [l, d] = [readable(colour, false), readable(colour, true)];
  return `:root{--color-key:light-dark(${l[0]},${d[0]});--color-on-key:light-dark(${l[1]},${d[1]})}`;
}

// Told by how it begins, not by what it claims to be. No SVG: that can hold scripts.
const TYPES = { 'image/png': /^\x89PNG\r\n\x1a\n/, 'image/jpeg': /^\xff\xd8\xff/, 'image/webp': /^RIFF[^]{4}WEBP/ };
export function image(base64) {
  const data = Buffer.from(String(base64), 'base64'), start = data.toString('latin1', 0, 16), type = Object.keys(TYPES).find(t => TYPES[t].test(start));
  if (!type || data.length > 300000) throw new Refused('The logo must be a PNG, JPEG or WebP picture of up to 300 KB.');
  return { type, data: data.toString('base64') };
}
