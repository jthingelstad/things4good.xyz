// npm run data (scripts/data.mjs): where it looks for the family's other repo, and what it
// names and says when it opens a pull request. The reading of Grist itself is t4g-candles' own.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FILES, branchName, findCandles, pullRequestBody } from "../scripts/data.mjs";

test("the other repo is found beside this one, or where T4G_CANDLES_DIR says", () => {
  const base = mkdtempSync(join(tmpdir(), "t4g-find-"));
  try {
    const site = join(base, "things4good.xyz");
    mkdirSync(site);
    assert.equal(findCandles(site, {}), null);
    for (const dir of ["t4g-candles", "elsewhere"]) {
      mkdirSync(join(base, dir, "scripts"), { recursive: true });
      writeFileSync(join(base, dir, "scripts/export_site.py"), "");
    }
    assert.equal(findCandles(site, {}), join(base, "t4g-candles"));
    assert.equal(findCandles(site, { T4G_CANDLES_DIR: join(base, "elsewhere") }), join(base, "elsewhere"));
    assert.equal(findCandles(site, { T4G_CANDLES_DIR: join(base, "missing") }), join(base, "t4g-candles"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("it writes the four data files the pages read, and nothing else", () => {
  assert.deepEqual([...FILES].sort(), ["candles.json", "causes.json", "events.json", "saleStats.json"]);
});

test("a rebuild's branch is named for its minute, and its pull request carries the report", () => {
  assert.equal(branchName(new Date(2027, 0, 5, 9, 7)), "data-2027-01-05-0907");
  const body = pullRequestBody("== events.json: 2 difference(s)\n");
  assert.match(body, /== events\.json: 2 difference\(s\)/);
  assert.match(body, /Merging publishes it\./);
});
