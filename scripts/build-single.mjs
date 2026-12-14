// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Bundle the app into one self-contained HTML file (dist/surilo.html),
// plus a body-only fragment for embedding (dist/embed.html).
// Usage: node scripts/build-single.mjs  (needs esbuild: npx esbuild or npm i -D esbuild)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const html = readFileSync(root + 'index.html', 'utf8');
// The Sounds section keeps its own stylesheet; the bundle carries both.
const css = readFileSync(root + 'styles.css', 'utf8') + '\n' + readFileSync(root + 'src/ui/found-sounds.css', 'utf8');
const js = (await build({ entryPoints: [root + 'src/app.js'], bundle: true, format: 'iife', minify: true, write: false })).outputFiles[0].text;
const fonts = html.match(/<link rel="stylesheet" href="https:\/\/fonts[^>]+>/)[0];
const body = html.slice(html.indexOf('<!--APP-->') + 10, html.indexOf('<!--/APP-->'));

mkdirSync(root + 'dist', { recursive: true });
writeFileSync(root + 'dist/surilo.html', html
  .replace(/<link rel="(manifest|icon)"[^>]*>\n/g, '')
  .replace('<link rel="stylesheet" href="src/ui/found-sounds.css">\n', '')
  .replace('<link rel="stylesheet" href="styles.css">', `<style>${css}</style>`)
  .replace('<script type="module" src="src/app.js"></script>', `<script>${js}</script>`));
writeFileSync(root + 'dist/embed.html', `<title>Surilo</title>\n${fonts}\n<style>${css}</style>\n${body}\n<script>${js.replace(/<\/script/gi, '<\\/script')}</script>\n`);
console.log('built dist/surilo.html and dist/embed.html');
