// Settings + cached data in chrome.storage.local.
//
// Keys:
//   settings      user settings (below), without the token
//   tokenBox      the encrypted GitHub token (lib/vault.js)
//   cache         { viewer, prs, total, rateLimit, warnings, fetchedAt, error, refreshing }
//   reviews       { prs, fetchedAt, error }            PRs where your review is requested
//   builds        { repo, cells, errors, fetchedAt, error }
//   buildsCache   { jobs, versions }                    immutable per-run data
//   lastSnapshot  compact state from the previous refresh (lib/changes.js)
//   changes       recent change events, newest first
//   lastSeenAt    when the dashboard was last looked at
import { DEFAULT_SEARCH, DEFAULT_REVIEW_SEARCH } from './github.js';
import { readToken } from './vault.js';

// Bumped whenever the shape of the fetched data changes. The dashboard compares it with the
// background worker's and with the saved cache, so stale code or stale data is never shown quietly.
export const DATA_VERSION = 4;

export const DEFAULT_SETTINGS = {
  search: DEFAULT_SEARCH,
  reviewSearch: DEFAULT_REVIEW_SEARCH, // empty hides "Reviews for you"
  refreshMinutes: 5,
  // The one repo the dashboard is about: scopes both searches and is where builds are read.
  // Empty = all repos (and no builds card).
  project: '',
  notify: true,
};

// Add `repo:<project>` to a search unless it already names a repo.
export function scoped(search, project) {
  const q = (search || '').trim();
  if (!q || !project || /(^|\s)repo:/i.test(q)) return q;
  return `${q} repo:${project}`;
}

export const inProject = (repo, project) =>
  !project || (repo || '').toLowerCase() === project.toLowerCase();

export async function getSettings() {
  const [{ settings }, { token, state }] = await Promise.all([chrome.storage.local.get('settings'), readToken()]);
  return { ...DEFAULT_SETTINGS, ...(settings || {}), token, tokenState: state };
}

// Never writes a token: that only goes through lib/vault.js.
export async function saveSettings(patch) {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...(settings || {}), ...patch } });
  return getSettings();
}

export async function getAll() {
  return chrome.storage.local.get(['settings', 'cache', 'reviews', 'builds', 'changes', 'lastSeenAt']);
}

export async function getCache() {
  const { cache } = await chrome.storage.local.get('cache');
  return cache || null;
}

export async function patchCache(patch) {
  const next = { ...((await getCache()) || {}), ...patch };
  await chrome.storage.local.set({ cache: next });
  return next;
}
