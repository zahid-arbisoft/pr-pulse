// Pure analysis: turns raw GraphQL PR nodes into verdicts, stages, reasons and stacks.

import { isMergifyCheck } from './mergify.js';

// Pipeline order — the first blocking stage is "where the PR is stuck".
export const STAGES = {
  draft:     { order: 0, label: 'Draft' },
  stack:     { order: 1, label: 'Waiting on parent' },
  conflicts: { order: 2, label: 'Conflicts' },
  behind:    { order: 3, label: 'Behind base' },
  ci:        { order: 4, label: 'CI failing' },
  pending:   { order: 5, label: 'CI running' },
  review:    { order: 6, label: 'Needs review' },
  changes:   { order: 7, label: 'Changes requested' },
  threads:   { order: 8, label: 'Open threads' },
  blocked:   { order: 9, label: 'Blocked' },
  computing: { order: 10, label: 'Computing' },
  queue:     { order: 11, label: 'In merge queue' },
  ready:     { order: 12, label: 'Ready to merge' },
};

// Who moves the PR forward from its current stage.
const OWNER = {
  ready: 'ready', queue: 'ready',
  draft: 'you', conflicts: 'you', behind: 'you', ci: 'you', changes: 'you', threads: 'you',
  review: 'others', stack: 'others', pending: 'others', computing: 'others', blocked: 'others',
};

// Quick filters, and the counts shown next to them.
export const FLAGS = {
  ready:     { label: 'Ready to merge', tone: 'good', test: (p) => p.verdict === 'mergeable' },
  you:       { label: 'Needs your action', tone: 'bad', test: (p) => p.owner === 'you' },
  ci:        { label: 'CI failing', tone: 'bad', test: (p) => p.ci === 'failing' },
  conflicts: { label: 'Merge conflicts', tone: 'bad', test: (p) => p.hasConflicts },
  changes:   { label: 'Changes requested', tone: 'bad', test: (p) => p.changesRequested },
  comments:  { label: 'Open comments', tone: 'warn', test: (p) => p.comments.open > 0 },
  review:    { label: 'Needs review', tone: 'warn', test: (p) => p.review === 'required' },
  // Only shown when a PR has Mergify.
  queued:    { label: 'In merge queue', tone: 'good', mergify: true, test: (p) => p.mergify?.state === 'queued' },
  dequeued:  { label: 'Left merge queue', tone: 'warn', mergify: true, test: (p) => p.mergify?.state === 'dequeued' },
};

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'CANCELLED']);
const PENDING_STATE = new Set(['PENDING', 'EXPECTED']);

export function sizeLabel(lines) {
  if (lines < 50) return 'XS';
  if (lines < 200) return 'S';
  if (lines < 500) return 'M';
  if (lines < 1000) return 'L';
  return 'XL';
}

// Keep only the most recent run per workflow + check name (re-runs show up as
// duplicates; different workflows can share a job name, so the workflow is part of the key).
function summarizeChecks(pr) {
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  // Mergify's own checks stay "in progress" while it waits for something else. They say nothing
  // about CI, and have their own status (pr.mergify).
  const every = rollup?.contexts?.nodes || [];
  const nodes = every.filter((c) => !isMergifyCheck(c.name));
  const onlyMergify = every.length > 0 && !nodes.length;
  const latest = new Map();
  for (const c of nodes) {
    const isRun = c.__typename === 'CheckRun';
    const workflow = isRun ? c.checkSuite?.workflowRun?.workflow?.name : null;
    const name = isRun ? (workflow ? `${workflow} / ${c.name}` : c.name) : c.context;
    const when = (isRun ? c.startedAt || c.completedAt : c.createdAt) || '';
    let state;
    if (isRun) {
      if (c.status !== 'COMPLETED') state = 'pending';
      else if (FAILED.has(c.conclusion)) state = c.conclusion === 'CANCELLED' ? 'cancelled' : 'failed';
      else state = 'ok';
    } else {
      state = PENDING_STATE.has(c.state) ? 'pending' : FAILED.has(c.state) ? 'failed' : 'ok';
    }
    const entry = { name, state, url: isRun ? c.detailsUrl : c.targetUrl, when };
    const prev = latest.get(name);
    if (!prev || when >= prev.when) latest.set(name, entry);
  }
  const all = [...latest.values()];
  return {
    rollup: onlyMergify ? null : rollup?.state || null,
    total: all.length,
    failed: all.filter((c) => c.state === 'failed'),
    cancelled: all.filter((c) => c.state === 'cancelled'),
    pending: all.filter((c) => c.state === 'pending'),
    passed: all.filter((c) => c.state === 'ok').length,
  };
}

const toLinks = (checks) => checks.map((c) => ({ label: c.name, url: c.url }));

function analyzePR(pr, parent, now) {
  const reasons = []; // { stage, severity: 'block'|'warn'|'info', text, links? }
  const checks = summarizeChecks(pr);
  const repo = pr.repository.nameWithOwner;
  const defaultBranch = pr.repository.defaultBranchRef?.name;
  const unresolved = (pr.reviewThreads?.nodes || []).filter((t) => !t.isResolved);
  const reviews = pr.latestOpinionatedReviews?.nodes || [];
  const changesBy = reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author?.login).filter(Boolean);
  const approvedBy = reviews.filter((r) => r.state === 'APPROVED').map((r) => r.author?.login).filter(Boolean);
  const requested = (pr.reviewRequests?.nodes || [])
    .map((n) => n.requestedReviewer?.login || n.requestedReviewer?.name ||
      (n.requestedReviewer?.__typename === 'Team' ? 'a team' : null))
    .filter(Boolean);
  const mss = pr.mergeStateStatus;

  if (pr.isDraft) reasons.push({ stage: 'draft', severity: 'block', text: 'Still a draft. Mark it ready for review.' });

  if (parent) {
    reasons.push({
      stage: 'stack', severity: 'block',
      text: `Stacked on #${parent.number} (${parent.headRefName}). That PR has to merge first.`,
      parentNumber: parent.number,
    });
  } else if (defaultBranch && pr.baseRefName !== defaultBranch) {
    reasons.push({
      stage: 'stack', severity: 'warn',
      text: `Targets ${pr.baseRefName}, not ${defaultBranch}, and no open PR of yours owns that branch. Retarget it, or check the parent PR.`,
    });
  }

  if (pr.mergeable === 'CONFLICTING' || mss === 'DIRTY') {
    reasons.push({ stage: 'conflicts', severity: 'block', text: `Merge conflicts with ${pr.baseRefName}. Rebase or merge the base branch.` });
  }
  if (mss === 'BEHIND') {
    reasons.push({ stage: 'behind', severity: 'block', text: `Branch is behind ${pr.baseRefName}, and branch protection requires it to be up to date.` });
  }

  if (checks.failed.length) {
    reasons.push({
      stage: 'ci', severity: mss === 'UNSTABLE' ? 'warn' : 'block',
      text: `${checks.failed.length} check${checks.failed.length > 1 ? 's' : ''} failing` +
        (mss === 'UNSTABLE' ? ' (not required)' : ''),
      links: toLinks(checks.failed),
    });
  }
  if (checks.cancelled.length) {
    reasons.push({
      stage: 'ci', severity: 'warn', kind: 'cancelled',
      text: `${checks.cancelled.length} check${checks.cancelled.length > 1 ? 's' : ''} cancelled`,
      links: toLinks(checks.cancelled),
    });
  }
  if (checks.pending.length) {
    reasons.push({
      stage: 'pending', severity: 'info', kind: 'running',
      text: `${checks.pending.length} check${checks.pending.length > 1 ? 's' : ''} still running`,
      links: toLinks(checks.pending),
    });
  }

  const changesRequested = changesBy.length > 0 || pr.reviewDecision === 'CHANGES_REQUESTED';
  if (changesRequested) {
    reasons.push({
      stage: 'changes', severity: 'block',
      text: changesBy.length ? `Changes requested by ${changesBy.join(', ')}.` : 'Changes requested.',
    });
  } else if (pr.reviewDecision === 'REVIEW_REQUIRED') {
    reasons.push({
      stage: 'review', severity: 'block',
      text: requested.length
        ? `Needs approval. Waiting on ${requested.join(', ')}.`
        : 'Needs approval, and no reviewer is requested.',
    });
  }

  if (unresolved.length) {
    reasons.push({
      stage: 'threads', severity: mss === 'BLOCKED' ? 'block' : 'warn',
      text: `${unresolved.length} unresolved review thread${unresolved.length > 1 ? 's' : ''}.`,
    });
  }

  const hardBlocks = reasons.filter((r) => r.severity === 'block');
  const mergifyQueued = pr.mergify?.state === 'queued';
  if (mss === 'BLOCKED' && !hardBlocks.length && !pr.isDraft && !mergifyQueued) {
    reasons.push({
      stage: 'blocked', severity: 'block',
      text: 'GitHub reports this as blocked by branch protection, for a reason the API does not expose (e.g. a code-owner review, a required check that never ran, or signed commits).',
    });
  }
  if (pr.mergeable === 'UNKNOWN' || mss === 'UNKNOWN') {
    reasons.push({ stage: 'computing', severity: 'info', text: 'GitHub is still computing mergeability. Refresh in a moment.' });
  }
  if (pr.isInMergeQueue) {
    const pos = pr.mergeQueueEntry?.position;
    reasons.push({ stage: 'queue', severity: 'info', text: `In the merge queue${pos != null ? `, position ${pos + 1}` : ''}.` });
  }

  // Verdict
  const blocking = reasons.filter((r) => r.severity === 'block').sort((a, b) => STAGES[a.stage].order - STAGES[b.stage].order);
  let stage;
  if (blocking.length) stage = blocking[0].stage;
  else if (pr.isInMergeQueue || mergifyQueued) stage = 'queue';
  else if (pr.mergeable === 'UNKNOWN' || mss === 'UNKNOWN') stage = 'computing';
  else if (checks.pending.length) stage = 'pending';
  else stage = 'ready';

  // What blocks this PR apart from its parent, so a stacked PR's own problems are not hidden.
  const ownStage = blocking.find((r) => r.stage !== 'stack')?.stage || null;

  let verdict;
  if (stage === 'ready' || stage === 'queue') verdict = 'mergeable';
  else if (stage === 'pending' || stage === 'computing') verdict = 'pending';
  else if (stage === 'draft') verdict = 'draft';
  else verdict = 'blocked';

  // Plain yes/no facts for the status columns, independent of which one blocks first.
  const rollupState = checks.rollup;
  let ci = 'none';
  if (checks.failed.length || (!checks.total && (rollupState === 'FAILURE' || rollupState === 'ERROR'))) ci = 'failing';
  else if (checks.pending.length || (!checks.total && (rollupState === 'PENDING' || rollupState === 'EXPECTED'))) ci = 'running';
  else if (checks.cancelled.length) ci = 'cancelled';
  else if (checks.total || rollupState === 'SUCCESS') ci = 'passing';

  const hasConflicts = pr.mergeable === 'CONFLICTING' || mss === 'DIRTY';
  const mergeState = hasConflicts ? 'conflicts'
    : mss === 'BEHIND' ? 'behind'
    : pr.mergeable === 'UNKNOWN' ? 'unknown' : 'clean';

  let review = 'none';
  if (changesRequested) review = 'changes';
  else if (pr.reviewDecision === 'APPROVED' || (!pr.reviewDecision && approvedBy.length)) review = 'approved';
  else if (pr.isDraft) review = 'draft';
  else if (pr.reviewDecision === 'REVIEW_REQUIRED') review = 'required';

  const threads = pr.reviewThreads?.nodes || [];
  const conversation = pr.comments?.totalCount || 0;
  const comments = {
    total: conversation + threads.reduce((n, t) => n + (t.comments?.totalCount || 1), 0),
    conversation,
    threads: pr.reviewThreads?.totalCount ?? threads.length,
    open: unresolved.length,
    resolved: threads.length - unresolved.length,
    outdated: unresolved.filter((t) => t.isOutdated).length,
  };

  const lines = pr.additions + pr.deletions;
  const ageDays = Math.floor((now - new Date(pr.createdAt).getTime()) / 86400000);
  const idleDays = Math.floor((now - new Date(pr.updatedAt).getTime()) / 86400000);

  return {
    id: pr.id, number: pr.number, title: pr.title, url: pr.url, repo, author: pr.author?.login || null,
    base: pr.baseRefName, head: pr.headRefName, defaultBranch,
    isDraft: pr.isDraft,
    additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles,
    lines, size: sizeLabel(lines),
    ageDays, idleDays, createdAt: pr.createdAt, updatedAt: pr.updatedAt,
    mergeable: pr.mergeable, mergeStateStatus: mss, reviewDecision: pr.reviewDecision,
    labels: pr.labels?.nodes || [],
    mergify: pr.mergify || null,
    checks, approvedBy, changesBy, requested, unresolvedThreads: unresolved.length,
    ci, ciOptional: ci === 'failing' && mss === 'UNSTABLE',
    hasConflicts, mergeState, changesRequested, review, comments,
    // GitHub's own stack (gh stack): which one, and where in it (1 = closest to the base).
    stack: pr.stackEntry?.stack ? {
      id: pr.stackEntry.stack.id, number: pr.stackEntry.stack.number, size: pr.stackEntry.stack.size,
      base: pr.stackEntry.stack.baseRefName, position: pr.stackEntry.position,
      url: `https://github.com/${repo}/stack/${pr.stackEntry.stack.number}`,
    } : null,
    owner: OWNER[ownStage || stage] || 'others', ownStage,
    reasons: reasons.sort((a, b) => STAGES[a.stage].order - STAGES[b.stage].order),
    stage, stageLabel: STAGES[stage].label, verdict,
    parentId: parent?.id || null,
    childIds: [],
  };
}

// Problem counts for a set of PRs (a stack, a chain).
function health(prs) {
  return {
    total: prs.length,
    ready: prs.filter((p) => p.verdict === 'mergeable').length,
    ci: prs.filter((p) => p.ci === 'failing').length,
    conflicts: prs.filter((p) => p.hasConflicts).length,
    changes: prs.filter((p) => p.changesRequested).length,
    openThreads: prs.reduce((n, p) => n + p.comments.open, 0),
    review: prs.filter((p) => p.review === 'required').length,
  };
}

// inferStacks: GitHub's stack data could not be read, so a straight run of dependent PRs is
// shown as one stack (guessed from branches) instead of as that many single PRs.
export function analyze(rawPRs, now = Date.now(), stackInfo = {}, { inferStacks = false } = {}) {
  // Index by repo + head branch to find stack parents (PR whose head == my base).
  const byHead = new Map();
  for (const pr of rawPRs) byHead.set(`${pr.repository.nameWithOwner}::${pr.headRefName}`, pr);

  const prs = rawPRs.map((pr) => {
    const parent = byHead.get(`${pr.repository.nameWithOwner}::${pr.baseRefName}`);
    return analyzePR(pr, parent && parent.id !== pr.id ? parent : null, now);
  });
  const byId = new Map(prs.map((p) => [p.id, p]));
  for (const p of prs) if (p.parentId) byId.get(p.parentId)?.childIds.push(p.id);

  // Chains: dependency trees rooted at a PR with no parent that has children or is in a stack.
  // Each chain is cut into segments: the PRs of one GitHub stack are a "stack" segment, and a PR
  // outside any stack is a "pr" segment of its own. Segments depend on each other the way their
  // PRs do (Stack 2 → Stack 1, PR → Stack 2, PR → PR, …).
  const chains = [];
  const inStack = new Set();
  let stackNo = 0;
  for (const root of prs.filter((p) => !p.parentId && (p.childIds.length || p.stack))) {
    const segments = [];
    const all = []; // merge order: a PR always comes after the PR it depends on
    const start = (first, parentSeg) => {
      const seg = {
        id: first.id, key: first.stack?.id || null, stack: first.stack, prs: [],
        parentId: parentSeg?.id || null, childIds: [],
        // Only forks indent, so a long straight chain stays flush left.
        indent: parentSeg ? parentSeg.indent + (parentSeg.forks ? 1 : 0) : 0,
      };
      segments.push(seg);
      parentSeg?.childIds.push(seg.id);
      const next = []; // PRs based on this segment that belong to another stack, or to none
      for (let cur = first; cur;) {
        seg.prs.push(cur);
        all.push(cur);
        inStack.add(cur.id);
        cur.segId = seg.id;
        const kids = cur.childIds.map((id) => byId.get(id)).sort((a, b) => a.number - b.number);
        const same = seg.key ? kids.find((k) => k.stack?.id === seg.key)
          : inferStacks && kids.length === 1 && !kids[0].stack ? kids[0] : null;
        next.push(...kids.filter((k) => k !== same));
        cur = same;
      }
      seg.forks = next.length > 1;
      for (const k of next) start(k, seg);
    };
    start(root, null);
    for (const seg of segments) {
      seg.inferred = !seg.key && seg.prs.length > 1;
      seg.kind = seg.key || seg.inferred ? 'stack' : 'pr';
      // Every position of the stack, in order: an open PR of ours, or a merged / closed / foreign one.
      const mine = new Map(seg.prs.map((p) => [p.number, p]));
      const known = stackInfo?.[seg.key]?.entries;
      seg.entries = known?.length
        ? known.map((e) => (mine.has(e.number) ? { pr: mine.get(e.number) } : { other: e }))
        : seg.prs.map((p) => ({ pr: p }));
      for (const p of seg.prs) if (!known?.some((e) => e.number === p.number)) seg.entries.push({ pr: p });
      seg.entries = [...new Set(seg.entries.map((e) => e.pr || e.other))].map((x) => (x.id ? { pr: x } : { other: x }));
      seg.merged = seg.entries.filter((e) => e.other?.state === 'MERGED').length;
      seg.no = seg.kind === 'stack' ? ++stackNo : null;
      seg.name = seg.kind === 'stack' ? `Stack ${seg.no}` : `PR #${seg.prs[0].number}`;
      seg.health = health(seg.prs);
      seg.additions = seg.prs.reduce((n, p) => n + p.additions, 0);
      seg.deletions = seg.prs.reduce((n, p) => n + p.deletions, 0);
    }
    chains.push({
      id: root.id, repo: root.repo, base: root.base, segments, prs: all,
      additions: all.reduce((n, p) => n + p.additions, 0),
      deletions: all.reduce((n, p) => n + p.deletions, 0),
      // The bottleneck is the first PR in merge order that is not mergeable on its own merits.
      bottleneck: all.find((p) => p.verdict !== 'mergeable' && (p.ownStage || p.stage !== 'stack')) || null,
      health: health(all),
    });
  }
  for (const p of prs) p.inStack = inStack.has(p.id);
  const standalone = prs.filter((p) => !p.inStack);

  const stats = {
    open: prs.length,
    mergeable: prs.filter((p) => p.verdict === 'mergeable').length,
    blocked: prs.filter((p) => p.verdict === 'blocked').length,
    pending: prs.filter((p) => p.verdict === 'pending').length,
    drafts: prs.filter((p) => p.verdict === 'draft').length,
    stacks: stackNo,
    mergify: prs.some((p) => p.mergify),
    chains: chains.length,
    stacked: inStack.size,
    standalone: standalone.length,
    openThreads: prs.reduce((n, p) => n + p.comments.open, 0),
    flags: Object.fromEntries(Object.entries(FLAGS).map(([k, f]) => [k, prs.filter(f.test).length])),
    additions: prs.reduce((s, p) => s + p.additions, 0),
    deletions: prs.reduce((s, p) => s + p.deletions, 0),
    awaitingReview: prs.filter((p) => p.reasons.some((r) => r.stage === 'review')).length,
    ciFailing: prs.filter((p) => p.reasons.some((r) => r.stage === 'ci' && r.severity === 'block')).length,
    byStage: Object.fromEntries(Object.keys(STAGES).map((k) => [k, prs.filter((p) => p.stage === k).length])),
  };

  return { prs, chains, standalone, stats };
}
