import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isLeboncoinUrl } from '../safe-url.js';

const accepted = ['https://www.leboncoin.fr/ad/informatique/123', 'https://leboncoin.fr/ad/1'];
const refused = [
  'javascript:alert(1)',
  'http://www.leboncoin.fr/ad/1',
  'https://evil.example/ad/1',
  'https://www.leboncoin.fr.evil.example/ad/1',
  'https://www.leboncoin.fr@evil.example/ad/1',
  '', null, undefined, 42,
];

for (const url of accepted) test(`isLeboncoinUrl accepte ${url}`, () => assert.equal(isLeboncoinUrl(url), true));
for (const url of refused) test(`isLeboncoinUrl refuse ${JSON.stringify(url)}`, () => assert.equal(isLeboncoinUrl(url), false));

test('background.js ouvre l\'URL d\'une notification via isLeboncoinUrl, pas un simple startsWith', () => {
  const src = readFileSync(new URL('../background.js', import.meta.url), 'utf-8');
  assert.match(src, /import \{[^}]*isLeboncoinUrl[^}]*\} from '\.\/safe-url\.js'/);
  assert.match(src, /if \(isLeboncoinUrl\(url\)\)/);
  assert.doesNotMatch(src, /startsWith\('https:\/\/'\)/);
});
