// Every inline <script> in public/index.html must at least compile.
// A syntax error stops the whole page script (the page then hangs on "Loading...").
//   node --test test/
// The same file runs in both repos.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('index.html has inline scripts', () => {
  assert.ok(scripts.length >= 2);
});

scripts.forEach((src, i) => {
  test('inline script #' + (i + 1) + ' compiles', () => {
    assert.doesNotThrow(() => new vm.Script(src, { filename: 'index.html#script' + (i + 1) }));
  });
});

// Lineups: the address bar never carries player names; Copy link builds the full link on click.
test('address bar stays clean and Copy link builds the share link', { skip: !/function shareLink\(\)/.test(HTML) }, () => {
  assert.doesNotMatch(HTML, /replaceState\([^)]*'#c='/);
  assert.match(HTML, /copyText\(shareLink\(\)\)/);
  assert.match(HTML, /function shareLink\(\)[\s\S]{0,200}'#c=' \+ c/);
});

// The demo has a way back to the sign-in page (an item in the account menu).
test('demo mode: the account menu has an "Exit demo and sign in" link to /', { skip: !/function shareLink\(\)|demoLoad/.test(HTML) }, () => {
  assert.match(HTML, /if \(DEMO\) \$\('signout'\)\.innerHTML = '<a class="exitdemo" href="\/">Exit demo and sign in<\/a>'/);
});
