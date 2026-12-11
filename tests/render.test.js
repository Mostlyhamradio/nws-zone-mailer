// Headless render check: node tests/render.test.js
// Opens dist/zone-mailer.html from file:// at desktop and phone sizes, takes screenshots,
// fails on console errors or any network request, and checks Broward zone geography.
'use strict';
const { chromium } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

const page_url = pathToFileURL(path.join(__dirname, '..', 'dist', 'zone-mailer.html')).href;
const shots = path.join(__dirname, 'screenshots');
fs.rmSync(shots, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });

const zone = (page, u) => page.evaluate((u) => window.__zm.zone(u), u);
const mid = (z) => ({ x: (z.bb[0] + z.bb[2]) / 2, y: (z.bb[1] + z.bb[3]) / 2 });

// Screen position of a zone's label point (always inside the zone).
async function screenPoint(page, u) {
  return page.evaluate((u) => {
    const z = window.__zm.zone(u), svg = document.getElementById('map');
    let pt = svg.createSVGPoint(); pt.x = z.lx; pt.y = z.ly; pt = pt.matrixTransform(svg.getScreenCTM());
    return { x: pt.x, y: pt.y };
  }, u);
}
async function tapZone(page, u, touch) {
  await page.evaluate((u) => window.__zm.focus(u), u);
  const p = await screenPoint(page, u);
  const hit = await page.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e && e.getAttribute('data-ugc'); }, p);
  assert.equal(hit, u, 'label point of ' + u + ' hits the zone');
  if (touch) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
}

async function run(name, ctxOpts) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [], requests = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('request', (r) => { if (r.url() !== page_url) requests.push(r.url()); });

  const t0 = Date.now();
  await page.goto(page_url);
  await page.waitForSelector('#z-FLZ072');
  const loadMs = Date.now() - t0;
  assert.equal(await page.locator('#lyr-land path.zone').count() > 4000, true, 'national land zones drawn');
  await page.screenshot({ path: path.join(shots, name + '-initial.png'), fullPage: true });

  // Broward geography (canvas units: x grows east, y grows south).
  const z071 = mid(await zone(page, 'FLZ071')), z072 = mid(await zone(page, 'FLZ072')), z172 = mid(await zone(page, 'FLZ172'));
  const pb = mid(await zone(page, 'FLZ068')), md = mid(await zone(page, 'FLZ074'));
  assert.ok(z071.x < z072.x && z072.x < z172.x, 'Inland Broward west of Metro, Metro west of Coastal');
  for (const z of [z071, z072, z172]) assert.ok(pb.y < z.y && z.y < md.y, 'Broward between Palm Beach and Miami-Dade');
  // Sanity on the national layout: Seattle area north-west of Miami, Maine north-east.
  const wa = mid(await zone(page, 'WAZ315')), me = mid(await zone(page, 'MEZ001'));
  assert.ok(wa.x < z072.x && wa.y < z072.y && me.x > wa.x && me.y < z072.y, 'national layout');

  // Tap Metro Broward -> exact email; office panel switches to Miami.
  await tapZone(page, 'FLZ072', !!ctxOpts.hasTouch);
  assert.equal(await page.locator('#emails pre').first().textContent(), 'open\ncd data\ncd forecasts\ncd zone\ncd fl\nget flz072.txt\nquit');
  assert.match(await page.locator('#info').textContent(), /FLZ072.*flz072\.txt/s);
  assert.equal(await page.locator('#office').inputValue(), 'MFL');
  assert.ok(await page.locator('#office-items input[data-item="CWF-MFL"]').count() === 1, 'Miami office lists its CWF');
  await page.locator('#mapwrap').screenshot({ path: path.join(shots, name + '-broward-zoom.png') });

  // Marine zone -> its own zone file; office coastal waters file named as the whole-area option.
  await page.evaluate(() => window.__zm.select([]));
  await tapZone(page, 'AMZ671', !!ctxOpts.hasTouch);
  assert.match(await page.locator('#info').textContent(),
    /AMZ671.*data\/forecasts\/marine\/coastal\/am\/amz671\.txt.*this zone only.*fzus52\.kmfl\.cwf\.mfl\.txt.*synopsis/s);
  assert.ok((await page.textContent('#emails')).includes('cd marine\ncd coastal\ncd am\nget amz671.txt'), 'AMZ671 alone is requested');
  assert.equal(await page.$$eval('#map .zone.marine.on', (ps) => ps.length), 1, 'only the tapped marine zone is highlighted');
  await page.locator('#mapwrap').screenshot({ path: path.join(shots, name + '-marine-zone.png') });

  // A Great Lakes zone elsewhere in the country.
  await tapZone(page, 'LMZ740', !!ctxOpts.hasTouch);
  assert.match(await page.locator('#info').textContent(), /LMZ740.*near_shore\/lm\/lmz740\.txt.*fzus53\.klot\.nsh\.lot\.txt/s);
  await page.locator('#mapwrap').screenshot({ path: path.join(shots, name + '-chicago-zoom.png') });

  // Preset -> 3 emails in order.
  await page.click('#clear');
  await page.click('#p-metro');
  const dirs = await page.$$eval('#emails .email h3', (hs) => hs.map((h) => h.textContent.replace(/^.*— /, '')));
  assert.deepEqual(dirs, ['data/forecasts/zone/fl', 'data/raw/fz', 'data/hurricane_products/atlantic/weather']);

  // Search.
  await page.fill('#q', 'broward');
  const found = await page.$$eval('#results input[data-item]', (cs) => cs.map((c) => c.getAttribute('data-item')));
  for (const u of ['FLZ071', 'FLZ072', 'FLZ172']) assert.ok(found.includes(u), 'search finds ' + u);
  await page.screenshot({ path: path.join(shots, name + '-search.png'), fullPage: false });

  // ZIP search: Census ZCTA interior point -> zone (plus neighbours for big/border ZIPs).
  const zipCases = { '33301': 'FLZ172', '33325': 'FLZ072', '98101': 'WAZ315', '10001': 'NYZ072', '80202': 'COZ040', '99501': 'AKZ701', '00901': 'PRZ001' };
  for (const [zip, ugc] of Object.entries(zipCases)) {
    assert.equal((await page.evaluate((z) => window.__zm.zip(z), zip))[0], ugc, 'ZIP ' + zip);
  }
  await page.fill('#q', '33301');
  const zipHit = await page.$$eval('#results input[data-item]', (cs) => cs.map((c) => c.getAttribute('data-item')));
  assert.deepEqual(zipHit, ['FLZ172'], 'ZIP search result');
  await page.check('#results input[data-item="FLZ172"]');
  assert.ok((await page.textContent('#emails')).includes('get flz172.txt'), 'ZIP result selects the zone');
  await page.screenshot({ path: path.join(shots, name + '-zip.png'), fullPage: false });
  await page.fill('#q', '33332');
  assert.ok((await page.textContent('#results')).includes('may be in'), 'border ZIP lists neighbours');
  await page.fill('#q', '12345');
  assert.ok((await page.textContent('#results')).includes('not in the Census ZIP list'), 'unknown ZIP message');
  await page.fill('#q', '');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, 'no horizontal page scroll (' + overflow + 'px)');
  await page.evaluate(() => window.__zm.select([]));
  await page.click('#z-reset');
  await page.screenshot({ path: path.join(shots, name + '-preset.png'), fullPage: true });

  await browser.close();
  assert.deepEqual(errors, [], name + ': console errors');
  assert.deepEqual(requests, [], name + ': network requests');
  console.log('ok', name, 'load', loadMs + 'ms', 'Broward x: inland', z071.x.toFixed(1), 'metro', z072.x.toFixed(1), 'coastal', z172.x.toFixed(1));
}

(async () => {
  await run('desktop', { viewport: { width: 1366, height: 900 } });
  await run('phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const browser = await chromium.launch();
  const p = await (await browser.newContext({ viewport: { width: 1366, height: 900 }, colorScheme: 'dark' })).newPage();
  await p.goto(page_url);
  await p.waitForSelector('#z-FLZ072');
  await p.screenshot({ path: path.join(shots, 'desktop-dark.png') });
  await browser.close();
  console.log('render tests passed; screenshots in', shots);
})().catch((e) => { console.error(e); process.exit(1); });
