const get = (id) => document.getElementById(id);
const form = get('paper-form');
const message = get('paper-message');
const sessionKey = 'hamblin-forecast-paper-v1';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const clock = (iso, withDate = false) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', ...(withDate && { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
const dateLabel = (date, options) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }).format(new Date(date + 'T12:00:00Z'));
let current;
let config;
let header;
let dirty = false;
let busy = false;
let initialized;
let previewTimer;
let previewGeneration = 0;
let headerGeneration = 0;
let headerPending = Promise.resolve();

async function api(url, method = 'GET', body) {
  const response = await fetch(url, { method, ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The forecast paper could not be saved.');
  return result;
}
function note(text, error = false) {
  message.replaceChildren(document.createTextNode(text));
  message.toggleAttribute('data-error', error);
}
function persist() {
  try { sessionStorage.setItem(sessionKey, JSON.stringify({ ...current, dirty })); }
  catch { /* Explicit Save Draft remains available if browser storage is full. */ }
}
function setBusy(value) {
  busy = value;
  for (const id of ['paper-save', 'paper-new', 'paper-open', 'paper-publish', 'paper-preview-button']) get(id).disabled = value || (id === 'paper-open' && !get('paper-saved').value);
  form.inert = value;
}
async function list() {
  const selected = get('paper-saved').value;
  const entries = await api('/forecast-papers');
  get('paper-saved').innerHTML = '<option value="">Choose a saved paper</option>' + entries.map((entry) => `<option value="${escape(entry.id)}">${escape(dateLabel(entry.date, { month: 'short', day: 'numeric', year: 'numeric' }))} · ${escape(entry.area)} · ${entry.published ? 'Added to Site' : 'Draft'}</option>`).join('');
  get('paper-saved').value = selected;
}
function collect() {
  if (!current) return;
  const paper = current.paper;
  paper.area = get('paper-area').value.trim();
  paper.notes = get('paper-notes').value;
  document.querySelectorAll('[data-daily]').forEach((input) => {
    const day = paper.daily[Number(input.dataset.daily)];
    const key = input.dataset.field;
    day[key] = ['high', 'low'].includes(key) ? (input.value === '' ? null : Number(input.value)) : key === 'icon' ? input.value || null : input.value;
  });
  document.querySelectorAll('[data-hourly]').forEach((input) => {
    paper.hourly[Number(input.dataset.hourly)][input.dataset.field] = input.dataset.field === 'temperature' ? (input.value === '' ? null : Number(input.value)) : input.value;
  });
}
function drawDaily() {
  get('paper-days-edit').innerHTML = current.paper.daily.map((day, index) => {
    const dayName = dateLabel(day.date, { weekday: 'long' });
    const field = (key, label, type, value) => `<label for="paper-day-${index}-${key}">${label}</label><input id="paper-day-${index}-${key}" aria-label="${dayName} ${label}" data-daily="${index}" data-field="${key}" type="${type}" ${type === 'number' ? 'step="any" inputmode="decimal"' : 'maxlength="160"'} value="${escape(value)}">`;
    return `<section class="papers-day-edit"><h3>${escape(dayName)}<span>${escape(dateLabel(day.date, { month: 'short', day: 'numeric' }))}</span></h3><div class="papers-temp-fields"><div>${field('high', 'High °F', 'number', day.high)}</div><div>${field('low', 'Low °F', 'number', day.low)}</div></div><div class="papers-day-icon">${day.icon ? `<img class="papers-icon-preview" src="/paper-icons/${escape(day.icon)}.png" alt="${escape(config.icons.find((icon) => icon.value === day.icon).label)}">` : '<span class="papers-icon-empty">Choose Your Icon</span>'}</div><label for="paper-day-${index}-icon">Sky Icon</label><select id="paper-day-${index}-icon" aria-label="${dayName} Sky Icon" data-daily="${index}" data-field="icon"><option value="">No Icon</option>${config.icons.map((icon) => `<option value="${escape(icon.value)}" ${day.icon === icon.value ? 'selected' : ''}>${escape(icon.label)}</option>`).join('')}</select>${field('sky', 'Sky Description', 'text', day.sky)}</section>`;
  }).join('');
}
function drawHourly() {
  const rows = current.paper.hourly.map((hour, index) => {
    const slot = header.hours[index];
    const accessible = slot.label + (slot.nextDay ? ' Next Day' : '');
    const input = (key, label, type, max) => `<input type="${type}" ${type === 'number' ? 'step="any" inputmode="decimal"' : `maxlength="${max}"`} data-hourly="${index}" data-field="${key}" aria-label="${escape(accessible + ' ' + label)}" value="${escape(hour[key])}">`;
    const zone = clock(hour.time).split(' ').at(-1);
    return `<div class="papers-hour-row"><time datetime="${escape(hour.time)}">${escape(slot.label)}<small>${slot.nextDay ? 'Next Day · ' : ''}${escape(zone)}</small></time>${input('temperature', 'Temperature °F', 'number')}${input('condition', 'Condition', 'text', 160)}${input('wind', 'Wind', 'text', 100)}</div>`;
  });
  const group = (name, items) => `<div class="papers-hour-group"><h3>${name}</h3><div class="papers-hour-labels"><span>Time</span><span>Temp °F</span><span>Condition</span><span>Wind</span></div>${items.join('')}</div>`;
  get('paper-hours-edit').innerHTML = group('Daytime', rows.slice(0, 12)) + group('Overnight and Next Morning', rows.slice(12));
}
async function updateHeader(rebuild = false) {
  const generation = ++headerGeneration;
  const date = get('paper-date').value;
  const countySlug = get('paper-county').value;
  const result = await api('/forecast-papers/header', 'POST', { date, countySlug });
  if (generation !== headerGeneration) return;
  if (rebuild) {
    collect();
    const old = current.paper;
    old.daily = result.dates.map((value, index) => ({ ...old.daily[index], date: value }));
    old.hourly = result.hours.map((value, index) => ({ ...(old.hourly[index] ?? { temperature: null, condition: '', wind: '' }), time: value.time }));
  }
  header = result;
  Object.assign(current.paper, { date, countySlug, sunrise: result.sunrise, sunset: result.sunset });
  get('paper-weekday').textContent = result.day;
  get('paper-prepared').textContent = clock(current.paper.openedAt, true);
  get('paper-sunrise').textContent = clock(result.sunrise);
  get('paper-sunset').textContent = clock(result.sunset);
  if (rebuild) { drawDaily(); drawHourly(); changed(); }
}
async function fill(value) {
  current = value;
  get('paper-date').value = value.paper.date;
  get('paper-area').value = value.paper.area;
  get('paper-county').value = value.paper.countySlug;
  get('paper-notes').value = value.paper.notes;
  await updateHeader();
  drawDaily(); drawHourly();
  form.hidden = false;
  get('papers-preview').hidden = true;
  dirty = Boolean(value.dirty);
  get('paper-save-state').textContent = dirty ? 'Unsaved changes restored in this tab.' : 'Draft saved on this computer.';
  persist();
}
function changed() {
  collect(); dirty = true; persist();
  get('paper-save-state').textContent = 'Changes kept in this browser tab. Save Draft to keep them on this computer.';
  if (!get('papers-preview').hidden) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => preview().catch((error) => note(error.message, true)), 350);
  }
}
async function preview() {
  await headerPending;
  if (!form.reportValidity()) return;
  collect();
  const generation = ++previewGeneration;
  const result = await api('/forecast-papers/preview', 'POST', { paper: current.paper });
  if (generation !== previewGeneration) return;
  get('paper-preview-content').innerHTML = result.html;
  get('papers-preview').hidden = false;
}
async function initialize() {
  config = await api('/paper-config');
  get('paper-county').innerHTML = config.counties.map((county) => `<option value="${escape(county.slug)}">${escape(county.place + ' · ' + county.name)}</option>`).join('');
  let restored;
  try { restored = JSON.parse(sessionStorage.getItem(sessionKey)); } catch { /* Start a new paper if session data is unreadable. */ }
  if (restored?.paper?.id) {
    await api('/forecast-papers/' + encodeURIComponent(restored.paper.id));
    await fill(restored);
  } else await fill(await api('/forecast-papers/new', 'POST', {}));
  await list();
}
async function action(task) {
  if (busy) return;
  setBusy(true); note('');
  try { await task(); }
  catch (error) { note(error.message, true); }
  finally { setBusy(false); }
}
get('paper-saved').addEventListener('change', () => { get('paper-open').disabled = busy || !get('paper-saved').value; });
get('paper-new').addEventListener('click', () => action(async () => {
  if (dirty && !confirm('Start a new paper? Save your current draft first if you want to keep these changes.')) return;
  await fill(await api('/forecast-papers/new', 'POST', {}));
  await list(); note('New paper started. Its prepared time is set.');
}));
get('paper-open').addEventListener('click', () => action(async () => {
  if (dirty && !confirm('Open a saved paper and replace your unsaved changes?')) return;
  await fill(await api('/forecast-papers/' + encodeURIComponent(get('paper-saved').value)));
  note('Saved paper opened.');
}));
form.addEventListener('input', (event) => {
  if (['paper-date', 'paper-county'].includes(event.target.id)) return;
  changed();
});
form.addEventListener('change', (event) => {
  if (['paper-date', 'paper-county'].includes(event.target.id)) {
    headerPending = updateHeader(true);
    headerPending.catch((error) => note(error.message, true));
  } else if (event.target.dataset.field === 'icon') {
    collect();
    const icon = current.paper.daily[Number(event.target.dataset.daily)].icon;
    event.target.closest('.papers-day-edit').querySelector('.papers-day-icon').innerHTML = icon ? `<img class="papers-icon-preview" src="/paper-icons/${escape(icon)}.png" alt="${escape(config.icons.find((item) => item.value === icon).label)}">` : '<span class="papers-icon-empty">Choose Your Icon</span>';
    changed();
  }
});
get('paper-save').addEventListener('click', () => action(async () => {
  await headerPending;
  if (!form.reportValidity()) return;
  collect();
  current = await api('/forecast-papers/' + current.paper.id, 'PUT', current);
  dirty = false; persist(); await list();
  get('paper-save-state').textContent = 'Draft saved on this computer. ' + clock(new Date().toISOString());
  note('Forecast paper draft saved.');
}));
get('paper-preview-button').addEventListener('click', () => action(async () => {
  await preview();
  get('papers-preview').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
}));
form.addEventListener('submit', (event) => {
  event.preventDefault();
  action(async () => {
    await headerPending;
    if (!form.reportValidity()) return;
    collect();
    const connection = await api('/publishing');
    const empty = current.paper.daily.reduce((total, day) => total + [day.high, day.low, day.icon].filter((value) => value === null).length, 0) + current.paper.hourly.filter((hour) => hour.temperature === null).length;
    if (!confirm((connection.connected ? 'Publish this forecast paper to your website?' : 'Add this forecast paper to the local site? Connect GitHub Publishing above to send it to the website.') + (empty ? `\n\n${empty} temperature or sky fields are blank. They will appear as a dash.` : ''))) return;
    const result = await api('/forecast-papers/' + current.paper.id + '/publish', 'POST', current);
    const { publication, ...saved } = result;
    current = saved; dirty = false; persist(); await list(); await preview();
    get('paper-save-state').textContent = 'Paper saved on this computer.';
    if (publication.status === 'failed') note('Paper saved locally. Publishing needs attention: ' + publication.error, true);
    else if (publication.status === 'local') note('Paper added to the local website. Connect GitHub Publishing above, then publish again to send it online.');
    else {
      note(publication.status === 'unchanged' ? 'This paper is already published.' : 'Paper sent to GitHub. It will appear on the website after the site build finishes.');
      const link = document.createElement('a');
      const site = new URL(publication.siteUrl);
      if (site.protocol === 'https:') { link.href = new URL('forecast-papers/' + current.paper.id + '/', site).href; link.textContent = ' Open Forecast Paper ↗'; link.target = '_blank'; link.rel = 'noopener noreferrer'; message.append(link); }
    }
  });
});
get('paper-print').addEventListener('click', async () => {
  try {
    await preview();
    await Promise.all([...get('paper-preview-content').querySelectorAll('img')].map((image) => image.decode().catch(() => {})));
    document.body.classList.add('printing-paper');
    window.print();
  } catch (error) { note(error.message, true); }
  finally { document.body.classList.remove('printing-paper'); }
});
const tabs = [get('blog-tab'), get('papers-tab')];
async function selectTab(tab) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected)); item.tabIndex = selected ? 0 : -1;
    get(item.getAttribute('aria-controls')).hidden = !selected;
  }
  history.replaceState(null, '', tab === tabs[1] ? '#forecast-papers' : location.pathname);
  if (tab === tabs[1]) {
    if (!initialized) initialized = initialize();
    try { await initialized; } catch (error) { initialized = undefined; note(error.message, true); }
  }
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const next = { ArrowRight: tabs[(index + 1) % 2], ArrowLeft: tabs[(index + 1) % 2], Home: tabs[0], End: tabs[1] }[event.key];
    if (next) { event.preventDefault(); next.focus(); selectTab(next); }
  });
});
if (location.hash === '#forecast-papers') selectTab(tabs[1]);
