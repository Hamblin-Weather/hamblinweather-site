import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, realpath, lstat, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMap, parseDocument } from 'yaml';
import { updateCategories } from '../../src/data/update-categories.ts';
import { createGitHubPublisher } from './github-publisher.mjs';
import { createMediaStore, maxMediaBytes } from './media-store.mjs';
import { hasBodyContent, renderedBody, richBody, videoEmbed } from './post-content.mjs';
import { createPaperStore } from './forecast-papers.mjs';
import { paperHeader, paperIcons, renderForecastPaper } from '../../src/lib/forecast-paper.ts';
import counties from '../../src/data/counties.json' with { type: 'json' };
import { createSiteOptionsStore } from './site-options.mjs';

const host = '127.0.0.1';
const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const draftFolder = join(root, '.weather-update-drafts');
const updatesFolder = join(root, 'src', 'content', 'updates');
const validSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const maxRequestBytes = 340_000;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/editor.js', ['editor.js', 'text/javascript; charset=utf-8']],
  ['/rich-editor.js', ['rich-editor.js', 'text/javascript; charset=utf-8']],
  ['/editor.css', ['editor.css', 'text/css; charset=utf-8']],
  ['/forecast-papers.js', ['forecast-papers.js', 'text/javascript; charset=utf-8']],
  ['/editor-tabs.js', ['editor-tabs.js', 'text/javascript; charset=utf-8']],
  ['/site-options.js', ['site-options.js', 'text/javascript; charset=utf-8']],
  ['/forecast-paper.css', ['../../src/styles/forecast-paper.css', 'text/css; charset=utf-8']],
  ['/paper-logo', ['../../public/brand/hamblin-weather.png', 'image/png']],
  ['/logo-preview', ['../../public/brand/hamblin-weather-social.png', 'image/png']],
]);

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

function draftName(id) {
  if (id.length > 110 || !validSlug.test(id) || windowsDevice.test(id)) throw httpError(400, 'Invalid draft name.');
  return id + '.json';
}

async function safeFolder(folder) {
  if (folder === draftFolder) {
    try { await mkdir(folder); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = await lstat(folder);
  if (!stat.isDirectory() || await realpath(folder) !== folder) throw httpError(409, 'The editor folder was moved or redirected.');
  return folder;
}

async function exclusiveWrite(file, content) {
  const handle = await open(file, 'wx');
  try { await handle.writeFile(content, 'utf8'); }
  finally { await handle.close(); }
}

function formData(input, finished, dateOnlyAllowed = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'Provide the update fields.');
  const field = (key, label, max, multiline = false, optional = false) => {
    const value = input[key] ?? '';
    if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]/u.test(value) || (!multiline && /[\r\n]/.test(value))) {
      throw httpError(400, `Enter a valid ${label.toLowerCase()} (${max.toLocaleString()} characters or fewer).`);
    }
    const text = value.replace(/\r\n?/g, '\n').trim();
    if (finished && !optional && !text) throw httpError(400, `${label} is required.`);
    return text;
  };
  const title = field('title', 'Title', 120);
  const description = field('description', 'Summary', 300);
  const thumbnail = field('thumbnail', 'Thumbnail', 2048, false, true);
  const thumbnailAlt = field('thumbnailAlt', 'Thumbnail description', 300, false, true);
  if (thumbnail && !/^\.\.\/\.\.\/blog-media\/[a-f0-9]{64}\.(?:png|jpg|gif|webp|avif)$/.test(thumbnail)
    && !(/^\/(?!\/)/.test(thumbnail) && !/[\\\s]/.test(thumbnail))) {
    let image;
    try { image = new URL(thumbnail); } catch { throw httpError(400, 'Upload a thumbnail or enter an absolute HTTPS image URL.'); }
    if (image.protocol !== 'https:' || image.username || image.password) throw httpError(400, 'Use an absolute HTTPS thumbnail URL.');
  }
  const dimensions = {};
  for (const key of ['thumbnailWidth', 'thumbnailHeight']) {
    if (thumbnail && input[key] !== undefined && input[key] !== '') {
      const value = Number(input[key]);
      if (!Number.isInteger(value) || value <= 0) throw httpError(400, 'Enter a positive thumbnail dimension.');
      dimensions[key] = value;
    }
  }
  let body = field('body', 'Body', 50_000, true);
  const format = input.format ?? 'plain';
  if (!['plain', 'markdown', 'rich'].includes(format)) throw httpError(400, 'Choose a supported post format.');
  if (format === 'rich') {
    body = richBody(body);
    if (body.length > 50_000) throw httpError(400, 'The formatted post is too long. Shorten it before saving.');
    if (finished && !hasBodyContent(body)) throw httpError(400, 'Write a post or add an image or video before publishing.');
  }
  const dateTime = field('dateTime', 'Publication date and time', 16);
  const category = input.category ?? 'Station notes';
  if (!updateCategories.includes(category)) throw httpError(400, 'Select a valid category.');
  if (dateTime) {
    const [date] = dateTime.split('T');
    const clock = new Date(date + 'T12:00:00Z');
    const dateOnly = dateOnlyAllowed && /^\d{4}-\d{2}-\d{2}$/.test(dateTime);
    if ((!dateOnly && !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(dateTime)) || !Number.isFinite(+clock) || clock.toISOString().slice(0, 10) !== date) {
      throw httpError(400, 'Enter a valid Central publication date and time.');
    }
  }
  return { title, description, body, dateTime, category, format, thumbnail, thumbnailAlt, ...dimensions };
}

function slugBase(title) {
  const slug = title.normalize('NFKD').toLowerCase().replace(/\p{M}|['’]/gu, '').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '').slice(0, 70).replace(/-$/, '') || 'weather-update';
  return windowsDevice.test(slug) ? 'weather-update-' + slug : slug;
}

function postMetadata(post) {
  const [published, publishedTime] = post.dateTime.split('T');
  return { title: post.title, description: post.description, published, publishedTime, category: post.category,
    editorFormat: post.format === 'rich' ? 'rich' : undefined,
    thumbnail: post.thumbnail || undefined, thumbnailAlt: post.thumbnail && post.thumbnailAlt || undefined,
    thumbnailWidth: post.thumbnail ? post.thumbnailWidth : undefined, thumbnailHeight: post.thumbnail ? post.thumbnailHeight : undefined };
}

function encodeBody(body) {
  return body.split(/\n[ \t]*\n+/).map((paragraph) => paragraph.trim().split('\n').map((line) => line.trim()).join(' '))
    .map((paragraph) => paragraph.replace(/[\\`*_{}\[\]()#+\-.!~|]/g, '\\$&').replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]))
    .join('\n\n');
}

function markdown(post) {
  return '---\n' + Object.entries(postMetadata(post))
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n---\n\n'
    + (post.format === 'rich' ? richBody(post.body) : post.format === 'markdown' ? post.body : encodeBody(post.body)) + '\n';
}

async function addPost(post) {
  const folder = await safeFolder(updatesFolder);
  const base = slugBase(post.title);
  const content = markdown(post);
  for (let i = 1; i <= 1000; i++) {
    const slug = i === 1 ? base : base + '-' + i;
    if (slug.length > 80 || !validSlug.test(slug)) throw httpError(400, 'Could not generate a safe post name.');
    try {
      await exclusiveWrite(join(folder, slug + '.md'), content);
      return { slug };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw httpError(409, 'Choose a different title for this update.');
}

async function readPost(slug) {
  if (slug.length > 110 || !validSlug.test(slug) || windowsDevice.test(slug)) throw httpError(400, 'Invalid update name.');
  const file = join(await safeFolder(updatesFolder), slug + '.md');
  let raw;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || await realpath(file) !== file) throw httpError(404, 'Update not found.');
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw httpError(404, 'Update not found.');
    throw error;
  }
  const source = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const frontmatter = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(source);
  if (!frontmatter) throw httpError(422, 'This update is missing its metadata.');
  const document = parseDocument(frontmatter[1]);
  if (document.errors.length || !isMap(document.contents)) throw httpError(422, 'This update has invalid metadata.');

  const bodySource = source.slice(frontmatter[0].length);
  const body = bodySource.trim();
  const decoded = body.replace(/\\([\\`*_{}\[\]()#+\-.!~|])/g, '$1')
    .replace(/&(amp|lt|gt);/g, (_, entity) => ({ amp: '&', lt: '<', gt: '>' })[entity]);
  const plain = encodeBody(decoded) === body;
  const format = document.get('editorFormat') === 'rich' ? 'rich' : plain ? 'plain' : 'markdown';
  const editorBody = format === 'plain' ? decoded : body;
  const published = document.get('published');
  const publishedTime = document.get('publishedTime');
  const thumbnail = String(document.get('thumbnail') ?? '');
  return { file, document, bodySource, content: raw, post: {
    slug, title: String(document.get('title') ?? slug), description: String(document.get('description') ?? ''),
    category: String(document.get('category') ?? ''), dateTime: String(published ?? '') + (publishedTime ? 'T' + publishedTime : ''),
    body: editorBody, markdown: format === 'markdown', format,
    html: renderedBody(editorBody, format, { preview: true }),
    thumbnail, thumbnailAlt: String(document.get('thumbnailAlt') ?? ''),
    thumbnailWidth: document.get('thumbnailWidth'), thumbnailHeight: document.get('thumbnailHeight'),
    revision: createHash('sha256').update(raw).digest('hex'),
  } };
}

async function listPosts() {
  const entries = await readdir(await safeFolder(updatesFolder), { withFileTypes: true });
  const posts = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      const { post: { slug, title, dateTime } } = await readPost(entry.name.slice(0, -3));
      posts.push({ slug, title, dateTime });
    } catch (error) {
      if (![400, 404, 422].includes(error.status)) throw error;
    }
  }
  return posts.sort((a, b) => b.dateTime.localeCompare(a.dateTime));
}

function checkRevision(post, revision) {
  if (post.revision !== revision) throw httpError(409, 'This update changed. Open it again before saving or deleting it.');
}

async function editPost(slug, input) {
  const { file, document, bodySource, post } = await readPost(slug);
  const sameThumbnail = input.thumbnail === undefined || input.thumbnail === post.thumbnail;
  const values = formData({
    ...input, format: input.format ?? post.format,
    thumbnail: input.thumbnail ?? post.thumbnail, thumbnailAlt: input.thumbnailAlt ?? post.thumbnailAlt,
    thumbnailWidth: input.thumbnailWidth ?? (sameThumbnail ? post.thumbnailWidth : undefined),
    thumbnailHeight: input.thumbnailHeight ?? (sameThumbnail ? post.thumbnailHeight : undefined),
  }, true, true);
  checkRevision(post, input.revision);
  for (const [key, value] of Object.entries(postMetadata(values))) {
    if (value === undefined) document.delete(key);
    else document.set(key, value);
  }
  const unchanged = values.body === post.body && values.format === post.format;
  const body = unchanged ? bodySource : '\n' + (values.format === 'rich' ? richBody(values.body)
    : values.format === 'markdown' ? values.body : encodeBody(values.body)) + '\n';
  const next = file + '.' + randomUUID() + '.tmp';
  await exclusiveWrite(next, '---\n' + document.toString() + '---\n' + body);
  try { await rename(next, file); }
  catch (error) {
    await unlink(next);
    throw error;
  }
  return (await readPost(slug)).post;
}

async function deletePost(slug, revision) {
  const { file, post } = await readPost(slug);
  checkRevision(post, revision);
  const archive = join(await safeFolder(draftFolder), 'deleted-' + slug + '-' + randomUUID() + '.md');
  await rename(file, archive);
  return { slug };
}

async function loadDraft(id) {
  const file = join(await safeFolder(draftFolder), draftName(id));
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxRequestBytes) throw httpError(404, 'Draft not found.');
    const draft = formData(JSON.parse(await readFile(file, 'utf8')), false, true);
    return { ...draft, html: renderedBody(draft.body, draft.format, { preview: true }) };
  } catch (error) {
    if (error.code === 'ENOENT') throw httpError(404, 'Draft not found.');
    throw error;
  }
}

async function listDrafts() {
  const folder = await safeFolder(draftFolder);
  const entries = await readdir(folder, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -5)).filter((id) => id.length <= 110 && validSlug.test(id)).sort().reverse();
  const drafts = [];
  for (const id of names) {
    try { drafts.push({ id, title: (await loadDraft(id)).title }); }
    catch { /* Skip missing or damaged draft files. */ }
  }
  return drafts;
}

async function readBytes(request, limit) {
  if (Number(request.headers['content-length']) > limit) throw httpError(413, 'The upload is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'The upload is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw httpError(415, 'Send JSON from the editor.');
  const content = await readBytes(request, maxRequestBytes);
  try { return JSON.parse(content.toString('utf8')); }
  catch { throw httpError(400, 'Invalid update data.'); }
}

export async function startEditor(port = 4331, { publisher = createGitHubPublisher(root), optionsStore = createSiteOptionsStore(root, publisher) } = {}) {
  const media = createMediaStore(root);
  const papers = createPaperStore(root);
  const siteOptions = optionsStore;
  let postChanges = Promise.resolve();
  function changePost(action) {
    const change = postChanges.then(action);
    postChanges = change.catch(() => {});
    return change;
  }
  async function publishSaved(slug, previousContent) {
    const { content } = await readPost(slug);
    try {
      const files = await media.attachments(content);
      await media.materialize(files);
      return await publisher.publish(slug, content, previousContent, files);
    }
    catch (error) { return { status: 'failed', error: error.message }; }
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https:; media-src 'self' https:; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    try {
      const authority = host + ':' + server.address().port;
      const origin = 'http://' + authority;
      if (request.headers.host !== authority) throw httpError(403, 'Open the editor at ' + origin + '/.');
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw httpError(403, 'Only local requests are allowed.');
      const slug = /^\/updates\/([^/]+)$/.exec(url.pathname)?.[1];
      const publishSlug = /^\/updates\/([^/]+)\/publish$/.exec(url.pathname)?.[1];
      const mediaName = /^\/media\/([^/]+)$/.exec(url.pathname)?.[1];
      const paperId = /^\/forecast-papers\/([^/]+)$/.exec(url.pathname)?.[1];
      const publishPaperId = /^\/forecast-papers\/([^/]+)\/publish$/.exec(url.pathname)?.[1];
      if (mediaName && ['GET', 'HEAD'].includes(request.method)) return await media.serve(request, response, mediaName);
      if (request.method === 'GET') {
        const paperIcon = /^\/paper-icons\/([a-z_]+)\.png$/.exec(url.pathname)?.[1];
        if (paperIcon && paperIcons.some((icon) => icon.value === paperIcon)) {
          return response.writeHead(200, { 'Content-Type': 'image/png' }).end(await readFile(join(root, 'public', 'brand', 'extended', 'icons', paperIcon + '.png')));
        }
        const asset = staticFiles.get(url.pathname);
        if (asset) {
          const body = await readFile(new URL(asset[0], import.meta.url));
          return response.writeHead(200, { 'Content-Type': asset[1] }).end(body);
        }
        if (url.pathname === '/categories') return json(200, updateCategories);
        if (url.pathname === '/site-options') return json(200, await changePost(() => siteOptions.load()));
        if (url.pathname === '/paper-config') return json(200, { counties: counties.map(({ slug, name, place }) => ({ slug, name, place })), icons: paperIcons });
        if (url.pathname === '/forecast-papers') return json(200, await papers.list());
        if (paperId) return json(200, await papers.load(paperId));
        if (url.pathname === '/publishing') return json(200, await publisher.settings());
        if (url.pathname === '/updates') return json(200, await listPosts());
        if (slug) return json(200, (await readPost(slug)).post);
        if (url.pathname === '/drafts') return json(200, await listDrafts());
        if (url.pathname.startsWith('/drafts/')) return json(200, await loadDraft(url.pathname.slice(8)));
      } else if (['POST', 'PUT', 'DELETE'].includes(request.method)) {
        if (request.headers.origin !== origin) throw httpError(403, 'Write requests must come from the local editor.');
        if (url.pathname === '/site-options' && request.method === 'PUT') {
          const input = await readJson(request);
          return json(200, await changePost(() => siteOptions.save(input)));
        }
        if (url.pathname === '/forecast-papers/new' && request.method === 'POST') return json(201, await changePost(() => papers.create()));
        if (url.pathname === '/forecast-papers/header' && request.method === 'POST') {
          const input = await readJson(request);
          try { return json(200, paperHeader(input.date, input.countySlug)); }
          catch { throw httpError(400, 'Choose a valid date and sunrise location.'); }
        }
        if (url.pathname === '/forecast-papers/preview' && request.method === 'POST') {
          const input = await readJson(request);
          return json(200, { html: renderForecastPaper(papers.validate(input.paper), { logoUrl: '/paper-logo', iconBase: '/paper-icons/' }) });
        }
        if (publishPaperId && request.method === 'POST') {
          const input = await readJson(request);
          return json(200, await changePost(async () => {
            const { content, previousContent, ...saved } = await papers.publish(publishPaperId, input);
            let publication;
            try { publication = await publisher.publishPaper(publishPaperId, content, previousContent); }
            catch (error) { publication = { status: 'failed', error: error.message }; }
            return { ...saved, publication };
          }));
        }
        if (paperId && request.method === 'PUT') {
          const input = await readJson(request);
          return json(200, await changePost(() => papers.save(paperId, input)));
        }
        if (url.pathname === '/media' && request.method === 'POST') {
          return json(201, await media.upload(await readBytes(request, maxMediaBytes), url.searchParams.get('filename') || 'media', {
            thumbnail: url.searchParams.get('thumbnail') === '1',
          }));
        }
        if (url.pathname === '/preview' && request.method === 'POST') {
          const values = formData(await readJson(request), false, true);
          return json(200, { html: renderedBody(values.body, values.format, { preview: true }) });
        }
        if (url.pathname === '/video-embed' && request.method === 'POST') {
          const input = await readJson(request);
          if (typeof input.url !== 'string' || input.url.length > 2000 || typeof input.title !== 'string' || input.title.length > 200) {
            throw httpError(400, 'Enter a video URL and a short title.');
          }
          try { return json(200, { html: videoEmbed(input.url, input.title) }); }
          catch (error) { throw httpError(400, error.message); }
        }
        if (url.pathname === '/publishing' && request.method === 'POST') {
          const input = await readJson(request);
          return json(200, await changePost(() => publisher.connect(input)));
        }
        if (url.pathname === '/publishing' && request.method === 'DELETE') {
          return json(200, await changePost(() => publisher.disconnect()));
        }
        if (request.method === 'POST' && url.pathname === '/drafts') {
          const draft = formData(await readJson(request), false, true);
          const id = Date.now() + '-' + randomUUID();
          await exclusiveWrite(join(await safeFolder(draftFolder), draftName(id)), JSON.stringify(draft, null, 2) + '\n');
          return json(201, { id });
        }
        if (request.method === 'POST' && url.pathname === '/updates') {
          const values = formData(await readJson(request), true);
          return json(201, await changePost(async () => {
            const result = await addPost(values);
            const { post } = await readPost(result.slug);
            return { ...post, publication: await publishSaved(result.slug) };
          }));
        }
        if (request.method === 'POST' && publishSlug) {
          const input = await readJson(request);
          return json(200, await changePost(async () => {
            const { post } = await readPost(publishSlug);
            checkRevision(post, input.revision);
            return { ...post, publication: await publishSaved(publishSlug) };
          }));
        }
        if (slug && request.method === 'PUT') {
          const input = await readJson(request);
          return json(200, await changePost(async () => {
            const before = await readPost(slug);
            const post = await editPost(slug, input);
            return { ...post, publication: await publishSaved(slug, before.content) };
          }));
        }
        if (slug && request.method === 'DELETE') {
          const input = await readJson(request);
          return json(200, await changePost(async () => {
            const before = await readPost(slug);
            checkRevision(before.post, input?.revision);
            const publication = await publisher.remove(slug, before.content);
            const result = await deletePost(slug, input.revision);
            return { ...result, publication };
          }));
        }
      }
      json(404, { error: 'Not found.' });
    } catch (error) {
      const status = error.status || 500;
      if (status === 500) console.error(error);
      json(status, { error: status === 500 ? 'The file could not be read or saved.' : error.message });
    }
  });
  server.requestTimeout = 30_000;
  return await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => done(server));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const editor = await startEditor();
    console.log(`Hamblin Weather blog editor: http://${host}:${editor.address().port}/`);
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? `Port 4331 is already in use. If the editor is running, open http://${host}:4331/.` : error.message);
    process.exitCode = 1;
  }
}
