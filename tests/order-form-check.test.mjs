// The order form's half of Turnstile, pinned where CI can see it. The behaviour itself is driven in real
// browsers by tests/browsers/order-form.cjs (opt-in, never in CI); this only keeps the design from sliding
// back: the widget always shown, Place order held until a token, and no clock that sends or gives up a press.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../src/order.njk', import.meta.url), 'utf8');

test('the widget is always shown, managed, with the order action, and retries on its own', () => {
  assert.match(page, /appearance: "always"/);
  assert.doesNotMatch(page, /interaction-only/);
  assert.match(page, /action: "order"/);
  assert.match(page, /retry: "auto"/);
  assert.match(page, /"refresh-expired": "auto"/);
  assert.match(page, /return false;/, 'the error callback lets Cloudflare go on retrying');
});

test('Place order follows the widget: held without a token, and a press without one does nothing', () => {
  assert.match(page, /submit\.disabled = sending \|\| items\.length === 0 \|\| !token;/);
  assert.match(page, /if \(sending \|\| !token\) return;/);
  assert.doesNotMatch(page, /checkToken|no-check/, 'no press waits on a clock for a token');
});

test('a check that cannot run is said before any press, in the form’s words', () => {
  for (const words of [
    'Checking your browser…',
    'Check the box above so we know you’re not a bot.',
    'Our spam check didn’t load. Reload the page, or email ${EMAIL}.',
    'This browser can’t run the check that confirms you’re not a bot. Try another browser.',
    'The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.',
  ]) assert.ok(page.includes(words), words);
  assert.match(page, /GIVE_UP_MS = 15000/);
  assert.match(page, /if \(asking\) return armGiveUp\(\);/, 'never gives up while a checkbox shows');
});

test('the wait ends with the token: no clock runs out over an order that is being sent', () => {
  assert.match(page, /callback: \(t\) => \{[^\n]*stopGiveUp\(\); refresh\(\); \},/, 'a token stops the clock');
  assert.match(page, /if \(token \|\| spent \|\| stuck \|\| form\.hidden\) return;/, 'a spent token is not a failed check');
  assert.match(page, /else if \(!giveUpTimer && !stuck && !spent\) armGiveUp\(\);/, 'an error starts a wait only when none runs');
});

test('a press spends its token, and anything but success asks the widget for a new one', () => {
  assert.match(page, /const proof = takeToken\(\);/);
  assert.match(page, /renewCheck\(\);\n    if \(data\.error/);
});
