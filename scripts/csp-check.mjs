#!/usr/bin/env node
// Loads live pages with a Content-Security-Policy added to each document response and lists what the
// browser would block. Reads only: nothing is submitted. Run it before changing the policy in
// infra/templates.mjs or adding an embed, with the policy to try:
//
//   node scripts/csp-check.mjs                      the policy in infra/templates.mjs, the usual pages
//   node scripts/csp-check.mjs "default-src 'none'" a control: this one must list violations
//   node scripts/csp-check.mjs "" /order/ /faq/     the template's policy on the pages named
//
// It uses a desktop browser's user agent because Tinylytics answers a headless one with 404.
import { chromium } from 'playwright';
import { CONTENT_SECURITY_POLICY } from '../infra/templates.mjs';

const ORIGIN = 'https://things4good.xyz';
const PAGES = ['/', '/order/', '/preorder/', '/candles/', '/faq/', '/pay/', '/maker-night/', '/stats/', '/care/', '/impact/', '/2026/', '/2021/', '/holiday-market-2026/', '/print/', '/no-such-page/'];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const [given, ...named] = process.argv.slice(2);
const policy = given || CONTENT_SECURITY_POLICY;
const browser = await chromium.launch();
const context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 } });
let total = 0;
for (const path of named.length ? named : PAGES) {
  const page = await context.newPage();
  const seen = new Set();
  await page.exposeFunction('cspHit', (hit) => seen.add(hit));
  await page.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (e) =>
      window.cspHit(`${e.effectiveDirective} ${e.blockedURI || 'inline'} ${e.sourceFile || ''}:${e.lineNumber || ''}`)
    )
  );
  await page.route(
    (url) => url.origin === ORIGIN,
    async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': policy } });
    }
  );
  let status;
  try {
    status = (await page.goto(ORIGIN + path, { waitUntil: 'load', timeout: 45000 })).status();
  } catch (error) {
    status = `failed: ${error.message.split('\n')[0]}`;
    total += 1;
  }
  await page.mouse.wheel(0, 4000);
  await page.waitForTimeout(5000);
  total += seen.size;
  console.log(path, status, 'would block:', seen.size);
  for (const hit of [...seen].slice(0, 12)) console.log('   ', hit);
  await page.close();
}
await browser.close();
console.log(total ? `${total} problems` : 'nothing blocked');
process.exit(total ? 1 : 0);
