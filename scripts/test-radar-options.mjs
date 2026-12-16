import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { preview } from 'astro';
import { createGitHubPublisher } from './editor/github-publisher.mjs';
import { createSiteOptionsStore } from './editor/site-options.mjs';
import { startEditor } from './editor/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'hamblin-radar-options-'));
const sha = (raw) => createHash('sha1').update('blob ' + Buffer.byteLength(raw) + '\0').update(raw).digest('hex');
const ptype = JSON.stringify({ radarDisplay: 'precipitation-type' }, null, 2) + '\n';
const reflectivity = JSON.stringify({ radarDisplay: 'reflectivity' }, null, 2) + '\n';
let remote = ptype;
let fail = false;
let uploads = 0;
const publisher = createGitHubPublisher(temporary, async (path, token, method = 'GET', body) => {
  assert.equal(token, 'github_pat_test_fixture_1234567890');
  if (!path.includes('/contents/')) return { status: 200, data: {} };
  assert.ok(path.includes('/contents/src/data/site-options.json'));
  if (method === 'GET') return { status: 200, data: { sha: sha(remote), encoding: 'base64', size: remote.length, content: Buffer.from(remote).toString('base64') } };
  assert.equal(body.sha, sha(remote));
  uploads++;
  if (fail) throw new Error('Simulated publishing outage');
  remote = Buffer.from(body.content, 'base64').toString('utf8');
  return { status: 200, data: { content: { sha: sha(remote) } } };
});
await publisher.connect({ repository: 'test/example', branch: 'main', siteUrl: 'https://hamblinweather.com/', token: 'github_pat_test_fixture_1234567890' });
const store = createSiteOptionsStore(temporary, publisher);
const initial = await store.load();
assert.equal(initial.options.radarDisplay, 'precipitation-type');
fail = true;
const failed = await store.save({ revision: initial.revision, options: { radarDisplay: 'reflectivity' } });
assert.equal(failed.publication.status, 'failed');
assert.equal(JSON.parse(await readFile(join(temporary, 'src/data/site-options.json'))).radarDisplay, 'reflectivity');
fail = false;
const retried = await store.save({ revision: failed.revision, options: { radarDisplay: 'reflectivity' } });
assert.equal(retried.publication.status, 'submitted');
assert.equal(remote, reflectivity);
assert.equal((await store.load()).options.radarDisplay, 'reflectivity');
await assert.rejects(store.save({ revision: 'stale', options: { radarDisplay: 'precipitation-type' } }), { status: 409 });
remote = ptype;
const conflict = await store.save({ revision: retried.revision, options: { radarDisplay: 'precipitation-type' } });
assert.equal(conflict.publication.status, 'unchanged');
await store.load();
const savedReflectivity = await store.save({ revision: conflict.revision, options: { radarDisplay: 'reflectivity' } });
assert.equal(savedReflectivity.publication.status, 'submitted');
remote = JSON.stringify({ radarDisplay: 'reflectivity', changedElsewhere: true }) + '\n';
const blocked = await store.save({ revision: savedReflectivity.revision, options: { radarDisplay: 'precipitation-type' } });
assert.equal(blocked.publication.status, 'failed');
assert.match(blocked.publication.error, /changed/);
remote = ptype;
await store.load();
await assert.rejects(store.save({ revision: initial.revision, options: { radarDisplay: 'made-up' } }), { status: 400 });
await assert.rejects(store.save({ revision: initial.revision, options: { radarDisplay: ['reflectivity'] } }), { status: 400 });

const editor = await startEditor(0, { publisher, optionsStore: store });
const origin = 'http://127.0.0.1:' + editor.address().port;
const site = await preview({ root, server: { host: '127.0.0.1', port: 4389 }, logLevel: 'warn' });
const siteOrigin = 'http://127.0.0.1:' + site.port;
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
const shots = join(root, '.weather-update-drafts/verification/radar-options');
await mkdir(shots, { recursive: true });
const now = Math.floor(Date.now() / 300000) * 300000;
let noaaRequests = 0;
let failureFor = '';
const tileFixtures = new Map();
async function tile(path) {
  if (tileFixtures.has(path)) return tileFixtures.get(path);
  const match = /\/256\/(\d+)\/(\d+)\/(\d+)\/2\/0_1\.png$/.exec(path);
  assert.ok(match, 'Snow flag is enabled on every tile');
  const zoom = Number(match[1]); const y = Number(match[3]);
  assert.ok(zoom <= 7);
  const bytes = Buffer.alloc(256 * 256 * 4);
  for (let row = 0; row < 256; row++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + (row + .5) / 256) / 2 ** zoom))) * 180 / Math.PI;
    const color = lat >= 36 ? [88, 152, 255] : [0, 163, 224];
    for (let x = 0; x < 256; x++) { const offset = (row * 256 + x) * 4; bytes[offset] = color[0]; bytes[offset + 1] = color[1]; bytes[offset + 2] = color[2]; bytes[offset + 3] = path.includes('test-old') ? 0 : 255; }
  }
  const image = await sharp(bytes, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
  tileFixtures.set(path, image); return image;
}
async function fixtures(page, display = 'precipitation-type', stale = false) {
  await page.route('**/site-options.json', (route) => route.fulfill({ json: { radarDisplay: display } }));
  await page.route('https://api.weather.gov/alerts/active**', (route) => route.fulfill({ json: { type: 'FeatureCollection', features: [] } }));
  await page.route('https://*.tile.openstreetmap.org/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.abort());
  await page.route('https://nowcoast.noaa.gov/**', (route) => route.abort());
  await page.route('https://api.rainviewer.com/public/weather-maps.json', (route) => route.fulfill({ json: { host: 'https://tilecache.rainviewer.com', radar: { past: [{ time: (now - (stale ? 7200000 : 600000)) / 1000, path: '/v2/radar/test-old' }, { time: (now - (stale ? 6000000 : 0)) / 1000, path: '/v2/radar/test-new' }] } } }));
  await page.route('https://tilecache.rainviewer.com/**', async (route) => {
    if (failureFor && route.request().url().includes(failureFor)) return route.abort();
    return route.fulfill({ body: await tile(new URL(route.request().url()).pathname), contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.route('https://mapservices.weather.noaa.gov/eventdriven/**', async (route) => {
    noaaRequests++;
    if (route.request().url().includes('/query?')) return route.fulfill({ json: { features: [0, 1].map((index) => ({ attributes: { objectid: 100 + index, idp_subset: 'CONUS', idp_validtime: now - (1 - index) * 600000 } })) } });
    return route.fulfill({ body: await sharp({ create: { width: 100, height: 100, channels: 4, background: '#55b94e' } }).png().toBuffer(), contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } });
  });
}
async function centerColor(page) {
  return page.locator('#weather-map .leaflet-image-layer').evaluate((image) => {
    const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
    return [...context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data].slice(0, 3);
  });
}
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin + '/#options');
  await page.locator('#options-message').filter({ hasText: 'Loaded the saved' }).waitFor();
  assert.equal(await page.getByRole('tab').count(), 3);
  assert.equal(await page.locator('input[value="precipitation-type"]').isChecked(), true);
  await page.locator('input[value="reflectivity"]').check();
  await page.locator('#options-save').click();
  await page.locator('#options-message').filter({ hasText: 'sent to GitHub' }).waitFor();
  await page.reload();
  await page.locator('#options-message').filter({ hasText: 'Loaded the saved' }).waitFor();
  assert.equal(await page.locator('input[value="reflectivity"]').isChecked(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(shots, 'editor-options-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('input[value="precipitation-type"]').check();
  await page.locator('#options-save').click();
  await page.locator('#options-message').filter({ hasText: 'sent to GitHub' }).waitFor();
  await page.screenshot({ path: join(shots, 'editor-options-desktop.png') });
  const current = await (await fetch(origin + '/site-options')).json();
  assert.equal((await fetch(origin + '/site-options', { method: 'PUT', headers: { Origin: 'https://foreign.example', 'Content-Type': 'application/json' }, body: JSON.stringify(current) })).status, 403);
  await page.getByRole('tab', { name: 'Blog Posts', exact: true }).click();
  assert.equal(await page.locator('#body').isVisible(), true);

  await fixtures(page);
  await page.goto(siteOrigin + '/radar/');
  await page.locator('#map-status').filter({ hasText: /RainViewer.*available frames/ }).waitFor();
  assert.equal(await page.locator('#precipitation-legend').isVisible(), true);
  assert.equal(await page.locator('#reflectivity-legend').isVisible(), false);
  await page.locator('#map-county').selectOption('madison');
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelector('#weather-map .leaflet-image-layer')?.getAttribute('src')?.startsWith('data:image/'));
  assert.deepEqual(await centerColor(page), [0, 163, 224], 'Rain aligns with the selected county south of 36N');
  await page.locator('#map-county').selectOption('weakley');
  await page.waitForTimeout(250);
  assert.deepEqual(await centerColor(page), [88, 152, 255], 'Snow aligns with the selected county north of 36N');
  const loadedTime = await page.locator('#radar-time').innerText();
  failureFor = 'test-old';
  await page.locator('#radar-frame').fill('0');
  await page.locator('#radar-notice').filter({ hasText: 'last loaded' }).waitFor();
  assert.equal(await page.locator('#radar-time').innerText(), loadedTime);
  assert.equal(await page.locator('#weather-map .leaflet-image-layer').count(), 1);
  failureFor = '';
  await page.locator('#radar-frame').fill('0');
  await page.locator('#radar-notice').filter({ hasText: 'No radar echoes' }).waitFor();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.screenshot({ path: join(shots, 'rain-snow-radar-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(shots, 'rain-snow-radar-mobile.png'), fullPage: true });
  await page.goto(siteOrigin + '/');
  await page.waitForFunction(() => Boolean(document.querySelector('[data-layer="radar"] img')));
  assert.equal(await page.locator('#home-radar [data-layer-status="satellite"]').isVisible(), true);
  assert.equal(await page.locator('#home-radar [data-layer="radar"] img').isVisible(), true);
  assert.equal(noaaRequests, 0, 'Precipitation type never silently changes to reflectivity');
  assert.deepEqual(errors, []);

  const old = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await fixtures(old, 'reflectivity');
  await old.goto(siteOrigin + '/radar/');
  await old.locator('#map-status').filter({ hasText: /NOAA\/NWS base reflectivity/ }).waitFor();
  assert.equal(await old.locator('#reflectivity-legend').isVisible(), true);
  assert.ok(noaaRequests > 0);
  const stale = await browser.newPage();
  const oldRequests = noaaRequests;
  await fixtures(stale, 'precipitation-type', true);
  await stale.goto(siteOrigin + '/radar/');
  await stale.locator('#radar-notice').filter({ hasText: 'Radar unavailable' }).waitFor();
  assert.equal(noaaRequests, oldRequests);
  console.log('PASS options saving, restart persistence, publishing retries/conflicts, three editor tabs, rain/snow tile alignment, playback, dry frame, failed-frame retention, stale feed, independent homepage layers, reflectivity rollback, and desktop/390 px layouts.');
} finally {
  await browser.close(); await site.stop(); await new Promise((done) => editor.close(done));
}
