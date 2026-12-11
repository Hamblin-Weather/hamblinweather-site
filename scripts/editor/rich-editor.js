const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function createRichEditor(element, api) {
  let original = { body: '', format: 'plain', html: '' };
  let selection;
  const get = (id) => document.getElementById(id);

  function rememberSelection() {
    const current = window.getSelection();
    if (current.rangeCount && element.contains(current.anchorNode) && element.contains(current.focusNode)) selection = current.getRangeAt(0).cloneRange();
  }

  function restoreSelection() {
    element.focus();
    const current = window.getSelection();
    const range = selection?.startContainer.isConnected ? selection : document.createRange();
    if (!selection?.startContainer.isConnected) {
      range.selectNodeContents(element);
      range.collapse(false);
    }
    current.removeAllRanges();
    current.addRange(range);
  }

  function command(name, value) {
    restoreSelection();
    document.execCommand(name, false, value);
    rememberSelection();
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function insert(html) {
    restoreSelection();
    window.getSelection().collapseToEnd();
    rememberSelection();
    command('insertHTML', html + '<p><br></p>');
  }

  document.addEventListener('selectionchange', () => {
    rememberSelection();
    if (!element.contains(window.getSelection()?.anchorNode)) return;
    for (const name of ['bold', 'italic']) {
      document.querySelector('[data-command="' + name + '"]').setAttribute('aria-pressed', String(document.queryCommandState(name)));
    }
    const size = document.queryCommandValue('fontSize');
    if (['2', '3', '5', '6', '7'].includes(size)) get('text-size').value = size;
    const style = document.queryCommandValue('formatBlock').toLowerCase().replace(/[<>]/g, '');
    if (['p', 'h2', 'h3', 'blockquote'].includes(style)) get('text-style').value = style;
  });
  element.addEventListener('focus', () => document.execCommand('defaultParagraphSeparator', false, 'p'));
  document.querySelector('.format-toolbar').addEventListener('mousedown', (event) => {
    if (event.target.closest('button')) event.preventDefault();
  });
  for (const button of document.querySelectorAll('[data-command]')) button.addEventListener('click', () => command(button.dataset.command));
  get('text-size').addEventListener('change', (event) => command('fontSize', event.target.value));
  get('text-style').addEventListener('change', (event) => command('formatBlock', event.target.value));

  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => get(button.dataset.close).close());
  get('insert-media').addEventListener('click', () => {
    get('upload-message').textContent = '';
    get('upload-dialog').showModal();
  });
  get('insert-video').addEventListener('click', () => {
    get('video-message').textContent = '';
    get('video-dialog').showModal();
  });
  get('insert-link').addEventListener('click', () => get('link-dialog').showModal());

  get('upload-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = get('media-file').files[0];
    const status = get('upload-message');
    if (!file) return;
    if (file.size >= 100 * 1024 * 1024) {
      status.textContent = 'Choose a file smaller than 100 MB, or use a YouTube or Vimeo video link.';
      return;
    }
    get('upload-submit').disabled = true;
    status.textContent = 'Adding file to this computer…';
    try {
      const response = await fetch('/media?filename=' + encodeURIComponent(file.name), {
        method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
      });
      const media = await response.json();
      if (!response.ok) throw new Error(media.error || 'The file could not be added.');
      const description = get('media-description').value.trim() || file.name.replace(/\.[^.]+$/, '').replace(/[_-]/g, ' ');
      get('upload-dialog').close();
      const source = escapeHtml(media.previewUrl);
      const style = 'display:block;width:100%;max-width:100%;height:auto;border-radius:12px';
      insert(media.type.startsWith('image/') ? '<p><img src="' + source + '" alt="' + escapeHtml(description) + '" style="' + style + '"></p>'
        : '<video src="' + source + '" title="' + escapeHtml(description) + '" controls playsinline preload="metadata" style="' + style + '"></video>');
      get('upload-form').reset();
      get('media-message').textContent = 'File added. It will be uploaded to GitHub when you publish the post.';
    } catch (error) {
      status.textContent = error.message;
    } finally { get('upload-submit').disabled = false; }
  });

  get('video-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const { html } = await api('/video-embed', { url: get('video-url').value, title: get('video-description').value || 'Forecast video' });
      get('video-dialog').close();
      insert(html);
      get('video-form').reset();
    } catch (error) { get('video-message').textContent = error.message; }
  });

  get('link-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const url = get('link-url').value;
    if (!/^https:\/\//i.test(url)) {
      get('link-url').setCustomValidity('Use a full HTTPS website address.');
      get('link-url').reportValidity();
      return;
    }
    get('link-dialog').close();
    restoreSelection();
    if (window.getSelection().isCollapsed) command('insertHTML', '<a href="' + escapeHtml(url) + '">' + escapeHtml(url) + '</a>');
    else command('createLink', url);
    get('link-form').reset();
  });
  get('link-url').addEventListener('input', () => get('link-url').setCustomValidity(''));

  element.addEventListener('paste', (event) => {
    event.preventDefault();
    // Paste text through the browser's editing command to retain undo history
    // and prevent imported web-page markup from entering the editor unchecked.
    command('insertText', event.clipboardData.getData('text/plain'));
  });

  return {
    setValue(values) {
      element.innerHTML = values.html ?? (values.body ? '<p>' + escapeHtml(values.body).replace(/\n/g, '<br>') + '</p>' : '');
      original = { body: values.body, format: values.format ?? (values.markdown ? 'markdown' : 'plain'), html: element.innerHTML };
      selection = undefined;
    },
    value() {
      if (element.innerHTML === original.html) return { body: original.body, format: original.format };
      const content = element.cloneNode(true);
      for (const media of content.querySelectorAll('[src^="/media/"]')) {
        media.setAttribute('src', '../../blog-media/' + media.getAttribute('src').slice(7));
      }
      return { body: content.innerHTML, format: 'rich' };
    },
  };
}
