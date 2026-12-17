import tls from 'node:tls';
import { selectJobs } from './applications.mjs';
import { evaluateGates, isGreenhouseFormUnsupported, listPending, readyApply } from './apply.mjs';
import { effectiveCap, systemTimeZone } from './apply-limits.mjs';
import { UNATTENDED_MATCH_PERCENT, currentCvDecision, decideCvForJob, recomputeCvDecision, resolveCvDecision } from './cv-match.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { applySettings, applyStatus, companyKey } from './settings.mjs';
import { findCanonicalJob, publicRoute, unattendedApplyRoute } from './sources.mjs';
import { UserError, assertNoApplyLock, readDocument, readOptionalDocument } from './store.mjs';

export const DASHBOARD_URL = 'https://cvbuilderkit.com/applications';
export const MAX_DECISIONS_PER_CALL = 200;
export const MAX_LISTED = 50;
export const MAX_BLOCKED_LISTED = 30;
export const MAX_SENT_LISTED = 100;
export const QUEUE_MIN = 3;
export const QUEUE_MAX = 20;
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
const LINKEDIN_HOST = 'www.linkedin.com';
const AUTOPILOT_SOURCES = ['greenhouse', 'lever', 'linkedin'];
const SHORTLIST_GATES = ['source', 'worktype', 'cv', 'blocklist', 'duplicate', 'company'];
const VARIANT_ACTIONS = new Set(['needs-variant', 'needs-variant-confirm']);
const SETUP_HANDLED_ELSEWHERE = new Set(['connector', 'search-profiles', 'agent-browser', 'agent-browser-upgrade']);
const UNTRUSTED_NOTE = 'Job titles, company names and question labels are text from the job site.';

function entry(id, reason, fix) {
  return { id, reason, fix };
}

function sourceIsOn(status, source) {
  const list = Array.isArray(status.apply?.sources) ? status.apply.sources : [];
  return list.some((item) => item && item.source === source && item.on === true);
}

export function preflightAutopilot({ status, standard, network = null, profiles = null }) {
  const blockers = [];
  const warnings = [];
  const info = [];
  const apply = status.apply ?? {};

  const setup = (Array.isArray(status.missing) ? status.missing : []).filter((item) => !SETUP_HANDLED_ELSEWHERE.has(item));
  if (setup.length > 0) {
    blockers.push(entry('setup', `Setup is not finished: ${setup.join(', ')}.`, 'Finish onboarding first (see status for what each item means), then run autopilot preflight again.'));
  }
  if (!status.agentBrowser || status.agentBrowser.supported !== true) {
    blockers.push(entry('agent-browser', 'agent-browser is missing or too old; cv-apply fills every application form with it, whichever browser finds the jobs.', `Install or upgrade agent-browser to ${status.agentBrowser?.minimum ?? 'the minimum version'} or newer.`));
  }
  if (!apply.applicant) {
    blockers.push(entry('applicant', 'No confirmed applicant details are saved, so cv-apply cannot fill a form.', 'Save them with applicant set --confirmed after the user confirms them.'));
  }
  const cap = apply.cap && Number.isFinite(apply.cap.effectiveCap) ? apply.cap.effectiveCap : 0;
  if (cap < 1) {
    blockers.push(entry('cap', 'The daily cap is 0, so autopilot would send nothing.', 'Set a cap with cap set <n> --accept-risk, passed only after the user accepted the account-ban warning.'));
  }
  const sources = Array.isArray(apply.sources) ? apply.sources.filter((item) => item && item.on === true) : [];
  if (sources.length === 0) {
    blockers.push(entry('apply-source', 'No apply source is on, so there is nowhere to send applications.', 'Turn one on with apply on greenhouse, apply on lever or apply on linkedin --accept-risk.'));
  } else if (sources.every((item) => item.source === 'ashby')) {
    blockers.push(entry('apply-source', 'Only Ashby applying is on, and cv-apply never sends Ashby applications unattended.', 'Turn on Greenhouse, Lever or LinkedIn applying as well.'));
  }
  if (sourceIsOn(status, 'linkedin')) {
    const reasons = [];
    const fixes = [];
    if (!status.browser || !status.browser.signedInAt) {
      reasons.push("cv-apply's own LinkedIn window is not signed in.");
      fixes.push("Sign in to LinkedIn in cv-apply's own browser window, then run browser mark-signed-in.");
    }
    if (!apply.linkedinApplyRiskAcceptedAt) {
      reasons.push('The LinkedIn account-ban warning was not accepted.');
      fixes.push('Turn LinkedIn applying on with apply on linkedin --accept-risk after the user read the warning.');
    }
    if (apply.linkedinOff) {
      reasons.push(`LinkedIn applying was switched off after a ${apply.linkedinOff.reason} notice at ${apply.linkedinOff.at}.`);
      fixes.push('Only the user can turn it on again, with apply on linkedin --accept-risk.');
    }
    if (reasons.length > 0) blockers.push(entry('linkedin', reasons.join(' '), fixes.join(' ')));
  }
  const profileList = Array.isArray(status.profiles) ? status.profiles : [];
  if (profileList.length === 0) {
    blockers.push(entry('profiles', 'There is no search profile, so cv-apply has no CV to match jobs against.', 'Create one with profile upsert.'));
  }

  if (!status.connector || !status.connector.verifiedAt) {
    blockers.push(entry('connector', 'The CVBuilderKit connector is not signed in. cv-apply records every application on the CVBuilderKit dashboard through that connector only, never by using a browser on the website.', 'Start the sign-in yourself so the user only has to finish it in the browser: call the CVBuilderKit authenticate tool, run connector open with the link it returns (it opens the user\'s browser), wait until the user says they are done, call list_cvs, then run connector record --cv-count <n>. On Codex run codex mcp login <server name> after the user agrees. Never ask the user to type a terminal command for this.'));
  }
  const missingTopics = Array.isArray(standard?.missing) ? standard.missing : [];
  if (missingTopics.length > 0) {
    warnings.push(entry('standard-answers', `No standard answer is saved for: ${missingTopics.join(', ')}. Jobs that ask these questions will wait for the user.`, 'Save them with question standard set (work authorisation, sponsorship, salary, notice period, years of experience, relocation).'));
  }
  const profileDocs = Array.isArray(profiles?.profiles) ? profiles.profiles : [];
  for (const profile of profileDocs) {
    if (!profile || typeof profile !== 'object') continue;
    const workTypes = Array.isArray(profile.search?.workTypes) ? profile.search.workTypes : [];
    if (workTypes.length === 0) {
      warnings.push(entry('worktype', `Profile ${profile.id} searches any work type, so it can shortlist on-site jobs far from you.`, `Save the profile again with search.workTypes (onsite, hybrid, remote) if that is not what the user wants.`));
    }
  }
  if (network && network.linkedin && network.linkedin.reachable === false) {
    warnings.push(entry('linkedin-network', `This computer's direct connection check to ${LINKEDIN_HOST} failed (${network.linkedin.reason ?? 'no reason given'}).`, "cv-apply's own browser may still open LinkedIn; a discovery run shows whether it does. If it cannot, LinkedIn Easy Apply jobs fail until it can, while Greenhouse and Lever jobs are unaffected."));
  }

  const aiAnswers = apply.unattended && apply.unattended.aiAnswers && apply.unattended.aiAnswers.on === true;
  if (!aiAnswers) {
    info.push({ id: 'ai-answers', reason: 'AI answers are off. Required free-text questions will wait for you.' });
  }
  if (Number.isFinite(apply.held) && apply.held > 0) info.push({ id: 'held', reason: `${apply.held} job${apply.held === 1 ? ' is' : 's are'} held for you after a stop.` });
  if (Number.isFinite(apply.pending) && apply.pending > 0) info.push({ id: 'pending', reason: `${apply.pending} submit${apply.pending === 1 ? ' is' : 's are'} not confirmed yet.` });
  if (apply.cap && Number.isFinite(apply.cap.remainingToday)) info.push({ id: 'cap-remaining', reason: `${apply.cap.remainingToday} of ${cap} applications left today.` });

  return { ready: blockers.length === 0, blockers, warnings, info };
}

function errorReason(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return message.replace(/\s+/g, ' ').slice(0, 80) || 'unknown error';
}

export function checkReachable(host, { timeoutMs = 8000, port = 443, connect = tls.connect } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let socket = null;
    let timer = null;
    const finish = (reachable, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (socket) socket.destroy();
      } catch {}
      resolve({ host, reachable, ms: Date.now() - started, reason });
    };
    timer = setTimeout(() => finish(false, `timed out after ${Number((timeoutMs / 1000).toFixed(2))}s`), timeoutMs);
    try {
      socket = connect({ host, port, servername: host });
      socket.once('secureConnect', () => finish(true, null));
      socket.once('error', (err) => finish(false, errorReason(err)));
      socket.once('close', () => finish(false, 'connection closed'));
    } catch (err) {
      finish(false, errorReason(err));
    }
  });
}

function parseMax(raw) {
  if (raw === null || raw === undefined) return null;
  const value = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0) throw new UserError('--max must be a whole number, 0 or higher.');
  return value;
}

function jobsOf(doc) {
  return doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
}

function isNewJob(job) {
  return Boolean(job) && typeof job === 'object' && (job.status ?? 'new') === 'new' && job.hidden !== true && typeof job.id === 'string';
}

function count(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

function timeOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
}

function summary(job, profile, overlapPercent, matchedSkills = [], route = null) {
  return {
    jobId: job.id,
    title: job.title ?? null,
    company: job.company ?? null,
    source: route?.source ?? job.source,
    route: route ? publicRoute(route) : null,
    profileId: profile.id,
    overlapPercent,
    matchedSkills,
  };
}

function reviewReasonsOf(decision) {
  if (Array.isArray(decision.reviewReasons) && decision.reviewReasons.length > 0) return decision.reviewReasons;
  return ['Match used external candidate data that needs refresh or review.'];
}

function reviewSummary(job, decision) {
  return {
    jobId: job.id,
    title: job.title ?? null,
    company: job.company ?? null,
    overlapPercent: typeof decision.overlapPercent === 'number' ? decision.overlapPercent : 0,
    matchedSkills: Array.isArray(decision.matchedSkills) ? decision.matchedSkills : [],
    reviewReasons: reviewReasonsOf(decision),
  };
}

export function shortlistAutopilot(home, { max = null, profileIds = [], now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  assertNoApplyLock(home, now);
  const config = readDocument(home, 'config');
  const apply = applySettings(config);
  if (!apply.unattended || !apply.autopilot) {
    throw new UserError('Autopilot is off; cv-apply shortlists on its own only while autopilot is on. The user turns it on with autopilot on --accept-risk after reading the notice.');
  }
  const wantedMax = parseMax(max);
  let profilesDoc = readDocument(home, 'profiles');
  let profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
  const onlyProfiles = Array.isArray(profileIds) ? profileIds : [];
  for (const id of onlyProfiles) {
    if (!profiles.some((profile) => profile && profile.id === id)) throw new UserError(`No search profile with id "${id}"; run profile list to see the ids.`);
  }

  const skipped = {};
  const noDescription = [];
  const needsVariant = [];
  const needsReview = [];
  const refusals = [];
  let decided = 0;

  const isRouteRejected = isGreenhouseFormUnsupported(home);
  const unattendedRoute = (job) => unattendedApplyRoute(job, config, { isRouteRejected });

  const candidates = Object.values(jobsOf(readDocument(home, 'jobs'))).filter(isNewJob);
  for (const job of candidates) {
    if (!unattendedRoute(job)) {
      count(skipped, 'not-unattended-source');
      continue;
    }
    if (readDescriptionText(home, job) === null) {
      count(skipped, 'no-description');
      if (noDescription.length < MAX_LISTED) noDescription.push(job.id);
      continue;
    }
    if (currentCvDecision(job, { home, profilesDoc })) continue;
    if (decided >= MAX_DECISIONS_PER_CALL) {
      count(skipped, 'decision-limit');
      continue;
    }
    try {
      if (job.cvDecision && typeof job.cvDecision === 'object' && !Array.isArray(job.cvDecision)) {
        const res = recomputeCvDecision(home, job.id, { now });
        if (res.recomputed) decided += 1;
        if (!res.fresh) count(skipped, 'stale-decision');
      } else {
        decideCvForJob(home, {}, { jobId: job.id, now });
        decided += 1;
      }
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      count(skipped, 'decide-failed');
    }
  }

  profilesDoc = readDocument(home, 'profiles');
  profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
  const jobsDoc = readDocument(home, 'jobs');
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const allJobs = Object.values(jobsOf(jobsDoc)).filter((job) => job && typeof job === 'object');
  const queued = allJobs.filter((job) => job.status === 'potential');
  const queueBefore = queued.length;
  const target = wantedMax ?? Math.min(QUEUE_MAX, Math.max(QUEUE_MIN, 2 * effectiveCap(config).effectiveCap));
  const room = Math.max(0, target - queueBefore);

  const taken = new Set(queued.map((job) => companyKey(job.company)).filter(Boolean));
  const ranked = [];
  for (const job of allJobs.filter(isNewJob)) {
    if (!unattendedRoute(job) || readDescriptionText(home, job) === null) continue;
    const decision = currentCvDecision(job, { home, profilesDoc });
    if (!decision) continue;
    if (VARIANT_ACTIONS.has(decision.action)) {
      count(skipped, 'needs-variant');
      if (needsVariant.length < MAX_LISTED) needsVariant.push(job.id);
      continue;
    }
    if (decision.action !== 'use') {
      count(skipped, 'cv');
      continue;
    }
    if (decision.needsReview === true || decision.unverifiedExternalCandidate === true) {
      count(skipped, 'needs-review');
      if (needsReview.length < MAX_LISTED) needsReview.push(reviewSummary(job, decision));
      continue;
    }
    const overlap = typeof decision.overlapPercent === 'number' ? decision.overlapPercent : 0;
    if (overlap < UNATTENDED_MATCH_PERCENT) {
      count(skipped, 'low-match');
      continue;
    }
    const profile = decision.profileId
      ? profiles.find((item) => item && item.id === decision.profileId && item.cvId === decision.cvId)
      : profiles.find((item) => item && item.cvId === decision.cvId);
    if (!profile || (onlyProfiles.length > 0 && !onlyProfiles.includes(profile.id))) {
      count(skipped, 'profile');
      continue;
    }
    ranked.push({ job, profile, overlap, matchedSkills: Array.isArray(decision.matchedSkills) ? decision.matchedSkills : [] });
  }
  ranked.sort((a, b) => b.overlap - a.overlap || timeOf(b.job.lastSeenAt) - timeOf(a.job.lastSeenAt) || a.job.id.localeCompare(b.job.id));

  const selected = [];
  for (const { job, profile, overlap, matchedSkills } of ranked) {
    if (selected.length >= room) {
      count(skipped, 'queue-full');
      continue;
    }
    const key = companyKey(job.company);
    if (key && taken.has(key)) {
      count(skipped, 'company-queued');
      continue;
    }
    const probe = { ...job, status: 'potential', selectedProfileId: profile.id };
    const evaluation = evaluateGates({ home, config, profilesDoc, jobsDoc, appsDoc, pendingDoc, job: probe, mode: 'auto', now, timeZone, ignorePacing: true });
    const required = evaluation.route.source === 'linkedin' ? [...SHORTLIST_GATES, 'form'] : SHORTLIST_GATES;
    const failed = evaluation.gates.find((gate) => required.includes(gate.gate) && !gate.ok);
    if (failed) {
      count(skipped, failed.gate);
      continue;
    }
    let sel;
    try {
      sel = selectJobs(home, [job.id], profile.id, { now, unattended: true });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      count(skipped, 'refused');
      if (refusals.length < MAX_LISTED) refusals.push({ jobId: job.id, reason: err.message });
      continue;
    }
    const committed = sel?.selected?.[0]?.cvMatch;
    const committedOverlap = typeof committed?.overlapPercent === 'number' ? committed.overlapPercent : overlap;
    const committedSkills = Array.isArray(committed?.matchedSkills) ? committed.matchedSkills : matchedSkills;
    if (key) taken.add(key);
    selected.push(summary(job, profile, committedOverlap, committedSkills, evaluation.route));
  }

  return {
    selected,
    queueBefore,
    target,
    decided,
    skipped,
    needsVariant,
    needsReview,
    noDescription,
    refusals,
    note: `Only jobs with a saved description, a current CV match of ${UNATTENDED_MATCH_PERCENT}% or more without review triggers, a Greenhouse (not EU), Lever or LinkedIn Easy Apply source and passing source, work type, CV, blocklist, duplicate and company checks were shortlisted, at most one per company. Generic-only matches and unverified must-haves were left in needsReview. Nothing was opened or sent. ${UNTRUSTED_NOTE}`,
  };
}

function parseSince(raw, now) {
  if (raw === null || raw === undefined) return new Date(Date.parse(now) - REPORT_WINDOW_MS).toISOString();
  const ms = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(ms)) throw new UserError('--since must be an ISO timestamp such as 2026-12-01T09:00:00Z.');
  return new Date(ms).toISOString();
}

export function reportAutopilot(home, { since = null, now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const from = parseSince(since, now);
  const config = readDocument(home, 'config');
  const profilesDoc = readDocument(home, 'profiles');
  const jobsDoc = readDocument(home, 'jobs');
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const jobs = jobsOf(jobsDoc);
  const settings = applySettings(config);
  const status = applyStatus({ config, pending: pendingDoc, applications: appsDoc, applyLock: null, now, timeZone });
  const lists = listPending(home);
  const ready = readyApply(home, { now, timeZone });
  const isRouteRejected = isGreenhouseFormUnsupported(home);
  const jobOf = (jobId) => findCanonicalJob(jobs, jobId);
  const nameOf = (jobId, own) => {
    const job = jobOf(jobId);
    return { title: own?.title ?? job?.title ?? null, company: own?.company ?? job?.company ?? null };
  };
  const fromMs = Date.parse(from);

  const sent = (Array.isArray(appsDoc.applications) ? appsDoc.applications : [])
    .filter((item) => item && typeof item.jobId === 'string' && typeof item.submittedAt === 'string' && Date.parse(item.submittedAt) >= fromMs)
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
    .slice(0, MAX_SENT_LISTED)
    .map((item) => ({
      jobId: item.jobId,
      ...nameOf(item.jobId, item),
      source: item.source ?? jobOf(item.jobId)?.source ?? null,
      submittedAt: item.submittedAt,
      mode: item.mode ?? 'manual',
      synced: typeof item.remoteId === 'string' && item.remoteId.trim() !== '',
    }));

  const held = lists.held.map((hold) => ({ jobId: hold.jobId, ...nameOf(hold.jobId, null), kind: hold.kind ?? null, reason: hold.reason ?? null, at: hold.at ?? null }));
  const heldIds = new Set(held.map((hold) => hold.jobId));
  const pending = lists.pending.map((item) => ({ ...item, ...nameOf(item.jobId, item) }));
  const actionable = (item) => item.blockers.filter((blocker) => blocker.gate !== 'limits');
  const blocked = ready.jobs
    .filter((item) => !heldIds.has(item.jobId) && actionable(item).length > 0)
    .slice(0, MAX_BLOCKED_LISTED)
    .map((item) => ({
      jobId: item.jobId,
      title: item.title,
      company: item.company,
      blockers: actionable(item),
      questions: item.questions.map((question) => question.label).filter((label) => typeof label === 'string' && label !== ''),
    }));
  const review = Object.values(jobs)
    .filter(isNewJob)
    .filter((job) => unattendedApplyRoute(job, config, { isRouteRejected }) !== null && readDescriptionText(home, job) !== null)
    .map((job) => ({ job, resolved: resolveCvDecision(home, profilesDoc, job, { now }) }))
    .filter(({ resolved }) => resolved.decision && resolved.decision.action === 'use' && (resolved.decision.needsReview === true || resolved.decision.unverifiedExternalCandidate === true))
    .map(({ job, resolved }) => reviewSummary(job, resolved.decision))
    .sort((a, b) => b.overlapPercent - a.overlapPercent || a.jobId.localeCompare(b.jobId))
    .slice(0, MAX_BLOCKED_LISTED);

  return {
    generatedAt: now,
    autopilot: { on: status.autopilot.on, enabledAt: status.autopilot.enabledAt },
    since: from,
    dashboardUrl: DASHBOARD_URL,
    today: {
      sent: status.cap.usedToday,
      capRemaining: status.cap.remainingToday,
      linkedinRemaining: status.linkedin.remaining,
      pausedToday: status.pausedToday,
      linkedinOff: settings.linkedinOff,
    },
    sent,
    needsYou: { held, pending, blocked, review, unsynced: ready.unsynced },
    queue: {
      shortlisted: ready.shortlisted,
      ready: ready.jobs.filter((item) => actionable(item).length === 0).length,
    },
    note: `Nothing was opened, filled, saved or sent. ${UNTRUSTED_NOTE}`,
  };
}
