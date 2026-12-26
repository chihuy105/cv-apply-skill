import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LOCAL_ONLY_CATEGORIES,
  REMOTE_CATEGORIES,
  canonicalValue,
  isDirty as isAnswerDirty,
  isLocalOnlyAnswer,
  isStandardDirty,
  isStandardRemoteUnstoreable,
  standardRemoteValue,
} from './answer-sync.mjs';
import { normalizeAccountEmail, parseLiveAccount, readAppsSync, readEntryOwner } from './browser-apply.mjs';
import { normalizeLimits, systemTimeZone } from './apply-limits.mjs';
import { currentCvDecision, cvDecisionGate, formatFitSummaryText, resolveCvDecision } from './cv-match.mjs';
import { sanitizeOutboundUrl, scrubSecretsFromText } from './data-privacy.mjs';
import { cleanDescription, readDescriptionText } from './descriptions.mjs';
import { jobRuleIssue, searchRuleIssue } from './firm-limits.mjs';
import { CASE_NETWORK, CASE_REFUSED, linkedinRestStatus } from './linkedin-guard.mjs';
import { FLAGGED_COPY_WARNING, JOB_COPY_DRIFT_REASONS, approvedCopyDrift, jobCopyOf, jobCopySettings, jobCopyState, stripHidden } from './job-copy.mjs';
import { normalizeCvUpdatedAt, readGeneratedPdf } from './pdf.mjs';
import { readPriorities } from './priorities.mjs';
import {
  bankOf,
  categoryOfText,
  classifyField,
  loadForm,
  resolveForm,
  standardEntryKey,
  standardOf,
  standardRemoteSpec,
} from './questions.mjs';
import { INBOX_UPLOAD_NOTICE, hasLocalPrefix, inboxSettings, isLocalCvId, markInboxToolsMissingNoticed } from './settings.mjs';
import {
  classifyInboxRoute,
  collectAppliedKeys,
  findCanonicalJob,
  jobIdentityKeys,
  normalizeInboxJobKey,
  parseJobId,
  publicRoute,
  resolveInboxJob,
  selectApplyRoute,
  selectHandoffRoute,
  verifiedJobIds,
} from './sources.mjs';
import { SCHEMA_VERSION, UserError, readDocument, readOptionalDocument, updateDocument, withLock, writeDocument } from './store.mjs';
import { safeJobId, safeJobUrl } from './safe-report.mjs';

export const INBOX_FILE = 'inbox.json';
export const INBOX_STATES = ['found', 'prepared', 'approved', 'sending', 'applied', 'rejected'];
export const INBOX_LIMITS = Object.freeze({
  title: 300,
  company: 200,
  location: 200,
  url: 2000,
  salary: 300,
  description: 24000,
  fitSummary: 2000,
  requirementItems: 24,
  requirementItemChars: 300,
  answerIds: 20,
  idChars: 100,
  rejectionReason: 1000,
});

const VALID_WORK_TYPES = new Set(['onsite', 'hybrid', 'remote']);
const INVISIBLE_RANGES = [[0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff]];
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join('')}]`, 'g');

function normalizeWarningText(text) {
  return stripHidden(text).replace(/\s+/g, ' ').trim();
}

function stripInvisible(text) {
  return String(text ?? '').replace(INVISIBLE, '');
}

function singleLine(text) {
  return stripInvisible(text).replace(/[\r\n]+/g, ' ').trim();
}

function clampSingleLine(text, maxLen) {
  if (typeof text !== 'string') return null;
  const cleaned = singleLine(text);
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen).trimEnd() || null;
}

function clampMultiline(text, maxLen) {
  if (typeof text !== 'string') return null;
  const cleaned = stripInvisible(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  const head = cleaned.slice(0, maxLen);
  const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' '));
  return (cut > maxLen / 2 ? head.slice(0, cut) : head).trimEnd() || null;
}

function clampDescriptionForInbox(text) {
  if (typeof text !== 'string') return null;
  const cleaned = cleanDescription(text);
  if (!cleaned) return null;
  if (cleaned.length <= INBOX_LIMITS.description) return cleaned;
  const head = cleaned.slice(0, INBOX_LIMITS.description);
  const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' '));
  return (cut > INBOX_LIMITS.description / 2 ? head.slice(0, cut) : head).trimEnd() || null;
}

function cleanRequirementsList(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const cleaned = clampSingleLine(raw, INBOX_LIMITS.requirementItemChars);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= INBOX_LIMITS.requirementItems) break;
  }
  return out;
}

function normalizeUrlForCompare(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

function isGreenhouseFormUnsupportedLocal(home) {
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

function greenhouseFormPageUrl(home, job, config) {
  const isRejected = isGreenhouseFormUnsupportedLocal(home);
  const routes = [
    selectApplyRoute(job, { config, mode: 'assisted', isRouteRejected: isRejected }),
    selectHandoffRoute(job),
  ].filter(Boolean);
  for (const route of routes) {
    if (route.source !== 'greenhouse') continue;
    try {
      const form = loadForm(home, route.id);
      if (form?.page && typeof form.page === 'object' && form.page.region === null && typeof form.page.url === 'string') {
        return form.page.url;
      }
    } catch {}
  }
  return null;
}

function isOnePageLinkedInForm(home, routeId) {
  if (!routeId) return false;
  try {
    const form = loadForm(home, routeId);
    return form?.source === 'linkedin' && (form?.shape === 'one-page-contact' || form?.shape === 'one-page-contact-resume');
  } catch {
    return false;
  }
}

function classifyJobRoute(home, job, config) {
  const isRouteRejected = isGreenhouseFormUnsupportedLocal(home);
  const formPageUrl = greenhouseFormPageUrl(home, job, config);
  const result = classifyInboxRoute(job, { config, isRouteRejected, formPageUrl });
  if (result.route?.source === 'linkedin' && isOnePageLinkedInForm(home, result.route.id)) {
    return { ...result, canRemoteSend: false };
  }
  return result;
}

export function entryKey(accountEmail, jobId) {
  return `${normalizeAccountEmail(accountEmail, 'account.email')}::${jobId}`;
}

export function readInboxDoc(home) {
  const path = join(home, INBOX_FILE);
  if (!existsSync(path)) {
    return { schemaVersion: SCHEMA_VERSION, entries: {} };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new UserError(`${INBOX_FILE} in ${home} is not valid JSON; fix or restore it by hand.`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Number.isInteger(doc.schemaVersion)) {
    throw new UserError(`${INBOX_FILE} in ${home} has no schemaVersion; fix or restore it by hand.`);
  }
  if (doc.schemaVersion > SCHEMA_VERSION) {
    throw new UserError(`${INBOX_FILE} uses schemaVersion ${doc.schemaVersion}, newer than this skill supports (${SCHEMA_VERSION}); update the skill with git pull.`);
  }
  if (doc.entries !== undefined && (!doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries))) {
    throw new UserError(`${INBOX_FILE} has an invalid entries map; fix or restore it by hand.`);
  }
  return { ...doc, entries: doc.entries ?? {} };
}

export function writeInboxDoc(home, doc) {
  const path = join(home, INBOX_FILE);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function getInboxEntry(doc, accountEmail, jobId) {
  if (!doc?.entries || typeof doc.entries !== 'object' || !accountEmail || !jobId) return null;
  return doc.entries[entryKey(accountEmail, jobId)] ?? null;
}

export function readVerifiedInboxApproval(home, accountEmail, jobId, { allowClaimed = false } = {}) {
  if (!home || !accountEmail || !jobId) return null;
  const normalizedEmail = normalizeAccountEmail(accountEmail, 'accountEmail');
  const doc = readInboxDoc(home);
  const entry = getInboxEntry(doc, normalizedEmail, jobId);
  if (!entry || !entry.verifiedApproval || typeof entry.verifiedApproval !== 'object') {
    return null;
  }
  const approval = entry.verifiedApproval;
  if (approval.accountEmail !== normalizedEmail) return null;
  if (approval.applicationId !== entry.applicationId) return null;
  if (entry.inboxState === 'approved' && approval.revision === entry.inboxRevision) {
    return { ...approval, claimedAttemptId: null };
  }
  if (
    allowClaimed === true
    && entry.inboxState === 'sending'
    && entry.activeClaim
    && typeof entry.activeClaim === 'object'
    && entry.activeClaim.applicationId === approval.applicationId
    && entry.activeClaim.approvedRevision === approval.revision
    && entry.activeClaim.sendingRevision === entry.inboxRevision
    && typeof entry.activeClaim.attemptId === 'string'
    && entry.activeClaim.attemptId
  ) {
    return { ...approval, claimedAttemptId: entry.activeClaim.attemptId };
  }
  return null;
}

export function readApprovedInboxEntry(home, accountEmail, jobId) {
  if (!home || !accountEmail || !jobId) return null;
  const doc = readInboxDoc(home);
  const entry = getInboxEntry(doc, normalizeAccountEmail(accountEmail, 'accountEmail'), jobId);
  if (!entry || entry.inboxState !== 'approved') return null;
  return { ...entry };
}

export function readStandingInboxApproval(home, accountEmail, jobId) {
  const entry = readApprovedInboxEntry(home, accountEmail, jobId);
  if (!entry) return null;
  if (entry.approvalDrift && entry.approvalDrift.revision === entry.inboxRevision) {
    return null;
  }
  return entry;
}

export function standingInboxApprovalFor(home, rawJobId) {
  if (!home || !rawJobId) return null;
  const appsDoc = readOptionalDocument(home, 'applications');
  const accountEmail = readAppsSync(appsDoc).accountEmail;
  if (!accountEmail) return null;
  const jobsDoc = readOptionalDocument(home, 'jobs');
  const jobsMap = jobsDoc?.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
  const job = resolveInboxJob(jobsMap, rawJobId);
  if (!job) return null;
  return readStandingInboxApproval(home, accountEmail, job.id);
}

function nextApprovalDrift(existing, state, revision) {
  if (state === 'found' && existing?.approvalDrift) {
    return { revision, reason: existing.approvalDrift.reason ?? null };
  }
  if (state === 'approved') {
    return existing?.approvalDrift?.revision === revision ? existing.approvalDrift : null;
  }
  return null;
}

function detectLostCopyApproval({ config, job, existing, remoteState, approvalLostReason }) {
  if (remoteState !== 'found') return null;
  if (approvalLostReason !== 'cv_changed' && approvalLostReason !== 'cv_deleted') return null;
  if (jobCopySettings(config).enabledAt === null) return null;
  if (!job || !existing?.cvId || !jobCopyOf(job, existing.cvId)) return null;
  return approvalLostReason === 'cv_changed' ? 'job-copy-changed' : 'job-copy-deleted';
}

function firstJobCopyDriftCode(driftReasons, isApprovedCopy) {
  for (const code of driftReasons) {
    if (Object.hasOwn(JOB_COPY_DRIFT_REASONS, code)) return code;
    if (isApprovedCopy && code === 'cv-version-changed') return 'job-copy-changed';
    if (isApprovedCopy && code === 'cv-deleted') return 'job-copy-deleted';
  }
  return null;
}

export function assertConfirmedInboxAccount(home, accountInput, label = 'inbox', { responseAccount = null } = {}) {
  const live = parseLiveAccount(accountInput, label);
  const appsDoc = readDocument(home, 'applications');
  const appsSync = readAppsSync(appsDoc);
  if (appsSync.accountEmail === null) {
    throw new UserError(`Applications are not bound to a CVBuilderKit account yet. Ask the user whether ${live.email} is the account to use, then run apply account --bind before using the job inbox.`);
  }
  if (appsSync.accountEmail !== live.email) {
    throw new UserError(`Applications are bound to ${appsSync.accountEmail}, while the connector is signed in to ${live.email}; nothing was changed.`);
  }
  if (responseAccount !== null && responseAccount !== undefined) {
    const resp = parseLiveAccount(responseAccount, `${label} response`);
    if (resp.email !== live.email) {
      throw new UserError(`${label} returned account ${resp.email}, which does not match the confirmed account ${live.email}.`);
    }
  }
  return live.email;
}

export function recordInboxToolsMissing(home, { now = new Date().toISOString() } = {}) {
  const res = updateDocument(home, 'config', (config) => markInboxToolsMissingNoticed(config, now));
  return {
    available: false,
    shouldNotify: res.shouldNotify,
    noticedAt: res.noticedAt,
    message: res.shouldNotify
      ? 'CVBuilderKit job inbox tools are not available on this connector yet; continuing locally without the remote job inbox.'
      : null,
  };
}

export function inboxStatus(home) {
  const config = readDocument(home, 'config');
  const appsDoc = readDocument(home, 'applications');
  const sync = readAppsSync(appsDoc);
  const settings = inboxSettings(config);
  const inboxDoc = readInboxDoc(home);
  const counts = Object.fromEntries(INBOX_STATES.map((state) => [state, 0]));
  const activeClaims = [];
  let entriesCount = 0;
  for (const entry of Object.values(inboxDoc.entries)) {
    if (!entry || typeof entry !== 'object') continue;
    if (sync.accountEmail !== null && entry.accountEmail !== sync.accountEmail) continue;
    entriesCount += 1;
    if (INBOX_STATES.includes(entry.inboxState)) {
      counts[entry.inboxState] += 1;
    }
    if (entry.activeClaim && typeof entry.activeClaim === 'object') {
      activeClaims.push({
        jobId: entry.jobId,
        applicationId: entry.activeClaim.applicationId ?? entry.applicationId ?? null,
        attemptId: entry.activeClaim.attemptId ?? null,
        sendingRevision: entry.activeClaim.sendingRevision ?? entry.inboxRevision ?? null,
        claimedAt: entry.activeClaim.claimedAt ?? null,
      });
    }
  }
  return {
    upload: settings.upload,
    remoteSend: settings.remoteSend,
    toolsMissingNoticedAt: settings.toolsMissingNoticedAt,
    accountEmail: sync.accountEmail,
    counts,
    entriesCount,
    activeClaims,
  };
}

export function extractFitPayload(cvDecision) {
  if (!cvDecision || typeof cvDecision !== 'object' || Array.isArray(cvDecision)) {
    return { fitSummary: null, metRequirements: [], missingRequirements: [] };
  }
  const savedReqs = cvDecision.fitSummary && typeof cvDecision.fitSummary === 'object' ? cvDecision.fitSummary.requirements : null;
  const hasValidReqs = Array.isArray(savedReqs)
    && savedReqs.length > 0
    && savedReqs.every((item) => item && typeof item === 'object' && typeof item.label === 'string' && typeof item.status === 'string');
  let rawSummary = null;
  if (hasValidReqs) {
    rawSummary = formatFitSummaryText(savedReqs);
  } else if (typeof cvDecision.fitSummary === 'string') {
    rawSummary = cvDecision.fitSummary;
  } else if (cvDecision.fitSummary && typeof cvDecision.fitSummary === 'object' && typeof cvDecision.fitSummary.summary === 'string') {
    rawSummary = cvDecision.fitSummary.summary;
  } else {
    const parts = [];
    if (typeof cvDecision.overlapPercent === 'number' && Number.isFinite(cvDecision.overlapPercent)) {
      parts.push(`${cvDecision.overlapPercent}% match`);
    }
    const matched = Array.isArray(cvDecision.matchedSkills) ? cvDecision.matchedSkills.filter((s) => typeof s === 'string' && s.trim()) : [];
    if (matched.length > 0) {
      parts.push(`matched: ${matched.slice(0, 5).join(', ')}`);
    }
    const missing = [
      ...(Array.isArray(cvDecision.missingMustHaves) ? cvDecision.missingMustHaves : []),
      ...(Array.isArray(cvDecision.missingSkills) ? cvDecision.missingSkills : []),
    ].filter((s) => typeof s === 'string' && s.trim());
    if (missing.length > 0) {
      parts.push(`missing: ${missing.slice(0, 5).join(', ')}`);
    }
    if (parts.length === 0 && Array.isArray(cvDecision.reviewReasons) && cvDecision.reviewReasons.length > 0) {
      parts.push(String(cvDecision.reviewReasons[0]));
    }
    if (parts.length > 0) rawSummary = parts.join('; ');
  }
  const choiceReason = typeof cvDecision.choiceReason === 'string' && cvDecision.choiceReason.trim()
    ? cvDecision.choiceReason.trim()
    : null;
  if (choiceReason) {
    rawSummary = rawSummary ? `${rawSummary}\n${choiceReason}` : choiceReason;
  }
  const metRaw = Array.isArray(cvDecision.fitSummary?.met)
    ? cvDecision.fitSummary.met
    : (Array.isArray(cvDecision.matchedSkills) ? cvDecision.matchedSkills : []);
  const missingRaw = Array.isArray(cvDecision.fitSummary?.missing)
    ? cvDecision.fitSummary.missing
    : [
        ...(Array.isArray(cvDecision.missingMustHaves) ? cvDecision.missingMustHaves : []),
        ...(Array.isArray(cvDecision.missingSkills) ? cvDecision.missingSkills : []),
      ];
  return {
    fitSummary: clampMultiline(rawSummary, INBOX_LIMITS.fitSummary),
    metRequirements: cleanRequirementsList(metRaw),
    missingRequirements: cleanRequirementsList(missingRaw),
  };
}

function findMatchingBankAnswer(bankEntry, question, verifiedIds) {
  if (!bankEntry || !Array.isArray(bankEntry.answers)) return null;
  const ans = question.answer;
  const exact = bankEntry.answers.find((item) => (
    item
    && item.scope === ans.scope
    && (item.jobId ?? null) === (ans.givenFor ?? null)
    && (item.source ?? 'manual') === (ans.source ?? 'manual')
    && item.savedAt === ans.savedAt
    && JSON.stringify(item.value) === JSON.stringify(ans.value)
  ));
  if (exact) return exact;
  return bankEntry.answers.find((item) => (
    item
    && item.scope === ans.scope
    && (item.scope !== 'never' || verifiedIds.has(item.jobId))
    && JSON.stringify(item.value) === JSON.stringify(ans.value)
  )) ?? null;
}

export function collectJobInboxAnswers(home, job, route, { accountEmail = null } = {}) {
  const questionsDoc = readOptionalDocument(home, 'questions');
  const bank = bankOf(questionsDoc);
  const standard = standardOf(questionsDoc);
  const qSyncEmail = typeof questionsDoc?.sync?.accountEmail === 'string' && questionsDoc.sync.accountEmail.trim()
    ? questionsDoc.sync.accountEmail.trim().toLowerCase()
    : null;
  const normalizedAcc = accountEmail ? normalizeAccountEmail(accountEmail, 'account.email') : null;
  const syncAccountMatches = qSyncEmail === null || normalizedAcc === null || qSyncEmail === normalizedAcc;
  const verifiedIds = new Set(verifiedJobIds(job));

  let resolved = null;
  if (route?.id && parseJobId(route.id)) {
    try {
      resolved = resolveForm(home, job.id, { routeId: route.id });
    } catch {
      resolved = null;
    }
  }

  const collected = [];
  const unsyncedNonSensitive = [];
  let unstoreableForRemote = false;

  if (resolved) {
    for (const question of resolved.questions) {
      if (question.answer?.state !== 'saved') continue;
      if (isLocalOnlyAnswer({ label: question.label, category: question.category })) {
        continue;
      }
      if (question.answer.origin === 'standard-answer') {
        const std = question.answer.standard;
        if (!std || std.topic === 'location') continue;
        const stdKey = standardEntryKey(std);
        const stdEntry = standard.find((item) => standardEntryKey(item) === stdKey);
        if (!stdEntry) continue;
        const val = standardRemoteValue(stdEntry);
        if (!val.ok || isStandardRemoteUnstoreable(stdEntry)) {
          unstoreableForRemote = true;
          continue;
        }
        if (!syncAccountMatches || isStandardDirty(stdEntry)) {
          unsyncedNonSensitive.push({
            kind: 'standard',
            topic: stdEntry.topic,
            ...(stdEntry.skill ? { skill: stdEntry.skill } : {}),
            questionId: question.questionId,
            label: question.label,
            reason: !syncAccountMatches ? 'account-mismatch' : stdEntry.remote?.id ? 'dirty' : 'unsynced',
          });
          continue;
        }
        const spec = standardRemoteSpec(stdEntry);
        collected.push({
          id: stdEntry.remote.id,
          questionId: spec?.questionId ?? question.questionId,
          label: stdEntry.remote.label ?? question.label,
          value: val.value,
          kind: val.kind,
          category: question.category,
          scope: spec?.scope ?? 'global',
          jobId: null,
          updatedAt: stdEntry.remote.updatedAt ?? null,
        });
        continue;
      }

      const bankEntry = bank.find((item) => item.id === question.questionId);
      const answer = findMatchingBankAnswer(bankEntry, question, verifiedIds);
      if (!answer) continue;
      const answerCategory = answer.category ?? question.category;
      if (
        isLocalOnlyAnswer({ entry: bankEntry, answer, label: question.label, category: question.category })
        || !REMOTE_CATEGORIES.includes(answerCategory)
      ) {
        continue;
      }
      if (answer.scope === 'never' && !verifiedIds.has(answer.jobId)) continue;
      if (answer.search === true || question.search === true || (Array.isArray(answer.options) && answer.options.length > 100)) {
        unstoreableForRemote = true;
        continue;
      }
      if (!syncAccountMatches || isAnswerDirty(answer)) {
        unsyncedNonSensitive.push({
          kind: 'question',
          questionId: question.questionId,
          label: question.label,
          reason: !syncAccountMatches ? 'account-mismatch' : answer.remote?.id ? 'dirty' : 'unsynced',
        });
        continue;
      }
      collected.push({
        id: answer.remote.id,
        questionId: question.questionId,
        label: bankEntry?.text ?? question.label,
        value: canonicalValue(answer.kind, answer.value),
        kind: answer.kind,
        category: answerCategory,
        scope: answer.scope,
        jobId: answer.jobId ?? null,
        updatedAt: answer.remote.updatedAt ?? null,
      });
    }
  } else {
    for (const stdEntry of standard) {
      const spec = standardRemoteSpec(stdEntry);
      if (!spec || LOCAL_ONLY_CATEGORIES.includes(spec.category)) continue;
      const val = standardRemoteValue(stdEntry);
      if (!val.ok || isStandardRemoteUnstoreable(stdEntry)) {
        unstoreableForRemote = true;
        continue;
      }
      if (!syncAccountMatches || isStandardDirty(stdEntry)) {
        unsyncedNonSensitive.push({
          kind: 'standard',
          topic: stdEntry.topic,
          ...(stdEntry.skill ? { skill: stdEntry.skill } : {}),
          questionId: spec.questionId,
          label: stdEntry.remote?.label ?? spec.label,
          reason: !syncAccountMatches ? 'account-mismatch' : stdEntry.remote?.id ? 'dirty' : 'unsynced',
        });
        continue;
      }
      collected.push({
        id: stdEntry.remote.id,
        questionId: spec.questionId,
        label: stdEntry.remote.label ?? spec.label,
        value: val.value,
        kind: val.kind,
        category: spec.category,
        scope: spec.scope,
        jobId: null,
        updatedAt: stdEntry.remote.updatedAt ?? null,
      });
    }
    const forms = new Map();
    const formFieldOf = (answer, questionId) => {
      if (typeof answer?.jobId !== 'string') return null;
      if (!forms.has(answer.jobId)) {
        let form = null;
        try {
          form = loadForm(home, answer.jobId);
        } catch {
          form = null;
        }
        forms.set(answer.jobId, form);
      }
      return forms.get(answer.jobId)?.fields?.find((item) => item.questionId === questionId) ?? null;
    };
    for (const bankEntry of bank) {
      if (isLocalOnlyAnswer({ entry: bankEntry })) {
        continue;
      }
      for (const answer of bankEntry.answers) {
        const answerCategory = answer.category ?? bankEntry.category;
        const formField = formFieldOf(answer, bankEntry.id);
        const formCat = formField ? classifyField(formField).category : null;
        if (
          isLocalOnlyAnswer({ entry: bankEntry, answer, category: answerCategory, formField })
          || LOCAL_ONLY_CATEGORIES.includes(formCat)
          || !REMOTE_CATEGORIES.includes(answerCategory)
        ) {
          continue;
        }
        if (!verifiedIds.has(answer.jobId)) continue;
        if (answer.search === true || (Array.isArray(answer.options) && answer.options.length > 100)) {
          unstoreableForRemote = true;
          continue;
        }
        if (!syncAccountMatches || isAnswerDirty(answer)) continue;
        collected.push({
          id: answer.remote.id,
          questionId: bankEntry.id,
          label: bankEntry.text ?? null,
          value: canonicalValue(answer.kind, answer.value),
          kind: answer.kind,
          category: answerCategory,
          scope: answer.scope,
          jobId: answer.jobId ?? null,
          updatedAt: answer.remote.updatedAt ?? null,
        });
      }
    }
  }

  const deduped = [];
  const seenIds = new Set();
  for (const item of collected) {
    if (typeof item.id !== 'string' || !item.id || item.id.length > INBOX_LIMITS.idChars) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    deduped.push(item);
    if (deduped.length >= INBOX_LIMITS.answerIds) break;
  }

  return {
    answerIds: deduped.map((item) => item.id),
    answers: deduped,
    unsyncedNonSensitive,
    unstoreableForRemote,
  };
}

export function computeInboxMaterialHash({
  externalJobKey,
  jobTitle,
  company,
  jobUrl,
  workType,
  description,
  cvId,
  answerIds,
  answers,
}) {
  const answerMap = new Map();
  for (const item of Array.isArray(answers) ? answers : []) {
    if (item && typeof item.id === 'string') {
      answerMap.set(item.id, item.value);
    }
  }
  const sortedIds = [...new Set(Array.isArray(answerIds) ? answerIds : [])].sort();
  const canonical = {
    externalJobKey: externalJobKey ?? null,
    jobTitle: jobTitle ?? null,
    company: company ?? null,
    jobUrl: normalizeUrlForCompare(jobUrl),
    workType: workType ?? null,
    description: description ?? null,
    cvId: cvId ?? null,
    answerIds: sortedIds,
    answers: sortedIds.map((id) => ({ id, value: answerMap.has(id) ? answerMap.get(id) : null })),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function autoPdfIssue(home, profile, cvs) {
  if (!profile || profile.pdf?.autoGenerate !== true || !profile.cvId || isLocalCvId(profile.cvId) || hasLocalPrefix(profile.cvId)) {
    return null;
  }
  const jobIdProp = profile.jobCopy?.jobId ? { jobId: profile.jobCopy.jobId } : {};
  const liveCv = Array.isArray(cvs) ? (cvs.find((cv) => cv && (cv.id === profile.cvId || cv.cvId === profile.cvId)) ?? null) : null;
  const cvUpdatedAt = normalizeCvUpdatedAt(liveCv?.updatedAt);
  const genPdf = readGeneratedPdf(home, profile.cvId);
  if (!genPdf) {
    return { code: 'cv-pdf-missing', profileId: profile.id, ...jobIdProp, cvId: profile.cvId, cvUpdatedAt };
  }
  if (cvUpdatedAt === null) {
    return { code: 'cv-pdf-unchecked', profileId: profile.id, ...jobIdProp, cvId: profile.cvId, cvUpdatedAt: null };
  }
  if (normalizeCvUpdatedAt(genPdf.generated.cvUpdatedAt) !== cvUpdatedAt) {
    return { code: 'cv-pdf-stale', profileId: profile.id, ...jobIdProp, cvId: profile.cvId, cvUpdatedAt };
  }
  return null;
}

function selectInboxJobProfile({
  config,
  job,
  profile,
  existing,
  account,
  prepare,
  jobTitle,
  company,
  jobUrl,
  workType,
  description,
  fitText,
  answersBundle,
}) {
  if (prepare !== true || jobCopySettings(config).enabledAt === null || !profile) {
    return { profile, needsJobCopy: null };
  }
  const hasDriftAtRevision = Boolean(
    existing?.approvalDrift && existing.approvalDrift.revision === existing.inboxRevision,
  );
  if (existing && existing.inboxState === 'approved' && existing.cvId && !hasDriftAtRevision) {
    const approvedState = jobCopyState({
      config,
      job,
      profile,
      approval: { cvId: existing.cvId, cvVersion: existing.cvVersion ?? null },
    });
    if (!approvedState.reason && approvedState.profile?.cvId === existing.cvId) {
      const approvedHash = computeInboxMaterialHash({
        externalJobKey: job.id,
        jobTitle,
        company,
        jobUrl,
        workType,
        description,
        cvId: existing.cvId,
        answerIds: answersBundle.answerIds,
        answers: answersBundle.answers,
      });
      if (
        jobUrl
        && description
        && fitText
        && answersBundle.unsyncedNonSensitive.length === 0
        && !isLocalCvId(existing.cvId)
        && !hasLocalPrefix(existing.cvId)
        && approvedHash === existing.materialHash
      ) {
        return { profile: approvedState.profile, needsJobCopy: null };
      }
    }
  }
  const state = jobCopyState({ config, job, profile });
  let needsJobCopy = null;
  if (state.reason) {
    needsJobCopy = { jobId: job.id, profileId: profile.id, reason: state.reason };
  } else if (
    state.profile?.jobCopy
    && Array.isArray(account?.cvs)
    && !account.cvs.some((cv) => cv && (cv.id === state.profile.cvId || cv.cvId === state.profile.cvId))
  ) {
    needsJobCopy = {
      jobId: job.id,
      profileId: profile.id,
      reason: `The CV copy made for ${job.id} is no longer in CVBuilderKit; run cv job-copy plan ${job.id} first.`,
    };
  }
  return { profile: state.profile, needsJobCopy };
}

function buildInboxFitSummary({ config, job, profile, effectiveProfile, existing, cvIdForPayload, fitText }) {
  let driftCode = existing?.approvalDrift?.reason && Object.hasOwn(JOB_COPY_DRIFT_REASONS, existing.approvalDrift.reason)
    ? existing.approvalDrift.reason
    : null;
  if (
    !driftCode
    && existing?.inboxState === 'approved'
    && existing.cvId
    && jobCopyOf(job, existing.cvId)
    && cvIdForPayload
  ) {
    const copyDrift = approvedCopyDrift({
      settings: jobCopySettings(config),
      job,
      profile,
      cvId: existing.cvId,
      cvVersion: existing.cvVersion ?? null,
    });
    driftCode = cvIdForPayload !== existing.cvId ? (copyDrift ?? 'job-copy-replaced') : copyDrift;
  }
  const driftLine = driftCode ? JOB_COPY_DRIFT_REASONS[driftCode] : null;
  let warningLine = null;
  if (effectiveProfile?.jobCopy && effectiveProfile.jobCopy.verdict !== 'passed') {
    const note = typeof effectiveProfile.jobCopy.note === 'string' ? effectiveProfile.jobCopy.note.trim() : '';
    warningLine = note ? `${FLAGGED_COPY_WARNING} ${note}` : FLAGGED_COPY_WARNING;
  }
  const prefixParts = [driftLine, warningLine].filter(Boolean);
  if (prefixParts.length === 0) return fitText;
  const prefix = prefixParts.join('\n\n');
  const remaining = INBOX_LIMITS.fitSummary - prefix.length - 2;
  if (fitText && remaining > 0) {
    const shortened = clampMultiline(fitText, remaining);
    if (shortened) return `${prefix}\n\n${shortened}`;
  }
  return clampMultiline(prefix, INBOX_LIMITS.fitSummary);
}

export function planInboxPush(home, { account, jobIds = [], prepare = false, now = new Date().toISOString() } = {}) {
  const accountEmail = assertConfirmedInboxAccount(home, account, 'inbox push plan');
  const config = readDocument(home, 'config');
  const settings = inboxSettings(config);
  if (settings.upload === null) {
    throw new UserError(`${INBOX_UPLOAD_NOTICE} Ask the user once before uploading jobs, then run inbox upload on --accept-upload or inbox upload off.`);
  }
  if (settings.upload.decision === 'declined') {
    return {
      consent: 'declined',
      skipped: 'consent-declined',
      accountEmail,
      calls: [],
      skippedJobs: [],
    };
  }

  const profilesDoc = readDocument(home, 'profiles');
  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const jobsDoc = readDocument(home, 'jobs');
  const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const inboxDoc = readInboxDoc(home);
  const appliedKeys = collectAppliedKeys(jobsMap, [...(appsDoc.applications ?? []), ...(pendingDoc.pending ?? [])]);

  let targets = [];
  if (Array.isArray(jobIds) && jobIds.length > 0) {
    const seen = new Set();
    for (const rawId of jobIds) {
      const job = resolveInboxJob(jobsMap, rawId);
      if (!job) throw new UserError(`Job "${rawId}" was not found in jobs.json.`);
      if (!seen.has(job.id)) {
        seen.add(job.id);
        targets.push(job);
      }
    }
  } else {
    targets = Object.values(jobsMap)
      .filter((job) => job && typeof job === 'object' && (job.status === 'new' || job.status === 'potential'))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  const priorities = readPriorities(home);
  const calls = [];
  const skippedJobs = [];

  for (const job of targets) {
    const jobId = safeJobId(job?.id);
    if (!jobId) {
      skippedJobs.push({ jobId: null, reason: 'invalid-job-id' });
      continue;
    }
    if (job.status === 'applied' || jobIdentityKeys(job).some((key) => appliedKeys.has(key))) {
      skippedJobs.push({ jobId, reason: 'already-applied' });
      continue;
    }
    if (job.status === 'closed' || job.status === 'skipped') {
      skippedJobs.push({ jobId, reason: `job-${job.status}` });
      continue;
    }
    const existing = getInboxEntry(inboxDoc, accountEmail, jobId);
    if (existing && ['rejected', 'sending', 'applied'].includes(existing.inboxState)) {
      skippedJobs.push({ jobId, reason: `inbox-${existing.inboxState}`, inboxState: existing.inboxState });
      continue;
    }

    const jobTitle = clampSingleLine(job.title, INBOX_LIMITS.title);
    const company = clampSingleLine(job.company, INBOX_LIMITS.company);
    if (!jobTitle || !company) {
      skippedJobs.push({ jobId, reason: 'missing-title-or-company' });
      continue;
    }

    const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
    const decision = resolvedCv.decision ?? job.cvDecision ?? null;
    const routeClass = classifyJobRoute(home, job, config);
    const rawSafeJobUrl = routeClass.jobUrl ? safeJobUrl(routeClass.jobUrl, { allowManual: true }) : null;
    const jobUrl = rawSafeJobUrl ? sanitizeOutboundUrl(rawSafeJobUrl) : null;
    const location = clampSingleLine(job.location, INBOX_LIMITS.location);
    const salaryText = clampSingleLine(job.salaryText ?? job.salary, INBOX_LIMITS.salary);
    const workType = VALID_WORK_TYPES.has(job.workType) ? job.workType : null;
    const fullDescription = readDescriptionText(home, job);
    const description = clampDescriptionForInbox(fullDescription);
    const { fitSummary: fitText, metRequirements, missingRequirements } = extractFitPayload(decision);

    const profile = job.selectedProfileId
      ? profiles.find((item) => item && item.id === job.selectedProfileId) ?? null
      : (decision?.cvId ? profiles.find((item) => item && item.cvId === decision.cvId) ?? null : null);
    const ruleIssue = profile
      ? searchRuleIssue(job, profile, { description: fullDescription, priorities })
      : jobRuleIssue(job, profiles, { description: fullDescription, priorities });
    if (ruleIssue) {
      skippedJobs.push({ jobId, reason: 'outside-search-rules', detail: ruleIssue });
      continue;
    }
    const answersBundle = collectJobInboxAnswers(home, job, routeClass.route, { accountEmail });
    const { profile: effectiveProfile, needsJobCopy } = selectInboxJobProfile({
      config,
      job,
      profile,
      existing,
      account,
      prepare,
      jobTitle,
      company,
      jobUrl,
      workType,
      description,
      fitText,
      answersBundle,
    });
    const rawCvId = effectiveProfile?.cvId ?? (decision?.action === 'use' ? decision.cvId : null) ?? null;
    const localCvCannotPrepare = needsJobCopy ? false : (Boolean(rawCvId) && (isLocalCvId(rawCvId) || hasLocalPrefix(rawCvId)));
    const needsAnswerSync = answersBundle.unsyncedNonSensitive.length > 0;

    const prepareBlockers = [];
    if (prepare === true) {
      if (!jobUrl) prepareBlockers.push('missing-url');
      if (!description) prepareBlockers.push('missing-description');
      if (!fitText) prepareBlockers.push('missing-fit-summary');
      if (needsJobCopy) prepareBlockers.push('missing-job-copy');
      else if (!rawCvId) prepareBlockers.push('missing-cv');
      else if (localCvCannotPrepare) prepareBlockers.push('local-cv');
      if (needsAnswerSync) prepareBlockers.push('unsynced-answers');
    }

    if (
      needsJobCopy
      && prepareBlockers.length === 1
      && prepareBlockers[0] === 'missing-job-copy'
      && (existing?.inboxState === 'prepared' || existing?.inboxState === 'approved')
    ) {
      skippedJobs.push({
        jobId,
        reason: 'needs-job-copy',
        inboxState: existing.inboxState,
        prepareBlockers,
        needsJobCopy,
      });
      continue;
    }

    const canPrepare = prepare === true && prepareBlockers.length === 0;
    const targetState = canPrepare ? 'prepared' : 'found';
    const cvIdForPayload = canPrepare ? rawCvId : null;
    const answerIdsForPayload = canPrepare ? answersBundle.answerIds : [];
    const answersForHash = canPrepare ? answersBundle.answers : [];
    const pdfIssue = prepare === true && !needsJobCopy ? autoPdfIssue(home, effectiveProfile, account?.cvs) : null;
    const pdfWarning = pdfIssue && (pdfIssue.code === 'cv-pdf-missing' || pdfIssue.code === 'cv-pdf-stale')
      ? {
          code: pdfIssue.code,
          profileId: pdfIssue.profileId,
          ...(pdfIssue.jobId ? { jobId: pdfIssue.jobId } : {}),
          cvId: pdfIssue.cvId,
          cvUpdatedAt: pdfIssue.cvUpdatedAt,
          message: pdfIssue.code === 'cv-pdf-missing'
            ? 'The PDF of this CV is not on this computer yet. Make it now so an approved job can be sent without waiting.'
            : 'The PDF of this CV on this computer is older than the CV. Make it again now so an approved job can be sent without waiting.',
        }
      : null;

    const materialHash = computeInboxMaterialHash({
      externalJobKey: jobId,
      jobTitle,
      company,
      jobUrl,
      workType,
      description,
      cvId: cvIdForPayload,
      answerIds: answerIdsForPayload,
      answers: answersForHash,
    });

    const hasJobCopyApprovalDrift = Boolean(
      existing
      && existing.inboxState === 'approved'
      && existing.approvalDrift
      && existing.approvalDrift.revision === existing.inboxRevision
      && existing.approvalDrift.reason,
    );
    const currentCopyVersion = effectiveProfile?.jobCopy && Number.isSafeInteger(effectiveProfile.jobCopy.version)
      ? effectiveProfile.jobCopy.version
      : null;
    const cvVersionChanged = Boolean(
      existing
      && existing.cvId === cvIdForPayload
      && currentCopyVersion !== null
      && Number.isSafeInteger(existing.cvVersion)
      && existing.cvVersion >= 0
      && currentCopyVersion > existing.cvVersion,
    );
    const unchanged = Boolean(
      !hasJobCopyApprovalDrift
      && !cvVersionChanged
      && existing
      && existing.materialHash === materialHash
      && (existing.inboxState === targetState || (existing.inboxState === 'approved' && targetState === 'prepared')),
    );
    if (unchanged) {
      skippedJobs.push({
        jobId,
        reason: 'unchanged',
        inboxState: existing.inboxState,
        ...(prepare === true && localCvCannotPrepare ? { localCvCannotPrepare: true } : {}),
        ...(prepare === true && needsAnswerSync ? { needsAnswerSync: true, unsyncedQuestions: answersBundle.unsyncedNonSensitive } : {}),
        ...(prepare === true && prepareBlockers.length > 0 ? { prepareBlockers } : {}),
        ...(needsJobCopy ? { needsJobCopy } : {}),
        ...(pdfWarning ? { pdfWarning } : {}),
      });
      continue;
    }

    const rawFitSummary = canPrepare
      ? buildInboxFitSummary({ config, job, profile, effectiveProfile, existing, cvIdForPayload, fitText })
      : fitText;
    const fitSummary = rawFitSummary ? scrubSecretsFromText(rawFitSummary) : rawFitSummary;

    const args = {
      externalJobKey: jobId,
      jobTitle,
      company,
      ...(jobUrl ? { jobUrl } : {}),
      ...(location ? { location } : {}),
      ...(workType ? { workType } : {}),
      ...(salaryText ? { salaryText } : {}),
      ...(description ? { description } : {}),
      ...(fitSummary ? { fitSummary } : {}),
      metRequirements,
      missingRequirements,
      ...(canPrepare ? { cvId: cvIdForPayload, answerIds: answerIdsForPayload } : {}),
      ...(existing?.inboxRevision ? { expectedRevision: existing.inboxRevision } : {}),
    };

    calls.push({
      jobId,
      tool: 'save_inbox_job',
      targetState,
      routeKind: routeClass.kind,
      canRemoteSend: routeClass.canRemoteSend,
      materialHash,
      unstoreableForRemote: answersBundle.unstoreableForRemote,
      ...(prepare === true ? {
        localCvCannotPrepare,
        needsAnswerSync,
        unsyncedQuestions: answersBundle.unsyncedNonSensitive,
        prepareBlockers,
        ...(needsJobCopy ? { needsJobCopy } : {}),
        ...(pdfWarning ? { pdfWarning } : {}),
      } : {}),
      args,
    });
  }

  return {
    consent: 'granted',
    accountEmail,
    calls,
    skippedJobs,
  };
}

export function recordInboxPush(
  home,
  jobId,
  { account, result, materialHash = null, unstoreableForRemote = false, now = new Date().toISOString() } = {},
) {
  const responseAccount = result && typeof result === 'object' && Object.hasOwn(result, 'account') ? result.account : null;
  const accountEmail = assertConfirmedInboxAccount(home, account, 'inbox push record', { responseAccount });
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new UserError('inbox push record needs the save_inbox_job result object.');
  }

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const resolved = resolveInboxJob(jobsMap, jobId);
    const canonicalJobId = resolved?.id ?? normalizeInboxJobKey(jobId);
    const inboxDoc = readInboxDoc(home);
    const key = entryKey(accountEmail, canonicalJobId);
    const existing = inboxDoc.entries[key] ?? null;

    if (result.outcome === 'already_applied') {
      inboxDoc.entries[key] = {
        ...(existing ?? {}),
        accountEmail,
        jobId: canonicalJobId,
        externalJobKey: existing?.externalJobKey ?? canonicalJobId,
        applicationId: typeof result.applicationId === 'string' ? result.applicationId : existing?.applicationId ?? null,
        inboxState: 'applied',
        inboxRevision: existing?.inboxRevision ?? null,
        approvalDrift: null,
        verifiedApproval: null,
        activeClaim: null,
        lastSyncedAt: now,
        updatedAt: now,
      };
      writeInboxDoc(home, inboxDoc);
      return {
        jobId: canonicalJobId,
        outcome: 'already_applied',
        inboxState: 'applied',
        applicationId: inboxDoc.entries[key].applicationId,
      };
    }

    const jobRecord = result.job;
    if (
      !jobRecord
      || typeof jobRecord !== 'object'
      || typeof jobRecord.id !== 'string'
      || !jobRecord.id
      || !INBOX_STATES.includes(jobRecord.inboxState)
      || typeof jobRecord.inboxRevision !== 'string'
      || !jobRecord.inboxRevision
    ) {
      throw new UserError('inbox push record needs a valid save_inbox_job result containing job.id, job.inboxState, and job.inboxRevision.');
    }

    const keepVerified = jobRecord.inboxState === 'approved' && existing?.verifiedApproval?.revision === jobRecord.inboxRevision
      ? existing.verifiedApproval
      : null;

    inboxDoc.entries[key] = {
      accountEmail,
      jobId: canonicalJobId,
      externalJobKey: typeof jobRecord.externalJobKey === 'string' ? jobRecord.externalJobKey : canonicalJobId,
      applicationId: jobRecord.id,
      inboxState: jobRecord.inboxState,
      inboxRevision: jobRecord.inboxRevision,
      cvId: jobRecord.cvId ?? null,
      cvVersion: jobRecord.cvVersion ?? null,
      jobUrl: jobRecord.jobUrl ?? null,
      selectedAnswerIds: Array.isArray(jobRecord.selectedAnswerIds) ? [...jobRecord.selectedAnswerIds] : [],
      materialHash: materialHash ?? existing?.materialHash ?? null,
      unstoreableForRemote: Boolean(unstoreableForRemote),
      pdfRequiredRevision: existing?.pdfRequiredRevision === jobRecord.inboxRevision ? jobRecord.inboxRevision : null,
      approvalDrift: nextApprovalDrift(existing, jobRecord.inboxState, jobRecord.inboxRevision),
      rejectionReason: jobRecord.inboxState === 'rejected' ? (jobRecord.rejectionReason ?? existing?.rejectionReason ?? null) : null,
      verifiedApproval: keepVerified,
      activeClaim: jobRecord.inboxState === 'sending' ? (existing?.activeClaim ?? null) : null,
      lastSyncedAt: now,
      updatedAt: now,
    };
    writeInboxDoc(home, inboxDoc);

    return {
      jobId: canonicalJobId,
      applicationId: jobRecord.id,
      inboxState: jobRecord.inboxState,
      inboxRevision: jobRecord.inboxRevision,
    };
  });
}

export function ingestInboxList(home, input, { now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('inbox pull needs JSON with account and pages (or jobs) from list_inbox_jobs.');
  }
  const accountEmail = assertConfirmedInboxAccount(home, input.account, 'inbox pull');
  const pages = Array.isArray(input.pages)
    ? input.pages
    : [{ account: input.account?.account ?? input.account, jobs: input.jobs, counts: input.counts, hasMore: input.hasMore }];

  if (pages.length === 0) {
    throw new UserError('inbox pull needs at least one list_inbox_jobs page.');
  }

  const allItems = [];
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    assertConfirmedInboxAccount(home, input.account, `inbox pull pages[${i}]`, { responseAccount: page });
    if (!Array.isArray(page.jobs)) {
      throw new UserError(`pages[${i}].jobs must be an array from list_inbox_jobs.`);
    }
    for (const item of page.jobs) {
      allItems.push(item);
    }
  }

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const remoteSendOn = inboxSettings(config).remoteSend !== null;
    const jobsDoc = readDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const inboxDoc = readInboxDoc(home);

    let updatedCount = 0;
    let jobsDirty = false;
    const approvedHandoff = [];
    const approvedAssisted = [];
    const approvedRemote = [];
    const approvalLost = [];
    const rejected = [];
    const inFlightSending = [];
    const applied = [];
    const unknownJobs = [];

    for (const item of allItems) {
      if (
        !item
        || typeof item !== 'object'
        || typeof item.id !== 'string'
        || !item.id
        || typeof item.externalJobKey !== 'string'
        || !item.externalJobKey
        || !INBOX_STATES.includes(item.inboxState)
        || typeof item.inboxRevision !== 'string'
        || !item.inboxRevision
      ) {
        throw new UserError('Each list_inbox_jobs item must include id, externalJobKey, inboxState, and inboxRevision.');
      }

      const localJob = resolveInboxJob(jobsMap, item.externalJobKey);
      const entryJobId = localJob?.id ?? item.externalJobKey;
      const key = entryKey(accountEmail, entryJobId);
      const existing = inboxDoc.entries[key] ?? null;
      const rejectionReason = item.inboxState === 'rejected' && typeof item.rejectionReason === 'string'
        ? item.rejectionReason.slice(0, INBOX_LIMITS.rejectionReason)
        : null;
      const lostCode = detectLostCopyApproval({
        config,
        job: localJob,
        existing,
        remoteState: item.inboxState,
        approvalLostReason: item.approvalLostReason,
      });
      const approvalDrift = lostCode
        ? { revision: item.inboxRevision, reason: lostCode }
        : nextApprovalDrift(existing, item.inboxState, item.inboxRevision);

      const entry = {
        accountEmail,
        jobId: entryJobId,
        externalJobKey: item.externalJobKey,
        applicationId: item.id,
        inboxState: item.inboxState,
        inboxRevision: item.inboxRevision,
        cvId: item.cvId ?? existing?.cvId ?? null,
        cvVersion: item.cvVersion ?? existing?.cvVersion ?? null,
        jobUrl: item.jobUrl ?? existing?.jobUrl ?? null,
        selectedAnswerIds: Array.isArray(item.selectedAnswerIds) ? [...item.selectedAnswerIds] : (existing?.selectedAnswerIds ?? []),
        materialHash: existing?.materialHash ?? null,
        unstoreableForRemote: Boolean(existing?.unstoreableForRemote),
        pdfRequiredRevision: existing?.pdfRequiredRevision === item.inboxRevision ? item.inboxRevision : null,
        approvalDrift,
        rejectionReason,
        verifiedApproval: item.inboxState === 'approved' && existing?.verifiedApproval?.revision === item.inboxRevision
          ? existing.verifiedApproval
          : null,
        activeClaim: item.inboxState === 'sending' ? (existing?.activeClaim ?? null) : null,
        lastSyncedAt: now,
        updatedAt: now,
      };
      inboxDoc.entries[key] = entry;
      updatedCount += 1;

      if (!localJob) {
        unknownJobs.push({ externalJobKey: item.externalJobKey, applicationId: item.id, inboxState: item.inboxState });
        if (item.inboxState === 'sending') {
          inFlightSending.push({ jobId: entryJobId, applicationId: item.id, inboxRevision: item.inboxRevision, attemptId: entry.activeClaim?.attemptId ?? null });
        } else if (item.inboxState === 'applied') {
          applied.push({ jobId: entryJobId, applicationId: item.id });
        }
        continue;
      }

      if (lostCode) {
        approvalLost.push({
          jobId: localJob.id,
          applicationId: item.id,
          inboxRevision: item.inboxRevision,
          code: lostCode,
          reason: JOB_COPY_DRIFT_REASONS[lostCode],
        });
      }

      if (item.inboxState === 'rejected') {
        if (localJob.status === 'new' || localJob.status === 'potential') {
          localJob.status = 'skipped';
          localJob.selectedProfileId = null;
          localJob.skippedAt = now;
          jobsDirty = true;
        }
        rejected.push({ jobId: localJob.id, applicationId: item.id, rejectionReason });
      } else if (item.inboxState === 'sending') {
        inFlightSending.push({
          jobId: localJob.id,
          applicationId: item.id,
          inboxRevision: item.inboxRevision,
          attemptId: entry.activeClaim?.attemptId ?? null,
        });
      } else if (item.inboxState === 'applied') {
        applied.push({ jobId: localJob.id, applicationId: item.id });
      } else if (item.inboxState === 'approved') {
        const routeClass = classifyJobRoute(home, localJob, config);
        const itemOut = {
          jobId: localJob.id,
          applicationId: item.id,
          inboxRevision: item.inboxRevision,
          route: publicRoute(routeClass.route),
          kind: routeClass.kind,
          canRemoteSend: routeClass.canRemoteSend,
        };
        if (routeClass.kind === 'handoff') {
          approvedHandoff.push(itemOut);
        } else if (remoteSendOn && routeClass.canRemoteSend && !entry.unstoreableForRemote) {
          approvedRemote.push(itemOut);
        } else {
          approvedAssisted.push(itemOut);
        }
      }
    }

    writeInboxDoc(home, inboxDoc);
    if (jobsDirty) writeDocument(home, 'jobs', jobsDoc);

    return {
      accountEmail,
      updatedCount,
      approvedHandoff,
      approvedAssisted,
      approvedRemote,
      ...(approvalLost.length > 0 ? { approvalLost } : {}),
      rejected,
      inFlightSending,
      applied,
      unknownJobs,
    };
  });
}

export function verifyInboxApproval(home, jobId, { listCvs, detail, now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const accountEmail = assertConfirmedInboxAccount(home, listCvs, 'inbox verify', { responseAccount: detail });
  if (!detail || typeof detail !== 'object' || !detail.job || typeof detail.job !== 'object') {
    throw new UserError('inbox verify needs get_inbox_job detail JSON with job.');
  }
  const remoteJob = detail.job;
  if (typeof remoteJob.id !== 'string' || !remoteJob.id || typeof remoteJob.inboxRevision !== 'string' || !remoteJob.inboxRevision) {
    throw new UserError('get_inbox_job detail.job must include id and inboxRevision.');
  }

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const profilesDoc = readDocument(home, 'profiles');
    const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
    const jobsDoc = readDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const inboxDoc = readInboxDoc(home);

    const job = resolveInboxJob(jobsMap, jobId);
    const canonicalId = job?.id ?? remoteJob.externalJobKey ?? jobId;

    if (remoteJob.inboxState !== 'approved') {
      const key = entryKey(accountEmail, canonicalId);
      const existing = inboxDoc.entries[key] ?? null;
      const lostCode = detectLostCopyApproval({
        config,
        job,
        existing,
        remoteState: remoteJob.inboxState,
        approvalLostReason: remoteJob.approvalLostReason,
      });
      const nextDrift = lostCode
        ? { revision: remoteJob.inboxRevision, reason: lostCode }
        : nextApprovalDrift(existing, remoteJob.inboxState, remoteJob.inboxRevision);
      if (existing) {
        existing.inboxState = remoteJob.inboxState;
        existing.inboxRevision = remoteJob.inboxRevision;
        existing.verifiedApproval = null;
        existing.approvalDrift = nextDrift;
        existing.updatedAt = now;
        writeInboxDoc(home, inboxDoc);
      }
      const reasonCode = nextDrift?.reason && Object.hasOwn(JOB_COPY_DRIFT_REASONS, nextDrift.reason)
        ? nextDrift.reason
        : null;
      return {
        valid: false,
        reprepare: remoteJob.inboxState === 'found' || remoteJob.inboxState === 'prepared',
        jobId: canonicalId,
        applicationId: remoteJob.id,
        expectedRevision: remoteJob.inboxRevision,
        driftReasons: [`inbox-state-${remoteJob.inboxState ?? 'unknown'}`],
        ...(reasonCode ? { reason: JOB_COPY_DRIFT_REASONS[reasonCode] } : {}),
      };
    }

    const driftReasons = [];
    if (!job) {
      driftReasons.push('job-not-found');
    } else if (!jobIdentityKeys(job).includes(remoteJob.externalJobKey)) {
      driftReasons.push('external-key-mismatch');
    }

    const appliedKeys = collectAppliedKeys(jobsMap, [...(appsDoc.applications ?? []), ...(pendingDoc.pending ?? [])]);
    if (job && (job.status === 'applied' || jobIdentityKeys(job).some((key) => appliedKeys.has(key)))) {
      driftReasons.push('already-applied');
    }
    if (job?.workTypeConflict === true) {
      driftReasons.push('work-type-conflict');
    }

    const routeClass = job ? classifyJobRoute(home, job, config) : { kind: 'handoff', route: null, canRemoteSend: false, jobUrl: null };
    const rawSafeJobUrl = routeClass.jobUrl ? safeJobUrl(routeClass.jobUrl, { allowManual: true }) : null;
    const localJobUrl = rawSafeJobUrl ? sanitizeOutboundUrl(rawSafeJobUrl) : null;
    const localTitle = job ? clampSingleLine(job.title, INBOX_LIMITS.title) : null;
    const localCompany = job ? clampSingleLine(job.company, INBOX_LIMITS.company) : null;
    const localDescription = job ? clampDescriptionForInbox(readDescriptionText(home, job)) : null;

    if (job) {
      if (singleLine(remoteJob.jobTitle ?? '') !== (localTitle ?? '')) {
        driftReasons.push('title-changed');
      }
      if (singleLine(remoteJob.company ?? '') !== (localCompany ?? '')) {
        driftReasons.push('company-changed');
      }
      if (normalizeUrlForCompare(remoteJob.jobUrl) !== normalizeUrlForCompare(localJobUrl)) {
        driftReasons.push('url-changed');
      }
      if ((remoteJob.workType ?? null) !== (job.workType ?? null)) {
        driftReasons.push('work-type-changed');
      }
      const remoteDescription = cleanDescription(remoteJob.description ?? '');
      if (!localDescription || remoteDescription !== localDescription) {
        driftReasons.push('description-changed');
      }
    }

    if (!remoteJob.cvId) {
      driftReasons.push('cv-missing');
    } else if (remoteJob.cvDeleted === true) {
      driftReasons.push('cv-deleted');
    } else if (remoteJob.cvHasData !== true) {
      driftReasons.push('cv-no-data');
    } else if (
      remoteJob.cvVersion === null
      || remoteJob.cvVersion === undefined
      || remoteJob.cvCurrentVersion === null
      || remoteJob.cvCurrentVersion === undefined
      || remoteJob.cvVersion !== remoteJob.cvCurrentVersion
    ) {
      driftReasons.push('cv-version-changed');
    }

    const approvedCopy = job && remoteJob.cvId ? jobCopyOf(job, remoteJob.cvId) : null;
    const profile = approvedCopy
      ? (profiles.find((item) => item && item.id === approvedCopy.profileId) ?? null)
      : (remoteJob.cvId ? (profiles.find((item) => item && item.cvId === remoteJob.cvId) ?? null) : null);

    if (approvedCopy) {
      const copyDrift = approvedCopyDrift({
        settings: jobCopySettings(config),
        job,
        profile,
        cvId: remoteJob.cvId,
        cvVersion: remoteJob.cvVersion ?? null,
      });
      if (copyDrift) {
        driftReasons.push(copyDrift);
      }
      if (approvedCopy.review && approvedCopy.review.verdict !== 'passed') {
        const summaryNorm = normalizeWarningText(remoteJob.fitSummary);
        const warningNorm = normalizeWarningText(FLAGGED_COPY_WARNING);
        if (!summaryNorm.includes(warningNorm)) {
          driftReasons.push('job-copy-warning-missing');
        }
      }
    }

    if (job) {
      if (!profile) {
        driftReasons.push('profile-missing');
      } else {
        if (job.selectedProfileId && job.selectedProfileId !== profile.id) {
          driftReasons.push('selected-profile-changed');
        }
        const resolvedCv = resolveCvDecision(home, profilesDoc, job, { now });
        const decision = resolvedCv.decision ?? currentCvDecision(job, { home, profilesDoc }) ?? job.cvDecision ?? null;
        if (resolvedCv.recomputed && resolvedCv.decision) {
          job.cvDecision = resolvedCv.decision;
          writeDocument(home, 'jobs', jobsDoc);
        }
        const cvGate = cvDecisionGate(job, profile, { home, profilesDoc, decision });
        if (!cvGate.ok) {
          driftReasons.push('cv-gate-failed');
        }
      }
    }

    const remoteAnswerIds = Array.isArray(remoteJob.selectedAnswerIds) ? remoteJob.selectedAnswerIds : [];
    const remoteAnswersList = Array.isArray(remoteJob.selectedAnswers) ? remoteJob.selectedAnswers : [];
    const remoteAnswerMap = new Map();
    for (const ans of remoteAnswersList) {
      if (ans && typeof ans.id === 'string') {
        remoteAnswerMap.set(ans.id, ans);
      }
    }
    for (const id of remoteAnswerIds) {
      const remoteAns = remoteAnswerMap.get(id);
      if (!remoteAns) {
        driftReasons.push('answers-missing-detail');
        continue;
      }
      if (!REMOTE_CATEGORIES.includes(remoteAns.category) || LOCAL_ONLY_CATEGORIES.includes(remoteAns.category) || LOCAL_ONLY_CATEGORIES.includes(categoryOfText(remoteAns.label ?? ''))) {
        driftReasons.push('answers-sensitive-category');
      }
      if (remoteAns.scope === 'never' && remoteAns.jobId !== remoteJob.externalJobKey) {
        driftReasons.push('answers-wrong-job');
      }
    }

    const localAnswers = job
      ? collectJobInboxAnswers(home, job, routeClass.route, { accountEmail })
      : { answerIds: [], answers: [], unsyncedNonSensitive: [], unstoreableForRemote: false };

    if (localAnswers.unsyncedNonSensitive.length > 0) {
      driftReasons.push('answers-unsynced');
    } else if (JSON.stringify([...remoteAnswerIds].sort()) !== JSON.stringify([...localAnswers.answerIds].sort())) {
      driftReasons.push('answers-changed');
    } else {
      for (const localAns of localAnswers.answers) {
        const remoteAns = remoteAnswerMap.get(localAns.id);
        if (!remoteAns) {
          driftReasons.push('answers-changed');
          break;
        }
        if (typeof remoteAns.kind === 'string' && remoteAns.kind !== localAns.kind) {
          driftReasons.push('answers-changed');
          break;
        }
        const remoteVal = canonicalValue(localAns.kind, remoteAns.value);
        if (JSON.stringify(remoteVal) !== JSON.stringify(localAns.value)) {
          driftReasons.push('answers-changed');
          break;
        }
      }
    }

    const key = entryKey(accountEmail, canonicalId);
    const existing = inboxDoc.entries[key] ?? null;
    const materialHash = job
      ? computeInboxMaterialHash({
          externalJobKey: job.id,
          jobTitle: localTitle,
          company: localCompany,
          jobUrl: localJobUrl,
          workType: job.workType ?? null,
          description: localDescription,
          cvId: remoteJob.cvId,
          answerIds: remoteAnswerIds,
          answers: localAnswers.answers,
        })
      : null;
    if (
      job
      && existing
      && existing.applicationId === remoteJob.id
      && existing.cvId !== null
      && typeof existing.materialHash === 'string'
      && existing.materialHash !== materialHash
      && driftReasons.length === 0
    ) {
      driftReasons.push('answers-changed');
    }

    const uniqueDrift = [...new Set(driftReasons)];

    const writeUnverifiedApprovedEntry = (pdfRequiredRevision, approvalDriftValue = null) => {
      inboxDoc.entries[key] = {
        ...(existing ?? {}),
        accountEmail,
        jobId: canonicalId,
        externalJobKey: remoteJob.externalJobKey ?? existing?.externalJobKey ?? canonicalId,
        applicationId: remoteJob.id,
        inboxState: 'approved',
        inboxRevision: remoteJob.inboxRevision,
        cvId: remoteJob.cvId ?? null,
        cvVersion: remoteJob.cvVersion ?? null,
        jobUrl: remoteJob.jobUrl ?? null,
        selectedAnswerIds: [...remoteAnswerIds],
        unstoreableForRemote: localAnswers.unstoreableForRemote,
        ...(pdfRequiredRevision !== undefined ? { pdfRequiredRevision } : {}),
        approvalDrift: approvalDriftValue,
        verifiedApproval: null,
        activeClaim: null,
        lastSyncedAt: existing?.lastSyncedAt ?? now,
        updatedAt: now,
      };
      writeInboxDoc(home, inboxDoc);
    };

    if (uniqueDrift.length > 0) {
      const copyDriftCode = firstJobCopyDriftCode(uniqueDrift, Boolean(approvedCopy));
      writeUnverifiedApprovedEntry(undefined, { revision: remoteJob.inboxRevision, reason: copyDriftCode });
      return {
        valid: false,
        reprepare: true,
        jobId: canonicalId,
        applicationId: remoteJob.id,
        expectedRevision: remoteJob.inboxRevision,
        driftReasons: uniqueDrift,
        ...(copyDriftCode ? { reason: JOB_COPY_DRIFT_REASONS[copyDriftCode] } : {}),
      };
    }

    const effectiveProfile = jobCopyState({
      config,
      job,
      profile,
      approval: { cvId: remoteJob.cvId, cvVersion: remoteJob.cvVersion ?? null, verified: true },
    }).profile;

    const pdfRequired = existing?.pdfRequiredRevision === remoteJob.inboxRevision;
    if (pdfRequired && effectiveProfile.pdf?.autoGenerate !== true) {
      writeUnverifiedApprovedEntry(undefined, null);
      return {
        valid: false,
        reprepare: false,
        jobId: canonicalId,
        applicationId: remoteJob.id,
        expectedRevision: remoteJob.inboxRevision,
        driftReasons: ['cv-pdf-replaced'],
        reason: 'The approval is still good, but it must be sent with the PDF made from the approved CV. Switch this search profile back to the PDF cv-apply makes, then verify again.',
      };
    }

    const pdfIssue = autoPdfIssue(home, effectiveProfile, listCvs?.cvs);
    if (pdfIssue) {
      if (pdfIssue.cvUpdatedAt === null) {
        writeUnverifiedApprovedEntry(undefined, null);
        return {
          valid: false,
          reprepare: false,
          jobId: canonicalId,
          applicationId: remoteJob.id,
          expectedRevision: remoteJob.inboxRevision,
          driftReasons: ['cv-not-listed'],
          reason: 'The approval is still good, but the approved CV or its last change time was not in the CV list. Read the CV list again and verify again.',
        };
      }
      const needsPdf = {
        profileId: pdfIssue.profileId,
        ...(pdfIssue.jobId ? { jobId: pdfIssue.jobId } : {}),
        cvId: pdfIssue.cvId,
        cvUpdatedAt: pdfIssue.cvUpdatedAt,
      };
      writeUnverifiedApprovedEntry(remoteJob.inboxRevision, null);
      return {
        valid: false,
        reprepare: false,
        jobId: canonicalId,
        applicationId: remoteJob.id,
        expectedRevision: remoteJob.inboxRevision,
        driftReasons: [pdfIssue.code],
        needsPdf,
        reason: 'The approval is still good. Only the CV PDF on this computer is missing or older than the approved CV, so make it from the approved CV and verify again.',
      };
    }

    if (routeClass.kind !== 'handoff' && routeClass.route?.source === 'linkedin') {
      const rest = linkedinRestStatus(normalizeLimits(pendingDoc?.limits), now, timeZone);
      if (rest.active) {
        const why = rest.kind === CASE_REFUSED
          ? 'LinkedIn asked cv-apply to stop'
          : 'the current network could not reach LinkedIn';
        const reason = `LinkedIn is resting until ${rest.untilLocal.local} (${timeZone}, ${rest.until}) because ${why}, so this LinkedIn Easy Apply inbox approval cannot be claimed yet. ${rest.resumeHint}`;
        return {
          valid: false,
          reprepare: false,
          jobId: job.id,
          applicationId: remoteJob.id,
          expectedRevision: remoteJob.inboxRevision,
          driftReasons: ['linkedin-rest'],
          reason,
          linkedinRest: rest,
        };
      }
    }

    const remoteSendEnabled = inboxSettings(config).remoteSend !== null;
    const action = routeClass.kind === 'handoff'
      ? 'handoff'
      : (remoteSendEnabled && routeClass.canRemoteSend && !localAnswers.unstoreableForRemote ? 'remote-send' : 'assisted-send');

    const verifiedApproval = {
      applicationId: remoteJob.id,
      revision: remoteJob.inboxRevision,
      accountEmail,
      jobUrl: routeClass.jobUrl,
      routeId: routeClass.route?.id ?? job.id,
      cvId: remoteJob.cvId,
      cvVersion: remoteJob.cvVersion,
      answerIds: [...remoteAnswerIds],
      materialHash,
      remoteSend: action === 'remote-send',
      unstoreableForRemote: localAnswers.unstoreableForRemote,
      verifiedAt: now,
    };

    inboxDoc.entries[key] = {
      accountEmail,
      jobId: job.id,
      externalJobKey: remoteJob.externalJobKey,
      applicationId: remoteJob.id,
      inboxState: 'approved',
      inboxRevision: remoteJob.inboxRevision,
      cvId: remoteJob.cvId,
      cvVersion: remoteJob.cvVersion,
      jobUrl: routeClass.jobUrl,
      selectedAnswerIds: [...remoteAnswerIds],
      materialHash,
      unstoreableForRemote: localAnswers.unstoreableForRemote,
      pdfRequiredRevision: pdfRequired ? remoteJob.inboxRevision : null,
      approvalDrift: null,
      rejectionReason: null,
      verifiedApproval,
      activeClaim: null,
      lastSyncedAt: existing?.lastSyncedAt ?? now,
      updatedAt: now,
    };
    writeInboxDoc(home, inboxDoc);

    return {
      valid: true,
      jobId: job.id,
      action,
      route: publicRoute(routeClass.route),
      canRemoteSend: routeClass.canRemoteSend,
      remoteSendEnabled,
      unstoreableForRemote: localAnswers.unstoreableForRemote,
      consumeArgs: {
        applicationId: remoteJob.id,
        revision: remoteJob.inboxRevision,
      },
      materialHash,
    };
  });
}

export const SEND_FAILURE_REASONS = Object.freeze({
  'linkedin-check': 'LinkedIn asked for a security check.',
  'linkedin-sign-in': 'LinkedIn asked you to sign in again.',
  'linkedin-limit': 'LinkedIn said too many requests or applications were made, so sending stopped.',
  'linkedin-warning': 'LinkedIn showed a warning, so sending stopped to protect your account.',
  'linkedin-connection': 'The connection to LinkedIn was lost.',
  'linkedin-rest': 'Applying on LinkedIn is paused for now after a LinkedIn notice or a lost connection.',
  'site-check': 'The job site asked for a check that only you can do.',
  'site-sign-in': 'The job site asked for a sign-in or a code.',
  'site-limit': 'The job site said too many requests or applications were made, so sending stopped.',
  'site-warning': 'The job site showed a block or warning, so sending stopped for the rest of today.',
  'already-applied': 'The job page says you already applied for this job.',
  'job-closed': 'This job is closed or no longer takes applications.',
  'no-form': 'The application form was no longer on the page.',
  'left-page': 'The browser window moved away from the application form.',
  'form-changed': 'The form on the page no longer matched the version that was checked.',
  'unanswered-question': 'The form asks a question that has no saved answer yet.',
  'cv-file': 'There was a problem with the CV file on the form.',
  'submit-blocked': 'The button that sends the application could not be used.',
  'form-error': 'The application form showed an error or could not be read.',
  'review-failed': 'The last check of the filled form did not pass.',
  'review-expired': 'Too much time passed after the filled form was checked.',
  'materials-changed': 'The job, your CV or your details changed after the form was prepared.',
  'account-changed': 'The connected CVBuilderKit account changed before sending.',
  'sending-limit': 'A daily limit, a waiting time or a pause stopped sending for now.',
  duplicate: 'You already applied for this job, or to this company in the last 30 days.',
  'site-off': 'Applying on this job site is turned off.',
  'company-blocked': 'This company is on your blocked list.',
  'check-not-passed': 'One of the checks before sending did not pass.',
  unexpected: 'Something went wrong on your computer before the application was sent.',
});

const SITE_FAILURE_CODES = Object.freeze({
  verification: 'site-check',
  captcha: 'site-check',
  check: 'site-check',
  limit: 'site-limit',
  speed: 'site-limit',
  restriction: 'site-warning',
  'automation-warning': 'site-warning',
  'unusual-activity': 'site-warning',
  'sign-in': 'site-sign-in',
  applied: 'already-applied',
  closed: 'job-closed',
  'no-form': 'no-form',
  host: 'left-page',
  mismatch: 'form-changed',
  missing: 'form-changed',
  unplanned: 'unanswered-question',
  upload: 'cv-file',
  refused: 'submit-blocked',
  covered: 'submit-blocked',
  error: 'form-error',
  review: 'review-failed',
});

const LINKEDIN_FAILURE_CODES = Object.freeze({
  verification: 'linkedin-check',
  captcha: 'linkedin-check',
  check: 'linkedin-check',
  'sign-in': 'linkedin-sign-in',
  limit: 'linkedin-limit',
  speed: 'linkedin-limit',
  notice: 'linkedin-warning',
  'unusual-activity': 'linkedin-warning',
  restriction: 'linkedin-warning',
  'automation-warning': 'linkedin-warning',
});

export function sendFailureReason({ code = null, kind = null, issueCase = null, source = null } = {}) {
  if (typeof code === 'string' && Object.hasOwn(SEND_FAILURE_REASONS, code)) {
    return SEND_FAILURE_REASONS[code];
  }
  if (issueCase === CASE_NETWORK) {
    return SEND_FAILURE_REASONS['linkedin-connection'];
  }
  if (source === 'linkedin' && typeof kind === 'string' && Object.hasOwn(LINKEDIN_FAILURE_CODES, kind)) {
    return SEND_FAILURE_REASONS[LINKEDIN_FAILURE_CODES[kind]];
  }
  if (typeof kind === 'string' && Object.hasOwn(SITE_FAILURE_CODES, kind)) {
    return SEND_FAILURE_REASONS[SITE_FAILURE_CODES[kind]];
  }
  return SEND_FAILURE_REASONS.unexpected;
}

export function sendStopError(code, message) {
  return Object.assign(new UserError(message), { failureCode: code });
}

export function failedInboxAction(claim, failureReason) {
  const applicationId = typeof claim?.applicationId === 'string' ? claim.applicationId : '';
  const attemptId = typeof claim?.attemptId === 'string' ? claim.attemptId.trim() : '';
  if (!applicationId || !attemptId) return null;
  const scrubbedReason = typeof failureReason === 'string' ? scrubSecretsFromText(failureReason).trim() : '';
  return {
    tool: 'report_job_submission',
    args: { applicationId, attemptId, outcome: 'failed' },
    reason: 'definite-pre-submit-failure',
    failureReason: scrubbedReason || SEND_FAILURE_REASONS.unexpected,
    note: 'Call report_job_submission with args. Add failureReason to them only when that tool lists a failureReason input; if the call is refused because of that field, call it again with args alone. Then run inbox report with the response.',
  };
}

export function recordInboxClaim(home, jobId, { account, claim, now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const responseAccount = claim && typeof claim === 'object' && Object.hasOwn(claim, 'account') ? claim.account : null;
  const accountEmail = assertConfirmedInboxAccount(home, account, 'inbox claim', { responseAccount });
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    throw new UserError('inbox claim needs the consume_job_approval response JSON.');
  }
  const attemptId = typeof claim.attemptId === 'string' ? claim.attemptId.trim() : '';
  if (!attemptId || attemptId.length > INBOX_LIMITS.idChars) {
    throw new UserError('consume_job_approval response must include a valid attemptId.');
  }
  const jobRecord = claim.job;
  if (
    !jobRecord
    || typeof jobRecord !== 'object'
    || typeof jobRecord.id !== 'string'
    || !jobRecord.id
    || jobRecord.inboxState !== 'sending'
    || typeof jobRecord.inboxRevision !== 'string'
    || !jobRecord.inboxRevision
  ) {
    throw new UserError('consume_job_approval response must include job.id, job.inboxState === "sending", and job.inboxRevision.');
  }

  return withLock(home, () => {
    const config = readDocument(home, 'config');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const appsDoc = readDocument(home, 'applications');
    const jobsDoc = readDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const resolved = resolveInboxJob(jobsMap, jobId);
    const canonicalJobId = resolved?.id ?? normalizeInboxJobKey(jobId);

    const isPostHandoffSync = Array.isArray(appsDoc.applications) && appsDoc.applications.some(
      (appEntry) => appEntry
        && typeof appEntry === 'object'
        && readEntryOwner(appEntry) === accountEmail
        && appEntry.inbox
        && appEntry.inbox.applicationId === jobRecord.id
        && (appEntry.inbox.attemptId === null || appEntry.inbox.attemptId === undefined),
    );
    const routeClass = resolved ? classifyJobRoute(home, resolved, config) : null;
    if (!isPostHandoffSync && routeClass && routeClass.kind !== 'handoff' && routeClass.route?.source === 'linkedin') {
      const rest = linkedinRestStatus(normalizeLimits(pendingDoc?.limits), now, timeZone);
      if (rest.active) {
        const why = rest.kind === CASE_REFUSED
          ? 'LinkedIn asked cv-apply to stop'
          : 'the current network could not reach LinkedIn';
        throw Object.assign(
          new UserError(
            `LinkedIn is resting until ${rest.untilLocal.local} (${timeZone}, ${rest.until}) because ${why}; a LinkedIn Easy Apply inbox approval cannot be claimed while a rest is active. ${rest.resumeHint} If consume_job_approval was already called remotely, release it with report_job_submission (outcome: "failed") and inbox report.`,
          ),
          { inboxAction: failedInboxAction({ applicationId: jobRecord.id, attemptId }, SEND_FAILURE_REASONS['linkedin-rest']) },
        );
      }
    }

    const inboxDoc = readInboxDoc(home);
    const key = entryKey(accountEmail, canonicalJobId);
    const existing = inboxDoc.entries[key] ?? null;
    const approvedRevision = existing?.verifiedApproval?.revision ?? existing?.inboxRevision ?? null;

    inboxDoc.entries[key] = {
      ...(existing ?? {}),
      accountEmail,
      jobId: canonicalJobId,
      externalJobKey: typeof jobRecord.externalJobKey === 'string' ? jobRecord.externalJobKey : (existing?.externalJobKey ?? canonicalJobId),
      applicationId: jobRecord.id,
      inboxState: 'sending',
      inboxRevision: jobRecord.inboxRevision,
      activeClaim: {
        applicationId: jobRecord.id,
        attemptId,
        approvedRevision,
        sendingRevision: jobRecord.inboxRevision,
        claimedAt: now,
      },
      lastSyncedAt: now,
      updatedAt: now,
    };
    writeInboxDoc(home, inboxDoc);

    if (Array.isArray(appsDoc.applications)) {
      let appsDirty = false;
      for (const appEntry of appsDoc.applications) {
        if (!appEntry || typeof appEntry !== 'object') continue;
        if (readEntryOwner(appEntry) !== accountEmail) continue;
        if (appEntry.inbox && appEntry.inbox.applicationId === jobRecord.id && (appEntry.inbox.attemptId === null || appEntry.inbox.attemptId === undefined)) {
          appEntry.inbox.attemptId = attemptId;
          appEntry.updatedAt = now;
          appsDirty = true;
        }
      }
      if (appsDirty) writeDocument(home, 'applications', appsDoc);
    }

    return {
      jobId: canonicalJobId,
      applicationId: jobRecord.id,
      attemptId,
      inboxState: 'sending',
      inboxRevision: jobRecord.inboxRevision,
    };
  });
}

export function recordInboxReport(home, jobId, { account, report, now = new Date().toISOString() } = {}) {
  const responseAccount = report && typeof report === 'object' && Object.hasOwn(report, 'account') ? report.account : null;
  const accountEmail = assertConfirmedInboxAccount(home, account, 'inbox report', { responseAccount });
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new UserError('inbox report needs the report_job_submission response JSON.');
  }
  if (report.outcome !== 'sent' && report.outcome !== 'failed') {
    throw new UserError('report_job_submission outcome must be "sent" or "failed".');
  }
  const jobRecord = report.job;
  if (
    !jobRecord
    || typeof jobRecord !== 'object'
    || typeof jobRecord.id !== 'string'
    || !jobRecord.id
    || typeof jobRecord.inboxState !== 'string'
    || typeof jobRecord.inboxRevision !== 'string'
    || !jobRecord.inboxRevision
  ) {
    throw new UserError('report_job_submission response must include job.id, job.inboxState, and job.inboxRevision.');
  }

  return withLock(home, () => {
    const jobsDoc = readDocument(home, 'jobs');
    const jobsMap = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
    const resolved = resolveInboxJob(jobsMap, jobId);
    const canonicalJobId = resolved?.id ?? normalizeInboxJobKey(jobId);
    const inboxDoc = readInboxDoc(home);
    const key = entryKey(accountEmail, canonicalJobId);
    const existing = inboxDoc.entries[key] ?? null;

    if (report.outcome === 'sent') {
      const normalizedRemoteId = jobRecord.id.trim().toLowerCase();
      const appsDoc = readDocument(home, 'applications');
      if (Array.isArray(appsDoc.applications)) {
        const appEntry = appsDoc.applications.find((item) => (
          item
          && typeof item === 'object'
          && readEntryOwner(item) === accountEmail
          && (item.jobId === canonicalJobId || item.inbox?.applicationId === jobRecord.id)
        )) ?? null;
        if (appEntry) {
          const conflict = appsDoc.applications.find(
            (item) => item && item !== appEntry && typeof item.remoteId === 'string' && item.remoteId.toLowerCase() === normalizedRemoteId,
          );
          if (conflict) {
            throw new UserError(`remoteId "${normalizedRemoteId}" is already linked to "${conflict.jobId}".`);
          }
          if (typeof appEntry.remoteId === 'string' && appEntry.remoteId.trim() && appEntry.remoteId.toLowerCase() !== normalizedRemoteId) {
            throw new UserError(`Application "${appEntry.jobId}" is already synced with remoteId "${appEntry.remoteId}".`);
          }
          appEntry.remoteId = normalizedRemoteId;
          if (!appEntry.syncedAt) appEntry.syncedAt = now;
          appEntry.updatedAt = now;
          writeDocument(home, 'applications', appsDoc);
        }
      }

      inboxDoc.entries[key] = {
        ...(existing ?? {}),
        accountEmail,
        jobId: canonicalJobId,
        externalJobKey: typeof jobRecord.externalJobKey === 'string' ? jobRecord.externalJobKey : (existing?.externalJobKey ?? canonicalJobId),
        applicationId: jobRecord.id,
        inboxState: 'applied',
        inboxRevision: jobRecord.inboxRevision,
        activeClaim: null,
        verifiedApproval: null,
        lastSyncedAt: now,
        updatedAt: now,
      };
      writeInboxDoc(home, inboxDoc);

      return {
        jobId: canonicalJobId,
        applicationId: jobRecord.id,
        outcome: 'sent',
        inboxState: 'applied',
        inboxRevision: jobRecord.inboxRevision,
      };
    }

    inboxDoc.entries[key] = {
      ...(existing ?? {}),
      accountEmail,
      jobId: canonicalJobId,
      externalJobKey: typeof jobRecord.externalJobKey === 'string' ? jobRecord.externalJobKey : (existing?.externalJobKey ?? canonicalJobId),
      applicationId: jobRecord.id,
      inboxState: 'found',
      inboxRevision: jobRecord.inboxRevision,
      activeClaim: null,
      verifiedApproval: null,
      lastSyncedAt: now,
      updatedAt: now,
    };
    writeInboxDoc(home, inboxDoc);

    return {
      jobId: canonicalJobId,
      applicationId: jobRecord.id,
      outcome: 'failed',
      inboxState: 'found',
      inboxRevision: jobRecord.inboxRevision,
      requiresReprepare: true,
    };
  });
}
