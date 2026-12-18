import { localDateOf, systemTimeZone } from './apply-limits.mjs';
import { titleMatches } from './ats.mjs';
import { UNATTENDED_MATCH_PERCENT, currentCvDecision, cvDecisionGate, recheckTailoredCopy, resolveCvDecision, unattendedMatchIssue } from './cv-match.mjs';
import { createDuplicateIndex, duplicateKey, normalizeText } from './dedupe.mjs';
import { jobKey, normalizeTitle } from './jobs.mjs';
import { hasLocalPrefix, normalizeCompanyName } from './settings.mjs';
import { collectAppliedKeys, findCanonicalJob, hashId, identifyJobUrl, jobIdentityKeys, publicRoute, selectFormRoute } from './sources.mjs';
import { closeBrowserApplyWithCleanup, findOpenBrowserApply } from './browser-apply.mjs';
import { UserError, assertNoApplyLock, readDocument, readOptionalDocument, updateDocument, withLock, writeDocument } from './store.mjs';

export const APPLICATION_STATUSES = ['applied', 'interviewing', 'offer', 'rejected', 'withdrawn'];
export const JOB_STATUSES = ['new', 'potential', 'eligible', 'applied', 'skipped', 'closed'];
export const MCP_SOURCES = new Set(['linkedin', 'greenhouse', 'lever', 'ashby', 'itviec', 'topdev']);
export const MCP_WORK_TYPES = new Set(['remote', 'hybrid', 'onsite']);
export const MAX_TITLE = 300;
export const MAX_COMPANY = 200;
export const MAX_LOCATION = 200;
export const MAX_NOTES = 4000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_APPLIED_DATE = '2000-01-01';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mapSourceForMcp(source) {
  return typeof source === 'string' && MCP_SOURCES.has(source) ? source : 'other';
}

function normalizeStatus(status) {
  if (status === undefined || status === null || status === '' || status === 'submitted') return 'applied';
  return status;
}

function parseApplicationStatus(value, label = 'status') {
  if (typeof value !== 'string' || !APPLICATION_STATUSES.includes(value)) {
    throw new UserError(`${label} must be one of: ${APPLICATION_STATUSES.join(', ')}.`);
  }
  return value;
}

function parseStatusFilters(values, allowed, label = 'status') {
  if (!values || values.length === 0) return null;
  const parsed = [];
  for (const raw of values) {
    if (typeof raw !== 'string') throw new UserError(`${label} must be text.`);
    for (const part of raw.split(',')) {
      const value = part.trim();
      if (!value) continue;
      if (!allowed.includes(value)) throw new UserError(`${label} must be one of: ${allowed.join(', ')}.`);
      if (!parsed.includes(value)) parsed.push(value);
    }
  }
  return parsed.length > 0 ? new Set(parsed) : null;
}

function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!/^\d+$/.test(text)) throw new UserError('limit must be a positive whole number.');
  const value = Number.parseInt(text, 10);
  if (value < 1 || value > 500) throw new UserError('limit must be between 1 and 500.');
  return value;
}

function cleanLine(value, label, max, required) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!text) {
    if (required) throw new UserError(`${label} is required.`);
    return null;
  }
  if (text.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return text;
}

function cleanNotes(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new UserError('notes must be text.');
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim();
  if (text.length > MAX_NOTES) throw new UserError(`notes must be at most ${MAX_NOTES} characters.`);
  return text;
}

function cleanOptionalId(value, label, max = 128) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return text;
}

export function parseUuid(value, label = 'remoteId') {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
    throw new UserError(`${label} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

function utcTomorrow(now) {
  const base = new Date(now);
  if (Number.isNaN(base.getTime())) throw new Error(`Invalid timestamp: ${now}`);
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + 1)).toISOString().slice(0, 10);
}

export function parseAppliedDate(value, now = new Date().toISOString(), timeZone = systemTimeZone()) {
  if (value === undefined || value === null || value === '') return localDateOf(now, timeZone);
  if (typeof value !== 'string') throw new UserError('appliedDate must be a YYYY-MM-DD date.');
  const trimmed = value.trim();
  const match = DATE_PATTERN.exec(trimmed);
  if (!match) throw new UserError('appliedDate must use YYYY-MM-DD format.');
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new UserError(`appliedDate "${trimmed}" is not a valid calendar date.`);
  }
  const maxDate = utcTomorrow(now);
  if (trimmed < MIN_APPLIED_DATE || trimmed > maxDate) {
    throw new UserError(`appliedDate must be between ${MIN_APPLIED_DATE} and ${maxDate}.`);
  }
  return trimmed;
}

function savedDecisionChoseProfile(job, profile, options = {}) {
  const decision = currentCvDecision(job, options);
  if (!decision || decision.action !== 'use') return false;
  return typeof profile.cvId === 'string' && profile.cvId !== '' && decision.cvId === profile.cvId;
}

export function jobFitsProfile(job, profile, options = {}) {
  if (!job || !profile) return false;
  if (Array.isArray(job.profileIds) && job.profileIds.includes(profile.id)) return true;
  if (savedDecisionChoseProfile(job, profile, options)) return true;
  const keywords = Array.isArray(profile.search?.keywords) ? profile.search.keywords : [];
  if (typeof job.title !== 'string' || !job.title.trim()) return false;
  return keywords.some((keyword) => titleMatches(job.title, keyword));
}

function readProfilesSafe(home) {
  try {
    const doc = readDocument(home, 'profiles');
    return Array.isArray(doc.profiles) ? doc.profiles : [];
  } catch {
    return [];
  }
}

export function buildMcpPayload(entry, job = null) {
  const title = entry.title ?? job?.title ?? null;
  const company = entry.company ?? job?.company ?? null;
  const url = entry.url ?? job?.url ?? null;
  const source = entry.source ?? job?.source ?? entry.ats ?? 'other';
  const location = entry.location ?? job?.location ?? null;
  const appliedDate = entry.appliedDate ?? (typeof entry.submittedAt === 'string' ? entry.submittedAt.slice(0, 10) : null);
  const payload = {
    jobTitle: title,
    company,
    source: mapSourceForMcp(source),
    appliedDate,
    status: normalizeStatus(entry.status),
    notes: typeof entry.notes === 'string' ? entry.notes : '',
    externalJobKey: entry.jobId,
  };
  if (url) payload.jobUrl = url;
  if (location) payload.location = location;
  const workType = entry.workType ?? job?.workType ?? null;
  if (MCP_WORK_TYPES.has(workType)) payload.workType = workType;
  if (entry.cvId && !hasLocalPrefix(entry.cvId)) {
    payload.cvId = entry.cvId;
  } else if (entry.cvId && typeof entry.cvTitle === 'string' && entry.cvTitle.trim()) {
    // CVBuilderKit does not know the user's own PDF CVs, so the dashboard shows which one was used in the notes.
    const used = `CV used: ${entry.cvTitle.trim()} (the user's own PDF CV, kept on their computer).`;
    if (!payload.notes.includes(used)) payload.notes = payload.notes ? `${payload.notes} ${used}` : used;
  }
  return payload;
}

function summarizeJob(job) {
  const employer = selectFormRoute(job);
  const hasAltEmployer = employer && employer.id !== job.id && ['greenhouse', 'lever', 'ashby'].includes(employer.source);
  const summary = {
    id: job.id,
    source: job.source ?? null,
    title: job.title ?? null,
    company: job.company ?? null,
    location: job.location ?? null,
    url: job.url ?? null,
    ...(hasAltEmployer ? { applyRoute: publicRoute(employer) } : {}),
    status: job.status ?? 'new',
    workType: job.workType ?? null,
    firstSeenAt: job.firstSeenAt ?? null,
    lastSeenAt: job.lastSeenAt ?? null,
    profileIds: Array.isArray(job.profileIds) ? [...job.profileIds] : [],
    score: job.score ?? null,
    bestProfileId: job.bestProfileId ?? null,
    selectedProfileId: job.selectedProfileId ?? null,
  };
  if (job.workTypeConflict === true) summary.workTypeConflict = true;
  return summary;
}

function companyMatches(company, query) {
  if (!company) return false;
  const rawMatch = company.toLowerCase().includes(query.toLowerCase());
  if (rawMatch) return true;
  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) return false;
  return normalizeText(company).includes(normalizedQuery);
}

export function listJobs(home, { statuses = [], company = null, limit = null } = {}) {
  const statusSet = parseStatusFilters(statuses, JOB_STATUSES, 'status');
  const companyQuery = cleanLine(company, 'company', MAX_COMPANY, false);
  const parsedLimit = parseLimit(limit);
  const doc = readDocument(home, 'jobs');
  const jobs = Object.values(doc.jobs ?? {}).filter((job) => {
    if (!job || typeof job !== 'object') return false;
    const status = job.status ?? 'new';
    if (statusSet && !statusSet.has(status)) return false;
    if (companyQuery && !companyMatches(job.company, companyQuery)) return false;
    return true;
  });
  jobs.sort((a, b) => {
    const seenCmp = String(b.lastSeenAt ?? '').localeCompare(String(a.lastSeenAt ?? ''));
    if (seenCmp !== 0) return seenCmp;
    const firstCmp = String(b.firstSeenAt ?? '').localeCompare(String(a.firstSeenAt ?? ''));
    if (firstCmp !== 0) return firstCmp;
    return String(a.id ?? '').localeCompare(String(b.id ?? ''));
  });
  const total = jobs.length;
  const selected = parsedLimit === null ? jobs : jobs.slice(0, parsedLimit);
  return { total, jobs: selected.map(summarizeJob) };
}

function cleanJobIdList(jobIds, label) {
  if (!Array.isArray(jobIds) || jobIds.length === 0) {
    throw new UserError(`${label} needs at least one jobId.`);
  }
  const out = [];
  const seen = new Set();
  for (const raw of jobIds) {
    const id = cleanOptionalId(raw, 'jobId', 100);
    if (!id) throw new UserError('Each jobId must be non-empty text.');
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function selectJobsInDocs(home, { profilesDoc, jobsDoc }, jobIds, profileId, { now = new Date().toISOString(), unattended = false } = {}) {
  const ids = cleanJobIdList(jobIds, 'job select');
  const cleanProfileId = cleanOptionalId(profileId, 'profileId', 100);
  if (!cleanProfileId) throw new UserError('job select needs --profile <id>.');

  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const profile = profiles.find((item) => item && item.id === cleanProfileId);
  if (!profile) {
    throw new UserError(`No search profile with id "${cleanProfileId}"; run profile list to see the ids.`);
  }

  if (!jobsDoc?.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
    throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  }
  const index = createDuplicateIndex(jobsDoc.jobs);
  const resolved = [];
  const seenCanonical = new Set();

  let cvRecomputed = false;
  for (const rawId of ids) {
    const job = jobsDoc.jobs[rawId] ?? index.alternateOf(rawId);
    if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
    if (job.status === 'applied') {
      throw new UserError(`Job "${job.id}" is already marked applied.`);
    }
    if (job.status === 'closed') {
      throw new UserError(`Job "${job.id}" is closed and cannot be selected.`);
    }
    const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
    if (resolvedCv.recomputed && resolvedCv.decision) {
      job.cvDecision = resolvedCv.decision;
      cvRecomputed = true;
    }
    if (recheckTailoredCopy(job, profile, { home, profilesDoc, now })) {
      cvRecomputed = true;
    }
    const current = currentCvDecision(job, { home, profilesDoc });
    if (current) {
      const gate = cvDecisionGate(job, profile, { home, profilesDoc, decision: current });
      if (!gate.ok) {
        if (cvRecomputed) writeDocument(home, 'jobs', jobsDoc);
        throw new UserError(gate.reason);
      }
      if (unattended === true) {
        const autoIssue = unattendedMatchIssue(current, UNATTENDED_MATCH_PERCENT);
        if (autoIssue) {
          if (cvRecomputed) writeDocument(home, 'jobs', jobsDoc);
          throw new UserError(autoIssue);
        }
      }
    } else if (unattended === true) {
      if (cvRecomputed) writeDocument(home, 'jobs', jobsDoc);
      throw new UserError(`Run cv decide ${job.id} again; its saved result is missing or stale.`);
    } else if (!jobFitsProfile(job, profile, { home, profilesDoc })) {
      if (cvRecomputed) writeDocument(home, 'jobs', jobsDoc);
      throw new UserError(`This job is outside the job areas of profile ${profile.name}.`);
    }
    if (!seenCanonical.has(job.id)) {
      seenCanonical.add(job.id);
      resolved.push(job);
    }
  }

  for (const job of resolved) {
    job.status = 'potential';
    job.selectedProfileId = profile.id;
  }

  writeDocument(home, 'jobs', jobsDoc);
  return {
    profileId: profile.id,
    cvId: profile.cvId,
    selected: resolved.map((job) => {
      const current = currentCvDecision(job, { home, profilesDoc });
      const summary = { ...summarizeJob(job), cvCheck: cvDecisionGate(job, profile, { home, profilesDoc, decision: current }) };
      if (current) {
        summary.cvMatch = {
          overlapPercent: current.overlapPercent ?? 0,
          matchedSkills: Array.isArray(current.matchedSkills) ? current.matchedSkills : [],
          missingSkills: Array.isArray(current.missingSkills) ? current.missingSkills : [],
          missingMustHaves: Array.isArray(current.missingMustHaves) ? current.missingMustHaves : [],
          unverifiedRequirements: Array.isArray(current.unverifiedRequirements) ? current.unverifiedRequirements : [],
          genericOnly: Boolean(current.genericOnly),
          needsReview: Boolean(current.needsReview),
          reviewReasons: Array.isArray(current.reviewReasons) ? current.reviewReasons : [],
        };
      }
      return summary;
    }),
  };
}

export function selectJobs(home, jobIds, profileId, { now = new Date().toISOString(), unattended = false } = {}) {
  cleanJobIdList(jobIds, 'job select');
  const cleanProfileId = cleanOptionalId(profileId, 'profileId', 100);
  if (!cleanProfileId) throw new UserError('job select needs --profile <id>.');

  return withLock(home, () => {
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    return selectJobsInDocs(home, { profilesDoc, jobsDoc }, jobIds, cleanProfileId, { now, unattended });
  });
}

export function unselectJobs(home, jobIds) {
  const ids = cleanJobIdList(jobIds, 'job unselect');

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
      throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
    }
    const index = createDuplicateIndex(jobsDoc.jobs);
    const resolved = [];
    const seenCanonical = new Set();

    for (const rawId of ids) {
      const job = jobsDoc.jobs[rawId] ?? index.alternateOf(rawId);
      if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
      if (job.status === 'applied') {
        throw new UserError(`Job "${job.id}" is already marked applied and cannot be unselected.`);
      }
      if (job.status === 'closed') {
        throw new UserError(`Job "${job.id}" is closed and cannot be unselected.`);
      }
      if (!seenCanonical.has(job.id)) {
        seenCanonical.add(job.id);
        resolved.push(job);
      }
    }

    for (const job of resolved) {
      if (job.status === 'potential') job.status = 'new';
      job.selectedProfileId = null;
    }

    writeDocument(home, 'jobs', jobsDoc);
    return {
      unselected: resolved.map(summarizeJob),
    };
  });
}

function adHocJobIdentity({ title, company, location, url, appliedDate }) {
  if (url !== undefined && url !== null && url !== '') {
    const identified = identifyJobUrl(url);
    return {
      jobId: jobKey(identified.source, identified.sourceId),
      source: identified.source,
      sourceId: identified.sourceId,
      url: identified.url,
      board: identified.board,
    };
  }
  const keyBase = duplicateKey({ company, title, location }) ?? JSON.stringify([company.toLowerCase(), title.toLowerCase(), (location ?? '').toLowerCase()]);
  const sourceId = hashId(JSON.stringify([keyBase, appliedDate]));
  return {
    jobId: jobKey('manual', sourceId),
    source: 'manual',
    sourceId,
    url: null,
    board: undefined,
  };
}

function createManualAppliedJob({ jobId, source, sourceId, url, board, title, company, location, now }) {
  const job = {
    id: jobId,
    source,
    sourceId,
    url,
    title,
    normalizedTitle: normalizeTitle(title),
    company,
    normalizedCompany: normalizeCompanyName(company),
    location,
    workType: null,
    postedAt: null,
    firstSeenAt: now,
    lastSeenAt: now,
    profileIds: [],
    alternates: [],
    easyApply: null,
    applyUrl: null,
    status: 'applied',
    closedAt: null,
    closedReason: null,
    score: null,
    bestProfileId: null,
    gaps: [],
    hidden: false,
    origin: 'manual',
  };
  if (board !== undefined) job.board = board;
  return job;
}

export function recordApplication(home, input, { now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The application input must be a JSON object.');
  }
  for (const key of ['mode', 'localDate', 'evidence', 'pdfSha256', 'identityKeys']) {
    if (Object.hasOwn(input, key)) {
      throw new UserError('mode, localDate, evidence, pdfSha256 and identityKeys are set only by cv-apply itself, never by apply record.');
    }
  }
  const rawJobId = cleanOptionalId(input.jobId, 'jobId', 100);
  const inputTitle = cleanLine(input.title, 'title', MAX_TITLE, false);
  const inputCompany = cleanLine(input.company, 'company', MAX_COMPANY, false);
  const inputLocation = cleanLine(input.location, 'location', MAX_LOCATION, false);
  const hasExplicitProfileId = Object.prototype.hasOwnProperty.call(input, 'profileId');
  const explicitProfileId = hasExplicitProfileId ? cleanOptionalId(input.profileId, 'profileId', 100) : undefined;
  const hasExplicitCvId = Object.prototype.hasOwnProperty.call(input, 'cvId');
  const explicitCvId = hasExplicitCvId ? cleanOptionalId(input.cvId, 'cvId', 128) : undefined;
  const appliedDate = parseAppliedDate(input.appliedDate, now, timeZone);
  const status = input.status === undefined || input.status === null ? 'applied' : parseApplicationStatus(input.status);
  const notes = cleanNotes(input.notes);

  let adHocIdentity = null;
  if (!rawJobId) {
    if (!inputTitle) throw new UserError('title is required when jobId is not provided.');
    if (!inputCompany) throw new UserError('company is required when jobId is not provided.');
    adHocIdentity = adHocJobIdentity({ title: inputTitle, company: inputCompany, location: inputLocation, url: input.url, appliedDate });
  }

  const recorded = withLock(home, () => {
    assertNoApplyLock(home, now);
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
      throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
    }
    if (!Array.isArray(appsDoc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }

    const index = createDuplicateIndex(jobsDoc.jobs);
    let canonicalJob = null;
    let resolvedJobId = null;

    if (rawJobId) {
      canonicalJob = jobsDoc.jobs[rawJobId] ?? index.alternateOf(rawJobId);
      if (!canonicalJob) throw new UserError(`Job "${rawJobId}" was not found in jobs.json.`);
      resolvedJobId = canonicalJob.id;
    } else {
      canonicalJob = jobsDoc.jobs[adHocIdentity.jobId] ?? index.alternateOf(adHocIdentity.jobId);
      resolvedJobId = canonicalJob ? canonicalJob.id : adHocIdentity.jobId;
    }

    const candidateKeys = new Set(canonicalJob ? jobIdentityKeys(canonicalJob) : [resolvedJobId]);
    if (rawJobId) candidateKeys.add(rawJobId);
    if (adHocIdentity?.jobId) candidateKeys.add(adHocIdentity.jobId);

    const pendingDoc = readOptionalDocument(home, 'pending');
    const pendingList = Array.isArray(pendingDoc.pending) ? pendingDoc.pending : [];
    const pendingMatch = pendingList.find((item) => {
      if (!item || typeof item !== 'object') return false;
      const itemKeys = collectAppliedKeys(jobsDoc.jobs, [item]);
      return [...candidateKeys].some((key) => itemKeys.has(key));
    });
    if (pendingMatch) {
      const pendingId = pendingMatch.jobId ?? resolvedJobId;
      throw new UserError(`cv-apply has a pending submit for ${pendingId}; ask the user whether it was sent, then run apply pending confirm ${pendingId} or apply pending remove ${pendingId}.`);
    }

    const existing = appsDoc.applications.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const entryKeys = collectAppliedKeys(jobsDoc.jobs, [entry]);
      return [...candidateKeys].some((key) => entryKeys.has(key));
    }) ?? null;

    if (existing) {
      const matchedJob = canonicalJob ?? (existing.jobId ? findCanonicalJob(jobsDoc.jobs, existing.jobId) : null);
      let jobsDirty = false;
      if (matchedJob && (matchedJob.status !== 'applied' || matchedJob.closedAt !== null || matchedJob.closedReason !== null)) {
        matchedJob.status = 'applied';
        matchedJob.closedAt = null;
        matchedJob.closedReason = null;
        jobsDirty = true;
      }
      if (jobsDirty) writeDocument(home, 'jobs', jobsDoc);
      return {
        outcome: 'already-recorded',
        alreadyRecorded: true,
        jobId: existing.jobId ?? resolvedJobId,
        outOfArea: Boolean(existing.outOfArea),
        warning: typeof existing.warning === 'string' ? existing.warning : null,
        application: { ...existing },
        mcpPayload: buildMcpPayload(existing, matchedJob),
      };
    }

    const openHandoff = canonicalJob
      ? findOpenBrowserApply(home, canonicalJob.id, { jobs: jobsDoc.jobs, pendingDoc })?.handoff ?? null
      : null;

    const title = canonicalJob ? (canonicalJob.title ?? inputTitle) : inputTitle;
    const company = canonicalJob ? (canonicalJob.company ?? inputCompany) : inputCompany;
    if (!title) throw new UserError(`Job "${resolvedJobId}" has no title; pass title in the input.`);
    if (!company) throw new UserError(`Job "${resolvedJobId}" has no company; pass company in the input.`);
    const url = openHandoff?.url ?? (canonicalJob ? (canonicalJob.url ?? null) : adHocIdentity.url);
    const source = openHandoff?.source ?? (canonicalJob ? (canonicalJob.source ?? 'manual') : adHocIdentity.source);
    const location = canonicalJob ? (canonicalJob.location ?? inputLocation) : inputLocation;

    const profiles = readProfilesSafe(home);
    const findById = (id) => (id ? profiles.find((item) => item && item.id === id) ?? null : null);
    const findByCv = (id) => (id ? profiles.find((item) => item && item.cvId === id) ?? null : null);

    let profileId = null;
    let cvId = null;
    let areaProfile = null;

    if (hasExplicitProfileId) {
      profileId = explicitProfileId;
      const profileById = findById(profileId);
      if (hasExplicitCvId) {
        cvId = explicitCvId;
        if (cvId) {
          areaProfile = findByCv(cvId) ?? (profileById && profileById.cvId === cvId ? profileById : null);
        }
      } else {
        cvId = profileById && typeof profileById.cvId === 'string' && profileById.cvId.trim() ? profileById.cvId.trim() : null;
        areaProfile = profileById;
      }
    } else if (hasExplicitCvId) {
      cvId = explicitCvId;
      const profileByCv = findByCv(cvId);
      profileId = profileByCv ? profileByCv.id : null;
      areaProfile = profileByCv;
    } else if (openHandoff && (openHandoff.profileId || openHandoff.cvId)) {
      profileId = typeof openHandoff.profileId === 'string' && openHandoff.profileId.trim() ? openHandoff.profileId.trim() : null;
      cvId = typeof openHandoff.cvId === 'string' && openHandoff.cvId.trim() ? openHandoff.cvId.trim() : null;
      areaProfile = findById(profileId) ?? findByCv(cvId);
    } else {
      profileId = canonicalJob && typeof canonicalJob.selectedProfileId === 'string' && canonicalJob.selectedProfileId.trim()
        ? canonicalJob.selectedProfileId.trim()
        : null;
      const profileById = findById(profileId);
      cvId = profileById && typeof profileById.cvId === 'string' && profileById.cvId.trim() ? profileById.cvId.trim() : null;
      areaProfile = profileById;
    }

    if (canonicalJob) {
      canonicalJob.status = 'applied';
      canonicalJob.closedAt = null;
      canonicalJob.closedReason = null;
    } else {
      canonicalJob = createManualAppliedJob({
        jobId: resolvedJobId,
        source: adHocIdentity.source,
        sourceId: adHocIdentity.sourceId,
        url: adHocIdentity.url,
        board: adHocIdentity.board,
        title,
        company,
        location,
        now,
      });
      jobsDoc.jobs[resolvedJobId] = canonicalJob;
    }

    const outOfArea = areaProfile !== null && !jobFitsProfile(canonicalJob, areaProfile, { home, profilesDoc: { profiles } });
    const warning = outOfArea ? `This job is outside ${areaProfile.cvTitle}'s areas.` : null;

    const entry = {
      jobId: resolvedJobId,
      ...(openHandoff?.routeJobId && openHandoff.routeJobId !== resolvedJobId ? { routeJobId: openHandoff.routeJobId } : {}),
      profileId,
      cvId,
      title,
      company,
      url,
      source,
      location,
      workType: MCP_WORK_TYPES.has(canonicalJob.workType) ? canonicalJob.workType : null,
      cvTitle: areaProfile && typeof areaProfile.cvTitle === 'string' ? areaProfile.cvTitle : null,
      appliedDate,
      localDate: localDateOf(now, timeZone),
      submittedAt: now,
      mode: 'manual',
      ats: mapSourceForMcp(source),
      status,
      notes,
      remoteId: null,
      syncedAt: null,
      statusUpdatedAt: now,
      updatedAt: now,
    };
    if (outOfArea) {
      entry.outOfArea = true;
      entry.warning = warning;
    }
    appsDoc.applications.push(entry);

    writeDocument(home, 'applications', appsDoc);
    writeDocument(home, 'jobs', jobsDoc);

    return {
      outcome: 'recorded',
      alreadyRecorded: false,
      jobId: resolvedJobId,
      outOfArea,
      warning,
      application: { ...entry },
      mcpPayload: buildMcpPayload(entry, canonicalJob),
    };
  });
  const cleanupWarnings = new Set();
  for (const id of new Set([rawJobId, recorded.jobId].filter(Boolean))) {
    const res = closeBrowserApplyWithCleanup(home, id);
    if (res.cleanupWarning) cleanupWarnings.add(res.cleanupWarning);
  }
  if (cleanupWarnings.size > 0) {
    recorded.cleanupWarning = [...cleanupWarnings].join(' ');
  }
  return recorded;
}

export function addSubmittedApplication(jobsDoc, appsDoc, pending, { notes, now }) {
  const job = findCanonicalJob(jobsDoc.jobs ?? {}, pending.jobId);
  if (job) {
    job.status = 'applied';
    job.closedAt = null;
    job.closedReason = null;
  }
  const entry = {
    jobId: pending.jobId,
    ...(pending.routeJobId ? { routeJobId: pending.routeJobId } : {}),
    profileId: pending.profileId ?? null,
    cvId: pending.cvId ?? null,
    title: pending.title,
    company: pending.company,
    url: pending.url ?? null,
    source: pending.source,
    location: pending.location ?? null,
    workType: MCP_WORK_TYPES.has(pending.workType) ? pending.workType : null,
    cvTitle: typeof pending.cvTitle === 'string' ? pending.cvTitle : null,
    appliedDate: pending.localDate,
    localDate: pending.localDate,
    submittedAt: pending.submittedAt,
    mode: pending.mode,
    ats: mapSourceForMcp(pending.source),
    pdfSha256: pending.pdfSha256 ?? null,
    identityKeys: Array.isArray(pending.identityKeys) ? [...pending.identityKeys] : [pending.jobId],
    evidence: pending.evidence ?? null,
    status: 'applied',
    notes,
    remoteId: null,
    syncedAt: null,
    statusUpdatedAt: now,
    updatedAt: now,
  };
  appsDoc.applications.push(entry);
  return { entry, mcpPayload: buildMcpPayload(entry, job) };
}

export function markApplicationSynced(home, jobId, remoteId, { now = new Date().toISOString() } = {}) {
  const cleanJobId = cleanOptionalId(jobId, 'jobId', 100);
  if (!cleanJobId) throw new UserError('jobId is required.');
  const normalizedRemoteId = parseUuid(remoteId, 'remoteId');
  return updateDocument(home, 'applications', (doc) => {
    if (!Array.isArray(doc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const entry = doc.applications.find((item) => item && item.jobId === cleanJobId);
    if (!entry) throw new UserError(`Application for "${cleanJobId}" was not found.`);
    const conflict = doc.applications.find(
      (item) => item && item.jobId !== cleanJobId && typeof item.remoteId === 'string' && item.remoteId.toLowerCase() === normalizedRemoteId,
    );
    if (conflict) {
      throw new UserError(`remoteId "${normalizedRemoteId}" is already linked to "${conflict.jobId}".`);
    }
    if (typeof entry.remoteId === 'string' && entry.remoteId.trim()) {
      if (entry.remoteId.toLowerCase() !== normalizedRemoteId) {
        throw new UserError(`Application "${cleanJobId}" is already synced with remoteId "${entry.remoteId}".`);
      }
      entry.remoteId = normalizedRemoteId;
      if (!entry.syncedAt) entry.syncedAt = now;
      return { ...entry };
    }
    entry.remoteId = normalizedRemoteId;
    entry.syncedAt = now;
    entry.updatedAt = now;
    return { ...entry };
  });
}

export function updateApplication(home, input, { now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The application update must be a JSON object.');
  }
  const jobId = cleanOptionalId(input.jobId, 'jobId', 100);
  const hasRemoteId = input.remoteId !== undefined && input.remoteId !== null && input.remoteId !== '';
  const remoteId = hasRemoteId ? parseUuid(input.remoteId, 'remoteId') : null;
  if (!jobId && !remoteId) throw new UserError('Provide jobId or remoteId.');

  const hasStatus = Object.prototype.hasOwnProperty.call(input, 'status') && input.status !== undefined;
  const hasNotes = Object.prototype.hasOwnProperty.call(input, 'notes') && input.notes !== undefined;
  const hasCvId = Object.prototype.hasOwnProperty.call(input, 'cvId') && input.cvId !== undefined;
  const hasAppliedDate = Object.prototype.hasOwnProperty.call(input, 'appliedDate') && input.appliedDate !== undefined;
  if (!hasStatus && !hasNotes && !hasCvId && !hasAppliedDate) {
    throw new UserError('Provide at least one field to update (status, notes, cvId, or appliedDate).');
  }

  const nextStatus = hasStatus ? parseApplicationStatus(input.status) : null;
  const nextNotes = hasNotes ? cleanNotes(input.notes) : null;
  const nextCvId = hasCvId ? cleanOptionalId(input.cvId, 'cvId', 128) : undefined;
  const nextAppliedDate = hasAppliedDate ? parseAppliedDate(input.appliedDate, now) : null;

  return updateDocument(home, 'applications', (doc) => {
    if (!Array.isArray(doc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const byJobId = jobId ? doc.applications.find((item) => item && item.jobId === jobId) ?? null : null;
    const byRemoteId = remoteId
      ? doc.applications.find((item) => item && typeof item.remoteId === 'string' && item.remoteId.toLowerCase() === remoteId) ?? null
      : null;

    if (jobId && remoteId) {
      if (!byJobId && !byRemoteId) throw new UserError(`Application for "${jobId}" / "${remoteId}" was not found.`);
      if (!byJobId || !byRemoteId || byJobId !== byRemoteId) {
        throw new UserError(`jobId "${jobId}" and remoteId "${remoteId}" do not refer to the same application.`);
      }
    }

    const entry = byJobId ?? byRemoteId;
    if (!entry) throw new UserError(`Application for "${jobId ?? remoteId}" was not found.`);

    if (hasStatus) {
      if (normalizeStatus(entry.status) !== nextStatus) entry.statusUpdatedAt = now;
      entry.status = nextStatus;
    }
    if (hasNotes) entry.notes = nextNotes;
    if (hasCvId) entry.cvId = nextCvId;
    if (hasAppliedDate) entry.appliedDate = nextAppliedDate;
    entry.updatedAt = now;

    return { ...entry };
  });
}

function projectApplication(entry, job) {
  const status = normalizeStatus(entry.status);
  const appliedDate = entry.appliedDate ?? (typeof entry.submittedAt === 'string' ? entry.submittedAt.slice(0, 10) : null);
  const source = entry.source ?? job?.source ?? entry.ats ?? 'other';
  return {
    jobId: entry.jobId,
    profileId: entry.profileId ?? null,
    cvId: entry.cvId ?? null,
    title: entry.title ?? job?.title ?? null,
    company: entry.company ?? job?.company ?? null,
    url: entry.url ?? job?.url ?? null,
    source,
    location: entry.location ?? job?.location ?? null,
    appliedDate,
    localDate: entry.localDate ?? null,
    submittedAt: entry.submittedAt ?? null,
    mode: entry.mode ?? 'manual',
    evidence: entry.evidence ?? null,
    status,
    notes: typeof entry.notes === 'string' ? entry.notes : '',
    remoteId: entry.remoteId ?? null,
    syncedAt: entry.syncedAt ?? null,
    statusUpdatedAt: entry.statusUpdatedAt ?? entry.submittedAt ?? null,
    updatedAt: entry.updatedAt ?? entry.submittedAt ?? null,
  };
}

export function listApplications(home, { statuses = [], unsynced = false } = {}) {
  const statusSet = parseStatusFilters(statuses, APPLICATION_STATUSES, 'status');
  const appsDoc = readDocument(home, 'applications');
  if (!Array.isArray(appsDoc.applications)) {
    throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
  }
  let jobsMap = {};
  try {
    const jobsDoc = readDocument(home, 'jobs');
    if (jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs)) jobsMap = jobsDoc.jobs;
  } catch {
    jobsMap = {};
  }

  const projected = appsDoc.applications
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => projectApplication(entry, jobsMap[entry.jobId] ?? null))
    .filter((entry) => {
      if (statusSet && !statusSet.has(entry.status)) return false;
      if (unsynced && entry.remoteId && entry.syncedAt) return false;
      return true;
    });

  projected.sort((a, b) => {
    const dateCmp = String(b.appliedDate ?? '').localeCompare(String(a.appliedDate ?? ''));
    if (dateCmp !== 0) return dateCmp;
    const subCmp = String(b.submittedAt ?? '').localeCompare(String(a.submittedAt ?? ''));
    if (subCmp !== 0) return subCmp;
    return String(a.jobId ?? '').localeCompare(String(b.jobId ?? ''));
  });

  return { total: projected.length, applications: projected };
}
