import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findOpenBrowserApply } from './browser-apply.mjs';
import { countryName } from './countries.mjs';
import { CLIP_NOTE, readDescriptionText } from './descriptions.mjs';
import { extractJobSeniority, parseSalaryText } from './firm-limits.mjs';
import { INBOX_FILE, readInboxDoc } from './inbox.mjs';
import { canonicalTagKey, extractJobTags, isRoleTag } from './job-tags.mjs';
import { cleanText } from './jobs.mjs';
import { readLocalCv } from './local-cv.mjs';
import { locationCountries, resolveProfileCountries } from './location.mjs';
import { WORK_TYPES, addToBlocklist, companyKey, normalizeCompanyName, upsertProfile } from './settings.mjs';
import { collectAppliedKeys, findCanonicalJob, jobIdentityKeys } from './sources.mjs';
import { SCHEMA_VERSION, UserError, readApplyLock, readDocument, readOptionalDocument, withLock, writeDocument } from './store.mjs';
import { foldForMatch } from './text-fold.mjs';

export const FEEDBACK_FILE = 'feedback.json';
export const REJECTION_REASONS = ['pay', 'location', 'work-type', 'company', 'skills', 'seniority', 'other'];
export const MAX_REJECTIONS = 500;
export const MAX_NOTE_LENGTH = 500;
export const MAX_RAW_REASON_LENGTH = 1000;
export const MAX_TOTAL_PENALTY = 45;
export const SUGGESTION_THRESHOLD_COMPANY = 2;
export const SUGGESTION_THRESHOLD_DEFAULT = 3;

const PENALTY_CAPS = Object.freeze({
  company: { per: 15, max: 30 },
  'work-type': { per: 12, max: 24 },
  pay: { per: 12, max: 24 },
  location: { per: 10, max: 20 },
  seniority: { per: 10, max: 20 },
  skills: { per: 8, max: 20 },
});

const INVISIBLE_RANGES = [
  [0xad, 0xad],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0xfeff, 0xfeff],
];
const INVISIBLE_RE = new RegExp(
  `[${INVISIBLE_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join('')}]`,
  'g',
);

const WORK_TYPE_LABELS = {
  onsite: 'on-site',
  hybrid: 'hybrid',
  remote: 'remote',
};

const SENIORITY_LABELS = {
  internship: 'Internship',
  entry: 'Entry level',
  associate: 'Associate',
  'mid-senior': 'Mid-Senior',
  director: 'Director',
  executive: 'Executive',
};

function sanitizeSingleLine(value) {
  return String(value ?? '')
    .replace(INVISIBLE_RE, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function foldPlain(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/['’‘]/g, "'")
    .toLowerCase();
}

const EXACT_REASON_ALIASES = new Map([
  ['pay', 'pay'],
  ['salary', 'pay'],
  ['comp', 'pay'],
  ['compensation', 'pay'],
  ['low pay', 'pay'],
  ['pay too low', 'pay'],
  ['salary too low', 'pay'],
  ['luong', 'pay'],
  ['muc luong', 'pay'],
  ['luong thap', 'pay'],
  ['thu nhap', 'pay'],

  ['location', 'location'],
  ['place', 'location'],
  ['country', 'location'],
  ['city', 'location'],
  ['wrong location', 'location'],
  ['dia diem', 'location'],
  ['vi tri', 'location'],
  ['khong o vn', 'location'],
  ['too far', 'location'],
  ['wrong country', 'location'],

  ['work type', 'work-type'],
  ['worktype', 'work-type'],
  ['wrong work type', 'work-type'],
  ['not remote', 'work-type'],
  ['onsite', 'work-type'],
  ['on site', 'work-type'],
  ['hybrid', 'work-type'],
  ['hinh thuc lam viec', 'work-type'],
  ['khong remote', 'work-type'],
  ['tai van phong', 'work-type'],
  ['lam tai van phong', 'work-type'],

  ['company', 'company'],
  ['employer', 'company'],
  ['bad company', 'company'],
  ['wrong company', 'company'],
  ['company mismatch', 'company'],
  ['cong ty', 'company'],
  ['doanh nghiep', 'company'],
  ['khong thich cong ty', 'company'],

  ['skills', 'skills'],
  ['skill', 'skills'],
  ['tech', 'skills'],
  ['stack', 'skills'],
  ['tech stack', 'skills'],
  ['wrong skills', 'skills'],
  ['skills mismatch', 'skills'],
  ['ky nang', 'skills'],
  ['cong nghe', 'skills'],
  ['khong dung chuyen mon', 'skills'],
  ['missing skills', 'skills'],
  ['wrong stack', 'skills'],

  ['seniority', 'seniority'],
  ['level', 'seniority'],
  ['wrong seniority', 'seniority'],
  ['too junior', 'seniority'],
  ['too senior', 'seniority'],
  ['overqualified', 'seniority'],
  ['underqualified', 'seniority'],
  ['cap bac', 'seniority'],
  ['qua thap', 'seniority'],
  ['qua cao', 'seniority'],
  ['fresher', 'seniority'],
  ['intern', 'seniority'],
  ['junior', 'seniority'],
  ['director', 'seniority'],
  ['executive', 'seniority'],

  ['other', 'other'],
  ['khac', 'other'],
]);

function classifyReasonPhrase(cleaned) {
  if (!cleaned) return null;
  const plain = foldPlain(cleaned).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const exact = EXACT_REASON_ALIASES.get(plain);
  if (exact) return exact;

  if (/\b(?:work\s*type|worktype|not\s+remote|on\s*site|onsite|hybrid|hinh\s+thuc\s+lam\s+viec|khong\s+remote|(?:lam\s+)?tai\s+van\s+phong)\b/.test(plain)) {
    return 'work-type';
  }
  if (/\b(?:pay|salary|comp|compensation|luong|muc\s+luong|luong\s+thap|thu\s+nhap|too\s+low|below\s+expectations?)\b/.test(plain)) {
    return 'pay';
  }
  if (/\b(?:location|place|country|city|wrong\s+location|dia\s+diem|vi\s+tri|khong\s+o\s+vn|too\s+far|wrong\s+country)\b/.test(plain)) {
    return 'location';
  }
  if (/\b(?:company|employer|bad\s+company|wrong\s+company|company\s+mismatch|cong\s+ty|doanh\s+nghiep|khong\s+thich\s+cong\s+ty)\b/.test(plain)) {
    return 'company';
  }
  if (/\b(?:skills?|tech\s*stack|stack|ky\s+nang|cong\s+nghe|khong\s+dung\s+chuyen\s+mon|missing\s+skills|wrong\s+stack)\b/.test(plain)) {
    return 'skills';
  }
  if (/\b(?:seniority|level|too\s+junior|too\s+senior|overqualified|underqualified|cap\s+bac|qua\s+thap|qua\s+cao|fresher|intern|junior|director|executive)\b/.test(plain)) {
    return 'seniority';
  }
  return 'other';
}

export function normalizeRejectionReason(rawReason = null, note = null, { clamp = false } = {}) {
  if (rawReason !== null && rawReason !== undefined && typeof rawReason !== 'string') {
    throw new UserError('reason must be a string.');
  }
  if (note !== null && note !== undefined && typeof note !== 'string') {
    throw new UserError('note must be a string.');
  }

  let cleanRaw = rawReason === null || rawReason === undefined ? '' : sanitizeSingleLine(rawReason);
  let cleanNote = note === null || note === undefined ? '' : sanitizeSingleLine(note);

  if (!clamp) {
    if (cleanRaw.length > MAX_RAW_REASON_LENGTH) {
      throw new UserError(`reason must be at most ${MAX_RAW_REASON_LENGTH} characters.`);
    }
    if (cleanNote.length > MAX_NOTE_LENGTH) {
      throw new UserError(`note must be at most ${MAX_NOTE_LENGTH} characters.`);
    }
  } else {
    if (cleanRaw.length > MAX_RAW_REASON_LENGTH) {
      cleanRaw = cleanRaw.slice(0, MAX_RAW_REASON_LENGTH).trimEnd();
    }
    if (cleanNote.length > MAX_NOTE_LENGTH) {
      cleanNote = cleanNote.slice(0, MAX_NOTE_LENGTH).trimEnd();
    }
  }

  if (!cleanRaw && !cleanNote) {
    return { reason: null, rawReason: null, note: null };
  }

  const reason = cleanRaw ? classifyReasonPhrase(cleanRaw) : classifyReasonPhrase(cleanNote);
  let storedNote = cleanNote || null;
  if (!storedNote && cleanRaw && cleanRaw.toLowerCase() !== reason) {
    storedNote = cleanRaw.length <= MAX_NOTE_LENGTH ? cleanRaw : cleanRaw.slice(0, MAX_NOTE_LENGTH).trimEnd();
  }

  return {
    reason,
    rawReason: cleanRaw || null,
    note: storedNote,
  };
}

export function defaultFeedbackDoc() {
  return {
    schemaVersion: SCHEMA_VERSION,
    rejections: [],
    dismissedSuggestions: {},
    ignoredInboxRevisions: {},
    clearedAt: null,
  };
}

export function readFeedbackDoc(home) {
  const path = join(home, FEEDBACK_FILE);
  if (!existsSync(path)) return defaultFeedbackDoc();
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new UserError(`${FEEDBACK_FILE} in ${home} is not valid JSON; fix or restore it by hand.`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Number.isInteger(doc.schemaVersion)) {
    throw new UserError(`${FEEDBACK_FILE} in ${home} has no schemaVersion; fix or restore it by hand.`);
  }
  if (doc.schemaVersion > SCHEMA_VERSION) {
    throw new UserError(`${FEEDBACK_FILE} uses schemaVersion ${doc.schemaVersion}, newer than this skill supports (${SCHEMA_VERSION}); update the skill with git pull.`);
  }
  return {
    schemaVersion: doc.schemaVersion,
    rejections: Array.isArray(doc.rejections) ? doc.rejections : [],
    dismissedSuggestions: doc.dismissedSuggestions && typeof doc.dismissedSuggestions === 'object' && !Array.isArray(doc.dismissedSuggestions)
      ? doc.dismissedSuggestions
      : {},
    ignoredInboxRevisions: doc.ignoredInboxRevisions && typeof doc.ignoredInboxRevisions === 'object' && !Array.isArray(doc.ignoredInboxRevisions)
      ? doc.ignoredInboxRevisions
      : {},
    clearedAt: typeof doc.clearedAt === 'string' ? doc.clearedAt : null,
  };
}

export function writeFeedbackDoc(home, doc) {
  const path = join(home, FEEDBACK_FILE);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function nonRoleSkillTags(rawTags) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawTags) ? rawTags : []) {
    if (typeof raw !== 'string') continue;
    const key = canonicalTagKey(raw);
    if (!key || isRoleTag(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= 12) break;
  }
  return out;
}

function extractParsedSalary(job, description, countries) {
  const locationCountry = countries[0] ?? null;
  let parsed = parseSalaryText(job?.salary, { locationCountry, isSalaryField: true });
  if (parsed.status !== 'parsed') {
    const fromDesc = parseSalaryText(description, { locationCountry, isSalaryField: false });
    if (fromDesc.status === 'parsed') parsed = fromDesc;
  }
  if (parsed.status !== 'parsed') return null;
  return {
    min: parsed.min,
    max: parsed.max,
    currency: parsed.currency,
    period: parsed.period,
    basis: parsed.basis,
  };
}

export function extractRejectionFeatures(home, job, { rawReason = null, note = null } = {}) {
  const description = home && job ? readDescriptionText(home, job) : null;
  const company = job?.company ? cleanText(job.company) || null : null;
  const cKey = companyKey(company ?? '');
  const location = job?.location ? cleanText(job.location) || null : null;
  const countries = locationCountries(location ?? '');
  const workType = typeof job?.workType === 'string' && WORK_TYPES.includes(job.workType) ? job.workType : null;
  const seniority = job ? extractJobSeniority({ job, description }) : [];
  const salary = job ? extractParsedSalary(job, description, countries) : null;

  const explicitPhrase = [note, rawReason].filter((v) => typeof v === 'string' && v.trim()).join(' ');
  const explicitTags = explicitPhrase
    ? nonRoleSkillTags(extractJobTags({ title: explicitPhrase }).tags)
    : [];

  let tags = explicitTags;
  if (tags.length === 0 && Array.isArray(job?.cvDecision?.missingSkills) && job.cvDecision.missingSkills.length > 0) {
    tags = nonRoleSkillTags(job.cvDecision.missingSkills);
  }
  if (tags.length === 0 && Array.isArray(job?.cvDecision?.jobTags) && job.cvDecision.jobTags.length > 0) {
    tags = nonRoleSkillTags(job.cvDecision.jobTags);
  }
  if (tags.length === 0 && job) {
    tags = nonRoleSkillTags(extractJobTags({ title: job.title ?? '', description }).tags);
  }

  return {
    company,
    companyKey: cKey,
    location,
    countries,
    workType,
    seniority,
    salary,
    tags,
  };
}

function browserApplyKeySet(pendingDoc, jobsMap) {
  const keys = new Set();
  const list = Array.isArray(pendingDoc?.browserApplies) ? pendingDoc.browserApplies : [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.jobId !== 'string') continue;
    keys.add(item.jobId);
    const job = findCanonicalJob(jobsMap, item.jobId);
    if (job) {
      for (const k of jobIdentityKeys(job)) keys.add(k);
    }
  }
  return keys;
}

function resolveInboxJob(jobsMap, entry) {
  return (entry.jobId ? findCanonicalJob(jobsMap, entry.jobId) : null)
    ?? (entry.externalJobKey ? findCanonicalJob(jobsMap, entry.externalJobKey) : null);
}

export function readInboxRejections(home, { feedbackDoc = null, jobsDoc = null, appsDoc = null, pendingDoc = null } = {}) {
  const inboxPath = join(home, INBOX_FILE);
  if (!existsSync(inboxPath)) return [];
  const fb = feedbackDoc ?? readFeedbackDoc(home);
  const jobs = jobsDoc ?? readOptionalDocument(home, 'jobs');
  const apps = appsDoc ?? readOptionalDocument(home, 'applications');
  const pending = pendingDoc ?? readOptionalDocument(home, 'pending');
  const jobsMap = jobs?.jobs && typeof jobs.jobs === 'object' && !Array.isArray(jobs.jobs) ? jobs.jobs : {};
  const inboxDoc = readInboxDoc(home);

  const appliedKeys = collectAppliedKeys(jobsMap, apps?.applications);
  const pendingKeys = collectAppliedKeys(jobsMap, pending?.pending);
  const browserKeys = browserApplyKeySet(pending, jobsMap);

  const storedRevisions = new Set();
  for (const r of fb.rejections) {
    if (r && typeof r.inboxKey === 'string' && typeof r.inboxRevision === 'string') {
      storedRevisions.add(`${r.inboxKey}::${r.inboxRevision}`);
    }
  }

  const out = [];
  for (const [mapKey, entry] of Object.entries(inboxDoc.entries ?? {})) {
    if (!entry || typeof entry !== 'object' || entry.inboxState !== 'rejected') continue;
    const inboxKey = mapKey;
    const inboxRevision = typeof entry.inboxRevision === 'string' ? entry.inboxRevision : '';
    const revKey = `${inboxKey}::${inboxRevision}`;
    if (fb.ignoredInboxRevisions?.[revKey]) continue;
    if (storedRevisions.has(revKey)) continue;

    const job = resolveInboxJob(jobsMap, entry);
    if (job?.status === 'applied') continue;
    const keys = job ? jobIdentityKeys(job) : [entry.jobId, entry.externalJobKey].filter((v) => typeof v === 'string' && v);
    if (keys.some((k) => appliedKeys.has(k) || pendingKeys.has(k) || browserKeys.has(k))) continue;

    const normalized = normalizeRejectionReason(entry.rejectionReason ?? null, null, { clamp: true });
    const features = extractRejectionFeatures(home, job, {
      rawReason: normalized.rawReason,
      note: normalized.note,
    });
    const canonicalJobId = job?.id ?? entry.jobId ?? entry.externalJobKey;
    const idHash = createHash('sha256').update(revKey).digest('hex').slice(0, 12);

    out.push({
      id: `inbox-${idHash}`,
      jobId: canonicalJobId,
      active: true,
      source: 'inbox',
      inboxKey,
      inboxRevision,
      applicationId: entry.applicationId ?? null,
      reason: normalized.reason,
      rawReason: normalized.rawReason,
      note: normalized.note,
      features,
      rejectedAt: entry.updatedAt ?? entry.lastSyncedAt ?? null,
      undoneAt: null,
    });
  }
  return out;
}

export function effectiveActiveRejections(home, { feedbackDoc = null, jobsDoc = null, appsDoc = null, pendingDoc = null } = {}) {
  const fb = feedbackDoc ?? readFeedbackDoc(home);
  const jobs = jobsDoc ?? readOptionalDocument(home, 'jobs');
  const apps = appsDoc ?? readOptionalDocument(home, 'applications');
  const pending = pendingDoc ?? readOptionalDocument(home, 'pending');
  const jobsMap = jobs?.jobs && typeof jobs.jobs === 'object' && !Array.isArray(jobs.jobs) ? jobs.jobs : {};

  const localActive = fb.rejections.filter((r) => r && r.active === true);
  const inboxActive = readInboxRejections(home, { feedbackDoc: fb, jobsDoc: jobs, appsDoc: apps, pendingDoc: pending });

  const byJob = new Map();
  const timeOf = (ts) => {
    const ms = typeof ts === 'string' ? Date.parse(ts) : Number.NaN;
    return Number.isNaN(ms) ? 0 : ms;
  };
  for (const r of [...localActive, ...inboxActive]) {
    const canonicalId = (r.jobId ? findCanonicalJob(jobsMap, r.jobId)?.id : null) ?? r.jobId;
    const existing = byJob.get(canonicalId);
    if (!existing) {
      byJob.set(canonicalId, r);
      continue;
    }
    const existingMs = timeOf(existing.rejectedAt);
    const nextMs = timeOf(r.rejectedAt);
    if (nextMs > existingMs || (nextMs === existingMs && r.source === 'local' && existing.source !== 'local')) {
      byJob.set(canonicalId, r);
    }
  }
  return [...byJob.values()];
}

export function loadEffectiveFeedback(home, docs = {}) {
  const feedbackDoc = docs.feedbackDoc ?? readFeedbackDoc(home);
  const jobsDoc = docs.jobsDoc ?? readOptionalDocument(home, 'jobs');
  const appsDoc = docs.appsDoc ?? readOptionalDocument(home, 'applications');
  const pendingDoc = docs.pendingDoc ?? readOptionalDocument(home, 'pending');
  const rejections = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });
  return { feedbackDoc, rejections };
}

function pruneRejections(rejections) {
  if (rejections.length <= MAX_REJECTIONS) return rejections;
  const active = rejections.filter((r) => r && r.active === true);
  const inactive = rejections.filter((r) => r && r.active !== true);
  const keepInactiveCount = Math.max(0, MAX_REJECTIONS - active.length);
  const keptInactive = keepInactiveCount > 0 ? inactive.slice(-keepInactiveCount) : [];
  const combined = [...keptInactive, ...active];
  if (combined.length <= MAX_REJECTIONS) return combined;
  return combined.slice(-MAX_REJECTIONS);
}

export function rejectJob(home, jobId, { reason = null, note = null, now = new Date().toISOString() } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) {
    throw new UserError('job reject needs a <jobId>.');
  }
  const rawId = jobId.trim();
  const normalized = normalizeRejectionReason(reason, note);

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const profilesDoc = readOptionalDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};

    const job = findCanonicalJob(jobsMap, rawId);
    if (!job) {
      throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
    }
    const keys = jobIdentityKeys(job);

    if (job.status === 'applied') {
      throw new UserError(`Job "${job.id}" is already marked applied and cannot be rejected.`);
    }
    const appliedKeys = collectAppliedKeys(jobsMap, appsDoc.applications);
    if (keys.some((k) => appliedKeys.has(k))) {
      throw new UserError(`Job "${job.id}" has a recorded application and cannot be rejected.`);
    }
    const pendingKeys = collectAppliedKeys(jobsMap, pendingDoc.pending);
    if (keys.some((k) => pendingKeys.has(k))) {
      throw new UserError(`Job "${job.id}" has a pending submission and cannot be rejected.`);
    }
    if (findOpenBrowserApply(pendingDoc, jobsMap, rawId, job.id)) {
      throw new UserError(`Job "${job.id}" has an open browser application and cannot be rejected.`);
    }
    const lock = readApplyLock(home, now);
    if (lock && (lock.jobId === job.id || keys.includes(lock.jobId))) {
      throw new UserError(`Job "${job.id}" holds the active apply lock; abort or finish it before rejecting.`);
    }

    const feedbackDoc = readFeedbackDoc(home);
    for (const prev of feedbackDoc.rejections) {
      if (!prev || prev.active !== true) continue;
      const prevJob = findCanonicalJob(jobsMap, prev.jobId);
      if (prev.jobId === job.id || prevJob?.id === job.id) {
        prev.active = false;
        prev.supersededAt = now;
      }
    }

    const features = extractRejectionFeatures(home, job, {
      rawReason: normalized.rawReason,
      note: normalized.note,
    });
    const rejection = {
      id: `rej-${randomBytes(6).toString('hex')}`,
      jobId: job.id,
      active: true,
      source: 'local',
      reason: normalized.reason,
      rawReason: normalized.rawReason,
      note: normalized.note,
      features,
      rejectedAt: now,
      undoneAt: null,
    };

    feedbackDoc.rejections.push(rejection);
    feedbackDoc.rejections = pruneRejections(feedbackDoc.rejections);

    job.status = 'skipped';
    job.selectedProfileId = null;
    delete job.selectedBy;
    job.skippedAt = now;
    job.rejection = {
      id: rejection.id,
      reason: rejection.reason,
      note: rejection.note,
      at: now,
    };

    writeDocument(home, 'jobs', jobsDoc);
    writeFeedbackDoc(home, feedbackDoc);

    const activeRejections = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });
    const suggestion = computeTopSuggestion({
      rejections: activeRejections,
      config,
      profilesDoc,
      dismissedSuggestions: feedbackDoc.dismissedSuggestions,
    });

    return {
      job: {
        id: job.id,
        title: job.title ?? null,
        company: job.company ?? null,
        status: job.status,
        skippedAt: job.skippedAt,
      },
      rejection,
      activeRejectionCount: activeRejections.length,
      suggestion,
    };
  });
}

function monthlyUpper(salary) {
  if (!salary || (salary.period !== 'month' && salary.period !== 'year')) return null;
  const rawUpper = salary.max ?? salary.min;
  if (typeof rawUpper !== 'number' || !Number.isFinite(rawUpper)) return null;
  return salary.period === 'year' ? rawUpper / 12 : rawUpper;
}

function salariesCompatible(a, b) {
  if (!a || !b) return false;
  if (a.currency !== b.currency) return false;
  if ((a.period !== 'month' && a.period !== 'year') || (b.period !== 'month' && b.period !== 'year')) return false;
  if (a.basis && b.basis && a.basis !== b.basis) return false;
  return true;
}

function joinParts(parts) {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

export function evaluateJobFeedback(home, job, { rejections = [], description = undefined } = {}) {
  const active = Array.isArray(rejections)
    ? rejections.filter((r) => r && r.active === true && r.reason && r.reason !== 'other')
    : [];
  if (!job || active.length === 0) {
    return { learnedPenalty: 0, learnedNote: null, learnedSignals: [] };
  }

  const desc = description !== undefined ? description : (home ? readDescriptionText(home, job) : null);
  const jobCompanyKey = companyKey(job.company ?? '');
  const jobCountries = locationCountries(job.location ?? '');
  const jobLocationFold = foldForMatch(job.location ?? '');
  const jobSeniority = extractJobSeniority({ job, description: desc });
  const jobSalary = extractParsedSalary(job, desc, jobCountries);
  const jobSkillTags = nonRoleSkillTags(
    Array.isArray(job.cvDecision?.jobTags) && job.cvDecision.jobTags.length > 0
      ? job.cvDecision.jobTags
      : extractJobTags({ title: job.title ?? '', description: desc }).tags,
  );

  const signals = [];
  const noteParts = [];

  if (jobCompanyKey) {
    const matches = active.filter((r) => r.reason === 'company' && r.features?.companyKey === jobCompanyKey);
    if (matches.length > 0) {
      const penalty = Math.min(PENALTY_CAPS.company.max, matches.length * PENALTY_CAPS.company.per);
      signals.push({ reason: 'company', count: matches.length, penalty });
      noteParts.push(`${job.company ?? jobCompanyKey} (company)`);
    }
  }

  if (typeof job.workType === 'string' && WORK_TYPES.includes(job.workType)) {
    const matches = active.filter((r) => r.reason === 'work-type' && r.features?.workType === job.workType);
    if (matches.length > 0) {
      const penalty = Math.min(PENALTY_CAPS['work-type'].max, matches.length * PENALTY_CAPS['work-type'].per);
      signals.push({ reason: 'work-type', value: job.workType, count: matches.length, penalty });
      noteParts.push(`${WORK_TYPE_LABELS[job.workType] ?? job.workType} roles (work type)`);
    }
  }

  if (jobSalary) {
    const jobUpper = monthlyUpper(jobSalary);
    if (jobUpper !== null) {
      const compat = active.filter((r) => r.reason === 'pay' && salariesCompatible(jobSalary, r.features?.salary));
      if (compat.length > 0) {
        const highestRejected = Math.max(...compat.map((r) => monthlyUpper(r.features.salary)).filter((v) => v !== null));
        if (Number.isFinite(highestRejected) && jobUpper <= highestRejected) {
          const penalty = Math.min(PENALTY_CAPS.pay.max, compat.length * PENALTY_CAPS.pay.per);
          signals.push({ reason: 'pay', count: compat.length, penalty });
          noteParts.push('lower/similar pay (pay)');
        }
      }
    }
  }

  if (jobCompanyKey && (jobCountries.length > 0 || jobLocationFold)) {
    const matches = active.filter((r) => {
      if (r.reason !== 'location') return false;
      if (!r.features?.companyKey || r.features.companyKey !== jobCompanyKey) return false;
      const rejCountries = Array.isArray(r.features?.countries) ? r.features.countries : [];
      if (jobCountries.length > 0 && rejCountries.length > 0) {
        return jobCountries.some((c) => rejCountries.includes(c));
      }
      if (jobCountries.length === 0 && rejCountries.length === 0 && jobLocationFold) {
        return foldForMatch(r.features?.location ?? '') === jobLocationFold;
      }
      return false;
    });
    if (matches.length > 0) {
      const penalty = Math.min(PENALTY_CAPS.location.max, matches.length * PENALTY_CAPS.location.per);
      const matchedCountries = [];
      const seenCountries = new Set();
      for (const country of jobCountries) {
        if (seenCountries.has(country)) continue;
        if (matches.some((r) => Array.isArray(r.features?.countries) && r.features.countries.includes(country))) {
          seenCountries.add(country);
          matchedCountries.push(country);
        }
      }
      const locLabel = matchedCountries.length > 0
        ? matchedCountries.map((c) => countryName(c)).join('/')
        : (job.location ?? 'similar location');
      signals.push({ reason: 'location', count: matches.length, penalty });
      noteParts.push(`${locLabel} (location)`);
    }
  }

  if (jobSeniority.length > 0) {
    const matches = active.filter((r) => {
      if (r.reason !== 'seniority') return false;
      const rejLevels = Array.isArray(r.features?.seniority) ? r.features.seniority : [];
      return jobSeniority.some((lvl) => rejLevels.includes(lvl));
    });
    if (matches.length > 0) {
      const penalty = Math.min(PENALTY_CAPS.seniority.max, matches.length * PENALTY_CAPS.seniority.per);
      const lvlLabel = jobSeniority.map((lvl) => SENIORITY_LABELS[lvl] ?? lvl).join('/');
      signals.push({ reason: 'seniority', count: matches.length, penalty });
      noteParts.push(`${lvlLabel} roles (seniority)`);
    }
  }

  if (jobSkillTags.length > 0) {
    const rejectedTags = new Set();
    for (const r of active) {
      if (r.reason !== 'skills') continue;
      for (const tag of Array.isArray(r.features?.tags) ? r.features.tags : []) {
        rejectedTags.add(tag);
      }
    }
    const overlap = jobSkillTags.filter((tag) => rejectedTags.has(tag));
    if (overlap.length > 0) {
      const penalty = Math.min(PENALTY_CAPS.skills.max, overlap.length * PENALTY_CAPS.skills.per);
      signals.push({ reason: 'skills', tags: overlap, count: overlap.length, penalty });
      noteParts.push(`${overlap.join(', ')} (skills)`);
    }
  }

  if (signals.length === 0) {
    return { learnedPenalty: 0, learnedNote: null, learnedSignals: [] };
  }

  const rawSum = signals.reduce((sum, s) => sum + s.penalty, 0);
  const learnedPenalty = Math.min(MAX_TOTAL_PENALTY, rawSum);
  const learnedNote = `Ranked lower (-${learnedPenalty}): you rejected ${joinParts(noteParts)} before.`;

  return { learnedPenalty, learnedNote, learnedSignals: signals };
}

export function rankJobsWithFeedback(home, items, { rejections = [], getJob = (item) => item?.job ?? item, getDescription = (item) => item?.description ?? undefined, sort = true } = {}) {
  const annotated = items.map((item) => {
    const job = getJob(item);
    const description = getDescription(item);
    const fb = evaluateJobFeedback(home, job, { rejections, description });
    return { ...item, ...fb };
  });
  if (sort) {
    annotated.sort((a, b) => a.learnedPenalty - b.learnedPenalty);
  }
  return annotated;
}

const CONTRACT_BOILERPLATE_HEADING_RE = /^(?:about(?:\s+(?:us|the\s+company|company|[a-z0-9][a-z0-9\s.&,-]{0,40}))?|who\s+we\s+are|our\s+(?:company|team|mission|culture|values)|benefits?|perks|compensation|salary|pay|why\s+join|equal\s+(?:employment\s+)?opportunity|eeo|how\s+to\s+apply|interview\s+process|ve\s+cong\s+ty|ve\s+chung\s+toi|gioi\s+thieu\s+cong\s+ty|quyen\s+loi|phuc\s+loi|che\s+do\s+dai\s+ngo|muc\s+luong|cach\s+thuc\s+ung\s+tuyen|quy\s+trinh\s+phong\s+van)$/;
const CONTRACT_DUTY_HEADING_RE = /^(?:responsibilities|what\s+(?:you(?:'ll|\s+will)?\s+do|you(?:'ll|\s+will|\s+need)?\s+(?:need|bring|have)|we(?:'re|\s+are)\s+looking\s+for)|the\s+role|about\s+the\s+role|role\s+overview|overview|job\s+description|requirements?|qualifications?|must[\s-]haves?|required(?:\s+(?:skills?|qualifications?|experience))?|preferred(?:\s+(?:skills?|qualifications?))?|nice[\s-]to[\s-]haves?|bonus|strong\s+candidates\s+may\s+also\s+have|mo\s+ta\s+cong\s+viec|trach\s+nhiem\s+cong\s+viec|yeu\s+cau(?:\s+(?:cong\s+viec|ung\s+vien|chuyen\s+mon|ky\s+nang))?)$/;

function normalizeContractTitle(title) {
  return foldPlain(String(title ?? '').slice(0, 500))
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSubstantiveContractText(description) {
  const raw = String(description ?? '').slice(0, 50000);
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let inBoilerplate = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === CLIP_NOTE) continue;
    const isBullet = /^[-*•]\s+/.test(trimmed);
    if (!isBullet && trimmed.length <= 80) {
      const heading = foldPlain(trimmed.replace(/^[#*\s]+|[#*\s]+$/g, '').replace(/[:：]\s*$/, '').trim());
      if (heading && !/[.!?]$/.test(heading)) {
        if (CONTRACT_BOILERPLATE_HEADING_RE.test(heading)) {
          inBoilerplate = true;
          continue;
        }
        if (CONTRACT_DUTY_HEADING_RE.test(heading)) {
          inBoilerplate = false;
          continue;
        }
      }
    }
    if (!inBoilerplate) kept.push(trimmed);
  }
  const source = kept.length > 0 ? kept.join(' ') : raw.replaceAll(CLIP_NOTE, ' ');
  return foldPlain(source)
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildFrequencyMap(items) {
  const counts = new Map();
  for (const item of items) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return counts;
}

function multisetDice(mapA, totalA, mapB, totalB) {
  if (totalA === 0 || totalB === 0) return 0;
  let overlap = 0;
  for (const [key, countA] of mapA) {
    const countB = mapB.get(key);
    if (countB) overlap += Math.min(countA, countB);
  }
  return (2 * overlap) / (totalA + totalB);
}

function buildContractDescSignature(description) {
  const normalized = extractSubstantiveContractText(description);
  const compact = normalized.replace(/\s+/g, '');
  if (compact.length < 15) return null;
  const tokens = normalized.split(' ').filter(Boolean).slice(0, 2000);
  const bigrams = [];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    bigrams.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return {
    compact,
    tokens,
    tokenCounts: buildFrequencyMap(tokens),
    bigrams: buildFrequencyMap(bigrams),
    bigramTotal: bigrams.length,
  };
}

function contractSignaturesMatch(sigA, sigB) {
  if (!sigA || !sigB) return false;
  if (sigA.compact === sigB.compact) return true;
  const tokenDice = multisetDice(sigA.tokenCounts, sigA.tokens.length, sigB.tokenCounts, sigB.tokens.length);
  if (tokenDice < 0.85) return false;
  if (sigA.bigramTotal >= 4 && sigB.bigramTotal >= 4) {
    const bigramDice = multisetDice(sigA.bigrams, sigA.bigramTotal, sigB.bigrams, sigB.bigramTotal);
    if (bigramDice < 0.72) return false;
  }
  return true;
}

export function createRejectedContractLookup(home, { rejections = [], jobsDoc = null } = {}) {
  const jobsMap = jobsDoc?.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
  const byIdentityKey = new Map();
  const byCompany = new Map();

  for (const r of Array.isArray(rejections) ? rejections : []) {
    if (!r || r.active !== true) continue;
    const rejJob = typeof r.jobId === 'string' && r.jobId ? findCanonicalJob(jobsMap, r.jobId) : null;
    const rejectedJobId = rejJob?.id ?? (typeof r.jobId === 'string' ? r.jobId : null);
    if (!rejectedJobId) continue;

    const record = {
      rejectedJobId,
      rejectionId: r.id ?? null,
      reason: r.reason ?? null,
      note: r.note ?? null,
      companyKey: companyKey(rejJob?.company ?? r.features?.company ?? ''),
      titleNorm: normalizeContractTitle(rejJob?.title ?? ''),
      descSig: null,
    };

    const keys = rejJob ? jobIdentityKeys(rejJob) : [rejectedJobId];
    for (const key of keys) {
      if (key && !byIdentityKey.has(key)) byIdentityKey.set(key, record);
    }

    if (record.companyKey && record.titleNorm && rejJob && home) {
      const desc = readDescriptionText(home, rejJob);
      record.descSig = desc ? buildContractDescSignature(desc) : null;
      if (record.descSig) {
        const list = byCompany.get(record.companyKey) ?? [];
        list.push(record);
        byCompany.set(record.companyKey, list);
      }
    }
  }

  return {
    match(job, { description = undefined } = {}) {
      if (!job || typeof job !== 'object') return null;
      for (const key of jobIdentityKeys(job)) {
        const direct = byIdentityKey.get(key);
        if (direct) {
          return {
            rejectedJobId: direct.rejectedJobId,
            rejectionId: direct.rejectionId,
            reason: direct.reason,
            note: direct.note,
          };
        }
      }
      const cKey = companyKey(job.company ?? '');
      if (!cKey) return null;
      const candidates = byCompany.get(cKey);
      if (!candidates || candidates.length === 0) return null;
      const titleNorm = normalizeContractTitle(job.title ?? '');
      if (!titleNorm) return null;
      const desc = description !== undefined ? description : (home ? readDescriptionText(home, job) : null);
      const candSig = desc ? buildContractDescSignature(desc) : null;
      if (!candSig) return null;

      for (const entry of candidates) {
        if (entry.titleNorm !== titleNorm) continue;
        if (contractSignaturesMatch(entry.descSig, candSig)) {
          return {
            rejectedJobId: entry.rejectedJobId,
            rejectionId: entry.rejectionId,
            reason: entry.reason,
            note: entry.note,
          };
        }
      }
      return null;
    },
  };
}

function buildWorkTypeCandidate(profile, rejectedWorkType, group) {
  const current = Array.isArray(profile.search?.workTypes) ? profile.search.workTypes : [];
  const label = WORK_TYPE_LABELS[rejectedWorkType] ?? rejectedWorkType;
  const id = `work-type:${profile.id}:${rejectedWorkType}`;
  if (current.length === 0 || current.includes(rejectedWorkType)) {
    const base = current.length === 0 ? WORK_TYPES : current;
    const remaining = base.filter((t) => t !== rejectedWorkType);
    if (remaining.length === 0) return null;
    return {
      id,
      kind: 'firm-limit-work-type',
      reason: 'work-type',
      count: group.length,
      rejectionIds: group.map((r) => r.id),
      profileId: profile.id,
      summary: `Limit profile "${profile.name}" to ${remaining.map((t) => WORK_TYPE_LABELS[t] ?? t).join('/')} (excluding ${label}) and enable firm workType limit after ${group.length} work-type rejections.`,
      previewChange: {
        type: 'profile',
        profileId: profile.id,
        workTypes: remaining,
        firmLimits: { ...(profile.search?.firmLimits ?? {}), workType: true },
      },
      confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
    };
  }
  if (profile.search?.firmLimits?.workType !== true) {
    return {
      id,
      kind: 'firm-limit-work-type',
      reason: 'work-type',
      count: group.length,
      rejectionIds: group.map((r) => r.id),
      profileId: profile.id,
      summary: `Enable firm workType limit on profile "${profile.name}" (already excludes ${label}) after ${group.length} work-type rejections.`,
      previewChange: {
        type: 'profile',
        profileId: profile.id,
        workTypes: current,
        firmLimits: { ...(profile.search?.firmLimits ?? {}), workType: true },
      },
      confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
    };
  }
  return null;
}

function computeAllSuggestionCandidates({ rejections = [], config = null, profilesDoc = null }) {
  const active = Array.isArray(rejections) ? rejections.filter((r) => r && r.active === true) : [];
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const blocklist = Array.isArray(config?.companyBlocklist) ? config.companyBlocklist : [];
  const candidates = [];

  const byCompany = new Map();
  for (const r of active) {
    if (r.reason !== 'company' || !r.features?.companyKey) continue;
    const key = r.features.companyKey;
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(r);
  }
  for (const [key, group] of byCompany) {
    if (group.length < SUGGESTION_THRESHOLD_COMPANY) continue;
    const companyName = group[group.length - 1].features.company ?? key;
    const normCompany = normalizeCompanyName(companyName);
    const alreadyBlocked = blocklist.some((item) => normalizeCompanyName(item) === normCompany || companyKey(item) === key);
    if (alreadyBlocked) continue;
    const id = `blocklist:${key}`;
    candidates.push({
      id,
      kind: 'company-blocklist',
      reason: 'company',
      count: group.length,
      rejectionIds: group.map((r) => r.id),
      profileId: null,
      summary: `Add "${companyName}" to companyBlocklist after ${group.length} company rejections.`,
      previewChange: { type: 'blocklist', action: 'add', company: companyName },
      confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
    });
  }

  const byWorkType = new Map();
  for (const r of active) {
    if (r.reason !== 'work-type' || !r.features?.workType) continue;
    const wt = r.features.workType;
    if (!byWorkType.has(wt)) byWorkType.set(wt, []);
    byWorkType.get(wt).push(r);
  }
  for (const [wt, group] of byWorkType) {
    if (group.length < SUGGESTION_THRESHOLD_DEFAULT) continue;
    for (const profile of profiles) {
      if (!profile) continue;
      const cand = buildWorkTypeCandidate(profile, wt, group);
      if (cand) candidates.push(cand);
    }
  }

  const byCountry = new Map();
  for (const r of active) {
    if (r.reason !== 'location') continue;
    for (const code of Array.isArray(r.features?.countries) ? r.features.countries : []) {
      if (!byCountry.has(code)) byCountry.set(code, []);
      byCountry.get(code).push(r);
    }
  }
  for (const [code, group] of byCountry) {
    if (group.length < SUGGESTION_THRESHOLD_DEFAULT) continue;
    for (const profile of profiles) {
      if (!profile) continue;
      const allowed = resolveProfileCountries(profile);
      if (allowed.length === 0 || allowed.includes(code) || profile.search?.firmLimits?.country === true) continue;
      const id = `country:${profile.id}`;
      candidates.push({
        id,
        kind: 'firm-limit-country',
        reason: 'location',
        count: group.length,
        rejectionIds: group.map((r) => r.id),
        profileId: profile.id,
        summary: `Enable firm country limit on profile "${profile.name}" (${allowed.join(', ')}) after ${group.length} ${countryName(code)} location rejections.`,
        previewChange: {
          type: 'profile',
          profileId: profile.id,
          firmLimits: { ...(profile.search?.firmLimits ?? {}), country: true },
        },
        confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
      });
    }
  }

  const bySeniority = new Map();
  for (const r of active) {
    if (r.reason !== 'seniority') continue;
    for (const lvl of Array.isArray(r.features?.seniority) ? r.features.seniority : []) {
      if (!bySeniority.has(lvl)) bySeniority.set(lvl, []);
      bySeniority.get(lvl).push(r);
    }
  }
  for (const [lvl, group] of bySeniority) {
    if (group.length < SUGGESTION_THRESHOLD_DEFAULT) continue;
    for (const profile of profiles) {
      if (!profile) continue;
      const wanted = Array.isArray(profile.search?.seniority) ? profile.search.seniority : [];
      if (wanted.length === 0 || wanted.includes(lvl) || profile.search?.firmLimits?.seniority === true) continue;
      const id = `seniority:${profile.id}`;
      candidates.push({
        id,
        kind: 'firm-limit-seniority',
        reason: 'seniority',
        count: group.length,
        rejectionIds: group.map((r) => r.id),
        profileId: profile.id,
        summary: `Enable firm seniority limit on profile "${profile.name}" (${wanted.join(', ')}) after ${group.length} ${SENIORITY_LABELS[lvl] ?? lvl} rejections.`,
        previewChange: {
          type: 'profile',
          profileId: profile.id,
          firmLimits: { ...(profile.search?.firmLimits ?? {}), seniority: true },
        },
        confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
      });
    }
  }

  const payRejections = active.filter((r) => r.reason === 'pay' && r.features?.salary);
  for (const profile of profiles) {
    if (!profile) continue;
    const minReq = profile.search?.minSalary;
    if (!minReq || profile.search?.firmLimits?.salary === true) continue;
    const minMonthly = monthlyUpper({ min: minReq.amount, max: minReq.amount, period: minReq.period });
    if (minMonthly === null) continue;
    const matching = payRejections.filter((r) => {
      const sal = r.features.salary;
      if (!salariesCompatible(sal, minReq)) return false;
      const rejMonthly = monthlyUpper(sal);
      return rejMonthly !== null && rejMonthly < minMonthly;
    });
    if (matching.length < SUGGESTION_THRESHOLD_DEFAULT) continue;
    const id = `salary:${profile.id}`;
    candidates.push({
      id,
      kind: 'firm-limit-salary',
      reason: 'pay',
      count: matching.length,
      rejectionIds: matching.map((r) => r.id),
      profileId: profile.id,
      summary: `Enable firm salary limit on profile "${profile.name}" (min ${minReq.amount} ${minReq.currency}/${minReq.period}) after ${matching.length} low-pay rejections.`,
      previewChange: {
        type: 'profile',
        profileId: profile.id,
        firmLimits: { ...(profile.search?.firmLimits ?? {}), salary: true },
      },
      confirmCommand: `cv-apply job feedback apply-suggestion ${id} --confirmed`,
    });
  }

  const byId = new Map();
  for (const cand of candidates) {
    const prev = byId.get(cand.id);
    if (!prev || cand.count > prev.count) byId.set(cand.id, cand);
  }
  return [...byId.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

export function computeTopSuggestion({ rejections = [], config = null, profilesDoc = null, dismissedSuggestions = {} } = {}) {
  const candidates = computeAllSuggestionCandidates({ rejections, config, profilesDoc });
  for (const cand of candidates) {
    const dismissed = dismissedSuggestions?.[cand.id];
    if (dismissed && Number.isInteger(dismissed.count) && cand.count <= dismissed.count) continue;
    return cand;
  }
  return null;
}

function summarizeSignals(rejections) {
  const byReason = {};
  for (const r of rejections) {
    const key = r.reason ?? 'unreasoned';
    byReason[key] = (byReason[key] ?? 0) + 1;
  }
  return byReason;
}

export function listFeedback(home) {
  const config = readDocument(home, 'config');
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const jobsDoc = readOptionalDocument(home, 'jobs');
  const appsDoc = readOptionalDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const feedbackDoc = readFeedbackDoc(home);

  const rejections = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });
  const suggestion = computeTopSuggestion({
    rejections,
    config,
    profilesDoc,
    dismissedSuggestions: feedbackDoc.dismissedSuggestions,
  });

  return {
    activeCount: rejections.length,
    rejections,
    learnedSignals: summarizeSignals(rejections),
    suggestion,
    dismissedCount: Object.keys(feedbackDoc.dismissedSuggestions).length,
    note: 'Learned penalties only reorder eligible jobs (never hide jobs or relax limits). Rule suggestions are never applied without --confirmed.',
  };
}

function findSuggestionCandidate(candidates, suggestionId, profileId = null) {
  const direct = candidates.find((c) => c.id === suggestionId);
  if (!profileId) return direct ?? null;
  if (direct && direct.profileId === profileId) return direct;
  if (suggestionId.startsWith('blocklist:')) {
    throw new UserError('--profile does not apply to a company blocklist suggestion.');
  }
  const prefix = suggestionId.split(':')[0];
  if (prefix === 'work-type') {
    const wt = suggestionId.split(':')[2];
    return candidates.find((c) => c.id === `work-type:${profileId}:${wt}`) ?? null;
  }
  if (prefix === 'country' || prefix === 'seniority' || prefix === 'salary') {
    return candidates.find((c) => c.id === `${prefix}:${profileId}`) ?? null;
  }
  return null;
}

export function applySuggestion(home, suggestionId, { confirmed = false, profileId = null, now = new Date().toISOString() } = {}) {
  if (typeof suggestionId !== 'string' || !suggestionId.trim()) {
    throw new UserError('apply-suggestion needs a <suggestionId>.');
  }
  const cleanId = suggestionId.trim();
  const cleanProfileId = typeof profileId === 'string' && profileId.trim() ? profileId.trim() : null;

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readOptionalDocument(home, 'jobs');
    const appsDoc = readOptionalDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const feedbackDoc = readFeedbackDoc(home);
    const rejections = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });

    if (cleanProfileId && !profilesDoc.profiles.some((p) => p && p.id === cleanProfileId)) {
      throw new UserError(`No search profile with id "${cleanProfileId}"; run profile list to see the ids.`);
    }

    const candidates = computeAllSuggestionCandidates({ rejections, config, profilesDoc })
      .filter((c) => {
        const dismissed = feedbackDoc.dismissedSuggestions?.[c.id];
        return !(dismissed && Number.isInteger(dismissed.count) && c.count <= dismissed.count);
      });
    const suggestion = findSuggestionCandidate(candidates, cleanId, cleanProfileId);
    if (!suggestion) {
      throw new UserError(`No active suggestion found for "${cleanId}"${cleanProfileId ? ` (profile ${cleanProfileId})` : ''}.`);
    }

    if (confirmed !== true) {
      return {
        applied: false,
        suggestion,
        preview: suggestion.previewChange,
        note: 'Nothing was changed. Ask the user to confirm, then run job feedback apply-suggestion <id> --confirmed.',
      };
    }

    if (suggestion.previewChange.type === 'blocklist') {
      const result = addToBlocklist(config, [suggestion.previewChange.company]);
      writeDocument(home, 'config', config);
      return { applied: true, suggestion, result };
    }

    const targetProfile = profilesDoc.profiles.find((p) => p && p.id === suggestion.previewChange.profileId);
    if (!targetProfile) {
      throw new UserError(`No search profile with id "${suggestion.previewChange.profileId}".`);
    }

    const updatedSearch = {
      ...targetProfile.search,
      ...(suggestion.previewChange.workTypes ? { workTypes: suggestion.previewChange.workTypes } : {}),
      firmLimits: suggestion.previewChange.firmLimits,
    };
    if (
      suggestion.previewChange.workTypes
      && updatedSearch.workTypeCountries
      && typeof updatedSearch.workTypeCountries === 'object'
      && !Array.isArray(updatedSearch.workTypeCountries)
    ) {
      const kept = Object.fromEntries(
        Object.entries(updatedSearch.workTypeCountries).filter(([type]) => suggestion.previewChange.workTypes.includes(type)),
      );
      if (Object.keys(kept).length > 0) updatedSearch.workTypeCountries = kept;
      else delete updatedSearch.workTypeCountries;
    }
    const updatedInput = {
      id: targetProfile.id,
      name: targetProfile.name,
      description: targetProfile.description,
      cvId: targetProfile.cvId,
      cvTitle: targetProfile.cvTitle,
      basedOnCvId: targetProfile.basedOnCvId ?? null,
      yearsOfExperience: targetProfile.yearsOfExperience ?? null,
      experienceLevel: targetProfile.experienceLevel ?? null,
      tags: Array.isArray(targetProfile.tags) ? targetProfile.tags : [],
      ...(targetProfile.review !== undefined && targetProfile.review !== null ? { review: targetProfile.review } : {}),
      search: updatedSearch,
    };
    const updatedProfile = upsertProfile(profilesDoc, updatedInput, now, { localCv: (id) => readLocalCv(home, id) });
    writeDocument(home, 'profiles', profilesDoc);
    return { applied: true, suggestion, result: { profile: updatedProfile } };
  });
}

export function dismissSuggestion(home, suggestionId, { now = new Date().toISOString() } = {}) {
  if (typeof suggestionId !== 'string' || !suggestionId.trim()) {
    throw new UserError('dismiss-suggestion needs a <suggestionId>.');
  }
  const cleanId = suggestionId.trim();

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const profilesDoc = readOptionalDocument(home, 'profiles');
    const jobsDoc = readOptionalDocument(home, 'jobs');
    const appsDoc = readOptionalDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const feedbackDoc = readFeedbackDoc(home);
    const rejections = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });

    const candidates = computeAllSuggestionCandidates({ rejections, config, profilesDoc });
    const suggestion = candidates.find((c) => c.id === cleanId);
    if (!suggestion) {
      throw new UserError(`No active suggestion found with id "${cleanId}".`);
    }
    const existing = feedbackDoc.dismissedSuggestions[cleanId];
    if (existing && Number.isInteger(existing.count) && suggestion.count <= existing.count) {
      throw new UserError(`Suggestion "${cleanId}" is already dismissed.`);
    }

    feedbackDoc.dismissedSuggestions[cleanId] = {
      count: suggestion.count,
      dismissedAt: now,
    };
    writeFeedbackDoc(home, feedbackDoc);

    return {
      dismissed: true,
      suggestionId: cleanId,
      suppressedUntilCountAbove: suggestion.count,
      dismissedAt: now,
    };
  });
}

function recordAllRejectedInboxRevisions(home, feedbackDoc, now, filterJobId = null, jobsMap = {}) {
  const inboxPath = join(home, INBOX_FILE);
  if (!existsSync(inboxPath)) return 0;
  const inboxDoc = readInboxDoc(home);
  let added = 0;
  for (const [mapKey, entry] of Object.entries(inboxDoc.entries ?? {})) {
    if (!entry || typeof entry !== 'object' || entry.inboxState !== 'rejected') continue;
    const job = resolveInboxJob(jobsMap, entry);
    const canonicalJobId = job?.id ?? entry.jobId ?? entry.externalJobKey;
    if (filterJobId !== null) {
      const keys = job ? jobIdentityKeys(job) : [entry.jobId, entry.externalJobKey].filter(Boolean);
      if (canonicalJobId !== filterJobId && !keys.includes(filterJobId)) continue;
    }
    const revKey = `${mapKey}::${typeof entry.inboxRevision === 'string' ? entry.inboxRevision : ''}`;
    if (!feedbackDoc.ignoredInboxRevisions[revKey]) {
      feedbackDoc.ignoredInboxRevisions[revKey] = now;
      added += 1;
    }
  }
  return added;
}

export function undoFeedback(home, idOrJobId, { now = new Date().toISOString() } = {}) {
  if (typeof idOrJobId !== 'string' || !idOrJobId.trim()) {
    throw new UserError('job feedback undo needs a <rejectionId|jobId>.');
  }
  const target = idOrJobId.trim();

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readOptionalDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const feedbackDoc = readFeedbackDoc(home);

    const canonicalTarget = findCanonicalJob(jobsMap, target)?.id ?? target;
    const active = effectiveActiveRejections(home, { feedbackDoc, jobsDoc, appsDoc, pendingDoc });

    const matchedEffective = active.find((r) => {
      if (r.id === target) return true;
      const rejJobId = (r.jobId ? findCanonicalJob(jobsMap, r.jobId)?.id : null) ?? r.jobId;
      return rejJobId === canonicalTarget || r.jobId === target;
    });

    if (!matchedEffective) {
      throw new UserError(`No active rejection found matching "${target}".`);
    }

    const matchedCanonicalJobId = (matchedEffective.jobId ? findCanonicalJob(jobsMap, matchedEffective.jobId)?.id : null)
      ?? matchedEffective.jobId;

    let localUndone = 0;
    for (const r of feedbackDoc.rejections) {
      if (!r || r.active !== true) continue;
      const rJobId = (r.jobId ? findCanonicalJob(jobsMap, r.jobId)?.id : null) ?? r.jobId;
      if (r.id === target || rJobId === matchedCanonicalJobId) {
        r.active = false;
        r.undoneAt = now;
        localUndone += 1;
      }
    }

    let inboxIgnored = 0;
    if (matchedEffective.source === 'inbox' && matchedEffective.inboxKey) {
      const revKey = `${matchedEffective.inboxKey}::${matchedEffective.inboxRevision ?? ''}`;
      if (!feedbackDoc.ignoredInboxRevisions[revKey]) {
        feedbackDoc.ignoredInboxRevisions[revKey] = now;
        inboxIgnored += 1;
      }
    }
    inboxIgnored += recordAllRejectedInboxRevisions(home, feedbackDoc, now, matchedCanonicalJobId, jobsMap);

    let jobRestored = false;
    const job = findCanonicalJob(jobsMap, matchedCanonicalJobId);
    if (job && job.status === 'skipped') {
      job.status = 'new';
      delete job.skippedAt;
      delete job.rejection;
      jobRestored = true;
    }

    writeFeedbackDoc(home, feedbackDoc);
    if (jobRestored) writeDocument(home, 'jobs', jobsDoc);

    return {
      undone: true,
      rejectionId: matchedEffective.id,
      jobId: matchedCanonicalJobId,
      localUndone,
      inboxIgnored,
      jobRestored,
      undoneAt: now,
    };
  });
}

export function clearFeedback(home, { now = new Date().toISOString() } = {}) {
  return withLock(home, () => {
    const jobsDoc = readOptionalDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const feedbackDoc = readFeedbackDoc(home);

    let clearedCount = 0;
    for (const r of feedbackDoc.rejections) {
      if (r && r.active === true) {
        r.active = false;
        r.undoneAt = now;
        clearedCount += 1;
      }
    }

    const inboxIgnored = recordAllRejectedInboxRevisions(home, feedbackDoc, now, null, jobsMap);
    feedbackDoc.dismissedSuggestions = {};
    feedbackDoc.clearedAt = now;

    writeFeedbackDoc(home, feedbackDoc);

    return {
      cleared: true,
      clearedCount,
      inboxIgnored,
      clearedAt: now,
    };
  });
}
