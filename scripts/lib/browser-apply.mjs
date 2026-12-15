import { UserError, assertNoApplyLock, readDocument, updateDocument } from './store.mjs';

export const BROWSER_ROUTES = ['chrome', 'devtools', 'other'];

function openEntries(pendingDoc) {
  return Array.isArray(pendingDoc?.browserApplies) ? pendingDoc.browserApplies.filter((item) => item && typeof item.jobId === 'string') : [];
}

export function openBrowserApplies(home) {
  return openEntries(readDocument(home, 'pending'));
}

export function assertNoOpenBrowserApply(home, exceptJobId = null) {
  const open = openBrowserApplies(home).find((item) => item.jobId !== exceptJobId);
  if (open) {
    throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record (after the site confirmed it) or drop it with apply browser-abort ${open.jobId} before starting another one.`);
  }
}

export function startBrowserApply(home, jobId, { route = 'chrome', now = new Date().toISOString() } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  const id = jobId.trim();
  assertNoApplyLock(home, now);
  const jobs = readDocument(home, 'jobs').jobs ?? {};
  const job = jobs[id];
  if (!job) throw new UserError(`Job "${id}" was not found in jobs.json.`);
  if (job.status === 'applied') throw new UserError(`${id} is already marked applied.`);
  return updateDocument(home, 'pending', (doc) => {
    const open = openEntries(doc).find((item) => item.jobId !== id);
    if (open) {
      throw new UserError(`An application for ${open.jobId} was started in a browser outside cv-apply at ${open.startedAt} and is not recorded yet; record it with apply record or drop it with apply browser-abort ${open.jobId} first.`);
    }
    const entry = { jobId: id, route, startedAt: now };
    doc.browserApplies = [...openEntries(doc).filter((item) => item.jobId !== id), entry];
    return {
      ...entry,
      note: 'cv-apply refuses to start another application until this one is recorded with apply record (right after the site confirms it) or dropped with apply browser-abort. cv-apply cannot see that browser, so recording it stays your job.',
    };
  });
}

export function closeBrowserApply(home, jobId) {
  return updateDocument(home, 'pending', (doc) => {
    const before = openEntries(doc);
    const after = before.filter((item) => item.jobId !== jobId);
    doc.browserApplies = after;
    return before.length - after.length;
  });
}

export function abortBrowserApply(home, jobId) {
  const closed = closeBrowserApply(home, jobId);
  return { jobId, dropped: closed > 0, note: closed > 0 ? 'The browser application was dropped; nothing was recorded.' : 'No open browser application for that job.' };
}
