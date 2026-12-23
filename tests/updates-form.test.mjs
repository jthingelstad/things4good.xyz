// The sign-up form (src/_includes/updates-form.njk), pinned where CI can see it. It posts to our own
// service behind Turnstile, never straight to Buttondown, and its half of Turnstile follows the order
// form's (tests/order-form-check.test.mjs). The behaviour is driven in real browsers by
// tests/browsers/updates-form.cjs (opt-in, never in CI).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const form = read("../src/_includes/updates-form.njk");
const markup = form.slice(0, form.indexOf("<script>"));

test("nothing on the page posts to Buttondown: a bot that posts the form as drawn reaches nothing", () => {
  assert.doesNotMatch(form, /embed-subscribe|api\.buttondown/);
  assert.doesNotMatch(markup, /<form[^>]*\saction=/);
  assert.match(form, /fetch\("\/api\/subscribe", \{\s*method: "POST"/);
  assert.match(form, /"x-amz-content-sha256": hash/, "CloudFront signs a POST only with the body's hash");
});

test("without JavaScript the visitor gets the list's own page, and with it the form", () => {
  assert.match(markup, /<form class="updates-form" id="updates-form" data-spot="\{\{ spot \}\}" hidden>/);
  assert.match(form, /form\.hidden = false;/);
  assert.match(markup, /<noscript>[\s\S]*href="\{\{ site\.updatesUrl \}\}"[\s\S]*<\/noscript>/);
});

test("the widget is always shown, managed, with the subscribe action, and retries on its own", () => {
  assert.match(form, /appearance: "always"/);
  assert.doesNotMatch(form, /interaction-only/);
  assert.match(form, /action: "subscribe"/);
  assert.match(form, /retry: "auto"/);
  assert.match(form, /"refresh-expired": "auto"/);
  assert.match(form, /return false;/, "the error callback lets Cloudflare go on retrying");
});

test("Sign up follows the widget: held in the markup and without a token, and a press without one does nothing", () => {
  assert.match(markup, /<button[^>]*id="updates-submit"[^>]*\sdisabled\s/);
  assert.match(form, /submit\.disabled = sending \|\| !token;/);
  assert.match(form, /if \(sending \|\| !token\) return;/);
});

test("a check that cannot run is said before any press, and the list's own page is offered", () => {
  for (const words of [
    "Checking your browser…",
    "Check the box above so we know you’re not a bot.",
    "Our spam check didn’t load. Reload the page to try again.",
    "This browser can’t run the check that confirms you’re not a bot. Try another browser.",
    "The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.",
  ]) assert.ok(form.includes(words), words);
  assert.match(form, /GIVE_UP_MS = 15000/);
  assert.match(form, /if \(asking\) return armGiveUp\(\);/, "never gives up while a checkbox shows");
  assert.match(form, /alt\.hidden = !\(kind \|\| errorBox\.dataset\.alt\);/);
});

test("the four clock rules, as on the order form", () => {
  assert.match(form, /callback: \(t\) => \{[^\n]*stopGiveUp\(\); refresh\(\); \},/, "a token stops the clock");
  assert.match(form, /else if \(!giveUpTimer && !stuck && !spent\) armGiveUp\(\);/, "an error starts a wait only when none runs");
  assert.match(form, /"before-interactive-callback": \(\) => \{ asking = true; stuck = ""; armGiveUp\(\); refresh\(\); \},/, "a late checkbox is asked for");
  assert.match(form, /if \(token \|\| spent \|\| stuck \|\| finished\) return;/, "a spent token is not a failed check");
});

test("a press spends its token, anything but success asks for a new one, and success removes the widget", () => {
  assert.match(form, /const proof = takeToken\(\);/);
  assert.match(form, /if \(response && response\.ok && data\.ok\) return showDone\(\);\n    renewCheck\(\);/);
  assert.match(form, /function showDone\(\) \{\n    finished = true;\n    removeCheck\(\);/);
  assert.match(form, /turnstile\.remove\(check\)/);
});

test("only Lambda's own 429 is sent again: any other answer may have spent the token", () => {
  assert.match(form, /if \(!response \|\| response\.status !== 429 \|\| data\.error === "slow-down"\) break;/);
});

test("the widget loads only once the form is on screen", () => {
  assert.match(form, /new IntersectionObserver/);
  assert.doesNotMatch(markup, /challenges\.cloudflare\.com/);
});

test("it runs on older phones: none of the syntax that stopped the order form there", () => {
  const script = form.slice(form.indexOf("<script>"));
  assert.doesNotMatch(script, /\?\?|\?\.|replaceChildren|randomUUID|padStart/);
});

test("the form is on the home page and the order page, once each, with its own spot", () => {
  for (const [page, spot] of [["../src/index.njk", "home-subscribe"], ["../src/order.njk", "order-shut"]]) {
    const text = read(page);
    assert.equal(text.split('include "updates-form.njk"').length - 1, 1, page);
    assert.ok(text.includes(`{% set spot = "${spot}" %}{% include "updates-form.njk" %}`), page);
  }
});
