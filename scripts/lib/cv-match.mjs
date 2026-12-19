import { createHash } from 'node:crypto';
import { createDuplicateIndex } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { hasSearchRules, searchRuleIssue } from './firm-limits.mjs';
import { canonicalTagKey, extractJobTags, isRoleTag, normalizeTag } from './job-tags.mjs';
import { readLocalCv } from './local-cv.mjs';
import { normalizeCvUpdatedAt, readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { MAX_EXPERIENCE_YEARS, isLocalCvId, seniorityFromYears } from './settings.mjs';
import { UserError, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';
import { unconfirmedCountryReason } from './board-presets.mjs';

export { normalizeTag };

export const CV_MATCH_RULES_VERSION = 3;
export const CV_MATCH_THRESHOLD_PERCENT = 60;
export const CV_VARIANT_CONFIRM_THRESHOLD_PERCENT = 20;
export const UNATTENDED_MATCH_PERCENT = 75;

const VALID_REQ_KINDS = new Set(['skill', 'skill-group', 'experience', 'skill-experience', 'other']);
const VALID_SECTIONS = new Set(['requirements', 'title', 'body', 'preferred', 'other']);

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function trimmedNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseOptionalYears(value, label = 'yearsOfExperience') {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_EXPERIENCE_YEARS) {
    throw new UserError(`${label} must be a number between 0 and ${MAX_EXPERIENCE_YEARS}.`);
  }
  seniorityFromYears(value);
  return value;
}

function parseStringMap(value, label, maxLen = 140) {
  if (value === undefined || value === null) return new Map();
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new UserError(`${label} must be an object mapping tags to text.`);
  }
  const map = new Map();
  for (const [rawKey, rawVal] of Object.entries(value)) {
    if (typeof rawVal !== 'string') throw new UserError(`${label}.${rawKey} must be text.`);
    const key = canonicalTagKey(rawKey);
    const text = rawVal.trim().slice(0, maxLen);
    if (key && text && !map.has(key)) map.set(key, text);
  }
  return map;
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

function parseRequirements(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new UserError('requirements must be a list of requirement objects.');
  return value.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new UserError(`requirements[${idx}] must be an object.`);
    }
    if (!VALID_REQ_KINDS.has(item.kind)) {
      throw new UserError(`requirements[${idx}].kind must be one of: ${[...VALID_REQ_KINDS].join(', ')}.`);
    }
    const label = trimmedNonEmpty(item.label);
    if (!label) throw new UserError(`requirements[${idx}].label must be non-empty text.`);
    if (label.length > 200) throw new UserError(`requirements[${idx}].label must be at most 200 characters.`);
    const rawTags = item.tags !== undefined && item.tags !== null
      ? item.tags
      : (item.kind === 'skill' ? [label] : []);
    const tagEntries = parseTagList(rawTags, `requirements[${idx}].tags`);
    const mandatory = item.mandatory !== undefined ? Boolean(item.mandatory) : item.kind !== 'skill';
    let section = null;
    if (item.section !== undefined && item.section !== null) {
      if (typeof item.section !== 'string' || !VALID_SECTIONS.has(item.section)) {
        throw new UserError(`requirements[${idx}].section is invalid.`);
      }
      section = item.section;
    }
    let minYears = null;
    if (item.kind === 'experience' || item.kind === 'skill-experience') {
      if (typeof item.minYears !== 'number' || !Number.isFinite(item.minYears) || item.minYears <= 0 || item.minYears > MAX_EXPERIENCE_YEARS) {
        throw new UserError(`requirements[${idx}].minYears must be a positive number up to ${MAX_EXPERIENCE_YEARS}.`);
      }
      minYears = item.minYears;
    } else if (item.minYears !== undefined && item.minYears !== null) {
      throw new UserError(`requirements[${idx}].minYears is only valid for experience requirements.`);
    }
    let excerpt = null;
    if (item.excerpt !== undefined && item.excerpt !== null) {
      if (typeof item.excerpt !== 'string') throw new UserError(`requirements[${idx}].excerpt must be text.`);
      excerpt = item.excerpt.trim().slice(0, 140) || null;
    }
    const rawId = trimmedNonEmpty(item.id);
    const id = rawId
      ? rawId.slice(0, 128)
      : (item.kind === 'experience'
        ? `experience:${minYears}`
        : item.kind === 'skill-experience'
          ? `skill-experience:${tagEntries[0]?.key ?? 'unknown'}:${minYears}`
          : item.kind === 'skill-group'
            ? `group:${tagEntries.map((t) => t.key).sort().join('|')}`
            : item.kind === 'skill'
              ? `skill:${tagEntries[0]?.key ?? canonicalTagKey(label)}`
              : `unverified:${sha256Text(label).slice(0, 8)}`);
    return {
      id,
      kind: item.kind,
      label,
      tags: tagEntries.map((t) => t.raw),
      mandatory,
      section,
      minYears,
      excerpt,
    };
  });
}

function canonicalRequirements(reqs) {
  if (!Array.isArray(reqs) || reqs.length === 0) return [];
  return reqs
    .map((req) => ({
      id: String(req.id ?? ''),
      kind: String(req.kind ?? ''),
      label: String(req.label ?? ''),
      tags: canonicalTagKeys(req.tags ?? []),
      mandatory: Boolean(req.mandatory),
      minYears: req.minYears ?? null,
      excerpt: req.excerpt ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
}

function synthesizeRequirements({ jobEntries, effectiveGroups, unverifiedRequirements, tagEvidenceByKey }) {
  const out = [];
  const keysInGroups = new Set();
  for (const group of effectiveGroups) {
    const keys = group.map((entry) => entry.key);
    for (const k of keys) keysInGroups.add(k);
    const sorted = [...keys].sort();
    const excerpt = keys.map((k) => tagEvidenceByKey.get(k)).find(Boolean) ?? null;
    out.push({
      id: group.length > 1 ? `group:${sorted.join('|')}` : `skill:${keys[0]}`,
      kind: group.length > 1 ? 'skill-group' : 'skill',
      label: group.length > 1 ? group.map((entry) => entry.raw).join(' or ') : group[0].raw,
      tags: group.map((entry) => entry.raw),
      mandatory: true,
      section: null,
      minYears: null,
      excerpt,
    });
  }
  for (const entry of jobEntries) {
    if (keysInGroups.has(entry.key)) continue;
    out.push({
      id: `skill:${entry.key}`,
      kind: 'skill',
      label: entry.raw,
      tags: [entry.raw],
      mandatory: false,
      section: null,
      minYears: null,
      excerpt: tagEvidenceByKey.get(entry.key) ?? null,
    });
  }
  for (const excerpt of unverifiedRequirements) {
    out.push({
      id: `unverified:${sha256Text(excerpt).slice(0, 8)}`,
      kind: 'other',
      label: excerpt,
      tags: [],
      mandatory: true,
      section: 'requirements',
      minYears: null,
      excerpt,
    });
  }
  return out;
}

function roundPercent(matched, total) {
  if (total === 0) return 0;
  return Math.round((matched / total) * 10000) / 100;
}

function truncateFitLabel(label, max = 100) {
  const clean = String(label ?? '').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
}

function topFitLabels(items) {
  return [...items.filter((r) => r?.mandatory), ...items.filter((r) => !r?.mandatory)]
    .slice(0, 3)
    .map((r) => truncateFitLabel(r.label));
}

export function formatFitSummaryText(requirements) {
  if (!Array.isArray(requirements) || requirements.length === 0) return 'no requirements extracted';
  const metCount = requirements.filter((r) => r?.status === 'met').length;
  const missingReqs = requirements.filter((r) => r?.status === 'missing');
  const unclearReqs = requirements.filter((r) => r?.status === 'unclear');
  let text = `fits ${metCount} of ${requirements.length}`;
  if (missingReqs.length > 0) {
    text += `, missing ${topFitLabels(missingReqs).join(', ')}${missingReqs.length > 3 ? ` +${missingReqs.length - 3} more` : ''}`;
  }
  if (unclearReqs.length === 1) {
    text += `. Please check 1 more yourself, because your CV does not clearly show it: ${topFitLabels(unclearReqs)[0]}`;
  } else if (unclearReqs.length > 1) {
    text += `. Please check ${unclearReqs.length} more yourself, because your CV does not clearly show them: ${topFitLabels(unclearReqs).join('; ')}${unclearReqs.length > 3 ? ` +${unclearReqs.length - 3} more` : ''}`;
  }
  return text;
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
  const yearsOfExperience = input.yearsOfExperience !== undefined ? parseOptionalYears(input.yearsOfExperience, 'yearsOfExperience') : null;
  const tagEvidenceByKey = parseStringMap(input.tagEvidence, 'tagEvidence');
  const cvExcerptsByKey = parseStringMap(input.cvExcerpts, 'cvExcerpts');
  const explicitRequirements = input.requirements !== undefined ? parseRequirements(input.requirements) : null;

  const cvSet = new Set(cvEntries.map((entry) => entry.key));
  const cvRawByKey = new Map(cvEntries.map((entry) => [entry.key, entry.raw]));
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
  const missingMustHaveKeySet = new Set();
  for (const group of effectiveGroups) {
    for (const entry of group) {
      if (!seenMustHaveTag.has(entry.key)) {
        seenMustHaveTag.add(entry.key);
        mustHaveTags.push(entry.raw);
      }
    }
    if (!group.some((entry) => cvSet.has(entry.key))) {
      missingMustHaves.push(group.length === 1 ? group[0].raw : group.map((entry) => entry.raw).join(' or '));
      missingMustHaveKeySet.add(group.map((entry) => entry.key).sort().join('|'));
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

  const requirementsToEval = explicitRequirements ?? synthesizeRequirements({
    jobEntries,
    effectiveGroups,
    unverifiedRequirements,
    tagEvidenceByKey,
  });

  const evaluatedReqs = requirementsToEval.map((req) => {
    const reqTagKeys = req.tags.map((t) => canonicalTagKey(t)).filter(Boolean);
    const jobExcerpt = req.excerpt ?? reqTagKeys.map((k) => tagEvidenceByKey.get(k)).find(Boolean) ?? null;

    if (req.kind === 'skill' || req.kind === 'skill-group') {
      const matchedKeys = reqTagKeys.filter((k) => cvSet.has(k));
      if (matchedKeys.length > 0) {
        const matchedRawTags = matchedKeys.map((k) => cvRawByKey.get(k) ?? k);
        const excerpt = matchedKeys.map((k) => cvExcerptsByKey.get(k)).find(Boolean) ?? null;
        let cvSource;
        let cvEvidence;
        if (excerpt) {
          cvSource = 'cv-excerpt';
          cvEvidence = excerpt;
        } else if (tagSource === 'search-keywords') {
          cvSource = 'search-keywords';
          cvEvidence = `Search keyword only (unverified): ${matchedRawTags.join(', ')}`;
        } else {
          cvSource = 'cv-tags';
          cvEvidence = `Saved CV tag: ${matchedRawTags.join(', ')}`;
        }
        return {
          id: req.id,
          kind: req.kind,
          label: req.label,
          mandatory: req.mandatory,
          status: 'met',
          evidence: { jobExcerpt, cvEvidence, cvSource },
          reason: null,
        };
      }
      return {
        id: req.id,
        kind: req.kind,
        label: req.label,
        mandatory: req.mandatory,
        status: 'missing',
        evidence: { jobExcerpt, cvEvidence: null, cvSource: null },
        reason: req.mandatory ? `Missing must-have skill: ${req.label}` : `Not listed on CV: ${req.label}`,
      };
    }

    if (req.kind === 'experience') {
      if (yearsOfExperience !== null) {
        const cvEvidence = `Profile experience: ${yearsOfExperience} years`;
        if (yearsOfExperience >= req.minYears) {
          return {
            id: req.id,
            kind: req.kind,
            label: req.label,
            mandatory: req.mandatory,
            status: 'met',
            evidence: { jobExcerpt, cvEvidence, cvSource: 'profile-experience' },
            reason: null,
          };
        }
        return {
          id: req.id,
          kind: req.kind,
          label: req.label,
          mandatory: req.mandatory,
          status: 'missing',
          evidence: { jobExcerpt, cvEvidence, cvSource: 'profile-experience' },
          reason: `Profile lists ${yearsOfExperience} years of experience; job asks for ${req.minYears}+ years.`,
        };
      }
      return {
        id: req.id,
        kind: req.kind,
        label: req.label,
        mandatory: req.mandatory,
        status: 'unclear',
        evidence: { jobExcerpt, cvEvidence: null, cvSource: null },
        reason: `Profile has no saved yearsOfExperience to verify ${req.minYears}+ years.`,
      };
    }

    if (req.kind === 'skill-experience') {
      const matchedKeys = reqTagKeys.filter((k) => cvSet.has(k));
      if (matchedKeys.length === 0) {
        return {
          id: req.id,
          kind: req.kind,
          label: req.label,
          mandatory: req.mandatory,
          status: 'missing',
          evidence: { jobExcerpt, cvEvidence: null, cvSource: null },
          reason: `Missing skill for duration requirement: ${req.label}.`,
        };
      }
      const matchedRawTags = matchedKeys.map((k) => cvRawByKey.get(k) ?? k);
      const cvSource = tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
      const cvEvidence = `${cvSource === 'search-keywords' ? 'Search keyword only (unverified): ' : 'Saved CV tag: '}${matchedRawTags.join(', ')} (skill duration unverified)`;
      return {
        id: req.id,
        kind: req.kind,
        label: req.label,
        mandatory: req.mandatory,
        status: 'unclear',
        evidence: { jobExcerpt, cvEvidence, cvSource },
        reason: `CV lists ${matchedRawTags.join(', ')}, but skill-specific duration (${req.label}) cannot be verified from tags or general experience.`,
      };
    }

    return {
      id: req.id,
      kind: req.kind,
      label: req.label,
      mandatory: req.mandatory,
      status: 'unclear',
      evidence: { jobExcerpt, cvEvidence: null, cvSource: null },
      reason: 'Cannot verify this must-have requirement from CV tags alone.',
    };
  });

  const met = evaluatedReqs.filter((r) => r.status === 'met').map((r) => r.label);
  const missingReqs = evaluatedReqs.filter((r) => r.status === 'missing');
  const missing = missingReqs.map((r) => r.label);
  const unclear = evaluatedReqs.filter((r) => r.status === 'unclear').map((r) => r.label);
  const fitSummary = {
    summary: formatFitSummaryText(evaluatedReqs),
    metCount: met.length,
    totalCount: evaluatedReqs.length,
    missingCount: missing.length,
    unclearCount: unclear.length,
    overlapPercent,
    met,
    missing,
    unclear,
    requirements: evaluatedReqs,
  };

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
  for (let idx = 0; idx < evaluatedReqs.length; idx += 1) {
    const evReq = evaluatedReqs[idx];
    const srcReq = requirementsToEval[idx];
    if (!evReq.mandatory || evReq.status === 'met') continue;
    if (evReq.kind === 'experience' || evReq.kind === 'skill-experience') {
      if (evReq.reason) reviewReasons.push(evReq.reason);
      continue;
    }
    if ((evReq.kind === 'skill' || evReq.kind === 'skill-group') && evReq.status === 'missing') {
      const groupKey = srcReq.tags.map((t) => canonicalTagKey(t)).filter(Boolean).sort().join('|');
      if (!missingMustHaveKeySet.has(groupKey) && evReq.reason) {
        reviewReasons.push(evReq.reason);
      }
      continue;
    }
    if (evReq.kind === 'other' && evReq.status === 'unclear') {
      if (!unverifiedRequirements.includes(evReq.label) && evReq.reason) {
        reviewReasons.push(evReq.reason);
      }
    }
  }
  const needsReview = reviewReasons.length > 0;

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
    fitSummary,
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
    const hasExplicitYears = Object.prototype.hasOwnProperty.call(item, 'yearsOfExperience') && item.yearsOfExperience !== undefined;
    const yearsOfExperience = hasExplicitYears
      ? parseOptionalYears(item.yearsOfExperience, `candidates[${idx}].yearsOfExperience`)
      : undefined;
    const cvExcerpts = item.cvExcerpts !== undefined && item.cvExcerpts !== null
      ? item.cvExcerpts
      : undefined;
    if (cvExcerpts !== undefined) parseStringMap(cvExcerpts, `candidates[${idx}].cvExcerpts`);
    return {
      cvId,
      profileId,
      cvTitle,
      tags: item.tags,
      tagSource,
      cvRevision,
      cvUpdatedAt,
      updatedAt,
      yearsOfExperience,
      hasExplicitYears,
      cvExcerpts,
    };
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

function sameCvUpdatedAt(a, b) {
  const na = normalizeCvUpdatedAt(a);
  const nb = normalizeCvUpdatedAt(b);
  return (na ?? a) === (nb ?? b);
}

export function cvRevisionOf(home, candidate, profile, { includeAutoPdf = true, absentAutoPdf = false } = {}) {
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
    if (!includeAutoPdf && profile.pdf?.autoGenerate === true) {
      return explicitRev ? `remote:${explicitRev}` : 'remote:unversioned';
    }
    let pdfPart = 'pdf:none';
    let generatedUpdatedAt = null;
    if (profile.pdf?.autoGenerate === true) {
      const treatAbsent = absentAutoPdf === true || (typeof absentAutoPdf === 'string' && absentAutoPdf.length > 0 && cvId === absentAutoPdf);
      const gen = !treatAbsent && home ? readGeneratedPdf(home, cvId) : null;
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
    if (explicitRev && (!generatedUpdatedAt || !sameCvUpdatedAt(explicitRev, generatedUpdatedAt))) {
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

function profileCandidateSignatures(home, profilesDoc, { includeAutoPdf = true, absentAutoPdf = false } = {}) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  return [...profiles]
    .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')) || String(a?.cvId ?? '').localeCompare(String(b?.cvId ?? '')))
    .map((profile) => ({
      id: profile.id,
      cvId: profile.cvId,
      tags: canonicalTagKeys(profileTags(profile)),
      tagSource: profileTagSource(profile),
      cvRevision: cvRevisionOf(home, null, profile, { includeAutoPdf, absentAutoPdf }),
      yearsOfExperience: profile.yearsOfExperience ?? null,
    }));
}

export function profilesFingerprint(home, profilesDoc, options = {}) {
  return sha256Text(JSON.stringify({
    rulesVersion: CV_MATCH_RULES_VERSION,
    profiles: profileCandidateSignatures(home, profilesDoc, options),
  }));
}

export function profilesMatchFingerprint(home, profilesDoc) {
  return profilesFingerprint(home, profilesDoc, { includeAutoPdf: false });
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
  const hasExplicitYears = candidate.hasExplicitYears === true || candidate.yearsOfExperience !== undefined;
  const yearsOfExperience = hasExplicitYears
    ? (candidate.yearsOfExperience ?? null)
    : (localProfile?.yearsOfExperience ?? null);
  return {
    cvId: candidate.cvId,
    profileId: candidate.profileId ?? null,
    tags: canonicalTagKeys(candidate.tags),
    tagSource: candidate.tagSource ?? 'cv-tags',
    cvRevision: cvRevisionOf(home, candidate, localProfile),
    yearsOfExperience,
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
  inputRequirements = null,
  inputUnverifiedRequirements = null,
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
    inputRequirements: isInputJob ? canonicalRequirements(inputRequirements) : null,
    inputUnverifiedRequirements: isInputJob ? parseStringList(inputUnverifiedRequirements ?? [], 'unverifiedRequirements').sort() : null,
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
    yearsOfExperience: profile.yearsOfExperience ?? null,
    hasExplicitYears: true,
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

function mergeMustHaveGroups(baseGroups, extraGroups) {
  const merged = [];
  const seen = new Set();
  for (const group of [...baseGroups, ...extraGroups]) {
    const entries = parseTagList(group, 'mustHaveGroups');
    if (entries.length === 0) continue;
    const key = entries.map((e) => e.key).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entries.map((e) => e.raw));
  }
  return merged;
}

function mergeMustHaveTags(baseTags, mergedGroups) {
  const seen = new Set();
  const out = [];
  for (const raw of baseTags) {
    const key = canonicalTagKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  for (const group of mergedGroups) {
    for (const raw of group) {
      const key = canonicalTagKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(raw);
    }
  }
  return out;
}

function mergeRequirementLists(baseReqs, extraReqs) {
  const out = [];
  const indexById = new Map();
  for (const req of baseReqs) {
    indexById.set(req.id, out.length);
    out.push({ ...req });
  }
  for (const req of extraReqs) {
    const existingIdx = indexById.get(req.id);
    if (existingIdx !== undefined) {
      if (req.mandatory && !out[existingIdx].mandatory) {
        out[existingIdx] = { ...out[existingIdx], mandatory: true, excerpt: out[existingIdx].excerpt ?? req.excerpt ?? null };
      }
      continue;
    }
    indexById.set(req.id, out.length);
    out.push({ ...req });
  }
  return out;
}

function evaluateDecision(home, input, job, { profilesDoc = null } = {}) {
  const resolvedJobId = job ? job.id : null;
  const resolvedProfilesDoc = profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: [] });
  const rawProfiles = Array.isArray(resolvedProfilesDoc?.profiles) ? resolvedProfilesDoc.profiles : [];
  const localProfiles = profileCandidateSignatures(home, resolvedProfilesDoc);
  const pFingerprint = profilesFingerprint(home, resolvedProfilesDoc);
  const pMatchFingerprint = profilesMatchFingerprint(home, resolvedProfilesDoc);

  const descText = job && home ? readDescriptionText(home, job) : null;
  const descRanked = descText !== null ? extractJobTags({ title: job?.title ?? '', description: descText }) : null;

  let jobTags;
  let mustHaveTags = [];
  let mustHaveGroups = [];
  let unverifiedRequirements = [];
  let evalRequirements = null;
  let tagEvidence;
  let jobTagSource;
  if (input.jobTags !== undefined) {
    if (!Array.isArray(input.jobTags)) throw new UserError('jobTags must be a list of strings.');
    jobTags = input.jobTags;
    mustHaveTags = input.mustHaveTags !== undefined ? parseTagList(input.mustHaveTags, 'mustHaveTags').map((entry) => entry.raw) : [];
    mustHaveGroups = input.mustHaveGroups !== undefined ? parseMustHaveGroups(input.mustHaveGroups).map((group) => group.map((entry) => entry.raw)) : [];
    unverifiedRequirements = input.unverifiedRequirements !== undefined ? parseStringList(input.unverifiedRequirements, 'unverifiedRequirements') : [];
    const explicitReqs = input.requirements !== undefined ? parseRequirements(input.requirements) : null;
    jobTagSource = 'input';
    if (descRanked !== null) {
      tagEvidence = descRanked.tagEvidence;
      mustHaveGroups = mergeMustHaveGroups(mustHaveGroups, descRanked.mustHaveGroups);
      mustHaveTags = mergeMustHaveTags(mustHaveTags, mustHaveGroups);
      const seenUnverified = new Set(unverifiedRequirements);
      for (const item of descRanked.unverifiedRequirements) {
        if (!seenUnverified.has(item)) {
          seenUnverified.add(item);
          unverifiedRequirements.push(item);
        }
      }
      const descMandatoryReqs = descRanked.requirements.filter((req) => req.mandatory);
      const descMandatoryNonGroup = descMandatoryReqs.filter((req) => req.kind === 'experience' || req.kind === 'skill-experience');
      if (explicitReqs !== null) {
        evalRequirements = mergeRequirementLists(explicitReqs, descMandatoryReqs);
      } else if (descMandatoryNonGroup.length > 0) {
        const jobEntriesForSynth = parseTagList(jobTags, 'jobTags');
        const effectiveGroupsForSynth = [];
        const seenSynthIds = new Set();
        const synthKeysInGroups = new Set();
        for (const group of parseMustHaveGroups(mustHaveGroups)) {
          if (group.length === 0) continue;
          const id = group.map((e) => e.key).sort().join('|');
          if (seenSynthIds.has(id)) continue;
          seenSynthIds.add(id);
          effectiveGroupsForSynth.push(group);
          for (const e of group) synthKeysInGroups.add(e.key);
        }
        for (const entry of parseTagList(mustHaveTags, 'mustHaveTags')) {
          if (synthKeysInGroups.has(entry.key) || seenSynthIds.has(entry.key)) continue;
          seenSynthIds.add(entry.key);
          effectiveGroupsForSynth.push([entry]);
        }
        const synth = synthesizeRequirements({
          jobEntries: jobEntriesForSynth,
          effectiveGroups: effectiveGroupsForSynth,
          unverifiedRequirements,
          tagEvidenceByKey: parseStringMap(tagEvidence, 'tagEvidence'),
        });
        evalRequirements = mergeRequirementLists(synth, descMandatoryNonGroup);
      }
    } else if (explicitReqs !== null) {
      evalRequirements = explicitReqs;
    }
  } else {
    if (!job) throw new UserError('jobTags must be a list of strings, or give the jobId of a saved job so cv-apply ranks its tags.');
    const ranked = descRanked ?? extractJobTags({ title: job.title, description: null });
    jobTags = ranked.tags;
    mustHaveTags = ranked.mustHaveTags;
    mustHaveGroups = ranked.mustHaveGroups;
    unverifiedRequirements = ranked.unverifiedRequirements;
    evalRequirements = ranked.requirements;
    tagEvidence = ranked.tagEvidence;
    jobTagSource = ranked.descriptionUsed ? 'job-description' : 'job-title';
  }
  const jobEntries = parseTagList(jobTags, 'jobTags');
  const storedRequirements = evalRequirements ?? [];
  const tagInfo = {
    jobTags: jobEntries.map((entry) => entry.raw),
    jobTagSource,
    descriptionUsed: jobTagSource === 'job-description',
    mustHaveTags,
    mustHaveGroups,
    unverifiedRequirements,
    requirements: storedRequirements,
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
    inputRequirements: jobTagSource === 'input' ? storedRequirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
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
      ...(evalRequirements !== null ? { requirements: evalRequirements } : {}),
      ...(tagEvidence !== undefined ? { tagEvidence } : {}),
      ...(candidate.cvExcerpts !== undefined ? { cvExcerpts: candidate.cvExcerpts } : {}),
      yearsOfExperience: candidateSignatures[index].yearsOfExperience,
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
      || localMatch.yearsOfExperience !== chosenCandidate.yearsOfExperience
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
    profilesMatchFingerprint: pMatchFingerprint,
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
    fitSummary: best ? best.fitSummary : null,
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
    requirements: result.requirements ?? [],
    genericOnly: best ? best.genericOnly : false,
    keywordOnlySkills: best ? best.keywordOnlySkills : false,
    unverifiedExternalCandidate: Boolean(result.unverifiedExternalCandidate),
    needsReview: best ? best.needsReview : Boolean(result.needsReview),
    reviewReasons: best ? best.reviewReasons : (Array.isArray(result.reviewReasons) ? result.reviewReasons : []),
    ...(result.countryRuleUnconfirmed === true || job?.countryRule === 'unconfirmed' ? { countryRuleUnconfirmed: true } : {}),
    fitSummary: best ? (best.fitSummary ?? null) : null,
    candidateSource: result.candidateSource ?? 'profiles',
    chosenCandidate: result.chosenCandidate ?? null,
    profileIds: sortedProfileIds(job),
    selectedProfileId: job?.selectedProfileId ?? null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: result.fingerprint,
    profilesFingerprint: result.profilesFingerprint,
    profilesMatchFingerprint: result.profilesMatchFingerprint,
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
  const pMatchFingerprint = profilesMatchFingerprint(home, resolvedProfilesDoc);
  const jobTags = Array.isArray(overrides.jobTags) ? overrides.jobTags : [];
  const jobTagSource = overrides.jobTagSource ?? 'job-description';
  const mustHaveTags = Array.isArray(overrides.mustHaveTags) ? overrides.mustHaveTags : [];
  const mustHaveGroups = Array.isArray(overrides.mustHaveGroups) ? overrides.mustHaveGroups : [];
  const unverifiedRequirements = Array.isArray(overrides.unverifiedRequirements) ? overrides.unverifiedRequirements : [];
  const requirements = Array.isArray(overrides.requirements) ? parseRequirements(overrides.requirements) : [];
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
            ...(overrides.yearsOfExperience !== undefined ? { yearsOfExperience: overrides.yearsOfExperience, hasExplicitYears: true } : {}),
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
    inputRequirements: jobTagSource === 'input' ? requirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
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
  const overlapPercent = overrides.overlapPercent !== undefined ? overrides.overlapPercent : 100;
  let fitSummary;
  if (overrides.fitSummary !== undefined) {
    fitSummary = overrides.fitSummary;
  } else if (overlapPercent === null || (chosenCandidate === null && overrides.cvId === undefined && action !== 'use')) {
    fitSummary = null;
  } else {
    const built = matchCvTags({
      cvTags: overrides.cvTags ?? matchedTags,
      jobTags,
      mustHaveTags,
      mustHaveGroups,
      unverifiedRequirements,
      ...(requirements.length > 0 ? { requirements } : {}),
      yearsOfExperience: chosenCandidate?.yearsOfExperience ?? rawProfile?.yearsOfExperience ?? null,
      tagSource: chosenCandidate?.tagSource ?? 'cv-tags',
    });
    fitSummary = { ...built.fitSummary, overlapPercent };
  }
  return {
    action,
    cvId: overrides.cvId !== undefined ? overrides.cvId : (action === 'use' ? (rawProfile?.cvId ?? null) : null),
    profileId: overrides.profileId !== undefined ? overrides.profileId : (action === 'use' ? (rawProfile?.id ?? null) : null),
    overlapPercent,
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
    requirements,
    genericOnly,
    keywordOnlySkills,
    unverifiedExternalCandidate: Boolean(overrides.unverifiedExternalCandidate),
    needsReview,
    reviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
    fitSummary,
    candidateSource,
    chosenCandidate,
    profileIds: sortedProfileIds(job),
    selectedProfileId: job?.selectedProfileId ?? null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint,
    profilesFingerprint: pFingerprint,
    profilesMatchFingerprint: pMatchFingerprint,
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    decidedAt: overrides.decidedAt ?? now,
  };
}

function withoutJobCopies(jobsDoc, candidates) {
  if (!Array.isArray(candidates)) return candidates;
  const copyIds = new Set();
  const jobs = jobsDoc && typeof jobsDoc === 'object' && jobsDoc.jobs && typeof jobsDoc.jobs === 'object'
    ? Object.values(jobsDoc.jobs)
    : [];
  for (const job of jobs) {
    const copy = job?.jobCopy;
    if (!copy || typeof copy !== 'object') continue;
    if (typeof copy.current?.cvId === 'string' && copy.current.cvId) copyIds.add(copy.current.cvId);
    if (Array.isArray(copy.older)) {
      for (const entry of copy.older) {
        if (typeof entry?.cvId === 'string' && entry.cvId) copyIds.add(entry.cvId);
      }
    }
  }
  return candidates.filter((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return true;
    if (typeof candidate.cvId === 'string' && copyIds.has(candidate.cvId)) return false;
    if (Array.isArray(candidate.tags) && candidate.tags.some((tag) => typeof tag === 'string' && tag.trim().toLowerCase() === 'one job only')) return false;
    return true;
  });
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
  if (!requestedJobId) {
    const jobsDoc = home ? readOptionalDocument(home, 'jobs') : null;
    const filteredInput = Array.isArray(input.candidates)
      ? { ...input, candidates: withoutJobCopies(jobsDoc, input.candidates) }
      : input;
    return { ...evaluateDecision(home, filteredInput, null), saved: false };
  }

  return withLock(home, () => {
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJob(jobsDoc, requestedJobId);
    const filteredInput = Array.isArray(input.candidates)
      ? { ...input, candidates: withoutJobCopies(jobsDoc, input.candidates) }
      : input;
    const result = evaluateDecision(home, filteredInput, job, { profilesDoc });
    job.cvDecision = cvDecisionRecord(result, job, now);
    writeDocument(home, 'jobs', jobsDoc);
    const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
    const chosenProfile = (result.profileId ? profiles.find((p) => p && p.id === result.profileId) : null)
      ?? (result.cvId ? profiles.find((p) => p && p.cvId === result.cvId) : null)
      ?? null;
    if (hasSearchRules(chosenProfile)) {
      const description = readDescriptionText(home, job);
      const reason = searchRuleIssue(job, chosenProfile, { description });
      return { ...result, searchRules: { ok: reason === null, reason }, saved: true };
    }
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
        inputRequirements: decision.jobTagSource === 'input' ? (decision.requirements ?? []) : null,
        inputUnverifiedRequirements: decision.jobTagSource === 'input' ? (decision.unverifiedRequirements ?? []) : null,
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

  const resolvedProfilesDoc = profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: [] });
  let result;
  if (!jobChanged && stale.jobTagSource === 'input' && Array.isArray(stale.jobTags)) {
    result = evaluateDecision(
      home,
      {
        jobTags: stale.jobTags,
        ...(Array.isArray(stale.mustHaveTags) && stale.mustHaveTags.length > 0 ? { mustHaveTags: stale.mustHaveTags } : {}),
        ...(Array.isArray(stale.mustHaveGroups) && stale.mustHaveGroups.length > 0 ? { mustHaveGroups: stale.mustHaveGroups } : {}),
        ...(Array.isArray(stale.unverifiedRequirements) && stale.unverifiedRequirements.length > 0 ? { unverifiedRequirements: stale.unverifiedRequirements } : {}),
        ...(Array.isArray(stale.requirements) && stale.requirements.length > 0 ? { requirements: stale.requirements } : {}),
      },
      job,
      { profilesDoc: resolvedProfilesDoc },
    );
  } else if (desc !== null) {
    result = evaluateDecision(home, {}, job, { profilesDoc: resolvedProfilesDoc });
  } else if (stale.jobTagSource === 'job-description') {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'description-missing' };
  } else if (!jobChanged && (stale.jobTagSource === 'job-title' || !job.descriptionSha256)) {
    result = evaluateDecision(home, {}, job, { profilesDoc: resolvedProfilesDoc });
  } else {
    return { decision: null, fresh: false, recomputed: false, staleReason: 'stale' };
  }

  const matchesProfiles = typeof stale.profilesMatchFingerprint === 'string'
    ? stale.profilesMatchFingerprint === result.profilesMatchFingerprint
    : (
        stale.profilesFingerprint === profilesFingerprint(home, resolvedProfilesDoc, { absentAutoPdf: stale.cvId })
        || stale.profilesFingerprint === profilesFingerprint(home, resolvedProfilesDoc, { absentAutoPdf: true })
      );

  const canKeepSaved = !jobChanged
    && Boolean(currentCvDecision(job))
    && stale.candidateSource === 'input'
    && stale.action === 'use'
    && matchesProfiles
    && !(result.action === 'use' && result.cvId === stale.cvId)
    && isGeneratedPdfNotNewer(home, stale.cvId, stale.decidedAt);

  if (canKeepSaved) {
    return {
      decision: {
        ...stale,
        profilesFingerprint: result.profilesFingerprint,
        profilesMatchFingerprint: result.profilesMatchFingerprint,
      },
      fresh: true,
      recomputed: true,
      staleReason: 'pdf-changed',
    };
  }

  return {
    decision: cvDecisionRecord(result, job, now),
    fresh: true,
    recomputed: true,
    staleReason: jobChanged ? 'job-changed' : 'stale',
  };
}

function isGeneratedPdfNotNewer(home, cvId, decidedAt) {
  const gen = home && cvId ? readGeneratedPdf(home, cvId) : null;
  if (!gen) return true;
  const pdfTime = normalizeCvUpdatedAt(gen.generated.cvUpdatedAt);
  const decidedTime = normalizeCvUpdatedAt(decidedAt);
  if (!pdfTime || !decidedTime) return false;
  return Date.parse(pdfTime) <= Date.parse(decidedTime);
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
  const jobTagSource = decision.jobTagSource ?? 'input';
  let requirements = Array.isArray(decision.requirements) && decision.requirements.length > 0
    ? parseRequirements(decision.requirements)
    : [];
  let tagEvidence;
  if (jobTagSource !== 'input' && home) {
    const extracted = extractJobTags({ title: job?.title ?? '', description: readDescriptionText(home, job) });
    if (requirements.length === 0 && Array.isArray(extracted.requirements) && extracted.requirements.length > 0) {
      requirements = extracted.requirements;
    }
    tagEvidence = extracted.tagEvidence;
  }
  const yearsOfExperience = parseOptionalYears(profile.yearsOfExperience ?? null, 'yearsOfExperience');
  const score = matchCvTags({
    cvTags: profile.tags,
    jobTags: decision.jobTags,
    mustHaveTags,
    mustHaveGroups,
    unverifiedRequirements,
    ...(requirements.length > 0 ? { requirements } : {}),
    ...(tagEvidence ? { tagEvidence } : {}),
    yearsOfExperience,
    tagSource: 'cv-tags',
    countryRuleUnconfirmed,
    countryRuleReason,
  });
  if (!score.matches) return false;

  const rawProfiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const localProfiles = profileCandidateSignatures(home, profilesDoc);
  const pFingerprint = profilesFingerprint(home, profilesDoc);
  const pMatchFingerprint = profilesMatchFingerprint(home, profilesDoc);
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? decision.jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    inputRequirements: jobTagSource === 'input' ? requirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
    candidateSource: 'profiles',
    candidates: localProfiles,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
  });
  const chosenCandidate = candidateSignature(
    home,
    {
      cvId: profile.cvId,
      profileId: profile.id,
      tags: profile.tags,
      tagSource: 'cv-tags',
      cvUpdatedAt: profile.cvUpdatedAt ?? null,
      yearsOfExperience,
      hasExplicitYears: true,
    },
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
      requirements,
      candidateSource: 'profiles',
      chosenCandidate,
      unverifiedExternalCandidate: false,
      fingerprint,
      profilesFingerprint: pFingerprint,
      profilesMatchFingerprint: pMatchFingerprint,
      ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
      ...score,
    },
    job,
    now,
  );
  return true;
}
