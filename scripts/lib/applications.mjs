import { evaluateUnattendedCvAndRuleGates } from './apply.mjs';
import { localDateOf, systemTimeZone } from './apply-limits.mjs';
import { titleMatches } from './ats.mjs';
import { buildManualCvChoice, currentCvDecision, cvDecisionGate, recheckTailoredCopy, resolveCvDecision } from './cv-match.mjs';
import { sanitizeOutboundUrl, scrubSecretsFromText } from './data-privacy.mjs';
import { createDuplicateIndex, duplicateKey, normalizeText } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { evaluateFirmLimits, hasSearchRules, jobRuleIssue, searchRuleIssue } from './firm-limits.mjs';
import { hasPriorityRules } from './job-rules.mjs';
import { appendJobHistory, invalidateWorkTypeState, jobKey, normalizeTitle, normalizeWorkType } from './jobs.mjs';
import { applicantOf, hasLocalPrefix, normalizeCompanyName } from './settings.mjs';
import { collectAppliedKeys, detectManualSite, findCanonicalJob, hashId, identifyJobUrl, jobIdentityKeys, jobSiteOf, publicRoute, selectFormRoute } from './sources.mjs';
import {
  assertNoOpenBrowserApply,
  closeBrowserApplyWithCleanup,
  findOpenBrowserApply,
  isApplicationSynced,
  normalizeAccountEmail,
  parseLiveAccount,
  readAppsSync,
  readEntryOwner,
} from './browser-apply.mjs';
import { readApprovedInboxEntry, readStandingInboxApproval } from './inbox.mjs';
import { validateGapApproval } from './gap-approval.mjs';
import { jobCopyOf, jobCopyState } from './job-copy.mjs';
import { computeTopSuggestion, evaluateJobFeedback, loadEffectiveFeedback } from './rejection-learning.mjs';
import { allocateByPriority, countPriorityUsedToday, readPriorities } from './priorities.mjs';
import { UserError, assertNoApplyLock, readDocument, readOptionalDocument, updateDocument, withLock, writeDocument } from './store.mjs';
import { safeJobId, safeJobUrl } from './safe-report.mjs';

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
  const text = scrubSecretsFromText(
    value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim(),
  ).trim();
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
  const jobId = safeJobId(entry?.jobId);
  if (!jobId) {
    throw new UserError('Application has no valid canonical jobId.');
  }
  const title = entry.title ?? job?.title ?? null;
  const company = entry.company ?? job?.company ?? null;
  const rawUrl = entry.url ?? job?.url ?? null;
  const safeUrl = rawUrl ? safeJobUrl(rawUrl, { allowManual: true }) : null;
  const url = safeUrl ? sanitizeOutboundUrl(safeUrl) : null;
  const source = entry.source ?? job?.source ?? entry.ats ?? 'other';
  const location = entry.location ?? job?.location ?? null;
  const appliedDate = entry.appliedDate ?? (typeof entry.submittedAt === 'string' ? entry.submittedAt.slice(0, 10) : null);
  const payload = {
    jobTitle: title,
    company,
    source: mapSourceForMcp(source),
    appliedDate,
    status: normalizeStatus(entry.status),
    notes: typeof entry.notes === 'string' ? scrubSecretsFromText(entry.notes) : '',
    externalJobKey: jobId,
  };
  if (url !== null) payload.jobUrl = url;
  if (location) payload.location = location;
  const workType = entry.workType ?? job?.workType ?? null;
  if (MCP_WORK_TYPES.has(workType)) payload.workType = workType;
  const appendNote = (note) => {
    if (note && !payload.notes.includes(note)) payload.notes = payload.notes ? `${payload.notes} ${note}` : note;
  };
  if (entry.cvAttached === false) {
    if (!/\bno cv attached\b/i.test(payload.notes)) {
      appendNote('No CV attached (LinkedIn profile and contact details only).');
    }
  } else if (entry.cvId && !hasLocalPrefix(entry.cvId)) {
    payload.cvId = entry.cvId;
    if (typeof entry.cvTitle === 'string' && entry.cvTitle.trim() && typeof entry.basedOnCvTitle === 'string' && entry.basedOnCvTitle.trim()) {
      appendNote(`CV used: ${entry.cvTitle.trim()}, made for this job from ${entry.basedOnCvTitle.trim()}.`);
    }
  } else if (entry.cvId && typeof entry.cvTitle === 'string' && entry.cvTitle.trim()) {
    // CVBuilderKit does not know the user's own PDF CVs, so the dashboard shows which one was used in the notes.
    appendNote(`CV used: ${entry.cvTitle.trim()} (the user's own PDF CV, kept on their computer).`);
  }
  return payload;
}

function summarizeJob(job, options = null) {
  const employer = selectFormRoute(job);
  const hasAltEmployer = employer && employer.id !== job.id && ['greenhouse', 'lever', 'ashby'].includes(employer.source);
  const siteInfo = jobSiteOf(job);
  const summary = {
    id: job.id,
    source: job.source ?? null,
    site: siteInfo.site,
    siteLabel: siteInfo.siteLabel,
    title: job.title ?? null,
    company: job.company ?? null,
    location: job.location ?? null,
    ...(typeof job.salary === 'string' && job.salary ? { salary: job.salary } : {}),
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
  if (job.status === 'closed') {
    if (job.closedAt !== undefined) summary.closedAt = job.closedAt ?? null;
    if (job.closedReason !== undefined) summary.closedReason = job.closedReason ?? null;
  }
  if (options && typeof options === 'object') {
    const freshDecision = currentCvDecision(job, options);
    if (freshDecision?.fitSummary) summary.fitSummary = freshDecision.fitSummary;
    if (freshDecision?.choiceReason) summary.choiceReason = freshDecision.choiceReason;
  }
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

export function listJobs(home, { statuses = [], company = null, limit = null, ranked = false, now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const priorities = readPriorities(home);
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
  const { feedbackDoc, rejections } = loadEffectiveFeedback(home, { jobsDoc: doc });
  const feedbackByJobId = new Map();
  const feedbackFor = (job) => {
    if (rejections.length === 0) return { learnedPenalty: 0, learnedNote: null };
    const status = job.status ?? 'new';
    if (status !== 'new' && status !== 'potential') return { learnedPenalty: 0, learnedNote: null };
    if (!feedbackByJobId.has(job.id)) {
      feedbackByJobId.set(job.id, evaluateJobFeedback(home, job, { rejections }));
    }
    return feedbackByJobId.get(job.id);
  };
  const baseCompare = (a, b) => {
    const seenCmp = String(b.lastSeenAt ?? '').localeCompare(String(a.lastSeenAt ?? ''));
    if (seenCmp !== 0) return seenCmp;
    const firstCmp = String(b.firstSeenAt ?? '').localeCompare(String(a.firstSeenAt ?? ''));
    if (firstCmp !== 0) return firstCmp;
    return String(a.id ?? '').localeCompare(String(b.id ?? ''));
  };
  let orderedJobs = jobs;
  if (ranked === true) {
    jobs.sort((a, b) => {
      const penCmp = feedbackFor(a).learnedPenalty - feedbackFor(b).learnedPenalty;
      if (penCmp !== 0) return penCmp;
      return baseCompare(a, b);
    });
    if (priorities && Array.isArray(priorities.categories) && priorities.categories.length > 0) {
      const usedCounts = countPriorityUsedToday({
        priorities,
        applicationsDoc: readOptionalDocument(home, 'applications'),
        pendingDoc: readOptionalDocument(home, 'pending'),
        jobsDoc: doc,
        now,
        timeZone,
      });
      orderedJobs = allocateByPriority(jobs, {
        priorities,
        usedCounts,
        getJob: (job) => job,
        getSite: (job) => selectFormRoute(job)?.source ?? job.source ?? null,
      }).ordered;
    }
  } else {
    jobs.sort(baseCompare);
  }
  const total = orderedJobs.length;
  const selected = parsedLimit === null ? orderedJobs : orderedJobs.slice(0, parsedLimit);
  const profilesDoc = readOptionalDocument(home, 'profiles') ?? { profiles: [] };
  const profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
  const rulesActive = profiles.some(hasSearchRules) || hasPriorityRules(priorities);
  const summarized = selected.map((job) => {
    const summary = summarizeJob(job, { home, profilesDoc });
    const fb = feedbackFor(job);
    if (fb.learnedPenalty > 0) {
      summary.learnedPenalty = fb.learnedPenalty;
      summary.learnedNote = fb.learnedNote;
    }
    const status = job.status ?? 'new';
    if (rulesActive && (status === 'new' || status === 'potential')) {
      const description = home ? readDescriptionText(home, job) : null;
      const skipReason = jobRuleIssue(job, profiles, { description, priorities, site: selectFormRoute(job)?.source ?? job.source ?? null });
      if (skipReason !== null) summary.skipReason = skipReason;
    }
    return summary;
  });
  if (ranked === true) {
    const config = readOptionalDocument(home, 'config');
    const suggestion = computeTopSuggestion({
      rejections,
      config,
      profilesDoc,
      dismissedSuggestions: feedbackDoc.dismissedSuggestions,
    });
    return { total, jobs: summarized, ...(suggestion ? { suggestion } : {}) };
  }
  return { total, jobs: summarized };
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

export function selectJobsInDocs(home, { profilesDoc, jobsDoc }, jobIds, profileId, { now = new Date().toISOString(), unattended = false, enforceRules = true, dryRun = false, priorities = undefined, allowGapApproval = false } = {}) {
  if (allowGapApproval === true && unattended === true) {
    throw new UserError('One-job gap approvals are allowed only on watched runs, never in unattended or autopilot mode.');
  }
  const ids = cleanJobIdList(jobIds, 'job select');
  const cleanProfileId = cleanOptionalId(profileId, 'profileId', 100);
  if (!cleanProfileId) throw new UserError('job select needs --profile <id>.');
  const resolvedPriorities = priorities !== undefined ? priorities : (home ? readPriorities(home) : null);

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
  const manualDecisions = new Map();
  const gapApprovals = new Map();
  for (const rawId of ids) {
    const job = jobsDoc.jobs[rawId] ?? index.alternateOf(rawId);
    if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
    if (job.status === 'applied') {
      throw new UserError(`Job "${job.id}" is already marked applied.`);
    }
    if (job.status === 'closed') {
      throw new UserError(`Job "${job.id}" is closed and cannot be selected.`);
    }
    if (unattended === true && job.status === 'skipped') {
      throw new UserError(`Job "${job.id}" was skipped with job reject, so cv-apply never shortlists it on its own.`);
    }
    if (enforceRules === true && unattended !== true) {
      const description = home ? readDescriptionText(home, job) : null;
      const site = selectFormRoute(job)?.source ?? job.source ?? null;
      const ruleIssue = searchRuleIssue(job, profile, { description, priorities: resolvedPriorities, site });
      if (ruleIssue) {
        if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
        throw new UserError(`${ruleIssue} You can change the profile's rules, or apply by hand with apply handoff ${job.id} --profile ${profile.id} --allow-firm-limits.`);
      }
    }
    const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
    if (resolvedCv.recomputed && resolvedCv.decision) {
      job.cvDecision = resolvedCv.decision;
      cvRecomputed = true;
    }
    const beforeTailored = currentCvDecision(job, { home, profilesDoc });
    if (beforeTailored && beforeTailored.action === 'use' && beforeTailored.cvId !== profile.cvId) {
      if (unattended !== true) {
        const adopted = buildManualCvChoice(job, profile, { home, profilesDoc, decision: beforeTailored, now });
        if (adopted !== null) {
          const adoptedGate = cvDecisionGate(job, profile, { home, profilesDoc, decision: adopted });
          if (!adoptedGate.ok) {
            if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
            throw new UserError(adoptedGate.reason);
          }
          manualDecisions.set(job.id, adopted);
        }
      }
    } else if (recheckTailoredCopy(job, profile, { home, profilesDoc, now })) {
      cvRecomputed = true;
    }
    const current = manualDecisions.get(job.id) ?? currentCvDecision(job, { home, profilesDoc });
    let activeGapApproval = null;
    if (unattended !== true && job.gapApproval) {
      const config = home ? readOptionalDocument(home, 'config') : null;
      const description = home ? readDescriptionText(home, job) : null;
      const site = selectFormRoute(job)?.source ?? job.source ?? null;
      const firmLimits = evaluateFirmLimits({
        job,
        profile,
        description,
        priorities: resolvedPriorities,
        applicantLocation: applicantOf(config)?.location ?? null,
        now,
        site,
      });
      const gapResult = validateGapApproval({
        home,
        job,
        profile,
        decision: current,
        firmLimits,
        description,
      });
      if (gapResult.active && !gapResult.valid) {
        if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
        throw new UserError(gapResult.reason);
      }
      if (gapResult.valid) {
        activeGapApproval = gapResult.approval;
        gapApprovals.set(job.id, activeGapApproval);
      }
    }
    if (current) {
      const gate = cvDecisionGate(job, profile, { home, profilesDoc, decision: current, gapApproval: activeGapApproval });
      if (!gate.ok) {
        if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
        throw new UserError(gate.reason);
      }
      if (unattended === true) {
        const config = home ? readOptionalDocument(home, 'config') : null;
        const appsDoc = home ? readOptionalDocument(home, 'applications') : null;
        const pendingDoc = home ? readOptionalDocument(home, 'pending') : null;
        const description = home ? readDescriptionText(home, job) : null;
        const applicantLocation = applicantOf(config)?.location ?? null;
        const site = selectFormRoute(job)?.source ?? job.source ?? null;
        const firmLimits = evaluateFirmLimits({
          job,
          profile,
          description,
          priorities: resolvedPriorities,
          applicantLocation,
          now,
          site,
        });
        if (firmLimits.hasFailure) {
          if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
          const reasons = firmLimits.failures.map((item) => item.reason).filter(Boolean).join(' ');
          throw new UserError(reasons || `Job "${job.id}" does not pass firm limits for unattended selection.`);
        }
        const cvAndRules = evaluateUnattendedCvAndRuleGates({
          home,
          config,
          jobsDoc,
          appsDoc,
          pendingDoc,
          job,
          profile,
          cvDecision: current,
          firmLimits,
          description,
          now,
        });
        if (cvAndRules.cvAutoIssue || cvAndRules.unknownRulesIssue) {
          if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
          const reasons = [cvAndRules.cvAutoIssue, cvAndRules.unknownRulesIssue].filter(Boolean).join(' ');
          throw new UserError(reasons);
        }
      }
    } else if (unattended === true) {
      if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
      throw new UserError(`Run cv decide ${job.id} again; its saved result is missing or stale.`);
    } else if (!jobFitsProfile(job, profile, { home, profilesDoc })) {
      if (cvRecomputed && !dryRun) writeDocument(home, 'jobs', jobsDoc);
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
    job.selectedBy = unattended === true ? 'autopilot' : 'manual';
    if (manualDecisions.has(job.id)) {
      job.cvDecision = { ...manualDecisions.get(job.id), selectedProfileId: profile.id };
    }
  }

  if (!dryRun) writeDocument(home, 'jobs', jobsDoc);
  return {
    profileId: profile.id,
    cvId: profile.cvId,
    selected: resolved.map((job) => {
      const current = currentCvDecision(job, { home, profilesDoc });
      const approved = gapApprovals.get(job.id) ?? null;
      const summary = {
        ...summarizeJob(job),
        cvCheck: cvDecisionGate(job, profile, { home, profilesDoc, decision: current, gapApproval: approved }),
        ...(approved ? {
          gapApproval: {
            approvedAt: approved.approvedAt,
            acceptedSkills: approved.acceptedSkills,
            acceptedRules: approved.acceptedRules,
          },
        } : {}),
      };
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
          ...(current.choiceReason ? { choiceReason: current.choiceReason } : {}),
          fitSummary: current.fitSummary ?? null,
        };
      }
      return summary;
    }),
  };
}

export function selectJobs(home, jobIds, profileId, { now = new Date().toISOString(), unattended = false, allowGapApproval = false } = {}) {
  if (allowGapApproval === true && unattended === true) {
    throw new UserError('One-job gap approvals are allowed only on watched runs, never in unattended or autopilot mode.');
  }
  cleanJobIdList(jobIds, 'job select');
  const cleanProfileId = cleanOptionalId(profileId, 'profileId', 100);
  if (!cleanProfileId) throw new UserError('job select needs --profile <id>.');

  return withLock(home, () => {
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    return selectJobsInDocs(home, { profilesDoc, jobsDoc }, jobIds, cleanProfileId, { now, unattended, allowGapApproval });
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
      delete job.selectedBy;
    }

    writeDocument(home, 'jobs', jobsDoc);
    return {
      unselected: resolved.map((job) => summarizeJob(job)),
    };
  });
}

export function setJobWorkType(home, jobId, rawWorkType, { confirmed = false, overridePage = false, now = new Date().toISOString() } = {}) {
  const cleanId = cleanOptionalId(jobId, 'jobId', 100);
  if (!cleanId) throw new UserError('jobId is required.');
  const workType = normalizeWorkType(rawWorkType);
  if (!workType) throw new UserError('workType must be one of: onsite, hybrid, remote.');
  if (confirmed !== true) {
    throw new UserError(`Confirm the work type with the user after checking the job page, then run job work-type ${cleanId} ${workType} --confirmed.`);
  }

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
      throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
    }
    const appsDoc = readOptionalDocument(home, 'applications');
    const appliedSet = collectAppliedKeys(jobsDoc.jobs, Array.isArray(appsDoc?.applications) ? appsDoc.applications : []);
    const index = createDuplicateIndex(jobsDoc.jobs, { appliedIds: [...appliedSet] });
    const job = jobsDoc.jobs[cleanId] ?? index.alternateOf(cleanId);
    if (!job) throw new UserError(`Job "${cleanId}" was not found in jobs.json.`);
    if (job.status === 'applied' || appliedSet.has(job.id)) {
      throw new UserError(`Job "${job.id}" is already marked applied and its work type cannot be changed.`);
    }
    if (job.status === 'closed') {
      throw new UserError(`Job "${job.id}" is closed and its work type cannot be changed.`);
    }
    if (job.status === 'skipped') {
      throw new UserError(`Job "${job.id}" is skipped and its work type cannot be changed.`);
    }

    const pageWorkType = normalizeWorkType(job.workTypePageValue) ?? (job.workTypeOrigin === 'page' ? normalizeWorkType(job.workType) : null);
    if (pageWorkType !== null && pageWorkType !== workType && overridePage !== true) {
      throw new UserError(`Job "${job.id}" has a job page stating work type "${pageWorkType}", which differs from "${workType}". Check the job page again; pass --override-page only if you knowingly want to override the page's stated work type.`);
    }

    const prevWorkType = normalizeWorkType(job.workType);
    const prevConflict = job.workTypeConflict === true;
    const wasPotential = job.status === 'potential';

    job.workType = workType;
    delete job.workTypeConflict;
    job.workTypeOrigin = 'user';
    job.workTypeConfirmedBy = 'user';
    job.workTypeConfirmedAt = now;
    job.workTypeConfirmedValue = workType;
    job.workTypeObservedAt = now;

    const overridesPage = Boolean(pageWorkType !== null && pageWorkType !== workType && overridePage === true);
    if (overridesPage) {
      job.workTypeOverridesPage = true;
      if (!job.workTypePageValue) job.workTypePageValue = pageWorkType;
    } else {
      delete job.workTypeOverridesPage;
    }

    if (prevWorkType !== workType || prevConflict) {
      invalidateWorkTypeState(job);
      if (wasPotential && job.status !== 'potential') delete job.selectedBy;
    }

    appendJobHistory(job, {
      at: now,
      event: 'work-type-confirmed',
      workType,
      by: 'user',
      ...(overridesPage ? { overridesPage: true, pageWorkType } : {}),
    });

    writeDocument(home, 'jobs', jobsDoc);
    const unselected = wasPotential && job.status !== 'potential';
    return {
      id: job.id,
      workType,
      previousWorkType: prevWorkType,
      workTypeOrigin: 'user',
      workTypeConfirmedBy: 'user',
      workTypeConfirmedAt: now,
      pageWorkType,
      overridesPage,
      unselected,
      warning: overridesPage ? `Hand-confirmed work type "${workType}" overrides the job page's stated "${pageWorkType}".` : null,
      next: unselected
        ? `Work type changed, so ${job.id} was removed from the shortlist. Run cv decide ${job.id} and job select ${job.id} --profile <id> if you want to shortlist it again.`
        : `Run cv decide ${job.id}, job select ${job.id} --profile <id> (if not yet shortlisted), or apply handoff ${job.id}.`,
    };
  });
}

export function markJobClosed(home, jobId, { reason = null, closedReason = 'no-longer-accepting-applications', source = null, now = new Date().toISOString() } = {}) {
  const cleanId = cleanOptionalId(jobId, 'jobId', 100);
  if (!cleanId) return { closed: false, jobId, reason: 'invalid-id' };

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    if (!jobsDoc.jobs || typeof jobsDoc.jobs !== 'object' || Array.isArray(jobsDoc.jobs)) {
      throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
    }
    const appsDoc = readOptionalDocument(home, 'applications');
    const appliedSet = collectAppliedKeys(jobsDoc.jobs, Array.isArray(appsDoc?.applications) ? appsDoc.applications : []);
    const index = createDuplicateIndex(jobsDoc.jobs, { appliedIds: [...appliedSet] });
    const job = jobsDoc.jobs[cleanId] ?? index.alternateOf(cleanId);
    if (!job) return { closed: false, jobId: cleanId, reason: 'not-found' };
    if (job.status === 'applied' || appliedSet.has(job.id)) {
      return { closed: false, jobId: job.id, alreadyApplied: true };
    }

    const wasShortlisted = job.status === 'potential' || Boolean(job.selectedProfileId);
    job.status = 'closed';
    job.closedAt = now;
    job.closedReason = closedReason;
    job.selectedProfileId = null;
    delete job.selectedBy;

    const cleanReason = typeof reason === 'string' && reason.trim()
      ? reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
      : 'This job no longer accepts applications.';
    appendJobHistory(job, {
      at: now,
      event: 'closed',
      closedReason,
      reason: cleanReason,
      ...(source ? { source } : {}),
    });

    writeDocument(home, 'jobs', jobsDoc);

    const pendingDoc = readOptionalDocument(home, 'pending');
    if (Array.isArray(pendingDoc?.holds) && pendingDoc.holds.length > 0) {
      const keys = new Set([job.id, cleanId, ...jobIdentityKeys(job)]);
      const nextHolds = pendingDoc.holds.filter((hold) => {
        if (!hold || typeof hold !== 'object') return false;
        const holdKeys = [
          typeof hold.jobId === 'string' ? hold.jobId : null,
          ...(Array.isArray(hold.identityKeys) ? hold.identityKeys.filter((k) => typeof k === 'string') : []),
        ].filter(Boolean);
        return !holdKeys.some((k) => keys.has(k));
      });
      if (nextHolds.length !== pendingDoc.holds.length) {
        pendingDoc.holds = nextHolds;
        writeDocument(home, 'pending', pendingDoc);
      }
    }

    return {
      closed: true,
      jobId: job.id,
      closedAt: now,
      closedReason,
      wasShortlisted,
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
  if (source === 'manual' && url) {
    const detected = detectManualSite(url);
    if (detected) {
      job.site = detected.site;
      job.siteLabel = detected.siteLabel;
    }
  }
  return job;
}

export function recordApplication(home, input, { now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('The application input must be a JSON object.');
  }
  for (const key of ['accountEmail', 'boundAt', 'mode', 'localDate', 'evidence', 'pdfSha256', 'identityKeys']) {
    if (Object.hasOwn(input, key)) {
      throw new UserError('accountEmail, mode, localDate, evidence, pdfSha256 and identityKeys are set only by cv-apply itself, never by apply record.');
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

    const sync = readAppsSync(appsDoc);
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
      readEntryOwner(existing, `Application "${existing.jobId ?? resolvedJobId}"`);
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
      };
    }

    const browserMatch = findOpenBrowserApply(pendingDoc, jobsDoc.jobs, rawJobId ?? resolvedJobId, resolvedJobId);
    const openHandoff = canonicalJob ? (browserMatch?.handoff ?? null) : null;

    const title = canonicalJob ? (canonicalJob.title ?? inputTitle) : inputTitle;
    const company = canonicalJob ? (canonicalJob.company ?? inputCompany) : inputCompany;
    if (!title) throw new UserError(`Job "${resolvedJobId}" has no title; pass title in the input.`);
    if (!company) throw new UserError(`Job "${resolvedJobId}" has no company; pass company in the input.`);
    const url = sanitizeOutboundUrl(openHandoff?.url ?? (canonicalJob ? (canonicalJob.url ?? null) : adHocIdentity.url));
    const source = openHandoff?.source ?? (canonicalJob ? (canonicalJob.source ?? 'manual') : adHocIdentity.source);
    const location = canonicalJob ? (canonicalJob.location ?? inputLocation) : inputLocation;

    const profiles = readProfilesSafe(home);
    const findById = (id) => (id ? profiles.find((item) => item && item.id === id) ?? null : null);
    const findByCv = (id) => (id ? profiles.find((item) => item && item.cvId === id) ?? null : null);

    const accountEmail = browserMatch
      ? readEntryOwner(browserMatch, 'Open browser application')
      : sync.accountEmail;

    const approvedInbox = accountEmail
      ? (readApprovedInboxEntry(home, accountEmail, resolvedJobId) ?? (rawJobId && rawJobId !== resolvedJobId ? readApprovedInboxEntry(home, accountEmail, rawJobId) : null))
      : null;
    const standingApproval = accountEmail
      ? (readStandingInboxApproval(home, accountEmail, resolvedJobId) ?? (rawJobId && rawJobId !== resolvedJobId ? readStandingInboxApproval(home, accountEmail, rawJobId) : null))
      : null;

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

    if (!hasExplicitCvId && openHandoff?.cvId && openHandoff.profileId === profileId && jobCopyOf(canonicalJob, openHandoff.cvId)) {
      cvId = openHandoff.cvId;
    } else if (!hasExplicitCvId && !openHandoff?.cvId && canonicalJob && profileId === canonicalJob.selectedProfileId) {
      const approval = standingApproval ? { cvId: standingApproval.cvId, cvVersion: standingApproval.cvVersion ?? null, verified: false } : null;
      const effective = jobCopyState({ config: readDocument(home, 'config'), job: canonicalJob, profile: findById(profileId), approval }).profile;
      if (effective?.jobCopy) cvId = effective.cvId;
    }
    const usedCopy = canonicalJob ? jobCopyOf(canonicalJob, cvId) : null;
    if (usedCopy) {
      profileId = profileId ?? usedCopy.profileId;
      areaProfile = findById(usedCopy.profileId) ?? areaProfile;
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

    const detectedSite = source === 'manual'
      ? (openHandoff?.site && openHandoff?.siteLabel
        ? { site: openHandoff.site, siteLabel: openHandoff.siteLabel }
        : detectManualSite(url) ?? (canonicalJob?.site && canonicalJob?.siteLabel ? { site: canonicalJob.site, siteLabel: canonicalJob.siteLabel } : null))
      : null;

    const entry = {
      jobId: resolvedJobId,
      ...(openHandoff?.routeJobId && openHandoff.routeJobId !== resolvedJobId ? { routeJobId: openHandoff.routeJobId } : {}),
      accountEmail,
      profileId,
      cvId,
      ...(usedCopy ? { basedOnCvId: usedCopy.sourceCvId, basedOnCvTitle: usedCopy.sourceTitle } : {}),
      title,
      company,
      url,
      source,
      ...(detectedSite ? { site: detectedSite.site, siteLabel: detectedSite.siteLabel } : {}),
      location,
      workType: MCP_WORK_TYPES.has(canonicalJob.workType) ? canonicalJob.workType : null,
      cvTitle: usedCopy ? (usedCopy.title ?? null) : (areaProfile && typeof areaProfile.cvTitle === 'string' ? areaProfile.cvTitle : null),
      appliedDate,
      localDate: localDateOf(now, timeZone),
      submittedAt: now,
      mode: 'manual',
      ats: mapSourceForMcp(source),
      status,
      notes: typeof notes === 'string' ? scrubSecretsFromText(notes) : notes,
      remoteId: null,
      syncedAt: null,
      statusUpdatedAt: now,
      updatedAt: now,
      ...(approvedInbox ? {
        inbox: {
          applicationId: approvedInbox.applicationId,
          revision: approvedInbox.inboxRevision,
          attemptId: approvedInbox.activeClaim?.attemptId ?? null,
        },
      } : {}),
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
      ...(approvedInbox ? {
        inboxHandoff: {
          applicationId: approvedInbox.applicationId,
          revision: approvedInbox.inboxRevision,
          claimArgs: {
            applicationId: approvedInbox.applicationId,
            revision: approvedInbox.inboxRevision,
          },
        },
      } : {}),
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

export function addSubmittedApplication(jobsDoc, appsDoc, pending, { notes, now, confirmationSource = null }) {
  const job = findCanonicalJob(jobsDoc.jobs ?? {}, pending.jobId);
  if (job) {
    job.status = 'applied';
    job.closedAt = null;
    job.closedReason = null;
  }
  const accountEmail = readEntryOwner(pending, `Pending submit "${pending.jobId}"`);
  const entry = {
    jobId: pending.jobId,
    ...(pending.routeJobId ? { routeJobId: pending.routeJobId } : {}),
    accountEmail,
    profileId: pending.profileId ?? null,
    cvId: pending.cvId ?? null,
    ...(typeof pending.basedOnCvId === 'string' ? {
      basedOnCvId: pending.basedOnCvId,
      basedOnCvTitle: typeof pending.basedOnCvTitle === 'string' ? pending.basedOnCvTitle : null,
    } : {}),
    title: pending.title,
    company: pending.company,
    url: sanitizeOutboundUrl(pending.url ?? null),
    source: pending.source,
    location: pending.location ?? null,
    workType: MCP_WORK_TYPES.has(pending.workType) ? pending.workType : null,
    cvTitle: typeof pending.cvTitle === 'string' ? pending.cvTitle : null,
    ...(pending.cvAttached === false ? { cvAttached: false } : {}),
    appliedDate: pending.localDate,
    localDate: pending.localDate,
    submittedAt: pending.submittedAt,
    mode: pending.mode,
    ats: mapSourceForMcp(pending.source),
    pdfSha256: pending.pdfSha256 ?? null,
    identityKeys: Array.isArray(pending.identityKeys) ? [...pending.identityKeys] : [pending.jobId],
    evidence: pending.evidence ?? null,
    status: 'applied',
    notes: typeof notes === 'string' ? scrubSecretsFromText(notes) : notes,
    ...(typeof confirmationSource === 'string' && confirmationSource ? { confirmationSource } : {}),
    ...(pending.inbox && typeof pending.inbox === 'object' ? { inbox: { ...pending.inbox } } : {}),
    remoteId: null,
    syncedAt: null,
    statusUpdatedAt: now,
    updatedAt: now,
  };
  appsDoc.applications.push(entry);
  return { entry };
}

function summarizeUnsyncedQueue(appsDoc, liveEmail = null) {
  const sync = readAppsSync(appsDoc);
  const targetEmail = liveEmail ?? sync.accountEmail;
  const ready = [];
  const unowned = [];
  const mismatched = [];
  for (const entry of appsDoc.applications) {
    if (!entry || typeof entry !== 'object') {
      throw new UserError('applications.json has an invalid application entry; fix or restore it by hand.');
    }
    const owner = readEntryOwner(entry, `Application "${entry.jobId ?? 'unknown'}"`);
    if (isApplicationSynced(entry)) continue;
    const item = {
      jobId: entry.jobId,
      title: entry.title ?? null,
      company: entry.company ?? null,
      appliedDate: entry.appliedDate ?? (typeof entry.submittedAt === 'string' ? entry.submittedAt.slice(0, 10) : null),
      accountEmail: owner,
    };
    if (owner === null) {
      unowned.push({ ...item, reason: 'unowned' });
    } else if (sync.accountEmail === null) {
      mismatched.push({ ...item, reason: 'unbound' });
    } else if (owner !== targetEmail || sync.accountEmail !== targetEmail) {
      mismatched.push({ ...item, reason: owner !== sync.accountEmail ? 'account-mismatch' : 'live-mismatch' });
    } else {
      ready.push(entry.jobId);
    }
  }
  return { sync, ready, unowned, mismatched };
}

export function checkApplicationsAccount(home, input) {
  const liveEmail = parseLiveAccount(input, 'apply account').email;
  const appsDoc = readDocument(home, 'applications');
  if (!Array.isArray(appsDoc.applications)) {
    throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
  }
  const { sync, ready, unowned, mismatched } = summarizeUnsyncedQueue(appsDoc, liveEmail);
  const bound = sync.accountEmail !== null;
  const matches = bound && sync.accountEmail === liveEmail;
  const heldCount = unowned.length + mismatched.length;
  let action = null;
  if (!bound) {
    action = `Applications are not linked to a CVBuilderKit account yet. Ask the user whether ${liveEmail} is the account their applications should sync with, and run apply account --bind only after they say yes.`;
  } else if (!matches) {
    action = `Applications belong to ${sync.accountEmail}, while the connector is signed in to ${liveEmail}. Ask the user to sign in to ${sync.accountEmail} again, or run apply account --switch --confirmed only after they explicitly confirm switching from ${sync.accountEmail} to ${liveEmail}.`;
  } else if (heldCount > 0) {
    const parts = [];
    if (unowned.length > 0) {
      parts.push(`Ask the user once whether ${liveEmail} owns the listed unowned applications (${unowned.map((item) => item.jobId).join(', ')}) and run apply reconcile --confirmed after they confirm.`);
    }
    if (mismatched.length > 0) {
      parts.push(`Leave applications owned by another account held until that original account is signed in (${mismatched.map((item) => `${item.jobId}: ${item.accountEmail}`).join(', ')}).`);
    }
    action = parts.join(' ');
  }
  return {
    bound,
    accountEmail: sync.accountEmail,
    boundAt: sync.boundAt,
    liveAccountEmail: liveEmail,
    matches,
    status: !bound ? 'unbound' : matches ? 'match' : 'mismatch',
    unsynced: {
      total: ready.length + heldCount,
      readyCount: ready.length,
      readyJobIds: ready,
      heldCount,
      unowned,
      mismatched,
    },
    action,
  };
}

export function bindApplicationsAccount(home, input, { now = new Date().toISOString() } = {}) {
  const liveEmail = parseLiveAccount(input, 'apply account --bind').email;
  return withLock(home, () => {
    assertNoApplyLock(home, now);
    assertNoOpenBrowserApply(home);
    const appsDoc = readDocument(home, 'applications');
    if (!Array.isArray(appsDoc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    for (const entry of appsDoc.applications) {
      readEntryOwner(entry, `Application "${entry?.jobId ?? 'unknown'}"`);
    }
    const sync = readAppsSync(appsDoc);
    if (sync.accountEmail !== null) {
      if (sync.accountEmail === liveEmail) {
        return { bound: false, alreadyBound: true, accountEmail: sync.accountEmail, boundAt: sync.boundAt };
      }
      throw new UserError(
        `Applications are already bound to ${sync.accountEmail}, while the connector is signed in to ${liveEmail}; nothing was changed. Sign in to ${sync.accountEmail} again, or run apply account --switch --confirmed only after the user explicitly confirms switching from ${sync.accountEmail} to ${liveEmail}.`,
      );
    }
    appsDoc.sync = { accountEmail: liveEmail, boundAt: now };
    writeDocument(home, 'applications', appsDoc);
    return { bound: true, alreadyBound: false, accountEmail: liveEmail, boundAt: now };
  });
}

export function switchApplicationsAccount(home, input, { confirmed = false, now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('apply account --switch needs JSON with account, from, and to.');
  }
  const liveEmail = parseLiveAccount(input, 'apply account --switch').email;
  if (!Object.hasOwn(input, 'from') || !Object.hasOwn(input, 'to')) {
    throw new UserError('apply account --switch needs expected from and to account emails alongside account.');
  }
  const expectedFrom = normalizeAccountEmail(input.from, 'from');
  const expectedTo = normalizeAccountEmail(input.to, 'to');
  if (expectedTo !== liveEmail) {
    throw new UserError(`Expected new account ${expectedTo} does not match the live CVBuilderKit account ${liveEmail}.`);
  }
  if (confirmed !== true) {
    throw new UserError(
      `Confirm with the user that applications should switch from ${expectedFrom} to ${expectedTo}, then run apply account --switch --confirmed. Existing application records stay pinned to their original owner.`,
    );
  }
  return withLock(home, () => {
    assertNoApplyLock(home, now);
    assertNoOpenBrowserApply(home);
    const appsDoc = readDocument(home, 'applications');
    if (!Array.isArray(appsDoc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    for (const entry of appsDoc.applications) {
      readEntryOwner(entry, `Application "${entry?.jobId ?? 'unknown'}"`);
    }
    const sync = readAppsSync(appsDoc);
    if (sync.accountEmail === null) {
      throw new UserError('Applications are not bound to a CVBuilderKit account yet; run apply account --bind instead.');
    }
    if (sync.accountEmail !== expectedFrom) {
      throw new UserError(`Applications are bound to ${sync.accountEmail}, not ${expectedFrom}; nothing was changed.`);
    }
    if (sync.accountEmail === liveEmail) {
      throw new UserError(`Applications are already bound to ${liveEmail}; nothing was changed.`);
    }
    appsDoc.sync = { accountEmail: liveEmail, boundAt: now };
    writeDocument(home, 'applications', appsDoc);
    return {
      switched: true,
      from: expectedFrom,
      to: liveEmail,
      boundAt: now,
      note: 'Existing application records keep their original accountEmail and were not relabeled.',
    };
  });
}

export function reconcileApplications(home, input, { confirmed = false, now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('apply reconcile needs JSON with account and jobIds.');
  }
  const liveEmail = parseLiveAccount(input, 'apply reconcile').email;
  const ids = cleanJobIdList(input.jobIds, 'apply reconcile');
  if (confirmed !== true) {
    throw new UserError(`Confirm with the user that ${liveEmail} owns the listed applications (${ids.join(', ')}), then run apply reconcile --confirmed.`);
  }
  return updateDocument(home, 'applications', (doc) => {
    assertNoApplyLock(home, now);
    if (!Array.isArray(doc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const sync = readAppsSync(doc);
    if (sync.accountEmail === null) {
      throw new UserError('Applications are not bound to a CVBuilderKit account yet; run apply account --bind first.');
    }
    if (sync.accountEmail !== liveEmail) {
      throw new UserError(`Applications are bound to ${sync.accountEmail}, while the connector is signed in to ${liveEmail}; nothing was changed.`);
    }
    for (const entry of doc.applications) {
      readEntryOwner(entry, `Application "${entry?.jobId ?? 'unknown'}"`);
    }
    const targets = [];
    for (const id of ids) {
      const entry = doc.applications.find((item) => item && item.jobId === id);
      if (!entry) throw new UserError(`Application for "${id}" was not found.`);
      if (isApplicationSynced(entry)) {
        throw new UserError(`Application "${id}" is already synced and cannot be reconciled.`);
      }
      const owner = readEntryOwner(entry, `Application "${id}"`);
      if (owner !== null) {
        throw new UserError(
          owner === liveEmail
            ? `Application "${id}" already belongs to ${owner}.`
            : `Application "${id}" belongs to ${owner} and cannot be moved to ${liveEmail}.`,
        );
      }
      targets.push(entry);
    }
    for (const entry of targets) {
      entry.accountEmail = liveEmail;
      entry.updatedAt = now;
    }
    const remainingUnowned = doc.applications.filter(
      (item) => item && typeof item === 'object' && !isApplicationSynced(item) && readEntryOwner(item) === null,
    ).length;
    return {
      reconciled: ids,
      accountEmail: liveEmail,
      count: targets.length,
      remainingUnowned,
    };
  });
}

export function syncApplication(home, jobId, { account } = {}) {
  const cleanJobId = cleanOptionalId(jobId, 'jobId', 100);
  if (!cleanJobId) throw new UserError('jobId is required.');
  const liveEmail = parseLiveAccount(account, 'apply sync').email;
  return withLock(home, () => {
    const appsDoc = readDocument(home, 'applications');
    if (!Array.isArray(appsDoc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const sync = readAppsSync(appsDoc);
    if (sync.accountEmail === null) {
      throw new UserError(`Applications are not bound to a CVBuilderKit account yet. Ask the user whether ${liveEmail} is the account to use and run apply account --bind before syncing.`);
    }
    if (sync.accountEmail !== liveEmail) {
      throw new UserError(`Applications are bound to ${sync.accountEmail}, while the connector is signed in to ${liveEmail}. Sign in to ${sync.accountEmail} again or confirm switching accounts before syncing.`);
    }
    const entry = appsDoc.applications.find((item) => item && item.jobId === cleanJobId);
    if (!entry) throw new UserError(`Application for "${cleanJobId}" was not found.`);
    const owner = readEntryOwner(entry, `Application "${cleanJobId}"`);
    if (owner === null) {
      throw new UserError(`Application "${cleanJobId}" has no confirmed account owner yet. Ask the user whether it belongs to ${liveEmail} and run apply reconcile --confirmed before syncing.`);
    }
    if (owner !== liveEmail) {
      throw new UserError(`Application "${cleanJobId}" belongs to ${owner}, while the connector is signed in to ${liveEmail}; leave it held until ${owner} is signed in.`);
    }
    if (isApplicationSynced(entry)) {
      return {
        outcome: 'already-synced',
        alreadySynced: true,
        jobId: entry.jobId,
        accountEmail: owner,
        remoteId: entry.remoteId,
        syncedAt: entry.syncedAt,
      };
    }
    if (entry.inbox && typeof entry.inbox.applicationId === 'string' && entry.inbox.applicationId) {
      if (typeof entry.inbox.attemptId === 'string' && entry.inbox.attemptId) {
        return {
          outcome: 'ready',
          jobId: entry.jobId,
          accountEmail: owner,
          tool: 'report_job_submission',
          mcpPayload: {
            applicationId: entry.inbox.applicationId,
            attemptId: entry.inbox.attemptId,
            outcome: 'sent',
          },
          next: `Call report_job_submission with mcpPayload, then run inbox report ${entry.jobId} with the fresh live account and response on stdin.`,
        };
      }
      return {
        outcome: 'ready',
        jobId: entry.jobId,
        accountEmail: owner,
        tool: 'consume_job_approval_then_report',
        claimArgs: {
          applicationId: entry.inbox.applicationId,
          revision: entry.inbox.revision,
        },
        next: `Call consume_job_approval with claimArgs, record it with inbox claim ${entry.jobId}, call report_job_submission with outcome "sent", then run inbox report ${entry.jobId}.`,
      };
    }
    let matchedJob = null;
    try {
      const jobsDoc = readDocument(home, 'jobs');
      if (jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs)) {
        matchedJob = jobsDoc.jobs[entry.jobId] ?? findCanonicalJob(jobsDoc.jobs, entry.jobId);
      }
    } catch {
      matchedJob = null;
    }
    return {
      outcome: 'ready',
      jobId: entry.jobId,
      accountEmail: owner,
      mcpPayload: buildMcpPayload(entry, matchedJob),
      next: `Call record_job_application with mcpPayload, verify account.email if returned still matches ${owner}, then run apply mark-synced ${entry.jobId} --remote-id <the id it returned> with the live account on stdin.`,
    };
  });
}

export function markApplicationSynced(home, jobId, remoteId, { account, now = new Date().toISOString() } = {}) {
  const cleanJobId = cleanOptionalId(jobId, 'jobId', 100);
  if (!cleanJobId) throw new UserError('jobId is required.');
  const normalizedRemoteId = parseUuid(remoteId, 'remoteId');
  const liveEmail = parseLiveAccount(account, 'apply mark-synced').email;
  return updateDocument(home, 'applications', (doc) => {
    if (!Array.isArray(doc.applications)) {
      throw new UserError('applications.json has an invalid applications list; fix or restore it by hand.');
    }
    const sync = readAppsSync(doc);
    if (sync.accountEmail === null) {
      throw new UserError('Applications are not bound to a CVBuilderKit account yet; run apply account --bind first.');
    }
    if (sync.accountEmail !== liveEmail) {
      throw new UserError(`Applications are bound to ${sync.accountEmail}, while the connector is signed in to ${liveEmail}; nothing was changed.`);
    }
    const entry = doc.applications.find((item) => item && item.jobId === cleanJobId);
    if (!entry) throw new UserError(`Application for "${cleanJobId}" was not found.`);
    const owner = readEntryOwner(entry, `Application "${cleanJobId}"`);
    if (owner === null) {
      throw new UserError(`Application "${cleanJobId}" has no confirmed account owner yet; reconcile it first.`);
    }
    if (owner !== liveEmail) {
      throw new UserError(`Application "${cleanJobId}" belongs to ${owner}, while the connector is signed in to ${liveEmail}; nothing was changed.`);
    }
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
    readEntryOwner(entry, `Application "${entry.jobId ?? 'unknown'}"`);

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

function projectApplication(entry, job, boundEmail = null) {
  const status = normalizeStatus(entry.status);
  const appliedDate = entry.appliedDate ?? (typeof entry.submittedAt === 'string' ? entry.submittedAt.slice(0, 10) : null);
  const source = entry.source ?? job?.source ?? entry.ats ?? 'other';
  const accountEmail = readEntryOwner(entry, `Application "${entry.jobId ?? 'unknown'}"`);
  const synced = isApplicationSynced(entry);
  let holdReason = null;
  if (!synced) {
    if (accountEmail === null) holdReason = 'unowned';
    else if (boundEmail === null) holdReason = 'unbound';
    else if (accountEmail !== boundEmail) holdReason = 'account-mismatch';
  }
  const siteInfo = jobSiteOf({
    source,
    url: entry.url ?? job?.url,
    site: entry.site ?? job?.site,
    siteLabel: entry.siteLabel ?? job?.siteLabel,
  });
  return {
    jobId: entry.jobId,
    accountEmail,
    profileId: entry.profileId ?? null,
    cvId: entry.cvId ?? null,
    title: entry.title ?? job?.title ?? null,
    company: entry.company ?? job?.company ?? null,
    url: entry.url ?? job?.url ?? null,
    source,
    site: siteInfo.site,
    siteLabel: siteInfo.siteLabel,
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
    held: holdReason !== null,
    holdReason,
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
  const sync = readAppsSync(appsDoc);
  let jobsMap = {};
  try {
    const jobsDoc = readDocument(home, 'jobs');
    if (jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs)) jobsMap = jobsDoc.jobs;
  } catch {
    jobsMap = {};
  }

  const projected = appsDoc.applications
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => projectApplication(entry, jobsMap[entry.jobId] ?? null, sync.accountEmail))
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

  return {
    account: { accountEmail: sync.accountEmail, boundAt: sync.boundAt },
    held: projected.filter((item) => item.held).length,
    total: projected.length,
    applications: projected,
  };
}
