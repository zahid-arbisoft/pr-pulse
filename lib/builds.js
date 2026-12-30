// Read-only: latest desktop builds per environment × OS, from GitHub Actions.
// Every request here is a GET.

const API = 'https://api.github.com';
export const ENVS = ['production', 'staging'];
export const OSES = ['mac', 'windows', 'linux'];

const RUNS_TO_SCAN = 10;          // per workflow, newest first
const LOG_BYTES = 131072;         // the version line sits in the first ~30 KB of a build log
const CACHE_LIMIT = 300;

async function get(token, path, { raw = false, headers = {} } = {}) {
  const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', ...headers },
  });
  if (!res.ok && res.status !== 206) {
    const err = new Error(`GitHub returned HTTP ${res.status} for ${path.replace(API, '')}`);
    err.status = res.status;
    throw err;
  }
  return raw ? res.text() : res.json();
}

// "Build Desktop - Production (macOS)" → { env: 'production', os: 'mac' }
export function classifyWorkflow(name) {
  if (!/build/i.test(name)) return null;
  const env = /prod/i.test(name) ? 'production' : /stag/i.test(name) ? 'staging' : null;
  const os = /mac/i.test(name) ? 'mac' : /win/i.test(name) ? 'windows' : /linux/i.test(name) ? 'linux' : null;
  return env && os ? { env, os } : null;
}

export function parseVersion(logText) {
  const m =
    logText.match(/Auto-bumped: [0-9.]+ -> ([0-9]+\.[0-9]+\.[0-9]+)/) ||
    logText.match(/Version pinned via workflow input: ([0-9]+\.[0-9]+\.[0-9]+)/) ||
    logText.match(/First deployment, using package\.json version: ([0-9]+\.[0-9]+\.[0-9]+)/);
  return m ? m[1] : null;
}

const isBuildJob = (j) => /^build/i.test(j.name);
const pickBuildJob = (jobs) =>
  jobs.find(isBuildJob) || jobs.find((j) => !/^(gate|notify)/i.test(j.name)) || null;

function runInfo(run, job) {
  return {
    runId: run.id,
    runNumber: run.run_number,
    url: run.html_url,
    event: run.event,
    actor: run.triggering_actor?.login || run.actor?.login || null,
    branch: run.head_branch,
    sha: run.head_sha,
    commitMessage: run.head_commit?.message?.split('\n')[0] || '',
    startedAt: job?.started_at || run.run_started_at || run.created_at,
    finishedAt: job?.completed_at || null,
    status: job ? (job.status === 'completed' ? job.conclusion : job.status) : run.status,
    jobId: job?.id || null,
    jobUrl: job?.html_url || run.html_url,
  };
}

async function fetchVersion(token, repo, jobId) {
  try {
    // The API answers with a redirect to a pre-signed log URL; Range keeps the download small.
    const text = await get(token, `/repos/${repo}/actions/jobs/${jobId}/logs`, {
      raw: true, headers: { Range: `bytes=0-${LOG_BYTES - 1}` },
    });
    return parseVersion(text);
  } catch {
    return null;
  }
}

async function latestForWorkflow(token, repo, wf, cache) {
  const { workflow_runs: runs = [] } = await get(
    token, `/repos/${repo}/actions/workflows/${wf.id}/runs?per_page=${RUNS_TO_SCAN}`,
  );
  let latest = null;       // newest run whose build job succeeded
  let newerAttempt = null; // newest run that is building, or failed, more recently than `latest`

  for (const run of runs) {
    let jobs;
    const cached = run.status === 'completed' ? cache.jobs[run.id] : null;
    if (cached) jobs = cached;
    else {
      const body = await get(token, `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=50`);
      jobs = body.jobs.map((j) => ({
        id: j.id, name: j.name, status: j.status, conclusion: j.conclusion,
        started_at: j.started_at, completed_at: j.completed_at, html_url: j.html_url,
      }));
      if (run.status === 'completed') cache.jobs[run.id] = jobs;
    }
    const job = pickBuildJob(jobs);

    if (run.status !== 'completed' || (job && job.status !== 'completed')) {
      newerAttempt ||= { ...runInfo(run, job), status: 'in_progress' };
      continue;
    }
    if (!job || job.conclusion === 'skipped') continue; // gate decided nothing to build
    if (job.conclusion === 'success') {
      latest = runInfo(run, job);
      break;
    }
    newerAttempt ||= runInfo(run, job); // failure / cancelled / timed_out
  }

  if (latest) {
    if (!(latest.jobId in cache.versions)) cache.versions[latest.jobId] = await fetchVersion(token, repo, latest.jobId);
    latest.version = cache.versions[latest.jobId];
  }
  return {
    workflow: { id: wf.id, name: wf.name, path: wf.path, state: wf.state, url: wf.html_url },
    latest,
    newerAttempt,
  };
}

function prune(map) {
  const keys = Object.keys(map);
  if (keys.length <= CACHE_LIMIT) return map;
  return Object.fromEntries(keys.sort((a, b) => Number(b) - Number(a)).slice(0, CACHE_LIMIT).map((k) => [k, map[k]]));
}

/**
 * @returns {{ repo, cells: {[env]: {[os]: cell|null}}, errors: string[] }, cache}
 */
export async function fetchBuilds(token, repo, cache = {}) {
  cache = { jobs: { ...(cache.jobs || {}) }, versions: { ...(cache.versions || {}) } };
  const errors = [];
  const { workflows = [] } = await get(token, `/repos/${repo}/actions/workflows?per_page=100`);

  const byCell = {};
  for (const wf of workflows) {
    const c = classifyWorkflow(wf.name);
    if (c) (byCell[`${c.env}:${c.os}`] ||= []).push(wf);
  }

  const cells = Object.fromEntries(ENVS.map((e) => [e, Object.fromEntries(OSES.map((o) => [o, null]))]));
  await Promise.all(Object.entries(byCell).map(async ([key, wfs]) => {
    const [env, os] = key.split(':');
    try {
      // If several workflows match one cell, keep the one with the newest successful build.
      const results = await Promise.all(wfs.map((wf) => latestForWorkflow(token, repo, wf, cache)));
      results.sort((a, b) => (b.latest?.finishedAt || '').localeCompare(a.latest?.finishedAt || ''));
      cells[env][os] = results[0];
    } catch (e) {
      errors.push(`${env} ${os}: ${e.message}`);
    }
  }));

  cache.jobs = prune(cache.jobs);
  cache.versions = prune(cache.versions);
  return { result: { repo, cells, errors, fetchedAt: Date.now() }, cache };
}
