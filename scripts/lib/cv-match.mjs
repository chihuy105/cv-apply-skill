import { createHash } from 'node:crypto';
import { keywordText } from './ats.mjs';
import { createDuplicateIndex } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { hasSearchRules, searchRuleIssue } from './firm-limits.mjs';
import { withoutJobCopies } from './job-copy.mjs';
import { hasPriorityRules } from './job-rules.mjs';
import { canonicalTagKey, extractExperienceYears, extractJobTags, extractSkillTagKeys, foldDiacritics, isRoleTag, normalizeTag } from './job-tags.mjs';
import { readLocalCv } from './local-cv.mjs';
import { normalizeCvUpdatedAt, readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { readPriorities } from './priorities.mjs';
import { MAX_EXPERIENCE_YEARS, isLocalCvId, seniorityFromYears } from './settings.mjs';
import { UserError, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';
import { unconfirmedCountryReason } from './board-presets.mjs';

export { normalizeTag };

export const CV_MATCH_RULES_VERSION = 12;
export const CV_MATCH_THRESHOLD_PERCENT = 60;
export const CV_VARIANT_CONFIRM_THRESHOLD_PERCENT = 20;
export const UNATTENDED_MATCH_PERCENT = 75;

const SQL_DATABASE_KEYS = new Set([
  'postgresql', 'mysql', 'sqlite', 'sql server', 'mariadb',
  'oracle', 'oracle db', 'oracle database', 'cockroachdb', 'clickhouse',
  'duckdb', 'snowflake', 'bigquery', 'redshift', 'tsql', 't sql', 'plsql', 'pl sql',
]);
const NOSQL_DATABASE_KEYS = new Set([
  'mongodb', 'redis', 'cassandra', 'dynamodb', 'elasticsearch',
  'firestore', 'couchdb', 'couchbase', 'neo4j', 'cosmosdb',
  'hbase', 'scylladb', 'firebase', 'memcached',
]);

function matchedCvKeysForTag(tagKey, cvSet) {
  if (cvSet.has(tagKey)) return [tagKey];
  if (tagKey === 'sql') return [...cvSet].filter((k) => SQL_DATABASE_KEYS.has(k));
  if (tagKey === 'nosql') return [...cvSet].filter((k) => NOSQL_DATABASE_KEYS.has(k));
  return [];
}

function cvSatisfiesTag(tagKey, cvSet) {
  return matchedCvKeysForTag(tagKey, cvSet).length > 0;
}

export function canonicalMustHaveKey(label) {
  return [...new Set(
    String(label ?? '')
      .split(/\s+or\s+/i)
      .map((part) => canonicalTagKey(part.trim()))
      .filter(Boolean),
  )].sort().join('|');
}

export function canonicalMissingMustHaveKeys(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(canonicalMustHaveKey).filter(Boolean))].sort();
}

const NO_JOB_TAGS_REASON = 'No recognizable job tags were extracted from this job; review the job description before choosing a CV. If no description has been read for this job yet (an ITviec description is read in Claude in Chrome), add it with job add and run this again.';

function missingMustHaveReason(missingMustHaves) {
  return `Missing must-have skills: ${missingMustHaves.join(', ')}.`;
}

function buildHoldReasonForMissingMustHaves(missingMustHaves, unmetDepth = []) {
  if (!Array.isArray(unmetDepth) || unmetDepth.length === 0) {
    return missingMustHaveReason(missingMustHaves);
  }
  const depthGroupKeys = new Set(unmetDepth.map((d) => canonicalMustHaveKey(d.skillLabel)));
  const plainMissing = missingMustHaves.filter((label) => !depthGroupKeys.has(canonicalMustHaveKey(label)));
  const depthLabels = [...new Set(unmetDepth.map((d) => d.reqLabel))];
  if (plainMissing.length === 0) {
    if (unmetDepth.every((d) => d.outcomeKind === 'insufficient-years')) {
      return `Stated experience does not meet required years for: ${depthLabels.join('; ')}.`;
    }
    if (unmetDepth.every((d) => d.outcomeKind === 'missing-skill')) {
      return `Missing required skill or depth for: ${depthLabels.join('; ')}.`;
    }
    return `CV does not state required years or depth for: ${depthLabels.join('; ')}.`;
  }
  return `Missing must-have skills: ${plainMissing.join(', ')}; CV does not state required years or depth for: ${depthLabels.join('; ')}.`;
}

function buildChoiceMissingPhrase(missingMustHaves, unmetDepth = []) {
  if (!Array.isArray(unmetDepth) || unmetDepth.length === 0) {
    return `is missing must-have skills: ${missingMustHaves.join(', ')}`;
  }
  const depthGroupKeys = new Set(unmetDepth.map((d) => canonicalMustHaveKey(d.skillLabel)));
  const plainMissing = missingMustHaves.filter((label) => !depthGroupKeys.has(canonicalMustHaveKey(label)));
  const depthLabels = [...new Set(unmetDepth.map((d) => d.reqLabel))];
  if (plainMissing.length === 0) {
    if (unmetDepth.every((d) => d.outcomeKind === 'insufficient-years')) {
      return `does not meet required years for: ${depthLabels.join('; ')}`;
    }
    if (unmetDepth.every((d) => d.outcomeKind === 'missing-skill')) {
      return `is missing required skill or depth for: ${depthLabels.join('; ')}`;
    }
    return `does not state required years or depth for: ${depthLabels.join('; ')}`;
  }
  return `is missing must-have skills (${plainMissing.join(', ')}) and does not state required years or depth for: ${depthLabels.join('; ')}`;
}

const UNMET_DEPTH_BY_RESULT = new WeakMap();

const VALID_REQ_KINDS = new Set(['skill', 'skill-group', 'experience', 'skill-experience', 'skill-depth', 'skill-proficiency', 'other']);
const VALID_SECTIONS = new Set(['requirements', 'title', 'body', 'preferred', 'other']);

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function trimmedNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseSkillYearsMap(raw, label = 'skillYears') {
  if (raw === undefined || raw === null) return new Map();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError(`${label} must be an object mapping skill names to years.`);
  }
  const map = new Map();
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = canonicalTagKey(rawKey);
    const years = parseOptionalYears(rawVal, `${label}.${rawKey}`);
    if (key && years !== undefined && years !== null) {
      map.set(key, years);
    }
  }
  return map;
}

function loadStandardYears(home) {
  if (!home) return { years: null, skillYears: {} };
  const doc = readOptionalDocument(home, 'questions');
  let years = null;
  const rawSkillYears = {};
  for (const item of Array.isArray(doc?.standard) ? doc.standard : []) {
    if (!item || typeof item !== 'object') continue;
    const val = item.value;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > MAX_EXPERIENCE_YEARS) continue;
    if (item.topic === 'years') {
      years = val;
    } else if (item.topic === 'skill-years') {
      const skillKey = canonicalTagKey(item.skill);
      const keyKey = canonicalTagKey(item.skillKey);
      if (skillKey) rawSkillYears[skillKey] = val;
      if (keyKey) rawSkillYears[keyKey] = val;
    }
  }
  const skillYears = {};
  for (const k of Object.keys(rawSkillYears).sort()) {
    skillYears[k] = rawSkillYears[k];
  }
  return { years, skillYears };
}

function extractMainStackKeys(candidate, localProfile, cvSet) {
  const keys = new Set();
  const addFromText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return;
    for (const key of extractSkillTagKeys(text)) {
      if (cvSatisfiesTag(key, cvSet)) keys.add(key);
    }
  };
  addFromText(localProfile?.name);
  addFromText(localProfile?.cvTitle);
  addFromText(localProfile?.description);
  if (Array.isArray(localProfile?.search?.keywords)) {
    for (const kw of localProfile.search.keywords) addFromText(kw);
  }
  addFromText(candidate?.cvTitle);
  addFromText(candidate?.profileName);
  addFromText(candidate?.targetCategory);
  addFromText(candidate?.category);
  if (Array.isArray(candidate?.keywords)) {
    for (const kw of candidate.keywords) addFromText(kw);
  }
  if (Array.isArray(candidate?.mainStack)) {
    for (const raw of candidate.mainStack) {
      if (typeof raw !== 'string') continue;
      const key = canonicalTagKey(raw);
      if (key && cvSatisfiesTag(key, cvSet)) keys.add(key);
    }
  }
  return [...keys].sort();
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

function parseAlternativeGroups(value) {
  if (!Array.isArray(value)) throw new UserError('alternativeGroups must be a list of tag lists.');
  return value.map((group, idx) => parseTagList(group, `alternativeGroups[${idx}]`));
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

export function canonicalTagKeys(tags) {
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

function canonicalAlternativeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const normalized = [];
  const seen = new Set();
  for (const group of groups) {
    const keys = canonicalTagKeys(group);
    if (keys.length < 2) continue;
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
          ? `skill-experience:${tagEntries.map((t) => t.key).sort().join('|') || 'unknown'}:${minYears}`
          : item.kind === 'skill-depth'
            ? `skill-depth:${tagEntries.map((t) => t.key).sort().join('|') || 'unknown'}`
            : item.kind === 'skill-proficiency'
              ? `skill-proficiency:${tagEntries.map((t) => t.key).sort().join('|') || 'unknown'}`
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

function synthesizeRequirements({ jobEntries, effectiveGroups, scoringGroups = [], unverifiedRequirements, tagEvidenceByKey }) {
  const out = [];
  const seenGroupIds = new Set();
  const keysInGroups = new Set();
  for (const group of effectiveGroups) {
    const keys = group.map((entry) => entry.key);
    for (const k of keys) keysInGroups.add(k);
    const sorted = [...keys].sort();
    const groupId = group.length > 1 ? `group:${sorted.join('|')}` : `skill:${keys[0]}`;
    seenGroupIds.add(groupId);
    const excerpt = keys.map((k) => tagEvidenceByKey.get(k)).find(Boolean) ?? null;
    out.push({
      id: groupId,
      kind: group.length > 1 ? 'skill-group' : 'skill',
      label: group.length > 1 ? group.map((entry) => entry.raw).join(' or ') : group[0].raw,
      tags: group.map((entry) => entry.raw),
      mandatory: true,
      section: null,
      minYears: null,
      excerpt,
    });
  }
  for (const group of scoringGroups) {
    if (group.length < 2) continue;
    const keys = group.map((entry) => entry.key);
    for (const k of keys) keysInGroups.add(k);
    const sorted = [...keys].sort();
    const groupId = `group:${sorted.join('|')}`;
    if (seenGroupIds.has(groupId)) continue;
    seenGroupIds.add(groupId);
    const excerpt = keys.map((k) => tagEvidenceByKey.get(k)).find(Boolean) ?? null;
    out.push({
      id: groupId,
      kind: 'skill-group',
      label: group.map((entry) => entry.raw).join(' or '),
      tags: group.map((entry) => entry.raw),
      mandatory: false,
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

function findSkillDepthEvidence(k, { cvSet, cvRawByKey, skillYearsMap, mainStackSet, cvExcerptsByKey }) {
  const matchedKeys = matchedCvKeysForTag(k, cvSet);
  if (matchedKeys.length === 0) return null;
  const matchedRawTags = matchedKeys.map((mk) => cvRawByKey.get(mk) ?? mk);
  let statedYears = null;
  let statedSource = null;
  let excerptText = null;
  if (skillYearsMap.has(k)) {
    statedYears = skillYearsMap.get(k);
    statedSource = 'standard-answer';
  } else {
    for (const mk of matchedKeys) {
      if (skillYearsMap.has(mk)) {
        statedYears = skillYearsMap.get(mk);
        statedSource = 'standard-answer';
        break;
      }
    }
  }
  if (statedYears === null) {
    const excerptCandidates = [cvExcerptsByKey.get(k), ...matchedKeys.map((mk) => cvExcerptsByKey.get(mk))].filter(Boolean);
    for (const ex of excerptCandidates) {
      const parsed = extractExperienceYears(ex);
      if (parsed !== null) {
        statedYears = parsed;
        statedSource = 'cv-excerpt';
        excerptText = ex;
        break;
      }
    }
  }
  const isMainStack = mainStackSet.has(k) || matchedKeys.some((mk) => mainStackSet.has(mk));
  return { matchedKeys, matchedRawTags, statedYears, statedSource, excerptText, isMainStack };
}

function evaluateSkillDepthRequirement(req, { cvSet, cvRawByKey, skillYearsMap, mainStackSet, yearsOfExperience, cvExcerptsByKey, tagSource }) {
  const reqTagKeys = req.tags.map((t) => canonicalTagKey(t)).filter(Boolean);
  let best = null;
  for (const k of reqTagKeys) {
    const ev = findSkillDepthEvidence(k, { cvSet, cvRawByKey, skillYearsMap, mainStackSet, cvExcerptsByKey });
    if (!ev) {
      const cand = { rank: 0, outcomeKind: 'missing-skill' };
      if (!best || cand.rank > best.rank) best = cand;
      continue;
    }
    const { matchedKeys, matchedRawTags, statedYears, statedSource, excerptText, isMainStack } = ev;
    let cand;
    if (statedYears !== null && statedYears !== undefined) {
      if (req.kind === 'skill-experience') {
        if (statedYears >= req.minYears) {
          cand = { rank: 4, outcomeKind: 'met', statedYears, statedSource, excerptText, matchedKeys, matchedRawTags };
        } else {
          cand = { rank: 1, outcomeKind: 'insufficient-years', statedYears, statedSource, excerptText, matchedKeys, matchedRawTags };
        }
      } else if (statedYears >= 2) {
        cand = { rank: 4, outcomeKind: 'met', statedYears, statedSource, excerptText, matchedKeys, matchedRawTags };
      } else if (statedYears === 0) {
        cand = { rank: 1, outcomeKind: 'insufficient-years', statedYears, statedSource, excerptText, matchedKeys, matchedRawTags };
      } else {
        cand = { rank: 2, outcomeKind: 'unverified-depth', statedYears, statedSource, excerptText, matchedKeys, matchedRawTags };
      }
    } else if (isMainStack) {
      if (req.kind === 'skill-experience') {
        if (yearsOfExperience !== null && yearsOfExperience < req.minYears) {
          cand = { rank: 1, outcomeKind: 'insufficient-years', statedYears: yearsOfExperience, statedSource: 'profile-experience', excerptText: null, matchedKeys, matchedRawTags };
        } else {
          cand = { rank: 3, outcomeKind: 'main-stack-unclear', statedYears: null, statedSource: null, excerptText: null, matchedKeys, matchedRawTags };
        }
      } else {
        cand = { rank: 4, outcomeKind: 'met', statedYears: null, statedSource: 'cv-main-stack', excerptText: null, matchedKeys, matchedRawTags };
      }
    } else {
      cand = { rank: 2, outcomeKind: 'unverified-depth', statedYears: null, statedSource: null, excerptText: null, matchedKeys, matchedRawTags };
    }
    if (!best || cand.rank > best.rank) best = cand;
  }
  if (!best) best = { rank: 0, outcomeKind: 'missing-skill' };
  if (best.rank === 4) {
    let cvEvidence;
    if (best.statedSource === 'standard-answer') {
      cvEvidence = `Standard answer: ${best.statedYears} years of ${best.matchedRawTags.join(', ')}`;
    } else if (best.statedSource === 'cv-excerpt') {
      cvEvidence = best.excerptText;
    } else {
      cvEvidence = `CV main stack: ${best.matchedRawTags.join(', ')}`;
    }
    return { status: 'met', holds: false, creditsSkill: true, outcomeKind: 'met', cvSource: best.statedSource, cvEvidence, reason: null };
  }
  if (best.rank === 3) {
    const cvSource = tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
    const cvEvidence = `${cvSource === 'search-keywords' ? 'Search keyword only (unverified): ' : 'Saved CV tag: '}${best.matchedRawTags.join(', ')} (skill duration unverified)`;
    return {
      status: 'unclear',
      holds: false,
      creditsSkill: true,
      outcomeKind: 'main-stack-unclear',
      cvSource,
      cvEvidence,
      reason: `CV lists ${best.matchedRawTags.join(', ')}, but skill-specific duration (${req.label}) cannot be verified from tags or general experience.`,
    };
  }
  if (best.rank === 2) {
    let cvSource;
    let cvEvidence;
    if (best.statedSource === 'standard-answer') {
      cvSource = 'standard-answer';
      cvEvidence = `Standard answer: ${best.statedYears} years of ${best.matchedRawTags.join(', ')}`;
    } else if (best.statedSource === 'cv-excerpt') {
      cvSource = 'cv-excerpt';
      cvEvidence = best.excerptText;
    } else {
      cvSource = tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
      cvEvidence = `${cvSource === 'search-keywords' ? 'Search keyword only (unverified): ' : 'Saved CV tag: '}${best.matchedRawTags.join(', ')} (skill duration unverified)`;
    }
    return {
      status: 'unclear',
      holds: true,
      creditsSkill: false,
      outcomeKind: 'unverified-depth',
      cvSource,
      cvEvidence,
      reason: `CV lists ${best.matchedRawTags.join(', ')}, but does not state years or depth for ${req.label} (skill-specific duration unverified).`,
    };
  }
  if (best.rank === 1) {
    let cvEvidence;
    if (best.statedSource === 'standard-answer') {
      cvEvidence = `Standard answer: ${best.statedYears} years of ${best.matchedRawTags.join(', ')}`;
    } else if (best.statedSource === 'cv-excerpt') {
      cvEvidence = best.excerptText;
    } else {
      cvEvidence = `Profile experience: ${best.statedYears} years`;
    }
    return {
      status: 'missing',
      holds: true,
      creditsSkill: false,
      outcomeKind: 'insufficient-years',
      cvSource: best.statedSource,
      cvEvidence,
      reason: `Stated experience (${best.statedYears} years) is below ${req.label}.`,
    };
  }
  return {
    status: 'missing',
    holds: true,
    creditsSkill: false,
    outcomeKind: 'missing-skill',
    cvSource: null,
    cvEvidence: null,
    reason: req.kind === 'skill-depth'
      ? `Missing skill for depth requirement: ${req.label}.`
      : `Missing skill for duration requirement: ${req.label}.`,
  };
}

function evaluateSkillProficiencyRequirement(req, { cvSet, cvRawByKey, skillYearsMap, mainStackSet, cvExcerptsByKey, tagSource }) {
  const reqTagKeys = req.tags.map((t) => canonicalTagKey(t)).filter(Boolean);
  let best = null;
  for (const k of reqTagKeys) {
    const ev = findSkillDepthEvidence(k, { cvSet, cvRawByKey, skillYearsMap, mainStackSet, cvExcerptsByKey });
    if (!ev) continue;
    const { matchedRawTags, statedYears, statedSource, excerptText, isMainStack } = ev;
    let cand;
    if (statedYears !== null && statedYears >= 2) {
      cand = { rank: 3, statedYears, statedSource, excerptText, matchedRawTags };
    } else if (isMainStack) {
      cand = { rank: 3, statedYears: null, statedSource: 'cv-main-stack', excerptText: null, matchedRawTags };
    } else if (statedYears !== null) {
      cand = { rank: 2, statedYears, statedSource, excerptText, matchedRawTags };
    } else {
      cand = { rank: 1, statedYears: null, statedSource: null, excerptText: null, matchedRawTags };
    }
    if (!best || cand.rank > best.rank) best = cand;
  }
  if (!best) {
    return { status: 'missing', cvSource: null, cvEvidence: null, reason: null };
  }
  if (best.rank === 3) {
    let cvEvidence;
    if (best.statedSource === 'standard-answer') {
      cvEvidence = `Standard answer: ${best.statedYears} years of ${best.matchedRawTags.join(', ')}`;
    } else if (best.statedSource === 'cv-excerpt') {
      cvEvidence = best.excerptText;
    } else {
      cvEvidence = `CV main stack: ${best.matchedRawTags.join(', ')}`;
    }
    return { status: 'met', cvSource: best.statedSource, cvEvidence, reason: null };
  }
  let cvSource;
  let cvEvidence;
  if (best.statedSource === 'standard-answer') {
    cvSource = 'standard-answer';
    cvEvidence = `Standard answer: ${best.statedYears} years of ${best.matchedRawTags.join(', ')}`;
  } else if (best.statedSource === 'cv-excerpt') {
    cvSource = 'cv-excerpt';
    cvEvidence = best.excerptText;
  } else {
    cvSource = tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
    cvEvidence = `${cvSource === 'search-keywords' ? 'Search keyword only (unverified): ' : 'Saved CV tag: '}${best.matchedRawTags.join(', ')} (proficiency unstated)`;
  }
  return {
    status: 'unclear',
    cvSource,
    cvEvidence,
    reason: `CV lists ${best.matchedRawTags.join(', ')}, but does not state how strong (${req.label}).`,
  };
}

export function matchCvTags(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The cv match input must be a JSON object.');
  }
  const cvEntries = parseTagList(input.cvTags, 'cvTags');
  const jobEntries = parseTagList(input.jobTags, 'jobTags');
  const mustHaveTagEntries = input.mustHaveTags !== undefined ? parseTagList(input.mustHaveTags, 'mustHaveTags') : [];
  const mustHaveGroupEntries = input.mustHaveGroups !== undefined ? parseMustHaveGroups(input.mustHaveGroups) : [];
  const hasExplicitAltGroups = input.alternativeGroups !== undefined;
  const alternativeGroupEntries = hasExplicitAltGroups ? parseAlternativeGroups(input.alternativeGroups) : [];
  const unverifiedRequirements = input.unverifiedRequirements !== undefined ? parseStringList(input.unverifiedRequirements, 'unverifiedRequirements') : [];
  const tagSource = input.tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
  const countryRuleUnconfirmed = input.countryRuleUnconfirmed === true;
  const countryRuleReason = typeof input.countryRuleReason === 'string' && input.countryRuleReason.trim() ? input.countryRuleReason.trim() : null;
  const yearsOfExperience = input.yearsOfExperience !== undefined ? parseOptionalYears(input.yearsOfExperience, 'yearsOfExperience') : null;
  const skillYearsMap = input.skillYears !== undefined ? parseSkillYearsMap(input.skillYears, 'skillYears') : new Map();
  const mainStackEntries = input.mainStack !== undefined && input.mainStack !== null ? parseTagList(input.mainStack, 'mainStack') : [];
  const mainStackSet = new Set(mainStackEntries.map((entry) => entry.key));
  const tagEvidenceByKey = parseStringMap(input.tagEvidence, 'tagEvidence');
  const cvExcerptsByKey = parseStringMap(input.cvExcerpts, 'cvExcerpts');
  const explicitRequirements = input.requirements !== undefined ? parseRequirements(input.requirements) : null;

  const cvSet = new Set(cvEntries.map((entry) => entry.key));
  const cvRawByKey = new Map(cvEntries.map((entry) => [entry.key, entry.raw]));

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

  const candidateScoringGroups = hasExplicitAltGroups
    ? alternativeGroupEntries.filter((group) => group.length >= 2)
    : [
        ...effectiveGroups.filter((group) => group.length >= 2),
        ...(explicitRequirements ?? [])
          .filter((req) => req.kind === 'skill-group')
          .map((req) => parseTagList(req.tags, 'requirements.tags'))
          .filter((group) => group.length >= 2),
      ];
  const standaloneSkillKeys = new Set();
  for (const group of effectiveGroups) {
    if (group.length === 1) standaloneSkillKeys.add(group[0].key);
  }
  for (const req of explicitRequirements ?? []) {
    if (req.kind !== 'skill') continue;
    for (const tag of req.tags) {
      const key = canonicalTagKey(tag);
      if (key) standaloneSkillKeys.add(key);
    }
  }

  const jobKeySet = new Set(jobEntries.map((entry) => entry.key));
  const activeScoringGroups = [];
  const seenScoringIds = new Set();
  const coveredJobKeys = new Set();
  if (jobEntries.length > 0) {
    for (const group of candidateScoringGroups) {
      if (group.every((entry) => standaloneSkillKeys.has(entry.key))) continue;
      const id = group.map((entry) => entry.key).sort().join('|');
      if (seenScoringIds.has(id)) continue;
      seenScoringIds.add(id);
      if (!group.some((entry) => jobKeySet.has(entry.key))) continue;
      activeScoringGroups.push(group);
      for (const entry of group) {
        if (!standaloneSkillKeys.has(entry.key)) coveredJobKeys.add(entry.key);
      }
    }
  }

  const requirementsToEval = explicitRequirements ?? synthesizeRequirements({
    jobEntries,
    effectiveGroups,
    scoringGroups: activeScoringGroups,
    unverifiedRequirements,
    tagEvidenceByKey,
  });

  const depthEvalByReqIndex = new Map();
  const unmetDepthRequirements = [];
  const unmetDepthSkillKeys = new Set();
  const unmetDepthGroupIds = new Set();
  for (let idx = 0; idx < requirementsToEval.length; idx += 1) {
    const req = requirementsToEval[idx];
    if (req.kind !== 'skill-experience' && req.kind !== 'skill-depth') continue;
    const evalRes = evaluateSkillDepthRequirement(req, {
      cvSet,
      cvRawByKey,
      skillYearsMap,
      mainStackSet,
      yearsOfExperience,
      cvExcerptsByKey,
      tagSource,
    });
    depthEvalByReqIndex.set(idx, evalRes);
    if (req.mandatory && evalRes.holds) {
      const reqKeys = req.tags.map((t) => canonicalTagKey(t)).filter(Boolean);
      const sortedGroupKey = [...new Set(reqKeys)].sort().join('|');
      if (sortedGroupKey) {
        if (reqKeys.length > 1) unmetDepthGroupIds.add(sortedGroupKey);
        for (const k of reqKeys) unmetDepthSkillKeys.add(k);
        unmetDepthRequirements.push({
          groupKey: sortedGroupKey,
          skillLabel: req.tags.join(' or '),
          reqLabel: req.label,
          outcomeKind: evalRes.outcomeKind,
        });
      }
    }
  }

  const matchedTags = [];
  const seenMatchedKey = new Set();
  const missingTags = [];
  let matchedCount = 0;
  let jobTagCount = 0;

  for (const entry of jobEntries) {
    if (coveredJobKeys.has(entry.key)) continue;
    jobTagCount += 1;
    const matchedKeys = matchedCvKeysForTag(entry.key, cvSet);
    const depthBlocked = unmetDepthSkillKeys.has(entry.key)
      || (matchedKeys.length > 0 && matchedKeys.every((mk) => unmetDepthSkillKeys.has(mk)));
    if (matchedKeys.length > 0 && !depthBlocked) {
      matchedCount += 1;
      if (!seenMatchedKey.has(entry.key)) {
        seenMatchedKey.add(entry.key);
        matchedTags.push(entry.raw);
      }
    } else {
      missingTags.push(entry.raw);
    }
  }

  for (const group of activeScoringGroups) {
    jobTagCount += 1;
    const groupId = group.map((entry) => entry.key).sort().join('|');
    const groupMatches = group.filter((entry) => cvSatisfiesTag(entry.key, cvSet));
    const depthBlocked = unmetDepthGroupIds.has(groupId)
      || (groupMatches.length > 0 && groupMatches.every((entry) => {
        if (unmetDepthSkillKeys.has(entry.key)) return true;
        const mks = matchedCvKeysForTag(entry.key, cvSet);
        return mks.length > 0 && mks.every((mk) => unmetDepthSkillKeys.has(mk));
      }));
    if (groupMatches.length > 0 && !depthBlocked) {
      matchedCount += 1;
      for (const entry of groupMatches) {
        if (!seenMatchedKey.has(entry.key)) {
          seenMatchedKey.add(entry.key);
          matchedTags.push(entry.raw);
        }
      }
    } else {
      missingTags.push(group.map((entry) => entry.raw).join(' or '));
    }
  }

  const matchedSkills = matchedTags.filter((tag) => !isRoleTag(tag));
  const matchedRoles = matchedTags.filter((tag) => isRoleTag(tag));
  const missingSkills = missingTags.filter((tag) => !isRoleTag(tag));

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
    if (!group.some((entry) => cvSatisfiesTag(entry.key, cvSet))) {
      missingMustHaves.push(group.length === 1 ? group[0].raw : group.map((entry) => entry.raw).join(' or '));
      missingMustHaveKeySet.add(group.map((entry) => entry.key).sort().join('|'));
    }
  }
  for (const unmet of unmetDepthRequirements) {
    if (!missingMustHaveKeySet.has(unmet.groupKey)) {
      missingMustHaves.push(unmet.skillLabel);
      missingMustHaveKeySet.add(unmet.groupKey);
    }
  }
  const mustHaveGroups = effectiveGroups.map((group) => group.map((entry) => entry.raw));

  const cvTagCount = cvEntries.length;
  const overlapShare = jobTagCount === 0 ? 0 : matchedCount / jobTagCount;
  const overlapPercent = roundPercent(matchedCount, jobTagCount);
  const matches = jobTagCount > 0 && missingMustHaves.length === 0 && matchedCount * 100 >= jobTagCount * CV_MATCH_THRESHOLD_PERCENT;
  const needsVariantConfirm = jobTagCount > 0 && matchedCount * 100 < jobTagCount * CV_VARIANT_CONFIRM_THRESHOLD_PERCENT;
  const genericOnly = matchedCount > 0 && matchedSkills.length === 0;
  const keywordOnlySkills = tagSource === 'search-keywords' && matchedSkills.length > 0;

  const evaluatedReqs = requirementsToEval.map((req, idx) => {
    const reqTagKeys = req.tags.map((t) => canonicalTagKey(t)).filter(Boolean);
    const jobExcerpt = req.excerpt ?? reqTagKeys.map((k) => tagEvidenceByKey.get(k)).find(Boolean) ?? null;

    if (req.kind === 'skill' || req.kind === 'skill-group') {
      const matchedKeys = [...new Set(reqTagKeys.flatMap((k) => matchedCvKeysForTag(k, cvSet)))];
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

    if (req.kind === 'skill-experience' || req.kind === 'skill-depth') {
      const depthRes = depthEvalByReqIndex.get(idx);
      return {
        id: req.id,
        kind: req.kind,
        label: req.label,
        mandatory: req.mandatory,
        status: depthRes.status,
        evidence: { jobExcerpt, cvEvidence: depthRes.cvEvidence, cvSource: depthRes.cvSource },
        reason: depthRes.reason,
      };
    }

    if (req.kind === 'skill-proficiency') {
      const profRes = evaluateSkillProficiencyRequirement(req, {
        cvSet,
        cvRawByKey,
        skillYearsMap,
        mainStackSet,
        cvExcerptsByKey,
        tagSource,
      });
      return {
        id: req.id,
        kind: req.kind,
        label: req.label,
        mandatory: req.mandatory,
        status: profRes.status,
        evidence: { jobExcerpt, cvEvidence: profRes.cvEvidence, cvSource: profRes.cvSource },
        reason: profRes.reason,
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
    const depthGroupKeys = new Set(unmetDepthRequirements.map((d) => canonicalMustHaveKey(d.skillLabel)));
    const plainMissing = missingMustHaves.filter((label) => !depthGroupKeys.has(canonicalMustHaveKey(label)));
    if (plainMissing.length > 0) {
      reviewReasons.push(missingMustHaveReason(plainMissing));
    }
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
    if (evReq.kind === 'experience' || evReq.kind === 'skill-experience' || evReq.kind === 'skill-depth' || evReq.kind === 'skill-proficiency') {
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

  const result = {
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
    alternativeGroups: activeScoringGroups.map((group) => group.map((entry) => entry.raw)),
    missingMustHaves,
    unverifiedRequirements,
    genericOnly,
    keywordOnlySkills,
    needsReview,
    reviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
    fitSummary,
  };
  if (unmetDepthRequirements.length > 0) {
    UNMET_DEPTH_BY_RESULT.set(result, unmetDepthRequirements);
  }
  return result;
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
    const targetCategory = cleanOptionalId(item.targetCategory, `candidates[${idx}].targetCategory`, 200);
    const category = cleanOptionalId(item.category, `candidates[${idx}].category`, 200);
    const keywords = item.keywords !== undefined && item.keywords !== null
      ? parseStringList(item.keywords, `candidates[${idx}].keywords`)
      : undefined;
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
    const skillYears = item.skillYears !== undefined && item.skillYears !== null
      ? Object.fromEntries(parseSkillYearsMap(item.skillYears, `candidates[${idx}].skillYears`))
      : undefined;
    const mainStack = item.mainStack !== undefined && item.mainStack !== null
      ? parseTagList(item.mainStack, `candidates[${idx}].mainStack`).map((t) => t.raw)
      : undefined;
    return {
      cvId,
      profileId,
      cvTitle,
      ...(targetCategory ? { targetCategory } : {}),
      ...(category ? { category } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      tags: item.tags,
      tagSource,
      cvRevision,
      cvUpdatedAt,
      updatedAt,
      yearsOfExperience,
      hasExplicitYears,
      cvExcerpts,
      ...(skillYears !== undefined ? { skillYears } : {}),
      ...(mainStack !== undefined ? { mainStack } : {}),
    };
  });
}

export function profileTags(profile) {
  if (Array.isArray(profile?.tags) && profile.tags.length > 0) return profile.tags;
  if (profile?.basedOnCvId) return [];
  return Array.isArray(profile?.search?.keywords) ? profile.search.keywords : [];
}

export function profileTagSource(profile) {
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

const GENERIC_TITLE_WORDS = new Set([
  'cv', 'resume', 'untitled', 'copy', 'draft', 'final', 'updated', 'main', 'default', 'primary', 'general',
  'personal', 'profile', 'my', 'the', 'a', 'an', 'of', 'for', 'and', 'or', 'with', 'in', 'at', 'to', 'on',
  'developer', 'dev', 'engineer', 'engineering', 'programmer', 'coder', 'specialist', 'architect',
  'consultant', 'analyst', 'manager', 'lead', 'leader', 'head', 'director', 'principal', 'staff',
  'senior', 'sr', 'mid', 'middle', 'junior', 'jr', 'entry', 'associate', 'intern', 'internship',
  'fresher', 'trainee', 'software', 'application', 'applications', 'app', 'apps', 'system', 'systems',
  'tech', 'technical', 'technology', 'it', 'product', 'platform', 'solutions', 'solution',
  'remote', 'hybrid', 'onsite', 'full', 'time', 'part', 'contract', 'freelance',
  'lap', 'trinh', 'vien', 'ky', 'su', 'chuyen', 'phat', 'trien', 'phan', 'mem', 'ung', 'dung',
  'he', 'thong', 'cong', 'nghe', 'tin', 'truong', 'nhom', 'quan', 'ly',
  'thuc', 'tap', 'sinh', 'moi', 'ra', 'cao', 'cap', 'toan', 'thoi', 'gian',
]);

const GENERIC_TITLE_PHRASES = new Set([
  'nhan vien',
  'chuyen vien',
  'lap trinh vien',
  'ky su',
]);

const CV_EDGE_NOISE = new Set([
  'cv', 'resume', 'profile', 'copy', 'draft', 'final', 'updated',
  'senior', 'sr', 'junior', 'jr', 'mid', 'middle', 'lead', 'leader',
  'staff', 'principal', 'head', 'associate', 'entry',
]);

const ROLE_SUFFIX_WORDS = new Set([
  'developer', 'engineer', 'programmer', 'coder', 'specialist', 'dev',
]);

const AMBIGUOUS_ALONE_CORES = new Set([
  'data', 'system', 'systems', 'software', 'product', 'platform', 'cloud', 'web',
  'application', 'app', 'network', 'support', 'operations', 'ops', 'business',
  'project', 'program', 'quality', 'test', 'testing', 'site', 'staff',
  'full', 'front', 'back', 'end', 'stack', 'tech', 'technical', 'it',
]);

const VIETNAMESE_TITLE_ROLE_ALIASES = [
  ['di dong', 'mobile'],
  ['kiem thu phan mem', 'qa'],
  ['ky su kiem thu', 'qa'],
  ['ky su du lieu', 'data engineering'],
  ['khoa hoc du lieu', 'data science'],
];

function foldTitleText(text) {
  const folded = foldDiacritics(text).replace(/([a-z0-9])\+(?=[a-z])/gi, '$1 ');
  return keywordText(folded);
}

function cleanTitlePhrase(text) {
  const tokens = foldTitleText(text).split(' ').filter(Boolean);
  while (tokens.length > 0 && CV_EDGE_NOISE.has(tokens[0])) tokens.shift();
  while (tokens.length > 0 && CV_EDGE_NOISE.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ');
}

function isGenericTitlePhrase(phrase) {
  if (!phrase) return true;
  if (GENERIC_TITLE_PHRASES.has(phrase)) return true;
  const tokens = phrase.split(' ').filter(Boolean);
  return tokens.length === 0 || tokens.every((token) => GENERIC_TITLE_WORDS.has(token));
}

function stripRoleFromPhrase(phrase) {
  const tokens = phrase.split(' ').filter(Boolean);
  if (tokens.length >= 4 && tokens[0] === 'lap' && tokens[1] === 'trinh' && tokens[2] === 'vien') {
    tokens.splice(0, 3);
  } else if (tokens.length >= 3 && tokens[0] === 'ky' && tokens[1] === 'su') {
    tokens.splice(0, 2);
  }
  while (tokens.length > 1 && ROLE_SUFFIX_WORDS.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  const core = tokens.join(' ');
  if (!core || core.length < 2 || core === phrase) return null;
  if (isGenericTitlePhrase(core) || AMBIGUOUS_ALONE_CORES.has(core)) return null;
  return core;
}

function extractTitleTagInfo(text) {
  const keys = new Set();
  const displayByKey = new Map();
  if (!trimmedNonEmpty(text)) return { keys, displayByKey };
  const fromTitle = extractJobTags({ title: text, description: null }).fromTitle;
  for (const tag of fromTitle) {
    const key = canonicalTagKey(tag);
    if (key && !keys.has(key)) {
      keys.add(key);
      displayByKey.set(key, tag);
    }
  }
  const folded = ` ${foldTitleText(text)} `;
  for (const [phrase, canonical] of VIETNAMESE_TITLE_ROLE_ALIASES) {
    if (folded.includes(` ${phrase} `)) {
      const key = canonicalTagKey(canonical);
      if (key && !keys.has(key)) {
        keys.add(key);
        displayByKey.set(key, canonical);
      }
    }
  }
  return { keys, displayByKey };
}

function matchCandidateTitle(candidate, localProfile, jobTitle) {
  const empty = { primaryTerms: [], tagTerms: [] };
  const cleanJobTitle = trimmedNonEmpty(jobTitle);
  if (!cleanJobTitle) return empty;
  const foldedTitle = foldTitleText(cleanJobTitle);
  const paddedTitle = ` ${foldedTitle} `;
  const titleTags = extractTitleTagInfo(cleanJobTitle);

  const primaryTerms = [];
  const seenPrimary = new Set();
  const addPrimary = (term) => {
    const clean = trimmedNonEmpty(term);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seenPrimary.has(key)) return;
    seenPrimary.add(key);
    primaryTerms.push(clean);
  };

  const primarySources = [
    ...(Array.isArray(localProfile?.search?.keywords) ? localProfile.search.keywords.map((value) => ({ value, allowCoreStrip: true })) : []),
    ...(Array.isArray(candidate.keywords) ? candidate.keywords.map((value) => ({ value, allowCoreStrip: true })) : []),
    { value: localProfile?.name, allowCoreStrip: false },
    { value: candidate.targetCategory, allowCoreStrip: true },
    { value: candidate.category, allowCoreStrip: true },
    { value: candidate.cvTitle ?? localProfile?.cvTitle, allowCoreStrip: false },
  ];

  for (const { value, allowCoreStrip } of primarySources) {
    const raw = trimmedNonEmpty(value);
    if (!raw) continue;
    const rawTags = extractTitleTagInfo(raw);
    for (const key of rawTags.keys) {
      if (titleTags.keys.has(key)) {
        addPrimary(titleTags.displayByKey.get(key) ?? rawTags.displayByKey.get(key) ?? raw);
      }
    }
    const phrase = cleanTitlePhrase(raw);
    if (phrase && !isGenericTitlePhrase(phrase)) {
      if (paddedTitle.includes(` ${phrase} `)) {
        addPrimary(raw);
      } else if (allowCoreStrip) {
        const core = stripRoleFromPhrase(phrase);
        if (core && paddedTitle.includes(` ${core} `)) {
          addPrimary(raw);
        }
      }
    }
  }

  const tagTerms = [];
  const seenTag = new Set();
  for (const rawTag of Array.isArray(candidate.tags) ? candidate.tags : []) {
    const key = canonicalTagKey(rawTag);
    if (!key || !titleTags.keys.has(key) || seenTag.has(key)) continue;
    seenTag.add(key);
    tagTerms.push(titleTags.displayByKey.get(key) ?? String(rawTag).trim());
  }

  return { primaryTerms, tagTerms };
}

function buildInputTitleSignals(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const rows = candidates
    .map((c) => {
      const skillYears = c.skillYears && typeof c.skillYears === 'object'
        ? Object.fromEntries([...parseSkillYearsMap(c.skillYears)].sort(([a], [b]) => a.localeCompare(b)))
        : null;
      const mainStack = Array.isArray(c.mainStack) ? canonicalTagKeys(c.mainStack) : null;
      return {
        cvId: c.cvId,
        profileId: c.profileId ?? null,
        cvTitle: trimmedNonEmpty(c.cvTitle),
        targetCategory: trimmedNonEmpty(c.targetCategory),
        category: trimmedNonEmpty(c.category),
        keywords: [...new Set((Array.isArray(c.keywords) ? c.keywords : []).map(foldTitleText).filter(Boolean))].sort(),
        ...(skillYears && Object.keys(skillYears).length > 0 ? { skillYears } : {}),
        ...(mainStack && mainStack.length > 0 ? { mainStack } : {}),
      };
    })
    .sort((a, b) => (
      String(a.cvId).localeCompare(String(b.cvId))
      || String(a.profileId ?? '').localeCompare(String(b.profileId ?? ''))
      || String(a.cvTitle ?? '').localeCompare(String(b.cvTitle ?? ''))
    ));
  const hasAny = rows.some((row) => (
    row.cvTitle !== null
    || row.targetCategory !== null
    || row.category !== null
    || row.keywords.length > 0
    || row.skillYears !== undefined
    || row.mainStack !== undefined
  ));
  return hasAny ? rows : null;
}

function profileCandidateSignatures(home, profilesDoc, { includeAutoPdf = true, absentAutoPdf = false } = {}) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  return [...profiles]
    .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')) || String(a?.cvId ?? '').localeCompare(String(b?.cvId ?? '')))
    .map((profile) => ({
      id: profile.id,
      cvId: profile.cvId,
      name: trimmedNonEmpty(profile.name),
      cvTitle: trimmedNonEmpty(profile.cvTitle),
      description: trimmedNonEmpty(profile.description),
      keywords: [...new Set((profile.search?.keywords ?? []).map(foldTitleText).filter(Boolean))].sort(),
      tags: canonicalTagKeys(profileTags(profile)),
      tagSource: profileTagSource(profile),
      cvRevision: cvRevisionOf(home, null, profile, { includeAutoPdf, absentAutoPdf }),
      yearsOfExperience: profile.yearsOfExperience ?? null,
    }));
}

function legacyV3ProfilesMatchFingerprint(home, profilesDoc, { includeAutoPdf = false } = {}) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const v3Profiles = [...profiles]
    .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')) || String(a?.cvId ?? '').localeCompare(String(b?.cvId ?? '')))
    .map((profile) => ({
      id: profile.id,
      cvId: profile.cvId,
      tags: canonicalTagKeys(profileTags(profile)),
      tagSource: profileTagSource(profile),
      cvRevision: cvRevisionOf(home, null, profile, { includeAutoPdf, absentAutoPdf: false }),
      yearsOfExperience: profile.yearsOfExperience ?? null,
    }));
  return sha256Text(JSON.stringify({ rulesVersion: 3, profiles: v3Profiles }));
}

function hasStandardYears(standardYears) {
  return Boolean(standardYears && (standardYears.years !== null || Object.keys(standardYears.skillYears ?? {}).length > 0));
}

export function profilesFingerprint(home, profilesDoc, options = {}) {
  const standardYears = loadStandardYears(home);
  return sha256Text(JSON.stringify({
    rulesVersion: CV_MATCH_RULES_VERSION,
    profiles: profileCandidateSignatures(home, profilesDoc, options),
    ...(hasStandardYears(standardYears) ? { standardYears } : {}),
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
  inputAlternativeGroups = null,
  inputRequirements = null,
  inputUnverifiedRequirements = null,
  candidateSource = 'profiles',
  candidates = [],
  inputTitleSignals = null,
  localProfiles = [],
  profileIds = [],
  countryRule = null,
  standardYears = null,
} = {}) {
  const isInputJob = jobTagSource === 'input';
  const normAlt = isInputJob ? canonicalAlternativeGroups(inputAlternativeGroups) : [];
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
    ...(normAlt.length > 0 ? { inputAlternativeGroups: normAlt } : {}),
    inputRequirements: isInputJob ? canonicalRequirements(inputRequirements) : null,
    inputUnverifiedRequirements: isInputJob ? parseStringList(inputUnverifiedRequirements ?? [], 'unverifiedRequirements').sort() : null,
    candidateSource,
    profileIds: [...new Set((profileIds ?? []).filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].sort(),
    candidates: normalizedCandidates,
    ...(inputTitleSignals !== null ? { inputTitleSignals } : {}),
    localProfiles,
    ...(countryRule !== null ? { countryRule } : {}),
    ...(hasStandardYears(standardYears) ? { standardYears } : {}),
  }));
}

function loadProfileCandidates(profilesDoc) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  return profiles.map((profile) => ({
    cvId: profile.cvId,
    profileId: profile.id,
    cvTitle: profile.cvTitle ?? null,
    profileName: profile.name ?? null,
    keywords: Array.isArray(profile.search?.keywords) ? [...profile.search.keywords] : [],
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
  const titleDiff = (b._titlePriority ?? 0) - (a._titlePriority ?? 0);
  if (titleDiff !== 0) return titleDiff;
  const matchDiff = (b.matches ? 1 : 0) - (a.matches ? 1 : 0);
  if (matchDiff !== 0) return matchDiff;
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
  let alternativeGroups = [];
  let unverifiedRequirements = [];
  let evalRequirements = null;
  let tagEvidence;
  let jobTagSource;
  if (input.jobTags !== undefined) {
    if (!Array.isArray(input.jobTags)) throw new UserError('jobTags must be a list of strings.');
    jobTags = input.jobTags;
    mustHaveTags = input.mustHaveTags !== undefined ? parseTagList(input.mustHaveTags, 'mustHaveTags').map((entry) => entry.raw) : [];
    const explicitInputMustHaveGroups = input.mustHaveGroups !== undefined ? parseMustHaveGroups(input.mustHaveGroups).map((group) => group.map((entry) => entry.raw)) : [];
    mustHaveGroups = explicitInputMustHaveGroups;
    const hasInputAlt = input.alternativeGroups !== undefined;
    const inputAlt = hasInputAlt ? parseAlternativeGroups(input.alternativeGroups).map((group) => group.map((entry) => entry.raw)) : [];
    alternativeGroups = hasInputAlt
      ? inputAlt
      : (descRanked !== null ? explicitInputMustHaveGroups.filter((g) => g.length >= 2) : explicitInputMustHaveGroups.filter((g) => g.length >= 2));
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
      const descMandatoryNonGroup = descMandatoryReqs.filter((req) => req.kind === 'experience' || req.kind === 'skill-experience' || req.kind === 'skill-depth' || req.kind === 'skill-proficiency');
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
          scoringGroups: parseAlternativeGroups(alternativeGroups),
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
    alternativeGroups = Array.isArray(ranked.alternativeGroups) ? ranked.alternativeGroups : [];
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
    ...(alternativeGroups.length > 0 ? { alternativeGroups } : {}),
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

  const standardYears = loadStandardYears(home);
  const candidateSignatures = candidates.map((candidate) => candidateSignature(home, candidate, rawProfiles));
  const inputTitleSignals = candidateSource === 'input' ? buildInputTitleSignals(candidates) : null;
  const effectiveJobTitle = job?.title ?? trimmedNonEmpty(input.jobTitle) ?? null;
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? tagInfo.jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    inputAlternativeGroups: jobTagSource === 'input' ? alternativeGroups : null,
    inputRequirements: jobTagSource === 'input' ? storedRequirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
    candidateSource,
    candidates: candidateSignatures,
    inputTitleSignals,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
    standardYears,
  });

  const multiCandidate = candidates.length >= 2;
  const evaluated = candidates.map((candidate, index) => {
    const localProfile = findLocalProfileForCandidate(rawProfiles, candidate);
    const titleMatch = multiCandidate
      ? matchCandidateTitle(candidate, localProfile, effectiveJobTitle)
      : { primaryTerms: [], tagTerms: [] };
    const cvSetForMain = new Set(parseTagList(candidate.tags, 'tags').map((t) => t.key));
    const effectiveYears = candidateSignatures[index].yearsOfExperience ?? standardYears.years ?? null;
    const effectiveSkillYears = { ...standardYears.skillYears, ...(candidate.skillYears ?? {}) };
    const mainStack = extractMainStackKeys(candidate, localProfile, cvSetForMain);
    const score = matchCvTags({
      cvTags: candidate.tags,
      jobTags,
      mustHaveTags,
      mustHaveGroups,
      alternativeGroups,
      unverifiedRequirements,
      ...(evalRequirements !== null ? { requirements: evalRequirements } : {}),
      ...(tagEvidence !== undefined ? { tagEvidence } : {}),
      ...(candidate.cvExcerpts !== undefined ? { cvExcerpts: candidate.cvExcerpts } : {}),
      yearsOfExperience: effectiveYears,
      ...(Object.keys(effectiveSkillYears).length > 0 ? { skillYears: effectiveSkillYears } : {}),
      ...(mainStack.length > 0 ? { mainStack } : {}),
      tagSource: candidate.tagSource ?? 'cv-tags',
      countryRuleUnconfirmed,
      countryRuleReason,
    });
    const unmetDepth = UNMET_DEPTH_BY_RESULT.get(score) ?? null;
    return {
      cvId: candidate.cvId,
      profileId: candidate.profileId,
      cvTitle: candidate.cvTitle,
      _signature: candidateSignatures[index],
      _titleMatch: titleMatch,
      _titlePriority: 0,
      _profileName: candidate.profileName ?? localProfile?.name ?? null,
      _unmetDepth: unmetDepth,
      ...score,
    };
  });

  let activeTier = 'none';
  let activeMatches = [];
  if (multiCandidate && effectiveJobTitle) {
    const primaryMatched = evaluated.filter((c) => c._titleMatch.primaryTerms.length > 0);
    if (primaryMatched.length > 0) {
      activeTier = 'primary';
      activeMatches = primaryMatched;
    } else {
      const tagMatched = evaluated.filter((c) => c._titleMatch.tagTerms.length > 0);
      if (tagMatched.length > 0) {
        activeTier = 'tags';
        activeMatches = tagMatched;
      }
    }
    const distinctActiveCvs = new Set(activeMatches.map((c) => c.cvId));
    if (distinctActiveCvs.size === 1) {
      for (const item of activeMatches) item._titlePriority = 1;
    }
  }

  const rankedWithSig = [...evaluated].sort((a, b) => compareEvaluated(a, b, job));
  const bestWithSig = rankedWithSig[0] ?? null;
  const chosenCandidate = bestWithSig ? bestWithSig._signature : null;
  const ranked = rankedWithSig.map(({ _signature, _titlePriority, _titleMatch, _profileName, _unmetDepth, ...rest }) => rest);
  const best = ranked[0] ?? null;
  const bestUnmetDepth = bestWithSig?._unmetDepth ?? null;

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

  let choiceBasis = null;
  let choiceReason = null;
  let choiceUnclear = null;
  let evaluatedCandidates = null;
  let finalNeedsReview = best ? (best.needsReview || countryRuleUnconfirmed) : countryRuleUnconfirmed;
  const finalReviewReasons = best
    ? [...best.reviewReasons]
    : (countryRuleUnconfirmed ? [countryRuleReason] : []);
  if (jobEntries.length === 0) {
    finalNeedsReview = true;
    if (!finalReviewReasons.includes(NO_JOB_TAGS_REASON)) {
      finalReviewReasons.push(NO_JOB_TAGS_REASON);
    }
  } else if (best && best.missingMustHaves.length > 0) {
    finalNeedsReview = true;
    const mustHaveMsg = buildHoldReasonForMissingMustHaves(best.missingMustHaves, bestUnmetDepth);
    if (!finalReviewReasons.includes(mustHaveMsg)) {
      finalReviewReasons.push(mustHaveMsg);
    }
  }

  if (multiCandidate && bestWithSig) {
    const candidateLabel = (item) => item.cvTitle ?? item._profileName ?? item.profileId ?? item.cvId;
    const uniqueLabels = (items) => {
      const labels = [];
      const seen = new Set();
      for (const item of items) {
        const label = candidateLabel(item);
        if (label && !seen.has(label)) {
          seen.add(label);
          labels.push(label);
        }
      }
      return labels.join(', ');
    };
    const distinctActiveCvCount = new Set(activeMatches.map((c) => c.cvId)).size;
    const fittingCandidates = rankedWithSig.filter((c) => c.matches);
    const distinctFittingCvCount = new Set(fittingCandidates.map((c) => c.cvId)).size;
    const clearTitleWinner = distinctActiveCvCount === 1 && activeMatches.length >= 1;
    const bestMatches = jobEntries.length > 0 && bestWithSig.matches;

    choiceBasis = clearTitleWinner ? 'title' : 'skills';
    choiceUnclear = Boolean(
      bestMatches
      && (distinctActiveCvCount >= 2 || (activeMatches.length === 0 && distinctFittingCvCount >= 2)),
    );

    if (choiceUnclear) {
      finalNeedsReview = true;
      const unclearMsg = distinctActiveCvCount >= 2
        ? `Job title matches more than one CV (${uniqueLabels(activeMatches)}); confirm which CV to use.`
        : `Job title did not point to one CV and more than one CV fits (${uniqueLabels(fittingCandidates)}); confirm which CV to use.`;
      if (!finalReviewReasons.includes(unclearMsg)) {
        finalReviewReasons.push(unclearMsg);
      }
    }

    const runnerUp = rankedWithSig.find((c) => c.cvId !== bestWithSig.cvId) ?? rankedWithSig[1] ?? null;
    if (jobEntries.length === 0) {
      choiceReason = NO_JOB_TAGS_REASON;
    } else if (clearTitleWinner) {
      const terms = activeTier === 'primary' ? bestWithSig._titleMatch.primaryTerms : bestWithSig._titleMatch.tagTerms;
      const matchedTermsText = [...new Set(terms)].join(', ');
      if (bestMatches) {
        choiceReason = `Chose "${candidateLabel(bestWithSig)}" because the job title names ${matchedTermsText}, which matches this CV's focus (${bestWithSig.overlapPercent}% skill match).`;
      } else if (bestWithSig.missingMustHaves.length > 0) {
        choiceReason = `Held "${candidateLabel(bestWithSig)}" (${bestWithSig.overlapPercent}% skill match) because it ${buildChoiceMissingPhrase(bestWithSig.missingMustHaves, bestWithSig._unmetDepth)}.`;
      } else {
        choiceReason = `The job title names ${matchedTermsText}, which matches "${candidateLabel(bestWithSig)}", but it only matched ${bestWithSig.overlapPercent}% of the job's skills (below ${CV_MATCH_THRESHOLD_PERCENT}%), so another CV was not used in its place.`;
      }
    } else if (distinctActiveCvCount >= 2) {
      const activeNames = uniqueLabels(activeMatches);
      if (bestMatches) {
        choiceReason = runnerUp && runnerUp.overlapPercent === bestWithSig.overlapPercent
          ? `The job title fits more than one CV (${activeNames}); picked "${candidateLabel(bestWithSig)}" on a tie at ${bestWithSig.overlapPercent}% skill match. Confirm which CV to use.`
          : `The job title fits more than one CV (${activeNames}); picked "${candidateLabel(bestWithSig)}" because it matched more skills (${bestWithSig.overlapPercent}% vs ${runnerUp ? runnerUp.overlapPercent : 0}%). Confirm which CV to use.`;
      } else if (bestWithSig.missingMustHaves.length > 0) {
        choiceReason = `The job title fits more than one CV (${activeNames}), and the top candidate "${candidateLabel(bestWithSig)}" (${bestWithSig.overlapPercent}% skill match) ${buildChoiceMissingPhrase(bestWithSig.missingMustHaves, bestWithSig._unmetDepth)}.`;
      } else {
        choiceReason = `The job title fits more than one CV (${activeNames}), and none reached ${CV_MATCH_THRESHOLD_PERCENT}% skill match (best: "${candidateLabel(bestWithSig)}" at ${bestWithSig.overlapPercent}%).`;
      }
    } else if (bestMatches && distinctFittingCvCount === 1) {
      choiceReason = `Chose "${candidateLabel(bestWithSig)}" because the job title did not name one CV and it was the only CV that reached ${CV_MATCH_THRESHOLD_PERCENT}% skill match (${bestWithSig.overlapPercent}%).`;
    } else if (bestMatches && distinctFittingCvCount >= 2) {
      const fittingNames = uniqueLabels(fittingCandidates);
      choiceReason = runnerUp && runnerUp.overlapPercent === bestWithSig.overlapPercent
        ? `The job title did not point to one CV and more than one CV fits (${fittingNames}); picked "${candidateLabel(bestWithSig)}" on a tie at ${bestWithSig.overlapPercent}% skill match. Confirm which CV to use.`
        : `The job title did not point to one CV and more than one CV fits (${fittingNames}); picked "${candidateLabel(bestWithSig)}" because it matched more skills (${bestWithSig.overlapPercent}% vs ${runnerUp ? runnerUp.overlapPercent : 0}%). Confirm which CV to use.`;
    } else if (bestWithSig.missingMustHaves.length > 0) {
      choiceReason = `Held "${candidateLabel(bestWithSig)}" (${bestWithSig.overlapPercent}% skill match) because it ${buildChoiceMissingPhrase(bestWithSig.missingMustHaves, bestWithSig._unmetDepth)}.`;
    } else {
      choiceReason = `No CV reached ${CV_MATCH_THRESHOLD_PERCENT}% skill match (best: "${candidateLabel(bestWithSig)}" at ${bestWithSig.overlapPercent}%).`;
    }

    if (candidateSource === 'input') {
      const sigByCvAndProfile = new Map();
      candidates.forEach((candidate, idx) => {
        const key = `${candidate.cvId}::${candidate.profileId ?? ''}`;
        if (!sigByCvAndProfile.has(key)) {
          sigByCvAndProfile.set(key, { candidate, sig: candidateSignatures[idx] });
        }
      });
      evaluatedCandidates = rankedWithSig.map((item) => {
        const key = `${item.cvId}::${item.profileId ?? ''}`;
        const entry = sigByCvAndProfile.get(key);
        const c = entry?.candidate;
        const sig = entry?.sig ?? item._signature;
        return {
          cvId: item.cvId,
          profileId: item.profileId ?? null,
          cvTitle: item.cvTitle ?? null,
          ...(c?.targetCategory ? { targetCategory: c.targetCategory } : {}),
          ...(c?.category ? { category: c.category } : {}),
          ...(Array.isArray(c?.keywords) && c.keywords.length > 0 ? { keywords: [...c.keywords] } : {}),
          tags: Array.isArray(c?.tags) ? [...c.tags] : [],
          tagSource: c?.tagSource ?? 'cv-tags',
          cvRevision: sig.cvRevision,
          ...(c?.cvRevision ? { inputCvRevision: c.cvRevision } : {}),
          cvUpdatedAt: c?.cvUpdatedAt ?? null,
          updatedAt: c?.updatedAt ?? null,
          yearsOfExperience: c?.hasExplicitYears ? (c.yearsOfExperience ?? null) : null,
          hasExplicitYears: Boolean(c?.hasExplicitYears),
          ...(c?.cvExcerpts !== undefined ? { cvExcerpts: c.cvExcerpts } : {}),
          ...(c?.skillYears !== undefined ? { skillYears: c.skillYears } : {}),
          ...(Array.isArray(c?.mainStack) && c.mainStack.length > 0 ? { mainStack: [...c.mainStack] } : {}),
        };
      });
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
    needsReview: finalNeedsReview,
    reviewReasons: finalReviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
    ...(choiceBasis !== null ? { choiceBasis } : {}),
    ...(choiceReason !== null ? { choiceReason } : {}),
    ...(choiceUnclear !== null ? { choiceUnclear } : {}),
    ...(evaluatedCandidates !== null ? { evaluatedCandidates } : {}),
    fitSummary: best ? best.fitSummary : null,
  };

  if (jobEntries.length === 0) {
    return {
      decision: 'hold',
      action: 'hold',
      holdKind: 'no-job-tags',
      holdReason: NO_JOB_TAGS_REASON,
      reason: NO_JOB_TAGS_REASON,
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

  if (best && best.missingMustHaves.length > 0) {
    const holdReason = buildHoldReasonForMissingMustHaves(best.missingMustHaves, bestUnmetDepth);
    return {
      decision: 'hold',
      action: 'hold',
      holdKind: 'missing-must-have',
      holdReason,
      reason: holdReason,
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
    ...(result.holdKind ? { holdKind: result.holdKind } : {}),
    ...(result.holdReason ? { holdReason: result.holdReason } : {}),
    cvId: result.cvId,
    profileId: result.profileId,
    overlapPercent: result.action === 'hold' && result.holdKind === 'no-job-tags'
      ? null
      : (best ? best.overlapPercent : null),
    jobTags: result.jobTags,
    jobTagSource: result.jobTagSource,
    matchedTags: best ? best.matchedTags : [],
    matchedSkills: best ? best.matchedSkills : [],
    matchedRoles: best ? best.matchedRoles : [],
    missingTags: best ? best.missingTags : [],
    missingSkills: best ? best.missingSkills : [],
    mustHaveTags: result.mustHaveTags ?? [],
    mustHaveGroups: result.mustHaveGroups ?? [],
    ...(Array.isArray(result.alternativeGroups) && result.alternativeGroups.length > 0 ? { alternativeGroups: result.alternativeGroups } : {}),
    missingMustHaves: best ? best.missingMustHaves : [],
    unverifiedRequirements: result.unverifiedRequirements ?? [],
    requirements: result.requirements ?? [],
    genericOnly: best ? best.genericOnly : false,
    keywordOnlySkills: best ? best.keywordOnlySkills : false,
    unverifiedExternalCandidate: Boolean(result.unverifiedExternalCandidate),
    needsReview: Boolean(result.needsReview),
    reviewReasons: Array.isArray(result.reviewReasons) ? result.reviewReasons : [],
    ...(result.countryRuleUnconfirmed === true || job?.countryRule === 'unconfirmed' ? { countryRuleUnconfirmed: true } : {}),
    ...(result.choiceBasis ? { choiceBasis: result.choiceBasis } : {}),
    ...(result.choiceReason ? { choiceReason: result.choiceReason } : {}),
    ...(typeof result.choiceUnclear === 'boolean' ? { choiceUnclear: result.choiceUnclear } : {}),
    ...(Array.isArray(result.evaluatedCandidates) ? { evaluatedCandidates: result.evaluatedCandidates } : {}),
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
  const alternativeGroups = Array.isArray(overrides.alternativeGroups) ? overrides.alternativeGroups : [];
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
  const inputTitleSignals = candidateSource === 'input' && Array.isArray(overrides.candidates)
    ? buildInputTitleSignals(overrides.candidates)
    : (candidateSource === 'input' && Array.isArray(overrides.evaluatedCandidates)
      ? buildInputTitleSignals(overrides.evaluatedCandidates)
      : null);
  const countryRule = overrides.countryRule !== undefined ? overrides.countryRule : (job?.countryRule ?? null);
  const countryRuleUnconfirmed = overrides.countryRuleUnconfirmed !== undefined ? Boolean(overrides.countryRuleUnconfirmed) : countryRule === 'unconfirmed';
  const standardYears = loadStandardYears(home);
  const fingerprint = cvDecisionFingerprint({
    jobTitle: job?.title ?? null,
    descriptionSha256: job?.descriptionSha256 ?? null,
    jobTagSource,
    inputJobTags: jobTagSource === 'input' ? jobTags : null,
    inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
    inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
    inputAlternativeGroups: jobTagSource === 'input' ? alternativeGroups : null,
    inputRequirements: jobTagSource === 'input' ? requirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
    candidateSource,
    candidates,
    inputTitleSignals,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
    standardYears,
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
    const cvTagsForBuilt = overrides.cvTags ?? matchedTags;
    const cvSetForMain = new Set(parseTagList(cvTagsForBuilt, 'cvTags').map((t) => t.key));
    const effectiveYears = chosenCandidate?.yearsOfExperience ?? rawProfile?.yearsOfExperience ?? standardYears.years ?? null;
    const effectiveSkillYears = { ...standardYears.skillYears, ...(overrides.skillYears ?? {}) };
    const mainStack = extractMainStackKeys(overrides, rawProfile, cvSetForMain);
    const built = matchCvTags({
      cvTags: cvTagsForBuilt,
      jobTags,
      mustHaveTags,
      mustHaveGroups,
      alternativeGroups,
      unverifiedRequirements,
      ...(requirements.length > 0 ? { requirements } : {}),
      yearsOfExperience: effectiveYears,
      ...(Object.keys(effectiveSkillYears).length > 0 ? { skillYears: effectiveSkillYears } : {}),
      ...(mainStack.length > 0 ? { mainStack } : {}),
      tagSource: chosenCandidate?.tagSource ?? 'cv-tags',
    });
    fitSummary = { ...built.fitSummary, overlapPercent };
  }
  return {
    action,
    ...(overrides.holdKind ? { holdKind: overrides.holdKind } : {}),
    ...(overrides.holdReason ? { holdReason: overrides.holdReason } : {}),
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
    ...(alternativeGroups.length > 0 ? { alternativeGroups } : {}),
    missingMustHaves,
    unverifiedRequirements,
    requirements,
    genericOnly,
    keywordOnlySkills,
    unverifiedExternalCandidate: Boolean(overrides.unverifiedExternalCandidate),
    needsReview,
    reviewReasons,
    ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
    ...(overrides.choiceBasis ? { choiceBasis: overrides.choiceBasis } : {}),
    ...(overrides.choiceReason ? { choiceReason: overrides.choiceReason } : {}),
    ...(typeof overrides.choiceUnclear === 'boolean' ? { choiceUnclear: overrides.choiceUnclear } : {}),
    ...(Array.isArray(overrides.evaluatedCandidates) ? { evaluatedCandidates: overrides.evaluatedCandidates } : {}),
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

export function decideCvForJobInDocs(home, { profilesDoc, jobsDoc }, input, { jobId: positionalJobId = null, now = new Date().toISOString(), dryRun = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The cv decide input must be a JSON object.');
  }
  const posId = cleanOptionalId(positionalJobId, 'jobId', 100);
  const bodyId = cleanOptionalId(input.jobId, 'jobId', 100);
  if (posId && bodyId && posId !== bodyId) {
    throw new UserError('Positional jobId and stdin jobId do not match.');
  }
  const requestedJobId = posId ?? bodyId;
  const filterCandidates = (doc) => (
    Array.isArray(input.candidates)
      ? { ...input, candidates: withoutJobCopies(doc, input.candidates) }
      : input
  );
  if (!requestedJobId) {
    return { ...evaluateDecision(home, filterCandidates(jobsDoc), null), saved: false };
  }
  const job = findJob(jobsDoc, requestedJobId);
  const result = evaluateDecision(home, filterCandidates(jobsDoc), job, { profilesDoc });
  job.cvDecision = cvDecisionRecord(result, job, now);
  if (!dryRun) writeDocument(home, 'jobs', jobsDoc);
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const chosenProfile = (result.profileId ? profiles.find((p) => p && p.id === result.profileId) : null)
    ?? (result.cvId ? profiles.find((p) => p && p.cvId === result.cvId) : null)
    ?? null;
  const priorities = home ? readPriorities(home) : null;
  if (hasSearchRules(chosenProfile) || hasPriorityRules(priorities)) {
    const description = readDescriptionText(home, job);
    const reason = searchRuleIssue(job, chosenProfile, { description, priorities });
    return { ...result, searchRules: { ok: reason === null, reason }, saved: !dryRun };
  }
  return { ...result, saved: !dryRun };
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
  const filterCandidates = (jobsDoc) => (
    Array.isArray(input.candidates)
      ? { ...input, candidates: withoutJobCopies(jobsDoc, input.candidates) }
      : input
  );
  if (!requestedJobId) {
    const jobsDoc = home ? readOptionalDocument(home, 'jobs') : null;
    return { ...evaluateDecision(home, filterCandidates(jobsDoc), null), saved: false };
  }

  return withLock(home, () => decideCvForJobInDocs(
    home,
    { profilesDoc: readDocument(home, 'profiles'), jobsDoc: readDocument(home, 'jobs') },
    input,
    { jobId: requestedJobId, now, dryRun: false },
  ));
}

const VARIANT_ACTIONS = new Set(['needs-variant', 'needs-variant-confirm']);
const HEX64_RE = /^[0-9a-f]{64}$/;

function hasStructuralDecisionFields(job, decision, expectedRulesVersion = CV_MATCH_RULES_VERSION) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return false;
  if (decision.rulesVersion !== expectedRulesVersion) return false;
  if (typeof decision.fingerprint !== 'string' || !HEX64_RE.test(decision.fingerprint)) return false;
  if (typeof decision.profilesFingerprint !== 'string' || !HEX64_RE.test(decision.profilesFingerprint)) return false;
  if (decision.candidateSource !== 'profiles' && decision.candidateSource !== 'input') return false;
  if (decision.jobTitle !== (job.title ?? null) || decision.descriptionSha256 !== (job.descriptionSha256 ?? null)) return false;
  if ((job.countryRule === 'unconfirmed') !== (decision.countryRuleUnconfirmed === true)) return false;

  const currentProfileIds = sortedProfileIds(job);
  const savedProfileIds = Array.isArray(decision.profileIds)
    ? [...new Set(decision.profileIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].sort()
    : [];
  if (JSON.stringify(currentProfileIds) !== JSON.stringify(savedProfileIds)) return false;

  const currentSelected = job.selectedProfileId ?? null;
  const savedSelected = decision.selectedProfileId ?? null;
  const matchesUse = decision.action === 'use' && currentSelected !== null && currentSelected === decision.profileId;
  const matchesHeld = decision.action === 'hold'
    && decision.holdKind === 'missing-must-have'
    && currentSelected !== null
    && currentSelected === (decision.chosenCandidate?.profileId ?? null);
  if (currentSelected !== savedSelected && !matchesUse && !matchesHeld) {
    return false;
  }
  return true;
}

export function currentCvDecision(job, { home = null, profilesDoc = null } = {}) {
  const decision = job?.cvDecision;
  if (!hasStructuralDecisionFields(job, decision, CV_MATCH_RULES_VERSION)) return null;

  const currentProfileIds = sortedProfileIds(job);
  if (profilesDoc !== null || home !== null) {
    const doc = profilesDoc ?? readDocument(home, 'profiles');
    if (decision.profilesFingerprint !== profilesFingerprint(home, doc)) return null;
    if (decision.candidateSource === 'profiles') {
      const localProfiles = profileCandidateSignatures(home, doc);
      const standardYears = loadStandardYears(home);
      const expectedFingerprint = cvDecisionFingerprint({
        jobTitle: job.title ?? null,
        descriptionSha256: job.descriptionSha256 ?? null,
        jobTagSource: decision.jobTagSource ?? null,
        inputJobTags: decision.jobTagSource === 'input' ? (decision.jobTags ?? []) : null,
        inputMustHaveTags: decision.jobTagSource === 'input' ? (decision.mustHaveTags ?? []) : null,
        inputMustHaveGroups: decision.jobTagSource === 'input' ? (decision.mustHaveGroups ?? []) : null,
        inputAlternativeGroups: decision.jobTagSource === 'input' ? (decision.alternativeGroups ?? []) : null,
        inputRequirements: decision.jobTagSource === 'input' ? (decision.requirements ?? []) : null,
        inputUnverifiedRequirements: decision.jobTagSource === 'input' ? (decision.unverifiedRequirements ?? []) : null,
        candidateSource: 'profiles',
        candidates: localProfiles,
        localProfiles,
        profileIds: currentProfileIds,
        countryRule: job.countryRule ?? null,
        standardYears,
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
  const rawProfiles = Array.isArray(resolvedProfilesDoc?.profiles) ? resolvedProfilesDoc.profiles : [];
  let result;
  if (!jobChanged && stale.jobTagSource === 'input' && Array.isArray(stale.jobTags)) {
    result = evaluateDecision(
      home,
      {
        jobTags: stale.jobTags,
        ...(Array.isArray(stale.mustHaveTags) && stale.mustHaveTags.length > 0 ? { mustHaveTags: stale.mustHaveTags } : {}),
        ...(Array.isArray(stale.mustHaveGroups) && stale.mustHaveGroups.length > 0 ? { mustHaveGroups: stale.mustHaveGroups } : {}),
        ...(Array.isArray(stale.alternativeGroups) && stale.alternativeGroups.length > 0 ? { alternativeGroups: stale.alternativeGroups } : {}),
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

  const canKeepManual = !jobChanged
    && Boolean(currentCvDecision(job))
    && stale.action === 'use'
    && stale.choiceBasis === 'manual'
    && (job.selectedProfileId ?? null) === stale.profileId
    && matchesProfiles
    && isGeneratedPdfNotNewer(home, stale.cvId, stale.decidedAt);

  if (canKeepManual) {
    return {
      decision: {
        ...stale,
        ...(stale.candidateSource === 'profiles' ? { fingerprint: result.fingerprint } : {}),
        profilesFingerprint: result.profilesFingerprint,
        profilesMatchFingerprint: result.profilesMatchFingerprint,
      },
      fresh: true,
      recomputed: true,
      staleReason: 'pdf-changed',
    };
  }

  const matchesV3Profiles = stale.rulesVersion === 3 && (
    typeof stale.profilesMatchFingerprint === 'string'
      ? stale.profilesMatchFingerprint === legacyV3ProfilesMatchFingerprint(home, resolvedProfilesDoc)
      : stale.profilesFingerprint === legacyV3ProfilesMatchFingerprint(home, resolvedProfilesDoc, { includeAutoPdf: true })
  );

  const canKeepV3SingleExternal = !jobChanged
    && hasStructuralDecisionFields(job, stale, 3)
    && rawProfiles.length <= 1
    && stale.candidateSource === 'input'
    && stale.action === 'use'
    && !(Array.isArray(stale.missingMustHaves) && stale.missingMustHaves.length > 0)
    && matchesV3Profiles
    && isGeneratedPdfNotNewer(home, stale.cvId, stale.decidedAt);

  if (canKeepV3SingleExternal) {
    const standardYears = loadStandardYears(home);
    const upgradedFingerprint = stale.chosenCandidate
      ? cvDecisionFingerprint({
          jobTitle: job?.title ?? null,
          descriptionSha256: job?.descriptionSha256 ?? null,
          jobTagSource: stale.jobTagSource ?? null,
          inputJobTags: stale.jobTagSource === 'input' ? (stale.jobTags ?? []) : null,
          inputMustHaveTags: stale.jobTagSource === 'input' ? (stale.mustHaveTags ?? []) : null,
          inputMustHaveGroups: stale.jobTagSource === 'input' ? (stale.mustHaveGroups ?? []) : null,
          inputAlternativeGroups: stale.jobTagSource === 'input' ? (stale.alternativeGroups ?? []) : null,
          inputRequirements: stale.jobTagSource === 'input' ? (stale.requirements ?? []) : null,
          inputUnverifiedRequirements: stale.jobTagSource === 'input' ? (stale.unverifiedRequirements ?? []) : null,
          candidateSource: 'input',
          candidates: [stale.chosenCandidate],
          inputTitleSignals: null,
          localProfiles: profileCandidateSignatures(home, resolvedProfilesDoc),
          profileIds: sortedProfileIds(job),
          countryRule: job?.countryRule ?? null,
          standardYears,
        })
      : stale.fingerprint;
    return {
      decision: {
        ...stale,
        rulesVersion: CV_MATCH_RULES_VERSION,
        fingerprint: upgradedFingerprint,
        profilesFingerprint: result.profilesFingerprint,
        profilesMatchFingerprint: result.profilesMatchFingerprint,
      },
      fresh: true,
      recomputed: true,
      staleReason: 'stale',
    };
  }

  const canKeepSaved = !jobChanged
    && Boolean(currentCvDecision(job))
    && stale.candidateSource === 'input'
    && stale.action === 'use'
    && !(Array.isArray(stale.missingMustHaves) && stale.missingMustHaves.length > 0)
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

export function recomputeCvDecisionInDocs(home, { profilesDoc, jobsDoc }, jobId, { now = new Date().toISOString(), dryRun = false } = {}) {
  const job = findJob(jobsDoc, jobId);
  const resolved = resolveCvDecision(home, profilesDoc, job, { now });
  if (resolved.recomputed && resolved.decision) {
    job.cvDecision = resolved.decision;
    if (!dryRun) writeDocument(home, 'jobs', jobsDoc);
  }
  return { ...resolved, jobId: job.id };
}

export function recomputeCvDecision(home, jobId, { now = new Date().toISOString() } = {}) {
  return withLock(home, () => recomputeCvDecisionInDocs(
    home,
    { profilesDoc: readDocument(home, 'profiles'), jobsDoc: readDocument(home, 'jobs') },
    jobId,
    { now, dryRun: false },
  ));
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
  if (decision.choiceBasis === 'title' && typeof decision.choiceReason === 'string' && decision.choiceReason) {
    return `${decision.choiceReason} Make a tailored copy for it and select the job with the copy's profile, or apply by hand and record it with apply record.`;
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
  const gapApproval = options.gapApproval ?? null;
  if (decision.action === 'hold') {
    const missing = Array.isArray(decision.missingMustHaves) ? decision.missingMustHaves : [];
    if (gapApproval && decision.holdKind === 'missing-must-have' && missing.length > 0) {
      const chosenCvId = decision.chosenCandidate?.cvId ?? null;
      const chosenProfileId = decision.chosenCandidate?.profileId ?? null;
      if (
        gapApproval.jobId === job.id
        && gapApproval.profileId === profile.id
        && gapApproval.cvId === profile.cvId
        && chosenCvId === profile.cvId
        && (!chosenProfileId || chosenProfileId === profile.id)
        && typeof decision.overlapPercent === 'number'
        && decision.overlapPercent >= CV_MATCH_THRESHOLD_PERCENT
      ) {
        if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) {
          return { ok: false, reason: reviewReason(profile) };
        }
        const missingKeys = canonicalMissingMustHaveKeys(missing);
        const acceptedKeys = Array.isArray(gapApproval.acceptedSkillKeys)
          ? [...new Set(gapApproval.acceptedSkillKeys)].sort()
          : [];
        if (missingKeys.length === acceptedKeys.length && missingKeys.every((k, i) => k === acceptedKeys[i])) {
          return { ok: true, reason: null, gapApproved: true };
        }
        return { ok: false, reason: missingMustHaveReason(missing) };
      }
    }
    const reason = (typeof decision.holdReason === 'string' && decision.holdReason.trim())
      ? decision.holdReason.trim()
      : (missing.length > 0
        ? missingMustHaveReason(missing)
        : (Array.isArray(decision.reviewReasons) && decision.reviewReasons[0]
          ? decision.reviewReasons[0]
          : (decision.holdKind === 'no-job-tags' ? NO_JOB_TAGS_REASON : `The saved CV decision for ${job.id} is on hold.`)));
    return { ok: false, reason };
  }
  if (VARIANT_ACTIONS.has(decision.action)) {
    if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) return { ok: false, reason: reviewReason(profile) };
    return { ok: false, reason: variantReason(job, profile, decision) };
  }
  if (decision.action !== 'use') {
    return { ok: false, reason: `The saved CV decision for ${job.id} is ${decision.action ?? 'not use'}, not use.` };
  }
  if (Array.isArray(decision.missingMustHaves) && decision.missingMustHaves.length > 0) {
    return { ok: false, reason: missingMustHaveReason(decision.missingMustHaves) };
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

export function buildManualCvChoice(job, profile, { home = null, profilesDoc = null, decision = null, now = new Date().toISOString() } = {}) {
  if (!profile || typeof profile.cvId !== 'string' || !profile.cvId) return null;
  const resolvedProfilesDoc = profilesDoc ?? (home ? readDocument(home, 'profiles') : { profiles: [profile] });
  const base = decision ?? currentCvDecision(job, { home, profilesDoc: resolvedProfilesDoc });
  if (!base || base.action !== 'use' || base.cvId === profile.cvId) return null;
  if (profile.basedOnCvId && !tailoredCopyReviewed(profile)) return null;
  if (!Array.isArray(base.jobTags) || base.jobTags.length === 0) return null;

  const rawProfiles = Array.isArray(resolvedProfilesDoc?.profiles) ? resolvedProfilesDoc.profiles : [];
  let cvTags;
  let tagSource;
  let yearsOfExperience;
  let cvExcerpts;
  let alt = null;
  if (base.candidateSource === 'input') {
    if (!Array.isArray(base.evaluatedCandidates)) return null;
    alt = (profile.id
      ? base.evaluatedCandidates.find((c) => c && c.profileId === profile.id && c.cvId === profile.cvId)
      : null)
      ?? base.evaluatedCandidates.find((c) => c && c.cvId === profile.cvId)
      ?? null;
    if (!alt) return null;
    const altInput = { ...alt, cvRevision: alt.inputCvRevision ?? null };
    const currentRev = cvRevisionOf(home, altInput, profile);
    if (alt.cvRevision && alt.cvRevision !== 'remote:unversioned' && currentRev !== alt.cvRevision) {
      return null;
    }
    cvTags = Array.isArray(alt.tags) ? alt.tags : [];
    tagSource = alt.tagSource === 'search-keywords' ? 'search-keywords' : 'cv-tags';
    yearsOfExperience = alt.hasExplicitYears ? (alt.yearsOfExperience ?? null) : (profile.yearsOfExperience ?? null);
    cvExcerpts = alt.cvExcerpts;
  } else {
    cvTags = profileTags(profile);
    tagSource = profileTagSource(profile);
    yearsOfExperience = profile.yearsOfExperience ?? null;
    if (!Array.isArray(cvTags) || cvTags.length === 0) return null;
  }

  const mustHaveTags = Array.isArray(base.mustHaveTags) ? base.mustHaveTags : [];
  const mustHaveGroups = Array.isArray(base.mustHaveGroups) ? base.mustHaveGroups : [];
  let alternativeGroups = Array.isArray(base.alternativeGroups) ? base.alternativeGroups : [];
  const unverifiedRequirements = Array.isArray(base.unverifiedRequirements) ? base.unverifiedRequirements : [];
  const countryRule = job?.countryRule ?? null;
  const countryRuleUnconfirmed = countryRule === 'unconfirmed';
  const countryRuleReason = countryRuleUnconfirmed ? unconfirmedCountryReason(job) : null;
  const jobTagSource = base.jobTagSource ?? 'input';
  let requirements = Array.isArray(base.requirements) && base.requirements.length > 0
    ? parseRequirements(base.requirements)
    : [];
  let tagEvidence;
  if (jobTagSource !== 'input' && home) {
    const extracted = extractJobTags({ title: job?.title ?? '', description: readDescriptionText(home, job) });
    if (requirements.length === 0 && Array.isArray(extracted.requirements) && extracted.requirements.length > 0) {
      requirements = extracted.requirements;
    }
    if (alternativeGroups.length === 0 && Array.isArray(extracted.alternativeGroups) && extracted.alternativeGroups.length > 0) {
      alternativeGroups = extracted.alternativeGroups;
    }
    tagEvidence = extracted.tagEvidence;
  }

  const parsedYears = parseOptionalYears(yearsOfExperience, 'yearsOfExperience');
  const standardYears = loadStandardYears(home);
  const effectiveYears = parsedYears ?? standardYears.years ?? null;
  const effectiveSkillYears = { ...standardYears.skillYears, ...(alt?.skillYears ?? {}) };
  const cvSetForMain = new Set(parseTagList(cvTags, 'cvTags').map((t) => t.key));
  const mainStack = extractMainStackKeys(alt ?? profile, profile, cvSetForMain);
  const score = matchCvTags({
    cvTags,
    jobTags: base.jobTags,
    mustHaveTags,
    mustHaveGroups,
    alternativeGroups,
    unverifiedRequirements,
    ...(requirements.length > 0 ? { requirements } : {}),
    ...(tagEvidence ? { tagEvidence } : {}),
    ...(cvExcerpts !== undefined ? { cvExcerpts } : {}),
    yearsOfExperience: effectiveYears,
    ...(Object.keys(effectiveSkillYears).length > 0 ? { skillYears: effectiveSkillYears } : {}),
    ...(mainStack.length > 0 ? { mainStack } : {}),
    tagSource,
    countryRuleUnconfirmed,
    countryRuleReason,
  });
  if (!score.matches) return null;

  const localProfiles = profileCandidateSignatures(home, resolvedProfilesDoc);
  const pFingerprint = profilesFingerprint(home, resolvedProfilesDoc);
  const pMatchFingerprint = profilesMatchFingerprint(home, resolvedProfilesDoc);
  const chosenCandidate = candidateSignature(
    home,
    alt
      ? {
          cvId: profile.cvId,
          profileId: profile.id,
          tags: cvTags,
          tagSource,
          cvRevision: alt.inputCvRevision ?? null,
          cvUpdatedAt: alt.cvUpdatedAt ?? profile.cvUpdatedAt ?? null,
          updatedAt: alt.updatedAt ?? null,
          yearsOfExperience: parsedYears,
          hasExplicitYears: true,
        }
      : {
          cvId: profile.cvId,
          profileId: profile.id,
          tags: cvTags,
          tagSource,
          cvUpdatedAt: profile.cvUpdatedAt ?? null,
          yearsOfExperience: parsedYears,
          hasExplicitYears: true,
        },
    rawProfiles,
  );

  let unverifiedExternalCandidate = false;
  if (base.candidateSource === 'input') {
    const localMatch = (profile.id ? localProfiles.find((p) => p.id === profile.id && p.cvId === profile.cvId) : null)
      ?? localProfiles.find((p) => p.cvId === profile.cvId)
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

  const fingerprint = base.candidateSource === 'input'
    ? cvDecisionFingerprint({
        jobTitle: job?.title ?? null,
        descriptionSha256: job?.descriptionSha256 ?? null,
        jobTagSource,
        inputJobTags: jobTagSource === 'input' ? base.jobTags : null,
        inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
        inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
        inputAlternativeGroups: jobTagSource === 'input' ? alternativeGroups : null,
        inputRequirements: jobTagSource === 'input' ? requirements : null,
        inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
        candidateSource: 'input',
        candidates: base.evaluatedCandidates.map((c) => candidateSignature(home, { ...c, cvRevision: c.inputCvRevision ?? null }, rawProfiles)),
        inputTitleSignals: buildInputTitleSignals(base.evaluatedCandidates),
        localProfiles,
        profileIds: sortedProfileIds(job),
        countryRule,
        standardYears,
      })
    : cvDecisionFingerprint({
        jobTitle: job?.title ?? null,
        descriptionSha256: job?.descriptionSha256 ?? null,
        jobTagSource,
        inputJobTags: jobTagSource === 'input' ? base.jobTags : null,
        inputMustHaveTags: jobTagSource === 'input' ? mustHaveTags : null,
        inputMustHaveGroups: jobTagSource === 'input' ? mustHaveGroups : null,
        inputAlternativeGroups: jobTagSource === 'input' ? alternativeGroups : null,
        inputRequirements: jobTagSource === 'input' ? requirements : null,
        inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
        candidateSource: 'profiles',
        candidates: localProfiles,
        localProfiles,
        profileIds: sortedProfileIds(job),
        countryRule,
        standardYears,
      });

  const prevEval = Array.isArray(base.evaluatedCandidates)
    ? (base.evaluatedCandidates.find((c) => c && c.cvId === base.cvId && (!base.profileId || c.profileId === base.profileId))
      ?? base.evaluatedCandidates.find((c) => c && c.cvId === base.cvId))
    : null;
  const prevProfile = (base.profileId ? rawProfiles.find((p) => p && p.id === base.profileId) : null)
    ?? (base.cvId ? rawProfiles.find((p) => p && p.cvId === base.cvId) : null)
    ?? null;
  const chosenLabel = trimmedNonEmpty(profile.cvTitle) ?? trimmedNonEmpty(profile.name) ?? profile.id ?? profile.cvId;
  const prevLabel = trimmedNonEmpty(prevEval?.cvTitle)
    ?? trimmedNonEmpty(prevProfile?.cvTitle)
    ?? trimmedNonEmpty(prevProfile?.name)
    ?? base.profileId
    ?? base.cvId;

  const manualReason = `Selected "${chosenLabel}" by hand instead of the automatic pick "${prevLabel}".`;
  const reviewReasons = [...score.reviewReasons];
  if (!reviewReasons.includes(manualReason)) reviewReasons.push(manualReason);
  const choiceReason = `Chosen by you: using "${chosenLabel}" (${score.overlapPercent}% skill match) instead of the automatic pick "${prevLabel}".`;

  return cvDecisionRecord(
    {
      action: 'use',
      cvId: profile.cvId,
      profileId: profile.id,
      jobTags: base.jobTags,
      jobTagSource,
      mustHaveTags,
      mustHaveGroups,
      unverifiedRequirements,
      requirements,
      candidateSource: base.candidateSource,
      chosenCandidate,
      unverifiedExternalCandidate,
      fingerprint,
      profilesFingerprint: pFingerprint,
      profilesMatchFingerprint: pMatchFingerprint,
      ...(countryRuleUnconfirmed ? { countryRuleUnconfirmed: true } : {}),
      ...(base.candidateSource === 'input' ? { evaluatedCandidates: base.evaluatedCandidates } : {}),
      ...score,
      alternativeGroups,
      needsReview: true,
      reviewReasons,
      choiceBasis: 'manual',
      choiceReason,
      choiceUnclear: false,
    },
    job,
    now,
  );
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
  if (!decision || !VARIANT_ACTIONS.has(decision.action)) return false;
  if (!Array.isArray(decision.jobTags) || decision.jobTags.length === 0) return false;
  if (!Array.isArray(profile.tags) || profile.tags.length === 0) return false;

  const mustHaveTags = Array.isArray(decision.mustHaveTags) ? decision.mustHaveTags : [];
  const mustHaveGroups = Array.isArray(decision.mustHaveGroups) ? decision.mustHaveGroups : [];
  let alternativeGroups = Array.isArray(decision.alternativeGroups) ? decision.alternativeGroups : [];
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
    if (alternativeGroups.length === 0 && Array.isArray(extracted.alternativeGroups) && extracted.alternativeGroups.length > 0) {
      alternativeGroups = extracted.alternativeGroups;
    }
    tagEvidence = extracted.tagEvidence;
  }
  const yearsOfExperience = parseOptionalYears(profile.yearsOfExperience ?? null, 'yearsOfExperience');
  const standardYears = loadStandardYears(home);
  const effectiveYears = yearsOfExperience ?? standardYears.years ?? null;
  const cvSetForMain = new Set(parseTagList(profile.tags, 'tags').map((t) => t.key));
  const mainStack = extractMainStackKeys(profile, profile, cvSetForMain);
  const score = matchCvTags({
    cvTags: profile.tags,
    jobTags: decision.jobTags,
    mustHaveTags,
    mustHaveGroups,
    alternativeGroups,
    unverifiedRequirements,
    ...(requirements.length > 0 ? { requirements } : {}),
    ...(tagEvidence ? { tagEvidence } : {}),
    yearsOfExperience: effectiveYears,
    ...(Object.keys(standardYears.skillYears).length > 0 ? { skillYears: standardYears.skillYears } : {}),
    ...(mainStack.length > 0 ? { mainStack } : {}),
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
    inputAlternativeGroups: jobTagSource === 'input' ? alternativeGroups : null,
    inputRequirements: jobTagSource === 'input' ? requirements : null,
    inputUnverifiedRequirements: jobTagSource === 'input' ? unverifiedRequirements : null,
    candidateSource: 'profiles',
    candidates: localProfiles,
    localProfiles,
    profileIds: sortedProfileIds(job),
    countryRule,
    standardYears,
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
      alternativeGroups,
    },
    job,
    now,
  );
  return true;
}
