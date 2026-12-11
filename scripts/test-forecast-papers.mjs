import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { paperHours, paperHeader, forecastPaperSchema } from '../src/lib/forecast-paper.ts';
import { createPaperStore } from './editor/forecast-papers.mjs';
import { createGitHubPublisher } from './editor/github-publisher.mjs';
import { startEditor } from './editor/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await realpath(await mkdtemp(join(tmpdir(), 'hamblin-paper-test-')));
const shots = join(root, '.weather-update-drafts', 'verification', 'forecast-papers');
await mkdir(shots, { recursive: true });
const cleanup = new Set();
let browser;
let preview;
let failPublication = true;
let publishCount = 0;
const build = () => execFileSync(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build'], { cwd: root, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
const server = await startEditor(0, { publisher: {
  settings: async () => ({ connected: true, repository: 'example/test', branch: 'main', siteUrl: 'https://hamblinweather.com/' }),
  publishPaper: async (id, content) => {
    publishCount++;
    assert.equal(JSON.parse(content).id, id);
    if (failPublication) throw new Error('Simulated connection failure.');
    return { status: 'submitted', siteUrl: 'https://hamblinweather.com/' };
  },
} });
const origin = 'http://127.0.0.1:' + server.address().port;
const call = async (path, method, body, source = origin) => fetch(origin + path, { method, headers: { Origin: source, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
try {
  const normal = paperHours('2026-12-10');
  assert.equal(normal.length, 25);
  assert.equal(normal[0].label, '8 AM');
  assert.equal(normal.at(-1).label, '8 AM');
  assert.equal(normal.at(-1).nextDay, true);
  assert.equal(paperHours('2026-03-07').length, 24);
  assert.equal(paperHours('2026-10-31').length, 26);
  assert.equal(paperHours('2026-10-31').filter((hour) => hour.label === '1 AM').length, 2);
  const solar = paperHeader('2026-12-10', 'madison');
  assert.equal(solar.day, 'Thursday');
  assert.match(solar.sunrise, /^2026-12-10T12:5\d:/);
  assert.match(solar.sunset, /^2026-12-10T22:4\d:/);
  assert.notEqual(solar.sunrise, paperHeader('2026-12-10', 'shelby').sunrise);
  const store = createPaperStore(temp);
  const created = await store.create();
  let edited = structuredClone(created);
  edited.paper.daily[0].high = 61;
  edited.paper.openedAt = '2000-01-01T00:00:00.000Z';
  const saved = await store.save(created.paper.id, edited);
  assert.equal(saved.paper.openedAt, created.paper.openedAt);
  assert.equal((await store.save(created.paper.id, edited)).revision, saved.revision, 'Retry after a lost save response is idempotent');
  edited.paper.daily[0].high = 62;
  await assert.rejects(store.save(created.paper.id, edited), { status: 409 });
  assert.equal(forecastPaperSchema.safeParse({ ...saved.paper, hourly: saved.paper.hourly.slice(0, -1) }).success, false);
  await assert.rejects(store.load('../package'), { status: 400 });

  // Exercise actual Contents API paths and version protection without using live credentials.
  const files = new Map();
  const sha = (content) => createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex');
  const publisher = createGitHubPublisher(temp, async (path, token, method = 'GET', body) => {
    assert.equal(token, 'github_pat_fixture_1234567890');
    const url = new URL(path, 'https://api.github.com');
    if (!url.pathname.includes('/contents/')) return { status: 200, data: {} };
    assert.match(url.pathname, /\/src\/content\/forecast-papers\/\d{4}-\d{2}-\d{2}-[a-f0-9]{8}\.json$/);
    if (method === 'GET') return files.has(url.pathname) ? { status: 200, data: { sha: sha(files.get(url.pathname)) } } : { status: 404, data: {} };
    const content = Buffer.from(body.content, 'base64').toString('utf8');
    assert.equal(body.sha, files.has(url.pathname) ? sha(files.get(url.pathname)) : undefined);
    files.set(url.pathname, content);
    return { status: 201, data: { content: { sha: sha(content) } } };
  });
  await publisher.connect({ repository: 'example/test', branch: 'main', siteUrl: 'https://hamblinweather.com/', token: 'github_pat_fixture_1234567890' });
  assert.equal((await publisher.publishPaper(saved.paper.id, JSON.stringify(saved.paper))).status, 'submitted');
  assert.equal((await publisher.publishPaper(saved.paper.id, JSON.stringify(saved.paper))).status, 'unchanged');
  files.set([...files.keys()][0], 'changed elsewhere');
  await assert.rejects(publisher.publishPaper(saved.paper.id, 'next edit'), { status: 409 });
  assert.equal((await call('/forecast-papers/new', 'POST', {}, 'https://unrelated.example')).status, 403);

  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', async (response) => {
    if (response.url() === origin + '/forecast-papers/new' && response.status() === 201) cleanup.add((await response.json()).paper.id);
  });
  await page.goto(origin);
  assert.equal(await page.locator('#blog-panel').isVisible(), true);
  await page.getByRole('tab', { name: 'Forecast Papers', exact: true }).click();
  await page.locator('#paper-days-edit .papers-day-edit').first().waitFor();
  assert.equal(await page.locator('#blog-panel').isVisible(), false);
  assert.equal(await page.locator('[data-hourly][data-field="temperature"]').count(), 25);
  const prepared = await page.locator('#paper-prepared').innerText();
  await page.locator('#paper-date').fill('2026-12-10');
  await page.locator('#paper-date').dispatchEvent('change');
  await page.locator('#paper-weekday').filter({ hasText: 'Thursday' }).waitFor();
  await page.locator('#paper-area').fill('Layout Preview — Sample Values');
  for (let index = 0; index < 7; index++) {
    await page.locator(`#paper-day-${index}-high`).fill(String(60 + index));
    await page.locator(`#paper-day-${index}-low`).fill(String(38 + index));
    await page.locator(`#paper-day-${index}-icon`).selectOption(['sunny', 'partly_cloudy', 'rain', 'cloudy', 'thunderstorm'][index % 5]);
  }
  for (let index = 0; index < 25; index++) {
    await page.locator(`[data-hourly="${index}"][data-field="temperature"]`).fill(String(42 + Math.round(12 * Math.sin(index / 24 * Math.PI))));
  }
  await page.locator('#paper-notes').fill('Layout demonstration only — these are sample values, not a weather forecast.\nYour forecast reasoning and timing notes appear here.');
  await page.locator('#paper-save').click();
  await page.locator('#paper-message').filter({ hasText: 'draft saved' }).waitFor();
  const entries = await (await fetch(origin + '/forecast-papers')).json();
  const testEntry = entries.find((entry) => entry.area === 'Layout Preview — Sample Values');
  cleanup.add(testEntry.id);
  const fromDisk = await (await fetch(origin + '/forecast-papers/' + testEntry.id)).json();
  assert.equal(fromDisk.paper.hourly.at(-1).temperature, 42);
  assert.equal(fromDisk.paper.daily[6].low, 44);
  await page.reload();
  await page.locator('#paper-form').waitFor();
  assert.equal(await page.locator('#paper-prepared').innerText(), prepared);
  assert.equal(await page.locator('#paper-day-6-low').inputValue(), '44');
  await page.locator('#paper-preview-button').click();
  await page.locator('#paper-preview-content .forecast-paper').waitFor();
  assert.equal(await page.locator('.paper-hour').count(), 25);
  assert.equal(await page.locator('.paper-day img').count(), 7);
  await page.locator('.forecast-paper').screenshot({ path: join(shots, 'paper-desktop.png') });
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: join(shots, 'editor-desktop.png') });
  page.on('dialog', (dialog) => dialog.accept());
  await page.locator('#paper-publish').click();
  await page.locator('#paper-message').filter({ hasText: 'Simulated connection failure' }).waitFor();
  assert.equal(publishCount, 1);
  failPublication = false;
  await page.locator('#paper-publish').click();
  await page.locator('#paper-message a').waitFor();
  assert.equal(publishCount, 2);
  assert.equal(await page.locator('#paper-message a').getAttribute('href'), 'https://hamblinweather.com/forecast-papers/' + testEntry.id + '/');
  await page.getByRole('tab', { name: 'Blog Posts', exact: true }).click();
  assert.equal(await page.locator('#body').isVisible(), true);
  await page.getByRole('tab', { name: 'Forecast Papers', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => scrollTo(0, 0));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Editor fits a 390 px screen');
  await page.screenshot({ path: join(shots, 'editor-mobile.png') });
  await page.locator('.forecast-paper').screenshot({ path: join(shots, 'paper-mobile.png') });
  await page.emulateMedia({ media: 'print' });
  await page.evaluate(() => document.body.classList.add('printing-paper'));
  await page.pdf({ path: join(shots, 'paper-print.pdf'), preferCSSPageSize: true, printBackground: true });
  await page.evaluate(() => document.body.classList.remove('printing-paper'));
  await page.emulateMedia({ media: 'screen' });
  assert.deepEqual(errors, []);

  build();
  let siteOrigin = 'http://127.0.0.1:4321';
  try { if (!(await fetch(siteOrigin + '/forecast-papers/')).ok) throw new Error('No site preview'); }
  catch {
    siteOrigin = 'http://127.0.0.1:4372';
    preview = spawn(process.execPath, ['node_modules/astro/bin/astro.mjs', 'preview', '--ignore-lock', '--host', '127.0.0.1', '--port', '4372'], { cwd: root, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' }, stdio: 'ignore' });
  }
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) { try { ready = (await fetch(siteOrigin + '/forecast-papers/')).ok; } catch {} if (ready) break; await new Promise((done) => setTimeout(done, 200)); }
  assert.equal(ready, true);
  const html = await readFile(join(root, 'dist', 'forecast-papers', testEntry.id, 'index.html'), 'utf8');
  assert.match(html, /Layout Preview — Sample Values/);
  assert.match(html, /Your forecast reasoning/);
  assert.match(html, /\/brand\/extended\/icons\/rain\.png/);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(siteOrigin + '/forecast-papers/');
  assert.equal(await page.locator('#main-nav a[aria-current="page"]').innerText(), 'Hamblin’s Forecast Papers');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(shots, 'website-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(shots, 'website-mobile.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const navLink = page.locator('#main-nav').getByRole('link', { name: 'Hamblin’s Forecast Papers', exact: true });
  assert.equal(await navLink.isVisible(), true);
  await navLink.click();
  await page.getByRole('link', { name: 'Open This Forecast Paper', exact: false }).click();
  assert.match(page.url(), new RegExp('/forecast-papers/' + testEntry.id + '/$'));
  console.log('Forecast papers passed: 25 hours, DST, automatic header, immutable prepared time, saved drafts, publish retry, conflict protection, shared tabs, initial HTML, desktop, 390 px, and print layout.');
  console.log('Preview screenshots: ' + shots);
} finally {
  await browser?.close();
  preview?.kill();
  await new Promise((done) => server.close(done));
  for (const id of cleanup) {
    await unlink(join(root, '.weather-update-drafts', 'forecast-papers', id + '.json')).catch(() => {});
    await unlink(join(root, 'src', 'content', 'forecast-papers', id + '.json')).catch(() => {});
  }
  if (temp.startsWith((await realpath(tmpdir())) + sep) && temp.includes('hamblin-paper-test-')) await rm(temp, { recursive: true, force: true });
  build();
}
