// Browser tests for the sign-up form (src/_includes/updates-form.njk), opt-in like order-form.cjs beside
// it: `npm run test:browsers` builds the site and runs both. Never in CI.
//
// The built pages are served from _site by a server in this process, with POST /api/subscribe stubbed in
// the same process and Turnstile running for real on Cloudflare's test keys (or a stand-in for its script,
// where the keys can't force a case). Nothing reaches the order service, Buttondown or the live widget.
//
//   BROWSERS=webkit,iphone15 npm run test:browsers   just those
//   SCENARIOS=happy npm run test:browsers            scenarios whose name matches the regex
//   SHOTS=/tmp/shots npm run test:browsers           also save screenshots of the form
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pw = require('playwright');

const REPO = path.join(__dirname, '..', '..');
const SITE = path.join(REPO, '_site');
const CONFIG = JSON.parse(fs.readFileSync(path.join(REPO, 'src/_data/site.json'), 'utf8'));
const SITE_KEY = CONFIG.turnstileSiteKey;
const KEYS = { pass: '1x00000000000000000000AA', fail: '2x00000000000000000000AB', interactive: '3x00000000000000000000FF' };
const SHOTS = process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the stub server: each browser context carries a cookie naming its scenario ----------------
const scenarios = new Map();
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.txt': 'text/plain', '.xml': 'application/xml', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  const id = (/(?:^|;\s*)scn=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
  const scn = scenarios.get(id);
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    if (!scn || url.pathname !== '/api/subscribe' || req.method !== 'POST') { res.writeHead(405); return res.end(); }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      scn.posts.push({ type: req.headers['content-type'], hashOk: crypto.createHash('sha256').update(raw).digest('hex') === req.headers['x-amz-content-sha256'], json });
      const step = scn.answers.length > 1 ? scn.answers.shift() : scn.answers[0];
      res.writeHead(step.status, { 'Content-Type': step.body ? 'application/json' : 'text/plain', 'Cache-Control': 'no-store' });
      res.end(step.body ? JSON.stringify(step.body) : 'Too Many Requests');
    });
    return;
  }
  let file = path.join(SITE, decodeURIComponent(url.pathname));
  if (file.endsWith('/')) file += 'index.html';
  else if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file += '/index.html';
  if (!file.startsWith(SITE) || !fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end(fs.readFileSync(path.join(SITE, '404.html'))); }
  let body = fs.readFileSync(file);
  // The test key for the scenario, in place of the live widget's.
  if (file.endsWith('.html') && scn) body = Buffer.from(body.toString('utf8').replaceAll(SITE_KEY, KEYS[scn.key || 'pass']));
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(body);
});

// ---- helpers -----------------------------------------------------------------------------------
const OK = { status: 200, body: { ok: true } };
const LINE = {
  checking: 'Checking your browser…',
  asking: 'Check the box above so we know you’re not a bot.',
  broken: 'Our spam check didn’t load. Reload the page to try again.',
  unsupported: 'This browser can’t run the check that confirms you’re not a bot. Try another browser.',
  stuck: 'The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.',
};
// Tinylytics stays off the page; this stands in for its event call and records what it got.
const COUNT = 'window.tinylytics = { event: (name, value) => { (window.__events = window.__events || []).push([name, value]); } };';
// A stand-in for Cloudflare's api.js. `render` gets the page's options as `o`. reset() asks again: each
// new token is `fake-<n>`, so a test can tell a fresh token from a spent one.
const fakeCheck = (render) => `(() => {
  let n = 0, o;
  const give = (ms) => setTimeout(() => o.callback('fake-' + (++n)), ms);
  window.__resets = 0; window.__removed = 0;
  window.turnstile = {
    render: (el, given) => { o = given; window.__options = given; ${render}; return 'w1'; },
    reset: () => { window.__resets++; give(300); },
    remove: () => { window.__removed++; },
  };
  setTimeout(() => window.onUpdatesCheck(), 0);
})();`;

function tools(page, scn, t) {
  const show = () => page.$eval('#updates-form', (e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const held = () => page.isDisabled('#updates-submit');
  const waitFree = (timeout = 20000) => page.waitForSelector('#updates-submit:not([disabled])', { timeout }).then(() => true, () => false);
  const line = () => page.textContent('#updates-check-hint');
  const waitLine = async (want, timeout = 25000) => { await page.waitForFunction((w) => document.getElementById('updates-check-hint').textContent === w, want, { timeout }).catch(() => {}); return line(); };
  const kind = () => page.evaluate(() => document.getElementById('updates-check-hint').dataset.kind || '');
  const altShown = () => page.isVisible('#updates-alt');
  const boxShows = () => page.waitForFunction(() => document.getElementById('updates-check').getBoundingClientRect().height > 30, null, { timeout: 20000 }).then(() => true, () => false);
  const waitError = async (timeout = 30000) => {
    await page.waitForFunction(() => { const e = document.getElementById('updates-error'); return !e.hidden && e.textContent; }, null, { timeout }).catch(() => {});
    return page.evaluate(() => { const e = document.getElementById('updates-error'); return e.hidden ? '' : e.textContent; });
  };
  const waitDone = (timeout = 30000) => page.waitForSelector('#updates-done:not([hidden])', { timeout }).then(() => true, () => false);
  const clickBox = async () => {
    await page.$eval('#updates-check', (e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await sleep(300);
    const b = await page.$eval('#updates-check', (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top }; });
    await page.mouse.click(b.x + 25, b.y + 30);
  };
  const events = () => page.evaluate(() => window.__events || []);
  const expect = (name, cond, detail) => t.checks.push({ name, ok: !!cond, detail: cond ? undefined : detail });
  const eq = (name, got, want) => expect(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  const shot = async (name) => { if (SHOTS) { await show(); await page.screenshot({ path: path.join(SHOTS, `${t.label}-${name}.png`) }); } };
  return { show, held, waitFree, line, waitLine, kind, altShown, boxShows, waitError, waitDone, clickBox, events, expect, eq, shot, posts: () => scn.posts };
}

// ---- scenarios: { page, key, answers, block, checkScript, init, noScript, run(x, page) } --------
const S = {};

// The home page: nothing loads until the form is on screen, then the widget shows, frees the button, and a
// press sends one sign-up with its token.
S.happyHome = { page: '/', init: COUNT, async run(x, page) {
  x.eq('the form is drawn', await page.isVisible('#updates-form'), true);
  x.eq('no widget before the form is on screen', await page.evaluate(() => typeof window.turnstile), 'undefined');
  x.expect('held before the check', await x.held(), 'enabled');
  await x.show();
  x.expect('the widget is shown', await x.boxShows(), 'no visible widget');
  x.expect('freed by the token', await x.waitFree(), 'still held');
  x.eq('nothing said once the token is in', await x.line(), '');
  await x.shot('ready');
  await page.fill('#updates-email', '  Reader@Example.com ');
  await page.click('#updates-submit');
  x.expect('done is shown', await x.waitDone(), 'no done message');
  await x.shot('done');
  x.eq('the form is gone', await page.isVisible('#updates-form'), false);
  x.eq('the widget is removed', await page.evaluate(() => document.getElementById('updates-check').childElementCount), 0);
  x.eq('one post', x.posts().length, 1);
  const post = x.posts()[0];
  x.eq('JSON with the body hash', [post.type, post.hashOk], ['application/json', true]);
  x.eq('what it sends', Object.keys(post.json).sort(), ['email', 'turnstile', 'website']);
  x.eq('the address, trimmed', post.json.email, 'Reader@Example.com');
  x.expect('a token', typeof post.json.turnstile === 'string' && post.json.turnstile.length > 10, post.json.turnstile);
  x.eq('the trap is empty', post.json.website, '');
  x.eq('counted as done', (await x.events()).filter((e) => e[0] === 'updates.done'), [['updates.done', 'home-subscribe']]);
  x.eq('no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
} };

// The order page out of season: the same form, there at once, and Enter sends it.
S.happyOrder = { page: '/order/', init: COUNT, async run(x, page) {
  x.expect('the season head shows', await page.isVisible('[data-window="closed"] h1'), 'closed head hidden: is site.json in an open window?');
  x.expect('freed by the token', await x.waitFree(), 'still held');
  x.expect('16px field, so iOS does not zoom', await page.$eval('#updates-email', (e) => parseFloat(getComputedStyle(e).fontSize) >= 16), 'small font');
  await x.shot('ready');
  await page.fill('#updates-email', 'reader@example.com');
  await page.press('#updates-email', 'Enter');
  x.expect('done is shown', await x.waitDone(), 'no done message');
  x.eq('one post', x.posts().length, 1);
  x.eq('counted as done', (await x.events()).filter((e) => e[0] === 'updates.done'), [['updates.done', 'order-shut']]);
  x.eq('no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
} };

// The browser's own check of the field comes first: a bad address spends no token.
S.badAddress = { page: '/order/', async run(x, page) {
  await x.waitFree();
  await page.fill('#updates-email', 'not-an-address');
  await page.click('#updates-submit');
  await sleep(800);
  x.eq('nothing sent', x.posts().length, 0);
  x.eq('still free: the token is unspent', await x.held(), false);
} };

// Cloudflare's always-fails key: the button never frees, and after the wait the page says so and offers
// the list's own page.
S.checkFails = { page: '/order/', key: 'fail', init: COUNT, async run(x, page) {
  x.eq('checking first', await x.waitLine(LINE.checking, 5000), LINE.checking);
  x.eq('said after the wait', await x.waitLine(LINE.stuck), LINE.stuck);
  x.eq('styled as a stop', await x.kind(), 'stop');
  x.expect('held', await x.held(), 'enabled');
  x.expect('the list’s page is offered', await x.altShown(), 'hidden');
  await x.shot('stuck');
  await page.fill('#updates-email', 'reader@example.com');
  await page.press('#updates-email', 'Enter');
  await sleep(500);
  x.eq('nothing sent', x.posts().length, 0);
  x.eq('counted once', (await x.events()).filter((e) => e[0] === 'updates.stopped').length, 1);
} };

// Cloudflare's always-asks key: the checkbox is asked for, never given up on, and answering it frees the button.
S.checkAsks = { page: '/order/', key: 'interactive', async run(x, page) {
  x.eq('asks for the box', await x.waitLine(LINE.asking), LINE.asking);
  x.eq('not a stop', await x.kind(), '');
  x.expect('held meanwhile', await x.held(), 'enabled');
  await x.shot('asking');
  await sleep(16000);
  x.eq('still asking after the wait', await x.line(), LINE.asking);
  await x.clickBox();
  x.expect('freed by the box', await x.waitFree(), 'still held');
  await page.fill('#updates-email', 'reader@example.com');
  await page.click('#updates-submit');
  x.expect('done is shown', await x.waitDone(), 'no done message');
} };

// Cloudflare's script blocked: said at once, before any press.
S.checkBlocked = { page: '/order/', block: /challenges\.cloudflare\.com/, init: COUNT, async run(x, page) {
  x.eq('said', await x.waitLine(LINE.broken), LINE.broken);
  x.eq('styled as a stop', await x.kind(), 'stop');
  x.expect('held', await x.held(), 'enabled');
  x.expect('the list’s page is offered', await x.altShown(), 'hidden');
  x.eq('counted', (await x.events()).filter((e) => e[0] === 'updates.stopped'), [['updates.stopped', 'check-broken']]);
} };

S.checkUnsupported = { page: '/order/', checkScript: fakeCheck('setTimeout(() => o["unsupported-callback"](), 50)'), async run(x) {
  x.eq('said', await x.waitLine(LINE.unsupported), LINE.unsupported);
  x.expect('held', await x.held(), 'enabled');
} };

// An error Cloudflare never retries is said at once; one it retries is waited out, and the token frees the button.
S.checkFinalError = { page: '/order/', checkScript: fakeCheck('setTimeout(() => o["error-callback"]("110200"), 50)'), async run(x) {
  x.eq('said at once', await x.waitLine(LINE.stuck, 4000), LINE.stuck);
  x.expect('held', await x.held(), 'enabled');
} };
S.checkRetries = { page: '/order/', checkScript: fakeCheck('setTimeout(() => o["error-callback"]("300030"), 50); give(2500)'), async run(x) {
  await sleep(600);
  x.eq('still checking', await x.line(), LINE.checking);
  x.expect('freed by the late token', await x.waitFree(8000), 'still held');
  x.eq('nothing said', await x.line(), '');
} };

// The widget's options, as the pattern has them.
S.options = { page: '/order/', checkScript: fakeCheck('give(100)'), async run(x, page) {
  await x.waitFree();
  const o = await page.evaluate(() => { const g = window.__options; return { action: g.action, appearance: g.appearance, theme: g.theme, size: g.size, refresh: g['refresh-expired'], retry: g.retry, interval: g['retry-interval'] }; });
  x.eq('options', { ...o, size: undefined }, { action: 'subscribe', appearance: 'always', theme: 'light', size: undefined, refresh: 'auto', retry: 'auto', interval: 2000 });
  x.expect('a size that fits', ['flexible', 'compact'].includes(o.size), o.size);
} };

// A token that expires holds the button again until the widget's refresh.
S.expires = { page: '/order/', checkScript: fakeCheck('give(100); setTimeout(() => o["expired-callback"](), 800); give(1800)'), async run(x) {
  x.expect('freed', await x.waitFree(), 'held');
  await sleep(900);
  x.expect('held again once it expires', await x.held(), 'enabled');
  x.eq('checking again', await x.line(), LINE.checking);
  x.expect('freed by the refresh', await x.waitFree(5000), 'held');
} };

// A refused token: said, the widget is reset, the button is held until the new token, and the next press
// sends the new one, never the spent one.
S.refusedToken = { page: '/order/', checkScript: fakeCheck('give(100)'), answers: [{ status: 422, body: { error: 'turnstile' } }, OK], async run(x, page) {
  await x.waitFree();
  await page.fill('#updates-email', 'reader@example.com');
  await page.click('#updates-submit');
  x.eq('said', await x.waitError(), 'Our spam check didn’t go through. Wait a moment, then press Sign up again.');
  x.eq('the widget was reset', await page.evaluate(() => window.__resets), 1);
  x.expect('freed by the new token', await x.waitFree(), 'held');
  await page.click('#updates-submit');
  x.expect('done is shown', await x.waitDone(), 'no done message');
  x.eq('two posts, two tokens', x.posts().map((p) => p.json.turnstile), ['fake-1', 'fake-2']);
  x.eq('the widget is removed', await page.evaluate(() => window.__removed), 1);
} };

// What the service can answer, and what the page says for each.
const says = (answer, words, alt) => ({ page: '/order/', checkScript: fakeCheck('give(100)'), answers: [answer], async run(x, page) {
  await x.waitFree();
  await page.fill('#updates-email', 'reader@example.com');
  await page.click('#updates-submit');
  x.eq('said', await x.waitError(), words);
  x.eq('the list’s page is offered', await x.altShown(), alt);
  x.eq('sent once', x.posts().length, 1);
  x.expect('free again with a new token', await x.waitFree(), 'held');
  x.eq('the address is kept', await page.inputValue('#updates-email'), 'reader@example.com');
} });
S.saysInvalid = says({ status: 422, body: { error: 'invalid' } }, 'That email address doesn’t look right. Check it and press Sign up again.', false);
S.saysRefused = says({ status: 422, body: { error: 'refused' } }, `We couldn’t add that address. Try another one, or email ${CONFIG.email}.`, true);
S.saysSlowDown = says({ status: 429, body: { error: 'slow-down' } }, `That’s a lot of sign-ups in a short time. Try again in a while, or email ${CONFIG.email}.`, false);
S.saysTryAgain = says({ status: 503, body: { error: 'try-again' } }, 'Something went wrong on our end. Press Sign up again in a minute.', true);

// Lambda's own 429 (the service is busy with another request) never reached the service: sent again, same token.
S.busy = { page: '/order/', checkScript: fakeCheck('give(100)'), answers: [{ status: 429 }, OK], async run(x, page) {
  await x.waitFree();
  await page.fill('#updates-email', 'reader@example.com');
  await page.click('#updates-submit');
  x.expect('held while it is on its way', await x.held(), 'enabled');
  x.expect('done is shown', await x.waitDone(), 'no done message');
  x.eq('sent twice with one token', x.posts().map((p) => p.json.turnstile), ['fake-1', 'fake-1']);
} };

// A double press sends once.
S.doublePress = { page: '/order/', checkScript: fakeCheck('give(100)'), async run(x, page) {
  await x.waitFree();
  await page.fill('#updates-email', 'reader@example.com');
  await page.evaluate(() => { const b = document.getElementById('updates-submit'); b.click(); b.click(); });
  x.expect('done is shown', await x.waitDone(), 'no done message');
  x.eq('one post', x.posts().length, 1);
} };

// An older browser, without IntersectionObserver: the check starts with the page.
S.olderBrowser = { page: '/order/', init: 'delete window.IntersectionObserver;', async run(x, page) {
  x.expect('freed by the token', await x.waitFree(), 'still held');
  await page.fill('#updates-email', 'reader@example.com');
  await page.click('#updates-submit');
  x.expect('done is shown', await x.waitDone(), 'no done message');
} };

// Without JavaScript: no dead form, a link to the list's own page.
S.noScript = { page: '/order/', noScript: true, async run(x, page) {
  x.eq('the form stays hidden', await page.isVisible('#updates-form'), false);
  x.eq('the link is there', await page.getAttribute('[data-window="closed"] noscript a, [data-window="closed"] .updates-noscript a', 'href').catch(() => null), CONFIG.updatesUrl);
} };

const D = pw.devices;
const ENGINES = {
  chromium: { type: 'chromium', ctx: { viewport: { width: 1280, height: 900 } } },
  firefox: { type: 'firefox', ctx: { viewport: { width: 1280, height: 900 } } },
  webkit: { type: 'webkit', ctx: { viewport: { width: 1280, height: 900 } } },
  iphone15: { type: 'webkit', ctx: D['iPhone 15'] },
  pixel7: { type: 'chromium', ctx: D['Pixel 7'] },
  iphoneSE: { type: 'webkit', ctx: D['iPhone SE'], sizes: true },
  galaxyS8: { type: 'chromium', ctx: D['Galaxy S8'], sizes: true },
  chrome: { type: 'chromium', launch: { channel: 'chrome' }, ctx: { viewport: { width: 1440, height: 900 } }, named: true },
};
const NOISE = /challenges\.cloudflare|turnstile|Failed to load resource|tinylytics|net::ERR_FAILED|403|Private Access Token|xr-spatial|preload/i;

let BASE;
async function runOne(browser, eng, name, label) {
  const sc = S[name];
  const id = crypto.randomUUID();
  const scn = { key: sc.key, answers: structuredClone(sc.answers || [OK]), posts: [] };
  scenarios.set(id, scn);
  const context = await browser.newContext({ ...eng.ctx, baseURL: BASE, javaScriptEnabled: !sc.noScript });
  await context.addCookies([{ name: 'scn', value: id, url: BASE }]);
  if (sc.init) await context.addInitScript(sc.init);
  const t = { label: `${label}-${name}`, checks: [], errors: [], external: new Set() };
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(BASE) || !/^https?:/.test(u)) return route.continue();
    const host = new URL(u).host;
    if (sc.block && sc.block.test(u)) return route.abort();
    if (sc.checkScript !== undefined && /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/.test(u)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: sc.checkScript });
    if (/(^|\.)cloudflare\.com$|fonts\.(googleapis|gstatic)\.com$/.test(host)) return route.continue();
    if (host !== 'tinylytics.app') t.external.add(host);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => t.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !NOISE.test(m.text())) t.errors.push(`console: ${m.text().slice(0, 200)}`); });
  const x = tools(page, scn, t);
  try {
    await page.goto(sc.page);
    await sc.run(x, page, t);
  } catch (e) {
    t.checks.push({ name: 'scenario threw', ok: false, detail: e.message.split('\n')[0] });
  }
  if (t.external.size) t.checks.push({ name: 'no requests to other hosts', ok: false, detail: [...t.external] });
  await context.close();
  scenarios.delete(id);
  return t;
}

const wanted = process.env.BROWSERS ? process.env.BROWSERS.split(',').map((s) => s.trim()).filter(Boolean) : Object.keys(ENGINES).filter((k) => !ENGINES[k].named);
const only = process.env.SCENARIOS ? new RegExp(process.env.SCENARIOS) : null;

test('sign-up form in real browsers', { concurrency: true }, async (top) => {
  assert.ok(fs.existsSync(path.join(SITE, 'order', 'index.html')), 'no _site/order/index.html: run npm run build first (npm run test:browsers does)');
  for (const label of wanted) assert.ok(ENGINES[label], `unknown browser ${label}; known: ${Object.keys(ENGINES).join(', ')}`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  top.after(() => server.close());
  await Promise.all(wanted.filter((label) => ENGINES[label]).map((label) => top.test(label, { concurrency: 4 }, async (et) => {
    const eng = ENGINES[label];
    const browser = await pw[eng.type].launch(eng.launch || {});
    et.diagnostic(`${eng.type} ${browser.version()}`);
    const names = Object.keys(S).filter((n) => (eng.sizes ? /^happy/.test(n) : true)).filter((n) => !only || only.test(n));
    try {
      await Promise.all(names.map((name) => et.test(name, async () => {
        const r = await runOne(browser, eng, name, label);
        const bad = r.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)}`);
        assert.deepEqual([...bad, ...r.errors], [], `${label} ${name}`);
      })));
    } finally {
      await browser.close();
    }
  })));
});
