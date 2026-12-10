import { createDuplicateIndex } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { canonicalTagKey, extractJobTags, normalizeTag } from './job-tags.mjs';
import { UserError, readDocument, withLock, writeDocument } from './store.mjs';

export { normalizeTag };

export const CV_MATCH_THRESHOLD_PERCENT = 60;
export const CV_VARIANT_CONFIRM_THRESHOLD_PERCENT = 20;

function parseTagList(value, label) {
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list of strings.`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') throw new UserError(`Each ${label} entry must be a string.`);
    const trimmed = item.trim();
    const normalized = canonicalTagKey(trimmed);
    if (!normalized) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push({ raw: trimmed, key: normalized });
    }
  }
  return out;
}

function roundPercent(matched, total) {
  if (total === 0) return 0;
  return Math.round((matched / total) * 10000) / 100;
}

export function matchCvTags(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The cv match input must be a JSON object.');
  }
  const cvEntries = parseTagList(input.cvTags, 'cvTags');
  const jobEntries = parseTagList(input.jobTags, 'jobTags');
  const cvSet = new Set(cvEntries.map((entry) => entry.key));
  const matchedTags = [];
  const missingTags = [];
  for (const entry of jobEntries) {
    if (cvSet.has(entry.key)) matchedTags.push(entry.raw);
    else missingTags.push(entry.raw);
  }
  const matchedCount = matchedTags.length;
  const jobTagCount = jobEntries.length;
  const cvTagCount = cvEntries.length;
  const overlapShare = jobTagCount === 0 ? 0 : matchedCount / jobTagCount;
  const overlapPercent = roundPercent(matchedCount, jobTagCount);
  const matches = jobTagCount > 0 && matchedCount * 100 >= jobTagCount * CV_MATCH_THRESHOLD_PERCENT;
  const needsVariantConfirm = jobTagCount === 0 || matchedCount * 100 < jobTagCount * CV_VARIANT_CONFIRM_THRESHOLD_PERCENT;
  return {
    matches,
    overlapShare,
    overlapPercent,
    threshold: CV_MATCH_THRESHOLD_PERCENT / 100,
    thresholdPercent: CV_MATCH_THRESHOLD_PERCENT,
    needsVariantConfirm,
    variantConfirmThresholdPercent: CV_VARIANT_CONFIRM_THRESHOLD_PERCENT,
    matchedCount,
    jobTagCount,
    cvTagCount,
    matchedTags,
    missingTags,
  };
}

function cleanOptionalId(value, label, max = 128) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return trimmed;
}

function parseCandidates(rawCandidates) {
  if (!Array.isArray(rawCandidates)) throw new UserError('candidates must be a list.');
  return rawCandidates.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new UserError(`candidates[${idx}] must be an object.`);
    }
    const cvId = cleanOptionalId(item.cvId, `candidates[${idx}].cvId`, 128);
    if (!cvId) throw new UserError(`candidates[${idx}].cvId is required.`);
    const profileId = cleanOptionalId(item.profileId, `candidates[${idx}].profileId`, 100);
    const cvTitle = cleanOptionalId(item.cvTitle, `candidates[${idx}].cvTitle`, 200);
    if (!Array.isArray(item.tags)) throw new UserError(`candidates[${idx}].tags must be a list of strings.`);
    return { cvId, profileId, cvTitle, tags: item.tags };
  });
}

export function profileTags(profile) {
  if (Array.isArray(profile.tags) && profile.tags.length > 0) return profile.tags;
  return Array.isArray(profile.search?.keywords) ? profile.search.keywords : [];
}

function loadProfileCandidates(home) {
  const doc = readDocument(home, 'profiles');
  const profiles = Array.isArray(doc.profiles) ? doc.profiles : [];
  return profiles.map((profile) => ({
    cvId: profile.cvId,
    profileId: profile.id,
    cvTitle: profile.cvTitle ?? null,
    tags: profileTags(profile),
  }));
}

function findJob(jobsDoc, jobId) {
  if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
    throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  }
  const job = Object.hasOwn(jobsDoc.jobs, jobId) ? jobsDoc.jobs[jobId] : createDuplicateIndex(jobsDoc.jobs).alternateOf(jobId);
  if (!job) throw new UserError(`Job "${jobId}" was not found in jobs.json.`);
  return job;
}

function jobAffinity(candidate, job) {
  if (!job || !candidate.profileId) return 0;
  if (job.selectedProfileId && candidate.profileId === job.selectedProfileId) return 2;
  if (Array.isArray(job.profileIds) && job.profileIds.includes(candidate.profileId)) return 1;
  return 0;
}

function compareEvaluated(a, b, job) {
  const shareDiff = b.matchedCount * a.jobTagCount - a.matchedCount * b.jobTagCount;
  if (shareDiff !== 0) return shareDiff;
  if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
  const affinityDiff = jobAffinity(b, job) - jobAffinity(a, job);
  if (affinityDiff !== 0) return affinityDiff;
  return a.cvId.localeCompare(b.cvId);
}

function evaluateDecision(home, input, job) {
  const resolvedJobId = job ? job.id : null;

  let jobTags;
  let jobTagSource;
  if (input.jobTags !== undefined) {
    if (!Array.isArray(input.jobTags)) throw new UserError('jobTags must be a list of strings.');
    jobTags = input.jobTags;
    jobTagSource = 'input';
  } else {
    if (!job) throw new UserError('jobTags must be a list of strings, or give the jobId of a saved job so cv-apply ranks its tags.');
    const ranked = extractJobTags({ title: job.title, description: readDescriptionText(home, job) });
    jobTags = ranked.tags;
    jobTagSource = ranked.descriptionUsed ? 'job-description' : 'job-title';
  }
  const jobEntries = parseTagList(jobTags, 'jobTags');
  const tagInfo = {
    jobTags: jobEntries.map((entry) => entry.raw),
    jobTagSource,
    descriptionUsed: jobTagSource === 'job-description',
  };
  const candidates = Object.prototype.hasOwnProperty.call(input, 'candidates') && input.candidates !== undefined
    ? parseCandidates(input.candidates)
    : loadProfileCandidates(home);

  const evaluated = candidates.map((candidate) => {
    const score = matchCvTags({ cvTags: candidate.tags, jobTags });
    return {
      cvId: candidate.cvId,
      profileId: candidate.profileId,
      cvTitle: candidate.cvTitle,
      ...score,
    };
  });

  const ranked = [...evaluated].sort((a, b) => compareEvaluated(a, b, job));
  const best = ranked[0] ?? null;

  if (jobEntries.length > 0 && best && best.matches) {
    return {
      decision: `use ${best.cvId}`,
      action: 'use',
      cvId: best.cvId,
      profileId: best.profileId,
      jobId: resolvedJobId,
      ...tagInfo,
      overlapShare: best.overlapShare,
      overlapPercent: best.overlapPercent,
      threshold: CV_MATCH_THRESHOLD_PERCENT / 100,
      thresholdPercent: CV_MATCH_THRESHOLD_PERCENT,
      matchedTags: best.matchedTags,
      missingTags: best.missingTags,
      candidates: ranked,
    };
  }

  const variantAction = !best || best.needsVariantConfirm ? 'needs-variant-confirm' : 'needs-variant';
  return {
    decision: variantAction,
    action: variantAction,
    cvId: null,
    profileId: null,
    jobId: resolvedJobId,
    ...tagInfo,
    bestCandidate: best,
    threshold: CV_MATCH_THRESHOLD_PERCENT / 100,
    thresholdPercent: CV_MATCH_THRESHOLD_PERCENT,
    variantConfirmThresholdPercent: CV_VARIANT_CONFIRM_THRESHOLD_PERCENT,
    candidates: ranked,
  };
}

function cvDecisionRecord(result, job, now) {
  const best = result.action === 'use' ? result : result.bestCandidate;
  return {
    action: result.action,
    cvId: result.cvId,
    profileId: result.profileId,
    overlapPercent: best ? best.overlapPercent : null,
    jobTags: result.jobTags,
    jobTagSource: result.jobTagSource,
    jobTitle: job.title ?? null,
    descriptionSha256: job.descriptionSha256 ?? null,
    decidedAt: now,
  };
}

export function decideCvForJob(home, input, { jobId: positionalJobId = null, now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The cv decide input must be a JSON object.');
  }
  const posId = cleanOptionalId(positionalJobId, 'jobId', 100);
  const bodyId = cleanOptionalId(input.jobId, 'jobId', 100);
  if (posId && bodyId && posId !== bodyId) {
    throw new UserError('Positional jobId and stdin jobId do not match.');
  }
  const requestedJobId = posId ?? bodyId;
  if (!requestedJobId) return { ...evaluateDecision(home, input, null), saved: false };

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJob(jobsDoc, requestedJobId);
    const result = evaluateDecision(home, input, job);
    job.cvDecision = cvDecisionRecord(result, job, now);
    writeDocument(home, 'jobs', jobsDoc);
    return { ...result, saved: true };
  });
}

const VARIANT_ACTIONS = new Set(['needs-variant', 'needs-variant-confirm']);

export function currentCvDecision(job) {
  const decision = job.cvDecision;
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null;
  if (decision.jobTitle !== (job.title ?? null) || decision.descriptionSha256 !== (job.descriptionSha256 ?? null)) return null;
  return decision;
}

export function tailoredCopyReviewed(profile) {
  const review = profile.review;
  return Boolean(review) && (review.verdict === 'passed' || review.verdict === 'flagged') && review.protectedFieldsMatch === true;
}

function reviewReason(profile) {
  return `Tailored CV profile ${profile.id} needs a passed or flagged review with protectedFieldsMatch: true.`;
}

function variantReason(job, profile, decision) {
  if (profile.basedOnCvId) {
    return `Tailored CV profile ${profile.id} does not reach ${CV_MATCH_THRESHOLD_PERCENT}% on the saved job tags of ${job.id}; run cv decide ${job.id} again with list_cvs candidates, or save the copy's tags with profile upsert and run job select ${job.id} --profile ${profile.id} again.`;
  }
  const best = typeof decision.overlapPercent === 'number' ? `, best ${decision.overlapPercent}%` : '';
  return `No CV matched ${job.id} at ${CV_MATCH_THRESHOLD_PERCENT}% or more (saved decision ${decision.action}${best}); make a tailored copy for it and select the job with the copy's profile, or apply by hand and record it with apply record.`;
}

export function cvDecisionGate(job, profile) {
  if (!profile) return { ok: false, reason: `Shortlist the job first with job select ${job.id} --profile <id>.` };
  const decision = currentCvDecision(job);
  if (!decision) {
    return { ok: false, reason: `Run cv decide ${job.id} again; its saved result is missing or older than the job's title or description.` };
  }
  if (VARIANT_ACTIONS.has(decision.action)) {
    if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) return { ok: false, reason: reviewReason(profile) };
    return { ok: false, reason: variantReason(job, profile, decision) };
  }
  if (decision.action !== 'use') {
    return { ok: false, reason: `The saved CV decision for ${job.id} is ${decision.action ?? 'not use'}, not use.` };
  }
  if (decision.cvId !== profile.cvId) {
    return { ok: false, reason: `The saved CV decision chose ${decision.cvId}, not ${profile.cvId} of profile ${profile.id}.` };
  }
  if (typeof decision.overlapPercent !== 'number' || decision.overlapPercent < CV_MATCH_THRESHOLD_PERCENT) {
    return { ok: false, reason: `The saved CV match is ${decision.overlapPercent ?? 0}%, below ${CV_MATCH_THRESHOLD_PERCENT}%.` };
  }
  if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) return { ok: false, reason: reviewReason(profile) };
  return { ok: true, reason: null };
}

export function recheckTailoredCopy(job, profile, now = new Date().toISOString()) {
  if (!profile || !profile.basedOnCvId || typeof profile.cvId !== 'string' || !profile.cvId || !tailoredCopyReviewed(profile)) return false;
  const decision = currentCvDecision(job);
  if (!decision || (decision.action === 'use' && decision.cvId === profile.cvId)) return false;
  if (!Array.isArray(decision.jobTags) || decision.jobTags.length === 0) return false;
  if (!Array.isArray(profile.tags) || profile.tags.length === 0) return false;
  const score = matchCvTags({ cvTags: profile.tags, jobTags: decision.jobTags });
  if (!score.matches) return false;
  job.cvDecision = cvDecisionRecord(
    { action: 'use', cvId: profile.cvId, profileId: profile.id, overlapPercent: score.overlapPercent, jobTags: decision.jobTags, jobTagSource: decision.jobTagSource ?? null },
    job,
    now,
  );
  return true;
}
