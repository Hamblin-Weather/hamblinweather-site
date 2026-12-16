const tabs = [...document.querySelectorAll('.editor-tabs [role="tab"]')];
const listeners = new Map();
const hashes = { 'blog-panel': '', 'papers-panel': '#forecast-papers', 'options-panel': '#options' };
function select(tab) {
  for (const item of tabs) {
    const active = item === tab;
    item.setAttribute('aria-selected', String(active)); item.tabIndex = active ? 0 : -1;
    document.getElementById(item.getAttribute('aria-controls')).hidden = !active;
  }
  const panel = tab.getAttribute('aria-controls');
  history.replaceState(null, '', hashes[panel] || location.pathname);
  listeners.get(panel)?.();
}
export function onEditorTab(panel, callback) {
  listeners.set(panel, callback);
  if (!document.getElementById(panel).hidden) callback();
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => select(tab));
  tab.addEventListener('keydown', (event) => {
    const next = { ArrowRight: tabs[(index + 1) % tabs.length], ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length], Home: tabs[0], End: tabs.at(-1) }[event.key];
    if (next) { event.preventDefault(); next.focus(); select(next); }
  });
});
select(tabs.find((tab) => hashes[tab.getAttribute('aria-controls')] === location.hash) || tabs[0]);
