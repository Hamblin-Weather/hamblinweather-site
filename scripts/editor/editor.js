import { createRichEditor } from './rich-editor.js';

const get = (id) => document.getElementById(id);
const form = get('update');
const drafts = get('drafts');
const load = get('load');
const dialog = get('confirm');
const message = get('message');
const add = get('add');
const save = get('save');
const posts = get('posts');
const edit = get('edit');
const newUpdate = get('new-update');
const remove = get('delete-update');
const dateField = get('publication-date');
const timeField = get('publication-time');
const confirm = get('confirm-add');
const retryPublish = get('retry-publish');
const connectionForm = get('publishing-form');
const connectionMessage = get('connection-message');
const isBlog = (category) => category === 'Blog post';
let pending;
let editing;
let publishing = { connected: false };
const bodyEditor = createRichEditor(get('body'), api);
let previewTimer;
let previewRequest;
let thumbnailUploading = false;

function note(text, error = false) {
  message.textContent = text;
  message.toggleAttribute('data-error', error);
}

function centralNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const part = (key) => parts.find(({ type }) => type === key).value;
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

function data() {
  const dateTime = dateField.value && timeField.value ? dateField.value + 'T' + timeField.value : dateField.value;
  return { ...Object.fromEntries(new FormData(form)), ...bodyEditor.value(), dateTime };
}

function fill(values) {
  for (const key of ['title', 'description', 'category']) form.elements.namedItem(key).value = values[key];
  bodyEditor.setValue(values);
  get('thumbnail').value = values.thumbnail ?? '';
  get('thumbnail-alt').value = values.thumbnailAlt ?? '';
  get('thumbnail-width').value = values.thumbnailWidth ?? '';
  get('thumbnail-height').value = values.thumbnailHeight ?? '';
  get('thumbnail-file').value = '';
  get('thumbnail-status').textContent = '';
  const [date, time] = values.dateTime.split('T');
  dateField.value = date;
  timeField.value = time || '';
  preview();
}

function preview() {
  const values = data();
  add.textContent = publishing.connected ? (editing ? 'Save and publish changes' : 'Publish to website')
    : editing ? 'Save changes' : isBlog(values.category) ? 'Add to Blog' : 'Add to local site';
  retryPublish.hidden = !editing || !publishing.connected || ['title', 'description', 'body', 'category', 'dateTime', 'thumbnail', 'thumbnailAlt', 'thumbnailWidth', 'thumbnailHeight']
    .some((key) => String(values[key] ?? '') !== String(editing[key] ?? ''));
  const hasTime = values.dateTime.includes('T');
  const stamp = new Date(values.dateTime + (hasTime ? ':00Z' : 'T12:00:00Z'));
  const formatted = Number.isFinite(+stamp) ? ' · ' + new Intl.DateTimeFormat('en-US', {
    dateStyle: 'long', ...(hasTime && { timeStyle: 'short' }), timeZone: 'UTC',
  }).format(stamp) + (hasTime ? ' CT' : '') : '';
  get('preview-meta').textContent = values.category + formatted;
  get('preview-title').textContent = values.title.trim() || 'Your title';
  get('preview-summary').textContent = values.description.trim() || 'Your summary will appear here.';
  const thumbnail = values.thumbnail.trim();
  const previewSource = /^\.\.\/\.\.\/blog-media\/[a-f0-9]{64}\./.test(thumbnail) ? thumbnail.replace('../../blog-media/', '/media/') : thumbnail;
  get('preview-thumbnail').src = /^https:\/\//i.test(previewSource) || /^\/(?!\/)/.test(previewSource) ? previewSource : '/logo-preview';
  get('preview-thumbnail').alt = values.thumbnailAlt.trim() || values.title.trim() || 'Hamblin Weather';
  get('remove-thumbnail').hidden = !thumbnail;
  clearTimeout(previewTimer);
  previewRequest?.abort();
  previewTimer = setTimeout(async () => {
    previewRequest = new AbortController();
    try {
      const response = await fetch('/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values), signal: previewRequest.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      get('preview-body').innerHTML = result.html || '<p>Your update will appear here.</p>';
    } catch (error) {
      if (error.name !== 'AbortError') get('media-message').textContent = 'Preview unavailable. ' + error.message;
    }
  }, 180);
}

async function api(path, values, method = 'POST') {
  const response = await fetch(path, values === undefined ? undefined : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The editor did not respond.');
  return result;
}

async function refreshDrafts(selected = '') {
  const entries = await api('/drafts');
  drafts.replaceChildren(new Option('Choose a saved draft', ''), ...entries.map(({ id, title }) => {
    const saved = new Date(Number(id.split('-')[0]));
    const timestamp = Number.isFinite(+saved) ? ' · ' + new Intl.DateTimeFormat('en-US', {
      dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Chicago',
    }).format(saved) + ' CT' : '';
    return new Option((title || 'Untitled draft') + timestamp, id);
  }));
  drafts.value = selected;
  load.disabled = !drafts.value;
}

async function refreshPosts(selected = '') {
  const entries = await api('/updates');
  posts.replaceChildren(new Option('Choose an update', ''), ...entries.map(({ slug, title }) => new Option(title + ' · ' + slug, slug)));
  posts.value = selected;
  edit.disabled = !posts.value;
}

function setEditing(post) {
  editing = post;
  newUpdate.hidden = remove.hidden = !post;
  save.hidden = Boolean(post);
  get('editing').hidden = !post;
  get('editing').textContent = post ? 'Editing ' + post.title : '';
  get('body-hint').textContent = 'Select text to change its size or style. Add images and videos where the cursor is.';
  timeField.required = !post;
  retryPublish.hidden = !post || !publishing.connected;
}

function freshForm() {
  setEditing(undefined);
  posts.value = '';
  edit.disabled = true;
  fill({ title: '', description: '', body: '', category: 'Station notes', dateTime: centralNow() });
}

async function perform(action) {
  if (thumbnailUploading) return note('Wait for the thumbnail upload to finish before saving.');
  save.disabled = add.disabled = load.disabled = edit.disabled = remove.disabled = newUpdate.disabled = true;
  retryPublish.disabled = true;
  try { await action(); }
  catch (error) { note(error.message || 'The editor could not save the update.', true); }
  finally {
    save.disabled = add.disabled = remove.disabled = newUpdate.disabled = false;
    retryPublish.disabled = false;
    load.disabled = !drafts.value;
    edit.disabled = !posts.value;
  }
}

function messageLink(text, href) {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = text;
  message.append(link);
}

function noteSaved(slug, category, publication) {
  const blog = isBlog(category);
  if (publication?.status === 'failed') {
    note('Saved on this computer. ' + publication.error + ' Use Publish saved post to retry.', true);
    return;
  }
  if (['submitted', 'unchanged'].includes(publication?.status)) {
    note(publication.status === 'submitted' ? 'Sent to GitHub. The website build is queued. ' : 'This saved version is already on GitHub. ');
    messageLink('Check website build', publication.actionsUrl);
    message.append(' · ');
    messageLink('View post after the build finishes', new URL((blog ? 'blog/' : 'updates/') + slug + '/', publication.siteUrl).href);
    return;
  }
  note(blog ? 'Blog post saved. ' : 'Update saved. ');
  const link = document.createElement('a');
  link.href = 'http://localhost:4321/' + (blog ? 'blog/' : 'updates/') + encodeURIComponent(slug) + '/';
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = blog ? link.href : 'View update in the local preview';
  message.append(link);
  if (blog) {
    const command = document.createElement('code');
    command.textContent = 'npm.cmd run build';
    message.append(' — To rebuild the static site, run ', command, ' from the website folder.');
  }
}

function ask(title, text, label, action) {
  get('confirm-title').textContent = title;
  get('confirm-text').textContent = text;
  confirm.textContent = label;
  confirm.className = label === 'Delete update' ? 'danger' : 'primary';
  pending = action;
  dialog.showModal();
}

form.addEventListener('input', preview);

get('upload-thumbnail').addEventListener('click', () => get('thumbnail-file').click());
get('thumbnail').addEventListener('input', () => {
  get('thumbnail-width').value = get('thumbnail-height').value = '';
});
get('remove-thumbnail').addEventListener('click', () => {
  get('thumbnail').value = get('thumbnail-alt').value = get('thumbnail-width').value = get('thumbnail-height').value = '';
  get('thumbnail-status').textContent = '';
  preview();
});
get('thumbnail-file').addEventListener('change', async () => {
  const file = get('thumbnail-file').files[0];
  if (!file) return;
  const status = get('thumbnail-status');
  thumbnailUploading = true;
  get('upload-thumbnail').disabled = true;
  status.textContent = 'Preparing the 1200 × 630 thumbnail…';
  status.removeAttribute('data-error');
  try {
    if (file.size >= 100 * 1024 * 1024) throw new Error('Choose an image smaller than 100 MB.');
    const response = await fetch('/media?thumbnail=1&filename=' + encodeURIComponent(file.name), {
      method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The thumbnail could not be prepared.');
    get('thumbnail').value = result.url;
    get('thumbnail-width').value = result.width;
    get('thumbnail-height').value = result.height;
    status.textContent = '1200 × 630 thumbnail ready. It will be uploaded with this article.';
    preview();
  } catch (error) {
    status.textContent = error.message;
    status.setAttribute('data-error', '');
  } finally {
    thumbnailUploading = false;
    get('upload-thumbnail').disabled = false;
    get('thumbnail-file').value = '';
  }
});

function showConnection(settings) {
  publishing = settings;
  for (const key of ['repository', 'branch', 'siteUrl']) connectionForm.elements.namedItem(key).value = settings[key];
  get('github-token').required = !settings.connected;
  get('disconnect-github').hidden = !settings.connected;
  get('connect-github').textContent = settings.connected ? 'Update connection' : 'Connect GitHub';
  get('connection-status').textContent = settings.connected ? 'Connected to ' + settings.repository : 'Local saves';
  preview();
}

connectionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  get('connect-github').disabled = get('disconnect-github').disabled = true;
  connectionMessage.textContent = 'Checking GitHub connection…';
  connectionMessage.removeAttribute('data-error');
  try {
    showConnection(await api('/publishing', Object.fromEntries(new FormData(connectionForm))));
    get('github-token').value = '';
    connectionMessage.textContent = 'Connected. Publish to website and Save and publish changes will send your posts to GitHub automatically.';
  } catch (error) {
    connectionMessage.textContent = error.message;
    connectionMessage.setAttribute('data-error', '');
  } finally { get('connect-github').disabled = get('disconnect-github').disabled = false; }
});

get('disconnect-github').addEventListener('click', async () => {
  get('connect-github').disabled = get('disconnect-github').disabled = true;
  try {
    showConnection(await api('/publishing', {}, 'DELETE'));
    get('github-token').value = '';
    connectionMessage.removeAttribute('data-error');
    connectionMessage.textContent = 'Disconnected. You can keep saving posts on this computer.';
  } catch (error) {
    connectionMessage.textContent = error.message;
    connectionMessage.setAttribute('data-error', '');
  } finally { get('connect-github').disabled = get('disconnect-github').disabled = false; }
});

retryPublish.addEventListener('click', () => void perform(async () => {
  note('Sending saved post to GitHub…');
  const post = await api('/updates/' + encodeURIComponent(editing.slug) + '/publish', { revision: editing.revision });
  setEditing(post);
  noteSaved(post.slug, post.category, post.publication);
}));
drafts.addEventListener('change', () => { load.disabled = !drafts.value; });
posts.addEventListener('change', () => { edit.disabled = !posts.value; });
edit.addEventListener('click', () => void perform(async () => {
  const post = await api('/updates/' + encodeURIComponent(posts.value));
  setEditing(post);
  fill(post);
  note('Update loaded.');
  get('title').focus();
}));
newUpdate.addEventListener('click', () => {
  freshForm();
  note('');
  get('title').focus();
});
load.addEventListener('click', () => void perform(async () => {
  const draft = await api('/drafts/' + encodeURIComponent(drafts.value));
  setEditing(undefined);
  posts.value = '';
  fill(draft);
  note('Draft loaded. Saving creates a new copy.');
  get('title').focus();
}));
save.addEventListener('click', () => void perform(async () => {
  const { id } = await api('/drafts', data());
  note('Draft saved locally. It won’t appear on the website.');
  await refreshDrafts(id);
}));
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const values = data();
  if (editing) {
    const { slug, revision } = editing;
    void perform(async () => {
      const post = await api('/updates/' + encodeURIComponent(slug), { ...values, revision }, 'PUT');
      setEditing(post);
      noteSaved(post.slug, post.category, post.publication);
      await refreshPosts(post.slug);
    });
    return;
  }
  const blog = isBlog(values.category);
  ask(publishing.connected ? 'Publish this post to your website?' : blog ? 'Add this post to Blog?' : 'Add this update?',
    publishing.connected ? 'This saves your post, sends it to GitHub, and starts the website build.'
      : 'This creates a new post in your local website project. The live preview will pick it up automatically.',
    publishing.connected ? 'Publish to website' : blog ? 'Add to Blog' : 'Add update', async () => {
    const post = await api('/updates', values);
    setEditing(post);
    fill(post);
    noteSaved(post.slug, post.category, post.publication);
    await refreshPosts(post.slug);
  });
});
remove.addEventListener('click', () => {
  const { slug, title, revision, category } = editing;
  const section = isBlog(category) ? 'Blog' : 'Weather Updates';
  ask('Delete this update?', '“' + title + '” will be removed from ' + section + '.'
    + (publishing.connected ? ' This also removes the GitHub post and starts a website build.' : ''), 'Delete update', async () => {
    const result = await api('/updates/' + encodeURIComponent(slug), { revision }, 'DELETE');
    freshForm();
    note('Update removed from ' + section + '.');
    if (result.publication?.actionsUrl) {
      message.append(' Website build queued. ');
      messageLink('Check website build', result.publication.actionsUrl);
    }
    await refreshPosts();
  });
});
get('cancel').addEventListener('click', () => dialog.close());
confirm.addEventListener('click', () => {
  const action = pending;
  dialog.close();
  if (action) void perform(action);
});
dialog.addEventListener('close', () => { pending = undefined; });

const [initialDate, initialTime] = centralNow().split('T');
dateField.value = initialDate;
timeField.value = initialTime;
void api('/categories').then((categories) => {
  get('category').replaceChildren(...categories.map((category) => new Option(category, category)));
  if (editing) get('category').value = editing.category;
  preview();
}).catch((error) => note(error.message, true));
void refreshDrafts().catch((error) => note(error.message, true));
void refreshPosts().catch((error) => note(error.message, true));
void api('/publishing').then(showConnection).catch((error) => {
  get('connection-status').textContent = 'Reconnect GitHub';
  connectionMessage.textContent = error.message;
  connectionMessage.setAttribute('data-error', '');
});
