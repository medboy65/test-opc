import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const packed = existsSync(path.join(root, 'public/index.html'));
const files = packed ? [] : [
  ['index.html', 'text/html; charset=utf-8'],
  ['css/styles.css', 'text/css; charset=utf-8'],
  ['css/catalogue.css', 'text/css; charset=utf-8'],
  ['assets/bridge-mark.webp', 'image/webp'],
  ...['app.js', 'account.js', 'illustrations.js', 'catalogue-data.js', 'catalogue.js', 'matching-data.js', 'matching.js']
    .map(name => ['js/' + name, 'text/javascript; charset=utf-8']),
  ...readdirSync(path.join(root, 'assets/cards')).filter(name => name.endsWith('.webp'))
    .map(name => ['assets/cards/' + name, 'image/webp'])
];
const contents = new Map(files.map(([name]) => [name, readFileSync(path.join(root, name))]));
if (!packed) {
  const html = contents.get('index.html').toString('utf8').replace(
    /\b(href|src)="((?:css|js)\/[^"?]+)"/g,
    (original, attribute, name) => {
      const content = contents.get(name);
      if (!content) return original;
      const revision = createHash('sha256').update(content).digest('hex').slice(0, 12);
      return `${attribute}="${name}?v=${revision}"`;
    }
  );
  contents.set('index.html', Buffer.from(html));
}

const assets = Object.fromEntries(files.map(([name, type]) => {
  const content = contents.get(name);
  const output = path.join(root, 'dist', name);
  mkdirSync(path.dirname(output), {recursive:true});
  writeFileSync(output, content);
  return ['/' + name, [type, content.toString('base64')]];
}));
const worker = readFileSync(path.join(root, 'worker/index.mjs'), 'utf8')
  .replace("import { assets } from './assets.mjs';", 'const assets = ' + JSON.stringify(assets) + ';');
mkdirSync(path.join(root, 'dist/server'), { recursive: true });
writeFileSync(path.join(root, 'dist/server/index.js'), worker);
