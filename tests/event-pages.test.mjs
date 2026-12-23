// The year pages (src/event.njk) from metrics.eventPages, one per year: everything raised that
// year, at the sale, online and at markets. Their URLs go out in email, so a year's address
// must not move, and an address that did move (a market's own page, /preorder/) still lands.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const metrics = require("../src/_data/metrics.js");
const { eventPages, moved } = metrics;
const { events, years } = require("../src/_data/events.json");
const causes = require("../src/_data/causes.json");

test("every year has one page at its year, and no page lands on another", () => {
  for (const year of years) assert.equal(eventPages.filter((page) => page.path === String(year.year)).length, 1, String(year.year));
  const paths = eventPages.map((page) => page.path);
  assert.equal(new Set(paths).size, paths.length);
  const others = readdirSync("src").filter((name) => name.endsWith(".njk")).map((name) => name.replace(".njk", ""));
  for (const path of [...paths, ...moved.map((m) => m.from)]) {
    assert.match(path, /^[a-z0-9-]+$/, "the card maker takes only this shape");
    assert.ok(!others.includes(path), path);
  }
});

test("an address that had its own page still lands: a market on its year, /preorder/ on /order/", () => {
  const froms = moved.map((m) => m.from);
  assert.equal(new Set(froms).size, froms.length);
  // These three went out in email before the year pages. An event since then never had a page.
  for (const from of ["holiday-market-2025", "holiday-market-2026", "preorder"]) assert.ok(froms.includes(from), from);
  for (const event of events.filter((e) => froms.includes(e.slug))) {
    assert.equal(moved.find((m) => m.from === event.slug).to, `/${event.year}/`);
  }
  for (const m of moved) {
    assert.ok(!eventPages.some((page) => page.path === m.from), m.from);
    const target = m.to.replace(/^\/|\/$/g, "");
    assert.ok(eventPages.some((page) => page.path === target) || existsSync(`src/${target}.njk`), m.to);
  }
});

test("a year is the sum of where it sold, and of what its non-profits got", () => {
  const cents = (n) => Math.round(n * 100);
  for (const year of years) {
    const sum = (rows, key) => rows.reduce((total, row) => total + cents(row[key]), 0);
    assert.equal(sum(year.channels, "raised"), cents(year.raised), `${year.year} channels`);
    assert.equal(sum(year.channels, "orders"), cents(year.orders), `${year.year} orders`);
    assert.equal(sum(year.channels, "candles"), cents(year.candles), `${year.year} candles`);
    assert.equal(sum(year.supported, "amount"), cents(year.raised), `${year.year} non-profits`);
    for (const channel of year.channels) assert.match(channel.kind, /^(candle-sale|online|special-event)$/);
  }
  assert.equal(metrics.grandTotal, years.reduce((total, year) => total + year.raised, 0));
  assert.equal(metrics.channelTotals.reduce((total, c) => total + c.raised, 0), metrics.grandTotal);
  assert.equal(metrics.perYear.length, years.length);
});

test("a chart never draws a channel it has no colour for", () => {
  const css = readFileSync("src/styles.css", "utf8");
  for (const c of metrics.channelLegend) {
    assert.ok(css.includes(`.seg--${c.key}`), c.key);
    assert.ok(css.includes(`.chan--${c.key}`), c.key);
  }
  for (const year of metrics.perYear) for (const c of year.channels) assert.ok(metrics.channelLegend.some((l) => l.key === c.key), c.name);
});

test("this year's picks hold a page with a slot per family member until they move to events.json", () => {
  const page = eventPages.find((p) => p.path === String(causes.year));
  const finished = years.some((y) => y.year === causes.year);
  if (!causes.list.length && !finished) return assert.equal(page, undefined);
  if (finished) return assert.equal(page.upcoming, false);
  assert.equal(page.upcoming, true);
  assert.deepEqual(page.picks.map((p) => p.who), ["Jamie", "Tammy", "Mazie", "Tyler"]);
  for (const pick of causes.list) assert.ok(page.picks.includes(pick), pick.who);
});

test("past notes stay whole, not cut to fit a card", () => {
  const longest = Math.max(...years.flatMap((y) => y.supported.map((s) => s.reason.length)));
  assert.ok(longest > 230, "the Impact card's Read full note only shows past 230 characters");
});

test("every pick's logo is on disk and named for its slug", () => {
  for (const pick of causes.list) {
    assert.ok(existsSync(`src/images/logos/${pick.logo}`), pick.slug);
    assert.ok(pick.logo.startsWith(pick.slug), pick.slug);
  }
});
