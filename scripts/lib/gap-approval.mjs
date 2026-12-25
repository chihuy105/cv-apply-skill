import { createHash } from 'node:crypto';
import { systemTimeZone } from './apply-limits.mjs';
import {
  CV_MATCH_THRESHOLD_PERCENT,
  canonicalMissingMustHaveKeys,
  canonicalMustHaveKey,
  canonicalTagKeys,
  cvRevisionOf,
  decideCvForJobInDocs,
  profileTagSource,
  profileTags,
  resolveCvDecision,
  tailoredCopyReviewed,
} from './cv-match.mjs';
import { createDuplicateIndex } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { evaluateFirmLimits } from './firm-limits.mjs';
import { isClearanceRequirement, isWorkPermissionOrResidencyRequirement } from './job-tags.mjs';
import { readLocalCv } from './local-cv.mjs';
import { normalizeCvUpdatedAt, readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { readPriorities } from './priorities.mjs';
import { applicantOf, isLocalCvId } from './settings.mjs';
import { UserError, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';

export { canonicalMissingMustHaveKeys, canonicalMustHaveKey };

const ACCEPTABLE_JOB_RULE_DIMENSIONS = new Set(['minPay', 'employment', 'contract']);
const NON_ACCEPTABLE_FIRM_LIMIT_DIMENSIONS = ['workType', 'country', 'seniority', 'postedWithin', 'level', 'workRights', 'presence'];

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function findJobInDoc(jobsDoc, jobId) {
  if (!jobsDoc?.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
    throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  }
  const job = Object.hasOwn(jobsDoc.jobs, jobId) ? jobsDoc.jobs[jobId] : createDuplicateIndex(jobsDoc.jobs).alternateOf(jobId);
  if (!job) throw new UserError(`Job "${jobId}" was not found in jobs.json.`);
  return job;
}

function isAcceptableJobRuleUnknown(item) {
  if (!item || typeof item !== 'object') return false;
  if (ACCEPTABLE_JOB_RULE_DIMENSIONS.has(item.dimension)) return true;
  if (item.dimension === 'matcher') {
    return Array.isArray(item.unknownFacts)
      && item.unknownFacts.length > 0
      && item.unknownFacts.every((fact) => fact === 'contract length' || fact === 'employment type');
  }
  return false;
}

export function collectAcceptableUnknownRules(firmLimits) {
  const grouped = new Map();
  const addEntry = (key, dimension, ruleId, reason) => {
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { key, dimension, ruleId, reasons: new Set() };
      grouped.set(key, bucket);
    }
    if (typeof reason === 'string' && reason.trim()) {
      bucket.reasons.add(reason.trim());
    }
  };

  const salaryCheck = firmLimits?.checks?.salary;
  if (salaryCheck?.firm && salaryCheck.status === 'unknown') {
    addEntry('salary', 'salary', null, salaryCheck.reason);
  }

  const jobRulesCheck = firmLimits?.checks?.jobRules;
  if (jobRulesCheck?.firm && jobRulesCheck.status === 'unknown') {
    for (const item of Array.isArray(jobRulesCheck.unknowns) ? jobRulesCheck.unknowns : []) {
      if (!isAcceptableJobRuleUnknown(item)) continue;
      const ruleId = typeof item.ruleId === 'string' ? item.ruleId : String(item.ruleId ?? '');
      addEntry(`${ruleId}:${item.dimension}`, item.dimension, ruleId, item.reason);
    }
  }

  return [...grouped.values()]
    .map((bucket) => ({
      key: bucket.key,
      dimension: bucket.dimension,
      ruleId: bucket.ruleId,
      reasons: [...bucket.reasons].sort(),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function collectNonAcceptableBlocks({ job, decision, firmLimits, description }) {
  const blocks = [];
  const add = (reason) => {
    if (typeof reason === 'string' && reason.trim() && !blocks.includes(reason.trim())) {
      blocks.push(reason.trim());
    }
  };

  if (job?.status === 'applied') add(`Job "${job.id}" is already marked applied.`);
  else if (job?.status === 'closed') add(`Job "${job.id}" is closed.`);
  else if (job?.status === 'skipped') add(`Job "${job.id}" is marked skipped.`);

  if (job?.workType === 'onsite') {
    add(`Job "${job.id}" is onsite and cannot use a one-job gap approval.`);
  }
  if (job?.workTypeConflict === true) {
    add(`Job "${job.id}" has a conflicting work type (workTypeConflict) and cannot use a one-job gap approval.`);
  }

  for (const failure of Array.isArray(firmLimits?.failures) ? firmLimits.failures : []) {
    add(failure?.reason || `Firm limit failed (${failure?.dimension ?? 'unknown'}).`);
  }

  for (const dim of NON_ACCEPTABLE_FIRM_LIMIT_DIMENSIONS) {
    const check = firmLimits?.checks?.[dim];
    if (check?.firm && check.status === 'unknown') {
      add(check.reason || `Firm limit "${dim}" is unknown and cannot be bypassed with a gap approval.`);
    }
  }

  const jobRulesCheck = firmLimits?.checks?.jobRules;
  if (jobRulesCheck?.firm && jobRulesCheck.status === 'unknown') {
    const unknowns = Array.isArray(jobRulesCheck.unknowns) ? jobRulesCheck.unknowns : [];
    const disallowed = unknowns.filter((item) => !isAcceptableJobRuleUnknown(item));
    for (const item of disallowed) {
      add(item?.reason || `Rule "${item?.ruleId ?? 'unknown'}" has a non-acceptable unknown (${item?.dimension ?? 'unknown'}).`);
    }
    if (unknowns.length === 0 && jobRulesCheck.reason) {
      add(jobRulesCheck.reason);
    }
  }

  if (decision?.holdKind === 'no-job-tags') {
    add(decision.holdReason || 'No recognizable job tags were extracted from this job.');
  }

  const linesToScan = [];
  for (const item of Array.isArray(decision?.unverifiedRequirements) ? decision.unverifiedRequirements : []) {
    if (typeof item === 'string' && item.trim()) linesToScan.push(item.trim());
  }
  if (typeof job?.title === 'string' && job.title.trim()) {
    linesToScan.push(job.title.trim());
  }
  if (typeof description === 'string' && description.trim()) {
    for (const line of description.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) linesToScan.push(trimmed);
    }
  }

  for (const line of linesToScan) {
    if (isClearanceRequirement(line)) {
      add(`Security clearance or export-control requirement cannot be bypassed: "${line.slice(0, 140)}".`);
    }
  }

  if (firmLimits?.checks?.workRights?.status === 'not-set') {
    for (const line of linesToScan) {
      if (isWorkPermissionOrResidencyRequirement(line)) {
        add(`Work permission, citizenship, or residency requirement cannot be bypassed: "${line.slice(0, 140)}".`);
      }
    }
  }

  return blocks;
}

function currentProfilePdfInfo(home, profile) {
  if (!profile || !profile.cvId) return { pdfSha256: null, generatedCvUpdatedAt: null };
  if (isLocalCvId(profile.cvId)) {
    const local = home ? readLocalCv(home, profile.cvId) : null;
    return { pdfSha256: local?.sha256 ?? null, generatedCvUpdatedAt: null };
  }
  if (profile.pdf?.autoGenerate === true) {
    const gen = home ? readGeneratedPdf(home, profile.cvId) : null;
    const rawUpdatedAt = gen?.generated?.cvUpdatedAt ?? null;
    const generatedCvUpdatedAt = rawUpdatedAt ? (normalizeCvUpdatedAt(rawUpdatedAt) ?? rawUpdatedAt) : null;
    return { pdfSha256: gen?.sha256 ?? null, generatedCvUpdatedAt };
  }
  if (profile.pdf?.ownPdf) {
    const own = home ? readOwnPdf(home, profile) : null;
    return { pdfSha256: own?.ok ? own.sha256 : null, generatedCvUpdatedAt: null };
  }
  return { pdfSha256: null, generatedCvUpdatedAt: null };
}

export function buildCvSnapshot(home, profile) {
  const { pdfSha256, generatedCvUpdatedAt } = currentProfilePdfInfo(home, profile);
  return {
    cvId: profile.cvId,
    tags: canonicalTagKeys(profileTags(profile)),
    tagSource: profileTagSource(profile),
    yearsOfExperience: profile.yearsOfExperience ?? null,
    cvRevisionNoAutoPdf: cvRevisionOf(home, null, profile, { includeAutoPdf: false }),
    pdfSha256,
    generatedCvUpdatedAt,
  };
}

export function cvSnapshotMatches(home, profile, savedCv, approvedAt) {
  if (!savedCv || typeof savedCv !== 'object' || Array.isArray(savedCv)) {
    return { ok: false, reason: 'The one-job gap approval CV snapshot is missing or invalid.' };
  }
  const currentTags = canonicalTagKeys(profileTags(profile));
  const currentTagSource = profileTagSource(profile);
  const currentYears = profile.yearsOfExperience ?? null;
  const currentRevisionNoAutoPdf = cvRevisionOf(home, null, profile, { includeAutoPdf: false });

  if (
    savedCv.cvId !== profile.cvId
    || JSON.stringify(savedCv.tags) !== JSON.stringify(currentTags)
    || savedCv.tagSource !== currentTagSource
    || (savedCv.yearsOfExperience ?? null) !== currentYears
    || savedCv.cvRevisionNoAutoPdf !== currentRevisionNoAutoPdf
  ) {
    return { ok: false, reason: 'The profile CV tags, experience, or revision changed since the one-job gap approval was recorded; run job approve again.' };
  }

  const currentPdf = currentProfilePdfInfo(home, profile);
  if (savedCv.pdfSha256 !== null) {
    if (currentPdf.pdfSha256 !== savedCv.pdfSha256) {
      return { ok: false, reason: 'The CV PDF changed since the one-job gap approval was recorded; run job approve again.' };
    }
    if (savedCv.generatedCvUpdatedAt !== null) {
      const savedGenTime = normalizeCvUpdatedAt(savedCv.generatedCvUpdatedAt) ?? savedCv.generatedCvUpdatedAt;
      if (currentPdf.generatedCvUpdatedAt !== savedGenTime) {
        return { ok: false, reason: 'The generated CV PDF timestamp changed since the one-job gap approval was recorded; run job approve again.' };
      }
    }
    return { ok: true, reason: null };
  }

  if (currentPdf.pdfSha256 !== null) {
    if (profile.pdf?.autoGenerate !== true || !currentPdf.generatedCvUpdatedAt) {
      return { ok: false, reason: 'The CV PDF changed since the one-job gap approval was recorded; run job approve again.' };
    }
    const profileUpdated = profile.cvUpdatedAt ? (normalizeCvUpdatedAt(profile.cvUpdatedAt) ?? profile.cvUpdatedAt) : null;
    if (profileUpdated && currentPdf.generatedCvUpdatedAt !== profileUpdated) {
      return { ok: false, reason: 'The generated CV PDF does not match the approved profile CV timestamp; run job approve again.' };
    }
    const genMs = Date.parse(currentPdf.generatedCvUpdatedAt);
    const approvedMs = Date.parse(approvedAt);
    if (Number.isNaN(genMs) || Number.isNaN(approvedMs) || genMs > approvedMs) {
      return { ok: false, reason: 'A newer CV PDF was generated after the one-job gap approval was recorded; run job approve again.' };
    }
  }

  return { ok: true, reason: null };
}

export function computeGapApprovalSha(approval) {
  return createHash('sha256')
    .update(canonicalJson({
      jobId: approval.jobId,
      profileId: approval.profileId,
      cvId: approval.cvId,
      approvedAt: approval.approvedAt,
      acceptedSkills: approval.acceptedSkills,
      acceptedSkillKeys: approval.acceptedSkillKeys,
      acceptedRules: approval.acceptedRules,
      snapshot: approval.snapshot,
    }))
    .digest('hex');
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

function sameRuleList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, idx) => {
    const other = b[idx];
    return item && other
      && item.key === other.key
      && item.dimension === other.dimension
      && (item.ruleId ?? null) === (other.ruleId ?? null)
      && sameStringArray(item.reasons, other.reasons);
  });
}

export function validateGapApproval({ home, job, profile, decision, firmLimits, description }) {
  const approval = job?.gapApproval;
  if (!approval) {
    return { active: false, valid: false, reason: null, approval: null };
  }
  const fail = (reason) => ({ active: true, valid: false, reason, approval: null });

  if (typeof approval !== 'object' || Array.isArray(approval)) {
    return fail('The stored gapApproval on this job is invalid; remove and re-approve it.');
  }
  if (approval.jobId !== job.id) {
    return fail(`The stored gapApproval belongs to ${approval.jobId ?? 'another job'}, not ${job.id}.`);
  }
  if (typeof approval.approvedAt !== 'string' || Number.isNaN(Date.parse(approval.approvedAt))) {
    return fail('The stored gapApproval has an invalid approvedAt timestamp.');
  }
  if (typeof approval.approvalSha256 !== 'string' || approval.approvalSha256 !== computeGapApprovalSha(approval)) {
    return fail('The stored gapApproval hash does not match its snapshot; remove and re-approve it.');
  }
  if (!profile || approval.profileId !== profile.id || approval.cvId !== profile.cvId) {
    return fail(`The stored gapApproval is for profile ${approval.profileId ?? 'unknown'} (${approval.cvId ?? 'unknown'}), not ${profile?.id ?? 'none'} (${profile?.cvId ?? 'none'}).`);
  }

  const blocks = collectNonAcceptableBlocks({ job, decision, firmLimits, description });
  if (blocks.length > 0) {
    return fail(blocks.join(' '));
  }

  if (!decision) {
    return fail(`Run cv decide ${job.id} again; its saved CV match is missing or stale.`);
  }
  const chosenCvId = decision.chosenCandidate?.cvId ?? decision.cvId ?? null;
  const chosenProfileId = decision.chosenCandidate?.profileId ?? decision.profileId ?? null;
  if (chosenCvId !== profile.cvId || (chosenProfileId && chosenProfileId !== profile.id)) {
    return fail(`The CV decision chose ${chosenCvId ?? 'none'}, not ${profile.cvId} of profile ${profile.id}.`);
  }
  if (typeof decision.overlapPercent !== 'number' || decision.overlapPercent < CV_MATCH_THRESHOLD_PERCENT) {
    return fail(`CV match ${decision.overlapPercent ?? 0}% is below the ${CV_MATCH_THRESHOLD_PERCENT}% minimum.`);
  }
  if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) {
    return fail(`Tailored CV profile ${profile.id} needs a passed or flagged review with protectedFieldsMatch: true.`);
  }

  const snapshot = approval.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return fail('The stored gapApproval snapshot is missing.');
  }
  if ((job.title ?? null) !== (snapshot.jobTitle ?? null)) {
    return fail('The job title changed since the one-job gap approval was recorded; run job approve again.');
  }
  if ((job.descriptionSha256 ?? null) !== (snapshot.descriptionSha256 ?? null)) {
    return fail('The job description changed since the one-job gap approval was recorded; run job approve again.');
  }

  const cvSnapCheck = cvSnapshotMatches(home, profile, snapshot.cv, approval.approvedAt);
  if (!cvSnapCheck.ok) {
    return fail(cvSnapCheck.reason);
  }

  const currentSkillKeys = canonicalMissingMustHaveKeys(decision.missingMustHaves);
  const savedSkillKeys = Array.isArray(approval.acceptedSkillKeys)
    ? [...new Set(approval.acceptedSkillKeys)].sort()
    : [];
  if (!sameStringArray(currentSkillKeys, savedSkillKeys)) {
    const unaccepted = (decision.missingMustHaves ?? []).filter((label) => !savedSkillKeys.includes(canonicalMustHaveKey(label)));
    if (unaccepted.length > 0) {
      return fail(`Missing must-have skills changed or are not covered by the one-job gap approval: ${unaccepted.join(', ')}.`);
    }
    return fail('The job missing must-have skills changed since the one-job gap approval was recorded; run job approve again.');
  }

  const currentRules = collectAcceptableUnknownRules(firmLimits);
  const savedRules = Array.isArray(approval.acceptedRules) ? approval.acceptedRules : [];
  if (!sameRuleList(currentRules, savedRules)) {
    const savedByKey = new Map(savedRules.map((r) => [r.key, r]));
    const unaccepted = currentRules.filter((r) => !savedByKey.has(r.key));
    if (unaccepted.length > 0) {
      return fail(`Unknown pay/employment/contract rule results are not covered by the one-job gap approval: ${unaccepted.map((r) => r.key).join(', ')}.`);
    }
    return fail('The unknown pay/employment/contract rule results changed since the one-job gap approval was recorded; run job approve again.');
  }

  if (savedSkillKeys.length === 0 && savedRules.length === 0) {
    return fail('The stored gapApproval covers neither missing skills nor unknown rules.');
  }

  return { active: true, valid: true, reason: null, approval };
}

function normalizeSkillInputList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UserError('acceptedSkills must be a list of strings.');
  const items = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new UserError('Each accepted skill must be text.');
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) throw new UserError('Accepted skill values cannot be empty.');
      items.push(trimmed);
    }
  }
  return items;
}

function normalizeRuleInputList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UserError('acceptedRules must be a list of strings.');
  const items = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new UserError('Each accepted rule key must be text.');
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) throw new UserError('Accepted rule keys cannot be empty.');
      items.push(trimmed);
    }
  }
  return [...new Set(items)].sort();
}

export function approveJobGaps(home, jobId, {
  profileId,
  acceptedSkills = [],
  acceptedRules = [],
  confirmed = false,
  now = new Date().toISOString(),
  timeZone = systemTimeZone(),
} = {}) {
  const cleanJobId = typeof jobId === 'string' && jobId.trim() ? jobId.trim() : null;
  if (!cleanJobId) throw new UserError('job approve needs a <jobId>.');
  const cleanProfileId = typeof profileId === 'string' && profileId.trim() ? profileId.trim() : null;
  if (!cleanProfileId) throw new UserError('job approve needs --profile <id>.');
  if (confirmed !== true) {
    throw new UserError(`Pass --confirmed only after the user explicitly chooses to approve the exact gaps for ${cleanJobId}: cv-apply job approve ${cleanJobId} --profile ${cleanProfileId} ... --confirmed`);
  }

  const parsedSkills = normalizeSkillInputList(acceptedSkills);
  const parsedRules = normalizeRuleInputList(acceptedRules);
  if (parsedSkills.length === 0 && parsedRules.length === 0) {
    throw new UserError('Specify at least one --accept-skill <skill> or --accept-rule <ruleKey> to approve.');
  }

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const priorities = readPriorities(home);
    const job = findJobInDoc(jobsDoc, cleanJobId);
    const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
    const profile = profiles.find((p) => p && p.id === cleanProfileId) ?? null;
    if (!profile) {
      throw new UserError(`No search profile with id "${cleanProfileId}"; run profile list to see the ids.`);
    }

    const description = readDescriptionText(home, job);
    let resolved = resolveCvDecision(home, profilesDoc, job, { now });
    if (!resolved.decision) {
      decideCvForJobInDocs(home, { profilesDoc, jobsDoc }, {}, { jobId: job.id, now, dryRun: true });
      resolved = resolveCvDecision(home, profilesDoc, job, { now });
    }
    const decision = resolved.decision ?? job.cvDecision ?? null;
    if (!decision) {
      throw new UserError(`Could not compute CV match decision for ${job.id}.`);
    }

    const firmLimits = evaluateFirmLimits({
      job,
      profile,
      description,
      priorities,
      applicantLocation: applicantOf(config)?.location ?? null,
      now,
      timeZone,
    });

    const blocks = collectNonAcceptableBlocks({ job, decision, firmLimits, description });
    if (blocks.length > 0) {
      throw new UserError(blocks.join(' '));
    }

    const chosenCvId = decision.chosenCandidate?.cvId ?? decision.cvId ?? null;
    const chosenProfileId = decision.chosenCandidate?.profileId ?? decision.profileId ?? null;
    if (chosenCvId !== profile.cvId || (chosenProfileId && chosenProfileId !== profile.id)) {
      throw new UserError(`The CV decision for ${job.id} chose ${chosenCvId ?? 'none'}, not ${profile.cvId} of profile ${profile.id}.`);
    }
    if (typeof decision.overlapPercent !== 'number' || decision.overlapPercent < CV_MATCH_THRESHOLD_PERCENT) {
      throw new UserError(`CV match ${decision.overlapPercent ?? 0}% is below the ${CV_MATCH_THRESHOLD_PERCENT}% minimum and cannot be approved.`);
    }
    if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) {
      throw new UserError(`Tailored CV profile ${profile.id} needs a passed or flagged review with protectedFieldsMatch: true.`);
    }
    if (decision.action !== 'use' && !(decision.action === 'hold' && decision.holdKind === 'missing-must-have')) {
      throw new UserError(`CV decision action "${decision.action}" (${decision.holdKind ?? 'none'}) cannot be gap-approved.`);
    }

    const missingLabels = Array.isArray(decision.missingMustHaves) ? decision.missingMustHaves : [];
    const currentSkillKeys = canonicalMissingMustHaveKeys(missingLabels);
    const requestedSkillKeys = canonicalMissingMustHaveKeys(parsedSkills);

    const extraSkills = parsedSkills.filter((raw) => !currentSkillKeys.includes(canonicalMustHaveKey(raw)));
    if (extraSkills.length > 0) {
      throw new UserError(`Skill(s) not in ${job.id}'s current missing must-haves: ${extraSkills.join(', ')}.`);
    }
    const missingFromRequest = missingLabels.filter((label) => !requestedSkillKeys.includes(canonicalMustHaveKey(label)));
    if (missingFromRequest.length > 0) {
      throw new UserError(`All current missing must-have skills must be named explicitly; unaccepted: ${missingFromRequest.join(', ')}.`);
    }

    const acceptableRules = collectAcceptableUnknownRules(firmLimits);
    const acceptableKeys = new Set(acceptableRules.map((r) => r.key));
    const extraRules = parsedRules.filter((key) => !acceptableKeys.has(key));
    if (extraRules.length > 0) {
      throw new UserError(`Rule key(s) are not acceptable unknown pay/employment/contract rules for ${job.id}: ${extraRules.join(', ')}.`);
    }
    const missingRules = acceptableRules.filter((r) => !parsedRules.includes(r.key));
    if (missingRules.length > 0) {
      const detail = missingRules.map((r) => `${r.key} (${r.reasons.join('; ')})`).join('; ');
      throw new UserError(`All current acceptable unknown rule results must be named explicitly; unaccepted: ${detail}`);
    }

    const snapshot = {
      jobTitle: job.title ?? null,
      descriptionSha256: job.descriptionSha256 ?? null,
      cv: buildCvSnapshot(home, profile),
      acceptedSkillKeys: currentSkillKeys,
      acceptedRules: acceptableRules,
    };
    const baseApproval = {
      jobId: job.id,
      profileId: profile.id,
      cvId: profile.cvId,
      approvedAt: now,
      acceptedSkills: [...missingLabels],
      acceptedSkillKeys: currentSkillKeys,
      acceptedRules: acceptableRules,
      snapshot,
    };
    const gapApproval = {
      ...baseApproval,
      approvalSha256: computeGapApprovalSha(baseApproval),
    };

    job.cvDecision = decision;
    job.gapApproval = gapApproval;
    if (!Array.isArray(job.history)) job.history = [];
    job.history.push({
      at: now,
      event: 'gap-approved',
      profileId: profile.id,
      acceptedSkills: [...gapApproval.acceptedSkills],
      acceptedRules: gapApproval.acceptedRules.map((r) => r.key),
    });
    writeDocument(home, 'jobs', jobsDoc);

    return {
      jobId: job.id,
      approved: true,
      gapApproval,
      cvMatch: {
        overlapPercent: decision.overlapPercent,
        missingMustHaves: [...missingLabels],
        missingSkills: Array.isArray(decision.missingSkills) ? [...decision.missingSkills] : [],
      },
    };
  });
}

export function showJobGapApproval(home, jobId, { now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const cleanJobId = typeof jobId === 'string' && jobId.trim() ? jobId.trim() : null;
  if (!cleanJobId) throw new UserError('job approve show needs a <jobId>.');
  const config = readOptionalDocument(home, 'config');
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const jobsDoc = readDocument(home, 'jobs');
  const priorities = readPriorities(home);
  const job = findJobInDoc(jobsDoc, cleanJobId);
  if (!job.gapApproval) {
    return { jobId: job.id, gapApproval: null, valid: false, reason: null };
  }
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const profile = profiles.find((p) => p && p.id === job.gapApproval.profileId) ?? null;
  const description = readDescriptionText(home, job);
  const resolved = resolveCvDecision(home, profilesDoc, job, { now });
  const decision = resolved.decision ?? job.cvDecision ?? null;
  const firmLimits = profile
    ? evaluateFirmLimits({
        job,
        profile,
        description,
        priorities,
        applicantLocation: applicantOf(config)?.location ?? null,
        now,
        timeZone,
      })
    : null;
  const result = validateGapApproval({ home, job, profile, decision, firmLimits, description });
  return {
    jobId: job.id,
    gapApproval: job.gapApproval,
    valid: result.valid,
    reason: result.reason,
  };
}

export function removeJobGapApproval(home, jobId, { now = new Date().toISOString() } = {}) {
  const cleanJobId = typeof jobId === 'string' && jobId.trim() ? jobId.trim() : null;
  if (!cleanJobId) throw new UserError('job approve remove needs a <jobId>.');
  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJobInDoc(jobsDoc, cleanJobId);
    if (!job.gapApproval) {
      return { jobId: job.id, removed: false };
    }
    delete job.gapApproval;
    if (!Array.isArray(job.history)) job.history = [];
    job.history.push({ at: now, event: 'gap-approval-removed' });
    writeDocument(home, 'jobs', jobsDoc);
    return { jobId: job.id, removed: true };
  });
}
