// Right column: summary, changes since last look, review requests, desktop builds.
import { ENVS, OSES } from '../lib/builds.js';
import { esc, ago, age, absDate, duration, link, lines } from './util.js';

const OS_LABEL = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };
const ENV_LABEL = { production: 'Production', staging: 'Staging' };

const card = (id, title, extra, body) => `
  <section class="card" id="${id}">
    <div class="card-head"><h2>${title}</h2>${extra || ''}</div>
    ${body}
  </section>`;

// ---------- summary ----------

export function summaryCard(stats, active) {
  const f = stats.flags;
  const tile = (label, value, cls) => `
    <div class="stat ${cls || ''}"><span class="stat-value">${value}</span><span class="stat-label">${label}</span></div>`;
  // One line per question: "does any PR have …?" Click to show only those PRs.
  const line = (flag, label, n, tone, unit) => `
    <button class="health-row ${n ? `t-${tone}` : 't-good'} ${active === flag ? 'active' : ''}" data-flag="${flag}" ${n ? '' : 'disabled'}>
      <span class="health-ic">${n ? (tone === 'bad' ? '✕' : tone === 'good' ? '✓' : '!') : '✓'}</span>
      <span class="health-label">${label}</span>
      <span class="health-n">${n ? `${n} ${unit}${n === 1 ? '' : 's'}` : 'none'}</span>
    </button>`;
  return card('summary', 'Overview', '', `
    <div class="stats">
      ${tile('Open PRs', stats.open, '')}
      ${tile('Ready to merge', f.ready, f.ready ? 'good' : '')}
      ${tile('Need your action', f.you, f.you ? 'bad' : '')}
      ${tile('Stacks', stats.stacks, '')}
      ${tile('Stacked PRs', stats.stacked, '')}
      ${tile('Standalone', stats.standalone, '')}
    </div>
    <div class="health">
      ${line('ci', 'CI check failures', f.ci, 'bad', 'PR')}
      ${line('conflicts', 'Merge conflicts', f.conflicts, 'bad', 'PR')}
      ${line('changes', 'Changes requested', f.changes, 'bad', 'PR')}
      ${line('comments', 'Open comment threads', stats.openThreads, 'warn', 'thread')}
      ${line('review', 'Waiting for review', f.review, 'warn', 'PR')}
      ${stats.mergify ? line('queued', 'In the merge queue', f.queued, 'good', 'PR') : ''}
      ${stats.mergify ? line('dequeued', 'Left the merge queue', f.dequeued, 'warn', 'PR') : ''}
    </div>
    <div class="muted small in-flight">Lines in flight ${lines(stats.additions, stats.deletions)}</div>`);
}

// ---------- changes ----------

const TONE_ICON = { good: '✓', bad: '✕', info: '•' };

export function changesCard(changes, lastSeenAt, showAll) {
  const unseen = changes.filter((c) => c.ts > lastSeenAt);
  const list = showAll ? changes.slice(0, 40) : unseen.slice(0, 12);
  const extra = `<span class="card-actions">
      ${unseen.length ? '<button class="btn tiny ghost" data-action="mark-seen">Mark seen</button>' : ''}
      ${changes.length ? `<button class="btn tiny ghost" data-action="toggle-history">${showAll ? 'Unseen only' : 'History'}</button>` : ''}
    </span>`;
  const body = list.length
    ? `<ul class="changes">${list.map((c) => `
        <li class="${c.tone} ${c.ts > lastSeenAt ? 'unseen' : ''}">
          <span class="ic">${TONE_ICON[c.tone]}</span>
          <span class="change-text">${c.url ? link(c.url, esc(c.text)) : esc(c.text)}</span>
          <span class="when" title="${esc(absDate(c.ts))}">${age(c.ts)}</span>
        </li>`).join('')}</ul>`
    : `<div class="muted small">${showAll ? 'No changes in the last 7 days.' : 'Nothing new since your last look.'}</div>`;
  const title = `Since your last look ${unseen.length ? `<span class="count-badge">${unseen.length}</span>` : ''}`;
  return card('changes-card', title, extra, body);
}

// ---------- reviews ----------

export function reviewsCard(reviews, analyzed, changesByKey) {
  if (!reviews) return '';
  const err = reviews.error ? `<div class="card-error">${esc(reviews.error)}</div>` : '';
  const prs = [...(analyzed?.prs || [])].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const body = prs.length
    ? `<ul class="reviews">${prs.map((p) => {
        const change = changesByKey.get(p.id);
        return `
        <li class="${change ? 'changed' : ''}">
          <span class="dot v-${p.verdict}" title="${esc(p.stageLabel)}"></span>
          <span class="rv-text">
            ${link(p.url, esc(p.title), 'rv-title')}
            <span class="rv-meta">#${p.number} · ${esc(p.author || '')} · ${lines(p.additions, p.deletions)} · waiting ${age(p.createdAt)}</span>
          </span>
          ${change ? '<span class="change-dot" title="New">●</span>' : ''}
        </li>`;
      }).join('')}</ul>`
    : '<div class="muted small">No reviews requested from you.</div>';
  return card('reviews-card', `Reviews for you ${prs.length ? `<span class="count-badge neutral">${prs.length}</span>` : ''}`, '', err + body);
}

// ---------- builds ----------

function trigger(b) {
  const how = b.event === 'schedule' ? 'scheduled' : b.event === 'workflow_dispatch' ? 'manual' : b.event;
  return b.actor && b.event !== 'schedule' ? `${how} by ${esc(b.actor)}` : esc(how);
}

function buildRow(os, cell, change) {
  const label = `<span class="b-os">${OS_LABEL[os]}</span>`;
  if (!cell) return `<li class="b-row none">${label}<span class="b-ver muted">no workflow</span></li>`;
  const b = cell.latest;
  const n = cell.newerAttempt;
  const stale = !b || Date.now() - new Date(b.finishedAt) > 3 * 86400000;
  const disabled = cell.workflow.state !== 'active' && stale ? '<span class="b-tag">disabled</span>' : '';
  const attempt = n
    ? n.status === 'in_progress'
      ? `<div class="b-note pending">⟳ ${link(n.jobUrl, 'building now')} · started ${ago(n.startedAt)}</div>`
      : `<div class="b-note bad">✕ ${link(n.jobUrl, `newer build ${esc(n.status)}`)} · ${ago(n.finishedAt || n.startedAt)}</div>`
    : '';
  if (!b) {
    return `<li class="b-row">${label}<span class="b-ver muted">${link(cell.workflow.url, 'no successful build')}</span>${disabled}${attempt}</li>`;
  }
  return `
  <li class="b-row ${change ? 'changed' : ''}">
    <details>
      <summary>
        ${label}
        <span class="b-ver">${b.version ? `v${esc(b.version)}` : '?'}</span>
        <span class="b-when" title="${esc(absDate(b.finishedAt))}">${age(b.finishedAt)}</span>
        ${change ? '<span class="change-dot" title="New build">●</span>' : ''}${disabled}
      </summary>
      <div class="b-detail">
        <div>Released ${esc(absDate(b.finishedAt))}</div>
        <div><code>${esc(b.sha.slice(0, 7))}</code> on <code>${esc(b.branch)}</code></div>
        <div>${trigger(b)} · took ${duration(b.startedAt, b.finishedAt)} · ${link(b.jobUrl, `run #${b.runNumber} ↗`)}</div>
        ${b.commitMessage ? `<div class="b-commit" title="${esc(b.commitMessage)}">${esc(b.commitMessage)}</div>` : ''}
      </div>
    </details>
    ${attempt}
  </li>`;
}

export function buildsCard(builds, changesByKey) {
  if (!builds) return '';
  const err = builds.error || (builds.errors?.length ? builds.errors.join('; ') : '');
  const head = builds.fetchedAt ? `<span class="muted small">updated ${ago(builds.fetchedAt)}</span>` : '';
  const body = !builds.cells
    ? '<div class="muted small">Loading builds…</div>'
    : ENVS.map((e) => `
      <div class="b-env b-${e}">
        <div class="b-env-title">${ENV_LABEL[e]}</div>
        <ul class="b-list">${OSES.map((o) => buildRow(o, builds.cells[e]?.[o], changesByKey.get(`${e}:${o}`))).join('')}</ul>
      </div>`).join('');
  return card('builds-card', 'Desktop builds', head, (err ? `<div class="card-error">${esc(err)}</div>` : '') + body);
}
