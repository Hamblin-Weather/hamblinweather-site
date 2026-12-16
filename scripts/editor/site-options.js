import { onEditorTab } from './editor-tabs.js';
const form = document.getElementById('site-options-form');
const message = document.getElementById('options-message');
const save = document.getElementById('options-save');
const reload = document.getElementById('options-reload');
let revision;
let initialized;
let connected = false;
function note(text, error = false) { message.textContent = text; message.toggleAttribute('data-error', error); }
async function api(path, method = 'GET', body) {
  const response = await fetch(path, { method, ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'The options could not be saved.');
  return value;
}
function label() { save.textContent = connected ? 'Save and Publish Options' : 'Save Options Locally'; }
async function load() {
  save.disabled = reload.disabled = true;
  note('Loading saved website options…');
  try {
    const [settings, publishing] = await Promise.all([api('/site-options'), api('/publishing')]);
    revision = settings.revision;
    connected = publishing.connected;
    form.querySelector(`input[value="${settings.options.radarDisplay}"]`).checked = true;
    label();
    note(connected ? 'Loaded the saved website setting.' : 'Loaded local options. Connect GitHub Publishing above to apply your choice to the website.');
  } catch (error) { note(error.message, true); initialized = undefined; }
  finally { save.disabled = !revision; reload.disabled = false; }
}
form.addEventListener('change', () => { label(); note('Selection changed. Save to apply it.'); });
reload.addEventListener('click', () => { initialized = load(); });
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity() || !revision) return;
  save.disabled = reload.disabled = true;
  try {
    connected = (await api('/publishing')).connected;
    note(connected ? 'Saving and publishing radar options…' : 'Saving local radar options…');
    const value = await api('/site-options', 'PUT', { revision, options: { radarDisplay: new FormData(form).get('radar-display') } });
    revision = value.revision;
    if (value.publication.status === 'failed') {
      note('Options saved on this computer. Publishing needs attention: ' + value.publication.error, true);
      save.textContent = 'Retry Publishing Options';
    } else if (value.publication.status === 'local') {
      note('Options saved locally. Connect GitHub Publishing above and save again to update the website.'); label();
    } else {
      note(value.publication.status === 'unchanged' ? 'This setting is already published.' : 'Radar options sent to GitHub. Reload the website after its build finishes.'); label();
      if (value.publication.actionsUrl?.startsWith('https://github.com/')) {
        const link = document.createElement('a'); link.href = value.publication.actionsUrl; link.textContent = ' Check Website Build ↗'; link.target = '_blank'; link.rel = 'noopener noreferrer'; message.append(link);
      }
    }
  } catch (error) { note(error.message, true); }
  finally { save.disabled = reload.disabled = false; }
});
onEditorTab('options-panel', () => { if (!initialized) initialized = load(); });
