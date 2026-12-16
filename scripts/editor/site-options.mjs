import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, lstat, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultSiteOptions, parseSiteOptions } from '../../src/lib/site-options.ts';
const revision = (raw) => createHash('sha256').update(raw).digest('hex');
const encode = (options) => JSON.stringify(options, null, 2) + '\n';

export function createSiteOptionsStore(root, publisher) {
  const folder = join(root, 'src', 'data');
  const file = join(folder, 'site-options.json');
  async function write(raw) {
    await mkdir(folder, { recursive: true });
    if (await realpath(folder) !== folder) throw Object.assign(new Error('The options folder was redirected.'), { status: 409 });
    const temp = file + '.' + randomUUID() + '.tmp';
    await writeFile(temp, raw, { flag: 'wx' });
    try { await rename(temp, file); }
    catch (error) { await unlink(temp).catch(() => {}); throw error; }
  }
  async function read(sync = false) {
    if (sync && publisher.readSiteOptions) {
      const remote = await publisher.readSiteOptions();
      if (remote !== undefined) {
        parseSiteOptions(JSON.parse(remote));
        await write(remote);
      }
    }
    let raw;
    try {
      if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw Object.assign(new Error('The options file was redirected.'), { status: 409 });
      raw = await readFile(file, 'utf8');
    } catch (error) { if (error.code !== 'ENOENT') throw error; raw = encode(defaultSiteOptions); }
    return { options: parseSiteOptions(JSON.parse(raw)), revision: revision(raw), raw };
  }
  async function load() { const { raw, ...value } = await read(true); return value; }
  async function save(input) {
    let options;
    try { options = parseSiteOptions(input.options); }
    catch (error) { throw Object.assign(error, { status: 400 }); }
    const before = await read();
    const same = before.options.radarDisplay === options.radarDisplay;
    if (!same && input.revision !== before.revision) throw Object.assign(new Error('The options changed in another window. Reload Options before saving.'), { status: 409 });
    const raw = same ? before.raw : encode(options);
    await write(raw);
    let publication;
    try { publication = publisher.publishSiteOptions ? await publisher.publishSiteOptions(raw, before.raw) : { status: 'local' }; }
    catch (error) { publication = { status: 'failed', error: error.message }; }
    return { options, revision: revision(raw), publication };
  }
  return { load, save };
}
