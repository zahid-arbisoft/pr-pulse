// Service worker: periodic read-only refresh, change detection, notifications, badge,
// and opening the dashboard. Nothing here writes to GitHub.
import { fetchMyPRs } from './lib/github.js';
import { analyze } from './lib/analyze.js';
import { fetchBuilds } from './lib/builds.js';
import { snapshot, diff, mergeEvents } from './lib/changes.js';
import { getSettings, patchCache, scoped, DATA_VERSION } from './lib/store.js';

const ALARM = 'pr-pulse-refresh';
const NOTIF_PREFIX = 'prpulse|';
let inFlight = null;

async function scheduleAlarm() {
  const { refreshMinutes } = await getSettings();
  await chrome.alarms.clear(ALARM);
  chrome.alarms.create(ALARM, { periodInMinutes: Math.max(1, Number(refreshMinutes) || 5) });
}

async function setBadge(stats, error) {
  if (error) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#d1242f' });
    await chrome.action.setTitle({ title: `PR Pulse: ${error}` });
    return;
  }
  if (!stats) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }
  // Badge = PRs ready to merge (green). If none, show blocked count (grey).
  const text = stats.mergeable ? String(stats.mergeable) : stats.blocked ? String(stats.blocked) : '';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: stats.mergeable ? '#1a7f37' : '#6e7781' });
  await chrome.action.setTitle({
    title: `PR Pulse: ${stats.open} open, ${stats.mergeable} ready, ${stats.blocked} blocked, ${stats.stacks} stack(s)`,
  });
}

async function refreshPRs(settings) {
  try {
    const result = await fetchMyPRs(settings.token, scoped(settings.search, settings.project));
    await patchCache({ ...result, v: DATA_VERSION, fetchedAt: Date.now(), error: null, refreshing: false });
    await setBadge(analyze(result.prs).stats, null);
    return true;
  } catch (e) {
    await patchCache({ error: e.message, refreshing: false });
    await setBadge(null, e.message);
    return false;
  }
}

async function refreshReviews(settings) {
  const q = scoped(settings.reviewSearch, settings.project);
  if (!q) {
    await chrome.storage.local.set({ reviews: null });
    return false;
  }
  const { reviews: prev } = await chrome.storage.local.get('reviews');
  try {
    const { prs } = await fetchMyPRs(settings.token, q, { retryUnknown: false });
    await chrome.storage.local.set({ reviews: { prs, fetchedAt: Date.now(), error: null } });
    return true;
  } catch (e) {
    await chrome.storage.local.set({ reviews: { ...(prev || {}), error: e.message } });
    return false;
  }
}

// Builds fail independently of PRs, so one never hides the other.
async function refreshBuilds(settings) {
  const repo = (settings.project || '').trim();
  if (!repo) {
    await chrome.storage.local.set({ builds: null });
    return false;
  }
  const { buildsCache, builds: prev } = await chrome.storage.local.get(['buildsCache', 'builds']);
  try {
    const { result, cache } = await fetchBuilds(settings.token, repo, buildsCache);
    await chrome.storage.local.set({ builds: { ...result, error: null }, buildsCache: cache });
    return true;
  } catch (e) {
    const hint = e.status === 404 ? ' The token cannot see this repo, or it lacks Actions: Read.' : '';
    await chrome.storage.local.set({ builds: { ...(prev || {}), repo, error: e.message + hint } });
    return false;
  }
}

// Compare with the previous refresh. Sections that failed this time are left out of the
// snapshot (and carried over from the previous one), so errors never look like changes.
async function detectChanges(settings, ok) {
  const { cache, reviews, builds, lastSnapshot, changes } =
    await chrome.storage.local.get(['cache', 'reviews', 'builds', 'lastSnapshot', 'changes']);
  const next = snapshot({
    prs: ok.prs ? cache?.prs : null,
    reviews: ok.reviews ? reviews?.prs : null,
    builds: ok.builds ? builds : null,
  });
  // A snapshot from a different project would show up as everything "merged or closed".
  const comparable = lastSnapshot && lastSnapshot.scope === (settings.project || '');
  const events = comparable ? diff(lastSnapshot, next) : [];
  const base = comparable ? lastSnapshot : null;
  const merged = {
    scope: settings.project || '',
    prs: next.prs ?? base?.prs ?? null,
    reviews: next.reviews ?? base?.reviews ?? null,
    builds: next.builds ?? base?.builds ?? null,
  };
  await chrome.storage.local.set({ lastSnapshot: merged, changes: mergeEvents(changes, events) });
  if (settings.notify) await notify(events.filter((e) => e.notify));
}

async function notify(events) {
  if (!events.length) return;
  // Many at once (e.g. after the laptop wakes up) → one summary instead of a burst.
  if (events.length > 3) {
    chrome.notifications.create(`${NOTIF_PREFIX}dashboard|${Date.now()}`, {
      type: 'basic', iconUrl: 'icons/128.png', title: `PR Pulse: ${events.length} updates`,
      message: events.slice(0, 4).map((e) => e.text).join('\n'),
    });
    return;
  }
  for (const e of events) {
    chrome.notifications.create(`${NOTIF_PREFIX}${e.url || 'dashboard'}|${e.id}`, {
      type: 'basic', iconUrl: 'icons/128.png', title: 'PR Pulse', message: e.text,
      priority: e.tone === 'bad' ? 1 : 0,
    });
  }
}

async function refresh() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const settings = await getSettings();
    if (settings.tokenState === 'locked') {
      // Nothing can be fetched until the passphrase is typed in the dashboard.
      await patchCache({ error: null, refreshing: false });
      await chrome.action.setBadgeText({ text: 'lock' });
      await chrome.action.setBadgeBackgroundColor({ color: '#6e7781' });
      await chrome.action.setTitle({ title: 'PR Pulse is locked. Click to type your passphrase.' });
      return;
    }
    if (!settings.token) {
      await patchCache({ error: 'Add a GitHub token in Settings to get started.', refreshing: false });
      await setBadge(null, null);
      return;
    }
    await patchCache({ refreshing: true });
    const [prs, reviews, builds] = await Promise.all([
      refreshPRs(settings), refreshReviews(settings), refreshBuilds(settings),
    ]);
    await detectChanges(settings, { prs, reviews, builds });
  })().finally(() => { inFlight = null; });
  return inFlight;
}

async function openDashboard() {
  const url = chrome.runtime.getURL('dashboard.html');
  // getContexts finds our own open dashboard tab without needing the "tabs" permission.
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] });
  if (existing && existing.tabId >= 0) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  const target = id.startsWith(NOTIF_PREFIX) ? id.slice(NOTIF_PREFIX.length).split('|')[0] : 'dashboard';
  if (target.startsWith('https://github.com/')) chrome.tabs.create({ url: target });
  else openDashboard();
});

chrome.runtime.onInstalled.addListener(async () => {
  await scheduleAlarm();
  refresh();
});
chrome.runtime.onStartup.addListener(async () => {
  await scheduleAlarm();
  refresh();
});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) refresh(); });
chrome.action.onClicked.addListener(openDashboard);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'ping') {
    sendResponse({ version: DATA_VERSION });
    return false;
  }
  if (msg?.type === 'refresh') {
    refresh().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'settings-changed') {
    // New queries/repo would otherwise show up as a flood of "new"/"merged" events.
    // A refresh already running still uses the old settings, so let it finish first.
    Promise.resolve(inFlight).then(() => chrome.storage.local.remove('lastSnapshot'))
      .then(scheduleAlarm).then(refresh).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'test-notification') {
    chrome.notifications.create(`${NOTIF_PREFIX}dashboard|test`, {
      type: 'basic', iconUrl: 'icons/128.png', title: 'PR Pulse', message: 'Notifications are working.',
    });
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
