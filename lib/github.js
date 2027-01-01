// Read-only GitHub GraphQL client. Only `query` operations are ever sent.

import { MERGIFY_APP_ID, isMergifyCheck, parseMergify } from './mergify.js';

const ENDPOINT = 'https://api.github.com/graphql';
export const DEFAULT_SEARCH = 'is:pr is:open author:@me archived:false';

// Team names need the `read:org` scope. With a `repo`-only token we fall back to
// asking for just the type, and show "a team" instead of its name.
const TEAM_WITH_NAME = '... on Team { name }';
const TEAM_TYPE_ONLY = '__typename';

// GitHub's native stacks (`gh stack`). Hosts without the feature reject the field, so it is
// dropped after the first such error.
const STACK_FIELDS = 'stackEntry { position stack { id number size baseRefName } }';
let stackFields = STACK_FIELDS;
let stackFieldError = null; // why GraphQL stack fields were dropped, for the dashboard
const isStackError = (e) => /stackEntry|PullRequestStack/i.test(e?.message || '');

const prFragment = (teamFields) => `
fragment PR on PullRequest {
  id number title url isDraft createdAt updatedAt
  additions deletions changedFiles
  mergeable mergeStateStatus reviewDecision
  isInMergeQueue
  mergeQueueEntry { position state }
  baseRefName headRefName
  ${stackFields}
  author { login }
  repository { nameWithOwner defaultBranchRef { name } }
  labels(first: 10) { nodes { name color } }
  comments { totalCount }
  reviewThreads(first: 100) { totalCount nodes { isResolved isOutdated comments { totalCount } } }
  latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { ... on User { login } ${teamFields} } }
  }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

const searchQuery = (teamFields) => `
query($q: String!, $after: String) {
  viewer { login }
  rateLimit { remaining resetAt }
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ...PR }
  }
}
${prFragment(teamFields)}`;

const nodesQuery = (teamFields) => `
query($ids: [ID!]!) {
  nodes(ids: $ids) { ...PR }
}
${prFragment(teamFields)}`;

// Check runs are the heavy part (up to 100 per PR, each with its workflow name), so they are
// fetched separately in small batches. One big search with them inline times out (502/504).
const CHECKS_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id
    commits(last: 1) { nodes { commit { statusCheckRollup {
      state
      contexts(first: 100) { nodes {
        __typename
        ... on CheckRun {
          name status conclusion detailsUrl startedAt completedAt
          checkSuite { workflowRun { workflow { name } } }
        }
        ... on StatusContext { context state targetUrl createdAt }
      } }
    } } } }
  } }
}`;
const CHECKS_BATCH = 3;
const CHECKS_CONCURRENCY = 3;

const isScopeError = (e) => /read:org|required scopes|INSUFFICIENT_SCOPES/i.test(e?.message || '');

const MAX_PAGES = 4;          // up to 200 PRs
const UNKNOWN_RETRIES = 2;    // GitHub computes mergeability lazily
const UNKNOWN_DELAY_MS = 3000;

export class GitHubError extends Error {}

// GitHub's GraphQL API sometimes times out heavy searches (~6 s for ours, with check runs)
// with 502/504. Retrying usually works.
async function gql(token, query, variables, attempt = 0) {
  try {
    return await gqlOnce(token, query, variables);
  } catch (e) {
    if (attempt < 2 && e.transient) {
      await sleep(1500 * (attempt + 1));
      return gql(token, query, variables, attempt + 1);
    }
    throw e;
  }
}

async function gqlOnce(token, query, variables) {
  // Hard guard: this extension is read-only.
  if (/^\s*(mutation|subscription)\b/m.test(query)) {
    throw new GitHubError('Refusing to send a non-query GraphQL operation.');
  }
  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST', // GraphQL reads are POSTs too; the body is always a query.
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github.merge-info-preview+json',
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (e) {
    throw new GitHubError(`Network error: ${e.message}`);
  }
  if (res.status === 401) throw new GitHubError('GitHub rejected the token (401). Check it in Settings.');
  if (res.status === 403) throw new GitHubError('GitHub returned 403. You may be rate-limited, or the token lacks access.');
  if (!res.ok) {
    const err = new GitHubError(`GitHub returned HTTP ${res.status}.`);
    err.transient = [502, 503, 504].includes(res.status);
    throw err;
  }
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new GitHubError('GitHub sent an empty or invalid response.');
    err.transient = true;
    throw err;
  }
  if (body.errors?.length && !body.data) {
    throw new GitHubError(body.errors.map((e) => e.message).join('; '));
  }
  return body; // may contain partial errors alongside data
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Remembered per service-worker lifetime so we don't hit the scope error every refresh.
let teamFields = TEAM_WITH_NAME;

export const DEFAULT_REVIEW_SEARCH = 'is:pr is:open review-requested:@me archived:false';

// retryUnknown: re-fetch PRs whose mergeability is still being computed (skip for review lists).
export async function fetchMyPRs(token, search = DEFAULT_SEARCH, { retryUnknown = true } = {}) {
  try {
    return await fetchWith(token, search, teamFields, retryUnknown);
  } catch (e) {
    if (stackFields && isStackError(e)) {
      stackFields = '';
      stackFieldError = e.message;
      return fetchMyPRs(token, search, { retryUnknown });
    }
    if (teamFields === TEAM_WITH_NAME && isScopeError(e)) {
      teamFields = TEAM_TYPE_ONLY;
      return fetchWith(token, search, teamFields, retryUnknown);
    }
    throw e;
  }
}

// Partial GraphQL errors about scopes are thrown so the caller can retry without team names.
function throwIfScopeError(body) {
  const stackErr = stackFields && body.errors?.find(isStackError);
  if (stackErr) throw new GitHubError(stackErr.message);
  const scopeErr = body.errors?.find(isScopeError);
  if (scopeErr) throw new GitHubError(scopeErr.message);
}

async function fetchWith(token, search, teamFields, retryUnknown) {
  const prs = [];
  const warnings = [];
  let after = null;
  let viewer = null;
  let rateLimit = null;
  let total = 0;

  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await gql(token, searchQuery(teamFields), { q: search, after });
    throwIfScopeError(body);
    if (body.errors) warnings.push(...body.errors.map((e) => e.message));
    const d = body.data;
    viewer = d.viewer.login;
    rateLimit = d.rateLimit;
    total = d.search.issueCount;
    prs.push(...d.search.nodes.filter((n) => n && n.number));
    if (!d.search.pageInfo.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }

  // Re-fetch PRs whose mergeability GitHub has not computed yet.
  for (let i = 0; retryUnknown && i < UNKNOWN_RETRIES; i++) {
    const unknown = prs.filter((p) => p.mergeable === 'UNKNOWN' || p.mergeStateStatus === 'UNKNOWN');
    if (!unknown.length) break;
    await sleep(UNKNOWN_DELAY_MS);
    const body = await gql(token, nodesQuery(teamFields), { ids: unknown.map((p) => p.id) });
    throwIfScopeError(body);
    for (const fresh of body.data?.nodes || []) {
      if (!fresh) continue;
      const idx = prs.findIndex((p) => p.id === fresh.id);
      if (idx >= 0) prs[idx] = fresh;
    }
  }

  // Review lists (retryUnknown off) are flat, so they skip the stack and Mergify lookups.
  let mergifyError = null;
  const [st] = await Promise.all([
    retryUnknown ? loadStacks(token, prs) : { stacks: {}, status: null }, attachChecks(token, prs, warnings),
    retryUnknown ? attachMergify(token, prs).then((e) => { mergifyError = e; }) : null,
  ]);
  // Only worth a message in repos that use Mergify at all.
  if (mergifyError && prs.some(hasMergifyCheck)) warnings.push(`Could not load Mergify status: ${mergifyError}`);
  return { viewer, prs, total, rateLimit, warnings, stacks: st.stacks, stackStatus: st.status };
}

async function attachChecks(token, prs, warnings) {
  const batches = [];
  for (let i = 0; i < prs.length; i += CHECKS_BATCH) batches.push(prs.slice(i, i + CHECKS_BATCH));
  const byId = new Map(prs.map((p) => [p.id, p]));
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      try {
        const body = await gql(token, CHECKS_QUERY, { ids: batch.map((p) => p.id) });
        for (const n of body.data?.nodes || []) {
          const pr = n && byId.get(n.id);
          if (pr) pr.commits = n.commits;
        }
      } catch (e) {
        // Keep the rollup state we already have; only the per-check detail is missing.
        warnings.push(`Could not load checks for ${batch.map((p) => `#${p.number}`).join(', ')}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHECKS_CONCURRENCY, batches.length) }, worker));
}

// ---------- Mergify ----------
// Separate from everything else, so a repo without Mergify, or a failure here, changes nothing.
// Comment texts are only read for Mergify's status and never kept.

const MERGIFY_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id
    comments(last: 30) { nodes { author { login __typename } body } }
    commits(last: 1) { nodes { commit {
      checkSuites(first: 5, filterBy: { appId: ${MERGIFY_APP_ID} }) { nodes {
        checkRuns(first: 10) { nodes { name status conclusion title summary detailsUrl } }
      } }
    } } }
  } }
}`;
const MERGIFY_BATCH = 8;

const hasMergifyCheck = (pr) =>
  (pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || []).some((c) => isMergifyCheck(c?.name));

// Sets `pr.mergify` where Mergify is present. Returns an error message, or null.
async function attachMergify(token, prs) {
  const byId = new Map(prs.map((p) => [p.id, p]));
  const batches = [];
  for (let i = 0; i < prs.length; i += MERGIFY_BATCH) batches.push(prs.slice(i, i + MERGIFY_BATCH));
  const errors = await Promise.all(batches.map(async (batch) => {
    try {
      const body = await gql(token, MERGIFY_QUERY, { ids: batch.map((p) => p.id) });
      for (const n of body.data?.nodes || []) {
        const pr = n && byId.get(n.id);
        if (!pr) continue;
        pr.mergify = parseMergify({
          comments: (n.comments?.nodes || []).filter(Boolean),
          checks: (n.commits?.nodes?.[0]?.commit?.checkSuites?.nodes || []).flatMap((s) => s?.checkRuns?.nodes || []).filter(Boolean),
        });
      }
      return null;
    } catch (e) {
      return e.message;
    }
  }));
  return errors.find(Boolean) || null;
}

// ---------- stacks ----------
// Every stack one of the PRs is in, with all of its entries (merged and closed ones too):
//   { [stackId]: { id, number, repo, size, base, entries: [{ position, number, title, url, state, isDraft, mergedAt, author }] } }
// GraphQL is tried first. Some tokens (fine-grained ones) get no stack data there, so when no PR
// came back with a stack, the REST stacks API is read instead and `stackEntry` is filled in.

const STACK_ENTRIES_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequestStack {
    id number size baseRefName
    entries(first: 100) { nodes { position pullRequest {
      number title url state isDraft mergedAt author { login } repository { nameWithOwner }
    } } }
  } }
}`;

const REST = 'https://api.github.com';
const STACK_PAGES = 6;      // × 100 stacks per repo, newest first
const STACK_REPOS = 4;
const noStacksApi = new Map(); // repo → why, for repos that answered 404; per service-worker lifetime

async function rest(token, path) {
  const res = await fetch(`${REST}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) {
    const err = new GitHubError(`GitHub returned HTTP ${res.status} for ${path}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// status: { ok, via, notes }. `ok` is false when stack membership could not be read at all, so
// the dashboard can say so (and why) instead of quietly showing every PR as a single PR.
async function loadStacks(token, prs) {
  const notes = [];
  if (prs.some((p) => p.stackEntry?.stack)) {
    try {
      return { stacks: await stacksFromGraphQL(token, prs), status: { ok: true, via: 'graphql', notes } };
    } catch (e) {
      // Membership and positions are known; only merged entries are missing.
      notes.push(`Stack entries (merged PRs) could not be loaded: ${e.message}`);
      return { stacks: {}, status: { ok: true, via: 'graphql', notes } };
    }
  }
  notes.push(stackFieldError
    ? `GraphQL rejected the stack fields: ${stackFieldError}`
    : 'GraphQL returned no stack for any PR');
  const { stacks, ok } = await stacksFromRest(token, prs, notes);
  return { stacks, status: { ok, via: ok ? 'rest' : null, notes } };
}

async function stacksFromGraphQL(token, prs) {
  const ids = [...new Set(prs.map((p) => p.stackEntry?.stack?.id).filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 10) {
    const body = await gql(token, STACK_ENTRIES_QUERY, { ids: ids.slice(i, i + 10) });
    for (const st of body.data?.nodes || []) {
      if (!st?.id) continue;
      const entries = (st.entries?.nodes || []).filter((e) => e?.pullRequest).map((e) => ({
        position: e.position, number: e.pullRequest.number, title: e.pullRequest.title, url: e.pullRequest.url,
        state: e.pullRequest.state, isDraft: e.pullRequest.isDraft, mergedAt: e.pullRequest.mergedAt,
        author: e.pullRequest.author?.login || null,
      }));
      const repo = st.entries?.nodes?.find((e) => e?.pullRequest)?.pullRequest.repository.nameWithOwner || null;
      out[st.id] = { id: st.id, number: st.number, repo, size: st.size, base: st.baseRefName, entries };
    }
  }
  return out;
}

async function stacksFromRest(token, prs, notes) {
  const out = {};
  let ok = true;
  const repos = [...new Set(prs.map((p) => p.repository.nameWithOwner))].slice(0, STACK_REPOS);
  await Promise.all(repos.map(async (repo) => {
    if (noStacksApi.has(repo)) { ok = false; notes.push(noStacksApi.get(repo)); return; }
    const mine = new Map(prs.filter((p) => p.repository.nameWithOwner === repo).map((p) => [p.number, p]));
    try {
      const wanted = new Set();
      let scanned = 0;
      for (let page = 1; page <= STACK_PAGES; page++) {
        const list = await rest(token, `/repos/${repo}/stacks?per_page=100&page=${page}`);
        scanned += list.length;
        for (const st of list) if ((st.pull_requests || []).some((x) => mine.has(x.number))) wanted.add(st.number);
        if (list.length < 100) break;
      }
      notes.push(`REST ${repo}: ${scanned} stacks read, ${wanted.size} contain your PRs`);
      for (const n of wanted) {
        const st = await rest(token, `/repos/${repo}/stacks/${n}`); // the list has no titles
        const entries = (st.pull_requests || []).map((x, i) => ({
          position: i + 1, number: x.number, title: x.title || `#${x.number}`,
          url: x.html_url || `https://github.com/${repo}/pull/${x.number}`,
          state: x.merged_at ? 'MERGED' : String(x.state || '').toUpperCase(), isDraft: !!x.draft,
          mergedAt: x.merged_at || null, author: x.user?.login || null,
        }));
        out[st.node_id] = { id: st.node_id, number: st.number, repo, size: entries.length, base: st.base?.ref || null, entries };
        for (const e of entries) {
          const pr = mine.get(e.number);
          if (pr) pr.stackEntry = { position: e.position, stack: { id: st.node_id, number: st.number, size: entries.length, baseRefName: st.base?.ref || null } };
        }
      }
    } catch (e) {
      ok = false;
      const note = `REST ${repo}: ${e.message}`;
      notes.push(note);
      if (e.status === 404) noStacksApi.set(repo, note);
    }
  }));
  return { stacks: out, ok };
}
