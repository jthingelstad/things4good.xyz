// The sign-up form (src/_includes/updates-form.njk) posts straight to Buttondown, so what it sends
// is all there is to it. It must look like a sign-up on Buttondown's own page for the list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const form = readFileSync(new URL("../src/_includes/updates-form.njk", import.meta.url), "utf8");
const names = [...form.matchAll(/<input[^>]*\sname="([^"]+)"/g)].map((m) => m[1]);

test("the sign-up form is a plain post to the family list's embed endpoint", () => {
  assert.match(form, /<form[^>]*action="https:\/\/buttondown\.com\/api\/emails\/embed-subscribe\/things4good"[^>]*method="post"/);
  assert.deepEqual(names.sort(), ["email", "embed", "metadata__segment:Candles"]);
});

test("it never sends a tag: Buttondown would make a new one from a name it does not know", () => {
  assert.ok(!names.includes("tag"));
  assert.match(form, /name="metadata__segment:Candles" value="True"/);
});
