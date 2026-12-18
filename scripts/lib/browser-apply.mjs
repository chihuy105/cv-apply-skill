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

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export function normalizeAccountEmail(raw, label = 'account.email') {
  if (typeof raw !== 'string') {
    throw new UserError(`${label} must be a valid email address.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254 || CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed) || !EMAIL_PATTERN.test(trimmed)) {
    throw new UserError(`${label} is not a valid email address.`);
  }
  return trimmed.toLowerCase();
}

export function parseLiveAccount(input, label = 'The live CVBuilderKit account') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError(`${label} must be JSON containing account.email from list_cvs.`);
  }
  const account = Object.hasOwn(input, 'account') ? input.account : input;
  if (!account || typeof account !== 'object' || Array.isArray(account) || !Object.hasOwn(account, 'email')) {
    throw new UserError(`${label} has no account.email; pass the list_cvs result unchanged.`);
  }
  return { email: normalizeAccountEmail(account.email, 'account.email') };
}

export function readAppsSync(appsDoc) {
  if (!appsDoc || typeof appsDoc !== 'object' || Array.isArray(appsDoc)) {
    throw new UserError('applications.json is invalid; fix or restore it by hand.');
  }
  if (appsDoc.sync === undefined) {
    return { accountEmail: null, boundAt: null };
  }
  if (!appsDoc.sync || typeof appsDoc.sync !== 'object' || Array.isArray(appsDoc.sync)) {
    throw new UserError('applications.json has an invalid sync state; fix or restore it by hand.');
  }
  const { accountEmail, boundAt } = appsDoc.sync;
  if (accountEmail === undefined || accountEmail === null) {
    if (boundAt !== undefined && boundAt !== null) {
      throw new UserError('applications.json has an invalid sync state; fix or restore it by hand.');
    }
    return { accountEmail: null, boundAt: null };
  }
  const normalized = normalizeAccountEmail(accountEmail, 'applications.json sync.accountEmail');
  if (typeof boundAt !== 'string' || !boundAt.trim() || Number.isNaN(Date.parse(boundAt))) {
    throw new UserError('applications.json has an invalid sync.boundAt; fix or restore it by hand.');
  }
  return { accountEmail: normalized, boundAt };
}

export function readEntryOwner(entry, label = 'Application') {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new UserError(`${label} entry is invalid; fix or restore it by hand.`);
  }
  if (entry.accountEmail === undefined || entry.accountEmail === null) {
    return null;
  }
  if (typeof entry.accountEmail !== 'string') {
    throw new UserError(`${label} has an invalid accountEmail; fix or restore it by hand.`);
  }
  return normalizeAccountEmail(entry.accountEmail, `${label} accountEmail`);
}

export function isApplicationSynced(entry) {
  return Boolean(entry && typeof entry.remoteId === 'string' && entry.remoteId.trim() && typeof entry.syncedAt === 'string' && entry.syncedAt.trim());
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

export function findOpenBrowserApply(pendingDoc, jobs, rawId, targetCanonicalId) {
  return openEntries(pendingDoc).find((item) => matchesVerifiedEntry(jobs, item, rawId, targetCanonicalId)) ?? null;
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
  { route = 'chrome', account = null, requireAccount = true, now = new Date().toISOString(), handoff = null, extraIdentityKeys = [] } = {},
) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  const liveEmail = requireAccount ? parseLiveAccount(account, 'apply browser-start').email : null;
  const rawId = jobId.trim();
  assertNoApplyLock(home, now);
  if (!jobsDoc?.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
    throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  }
  const jobs = jobsDoc.jobs;
  if (!Array.isArray(appsDoc?.applications)) {
    throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
  }
  const appsSync = readAppsSync(appsDoc);
  if (requireAccount) {
    if (appsSync.accountEmail === null) {
      throw new UserError(`Applications are not bound to a CVBuilderKit account yet. Ask the user whether ${liveEmail} is the account to use, then run apply account --bind before starting a browser application.`);
    }
    if (appsSync.accountEmail !== liveEmail) {
      throw new UserError(`Applications are bound to ${appsSync.accountEmail}, while the connector is signed in to ${liveEmail}. Sign in to ${appsSync.accountEmail} again or confirm switching accounts before starting a browser application.`);
    }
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
  const existing = entries.find((item) => matchesVerifiedEntry(jobs, item, rawId, id)) ?? null;
  let owner = appsSync.accountEmail;
  if (existing) {
    const existingOwner = readEntryOwner(existing, 'Open browser application');
    if (requireAccount && existingOwner !== null && existingOwner !== liveEmail) {
      throw new UserError(`The open browser application for ${existing.jobId} belongs to ${existingOwner}, while the connector is signed in to ${liveEmail}.`);
    }
    if (!requireAccount && existingOwner !== null && appsSync.accountEmail !== null && existingOwner !== appsSync.accountEmail) {
      throw new UserError(`The open browser application for ${existing.jobId} belongs to ${existingOwner}, while applications are bound to ${appsSync.accountEmail}.`);
    }
    owner = existingOwner;
  }
  const entry = {
    jobId: id,
    ...(rawId !== id ? { routeJobId: rawId } : {}),
    route,
    accountEmail: owner,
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

export function startBrowserApply(home, jobId, { route = 'chrome', account, now = new Date().toISOString() } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new UserError('apply browser-start needs a jobId.');
  if (!BROWSER_ROUTES.includes(route)) throw new UserError(`--route must be one of: ${BROWSER_ROUTES.join(', ')}.`);
  parseLiveAccount(account, 'apply browser-start');
  return withLock(home, () => {
    assertNoApplyLock(home, now);
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    return startBrowserApplyUnlocked(home, { jobsDoc, appsDoc, pendingDoc }, jobId, { route, account, requireAccount: true, now });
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
