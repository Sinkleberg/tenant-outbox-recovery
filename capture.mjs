import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [module, executablePath, imageFile] = process.argv.slice(2);
if (process.argv.length !== 5)
  throw new Error('Usage: node capture.mjs <Playwright module directory> <Chromium executable> <PNG output>');
const { chromium } = createRequire(import.meta.url)(resolve(module));
const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-gpu'] });
const errors = [];
const network = [];
const url = new URL('./index.html', import.meta.url);

async function open(options) {
  const context = await browser.newContext({ ...options, offline: true });
  await context.route(/^(http|https):\/\//, async route => {
    network.push(route.request().url());
    await route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.goto(url.href, { waitUntil: 'load' });
  return page;
}

async function checkNoOverflow(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

try {
  const desktop = await open({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  assert.equal(await desktop.locator('#transition').innerText(), 'Blocked → Sent');
  assert.equal(await desktop.locator('#deliveries').innerText(), '5');
  assert.equal(await desktop.locator('#effects').innerText(), '3');
  assert.equal(await desktop.locator('#event-rows tr').count(), 4);
  await checkNoOverflow(desktop);
  assert.ok((await desktop.locator('footer').boundingBox()).y + (await desktop.locator('footer').boundingBox()).height <= 900);

  const ridge = desktop.getByRole('button', { name: 'Ridge' });
  await ridge.focus();
  await desktop.keyboard.press('Enter');
  assert.equal(await ridge.getAttribute('aria-pressed'), 'true');
  assert.equal(await desktop.locator('#filter-status').innerText(), '2 events shown');
  const ridgeRows = await desktop.locator('#event-rows tr').allTextContents();
  assert.equal(ridgeRows.length, 2);
  assert.ok(ridgeRows.some(row => row.includes('evt-0007') && row.includes('0 units') && row.includes('Blocked')));

  await desktop.getByText('How the result was checked', { exact: true }).click();
  assert.match(await desktop.locator('#oracle-note').innerText(), /Harbor 5 and Ridge 4 units/);
  assert.equal(await desktop.locator('details').getAttribute('open'), '');
  await desktop.getByText('How the result was checked', { exact: true }).click();
  await desktop.getByRole('button', { name: 'All', exact: true }).click();
  await desktop.evaluate(() => document.activeElement.blur());
  await desktop.mouse.move(4, 4);

  const mobile = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await mobile.getByRole('button', { name: 'Harbor' }).tap();
  assert.equal(await mobile.locator('#event-rows tr').count(), 2);
  assert.ok((await mobile.locator('#event-rows tr').first().innerText()).includes('+7 units'));
  await checkNoOverflow(mobile);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await desktop.screenshot({ path: imageFile, animations: 'disabled' });
  const png = readFileSync(imageFile);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.deepEqual([width, height], [2880, 1800]);
  console.log(JSON.stringify({
    source: fileURLToPath(url).endsWith('index.html') ? 'index.html via file://' : 'unexpected',
    desktop: '1440x900', mobile: '390x844', keyboardFilter: true, allRows: 4,
    evidenceDetails: true, externalRequests: network.length, browserErrors: errors.length,
    horizontalOverflow: false, png: { width, height },
  }));
} finally {
  await browser.close();
}
