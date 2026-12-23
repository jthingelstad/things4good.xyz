// Every link to the order page counts as order.link with the place it sits (AGENTS.md, "Tinylytics
// kudos and events"), and nothing links the address that moved. Read from the templates, so a new
// link without its tag fails here instead of going uncounted.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const dirs = ["../src/", "../src/_includes/"];
const files = dirs.flatMap((dir) => readdirSync(new URL(dir, import.meta.url))
  .filter((name) => name.endsWith(".njk") && name !== "llms.txt.njk")
  .map((name) => [dir + name, readFileSync(new URL(dir + name, import.meta.url), "utf8")]));

test("every link to /order/ is tagged order.link with a place", () => {
  let seen = 0;
  for (const [name, text] of files) {
    for (const [tag] of text.matchAll(/<a\b[^>]*href="\/order\/(?:#[^"]*)?"[^>]*>/g)) {
      seen += 1;
      assert.match(tag, /data-tinylytics-event="order\.link" data-tinylytics-event-value="[a-z-]+"/, `${name}: ${tag}`);
    }
  }
  assert.ok(seen > 10, `only ${seen} order links found: has the markup changed?`);
});

test("no page links /preorder/, which moved to /order/", () => {
  for (const [name, text] of files) assert.ok(!/href="\/preorder\//.test(text), name);
});
