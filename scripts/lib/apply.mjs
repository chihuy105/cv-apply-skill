import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { addSubmittedApplication } from './applications.mjs';
import {
  APPLY_SOURCES,
  ITVIEC_ATTENDED_DAILY_CEILING,
  SUBMITTED_MODES,
  allowance,
  assertItviecAttendedContext,
  createItviecAttendedContext,
  isItviecAttendedContext,
  isItviecUnattendedContext,
  localDateOf,
  noteSubmit,
  noteSuccess,
  normalizeLimits,
  recordStop,
  submittedRecords,
  systemTimeZone,
  utcDateOf,
} from './apply-limits.mjs';
export { ITVIEC_ATTENDED_DAILY_CEILING, assertItviecAttendedContext, createItviecAttendedContext, isItviecAttendedContext, isItviecUnattendedContext };
import { CV_MATCH_THRESHOLD_PERCENT, UNATTENDED_MATCH_PERCENT, cvDecisionGate, resolveCvDecision, unattendedMatchIssue } from './cv-match.mjs';
export { UNATTENDED_MATCH_PERCENT, unattendedMatchIssue };
import { createDuplicateIndex, normalizeText } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { evaluateFirmLimits, evaluateWorkTypeLimit, normalizeFirmLimits, workTypeConflictMessage, workTypeOverrideWarning } from './firm-limits.mjs';
import { validateGapApproval } from './gap-approval.mjs';
import { isChoiceOnlyReview, isGenericOnlyReview, validateUserPick } from './user-pick.mjs';
import { FIELD_MAXLENGTH_CHECK, fieldTextLength, formatFieldMaxLengthMessage, parseItviecCanonicalJobUrl, validateItviecSameJobUrl } from './form-page.mjs';
import { formTarget, LEGACY_EU_GREENHOUSE } from './forms.mjs';
import {
  LINKEDIN_CONTACT_LABELS,
  LINKEDIN_MAX_PDF_BYTES,
  LINKEDIN_ONE_PAGE_NO_CV_NOTICE,
  LINKEDIN_ONE_PAGE_RESUME_SHAPE,
  LINKEDIN_ONE_PAGE_SHAPE,
  LINKEDIN_OWN_EMAIL_NOTE,
  LINKEDIN_OWN_EMAIL_ORIGIN,
  expectedLinkedInPlanEmail,
  isValidLinkedInEmail,
  linkedInContactLabel,
} from './linkedin-apply.mjs';
import { employerFileName, readLocalCv } from './local-cv.mjs';
import { findSampleContentInPdf, readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { linkedInFormProgress, loadForm, mentionsSensitive, requireJobId, resolveForm } from './questions.mjs';
import { MAX_REVIEW_SHOTS, clearReviewShots, listReviewShots } from './review-shots.mjs';
import { sampleContentReason } from './sample-content.mjs';
import { applicantOf, applySettings, companyKey, inboxSettings, isLocalCvId, listApplySources } from './settings.mjs';
import { SOURCES, collectAppliedKeys, findCanonicalJob, greenhouseRegionOfUrl, identifyJobUrl, jobIdentityKeys, jobRoutes, publicRoute, selectApplyRoute, selectFormRoute, verifiedJobIds } from './sources.mjs';
import { assertNoOpenBrowserApply, isApplicationSynced, parseLiveAccount, pruneHandoff, readAppsSync, readEntryOwner } from './browser-apply.mjs';
import { readStandingInboxApproval, readVerifiedInboxApproval, sendStopError } from './inbox.mjs';
import { jobCopySettings, jobCopyState } from './job-copy.mjs';
import { allocateByPriority, countPriorityUsedToday, matchPriorityCategory, readPriorities } from './priorities.mjs';
import { SCHEMA_VERSION, UserError, assertNoApplyLock, normalizeRunId, readApplyLock, readDocument, readOptionalDocument, releaseApplyLock, withLock, writeDocument } from './store.mjs';
import { pruneFallbackEvidence } from './vn-boards.mjs';

export const SUBMISSIONS_DIR = 'submissions';
export const TOKEN_MS = 15 * 60 * 1000;
export const SUBMISSION_RETENTION_DAYS = 180;
export const REVIEW_SHOT_RETENTION_DAYS = 1;
export const SAME_COMPANY_DAYS = 30;
export const MAX_REVIEW_NOTES = 500;
export const AUTO_REVIEW_FILE = 'auto-review.json';
export const FILL_TRACE_FILE = 'fill-trace.json';
export const DIALOG_OUTLINE_FILE = 'dialog-outline.json';
export const SEND_APPROVAL_FILE = 'send-approval.json';
export const REVIEW_CONTENT_FILE = 'review.json';
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const ITVIEC_MAX_PDF_BYTES = 3 * 1024 * 1024;
export const ATS_SOURCES = ['greenhouse', 'lever', 'ashby'];
const DAY_MS = 24 * 60 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EVIDENCE_FILES = ['plan.json', 'confirmation.png', 'confirmation.txt', AUTO_REVIEW_FILE];
const MAX_CONFIRMATION = 4000;
const OLD_DEMOGRAPHIC_REASON = 'demographic questions are known only on screen';
const DECLINE_KINDS = new Set(['yes-no', 'single-choice', 'multi-choice']);
const DECLINE_PHRASES = ['decline', 'declined', 'don t wish', 'dont wish', 'do not wish', 'don t want to', 'dont want to', 'do not want to', 'prefer not', 'rather not', 'choose not', 'wish not to', 'not to answer', 'not to say', 'not to disclose', 'not to self identify'];

function declineOption(question) {
  if (!DECLINE_KINDS.has(question.kind) || !Array.isArray(question.options)) return null;
  const matches = question.options.filter((option) => {
    const padded = ` ${normalizeText(option)} `;
    return DECLINE_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
  });
  if (matches.length !== 1) return null;
  return question.kind === 'multi-choice' ? [matches[0]] : matches[0];
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function submissionDir(home, jobId) {
  const id = requireJobId(jobId);
  const base = resolve(home, SUBMISSIONS_DIR);
  const dir = resolve(base, id.replace(':', '_'));
  if (!dir.startsWith(base + sep)) throw new UserError('That job id does not map to a submissions folder.');
  return dir;
}

export function submissionFolder(jobId) {
  const id = requireJobId(jobId);
  return `${SUBMISSIONS_DIR}/${id.replace(':', '_')}`;
}

export function writePrivateJson(path, value) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) {
    throw new UserError(`Refusing to write private file ${path}: parent directory is a symbolic link.`);
  }
  chmodSync(dir, 0o700);
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new UserError(`Refusing to write private file ${path}: target is a symbolic link.`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const buffer = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, buffer, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return buffer;
}

export function readPrivateSubmissionJson(home, jobId, fileName) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const dir = submissionDir(home, id);
  const filePath = join(dir, fileName);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new UserError(`Refusing to read ${fileName}: submission directory is not a private directory.`);
  }
  if (process.platform !== 'win32' && (dirStat.mode & 0o077) !== 0) {
    throw new UserError(`Refusing to read ${fileName}: submission directory permissions are too permissive.`);
  }
  let fileStat;
  try {
    fileStat = lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new UserError(`Refusing to read ${fileName}: target is not a private regular file.`);
  }
  if (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0) {
    throw new UserError(`Refusing to read ${fileName}: file permissions are too permissive.`);
  }
  const realDir = realpathSync(dir);
  const realFile = realpathSync(filePath);
  if (!realFile.startsWith(realDir + sep)) {
    throw new UserError(`Refusing to read ${fileName}: path escapes the submission directory.`);
  }
  try {
    return JSON.parse(readFileSync(realFile, 'utf8'));
  } catch {
    throw new UserError(`Private file ${fileName} for ${id} is malformed.`);
  }
}

function clearPrivateSubmissionFile(home, jobId, fileName) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const dir = submissionDir(home, id);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new UserError(`Refusing to modify ${fileName}: submission directory is a symbolic link.`);
  }
  const filePath = join(dir, fileName);
  try {
    lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  rmSync(filePath, { force: true });
  return true;
}

export function clearSendApproval(home, jobId) {
  return clearPrivateSubmissionFile(home, jobId, SEND_APPROVAL_FILE);
}

export function clearReviewContent(home, jobId) {
  return clearPrivateSubmissionFile(home, jobId, REVIEW_CONTENT_FILE);
}

export function readSendApproval(home, jobId, { runId = null } = {}) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const cleanRunId = normalizeRunId(runId);
  const approval = readPrivateSubmissionJson(home, id, SEND_APPROVAL_FILE);
  if (approval === null) return null;
  if (
    !approval
    || typeof approval !== 'object'
    || Array.isArray(approval)
    || approval.jobId !== id
    || typeof approval.token !== 'string'
    || !SHA256.test(approval.token)
    || typeof approval.planSha256 !== 'string'
    || !SHA256.test(approval.planSha256)
    || typeof approval.screenSha256 !== 'string'
    || !SHA256.test(approval.screenSha256)
    || typeof approval.expiresAt !== 'string'
  ) {
    throw new UserError(`The private send approval for ${id} is invalid or malformed; fill or review the form again.`);
  }
  if (approval.runId != null && cleanRunId !== approval.runId) {
    throw new UserError(`That send approval belongs to run ${approval.runId}; leaving the active session untouched.`);
  }
  if (cleanRunId !== null && (approval.runId ?? null) !== cleanRunId) {
    throw new UserError(`That send approval does not belong to run ${cleanRunId}; leaving the active session untouched.`);
  }
  return approval;
}

export function invalidateSendApproval(home, jobId, { token = null, runId = null, lockId = null, now = new Date().toISOString() } = {}) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const cleanRunId = normalizeRunId(runId);
  return withLock(home, () => {
    const lock = readApplyLock(home, now);
    if (lock && lock.jobId === id) {
      if ((lockId && lock.lockId && lock.lockId !== lockId) || (lock.runId ?? null) !== cleanRunId) {
        return { invalidated: false };
      }
    }
    let current = null;
    try {
      current = readPrivateSubmissionJson(home, id, SEND_APPROVAL_FILE);
    } catch {
      current = null;
    }
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      if ((current.runId ?? null) !== cleanRunId) return { invalidated: false };
      if (lockId && current.lockId && current.lockId !== lockId) return { invalidated: false };
    }
    const pendingDoc = readOptionalDocument(home, 'pending');
    let changed = false;
    const targetHash = typeof token === 'string' && token.length > 0 ? sha256(token) : null;
    if (Array.isArray(pendingDoc.tokens)) {
      for (const entry of pendingDoc.tokens) {
        if (!entry || entry.jobId !== id || entry.usedAt || entry.voidedAt) continue;
        if (targetHash && entry.tokenSha256 !== targetHash) continue;
        if ((entry.runId ?? null) !== cleanRunId) continue;
        if (lockId && entry.lockId && entry.lockId !== lockId) continue;
        entry.voidedAt = now;
        changed = true;
      }
    }
    if (changed) writeDocument(home, 'pending', pendingDoc);
    clearSendApproval(home, id);
    return { invalidated: true };
  });
}

function findJob(jobsDoc, jobId) {
  const jobs = jobsDoc && jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
  const job = findCanonicalJob(jobs, jobId);
  if (!job) throw new UserError(`${jobId} is not in jobs.json; run job list to find the job id.`);
  return job;
}

function canonicalIdOf(home, jobId) {
  try {
    const jobs = readDocument(home, 'jobs').jobs ?? {};
    return findCanonicalJob(jobs, jobId)?.id ?? jobId;
  } catch {
    return jobId;
  }
}

export function isGreenhouseFormUnsupported(home) {
  return (route) => {
    if (!route || route.source !== 'greenhouse') return false;
    try {
      const form = loadForm(home, route.id);
      return Boolean(form?.page && typeof form.page === 'object' && form.page.region === null);
    } catch {
      return false;
    }
  };
}

function formRouteFlag(job, route) {
  return route?.id && (route.id !== job.id || selectFormRoute(job)?.id !== route.id)
    ? ` --route ${route.id}`
    : '';
}

function assistedRouteFlag(home, config, job, route) {
  return route?.id && (route.id !== job.id || selectApplyRoute(job, { config, mode: 'assisted', isRouteRejected: isGreenhouseFormUnsupported(home) })?.id !== route.id)
    ? ` --route ${route.id}`
    : '';
}

export function identityKeys(job) {
  return jobIdentityKeys(job);
}

function takenKeys(jobsDoc, appsDoc, pendingDoc) {
  const taken = new Map();
  const jobs = jobsDoc && jobsDoc.jobs && typeof jobsDoc.jobs === 'object' ? jobsDoc.jobs : {};
  const record = (entries, kind) => {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry.jobId !== 'string') continue;
      for (const key of collectAppliedKeys(jobs, [entry])) {
        if (!taken.has(key)) taken.set(key, { jobId: entry.jobId, kind });
      }
    }
  };
  record(pendingDoc?.pending, 'pending');
  record(appsDoc?.applications, 'application');
  return taken;
}

function holdList(pendingDoc) {
  return (Array.isArray(pendingDoc?.holds) ? pendingDoc.holds : []).filter((hold) => hold && typeof hold.jobId === 'string');
}

function holdKeys(hold) {
  return [hold.jobId, ...(Array.isArray(hold.identityKeys) ? hold.identityKeys.filter((key) => typeof key === 'string') : [])];
}

export function heldEntry(pendingDoc, keys) {
  const wanted = new Set(keys);
  return holdList(pendingDoc).find((hold) => holdKeys(hold).some((key) => wanted.has(key))) ?? null;
}

export function parseAutoReview(raw, { allowZeroScreenshots = false, requireReviewSha256 = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('An unattended send needs the auto review as JSON on stdin: {"verdict": "passed" or "failed", "screenSha256": "<the screenSha256 of the review>", "screenshots": <the number of review screenshots it checked>, "notes": "<short text>"}.');
  }
  const allowedKeys = requireReviewSha256
    ? ['verdict', 'screenSha256', 'reviewSha256', 'screenshots', 'notes']
    : ['verdict', 'screenSha256', 'screenshots', 'notes'];
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.includes(key)) throw new UserError(`The auto review has an unknown field "${key}".`);
  }
  if (raw.verdict !== 'passed' && raw.verdict !== 'failed') throw new UserError('The auto review verdict must be passed or failed.');
  if (typeof raw.screenSha256 !== 'string' || !SHA256.test(raw.screenSha256)) {
    throw new UserError('The auto review screenSha256 must be the 64-character screenSha256 of the review it checked.');
  }
  if (requireReviewSha256 && (typeof raw.reviewSha256 !== 'string' || !SHA256.test(raw.reviewSha256))) {
    throw new UserError('The auto review reviewSha256 must be the 64-character reviewSha256 of the review it checked.');
  }
  if (allowZeroScreenshots) {
    if (!Number.isInteger(raw.screenshots) || raw.screenshots !== 0) {
      throw new UserError('The auto review screenshots must be 0 for a zero-screenshot review.');
    }
  } else if (!Number.isInteger(raw.screenshots) || raw.screenshots < 1 || raw.screenshots > MAX_REVIEW_SHOTS) {
    throw new UserError(`The auto review screenshots must be the number of review screenshots it checked, from 1 to ${MAX_REVIEW_SHOTS}.`);
  }
  const notes = raw.notes === undefined || raw.notes === null ? '' : raw.notes;
  if (typeof notes !== 'string') throw new UserError('The auto review notes must be text.');
  const cleaned = notes.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  if (cleaned.length > MAX_REVIEW_NOTES) throw new UserError(`The auto review notes must be at most ${MAX_REVIEW_NOTES} characters.`);
  return {
    verdict: raw.verdict,
    screenSha256: raw.screenSha256,
    ...(requireReviewSha256 ? { reviewSha256: raw.reviewSha256 } : {}),
    screenshots: raw.screenshots,
    notes: cleaned,
  };
}

function sampleContentRefusal(buffer, nextStep) {
  const sample = findSampleContentInPdf(buffer);
  return sample.length > 0 ? { ok: false, reason: sampleContentReason(sample, nextStep) } : null;
}

export function pdfInfo(home, profile, applicant) {
  if (!profile) return { ok: false, reason: 'Select a search profile first.' };
  const name = employerFileName(applicant);
  if (isLocalCvId(profile.cvId)) {
    const local = readLocalCv(home, profile.cvId);
    if (!local) {
      return { ok: false, reason: `The local PDF CV ${profile.cvId} of this search profile is missing or changed; add the PDF again with cv local add <path> and save the profile with the cvId it prints.` };
    }
    const refusal = sampleContentRefusal(readFileSync(join(home, local.file)), `add the fixed PDF with cv local add <path> and save search profile ${profile.id} with the cvId it prints`);
    if (refusal) return refusal;
    return { ok: true, pdf: { file: local.file, name, bytes: local.bytes, pages: local.pages, sha256: local.sha256 } };
  }
  if (profile.pdf?.autoGenerate === true) {
    const generated = readGeneratedPdf(home, profile.cvId);
    const jobFlag = profile.jobCopy ? ` --job ${profile.jobCopy.jobId}` : '';
    if (!generated) return { ok: false, reason: `This search profile is set to pdf auto and has no generated CV PDF yet; run pdf generate ${profile.id}${jobFlag} first.` };
    const refusal = sampleContentRefusal(readFileSync(join(home, generated.file)), `run pdf generate ${profile.id}${jobFlag} again`);
    if (refusal) return refusal;
    return { ok: true, pdf: { ...generated, name } };
  }
  const own = readOwnPdf(home, profile, { maxBytes: MAX_PDF_BYTES });
  if (!own.ok) return { ok: false, reason: own.reason };
  const refusal = sampleContentRefusal(own.buffer, `set the fixed PDF with pdf own ${profile.id} <path>`);
  if (refusal) return refusal;
  return {
    ok: true,
    pdf: {
      file: own.file,
      name,
      bytes: own.bytes,
      pages: own.pages,
      sha256: own.sha256,
    },
  };
}

function daysBetween(fromDate, toDate) {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

function matchApplicantLink(applicant, questionLabel) {
  if (!applicant || !Array.isArray(applicant.links)) return null;
  const haystack = ` ${normalizeText(questionLabel)} `;
  for (const link of applicant.links) {
    const needle = normalizeText(link.label);
    if (needle && haystack.includes(` ${needle} `)) return link.url;
  }
  return null;
}

function fillStandardField(entry, { applicant, pdf, missing, source = null }) {
  const required = entry.required === true;
  const names = typeof entry.role === 'string' && entry.role
    ? [entry.role]
    : typeof entry.fieldKey === 'string' ? entry.fieldKey.split(',').map((part) => part.trim()).filter(Boolean) : [];
  let value = null;
  let origin = 'left-empty';
  let applicantField = false;

  if (names.includes('cover_letter') || names.includes('cover_letter_text') || names.includes('comments')) {
    if (required) {
      missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'cv-apply writes no cover letters or free comments; this form requires one.' });
    }
  } else if (names.includes('preferred_name')) {
    if (required) {
      missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'no-value' });
    }
  } else if (entry.kind === 'file' && names.includes('resume')) {
    value = pdf ? pdf.name : null;
    origin = 'cv-pdf';
  } else if (names.includes('cv_choice')) {
    value = 'Upload a new CV';
    origin = 'cv-pdf';
  } else if (names.includes('itviec_profile_preset')) {
    value = entry.presetValue ?? null;
    origin = 'from your ITviec profile';
    if (required && (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0))) {
      missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'cv-apply cannot fill this required field.' });
    }
  } else if (names.includes('itviec_unchecked')) {
    value = false;
    origin = 'left-empty';
  } else if (names.includes('itviec_english')) {
    value = entry.resolvedValue ?? null;
    origin = entry.resolvedOrigin || 'saved English answer';
    if (required && (value === null || value === undefined || value === '')) {
      missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'cv-apply cannot fill this required field.' });
    }
  } else if (names.includes('first_name')) {
    applicantField = true;
    value = applicant ? applicant.firstName : null;
    origin = 'applicant';
  } else if (names.includes('last_name')) {
    applicantField = true;
    value = applicant ? applicant.lastName : null;
    origin = 'applicant';
  } else if (names.includes('name')) {
    applicantField = true;
    value = applicant
      ? (source === 'itviec' && typeof entry.presetValue === 'string' && entry.presetValue !== '' ? entry.presetValue : `${applicant.firstName} ${applicant.lastName}`)
      : null;
    origin = 'applicant';
  } else if (names.includes('email')) {
    applicantField = true;
    value = applicant ? applicant.email : null;
    origin = 'applicant';
  } else if (names.includes('phone')) {
    applicantField = true;
    value = applicant
      ? (typeof entry.presetValue === 'string' && entry.presetValue !== '' ? entry.presetValue : applicant.phone)
      : null;
    origin = 'applicant';
  } else if (names.includes('location')) {
    applicantField = true;
    value = applicant ? applicant.location : null;
    origin = 'applicant';
  } else if (names.includes('org')) {
    applicantField = true;
    value = applicant ? applicant.currentCompany : null;
    origin = 'applicant';
  } else if (required) {
    missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'cv-apply cannot fill this required field.' });
  }

  if (applicantField && required && applicant && value === null) {
    missing.push({ fieldKey: entry.fieldKey, questionId: null, label: entry.label, required: true, reason: 'The confirmed applicant details have no value for this field.' });
  }

  if (typeof value === 'string' && Number.isInteger(entry.maxLength) && entry.maxLength > 0) {
    const length = fieldTextLength(value, entry.maxLengthMode);
    if (length > entry.maxLength) {
      missing.push({
        fieldKey: entry.fieldKey,
        questionId: null,
        label: entry.label,
        required,
        code: FIELD_MAXLENGTH_CHECK,
        maxLength: entry.maxLength,
        length,
        reason: formatFieldMaxLengthMessage(entry.label, length, entry.maxLength),
      });
    }
  }

  return {
    section: 'standard',
    fieldKey: entry.fieldKey,
    label: entry.label,
    kind: entry.kind,
    required,
    value,
    origin,
    ...(Array.isArray(entry.options) && entry.options.length > 0 ? { options: entry.options } : {}),
    ...(Number.isInteger(entry.maxLength) && entry.maxLength > 0 ? { maxLength: entry.maxLength } : {}),
    ...(Number.isInteger(entry.maxLength) && entry.maxLength > 0 && typeof entry.maxLengthMode === 'string' && entry.maxLengthMode ? { maxLengthMode: entry.maxLengthMode } : {}),
  };
}

function questionFields(resolved, applicant, { allowAiDraft = true, allowDecline = true } = {}) {
  const fields = [];
  const missing = [];
  const pushOverMaxIfNeeded = (question, value) => {
    if (typeof value !== 'string' || !Number.isInteger(question.maxLength) || question.maxLength <= 0) return;
    const length = fieldTextLength(value, question.maxLengthMode);
    if (length > question.maxLength) {
      missing.push({
        fieldKey: question.fieldKey,
        questionId: question.questionId,
        label: question.label,
        required: question.required === true,
        code: FIELD_MAXLENGTH_CHECK,
        maxLength: question.maxLength,
        length,
        reason: formatFieldMaxLengthMessage(question.label, length, question.maxLength),
      });
    }
  };
  for (const question of resolved.questions) {
    const constraintMeta = {
      ...(Number.isInteger(question.maxLength) && question.maxLength > 0 ? { maxLength: question.maxLength } : {}),
      ...(Number.isInteger(question.maxLength) && question.maxLength > 0 && typeof question.maxLengthMode === 'string' && question.maxLengthMode ? { maxLengthMode: question.maxLengthMode } : {}),
      ...(Number.isInteger(question.maxItems) && question.maxItems > 0 ? { maxItems: question.maxItems } : {}),
      ...(typeof question.placeholder === 'string' && question.placeholder ? { placeholder: question.placeholder } : {}),
      ...(typeof question.dateHint === 'string' && question.dateHint ? { dateHint: question.dateHint } : {}),
    };
    if (question.answer.state === 'saved') {
      const aiDraft = question.answer.source === 'ai-draft';
      if (aiDraft && !allowAiDraft) {
        fields.push({
          section: 'question',
          fieldKey: question.fieldKey,
          questionId: question.questionId,
          label: question.label,
          kind: question.kind,
          required: question.required,
          value: null,
          origin: 'left-empty',
          ...constraintMeta,
        });
        if (question.required) {
          missing.push({
            fieldKey: question.fieldKey,
            questionId: question.questionId,
            label: question.label,
            required: true,
            reason: 'ai-draft-forbidden',
          });
        }
        continue;
      }
      fields.push({
        section: 'question',
        fieldKey: question.fieldKey,
        questionId: question.questionId,
        label: question.label,
        kind: question.kind,
        controlKind: question.controlKind ?? question.kind,
        required: question.required,
        value: question.answer.value,
        origin: aiDraft ? 'ai-draft' : question.answer.origin ?? 'question-bank',
        savedAt: question.answer.savedAt,
        scope: question.answer.scope,
        givenFor: question.answer.givenFor,
        ...(question.answer.standard ? { standard: question.answer.standard } : {}),
        ...(question.answer.startDate ? { startDate: question.answer.startDate } : {}),
        ...(aiDraft ? { draftable: question.draftable === true, description: typeof question.description === 'string' ? question.description : '' } : {}),
        ...constraintMeta,
      });
      if (question.required && question.kind === 'checkbox' && question.answer.value === false) {
        missing.push({
          fieldKey: question.fieldKey,
          questionId: question.questionId,
          label: question.label,
          required: true,
          reason: 'The form accepts this box only ticked, and the saved answer is no; cv-apply can apply only after the user answers yes.',
        });
      }
      pushOverMaxIfNeeded(question, question.answer.value);
      continue;
    }
    if (question.recheck === true && question.required === true) {
      continue;
    }
    if (question.category === 'link') {
      const linkUrl = matchApplicantLink(applicant, question.label);
      if (linkUrl) {
        fields.push({
          section: 'question',
          fieldKey: question.fieldKey,
          questionId: question.questionId,
          label: question.label,
          kind: question.kind,
          required: question.required,
          value: linkUrl,
          origin: 'applicant',
          ...constraintMeta,
        });
        pushOverMaxIfNeeded(question, linkUrl);
        continue;
      }
    }
    const decline = allowDecline && question.required && question.block === 'eeoc' ? declineOption(question) : null;
    if (decline !== null) {
      fields.push({
        section: 'question',
        fieldKey: question.fieldKey,
        questionId: question.questionId,
        label: question.label,
        kind: question.kind,
        required: true,
        value: decline,
        origin: 'eeo-decline',
        ...constraintMeta,
      });
      pushOverMaxIfNeeded(question, decline);
      continue;
    }
    fields.push({
      section: 'question',
      fieldKey: question.fieldKey,
      questionId: question.questionId,
      label: question.label,
      kind: question.kind,
      required: question.required,
      value: null,
      origin: 'left-empty',
      ...constraintMeta,
    });
    if (question.required) {
      missing.push({
        fieldKey: question.fieldKey,
        questionId: question.questionId,
        label: question.label,
        required: true,
        reason: question.answer.reason,
      });
    } else if (
      (question.kind === 'number' && (question.answer.reason === 'salary-single-amount-required' || question.answer.reason === 'number-value-required'))
      || (question.kind === 'date' && question.answer.reason === 'date-value-required')
    ) {
      missing.push({
        fieldKey: question.fieldKey,
        questionId: question.questionId,
        label: question.label,
        required: false,
        reason: question.answer.reason,
      });
    }
  }
  return { fields, missing };
}

function greenhousePageReason(job, route, page) {
  if (!page || typeof page !== 'object') {
    return `The saved form of ${job.id} was read before cv-apply checked which Greenhouse job board serves this job; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
  }
  if (page.region !== 'us' && page.region !== 'eu') {
    let host = null;
    try {
      host = typeof page.url === 'string' ? new URL(page.url).hostname : null;
    } catch {
      host = null;
    }
    return host
      ? `Greenhouse sends applicants for ${job.id} to the company's own careers site (${host}), where cv-apply does not fill forms; apply to this job on that page.`
      : `Greenhouse did not say where the job page of ${job.id} is, so cv-apply does not fill its form; apply to this job on its own page.`;
  }
  if (page.region !== (greenhouseRegionOfUrl(route.url) ?? 'us')) {
    return `The saved form of ${job.id} belongs to another Greenhouse job board than the job's saved link; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
  }
  return null;
}

function resolveLinkedInFormOrNull(home, jobId, routeId, { now, timeZone } = {}) {
  try {
    return resolveForm(home, jobId, { routeId, now, timeZone }) ?? null;
  } catch (err) {
    if (err instanceof UserError) return null;
    throw err;
  }
}

const ITVIEC_SENSITIVE_CATEGORIES = new Set(['eeo', 'background', 'legal']);

function buildFields({ home, job, route, applicant, pdf, itviecContext = null, allowLinkedinOwnEmail = false, now, timeZone }) {
  if (route.source === 'itviec' && isItviecAttendedContext(itviecContext)) {
    let resolved;
    try {
      resolved = resolveForm(home, job.id, { routeId: route.id });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return {
        form: { known: false, unread: true, onScreen: true, source: 'itviec', reason: err.message },
        formGate: { gate: 'form', ok: false, reason: err.message },
        fields: [],
        missing: [],
        onScreenOnly: [],
      };
    }
    const readFromValid = typeof resolved.readFrom === 'string'
      ? validateItviecSameJobUrl(resolved.readFrom, itviecContext.url, { allowConfirmation: false })
      : null;
    if (resolved.source !== 'itviec' || resolved.formUrl !== itviecContext.url || !readFromValid) {
      const reason = `The saved ITviec form of ${job.id} does not match the selected ITviec job URL.`;
      return {
        form: { known: false, onScreen: true, source: 'itviec', reason },
        formGate: { gate: 'form', ok: false, reason },
        fields: [],
        missing: [],
        onScreenOnly: [],
      };
    }
    const hasRestrictedSensitive = resolved.questions.some(
      (q) => ITVIEC_SENSITIVE_CATEGORIES.has(q.category) || q.block === 'eeoc',
    );
    if (hasRestrictedSensitive) {
      const reason = `The ITviec form of ${job.id} includes diversity, background-check, or legal-consent questions that cv-apply refuses to read, save, or fill.`;
      return {
        form: { known: false, onScreen: true, source: 'itviec', reason },
        formGate: { gate: 'form', ok: false, reason },
        fields: [],
        missing: [],
        onScreenOnly: [],
      };
    }
    const fields = [];
    const missing = [];
    for (const entry of resolved.standard) {
      fields.push(fillStandardField(entry, { applicant, pdf, missing, source: resolved.source }));
    }
    let rawFieldByKey = new Map();
    try {
      const rawForm = loadForm(home, resolved.routeJobId ?? route.id ?? job.id);
      if (Array.isArray(rawForm?.fields)) {
        rawFieldByKey = new Map(rawForm.fields.filter((f) => f && f.fieldKey).map((f) => [f.fieldKey, f]));
      }
    } catch {}
    const enrichedResolved = {
      ...resolved,
      questions: (Array.isArray(resolved.questions) ? resolved.questions : []).map((q) => {
        const raw = rawFieldByKey.get(q?.fieldKey);
        if (!raw) return q;
        return {
          ...q,
          ...(Number.isInteger(raw.maxLength) && raw.maxLength > 0 ? { maxLength: raw.maxLength } : {}),
          ...(Number.isInteger(raw.maxItems) && raw.maxItems > 0 ? { maxItems: raw.maxItems } : {}),
        };
      }),
    };
    const questions = questionFields(enrichedResolved, applicant, { allowAiDraft: false, allowDecline: false });
    fields.push(...questions.fields);
    missing.push(...questions.missing);
    for (const entry of resolved.onScreenOnly) {
      if (entry.required === true) {
        missing.push({
          fieldKey: entry.fieldKey ?? null,
          questionId: null,
          label: entry.label,
          required: true,
          reason: `on-screen-only: ${entry.reason}`,
        });
      }
    }
    return {
      form: {
        known: true,
        onScreen: true,
        source: 'itviec',
        formUrl: resolved.formUrl,
        readFrom: readFromValid,
        fetchedAt: resolved.fetchedAt,
        counts: resolved.counts,
      },
      formGate: { gate: 'form', ok: true, reason: null },
      fields,
      missing,
      onScreenOnly: resolved.onScreenOnly,
    };
  }
  if (route.source === 'linkedin') {
    const resolved = resolveLinkedInFormOrNull(home, job.id, route.id, { now, timeZone });
    const emailLabel = linkedInContactLabel({ label: resolved?.contactLabels?.email }, LINKEDIN_CONTACT_LABELS.email[0]);
    const phoneLabel = linkedInContactLabel({ label: resolved?.contactLabels?.phone }, LINKEDIN_CONTACT_LABELS.phone[0]);
    const rawOwnEmail = typeof resolved?.linkedinOwnEmail === 'string' ? resolved.linkedinOwnEmail.trim() : '';
    const ownEmail = allowLinkedinOwnEmail === true
      && isValidLinkedInEmail(rawOwnEmail)
      && (!applicant?.email || rawOwnEmail.toLowerCase() !== String(applicant.email).trim().toLowerCase())
      ? rawOwnEmail
      : null;
    const emailStandardField = ownEmail
      ? { section: 'standard', fieldKey: 'linkedin-email', label: emailLabel, kind: 'single-choice', required: true, value: ownEmail, origin: LINKEDIN_OWN_EMAIL_ORIGIN, note: LINKEDIN_OWN_EMAIL_NOTE }
      : { section: 'standard', fieldKey: 'linkedin-email', label: emailLabel, kind: 'single-choice', required: true, value: applicant ? applicant.email : null, origin: 'applicant' };
    const standard = [
      { section: 'standard', fieldKey: 'resume', label: 'Resume', kind: 'file', required: true, value: pdf ? pdf.name : null, origin: 'cv-pdf' },
      emailStandardField,
      { section: 'standard', fieldKey: 'linkedin-phone', label: phoneLabel, kind: 'text', required: false, value: applicant ? applicant.phone ?? null : null, origin: 'applicant' },
    ];
    const formGate = route.easyApply === true || (route.easyApply === null && route.origin === 'manual')
      ? { gate: 'form', ok: true, reason: null }
      : { gate: 'form', ok: false, reason: 'cv-apply applies on LinkedIn only to Easy Apply jobs; this job has no Easy Apply button saved from its job page.' };
    if (!resolved) {
      return {
        form: {
          known: false,
          unread: true,
          progress: 'unread',
          onScreen: true,
          source: 'linkedin',
          reason: 'LinkedIn Easy Apply questions are known only in the dialog; apply fill reads them first, then the plan lists them.',
          next: `Show this plan to the user, then run apply fill ${job.id} to read the Easy Apply questions without uploading or filling anything.`,
        },
        formGate,
        fields: standard,
        missing: [],
        onScreenOnly: [],
      };
    }
    const questions = questionFields(resolved, applicant);
    const hasEmailQuestion = resolved.questions.some((q) => q.fieldKey === 'linkedin-email');
    const ownEmailFormFields = ownEmail && !hasEmailQuestion
      ? { linkedinOwnEmail: true, linkedinOwnEmailNote: LINKEDIN_OWN_EMAIL_NOTE }
      : {};
    const progress = resolved.progress ?? { state: 'partial', complete: false, legacy: true, needs: 'continue', step: null, unsavable: false, updatedAt: resolved.fetchedAt ?? null, completedAt: null };
    if (progress.state !== 'complete') {
      const reason = progress.legacy
        ? 'This saved LinkedIn Easy Apply form has no completion record; user-approved continuation must verify it to Review.'
        : progress.needs === 'needs-cv'
          ? 'LinkedIn Easy Apply needs a CV upload or selection to advance; continuing requires user approval.'
          : progress.needs === 'needs-answer'
            ? 'LinkedIn Easy Apply needs answers for open questions; answer them and get user approval to continue.'
            : 'LinkedIn Easy Apply is only partially read; continuing requires user approval.';
      return {
        form: {
          known: false,
          progress: 'partial',
          legacy: progress.legacy === true,
          needs: progress.needs ?? 'continue',
          step: progress.step ?? null,
          unsavable: progress.unsavable === true,
          onScreen: true,
          source: 'linkedin',
          ...(ownEmail ? { linkedinOwnEmail: true, linkedinOwnEmailNote: LINKEDIN_OWN_EMAIL_NOTE } : {}),
          formUrl: resolved.formUrl,
          readFrom: resolved.readFrom,
          fetchedAt: resolved.fetchedAt,
          updatedAt: progress.updatedAt ?? null,
          counts: resolved.counts,
          reason,
          next: resolved.next,
        },
        formGate,
        fields: [...standard, ...questions.fields],
        missing: questions.missing,
        onScreenOnly: [],
      };
    }
    if (resolved.shape === LINKEDIN_ONE_PAGE_SHAPE) {
      const onePageStandard = [
        ...(!hasEmailQuestion ? [emailStandardField] : []),
        { section: 'standard', fieldKey: 'linkedin-phone', label: phoneLabel, kind: 'text', required: false, value: applicant ? applicant.phone ?? null : null, origin: 'applicant' },
      ];
      return {
        form: {
          known: true,
          progress: 'complete',
          shape: LINKEDIN_ONE_PAGE_SHAPE,
          onePageContactOnly: true,
          noCv: true,
          noCvNotice: LINKEDIN_ONE_PAGE_NO_CV_NOTICE,
          onScreen: true,
          source: 'linkedin',
          ...ownEmailFormFields,
          formUrl: resolved.formUrl,
          readFrom: resolved.readFrom,
          fetchedAt: resolved.fetchedAt,
          updatedAt: progress.updatedAt ?? null,
          completedAt: progress.completedAt ?? null,
          counts: resolved.counts,
        },
        formGate,
        fields: [...onePageStandard, ...questions.fields],
        missing: questions.missing,
        onScreenOnly: [],
      };
    }
    if (resolved.shape === LINKEDIN_ONE_PAGE_RESUME_SHAPE) {
      const onePageResumeStandard = [
        { section: 'standard', fieldKey: 'resume', label: 'Resume', kind: 'file', required: true, value: pdf ? pdf.name : null, origin: 'cv-pdf' },
        ...(!hasEmailQuestion ? [emailStandardField] : []),
        { section: 'standard', fieldKey: 'linkedin-phone', label: phoneLabel, kind: 'text', required: false, value: applicant ? applicant.phone ?? null : null, origin: 'applicant' },
      ];
      return {
        form: {
          known: true,
          progress: 'complete',
          shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
          onePageWithResume: true,
          onScreen: true,
          source: 'linkedin',
          ...ownEmailFormFields,
          formUrl: resolved.formUrl,
          readFrom: resolved.readFrom,
          fetchedAt: resolved.fetchedAt,
          updatedAt: progress.updatedAt ?? null,
          completedAt: progress.completedAt ?? null,
          counts: resolved.counts,
        },
        formGate,
        fields: [...onePageResumeStandard, ...questions.fields],
        missing: questions.missing,
        onScreenOnly: [],
      };
    }
    return {
      form: {
        known: true,
        progress: 'complete',
        onScreen: true,
        source: 'linkedin',
        ...(ownEmail ? { linkedinOwnEmail: true, linkedinOwnEmailNote: LINKEDIN_OWN_EMAIL_NOTE } : {}),
        formUrl: resolved.formUrl,
        readFrom: resolved.readFrom,
        fetchedAt: resolved.fetchedAt,
        updatedAt: progress.updatedAt ?? null,
        completedAt: progress.completedAt ?? null,
        counts: resolved.counts,
      },
      formGate,
      fields: [...standard, ...questions.fields],
      missing: questions.missing,
      onScreenOnly: [],
    };
  }

  const legacyEuGreenhouse = route.source === 'greenhouse' && String(route.sourceId).startsWith('eu-');
  const parsedSource = route.source === 'lever' || route.source === 'ashby' || (route.source === 'greenhouse' && !legacyEuGreenhouse);
  if (!parsedSource) {
    return {
      form: {
        known: false,
        onScreen: true,
        reason: 'This form is known only on screen; the site adapter reads every field before anything is filled.',
      },
      formGate: legacyEuGreenhouse
        ? { gate: 'form', ok: false, reason: LEGACY_EU_GREENHOUSE }
        : { gate: 'form', ok: true, reason: null },
      fields: [
        { section: 'standard', fieldKey: 'resume', label: 'Resume/CV', kind: 'file', required: true, value: pdf ? pdf.name : null, origin: 'cv-pdf' },
        { section: 'standard', fieldKey: 'first_name', label: 'First Name', kind: 'text', required: true, value: applicant ? applicant.firstName : null, origin: 'applicant' },
        { section: 'standard', fieldKey: 'last_name', label: 'Last Name', kind: 'text', required: true, value: applicant ? applicant.lastName : null, origin: 'applicant' },
        { section: 'standard', fieldKey: 'email', label: 'Email', kind: 'text', required: true, value: applicant ? applicant.email : null, origin: 'applicant' },
        { section: 'standard', fieldKey: 'phone', label: 'Phone', kind: 'text', required: false, value: applicant ? applicant.phone : null, origin: 'applicant' },
        { section: 'standard', fieldKey: 'location', label: 'Location', kind: 'text', required: false, value: applicant ? applicant.location : null, origin: 'applicant' },
        { section: 'standard', fieldKey: 'org', label: 'Current company', kind: 'text', required: false, value: applicant ? applicant.currentCompany : null, origin: 'applicant' },
      ],
      missing: [],
      onScreenOnly: [],
    };
  }

  let resolved;
  try {
    resolved = resolveForm(home, job.id, { routeId: route.id });
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    let unread = false;
    try {
      loadForm(home, route.id, { missingJobId: job.id });
    } catch (loadErr) {
      if (loadErr instanceof UserError && loadErr.message.includes('has not read the application form')) {
        unread = true;
      }
    }
    return {
      form: { known: false, ...(unread ? { unread: true } : {}), reason: err.message },
      formGate: { gate: 'form', ok: false, reason: `Read the form first with apply questions ${job.id}${formRouteFlag(job, route)}. ${err.message}` },
      fields: [],
      missing: [],
      onScreenOnly: [],
    };
  }

  if (route.source === 'greenhouse' && resolved.standard.filter((entry) => entry.fieldKey === 'location').length > 1) {
    const reason = `The saved form of ${job.id} lists the location more than once; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
    return {
      form: { known: false, reason },
      formGate: { gate: 'form', ok: false, reason },
      fields: [],
      missing: [],
      onScreenOnly: [],
    };
  }

  if (route.source === 'greenhouse' && resolved.onScreenOnly.some((entry) => entry && !entry.fieldKey && entry.reason === OLD_DEMOGRAPHIC_REASON)) {
    const reason = `The saved form of ${job.id} was read before cv-apply could fill its diversity questions; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
    return {
      form: { known: false, reason },
      formGate: { gate: 'form', ok: false, reason },
      fields: [],
      missing: [],
      onScreenOnly: [],
    };
  }

  let destinationReason = null;
  if (route.source === 'greenhouse') {
    if (resolved.source !== 'greenhouse' || (typeof resolved.board === 'string' && typeof route.board === 'string' && resolved.board.toLowerCase() !== route.board.toLowerCase())) {
      destinationReason = `The saved form of ${job.id} belongs to another Greenhouse job board than the job's saved link; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
    } else {
      destinationReason = greenhousePageReason(job, route, resolved.page);
    }
  } else {
    let expectedUrl = null;
    let resolvedUrl = null;
    try {
      expectedUrl = formTarget(route).pageUrl;
      if (typeof resolved.formUrl === 'string') {
        const parsed = identifyJobUrl(resolved.formUrl);
        if (parsed.source === route.source) resolvedUrl = parsed.url;
      }
    } catch {}
    if (resolved.source !== route.source || !expectedUrl || resolvedUrl !== expectedUrl) {
      const label = SOURCES[route.source]?.label ?? route.source;
      destinationReason = `The saved form of ${job.id} belongs to another ${label} job link than the job's saved link; read it again with apply questions ${job.id}${formRouteFlag(job, route)}.`;
    }
  }
  if (destinationReason) {
    return {
      form: { known: false, reason: destinationReason },
      formGate: { gate: 'form', ok: false, reason: destinationReason },
      fields: [],
      missing: [],
      onScreenOnly: [],
    };
  }

  const fields = [];
  const missing = [];

  for (const entry of resolved.standard) {
    fields.push(fillStandardField(entry, { applicant, pdf, missing, source: resolved.source }));
  }

  const questions = questionFields(resolved, applicant);
  fields.push(...questions.fields);
  missing.push(...questions.missing);

  for (const entry of resolved.onScreenOnly) {
    if (entry.required === true) {
      missing.push({
        fieldKey: entry.fieldKey ?? null,
        questionId: null,
        label: entry.label,
        required: true,
        reason: `on-screen-only: ${entry.reason}`,
      });
    }
  }

  return {
    form: {
      known: true,
      onScreen: false,
      source: resolved.source,
      formUrl: resolved.formUrl,
      readFrom: resolved.readFrom,
      fetchedAt: resolved.fetchedAt,
      counts: resolved.counts,
    },
    formGate: { gate: 'form', ok: true, reason: null },
    fields,
    missing,
    onScreenOnly: resolved.onScreenOnly,
  };
}

const WORK_TYPE_WORDS = { onsite: 'on-site', hybrid: 'hybrid', remote: 'remote' };

function workTypeConflictReason(job, next = 'before applying') {
  return workTypeConflictMessage(job, next);
}

function workTypeRevisionOf(job) {
  return Number.isInteger(job?.workTypeRevision) && job.workTypeRevision >= 0 ? job.workTypeRevision : 0;
}

export function evaluateWorkType(job, profile, { allowUnknown = false, allowFirmLimits = false, description = null } = {}) {
  const overrideWarn = workTypeOverrideWarning(job);
  const joinWarn = (msg) => [overrideWarn, msg].filter(Boolean).join(' ') || null;
  if (job?.workTypeConflict === true) return { reason: workTypeConflictReason(job), warning: null };
  const limits = normalizeFirmLimits(profile);
  if (!limits.workType) return { reason: null, warning: overrideWarn };
  const wanted = Array.isArray(profile?.search?.workTypes) ? profile.search.workTypes : [];
  if (wanted.length === 0) return { reason: null, warning: overrideWarn };
  const check = evaluateWorkTypeLimit(job, profile, limits, { description });
  if (check.status === 'pass' || check.status === 'not-set') return { reason: null, warning: overrideWarn };
  const list = wanted.map((type) => WORK_TYPE_WORDS[type] ?? type).join(' or ');
  if (check.status === 'unknown') {
    if (check.observed !== null && check.observed !== undefined) {
      return { reason: null, warning: joinWarn(check.reason) };
    }
    if (allowFirmLimits) {
      return {
        reason: null,
        warning: joinWarn('Continuing past firm work type limit: this job\'s work type is unknown; check the job page before applying.'),
      };
    }
    if (allowUnknown && !limits.workTypeExplicit) {
      return {
        reason: null,
        warning: joinWarn(`The search profile wants ${list} jobs, and this job's work type is not saved; check the job page before applying.`),
      };
    }
    return { reason: check.reason, warning: overrideWarn };
  }
  if (allowFirmLimits) {
    if (!wanted.includes(job.workType)) {
      return {
        reason: null,
        warning: joinWarn(`Continuing past firm work type limit: the search profile wants ${list} jobs, but this job is ${WORK_TYPE_WORDS[job.workType] ?? job.workType}.`),
      };
    }
    return {
      reason: null,
      warning: joinWarn(`Continuing past firm work type limit: ${check.reason}`),
    };
  }
  return { reason: check.reason, warning: overrideWarn };
}

export function workTypeMismatch(job, profile, { allowUnknown = false } = {}) {
  return evaluateWorkType(job, profile, { allowUnknown }).reason;
}

export function assertPlanWorkTypeCurrent(plan, job) {
  if (job?.workTypeConflict === true) {
    throw sendStopError('materials-changed', workTypeConflictReason(job, `and run apply prepare ${job.id} again`));
  }
  const hasWorkType = plan && typeof plan === 'object' && Object.hasOwn(plan, 'workType');
  const hasRevision = plan && typeof plan === 'object' && Number.isInteger(plan.workTypeRevision) && plan.workTypeRevision >= 0;
  if (!hasWorkType || !hasRevision) {
    throw sendStopError('materials-changed', `The apply plan for ${job.id} has no work type snapshot; run apply prepare ${job.id} again.`);
  }
  const currentWorkType = job.workType ?? null;
  if (plan.workType !== currentWorkType || plan.workTypeRevision !== workTypeRevisionOf(job)) {
    throw sendStopError('materials-changed', `The job's work type changed since the apply plan was prepared; run apply prepare ${job.id} again.`);
  }
}

function isScheduledEnv() {
  return process.env.CV_APPLY_SCHEDULED_RUN === '1' || process.env.CV_APPLY_SCHEDULED_CHECK === '1';
}

export function evaluateSharedGates({
  home,
  config,
  profilesDoc,
  jobsDoc,
  appsDoc,
  pendingDoc,
  job,
  allowSameCompany = false,
  now,
  timeZone,
  allowUnknownWorkType = false,
  allowFirmLimits = false,
  allowGapApproval = false,
  handoffHint = false,
  pdfSizeCheck = null,
  extraIdentityKeys = [],
  inboxApproval = null,
  needsJobCopy = true,
  priorities = undefined,
  site = null,
  allowUserPick = false,
}) {
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const profile = job.selectedProfileId ? profiles.find((item) => item && item.id === job.selectedProfileId) ?? null : null;

  let jobReason = null;
  if (job.status === 'applied') jobReason = `${job.id} is already marked applied.`;
  else if (job.status === 'closed') jobReason = `${job.id} is closed.`;
  else if (job.status !== 'potential' || !job.selectedProfileId) jobReason = `Shortlist the job first with job select ${job.id} --profile <id>.`;
  else if (!profile) jobReason = `The selected search profile "${job.selectedProfileId}" is not in profiles.json.`;

  const description = home ? readDescriptionText(home, job) : null;
  const resolvedPriorities = priorities !== undefined ? priorities : (home ? readPriorities(home) : null);
  const applicant = applicantOf(config);
  const workType = evaluateWorkType(job, profile, { allowUnknown: allowUnknownWorkType, allowFirmLimits, description });
  const firmLimits = evaluateFirmLimits({
    job,
    profile,
    description,
    priorities: resolvedPriorities,
    applicantLocation: applicant?.location ?? null,
    now,
    timeZone,
    allowUnknownWorkType,
    allowFirmLimits,
    site,
  });

  const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
  const gapResult = allowGapApproval === true && job?.gapApproval
    ? validateGapApproval({
        home,
        job,
        profile,
        decision: resolvedCv.decision,
        firmLimits,
        description,
      })
    : null;
  const activeGapApproval = gapResult?.valid ? gapResult.approval : null;
  const userPickResult = allowUserPick === true && job?.userPick
    ? validateUserPick({
        home,
        config,
        jobsDoc,
        appsDoc,
        pendingDoc,
        job,
        profile,
        decision: resolvedCv.decision,
        firmLimits,
        description,
        now,
        timeZone,
      })
    : { active: false, valid: false, expired: false, reason: null, pick: null, coveredKeys: new Set() };
  const activeUserPick = userPickResult.valid ? userPickResult.pick : null;
  const cv = cvDecisionGate(job, profile, {
    home,
    profilesDoc,
    decision: resolvedCv.decision,
    gapApproval: activeGapApproval,
  });

  const handoffSuffix = ' Pass --allow-firm-limits only after the user knowingly chooses to continue.';
  const workTypeReason = workType.reason && handoffHint === true && !allowFirmLimits && job?.workTypeConflict !== true
    ? `${workType.reason}${handoffSuffix}`
    : workType.reason;

  const acceptsSalaryUnknown = Boolean(activeGapApproval?.acceptedRules?.some((r) => r.key === 'salary'))
    || Boolean(allowUserPick === true && activeUserPick && userPickResult.coveredKeys.has('job-rule:salary'));
  const effectiveNonWorkTypeBlocking = acceptsSalaryUnknown
    ? firmLimits.nonWorkTypeBlocking.filter((item) => !(item.dimension === 'salary' && item.status === 'unknown'))
    : firmLimits.nonWorkTypeBlocking;

  let firmLimitsReason = null;
  if (effectiveNonWorkTypeBlocking.length > 0 && !allowFirmLimits) {
    firmLimitsReason = effectiveNonWorkTypeBlocking.map((item) => item.reason).filter(Boolean).join(' ');
    if (handoffHint === true && firmLimitsReason) {
      firmLimitsReason = `${firmLimitsReason}${handoffSuffix}`;
    }
  }
  if (gapResult?.active && !gapResult.valid && gapResult.reason) {
    firmLimitsReason = firmLimitsReason ? `${firmLimitsReason} ${gapResult.reason}` : gapResult.reason;
  }
  const firmLimitsGate = { gate: 'firm-limits', ok: firmLimitsReason === null, reason: firmLimitsReason };

  const firmLimitWarnings = [];
  if (allowFirmLimits && firmLimits.overridden) {
    for (const item of firmLimits.nonWorkTypeBlocking) {
      if (item.reason) firmLimitWarnings.push(`Continuing past firm ${item.dimension} limit: ${item.reason}`);
    }
    if (workType.warning) firmLimitWarnings.push(workType.warning);
  }
  if (activeGapApproval) {
    if (activeGapApproval.acceptedSkills.length > 0) {
      firmLimitWarnings.push(`Using one-job gap approval (${activeGapApproval.approvedAt}) for missing must-have skills: ${activeGapApproval.acceptedSkills.join(', ')}.`);
    }
    if (activeGapApproval.acceptedRules.length > 0) {
      firmLimitWarnings.push(`Using one-job gap approval (${activeGapApproval.approvedAt}) for unknown rule results: ${activeGapApproval.acceptedRules.map((r) => r.key).join(', ')}.`);
    }
  }
  if (workType.warning && !firmLimitWarnings.includes(workType.warning)) {
    firmLimitWarnings.push(workType.warning);
  }
  const reviewWarningChecks = new Set(['level', 'workRights', 'presence', 'jobRules'].flatMap((name) => {
    const check = firmLimits.checks?.[name];
    if (!check?.firm || check.status !== 'unknown') return [];
    if (name === 'jobRules' && Array.isArray(check.unknowns) && check.unknowns.length > 0) {
      return check.unknowns.map((item) => item.reason).filter(Boolean).map((reason) => `Check with the user: ${reason}`);
    }
    return check.reason ? [`Check with the user: ${check.reason}`] : [];
  }));
  for (const item of firmLimits.reviewWarnings ?? []) {
    if (reviewWarningChecks.has(item)) firmLimitWarnings.push(item);
  }
  const firmLimitAssumptions = firmLimits.assumptions;

  const jobCompanyKey = companyKey(job.company);
  let blocklistReason = null;
  if (!jobCompanyKey) {
    blocklistReason = 'The job has no company name cv-apply can check.';
  } else {
    const blocked = (Array.isArray(config.companyBlocklist) ? config.companyBlocklist : []).find((name) => {
      const key = companyKey(name);
      return key && key === jobCompanyKey;
    });
    if (blocked) blocklistReason = `Company "${job.company}" matches "${blocked}" on the company blocklist.`;
  }

  const keySet = new Set(identityKeys(job));
  for (const extra of Array.isArray(extraIdentityKeys) ? extraIdentityKeys : []) {
    if (typeof extra === 'string' && extra) keySet.add(extra);
  }
  const keys = [...keySet];
  const taken = takenKeys(jobsDoc, appsDoc, pendingDoc);
  let dupMatch = null;
  for (const key of keys) {
    const found = taken.get(key);
    if (found) {
      dupMatch = found;
      break;
    }
  }
  const duplicateReason = dupMatch
    ? dupMatch.kind === 'pending'
      ? `This job already has a pending submit (${dupMatch.jobId}).`
      : `This job already has an application (${dupMatch.jobId}).`
    : null;

  let companyReason = null;
  if (!allowSameCompany) {
    if (!jobCompanyKey) {
      companyReason = 'The job has no company name cv-apply can check.';
    } else {
      const todayLocal = localDateOf(now, timeZone);
      const jobsMap = jobsDoc && jobsDoc.jobs && typeof jobsDoc.jobs === 'object' ? jobsDoc.jobs : {};
      const checkRecent = (entries, dateField) => {
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (!entry || typeof entry !== 'object') continue;
          const date = typeof entry[dateField] === 'string' && DATE_PATTERN.test(entry[dateField]) ? entry[dateField] : null;
          if (!date) continue;
          const name = entry.company ?? jobsMap[entry.jobId]?.company ?? null;
          if (companyKey(name) !== jobCompanyKey) continue;
          const diff = daysBetween(date, todayLocal);
          if (diff >= 0 && diff < SAME_COMPANY_DAYS) {
            return { jobId: entry.jobId, date };
          }
        }
        return null;
      };
      const recent = checkRecent(pendingDoc?.pending, 'localDate') ?? checkRecent(appsDoc?.applications, 'appliedDate');
      if (recent) {
        companyReason = `Already applied to ${job.company} (${recent.jobId} on ${recent.date}) within the last ${SAME_COMPANY_DAYS} days; pass --allow-same-company to override.`;
      }
    }
  }

  const rulesPass = jobReason === null && workTypeReason === null && firmLimitsReason === null && cv.ok
    && blocklistReason === null && duplicateReason === null && companyReason === null
    && !(allowFirmLimits && firmLimits.overridden);
  const copyOn = jobCopySettings(config).enabledAt !== null;
  const hasJobCopyObj = Boolean(job?.jobCopy && typeof job.jobCopy === 'object' && !Array.isArray(job.jobCopy));
  const shouldCheckCopy = copyOn || hasJobCopyObj;
  const boundAccount = shouldCheckCopy && !inboxApproval && home ? readAppsSync(appsDoc).accountEmail : null;
  const standing = boundAccount ? readStandingInboxApproval(home, boundAccount, job.id) : null;
  const approval = inboxApproval
    ? { cvId: inboxApproval.cvId, cvVersion: inboxApproval.cvVersion ?? null, verified: true }
    : standing
      ? { cvId: standing.cvId, cvVersion: standing.cvVersion ?? null, verified: false }
      : null;
  const copy = shouldCheckCopy
    ? jobCopyState({ config, job, profile, approval, rulesPass, needed: needsJobCopy })
    : { required: false, profile, reason: null, issue: null };
  const pdfResult = pdfInfo(home, copy.profile, applicant);
  const pdf = pdfResult.ok ? pdfResult.pdf : null;
  const pdfBytes = pdf ? (Number.isSafeInteger(pdf.bytes) ? pdf.bytes : statSync(join(home, pdf.file)).size) : 0;
  const pdfReason = copy.reason ?? (
    !pdfResult.ok
      ? pdfResult.reason
      : typeof pdfSizeCheck === 'function'
        ? pdfSizeCheck(pdfBytes)
        : null
  );

  return {
    profile: copy.profile,
    applicant,
    pdf,
    pdfBytes,
    keys,
    description,
    cvDecision: resolvedCv.decision,
    cvDecisionRecomputed: resolvedCv.recomputed,
    gapApproval: activeGapApproval,
    userPick: activeUserPick,
    userPickResult,
    jobCopyIssue: copy.issue,
    workTypeWarning: workType.warning,
    firmLimits,
    firmLimitsGate,
    firmLimitWarnings,
    firmLimitAssumptions,
    jobGate: { gate: 'job', ok: jobReason === null, reason: jobReason },
    workTypeGate: { gate: 'worktype', ok: workTypeReason === null, reason: workTypeReason },
    cvGate: { gate: 'cv', ok: cv.ok, reason: cv.reason },
    pdfGate: { gate: 'pdf', ok: pdfReason === null, reason: pdfReason },
    applicantGate: { gate: 'applicant', ok: applicant !== null, reason: applicant ? null : 'Confirm the applicant details first with applicant set.' },
    blocklistGate: { gate: 'blocklist', ok: blocklistReason === null, reason: blocklistReason },
    duplicateGate: { gate: 'duplicate', ok: duplicateReason === null, reason: duplicateReason },
    companyGate: { gate: 'company', ok: companyReason === null, reason: companyReason },
  };
}

function normalizeUrlForMatch(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

export function evaluateUnattendedCvAndRuleGates({
  home,
  config = null,
  jobsDoc = null,
  appsDoc = null,
  pendingDoc = null,
  job,
  profile,
  cvDecision,
  firmLimits,
  description = null,
  now = new Date().toISOString(),
  timeZone = systemTimeZone(),
  isInboxRemote = false,
} = {}) {
  const userPickResult = !isInboxRemote && job?.userPick
    ? validateUserPick({
        home,
        config,
        jobsDoc,
        appsDoc,
        pendingDoc,
        job,
        profile,
        decision: cvDecision,
        firmLimits,
        description,
        now,
        timeZone,
      })
    : { active: false, valid: false, expired: false, reason: null, pick: null, coveredKeys: new Set() };
  const userPick = userPickResult.valid ? userPickResult.pick : null;

  let cvAutoIssue = null;
  if (!isInboxRemote) {
    const overlap = cvDecision && typeof cvDecision.overlapPercent === 'number' ? cvDecision.overlapPercent : null;
    const missingMustHaves = Array.isArray(cvDecision?.missingMustHaves) ? cvDecision.missingMustHaves : [];
    const genericOnlyOk = isGenericOnlyReview(cvDecision);
    const matchPercentCovered = Boolean(
      userPick
      && userPickResult.coveredKeys.has('cv:match-percent')
      && cvDecision?.action === 'use'
      && missingMustHaves.length === 0
      && overlap !== null
      && overlap >= CV_MATCH_THRESHOLD_PERCENT
      && overlap < UNATTENDED_MATCH_PERCENT,
    );
    const genericCovered = Boolean(
      userPick
      && userPickResult.coveredKeys.has('cv:generic-only')
      && genericOnlyOk,
    );

    const choiceCovered = Boolean(
      userPick
      && userPickResult.coveredKeys.has('cv:choice')
      && isChoiceOnlyReview(cvDecision)
      && userPick.cvId === cvDecision.cvId,
    );

    if (cvDecision?.unverifiedExternalCandidate === true) {
      cvAutoIssue = 'Unattended sending paused for review: The saved external candidate match could not be verified against the current local profile and CV revision; refresh with cv decide or apply to this job with the user.';
    } else if (overlap === null || overlap < UNATTENDED_MATCH_PERCENT) {
      if (!matchPercentCovered) {
        cvAutoIssue = `Unattended sending needs a CV match of ${UNATTENDED_MATCH_PERCENT}% or more; the saved match is ${overlap ?? 0}%.`;
      }
    }
    if (!cvAutoIssue && cvDecision?.needsReview === true && !genericCovered && !choiceCovered) {
      const reasons = Array.isArray(cvDecision.reviewReasons) && cvDecision.reviewReasons.length > 0
        ? cvDecision.reviewReasons.join(' ')
        : 'The CV match needs human review.';
      cvAutoIssue = `Unattended sending paused for review: ${reasons} Apply to this job with the user.`;
    }
    if (cvAutoIssue && userPickResult.active && !userPickResult.valid && userPickResult.reason) {
      cvAutoIssue = `${cvAutoIssue} (User pick no longer counts: ${userPickResult.reason})`;
    }
  }

  let unknownRulesIssue = null;
  let unknownsCoveredByPick = false;
  if (firmLimits?.hasUnknown) {
    const uncoveredReasons = [];
    for (const item of Array.isArray(firmLimits.unknowns) ? firmLimits.unknowns : []) {
      if (!item || typeof item !== 'object') continue;
      if (item.dimension === 'salary') {
        if (!isInboxRemote && userPick && userPickResult.coveredKeys.has('job-rule:salary')) {
          continue;
        }
        if (item.reason) uncoveredReasons.push(item.reason);
        continue;
      }
      if (item.dimension === 'jobRules') {
        const subUnknowns = Array.isArray(item.unknowns) ? item.unknowns : [];
        if (subUnknowns.length === 0) {
          if (item.reason) uncoveredReasons.push(item.reason);
          continue;
        }
        for (const sub of subUnknowns) {
          const ruleId = typeof sub?.ruleId === 'string' ? sub.ruleId : String(sub?.ruleId ?? '');
          const key = `job-rule:${ruleId}:${sub?.dimension}`;
          if (!isInboxRemote && userPick && userPickResult.coveredKeys.has(key)) {
            continue;
          }
          if (sub?.reason) uncoveredReasons.push(sub.reason);
        }
        continue;
      }
      if (item.reason) uncoveredReasons.push(item.reason);
    }
    if (uncoveredReasons.length > 0) {
      unknownRulesIssue = `Unattended sending paused for review: ${uncoveredReasons.join(' ')}`;
      if (!isInboxRemote && userPickResult.active && !userPickResult.valid && userPickResult.reason) {
        unknownRulesIssue = `${unknownRulesIssue} (User pick no longer counts: ${userPickResult.reason})`;
      }
    } else if (!isInboxRemote && userPick) {
      unknownsCoveredByPick = true;
    }
  }

  return {
    userPickResult,
    userPick,
    cvAutoIssue,
    unknownRulesIssue,
    unknownsCoveredByPick,
  };
}

function evaluateSourceReason({ config, route, mode, itviecContext = null }) {
  const hasItviecContext = itviecContext !== null && itviecContext !== undefined;
  const label = SOURCES[route.source]?.label ?? route.source;
  const apply = applySettings(config);
  const sourceSwitch = listApplySources(config).find((item) => item.source === route.source);
  if (route.source === 'itviec' && hasItviecContext) {
    const itviecEntry = config?.sources?.itviec;
    const expectedMode = isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted';
    if (!itviecEntry || typeof itviecEntry !== 'object' || typeof itviecEntry.enabledAt !== 'string' || Number.isNaN(Date.parse(itviecEntry.enabledAt))) {
      return 'ITviec is turned off; turn it on with source on itviec before applying on ITviec.';
    }
    if (expectedMode === 'auto') {
      if (
        !apply.itviecUnattended
        || typeof apply.itviecUnattended.enabledAt !== 'string'
        || Number.isNaN(Date.parse(apply.itviecUnattended.enabledAt))
        || typeof apply.itviecUnattended.riskAcceptedAt !== 'string'
        || Number.isNaN(Date.parse(apply.itviecUnattended.riskAcceptedAt))
      ) {
        return 'Unattended ITviec applying is off; turn it on with apply itviec-unattended on --accept-risk.';
      }
      return null;
    }
    if (typeof itviecEntry.applyRiskAcceptedAt !== 'string' || Number.isNaN(Date.parse(itviecEntry.applyRiskAcceptedAt))) {
      return 'Attended ITviec applying needs --accept-risk first.';
    }
    return null;
  }
  if (!APPLY_SOURCES.includes(route.source)) {
    return `cv-apply cannot send applications for ${label} jobs.`;
  }
  if (!sourceSwitch || !sourceSwitch.on) {
    return `Applying on ${label} is off; the user turns it on with apply on ${route.source}.`;
  }
  if (route.source === 'linkedin') {
    if (apply.linkedinOff) {
      return `LinkedIn applying was switched off after a ${apply.linkedinOff.reason} notice at ${apply.linkedinOff.at}; only the user can turn it on again with apply on linkedin --accept-risk.`;
    }
    if (!apply.linkedinApplyRiskAcceptedAt) {
      return 'LinkedIn applying needs --accept-risk; turn it on with apply on linkedin --accept-risk.';
    }
    if (!config.browser || !config.browser.signedInAt) {
      return "Sign in to LinkedIn in cv-apply's own browser first (setup step 5); cv-apply applies on LinkedIn only from that window.";
    }
  }
  void mode;
  return null;
}

function questionsGateReason(missing) {
  const items = Array.isArray(missing) ? missing : [];
  const overMax = items.filter((item) => item.code === FIELD_MAXLENGTH_CHECK);
  const otherRequiredMissing = items.filter((item) => item.required && item.code !== FIELD_MAXLENGTH_CHECK);
  if (overMax.length === 0 && otherRequiredMissing.length === 0) return null;
  const parts = [];
  if (overMax.length > 0) {
    parts.push(overMax.map((item) => item.reason).join(' '));
  }
  if (otherRequiredMissing.length > 0) {
    parts.push(`${otherRequiredMissing.length} required ${otherRequiredMissing.length === 1 ? 'field or question needs' : 'fields or questions need'} an answer or cannot be filled automatically.`);
  }
  return parts.join(' ');
}

export function evaluateUnattendedGates({
  home,
  config,
  profilesDoc,
  jobsDoc,
  appsDoc,
  pendingDoc,
  job,
  route,
  shared = null,
  allowSameCompany = false,
  now,
  timeZone,
  ignorePacing = false,
  ignorePageBudget = false,
  minLinkedInPages = 1,
  isInboxRemote = false,
  inboxApproval = null,
  itviecContext = null,
  formBundle = null,
  priorities = undefined,
  pdfSizeCheck = null,
  needsJobCopy = true,
}) {
  const resolvedShared = shared ?? evaluateSharedGates({
    home,
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    job,
    allowSameCompany,
    now,
    timeZone,
    allowUnknownWorkType: false,
    allowFirmLimits: false,
    allowGapApproval: false,
    pdfSizeCheck,
    inboxApproval,
    needsJobCopy,
    priorities,
    site: route.source,
    allowUserPick: !isInboxRemote,
  });

  const cvAndRules = evaluateUnattendedCvAndRuleGates({
    home,
    config,
    jobsDoc,
    appsDoc,
    pendingDoc,
    job,
    profile: resolvedShared.profile,
    cvDecision: resolvedShared.cvDecision,
    firmLimits: resolvedShared.firmLimits,
    description: resolvedShared.description,
    now,
    timeZone,
    isInboxRemote,
  });

  const apply = applySettings(config);
  const isItviecUnattended = route.source === 'itviec' && (itviecContext === null || isItviecUnattendedContext(itviecContext));
  const hold = heldEntry(pendingDoc, resolvedShared.keys);
  const verifiedIds = new Set(verifiedJobIds(job));
  const unknownBlocks = formBundle
    ? (Array.isArray(formBundle.onScreenOnly) ? formBundle.onScreenOnly : []).filter((entry) => !entry || !entry.fieldKey)
    : [];
  const aiDrafts = formBundle
    ? (Array.isArray(formBundle.fields) ? formBundle.fields : []).filter((field) => field.origin === 'ai-draft')
    : [];
  const unsafeDrafts = aiDrafts.filter((field) => field.draftable !== true || field.scope !== 'never' || (field.givenFor !== job.id && !verifiedIds.has(field.givenFor)) || mentionsSensitive(field.description ?? ''));
  const draftLabels = (list) => list.map((field) => field.label).join(', ').slice(0, 300);
  const declined = formBundle
    ? (Array.isArray(formBundle.fields) ? formBundle.fields : []).filter((field) => field.origin === 'eeo-decline')
    : [];
  const incompatibleNumber = formBundle
    ? (Array.isArray(formBundle.missing) ? formBundle.missing : []).filter((item) => !item.required && (item.reason === 'salary-single-amount-required' || item.reason === 'number-value-required'))
    : [];
  const incompatibleDate = formBundle
    ? (Array.isArray(formBundle.missing) ? formBundle.missing : []).filter((item) => !item.required && item.reason === 'date-value-required')
    : [];
  const remoteSend = isInboxRemote ? inboxSettings(config).remoteSend : null;
  const itviecEntry = config?.sources?.itviec;
  const itviecSourceOn = Boolean(itviecEntry && typeof itviecEntry === 'object' && typeof itviecEntry.enabledAt === 'string' && !Number.isNaN(Date.parse(itviecEntry.enabledAt)));
  const itviecAutoOn = Boolean(
    apply.itviecUnattended
    && typeof apply.itviecUnattended.enabledAt === 'string'
    && !Number.isNaN(Date.parse(apply.itviecUnattended.enabledAt))
    && typeof apply.itviecUnattended.riskAcceptedAt === 'string'
    && !Number.isNaN(Date.parse(apply.itviecUnattended.riskAcceptedAt)),
  );

  let unattendedReason = null;
  if (formBundle?.form?.onePageContactOnly === true) {
    unattendedReason = isInboxRemote
      ? 'This LinkedIn Easy Apply form is a single Contact info page with no CV step and no Review page, so remote sending for approved inbox jobs stops on it; apply to this job in a watched run so the user can review it and type send.'
      : 'This LinkedIn Easy Apply form is a single Contact info page with no CV step and no Review page, so unattended sending stops on it; apply to this job in a watched run so the user can review it and type send.';
  } else if (formBundle?.form?.onePageWithResume === true) {
    unattendedReason = isInboxRemote
      ? 'This LinkedIn Easy Apply form is a single page with no Review page, so remote sending for approved inbox jobs stops on it; apply to this job in a watched run so the user can review it and type send.'
      : 'This LinkedIn Easy Apply form is a single page with no Review page, so unattended sending stops on it; apply to this job in a watched run so the user can review it and type send.';
  } else if (isItviecUnattended && !itviecSourceOn) {
    unattendedReason = 'ITviec is turned off; turn it on with source on itviec before running apply itviec-unattended.';
  } else if (isItviecUnattended && !itviecAutoOn) {
    unattendedReason = 'Unattended ITviec applying is off; turn it on with apply itviec-unattended on --accept-risk.';
  } else if (!isItviecUnattended && !isInboxRemote && !apply.unattended) {
    unattendedReason = 'Unattended sending is off; the user turns it on with apply unattended on --accept-risk.';
  } else if (isInboxRemote && !remoteSend) {
    unattendedReason = 'Remote sending for approved inbox jobs is off; the user turns it on with inbox remote-send on --accept-risk.';
  } else if (isInboxRemote && inboxApproval?.unstoreableForRemote) {
    unattendedReason = 'This job uses an answer that CVBuilderKit cannot store, so remote sending refuses it; prepare without --inbox-remote.';
  } else if (route.source === 'ashby') {
    unattendedReason = 'cv-apply sends Ashby applications only after the user types send.';
  } else if (route.source === 'greenhouse' && (route.region ?? greenhouseRegionOfUrl(route.url)) === 'eu') {
    unattendedReason = "cv-apply sends applications on Greenhouse's EU job boards only after the user types send.";
  } else if (formBundle && formBundle.form.known !== true) {
    if (route.source === 'linkedin') {
      const flag = assistedRouteFlag(home, config, job, route);
      unattendedReason = formBundle.form.progress === 'partial'
        ? `cv-apply sends a LinkedIn job unattended only after its Easy Apply form is completely read to the Review page; this saved form is partial${formBundle.form.legacy ? ' (legacy unmarked save)' : ''}. With the user, answer any open questions (question list --job ${job.id}${flag}), run apply prepare ${job.id}${flag}, and only with their approval run apply fill ${job.id} --approve-plan <planSha256> until it completes.`
        : `cv-apply sends a LinkedIn job unattended only after apply fill read its Easy Apply questions; with the user, run apply prepare ${job.id}${flag} and apply fill ${job.id}, then answer the questions it saved.`;
    } else {
      unattendedReason = 'cv-apply sends unattended only to Greenhouse and Lever forms it has read with apply questions.';
    }
  } else if (formBundle && unknownBlocks.length > 0) {
    unattendedReason = `The form has questions cv-apply can only see on screen (${unknownBlocks.map((entry) => entry?.label || 'unnamed').join(', ').slice(0, 300)}); apply to this job with the user.`;
  } else if (formBundle && declined.length > 0) {
    unattendedReason = `${declined.length === 1 ? 'A required diversity (EEO) question on this form has' : `${declined.length} required diversity (EEO) questions on this form have`} no saved answer (${draftLabels(declined)}); cv-apply picks the form's decline option only when the user sends, so save the user's own answers, such as "I don't wish to answer" for every job, or apply to this job with the user.`;
  } else if (formBundle && incompatibleNumber.length > 0) {
    unattendedReason = `${incompatibleNumber.length === 1 ? 'An optional number-only question on this form has' : `${incompatibleNumber.length} optional number-only questions on this form have`} a saved answer that does not fit one number (${incompatibleNumber.map((item) => item.label).join(', ').slice(0, 300)}); ask the user for one number or apply to this job with the user.`;
  } else if (formBundle && incompatibleDate.length > 0) {
    unattendedReason = `${incompatibleDate.length === 1 ? 'An optional date question on this form has' : `${incompatibleDate.length} optional date questions on this form have`} a saved answer that is not a calendar date (${incompatibleDate.map((item) => item.label).join(', ').slice(0, 300)}); ask the user for a date or apply to this job with the user.`;
  } else if (allowSameCompany) {
    unattendedReason = 'Applying to the same company again within 30 days needs the user\'s send; prepare it without --unattended.';
  } else if (cvAndRules.cvAutoIssue) {
    unattendedReason = cvAndRules.cvAutoIssue;
  } else if (formBundle && unsafeDrafts.length > 0) {
    unattendedReason = `${unsafeDrafts.length === 1 ? 'An AI-written answer on this form is' : `${unsafeDrafts.length} AI-written answers on this form are`} not a free-text answer written for this job on a question that asks nothing sensitive (${draftLabels(unsafeDrafts)}); cv-apply never sends such an answer unattended, so apply to this job with the user.`;
  } else if (formBundle && aiDrafts.length > 0 && isItviecUnattended) {
    unattendedReason = `Unattended ITviec applying never sends AI-written answers (${draftLabels(aiDrafts)}); save your own answer or apply with the user.`;
  } else if (formBundle && aiDrafts.length > 0 && !apply.unattended?.aiAnswers) {
    unattendedReason = `${aiDrafts.length === 1 ? 'An answer on this form is an AI-written draft' : `${aiDrafts.length} answers on this form are AI-written drafts`} (${draftLabels(aiDrafts)}); cv-apply sends an AI-written answer unattended only while AI answers are on, which only the user turns on with apply unattended ai-answers on --accept-risk, so apply to this job with the user.`;
  } else if (hold) {
    unattendedReason = isItviecUnattended
      ? `cv-apply stopped on ${job.id} at ${hold.at} (${hold.kind}: ${hold.reason}) and left it for the user; apply with the user, or clear the hold with apply itviec-unattended retry ${job.id}.`
      : `cv-apply stopped on this job at ${hold.at} (${hold.kind}: ${hold.reason}) and left it for the user; apply to it with the user, or let unattended sending try it again with apply unattended retry ${job.id}.`;
  } else if (cvAndRules.unknownRulesIssue) {
    unattendedReason = cvAndRules.unknownRulesIssue;
  } else if (resolvedShared.jobCopyIssue) {
    unattendedReason = resolvedShared.jobCopyIssue;
  }

  const limits = allowance({
    config,
    limits: normalizeLimits(pendingDoc?.limits),
    records: submittedRecords(appsDoc?.applications, pendingDoc?.pending),
    source: route.source,
    now,
    timeZone,
    ignorePacing,
    ignorePageBudget,
    minLinkedInPages,
    itviecContext,
  });

  const sourceReason = isItviecUnattended && itviecContext === null
    ? null
    : evaluateSourceReason({ config, route, mode: 'auto', itviecContext });
  const questionsReason = formBundle ? questionsGateReason(formBundle.missing) : null;

  const gates = [
    resolvedShared.jobGate,
    ...(isItviecUnattended ? [] : [{ gate: 'source', ok: sourceReason === null, reason: sourceReason }]),
    resolvedShared.workTypeGate,
    resolvedShared.firmLimitsGate,
    resolvedShared.cvGate,
    resolvedShared.pdfGate,
    resolvedShared.applicantGate,
    resolvedShared.blocklistGate,
    resolvedShared.duplicateGate,
    resolvedShared.companyGate,
    ...(formBundle ? [formBundle.formGate, { gate: 'questions', ok: questionsReason === null, reason: questionsReason }] : []),
    { gate: 'limits', ok: limits.ok, reason: limits.ok ? null : limits.reasons.join(' ') },
    { gate: 'unattended', ok: unattendedReason === null, reason: unattendedReason },
  ];

  return {
    shared: resolvedShared,
    sourceReason,
    unattendedReason,
    userPick: cvAndRules.userPick,
    userPickResult: cvAndRules.userPickResult,
    cvAutoIssue: cvAndRules.cvAutoIssue,
    unknownRulesIssue: cvAndRules.unknownRulesIssue,
    unknownsCoveredByPick: cvAndRules.unknownsCoveredByPick,
    limits,
    gates,
  };
}

export function evaluateGates({ home, config, profilesDoc, jobsDoc, appsDoc, pendingDoc, job, allowSameCompany = false, mode = 'assisted', now, timeZone, ignorePacing = false, ignorePageBudget = false, route = null, preferredRouteId = null, inboxApproval = null, priorities = undefined, itviecContext = null, scheduledRun = isScheduledEnv(), allowGapApproval = false }) {
  const hasItviecContext = itviecContext !== null && itviecContext !== undefined;
  const canUseGapApproval = mode === 'assisted' && !hasItviecContext && !inboxApproval?.remoteSend && !scheduledRun;
  const isInboxRemote = Boolean(inboxApproval && inboxApproval.remoteSend === true);
  void allowGapApproval;
  let activeRoute;
  if (hasItviecContext) {
    const expectedMode = isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted';
    assertItviecAttendedContext(itviecContext, { jobId: job.id, mode: expectedMode });
    if (mode !== expectedMode || inboxApproval) {
      throw new UserError(
        expectedMode === 'auto'
          ? 'Unattended ITviec applying only supports auto mode without job inbox approval.'
          : 'Attended ITviec applying only supports assisted mode without job inbox approval.',
      );
    }
    const matched = jobRoutes(job).find((entry) => (
      entry.id === itviecContext.routeId
      && entry.source === 'itviec'
      && parseItviecCanonicalJobUrl(entry.url)?.url === itviecContext.url
    )) ?? null;
    if (!matched) {
      throw new UserError(`Job ${job.id} has no canonical ITviec route matching the attended ITviec session.`);
    }
    activeRoute = matched;
  } else {
    activeRoute = selectApplyRoute(job, {
      config,
      mode,
      route,
      preferredRouteId,
      isRouteRejected: isGreenhouseFormUnsupported(home),
    });
  }
  const resolvedLinkedIn = activeRoute.source === 'linkedin' ? resolveLinkedInFormOrNull(home, job.id, activeRoute.id, { now, timeZone }) : null;
  const needsJobCopy = !(jobCopySettings(config).enabledAt !== null && activeRoute.source === 'linkedin' && (resolvedLinkedIn === null || resolvedLinkedIn.shape === LINKEDIN_ONE_PAGE_SHAPE));
  const shared = evaluateSharedGates({
    home,
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    job,
    allowSameCompany,
    now,
    timeZone,
    allowUnknownWorkType: false,
    allowFirmLimits: false,
    allowGapApproval: canUseGapApproval,
    pdfSizeCheck: (pdfBytes) => {
      if (activeRoute.source === 'linkedin' && pdfBytes >= LINKEDIN_MAX_PDF_BYTES) {
        return `LinkedIn takes CV files under 2 MB; this PDF is ${(pdfBytes / 1048576).toFixed(1)} MB.`;
      }
      if (activeRoute.source === 'itviec' && pdfBytes > ITVIEC_MAX_PDF_BYTES) {
        return `ITviec takes CV files up to 3 MB; this PDF is ${(pdfBytes / 1048576).toFixed(1)} MB.`;
      }
      return null;
    },
    inboxApproval,
    needsJobCopy,
    priorities,
    site: activeRoute.source,
    allowUserPick: mode === 'auto' && !isInboxRemote,
  });
  const { profile, applicant, pdf } = shared;
  const apply = applySettings(config);
  const sourceReason = evaluateSourceReason({ config, route: activeRoute, mode, itviecContext });

  const formBundle = buildFields({ home, job, route: activeRoute, applicant, pdf, itviecContext, allowLinkedinOwnEmail: Boolean(apply.linkedinOwnEmail), now, timeZone });
  const questionsReason = questionsGateReason(formBundle.missing);

  let inboxReason = null;
  if (inboxApproval) {
    const appsSync = readAppsSync(appsDoc);
    if (!inboxApproval.applicationId || !inboxApproval.revision) {
      inboxReason = 'The CVBuilderKit job inbox approval is incomplete; run inbox verify again.';
    } else if (!appsSync.accountEmail || inboxApproval.accountEmail !== appsSync.accountEmail) {
      inboxReason = 'The confirmed CVBuilderKit account does not match the verified job inbox approval; run inbox verify again.';
    } else if (!profile || inboxApproval.cvId !== profile.cvId) {
      inboxReason = 'The chosen CV changed since the job inbox approval was verified; run inbox verify again.';
    } else if (normalizeUrlForMatch(inboxApproval.jobUrl) !== normalizeUrlForMatch(activeRoute.url ?? job.url ?? null)) {
      inboxReason = 'The job URL changed since the job inbox approval was verified; run inbox verify again.';
    }
  }

  const minLinkedInPages = activeRoute.source === 'linkedin'
    ? (formBundle.form?.known === true && formBundle.form?.progress === 'complete' ? 1 : 2)
    : 1;

  let unattendedResult = null;
  let limits;
  if (mode === 'auto') {
    unattendedResult = evaluateUnattendedGates({
      home,
      config,
      profilesDoc,
      jobsDoc,
      appsDoc,
      pendingDoc,
      job,
      route: activeRoute,
      shared,
      allowSameCompany,
      now,
      timeZone,
      ignorePacing,
      ignorePageBudget,
      minLinkedInPages,
      isInboxRemote,
      inboxApproval,
      itviecContext,
      formBundle,
      priorities,
      needsJobCopy,
    });
    limits = unattendedResult.limits;
  } else {
    if (scheduledRun === true && formBundle.form?.onePageContactOnly === true) {
      formBundle.formGate = {
        gate: 'form',
        ok: false,
        reason: 'This LinkedIn Easy Apply form is a single Contact info page with no CV step and no Review page; the daily run stops on it. Apply to this job in a watched run so the user can review it and type send.',
      };
    } else if (scheduledRun === true && formBundle.form?.onePageWithResume === true) {
      formBundle.formGate = {
        gate: 'form',
        ok: false,
        reason: 'This LinkedIn Easy Apply form is a single page with no Review page; the daily run stops on it. Apply to this job in a watched run so the user can review it and type send.',
      };
    }
    limits = allowance({
      config,
      limits: normalizeLimits(pendingDoc?.limits),
      records: submittedRecords(appsDoc?.applications, pendingDoc?.pending),
      source: activeRoute.source,
      now,
      timeZone,
      ignorePacing,
      ignorePageBudget,
      minLinkedInPages,
      itviecContext,
    });
  }

  const gates = [
    shared.jobGate,
    { gate: 'source', ok: sourceReason === null, reason: sourceReason },
    shared.workTypeGate,
    shared.firmLimitsGate,
    shared.cvGate,
    shared.pdfGate,
    shared.applicantGate,
    shared.blocklistGate,
    shared.duplicateGate,
    shared.companyGate,
    formBundle.formGate,
    { gate: 'questions', ok: questionsReason === null, reason: questionsReason },
    { gate: 'limits', ok: limits.ok, reason: limits.ok ? null : limits.reasons.join(' ') },
  ];
  if (inboxApproval) gates.push({ gate: 'inbox', ok: inboxReason === null, reason: inboxReason });
  if (mode === 'auto') gates.push({ gate: 'unattended', ok: unattendedResult.unattendedReason === null, reason: unattendedResult.unattendedReason });

  return {
    gates,
    ready: gates.every((gate) => gate.ok),
    route: activeRoute,
    profile,
    pdf,
    applicant,
    form: formBundle.form,
    fields: formBundle.fields,
    missing: formBundle.missing,
    onScreenOnly: formBundle.onScreenOnly,
    limits,
    firmLimits: shared.firmLimits,
    workTypeWarning: shared.workTypeWarning,
    firmLimitWarnings: shared.firmLimitWarnings,
    cvDecision: shared.cvDecision,
    cvDecisionRecomputed: shared.cvDecisionRecomputed,
    gapApproval: shared.gapApproval,
    userPick: mode === 'auto' ? (unattendedResult?.userPick ?? null) : null,
    userPickResult: mode === 'auto' ? (unattendedResult?.userPickResult ?? null) : null,
    cvAutoBlocked: mode === 'auto' ? Boolean(unattendedResult?.cvAutoIssue) : false,
    unattendedUnknownsCovered: mode === 'auto' ? Boolean(unattendedResult?.unknownsCoveredByPick) : false,
    jobCopyIssue: shared.jobCopyIssue,
  };
}

const GATE_FAILURE_CODES = Object.freeze({
  limits: 'sending-limit',
  duplicate: 'duplicate',
  company: 'duplicate',
  source: 'site-off',
  blocklist: 'company-blocked',
  job: 'materials-changed',
  worktype: 'materials-changed',
  cv: 'materials-changed',
  pdf: 'materials-changed',
  applicant: 'materials-changed',
  form: 'materials-changed',
  questions: 'materials-changed',
  inbox: 'materials-changed',
});

export function gateFailureCode(gates) {
  if (!Array.isArray(gates)) return 'check-not-passed';
  for (const gate of gates) {
    if (!gate || gate.ok) continue;
    return Object.hasOwn(GATE_FAILURE_CODES, gate.gate) ? GATE_FAILURE_CODES[gate.gate] : 'check-not-passed';
  }
  return 'check-not-passed';
}

function claimList(pendingDoc) {
  return Array.isArray(pendingDoc?.claims) ? pendingDoc.claims.filter((c) => c && typeof c === 'object') : [];
}

function claimKeys(claim) {
  return [...new Set([claim?.jobId, ...(Array.isArray(claim?.identityKeys) ? claim.identityKeys : [])].filter((k) => typeof k === 'string' && k))];
}

function isBackedByOpenPending(pendingDoc, claim) {
  const openPending = Array.isArray(pendingDoc?.pending) ? pendingDoc.pending : [];
  if (openPending.length === 0) return false;
  const cKeys = new Set(claimKeys(claim));
  return openPending.some((p) => {
    if (!p || typeof p !== 'object') return false;
    const pKeys = [p.jobId, p.routeJobId, ...(Array.isArray(p.identityKeys) ? p.identityKeys : [])];
    return pKeys.some((k) => cKeys.has(k));
  });
}

function isClaimActive(pendingDoc, claim) {
  if (!claim || typeof claim !== 'object') return false;
  if (claim.status !== 'submitted') return true;
  return isBackedByOpenPending(pendingDoc, claim);
}

function findClaimForKeys(pendingDoc, keys) {
  const keySet = new Set(Array.isArray(keys) ? keys : []);
  return claimList(pendingDoc).find((claim) => isClaimActive(pendingDoc, claim) && claimKeys(claim).some((k) => keySet.has(k))) ?? null;
}

function assertNoConflictingClaim(pendingDoc, keys, { runId = null, lockId = null } = {}, labelJobId = '') {
  const claim = findClaimForKeys(pendingDoc, keys);
  if (!claim) return;
  const ownerDiffers = claim.status === 'submitted'
    || (claim.runId && claim.runId !== runId)
    || (claim.lockId && claim.lockId !== lockId)
    || (!runId && !lockId);
  if (ownerDiffers) {
    throw new UserError(`Another run already claimed the send for ${labelJobId || claim.jobId || 'this job'}; never send the same job twice.`);
  }
}

export function prepareApply(home, jobId, { allowSameCompany = false, unattended = false, inboxApproved = false, inboxRemote = false, allowGapApproval = false, scheduledRun = isScheduledEnv(), route = null, runId = null, now = new Date().toISOString(), timeZone = systemTimeZone(), itviecContext = null } = {}) {
  if (inboxRemote === true && unattended === true) {
    throw new UserError('Pass either --unattended or --inbox-remote, not both.');
  }
  const hasItviecContext = itviecContext !== null && itviecContext !== undefined;
  if (allowGapApproval === true && (unattended === true || inboxRemote === true || scheduledRun || hasItviecContext)) {
    throw new UserError('One-job gap approvals are allowed only on watched runs, never with --unattended, --inbox-remote, scheduled runs, or ITviec.');
  }
  const cleanRunId = normalizeRunId(runId);
  const useInbox = inboxApproved === true || inboxRemote === true;
  const id = requireJobId(jobId);
  if (hasItviecContext) {
    const expectedMode = isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted';
    if (expectedMode === 'auto') {
      if (unattended !== true || useInbox || allowGapApproval === true || allowSameCompany === true || scheduledRun) {
        throw new UserError('Unattended ITviec applying requires unattended mode and forbids job inbox, gap approvals, same-company override, and scheduled runs.');
      }
    } else if (unattended === true || useInbox) {
      throw new UserError('Attended ITviec applying does not support --unattended or job inbox.');
    }
    assertItviecAttendedContext(itviecContext, { jobId: id, runId: cleanRunId, mode: expectedMode });
  }
  const mode = unattended === true || inboxRemote === true ? 'auto' : 'assisted';
  return withLock(home, () => {
    if (hasItviecContext) {
      const held = readApplyLock(home, now);
      if (!held || held.jobId !== id || held.runId !== itviecContext.runId || held.lockId !== itviecContext.lockId) {
        throw new UserError(`ITviec apply prepare requires the active owned apply lock for ${id}.`);
      }
    } else {
      assertNoApplyLock(home, now);
    }
    pruneHandoff({ home, now });
    assertNoOpenBrowserApply(home);
    const config = readDocument(home, 'config');
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const job = findJob(jobsDoc, id);
    assertNoConflictingClaim(pendingDoc, identityKeys(job), { runId: cleanRunId, lockId: hasItviecContext ? itviecContext.lockId : null }, job.id);
    const appsSync = readAppsSync(appsDoc);
    let inboxApproval = null;
    if (useInbox) {
      if (!appsSync.accountEmail) {
        throw new UserError(`Applications are not bound to a CVBuilderKit account yet; bind an account first, then run inbox verify ${job.id}.`);
      }
      const verified = readVerifiedInboxApproval(home, appsSync.accountEmail, job.id);
      if (!verified) {
        throw new UserError(`No verified CVBuilderKit job inbox approval is saved for ${job.id}; run inbox verify ${job.id} first.`);
      }
      inboxApproval = { ...verified, remoteSend: inboxRemote === true };
    }
    const evaluation = evaluateGates({
      home,
      config,
      profilesDoc,
      jobsDoc,
      appsDoc,
      pendingDoc,
      job,
      allowSameCompany,
      mode,
      now,
      timeZone,
      ignorePacing: true,
      route: hasItviecContext ? itviecContext.routeId : route,
      inboxApproval,
      itviecContext,
      scheduledRun,
      allowGapApproval,
    });
    if (evaluation.cvDecisionRecomputed && evaluation.cvDecision) {
      job.cvDecision = evaluation.cvDecision;
      writeDocument(home, 'jobs', jobsDoc);
    }
    const activeCv = evaluation.cvDecision ?? job.cvDecision ?? null;
    const plan = {
      schemaVersion: SCHEMA_VERSION,
      kind: 'apply-plan',
      jobId: job.id,
      ...(cleanRunId ? { runId: cleanRunId } : {}),
      accountEmail: appsSync.accountEmail,
      source: evaluation.route.source,
      title: job.title ?? null,
      company: job.company ?? null,
      url: evaluation.route.url ?? job.url ?? null,
      route: publicRoute(evaluation.route),
      ...(route ? { routePinned: true } : {}),
      ...(inboxApproval ? { inboxApproval } : {}),
      ...(evaluation.gapApproval ? { gapApproval: evaluation.gapApproval } : {}),
      ...(evaluation.userPick ? { userPick: evaluation.userPick } : {}),
      location: job.location ?? null,
      workType: job.workType ?? null,
      workTypeRevision: workTypeRevisionOf(job),
      mode,
      allowSameCompany: allowSameCompany === true,
      preparedAt: now,
      profile: evaluation.profile
        ? {
            id: evaluation.profile.id,
            cvId: evaluation.profile.cvId,
            cvTitle: evaluation.profile.cvTitle,
            basedOnCvId: evaluation.profile.basedOnCvId ?? null,
            ...(evaluation.profile.jobCopy ? { jobCopy: evaluation.profile.jobCopy } : {}),
          }
        : null,
      cvDecision: activeCv
        ? {
            action: activeCv.action,
            cvId: activeCv.cvId,
            profileId: activeCv.profileId ?? null,
            overlapPercent: activeCv.overlapPercent,
            matchedTags: activeCv.matchedTags ?? [],
            matchedSkills: activeCv.matchedSkills ?? [],
            missingTags: Array.isArray(activeCv.missingTags) ? activeCv.missingTags : (Array.isArray(activeCv.missingSkills) ? activeCv.missingSkills : []),
            missingSkills: activeCv.missingSkills ?? [],
            missingMustHaves: activeCv.missingMustHaves ?? [],
            unverifiedRequirements: activeCv.unverifiedRequirements ?? [],
            genericOnly: Boolean(activeCv.genericOnly),
            needsReview: Boolean(activeCv.needsReview),
            reviewReasons: activeCv.reviewReasons ?? [],
            ...(activeCv.choiceReason ? { choiceReason: activeCv.choiceReason } : {}),
            fitSummary: activeCv.fitSummary ?? null,
            rulesVersion: activeCv.rulesVersion ?? null,
            fingerprint: activeCv.fingerprint ?? null,
            decidedAt: activeCv.decidedAt,
          }
        : null,
      pdf: evaluation.pdf,
      applicant: evaluation.applicant,
      form: evaluation.form,
      fields: evaluation.fields,
      missing: evaluation.missing,
      onScreenOnly: evaluation.onScreenOnly,
      identityKeys: identityKeys(job),
      gates: evaluation.gates,
      firmLimits: evaluation.firmLimits,
      ready: evaluation.ready,
      nextAllowedAt: evaluation.limits.nextAllowedAt,
      note: 'Nothing has been sent. This plan only lists what cv-apply would fill; job titles, company names and question labels are text from the job site.',
    };
    const writtenBuffer = writePrivateJson(join(submissionDir(home, job.id), 'plan.json'), plan);
    const { appsChanged } = pruneSubmissions({ home, appsDoc, pendingDoc, now });
    if (appsChanged) writeDocument(home, 'applications', appsDoc);
    return {
      ...plan,
      planFile: `${submissionFolder(job.id)}/plan.json`,
      planSha256: sha256(writtenBuffer),
    };
  });
}

export function readyApply(home, { now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const priorities = readPriorities(home);
  const config = readDocument(home, 'config');
  const profilesDoc = readDocument(home, 'profiles');
  const jobsDoc = readDocument(home, 'jobs');
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const mode = applySettings(config).unattended ? 'auto' : 'assisted';
  const jobs = Object.values(jobsDoc.jobs ?? {}).filter((job) => job && job.status === 'potential' && job.selectedProfileId);
  const evaluated = jobs.map((job) => {
    const evaluation = evaluateGates({ home, config, profilesDoc, jobsDoc, appsDoc, pendingDoc, job, mode, now, timeZone, ignorePacing: true, priorities });
    return {
      job,
      row: {
        jobId: job.id,
        source: evaluation.route.source,
        route: publicRoute(evaluation.route),
        title: job.title ?? null,
        company: job.company ?? null,
        workType: job.workType ?? null,
        ready: evaluation.ready,
        blockers: evaluation.gates.filter((gate) => !gate.ok).map((gate) => ({ gate: gate.gate, reason: gate.reason })),
        questions: (Array.isArray(evaluation.missing) ? evaluation.missing : []).map((item) => ({ label: item.label ?? item.fieldKey ?? null, required: item.required === true, fieldKey: item.fieldKey ?? null })),
      },
    };
  });
  let report = evaluated.map((entry) => entry.row);
  if (priorities && Array.isArray(priorities.categories) && priorities.categories.length > 0) {
    const usedCounts = countPriorityUsedToday({
      priorities,
      applicationsDoc: appsDoc,
      pendingDoc,
      jobsDoc,
      now,
      timeZone,
    });
    const readyEntries = evaluated.filter((entry) => entry.row.ready);
    const notReadyEntries = evaluated.filter((entry) => !entry.row.ready);
    const alloc = allocateByPriority(readyEntries, {
      priorities,
      usedCounts,
      getJob: (entry) => entry.job,
      getSite: (entry) => entry.row.source,
    });
    const tryRows = [];
    const skippedReadyRows = [];
    for (const item of alloc.allocations) {
      item.item.row.priority = {
        category: item.category ? item.category.id : null,
        try: item.allocated,
        status: item.status,
        reason: item.reason,
      };
      if (item.allocated) tryRows.push(item.item.row);
      else skippedReadyRows.push(item.item.row);
    }
    const orderedNotReady = notReadyEntries
      .map((entry, index) => {
        const match = matchPriorityCategory(priorities, entry.job, { site: entry.row.source });
        entry.row.priority = {
          category: match ? match.category.id : null,
          try: false,
          status: 'not-ready',
          reason: null,
        };
        return { row: entry.row, matchIndex: match ? match.index : Infinity, index };
      })
      .sort((a, b) => (a.matchIndex - b.matchIndex) || (a.index - b.index))
      .map((entry) => entry.row);
    report = [...tryRows, ...skippedReadyRows, ...orderedNotReady];
  }
  const appsSync = readAppsSync(appsDoc);
  const unsyncedEntries = (Array.isArray(appsDoc.applications) ? appsDoc.applications : [])
    .filter((item) => item && typeof item.jobId === 'string' && !(typeof item.remoteId === 'string' && item.remoteId.trim()));
  const unsynced = unsyncedEntries.map((item) => item.jobId);
  const heldUnsynced = [];
  let readyUnsyncedCount = 0;
  for (const item of unsyncedEntries) {
    const owner = readEntryOwner(item, `Application "${item.jobId}"`);
    if (owner === null) {
      heldUnsynced.push({ jobId: item.jobId, accountEmail: null, reason: 'unowned' });
    } else if (appsSync.accountEmail === null) {
      heldUnsynced.push({ jobId: item.jobId, accountEmail: owner, reason: 'unbound' });
    } else if (owner !== appsSync.accountEmail) {
      heldUnsynced.push({ jobId: item.jobId, accountEmail: owner, reason: 'account-mismatch' });
    } else {
      readyUnsyncedCount += 1;
    }
  }
  const byGate = {};
  for (const entry of report) for (const blocker of entry.blockers) byGate[blocker.gate] = (byGate[blocker.gate] ?? 0) + 1;
  return {
    mode,
    ...(priorities ? { priorities: { enabled: true, fallback: priorities.fallback } } : {}),
    shortlisted: report.length,
    ready: report.filter((entry) => entry.ready).length,
    blockedByGate: byGate,
    unsynced: {
      count: unsynced.length,
      accountEmail: appsSync.accountEmail,
      readyCount: readyUnsyncedCount,
      heldCount: heldUnsynced.length,
      held: heldUnsynced.slice(0, 50),
      jobIds: unsynced.slice(0, 50),
      action: unsynced.length === 0
        ? null
        : 'These applications are not on CVBuilderKit yet. Before the run, call list_cvs to verify the CVBuilderKit connection and live account; when it fails with a sign-in error, start the CVBuilderKit sign-in yourself (the authenticate tool, then connector open) and ask the user only to finish it in their browser. Check ownership with apply account (passing the live account on stdin), leave held or mismatched entries for the user, and sync matching entries using apply sync <jobId>, record_job_application, and apply mark-synced <jobId> --remote-id <uuid>.',
    },
    jobs: report,
    note: 'Nothing was opened, filled, saved or sent. Job titles, company names and question labels are text from the job site.',
  };
}

export function assertLinkedInFormComplete(home, plan, job = null) {
  if (!plan || plan.source !== 'linkedin') return;
  if (!plan.form || plan.form.known !== true || plan.form.progress !== 'complete') {
    throw sendStopError('materials-changed', `The LinkedIn Easy Apply form in this apply plan for ${plan.jobId} is not complete; finish reading it to the Review page and run apply prepare ${plan.jobId} again.`);
  }
  const routeId = plan.route?.id ?? job?.id ?? plan.jobId;
  let form;
  try {
    form = loadForm(home, routeId, { missingJobId: plan.jobId });
  } catch (err) {
    if (err instanceof UserError) {
      throw sendStopError('materials-changed', `The saved LinkedIn Easy Apply form for ${plan.jobId} is missing or incomplete; finish reading it and run apply prepare ${plan.jobId} again.`);
    }
    throw err;
  }
  if (form.source !== 'linkedin' || linkedInFormProgress(form)?.state !== 'complete') {
    throw sendStopError('materials-changed', `The saved LinkedIn Easy Apply form for ${plan.jobId} is partial or unverified; finish reading it with user approval and run apply prepare ${plan.jobId} again.`);
  }
}

export function issueToken(home, { jobId, planSha256, screenSha256, screenshots, runId = null, now = new Date().toISOString(), itviecContext = null }) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const cleanRunId = normalizeRunId(runId);
  const hasItviecContext = itviecContext !== null && itviecContext !== undefined;
  return withLock(home, () => {
    const lock = readApplyLock(home, now);
    if (!lock || lock.jobId !== id) {
      throw new UserError(`No active apply lock is held for ${id}.`);
    }
    if (lock.runId !== null && cleanRunId !== null && cleanRunId !== lock.runId) {
      throw new UserError(`Another run (${lock.runId}) owns the active application for ${id}.`);
    }
    if (hasItviecContext) {
      assertItviecAttendedContext(itviecContext, {
        jobId: id,
        runId: cleanRunId ?? lock.runId,
        lockId: lock.lockId,
        mode: isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted',
      });
    }
    if (typeof planSha256 !== 'string' || !SHA256.test(planSha256)) {
      throw new UserError('planSha256 must be a 64-character hex SHA-256.');
    }
    if (typeof screenSha256 !== 'string' || !SHA256.test(screenSha256)) {
      throw new UserError('screenSha256 must be a 64-character hex SHA-256.');
    }
    if (hasItviecContext) {
      if (!Number.isInteger(screenshots) || screenshots !== 0) {
        throw new UserError('Attended ITviec DOM review requires screenshots to be 0.');
      }
    } else if (!Number.isInteger(screenshots) || screenshots < 1 || screenshots > MAX_REVIEW_SHOTS) {
      throw new UserError(`screenshots must be the number of review screenshots, from 1 to ${MAX_REVIEW_SHOTS}.`);
    }
    const planPath = join(submissionDir(home, id), 'plan.json');
    if (!existsSync(planPath)) {
      throw new UserError(`No apply plan found for ${id}; run apply prepare ${id} first.`);
    }
    const raw = readFileSync(planPath);
    if (sha256(raw) !== planSha256) {
      throw new UserError('The apply plan changed since it was prepared; run apply prepare again.');
    }
    const plan = JSON.parse(raw.toString('utf8'));
    if (plan.jobId !== id) {
      throw new UserError(`The apply plan is for ${plan.jobId}, not ${id}.`);
    }
    if (plan.runId && (cleanRunId ?? lock.runId) !== plan.runId) {
      throw new UserError(`The apply plan for ${id} belongs to run ${plan.runId}.`);
    }
    if (plan.ready !== true) {
      throw new UserError(`The apply plan for ${id} is not ready; resolve all failing gates first.`);
    }
    if (plan.source === 'itviec' || hasItviecContext) {
      const expectedMode = isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted';
      if (!hasItviecContext || plan.source !== 'itviec' || plan.mode !== expectedMode) {
        throw new UserError('ITviec send approvals can only be issued inside an active attended ITviec session.');
      }
      assertItviecAttendedContext(itviecContext, { jobId: id, runId: plan.runId ?? lock.runId, lockId: lock.lockId, url: plan.url, mode: expectedMode });
      const config = readDocument(home, 'config');
      const itviecEntry = config?.sources?.itviec;
      if (!itviecEntry || typeof itviecEntry.enabledAt !== 'string' || Number.isNaN(Date.parse(itviecEntry.enabledAt))) {
        throw new UserError('ITviec source is no longer enabled.');
      }
      if (expectedMode === 'auto') {
        if (!applySettings(config).itviecUnattended) {
          throw new UserError('Unattended ITviec applying is no longer enabled.');
        }
      } else if (typeof itviecEntry.applyRiskAcceptedAt !== 'string' || Number.isNaN(Date.parse(itviecEntry.applyRiskAcceptedAt))) {
        throw new UserError('ITviec source or attended applying consent is no longer enabled.');
      }
    }
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJob(jobsDoc, id);
    assertPlanWorkTypeCurrent(plan, job);
    const appsSync = readAppsSync(readDocument(home, 'applications'));
    if ((plan.accountEmail ?? null) !== appsSync.accountEmail) {
      throw new UserError('The confirmed CVBuilderKit account changed since the apply plan was prepared; run apply prepare again.');
    }
    assertLinkedInFormComplete(home, plan, job);
    if ((plan.form?.onePageContactOnly === true || plan.form?.noCv === true) && (plan.mode === 'auto' || plan.inboxApproval?.remoteSend || isScheduledEnv())) {
      throw sendStopError('materials-changed', 'One-page LinkedIn Easy Apply forms with no CV step are allowed only on watched runs.');
    }
    if ((plan.form?.onePageWithResume === true || plan.form?.shape === LINKEDIN_ONE_PAGE_RESUME_SHAPE) && (plan.mode === 'auto' || plan.inboxApproval?.remoteSend || isScheduledEnv())) {
      throw sendStopError('materials-changed', 'One-page LinkedIn Easy Apply forms with no Review page are allowed only on watched runs.');
    }
    if (plan.gapApproval || job.gapApproval) {
      if (plan.mode === 'auto' || hasItviecContext) {
        throw sendStopError('materials-changed', 'One-job gap approvals are allowed only on watched runs.');
      }
      const config = readDocument(home, 'config');
      const profilesDoc = readDocument(home, 'profiles');
      const priorities = readPriorities(home);
      const profile = job.selectedProfileId
        ? (Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles.find((p) => p && p.id === job.selectedProfileId) ?? null : null)
        : null;
      const description = readDescriptionText(home, job);
      const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
      const firmLimits = profile
        ? evaluateFirmLimits({
            job,
            profile,
            description,
            priorities,
            applicantLocation: applicantOf(config)?.location ?? null,
            now,
            timeZone: systemTimeZone(),
          })
        : null;
      const gapResult = validateGapApproval({
        home,
        job,
        profile,
        decision: resolvedCv.decision,
        firmLimits,
        description,
      });
      if (plan.gapApproval && (!gapResult.valid || gapResult.approval.approvalSha256 !== plan.gapApproval.approvalSha256)) {
        throw sendStopError('materials-changed', gapResult.reason || 'The one-job gap approval changed or was removed since the apply plan was prepared; run apply prepare again.');
      }
      if (!plan.gapApproval && job.gapApproval) {
        throw sendStopError('materials-changed', 'A one-job gap approval was added after the apply plan was prepared; run apply prepare again.');
      }
    }
    if (plan.mode === 'auto' && plan.userPick) {
      const config = readDocument(home, 'config');
      const profilesDoc = readDocument(home, 'profiles');
      const appsDoc = readDocument(home, 'applications');
      const pendingDoc = readOptionalDocument(home, 'pending');
      const priorities = readPriorities(home);
      const profile = job.selectedProfileId
        ? (Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles.find((p) => p && p.id === job.selectedProfileId) ?? null : null)
        : null;
      const description = readDescriptionText(home, job);
      const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
      const firmLimits = profile
        ? evaluateFirmLimits({
            job,
            profile,
            description,
            priorities,
            applicantLocation: applicantOf(config)?.location ?? null,
            now,
            timeZone: systemTimeZone(),
            site: plan.source ?? null,
          })
        : null;
      const pickResult = validateUserPick({
        home,
        config,
        jobsDoc,
        appsDoc,
        pendingDoc,
        job,
        profile,
        decision: resolvedCv.decision,
        firmLimits,
        description,
        now,
      });
      if (!pickResult.valid || pickResult.pick.pickSha256 !== plan.userPick.pickSha256) {
        throw sendStopError('materials-changed', pickResult.reason || 'The user pick changed, expired, or was removed since the apply plan was prepared; run apply prepare again.');
      }
    }
    const pendingDoc = readOptionalDocument(home, 'pending');
    if (!Array.isArray(pendingDoc.tokens)) pendingDoc.tokens = [];
    if (!Array.isArray(pendingDoc.pending)) pendingDoc.pending = [];
    for (const entry of pendingDoc.tokens) {
      if (entry && entry.jobId === id && !entry.usedAt && !entry.voidedAt) {
        entry.voidedAt = now;
      }
    }
    const nowMs = Date.parse(now);
    pendingDoc.tokens = pendingDoc.tokens.filter((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const settledAt = entry.usedAt ?? entry.voidedAt ?? entry.expiresAt;
      const ms = typeof settledAt === 'string' ? Date.parse(settledAt) : Number.NaN;
      return !Number.isNaN(ms) && nowMs - ms <= DAY_MS;
    });
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(nowMs + TOKEN_MS).toISOString();
    const tokenRunId = lock.runId ?? plan.runId ?? cleanRunId ?? null;
    pendingDoc.tokens.push({
      tokenSha256: sha256(token),
      jobId: id,
      planSha256,
      screenSha256,
      screenshots,
      lockId: lock.lockId ?? null,
      runId: tokenRunId,
      issuedAt: now,
      expiresAt,
      usedAt: null,
      voidedAt: null,
    });
    writeDocument(home, 'pending', pendingDoc);
    writePrivateJson(join(submissionDir(home, id), SEND_APPROVAL_FILE), {
      schemaVersion: SCHEMA_VERSION,
      jobId: id,
      token,
      planSha256,
      screenSha256,
      screenshots,
      lockId: lock.lockId ?? null,
      runId: tokenRunId,
      issuedAt: now,
      expiresAt,
    });
    return { token, expiresAt };
  });
}

export function beginSubmit(home, { jobId, token, planSha256, screenSha256, account, autoReview = null, expectedReviewSha256 = null, inboxClaim = null, runId = null, now = new Date().toISOString(), timeZone = systemTimeZone(), random = Math.random, itviecContext = null, scheduledRun = isScheduledEnv() } = {}) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  const cleanRunId = normalizeRunId(runId);
  const hasItviecContext = itviecContext !== null && itviecContext !== undefined;
  const liveEmail = parseLiveAccount(account, 'apply send').email;
  return withLock(home, () => {
    const lock = readApplyLock(home, now);
    if (!lock || lock.jobId !== id) {
      throw new UserError(`No active apply lock is held for ${id}.`);
    }
    if (lock.runId !== null && cleanRunId !== lock.runId) {
      throw new UserError(`Another run (${lock.runId}) owns the active application for ${id}.`);
    }
    if (lock.runId === null && cleanRunId !== null) {
      throw new UserError(`The active application for ${id} does not belong to run ${cleanRunId}.`);
    }
    if (hasItviecContext) {
      assertItviecAttendedContext(itviecContext, {
        jobId: id,
        runId: cleanRunId ?? lock.runId,
        lockId: lock.lockId,
        mode: isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted',
      });
    }
    const appsDoc = readDocument(home, 'applications');
    const appsSync = readAppsSync(appsDoc);
    if (appsSync.accountEmail === null) {
      throw sendStopError('account-changed', `Applications are not bound to a CVBuilderKit account yet. Ask the user whether ${liveEmail} is the account to use, then run apply account --bind before sending.`);
    }
    if (appsSync.accountEmail !== liveEmail) {
      throw sendStopError('account-changed', `Applications are bound to ${appsSync.accountEmail}, while the connector is signed in to ${liveEmail}; nothing was sent.`);
    }
    const pendingDoc = readOptionalDocument(home, 'pending');
    if (!Array.isArray(pendingDoc.tokens)) pendingDoc.tokens = [];
    if (!Array.isArray(pendingDoc.pending)) pendingDoc.pending = [];
    const resolvedToken = token === undefined
      ? readSendApproval(home, id, { runId: cleanRunId })?.token
      : token;
    if (token === undefined && !resolvedToken) {
      throw new UserError('No active one-time send approval found; fill or review the form again (never pass --token in command arguments).');
    }
    const entry = pendingDoc.tokens.find((item) => item && item.tokenSha256 === sha256(String(resolvedToken ?? ''))) ?? null;
    if (!entry) {
      throw new UserError('That send token is not valid; fill the form again to get a new one.');
    }
    if (entry.lockId && lock.lockId && entry.lockId !== lock.lockId) {
      throw new UserError(`That send token belongs to another apply session for ${id}; fill the form again.`);
    }
    const entryRunId = entry.runId ?? null;
    if (entryRunId !== null && (cleanRunId ?? lock.runId ?? null) !== entryRunId) {
      throw new UserError(`That send token belongs to run ${entryRunId}; leaving the active session untouched.`);
    }
    if (cleanRunId !== null && entryRunId !== cleanRunId) {
      throw new UserError(`That send token does not belong to run ${cleanRunId}; leaving the active session untouched.`);
    }
    const planPath = join(submissionDir(home, id), 'plan.json');
    if (!existsSync(planPath)) {
      throw new UserError(`No apply plan found for ${id}; run apply prepare ${id} first.`);
    }
    const raw = readFileSync(planPath);
    let parsedPlan = null;
    try {
      parsedPlan = JSON.parse(raw.toString('utf8'));
    } catch {
      parsedPlan = null;
    }
    if (parsedPlan?.runId && (cleanRunId ?? lock.runId ?? null) !== parsedPlan.runId) {
      throw new UserError(`The apply plan for ${id} belongs to run ${parsedPlan.runId}.`);
    }
    if (parsedPlan?.source === 'itviec' || hasItviecContext) {
      const expectedMode = isItviecUnattendedContext(itviecContext) ? 'auto' : 'assisted';
      if (!hasItviecContext || parsedPlan?.source !== 'itviec' || parsedPlan?.mode !== expectedMode) {
        throw new UserError('ITviec applications can only be submitted inside an active attended ITviec session.');
      }
      assertItviecAttendedContext(itviecContext, {
        jobId: id,
        runId: parsedPlan.runId ?? lock.runId,
        lockId: lock.lockId,
        url: parsedPlan.url,
        mode: expectedMode,
      });
      if ((entry.runId ?? null) !== itviecContext.runId || (entry.lockId ?? null) !== itviecContext.lockId) {
        throw new UserError('That ITviec send token does not belong to the active attended ITviec session.');
      }
    }
    const preJobs = readDocument(home, 'jobs').jobs ?? {};
    const preJob = findCanonicalJob(preJobs, id);
    const claimLookupKeys = preJob ? identityKeys(preJob) : [id];
    assertNoConflictingClaim(pendingDoc, claimLookupKeys, { runId: cleanRunId ?? lock.runId ?? null, lockId: lock.lockId ?? null }, id);

    const mismatch = entry.jobId !== id || entry.planSha256 !== planSha256 || entry.screenSha256 !== screenSha256;
    const alreadyUsed = Boolean(entry.usedAt);
    const voided = Boolean(entry.voidedAt);
    const expired = Date.parse(now) >= Date.parse(entry.expiresAt);
    if (mismatch || alreadyUsed || voided || expired) {
      if (!entry.usedAt) {
        entry.usedAt = now;
        writeDocument(home, 'pending', pendingDoc);
      }
      clearSendApproval(home, id);
      if (alreadyUsed || voided) throw new UserError('That send token was already used or voided; fill the form again to get a new one.');
      if (expired) throw sendStopError('review-expired', 'That send token has expired; fill the form again to get a new one.');
      throw sendStopError('form-changed', 'That send token does not match this plan and screen; fill the form again to get a new one.');
    }
    entry.usedAt = now;
    writeDocument(home, 'pending', pendingDoc);
    clearSendApproval(home, id);

    if (sha256(raw) !== planSha256) {
      throw sendStopError('materials-changed', 'The apply plan changed since it was prepared; run apply prepare again.');
    }
    const plan = parsedPlan ?? JSON.parse(raw.toString('utf8'));
    if (plan.jobId !== id) {
      throw new UserError(`The apply plan is for ${plan.jobId}, not ${id}.`);
    }
    if (!SUBMITTED_MODES.includes(plan.mode)) {
      throw new UserError(`The apply plan mode "${plan.mode}" cannot be submitted.`);
    }
    assertLinkedInFormComplete(home, plan);
    if (plan.inboxApproval) {
      const verified = readVerifiedInboxApproval(home, appsSync.accountEmail, id, { allowClaimed: true });
      if (
        !verified
        || verified.applicationId !== plan.inboxApproval.applicationId
        || verified.revision !== plan.inboxApproval.revision
        || verified.materialHash !== plan.inboxApproval.materialHash
      ) {
        throw sendStopError('materials-changed', 'The CVBuilderKit job inbox approval changed or expired since the apply plan was prepared; run inbox verify and apply prepare again.');
      }
      const attemptId = inboxClaim && typeof inboxClaim === 'object' && typeof inboxClaim.attemptId === 'string'
        ? inboxClaim.attemptId.trim()
        : '';
      if (
        !inboxClaim
        || typeof inboxClaim !== 'object'
        || Array.isArray(inboxClaim)
        || inboxClaim.applicationId !== plan.inboxApproval.applicationId
        || inboxClaim.revision !== plan.inboxApproval.revision
        || !attemptId
        || attemptId.length > 100
        || (verified.claimedAttemptId && verified.claimedAttemptId !== attemptId)
      ) {
        throw new UserError('This inbox-approved apply plan requires a matching inboxClaim from consume_job_approval immediately before sending.');
      }
    } else if (inboxClaim !== null && inboxClaim !== undefined) {
      throw new UserError('inboxClaim applies only to a plan prepared with --inbox-approved or --inbox-remote.');
    }
    let review = null;
    if (plan.mode === 'auto') {
      if (isItviecUnattendedContext(itviecContext)) {
        if (typeof expectedReviewSha256 !== 'string' || !SHA256.test(expectedReviewSha256)) {
          throw new UserError('Unattended ITviec submit requires a valid 64-character expectedReviewSha256.');
        }
        review = parseAutoReview(autoReview, { allowZeroScreenshots: true, requireReviewSha256: true });
        if (review.verdict !== 'passed') throw new UserError('The auto review did not pass; nothing was sent.');
        if (review.screenSha256 !== entry.screenSha256) throw new UserError('The auto review is for another screen than this send token; fill the form again.');
        if (review.reviewSha256 !== expectedReviewSha256) throw new UserError('The auto review is for another review readback than this send token; nothing was sent.');
        if (entry.screenshots !== 0 || review.screenshots !== 0) throw new UserError('Unattended ITviec auto review requires zero screenshots.');
      } else {
        review = parseAutoReview(autoReview);
        if (review.verdict !== 'passed') throw new UserError('The auto review did not pass; nothing was sent.');
        if (review.screenSha256 !== entry.screenSha256) throw new UserError('The auto review is for another screen than this send token; fill the form again.');
        if (!Number.isInteger(entry.screenshots)) throw new UserError('This send token is from before cv-apply captured the whole form for the review; fill the form again.');
        if (review.screenshots !== entry.screenshots) throw new UserError(`The auto review checked ${review.screenshots} of the ${entry.screenshots} review screenshots; nothing was sent. Give the reviewer every screenshot and fill the form again.`);
      }
    } else if (autoReview !== null && autoReview !== undefined) {
      throw new UserError('An auto review is read only for an unattended plan; this plan needs the user\'s send.');
    }

    if (plan.gapApproval && (plan.mode === 'auto' || plan.inboxApproval?.remoteSend || scheduledRun)) {
      throw sendStopError('materials-changed', 'One-job gap approvals are allowed only on watched runs.');
    }
    if ((plan.form?.onePageContactOnly === true || plan.form?.noCv === true) && (plan.mode === 'auto' || plan.inboxApproval?.remoteSend || scheduledRun)) {
      throw sendStopError('materials-changed', 'One-page LinkedIn Easy Apply forms with no CV step are allowed only on watched runs.');
    }
    if ((plan.form?.onePageWithResume === true || plan.form?.shape === LINKEDIN_ONE_PAGE_RESUME_SHAPE) && (plan.mode === 'auto' || plan.inboxApproval?.remoteSend || scheduledRun)) {
      throw sendStopError('materials-changed', 'One-page LinkedIn Easy Apply forms with no Review page are allowed only on watched runs.');
    }
    const config = readDocument(home, 'config');
    const profilesDoc = readDocument(home, 'profiles');
    const jobsDoc = readDocument(home, 'jobs');
    const job = findJob(jobsDoc, id);
    const evaluation = evaluateGates({
      home,
      config,
      profilesDoc,
      jobsDoc,
      appsDoc,
      pendingDoc,
      job,
      allowSameCompany: plan.allowSameCompany === true,
      mode: plan.mode,
      now,
      timeZone,
      ignorePacing: false,
      ignorePageBudget: true,
      preferredRouteId: plan.route?.id ?? null,
      inboxApproval: plan.inboxApproval ?? null,
      itviecContext,
      scheduledRun,
    });
    if (evaluation.cvDecisionRecomputed && evaluation.cvDecision) {
      job.cvDecision = evaluation.cvDecision;
      writeDocument(home, 'jobs', jobsDoc);
    }
    if (plan.mode === 'auto' && plan.userPick && (evaluation.userPick?.pickSha256 ?? null) !== plan.userPick.pickSha256) {
      throw sendStopError('materials-changed', evaluation.userPickResult?.reason || 'The user pick changed, expired, or was removed since the apply plan was prepared; run apply prepare again.');
    }
    const gateFailures = evaluation.gates.filter((gate) => !gate.ok).map((gate) => gate.reason);
    if (gateFailures.length > 0) {
      throw sendStopError(gateFailureCode(evaluation.gates), gateFailures.join(' '));
    }
    assertPlanWorkTypeCurrent(plan, job);
    const failures = [];
    if ((plan.gapApproval?.approvalSha256 ?? null) !== (evaluation.gapApproval?.approvalSha256 ?? null)) {
      failures.push('The one-job gap approval changed or was removed since the apply plan was prepared; run apply prepare again.');
    }
    if (plan.source !== evaluation.route.source || (plan.url ?? null) !== (evaluation.route.url ?? null) || (plan.route?.id ?? plan.jobId) !== evaluation.route.id) {
      failures.push('The application route changed since the apply plan was prepared; run apply prepare again.');
    }
    if ((plan.profile?.cvId ?? null) !== (evaluation.profile?.cvId ?? null)) {
      failures.push('The CV chosen for this job changed since the apply plan was prepared; run apply prepare again.');
    }
    if (
      evaluation.cvDecision &&
      (!plan.cvDecision ||
        plan.cvDecision.fingerprint !== evaluation.cvDecision.fingerprint ||
        plan.cvDecision.cvId !== evaluation.cvDecision.cvId ||
        plan.cvDecision.overlapPercent !== evaluation.cvDecision.overlapPercent ||
        Boolean(plan.cvDecision.needsReview) !== Boolean(evaluation.cvDecision.needsReview))
    ) {
      failures.push('The CV match changed since the apply plan was prepared; run apply prepare again.');
    }
    if (evaluation.pdf && (!plan.pdf || evaluation.pdf.sha256 !== plan.pdf.sha256 || evaluation.pdf.name !== plan.pdf.name || (hasItviecContext && (evaluation.pdf.bytes !== plan.pdf.bytes || (evaluation.pdf.pages ?? null) !== (plan.pdf.pages ?? null))))) {
      failures.push('The CV PDF changed since the apply plan was prepared; run apply prepare again.');
    }
    const currentApplicant = evaluation.applicant;
    const planApplicant = plan.applicant;
    if (
      currentApplicant &&
      (!planApplicant ||
        currentApplicant.firstName !== planApplicant.firstName ||
        currentApplicant.lastName !== planApplicant.lastName ||
        currentApplicant.email !== planApplicant.email ||
        (currentApplicant.phone ?? null) !== (planApplicant.phone ?? null) ||
        (currentApplicant.location ?? null) !== (planApplicant.location ?? null) ||
        (currentApplicant.currentCompany ?? null) !== (planApplicant.currentCompany ?? null) ||
        (hasItviecContext && JSON.stringify(currentApplicant.links ?? []) !== JSON.stringify(planApplicant.links ?? [])))
    ) {
      failures.push('The confirmed applicant details changed since the apply plan was prepared; run apply prepare again.');
    }
    if (hasItviecContext) {
      if (
        (plan.title ?? null) !== (job.title ?? null)
        || (plan.company ?? null) !== (job.company ?? null)
        || (plan.location ?? null) !== (job.location ?? null)
      ) {
        failures.push('The job details changed since the apply plan was prepared; start the ITviec application again.');
      }
      if (
        !plan.form?.known
        || !evaluation.form?.known
        || plan.form.source !== 'itviec'
        || evaluation.form.source !== 'itviec'
        || (plan.form.formUrl ?? null) !== (evaluation.form.formUrl ?? null)
        || (plan.form.readFrom ?? null) !== (evaluation.form.readFrom ?? null)
        || (plan.form.fetchedAt ?? null) !== (evaluation.form.fetchedAt ?? null)
      ) {
        failures.push('The ITviec form changed since the apply plan was prepared; start the ITviec application again.');
      }
      const fieldSig = (field) => [
        field.section ?? null,
        field.fieldKey,
        field.questionId ?? null,
        field.label,
        field.kind ?? null,
        field.required === true,
        field.value,
        field.origin,
        field.scope ?? null,
        field.savedAt ?? null,
      ];
      if (JSON.stringify((evaluation.fields ?? []).map(fieldSig)) !== JSON.stringify((plan.fields ?? []).map(fieldSig))) {
        failures.push('The saved answers or form fields changed since the apply plan was prepared; start the ITviec application again.');
      }
    }
    if (plan.source === 'linkedin') {
      const planEmail = expectedLinkedInPlanEmail(plan);
      const evalEmail = expectedLinkedInPlanEmail({ fields: evaluation.fields, applicant: evaluation.applicant });
      if (
        planEmail.origin !== evalEmail.origin
        || planEmail.value.toLowerCase() !== evalEmail.value.toLowerCase()
        || (planEmail.isOwnEmail && !applySettings(config).linkedinOwnEmail)
      ) {
        failures.push('The planned LinkedIn email changed since the apply plan was prepared; run apply prepare again.');
      }
    }
    const accountChanged = (plan.accountEmail ?? null) !== appsSync.accountEmail;
    if (accountChanged) {
      failures.push('The confirmed CVBuilderKit account changed since the apply plan was prepared; run apply prepare again.');
    }
    if (failures.length > 0) {
      throw sendStopError(accountChanged && failures.length === 1 ? 'account-changed' : 'materials-changed', failures.join(' '));
    }

    const effectiveRunId = cleanRunId ?? lock.runId ?? plan.runId ?? entry.runId ?? null;
    const jobKeys = identityKeys(job);
    const noCv = plan.form?.noCv === true || plan.form?.onePageContactOnly === true;
    const record = {
      jobId: job.id,
      ...(effectiveRunId ? { runId: effectiveRunId } : {}),
      ...(lock.lockId ? { lockId: lock.lockId } : {}),
      accountEmail: appsSync.accountEmail,
      source: evaluation.route.source,
      title: job.title ?? plan.title,
      company: job.company ?? plan.company,
      url: evaluation.route.url ?? job.url ?? null,
      ...(evaluation.route.id !== job.id ? { routeJobId: evaluation.route.id } : {}),
      ...(evaluation.route.board ? { board: evaluation.route.board } : {}),
      ...(evaluation.route.region ? { region: evaluation.route.region } : {}),
      location: job.location ?? null,
      workType: job.workType ?? null,
      ...(noCv ? { cvAttached: false } : {}),
      cvTitle: noCv ? null : (evaluation.profile.cvTitle ?? null),
      profileId: evaluation.profile.id,
      cvId: noCv ? null : evaluation.profile.cvId,
      ...(!noCv && evaluation.profile.jobCopy ? { basedOnCvId: evaluation.profile.jobCopy.sourceCvId, basedOnCvTitle: evaluation.profile.jobCopy.sourceTitle } : {}),
      pdfSha256: noCv ? null : evaluation.pdf.sha256,
      mode: plan.mode,
      submittedAt: now,
      localDate: localDateOf(now, timeZone),
      utcDate: utcDateOf(now),
      identityKeys: jobKeys,
      planSha256,
      screenSha256,
      aiAnswers: (Array.isArray(plan.fields) ? plan.fields : []).filter((field) => field && field.origin === 'ai-draft').length,
      evidence: { folder: submissionFolder(job.id), files: [] },
      ...(plan.inboxApproval && inboxClaim ? { inbox: { applicationId: inboxClaim.applicationId, attemptId: inboxClaim.attemptId.trim(), approvedRevision: inboxClaim.revision } } : {}),
      ...(review ? { autoReview: { ...review, reviewedAt: now } } : {}),
    };
    if (review) writePrivateJson(join(submissionDir(home, job.id), AUTO_REVIEW_FILE), record.autoReview);
    pendingDoc.pending.push(record);
    pendingDoc.claims = [
      ...claimList(pendingDoc).filter((c) => isClaimActive(pendingDoc, c)),
      {
        claimId: `claim-${randomBytes(8).toString('hex')}`,
        jobId: job.id,
        identityKeys: jobKeys,
        runId: effectiveRunId,
        lockId: lock.lockId ?? null,
        status: 'submitted',
        claimedAt: now,
      },
    ];
    const limits = normalizeLimits(pendingDoc.limits);
    noteSubmit(limits, evaluation.route.source, now, random);
    pendingDoc.limits = limits;
    writeDocument(home, 'pending', pendingDoc);
    return record;
  });
}

function pendingMatchesId(item, canonicalId, rawId) {
  if (!item || typeof item !== 'object') return false;
  return item.jobId === canonicalId || item.routeJobId === rawId || (Array.isArray(item.identityKeys) && item.identityKeys.includes(rawId));
}

export function completeSubmit(home, { jobId, confirmationText = null, confirmedBy = 'screen', now = new Date().toISOString(), timeZone = systemTimeZone(), requireNoApplyLock = false }) {
  const rawId = requireJobId(jobId);
  const id = canonicalIdOf(home, rawId);
  return withLock(home, () => {
    if (requireNoApplyLock) assertNoApplyLock(home, now);
    const pendingDoc = readOptionalDocument(home, 'pending');
    if (!Array.isArray(pendingDoc.pending)) pendingDoc.pending = [];
    const index = pendingDoc.pending.findIndex((item) => pendingMatchesId(item, id, rawId));
    if (index < 0) throw new UserError(`No pending submit found for ${rawId}.`);
    const pending = pendingDoc.pending[index];
    const canonicalId = pending.jobId;
    const jobsDoc = readDocument(home, 'jobs');
    const appsDoc = readDocument(home, 'applications');
    const pendingKeys = collectAppliedKeys(jobsDoc.jobs, [pending]);
    const existing = Array.isArray(appsDoc.applications)
      ? appsDoc.applications.find((entry) => entry && [...collectAppliedKeys(jobsDoc.jobs, [entry])].some((key) => pendingKeys.has(key))) ?? null
      : null;
    if (existing) {
      pendingDoc.pending.splice(index, 1);
      if (Array.isArray(pendingDoc.claims)) {
        pendingDoc.claims = claimList(pendingDoc).filter((c) => !claimKeys(c).some((k) => pendingKeys.has(k)));
      }
      if (readApplyLock(home, now)?.jobId === canonicalId) releaseApplyLock(home, canonicalId, now);
      clearReviewShots(submissionDir(home, canonicalId));
      writeDocument(home, 'pending', pendingDoc);
      clearSendApproval(home, canonicalId);
      return { outcome: 'already-recorded', application: existing };
    }

    const dir = submissionDir(home, canonicalId);
    const folder = submissionFolder(canonicalId);
    if (typeof confirmationText === 'string') {
      const cleaned = confirmationText
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
        .trim()
        .slice(0, MAX_CONFIRMATION);
      if (cleaned) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        writeFileSync(join(dir, 'confirmation.txt'), `${cleaned}\n`, { mode: 0o600 });
      }
    }
    if (pending.mode !== 'auto') rmSync(join(dir, AUTO_REVIEW_FILE), { force: true });
    clearReviewShots(dir);
    const files = [];
    for (const name of EVIDENCE_FILES) {
      const filePath = join(dir, name);
      if (existsSync(filePath)) {
        chmodSync(filePath, 0o600);
        files.push(name);
      }
    }
    const evidence = { folder, files };
    const how = confirmedBy === 'screen'
      ? 'confirmed on screen'
      : confirmedBy === 'job-page'
        ? 'confirmed on the job page'
        : 'confirmed by the user';
    const aiCount = Number.isInteger(pending.aiAnswers) ? pending.aiAnswers : 0;
    const ai = aiCount === 0 ? '' : aiCount === 1 ? ', with one AI-written answer' : `, with ${aiCount} AI-written answers`;
    const noCvNote = pending.cvAttached === false ? ', with no CV attached (LinkedIn profile and contact details only)' : '';
    const notes = pending.mode === 'auto'
      ? `Submitted by cv-apply on ${pending.localDate} in unattended mode, ${how}${ai}${noCvNote}.`
      : `Submitted by cv-apply on ${pending.localDate}, ${how}${ai}${noCvNote}.`;
    const { entry } = addSubmittedApplication(jobsDoc, appsDoc, { ...pending, evidence }, {
      notes,
      now,
      confirmationSource: confirmedBy === 'job-page' ? 'job-page' : null,
    });
    pendingDoc.pending.splice(index, 1);
    const doneKeys = new Set([canonicalId, rawId, ...(pending.routeJobId ? [pending.routeJobId] : []), ...(Array.isArray(pending.identityKeys) ? pending.identityKeys : [])]);
    pendingDoc.holds = holdList(pendingDoc).filter((hold) => !holdKeys(hold).some((key) => doneKeys.has(key)));
    if (Array.isArray(pendingDoc.claims)) {
      pendingDoc.claims = claimList(pendingDoc).filter((c) => !claimKeys(c).some((k) => doneKeys.has(k)));
    }
    const limits = normalizeLimits(pendingDoc.limits);
    noteSuccess(limits, pending.source);
    pendingDoc.limits = limits;
    if (readApplyLock(home, now)?.jobId === canonicalId) releaseApplyLock(home, canonicalId, now);
    pruneSubmissions({ home, appsDoc, pendingDoc, now });
    writeDocument(home, 'jobs', jobsDoc);
    writeDocument(home, 'applications', appsDoc);
    writeDocument(home, 'pending', pendingDoc);
    clearSendApproval(home, canonicalId);
    return {
      outcome: 'recorded',
      application: entry,
      ...(pending.inbox ? { inboxAction: { tool: 'report_job_submission', args: { applicationId: pending.inbox.applicationId, attemptId: pending.inbox.attemptId, outcome: 'sent' } } } : {}),
    };
  });
}

export function recordApplyStop(home, { jobId, kind, source = null, now = new Date().toISOString(), timeZone = systemTimeZone() }) {
  const rawId = requireJobId(jobId);
  const id = canonicalIdOf(home, rawId);
  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const pending = (Array.isArray(pendingDoc.pending) ? pendingDoc.pending : []).find((item) => pendingMatchesId(item, id, rawId)) ?? null;
    let stopSource = typeof source === 'string' && source ? source : pending?.source ?? null;
    if (!stopSource) {
      const planPath = join(submissionDir(home, id), 'plan.json');
      if (existsSync(planPath)) {
        try {
          const plan = JSON.parse(readFileSync(planPath, 'utf8'));
          if (plan && plan.jobId === id && typeof plan.source === 'string' && plan.source) stopSource = plan.source;
        } catch {}
      }
    }
    if (!stopSource) {
      const job = findJob(readDocument(home, 'jobs'), id);
      stopSource = selectApplyRoute(job, { config }).source;
    }
    const limits = normalizeLimits(pendingDoc.limits);
    const result = recordStop(limits, applySettings(config), { source: stopSource, kind, now, timeZone });
    pendingDoc.limits = limits;
    writeDocument(home, 'pending', pendingDoc);
    if (result.effects.includes('linkedin-switched-off')) writeDocument(home, 'config', config);
    return result;
  });
}

export function addHold(home, { jobId, kind, reason, now = new Date().toISOString() }) {
  const rawId = requireJobId(jobId);
  return withLock(home, () => {
    const pendingDoc = readOptionalDocument(home, 'pending');
    const jobs = readDocument(home, 'jobs').jobs ?? {};
    const job = findCanonicalJob(jobs, rawId);
    const id = job ? job.id : rawId;
    const keys = job ? identityKeys(job) : [id];
    const keySet = new Set(keys);
    const entry = { jobId: id, identityKeys: keys, kind: String(kind ?? 'stop').slice(0, 40), reason: String(reason ?? '').slice(0, 300), at: now };
    pendingDoc.holds = [...holdList(pendingDoc).filter((hold) => hold.jobId !== id && !holdKeys(hold).some((key) => keySet.has(key))), entry];
    writeDocument(home, 'pending', pendingDoc);
    return entry;
  });
}

export function releaseHold(home, jobId) {
  const rawId = requireJobId(jobId);
  const id = canonicalIdOf(home, rawId);
  return withLock(home, () => {
    const pendingDoc = readOptionalDocument(home, 'pending');
    const before = holdList(pendingDoc);
    const holds = before.filter((hold) => hold.jobId !== id && !holdKeys(hold).includes(rawId));
    if (holds.length === before.length) throw new UserError(`cv-apply holds no stopped unattended application for ${rawId}.`);
    pendingDoc.holds = holds;
    writeDocument(home, 'pending', pendingDoc);
    return { jobId: id, released: true };
  });
}

export function abortApply(home, jobId, { now = new Date().toISOString(), runId = null, clearShots = false } = {}) {
  const rawId = requireJobId(jobId);
  const id = canonicalIdOf(home, rawId);
  const cleanRunId = normalizeRunId(runId);
  return withLock(home, () => {
    const held = readApplyLock(home, now);
    if (cleanRunId !== null && held && held.jobId === id && held.runId !== cleanRunId) {
      throw new UserError(`The application in progress for ${id} belongs to another run${held.runId ? ` (${held.runId})` : ''}; leaving it untouched.`);
    }
    const released = releaseApplyLock(home, id, now, cleanRunId !== null ? { runId: cleanRunId } : {});
    const pendingDoc = readOptionalDocument(home, 'pending');
    let tokensVoided = 0;
    if (Array.isArray(pendingDoc.tokens)) {
      for (const entry of pendingDoc.tokens) {
        if (entry && entry.jobId === id && !entry.usedAt && !entry.voidedAt) {
          entry.voidedAt = now;
          tokensVoided += 1;
        }
      }
    }
    let claimsUpdated = false;
    if (Array.isArray(pendingDoc.claims)) {
      const jobKeys = new Set([id, rawId]);
      try {
        const j = findCanonicalJob(readDocument(home, 'jobs').jobs ?? {}, id);
        if (j) for (const k of identityKeys(j)) jobKeys.add(k);
      } catch {}
      const beforeLen = pendingDoc.claims.length;
      pendingDoc.claims = claimList(pendingDoc).filter((c) => {
        const matchesJob = claimKeys(c).some((k) => jobKeys.has(k));
        if (!matchesJob) return true;
        if (isBackedByOpenPending(pendingDoc, c)) return true;
        if (cleanRunId !== null && c.runId && c.runId !== cleanRunId) return true;
        return false;
      });
      claimsUpdated = pendingDoc.claims.length !== beforeLen;
    }
    if (tokensVoided > 0 || claimsUpdated) writeDocument(home, 'pending', pendingDoc);
    if (clearShots === true) {
      const hasOpenPending = Array.isArray(pendingDoc.pending) && pendingDoc.pending.some((item) => pendingMatchesId(item, id, rawId));
      if (!hasOpenPending) clearReviewShots(submissionDir(home, id));
    }
    let clearOwned = true;
    if (cleanRunId !== null) {
      try {
        const approval = readPrivateSubmissionJson(home, id, SEND_APPROVAL_FILE);
        if (approval && (approval.runId ?? null) !== cleanRunId) clearOwned = false;
      } catch {
      }
    }
    if (clearOwned) {
      clearSendApproval(home, id);
      clearReviewContent(home, id);
    }
    return { jobId: id, released, tokensVoided };
  });
}

export function listPending(home) {
  const pendingDoc = readOptionalDocument(home, 'pending');
  const pending = (Array.isArray(pendingDoc.pending) ? pendingDoc.pending : []).map((item) => ({
    jobId: item.jobId,
    source: item.source,
    title: item.title,
    company: item.company,
    mode: item.mode,
    submittedAt: item.submittedAt,
    localDate: item.localDate,
  }));
  const held = holdList(pendingDoc).map((hold) => ({ jobId: hold.jobId, kind: hold.kind, reason: hold.reason, at: hold.at }));
  return { pending, held, lock: readApplyLock(home) };
}

export function removePending(home, jobId, { now = new Date().toISOString() } = {}) {
  const rawId = requireJobId(jobId);
  const id = canonicalIdOf(home, rawId);
  return withLock(home, () => {
    const pendingDoc = readOptionalDocument(home, 'pending');
    if (!Array.isArray(pendingDoc.pending)) pendingDoc.pending = [];
    const index = pendingDoc.pending.findIndex((item) => pendingMatchesId(item, id, rawId));
    if (index < 0) throw new UserError(`No pending submit found for ${rawId}.`);
    const removedPending = pendingDoc.pending[index];
    const removedId = removedPending.jobId;
    const removedInbox = removedPending.inbox ?? null;
    const removedKeys = new Set([
      removedId,
      rawId,
      ...(removedPending.routeJobId ? [removedPending.routeJobId] : []),
      ...(Array.isArray(removedPending.identityKeys) ? removedPending.identityKeys : []),
    ]);
    pendingDoc.pending.splice(index, 1);
    if (Array.isArray(pendingDoc.claims)) {
      pendingDoc.claims = claimList(pendingDoc).filter((c) => !claimKeys(c).some((k) => removedKeys.has(k)));
    }
    if (readApplyLock(home, now)?.jobId === removedId) releaseApplyLock(home, removedId, now);
    clearReviewShots(submissionDir(home, removedId));
    writeDocument(home, 'pending', pendingDoc);
    clearSendApproval(home, removedId);
    return {
      jobId: removedId,
      removed: true,
      ...(removedInbox ? {
        inbox: removedInbox,
        inboxAction: {
          tool: 'report_job_submission',
          args: { applicationId: removedInbox.applicationId, attemptId: removedInbox.attemptId, outcome: 'failed' },
          reason: 'user-confirmed-not-sent',
        },
      } : {}),
    };
  });
}

export function forgetSubmission(home, jobId, { now = new Date().toISOString() } = {}) {
  const id = canonicalIdOf(home, requireJobId(jobId));
  return withLock(home, () => {
    if (readApplyLock(home, now)?.jobId === id) {
      throw new UserError(`An application for ${id} is in progress; run apply abort ${id} first.`);
    }
    const pendingDoc = readOptionalDocument(home, 'pending');
    if (Array.isArray(pendingDoc.pending) && pendingDoc.pending.some((item) => item && item.jobId === id)) {
      throw new UserError(`cv-apply has a pending submit for ${id}; resolve it with apply pending confirm ${id} or apply pending remove ${id} first.`);
    }
    const dir = submissionDir(home, id);
    const removed = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    const appsDoc = readDocument(home, 'applications');
    let applicationUpdated = false;
    if (Array.isArray(appsDoc.applications)) {
      for (const entry of appsDoc.applications) {
        if (entry && entry.jobId === id) {
          entry.evidence = null;
          entry.evidenceForgottenAt = now;
          applicationUpdated = true;
        }
      }
    }
    if (applicationUpdated) writeDocument(home, 'applications', appsDoc);
    return { jobId: id, removed, applicationUpdated };
  });
}

const REVIEW_SHOT_FILE = /^review(?:-\d+)?\.png$/;

function reviewShotFilesIn(dir) {
  const files = listReviewShots(dir);
  if (existsSync(join(dir, 'review.png'))) files.push('review.png');
  return files;
}

export function pruneSubmissions({ home, appsDoc, pendingDoc, now }) {
  const handoffPrune = pruneHandoff({ home, now });
  const fallbackPrune = pruneFallbackEvidence(home, { now });
  const baseDir = join(home, SUBMISSIONS_DIR);
  if (!existsSync(baseDir)) {
    return {
      removed: [],
      reviewShotsRemoved: [],
      appsChanged: false,
      handoffRemoved: handoffPrune.removed,
      ...(handoffPrune.warnings.length > 0 ? { handoffWarnings: handoffPrune.warnings } : {}),
      fallbackRemoved: fallbackPrune.removed,
      ...(fallbackPrune.warnings.length > 0 ? { fallbackWarnings: fallbackPrune.warnings } : {}),
    };
  }
  const lockJobId = readApplyLock(home, now)?.jobId ?? null;
  const pendingIds = new Set((Array.isArray(pendingDoc?.pending) ? pendingDoc.pending : []).map((item) => item?.jobId).filter(Boolean));
  const appsByJobId = new Map(
    (Array.isArray(appsDoc?.applications) ? appsDoc.applications : [])
      .filter((item) => item && typeof item.jobId === 'string')
      .map((item) => [item.jobId, item]),
  );
  const nowMs = Date.parse(now);
  const removed = [];
  const reviewShotsRemoved = [];
  let appsChanged = false;
  for (const dirent of readdirSync(baseDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const dir = join(baseDir, dirent.name);
    const jobId = dirent.name.replace('_', ':');
    if (jobId === lockJobId || pendingIds.has(jobId)) continue;
    const app = appsByJobId.get(jobId) ?? null;
    let baseMs;
    if (app) {
      const ts = app.statusUpdatedAt ?? app.submittedAt;
      baseMs = typeof ts === 'string' ? Date.parse(ts) : Number.NaN;
    } else {
      const planPath = join(dir, 'plan.json');
      baseMs = existsSync(planPath) ? statSync(planPath).mtimeMs : statSync(dir).mtimeMs;
    }
    if (!Number.isNaN(baseMs) && nowMs - baseMs > SUBMISSION_RETENTION_DAYS * DAY_MS) {
      rmSync(dir, { recursive: true, force: true });
      removed.push(jobId);
      if (app) {
        app.evidence = null;
        app.evidenceForgottenAt = now;
        appsChanged = true;
      }
      continue;
    }

    const shotFiles = reviewShotFilesIn(dir);
    if (app) {
      if (shotFiles.length > 0) {
        clearReviewShots(dir);
        reviewShotsRemoved.push(jobId);
        if (Array.isArray(app.evidence?.files)) {
          const filtered = app.evidence.files.filter((name) => !REVIEW_SHOT_FILE.test(name));
          if (filtered.length !== app.evidence.files.length) {
            app.evidence.files = filtered;
            appsChanged = true;
          }
        }
      }
    } else if (shotFiles.length > 0) {
      const mtimes = shotFiles
        .map((name) => {
          try {
            return statSync(join(dir, name)).mtimeMs;
          } catch {
            return Number.NaN;
          }
        })
        .filter((ms) => !Number.isNaN(ms));
      const shotMs = mtimes.length > 0 ? Math.max(...mtimes) : baseMs;
      if (!Number.isNaN(nowMs) && !Number.isNaN(shotMs) && nowMs - shotMs > REVIEW_SHOT_RETENTION_DAYS * DAY_MS) {
        clearReviewShots(dir);
        reviewShotsRemoved.push(jobId);
      }
    }
  }
  return {
    removed,
    reviewShotsRemoved,
    appsChanged,
    handoffRemoved: handoffPrune.removed,
    ...(handoffPrune.warnings.length > 0 ? { handoffWarnings: handoffPrune.warnings } : {}),
    fallbackRemoved: fallbackPrune.removed,
    ...(fallbackPrune.warnings.length > 0 ? { fallbackWarnings: fallbackPrune.warnings } : {}),
  };
}
