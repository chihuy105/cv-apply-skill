import { createHash } from 'node:crypto';
import { createDuplicateIndex } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { canonicalTagKey, extractJobTags, isRoleTag, normalizeTag } from './job-tags.mjs';
import { readLocalCv } from './local-cv.mjs';
import { readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { isLocalCvId } from './settings.mjs';
import { UserError, readDocument, withLock, writeDocument } from './store.mjs';
import { unconfirmedCountryReason } from './board-presets.mjs';

export { normalizeTag };

export const CV_MATCH_RULES_VERSION = 2;
export const CV_MATCH_THRESHOLD_PERCENT = 60;
export const CV_VARIANT_CONFIRM_THRESHOLD_PERCENT = 20;
export const UNATTENDED_MATCH_PERCENT = 75;

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function trimmedNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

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

function parseMustHaveGroups(value) {
  if (!Array.isArray(value)) throw new UserError('mustHaveGroups must be a list of tag lists.');
  return value.map((group, idx) => parseTagList(group, `mustHaveGroups[${idx}]`));
}

function parseStringList(value, label) {
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list of strings.`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') throw new UserError(`Each ${label} entry must be a string.`);
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function canonicalTagKeys(tags) {
  if (!Array.isArray(tags)) return [];
  const keys = new Set();
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const key = canonicalTagKey(tag.trim());
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

function canonicalMustHaveGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const normalized = [];
  const seen = new Set();
  for (const group of groups) {
    const keys = canonicalTagKeys(group);
    if (keys.length === 0) continue;
    const id = keys.join('|');
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(keys);
  }
  return normalized.sort((a, b) => a.join('|').localeCompare(b.join('|')));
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
  const mustHaveTagEntries = input.mustHaveTags !== undefined ? parseTagList(input.mustHaveTags, 'mustHaveTags') : [];
  const mustHaveGroupEntries = input.mustHaveGroups !== undefined ? parseMustHaveGroups(input.mustHaveGroups) : [];
  const unverifiedRequirements = input.unverifiedRequirements !== undefined ? parseStringList(input.unverifiedRequirements, 'unverifiedRequirements') : [];
  const tagSource = input.tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
  const countryRuleUnconfirmed = input.countryRuleUnconfirmed === true;
  const countryRuleReason = typeof input.countryRuleReason === 'string' && input.countryRuleReason.trim() ? input.countryRuleReason.trim() : null;

  const cvSet = new Set(cvEntries.map((entry) => entry.key));
  const matchedTags = [];
  const missingTags = [];
  for (const entry of jobEntries) {
    if (cvSet.has(entry.key)) matchedTags.push(entry.raw);
    else missingTags.push(entry.raw);
  }
  const matchedSkills = matchedTags.filter((tag) => !isRoleTag(tag));
  const matchedRoles = matchedTags.filter((tag) => isRoleTag(tag));
  const missingSkills = missingTags.filter((tag) => !isRoleTag(tag));

  const effectiveGroups = [];
  const seenGroupIds = new Set();
  const keysInGroups = new Set();
  for (const group of mustHaveGroupEntries) {
    if (group.length === 0) continue;
    const id = group.map((entry) => entry.key).sort().join('|');
    if (seenGroupIds.has(id)) continue;
    seenGroupIds.add(id);
    effectiveGroups.push(group);
    for (const entry of group) keysInGroups.add(entry.key);
  }
  for (const entry of mustHaveTagEntries) {
    if (keysInGroups.has(entry.key)) continue;
    if (seenGroupIds.has(entry.key)) continue;
    seenGroupIds.add(entry.key);
    effectiveGroups.push([entry]);
  }

  const mustHaveTags = [];
  const seenMustHaveTag = new Set();
  const missingMustHaves = [];
  for (const group of effectiveGroups) {
    for (const entry of group) {
      if (!seenMustHaveTag.has(entry.key)) {
        seenMustHaveTag.add(entry.key);
        mustHaveTags.push(entry.raw);
      }
    }
    if (!group.some((entry) => cvSet.has(entry.key))) {
      missingMustHaves.push(group.length === 1 ? group[0].raw : group.map((entry) => entry.raw).join(' or '));
    }
  }
  const mustHaveGroups = effectiveGroups.map((group) => group.map((entry) => entry.raw));

  const matchedCount = matchedTags.length;
  const jobTagCount = jobEntries.length;
  const cvTagCount = cvEntries.length;
  const overlapShare = jobTagCount === 0 ? 0 : matchedCount / jobTagCount;
  const overlapPercent = roundPercent(matchedCount, jobTagCount);
  const matches = jobTagCount > 0 && matchedCount * 100 >= jobTagCount * CV_MATCH_THRESHOLD_PERCENT;
  const needsVariantConfirm = jobTagCount === 0 || matchedCount * 100 < jobTagCount * CV_VARIANT_CONFIRM_THRESHOLD_PERCENT;
  const genericOnly = matchedCount > 0 && matchedSkills.length === 0;
  const keywordOnlySkills = tagSource === 'search-keywords' && matchedSkills.length > 0;
  const reviewReasons = [];
  if (genericOnly) {
    reviewReasons.push(`Only generic role tags matched (${matchedRoles.join(', ')}) with no specific supporting skills.`);
  }
  if (missingMustHaves.length > 0) {
    reviewReasons.push(`Missing must-have skills: ${missingMustHaves.join(', ')}.`);
  }
  if (unverifiedRequirements.length > 0) {
    reviewReasons.push(`Unverified must-have requirements: ${unverifiedRequirements.join('; ')}.`);
  }
  if (keywordOnlySkills) {
    reviewReasons.push('Matched skills came only from search keywords because the profile has no saved CV tags.');
  }
  if (countryRuleUnconfirmed) {
    reviewReasons.push(countryRuleReason ?? unconfirmedCountryReason(null));
  }
  const needsReview = genericOnly || missingMustHaves.length > 0 || unverifiedRequirements.length > 0 || keywordOnlySkills || countryRuleUnconfirmed;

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
    matchedSkills,
    matchedRoles,
    missingTags,
    missingSkills,
    mustHaveTags,
    mustHaveGroups,
    missingMustHaves,
    unverifiedRequirements,
    genericOnly,
    keywordOnlySkills,
    needsReview,
    reviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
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
    const cvRevision = cleanOptionalId(item.cvRevision, `candidates[${idx}].cvRevision`, 200);
    const cvUpdatedAt = cleanOptionalId(item.cvUpdatedAt, `candidates[${idx}].cvUpdatedAt`, 200);
    const updatedAt = cleanOptionalId(item.updatedAt, `candidates[${idx}].updatedAt`, 200);
    let tagSource = 'cv-tags';
    if (item.tagSource !== undefined && item.tagSource !== null) {
      if (item.tagSource !== 'cv-tags' && item.tagSource !== 'search-keywords') {
        throw new UserError(`candidates[${idx}].tagSource must be "cv-tags" or "search-keywords".`);
      }
      tagSource = item.tagSource;
    }
    if (!Array.isArray(item.tags)) throw new UserError(`candidates[${idx}].tags must be a list of strings.`);
    return { cvId, profileId, cvTitle, tags: item.tags, tagSource, cvRevision, cvUpdatedAt, updatedAt };
  });
}

export function profileTags(profile) {
  if (Array.isArray(profile?.tags) && profile.tags.length > 0) return profile.tags;
  if (profile?.basedOnCvId) return [];
  return Array.isArray(profile?.search?.keywords) ? profile.search.keywords : [];
}

function profileTagSource(profile) {
  if (Array.isArray(profile?.tags) && profile.tags.length > 0) return 'cv-tags';
  if (profile?.basedOnCvId) return 'cv-tags';
  return 'search-keywords';
}

export function cvRevisionOf(home, candidate, profile) {
  const cvId = candidate?.cvId ?? profile?.cvId ?? '';
  const explicitRev = trimmedNonEmpty(candidate?.cvRevision)
    ?? trimmedNonEmpty(candidate?.cvUpdatedAt)
    ?? trimmedNonEmpty(candidate?.updatedAt)
    ?? trimmedNonEmpty(profile?.cvUpdatedAt);
  if (isLocalCvId(cvId)) {
    const local = home ? readLocalCv(home, cvId) : null;
    return local ? `local:${local.sha256}` : 'local:missing';
  }
  if (profile) {
    let pdfPart = 'pdf:none';
    let generatedUpdatedAt = null;
    if (profile.pdf?.autoGenerate === true) {
      const gen = home ? readGeneratedPdf(home, cvId) : null;
      if (gen) {
        generatedUpdatedAt = gen.generated.cvUpdatedAt;
        pdfPart = `generated:${gen.generated.cvUpdatedAt}:${gen.sha256}`;
      } else {
        pdfPart = 'generated:none';
      }
    } else if (profile.pdf?.ownPdf) {
      const own = home ? readOwnPdf(home, profile) : null;
      pdfPart = own?.ok ? `own:${own.sha256}` : `own:${own?.code ?? 'missing'}`;
    }
    if (explicitRev && (!generatedUpdatedAt || explicitRev !== generatedUpdatedAt)) {
      return `remote:${explicitRev}|${pdfPart}`;
    }
    return pdfPart;
  }
  if (explicitRev) return `remote:${explicitRev}`;
  if (home && cvId) {
    const gen = readGeneratedPdf(home, cvId);
    if (gen) return `generated:${gen.generated.cvUpdatedAt}:${gen.sha256}`;
  }
  return 'remote:unversioned';
}

function profileCandidateSignatures(home, profilesDoc) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  return [...profiles]
    .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')) || String(a?.cvId ?? '').localeCompare(String(b?.cvId ?? '')))
    .map((profile) => ({
      id: profile.id,
      cvId: profile.cvId,
      tags: canonicalTagKeys(profileTags(profile)),
      tagSource: profileTagSource(profile),
      cvRevision: cvRevisionOf(home, null, profile),
    }));
}

export function profilesFingerprint(home, profilesDoc) {
  return sha256Text(JSON.stringify({
    rulesVersion: CV_MATCH_RULES_VERSION,
    profiles: profileCandidateSignatures(home, profilesDoc),
  }));
}

function findLocalProfileForCandidate(profiles, candidate) {
  if (!Array.isArray(profiles) || !candidate) return null;
  if (candidate.profileId) {
    const exact = profiles.find((p) => p && p.id === candidate.profileId && p.cvId === candidate.cvId);
    if (exact) return exact;
  }
  return profiles.find((p) => p && p.cvId === candidate.cvId) ?? null;
}

function candidateSignature(home, candidate, rawProfiles) {
  const localProfile = findLocalProfileForCandidate(rawProfiles, candidate);
  return {
    cvId: candidate.cvId,
    profileId: candidate.profileId ?? null,
    tags: canonicalTagKeys(candidate.tags),
    tagSource: candidate.tagSource ?? 'cv-tags',
    cvRevision: cvRevisionOf(home, candidate, localProfile),
  };
}

function sortedProfileIds(job) {
  if (!Array.isArray(job?.profileIds)) return [];
  const ids = new Set();
  for (const id of job.profileIds) {
    if (typeof id === 'string' && id.trim()) ids.add(id.trim());
  }
  return [...ids].sort();
}

export function cvDecisionFingerprint({
  jobTitle = null,
  descriptionSha256 = null,
  jobTagSource = null,
  inputJobTags = null,
  inputMustHaveTags = null,
  inputMustHaveGroups = null,
  candidateSource = 'profiles',
  candidates = [],
  localProfiles = [],
  profileIds = [],
  countryRule = null,
} = {}) {
  const isInputJob = jobTagSource === 'input';
  const normalizedCandidates = candidateSource === 'profiles'
    ? localProfiles
    : [...candidates].sort((a, b) => (
      String(a.cvId).localeCompare(String(b.cvId))
      || String(a.profileId ?? '').localeCompare(String(b.profileId ?? ''))
      || String(a.cvRevision).localeCompare(String(b.cvRevision))
    ));
  return sha256Text(JSON.stringify({
    rulesVersion: CV_MATCH_RULES_VERSION,
    jobTitle: jobTitle ?? null,
    descriptionSha256: descriptionSha256 ?? null,
    jobTagSource: jobTagSource ?? null,
    inputJobTags: isInputJob ? canonicalTagKeys(inputJobTags) : null,
    inputMustHaveTags: isInputJob ? canonicalTagKeys(inputMustHaveTags) : null,
    inputMustHaveGroups: isInputJob ? canonicalMustHaveGroups(inputMustHaveGroups) : null,
    candidateSource,
    profileIds: [...new Set((profileIds ?? []).filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].sort(),
    candidates: normalizedCandidates,
    localProfiles,
    ...(countryRule !== null ? { countryRule } : {}),
  }));
}

function loadProfileCandidates(profilesDoc) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  return profiles.map((profile) => ({
    cvId: profile.cvId,
    profileId: profile.id,
    cvTitle: profile.cvTitle ?? null,
    tags: profileTags(profile),
    tagSource: profileTagSource(profile),
    cvRevision: null,
    cvUpdatedAt: profile.cvUpdatedAt ?? null,
    updatedAt: null,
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
  const reviewDiff = (a.needsReview ? 1 : 0) - (b.needsReview ? 1 : 0);
  if (reviewDiff !== 0) return reviewDiff;
  if (b.matchedSkills.length !== a.matchedSkills.length) return b.matchedSkills.length - a.matchedSkills.length;
  if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
  const affinityDiff = jobAffinity(b, job) - jobAffinity(a, job);
  if (affinityDiff !== 0) return affinityDiff;
  return a.cvId.localeCompare(b.cvId);
}

function isBrokenLocalRevision(rev) {
  if (typeof rev !== 'string') return true;
  if (rev === 'local:missing' || rev === 'generated:none' || rev === 'remote:unversioned') return true;
  if (rev.startsWith('own:') && !/^own:[0-9a-f]{64}$/.test(rev)) return true;
  return false;
}

function evaluateDecision(home, input, job, { profilesDoc = null } = {}) {
  const resolvedJobId = job ? job.id : null;
  const resolvedProfilesDoc = profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: [] });
  const rawProfiles = Array.isArray(resolvedProfilesDoc?.profiles) ? resolvedProfilesDoc.profiles : [];
  const localProfiles = profileCandidateSignatures(home, resolvedProfilesDoc);
  const pFingerprint = profilesFingerprint(home, resolvedProfilesDoc);

  let jobTags;
  let mustHaveTags = [];
  let mustHaveGroups = [];
  let unverifiedRequirements = [];
  let jobTagSource;
  if (input.jobTags !== undefined) {
    if (!Array.isArray(input.jobTags)) throw new UserError('jobTags must be a list of strings.');
    jobTags = input.jobTags;
    mustHaveTags = input.mustHaveTags !== undefined ? parseTagList(input.mustHaveTags, 'mustHaveTags').map((entry) => entry.raw) : [];
    mustHaveGroups = input.mustHaveGroups !== undefined ? parseMustHaveGroups(input.mustHaveGroups).map((group) => group.map((entry) => entry.raw)) : [];
    unverifiedRequirements = input.unverifiedRequirements !== undefined ? parseStringList(input.unverifiedRequirements, 'unverifiedRequirements') : [];
    jobTagSource = 'input';
  } else {
    if (!job) throw new UserError('jobTags must be a list of strings, or give the jobId of a saved job so cv-apply ranks its tags.');
    const ranked = extractJobTags({ title: job.title, description: readDescriptionText(home, job) });
    jobTags = ranked.tags;
    mustHaveTags = ranked.mustHaveTags;
    mustHaveGroups = ranked.mustHaveGroups;
    unverifiedRequirements = ranked.unverifiedRequirements;
    jobTagSource = ranked.descriptionUsed ? 'job-description' : 'job-title';
  }
  const jobEntries = parseTagList(jobTags, 'jobTags');
  const tagInfo = {
    jobTags: jobEntries.map((entry) => entry.raw),
    jobTagSource,
    descriptionUsed: jobTagSource === 'job-description',
    mustHaveTags,
    mustHaveGroups,
    unverifiedRequirements,
  };
  const explicitCandidates = Object.prototype.hasOwnProperty.call(input, 'candidates') && input.candidates !== undefined;
  const candidateSource = explicitCandidates ? 'input' : 'profiles';
  const candidates = explicitCandidates
    ? parseCandidates(input.candidates)
    : loadProfileCandidates(resolvedProfilesDoc);

  const countryRule = job?.countryRule ?? null;
  const countryRuleUnconfirmed = countryRule === 'unconfirmed';
  const countryRuleReason = countryRuleUnconfirmed ? unconfirmedCountryReason(job) : null;

  const candidateSignatures = candidates.map((candidate) => candidateSignature(home, candidate, rawProfiles));
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? tagInfo.jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    candidateSource,
    candidates: candidateSignatures,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
  });

  const evaluated = candidates.map((candidate, index) => {
    const score = matchCvTags({
      cvTags: candidate.tags,
      jobTags,
      mustHaveTags,
      mustHaveGroups,
      unverifiedRequirements,
      tagSource: candidate.tagSource ?? 'cv-tags',
      countryRuleUnconfirmed,
      countryRuleReason,
    });
    return {
      cvId: candidate.cvId,
      profileId: candidate.profileId,
      cvTitle: candidate.cvTitle,
      _signature: candidateSignatures[index],
      ...score,
    };
  });

  const rankedWithSig = [...evaluated].sort((a, b) => compareEvaluated(a, b, job));
  const bestWithSig = rankedWithSig[0] ?? null;
  const chosenCandidate = bestWithSig ? bestWithSig._signature : null;
  const ranked = rankedWithSig.map(({ _signature, ...rest }) => rest);
  const best = ranked[0] ?? null;

  let unverifiedExternalCandidate = false;
  if (candidateSource === 'input' && best && chosenCandidate) {
    const localMatch = (best.profileId ? localProfiles.find((p) => p.id === best.profileId && p.cvId === best.cvId) : null)
      ?? localProfiles.find((p) => p.cvId === best.cvId)
      ?? null;
    if (
      !localMatch
      || JSON.stringify(localMatch.tags) !== JSON.stringify(chosenCandidate.tags)
      || localMatch.cvRevision !== chosenCandidate.cvRevision
      || isBrokenLocalRevision(localMatch.cvRevision)
    ) {
      unverifiedExternalCandidate = true;
    }
  }

  const sharedMeta = {
    candidateSource,
    chosenCandidate,
    unverifiedExternalCandidate,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint,
    profilesFingerprint: pFingerprint,
    matchedTags: best ? best.matchedTags : [],
    matchedSkills: best ? best.matchedSkills : [],
    matchedRoles: best ? best.matchedRoles : [],
    missingTags: best ? best.missingTags : [],
    missingSkills: best ? best.missingSkills : [],
    missingMustHaves: best ? best.missingMustHaves : [],
    genericOnly: best ? best.genericOnly : false,
    keywordOnlySkills: best ? best.keywordOnlySkills : false,
    needsReview: best ? (best.needsReview || countryRuleUnconfirmed) : countryRuleUnconfirmed,
    reviewReasons: best ? best.reviewReasons : (countryRuleUnconfirmed ? [countryRuleReason] : []),
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
  };

  if (jobEntries.length > 0 && best && best.matches) {
    return {
      decision: `use ${best.cvId}`,
      action: 'use',
      cvId: best.cvId,
      profileId: best.profileId,
      jobId: resolvedJobId,
      ...tagInfo,
      ...sharedMeta,
      overlapShare: best.overlapShare,
      overlapPercent: best.overlapPercent,
      threshold: CV_MATCH_THRESHOLD_PERCENT / 100,
      thresholdPercent: CV_MATCH_THRESHOLD_PERCENT,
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
    ...sharedMeta,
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
    matchedTags: best ? best.matchedTags : [],
    matchedSkills: best ? best.matchedSkills : [],
    matchedRoles: best ? best.matchedRoles : [],
    missingTags: best ? best.missingTags : [],
    missingSkills: best ? best.missingSkills : [],
    mustHaveTags: result.mustHaveTags ?? [],
    mustHaveGroups: result.mustHaveGroups ?? [],
    missingMustHaves: best ? best.missingMustHaves : [],
    unverifiedRequirements: result.unverifiedRequirements ?? [],
    genericOnly: best ? best.genericOnly : false,
    keywordOnlySkills: best ? best.keywordOnlySkills : false,
    unverifiedExternalCandidate: Boolean(result.unverifiedExternalCandidate),
    needsReview: best ? best.needsReview : Boolean(result.needsReview),
    reviewReasons: best ? best.reviewReasons : (Array.isArray(result.reviewReasons) ? result.reviewReasons : []),
    ...(result.countryRuleUnconfirmed === true || job?.countryRule === 'unconfirmed' ? { countryRuleUnconfirmed: true } : {}),
    candidateSource: result.candidateSource ?? 'profiles',
    chosenCandidate: result.chosenCandidate ?? null,
    profileIds: sortedProfileIds(job),
    selectedProfileId: job?.selectedProfileId ?? null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: result.fingerprint,
    profilesFingerprint: result.profilesFingerprint,
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    decidedAt: now,
  };
}

export function buildCvDecisionRecord(home, profilesDoc, job, overrides = {}, now = new Date().toISOString()) {
  const resolvedProfilesDoc = profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: [] });
  const rawProfiles = Array.isArray(resolvedProfilesDoc?.profiles) ? resolvedProfilesDoc.profiles : [];
  const localProfiles = profileCandidateSignatures(home, resolvedProfilesDoc);
  const pFingerprint = profilesFingerprint(home, resolvedProfilesDoc);
  const jobTags = Array.isArray(overrides.jobTags) ? overrides.jobTags : [];
  const jobTagSource = overrides.jobTagSource ?? 'job-description';
  const mustHaveTags = Array.isArray(overrides.mustHaveTags) ? overrides.mustHaveTags : [];
  const mustHaveGroups = Array.isArray(overrides.mustHaveGroups) ? overrides.mustHaveGroups : [];
  const unverifiedRequirements = Array.isArray(overrides.unverifiedRequirements) ? overrides.unverifiedRequirements : [];
  const candidateSource = overrides.candidateSource ?? 'profiles';
  const rawProfile = rawProfiles.find((p) => (
    (overrides.profileId ? p.id === overrides.profileId : true)
    && (overrides.cvId ? p.cvId === overrides.cvId : true)
  )) ?? null;
  const chosenCandidate = overrides.chosenCandidate !== undefined
    ? overrides.chosenCandidate
    : (overrides.cvId
      ? candidateSignature(
          home,
          {
            cvId: overrides.cvId,
            profileId: overrides.profileId ?? rawProfile?.id ?? null,
            tags: overrides.cvTags ?? (rawProfile ? profileTags(rawProfile) : []),
            tagSource: overrides.tagSource ?? (rawProfile ? profileTagSource(rawProfile) : 'cv-tags'),
            cvRevision: overrides.cvRevision ?? null,
            cvUpdatedAt: overrides.cvUpdatedAt ?? rawProfile?.cvUpdatedAt ?? null,
          },
          rawProfiles,
        )
      : null);
  const candidates = candidateSource === 'profiles'
    ? localProfiles
    : (Array.isArray(overrides.candidates)
      ? overrides.candidates.map((c) => candidateSignature(home, c, rawProfiles))
      : (chosenCandidate ? [chosenCandidate] : []));
  const countryRule = overrides.countryRule !== undefined ? overrides.countryRule : (job?.countryRule ?? null);
  const countryRuleUnconfirmed = overrides.countryRuleUnconfirmed !== undefined ? Boolean(overrides.countryRuleUnconfirmed) : countryRule === 'unconfirmed';
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    candidateSource,
    candidates,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
  });
  const matchedTags = overrides.matchedTags ?? jobTags;
  const matchedSkills = overrides.matchedSkills ?? matchedTags.filter((tag) => !isRoleTag(tag));
  const matchedRoles = overrides.matchedRoles ?? matchedTags.filter((tag) => isRoleTag(tag));
  const missingTags = overrides.missingTags ?? [];
  const missingSkills = overrides.missingSkills ?? missingTags.filter((tag) => !isRoleTag(tag));
  const missingMustHaves = overrides.missingMustHaves ?? [];
  const genericOnly = overrides.genericOnly ?? (matchedTags.length > 0 && matchedSkills.length === 0);
  const keywordOnlySkills = overrides.keywordOnlySkills ?? false;
  const needsReview = overrides.needsReview ?? (genericOnly || missingMustHaves.length > 0 || unverifiedRequirements.length > 0 || keywordOnlySkills || countryRuleUnconfirmed);
  const reviewReasons = overrides.reviewReasons ?? (countryRuleUnconfirmed ? [unconfirmedCountryReason(job)] : []);
  const action = overrides.action ?? 'use';
  return {
    action,
    cvId: overrides.cvId !== undefined ? overrides.cvId : (action === 'use' ? (rawProfile?.cvId ?? null) : null),
    profileId: overrides.profileId !== undefined ? overrides.profileId : (action === 'use' ? (rawProfile?.id ?? null) : null),
    overlapPercent: overrides.overlapPercent !== undefined ? overrides.overlapPercent : 100,
    jobTags,
    jobTagSource,
    matchedTags,
    matchedSkills,
    matchedRoles,
    missingTags,
    missingSkills,
    mustHaveTags,
    mustHaveGroups,
    missingMustHaves,
    unverifiedRequirements,
    genericOnly,
    keywordOnlySkills,
    unverifiedExternalCandidate: Boolean(overrides.unverifiedExternalCandidate),
    needsReview,
    reviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
    candidateSource,
    chosenCandidate,
    profileIds: sortedProfileIds(job),
    selectedProfileId: job?.selectedProfileId ?? null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint,
    profilesFingerprint: pFingerprint,
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    decidedAt: overrides.decidedAt ?? now,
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
const HEX64_RE = /^[0-9a-f]{64}$/;

export function currentCvDecision(job, { home = null, profilesDoc = null } = {}) {
  const decision = job?.cvDecision;
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null;
  if (decision.rulesVersion !== CV_MATCH_RULES_VERSION) return null;
  if (typeof decision.fingerprint !== 'string' || !HEX64_RE.test(decision.fingerprint)) return null;
  if (typeof decision.profilesFingerprint !== 'string' || !HEX64_RE.test(decision.profilesFingerprint)) return null;
  if (decision.candidateSource !== 'profiles' && decision.candidateSource !== 'input') return null;
  if (decision.jobTitle !== (job.title ?? null) || decision.descriptionSha256 !== (job.descriptionSha256 ?? null)) return null;
  if ((job.countryRule === 'unconfirmed') !== (decision.countryRuleUnconfirmed === true)) return null;

  const currentProfileIds = sortedProfileIds(job);
  const savedProfileIds = Array.isArray(decision.profileIds)
    ? [...new Set(decision.profileIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].sort()
    : [];
  if (JSON.stringify(currentProfileIds) !== JSON.stringify(savedProfileIds)) return null;

  const currentSelected = job.selectedProfileId ?? null;
  const savedSelected = decision.selectedProfileId ?? null;
  if (currentSelected !== savedSelected && !(decision.action === 'use' && currentSelected !== null && currentSelected === decision.profileId)) {
    return null;
  }

  if (profilesDoc !== null || home !== null) {
    const doc = profilesDoc ?? readDocument(home, 'profiles');
    if (decision.profilesFingerprint !== profilesFingerprint(home, doc)) return null;
    if (decision.candidateSource === 'profiles') {
      const localProfiles = profileCandidateSignatures(home, doc);
      const expectedFingerprint = cvDecisionFingerprint({
        jobTitle: job.title ?? null,
        descriptionSha256: job.descriptionSha256 ?? null,
        jobTagSource: decision.jobTagSource ?? null,
        inputJobTags: decision.jobTagSource === 'input' ? (decision.jobTags ?? []) : null,
        inputMustHaveTags: decision.jobTagSource === 'input' ? (decision.mustHaveTags ?? []) : null,
        inputMustHaveGroups: decision.jobTagSource === 'input' ? (decision.mustHaveGroups ?? []) : null,
        candidateSource: 'profiles',
        candidates: localProfiles,
        localProfiles,
        profileIds: currentProfileIds,
        countryRule: job.countryRule ?? null,
      });
      if (decision.fingerprint !== expectedFingerprint) return null;
    }
  }

  return decision;
}

export function resolveCvDecision(home, profilesDoc, job, { now = new Date().toISOString() } = {}) {
  if (!job?.cvDecision || typeof job.cvDecision !== 'object' || Array.isArray(job.cvDecision)) {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'missing' };
  }
  const current = currentCvDecision(job, { home, profilesDoc });
  if (current) {
    return { decision: current, fresh: true, recomputed: false, staleReason: null };
  }
  const stale = job.cvDecision;
  const jobChanged = stale.jobTitle !== (job.title ?? null) || stale.descriptionSha256 !== (job.descriptionSha256 ?? null);
  const desc = home ? readDescriptionText(home, job) : null;
  if (jobChanged && desc === null) {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'job-changed' };
  }
  if (jobChanged && stale.candidateSource === 'input') {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'job-changed' };
  }

  let result;
  if (!jobChanged && stale.jobTagSource === 'input' && Array.isArray(stale.jobTags)) {
    result = evaluateDecision(
      home,
      {
        jobTags: stale.jobTags,
        ...(Array.isArray(stale.mustHaveTags) && stale.mustHaveTags.length > 0 ? { mustHaveTags: stale.mustHaveTags } : {}),
        ...(Array.isArray(stale.mustHaveGroups) && stale.mustHaveGroups.length > 0 ? { mustHaveGroups: stale.mustHaveGroups } : {}),
        ...(Array.isArray(stale.unverifiedRequirements) && stale.unverifiedRequirements.length > 0 ? { unverifiedRequirements: stale.unverifiedRequirements } : {}),
      },
      job,
      { profilesDoc },
    );
  } else if (desc !== null) {
    result = evaluateDecision(home, {}, job, { profilesDoc });
  } else if (!jobChanged && Array.isArray(stale.jobTags) && stale.jobTags.length > 0) {
    result = evaluateDecision(home, { jobTags: stale.jobTags }, job, { profilesDoc });
  } else {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'stale' };
  }

  return {
    decision: cvDecisionRecord(result, job, now),
    fresh: true,
    recomputed: true,
    staleReason: jobChanged ? 'job-changed' : 'stale',
  };
}

export function recomputeCvDecision(home, jobId, { now = new Date().toISOString() } = {}) {
  return withLock(home, () => {
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJob(jobsDoc, jobId);
    const resolved = resolveCvDecision(home, profilesDoc, job, { now });
    if (resolved.recomputed && resolved.decision) {
      job.cvDecision = resolved.decision;
      writeDocument(home, 'jobs', jobsDoc);
    }
    return { ...resolved, jobId: job.id };
  });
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

export function cvDecisionGate(job, profile, options = {}) {
  if (!profile) return { ok: false, reason: `Shortlist the job first with job select ${job.id} --profile <id>.` };
  const decision = options.decision !== undefined ? options.decision : currentCvDecision(job, options);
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

export function unattendedMatchIssue(decision, thresholdPercent = UNATTENDED_MATCH_PERCENT) {
  const overlap = decision && typeof decision.overlapPercent === 'number' ? decision.overlapPercent : null;
  if (overlap === null || overlap < thresholdPercent) {
    return `Unattended sending needs a CV match of ${thresholdPercent}% or more; the saved match is ${overlap ?? 0}%.`;
  }
  if (decision.needsReview === true) {
    const reasons = Array.isArray(decision.reviewReasons) && decision.reviewReasons.length > 0
      ? decision.reviewReasons.join(' ')
      : 'The CV match needs human review.';
    return `Unattended sending paused for review: ${reasons} Apply to this job with the user.`;
  }
  if (decision.unverifiedExternalCandidate === true) {
    return 'Unattended sending paused for review: The saved external candidate match could not be verified against the current local profile and CV revision; refresh with cv decide or apply to this job with the user.';
  }
  return null;
}

export function recheckTailoredCopy(job, profile, optionsOrNow = new Date().toISOString()) {
  const options = typeof optionsOrNow === 'string'
    ? { now: optionsOrNow, home: null, profilesDoc: null }
    : (optionsOrNow ?? {});
  const now = options.now ?? new Date().toISOString();
  const home = options.home ?? null;
  const profilesDoc = options.profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: profile ? [profile] : [] });

  if (!profile || !profile.basedOnCvId || typeof profile.cvId !== 'string' || !profile.cvId || !tailoredCopyReviewed(profile)) return false;
  const decision = currentCvDecision(job, { home, profilesDoc });
  if (!decision || (decision.action === 'use' && decision.cvId === profile.cvId)) return false;
  if (!Array.isArray(decision.jobTags) || decision.jobTags.length === 0) return false;
  if (!Array.isArray(profile.tags) || profile.tags.length === 0) return false;

  const mustHaveTags = Array.isArray(decision.mustHaveTags) ? decision.mustHaveTags : [];
  const mustHaveGroups = Array.isArray(decision.mustHaveGroups) ? decision.mustHaveGroups : [];
  const unverifiedRequirements = Array.isArray(decision.unverifiedRequirements) ? decision.unverifiedRequirements : [];
  const countryRule = job?.countryRule ?? null;
  const countryRuleUnconfirmed = countryRule === 'unconfirmed';
  const countryRuleReason = countryRuleUnconfirmed ? unconfirmedCountryReason(job) : null;
  const score = matchCvTags({
    cvTags: profile.tags,
    jobTags: decision.jobTags,
    mustHaveTags,
    mustHaveGroups,
    unverifiedRequirements,
    tagSource: 'cv-tags',
    countryRuleUnconfirmed,
    countryRuleReason,
  });
  if (!score.matches) return false;

  const rawProfiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const localProfiles = profileCandidateSignatures(home, profilesDoc);
  const pFingerprint = profilesFingerprint(home, profilesDoc);
  const jobTagSource = decision.jobTagSource ?? 'input';
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? decision.jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    candidateSource: 'profiles',
    candidates: localProfiles,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
  });
  const chosenCandidate = candidateSignature(
    home,
    { cvId: profile.cvId, profileId: profile.id, tags: profile.tags, tagSource: 'cv-tags', cvUpdatedAt: profile.cvUpdatedAt ?? null },
    rawProfiles,
  );
  job.cvDecision = cvDecisionRecord(
    {
      action: 'use',
      cvId: profile.cvId,
      profileId: profile.id,
      jobTags: decision.jobTags,
      jobTagSource,
      mustHaveTags,
      mustHaveGroups,
      unverifiedRequirements,
      candidateSource: 'profiles',
      chosenCandidate,
      unverifiedExternalCandidate: false,
      fingerprint,
      profilesFingerprint: pFingerprint,
      ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
      ...score,
    },
    job,
    now,
  );
  return true;
}
