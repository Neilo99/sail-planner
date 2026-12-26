import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stamped } from '../scripts/version.mjs';

test('links carry current versions (if this fails, run: npm run stamp)', () => {
  for (const [name, text] of Object.entries(stamped())) {
    assert.ok(text.includes('?v='));
    assert.equal(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8') === text, true, `${name} is out of date`);
  }
});
