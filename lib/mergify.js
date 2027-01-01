// Mergify (https://mergify.com) status of a PR, when a repo uses it. Pure parsing, no requests.
// Sources, both written by Mergify itself:
//   - its check runs: "Mergify Merge Queue" and "Mergify Merge Protections"
//   - its bot comments: the merge queue comment embeds a JSON status ("Mergify Payload")
// Neither format is a documented API, so everything is optional: whatever can't be read is left
// out, and a PR without Mergify gets null.

export const MERGIFY_APP_ID = 10562; // the GitHub App on github.com
export const isMergifyCheck = (name) => /^Mergify (Merge Queue|Merge Protections)$/i.test(name || '');

const isBot = (c) => c?.author?.__typename === 'Bot' && /^mergify(\[bot\])?$/i.test(c.author.login || '');

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function queueComment(body) {
  const payload = json(body.match(/-\*- Mergify Payload -\*-\s*([\s\S]*?)\s*-\*- Mergify Payload End -\*-/)?.[1]);
  if (!payload || typeof payload.state !== 'string') return null;
  const report = json(body.match(/<!-- mergify:report (\{[\s\S]*?\}) -->/)?.[1]);
  return { ...payload, title: typeof report?.title === 'string' ? report.title : '' };
}

// ---------- unmet conditions ----------

// "- [ ] …" lists, nested by indentation → [{ met, text, kids }]
function conditionTree(markdown) {
  const root = { kids: [] };
  const open = [{ indent: -1, node: root }];
  for (const line of String(markdown || '').split('\n')) {
    const m = line.match(/^(\s*)- \[([ xX])\] (.+)$/);
    if (!m) { if (line.trim()) open.length = 1; continue; }
    const node = { met: m[2] !== ' ', text: m[3], kids: [] };
    while (open[open.length - 1].indent >= m[1].length) open.pop();
    open[open.length - 1].node.kids.push(node);
    open.push({ indent: m[1].length, node });
  }
  return root.kids;
}

// One condition in plain words. '' = Mergify's own bookkeeping, not worth showing.
function describe(text) {
  const c = text.match(/`([^`]+)`/)?.[1] || '';
  let m;
  if (!c || /@mergify\//i.test(c) || /^-?(closed|merged|mergify-configuration-changed|files|created-at)\b/.test(c)) return '';
  if ((m = c.match(/^depends-on\s*=\s*.*#(\d+)$/))) return `#${m[1]}`;
  if (/^(github-review-decision\s*=\s*APPROVED|#approved-reviews-by\s*>=?\s*[01])$/i.test(c)) return 'approval';
  if ((m = c.match(/^#approved-reviews-by\s*>=\s*(\d+)$/))) return `${m[1]} approvals`;
  if ((m = c.match(/^approved-reviews-by\s*=\s*@?(.+)$/))) return `approval from ${m[1].split('/').pop()}`;
  if ((m = c.match(/^check-(?:success|neutral|skipped)(?:-or-neutral)?\s*=\s*(?:@[^/]+\/)?(.+)$/))) return `check ${m[1]}`;
  if (/^#(review-threads|changes-requested).*=\s*0$/.test(c)) return c.includes('threads') ? 'review threads resolved' : 'no changes requested';
  if (c === '-draft') return 'marking ready for review';
  if (c === '-conflict') return 'no conflicts';
  if ((m = c.match(/^base\s*=\s*(.+)$/))) return `base branch ${m[1]}`;
  if ((m = c.match(/^label\s*=\s*(.+)$/))) return `label ${m[1]}`;
  return c;
}

function unmet(nodes, out) {
  for (const n of nodes) {
    if (n.met) continue;
    const held = n.text.match(/`label\s*!=\s*([^`]+)`/);
    if (held) { out.heldBy.add(held[1].trim()); continue; }
    if (!n.kids.length) { const d = describe(n.text); if (d) out.waiting.add(d); continue; }
    if (/^any of/i.test(n.text) && n.kids.length > 1) {
      const options = n.kids.filter((k) => !k.kids.length).map((k) => describe(k.text)).filter(Boolean);
      if (options.length) out.waiting.add([...new Set(options)].join(' or '));
    } else unmet(n.kids, out);
  }
}

// ---------- status ----------

const REASONS = {
  CHECKS_FAILED: 'checks failed in the queue',
  CHECKS_TIMEOUT: 'checks timed out in the queue',
  CONFLICT_WITH_BASE_BRANCH: 'conflicts with the base branch',
  CONFLICT_WITH_PULL_AHEAD: 'conflicts with a PR ahead of it',
  PULL_REQUEST_UPDATED: 'new commits were pushed',
  PR_MANUALLY_DEQUEUED: 'removed by hand',
};
const safeUrl = (u) => (/^https:\/\/(dashboard\.mergify\.com|github\.com)\//.test(u || '') ? u : null);
const clean = (s) => String(s || '').replace(/[`*]/g, '').slice(0, 160);

/**
 * @param node { comments: {nodes}, checks: [{ name, status, conclusion, title, summary, detailsUrl }] }
 * @returns null when Mergify is not on this PR, else
 *   { state: 'queued'|'dequeued'|'held'|'waiting'|'idle', step, since, batch, eta, reason, failedChecks, heldBy, after, waiting, url }
 */
export function parseMergify({ comments = [], checks = [] }) {
  const mine = comments.filter(isBot);
  const queueCheck = checks.find((c) => /^Mergify Merge Queue$/i.test(c.name));
  const protections = checks.find((c) => /^Mergify Merge Protections$/i.test(c.name));
  if (!mine.length && !queueCheck && !protections) return null;

  const last = mine.map((c) => queueComment(c.body || '')).filter(Boolean).pop() || null; // oldest first
  const out = { waiting: new Set(), heldBy: new Set() };
  unmet(conditionTree(protections?.summary || mine.filter((c) => /^# Merge Protections/.test(c.body || '')).pop()?.body), out);
  unmet(conditionTree(queueCheck?.summary), out);

  // The check belongs to the newest commit, so when there is one it decides what is current.
  const checkQueued = /^in (the )?merge queue/i.test(queueCheck?.title || '');
  const commentQueued = last && !['dequeued', 'merged'].includes(last.state);
  const queued = checkQueued || (commentQueued && queueCheck?.status !== 'COMPLETED');

  const res = {
    state: 'idle', step: '', since: null, batch: null, eta: null, reason: '', failedChecks: [],
    heldBy: [...out.heldBy],
    after: [...out.waiting].filter((w) => /^#\d+$/.test(w)),      // PRs that have to merge first
    waiting: [...out.waiting].filter((w) => !/^#\d+$/.test(w))
      .sort((a, b) => /^base branch/.test(a) - /^base branch/.test(b)), // the base changes by itself in a stack
    url: safeUrl(queueCheck?.detailsUrl) || safeUrl(protections?.detailsUrl) || null,
  };
  if (queued) {
    const live = commentQueued ? last : null;
    const b = live?.batch;
    return {
      ...res, state: 'queued', heldBy: [], after: [], waiting: [],
      step: clean(live?.title || queueCheck?.title?.replace(/^in (the )?merge queue\s*[—–-]*\s*/i, '')),
      since: live?.queued_at || null, eta: live?.estimated_time_of_merge || null,
      batch: b && Number.isFinite(b.size) ? { size: b.size, target: Number(b.target || b.max) || null, proceedsAt: b.proceeds_at || null } : null,
    };
  }
  if (last?.state === 'dequeued') {
    const r = last.dequeue_reason || {};
    const failed = Array.isArray(r.checks) ? r.checks.map(String) : [];
    return {
      ...res, state: 'dequeued', since: last.left_at || null, failedChecks: failed,
      reason: failed.length ? REASONS.CHECKS_FAILED : REASONS[r.code] || clean(r.message || r.label).toLowerCase(),
    };
  }
  if (res.heldBy.length) return { ...res, state: 'held' };
  if (res.waiting.length || res.after.length) return { ...res, state: 'waiting' };
  return res;
}
