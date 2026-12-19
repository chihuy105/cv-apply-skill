import { hasLocalPrefix, isLocalCvId } from './settings.mjs';
import { UserError, readOptionalDocument } from './store.mjs';

export const JOB_COPY_TAG = 'one job only';
export const FLAGGED_COPY_WARNING = 'Please check this CV before you approve it: the automatic check was not sure about it.';
export const JOB_COPY_DRIFT_REASONS = Object.freeze({
  'job-copy-changed': 'The CV made for this job was changed after you approved it, so please check it and approve the job again.',
  'job-copy-deleted': 'The CV made for this job was deleted after you approved it, so please check the new one and approve the job again.',
  'job-copy-replaced': 'The CV you approved for this job was replaced with a new one, so please check it and approve the job again.',
  'job-copy-skipped': 'You chose your normal CV for this job after you approved it, so please check it and approve the job again.',
  'job-copy-off': 'You turned off matching your CV to each job after you approved this one, so your normal CV is used now. Please approve the job again.',
  'job-copy-source-changed': 'The CV you use for this kind of job changed after you approved it, so please check the new one and approve the job again.',
  'job-copy-warning-missing': 'The automatic check was not sure about the CV made for this job, and you did not see that warning when you approved it. Please check it and approve the job again.',
});

const HIDDEN_CHARS_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function stripHidden(value) {
  return String(value ?? '').replace(HIDDEN_CHARS_RE, '');
}

export function hasJobCopyTag(tags) {
  return Array.isArray(tags) && tags.some((tag) => typeof tag === 'string' && tag.trim().toLowerCase() === JOB_COPY_TAG);
}

export function jobCopySettings(config) {
  const raw = isObject(config) && isObject(config.jobCopy) ? config.jobCopy : {};
  const enabledAt = typeof raw.enabledAt === 'string' && raw.enabledAt.trim() ? raw.enabledAt : null;
  const sources = {};
  if (isObject(raw.sources)) {
    for (const [key, entry] of Object.entries(raw.sources)) {
      if (!isObject(entry) || typeof entry.cvId !== 'string') continue;
      const cvId = entry.cvId.trim();
      if (!cvId || hasLocalPrefix(cvId)) continue;
      sources[key] = {
        cvId,
        title: typeof entry.title === 'string' ? entry.title : null,
        ...(typeof entry.confirmedAt === 'string' ? { confirmedAt: entry.confirmedAt } : {}),
      };
    }
  }
  let sync = null;
  if (isObject(raw.sync) && typeof raw.sync.accountEmail === 'string') {
    const accountEmail = raw.sync.accountEmail.trim().toLowerCase();
    if (accountEmail) {
      sync = {
        accountEmail,
        syncedAt: typeof raw.sync.syncedAt === 'string' && raw.sync.syncedAt.trim() ? raw.sync.syncedAt : null,
        remoteOn: typeof raw.sync.remoteOn === 'boolean' ? raw.sync.remoteOn : null,
        reportedOn: typeof raw.sync.reportedOn === 'boolean' ? raw.sync.reportedOn : null,
        reportedAt: typeof raw.sync.reportedAt === 'string' && raw.sync.reportedAt.trim() ? raw.sync.reportedAt : null,
      };
    }
  }
  return { enabledAt, sources, sync };
}

export function enableJobCopy(config, now = new Date().toISOString()) {
  const settings = jobCopySettings(config);
  const enabledAt = settings.enabledAt ?? now;
  config.jobCopy = {
    enabledAt,
    sources: settings.sources,
    ...(settings.sync ? { sync: settings.sync } : {}),
  };
  return {
    on: true,
    enabledAt,
    note: 'cv-apply will make a separate copy of the CV for each good job just before applying, reordering and rewording skills, summary and headline from what the CV already says; it adds nothing that is not in the CV; each copy takes one CV place in the CVBuilderKit account and one download for its PDF; it can be turned off at any time.',
    updateCall: { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } },
  };
}

export function disableJobCopy(config) {
  const settings = jobCopySettings(config);
  const wasOn = settings.enabledAt !== null;
  config.jobCopy = {
    enabledAt: null,
    sources: settings.sources,
    ...(settings.sync ? { sync: settings.sync } : {}),
  };
  return {
    on: false,
    wasOn,
    updateCall: { tool: 'update_job_copy_setting', args: { on: false, cvApplyOn: false } },
  };
}

export function jobCopyStatus(config) {
  const settings = jobCopySettings(config);
  return {
    on: settings.enabledAt !== null,
    enabledAt: settings.enabledAt,
    sources: Object.entries(settings.sources).map(([profileCvId, entry]) => ({
      profileCvId,
      cvId: entry.cvId,
      title: entry.title ?? null,
    })),
    siteSync: settings.sync,
  };
}

export function isPdfOnly(profile) {
  if (!profile) return false;
  return isLocalCvId(profile.cvId) || (profile.pdf?.autoGenerate !== true && Boolean(profile.pdf?.ownPdf));
}

export function jobCopySource(settings, profile) {
  if (!profile) return null;
  if (isPdfOnly(profile)) return settings?.sources?.[profile.cvId] ?? null;
  return { cvId: profile.cvId, title: profile.cvTitle ?? null };
}

export function jobCopyOf(job, cvId) {
  if (!job || typeof cvId !== 'string' || !cvId || !isObject(job.jobCopy)) return null;
  if (isObject(job.jobCopy.current) && job.jobCopy.current.cvId === cvId) {
    return job.jobCopy.current;
  }
  if (Array.isArray(job.jobCopy.older)) {
    return job.jobCopy.older.find((entry) => isObject(entry) && entry.cvId === cvId) ?? null;
  }
  return null;
}

export function jobCopyCvIds(jobsDoc) {
  const ids = new Set();
  const jobs = isObject(jobsDoc) && isObject(jobsDoc.jobs) ? Object.values(jobsDoc.jobs) : [];
  for (const job of jobs) {
    if (!isObject(job) || !isObject(job.jobCopy)) continue;
    if (isObject(job.jobCopy.current) && typeof job.jobCopy.current.cvId === 'string' && job.jobCopy.current.cvId) {
      ids.add(job.jobCopy.current.cvId);
    }
    if (Array.isArray(job.jobCopy.older)) {
      for (const entry of job.jobCopy.older) {
        if (isObject(entry) && typeof entry.cvId === 'string' && entry.cvId) {
          ids.add(entry.cvId);
        }
      }
    }
  }
  return ids;
}

export function withoutJobCopies(jobsDoc, candidates) {
  if (!Array.isArray(candidates)) return candidates;
  const copyIds = jobCopyCvIds(jobsDoc);
  return candidates.filter((candidate) => {
    if (!isObject(candidate)) return true;
    if (typeof candidate.cvId === 'string' && copyIds.has(candidate.cvId)) return false;
    if (hasJobCopyTag(candidate.tags)) return false;
    return true;
  });
}

export function assertNotJobCopy(home, cvId) {
  if (typeof cvId !== 'string' || !cvId.trim()) return;
  const jobsDoc = readOptionalDocument(home, 'jobs');
  if (jobCopyCvIds(jobsDoc).has(cvId.trim())) {
    throw new UserError(`CV ${cvId.trim()} is a copy made for one job, so it cannot back a search profile; use the CV it was made from.`);
  }
}

export function isFresh(entry, job, source) {
  if (!isObject(entry) || !source) return false;
  if (entry.staleReason) return false;
  if (entry.sourceCvId !== source.cvId) return false;
  return !job.descriptionSha256 || entry.descriptionSha256 === job.descriptionSha256;
}

export function copyVersionOf(entry) {
  return isObject(entry) && Number.isSafeInteger(entry.version) && entry.version >= 0 ? entry.version : 0;
}

export function approvedCopyDrift({ settings, job, profile, cvId, cvVersion = null }) {
  if (!jobCopyOf(job, cvId)) return null;
  if (!settings || settings.enabledAt === null) return 'job-copy-off';
  const saved = job.jobCopy;
  const current = isObject(saved.current) ? saved.current : null;
  if (!current || current.cvId !== cvId || current.staleReason === 'asked') {
    return 'job-copy-replaced';
  }
  if (current.staleReason === 'copy-removed') {
    return 'job-copy-deleted';
  }
  if (Number.isSafeInteger(cvVersion) && cvVersion >= 0 && copyVersionOf(current) > cvVersion) {
    return 'job-copy-changed';
  }
  if (profile && isObject(saved.skip) && saved.skip.cvId === profile.cvId) {
    return 'job-copy-skipped';
  }
  if (jobCopySource(settings, profile)?.cvId !== current.sourceCvId) {
    return 'job-copy-source-changed';
  }
  return null;
}

function copyProfileOf(profile, job, entry) {
  return {
    ...profile,
    cvId: entry.cvId,
    cvTitle: entry.title,
    basedOnCvId: entry.sourceCvId,
    review: entry.review,
    pdf: { autoGenerate: true, ownPdf: null },
    jobCopy: {
      jobId: job.id,
      sourceCvId: entry.sourceCvId,
      sourceTitle: entry.sourceTitle,
      version: copyVersionOf(entry),
      verdict: entry.review?.verdict,
      note: entry.review?.note,
      changes: entry.changes,
      missing: entry.missing,
    },
  };
}

export function jobCopyState({ config, job, profile, approval = null, rulesPass = true, needed = true }) {
  const unchanged = { required: false, profile, reason: null, issue: null };
  if (!job || !profile) return unchanged;
  const settings = jobCopySettings(config);
  const approvedCopy = approval && typeof approval.cvId === 'string' ? jobCopyOf(job, approval.cvId) : null;
  if (approvedCopy) {
    const code = approvedCopyDrift({ settings, job, profile, cvId: approval.cvId, cvVersion: approval.cvVersion ?? null });
    if (code) {
      return { required: true, profile, reason: JOB_COPY_DRIFT_REASONS[code], issue: null };
    }
    const passed = approvedCopy.review?.verdict === 'passed' && approvedCopy.review?.protectedFieldsMatch === true;
    return {
      required: true,
      profile: copyProfileOf(profile, job, approvedCopy),
      reason: null,
      issue: approval.verified === true || passed
        ? null
        : `The automatic check flagged the CV copy made for ${job.id}; cv-apply sends it only after the user looked at it and typed send.`,
    };
  }
  if (settings.enabledAt === null || approval || !needed || !rulesPass) return unchanged;
  const saved = isObject(job.jobCopy) ? job.jobCopy : {};
  if (saved.skip && saved.skip.cvId === profile.cvId) return unchanged;
  const source = jobCopySource(settings, profile);
  const current = saved.current ?? null;
  if (current && source && isFresh(current, job, source)) {
    const passed = current.review?.verdict === 'passed' && current.review?.protectedFieldsMatch === true;
    return {
      required: true,
      profile: copyProfileOf(profile, job, current),
      reason: null,
      issue: passed ? null : `The automatic check flagged the CV copy made for ${job.id}; cv-apply sends it only after the user looked at it and typed send.`,
    };
  }
  const waiting = saved.draft && source && saved.draft.verdict === 'flagged' && isFresh(saved.draft, job, source);
  return {
    required: true,
    profile,
    reason: `Job description matching is on and this job has no up-to-date CV copy of its own yet; run cv job-copy plan ${job.id} first.`,
    issue: waiting ? `The automatic check flagged the CV copy drafted for ${job.id}; it waits for the user.` : null,
  };
}
