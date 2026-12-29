import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import tls from 'node:tls';
import { selectJobs, selectJobsInDocs } from './applications.mjs';
import { evaluateGates, evaluateUnattendedCvAndRuleGates, isGreenhouseFormUnsupported, listPending, readyApply } from './apply.mjs';
import {
  activeSitePauses,
  capToday,
  capUsageText,
  countLinkedinUtcDay,
  effectiveCap,
  effectiveCaps,
  formatLocalTime,
  linkedinCeiling,
  LINKEDIN_END_HOUR,
  LINKEDIN_START_HOUR,
  localDateOf,
  localHourOf,
  nextAllowanceAt,
  normalizeLimits,
  paceCheck,
  siteBlockLabel,
  siteDisplayName,
  sitePauseToday,
  submittedRecords,
  systemTimeZone,
  utcDateOf,
} from './apply-limits.mjs';
import {
  UNATTENDED_MATCH_PERCENT,
  currentCvDecision,
  decideCvForJob,
  decideCvForJobInDocs,
  recomputeCvDecision,
  recomputeCvDecisionInDocs,
  resolveCvDecision,
} from './cv-match.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { extractRoleDutyLines, foldDiacritics } from './job-tags.mjs';
import { CASE_REFUSED, checkLinkedInAccessGate, classifyLinkedInIssue } from './linkedin-guard.mjs';
import { decidedRuleIssue, evaluateFirmLimits } from './firm-limits.mjs';
import { readLocalCv } from './local-cv.mjs';
import { readGeneratedPdf } from './pdf.mjs';
import { computeTopSuggestion, createRejectedContractLookup, evaluateJobFeedback, loadEffectiveFeedback } from './rejection-learning.mjs';
import { allocateByPriority, allocateDynamicByPriority, countPriorityUsedToday, matchPriorityCategory, readPriorities } from './priorities.mjs';
import { scheduleSummary } from './schedule.mjs';
import { applicantOf, applySettings, applyStatus, buildStatus, companyKey, listApplySources } from './settings.mjs';
import { SOURCES, findCanonicalJob, jobIdentityKeys, publicRoute, unattendedApplyRoute } from './sources.mjs';
import { FILES, SCHEMA_VERSION, UserError, assertNoApplyLock, discoverLockLive, persistRunRecord, readApplyLock, readDocument, readOptionalDocument } from './store.mjs';

export const DASHBOARD_URL = 'https://cvbuilderkit.com/applications';
export const MAX_DECISIONS_PER_CALL = 200;
export const MAX_LISTED = 50;
export const MAX_BLOCKED_LISTED = 30;
export const MAX_SENT_LISTED = 100;
export const SHORTLIST_RUNS_DIR = 'runs/shortlist';
export const MAX_SHORTLIST_RUNS = 50;
export const MAX_EXCLUSIONS_LISTED = 100;
export const QUEUE_MIN = 3;
export const QUEUE_MAX = 20;
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
const LINKEDIN_HOST = 'www.linkedin.com';
const AUTOPILOT_SOURCES = ['greenhouse', 'lever', 'linkedin'];
const SHORTLIST_GATES = ['source', 'worktype', 'firm-limits', 'cv', 'blocklist', 'duplicate', 'company'];
const VARIANT_ACTIONS = new Set(['needs-variant', 'needs-variant-confirm']);
const SETUP_HANDLED_ELSEWHERE = new Set(['connector', 'search-profiles', 'agent-browser', 'agent-browser-upgrade', 'linkedin-sign-in']);
const UNTRUSTED_NOTE = 'Job titles, company names and question labels are text from the job site.';

export function normalizeRequestedSites(sites = []) {
  if (sites === undefined || sites === null) return [];
  const list = Array.isArray(sites) ? sites : [sites];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const site = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!AUTOPILOT_SOURCES.includes(site)) {
      throw new UserError(`Each --site must be one of: ${AUTOPILOT_SOURCES.join(', ')}.`);
    }
    if (!seen.has(site)) {
      seen.add(site);
      out.push(site);
    }
  }
  return out;
}

function entry(id, reason, fix) {
  return { id, reason, fix };
}

function sourceIsOn(status, source) {
  const list = Array.isArray(status.apply?.sources) ? status.apply.sources : [];
  return list.some((item) => item && item.source === source && item.on === true);
}

function bucketCapOf(applyCap, bucket) {
  const fallback = applyCap && typeof applyCap === 'object' ? applyCap : {};
  const selected = bucket === 'linkedin' ? fallback.linkedin : fallback.otherSites;
  const source = selected && typeof selected === 'object' ? selected : fallback;
  if (source.unlimited === true) {
    return { dailyCap: Infinity, effectiveCap: Infinity, usedToday: Number.isFinite(source.usedToday) ? source.usedToday : 0, remainingToday: Infinity, unlimited: true };
  }
  return {
    unlimited: false,
    dailyCap: Number.isFinite(source.dailyCap) ? source.dailyCap : 0,
    effectiveCap: Number.isFinite(source.effectiveCap) ? source.effectiveCap : 0,
    usedToday: Number.isFinite(source.usedToday) ? source.usedToday : 0,
    remainingToday: Number.isFinite(source.remainingToday) ? source.remainingToday : 0,
  };
}

function collectSetupBlockers({ status, skipAgentBrowser = false, requestedSites = [] }) {
  const setupBlockers = [];
  const machineBlockers = [];
  const consentBlockers = [];
  const apply = status.apply ?? {};

  const setup = (Array.isArray(status.missing) ? status.missing : []).filter((item) => !SETUP_HANDLED_ELSEWHERE.has(item));
  if (setup.length > 0) {
    const blocker = entry('setup', `Setup is not finished: ${setup.join(', ')}.`, 'Finish onboarding first (see status for what each item means), then run autopilot preflight again.');
    setupBlockers.push(blocker);
    machineBlockers.push(blocker);
  }
  if (!skipAgentBrowser && (!status.agentBrowser || status.agentBrowser.supported !== true)) {
    const blocker = entry('agent-browser', 'agent-browser is missing or too old; cv-apply fills every application form with it, whichever browser finds the jobs.', `Install or upgrade agent-browser to ${status.agentBrowser?.minimum ?? 'the minimum version'} or newer.`);
    setupBlockers.push(blocker);
    machineBlockers.push(blocker);
  }
  if (!apply.applicant) {
    const blocker = entry('applicant', 'No confirmed applicant details are saved, so cv-apply cannot fill a form.', 'Save them with applicant set --confirmed after the user confirms them.');
    setupBlockers.push(blocker);
    machineBlockers.push(blocker);
  }
  const liCap = bucketCapOf(apply.cap, 'linkedin');
  const otherCap = bucketCapOf(apply.cap, 'other');
  const liCapEff = liCap.effectiveCap;
  const otherCapEff = otherCap.effectiveCap;
  const linkedinWantedForCap = sourceIsOn(status, 'linkedin') || requestedSites.includes('linkedin');
  const otherWantedForCap = sourceIsOn(status, 'greenhouse')
    || sourceIsOn(status, 'lever')
    || requestedSites.includes('greenhouse')
    || requestedSites.includes('lever');
  if (liCapEff < 1 && otherCapEff < 1) {
    const blocker = entry(
      'cap',
      'Both daily limits are 0 (LinkedIn: 0, other job sites: 0), so autopilot would send nothing.',
      'Set limits with cap set <n> --accept-risk, cap set linkedin <n> --accept-risk, or cap set other <n> --accept-risk after the user accepted the warning.',
    );
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  } else if ((linkedinWantedForCap && !otherWantedForCap && liCapEff < 1) || (requestedSites.includes('linkedin') && liCapEff < 1)) {
    const blocker = entry(
      'cap',
      "LinkedIn's daily cap is 0, so autopilot would send nothing on LinkedIn.",
      'Raise it with cap set linkedin <n> --accept-risk (or cap set <n> --accept-risk) after the user accepted the account-ban warning.',
    );
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  } else if ((otherWantedForCap && !linkedinWantedForCap && otherCapEff < 1) || ((requestedSites.includes('greenhouse') || requestedSites.includes('lever')) && otherCapEff < 1)) {
    const blocker = entry(
      'cap',
      'The daily cap for other job sites is 0, so autopilot would send nothing on Greenhouse or Lever.',
      'Raise it with cap set other <n> --accept-risk (or cap set <n> --accept-risk) after the user accepted the warning.',
    );
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  }
  const sources = Array.isArray(apply.sources) ? apply.sources.filter((item) => item && item.on === true) : [];
  const unactivatedRequested = requestedSites.filter((site) => !sourceIsOn(status, site));
  const requestedFix = requestedSites.length > 0
    ? `Turn on the requested job sites only after the user agrees to their notices: ${requestedSites.map((site) => (site === 'linkedin' ? 'apply on linkedin --accept-risk' : `apply on ${site}`)).join(', ')}.`
    : 'Turn one on with apply on greenhouse, apply on lever or apply on linkedin --accept-risk.';
  if (sources.length === 0) {
    const blocker = entry('apply-source', 'No apply source is on, so there is nowhere to send applications.', requestedFix);
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  } else if (sources.every((item) => item.source === 'ashby')) {
    const blocker = entry('apply-source', 'Only Ashby applying is on, and cv-apply never sends Ashby applications unattended.', requestedSites.length > 0 ? requestedFix : 'Turn on Greenhouse, Lever or LinkedIn applying as well.');
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  } else if (unactivatedRequested.length > 0) {
    const blocker = entry(
      'apply-source',
      `Requested apply sites are not turned on yet: ${unactivatedRequested.join(', ')}.`,
      `Turn on the requested job sites only after the user agrees to their notices: ${unactivatedRequested.map((site) => (site === 'linkedin' ? 'apply on linkedin --accept-risk' : `apply on ${site}`)).join(', ')}.`,
    );
    setupBlockers.push(blocker);
    consentBlockers.push(blocker);
  }

  const linkedinOn = sourceIsOn(status, 'linkedin');
  const linkedinWanted = linkedinOn || requestedSites.includes('linkedin');
  if (linkedinWanted) {
    const needsSignIn = !status.browser || !status.browser.signedInAt || (status.browserPath === 'agent-browser' && status.browser.profileDirExists === false);
    const needsRisk = !apply.linkedinApplyRiskAcceptedAt;
    const stoppedOff = Boolean(apply.linkedinOff);
    if (needsSignIn) {
      machineBlockers.push(entry('linkedin-sign-in', "cv-apply's own LinkedIn window is not signed in.", "Sign in to LinkedIn in cv-apply's own browser window, then run browser mark-signed-in."));
    }
    const consentReasons = [];
    const consentFixes = [];
    if (needsRisk) {
      consentReasons.push('The LinkedIn account-ban warning was not accepted.');
      consentFixes.push('Turn LinkedIn applying on with apply on linkedin --accept-risk after the user read the warning.');
    }
    if (stoppedOff) {
      consentReasons.push(`LinkedIn applying was switched off after a ${apply.linkedinOff.reason} notice at ${apply.linkedinOff.at}.`);
      consentFixes.push('Only the user can turn it on again, with apply on linkedin --accept-risk.');
    }
    if (consentReasons.length > 0) {
      consentBlockers.push(entry('linkedin-consent', consentReasons.join(' '), consentFixes.join(' ')));
    }
    if (linkedinOn) {
      const reasons = [];
      const fixes = [];
      if (needsSignIn) {
        reasons.push("cv-apply's own LinkedIn window is not signed in.");
        fixes.push("Sign in to LinkedIn in cv-apply's own browser window, then run browser mark-signed-in.");
      }
      if (needsRisk) {
        reasons.push('The LinkedIn account-ban warning was not accepted.');
        fixes.push('Turn LinkedIn applying on with apply on linkedin --accept-risk after the user read the warning.');
      }
      if (stoppedOff) {
        reasons.push(`LinkedIn applying was switched off after a ${apply.linkedinOff.reason} notice at ${apply.linkedinOff.at}.`);
        fixes.push('Only the user can turn it on again, with apply on linkedin --accept-risk.');
      }
      if (reasons.length > 0) setupBlockers.push(entry('linkedin', reasons.join(' '), fixes.join(' ')));
    }
  }
  const profileList = Array.isArray(status.profiles) ? status.profiles : [];
  if (profileList.length === 0) {
    const blocker = entry('profiles', 'There is no search profile, so cv-apply has no CV to match jobs against.', 'Create one with profile upsert.');
    setupBlockers.push(blocker);
    machineBlockers.push(blocker);
  }
  if (!status.connector || !status.connector.verifiedAt) {
    const blocker = entry('connector', 'The CVBuilderKit connector is not signed in. cv-apply records every application on the CVBuilderKit dashboard through that connector only, never by using a browser on the website.', 'Start the sign-in yourself so the user only has to finish it in the browser: call the CVBuilderKit authenticate tool, run connector open with the link it returns (it opens the user\'s browser), wait until the user says they are done, call list_cvs, then run connector record --cv-count <n>. On Codex run codex mcp login <server name> after the user agrees. Never ask the user to type a terminal command for this.');
    setupBlockers.push(blocker);
    machineBlockers.push(blocker);
  }
  return { setupBlockers, machineBlockers, consentBlockers };
}

function earliestRestart(routes) {
  let best = null;
  let bestMs = Infinity;
  for (const route of routes) {
    if (!route.nextRestart || typeof route.nextRestart.at !== 'string') continue;
    const ms = Date.parse(route.nextRestart.at);
    if (!Number.isNaN(ms) && ms < bestMs) {
      bestMs = ms;
      best = route.nextRestart;
    }
  }
  return best;
}

function formatRestartText(nextRestart) {
  if (!nextRestart) return null;
  return `${nextRestart.local} (${nextRestart.timeZone}, ${nextRestart.at}, subject to recheck)`;
}

function buildRuntimeBlockers({ setupComplete, routes, pausedToday, linkedinPausedToday, cap, sitePauses = {}, lock, discoverLock, browserApply, nextRestart }) {
  if (!setupComplete) return [];
  const list = AUTOPILOT_SOURCES.map((source) => routes[source]);
  if (list.some((route) => route.available)) return [];
  const enabledRoutes = list.filter((route) => route.enabled);
  const restartText = formatRestartText(nextRestart);
  const blockers = [];
  if (discoverLock) {
    blockers.push(entry('discover-lock', 'A discovery run is in progress.', 'Wait for the discovery run to finish before sending applications.'));
  }
  if (browserApply) {
    blockers.push(entry('browser-apply', `An application for ${browserApply.jobId} was started in a browser outside cv-apply at ${browserApply.startedAt} and is not recorded yet.`, `Record it with apply record or drop it with apply browser-abort ${browserApply.jobId} before starting another one.`));
  }
  if (lock) {
    blockers.push(entry('apply-lock', `An application for ${lock.jobId ?? 'a job'} is in progress until ${lock.expiresAt}.`, restartText ? `Finish it or run apply abort ${lock.jobId ?? '<jobId>'}, or wait until ${restartText}.` : `Finish it or run apply abort ${lock.jobId ?? '<jobId>'}.`));
  }
  const liCap = bucketCapOf(cap, 'linkedin');
  const otherCap = bucketCapOf(cap, 'other');
  const liCapUsed = liCap.effectiveCap > 0 && liCap.remainingToday === 0;
  const otherCapUsed = otherCap.effectiveCap > 0 && otherCap.remainingToday === 0;
  const allEnabledCapUsed = enabledRoutes.length > 0 && enabledRoutes.every((route) => (route.source === 'linkedin' ? liCapUsed : otherCapUsed));
  const allEnabledSitePaused = enabledRoutes.length > 0 && enabledRoutes.every((route) => route.source !== 'linkedin' && Boolean(route.sitePause ?? sitePauses?.[route.source]));
  if (pausedToday) {
    blockers.push(entry('paused-local', 'Applying is stopped for the rest of this local day after two failed or unconfirmed submits in a row.', restartText ? `Wait until ${restartText}.` : 'Wait until the next local day and recheck readiness.'));
  } else if (allEnabledCapUsed) {
    const liActive = enabledRoutes.some((r) => r.source === 'linkedin');
    const otherActive = enabledRoutes.some((r) => r.source !== 'linkedin');
    const reason = liActive && otherActive
      ? `Today's daily caps are used up (LinkedIn ${liCap.usedToday}/${liCap.effectiveCap}, other job sites ${otherCap.usedToday}/${otherCap.effectiveCap}).`
      : liActive
        ? `Today's LinkedIn daily cap of ${liCap.effectiveCap} is used up (${liCap.usedToday} sent or pending today).`
        : `Today's daily cap of ${otherCap.effectiveCap} for other job sites is used up (${otherCap.usedToday} sent or pending outside LinkedIn today).`;
    blockers.push(entry('cap-used', reason, restartText ? `Wait until ${restartText}.` : 'Wait until the next local day and recheck readiness.'));
  } else if (linkedinPausedToday && enabledRoutes.length > 0 && enabledRoutes.every((route) => route.source === 'linkedin')) {
    blockers.push(entry('linkedin-paused-utc', 'LinkedIn applying is stopped for the rest of this UTC day after a LinkedIn notice or two LinkedIn stops in a row.', restartText ? `Wait until ${restartText}.` : 'Wait until the next UTC day and recheck readiness.'));
  } else if (allEnabledSitePaused) {
    const stoppedList = enabledRoutes.map((route) => {
      const pause = route.sitePause ?? sitePauses?.[route.source];
      return `${route.label} (${siteBlockLabel(pause?.kind)})`;
    });
    blockers.push(entry('site-paused', `Applying is stopped for the rest of today on ${stoppedList.join(', ')}.`, restartText ? `Wait until ${restartText}.` : 'Wait until the next local day and recheck readiness.'));
  } else if (blockers.length === 0) {
    const reasons = [...new Set(enabledRoutes.flatMap((route) => route.reasons))];
    blockers.push(entry('runtime-limit', reasons.join(' ') || 'No enabled apply site can operate right now.', restartText ? `Wait until ${restartText}.` : 'Recheck readiness later.'));
  }
  return blockers;
}

function evaluateAutopilotRoutes({
  config,
  applySnap,
  limits,
  records,
  now,
  timeZone,
  lock = null,
  discoverLock = false,
  browserApply = null,
  globalSetupOk = true,
  setupComplete = true,
  eligibleBySource = {},
  shortlistedCount = 0,
  unattendedEnabled = Boolean(applySnap.unattended?.on),
}) {
  const settings = applySettings(config);
  const switchesOn = Boolean(applySnap.autopilot?.on && applySnap.unattended?.on);
  const pausedToday = applySnap.pausedToday === true;
  const linkedinPausedToday = applySnap.linkedin?.pausedToday === true;
  const liCap = bucketCapOf(applySnap.cap, 'linkedin');
  const otherCap = bucketCapOf(applySnap.cap, 'other');
  const sitePauses = applySnap.sitePauses ?? activeSitePauses(limits, now, timeZone);
  const routes = {};
  for (const source of AUTOPILOT_SOURCES) {
    const switchEntry = applySnap.sources.find((item) => item && item.source === source);
    const switchOn = Boolean(switchEntry?.on);
    const enabled = switchOn && (source !== 'linkedin' || !settings.linkedinOff);
    const sourceSetupReasons = [];
    if (source === 'linkedin' && switchOn) {
      if (!config.browser?.signedInAt) sourceSetupReasons.push("cv-apply's own LinkedIn window is not signed in.");
      if (!settings.linkedinApplyRiskAcceptedAt) sourceSetupReasons.push('The LinkedIn account-ban warning was not accepted.');
      if (settings.linkedinOff) sourceSetupReasons.push(`LinkedIn applying was switched off after a ${settings.linkedinOff.reason} notice at ${settings.linkedinOff.at}.`);
    }
    const sourceSetupOk = globalSetupOk && enabled && sourceSetupReasons.length === 0;
    const evalRes = nextAllowanceAt({ config, limits, records, source, now, timeZone, applyLock: lock, discoverLock, browserApply });
    const reasons = [];
    if (!switchOn) reasons.push(`Applying on ${SOURCES[source].label} is off.`);
    for (const r of sourceSetupReasons) if (!reasons.includes(r)) reasons.push(r);
    if (discoverLock) reasons.push('A discovery run is in progress.');
    if (browserApply) reasons.push(`An application for ${browserApply.jobId} was started in a browser outside cv-apply at ${browserApply.startedAt} and is not recorded yet.`);
    if (lock) reasons.push(`An application for ${lock.jobId ?? 'a job'} is in progress until ${lock.expiresAt}.`);
    for (const r of evalRes.allowance.reasons) if (!reasons.includes(r)) reasons.push(r);
    const available = sourceSetupOk && !lock && !discoverLock && !browserApply && evalRes.allowance.ok;
    const sourceCap = source === 'linkedin' ? liCap : otherCap;
    const sitePause = source === 'linkedin' ? null : (sitePauses?.[source] ?? sitePauseToday(limits, source, now, timeZone));
    const rawCeiling = source === 'linkedin' ? applySnap.linkedin.ceiling : sourceCap.effectiveCap;
    const rawRemaining = source === 'linkedin' ? applySnap.linkedin.remaining : sourceCap.remainingToday;
    const effectiveRemaining = !available ? 0 : source === 'linkedin' ? Math.min(sourceCap.remainingToday, applySnap.linkedin.remaining) : sourceCap.remainingToday;
    const paused = pausedToday || (source === 'linkedin' ? linkedinPausedToday : Boolean(sitePause));
    const pauseScope = pausedToday && (source === 'linkedin' ? linkedinPausedToday : Boolean(sitePause))
      ? 'both'
      : pausedToday
        ? 'local-day'
        : source === 'linkedin' && linkedinPausedToday
          ? 'utc-day'
          : sitePause
            ? 'site-local-day'
            : null;
    const eligibleJobs = eligibleBySource[source]?.eligible ?? 0;
    routes[source] = {
      source,
      label: SOURCES[source].label,
      enabled,
      setupOk: sourceSetupOk,
      available,
      paused,
      pauseScope,
      sitePause: sitePause ? { localDate: sitePause.localDate, kind: sitePause.kind, at: sitePause.at } : null,
      rawCeiling,
      rawRemaining,
      effectiveRemaining,
      eligibleJobs,
      canSendNow: setupComplete && available && switchesOn && eligibleJobs > 0,
      reasons,
      nextRestart: !available && sourceSetupOk ? evalRes.nextRestart : null,
    };
  }
  const enabledRoutes = AUTOPILOT_SOURCES.map((s) => routes[s]).filter((r) => r.enabled);
  const linkedinEnabled = enabledRoutes.some((r) => r.source === 'linkedin');
  const otherEnabled = enabledRoutes.some((r) => r.source !== 'linkedin');
  const enabledEffectiveCap = !linkedinEnabled && !otherEnabled
    ? Math.max(liCap.effectiveCap, otherCap.effectiveCap)
    : (linkedinEnabled ? liCap.effectiveCap : 0) + (otherEnabled ? otherCap.effectiveCap : 0);
  const enabledRawRemaining = !linkedinEnabled && !otherEnabled
    ? liCap.remainingToday + otherCap.remainingToday
    : (linkedinEnabled ? liCap.remainingToday : 0) + (otherEnabled ? otherCap.remainingToday : 0);
  const effectivePaused = pausedToday || (enabledRoutes.length > 0 && enabledRoutes.every((r) => r.paused));
  const anyAvailable = AUTOPILOT_SOURCES.some((s) => routes[s].available);
  const nextRestart = anyAvailable ? null : earliestRestart(enabledRoutes);
  const runtimeBlockers = buildRuntimeBlockers({ setupComplete, routes, pausedToday, linkedinPausedToday, cap: applySnap.cap, sitePauses, lock, discoverLock, browserApply, nextRestart });
  const capEffectiveRemaining = !anyAvailable
    ? 0
    : (linkedinEnabled && routes.linkedin.available ? routes.linkedin.effectiveRemaining : 0)
      + (otherEnabled && enabledRoutes.some((r) => r.source !== 'linkedin' && r.available) ? otherCap.remainingToday : 0);
  const eligibleTotal = Object.values(eligibleBySource).reduce((sum, item) => sum + (item?.eligible ?? 0), 0);
  const readyJobsCount = setupComplete && switchesOn
    ? AUTOPILOT_SOURCES.reduce((sum, source) => sum + (routes[source].available ? routes[source].eligibleJobs : 0), 0)
    : 0;
  const canSendNow = setupComplete && readyJobsCount > 0;
  return {
    setupComplete,
    ready: setupComplete && anyAvailable,
    canSendNow,
    timeZone,
    generatedAt: now,
    pausedToday,
    linkedinPausedToday,
    effectivePaused,
    sitePauses,
    discoverLock,
    browserApply,
    cap: {
      dailyCap: applySnap.cap.dailyCap,
      effectiveCap: enabledEffectiveCap,
      usedToday: applySnap.cap.usedToday,
      rawRemaining: enabledRawRemaining,
      effectiveRemaining: capEffectiveRemaining,
      localDate: applySnap.cap.localDate,
      linkedin: { ...liCap, rawRemaining: liCap.remainingToday },
      otherSites: { ...otherCap, rawRemaining: otherCap.remainingToday },
    },
    routes,
    queue: {
      shortlisted: shortlistedCount,
      ready: readyJobsCount,
      eligible: eligibleTotal,
      unattendedEnabled,
      canSendNow,
      bySource: eligibleBySource,
    },
    nextRestart,
    runtimeBlockers,
  };
}

function minimalSetupFallback({ status, setupBlockers, setupComplete }) {
  const apply = status.apply ?? {};
  const sources = Array.isArray(apply.sources) ? apply.sources : [];
  const pausedToday = apply.pausedToday === true;
  const linkedinPausedToday = apply.linkedin?.pausedToday === true;
  const sitePauses = apply.sitePauses && typeof apply.sitePauses === 'object' ? apply.sitePauses : {};
  const lock = apply.lock ?? null;
  const liCap = bucketCapOf(apply.cap, 'linkedin');
  const otherCap = bucketCapOf(apply.cap, 'other');
  const liRemaining = Number.isFinite(apply.linkedin?.remaining) ? apply.linkedin.remaining : null;
  const liCeiling = Number.isFinite(apply.linkedin?.ceiling) ? apply.linkedin.ceiling : null;
  const liUsedOut = liRemaining === 0;
  const globalSetupOk = setupBlockers.every((item) => item.id === 'linkedin');
  const linkedinBlocked = setupBlockers.some((item) => item.id === 'linkedin');
  const routes = {};
  for (const source of AUTOPILOT_SOURCES) {
    const switchOn = sources.some((item) => item && item.source === source && item.on === true);
    const enabled = switchOn && (source !== 'linkedin' || !apply.linkedinOff);
    const sourceSetupOk = globalSetupOk && enabled && (source !== 'linkedin' || !linkedinBlocked);
    const sourceCap = source === 'linkedin' ? liCap : otherCap;
    const capUsedOut = sourceCap.effectiveCap > 0 && sourceCap.remainingToday === 0;
    const sitePause = source === 'linkedin' ? null : (sitePauses?.[source] ?? null);
    const paused = pausedToday || (source === 'linkedin' ? linkedinPausedToday : Boolean(sitePause));
    const pauseScope = pausedToday && (source === 'linkedin' ? linkedinPausedToday : Boolean(sitePause))
      ? 'both'
      : pausedToday
        ? 'local-day'
        : source === 'linkedin' && linkedinPausedToday
          ? 'utc-day'
          : sitePause
            ? 'site-local-day'
            : null;
    const reasons = [];
    if (!switchOn) reasons.push(`Applying on ${SOURCES[source].label} is off.`);
    if (source === 'linkedin' && linkedinBlocked) {
      const blocker = setupBlockers.find((item) => item.id === 'linkedin');
      if (blocker) reasons.push(blocker.reason);
    }
    if (lock) reasons.push(`An application for ${lock.jobId ?? 'a job'} is in progress until ${lock.expiresAt}.`);
    if (pausedToday) reasons.push('Applying is stopped for the rest of this local day after two failed or unconfirmed submits in a row.');
    if (sitePause) reasons.push(`${siteDisplayName(source)} applying is stopped for the rest of today after a ${siteBlockLabel(sitePause.kind)}.`);
    if (capUsedOut) {
      reasons.push(
        source === 'linkedin'
          ? `Today's LinkedIn daily cap of ${sourceCap.effectiveCap} is used up.`
          : `Today's daily cap of ${sourceCap.effectiveCap} for other job sites is used up.`,
      );
    }
    if (source === 'linkedin' && linkedinPausedToday) reasons.push('LinkedIn applying is stopped for the rest of this UTC day.');
    if (source === 'linkedin' && liUsedOut) reasons.push('The LinkedIn limit for this UTC day is used up.');
    const available = sourceSetupOk && !lock && !pausedToday && !capUsedOut && !sitePause && (source !== 'linkedin' || (!linkedinPausedToday && !liUsedOut));
    const rawCeiling = source === 'linkedin' ? liCeiling : sourceCap.effectiveCap;
    const rawRemaining = source === 'linkedin' ? liRemaining : sourceCap.remainingToday;
    const effectiveRemaining = !available ? 0 : source === 'linkedin' && liRemaining !== null ? Math.min(sourceCap.remainingToday, liRemaining) : sourceCap.remainingToday;
    routes[source] = {
      source,
      label: SOURCES[source].label,
      enabled,
      setupOk: sourceSetupOk,
      available,
      paused,
      pauseScope,
      sitePause: sitePause ? { localDate: sitePause.localDate, kind: sitePause.kind, at: sitePause.at } : null,
      rawCeiling,
      rawRemaining,
      effectiveRemaining,
      eligibleJobs: 0,
      canSendNow: false,
      reasons,
      nextRestart: null,
    };
  }
  const enabledRoutes = AUTOPILOT_SOURCES.map((s) => routes[s]).filter((r) => r.enabled);
  const effectivePaused = pausedToday || (enabledRoutes.length > 0 && enabledRoutes.every((r) => r.paused));
  const anyAvailable = AUTOPILOT_SOURCES.some((s) => routes[s].available);
  const runtimeBlockers = buildRuntimeBlockers({ setupComplete, routes, pausedToday, linkedinPausedToday, cap: apply.cap ?? null, sitePauses, lock, discoverLock: false, browserApply: null, nextRestart: null });
  return {
    setupComplete,
    ready: setupComplete && anyAvailable,
    canSendNow: false,
    pausedToday,
    linkedinPausedToday,
    effectivePaused,
    sitePauses,
    discoverLock: false,
    browserApply: null,
    routes,
    queue: {
      shortlisted: 0,
      ready: 0,
      eligible: 0,
      unattendedEnabled: Boolean(apply.unattended?.on),
      canSendNow: false,
      bySource: {},
    },
    nextRestart: null,
    runtimeBlockers,
  };
}

export function safeReadyApply(home, { config, now, timeZone }) {
  if (existsSync(join(home, FILES.jobs)) && existsSync(join(home, FILES.applications)) && existsSync(join(home, FILES.profiles))) {
    return readyApply(home, { now, timeZone });
  }
  const settings = applySettings(config);
  return {
    mode: settings.unattended ? 'auto' : 'assisted',
    shortlisted: 0,
    ready: 0,
    blockedByGate: {},
    unsynced: { count: 0, jobIds: [], action: null },
    jobs: [],
  };
}

export function autopilotReadiness(home, {
  now = new Date().toISOString(),
  timeZone = systemTimeZone(),
  status = null,
  config: givenConfig = null,
  profilesDoc: givenProfiles = null,
  jobsDoc: givenJobs = null,
  appsDoc: givenApps = null,
  pendingDoc: givenPending = null,
  applyLock: givenLock = undefined,
  ready: givenReady = null,
  agentBrowserVersion = undefined,
  browserProfileExists = false,
  browser = 'chrome',
} = {}) {
  const config = givenConfig ?? readDocument(home, 'config');
  const profilesDoc = givenProfiles ?? readOptionalDocument(home, 'profiles');
  const jobsDoc = givenJobs ?? readOptionalDocument(home, 'jobs');
  const appsDoc = givenApps ?? readOptionalDocument(home, 'applications');
  const pendingDoc = givenPending ?? readOptionalDocument(home, 'pending');
  const lock = givenLock !== undefined ? givenLock : readApplyLock(home, now);
  const discoverLock = discoverLockLive(home, Date.parse(now));
  const browserApplies = Array.isArray(pendingDoc?.browserApplies) ? pendingDoc.browserApplies : [];
  const browserApply = browserApplies.find((item) => item && typeof item.jobId === 'string') ?? null;
  const resolvedStatus = status ?? buildStatus({
    home,
    config,
    profiles: profilesDoc,
    agentBrowserVersion: agentBrowserVersion ?? null,
    browserProfileExists,
    fileExists: (relative) => existsSync(join(home, relative)),
    browser,
    pending: pendingDoc,
    applications: appsDoc,
    applyLock: lock,
    generatedPdf: (cvId) => readGeneratedPdf(home, cvId),
    localCv: (cvId) => readLocalCv(home, cvId),
    now,
    timeZone,
  });
  const skipAgentBrowser = status === null && agentBrowserVersion === undefined;
  const { setupBlockers, machineBlockers, consentBlockers } = collectSetupBlockers({ status: resolvedStatus, skipAgentBrowser });
  const setupComplete = setupBlockers.length === 0;
  const machineReady = machineBlockers.length === 0;
  const globalSetupOk = setupBlockers.every((item) => item.id === 'linkedin');
  const applySnap = resolvedStatus.apply ?? applyStatus({ config, pending: pendingDoc, applications: appsDoc, applyLock: lock, now, timeZone });
  const limits = normalizeLimits(pendingDoc?.limits);
  const records = submittedRecords(appsDoc?.applications, pendingDoc?.pending);
  const ready = givenReady ?? safeReadyApply(home, { config, now, timeZone });
  const unattendedEnabled = ready.mode === 'auto';
  const jobsMap = jobsOf(jobsDoc);
  const bySource = {};
  for (const item of ready.jobs) {
    const src = item.source ?? item.route?.source ?? jobsMap[item.jobId]?.source ?? item.jobId.split(':')[0];
    if (!bySource[src]) bySource[src] = { shortlisted: 0, eligible: 0 };
    bySource[src].shortlisted += 1;
    if (unattendedEnabled && item.blockers.every((blocker) => blocker.gate === 'limits')) {
      bySource[src].eligible += 1;
    }
  }
  const evaluated = evaluateAutopilotRoutes({
    config,
    applySnap,
    limits,
    records,
    now,
    timeZone,
    lock,
    discoverLock,
    browserApply,
    globalSetupOk,
    setupComplete,
    eligibleBySource: bySource,
    shortlistedCount: ready.shortlisted,
    unattendedEnabled,
  });
  return {
    ...evaluated,
    machineReady,
    reasons: setupComplete ? evaluated.runtimeBlockers.map((item) => item.reason) : setupBlockers.map((item) => item.reason),
    setupBlockers,
    machineBlockers,
    consentBlockers,
    status: resolvedStatus,
    applyStatus: applySnap,
    readyReport: ready,
  };
}

export function preflightAutopilot({ status, standard, network = null, profiles = null, readiness = null, beforeConsent = false, sites = [] }) {
  const requestedSites = normalizeRequestedSites(sites);
  const apply = status.apply ?? {};
  const suppliedReadiness = readiness ?? status.readiness ?? null;
  const collected = collectSetupBlockers({ status, skipAgentBrowser: false, requestedSites });
  const useCollected = beforeConsent || requestedSites.length > 0 || !suppliedReadiness?.setupBlockers;
  const setupBlockers = useCollected ? collected.setupBlockers : suppliedReadiness.setupBlockers;
  const machineBlockers = useCollected ? collected.machineBlockers : (suppliedReadiness?.machineBlockers ?? collected.machineBlockers);
  const consentBlockers = useCollected ? collected.consentBlockers : (suppliedReadiness?.consentBlockers ?? collected.consentBlockers);
  const setupComplete = setupBlockers.length === 0;
  const machineReady = machineBlockers.length === 0;
  const resolved = suppliedReadiness ?? minimalSetupFallback({ status, setupBlockers, setupComplete });
  const runtimeBlockers = resolved.runtimeBlockers ?? buildRuntimeBlockers({
    setupComplete,
    routes: resolved.routes,
    pausedToday: resolved.pausedToday,
    linkedinPausedToday: resolved.linkedinPausedToday,
    cap: apply.cap ?? resolved.cap,
    lock: apply.lock ?? null,
    discoverLock: resolved.discoverLock ?? false,
    browserApply: resolved.browserApply ?? null,
    nextRestart: resolved.nextRestart ?? null,
  });
  const blockers = beforeConsent ? [...machineBlockers] : setupComplete ? [...runtimeBlockers] : setupBlockers;
  const warnings = [];
  const info = [];

  const coverageItems = Array.isArray(standard?.coverage?.missingItems) ? standard.coverage.missingItems : null;
  const unresolvedLocations = Array.isArray(standard?.coverage?.unresolvedLocations) ? standard.coverage.unresolvedLocations : [];
  if (coverageItems !== null) {
    if (coverageItems.length > 0 || unresolvedLocations.length > 0) {
      const parts = [];
      if (coverageItems.length > 0) {
        parts.push(`No standard answer is saved for: ${coverageItems.map((item) => item.label).join(', ')}.`);
      }
      if (unresolvedLocations.length > 0) {
        parts.push(`Destination country could not be determined from: ${unresolvedLocations.join(', ')}.`);
      }
      parts.push('Jobs that ask these questions will wait for the user.');
      warnings.push(entry('standard-answers', parts.join(' '), 'Save them with question standard set (work authorisation and sponsorship per destination country, salary per currency and period, notice period, years of experience, relocation).'));
    }
  } else {
    const missingTopics = Array.isArray(standard?.missing) ? standard.missing : [];
    if (missingTopics.length > 0) {
      warnings.push(entry('standard-answers', `No standard answer is saved for: ${missingTopics.join(', ')}. Jobs that ask these questions will wait for the user.`, 'Save them with question standard set (work authorisation, sponsorship, salary, notice period, years of experience, relocation).'));
    }
  }
  const profileDocs = Array.isArray(profiles?.profiles) ? profiles.profiles : [];
  for (const profile of profileDocs) {
    if (!profile || typeof profile !== 'object') continue;
    const workTypes = Array.isArray(profile.search?.workTypes) ? profile.search.workTypes : [];
    if (workTypes.length === 0) {
      warnings.push(entry('worktype', `Profile ${profile.id} searches any work type, so it can shortlist on-site jobs far from you.`, `Save the profile again with search.workTypes (onsite, hybrid, remote) if that is not what the user wants.`));
    } else if (profile.search?.firmLimits?.workType === false) {
      warnings.push(entry('worktype', `Profile ${profile.id} treats search.workTypes as a preference only (firmLimits.workType is false), so it can shortlist on-site jobs far from you.`, `Set search.firmLimits.workType to true (or omit firmLimits.workType) if work types must be a firm limit.`));
    }
  }
  if (network && network.linkedin && network.linkedin.reachable === false) {
    const issue = network.linkedin.classification ?? classifyLinkedInIssue({ reachable: false, reason: network.linkedin.reason });
    if (network.linkedin.skippedBecauseRest === true) {
      warnings.push(
        entry(
          'linkedin-network',
          network.linkedin.reason || `LinkedIn is resting until ${network.linkedin.until ?? 'later'}.`,
          'Greenhouse and Lever jobs are unaffected and cv-apply can carry on with your other job sources.',
        ),
      );
    } else if (issue?.case === CASE_REFUSED) {
      warnings.push(entry('linkedin-network', issue.reason, `${issue.next} Greenhouse and Lever jobs are unaffected.`));
    } else {
      warnings.push(
        entry(
          'linkedin-network',
          `Your current network is not letting ${LINKEDIN_HOST} through (${network.linkedin.reason ?? 'no reason given'}), rather than LinkedIn blocking your account.`,
          'Try switching to mobile data or another Wi-Fi network. Meanwhile, Greenhouse and Lever jobs are unaffected and cv-apply can carry on with your other job sources.',
        ),
      );
    }
  }

  if (beforeConsent) {
    info.push({ id: 'reviewer-check', reason: 'Before unattended sending begins, verify this agent can run a separate read-only reviewer sub-agent to inspect filled form screenshots.' });
  }
  const aiAnswers = apply.unattended && apply.unattended.aiAnswers && apply.unattended.aiAnswers.on === true;
  if (!aiAnswers) {
    info.push({ id: 'ai-answers', reason: 'AI answers are off. Required free-text questions will wait for you.' });
  }
  if (Number.isFinite(apply.held) && apply.held > 0) info.push({ id: 'held', reason: `${apply.held} job${apply.held === 1 ? ' is' : 's are'} held for you after a stop.` });
  if (Number.isFinite(apply.pending) && apply.pending > 0) info.push({ id: 'pending', reason: `${apply.pending} submit${apply.pending === 1 ? ' is' : 's are'} not confirmed yet.` });
  if (apply.cap && apply.cap.linkedin && apply.cap.otherSites) {
    const li = apply.cap.linkedin;
    const other = apply.cap.otherSites;
    info.push({
      id: 'cap-remaining',
      reason: `Raw daily limits left today: LinkedIn ${li.remainingToday} of ${li.effectiveCap}, other sites ${other.unlimited === true ? 'no daily limit' : `${other.remainingToday} of ${other.effectiveCap}`}.`,
    });
  } else if (apply.cap && Number.isFinite(apply.cap.remainingToday)) {
    const cap = Number.isFinite(apply.cap.effectiveCap) ? apply.cap.effectiveCap : 0;
    info.push({ id: 'cap-remaining', reason: `Raw daily cap quota: ${apply.cap.remainingToday} of ${cap} applications left today.` });
  }
  if (resolved.ready) {
    for (const route of AUTOPILOT_SOURCES.map((s) => resolved.routes[s]).filter((r) => r.enabled && !r.available)) {
      const until = route.nextRestart ? ` Next restart: ${formatRestartText(route.nextRestart)}.` : '';
      info.push({ id: `route-${route.source}-paused`, reason: `${route.label} cannot send right now (${route.reasons.join(' ')}).${until}` });
    }
  }
  if (suppliedReadiness && resolved.ready && resolved.queue.eligible === 0) {
    info.push({ id: 'queue-empty', reason: resolved.queue.unattendedEnabled ? 'No shortlisted jobs are eligible to send right now; run discovery and shortlist when ready.' : 'Unattended sending is off, so 0 jobs are eligible for autopilot.' });
  }

  return {
    setupComplete,
    machineReady,
    ready: setupComplete && resolved.ready,
    canSendNow: setupComplete && resolved.canSendNow,
    ...(beforeConsent ? { phase: 'before-consent', requestedSites } : {}),
    blockers,
    machineBlockers,
    consentBlockers,
    warnings,
    info,
    routes: resolved.routes,
    queue: resolved.queue,
    pausedToday: resolved.pausedToday,
    linkedinPausedToday: resolved.linkedinPausedToday,
    effectivePaused: resolved.effectivePaused,
    sitePauses: resolved.sitePauses ?? {},
    nextRestart: resolved.nextRestart,
  };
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
      resolve({
        host,
        reachable,
        ms: Date.now() - started,
        reason,
        classification: reachable ? null : classifyLinkedInIssue({ reachable: false, reason }),
      });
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

function summary(job, profile, overlapPercent, matchedSkills = [], route = null, fitSummary = null, feedback = null) {
  const choiceReason = feedback?.choiceReason ?? null;
  return {
    jobId: job.id,
    title: job.title ?? null,
    company: job.company ?? null,
    source: route?.source ?? job.source,
    route: route ? publicRoute(route) : null,
    profileId: profile.id,
    overlapPercent,
    matchedSkills,
    fitSummary: fitSummary ?? null,
    ...(choiceReason ? { choiceReason } : {}),
    ...(feedback && feedback.learnedPenalty > 0 ? { learnedPenalty: feedback.learnedPenalty, learnedNote: feedback.learnedNote } : {}),
  };
}

function buildHeldKeySet(pendingDoc) {
  const heldKeySet = new Set();
  for (const hold of Array.isArray(pendingDoc?.holds) ? pendingDoc.holds : []) {
    if (!hold || typeof hold !== 'object') continue;
    if (typeof hold.jobId === 'string') heldKeySet.add(hold.jobId);
    if (Array.isArray(hold.identityKeys)) {
      for (const k of hold.identityKeys) {
        if (typeof k === 'string') heldKeySet.add(k);
      }
    }
  }
  return heldKeySet;
}

const BLOCKED_CHECK_GATES = ['job', 'source', 'worktype', 'firm-limits', 'cv', 'blocklist', 'duplicate', 'company', 'questions'];

const TASK_WRITING_GIG_RE = /\b(?:writ(?:e|ing)|author(?:ing)?|creat(?:e|ing)|craft(?:ing)?|curat(?:e|ing)|design(?:ing)?|develop(?:ing)?|solv(?:e|ing)|generat(?:e|ing))\b[^.;\n]{0,60}\b(?:coding\s+tasks?|programming\s+tasks?|coding\s+prompts?|prompts?(?:\s+and\s+(?:reference\s+solutions?|ideal\s+responses?|answers?))?|benchmark\s+tasks?|eval(?:uation)?\s+tasks?|training\s+tasks?|reference\s+solutions?|synthetic\s+tasks?|prompt\s+datasets?)\b|\b(?:writ(?:e|ing)|author(?:ing)?|creat(?:e|ing)|craft(?:ing)?)\s+(?:[a-z]+\s+){0,2}\btasks?\b(?!\s+(?:queue|queues|runner|runners|scheduler|schedulers|manager|managers|worker|workers|list|lists|board|boards)\b)|\b(?:coding|programming)\s+(?:task|prompt)\s+(?:writer|author|creator|specialist)\b|\b(?:tasks?|prompts?|exercises?|problems?|challenges?|questions?|rubrics?)\b[^.;\n]{0,50}\bfor\s+(?:(?:ai|llm|llms|model|models)\s+(?:training|evaluation|evals?|datasets?|benchmarking|rlhf|fine[\s-]?tuning)|(?:training|evaluation|eval|benchmark)\s+datasets?)\b|\b(?:viet|tao|soan)\b[^.;\n]{0,40}\b(?:bai\s+tap|de\s+bai|prompt|cau\s+hoi|task)\b[^.;\n]{0,40}\b(?:lap\s+trinh|code|ai|llm|mo\s+hinh|huan\s+luyen|dataset|danh\s+gia)\b/;
const RATING_LABELING_GIG_RE = /\b(?:rat(?:e|ing)|rank(?:ing)?|grad(?:e|ing)|scor(?:e|ing)|label(?:ing|ling)?|annotat(?:e|ing|ion)|evaluat(?:e|ing)|review(?:ing)?|compar(?:e|ing)|assess(?:ing)?|audit(?:ing)?|curat(?:e|ing)|verif(?:y|ying))\b[^.;\n]{0,60}\b(?:(?:ai|llm|model|chatbot|assistant)\s+(?:outputs?|responses?|answers?|completions?|generations?|trajectories|code)|(?:training|eval(?:uation)?|benchmark|labeled|labelled)\s+(?:data|datasets?|samples?|annotations?|outputs?|responses?)|side[\s-]by[\s-]side\s+(?:comparisons?|evaluations?|ratings?|responses?|outputs?)|generated\s+code\s+(?:outputs?|responses?|snippets?)|model\s+answers?|tool\s+outputs?)\b|\b(?:rat(?:e|ing)|rank(?:ing)?|grad(?:e|ing)|scor(?:e|ing)|label(?:ing|ling)?|annotat(?:e|ing|ion))\s+(?:[a-z]+\s+){0,2}\bdata\b|\b(?:side[\s-]by[\s-]side|pairwise)\s+(?:comparisons?|evaluations?|ratings?)\s+of\s+(?:generated\s+)?(?:code|model|ai|llm)\b|\b(?:data|ai|llm)\s+(?:annotator|annotating|annotation|labeler|labeller|labeling|labelling|rater|rating|evaluator)\b|\bprovide\s+human\s+feedback\s+on\b[^.;\n]{0,40}\b(?:ai|llm|model)\b|\b(?:gan\s+nhan|cham\s+diem|danh\s+gia|so\s+sanh)\b[^.;\n]{0,50}\b(?:cau\s+tra\s+loi|ket\s+qua|du\s+lieu|phan\s+hoi)\b[^.;\n]{0,30}\b(?:ai|llm|mo\s+hinh|huan\s+luyen)\b/;
const TRAINING_MODELS_GIG_RE = /\b(?:train(?:ing)?|teach(?:ing)?|tutor(?:ing)?|coach(?:ing)?)\s+(?:the\s+)?(?:ai|llm|llms|foundation|language|coding)\s+models?\b|\b(?:ai|llm|code|coding|model)\s+(?:trainer|tutor)\b|\bhelp\s+train\s+(?:ai|llm|llms|foundation|language)\b|\bhuan\s+luyen\s+(?:mo\s+hinh|ai|llm)\b/;
const NEGATED_BUILD_RE = /\b(?:no|not|never|without|rather\s+than|instead\s+of|outside\s+of|khong\s+phai|khong\s+bao\s+gom|khong\s+can)\b[^.;\n]{0,45}\b(?:build(?:ing)?|develop(?:ing|ment)?|ship(?:ping)?|maintain(?:ing)?|production\s+(?:code|software|apps?)|software\s+development|application\s+development|xay\s+dung|phat\s+trien)\b/;
const PAST_EXPERIENCE_RE = /\b(?:years?(?:\s+(?:of|in))?\s+(?:experience|background)|experience\s+(?:in|with|building|developing|shipping|maintaining|implementing|creating|architecting)|background\s+(?:in|with|building|developing|shipping)|track\s+record\s+(?:of|in)\s+(?:building|developing|shipping)|familiarity\s+with|having\s+built|have\s+built|prior\s+work|previously\s+(?:built|developed|shipped)|kinh\s+nghiem\s+(?:lam\s+viec|xay\s+dung|phat\s+trien)|da\s+tung\s+(?:xay\s+dung|phat\s+trien))\b/;
const SAMPLE_CODE_FOR_TRAINING_RE = /\b(?:sample|toy|demo|example|benchmark|eval(?:uation)?|training|synthetic|prompt|exercise|reference)\s+(?:code|apps?|applications?|solutions?|snippets?|scripts?|programs?|projects?|tasks?)\b/;
const EMPLOYER_MARKETING_CLAUSE_RE = /^(?:we|our\s+company|our\s+platform|the\s+company)\s+(?:are|is|build|builds|develop|develops|ship|ships|create|creates|make|makes|provide|provides|power|powers)\b/;
const ROLE_SEEKING_CUE_RE = /\b(?:hiring|looking\s+for|seeking|to\s+build|to\s+develop|to\s+ship|you(?:'ll|\s+will)?|your\s+role)\b/;
const INSTRUMENTAL_TOOL_USE_RE = /\b(?:using|via)\s+(?:our\s+|the\s+|internal\s+|paid\s+)?(?:(?:software|developer|ai|paid|internal)\s+)*tools?\b/g;
const SOFTWARE_BUILD_ACTION_RE = /\b(?:build(?:ing)?|develop(?:ing)?|maintain(?:ing)?|ship(?:ping)?|architect(?:ing)?|engineer(?:ing)?|implement(?:ing)?|creat(?:e|ing)|deliver(?:ing)?|deploy(?:ing)?|refactor(?:ing)?|scal(?:e|ing)|moderniz(?:e|ing)|design\s+(?:and|&)\s+build(?:ing)?|write\s+production|xay\s+dung|phat\s+trien|bao\s+tri|trien\s+khai|van\s+hanh|thiet\s+ke\s+va\s+phat\s+trien|lap\s+trinh)\b[^.,;\n]{0,60}\b(?:software|apps?|applications?|mobile\s+apps?|(?:ios|android)(?:\s+and\s+(?:ios|android))?\s+apps?|web\s+apps?|backends?|frontends?|full[\s-]?stack|services?|microservices?|apis?|sdks?|platforms?|products?|features?|systems?|pipelines?|infrastructure|codebases?|tooling|tools?|developer\s+(?:tools?|workflows?)|(?:ai|coding)\s+agents?|ai[\s-]+native\s+(?:apps?|applications?|tools?|workflows?|products?|systems?|developer)|ai\s+(?:apps?|applications?|integrations?|products?|systems?|tools?|workflows?)|llm\s+(?:apps?|applications?|integrations?|workflows?|services?)|rag\s+pipelines?|integrations?|clients?|interfaces?|databases?|production\s+(?:code|systems?|services?)|ung\s+dung|phan\s+mem|he\s+thong|dich\s+vu|san\s+pham|tinh\s+nang|nen\s+tang|cong\s+cu|tich\s+hop|ma\s+nguon)\b/;

function classifyRoleDescription(description) {
  const dutyLines = extractRoleDutyLines(description);
  if (dutyLines.length === 0) {
    return ['Job description is missing or unclear about software-building work.'];
  }

  let hasTaskWriting = false;
  let hasRatingLabeling = false;
  let hasTrainingModels = false;
  let hasAffirmativeBuild = false;

  for (const line of dutyLines) {
    const clauses = line.replace(/^[-*•]+\s*/, '').split(/(?:\.\s+|;\s+)/);
    for (const rawClause of clauses) {
      const clause = foldDiacritics(rawClause.slice(0, 500))
        .replace(/['’‘]/g, "'")
        .replace(/&/g, ' and ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clause) continue;

      if (TASK_WRITING_GIG_RE.test(clause)) hasTaskWriting = true;
      if (RATING_LABELING_GIG_RE.test(clause)) hasRatingLabeling = true;
      if (TRAINING_MODELS_GIG_RE.test(clause)) hasTrainingModels = true;

      if (NEGATED_BUILD_RE.test(clause)) continue;
      if (PAST_EXPERIENCE_RE.test(clause)) continue;
      if (SAMPLE_CODE_FOR_TRAINING_RE.test(clause)) continue;
      if (EMPLOYER_MARKETING_CLAUSE_RE.test(clause) && !ROLE_SEEKING_CUE_RE.test(clause)) continue;

      const buildClause = clause.replace(INSTRUMENTAL_TOOL_USE_RE, ' ').replace(/\s+/g, ' ').trim();
      if (SOFTWARE_BUILD_ACTION_RE.test(buildClause)) {
        hasAffirmativeBuild = true;
      }
    }
  }

  const gigParts = [];
  const gigReasons = [];
  if (hasTaskWriting) {
    gigParts.push('writing coding tasks or prompts');
    gigReasons.push('Role asks to write coding tasks or prompts instead of building software.');
  }
  if (hasRatingLabeling) {
    gigParts.push('rating or labeling data or model answers');
    gigReasons.push('Role asks to rate or label data or model answers instead of building software.');
  }
  if (hasTrainingModels) {
    gigParts.push('training AI models');
    gigReasons.push('Role asks to train AI models instead of building software.');
  }

  if (gigParts.length > 0 && hasAffirmativeBuild) {
    return [`Role mixes software work with ${gigParts.join(' and ')}; needs review.`];
  }
  if (gigReasons.length > 0) {
    return gigReasons;
  }
  if (!hasAffirmativeBuild) {
    return ['Description does not clearly show software-building work.'];
  }
  return [];
}

function reviewAutomaticCandidate(home, job, { description = undefined, rejectedContractLookup = null } = {}) {
  const desc = description !== undefined ? description : (home ? readDescriptionText(home, job) : null);
  const reasons = [...classifyRoleDescription(desc)];
  const repost = rejectedContractLookup ? rejectedContractLookup.match(job, { description: desc }) : null;
  if (repost) {
    reasons.push(`Repost of a contract you already rejected (${repost.rejectedJobId}).`);
  }
  return [...new Set(reasons)];
}

function firmLimitUnknownReasons(firmLimits) {
  const reasons = [];
  for (const item of firmLimits?.unknowns ?? []) {
    if (item?.dimension === 'jobRules' && Array.isArray(item.unknowns) && item.unknowns.length > 0) {
      for (const sub of item.unknowns) {
        if (sub?.reason) reasons.push(sub.reason);
      }
    } else if (item?.reason) {
      reasons.push(item.reason);
    }
  }
  return reasons;
}

function classifyQueuedJob(home, job, { config, profilesDoc, jobsDoc, appsDoc, pendingDoc, priorities = null, heldKeySet, isRouteRejected, rejectedContractLookup = null, now, timeZone }) {
  if (jobIdentityKeys(job).some((k) => heldKeySet.has(k))) return { bucket: 'held', routeSource: null, evaluation: null };
  if ((job.selectedBy === 'manual' && !job.userPick) || unattendedApplyRoute(job, config, { isRouteRejected }) === null) return { bucket: 'manual', routeSource: null, evaluation: null };
  const evaluation = evaluateGates({ home, config, profilesDoc, jobsDoc, appsDoc, pendingDoc, job, mode: 'auto', now, timeZone, ignorePacing: true, priorities });
  const gateMap = new Map(evaluation.gates.map((g) => [g.gate, g]));
  if (BLOCKED_CHECK_GATES.some((name) => gateMap.get(name)?.ok === false)) return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
  if (evaluation.firmLimits.hasFailure || (evaluation.firmLimits.hasUnknown && !evaluation.unattendedUnknownsCovered)) return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
  if (evaluation.route.source === 'linkedin' && (gateMap.get('form')?.ok === false || evaluation.form?.progress === 'partial')) {
    return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
  }
  const isUnread = evaluation.form?.unread === true;
  if (evaluation.route.source !== 'linkedin' && !isUnread && gateMap.get('form')?.ok === false) {
    return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
  }
  if (!isUnread && gateMap.get('unattended')?.ok === false) {
    return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
  }
  if (isUnread) {
    const cv = evaluation.cvDecision;
    if (!cv || cv.action !== 'use' || evaluation.cvAutoBlocked) {
      return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation };
    }
  }
  const reviewReasons = reviewAutomaticCandidate(home, job, { rejectedContractLookup });
  if (reviewReasons.length > 0) {
    return { bucket: 'blocked', routeSource: evaluation.route.source, evaluation, reviewReasons };
  }
  return { bucket: 'ready', routeSource: evaluation.route.source, evaluation };
}

function classifyQueuedJobs(home, queued, context, { readyItems = null, blockedItems = null } = {}) {
  const counts = { total: queued.length, ready: 0, manual: 0, held: 0, blocked: 0 };
  for (const job of queued) {
    const { bucket, routeSource, evaluation, reviewReasons } = classifyQueuedJob(home, job, context);
    counts[bucket] += 1;
    if (bucket === 'ready' && Array.isArray(readyItems)) {
      readyItems.push({ job, routeSource, evaluation });
    } else if (bucket === 'blocked' && Array.isArray(blockedItems)) {
      blockedItems.push({ job, routeSource, evaluation, ...(reviewReasons ? { reviewReasons } : {}) });
    }
  }
  return counts;
}

function readShortlistRuns(home) {
  const dir = join(home, SHORTLIST_RUNS_DIR);
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.runId !== 'string') continue;
      runs.push({
        runId: parsed.runId,
        runFile: parsed.runFile ?? `${SHORTLIST_RUNS_DIR}/${name}`,
        at: typeof parsed.at === 'string' ? parsed.at : null,
        target: parsed.target ?? null,
        room: parsed.room ?? null,
        queueBefore: parsed.queueBefore ?? null,
        readyBefore: parsed.readyBefore ?? null,
        queueBreakdown: parsed.queueBreakdown ?? null,
        decided: parsed.decided ?? 0,
        selectedCount: Number.isInteger(parsed.selectedCount) ? parsed.selectedCount : (Array.isArray(parsed.selected) ? parsed.selected.length : 0),
        selected: Array.isArray(parsed.selected) ? parsed.selected : [],
        excludedCount: Number.isInteger(parsed.excludedCount) ? parsed.excludedCount : (Array.isArray(parsed.excluded) ? parsed.excluded.length : 0),
        excluded: Array.isArray(parsed.excluded) ? parsed.excluded : [],
        skipped: parsed.skipped ?? {},
        needsReview: Array.isArray(parsed.needsReview) ? parsed.needsReview : [],
        refusals: Array.isArray(parsed.refusals) ? parsed.refusals : [],
      });
    } catch {
      // Skip corrupt shortlist run files in read-only report
    }
  }
  runs.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || b.runId.localeCompare(a.runId));
  return runs;
}

function reviewReasonsOf(decision, extraReasons = null) {
  const extra = Array.isArray(extraReasons) ? extraReasons.filter(Boolean) : [];
  const hold = typeof decision.holdReason === 'string' && decision.holdReason.trim() ? [decision.holdReason.trim()] : [];
  const base = Array.isArray(decision.reviewReasons) ? decision.reviewReasons.filter(Boolean) : [];
  const combined = [...new Set([...extra, ...hold, ...base])];
  if (combined.length > 0) return combined;
  return ['Match used external candidate data that needs refresh or review.'];
}

function reviewSummary(job, decision, extraReasons = null) {
  return {
    jobId: job.id,
    title: job.title ?? null,
    company: job.company ?? null,
    overlapPercent: typeof decision.overlapPercent === 'number' ? decision.overlapPercent : null,
    ...(decision.holdKind ? { holdKind: decision.holdKind } : {}),
    matchedSkills: Array.isArray(decision.matchedSkills) ? decision.matchedSkills : [],
    reviewReasons: reviewReasonsOf(decision, extraReasons),
    ...(decision.choiceReason ? { choiceReason: decision.choiceReason } : {}),
    fitSummary: decision.fitSummary ?? null,
  };
}

function runShortlistPicker(home, { max = null, profileIds = [], now = new Date().toISOString(), timeZone = systemTimeZone(), dryRun = false } = {}) {
  if (!dryRun) assertNoApplyLock(home, now);
  const priorities = readPriorities(home);
  const config = readDocument(home, 'config');
  const apply = applySettings(config);
  if (!dryRun && (!apply.unattended || !apply.autopilot)) {
    throw new UserError('Autopilot is off; cv-apply shortlists on its own only while autopilot is on. The user turns it on with autopilot on --accept-risk after reading the notice.');
  }
  let pickerConfig = config;
  if (dryRun && !apply.unattended) {
    const cloned = structuredClone(config);
    cloned.apply = {
      ...cloned.apply,
      unattended: { enabledAt: now, riskAcceptedAt: now, aiAnswers: null },
    };
    pickerConfig = cloned;
  }
  const wantedMax = parseMax(max);
  let profilesDoc = readDocument(home, 'profiles');
  let profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
  const onlyProfiles = Array.isArray(profileIds) ? profileIds : [];
  for (const id of onlyProfiles) {
    if (!profiles.some((profile) => profile && profile.id === id)) throw new UserError(`No search profile with id "${id}"; run profile list to see the ids.`);
  }

  const skipped = {};
  const excluded = [];
  const addExcluded = (job, reason, detail = null) => {
    if (excluded.length >= MAX_EXCLUSIONS_LISTED) return;
    excluded.push({
      jobId: job.id,
      title: job.title ?? null,
      company: job.company ?? null,
      reason,
      detail: detail ?? null,
    });
  };
  const noDescription = [];
  const needsVariant = [];
  const needsReview = [];
  const refusals = [];
  let decided = 0;

  const isRouteRejected = isGreenhouseFormUnsupported(home);
  const unattendedRoute = (job) => unattendedApplyRoute(job, pickerConfig, { isRouteRejected });

  let jobsDoc = readDocument(home, 'jobs');
  let appsDoc = dryRun ? readDocument(home, 'applications') : null;
  let pendingDoc = dryRun ? readOptionalDocument(home, 'pending') : null;
  const rawCandidates = Object.values(jobsOf(jobsDoc)).filter(isNewJob);
  let candidates = rawCandidates;
  if (priorities && Array.isArray(priorities.categories) && priorities.categories.length > 0) {
    const initJobsDoc = jobsDoc;
    const initAppsDoc = appsDoc ?? readDocument(home, 'applications');
    const initPendingDoc = pendingDoc ?? readOptionalDocument(home, 'pending');
    const decisionUsedCounts = countPriorityUsedToday({
      priorities,
      applicationsDoc: initAppsDoc,
      pendingDoc: initPendingDoc,
      jobsDoc: initJobsDoc,
      now,
      timeZone,
    });
    candidates = allocateByPriority(rawCandidates, {
      priorities,
      usedCounts: decisionUsedCounts,
      getJob: (job) => job,
      getSite: (job) => unattendedRoute(job)?.source ?? job.source ?? null,
    }).ordered;
  }
  for (const job of candidates) {
    if (!unattendedRoute(job)) {
      count(skipped, 'not-unattended-source');
      addExcluded(job, 'not-unattended-source', 'No enabled unattended Greenhouse (non-EU), Lever, or LinkedIn Easy Apply route.');
      continue;
    }
    if (readDescriptionText(home, job) === null) {
      count(skipped, 'no-description');
      if (noDescription.length < MAX_LISTED) noDescription.push(job.id);
      addExcluded(job, 'no-description', 'Job has no saved description.');
      continue;
    }
    if (currentCvDecision(job, { home, profilesDoc })) continue;
    if (decided >= MAX_DECISIONS_PER_CALL) {
      count(skipped, 'decision-limit');
      addExcluded(job, 'decision-limit', 'Reached per-call CV decision limit.');
      continue;
    }
    try {
      if (job.cvDecision && typeof job.cvDecision === 'object' && !Array.isArray(job.cvDecision)) {
        const res = dryRun
          ? recomputeCvDecisionInDocs(home, { profilesDoc, jobsDoc }, job.id, { now, dryRun: true })
          : recomputeCvDecision(home, job.id, { now });
        if (res.recomputed) decided += 1;
        if (!res.fresh) {
          count(skipped, 'stale-decision');
          addExcluded(job, 'stale-decision', 'Saved CV decision is stale.');
        }
      } else {
        if (dryRun) {
          decideCvForJobInDocs(home, { profilesDoc, jobsDoc }, {}, { jobId: job.id, now, dryRun: true });
        } else {
          decideCvForJob(home, {}, { jobId: job.id, now });
        }
        decided += 1;
      }
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      count(skipped, 'decide-failed');
      addExcluded(job, 'decide-failed', err.message);
    }
  }

  if (!dryRun) {
    profilesDoc = readDocument(home, 'profiles');
    profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
    jobsDoc = readDocument(home, 'jobs');
    appsDoc = readDocument(home, 'applications');
    pendingDoc = readOptionalDocument(home, 'pending');
  }
  const { feedbackDoc, rejections } = loadEffectiveFeedback(home, { jobsDoc, appsDoc, pendingDoc });
  const rejectedContractLookup = createRejectedContractLookup(home, { rejections, jobsDoc });
  const allJobs = Object.values(jobsOf(jobsDoc)).filter((job) => job && typeof job === 'object');
  const queued = allJobs.filter((job) => job.status === 'potential');
  const queueBefore = queued.length;
  const heldKeySet = buildHeldKeySet(pendingDoc);
  const readyReserved = [];
  const blockedItems = dryRun ? [] : null;
  const queueBreakdown = classifyQueuedJobs(home, queued, {
    config: pickerConfig,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    priorities,
    heldKeySet,
    isRouteRejected,
    rejectedContractLookup,
    now,
    timeZone,
  }, { readyItems: readyReserved, blockedItems });
  const readyBefore = queueBreakdown.ready;
  const caps = effectiveCaps(config);
  const shortlistCap = Math.max(caps.linkedin.effectiveCap, caps.otherSites.effectiveCap);
  const target = wantedMax ?? Math.min(QUEUE_MAX, Math.max(QUEUE_MIN, 2 * shortlistCap));
  const room = Math.max(0, target - readyBefore);

  const taken = new Set(queued.map((job) => companyKey(job.company)).filter(Boolean));
  const preGateCandidates = [];
  for (const job of allJobs.filter(isNewJob)) {
    const description = readDescriptionText(home, job);
    const route = unattendedRoute(job);
    if (!route || description === null) continue;
    const site = route.source ?? job.source ?? null;
    const decision = currentCvDecision(job, { home, profilesDoc });
    if (!decision) continue;
    if (VARIANT_ACTIONS.has(decision.action)) {
      const ruleIssue = decidedRuleIssue(job, decision, profiles, { description, priorities, site });
      if (ruleIssue) {
        count(skipped, 'firm-limits');
        addExcluded(job, 'firm-limits', ruleIssue);
        continue;
      }
      count(skipped, 'needs-variant');
      if (needsVariant.length < MAX_LISTED) needsVariant.push(job.id);
      addExcluded(job, 'needs-variant', 'Job needs a tailored CV variant.');
      continue;
    }
    if (decision.action === 'hold') {
      const ruleIssue = decidedRuleIssue(job, decision, profiles, { description, priorities, site });
      if (ruleIssue) {
        count(skipped, 'firm-limits');
        addExcluded(job, 'firm-limits', ruleIssue);
        continue;
      }
      count(skipped, 'needs-review');
      if (needsReview.length < MAX_LISTED) needsReview.push(reviewSummary(job, decision));
      addExcluded(job, 'needs-review', reviewReasonsOf(decision).join(' '));
      continue;
    }
    if (decision.action !== 'use') {
      count(skipped, 'cv');
      addExcluded(job, 'cv', 'CV decision action is not use.');
      continue;
    }
    const profile = decision.profileId
      ? profiles.find((item) => item && item.id === decision.profileId && item.cvId === decision.cvId)
      : (job.userPick?.profileId
          ? profiles.find((item) => item && item.id === job.userPick.profileId && item.cvId === decision.cvId)
          : null) ?? profiles.find((item) => item && item.cvId === decision.cvId);
    const overlap = typeof decision.overlapPercent === 'number' ? decision.overlapPercent : 0;
    let pickCvGate = null;
    if (job.userPick && profile) {
      const firmLimits = evaluateFirmLimits({
        job,
        profile,
        description,
        priorities,
        applicantLocation: applicantOf(config)?.location ?? null,
        now,
        timeZone,
        site,
      });
      pickCvGate = evaluateUnattendedCvAndRuleGates({
        home,
        config,
        jobsDoc,
        appsDoc,
        pendingDoc,
        job,
        profile,
        cvDecision: decision,
        firmLimits,
        description,
        now,
        timeZone,
      });
    }
    const hasMissingMustHaves = Array.isArray(decision.missingMustHaves) && decision.missingMustHaves.length > 0;
    const reviewBlocked = decision.unverifiedExternalCandidate === true
      || hasMissingMustHaves
      || (decision.needsReview === true && !(pickCvGate?.userPick && pickCvGate.cvAutoIssue === null));
    if (reviewBlocked) {
      const ruleIssue = decidedRuleIssue(job, decision, profiles, { description, priorities, site });
      if (ruleIssue) {
        count(skipped, 'firm-limits');
        addExcluded(job, 'firm-limits', ruleIssue);
        continue;
      }
      count(skipped, 'needs-review');
      if (needsReview.length < MAX_LISTED) needsReview.push(reviewSummary(job, decision));
      addExcluded(job, 'needs-review', reviewReasonsOf(decision).join(' '));
      continue;
    }
    if (overlap < UNATTENDED_MATCH_PERCENT && !(pickCvGate?.userPick && pickCvGate.cvAutoIssue === null)) {
      count(skipped, 'low-match');
      addExcluded(job, 'low-match', `CV match overlap ${overlap}% is below ${UNATTENDED_MATCH_PERCENT}%.`);
      continue;
    }
    if (!profile || (onlyProfiles.length > 0 && !onlyProfiles.includes(profile.id))) {
      count(skipped, 'profile');
      addExcluded(job, 'profile', 'Job does not match requested search profile.');
      continue;
    }
    preGateCandidates.push({ job, profile, decision, overlap, matchedSkills: Array.isArray(decision.matchedSkills) ? decision.matchedSkills : [], fitSummary: decision.fitSummary ?? null });
  }
  preGateCandidates.sort((a, b) => b.overlap - a.overlap || timeOf(b.job.lastSeenAt) - timeOf(a.job.lastSeenAt) || a.job.id.localeCompare(b.job.id));

  const gatePassing = [];
  for (const cand of preGateCandidates) {
    const { job, profile, decision } = cand;
    const probe = { ...job, status: 'potential', selectedProfileId: profile.id };
    const evaluation = evaluateGates({ home, config: pickerConfig, profilesDoc, jobsDoc, appsDoc, pendingDoc, job: probe, mode: 'auto', now, timeZone, ignorePacing: true, priorities });
    const nonFirmGates = evaluation.route.source === 'linkedin'
      ? ['source', 'cv', 'blocklist', 'duplicate', 'company', 'form']
      : ['source', 'cv', 'blocklist', 'duplicate', 'company'];
    const failedPrereq = evaluation.gates.find((gate) => nonFirmGates.includes(gate.gate) && !gate.ok);
    if (failedPrereq) {
      count(skipped, failedPrereq.gate);
      addExcluded(job, failedPrereq.gate, failedPrereq.reason);
      continue;
    }
    if (evaluation.firmLimits.hasFailure) {
      const onlyWorkType = evaluation.firmLimits.failures.every((item) => item.dimension === 'workType');
      const reasonKey = onlyWorkType ? 'worktype' : 'firm-limits';
      count(skipped, reasonKey);
      addExcluded(job, reasonKey, evaluation.firmLimits.failures.map((item) => item.reason).filter(Boolean).join(' '));
      continue;
    }
    if (evaluation.firmLimits.hasUnknown && !evaluation.unattendedUnknownsCovered) {
      count(skipped, 'needs-review');
      const extraReasons = firmLimitUnknownReasons(evaluation.firmLimits);
      if (needsReview.length < MAX_LISTED) {
        needsReview.push(reviewSummary(job, decision, extraReasons));
      }
      addExcluded(job, 'needs-review', extraReasons.join(' '));
      continue;
    }
    const description = readDescriptionText(home, job);
    const roleRepostReasons = reviewAutomaticCandidate(home, job, { description, rejectedContractLookup });
    if (roleRepostReasons.length > 0) {
      count(skipped, 'needs-review');
      if (needsReview.length < MAX_LISTED) {
        needsReview.push(reviewSummary(job, decision, roleRepostReasons));
      }
      addExcluded(job, 'needs-review', roleRepostReasons.join(' '));
      continue;
    }
    const formState = evaluation.form?.known === true && evaluation.form?.progress !== 'partial' ? 'complete' : 'unread';
    gatePassing.push({ ...cand, evaluation, formState });
  }

  const ranked = gatePassing.map((cand) => {
    const fb = evaluateJobFeedback(home, cand.job, { rejections, description: readDescriptionText(home, cand.job) });
    return { ...cand, learnedPenalty: fb.learnedPenalty, learnedNote: fb.learnedNote };
  });
  ranked.sort((a, b) => (
    ((b.overlap - b.learnedPenalty) - (a.overlap - a.learnedPenalty))
    || (b.overlap - a.overlap)
    || (timeOf(b.job.lastSeenAt) - timeOf(a.job.lastSeenAt))
    || a.job.id.localeCompare(b.job.id)
  ));

  const selected = [];
  const selectedFormState = new Map();
  const attemptSelect = (cand, category = null) => {
    const { job, profile, decision, overlap, matchedSkills, fitSummary, evaluation, learnedPenalty, learnedNote, formState } = cand;
    if (selected.length >= room) {
      count(skipped, 'queue-full');
      addExcluded(job, 'queue-full', `Ready shortlist target (${target}) is full.`);
      return 'full';
    }
    const key = companyKey(job.company);
    if (key && taken.has(key)) {
      count(skipped, 'company-queued');
      addExcluded(job, 'company-queued', `Another job from ${job.company ?? key} is already queued.`);
      return 'skip';
    }
    let sel;
    try {
      sel = dryRun
        ? selectJobsInDocs(home, { profilesDoc, jobsDoc }, [job.id], profile.id, { now, unattended: true, dryRun: true })
        : selectJobs(home, [job.id], profile.id, { now, unattended: true });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      count(skipped, 'refused');
      if (refusals.length < MAX_LISTED) refusals.push({ jobId: job.id, reason: err.message });
      addExcluded(job, 'refused', err.message);
      return 'skip';
    }
    const committed = sel?.selected?.[0]?.cvMatch;
    const committedOverlap = typeof committed?.overlapPercent === 'number' ? committed.overlapPercent : overlap;
    const committedSkills = Array.isArray(committed?.matchedSkills) ? committed.matchedSkills : matchedSkills;
    const committedFitSummary = committed?.fitSummary ?? fitSummary ?? null;
    const committedChoiceReason = committed?.choiceReason ?? decision?.choiceReason ?? null;
    if (key) taken.add(key);
    selectedFormState.set(job.id, formState);
    selected.push({
      ...summary(job, profile, committedOverlap, committedSkills, evaluation.route, committedFitSummary, { learnedPenalty, learnedNote, choiceReason: committedChoiceReason }),
      ...(category ? { priorityCategory: category.id } : {}),
    });
    return 'selected';
  };

  if (priorities && Array.isArray(priorities.categories) && priorities.categories.length > 0) {
    const usedCounts = countPriorityUsedToday({
      priorities,
      applicationsDoc: appsDoc,
      pendingDoc,
      jobsDoc,
      now,
      timeZone,
    });
    for (const { job, routeSource } of readyReserved) {
      const match = matchPriorityCategory(priorities, job, { site: routeSource });
      if (match) {
        usedCounts.set(match.category.id, (usedCounts.get(match.category.id) ?? 0) + 1);
      }
    }
    allocateDynamicByPriority(ranked, {
      priorities,
      usedCounts,
      getJob: (cand) => cand.job,
      getSite: (cand) => cand.evaluation.route.source,
      onAttempt: attemptSelect,
      onSkip: (cand, _category, reason, detail) => {
        count(skipped, reason);
        addExcluded(cand.job, reason, detail ?? `Ready shortlist target (${target}) is full.`);
      },
    });
  } else {
    for (const cand of ranked) {
      attemptSelect(cand);
    }
  }

  let runId = null;
  let runFile = null;
  if (!dryRun) {
    runId = `sl-${now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
    runFile = `${SHORTLIST_RUNS_DIR}/${runId}.json`;
    const runRecord = {
      schemaVersion: SCHEMA_VERSION,
      kind: 'shortlist-run',
      runId,
      runFile,
      at: now,
      target,
      room,
      queueBefore,
      readyBefore,
      queueBreakdown,
      decided,
      selectedCount: selected.length,
      selected,
      excludedCount: excluded.length,
      excluded,
      skipped,
      needsVariant,
      needsReview,
      noDescription,
      refusals,
    };
    persistRunRecord(home, SHORTLIST_RUNS_DIR, runRecord, MAX_SHORTLIST_RUNS);
  }

  const suggestion = computeTopSuggestion({
    rejections,
    config,
    profilesDoc,
    dismissedSuggestions: feedbackDoc.dismissedSuggestions,
  });

  const result = {
    runId,
    runFile,
    at: now,
    selected,
    excluded,
    queueBefore,
    readyBefore,
    queueBreakdown,
    target,
    room,
    decided,
    skipped,
    needsVariant,
    needsReview,
    noDescription,
    refusals,
    suggestion,
    note: `Only jobs with a saved description, a current CV match of ${UNATTENDED_MATCH_PERCENT}% or more without review triggers, a Greenhouse (not EU), Lever or LinkedIn Easy Apply source and passing source, work type, firm limits (including where the job says the person must be based, visit an office or keep working hours), CV, blocklist, duplicate and company checks were shortlisted, at most one per company. Generic-only matches, unverified must-haves, and unknown firm-limit checks were left in needsReview. Nothing was opened or sent. ${UNTRUSTED_NOTE}`,
  };

  return {
    result,
    context: {
      config,
      apply,
      priorities,
      profilesDoc,
      jobsDoc,
      appsDoc,
      pendingDoc,
      readyReserved,
      blockedItems: blockedItems ?? [],
      selectedFormState,
      rejections,
    },
  };
}

export function shortlistAutopilot(home, options = {}) {
  return runShortlistPicker(home, { ...options, dryRun: false }).result;
}

function sanitizeLineText(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

function buildAttemptReason({ overlapPercent, matchedSkills, choiceReason, learnedNote, queueState, formState }) {
  const parts = [];
  const skillsText = matchedSkills.length > 0 ? ` (${matchedSkills.slice(0, 5).join(', ')})` : '';
  parts.push(`${overlapPercent}% CV match${skillsText}.`);
  if (choiceReason) parts.push(choiceReason);
  if (learnedNote) parts.push(learnedNote);
  parts.push(queueState === 'already-shortlisted' ? 'Already shortlisted.' : 'Would be shortlisted.');
  if (formState === 'unread') {
    parts.push('Application form has not been read yet, so a later question or check could still stop it.');
  }
  return parts.join(' ');
}

export function formatAutopilotPreview(preview) {
  const lines = [];
  const switches = preview?.switches ?? {};
  const limits = preview?.limits ?? {};
  const cap = limits.cap ?? {};
  const li = limits.linkedin ?? {};
  const sites = limits.sites ?? {};
  const wouldAttempt = Array.isArray(preview?.wouldAttempt) ? preview.wouldAttempt : [];
  const deferredByLimit = Array.isArray(preview?.deferredByLimit) ? preview.deferredByLimit : [];
  const heldForReview = Array.isArray(preview?.heldForReview) ? preview.heldForReview : [];
  const skippedJobs = Array.isArray(preview?.skippedJobs) ? preview.skippedJobs : [];
  const skippedJobsCount = Number.isInteger(preview?.skippedJobsCount) ? preview.skippedJobsCount : skippedJobs.length;

  lines.push('Read-only preview: nothing was changed, queued, opened, or sent.');
  if (!switches.autopilotOn || !switches.unattendedOn) {
    lines.push('Note: Autopilot is currently OFF (preview simulates unattended eligibility without changing any saved setting).');
  }
  if (preview?.lock) {
    lines.push(`Note: An application is currently in progress (${sanitizeLineText(preview.lock.jobId ?? 'unknown job')}, lock expires ${preview.lock.expiresAt}).`);
  }
  if (preview?.discoverLock) {
    lines.push('Note: A discovery run is currently in progress.');
  }
  if (preview?.browserApply) {
    lines.push(`Note: An external browser application for ${sanitizeLineText(preview.browserApply.jobId ?? 'a job')} is open and not recorded yet.`);
  }

  lines.push('');
  const liCap = cap.linkedin ?? cap;
  const otherCap = cap.otherSites ?? cap;
  if (cap.linkedin && cap.otherSites) {
    lines.push(
      `Today's limits: LinkedIn ${capUsageText(liCap)}; other job sites ${capUsageText(otherCap)}.`,
    );
  } else if (cap.effectiveCap === 0) {
    lines.push("Today's limits: daily cap is 0 (0 remaining today).");
  } else {
    lines.push(`Today's limits: daily cap ${cap.usedToday ?? 0} of ${cap.effectiveCap ?? 0} used today (${cap.remainingToday ?? 0} remaining).`);
  }
  if (limits.pausedToday) {
    lines.push('Applying is paused for the rest of today after repeated submit stops.');
  }
  for (const [site, pause] of Object.entries(limits.sitePauses ?? {})) {
    if (!pause) continue;
    lines.push(`${siteDisplayName(site)} applying is stopped for the rest of today after a ${siteBlockLabel(pause.kind)} (other sites are unaffected).`);
  }

  const hasLinkedInItems = wouldAttempt.some((item) => item.source === 'linkedin')
    || deferredByLimit.some((item) => item.source === 'linkedin')
    || Boolean(sites.linkedin?.switchOn);
  if (hasLinkedInItems && li) {
    const halvedNote = li.halved ? ', halved after limit notice' : '';
    lines.push(
      `LinkedIn: daily limit (${li.usedToday ?? 0}/${li.ceiling ?? 0}/UTC day used, ${li.remainingToday ?? 0} remaining${halvedNote}); page-load budget ${li.pageLoads?.used ?? 0}/${li.pageLoads?.limit ?? 0} used (${li.pageLoads?.remaining ?? 0} left).`,
    );
    if (li.off) {
      lines.push(`LinkedIn applying is turned off (${sanitizeLineText(li.off.reason)}).`);
    } else if (!li.signedIn) {
      lines.push("LinkedIn window is not signed in.");
    } else if (!li.riskAccepted) {
      lines.push('LinkedIn applying risk warning has not been accepted.');
    }
    if (li.pausedToday) {
      lines.push('LinkedIn applying is paused for the rest of this UTC day.');
    }
    if (li.rest?.active) {
      lines.push(`LinkedIn is resting until ${li.rest.untilLocal?.local ?? li.rest.until}.`);
    }
    if (li.outsideSendHours) {
      const hourText = li.sendHours?.currentLocalHour !== undefined ? `${String(li.sendHours.currentLocalHour).padStart(2, '0')}:00` : 'now';
      const nextText = li.nextWindowLocal
        ? `; next send window at ${li.nextWindowLocal.local} (${li.nextWindowLocal.timeZone})`
        : (li.nextWindowAt ? `; next send window at ${li.nextWindowAt}` : '');
      lines.push(`LinkedIn send window (09:00-19:00 local): currently outside send hours (local hour ${hourText}${nextText}).`);
    }
  }

  for (const source of AUTOPILOT_SOURCES) {
    const site = sites[source];
    if (!site?.pacing?.waiting) continue;
    const nextText = site.pacing.nextAllowedLocal?.local ?? site.pacing.nextAllowedAt;
    if (site.pacing.blocksToday) {
      lines.push(`${site.label} pacing: waiting until ${nextText} (after today, so 0 slots remain today).`);
    } else {
      lines.push(`${site.label} pacing: next send allowed at ${nextText} (later today; daily slots remain available).`);
    }
  }

  lines.push('');
  lines.push(`Would be attempted today (${wouldAttempt.length}):`);
  lines.push('These jobs would be attempted under today\'s real limits (an unread application form can still stop a job when opened).');
  if (wouldAttempt.length === 0) {
    if (limits.pausedToday) {
      lines.push('- None: applying is paused for the rest of today.');
    } else if (liCap.effectiveCap === 0 && otherCap.effectiveCap === 0) {
      lines.push('- None: daily cap is 0.');
    } else if ((liCap.remainingToday ?? 0) === 0 && (otherCap.remainingToday ?? 0) === 0 && (liCap.effectiveCap > 0 || otherCap.effectiveCap > 0)) {
      lines.push('- None: today\'s daily limits are already used up.');
    } else if (deferredByLimit.length > 0) {
      lines.push('- None: all matching jobs are waiting beyond today\'s limits (listed below).');
    } else {
      lines.push('- None: no eligible jobs matched today\'s requirements.');
    }
  } else {
    wouldAttempt.forEach((item, index) => {
      const title = sanitizeLineText(item.title, 'Untitled role');
      const company = sanitizeLineText(item.company, 'Unknown company');
      const cvLabel = sanitizeLineText(item.cvTitle || item.profileName || item.profileId || '');
      const priorityText = item.priorityCategory ? `, priority: ${sanitizeLineText(item.priorityCategory)}` : '';
      lines.push(`${index + 1}. ${title} — ${company} (${item.source}, ${item.overlapPercent}% match, CV: ${cvLabel}${priorityText}) [${item.jobId}]`);
      lines.push(`   Reason: ${sanitizeLineText(item.reason)}`);
    });
  }

  if (deferredByLimit.length > 0) {
    lines.push('');
    lines.push(`Waiting beyond today's limit (${deferredByLimit.length}):`);
    deferredByLimit.forEach((item, index) => {
      const title = sanitizeLineText(item.title, 'Untitled role');
      const company = sanitizeLineText(item.company, 'Unknown company');
      lines.push(`${index + 1}. ${title} — ${company} (${item.source}, ${item.overlapPercent}% match) [${item.jobId}]`);
      lines.push(`   Reason: ${sanitizeLineText(item.deferReason)}`);
    });
  }

  if (heldForReview.length > 0) {
    lines.push('');
    lines.push(`Held for review (${heldForReview.length}):`);
    heldForReview.forEach((item, index) => {
      const title = sanitizeLineText(item.title, 'Untitled role');
      const company = sanitizeLineText(item.company, 'Unknown company');
      const scoreText = typeof item.overlapPercent === 'number' ? `${item.overlapPercent}% match` : 'score n/a';
      const sourceText = item.source ?? 'unknown';
      lines.push(`${index + 1}. ${title} — ${company} (${sourceText}, ${scoreText}) [${item.jobId}]`);
      const reasons = Array.isArray(item.reasons) ? item.reasons : [];
      for (const reason of reasons) {
        lines.push(`   Reason: ${sanitizeLineText(reason)}`);
      }
      if (Array.isArray(item.questions) && item.questions.length > 0) {
        lines.push(`   Questions needing answers: ${item.questions.map((q) => sanitizeLineText(q)).join('; ')}`);
      }
    });
  }

  if (skippedJobsCount > 0) {
    lines.push('');
    lines.push(`Skipped jobs (${skippedJobsCount}):`);
    for (const item of skippedJobs) {
      const title = sanitizeLineText(item.title, 'Untitled role');
      const company = sanitizeLineText(item.company, 'Unknown company');
      const detail = sanitizeLineText(item.detail, 'Marked skipped.');
      lines.push(`- [skipped] ${title} — ${company} (${item.source ?? 'unknown'}) [${item.jobId}]: ${detail}`);
    }
    if (skippedJobsCount > skippedJobs.length) {
      lines.push(`...and ${skippedJobsCount - skippedJobs.length} more skipped jobs.`);
    }
  }

  const filterEntries = Object.entries(preview?.skipped ?? {}).filter(([key, countVal]) => key !== 'needs-review' && countVal > 0);
  if (filterEntries.length > 0) {
    const totalFiltered = filterEntries.reduce((sum, [, countVal]) => sum + countVal, 0);
    lines.push('');
    lines.push(`Not picked by filters (${totalFiltered}): ${filterEntries.map(([key, countVal]) => `${key}: ${countVal}`).join(', ')}.`);
  }

  lines.push('');
  lines.push('Read-only preview: nothing was changed, queued, opened, or sent.');
  lines.push(UNTRUSTED_NOTE);
  return lines.join('\n');
}

export function previewAutopilot(home, { max = null, profileIds = [], now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const { result: pickerResult, context } = runShortlistPicker(home, { max, profileIds, now, timeZone, dryRun: true });
  const {
    config,
    apply,
    priorities,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    readyReserved,
    blockedItems,
    selectedFormState,
    rejections,
  } = context;

  const applyLock = readApplyLock(home, now);
  const discoverLock = discoverLockLive(home, Date.parse(now));
  const browserApplies = Array.isArray(pendingDoc?.browserApplies) ? pendingDoc.browserApplies : [];
  const browserApply = browserApplies.find((item) => item && typeof item.jobId === 'string') ?? null;
  const records = submittedRecords(appsDoc?.applications, pendingDoc?.pending);
  const limitsDoc = normalizeLimits(pendingDoc?.limits);

  const cap = capToday(config, records, now, timeZone);
  const sitePauses = activeSitePauses(limitsDoc, now, timeZone);
  const localToday = localDateOf(now, timeZone);
  const utcToday = utcDateOf(now);
  const pausedToday = limitsDoc.pausedLocalDate === localToday;

  const liCeil = linkedinCeiling(limitsDoc, now);
  const liUsed = countLinkedinUtcDay(records, now);
  const liRemaining = Math.max(0, liCeil.ceiling - liUsed);
  const liPausedToday = limitsDoc.linkedin.pausedUtcDate === utcToday;
  const liAccess = checkLinkedInAccessGate(limitsDoc, { now, timeZone, kind: 'apply-fill', minPages: 1 });
  const liHour = localHourOf(now, timeZone);
  const outsideSendHours = liHour < LINKEDIN_START_HOUR || liHour >= LINKEDIN_END_HOUR;
  const liNextWindow = (outsideSendHours || liAccess.rest.active || liPausedToday || liRemaining === 0)
    ? nextAllowanceAt({ config, limits: limitsDoc, records, source: 'linkedin', now, timeZone, applyLock, discoverLock, browserApply })
    : null;

  const applySources = listApplySources(config);
  const sites = {};
  for (const source of AUTOPILOT_SOURCES) {
    const info = applySources.find((item) => item.source === source) ?? { source, label: SOURCES[source].label, on: false, enabledAt: null };
    const pace = paceCheck(limitsDoc, source, now);
    const blocksToday = !pace.ok && pace.nextAllowedAt
      ? (source === 'linkedin'
        ? utcDateOf(pace.nextAllowedAt) > utcToday
        : localDateOf(pace.nextAllowedAt, timeZone) > localToday)
      : false;
    const sitePause = source === 'linkedin' ? null : (sitePauses[source] ?? null);
    let unavailableReason = null;
    if (!info.on) {
      unavailableReason = `Applying on ${info.label} is off.`;
    } else if (source === 'linkedin') {
      if (apply.linkedinOff) {
        unavailableReason = `LinkedIn applying was switched off after a ${apply.linkedinOff.reason} notice.`;
      } else if (!apply.linkedinApplyRiskAcceptedAt) {
        unavailableReason = 'LinkedIn applying risk warning has not been accepted.';
      } else if (!config.browser?.signedInAt) {
        unavailableReason = "cv-apply's own LinkedIn window is not signed in.";
      }
    }
    sites[source] = {
      source,
      label: info.label,
      switchOn: info.on,
      available: unavailableReason === null,
      unavailableReason,
      pausedToday: source === 'linkedin' ? liPausedToday : Boolean(sitePause),
      sitePause,
      pacing: {
        waiting: !pace.ok,
        nextAllowedAt: pace.nextAllowedAt,
        nextAllowedLocal: pace.nextAllowedAt ? formatLocalTime(pace.nextAllowedAt, timeZone) : null,
        blocksToday,
      },
    };
  }

  const limits = {
    cap: {
      ...cap,
      localDate: localToday,
    },
    pausedToday,
    sitePauses,
    applyLock,
    discoverLock,
    browserApply,
    linkedin: {
      ceiling: liCeil.ceiling,
      stage: liCeil.stage,
      halved: liCeil.halved,
      halvedUntil: liCeil.halvedUntil,
      usedToday: liUsed,
      remainingToday: liRemaining,
      utcDate: utcToday,
      pausedToday: liPausedToday,
      off: apply.linkedinOff ?? null,
      signedIn: Boolean(config.browser?.signedInAt),
      riskAccepted: Boolean(apply.linkedinApplyRiskAcceptedAt),
      rest: liAccess.rest,
      pageLoads: liAccess.pageLoads,
      outsideSendHours,
      sendHours: {
        startHour: LINKEDIN_START_HOUR,
        endHour: LINKEDIN_END_HOUR,
        currentLocalHour: liHour,
      },
      nextWindowAt: liNextWindow?.nextRestart?.at ?? null,
      nextWindowLocal: liNextWindow?.nextRestart ?? null,
    },
    sites,
  };

  const profilesList = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const profilesById = new Map(profilesList.filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const jobsMap = jobsOf(jobsDoc);

  const readyReservedEntries = readyReserved.map(({ job, routeSource, evaluation }) => {
    const cv = evaluation?.cvDecision ?? null;
    const profile = evaluation?.profile ?? profilesById.get(job.selectedProfileId) ?? null;
    const overlapPercent = typeof cv?.overlapPercent === 'number' ? cv.overlapPercent : 0;
    const matchedSkills = Array.isArray(cv?.matchedSkills) ? cv.matchedSkills : [];
    const choiceReason = cv?.choiceReason ?? null;
    const fb = evaluateJobFeedback(home, job, { rejections, description: readDescriptionText(home, job) });
    const formState = evaluation?.form?.known === true && evaluation?.form?.progress !== 'partial' ? 'complete' : 'unread';
    const priorityCategory = priorities
      ? (matchPriorityCategory(priorities, job, { site: routeSource })?.category?.id ?? null)
      : null;
    return {
      jobId: job.id,
      title: job.title ?? null,
      company: job.company ?? null,
      source: routeSource,
      route: evaluation?.route ? publicRoute(evaluation.route) : null,
      profileId: profile?.id ?? job.selectedProfileId ?? null,
      profileName: profile?.name ?? null,
      cvTitle: profile?.cvTitle ?? null,
      overlapPercent,
      matchedSkills,
      fitSummary: cv?.fitSummary ?? null,
      choiceReason,
      learnedPenalty: fb.learnedPenalty ?? 0,
      learnedNote: fb.learnedNote ?? null,
      priorityCategory,
      queueState: 'already-shortlisted',
      formState,
      reason: buildAttemptReason({
        overlapPercent,
        matchedSkills,
        choiceReason,
        learnedNote: fb.learnedNote ?? null,
        queueState: 'already-shortlisted',
        formState,
      }),
      _job: job,
    };
  });
  readyReservedEntries.sort((a, b) => (
    b.overlapPercent - a.overlapPercent
    || timeOf(b._job.lastSeenAt) - timeOf(a._job.lastSeenAt)
    || a.jobId.localeCompare(b.jobId)
  ));

  const selectedEntries = pickerResult.selected.map((item) => {
    const job = findCanonicalJob(jobsMap, item.jobId);
    const profile = profilesById.get(item.profileId) ?? null;
    const formState = selectedFormState.get(item.jobId) ?? 'unread';
    const priorityCategory = item.priorityCategory
      ?? (priorities && job ? (matchPriorityCategory(priorities, job, { site: item.source })?.category?.id ?? null) : null);
    return {
      jobId: item.jobId,
      title: item.title ?? null,
      company: item.company ?? null,
      source: item.source,
      route: item.route ?? null,
      profileId: item.profileId ?? null,
      profileName: profile?.name ?? null,
      cvTitle: profile?.cvTitle ?? null,
      overlapPercent: item.overlapPercent ?? 0,
      matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills : [],
      fitSummary: item.fitSummary ?? null,
      choiceReason: item.choiceReason ?? null,
      learnedPenalty: item.learnedPenalty ?? 0,
      learnedNote: item.learnedNote ?? null,
      priorityCategory,
      queueState: 'would-shortlist',
      formState,
      reason: buildAttemptReason({
        overlapPercent: item.overlapPercent ?? 0,
        matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills : [],
        choiceReason: item.choiceReason ?? null,
        learnedNote: item.learnedNote ?? null,
        queueState: 'would-shortlist',
        formState,
      }),
      _job: job,
    };
  });

  const combinedPool = [...readyReservedEntries, ...selectedEntries];
  const stripInternal = ({ _job, ...rest }) => rest;
  const deferredByLimit = [];
  let limitQueue = combinedPool;

  if (priorities && Array.isArray(priorities.categories) && priorities.categories.length > 0) {
    const usedCounts = countPriorityUsedToday({
      priorities,
      applicationsDoc: appsDoc,
      pendingDoc,
      jobsDoc,
      now,
      timeZone,
    });
    const alloc = allocateByPriority(combinedPool, {
      priorities,
      usedCounts,
      getJob: (entry) => entry._job,
      getSite: (entry) => entry.source,
    });
    limitQueue = [];
    for (const item of alloc.allocations) {
      const entry = item.item;
      if (item.category) entry.priorityCategory = item.category.id;
      if (item.allocated) {
        limitQueue.push(entry);
      } else {
        deferredByLimit.push({
          ...stripInternal(entry),
          deferReason: item.reason,
        });
      }
    }
  }

  let linkedinCapRemaining = pausedToday ? 0 : cap.linkedin.remainingToday;
  let otherSitesCapRemaining = pausedToday ? 0 : cap.otherSites.remainingToday;
  const linkedinAllowedNow = sites.linkedin.available
    && !liPausedToday
    && !liAccess.rest.active
    && liAccess.pageLoads.remaining > 0
    && !sites.linkedin.pacing.blocksToday;
  let linkedinRemaining = linkedinAllowedNow ? liRemaining : 0;
  let linkedinPagesRemaining = liAccess.pageLoads.remaining;
  let linkedinPlannedCount = 0;
  let otherSitesPlannedCount = 0;
  const attemptedCompanies = new Set();
  const wouldAttempt = [];

  for (const entry of limitQueue) {
    const cleanEntry = stripInternal(entry);
    const siteState = sites[entry.source];
    let deferReason = null;

    if (!siteState) {
      deferReason = `Applying on ${entry.source} is not supported for unattended sends.`;
    } else if (!siteState.switchOn) {
      deferReason = `Applying on ${siteState.label} is off.`;
    } else if (entry.source === 'linkedin' && apply.linkedinOff) {
      deferReason = `LinkedIn applying is off after a ${apply.linkedinOff.reason} notice.`;
    } else if (entry.source === 'linkedin' && !apply.linkedinApplyRiskAcceptedAt) {
      deferReason = 'LinkedIn applying risk warning has not been accepted.';
    } else if (entry.source === 'linkedin' && !config.browser?.signedInAt) {
      deferReason = "cv-apply's own LinkedIn window is not signed in.";
    } else if (entry.source === 'linkedin' && liPausedToday) {
      deferReason = 'LinkedIn applying is paused for the rest of this UTC day.';
    } else if (entry.source === 'linkedin' && liAccess.rest.active) {
      deferReason = `LinkedIn is resting until ${liAccess.rest.untilLocal?.local ?? liAccess.rest.until}.`;
    } else if (entry.source !== 'linkedin' && siteState.sitePause) {
      deferReason = `${siteState.label} applying is stopped for the rest of today after a ${siteBlockLabel(siteState.sitePause.kind)} (other sites are unaffected).`;
    } else if (siteState.pacing.blocksToday) {
      deferReason = `Pacing for ${siteState.label} waits until ${siteState.pacing.nextAllowedLocal?.local ?? siteState.pacing.nextAllowedAt} (after today).`;
    } else if (pausedToday) {
      deferReason = 'Applying is paused for the rest of today after repeated submit stops.';
    } else if (entry.source === 'linkedin') {
      const neededPages = entry.formState === 'complete' ? 1 : 2;
      const halvedText = liCeil.halved ? ', halved after a limit notice' : '';
      if (cap.linkedin.effectiveCap === 0) {
        deferReason = "LinkedIn's daily cap is 0, so nothing would be sent on LinkedIn today.";
      } else if (linkedinCapRemaining <= 0) {
        deferReason = cap.linkedin.usedToday >= cap.linkedin.effectiveCap
          ? `Today's LinkedIn daily cap of ${cap.linkedin.effectiveCap} is already reached (${cap.linkedin.usedToday} LinkedIn sent or pending today).`
          : `Today's LinkedIn daily cap of ${cap.linkedin.effectiveCap} would be reached (${cap.linkedin.usedToday} already sent today + ${linkedinPlannedCount} earlier in today's list).`;
      } else if (linkedinRemaining <= 0) {
        deferReason = liUsed >= liCeil.ceiling
          ? `Today's LinkedIn daily limit of ${liCeil.ceiling}/day${halvedText} is already reached (${liUsed} sent today).`
          : `Today's LinkedIn daily limit of ${liCeil.ceiling}/day${halvedText} would be reached (${liUsed} already sent today + ${linkedinPlannedCount} earlier in today's list).`;
      } else if (linkedinPagesRemaining < neededPages) {
        deferReason = `Today's cautious LinkedIn page-load budget (${liAccess.pageLoads.limit}/UTC day, ${linkedinPagesRemaining} left) does not have ${neededPages} page loads remaining.`;
      }
    } else if (cap.otherSites.effectiveCap === 0) {
      deferReason = 'The daily cap is 0 for other job sites, so nothing would be sent there today.';
    } else if (otherSitesCapRemaining <= 0) {
      deferReason = cap.otherSites.usedToday >= cap.otherSites.effectiveCap
        ? `Today's daily cap of ${cap.otherSites.effectiveCap} for other job sites is already reached (${cap.otherSites.usedToday} sent or pending outside LinkedIn today).`
        : `Today's daily cap of ${cap.otherSites.effectiveCap} for other job sites would be reached (${cap.otherSites.usedToday} already sent today + ${otherSitesPlannedCount} earlier in today's list).`;
    }

    const key = companyKey(entry.company);
    if (!deferReason && key && attemptedCompanies.has(key)) {
      deferReason = `Another job from ${entry.company ?? key} is already earlier in today's list (at most one per company).`;
    }

    if (deferReason) {
      deferredByLimit.push({ ...cleanEntry, deferReason });
      continue;
    }

    wouldAttempt.push(cleanEntry);
    if (entry.source === 'linkedin') {
      const neededPages = entry.formState === 'complete' ? 1 : 2;
      linkedinCapRemaining -= 1;
      linkedinRemaining -= 1;
      linkedinPlannedCount += 1;
      linkedinPagesRemaining -= neededPages;
    } else {
      otherSitesCapRemaining -= 1;
      otherSitesPlannedCount += 1;
    }
    if (key) attemptedCompanies.add(key);
  }

  const heldForReview = [];
  const seenHeldIds = new Set();

  for (const item of pickerResult.needsReview) {
    if (!item || typeof item.jobId !== 'string' || seenHeldIds.has(item.jobId)) continue;
    seenHeldIds.add(item.jobId);
    const job = findCanonicalJob(jobsMap, item.jobId);
    heldForReview.push({
      jobId: item.jobId,
      title: item.title ?? job?.title ?? null,
      company: item.company ?? job?.company ?? null,
      source: job?.source ?? null,
      kind: 'needs-review',
      overlapPercent: item.overlapPercent,
      matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills : [],
      reasons: Array.isArray(item.reviewReasons) ? item.reviewReasons : [],
      fitSummary: item.fitSummary ?? null,
      ...(item.choiceReason ? { choiceReason: item.choiceReason } : {}),
    });
  }

  for (const hold of Array.isArray(pendingDoc?.holds) ? pendingDoc.holds : []) {
    if (!hold || typeof hold !== 'object' || typeof hold.jobId !== 'string') continue;
    if (seenHeldIds.has(hold.jobId)) continue;
    seenHeldIds.add(hold.jobId);
    const job = findCanonicalJob(jobsMap, hold.jobId);
    const overlapPercent = typeof job?.cvDecision?.overlapPercent === 'number' ? job.cvDecision.overlapPercent : null;
    heldForReview.push({
      jobId: hold.jobId,
      title: job?.title ?? null,
      company: job?.company ?? null,
      source: job?.source ?? null,
      kind: 'stopped-hold',
      overlapPercent,
      reasons: hold.reason ? [hold.reason] : [`Stopped on hold (${hold.kind ?? 'stop'}).`],
      holdKind: hold.kind ?? null,
      heldAt: hold.at ?? null,
    });
  }

  for (const blocked of blockedItems) {
    const { job, routeSource, evaluation, reviewReasons } = blocked;
    if (!job || typeof job.id !== 'string' || seenHeldIds.has(job.id)) continue;
    seenHeldIds.add(job.id);
    const failedGates = (evaluation?.gates ?? []).filter((g) => !g.ok && g.gate !== 'limits');
    const reasons = failedGates.map((g) => g.reason).filter(Boolean);
    if (reasons.length === 0 && evaluation?.firmLimits?.hasFailure) {
      reasons.push(...evaluation.firmLimits.failures.map((item) => item.reason).filter(Boolean));
    }
    if (reasons.length === 0 && evaluation?.firmLimits?.hasUnknown) {
      reasons.push(...firmLimitUnknownReasons(evaluation.firmLimits));
    }
    if (Array.isArray(reviewReasons) && reviewReasons.length > 0) {
      reasons.push(...reviewReasons);
    }
    if (reasons.length === 0) reasons.push('Blocked by an unattended apply gate.');
    const questions = (Array.isArray(evaluation?.missing) ? evaluation.missing : [])
      .map((item) => item.label ?? item.fieldKey ?? null)
      .filter((label) => typeof label === 'string' && label !== '');
    const overlapPercent = typeof evaluation?.cvDecision?.overlapPercent === 'number'
      ? evaluation.cvDecision.overlapPercent
      : (typeof job.cvDecision?.overlapPercent === 'number' ? job.cvDecision.overlapPercent : null);
    heldForReview.push({
      jobId: job.id,
      title: job.title ?? null,
      company: job.company ?? null,
      source: routeSource ?? job.source ?? null,
      kind: 'queued-blocked',
      overlapPercent,
      reasons: [...new Set(reasons)],
      questions,
    });
  }

  const allSkippedJobs = Object.values(jobsMap)
    .filter((job) => job && typeof job === 'object' && job.status === 'skipped' && typeof job.id === 'string')
    .sort((a, b) => (
      timeOf(b.skippedAt ?? b.rejection?.at ?? b.lastSeenAt) - timeOf(a.skippedAt ?? a.rejection?.at ?? a.lastSeenAt)
      || a.id.localeCompare(b.id)
    ));
  const skippedJobs = allSkippedJobs.slice(0, MAX_EXCLUSIONS_LISTED).map((job) => {
    const reason = job.rejection?.reason ?? null;
    const note = job.rejection?.note ?? null;
    const detail = reason && note && reason !== note
      ? `${reason} — ${note}`
      : (note ?? reason ?? 'Marked skipped.');
    return {
      jobId: job.id,
      title: job.title ?? null,
      company: job.company ?? null,
      source: job.source ?? null,
      status: 'skipped',
      reason,
      note,
      skippedAt: job.skippedAt ?? job.rejection?.at ?? null,
      detail,
    };
  });

  const previewData = {
    preview: true,
    generatedAt: now,
    timeZone,
    switches: {
      autopilotOn: Boolean(apply.autopilot),
      unattendedOn: Boolean(apply.unattended),
      aiAnswersOn: Boolean(apply.unattended?.aiAnswers),
    },
    lock: applyLock,
    discoverLock,
    browserApply,
    limits,
    wouldAttempt,
    wouldAttemptCount: wouldAttempt.length,
    deferredByLimit,
    heldForReview,
    heldForReviewCount: heldForReview.length,
    skippedJobs,
    skippedJobsCount: allSkippedJobs.length,
    excluded: pickerResult.excluded,
    skipped: pickerResult.skipped,
    needsVariant: pickerResult.needsVariant,
    noDescription: pickerResult.noDescription,
    refusals: pickerResult.refusals,
    queueBefore: pickerResult.queueBefore,
    readyBefore: pickerResult.readyBefore,
    queueBreakdown: pickerResult.queueBreakdown,
    target: pickerResult.target,
    room: pickerResult.room,
    decided: pickerResult.decided,
    suggestion: pickerResult.suggestion,
    note: `Read-only preview: nothing was changed, queued, opened, or sent. Only jobs passing all unattended checks (at least ${UNATTENDED_MATCH_PERCENT}% CV match and firm limits) and today's real send limits appear in wouldAttempt; an unread application form can still stop a job when opened. ${UNTRUSTED_NOTE}`,
  };
  previewData.plainText = formatAutopilotPreview(previewData);
  return previewData;
}

function parseSince(raw, now) {
  if (raw === null || raw === undefined) return new Date(Date.parse(now) - REPORT_WINDOW_MS).toISOString();
  const ms = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(ms)) throw new UserError('--since must be an ISO timestamp such as 2026-12-01T09:00:00Z.');
  return new Date(ms).toISOString();
}

export function reportAutopilot(home, { since = null, now = new Date().toISOString(), timeZone = systemTimeZone(), readiness: givenReadiness = null, status: givenStatus = null, agentBrowserVersion = undefined } = {}) {
  const from = parseSince(since, now);
  const priorities = readPriorities(home);
  const config = readDocument(home, 'config');
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const jobsDoc = readDocument(home, 'jobs');
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const jobs = jobsOf(jobsDoc);
  const settings = applySettings(config);
  const lists = listPending(home);
  const readiness = givenReadiness ?? autopilotReadiness(home, {
    now,
    timeZone,
    status: givenStatus,
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    agentBrowserVersion,
  });
  const status = readiness.applyStatus;
  const ready = readiness.readyReport;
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

  const { feedbackDoc, rejections } = loadEffectiveFeedback(home, { jobsDoc, appsDoc, pendingDoc });
  const rejectedContractLookup = createRejectedContractLookup(home, { rejections, jobsDoc });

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
  const profileList = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  const blockedCompanies = new Set(
    (Array.isArray(config.companyBlocklist) ? config.companyBlocklist : []).map((name) => companyKey(name)).filter(Boolean),
  );
  const review = Object.values(jobs)
    .filter(isNewJob)
    .map((job) => {
      const description = readDescriptionText(home, job);
      const route = unattendedApplyRoute(job, config, { isRouteRejected });
      if (route === null || description === null) return null;
      const site = route.source ?? job.source ?? null;
      const resolved = resolveCvDecision(home, profilesDoc, job, { now });
      const decision = resolved.decision;
      if (!decision || (decision.action !== 'use' && decision.action !== 'hold')) return null;
      const jobCompanyKey = companyKey(job.company);
      if (jobCompanyKey && blockedCompanies.has(jobCompanyKey)) return null;
      const profile = decision.profileId
        ? profileList.find((item) => item && item.id === decision.profileId && item.cvId === decision.cvId)
        : (job.userPick?.profileId
            ? profileList.find((item) => item && item.id === job.userPick.profileId && item.cvId === decision.cvId)
            : null) ?? profileList.find((item) => item && item.cvId === decision.cvId);
      const firmLimits = profile
        ? evaluateFirmLimits({ job, profile, description, priorities, applicantLocation: applicantOf(config)?.location ?? null, now, timeZone, site })
        : null;
      const pickGate = profile && job.userPick && decision.action === 'use'
        ? evaluateUnattendedCvAndRuleGates({
            home,
            config,
            jobsDoc,
            appsDoc,
            pendingDoc,
            job,
            profile,
            cvDecision: decision,
            firmLimits,
            description,
            now,
            timeZone,
          })
        : null;
      if (decision.action === 'hold' || decision.needsReview === true || decision.unverifiedExternalCandidate === true || (Array.isArray(decision.missingMustHaves) && decision.missingMustHaves.length > 0)) {
        if (decidedRuleIssue(job, decision, profileList, { description, priorities, site })) return null;
        if (pickGate?.userPick && pickGate.cvAutoIssue === null && pickGate.unknownRulesIssue === null) {
          const roleRepostReasons = reviewAutomaticCandidate(home, job, { description, rejectedContractLookup });
          return roleRepostReasons.length > 0 ? reviewSummary(job, decision, roleRepostReasons) : null;
        }
        return reviewSummary(job, decision);
      }
      if ((decision.overlapPercent ?? 0) >= UNATTENDED_MATCH_PERCENT || (pickGate?.userPick && pickGate.cvAutoIssue === null)) {
        if (firmLimits) {
          if (firmLimits.hasFailure) return null;
          if (firmLimits.hasUnknown && !(pickGate?.userPick && pickGate.unknownRulesIssue === null)) {
            const extraReasons = firmLimitUnknownReasons(firmLimits);
            return reviewSummary(job, decision, extraReasons);
          }
          const roleRepostReasons = reviewAutomaticCandidate(home, job, { description, rejectedContractLookup });
          if (roleRepostReasons.length > 0) {
            return reviewSummary(job, decision, roleRepostReasons);
          }
        }
      }
      return null;
    })
    .filter(Boolean)
    .sort((a, b) => (b.overlapPercent ?? -1) - (a.overlapPercent ?? -1) || a.jobId.localeCompare(b.jobId))
    .slice(0, MAX_BLOCKED_LISTED);

  const queued = Object.values(jobs).filter((job) => job && typeof job === 'object' && job.status === 'potential');
  const heldKeySet = buildHeldKeySet(pendingDoc);
  const readyReserved = [];
  const blockedItems = [];
  const queueBreakdown = classifyQueuedJobs(home, queued, {
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    priorities,
    heldKeySet,
    isRouteRejected,
    rejectedContractLookup,
    now,
    timeZone,
  }, { readyItems: readyReserved, blockedItems });
  const blockedIds = new Set(blocked.map((item) => item.jobId));
  for (const item of blockedItems) {
    if (blocked.length >= MAX_BLOCKED_LISTED) break;
    const queuedJob = item?.job;
    if (!queuedJob || typeof queuedJob.id !== 'string') continue;
    if (heldIds.has(queuedJob.id) || blockedIds.has(queuedJob.id)) continue;
    if (!Array.isArray(item.reviewReasons) || item.reviewReasons.length === 0) continue;
    blockedIds.add(queuedJob.id);
    blocked.push({
      jobId: queuedJob.id,
      title: queuedJob.title ?? null,
      company: queuedJob.company ?? null,
      blockers: item.reviewReasons.map((reason) => ({ gate: 'role-review', ok: false, reason })),
      questions: [],
    });
  }

  const allRuns = readShortlistRuns(home);
  const lastShortlist = allRuns[0] ?? null;
  const runsSince = allRuns.filter((run) => {
    const ms = typeof run.at === 'string' ? Date.parse(run.at) : Number.NaN;
    return !Number.isNaN(ms) && ms >= fromMs;
  }).slice(0, 10);
  const shortlistRuns = runsSince.length > 0 ? runsSince : (lastShortlist ? [lastShortlist] : []);

  const feedbackSuggestion = computeTopSuggestion({
    rejections,
    config,
    profilesDoc,
    dismissedSuggestions: feedbackDoc.dismissedSuggestions,
  });

  return {
    generatedAt: now,
    autopilot: { on: status.autopilot.on, enabledAt: status.autopilot.enabledAt },
    since: from,
    dashboardUrl: DASHBOARD_URL,
    setupComplete: readiness.setupComplete,
    ready: readiness.ready,
    canSendNow: readiness.canSendNow,
    setupBlockers: readiness.setupBlockers,
    reasons: readiness.reasons,
    today: {
      sent: status.cap.usedToday,
      capRawRemaining: readiness.cap.rawRemaining,
      capRemaining: readiness.cap.effectiveRemaining,
      linkedinCap: status.cap.linkedin ?? null,
      otherSitesCap: status.cap.otherSites ?? null,
      linkedinRawCeiling: status.linkedin.ceiling,
      linkedinRawRemaining: status.linkedin.remaining,
      linkedinRemaining: readiness.routes.linkedin.effectiveRemaining,
      pausedToday: status.pausedToday,
      linkedinPausedToday: readiness.linkedinPausedToday,
      effectivePaused: readiness.effectivePaused,
      sitePauses: readiness.sitePauses ?? status.sitePauses ?? {},
      linkedinOff: settings.linkedinOff,
      lock: status.lock,
      discoverLock: readiness.discoverLock,
      browserApply: readiness.browserApply,
    },
    sent,
    needsYou: { held, pending, blocked, review, unsynced: ready.unsynced },
    queue: {
      shortlisted: ready.shortlisted,
      ready: readiness.queue.ready,
      eligible: readiness.queue.eligible,
      manual: queueBreakdown.manual,
      held: queueBreakdown.held,
      blocked: queueBreakdown.blocked,
      unattendedEnabled: readiness.queue.unattendedEnabled,
      canSendNow: readiness.canSendNow,
      bySource: readiness.queue.bySource,
    },
    lastShortlist,
    shortlistRuns,
    feedback: {
      activeRejections: rejections.length,
      suggestion: feedbackSuggestion,
    },
    routes: readiness.routes,
    nextRestart: readiness.nextRestart,
    schedule: scheduleSummary(home, { now, timeZone }),
    note: `Nothing was opened, filled, saved or sent. ${UNTRUSTED_NOTE}`,
  };
}
