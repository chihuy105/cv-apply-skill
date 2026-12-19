import { hasLocalPrefix, isLocalCvId } from './settings.mjs';
import { UserError, readOptionalDocument } from './store.mjs';

export const JOB_COPY_TAG = 'one job only';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
  return { enabledAt, sources };
}

export function enableJobCopy(config, now = new Date().toISOString()) {
  const settings = jobCopySettings(config);
  const enabledAt = settings.enabledAt ?? now;
  config.jobCopy = { enabledAt, sources: settings.sources };
  return {
    on: true,
    enabledAt,
    note: 'cv-apply will make a separate copy of the CV for each good job just before applying, reordering and rewording skills, summary and headline from what the CV already says; it adds nothing that is not in the CV; each copy takes one CV place in the CVBuilderKit account and one download for its PDF; it can be turned off at any time.',
  };
}

export function disableJobCopy(config) {
  const settings = jobCopySettings(config);
  const wasOn = settings.enabledAt !== null;
  config.jobCopy = { enabledAt: null, sources: settings.sources };
  return { on: false, wasOn };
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

export function jobCopyState({ config, job, profile, approved = false, rulesPass = true }) {
  const unchanged = { required: false, profile, reason: null, issue: null };
  const settings = jobCopySettings(config);
  if (settings.enabledAt === null || !job || !profile || approved || !rulesPass) return unchanged;
  const saved = isObject(job.jobCopy) ? job.jobCopy : {};
  if (saved.skip && saved.skip.cvId === profile.cvId) return unchanged;
  const source = jobCopySource(settings, profile);
  const current = saved.current ?? null;
  if (current && source && isFresh(current, job, source)) {
    const passed = current.review?.verdict === 'passed' && current.review?.protectedFieldsMatch === true;
    return {
      required: true,
      profile: {
        ...profile,
        cvId: current.cvId,
        cvTitle: current.title,
        basedOnCvId: current.sourceCvId,
        review: current.review,
        pdf: { autoGenerate: true, ownPdf: null },
        jobCopy: {
          jobId: job.id,
          sourceCvId: current.sourceCvId,
          sourceTitle: current.sourceTitle,
          verdict: current.review.verdict,
          note: current.review.note,
          changes: current.changes,
          missing: current.missing,
        },
      },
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
