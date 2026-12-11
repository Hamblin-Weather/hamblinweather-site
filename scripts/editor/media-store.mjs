import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

export const maxMediaBytes = 100 * 1024 * 1024 - 1;
const mediaName = /^[a-f0-9]{64}\.(?:png|jpg|gif|webp|avif|mp4|webm)$/;
const mimeTypes = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm',
};

function mediaError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function detectExtension(data, filename) {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'jpg';
  if (/^GIF8[79]a/.test(data.toString('ascii', 0, 6))) return 'gif';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (data.toString('ascii', 4, 8) === 'ftyp') {
    if (/avif|avis/.test(data.toString('ascii', 8, 32))) return 'avif';
    if (/\.(?:mp4|m4v)$/i.test(filename) && data.toString('ascii', 8, 12) !== 'qt  ') return 'mp4';
  }
  if (data.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])) && /\.webm$/i.test(filename)) return 'webm';
  throw mediaError('Choose a PNG, JPEG, GIF, WebP, AVIF image, or an MP4 or WebM video.');
}

export function createMediaStore(root) {
  const privateFolder = join(root, '.weather-update-drafts', 'media');
  const publicFolder = join(root, 'public', 'blog-media');

  async function ensureFolder(folder) {
    await mkdir(folder, { recursive: true });
    if (await realpath(folder) !== folder) throw mediaError('The media folder was moved or redirected.', 409);
  }

  async function upload(data, filename, { thumbnail = false } = {}) {
    if (!data.length || data.length > maxMediaBytes) throw mediaError('Choose a file smaller than 100 MB.', 413);
    let extension = detectExtension(data, filename);
    if (thumbnail) {
      if (['mp4', 'webm'].includes(extension)) throw mediaError('Choose an image for the article thumbnail.');
      try {
        data = await sharp(data).rotate().resize(1200, 630, { fit: 'contain', background: '#101c42' })
          .flatten({ background: '#101c42' }).jpeg({ quality: 90 }).toBuffer();
        extension = 'jpg';
      } catch { throw mediaError('The thumbnail image could not be read. Try another PNG, JPEG, GIF, WebP, or AVIF image.'); }
    }
    const name = createHash('sha256').update(data).digest('hex') + '.' + extension;
    await ensureFolder(privateFolder);
    try { await writeFile(join(privateFolder, name), data, { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return { name, type: mimeTypes[extension], url: '../../blog-media/' + name, previewUrl: '/media/' + name,
      ...(thumbnail && { width: 1200, height: 630 }) };
  }

  async function find(name) {
    if (!mediaName.test(name)) throw mediaError('Media file not found.', 404);
    for (const folder of [privateFolder, publicFolder]) {
      const file = join(folder, name);
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || await realpath(file) !== file) throw mediaError('Media file not found.', 404);
        return { file, stat, name, type: mimeTypes[name.split('.').pop()] };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw mediaError('An attachment is missing on this computer. Add that image or video again before publishing.', 404);
  }

  async function attachments(markdown) {
    const names = new Set([...markdown.matchAll(/\.\.\/\.\.\/blog-media\/([a-f0-9]{64}\.(?:png|jpg|gif|webp|avif|mp4|webm))["']/g)].map((match) => match[1]));
    const files = [];
    for (const name of names) files.push(await find(name));
    return files;
  }

  async function materialize(files) {
    if (!files.length) return;
    await ensureFolder(publicFolder);
    for (const { file, name } of files) {
      const content = await readFile(file);
      if (createHash('sha256').update(content).digest('hex') !== name.split('.')[0]) throw mediaError('An attachment changed on this computer. Upload it again.', 409);
      const target = join(publicFolder, name);
      if (file !== target) {
        try { await copyFile(file, target, constants.COPYFILE_EXCL); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const stat = await lstat(target);
          if (!stat.isFile() || await realpath(target) !== target
            || createHash('sha256').update(await readFile(target)).digest('hex') !== name.split('.')[0]) {
            throw mediaError('An attachment in the public media folder changed. Upload it again.', 409);
          }
        }
      }
    }
  }

  async function serve(request, response, name) {
    const { file, stat, type } = await find(name);
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    if (request.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (!range || (!range[1] && !range[2])) return response.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }).end();
      start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
      if (start > end || start >= stat.size) return response.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }).end();
      status = 206;
    }
    response.writeHead(status, {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      ...(status === 206 && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size }),
    });
    if (request.method === 'HEAD') return response.end();
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => response.destroy());
    response.on('close', () => stream.destroy());
    stream.pipe(response);
  }

  return { upload, attachments, materialize, serve };
}
