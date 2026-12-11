import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, lstat, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { blankForecastPaper, forecastPaperSchema, paperDate, paperHeader } from '../../src/lib/forecast-paper.ts';

const fail = (status, message) => Object.assign(new Error(message), { status });
const revision = (text) => createHash('sha256').update(text).digest('hex');
const encode = (paper) => JSON.stringify(paper, null, 2) + '\n';
const validId = /^\d{4}-\d{2}-\d{2}-[a-f0-9]{8}$/;

export function createPaperStore(root) {
  const drafts = join(root, '.weather-update-drafts', 'forecast-papers');
  const published = join(root, 'src', 'content', 'forecast-papers');
  async function folder(path) {
    await mkdir(path, { recursive: true });
    if (await realpath(path) !== path) throw fail(409, 'The forecast papers folder was moved or redirected.');
    return path;
  }
  function name(id) {
    if (!validId.test(id)) throw fail(400, 'Invalid forecast paper address.');
    return id + '.json';
  }
  async function read(path, id) {
    const file = join(await folder(path), name(id));
    try {
      if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw fail(409, 'The forecast paper file was redirected.');
      const content = await readFile(file, 'utf8');
      const paper = forecastPaperSchema.parse(JSON.parse(content));
      if (paper.id !== id) throw fail(409, 'The forecast paper address does not match its contents.');
      return { paper, content, revision: revision(content) };
    } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  async function write(path, paper) {
    const file = join(await folder(path), name(paper.id));
    const temp = file + '.' + randomUUID() + '.tmp';
    await writeFile(temp, encode(paper), { flag: 'wx' });
    try { await rename(temp, file); }
    catch (error) { await unlink(temp).catch(() => {}); throw error; }
  }
  async function load(id) {
    const local = await read(drafts, id) ?? await read(published, id);
    if (!local) throw fail(404, 'Forecast paper not found.');
    return { paper: local.paper, revision: local.revision, published: Boolean(await read(published, id)) };
  }
  async function create() {
    const now = new Date();
    const paper = blankForecastPaper(paperDate(now) + '-' + randomUUID().slice(0, 8), now);
    await write(drafts, paper);
    return load(paper.id);
  }
  function validate(input) {
    const result = forecastPaperSchema.safeParse(input);
    if (!result.success) throw fail(400, result.error.issues[0]?.message || 'Check the forecast paper fields.');
    return result.data;
  }
  async function save(id, input) {
    const before = await load(id);
    const values = validate(input.paper);
    if (values.id !== id) throw fail(400, 'The forecast paper address changed.');
    const header = paperHeader(values.date, values.countySlug);
    const paper = { ...values, openedAt: before.paper.openedAt, updatedAt: before.paper.updatedAt, sunrise: header.sunrise, sunset: header.sunset };
    if (encode(paper) === encode(before.paper)) return before;
    if (input.revision !== before.revision) throw fail(409, 'This forecast paper changed in another window. Open the saved paper again before saving.');
    paper.updatedAt = new Date().toISOString();
    await write(drafts, paper);
    return load(id);
  }
  async function publish(id, input) {
    const saved = await save(id, input);
    if (!saved.paper.daily.some((day) => day.high !== null || day.low !== null) && !saved.paper.hourly.some((hour) => hour.temperature !== null)) {
      throw fail(400, 'Enter forecast temperatures before publishing.');
    }
    const previous = await read(published, id);
    await write(published, saved.paper);
    return { ...saved, published: true, content: encode(saved.paper), previousContent: previous?.content };
  }
  async function list() {
    const ids = new Set();
    for (const path of [drafts, published]) {
      for (const entry of await readdir(await folder(path), { withFileTypes: true })) {
        if (entry.isFile() && validId.test(entry.name.replace(/\.json$/, ''))) ids.add(entry.name.slice(0, -5));
      }
    }
    const entries = [];
    for (const id of ids) {
      const value = await load(id);
      entries.push({ id, date: value.paper.date, area: value.paper.area, openedAt: value.paper.openedAt, updatedAt: value.paper.updatedAt, published: value.published });
    }
    return entries.sort((a, b) => b.date.localeCompare(a.date) || b.openedAt.localeCompare(a.openedAt));
  }
  return { create, load, list, save, publish, validate };
}
