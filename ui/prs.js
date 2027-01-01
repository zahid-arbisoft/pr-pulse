// Left column: the dependency map (stacks and the PRs that depend on them), then standalone PRs.
// Every PR is one row with the same status columns: CI, conflicts, review, comments.
import { STAGES } from '../lib/analyze.js';
import { esc, fmt, age, ago, link, lines } from './util.js';

const ICON = { block: '✕', warn: '!', info: '•' };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- status cells ----------
// Each returns { tone: 'good'|'bad'|'warn'|'none', text, sub?, title }.

function ciCell(pr) {
  const c = pr.checks;
  const of = c.total ? `${c.passed}/${c.total} checks passed` : 'No checks reported';
  if (pr.ci === 'failing') {
    const n = c.failed.length;
    return {
      tone: 'bad', text: n ? `✕ ${n} failing` : '✕ Failing',
      sub: pr.ciOptional ? 'not required' : '',
      title: `${of}. Failing: ${c.failed.map((x) => x.name).join(', ') || 'see checks'}`,
    };
  }
  if (pr.ci === 'running') return { tone: 'warn', text: `● ${c.pending.length || ''} running`.replace('  ', ' '), title: of };
  if (pr.ci === 'cancelled') return { tone: 'warn', text: `! ${c.cancelled.length} cancelled`, title: of };
  if (pr.ci === 'passing') return { tone: 'good', text: '✓ Passing', title: of };
  return { tone: 'none', text: '— No checks', title: of };
}

function mergeCell(pr) {
  if (pr.mergeState === 'conflicts') return { tone: 'bad', text: '✕ Conflicts', title: `Merge conflicts with ${pr.base}` };
  if (pr.mergeState === 'behind') return { tone: 'warn', text: '! Behind base', title: `Behind ${pr.base}; needs an update` };
  if (pr.mergeState === 'unknown') return { tone: 'none', text: '… Checking', title: 'GitHub is still computing this' };
  return { tone: 'good', text: '✓ No conflicts', title: `Merges cleanly into ${pr.base}` };
}

function reviewCell(pr) {
  if (pr.review === 'changes') {
    return { tone: 'bad', text: '✕ Changes requested', sub: pr.changesBy.join(', '), title: `Changes requested${pr.changesBy.length ? ` by ${pr.changesBy.join(', ')}` : ''}` };
  }
  if (pr.review === 'approved') {
    return { tone: 'good', text: '✓ Approved', sub: pr.approvedBy.join(', '), title: `Approved${pr.approvedBy.length ? ` by ${pr.approvedBy.join(', ')}` : ''}` };
  }
  if (pr.review === 'draft') return { tone: 'none', text: '— Draft', title: 'Draft: not ready for review' };
  if (pr.review === 'required') {
    return {
      tone: 'warn', text: '● Needs review', sub: pr.requested.join(', ') || 'no reviewer',
      title: pr.requested.length ? `Waiting on ${pr.requested.join(', ')}` : 'No reviewer is requested',
    };
  }
  return { tone: 'none', text: '— No review', title: 'No review yet, and none required' };
}

function commentsCell(pr) {
  const c = pr.comments;
  const title = `${plural(c.total, 'comment')} in total: ${plural(c.threads, 'review thread')} ` +
    `(${c.open} open, ${c.resolved} resolved) and ${plural(c.conversation, 'conversation comment')}`;
  const sub = c.threads ? `${c.resolved} resolved · ${c.total} total` : `${c.total} total`;
  if (c.open) return { tone: 'warn', text: `💬 ${c.open} open`, sub, title };
  if (c.threads) return { tone: 'good', text: '✓ All resolved', sub, title };
  return { tone: 'none', text: c.total ? `💬 ${c.total}` : '— None', sub: c.total ? 'no threads' : '', title };
}

const cell = (name, c) => `
  <span class="cell t-${c.tone}" title="${esc(c.title || '')}" data-col="${name}">
    <span class="cell-main">${esc(c.text)}</span>${c.sub ? `<span class="cell-sub">${esc(c.sub)}</span>` : ''}
  </span>`;

// ---------- Mergify and labels ----------

const clock = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const some = (list, n = 2) => list.slice(0, n).join(', ') + (list.length > n ? ` +${list.length - n} more` : '');

// { tone, text, full } for a PR's Mergify status.
function mergifyStatus(m) {
  const after = m.after.length ? `after ${m.after.length > 2 ? `${m.after.length} other PRs` : m.after.join(', ')}` : '';
  // In a stack the base branch changes by itself once the PRs below are merged.
  const todo = m.after.length ? m.waiting.filter((w) => !w.startsWith('base branch')) : m.waiting;
  const needs = [todo.length ? `needs ${some(todo)}` : '', after].filter(Boolean).join(' · ');
  if (m.state === 'queued') {
    const batch = m.batch?.target ? ` (${m.batch.size} of ${m.batch.target})` : '';
    const when = m.eta ? `merge expected around ${clock(m.eta)}`
      : m.batch?.proceedsAt && new Date(m.batch.proceedsAt) > Date.now() ? `continues by ${clock(m.batch.proceedsAt)}` : '';
    return { tone: 'good', text: ['in merge queue', m.step && m.step.toLowerCase() + (/\d/.test(m.step) ? '' : batch), when].filter(Boolean).join(' · ') };
  }
  if (m.state === 'dequeued') {
    const broken = m.failedChecks.length || /conflict|failed|timed out/.test(m.reason);
    return { tone: broken ? 'bad' : 'warn', text: [`left the merge queue${m.since ? ` ${ago(m.since)}` : ''}`, needs && /conditions/.test(m.reason) ? '' : m.reason, needs].filter(Boolean).join(' · ') };
  }
  if (m.state === 'held') return { tone: 'none', text: [`not queueing (label ${m.heldBy.join(', ')})`, needs].filter(Boolean).join(' · ') };
  if (m.state === 'waiting') return { tone: 'warn', text: `not queued yet · ${needs}` };
  return { tone: 'none', text: 'not in the merge queue' };
}

const labelChip = (l) => `<span class="label-chip"><i style="background:#${/^[0-9a-f]{6}$/i.test(l.color) ? l.color : '888888'}"></i>${esc(l.name)}</span>`;

function tagsLine(pr) {
  const m = pr.mergify && mergifyStatus(pr.mergify);
  if (!m && !pr.labels.length) return '';
  return `<span class="row-tags">${m ? `<span class="mq t-${m.tone}" title="Mergify: ${esc(m.text)}"><b>Mergify</b> ${esc(m.text)}</span>` : ''}${pr.labels.map(labelChip).join('')}</span>`;
}

function mergifyDetails(pr) {
  const m = pr.mergify;
  if (!m) return '';
  const list = (title, items) => (items.length ? `<div>${title}: ${items.map((x) => `<code>${esc(x)}</code>`).join(', ')}</div>` : '');
  return `
      <div class="mq-details">
        <div><b>Mergify</b> ${esc(mergifyStatus(m).text)}${m.url ? ` ${link(m.url, 'Mergify dashboard ↗')}` : ''}</div>
        ${list('Checks that failed in the queue', m.failedChecks)}
        ${list('Kept out by label', m.heldBy)}
        ${list('Still needed', m.waiting)}
        ${list('Has to merge first', m.after)}
      </div>`;
}

const COLS = `
  <div class="cols" aria-hidden="true">
    <span></span><span>Pull request</span><span>CI checks</span><span>Conflicts</span>
    <span>Review</span><span>Comments</span><span class="right">Size · age</span><span></span>
  </div>`;

// ---------- details ----------

const linkList = (links) => `<ul class="check-links">${links.map((l) =>
  `<li>${l.url ? link(l.url, esc(l.label)) : esc(l.label)}</li>`).join('')}</ul>`;

function reasonItem(r) {
  const body = r.links?.length
    ? `<details><summary>${esc(r.text)}</summary>${linkList(r.links)}</details>`
    : esc(r.text);
  return `<li class="${r.severity}"><span class="ic">${ICON[r.severity]}</span><span>${body}</span></li>`;
}

// Running + cancelled checks share one collapsed line, so they don't compete with real blockers.
function otherChecksItem(items) {
  if (!items.length) return '';
  const summary = items.map((r) => r.text).join(' · ');
  const groups = items.map((r) => `<div class="check-group-title">${esc(r.text)}</div>${linkList(r.links || [])}`).join('');
  return `<li class="info"><span class="ic">•</span><span><details><summary>${esc(summary)}</summary>${groups}</details></span></li>`;
}

function reasonsList(pr) {
  const reasons = pr.reasons;
  if (pr.verdict === 'mergeable' && !reasons.some((r) => r.severity !== 'info')) {
    return `<div class="ok-line">✓ Ready to merge. Checks green${pr.approvedBy.length ? ', approved' : ''}, no conflicts.</div>`;
  }
  const other = reasons.filter((r) => r.kind === 'cancelled' || r.kind === 'running');
  const main = reasons.filter((r) => !other.includes(r));
  return `<ul class="reasons">${main.map(reasonItem).join('')}${otherChecksItem(other)}</ul>`;
}

function details(pr) {
  const c = pr.comments;
  const facts = [
    `<span>${esc(pr.repo)}#${pr.number}</span>`,
    `<span><code>${esc(pr.base)}</code> ← <code>${esc(pr.head)}</code></span>`,
    pr.checks.total ? `<span>✓ ${pr.checks.passed}/${pr.checks.total} checks</span>` : '<span>no checks</span>',
    `<span>💬 ${plural(c.total, 'comment')}: ${plural(c.threads, 'thread')} (${c.open} open, ${c.resolved} resolved${c.outdated ? `, ${c.outdated} open on outdated code` : ''}) + ${c.conversation} in conversation</span>`,
    pr.approvedBy.length ? `<span>approved by ${esc(pr.approvedBy.join(', '))}</span>` : '',
    `<span>${plural(pr.changedFiles, 'file')}</span>`,
    `<span>opened ${ago(pr.createdAt)} · updated ${ago(pr.updatedAt)}</span>`,
  ].filter(Boolean).join('');
  return `
    <div class="row-details">
      ${reasonsList(pr)}
      ${mergifyDetails(pr)}
      <div class="facts">${facts}</div>
      <div class="row-actions">
        ${link(pr.url, 'Open PR ↗', 'btn small')}
        ${link(`${pr.url}/checks`, 'Checks ↗', 'btn small ghost')}
        ${link(`${pr.url}/files`, 'Files ↗', 'btn small ghost')}
        <button class="btn small ghost" data-copy="${esc(pr.head)}" title="Copy branch name">Copy branch</button>
      </div>
    </div>`;
}

// ---------- row ----------

// One line under the title: what has to happen next.
function nextStep(pr) {
  if (pr.stage === 'queue' && pr.mergify?.state === 'queued') return 'Nothing to do. Mergify will merge it.';
  if (pr.verdict === 'mergeable') return 'Ready to merge';
  const own = pr.reasons.find((x) => x.severity === 'block' && x.stage !== 'stack');
  if (own) return own.text;
  const parent = pr.reasons.find((x) => x.stage === 'stack' && x.parentNumber);
  if (parent) return `Nothing to fix here. Waiting for #${parent.parentNumber} to merge first.`;
  const r = pr.reasons.find((x) => x.severity !== 'info') || pr.reasons[0];
  return r ? r.text : '';
}

const SHORT = {
  pr_mergeable: 'now mergeable', pr_ci_red: 'CI went red', pr_ci_green: 'CI green',
  pr_conflicts: 'conflicts', pr_changes: 'changes requested', pr_approved: 'approved', pr_new: 'new',
};
const shortChange = (e) => SHORT[e.kind] || 'changed';

// Red if something is broken, amber if someone still has to do something, green if ready.
const prTone = (pr) =>
  pr.ci === 'failing' || pr.hasConflicts || pr.changesRequested ? 'bad'
  : pr.verdict === 'mergeable' ? 'good'
  : pr.isDraft ? 'none' : 'warn';

export function prRow(pr, ctx, { step = null } = {}) {
  const open = ctx.expanded.has(pr.id);
  const change = ctx.changesByKey.get(pr.id);
  return `
  <div class="row t-${prTone(pr)} ${open ? 'open' : ''} ${change ? 'changed' : ''}" data-id="${esc(pr.id)}">
    <div class="row-main" role="button" tabindex="0" aria-expanded="${open}">
      ${step != null ? `<span class="step" title="Position in the stack (1 merges first)">${step}</span>` : '<span class="dot"></span>'}
      <span class="row-text">
        <span class="row-line1">
          <span class="num">#${pr.number}</span>
          ${link(pr.url, esc(pr.title), 'title')}
          ${pr.isDraft ? '<span class="tag">draft</span>' : ''}
          ${change ? `<span class="change-tag ${change.tone}" title="${esc(ago(change.ts))}">● ${esc(shortChange(change))}</span>` : ''}
        </span>
        <span class="row-line2">${ctx.singleRepo ? '' : `${esc(pr.repo.split('/')[1])} · `}${esc(nextStep(pr))}</span>
      </span>
      <span class="cells">
        ${cell('CI', ciCell(pr))}
        ${cell('Conflicts', mergeCell(pr))}
        ${cell('Review', reviewCell(pr))}
        ${cell('Comments', commentsCell(pr))}
        <span class="size-cell" title="${fmt(pr.lines)} lines in ${plural(pr.changedFiles, 'file')}, opened ${esc(ago(pr.createdAt))}">
          ${lines(pr.additions, pr.deletions)}
          <span class="cell-sub">${pr.size} · ${age(pr.createdAt)}</span>
        </span>
      </span>
      <span class="chev">${open ? '▾' : '▸'}</span>
      ${tagsLine(pr)}
    </div>
    ${open ? details(pr) : ''}
  </div>`;
}

// A stack position that is not one of the open PRs in the list: already merged, closed, or
// someone else's. One slim line, so the stack reads complete.
function otherRow(e) {
  const merged = e.state === 'MERGED';
  const label = merged ? `Merged ${ago(e.mergedAt)}` : e.state === 'CLOSED' ? 'Closed, not merged'
    : `Open${e.isDraft ? ' (draft)' : ''}${e.author ? `, by ${e.author}` : ''}, not in your list`;
  return `
  <div class="row other ${merged ? 't-merged' : 't-none'}">
    <div class="row-main static">
      <span class="step" title="Position in the stack">${merged ? '✓' : e.position}</span>
      <span class="row-text"><span class="row-line1">
        <span class="num">#${e.number}</span>
        ${link(e.url, esc(e.title), 'title')}
      </span></span>
      <span class="other-state">${esc(label)}</span>
    </div>
  </div>`;
}

// ---------- stacks and their dependencies ----------

function healthTone(h) {
  if (h.ci || h.conflicts || h.changes) return 'bad';
  if (h.ready === h.total) return 'good';
  return 'warn';
}

// "✕ 2 CI failing · ✕ 1 conflict · 💬 3 open" for a stack header.
function healthChips(h, merged = 0) {
  const chips = [
    h.ci ? `<span class="hc t-bad">✕ ${h.ci} CI failing</span>` : '',
    h.conflicts ? `<span class="hc t-bad">✕ ${plural(h.conflicts, 'conflict')}</span>` : '',
    h.changes ? `<span class="hc t-bad">✕ ${h.changes} changes requested</span>` : '',
    h.openThreads ? `<span class="hc t-warn">💬 ${h.openThreads} open</span>` : '',
    h.review ? `<span class="hc t-warn">● ${h.review} need review</span>` : '',
    h.ready ? `<span class="hc t-good">✓ ${h.ready} ready</span>` : '',
    merged ? `<span class="hc t-merged">⬤ ${merged} merged</span>` : '',
  ].filter(Boolean);
  return chips.join('') || '<span class="hc t-none">No problems found</span>';
}

function healthTitle(h) {
  return [
    plural(h.total, 'PR'), `${h.ci} with CI failing`, `${h.conflicts} with conflicts`,
    `${h.changes} with changes requested`, `${plural(h.openThreads, 'open comment thread')}`, `${h.ready} ready`,
  ].join(' · ');
}

const openBtn = (target, n, label, cls = 'btn tiny') => n
  ? `<button class="${cls}" data-open="${esc(target)}" title="Open ${plural(n, 'PR')} in new tabs, in merge order">${label} ↗</button>` : '';

// The graph: base branch → Stack 1 → PR → Stack 2 …, forks on their own lines.
function depMap(chain, segById) {
  const node = (seg) => {
    const label = seg.kind === 'stack'
      ? `<b>${esc(seg.name)}</b> <span class="mn-n">${seg.prs.length} open${seg.merged ? ` · ${seg.merged} merged` : ''}</span>`
      : `<b>PR #${seg.prs[0].number}</b>`;
    const self = `<button class="map-node t-${healthTone(seg.health)} k-${seg.kind}" data-jump-seg="${esc(seg.id)}" title="${esc(healthTitle(seg.health))}">${label}</button>`;
    const kids = seg.childIds.map((id) => segById.get(id));
    if (!kids.length) return self;
    if (kids.length === 1) return `${self}<span class="map-arrow" aria-hidden="true">→</span>${node(kids[0])}`;
    return `${self}<span class="map-fork">${kids.map((k) =>
      `<span class="map-branch"><span class="map-arrow" aria-hidden="true">↳</span>${node(k)}</span>`).join('')}</span>`;
  };
  return `
    <div class="dep-map" role="group" aria-label="Dependency map">
      <span class="map-node k-base" title="Base branch"><code>${esc(chain.base)}</code></span>
      <span class="map-arrow" aria-hidden="true">→</span>${node(chain.segments[0])}
    </div>`;
}

function segmentBlock(seg, chain, segById, ctx) {
  const visible = seg.prs.filter(ctx.matches);
  if (!visible.length) return '';
  const parent = segById.get(seg.parentId);
  const key = `seg:${seg.id}`;
  const collapsed = ctx.collapsedGroups.has(key);
  const dependsOn = parent
    ? `depends on <b>${esc(parent.name)}</b>`
    : `starts from <code>${esc(chain.base)}</code>`;
  const kindLabel = seg.kind === 'stack'
    ? `<span class="seg-name">${esc(seg.name)}</span>`
    : '<span class="seg-name single">Single PR</span>';
  return `
  ${parent ? `<div class="connector" style="--indent:${seg.indent}"><span class="conn-line"></span><span class="conn-label">▲ ${dependsOn}</span></div>` : ''}
  <div class="seg k-${seg.kind} t-${healthTone(seg.health)}" id="seg-${esc(seg.id)}" style="--indent:${seg.indent}">
    <div class="seg-head">
      <button class="seg-toggle" data-group="${esc(key)}" aria-expanded="${!collapsed}">
        <span class="chev">${collapsed ? '▸' : '▾'}</span>
        ${kindLabel}
        ${seg.kind === 'stack' ? `<span class="seg-count">${seg.prs.length} open${seg.merged ? ` · ${seg.merged} merged` : ''}${seg.stack ? ` · ${seg.stack.size} in stack` : ' · guessed from branches'}${visible.length < seg.prs.length ? `, ${visible.length} shown` : ''}</span>` : ''}
        <span class="seg-dep">${dependsOn}</span>
      </button>
      ${seg.stack ? link(seg.stack.url, `stack #${seg.stack.number} ↗`, 'seg-key') : ''}
      <span class="seg-health" title="${esc(healthTitle(seg.health))}">${healthChips(seg.health, seg.merged)}</span>
      ${seg.kind === 'stack' ? openBtn(key, visible.length, `Open ${visible.length}`) : ''}
    </div>
    ${collapsed ? '' : `<div class="seg-rows">${seg.entries.map((e) => (e.pr
      ? (ctx.matches(e.pr) ? prRow(e.pr, ctx, { step: seg.kind === 'stack' ? (e.pr.stack?.position ?? seg.prs.indexOf(e.pr) + 1) : null }) : '')
      : (ctx.plain ? otherRow(e.other) : ''))).join('')}</div>`}
  </div>`;
}

// Shown when GitHub's stack data could not be read: what was tried and what came back.
function stackNotice(st) {
  if (!st) {
    // Data saved by an older version of the extension, before stacks were read at all.
    return `<div class="stack-notice bad"><b>Stack data has not been loaded yet.</b> Press Refresh. If this stays, the
      extension is still running its old background code: reload it on chrome://extensions, then Refresh.</div>`;
  }
  if (st.ok) {
    return st?.notes?.some((n) => n.startsWith('Stack entries'))
      ? `<div class="stack-notice">${esc(st.notes.find((n) => n.startsWith('Stack entries')))}</div>` : '';
  }
  return `
    <div class="stack-notice bad">
      <b>GitHub's stacks could not be read with this token</b>, so PRs are grouped by branch dependency only and merged PRs are missing.
      <ul>${st.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
    </div>`;
}

function chainBlock(chain, ctx, multiple) {
  const visible = chain.prs.filter(ctx.matches);
  if (!visible.length) return '';
  const segById = new Map(chain.segments.map((s) => [s.id, s]));
  const b = chain.bottleneck;
  const why = b && (b.reasons.find((r) => r.severity === 'block' && r.stage !== 'stack') || b.reasons[0]);
  const status = b
    ? `<span class="chain-status t-bad">Merging is stuck at <b>#${b.number}</b> (${chain.prs.indexOf(b) + 1} of ${chain.prs.length}): ${esc(why?.text || b.stageLabel)}</span>`
    : `<span class="chain-status t-good">#${chain.prs[0].number} is ready. Merge it to unblock the next one.</span>`;
  const stacks = chain.segments.filter((s) => s.kind === 'stack').length;
  return `
  <div class="chain">
    <div class="chain-head">
      <div class="chain-title">
        <span>${ctx.singleRepo ? '' : `${esc(chain.repo.split('/')[1])} · `}${plural(chain.prs.length, 'PR')} in ${plural(stacks, 'stack')}, merging into <code>${esc(chain.base)}</code></span>
        ${lines(chain.additions, chain.deletions)}
        ${multiple ? openBtn(`chain:${chain.id}`, visible.length, `Open these ${visible.length}`) : ''}
      </div>
      <div class="map-hint">How they depend on each other. Each one needs everything to its left merged first. Click one to jump to it.</div>
      ${depMap(chain, segById)}
      ${stackNotice(ctx.stackStatus)}
      ${status}
    </div>
    ${COLS}
    <div class="chain-flow">
      ${chain.segments.map((s) => segmentBlock(s, chain, segById, ctx)).join('')}
    </div>
  </div>`;
}

// ---------- sections ----------

const STATUS_RANK = { mergeable: 0, pending: 1, blocked: 2, draft: 3 };
function sortKey(how) {
  if (how === 'size') return (p) => -p.lines;
  if (how === 'age') return (p) => new Date(p.createdAt).getTime();
  if (how === 'updated') return (p) => -new Date(p.updatedAt).getTime();
  return (p) => STATUS_RANK[p.verdict] * 100 + STAGES[p.stage].order;
}

function section(key, title, count, hint, action, body, ctx) {
  const collapsed = ctx.collapsedGroups.has(key);
  return `
  <section class="group" id="group-${key}">
    <div class="group-bar">
      <button class="group-head" data-group="${key}" aria-expanded="${!collapsed}">
        <span class="chev">${collapsed ? '▸' : '▾'}</span>
        <span class="group-title">${title}</span>
        <span class="group-count">${count}</span>
        <span class="group-hint">${hint}</span>
      </button>
      ${action}
    </div>
    ${collapsed ? '' : body}
  </section>`;
}

export function renderGroups(model, ctx) {
  if (!model.prs.length) return '<div class="empty card-like">No open PRs found for this search.</div>';
  const key = sortKey(ctx.sort);

  const stackedVisible = model.chains.flatMap((c) => c.prs).filter(ctx.matches);
  const chainsHtml = model.chains.map((c) => chainBlock(c, ctx, model.chains.length > 1)).join('');
  const stacked = model.chains.length ? section(
    'stacked', 'Stacked PRs', stackedVisible.length,
    'GitHub stacks, and the PRs built on top of them. Merge from the top down.',
    openBtn('stacked', stackedVisible.length, `Open all ${stackedVisible.length} stacked PRs`, 'btn small'),
    chainsHtml || '<div class="group-empty">No stacked PR matches the filter.</div>', ctx,
  ) : '';

  const alone = model.standalone.filter(ctx.matches).sort((a, b) => key(a) - key(b));
  const standalone = section(
    'standalone', 'Standalone PRs', alone.length,
    'Not part of any stack. Each can merge on its own.',
    openBtn('standalone', alone.length, `Open all ${alone.length} standalone PRs`, 'btn small'),
    alone.length
      ? `<div class="group-body">${COLS}${alone.map((pr) => prRow(pr, ctx)).join('')}</div>`
      : `<div class="group-empty">${model.standalone.length ? 'No standalone PR matches the filter.' : 'Every open PR is part of a stack.'}</div>`,
    ctx,
  );

  return stacked + standalone;
}

// PRs behind an "Open all" button, in merge order. `matches` keeps it to what is on screen.
export function prsForTarget(model, target, matches) {
  let prs = [];
  if (target === 'stacked') prs = model.chains.flatMap((c) => c.prs);
  else if (target === 'standalone') prs = model.standalone;
  else if (target.startsWith('chain:')) prs = model.chains.find((c) => c.id === target.slice(6))?.prs || [];
  else if (target.startsWith('seg:')) {
    prs = model.chains.flatMap((c) => c.segments).find((s) => s.id === target.slice(4))?.prs || [];
  }
  return prs.filter(matches);
}
