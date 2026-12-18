import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { collectAppliedKeys, findCanonicalJob, jobIdentityKeys, parseJobId } from './sources.mjs';
import { UserError, assertNoApplyLock, readApplyLock, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';

export const BROWSER_ROUTES = ['chrome', 'devtools', 'other'];
export const HANDOFF_DIR = 'handoff';
export const HANDOFF_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function handoffSlug(jobId) {
  if (!parseJobId(jobId)) {
    throw new UserError('jobId must look like <source>:<id>.');
  }
  return jobId.replace(':', '_');
}

export function handoffDir(home, jobId) {
  const base = resolve(home, HANDOFF_DIR);
  const dir = resolve(base, handoffSlug(jobId));
  if (!dir.startsWith(base + sep)) {
    throw new UserError('Invalid handoff directory path.');
  }
  return dir;
}

export function cleanupHandoff(home, jobId) {
  if (typeof jobId !== 'string' || !parseJobId(jobId.trim())) {
    return { cleaned: false, warning: null };
  }
  const dir = handoffDir(home, jobId.trim());
  try {
    if (!existsSync(dir)) return { cleaned: false, warning: null };
    rmSync(dir, { recursive: true, force: true });
    return { cleaned: true, warning: null };
  } catch (err) {
    return {
      cleaned: false,
      warning: `Could not delete the temporary handoff copy at ${dir}: ${err?.message ?? err}`,
    };
  }
}

export function pruneHandoff({ home, now = new Date().toISOString() }) {
  const baseDir = join(home, HANDOFF_DIR);
  if (!existsSync(baseDir)) return { removed: [], warnings: [] };
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) return { removed: [], warnings: [] };
  const lockJobId = readApplyLock(home, now)?.jobId ?? null;
  const removed = [];
  const warnings = [];
  let entries;
  try {
    entries = readdirSync(baseDir, { withFileTypes: true });
  } catch (err) {
    warnings.push(`Could not inspect handoff directory ${baseDir}: ${err?.message ?? err}`);
    return { removed, warnings };
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const dir = join(baseDir, dirent.name);
    const jobId = dirent.name.replace('_', ':');
    if (jobId === lockJobId) continue;
    let baseMs = Number.NaN;
    try {
      baseMs = statSync(dir).mtimeMs;
      for (const child of readdirSync(dir, { withFileTypes: true })) {
        try {
          const childMtime = statSync(join(dir, child.name)).mtimeMs;
          if (Number.isNaN(baseMs) || childMtime > baseMs) baseMs = childMtime;
        } catch {}
      }
    } catch (err) {
      warnings.push(`Could not inspect handoff folder ${dir}: ${err?.message ?? err}`);
      continue;
    }
    if (!Number.isNaN(baseMs) && nowMs - baseMs > HANDOFF_RETENTION_DAYS * DAY_MS) {
      try {
        rmSync(dir, { recursive: true, force: true });
        removed.push(jobId);
      } catch (err) {
        warnings.push(`Could not delete expired handoff copy at ${dir}: ${err?.message ?? err}`);
      }
    }
  }
  return { removed, warnings };
}

function openEntries(pendingDoc) {
  return Array.isArray(pendingDoc?.browserApplies) ? pendingDoc.browserApplies.filter((item) => item && typeof item.jobId === 'string') : [];
}

function readJobsSafe(home) {
  try {
    const jobs = readDocument(home, 'jobs').jobs;
    return jobs && typeof jobs === 'object' && !Array.isArray(jobs) ? jobs : {};
  } catch {
    return {};
  }
}

function canonicalIdOf(jobs, jobId) {
  return findCanonicalJob(jobs, jobId)?.id ?? jobId;
}

function matchesVerifiedEntry(jobs, item, rawId, targetCanonicalId) {
  return canonicalIdOf(jobs, item.jobId) === targetCanonicalId
    || item.jobId === rawId
    || (typeof item.routeJobId === 'string' && (item.routeJobId === rawId || canonicalIdOf(jobs, item.routeJobId) === targetCanonicalId));
}

export function openBrowserApplies(home) {
  return openEntries(readOptionalDocument(home, 'pending'));
}

export function findOtherOpenBrowserApply(home, exceptJobId = null, { jobs = null, pendingDoc = null } = {}) {
  const rawId = typeof exceptJobId === 'string' && exceptJobId.trim() ? exceptJobId.trim() : null;
  const entries = openEntries(pendingDoc ?? readOptionalDocument(home, 'pending'));
  if (!rawId) return entries[0] ?? null;
  const jobsMap = jobs ?? readJobsSafe(home);
  const exceptCanonical = canonicalIdOf(jobsMap, rawId);
  return entries.find((item) => !matchesVerifiedEntry(jobsMap, item, rawId, exceptCanonical)) ?? null;
}

export function findOpenBrowserApply(home, jobId, { jobs = null, pendingDoc = null } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) return null;
  const rawId = jobId.trim();
  const jobsMap = jobs ?? readJobsSafe(home);
  const targetCanonical = canonicalIdOf(jobsMap, rawId);
  const entries = openEntries(pendingDoc ?? readOptionalDocument(home, 'pending'));
  return entries.find((item) => matchesVerifiedEntry(jobsMap, item, rawId, targetCanonical)) ?? null;
}

export function assertNoOpenBrowserApply(home, exceptJobId = null) {
  const open = findOtherOpenBrowserApply(home, exceptJobId);
  if (open) {
    throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record (after the site confirmed it) or drop it with apply browser-abort ${open.jobId} before starting another one.`);
  }
}

export function startBrowserApplyUnlocked(
  home,
  { jobsDoc, appsDoc, pendingDoc },
  jobId,
  { route = 'chrome', now = new Date().toISOString(), handoff = null, extraIdentityKeys = [] } = {},
) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  const rawId = jobId.trim();
  assertNoApplyLock(home, now);
  if (!jobsDoc?.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
    throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  }
  const jobs = jobsDoc.jobs;
  if (!Array.isArray(appsDoc?.applications)) {
    throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
  }
  const job = findCanonicalJob(jobs, rawId);
  if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
  const id = job.id;
  if (job.status === 'applied') throw new UserError(`${id} is already marked applied.`);

  const keySet = new Set(jobIdentityKeys(job));
  for (const extra of Array.isArray(extraIdentityKeys) ? extraIdentityKeys : []) {
    if (typeof extra === 'string' && extra) keySet.add(extra);
  }
  const keys = [...keySet];
  const pendingMatch = (Array.isArray(pendingDoc.pending) ? pendingDoc.pending : []).find(
    (item) => item && typeof item.jobId === 'string' && [...collectAppliedKeys(jobs, [item])].some((key) => keySet.has(key)),
  );
  if (pendingMatch) {
    throw new UserError(`This job already has a pending submit (${pendingMatch.jobId}); settle it with apply pending confirm ${pendingMatch.jobId} or apply pending remove ${pendingMatch.jobId} first.`);
  }
  const appMatch = appsDoc.applications.find(
    (entry) => entry && typeof entry.jobId === 'string' && [...collectAppliedKeys(jobs, [entry])].some((key) => keySet.has(key)),
  );
  if (appMatch) {
    throw new UserError(`${id} is already marked applied (${appMatch.jobId}).`);
  }

  const entries = openEntries(pendingDoc);
  const open = findOtherOpenBrowserApply(home, rawId, { jobs, pendingDoc });
  if (open) {
    throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record or drop it with apply browser-abort ${open.jobId} first.`);
  }
  const entry = {
    jobId: id,
    ...(rawId !== id ? { routeJobId: rawId } : {}),
    route,
    identityKeys: keys,
    startedAt: now,
    ...(handoff && typeof handoff === 'object' ? { handoff } : {}),
  };
  pendingDoc.browserApplies = [...entries.filter((item) => !matchesVerifiedEntry(jobs, item, rawId, id)), entry];
  writeDocument(home, 'pending', pendingDoc);
  return {
    ...entry,
    note: 'cv-apply refuses to start another application until this one is recorded with apply record (right after the site confirms it) or dropped with apply browser-abort. cv-apply cannot see that browser, so recording it stays your job.',
  };
}

export function startBrowserApply(home, jobId, { route = 'chrome', now = new Date().toISOString() } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  return withLock(home, () => {
    assertNoApplyLock(home, now);
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    return startBrowserApplyUnlocked(home, { jobsDoc, appsDoc, pendingDoc }, jobId, { route, now });
  });
}

export function closeBrowserApplyWithCleanup(home, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) {
    return { closed: 0, jobId: null, handoffCleaned: false, cleanupWarning: null };
  }
  const rawId = jobId.trim();
  return withLock(home, () => {
    const jobs = readJobsSafe(home);
    const targetCanonicalId = canonicalIdOf(jobs, rawId);
    const pendingDoc = readOptionalDocument(home, 'pending');
    const before = openEntries(pendingDoc);
    const after = before.filter((item) => !matchesVerifiedEntry(jobs, item, rawId, targetCanonicalId));
    if (after.length !== before.length) {
      pendingDoc.browserApplies = after;
      writeDocument(home, 'pending', pendingDoc);
    }
    const cleanup = cleanupHandoff(home, targetCanonicalId);
    return {
      closed: before.length - after.length,
      jobId: targetCanonicalId,
      handoffCleaned: cleanup.cleaned,
      cleanupWarning: cleanup.warning,
    };
  });
}

export function closeBrowserApply(home, jobId) {
  return closeBrowserApplyWithCleanup(home, jobId).closed;
}

export function abortBrowserApply(home, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-abort needs a jobId.');
  const rawId = jobId.trim();
  const res = closeBrowserApplyWithCleanup(home, rawId);
  return {
    jobId: res.jobId,
    dropped: res.closed > 0,
    handoffCleaned: res.handoffCleaned,
    ...(res.cleanupWarning ? { cleanupWarning: res.cleanupWarning } : {}),
    note: res.closed > 0 ? 'The browser application was dropped; nothing was recorded.' : 'No open browser application for that job.',
  };
}
