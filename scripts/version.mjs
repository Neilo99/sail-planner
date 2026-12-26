// Stamps each file's content hash into the links to it, so browsers never mix old and new files.
// Run "npm run stamp" after changing style.css, app.js, rules.js or boat.jpg.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const file = (n) => new URL(`../${n}`, import.meta.url);
const stamp = (text, name, content) =>
  text.replace(new RegExp(`${name.replace('.', '\\.')}(\\?v=\\w+)?(?=['"])`, 'g'), `${name}?v=${createHash('sha256').update(content).digest('hex').slice(0, 8)}`);

export function stamped() {
  const app = stamp(readFileSync(file('app.js'), 'utf8'), 'rules.js', readFileSync(file('rules.js')));
  let html = stamp(readFileSync(file('index.html'), 'utf8'), 'app.js', app);
  for (const n of ['style.css', 'boat.jpg']) html = stamp(html, n, readFileSync(file(n)));
  return { 'app.js': app, 'index.html': html };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const [name, text] of Object.entries(stamped())) writeFileSync(file(name), text);
}
