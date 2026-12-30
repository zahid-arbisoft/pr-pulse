// Change detection between refreshes: compact snapshots and the events between them.
import { analyze } from './analyze.js';
import { ENVS, OSES } from './builds.js';

const OS_LABEL = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };
const ENV_LABEL = { production: 'Production', staging: 'Staging' };
const KEEP_MS = 7 * 86400000;
const KEEP_MAX = 150;

export function snapshot({ prs, reviews, builds }) {
  const s = { prs: null, reviews: null, builds: null };
  if (prs) {
    s.prs = {};
    for (const p of analyze(prs).prs) {
      s.prs[p.id] = {
        n: p.number, repo: p.repo, title: p.title, url: p.url,
        verdict: p.verdict,
        ciRed: p.reasons.some((r) => r.stage === 'ci' && r.severity === 'block'),
        conflicts: p.reasons.some((r) => r.stage === 'conflicts'),
        changes: p.changesRequested,
        approved: p.reviewDecision === 'APPROVED',
      };
    }
  }
  if (reviews) {
    s.reviews = {};
    for (const r of reviews) {
      s.reviews[r.id] = { n: r.number, repo: r.repository.nameWithOwner, title: r.title, url: r.url, author: r.author?.login };
    }
  }
  if (builds?.cells) {
    s.builds = {};
    for (const env of ENVS) for (const os of OSES) {
      const c = builds.cells[env]?.[os];
      if (!c) continue;
      const failed = c.newerAttempt && c.newerAttempt.status !== 'in_progress' ? c.newerAttempt : null;
      s.builds[`${env}:${os}`] = {
        version: c.latest?.version || null,
        runId: c.latest?.runId || null,
        url: c.latest?.jobUrl || c.workflow.url,
        failedRunId: failed?.runId || null,
        failedUrl: failed?.jobUrl || null,
        failedStatus: failed?.status || null,
      };
    }
  }
  return s;
}

const prLabel = (p) => `#${p.n} ${p.title}`;

/**
 * Events between two snapshots. A section that is null in either snapshot (not fetched, or
 * failed) is skipped, so errors never show up as "everything merged".
 * Each event: { id, ts, kind, key, text, url, tone: 'good'|'bad'|'info', notify }
 */
export function diff(prev, next, ts = Date.now()) {
  const events = [];
  const add = (kind, key, text, url, tone, notify) =>
    events.push({ id: `${ts}:${kind}:${key}`, ts, kind, key, text, url, tone, notify });

  if (prev?.prs && next.prs) {
    for (const [id, p] of Object.entries(next.prs)) {
      const o = prev.prs[id];
      if (!o) { add('pr_new', id, `New PR ${prLabel(p)}`, p.url, 'info', false); continue; }
      if (p.verdict === 'mergeable' && o.verdict !== 'mergeable') add('pr_mergeable', id, `${prLabel(p)} is now mergeable`, p.url, 'good', true);
      if (p.ciRed && !o.ciRed) add('pr_ci_red', id, `CI went red on ${prLabel(p)}`, p.url, 'bad', true);
      if (!p.ciRed && o.ciRed) add('pr_ci_green', id, `CI is green again on ${prLabel(p)}`, p.url, 'good', false);
      if (p.conflicts && !o.conflicts) add('pr_conflicts', id, `${prLabel(p)} now has merge conflicts`, p.url, 'bad', true);
      if (p.changes && !o.changes) add('pr_changes', id, `Changes requested on ${prLabel(p)}`, p.url, 'bad', true);
      if (p.approved && !o.approved) add('pr_approved', id, `${prLabel(p)} was approved`, p.url, 'good', true);
    }
    for (const [id, o] of Object.entries(prev.prs)) {
      if (!next.prs[id]) add('pr_gone', id, `${prLabel(o)} was merged or closed`, o.url, 'info', false);
    }
  }

  if (prev?.reviews && next.reviews) {
    for (const [id, r] of Object.entries(next.reviews)) {
      if (!prev.reviews[id]) add('review_new', id, `${r.author || 'Someone'} requested your review on #${r.n} ${r.title}`, r.url, 'info', true);
    }
  }

  if (prev?.builds && next.builds) {
    for (const [key, b] of Object.entries(next.builds)) {
      const o = prev.builds[key];
      const [env, os] = key.split(':');
      const name = `${ENV_LABEL[env]} ${OS_LABEL[os]}`;
      if (b.runId && b.runId !== o?.runId) {
        add('build_new', key, `New ${name} build${b.version ? ` v${b.version}` : ''}`, b.url, 'good', env === 'production');
      }
      if (b.failedRunId && b.failedRunId !== o?.failedRunId) {
        add('build_failed', key, `${name} build ${b.failedStatus || 'failed'}`, b.failedUrl, 'bad', env === 'production');
      }
    }
  }
  return events;
}

export function mergeEvents(existing = [], fresh = [], now = Date.now()) {
  return [...fresh, ...existing].filter((e) => now - e.ts < KEEP_MS).slice(0, KEEP_MAX);
}
