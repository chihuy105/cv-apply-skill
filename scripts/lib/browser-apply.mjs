import { collectAppliedKeys, findCanonicalJob, jobIdentityKeys } from './sources.mjs';
import { UserError, assertNoApplyLock, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';

export const BROWSER_ROUTES = ['chrome', 'devtools', 'other'];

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

export function assertNoOpenBrowserApply(home, exceptJobId = null) {
  const rawId = typeof exceptJobId === 'string' && exceptJobId.trim() ? exceptJobId.trim() : null;
  const jobs = rawId ? readJobsSafe(home) : null;
  const exceptCanonical = rawId ? canonicalIdOf(jobs, rawId) : null;
  const open = openBrowserApplies(home).find((item) => !rawId || !matchesVerifiedEntry(jobs, item, rawId, exceptCanonical));
  if (open) {
    throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record (after the site confirmed it) or drop it with apply browser-abort ${open.jobId} before starting another one.`);
  }
}

export function startBrowserApply(home, jobId, { route = 'chrome', now = new Date().toISOString() } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  const rawId = jobId.trim();
  return withLock(home, () => {
    assertNoApplyLock(home, now);
    const jobsDoc = readDocument(home, 'jobs');
    if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
      throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
    }
    const jobs = jobsDoc.jobs;
    const appsDoc = readDocument(home, 'applications');
    if (!Array.isArray(appsDoc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const pendingDoc = readOptionalDocument(home, 'pending');
    const job = findCanonicalJob(jobs, rawId);
    if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
    const id = job.id;
    if (job.status === 'applied') throw new UserError(`${id} is already marked applied.`);

    const keys = jobIdentityKeys(job);
    const keySet = new Set(keys);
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
    const open = entries.find((item) => !matchesVerifiedEntry(jobs, item, rawId, id));
    if (open) {
      throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record or drop it with apply browser-abort ${open.jobId} first.`);
    }
    const entry = {
      jobId: id,
      ...(rawId !== id ? { routeJobId: rawId } : {}),
      route,
      identityKeys: keys,
      startedAt: now,
    };
    pendingDoc.browserApplies = [...entries.filter((item) => !matchesVerifiedEntry(jobs, item, rawId, id)), entry];
    writeDocument(home, 'pending', pendingDoc);
    return {
      ...entry,
      note: 'cv-apply refuses to start another application until this one is recorded with apply record (right after the site confirms it) or dropped with apply browser-abort. cv-apply cannot see that browser, so recording it stays your job.',
    };
  });
}

export function closeBrowserApply(home, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) return 0;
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
    return before.length - after.length;
  });
}

export function abortBrowserApply(home, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-abort needs a jobId.');
  const rawId = jobId.trim();
  const id = canonicalIdOf(readJobsSafe(home), rawId);
  const closed = closeBrowserApply(home, rawId);
  return {
    jobId: id,
    dropped: closed > 0,
    note: closed > 0 ? 'The browser application was dropped; nothing was recorded.' : 'No open browser application for that job.',
  };
}
