import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { getCACertificates } from 'node:tls';
import { parseEnv } from 'node:util';

export const publishingDefaults = {
  repository: 'Hamblin-Weather/hamblinweather-site',
  branch: 'main',
  siteUrl: 'https://hamblin-weather.github.io/hamblinweather-site/',
};

function publishingError(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

function blobSha(content) {
  return createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex');
}

async function atomicWrite(file, content) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try { await rename(temporary, file); }
  catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function requestGitHub(path, token, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const content = body === undefined ? undefined : JSON.stringify(body);
    const request = httpsRequest('https://api.github.com' + path, {
      method,
      ca: [...getCACertificates('default'), ...getCACertificates('system')],
      signal: AbortSignal.timeout(content?.length > 1_000_000 ? 120_000 : 15_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'User-Agent': 'Hamblin-Weather-Editor',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(content && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content) }),
      },
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 2_000_000) response.destroy(new Error('GitHub response too large.'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: response.statusCode, data: text ? JSON.parse(text) : {} });
        } catch { reject(new Error('GitHub returned an unreadable response.')); }
      });
    });
    request.on('error', reject);
    request.end(content);
  }).catch(() => { throw publishingError('Could not reach GitHub. Your local post is saved. Check your connection and try again.'); });
}

function checkResponse(response) {
  if (response.status >= 200 && response.status < 300) return response.data;
  if (response.status === 401) throw publishingError('Your GitHub token expired or was rejected. Reconnect GitHub with a valid token.', 401);
  if (response.status === 403) throw publishingError('GitHub denied this request. Check that the token has Contents read and write access to this repository and that any organization approval is complete.', 403);
  if (response.status === 404) throw publishingError('GitHub could not find this repository or branch. Check the repository name, branch, and token access.', 404);
  if ([409, 422].includes(response.status)) throw publishingError('GitHub could not accept this change. Check for a newer version of the post or branch protection before retrying.', 409);
  throw publishingError('GitHub is unavailable. Your local post is saved. Try publishing again shortly.');
}

function validateSettings(input) {
  const repository = String(input?.repository ?? '').trim().replace(/^https:\/\/github\.com\//i, '').replace(/\.git\/?$/, '').replace(/\/$/, '');
  const branch = String(input?.branch ?? 'main').trim();
  const token = String(input?.token ?? '').trim();
  let site;
  try { site = new URL(String(input?.siteUrl ?? '').trim()); }
  catch { throw publishingError('Enter the full HTTPS address of your website preview or live website.', 400); }
  if (!/^[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d_.-]+$/i.test(repository) || /\/(?:\.|\.\.)$/.test(repository)) {
    throw publishingError('Enter the repository as Owner/Repository or its github.com URL.', 400);
  }
  if (!branch || branch.length > 200 || /[\s~^:?*\[\\]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock$/.test(branch)) {
    throw publishingError('Enter a valid GitHub branch name.', 400);
  }
  if (!/^[a-z\d_]{10,255}$/i.test(token)) throw publishingError('Paste your GitHub access token into the local connection form.', 400);
  if (site.protocol !== 'https:' || site.username || site.password || site.search || site.hash) {
    throw publishingError('Use an HTTPS website address without a username, query, or fragment.', 400);
  }
  return { repository, branch, token, siteUrl: site.href.replace(/\/?$/, '/') };
}

export function createGitHubPublisher(root, request = requestGitHub) {
  const settingsFile = join(root, '.env.editor');
  const privateFolder = join(root, '.weather-update-drafts');
  const stateFile = join(privateFolder, 'github-publishing.state');

  async function configuration() {
    try {
      const env = parseEnv(await readFile(settingsFile, 'utf8'));
      return validateSettings({
        repository: env.GITHUB_EDITOR_REPOSITORY, branch: env.GITHUB_EDITOR_BRANCH,
        siteUrl: env.GITHUB_EDITOR_SITE_URL, token: env.GITHUB_EDITOR_TOKEN,
      });
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw publishingError('Your local GitHub connection could not be read. Open GitHub Publishing and reconnect.', 400);
    }
  }

  async function settings() {
    const config = await configuration();
    const { token, ...visible } = config ?? publishingDefaults;
    return { ...visible, connected: Boolean(config) };
  }

  async function connect(input) {
    const previous = await configuration().catch(() => undefined);
    const config = validateSettings({ ...input, token: input.token || previous?.token });
    const repo = '/repos/' + config.repository;
    checkResponse(await request(repo, config.token));
    checkResponse(await request(repo + '/branches/' + encodeURIComponent(config.branch), config.token));
    const content = Object.entries({
      GITHUB_EDITOR_REPOSITORY: config.repository, GITHUB_EDITOR_BRANCH: config.branch,
      GITHUB_EDITOR_SITE_URL: config.siteUrl, GITHUB_EDITOR_TOKEN: config.token,
    }).map(([key, value]) => key + '=' + JSON.stringify(value)).join('\n') + '\n';
    await atomicWrite(settingsFile, content);
    return settings();
  }

  async function disconnect() {
    await unlink(settingsFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    return settings();
  }

  async function state() {
    await mkdir(privateFolder, { recursive: true });
    if (await realpath(privateFolder) !== privateFolder) throw publishingError('The private editor folder was moved or redirected.', 409);
    try { return JSON.parse(await readFile(stateFile, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return {};
      throw publishingError('The publishing history could not be read. Keep your local post and check the editor files before publishing.', 409);
    }
  }

  async function publishMedia(config, files) {
    let changed = false;
    for (const { name, file } of files) {
      if (!/^[a-f0-9]{64}\.(?:png|jpg|gif|webp|avif|mp4|webm)$/.test(name)) throw publishingError('Invalid attachment name.', 400);
      const bytes = await readFile(file);
      if (createHash('sha256').update(bytes).digest('hex') !== name.split('.')[0]) {
        throw publishingError('An attachment changed on this computer. Upload it again.', 409);
      }
      const expected = blobSha(bytes);
      const endpoint = '/repos/' + config.repository + '/contents/public/blog-media/' + name;
      const response = await request(endpoint + '?ref=' + encodeURIComponent(config.branch), config.token);
      if (response.status !== 404) {
        if (checkResponse(response).sha !== expected) throw publishingError('The GitHub attachment differs from the local file. Upload the image or video again.', 409);
        continue;
      }
      const uploaded = await request(endpoint, config.token, 'PUT', {
        message: 'Add blog attachment ' + name, branch: config.branch, content: bytes.toString('base64'),
      });
      if ([409, 422].includes(uploaded.status)) {
        const retry = await request(endpoint + '?ref=' + encodeURIComponent(config.branch), config.token);
        if (retry.status === 200 && retry.data.sha === expected) continue;
      }
      if (checkResponse(uploaded).content?.sha !== expected) throw publishingError('GitHub did not confirm an attachment. The post is saved locally. Retry publishing.');
      changed = true;
    }
    return changed;
  }

  async function publish(slug, content, previousContent, files = [], kind = 'post') {
    const config = await configuration();
    if (!config) return { status: 'local' };
    if (!/^[a-z\d]+(?:-[a-z\d]+)*$/.test(slug)) throw publishingError('Invalid post address.', 400);
    const history = await state();
    const key = config.repository.toLowerCase() + ':' + config.branch + ':' + (kind === 'post' ? '' : kind + ':') + slug;
    const baseline = history[key] ?? { sha: blobSha(previousContent ?? content), known: false };
    history[key] = baseline;
    // Save the expected remote version before a request so a failed upload can
    // be retried after local edits without overwriting a newer GitHub copy.
    await atomicWrite(stateFile, JSON.stringify(history));
    const file = kind === 'options' ? 'src/data/site-options.json' : 'src/content/' + (kind === 'paper' ? 'forecast-papers/' + slug + '.json' : 'updates/' + slug + '.md');
    const endpoint = '/repos/' + config.repository + '/contents/' + file;
    const response = await request(endpoint + '?ref=' + encodeURIComponent(config.branch), config.token);
    const remote = response.status === 404 ? undefined : checkResponse(response);
    const currentSha = blobSha(content);
    const unchanged = remote?.sha === currentSha;
    if (!unchanged && ((remote && remote.sha !== baseline.sha) || (!remote && baseline.known))) {
      throw publishingError((kind === 'options' ? 'These site options changed or were deleted' : 'This post changed or was deleted') + ' on GitHub. Your local version is saved. Review the GitHub copy before publishing again.', 409);
    }
    // Upload attachments before committing a post that links to them. Each
    // filename identifies its bytes, so a retry can reuse completed uploads.
    const mediaChanged = await publishMedia(config, files);
    if (unchanged) {
      history[key] = { sha: currentSha, known: true };
      await atomicWrite(stateFile, JSON.stringify(history));
      return publishedResult(config, slug, mediaChanged ? 'submitted' : 'unchanged');
    }
    const result = checkResponse(await request(endpoint, config.token, 'PUT', {
      message: (remote ? 'Update ' : 'Publish ') + slug,
      content: Buffer.from(content).toString('base64'), branch: config.branch,
      ...(remote && { sha: remote.sha }),
    }));
    if (result.content?.sha !== currentSha) throw publishingError('GitHub did not confirm this post. Your local copy is saved. Try again to check its status.');
    history[key] = { sha: currentSha, known: true };
    await atomicWrite(stateFile, JSON.stringify(history));
    return publishedResult(config, slug, 'submitted');
  }

  async function remove(slug, content) {
    const config = await configuration();
    if (!config) return { status: 'local' };
    if (!/^[a-z\d]+(?:-[a-z\d]+)*$/.test(slug)) throw publishingError('Invalid post address.', 400);
    const history = await state();
    const key = config.repository.toLowerCase() + ':' + config.branch + ':' + slug;
    const endpoint = '/repos/' + config.repository + '/contents/src/content/updates/' + slug + '.md';
    const response = await request(endpoint + '?ref=' + encodeURIComponent(config.branch), config.token);
    if (response.status === 404) {
      // A private repository with revoked access also returns 404. Confirm the
      // branch is accessible before treating the remote post as already gone.
      checkResponse(await request('/repos/' + config.repository + '/branches/' + encodeURIComponent(config.branch), config.token));
    } else {
      const remote = checkResponse(response);
      const expected = history[key]?.sha ?? blobSha(content);
      if (remote.sha !== expected && remote.sha !== blobSha(content)) {
        throw publishingError('This post changed on GitHub. Its local copy was kept. Review the GitHub version before deleting it.', 409);
      }
      checkResponse(await request(endpoint, config.token, 'DELETE', {
        message: 'Remove ' + slug, sha: remote.sha, branch: config.branch,
      }));
    }
    delete history[key];
    await atomicWrite(stateFile, JSON.stringify(history));
    return { status: 'submitted', actionsUrl: 'https://github.com/' + config.repository + '/actions' };
  }

  function publishedResult(config, slug, status) {
    return {
      status, siteUrl: config.siteUrl, slug,
      actionsUrl: 'https://github.com/' + config.repository + '/actions',
    };
  }

  async function readSiteOptions() {
    const config = await configuration();
    if (!config) return undefined;
    const endpoint = '/repos/' + config.repository + '/contents/src/data/site-options.json?ref=' + encodeURIComponent(config.branch);
    const response = await request(endpoint, config.token);
    if (response.status === 404) return undefined;
    const data = checkResponse(response);
    if (data.encoding !== 'base64' || typeof data.content !== 'string' || data.size > 10_000) throw publishingError('The website options could not be read.', 409);
    const raw = Buffer.from(data.content, 'base64').toString('utf8');
    const history = await state();
    history[config.repository.toLowerCase() + ':' + config.branch + ':options:site-options'] = { sha: data.sha, known: true };
    await atomicWrite(stateFile, JSON.stringify(history));
    return raw;
  }
  return { settings, connect, disconnect, publish, remove, readSiteOptions,
    publishPaper: (id, content, previousContent) => publish(id, content, previousContent, [], 'paper'),
    publishSiteOptions: (content, previousContent) => publish('site-options', content, previousContent, [], 'options') };
}
