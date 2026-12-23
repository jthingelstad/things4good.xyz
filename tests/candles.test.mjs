// The lineup on /candles/ (src/_data/candles.json). A new scent can go up before
// its label is drawn, so art is optional, but a scent always needs its words.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const candles = createRequire(import.meta.url)("../src/_data/candles.json");

test("every scent has a name and words, and any art it names exists", () => {
  for (const scent of candles.scents) {
    assert.ok(scent.name && scent.description, scent.slug);
    if (scent.art) assert.ok(existsSync(`src${scent.art}`), scent.art);
  }
  const slugs = candles.scents.map((scent) => scent.slug);
  assert.equal(new Set(slugs).size, slugs.length);
});

test("scents and kinds name each other, and only a kind with no scents listed carries words", () => {
  const scents = candles.scents.filter((scent) => scent.kinds);
  for (const kind of candles.kinds) {
    assert.ok(kind.name && kind.oz, kind.slug);
    // The regular candle is site.pricePerCandle, never repeated here.
    assert.equal(Boolean(kind.donation), kind.slug !== "candle", `${kind.slug} donation`);
    assert.deepEqual(kind.scents, scents.filter((scent) => scent.kinds.includes(kind.slug)).map((scent) => scent.name), kind.slug);
    assert.ok(kind.scents.length || kind.description, kind.slug);
    if (kind.art) assert.ok(existsSync(`src${kind.art}`), kind.art);
  }
  const known = candles.kinds.map((kind) => kind.slug);
  for (const scent of scents) assert.ok(scent.kinds.length && scent.kinds.every((kind) => known.includes(kind)), scent.slug);
});
