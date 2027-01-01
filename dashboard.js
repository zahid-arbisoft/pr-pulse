import { analyze, FLAGS } from './lib/analyze.js';
import { DEFAULT_SEARCH } from './lib/github.js';
import { fetchMyPRs } from './lib/github.js';
import { getSettings, saveSettings, getAll, inProject, patchCache, scoped, DATA_VERSION } from './lib/store.js';
import { MIN_PASSPHRASE, protectToken, unlockToken, lockToken, removeToken } from './lib/vault.js';
import { $, esc, ago } from './ui/util.js';
import { renderGroups, prsForTarget } from './ui/prs.js';
import { summaryCard, changesCard, reviewsCard, buildsCard } from './ui/side.js';

const state = {
  settings: null, cache: null, reviews: null, builds: null, changes: [],
  model: null, reviewsModel: null,
  lastSeenAt: 0,             // markers are relative to the previous visit, fixed for this page view
  flagFilter: null,          // key of FLAGS, or null for all
  expanded: new Set(),
  collapsedGroups: new Set(),
  showHistory: false,
  staleWorker: false,        // the background worker runs older code than this page
};

// ---------- persistence of small UI prefs (per viewer, optional) ----------
const prefs = {
  load() {
    try {
      const p = JSON.parse(localStorage.getItem('prpulse-ui') || '{}');
      $('sort').value = p.sort || 'status';
      $('hide-drafts').checked = !!p.hideDrafts;
      state.collapsedGroups = new Set(p.collapsed || []);
    } catch { /* storage unavailable: defaults are fine */ }
  },
  save() {
    try {
      localStorage.setItem('prpulse-ui', JSON.stringify({
        sort: $('sort').value, hideDrafts: $('hide-drafts').checked, collapsed: [...state.collapsedGroups],
      }));
    } catch { /* ignore */ }
  },
};

// ---------- filtering ----------

function matches(pr) {
  const q = $('filter').value.trim().toLowerCase();
  const repo = $('repo').value;
  if (repo && pr.repo !== repo) return false;
  if ($('hide-drafts').checked && pr.isDraft) return false;
  if (state.flagFilter && !FLAGS[state.flagFilter].test(pr)) return false;
  if (!q) return true;
  return [pr.title, pr.repo, pr.head, pr.base, `#${pr.number}`, ...pr.labels.map((l) => l.name)].some((s) => s.toLowerCase().includes(q));
}

// Latest unseen change per key (PR id or "env:os"), for row markers.
function changesByKey() {
  const m = new Map();
  for (const c of state.changes) {
    if (c.ts <= state.lastSeenAt || m.has(c.key)) continue;
    if (c.kind === 'pr_gone') continue;
    m.set(c.key, c);
  }
  return m;
}

// ---------- rendering ----------

function renderHeader() {
  const c = state.cache;
  $('viewer').textContent = c?.viewer ? `@${c.viewer}` : '';
  const project = state.settings?.project;
  $('project').hidden = !project;
  $('project').textContent = project ? project.split('/')[1] : '';
  $('project').title = project || '';
  $('updated').textContent = c?.refreshing ? 'Refreshing…' : c?.fetchedAt ? `Updated ${ago(c.fetchedAt)}` : '';
  $('refresh').disabled = !!c?.refreshing && state.settings?.tokenState !== 'locked'; // locked: it opens the unlock dialog
  document.title = state.model?.stats.mergeable ? `(${state.model.stats.mergeable}) PR Pulse` : 'PR Pulse';

  $('worker-banner').hidden = !state.staleWorker;

  const banner = $('banner');
  const uniq = [...new Set(c?.warnings || [])];
  const warnings = uniq.length ? `Partial results: ${uniq.slice(0, 3).join('; ')}${uniq.length > 3 ? ` (+${uniq.length - 3} more)` : ''}` : '';
  if (state.settings?.tokenState === 'locked') {
    banner.hidden = false;
    banner.className = 'banner info';
    banner.innerHTML = 'PR Pulse is locked, so this list is from the last refresh. <button class="btn small" data-action="unlock">Unlock</button>';
  } else if (state.settings?.tokenState === 'plain' && !c?.error) {
    banner.hidden = false;
    banner.className = 'banner info';
    banner.innerHTML = 'Your GitHub token is saved unencrypted. <button class="btn small" data-action="protect">Set a passphrase</button>';
  } else if (c?.error || warnings) {
    banner.hidden = false;
    banner.className = c?.error ? 'banner' : 'banner info';
    banner.innerHTML = esc(c?.error || warnings) +
      (state.settings?.tokenState === 'none' ? ' <button class="btn small" data-action="open-settings">Open settings</button>' : '');
  } else {
    banner.hidden = true;
  }
}

function renderRepoOptions() {
  const sel = $('repo');
  const current = sel.value;
  const repos = [...new Set(state.model.prs.map((p) => p.repo))].sort();
  sel.hidden = repos.length <= 1; // one project → nothing to choose
  sel.innerHTML = '<option value="">All repos</option>' +
    repos.map((r) => `<option value="${esc(r)}" ${r === current ? 'selected' : ''}>${esc(r)}</option>`).join('');
}

function renderMain() {
  const ctx = {
    matches, plain: !state.flagFilter && !$('filter').value.trim(), sort: $('sort').value, expanded: state.expanded, singleRepo: !!state.settings?.project,
    collapsedGroups: state.collapsedGroups, changesByKey: changesByKey(),
    stackStatus: state.cache?.stackStatus || null,
  };
  $('groups').innerHTML = state.cache?.prs || state.cache?.error
    ? renderGroups(state.model, ctx)
    : '<div class="empty">Loading your PRs…</div>';
  renderFilters();
  $('toggle-all').textContent = state.expanded.size ? 'Collapse all' : 'Expand all';
}

// "Show only" chips with live counts. A zero is an answer too ("no PR has conflicts").
function renderFilters() {
  const stats = state.model.stats;
  const chip = (key, label, n, tone) => `
    <button class="stage-chip ${tone && n ? `t-${tone}` : ''} ${state.flagFilter === key ? 'active' : ''} ${n ? '' : 'zero'}"
      data-flag="${key || ''}" aria-pressed="${state.flagFilter === key}">${esc(label)} <b>${n}</b></button>`;
  $('filters').innerHTML = `<span class="chips-label">Show</span>${chip(null, 'All PRs', stats.open, '')}` +
    Object.entries(FLAGS).filter(([, f]) => !f.mergify || stats.mergify).map(([k, f]) => chip(k, f.label, stats.flags[k], f.tone)).join('');
}

function renderSide() {
  const byKey = changesByKey();
  $('side').innerHTML = [
    summaryCard(state.model.stats, state.flagFilter),
    changesCard(state.changes, state.lastSeenAt, state.showHistory),
    state.settings?.reviewSearch ? reviewsCard(state.reviews || {}, state.reviewsModel, byKey) : '',
    state.settings?.project ? buildsCard(state.builds || { repo: state.settings.project }, byKey) : '',
  ].join('');
}

// Filter cached data too, so a project change applies before the next refresh lands.
const scope = (prs) => (prs || []).filter((p) => inProject(p.repository?.nameWithOwner, state.settings?.project));

function render() {
  const st = state.cache?.stackStatus;
  state.model = analyze(scope(state.cache?.prs), Date.now(), state.cache?.stacks, { inferStacks: !!st && !st.ok });
  state.reviewsModel = state.reviews?.prs ? analyze(scope(state.reviews.prs)) : null;
  renderHeader();
  renderRepoOptions();
  renderMain();
  renderSide();
}

// One click → every PR behind the button in its own background tab, in merge order.
async function openAll(target) {
  const prs = prsForTarget(state.model, target, matches);
  if (!prs.length) return;
  for (const pr of prs) await chrome.tabs.create({ url: pr.url, active: false });
  toast(`Opened ${prs.length} PR${prs.length === 1 ? '' : 's'} in new tabs`);
}

// ---------- refresh ----------
// Normally the background worker fetches. Chrome keeps an unpacked extension's old worker running
// until the extension itself is reloaded, though, and an old worker saves data without the newer
// fields (stacks, comments). So the worker is asked for its version first; if it is not this
// page's, the page fetches the PRs itself.

async function workerIsCurrent() {
  try {
    const r = await chrome.runtime.sendMessage({ type: 'ping' });
    return r?.version === DATA_VERSION;
  } catch {
    return false;
  }
}

let refreshing = null;
function refreshNow() {
  if (state.settings?.tokenState === 'locked') { openLock('unlock'); return null; }
  refreshing ||= (async () => {
    if (await workerIsCurrent()) {
      state.staleWorker = false;
      await chrome.runtime.sendMessage({ type: 'refresh' });
      return;
    }
    state.staleWorker = true;
    renderHeader();
    const settings = await getSettings();
    if (!settings.token) return;
    await patchCache({ refreshing: true });
    try {
      const result = await fetchMyPRs(settings.token, scoped(settings.search, settings.project));
      await patchCache({ ...result, v: DATA_VERSION, fetchedAt: Date.now(), error: null, refreshing: false });
    } catch (e) {
      await patchCache({ error: e.message, refreshing: false });
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 1600);
}

// ---------- passphrase lock ----------

const lock = { mode: 'unlock', token: '' }; // token: waiting for a passphrase in 'create' mode

// Chrome's storage files can keep overwritten data for a while, and an extension can't erase it.
const PLAIN_NOTE = 'Your GitHub token is saved unencrypted, and Chrome may keep a leftover copy even after this. To be safe, create a new token on GitHub, paste it in Settings, and revoke this one. ';

// mode 'unlock': type the passphrase. mode 'create': choose one for `token` (new, or already saved).
function openLock(mode, token = '', text = '') {
  if ($('lock').open) return;
  Object.assign(lock, { mode, token });
  const create = mode === 'create';
  $('lock-title').textContent = create ? 'Choose a passphrase' : 'Unlock PR Pulse';
  $('lock-text').textContent = create
    ? `${text}The passphrase encrypts your GitHub token on this computer. You type it once each time Chrome starts. It can't be recovered, so if you forget it you will need a new token.`
    : 'Type your passphrase to refresh your PRs. PR Pulse stays unlocked until Chrome quits.';
  $('lock-label').textContent = create ? `Passphrase (at least ${MIN_PASSPHRASE} characters; a few random words work well)` : 'Passphrase';
  $('lock-again-row').hidden = !create;
  $('lock-forgot').hidden = create;
  $('lock-ok').textContent = create ? 'Encrypt token' : 'Unlock';
  $('lock').showModal();
}

function lockError(text) {
  $('lock-error').textContent = text;
  $('lock-error').hidden = !text;
}

$('lock').addEventListener('close', () => {
  lock.token = '';
  $('lock-pass').value = '';
  $('lock-again').value = '';
  lockError('');
});
$('lock-cancel').addEventListener('click', () => $('lock').close());

$('lock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('lock-ok').disabled) return;
  const pass = $('lock-pass').value;
  const { mode, token } = lock;
  if (mode === 'create') {
    if (pass.length < MIN_PASSPHRASE) return lockError(`Use at least ${MIN_PASSPHRASE} characters.`);
    if (pass !== $('lock-again').value) return lockError('The two passphrases are different.');
  }
  lockError('');
  $('lock-ok').disabled = true;
  try {
    if (mode === 'create') {
      const changed = token !== state.settings.token;
      await protectToken(token, pass);
      state.settings = await getSettings();
      if (changed) chrome.runtime.sendMessage({ type: 'settings-changed' });
      toast('Token encrypted');
    } else {
      if (!await unlockToken(pass)) {
        lockError('That passphrase is not right.');
        $('lock-pass').select();
        return;
      }
      state.settings = await getSettings();
    }
    $('lock').close();
    render();
    refreshNow();
  } catch (err) {
    lockError(`Something went wrong: ${err.message}`);
  } finally {
    $('lock-ok').disabled = false;
  }
});

$('lock-forgot').addEventListener('click', () => {
  $('lock').close();
  openSettings();
});

// ---------- settings ----------

const TOKEN_STATE = {
  unlocked: 'A token is saved, encrypted with your passphrase.',
  locked: 'A token is saved and locked. If you forgot the passphrase, remove the token and add a new one.',
  plain: 'A token is saved, but not encrypted.',
};

async function openSettings() {
  const s = await getSettings();
  // The saved token is never put back into the page, so it can't be revealed from this dialog.
  $('s-token').value = '';
  $('s-token-saved').hidden = s.tokenState === 'none';
  $('s-token-state').textContent = TOKEN_STATE[s.tokenState] || '';
  $('s-lock').hidden = s.tokenState !== 'unlocked';
  $('s-passphrase').hidden = s.tokenState === 'locked';
  $('s-passphrase').textContent = s.tokenState === 'plain' ? 'Set a passphrase' : 'Change passphrase';
  $('s-token-removed').hidden = true;
  $('s-search').value = s.search;
  $('s-review-search').value = s.reviewSearch;
  $('s-project').value = s.project;
  $('s-refresh').value = s.refreshMinutes;
  $('s-notify').checked = !!s.notify;
  $('settings').returnValue = ''; // else Esc would repeat an earlier "save"
  $('settings').showModal();
}

$('s-token-remove').addEventListener('click', async () => {
  await removeToken();
  state.settings = await getSettings();
  $('s-token').value = '';
  $('s-token-saved').hidden = true;
  $('s-token-removed').hidden = false;
  chrome.runtime.sendMessage({ type: 'settings-changed' });
});
$('s-lock').addEventListener('click', async () => {
  await lockToken();
  state.settings = await getSettings();
  $('settings').close('');
  render();
  chrome.runtime.sendMessage({ type: 'refresh' }); // updates the toolbar badge
});
$('s-passphrase').addEventListener('click', async () => {
  const { token, tokenState } = await getSettings();
  $('settings').close('');
  openLock('create', token, tokenState === 'plain' ? PLAIN_NOTE : '');
});
$('settings').addEventListener('close', async () => {
  const typed = $('s-token').value.trim();
  $('s-token').value = '';
  if ($('settings').returnValue !== 'save') return;
  state.settings = await saveSettings({
    search: $('s-search').value.trim() || DEFAULT_SEARCH,
    reviewSearch: $('s-review-search').value.trim(),
    project: $('s-project').value.trim(),
    refreshMinutes: Math.max(1, Number($('s-refresh').value) || 5),
    notify: $('s-notify').checked,
  });
  render();
  chrome.runtime.sendMessage({ type: 'settings-changed' });
  if (typed) openLock('create', typed); // saved only once it can be encrypted; empty = keep the saved one
});
$('s-test-notify').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'test-notification' }));

// ---------- interactions ----------

function toggleRow(id) {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else state.expanded.add(id);
  renderMain();
}

$('groups').addEventListener('click', (e) => {
  if (e.target.closest('[data-open], [data-jump-seg]')) return; // handled on document
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    navigator.clipboard.writeText(copy.dataset.copy).then(() => toast(`Copied ${copy.dataset.copy}`), () => toast('Copy failed'));
    return;
  }
  const groupHead = e.target.closest('[data-group]');
  if (groupHead) {
    const g = groupHead.dataset.group;
    if (state.collapsedGroups.has(g)) state.collapsedGroups.delete(g); else state.collapsedGroups.add(g);
    prefs.save();
    renderMain();
    return;
  }
  if (e.target.closest('a, button, summary, details')) return;
  const main = e.target.closest('.row-main');
  if (main) toggleRow(main.parentElement.dataset.id);
});

$('groups').addEventListener('keydown', (e) => {
  const main = e.target.closest?.('.row-main');
  if (main && (e.key === 'Enter' || e.key === ' ') && e.target === main) {
    e.preventDefault();
    toggleRow(main.parentElement.dataset.id);
    requestAnimationFrame(() => document.querySelector(`.row[data-id="${CSS.escape(main.parentElement.dataset.id)}"] .row-main`)?.focus());
  }
});

document.addEventListener('click', async (e) => {
  const flag = e.target.closest('[data-flag]');
  if (flag) {
    const key = flag.dataset.flag || null;
    state.flagFilter = state.flagFilter === key ? null : key;
    renderMain(); renderSide();
    return;
  }
  const open = e.target.closest('[data-open]');
  if (open) {
    openAll(open.dataset.open);
    return;
  }
  const jump = e.target.closest('[data-jump-seg]');
  if (jump) {
    const id = jump.dataset.jumpSeg;
    // Make sure the target is on screen: section open, stack open, no filter hiding it.
    let dirty = state.collapsedGroups.delete('stacked');
    dirty = state.collapsedGroups.delete(`seg:${id}`) || dirty;
    if (dirty) prefs.save();
    if (!document.getElementById(`seg-${id}`) && state.flagFilter) { state.flagFilter = null; dirty = true; }
    if (dirty) { renderMain(); renderSide(); }
    const el = document.getElementById(`seg-${id}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1400);
    }
    return;
  }
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'mark-seen') {
    state.lastSeenAt = Date.now();
    await chrome.storage.local.set({ lastSeenAt: state.lastSeenAt });
    renderMain(); renderSide();
  } else if (action === 'toggle-history') {
    state.showHistory = !state.showHistory;
    renderSide();
  } else if (action === 'reload-extension') {
    chrome.runtime.reload(); // restarts the background worker; Chrome closes this tab
  } else if (action === 'unlock') {
    openLock('unlock');
  } else if (action === 'protect') {
    openLock('create', state.settings.token, PLAIN_NOTE);
  } else if (action === 'open-settings') {
    openSettings();
  }
});

$('open-settings').addEventListener('click', openSettings);
$('refresh').addEventListener('click', refreshNow);
$('toggle-all').addEventListener('click', () => {
  if (state.expanded.size) state.expanded.clear();
  else for (const p of state.model.prs) if (matches(p)) state.expanded.add(p.id);
  renderMain();
});
$('filter').addEventListener('input', renderMain);
for (const id of ['repo', 'sort', 'hide-drafts']) {
  $(id).addEventListener('input', () => { prefs.save(); renderMain(); });
}

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName) || $('settings').open || $('lock').open;
  if (e.key === 'Escape' && document.activeElement === $('filter')) {
    $('filter').value = '';
    $('filter').blur();
    renderMain();
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('filter').focus(); }
  else if (e.key === 'r') refreshNow();
  else if (e.key === 'e') $('toggle-all').click();
  else if (e.key === 'Escape' && state.flagFilter) { state.flagFilter = null; renderMain(); renderSide(); }
});

// Leaving the page counts as "seen": next visit only highlights what changed after this one.
function markSeenOnLeave() {
  chrome.storage.local.set({ lastSeenAt: Date.now() });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') markSeenOnLeave(); });
window.addEventListener('pagehide', markSeenOnLeave);

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'session' ? !changes.token : area !== 'local') return;
  let dirty = false;
  if (changes.settings || changes.tokenBox || changes.token) { state.settings = await getSettings(); dirty = true; }
  if (changes.cache) { state.cache = changes.cache.newValue; dirty = true; }
  if (changes.reviews) { state.reviews = changes.reviews.newValue; dirty = true; }
  if (changes.builds) { state.builds = changes.builds.newValue; dirty = true; }
  if (changes.changes) { state.changes = changes.changes.newValue || []; dirty = true; }
  if (dirty) render();
});

setInterval(() => { renderHeader(); renderSide(); }, 60000);

(async function init() {
  prefs.load();
  const all = await getAll();
  state.settings = await getSettings();
  state.cache = all.cache || null;
  state.reviews = all.reviews || null;
  state.builds = all.builds || null;
  state.changes = all.changes || [];
  state.lastSeenAt = all.lastSeenAt || 0;
  render();
  if (state.settings.tokenState === 'none') { openSettings(); return; }
  if (state.settings.tokenState === 'locked') { openLock('unlock'); return; }
  if (state.settings.tokenState === 'plain') {
    openLock('create', state.settings.token, PLAIN_NOTE);
  }
  const staleMs = state.settings.refreshMinutes * 60000;
  // Data saved by an older version lacks fields this page needs, so it is refetched at once.
  if (state.cache?.v !== DATA_VERSION || !state.cache?.fetchedAt || Date.now() - state.cache.fetchedAt > staleMs) {
    refreshNow();
  }
})();
