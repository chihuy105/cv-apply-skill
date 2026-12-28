#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FILES, UserError, assertNoApplyLock, discardItviecProfile, initHome, normalizeRunId, readApplyLock, readDocument, readOptionalDocument, resolveHome, siteBrowserProfile, updateDocument } from './lib/store.mjs';
import { TOPDEV_CLOSED_MESSAGE, findCanonicalJob, isRetiredSource } from './lib/sources.mjs';
import {
  BROWSER_PATHS,
  addBoard,
  addBoardPreset,
  addToBlocklist,
  applicantOf,
  buildStatus,
  disableApply,
  disableAutopilot,
  disableInboxRemoteSend,
  disableItviecUnattended,
  disableLinkedinOwnEmail,
  disableSource,
  disableUnattended,
  disableUnattendedAiAnswers,
  enableApply,
  enableAutopilot,
  enableInboxRemoteSend,
  enableItviecUnattended,
  enableLinkedinOwnEmail,
  enableSource,
  enableUnattended,
  enableUnattendedAiAnswers,
  listBoardPresetsStatus,
  listBoards,
  listSources,
  markSignedIn,
  parseAgentBrowserVersion,
  recordConnector,
  removeFromBlocklist,
  removeBoard,
  capStatus,
  clearStartDateSetting,
  removeBoardPreset,
  removeProfile,
  setApplicant,
  setDailyCap,
  setInboxUploadConsent,
  setLinkedinDetail,
  setStartDateSetting,
  startDateSettings,
  upsertProfile,
  useAutoPdf,
  useOwnPdf,
} from './lib/settings.mjs';
import {
  inboxStatus,
  ingestInboxList,
  planInboxPush,
  recordInboxClaim,
  recordInboxPush,
  recordInboxReport,
  recordInboxToolsMissing,
  standingInboxApprovalFor,
  verifyInboxApproval,
} from './lib/inbox.mjs';
import { classifyLinkedInPage, hasSessionCookie, readLinkedInAccess, resumeLinkedInRest, updateLinkedInAccess } from './lib/linkedin-guard.mjs';
import { clearRequestedDetailJobs, listRequestedDetailJobs, requestDetailJobs } from './lib/linkedin-detail.mjs';
import { BrowserError, createAgentBrowser, discover, readSingleLinkedInDetail, withRunLock } from './lib/discover.mjs';
import { VN_SOURCE_TERMS, applyFallback, planFallback } from './lib/vn-boards.mjs';
import { assertAttendedReaderPreflight, readItviecAttended } from './lib/itviec-reader.mjs';
import { applyItviecAttended, assertAttendedApplyPreflight, checkPendingItviecAttended } from './lib/itviec-apply.mjs';
import {
  abortItviecUnattended,
  approveItviecUnattended,
  readItviecUnattendedReview,
  startItviecUnattended,
} from './lib/itviec-unattended.mjs';
import { checkChromeSession, chromeScript, ingestChromeDetails, ingestChromeRun, planChromeDetails, planChromeRun, validateReadEntry } from './lib/chrome.mjs';
import { addManualJobFromInput } from './lib/manual.mjs';
import { forgetDescription, showJob } from './lib/descriptions.mjs';
import { parseSearchUrl } from './lib/search-url.mjs';
import {
  MAX_PRIORITIES_BYTES,
  MAX_PRIORITIES_SYNC_BYTES,
  PRIORITIES_FILE,
  checkPriorities,
  installPriorities,
  syncPrioritiesFromDashboard,
} from './lib/priorities.mjs';
import {
  bindApplicationsAccount,
  checkApplicationsAccount,
  listApplications,
  listJobs,
  markApplicationSynced,
  reconcileApplications,
  recordApplication,
  selectJobs,
  setJobWorkType,
  switchApplicationsAccount,
  syncApplication,
  unselectJobs,
  updateApplication,
} from './lib/applications.mjs';
import { abortBrowserApply, startBrowserApply } from './lib/browser-apply.mjs';
import { abortApply, completeSubmit, forgetSubmission, listPending, prepareApply, readyApply, releaseHold, removePending } from './lib/apply.mjs';
import { prepareHandoff } from './lib/handoff.mjs';
import { closeApplyWindow, fillApply, questionsApply, readReviewContent, resultApply, reviewApply, sendApply } from './lib/apply-run.mjs';
import { createFormBrowser } from './lib/form-browser.mjs';
import { createLinkedInBrowser } from './lib/linkedin-browser.mjs';
import { decideCvForJob, matchCvTags } from './lib/cv-match.mjs';
import { readJobTags } from './lib/job-tags.mjs';
import { approveJobGaps, removeJobGapApproval, showJobGapApproval } from './lib/gap-approval.mjs';
import { previewUserPick, recordUserPick, removeUserPick, showUserPick } from './lib/user-pick.mjs';
import { answerQuestion, forgetQuestion, forgetStandardAnswer, listQuestions, listStandardAnswers, searchOptions, setStandardAnswer } from './lib/questions.mjs';
import { DEFAULT_MAX_WRITES, recordSync, syncAnswers, unbindSync } from './lib/answer-sync.mjs';
import { generatePdf, readGeneratedPdf } from './lib/pdf.mjs';
import { openSignInLink, parseSignInLink } from './lib/sign-in-link.mjs';
import { MAX_NOTIFY_STDIN_BYTES, parseNotifyInput, sendNotification } from './lib/notify.mjs';
import { safeCliError } from './lib/safe-report.mjs';
import { addLocalCv, listLocalCvs, readLocalCv, removeLocalCv, showLocalCv } from './lib/local-cv.mjs';
import { planCvDeletion, recordDeletedCvs } from './lib/cv-delete.mjs';
import { checkCvForSampleContent } from './lib/sample-content.mjs';
import {
  assertNotJobCopy,
  disableJobCopy,
  enableJobCopy,
  jobCopyStatus,
} from './lib/job-copy.mjs';
import {
  checkJobCopy,
  listJobCopies,
  planJobCopy,
  recordJobCopy,
  recordJobCopySetting,
  redoJobCopy,
  setJobCopySource,
  skipJobCopy,
  syncJobCopySetting,
  undoJobCopy,
} from './lib/job-copy-flow.mjs';
import { systemTimeZone } from './lib/apply-limits.mjs';
import { autopilotReadiness, checkReachable, normalizeRequestedSites, preflightAutopilot, previewAutopilot, reportAutopilot, shortlistAutopilot } from './lib/autopilot.mjs';
import { applySuggestion, clearFeedback, dismissSuggestion, listFeedback, rejectJob, undoFeedback } from './lib/rejection-learning.mjs';
import { probeEnvironment } from './lib/environment.mjs';
import { runPractice } from './lib/practice.mjs';
import { scheduleOff, scheduleOn, scheduleStatus, scheduleSummary, scheduleWait } from './lib/schedule.mjs';
import { CLI_OPTIONS, assertScheduledFill, assertScheduledSend, checkScheduledCommand, decideToolUse } from './lib/schedule-guard.mjs';
import { runSchedule } from './lib/schedule-run.mjs';
import { runScheduleCheck } from './lib/schedule-check.mjs';

const MAX_HOOK_INPUT_BYTES = 2 * 1024 * 1024;

const USAGE = `Usage: cv-apply <command>
  init
  status [--browser chrome|agent-browser]
  practice [--headless]
  connector record --cv-count <n>
  connector open              (the CVBuilderKit sign-in link on stdin; opens it in the default browser)
  notify                      ({"message", "title"?, "company"?, "jobTitle"?} as JSON on stdin; shows a desktop notification with sound on macOS/Windows, no-op elsewhere, never stops a run)
  browser mark-signed-in
  guard --url <url> [--title <title>] [--cookies-stdin]
  linkedin status             (read-only: saved LinkedIn rest time, discovery gap, and daily LinkedIn page-load count)
  linkedin resume --network-changed | --opened-linkedin  (clears an active LinkedIn rest time after the user switched network for a network drop, or opened LinkedIn normally themselves after LinkedIn asked to stop)
  chrome script
  chrome check                (one Claude in Chrome read result on stdin)
  discover [--profile <id>]... [--pages <1-5>] [--headed] [--source <key>]... [--job <jobId>]...
  discover plan [--profile <id>]... [--pages <1-5>]
  discover ingest [--profile <id>]... [--pages <1-5>]   (Claude in Chrome reads as JSON on stdin)
  discover detail plan --run <id> [--job <jobId>]...     (Claude in Chrome: the LinkedIn job pages to read after discover ingest)
  discover detail ingest --run <id> [--job <jobId>]...   (Claude in Chrome job page reads as JSON on stdin)
  discover fallback           (the skill's reading of a saved page as JSON on stdin)
  job add                     (one job as JSON on stdin)
  job list [--status <s...>] [--company <q>] [--limit <n>] [--ranked]
  job select <jobId>... --profile <id> [--allow-gap-approval]
  job approve <jobId> --profile <id> [--accept-skill <skill>]... [--accept-rule <ruleKey>]... --confirmed
  job approve show <jobId>
  job approve remove <jobId>
  job pick <jobId> [--profile <id>] [--confirm-holds <holdsSha256>]
  job pick show <jobId>
  job pick remove <jobId>
  job unselect <jobId>...
  job work-type <jobId> <onsite|hybrid|remote> --confirmed [--override-page]  (confirm one job's work type by hand after checking its page)
  job reject <jobId> [--reason <reason>] [--note <text>]  (marks a job skipped and learns optional feedback; never hides future jobs)
  job feedback [list | undo <id> | clear | apply-suggestion <id> [--profile <id>] [--confirmed] | dismiss-suggestion <id>]
  job show <jobId>            (the job and its saved description)
  job tags <jobId>            (the job's ranked core tags from its title and saved description)
  job forget <jobId>          (deletes the job's saved description)
  apply account [--bind | --switch --confirmed]  (compares, binds or switches the CVBuilderKit account using fresh list_cvs JSON on stdin)
  apply reconcile --confirmed (claims listed unowned unsynced jobIds for the confirmed account on stdin)
  apply sync <jobId>          (fresh list_cvs account on stdin; prints CVBuilderKit payload only when binding and owner match)
  apply record                (one application as JSON on stdin)
  apply mark-synced <jobId> --remote-id <uuid>  (fresh list_cvs account on stdin)
  apply update                (status or notes update as JSON on stdin)
  apply list [--status <s...>] [--unsynced]
  apply questions <jobId> [--route <id|source>]  (reads a Greenhouse, Lever or Ashby job's application form; an Ashby form in a read-only window; sends nothing)
  apply prepare <jobId> [--route <id|source>] [--allow-same-company] [--allow-gap-approval] [--unattended | --inbox-approved | --inbox-remote] [--run-id <id>]  (builds and checks the apply plan; sends nothing)
  apply handoff <jobId> [--open] [--reveal] [--allow-same-company] [--allow-firm-limits] [--route <id|source>] [--profile <id>]  (stages a private CV PDF and prepares an Apply Pack for manual submission; optional --open opens the link in your OS browser and --reveal highlights the PDF in Finder/Explorer)
  apply ready  (read-only: every shortlisted job's blockers and open questions, and applications not on CVBuilderKit yet)
  apply browser-start <jobId> [--route chrome|devtools|other] / apply browser-abort <jobId>  (marks an application you submit in another browser, reading fresh list_cvs account on stdin for browser-start; no other application starts until it is recorded or dropped)
  apply itviec <jobId> --live [--accept-risk]  (attended ITviec application in your own Chrome via a separate interactive terminal, reading fresh list_cvs account on stdin; sends only after you type send)
  apply itviec-unattended on --accept-risk | off | retry <jobId>
  apply itviec-unattended start <jobId> [--dry-run] [--run-id <id>]  (unattended ITviec print-mode session in your own Chrome; stops at external review)
  apply itviec-unattended review <jobId> [--run-id <id>]  (prints the zero-screenshot trusted review for an active unattended ITviec session)
  apply itviec-unattended approve <jobId> [--run-id <id>]  # stdin JSON: {"account": ..., "autoReview": ...} (signs one decision for external review)
  apply itviec-unattended abort <jobId> [--run-id <id>]  (aborts an active unattended ITviec session and cleans up)
  apply fill <jobId> [--approve-plan <planSha256>] [--run-id <id>]  (fills the job's Greenhouse, Lever, Ashby or LinkedIn Easy Apply form and stops for review with a private one-time approval; sends nothing; continuing a partial LinkedIn read requires --approve-plan)
  apply review <jobId> [--run-id <id>]  (reads the open form window again; sends nothing)
  apply review show <jobId> [--run-id <id>]  (prints the authorized review content for an active review; never prints sendToken)
  apply send <jobId> [--run-id <id>]  # stdin JSON: {"account": ...}[, "autoReview", "inboxClaim", "sendToken", "screenSha256"] (never pass --token in argv)
  apply result <jobId>          (reads the form window again after apply send; never clicks)
  apply abort <jobId> [--run-id <id>]
  apply pending [confirm|remove <jobId> | check <jobId> --live]
  apply forget <jobId>         (deletes that job's saved submission plan and evidence)
  apply on <greenhouse|lever|ashby|linkedin> [--accept-risk]
  apply off <greenhouse|lever|ashby|linkedin>
  apply unattended on --accept-risk   (lets cv-apply send shortlisted jobs without the user's send)
  apply unattended off
  apply unattended retry <jobId>      (lets unattended sending try a job it stopped on again)
  apply unattended ai-answers on --accept-risk  (lets unattended sending send free-text answers the AI wrote; unattended sending must be on)
  apply unattended ai-answers off
  apply linkedin-own-email on --accept-risk  (keeps LinkedIn's already-selected email when your confirmed email is not in LinkedIn's Easy Apply list)
  apply linkedin-own-email off
  apply start-date [set [<days>] | off]  (off by default; fills calendar start/availability date questions with N days after applying, moving weekends to Monday; set also accepts JSON on stdin with daysAfterApplying and optional weekendToMonday)
  autopilot preflight [--browser chrome|agent-browser] [--network] [--before-consent] [--site <greenhouse|lever|linkedin>]...  (read-only: what stops hands-off applying; prints ready, blockers, warnings and info)
  autopilot on --accept-risk  (runs the preflight, then turns on autopilot and unattended sending; only after the user read the notice and said yes)
  autopilot off               (turns off autopilot and unattended sending)
  autopilot shortlist [--max <n>] [--profile <id>]...  (autopilot only: decides CVs for new jobs and shortlists the matching ones; sends nothing)
  autopilot preview [--max <n>] [--profile <id>]... [--plain]  (read-only: shows what would be attempted today under today's real limits, what is held for review and why, and skipped jobs; changes nothing and sends nothing)
  autopilot report [--since <ISO timestamp>]  (read-only: what was sent, what waits for the user, today's cap; default last 24 hours)
  schedule on --time <HH:MM> [--any-network]  (macOS with Claude Code: starts one autopilot round every day; only after the user asked for it)
  schedule off                (removes the daily job and stops a running scheduled round)
  schedule status             (read-only: whether the daily job is set and loaded, and what the last rounds did)
  schedule check              (macOS with Claude Code: starts the same session as a daily round, which can only look, and says what works; sends nothing)
  schedule wait --until <ISO time>  (waits at most 30 minutes, for a scheduled round)
  schedule run / schedule approve  (started by the daily job, not by hand)
  applicant show
  applicant set [--confirmed]  (applicant details as JSON on stdin; saved only with --confirmed)
  question list [--job <jobId>] [--route <id|source>]
  question answer [--route <id|source>]  (one answer as JSON on stdin)
  question options <jobId> <questionId> --search <words> [--route <id|source>]  (searches one choice question's options; writes nothing)
  question forget <questionId> [--job <jobId>]
  question standard           (lists the standard screening answers and the location taken from the applicant details)
  question standard set       (one standard answer as JSON on stdin: topic, value, and country or currency where the topic takes one)
  question standard forget <topic> [<country or currency>]
  question sync [--bind] [--max-writes <n>]  (every list_application_answers page as JSON on stdin)
  question sync record        (save and delete results as JSON on stdin)
  question sync unbind
  cv match                    (CV tags and job tags as JSON on stdin)
  cv decide [jobId]           (job tags and optional candidates as JSON on stdin)
  cv job-copy on
  cv job-copy off
  cv job-copy sync [--confirm-local-on | --follow-site]  (get_job_copy_setting JSON on stdin)
  cv job-copy sync record   ({account, result} from update_job_copy_setting on stdin)
  cv job-copy plan <jobId> [--unattended] [--allow-same-company] [--in-place] [--base-version <n>]  (fresh list_cvs JSON on stdin)
  cv job-copy check <jobId>   (source CV, draft args and review JSON on stdin)
  cv job-copy record <jobId>  (create_cv_variant or update_cv_variant result as JSON on stdin)
  cv job-copy undo <jobId>    (undo_last_ai_change result as JSON on stdin)
  cv job-copy skip <jobId>
  cv job-copy redo <jobId>
  cv job-copy source <profileId> <cvId>  (fresh list_cvs JSON on stdin)
  cv job-copy list            (fresh list_cvs JSON on stdin)
  cv check                    (the get_cv result as JSON on stdin; reports CVBuilderKit example content per section)
  cv local add <path>         (copies a PDF CV on this computer into the data folder; prints its local cvId, text and suggested tags)
  cv local show <cvId>
  cv local list
  cv local remove <cvId>
  cv delete plan              (the list_cvs result, every list_job_applications page and the cvIds to remove as JSON on stdin; writes nothing)
  cv delete record            (the cvIds delete_cv deleted as JSON on stdin; deletes their generated PDFs)
  cap show                    (shows the separate daily limits for LinkedIn and other job sites, today's usage, and any site pause)
  cap set <n> [--accept-risk] (sets both the LinkedIn and other-sites daily limits to <n>, 0 to 10)
  cap set linkedin <n> [--accept-risk]  (sets only LinkedIn's daily limit, 0 to 10; LinkedIn's own ramp still applies)
  cap set other <n> [--accept-risk]     (sets only the daily limit for other job sites such as ITviec, Greenhouse, Lever and Ashby, 0 to 10)
  detail set <n>              (most LinkedIn job pages one discovery run may open, 0 to 10, default 10; a run opens at most today's remaining applies plus 3)
  detail request <jobId>...   (queues up to 4 saved LinkedIn jobs to be read first on the next search run, within the same per-run limit and daily page budget)
  detail requests             (read-only: lists queued LinkedIn job-page read requests)
  detail clear [jobId...]     (clears queued LinkedIn job-page read requests)
  detail read <jobId> [--headed]  (opens one saved unread LinkedIn job page without running a search, under the same LinkedIn limits, 09:00-19:00 window, pause, rest, network check, and browser lock)
  profile upsert              (one profile as JSON on stdin)
  profile from-url            (one LinkedIn job search URL on stdin)
  profile remove <id>
  profile list
  priorities check            (reads optional priorities.md in the data folder and prints parsed rules or disabled)
  priorities install          (reads priorities.md v1 text on stdin only, validates, keeps one backup, and writes atomically)
  priorities sync             (reads get_job_priorities JSON on stdin only, verifies account, leaves local file untouched when disabled, or installs atomically with backup and diff)
  pdf auto <profileId>
  pdf own <profileId> <path>
  pdf generate <profileId> [--job <jobId>]   (cvUpdatedAt and, when asked for, the print link url as JSON on stdin)
  blocklist add <company>...
  blocklist remove <company>...
  blocklist list
  board add <source> <board> --company <name> [--region us|eu] [--location-filter vietnam|apac-remote|all]
  board remove <source> <board>
  board list
  board presets
  board add-preset <vietnam-it|apac-remote-it>...
  board remove-preset <vietnam-it|apac-remote-it>...
  source on itviec
  source off itviec
  source read itviec --live (--search <keyword> [--pick <jobUrl>]... | --url <jobUrl>) [--accept-risk]
  source discard-profile itviec
  source list
  inbox status
  inbox upload on [--accept-upload] / inbox upload off
  inbox remote-send on [--accept-risk] / inbox remote-send off
  inbox tools-missing
  inbox push plan [jobId...] [--prepare]  (fresh list_cvs account and cvs on stdin)
  inbox push record <jobId>               ({account, result, materialHash?, unstoreableForRemote?} on stdin)
  inbox pull                              ({account, pages} or single list_inbox_jobs result on stdin)
  inbox verify <jobId>                    ({listCvs, detail} on stdin)
  inbox claim <jobId>                     ({account, claim} on stdin)
  inbox report <jobId>                    ({account, report} on stdin)`;

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Touching process.stdin makes the pipe non-blocking, so readStdin would fail with EAGAIN when input arrives late.
function stdinIsTerminal() {
  return isatty(0);
}

function readStdin() {
  return readFileSync(0, 'utf8');
}

function readBoundedStdin(maxBytes, label) {
  const chunkSize = 8192;
  const chunks = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead;
    try {
      bytesRead = readSync(0, buf, 0, chunkSize, null);
    } catch (err) {
      if (err && err.code === 'EINTR') continue;
      if (err && err.code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      throw err;
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new UserError(`${label} exceeds the maximum size of ${maxBytes} bytes.`);
    }
    chunks.push(buf.subarray(0, bytesRead));
  }
  const combined = Buffer.concat(chunks, total);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } catch {
    throw new UserError(`${label} must be valid UTF-8 text.`);
  }
}

function parseJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new UserError(`${label} is not valid JSON.`);
  }
}

function agentBrowserVersion() {
  const bin = process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser';
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return parseAgentBrowserVersion(result.stdout);
}

function hasEntries(path) {
  return existsSync(path) && readdirSync(path).length > 0;
}

function publicReadiness(readiness) {
  return {
    setupComplete: readiness.setupComplete,
    machineReady: readiness.machineReady,
    ready: readiness.ready,
    canSendNow: readiness.canSendNow,
    setupBlockers: readiness.setupBlockers,
    machineBlockers: readiness.machineBlockers,
    consentBlockers: readiness.consentBlockers,
    reasons: readiness.reasons,
    timeZone: readiness.timeZone,
    generatedAt: readiness.generatedAt,
    pausedToday: readiness.pausedToday,
    linkedinPausedToday: readiness.linkedinPausedToday,
    effectivePaused: readiness.effectivePaused,
    discoverLock: readiness.discoverLock,
    browserApply: readiness.browserApply,
    cap: readiness.cap,
    routes: readiness.routes,
    queue: readiness.queue,
    nextRestart: readiness.nextRestart,
  };
}

function readHomeState(home, browser, { now = new Date().toISOString(), timeZone = systemTimeZone(), abVersion = undefined } = {}) {
  const config = readDocument(home, 'config');
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const jobsDoc = readOptionalDocument(home, 'jobs');
  const appsDoc = readOptionalDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const applyLock = readApplyLock(home, now);
  const resolvedAbVersion = abVersion !== undefined ? abVersion : agentBrowserVersion();
  const status = buildStatus({
    home,
    config,
    profiles: profilesDoc,
    agentBrowserVersion: resolvedAbVersion,
    browserProfileExists: hasEntries(join(home, config.browser.profileDir)),
    fileExists: (relative) => existsSync(join(home, relative)),
    browser,
    pending: pendingDoc,
    applications: appsDoc,
    applyLock,
    generatedPdf: (cvId) => readGeneratedPdf(home, cvId),
    localCv: (cvId) => readLocalCv(home, cvId),
    now,
    timeZone,
  });
  const readiness = autopilotReadiness(home, {
    now,
    timeZone,
    status,
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    applyLock,
    agentBrowserVersion: resolvedAbVersion,
    browser,
  });
  return { config, profilesDoc, status, readiness, now, timeZone, abVersion: resolvedAbVersion };
}

function cliStatus(home, browser) {
  const abVersion = agentBrowserVersion();
  const environment = probeEnvironment({ agentBrowserVersion: abVersion });
  const { config, status, readiness } = readHomeState(home, browser, { abVersion });
  return { ...status, jobCopy: jobCopyStatus(config), environment, setupComplete: readiness.setupComplete, readiness: publicReadiness(readiness) };
}

async function cliPreflight(home, { browser, network, beforeConsent = false, sites = [] }) {
  if (!BROWSER_PATHS.includes(browser)) throw new UserError('--browser must be chrome or agent-browser.');
  const requestedSites = normalizeRequestedSites(sites);
  if (!existsSync(join(home, FILES.config))) {
    const initBlocker = { id: 'setup', reason: `cv-apply has no data folder at ${home} yet.`, fix: 'Run init, then finish onboarding.' };
    return {
      setupComplete: false,
      machineReady: false,
      ready: false,
      canSendNow: false,
      ...(beforeConsent ? { phase: 'before-consent', requestedSites } : {}),
      blockers: [initBlocker],
      machineBlockers: [initBlocker],
      consentBlockers: [],
      warnings: [],
      info: beforeConsent
        ? [{ id: 'reviewer-check', reason: 'Before unattended sending begins, verify this agent can run a separate read-only reviewer sub-agent to inspect filled form screenshots.' }]
        : [],
    };
  }
  let reach = null;
  if (network) {
    const access = readLinkedInAccess(home);
    if (access.rest.active) {
      reach = {
        linkedin: {
          host: 'www.linkedin.com',
          reachable: false,
          ms: 0,
          skippedBecauseRest: true,
          until: access.rest.until,
          reason: `LinkedIn is resting until ${access.rest.untilLocal.local} (${access.rest.untilLocal.timeZone}, ${access.rest.until}) after ${access.rest.kind === 'linkedin-refused' ? 'LinkedIn asked to stop' : 'the network could not reach LinkedIn'}.`,
          classification: { case: access.rest.kind, state: access.rest.state, reason: access.rest.reason },
        },
      };
    } else {
      reach = { linkedin: await checkReachable('www.linkedin.com') };
    }
  }
  const { status, profilesDoc, readiness } = readHomeState(home, browser);
  const standard = listStandardAnswers(home);
  return preflightAutopilot({
    status,
    standard,
    network: reach,
    profiles: profilesDoc,
    readiness,
    beforeConsent,
    sites: requestedSites,
  });
}

function usage() {
  return new UserError(USAGE);
}

function optionalRoute(raw) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new UserError('--route must be a job id or source name.');
  return trimmed;
}

function singleJobOption(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (raw.length > 1) throw new UserError('--job may be passed only once for this command.');
  return raw[0];
}

function readAccountStdin(label) {
  const rawText = stdinIsTerminal() ? '' : readStdin();
  if (!rawText.trim()) {
    throw new UserError(`${label} needs the fresh list_cvs account as JSON on stdin (for example {"account": {"email": "..."}}).`);
  }
  const parsed = parseJson(rawText, label);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, 'account')) {
    throw new UserError(`${label} needs JSON containing account.email from list_cvs.`);
  }
  return parsed;
}

function approveToolUse(check) {
  try {
    const input = parseJson(readBoundedStdin(MAX_HOOK_INPUT_BYTES, 'The hook input'), 'The hook input');
    const { decision, reason } = decideToolUse(input, { scriptPath: realpathSync(fileURLToPath(import.meta.url)), nodePath: process.execPath }, { check });
    if (decision) {
      const hookSpecificOutput = {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        ...(decision === 'deny' ? { permissionDecisionReason: reason } : {}),
      };
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`cv-apply could not check this tool call: ${err.message}\n`);
    return 2;
  }
}

async function run(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { ...CLI_OPTIONS, 'dry-run': { type: 'boolean' } },
  });
  const [command, sub, ...rest] = positionals;
  if (command === 'schedule' && sub === 'approve') {
    if (rest.length === 0 || (rest.length === 1 && rest[0] === 'check')) {
      return approveToolUse(rest[0] === 'check' || process.env.CV_APPLY_SCHEDULED_CHECK === '1');
    }
    throw usage();
  }
  const scheduledCheck = process.env.CV_APPLY_SCHEDULED_CHECK === '1';
  const scheduledRun = process.env.CV_APPLY_SCHEDULED_RUN === '1' || scheduledCheck;
  if (scheduledRun) checkScheduledCommand(positionals, values, { check: scheduledCheck });
  if (!command || values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values['approve-plan'] !== undefined && !(command === 'apply' && sub === 'fill' && rest.length === 1)) {
    throw new UserError('--approve-plan applies only to apply fill <jobId>.');
  }
  if (values['allow-firm-limits'] === true && !(command === 'apply' && sub === 'handoff' && rest.length === 1)) {
    throw new UserError('--allow-firm-limits applies only to apply handoff <jobId>.');
  }
  if ((values['accept-skill'] !== undefined || values['accept-rule'] !== undefined) && !(command === 'job' && sub === 'approve' && rest.length === 1 && rest[0] !== 'show' && rest[0] !== 'remove')) {
    throw new UserError('--accept-skill and --accept-rule apply only to job approve <jobId>.');
  }
  if (values['confirm-holds'] !== undefined && !(command === 'job' && sub === 'pick' && rest.length === 1 && rest[0] !== 'show' && rest[0] !== 'remove')) {
    throw new UserError('--confirm-holds applies only to job pick <jobId>.');
  }
  if (values['allow-gap-approval'] === true && !((command === 'job' && sub === 'select' && rest.length > 0) || (command === 'apply' && sub === 'prepare' && rest.length === 1))) {
    throw new UserError('--allow-gap-approval applies only to job select and apply prepare <jobId>.');
  }
  const validRunId = command === 'apply' && (
    (['prepare', 'fill', 'review', 'send', 'abort'].includes(sub) && rest.length === 1)
    || (sub === 'review' && rest[0] === 'show' && rest.length === 2)
    || (sub === 'itviec-unattended' && ['start', 'review', 'approve', 'abort'].includes(rest[0]) && rest.length === 2)
  );
  if (values['run-id'] !== undefined && !validRunId) {
    throw new UserError('--run-id applies only to apply prepare|fill|review|review show|send|abort <jobId> and apply itviec-unattended start|review|approve|abort <jobId>.');
  }
  if (values['dry-run'] !== undefined && !(command === 'apply' && sub === 'itviec-unattended' && rest[0] === 'start' && rest.length === 2)) {
    throw new UserError('--dry-run applies only to apply itviec-unattended start <jobId>.');
  }
  if (values.token !== undefined && !(command === 'apply' && sub === 'send' && rest.length === 1)) {
    throw new UserError('Do not pass --token in command arguments; apply send uses the private local approval channel (or stdin JSON).');
  }
  if ((values['confirm-local-on'] === true || values['follow-site'] === true) && !(command === 'cv' && sub === 'job-copy' && rest[0] === 'sync' && rest.length === 1)) {
    throw new UserError('--confirm-local-on and --follow-site apply only to cv job-copy sync.');
  }
  if ((values['in-place'] === true || values['base-version'] !== undefined) && !(command === 'cv' && sub === 'job-copy' && rest[0] === 'plan' && rest.length === 2)) {
    throw new UserError('--in-place and --base-version apply only to cv job-copy plan <jobId>.');
  }
  if (values.job !== undefined && !(command === 'discover' || (command === 'question' && (sub === 'list' || sub === 'forget')) || (command === 'pdf' && sub === 'generate'))) {
    throw new UserError('--job applies only to discover, discover detail plan/ingest, question list/forget, and pdf generate.');
  }
  if ((values.time !== undefined || values['any-network'] === true) && !(command === 'schedule' && sub === 'on')) {
    throw new UserError('--time and --any-network apply only to schedule on.');
  }
  if (values.until !== undefined && !(command === 'schedule' && sub === 'wait')) {
    throw new UserError('--until applies only to schedule wait.');
  }
  if (
    values.live === true
    && !(command === 'source' && sub === 'read')
    && !(command === 'apply' && sub === 'itviec' && rest.length === 1)
    && !(command === 'apply' && sub === 'pending' && rest.length === 2 && rest[0] === 'check')
  ) {
    throw new UserError('--live applies only to source read itviec, apply itviec <jobId>, and apply pending check <jobId>.');
  }
  if (values.pick !== undefined && !(command === 'source' && sub === 'read')) {
    throw new UserError('--pick applies only to source read itviec.');
  }
  if (values.plain === true && !(command === 'autopilot' && sub === 'preview' && rest.length === 0)) {
    throw new UserError('--plain applies only to autopilot preview.');
  }
  if (values['override-page'] === true && !(command === 'job' && sub === 'work-type' && rest.length === 2)) {
    throw new UserError('--override-page applies only to job work-type <jobId> <onsite|hybrid|remote>.');
  }
  const home = resolveHome();
  const formBrowserFactory = (options) => createFormBrowser({ bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', ...options });
  const linkedinBrowserFactory = (options) => createLinkedInBrowser({ bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', ...options });
  switch (command) {
    case 'init':
      print({ home, created: initHome(home) });
      return 0;
    case 'status': {
      const browser = values.browser ?? 'agent-browser';
      if (!BROWSER_PATHS.includes(browser)) throw new UserError('--browser must be chrome or agent-browser.');
      if (!existsSync(join(home, FILES.config))) {
        const environment = probeEnvironment({ agentBrowserVersion: agentBrowserVersion() });
        print({ home, initialized: false, configured: false, missing: ['init'], environment });
        return 0;
      }
      print({ initialized: true, ...cliStatus(home, browser) });
      return 0;
    }
    case 'practice': {
      if (sub !== undefined || rest.length > 0) throw usage();
      print(await runPractice(home, {
        headed: values.headless !== true,
        bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser',
        agentBrowserVersion: agentBrowserVersion(),
      }));
      return 0;
    }
    case 'connector':
      if (sub === 'open' && rest.length === 0) {
        print(await openSignInLink(parseSignInLink(readStdin())));
        return 0;
      }
      if (sub !== 'record' || rest.length > 0) throw usage();
      print(updateDocument(home, 'config', (config) => recordConnector(config, values['cv-count'])));
      return 0;
    case 'notify': {
      if (sub !== undefined || rest.length > 0 || Object.keys(values).length > 0) {
        throw new UserError('notify takes no flags or arguments; pass {"message": "..."} as JSON on stdin.');
      }
      if (stdinIsTerminal()) {
        throw new UserError('notify expects {"message": "..."} as JSON on stdin.');
      }
      const parsed = parseNotifyInput(readBoundedStdin(MAX_NOTIFY_STDIN_BYTES, 'The notify input'));
      print(sendNotification(parsed));
      return 0;
    }
    case 'browser': {
      if (sub !== 'mark-signed-in' || rest.length > 0) throw usage();
      const version = agentBrowserVersion();
      print(updateDocument(home, 'config', (config) => markSignedIn(config, version)));
      return 0;
    }
    case 'guard': {
      if (sub !== undefined || !values.url) throw new UserError('guard needs --url <url>.');
      const sessionCookie = values['cookies-stdin'] ? hasSessionCookie(parseJson(readStdin(), 'The cookies input')) : null;
      const result = classifyLinkedInPage({ url: values.url, title: values.title ?? '', sessionCookie });
      print({ ...result, sessionCookie });
      return result.state === 'ok' ? 0 : 3;
    }
    case 'linkedin': {
      if (sub === 'status' && rest.length === 0) {
        print(readLinkedInAccess(home));
        return 0;
      }
      if (sub === 'resume' && rest.length === 0) {
        const netChanged = values['network-changed'] === true;
        const openedLinkedin = values['opened-linkedin'] === true;
        if (netChanged === openedLinkedin) {
          throw new UserError('linkedin resume needs exactly one of --network-changed (after switching network for a network drop) or --opened-linkedin (after opening LinkedIn normally yourself when LinkedIn asked to stop).');
        }
        const mode = netChanged ? 'network-changed' : 'opened-linkedin';
        print(updateLinkedInAccess(home, (limits) => resumeLinkedInRest(limits, { mode, now: new Date().toISOString(), timeZone: systemTimeZone() })));
        return 0;
      }
      throw usage();
    }
    case 'chrome': {
      if (sub === 'script' && rest.length === 0) {
        print(chromeScript());
        return 0;
      }
      if (sub === 'check' && rest.length === 0) {
        const read = validateReadEntry(parseJson(readStdin(), 'The read input'), 'The read');
        const result = checkChromeSession(read);
        print(result);
        return result.state === 'ok' ? 0 : 3;
      }
      throw usage();
    }
    case 'discover': {
      if (sub === 'detail' && rest.length === 1 && (rest[0] === 'plan' || rest[0] === 'ingest')) {
        if (values.source || values.headed || values.profile || values.pages) throw new UserError('discover detail takes only --run <id> and optional --job <jobId>.');
        if (rest[0] === 'plan') {
          print(planChromeDetails({ home, runId: values.run, readJobIds: values.job ?? [] }));
          return 0;
        }
        const { summary, exitCode } = await ingestChromeDetails({ home, runId: values.run, readJobIds: values.job ?? [], input: parseJson(readStdin(), 'The detail ingest input') });
        print(summary);
        return exitCode;
      }
      if ((sub === 'plan' || sub === 'ingest') && rest.length === 0) {
        if (values.job) throw new UserError('--job applies to discover and discover detail plan/ingest, not discover plan/ingest.');
        if (values.source) throw new UserError('--source applies only to the agent-browser discover command.');
        if (values.headed) throw new UserError('--headed applies only to the agent-browser discover command.');
        const options = { home, profileIds: values.profile ?? [], pages: values.pages ?? '1' };
        if (sub === 'plan') {
          print(planChromeRun(options));
          return 0;
        }
        const { summary, exitCode } = await ingestChromeRun({ ...options, input: parseJson(readStdin(), 'The ingest input') });
        print(summary);
        return exitCode;
      }
      if (sub === 'fallback' && rest.length === 0) {
        if (values.job) throw new UserError('--job applies to discover and discover detail plan/ingest, not discover fallback.');
        const input = parseJson(readStdin(), 'The fallback input');
        const result = await withRunLock(home, () => {
          const config = readDocument(home, 'config');
          const plan = planFallback({ home, input, profiles: readDocument(home, 'profiles').profiles });
          return applyFallback({ home, ...plan, blocklist: config.companyBlocklist, now: new Date().toISOString() });
        });
        print(result);
        return 0;
      }
      if (sub !== undefined) throw usage();
      const { summary, exitCode } = await discover({
        home,
        profileIds: values.profile ?? [],
        pages: values.pages ?? '1',
        headed: values.headed === true,
        sources: values.source ?? [],
        readJobIds: values.job ?? [],
        agentBrowserVersion: agentBrowserVersion(),
        browserFactory: (options) => createAgentBrowser({ bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', ...options }),
      });
      print(summary);
      return exitCode;
    }
    case 'job':
      if (sub === 'add' && rest.length === 0) {
        print(await addManualJobFromInput(home, parseJson(readStdin(), 'The job input')));
        return 0;
      }
      if (sub === 'list' && rest.length === 0) {
        print(listJobs(home, { statuses: values.status ?? [], company: values.company ?? null, limit: values.limit ?? null, ranked: values.ranked === true }));
        return 0;
      }
      if (sub === 'reject' && rest.length === 1) {
        let reason = values.reason ?? null;
        let note = values.note ?? null;
        if (reason === null && note === null && !stdinIsTerminal()) {
          const raw = readStdin().trim();
          if (raw) {
            const parsed = parseJson(raw, 'The job reject input');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new UserError('job reject stdin must be a JSON object with optional reason and note.');
            }
            reason = Object.hasOwn(parsed, 'reason') ? parsed.reason : null;
            note = Object.hasOwn(parsed, 'note') ? parsed.note : null;
          }
        }
        print(rejectJob(home, rest[0], { reason, note }));
        return 0;
      }
      if (sub === 'feedback') {
        if (rest.length === 0 || (rest.length === 1 && rest[0] === 'list')) {
          print(listFeedback(home));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'undo') {
          print(undoFeedback(home, rest[1]));
          return 0;
        }
        if (rest.length === 1 && rest[0] === 'clear') {
          print(clearFeedback(home));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'apply-suggestion') {
          const profiles = values.profile ?? [];
          if (profiles.length > 1) throw new UserError('job feedback apply-suggestion takes at most one --profile <id>.');
          print(applySuggestion(home, rest[1], { confirmed: values.confirmed === true, profileId: profiles[0] ?? null }));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'dismiss-suggestion') {
          print(dismissSuggestion(home, rest[1]));
          return 0;
        }
      }
      if (sub === 'approve') {
        if (rest.length === 2 && rest[0] === 'show') {
          print(showJobGapApproval(home, rest[1]));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'remove') {
          print(removeJobGapApproval(home, rest[1]));
          return 0;
        }
        if (rest.length === 1) {
          if (values.unattended === true || values['inbox-remote'] === true) {
            throw new UserError('job approve is allowed only on watched runs, never with --unattended or --inbox-remote.');
          }
          const profiles = values.profile ?? [];
          if (profiles.length > 1) throw new UserError('job approve takes at most one --profile <id>.');
          let profileId = profiles[0] ?? null;
          let acceptedSkills = values['accept-skill'];
          let acceptedRules = values['accept-rule'];
          if (acceptedSkills === undefined && acceptedRules === undefined && !stdinIsTerminal()) {
            const raw = readStdin().trim();
            if (raw) {
              const parsed = parseJson(raw, 'The job approve input');
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new UserError('job approve stdin must be a JSON object with profileId, acceptedSkills, and acceptedRules.');
              }
              if (Object.hasOwn(parsed, 'profileId')) {
                if (profileId && parsed.profileId && profileId !== parsed.profileId) {
                  throw new UserError('CLI --profile and stdin profileId do not match.');
                }
                profileId = parsed.profileId ?? profileId;
              }
              acceptedSkills = Object.hasOwn(parsed, 'acceptedSkills') ? parsed.acceptedSkills : [];
              acceptedRules = Object.hasOwn(parsed, 'acceptedRules') ? parsed.acceptedRules : [];
            }
          }
          print(approveJobGaps(home, rest[0], {
            profileId,
            acceptedSkills: acceptedSkills ?? [],
            acceptedRules: acceptedRules ?? [],
            confirmed: values.confirmed === true,
          }));
          return 0;
        }
      }
      if (sub === 'pick') {
        if (rest.length === 2 && rest[0] === 'show') {
          if (values.profile !== undefined) throw new UserError('job pick show does not accept --profile.');
          print(showUserPick(home, rest[1]));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'remove') {
          if (values.profile !== undefined) throw new UserError('job pick remove does not accept --profile.');
          print(removeUserPick(home, rest[1]));
          return 0;
        }
        if (rest.length === 1) {
          const profiles = values.profile ?? [];
          if (profiles.length > 1) throw new UserError('job pick takes at most one --profile <id>.');
          if (values['confirm-holds'] !== undefined) {
            print(recordUserPick(home, rest[0], {
              profileId: profiles[0] ?? null,
              confirmHolds: values['confirm-holds'],
              scheduledRun,
            }));
          } else {
            print(previewUserPick(home, rest[0], { profileId: profiles[0] ?? null }));
          }
          return 0;
        }
      }
      if (sub === 'select' && rest.length > 0) {
        if (values['allow-gap-approval'] === true && (values.unattended === true || values['inbox-remote'] === true)) {
          throw new UserError('One-job gap approvals are allowed only on watched runs, never in unattended or remote-inbox mode.');
        }
        const profiles = values.profile ?? [];
        if (profiles.length !== 1) throw new UserError('job select needs one --profile <id>.');
        print(selectJobs(home, rest, profiles[0], { allowGapApproval: values['allow-gap-approval'] === true }));
        return 0;
      }
      if (sub === 'unselect' && rest.length > 0) {
        print(unselectJobs(home, rest));
        return 0;
      }
      if (sub === 'work-type' && rest.length === 2) {
        print(setJobWorkType(home, rest[0], rest[1], {
          confirmed: values.confirmed === true,
          overridePage: values['override-page'] === true,
        }));
        return 0;
      }
      if (sub === 'show' && rest.length === 1) {
        print(showJob(home, rest[0]));
        return 0;
      }
      if (sub === 'tags' && rest.length === 1) {
        print(readJobTags(home, rest[0]));
        return 0;
      }
      if (sub === 'forget' && rest.length === 1) {
        print(forgetDescription(home, rest[0]));
        return 0;
      }
      throw usage();
    case 'applicant':
      if (sub === 'show' && rest.length === 0) {
        print(applicantOf(readDocument(home, 'config')));
        return 0;
      }
      if (sub === 'set' && rest.length === 0) {
        const input = parseJson(readStdin(), 'The applicant input');
        if (values.confirmed === true) {
          print(updateDocument(home, 'config', (config) => setApplicant(config, input, { confirmed: true })));
        } else {
          print(setApplicant(readDocument(home, 'config'), input, { confirmed: false }));
        }
        return 0;
      }
      throw usage();
    case 'apply':
      if (sub === 'account' && rest.length === 0) {
        if (values.bind && values.switch) throw new UserError('Pass either --bind or --switch, not both.');
        const input = readAccountStdin('apply account');
        if (values.bind === true) {
          print(bindApplicationsAccount(home, input));
        } else if (values.switch === true) {
          print(switchApplicationsAccount(home, input, { confirmed: values.confirmed === true }));
        } else {
          if (values.confirmed === true) throw new UserError('--confirmed applies only with apply account --switch.');
          print(checkApplicationsAccount(home, input));
        }
        return 0;
      }
      if (sub === 'reconcile' && rest.length === 0) {
        const input = readAccountStdin('apply reconcile');
        print(reconcileApplications(home, input, { confirmed: values.confirmed === true }));
        return 0;
      }
      if (sub === 'sync' && rest.length === 1) {
        const input = readAccountStdin('apply sync');
        print(syncApplication(home, rest[0], { account: input }));
        return 0;
      }
      if (sub === 'record' && rest.length === 0) {
        print(recordApplication(home, parseJson(readStdin(), 'The application input')));
        return 0;
      }
      if (sub === 'mark-synced' && rest.length === 1) {
        if (!values['remote-id']) throw new UserError('apply mark-synced needs --remote-id <uuid>.');
        const input = readAccountStdin('apply mark-synced');
        print(markApplicationSynced(home, rest[0], values['remote-id'], { account: input }));
        return 0;
      }
      if (sub === 'update' && rest.length === 0) {
        print(updateApplication(home, parseJson(readStdin(), 'The application update')));
        return 0;
      }
      if (sub === 'list' && rest.length === 0) {
        print(listApplications(home, { statuses: values.status ?? [], unsynced: values.unsynced === true }));
        return 0;
      }
      if (sub === 'questions' && rest.length === 1) {
        assertNoApplyLock(home);
        print(await questionsApply(home, rest[0], { browserFactory: formBrowserFactory, route: optionalRoute(values.route) }));
        return 0;
      }
      if (sub === 'browser-start' && rest.length === 1) {
        const input = readAccountStdin('apply browser-start');
        print(startBrowserApply(home, rest[0], { route: values.route ?? 'chrome', account: input }));
        return 0;
      }
      if (sub === 'browser-abort' && rest.length === 1) {
        print(abortBrowserApply(home, rest[0]));
        return 0;
      }
      if (sub === 'itviec' && rest.length === 1) {
        const allowedApplyItviecOptions = new Set(['live', 'accept-risk', 'unattended']);
        for (const [key, value] of Object.entries(values)) {
          if (value !== undefined && !allowedApplyItviecOptions.has(key)) {
            throw new UserError(`--${key} is not accepted by apply itviec.`);
          }
        }
        assertAttendedApplyPreflight({ live: values.live === true, unattended: values.unattended === true });
        const accountInput = readAccountStdin('apply itviec');
        const outcome = await applyItviecAttended(home, rest[0], {
          live: values.live === true,
          unattended: values.unattended === true,
          acceptRisk: values['accept-risk'] === true,
          account: accountInput,
        });
        print(outcome.result);
        return outcome.exitCode;
      }
      if (sub === 'ready' && rest.length === 0) {
        print(readyApply(home));
        return 0;
      }
      if (sub === 'prepare' && rest.length === 1) {
        print(prepareApply(home, rest[0], {
          allowSameCompany: values['allow-same-company'] === true,
          unattended: values.unattended === true,
          inboxApproved: values['inbox-approved'] === true,
          inboxRemote: values['inbox-remote'] === true,
          allowGapApproval: values['allow-gap-approval'] === true,
          scheduledRun,
          route: optionalRoute(values.route),
          runId: values['run-id'] ?? null,
        }));
        return 0;
      }
      if (sub === 'handoff' && rest.length === 1) {
        const profiles = values.profile ?? [];
        if (profiles.length > 1) throw new UserError('apply handoff takes at most one --profile <id>.');
        print(await prepareHandoff(home, rest[0], {
          open: values.open === true,
          reveal: values.reveal === true,
          allowSameCompany: values['allow-same-company'] === true,
          allowFirmLimits: values['allow-firm-limits'] === true,
          route: optionalRoute(values.route),
          profileId: profiles[0] ?? null,
        }));
        return 0;
      }
      if (sub === 'fill' && rest.length === 1) {
        if (scheduledRun) assertScheduledFill(home, rest[0]);
        const approvePlan = values['approve-plan'];
        const result = await fillApply(home, rest[0], {
          browserFactory: formBrowserFactory,
          linkedinBrowserFactory,
          ...(approvePlan !== undefined ? { approvePlan } : {}),
          runId: values['run-id'] ?? null,
        });
        print(result);
        return result.outcome === 'review' ? 0 : 3;
      }
      if (sub === 'review' && rest.length === 1) {
        const result = await reviewApply(home, rest[0], { browserFactory: formBrowserFactory, runId: values['run-id'] ?? null });
        print(result);
        return result.outcome === 'review' ? 0 : 3;
      }
      if (sub === 'review' && rest[0] === 'show' && rest.length === 2) {
        print(readReviewContent(home, rest[1], { runId: values['run-id'] ?? null }));
        return 0;
      }
      if (sub === 'send' && rest.length === 1) {
        if (values.token !== undefined) {
          const rawText = stdinIsTerminal() ? '' : readStdin();
          let parsed = null;
          if (rawText.trim()) {
            try {
              const candidate = JSON.parse(rawText);
              if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsed = candidate;
            } catch {
              parsed = null;
            }
          }
          if (parsed) {
            await sendApply(home, rest[0], {
              browserFactory: formBrowserFactory,
              linkedinBrowserFactory,
              cliTokenProvided: true,
              account: { account: parsed.account },
              autoReview: Object.hasOwn(parsed, 'autoReview') ? parsed.autoReview : null,
              inboxClaim: Object.hasOwn(parsed, 'inboxClaim') ? parsed.inboxClaim : null,
              runId: values['run-id'] ?? null,
            });
          }
          throw new UserError('Do not pass --token in command arguments; apply send reads the one-time send approval from the private local approval file (or stdin JSON).');
        }
        const parsed = readAccountStdin('apply send');
        for (const key of Object.keys(parsed)) {
          if (!['account', 'autoReview', 'cvs', 'inboxClaim', 'sendToken', 'screenSha256'].includes(key)) {
            throw new UserError(`apply send stdin has an unknown field "${key}"; pass {"account": ...} and optional "autoReview", "inboxClaim", "sendToken", or "screenSha256".`);
          }
        }
        const autoReview = Object.hasOwn(parsed, 'autoReview') ? parsed.autoReview : null;
        const inboxClaim = Object.hasOwn(parsed, 'inboxClaim') ? parsed.inboxClaim : null;
        if (scheduledRun) assertScheduledSend(home, rest[0], parsed);
        const result = await sendApply(home, rest[0], {
          browserFactory: formBrowserFactory,
          linkedinBrowserFactory,
          ...(Object.hasOwn(parsed, 'sendToken') ? { token: parsed.sendToken } : {}),
          ...(Object.hasOwn(parsed, 'screenSha256') ? { expectedScreenSha256: parsed.screenSha256 } : {}),
          account: { account: parsed.account },
          autoReview,
          inboxClaim,
          runId: values['run-id'] ?? null,
        });
        print(result);
        return result.outcome === 'sent' ? 0 : 3;
      }
      if (sub === 'result' && rest.length === 1) {
        const result = await resultApply(home, rest[0], { browserFactory: formBrowserFactory });
        print(result);
        return result.outcome === 'sent' ? 0 : 3;
      }
      if (sub === 'abort' && rest.length === 1) {
        const runId = values['run-id'] !== undefined ? normalizeRunId(values['run-id']) : null;
        if (runId !== null) {
          const held = readApplyLock(home);
          if (held) {
            const jobsMap = readOptionalDocument(home, 'jobs').jobs ?? {};
            const canonical = findCanonicalJob(jobsMap, rest[0])?.id ?? rest[0];
            if (held.jobId !== canonical) {
              throw new UserError(`The application in progress is for ${held.jobId ?? 'another job'}, not ${canonical}.`);
            }
            if (held.runId !== runId) {
              throw new UserError(`The application in progress for ${canonical} belongs to another run${held.runId ? ` (${held.runId})` : ''}; leaving it untouched.`);
            }
          }
        }
        let windowClosed = false;
        try {
          windowClosed = closeApplyWindow(home, rest[0], { browserFactory: formBrowserFactory, linkedinBrowserFactory });
        } finally {
          print({ ...abortApply(home, rest[0], { runId }), windowClosed });
        }
        return 0;
      }
      if (sub === 'pending') {
        if (rest.length === 0) {
          print(listPending(home));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'confirm') {
          assertNoApplyLock(home);
          print(completeSubmit(home, { jobId: rest[1], confirmedBy: 'user' }));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'remove') {
          assertNoApplyLock(home);
          print(removePending(home, rest[1]));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'check') {
          const allowedPendingCheckOptions = new Set(['live', 'unattended']);
          for (const [key, value] of Object.entries(values)) {
            if (value !== undefined && !allowedPendingCheckOptions.has(key)) {
              throw new UserError(`--${key} is not accepted by apply pending check.`);
            }
          }
          assertNoApplyLock(home);
          const outcome = await checkPendingItviecAttended(home, rest[1], {
            live: values.live === true,
            unattended: values.unattended === true,
          });
          print(outcome.result);
          return outcome.exitCode;
        }
      }
      if (sub === 'forget' && rest.length === 1) {
        print(forgetSubmission(home, rest[0]));
        return 0;
      }
      if (sub === 'itviec-unattended') {
        const rejectUnexpected = (allowed, label) => {
          for (const [key, value] of Object.entries(values)) {
            if (value !== undefined && !allowed.has(key)) {
              throw new UserError(`--${key} is not accepted by ${label}.`);
            }
          }
        };
        if (rest.length === 1 && rest[0] === 'on') {
          rejectUnexpected(new Set(['accept-risk']), 'apply itviec-unattended on');
          print(updateDocument(home, 'config', (config) => enableItviecUnattended(config, values['accept-risk'] === true)));
          return 0;
        }
        if (rest.length === 1 && rest[0] === 'off') {
          rejectUnexpected(new Set(), 'apply itviec-unattended off');
          print(updateDocument(home, 'config', (config) => disableItviecUnattended(config)));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'retry') {
          rejectUnexpected(new Set(), 'apply itviec-unattended retry');
          print(releaseHold(home, rest[1]));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'start') {
          rejectUnexpected(new Set(['dry-run', 'run-id']), 'apply itviec-unattended start');
          const accountInput = readAccountStdin('apply itviec-unattended start');
          const outcome = await startItviecUnattended(home, rest[1], {
            dryRun: values['dry-run'] === true,
            runId: values['run-id'] ?? null,
            account: accountInput,
          });
          print(outcome.result);
          return outcome.exitCode;
        }
        if (rest.length === 2 && rest[0] === 'review') {
          rejectUnexpected(new Set(['run-id']), 'apply itviec-unattended review');
          print(readItviecUnattendedReview(home, rest[1], { runId: values['run-id'] ?? null }));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'approve') {
          rejectUnexpected(new Set(['run-id']), 'apply itviec-unattended approve');
          const parsed = readAccountStdin('apply itviec-unattended approve');
          for (const key of Object.keys(parsed)) {
            if (!['account', 'autoReview', 'cvs'].includes(key)) {
              throw new UserError(`apply itviec-unattended approve stdin has an unknown field "${key}"; pass {"account": ..., "autoReview": ...}.`);
            }
          }
          const outcome = await approveItviecUnattended(home, rest[1], {
            runId: values['run-id'] ?? null,
            account: { account: parsed.account },
            autoReview: Object.hasOwn(parsed, 'autoReview') ? parsed.autoReview : null,
          });
          print(outcome.result);
          return outcome.exitCode;
        }
        if (rest.length === 2 && rest[0] === 'abort') {
          rejectUnexpected(new Set(['run-id']), 'apply itviec-unattended abort');
          const outcome = await abortItviecUnattended(home, rest[1], { runId: values['run-id'] ?? null });
          print(outcome.result);
          return outcome.exitCode;
        }
      }
      if (sub === 'unattended') {
        if (rest.length === 1 && rest[0] === 'on') {
          print(updateDocument(home, 'config', (config) => enableUnattended(config, values['accept-risk'] === true)));
          return 0;
        }
        if (rest.length === 1 && rest[0] === 'off') {
          print(updateDocument(home, 'config', (config) => disableUnattended(config)));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'retry') {
          print(releaseHold(home, rest[1]));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'ai-answers' && rest[1] === 'on') {
          print(updateDocument(home, 'config', (config) => enableUnattendedAiAnswers(config, values['accept-risk'] === true)));
          return 0;
        }
        if (rest.length === 2 && rest[0] === 'ai-answers' && rest[1] === 'off') {
          print(updateDocument(home, 'config', (config) => disableUnattendedAiAnswers(config)));
          return 0;
        }
      }
      if (sub === 'linkedin-own-email') {
        if (rest.length === 1 && rest[0] === 'on') {
          print(updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, values['accept-risk'] === true)));
          return 0;
        }
        if (rest.length === 1 && rest[0] === 'off') {
          print(updateDocument(home, 'config', (config) => disableLinkedinOwnEmail(config)));
          return 0;
        }
      }
      if (sub === 'start-date') {
        if (rest.length === 0) {
          const setting = startDateSettings(readDocument(home, 'config'));
          print({
            startDate: setting
              ? { on: true, ...setting }
              : { on: false, daysAfterApplying: null, weekendToMonday: false, updatedAt: null },
          });
          return 0;
        }
        if (rest.length === 1 && rest[0] === 'off') {
          print(updateDocument(home, 'config', (config) => clearStartDateSetting(config)));
          return 0;
        }
        if (rest[0] === 'set') {
          if (rest.length === 2) {
            if (!/^\d+$/.test(rest[1])) {
              throw new UserError('apply start-date set <days> requires a non-negative integer number of days.');
            }
            const daysAfterApplying = Number(rest[1]);
            print(updateDocument(home, 'config', (config) => setStartDateSetting(config, { daysAfterApplying, weekendToMonday: true })));
            return 0;
          }
          if (rest.length === 1) {
            const parsed = parseJson(readStdin(), 'The start-date input');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new UserError('The start-date input must be a JSON object with daysAfterApplying.');
            }
            print(updateDocument(home, 'config', (config) => setStartDateSetting(config, {
              daysAfterApplying: parsed.daysAfterApplying,
              ...(parsed.weekendToMonday !== undefined ? { weekendToMonday: parsed.weekendToMonday } : {}),
            })));
            return 0;
          }
        }
      }
      if (sub === 'on' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => enableApply(config, rest[0], values['accept-risk'] === true)));
        return 0;
      }
      if (sub === 'off' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => disableApply(config, rest[0])));
        return 0;
      }
      throw usage();
    case 'autopilot': {
      if (sub === 'preflight' && rest.length === 0) {
        print(await cliPreflight(home, {
          browser: values.browser ?? 'chrome',
          network: values.network === true,
          beforeConsent: values['before-consent'] === true,
          sites: values.site ?? [],
        }));
        return 0;
      }
      if (sub === 'on' && rest.length === 0) {
        if (values['accept-risk'] !== true) {
          enableAutopilot(readDocument(home, 'config'), false);
        }
        const preflight = await cliPreflight(home, { browser: values.browser ?? 'chrome', network: false });
        if (!preflight.setupComplete) {
          throw new UserError(`Autopilot cannot start yet: ${preflight.blockers.map((blocker) => `${blocker.reason} ${blocker.fix}`).join(' ')}`);
        }
        print({ ...updateDocument(home, 'config', (config) => enableAutopilot(config, true)), warnings: preflight.warnings });
        return 0;
      }
      if (sub === 'off' && rest.length === 0) {
        const result = updateDocument(home, 'config', (config) => disableAutopilot(config));
        const schedule = scheduleSummary(home).on
          ? 'The daily schedule is still on, but no round runs while autopilot is off; schedule off removes the job.'
          : null;
        print({ ...result, ...(schedule ? { schedule } : {}) });
        return 0;
      }
      if (sub === 'shortlist' && rest.length === 0) {
        print(shortlistAutopilot(home, { max: values.max ?? null, profileIds: values.profile ?? [] }));
        return 0;
      }
      if (sub === 'preview' && rest.length === 0) {
        const result = previewAutopilot(home, { max: values.max ?? null, profileIds: values.profile ?? [] });
        if (values.plain === true) {
          process.stdout.write(`${result.plainText}\n`);
        } else {
          print(result);
        }
        return 0;
      }
      if (sub === 'report' && rest.length === 0) {
        const browser = values.browser ?? 'chrome';
        if (!BROWSER_PATHS.includes(browser)) throw new UserError('--browser must be chrome or agent-browser.');
        const { status, readiness, now, timeZone } = readHomeState(home, browser);
        print(reportAutopilot(home, { since: values.since ?? null, now, timeZone, status, readiness }));
        return 0;
      }
      throw usage();
    }
    case 'schedule': {
      if (rest.length > 0) throw usage();
      const readState = (root) => readHomeState(root, 'agent-browser');
      if (sub === 'on') {
        print(await scheduleOn(home, { time: values.time, anyNetwork: values['any-network'] === true, readState }));
        return 0;
      }
      if (sub === 'off') {
        print(scheduleOff(home));
        return 0;
      }
      if (sub === 'status') {
        print(scheduleStatus(home));
        return 0;
      }
      if (sub === 'check') {
        const { exitCode, ...result } = await runScheduleCheck(home, { readState });
        print(result);
        return exitCode;
      }
      if (sub === 'wait') {
        print(await scheduleWait({ until: values.until }));
        return 0;
      }
      if (sub === 'run') {
        const result = await runSchedule(home, { readState });
        print(result);
        return result.exitCode;
      }
      throw usage();
    }
    case 'question':
      if (sub === 'list' && rest.length === 0) {
        const jobId = singleJobOption(values.job);
        if (values.route !== undefined && !jobId) throw new UserError('--route applies only with --job.');
        print(listQuestions(home, { jobId, route: optionalRoute(values.route) }));
        return 0;
      }
      if (sub === 'answer' && rest.length === 0) {
        print(answerQuestion(home, parseJson(readStdin(), 'The answer input'), { route: optionalRoute(values.route) }));
        return 0;
      }
      if (sub === 'options' && rest.length === 2 && values.search !== undefined) {
        print(searchOptions(home, { jobId: rest[0], questionId: rest[1], search: values.search, route: optionalRoute(values.route) }));
        return 0;
      }
      if (sub === 'forget' && rest.length === 1) {
        print(forgetQuestion(home, rest[0], { jobId: singleJobOption(values.job) }));
        return 0;
      }
      if (sub === 'standard' && rest.length === 0) {
        print(listStandardAnswers(home));
        return 0;
      }
      if (sub === 'standard' && rest.length === 1 && rest[0] === 'set') {
        print(setStandardAnswer(home, parseJson(readStdin(), 'The standard answer input')));
        return 0;
      }
      if (sub === 'standard' && rest.length >= 2 && rest[0] === 'forget') {
        print(forgetStandardAnswer(home, rest[1], rest.length > 2 ? rest.slice(2).join(' ') : null));
        return 0;
      }
      if (sub === 'sync' && rest.length === 0) {
        const raw = values['max-writes'];
        const maxWrites = raw === undefined ? DEFAULT_MAX_WRITES : /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
        print(syncAnswers(home, parseJson(readStdin(), 'The sync input'), { bind: values.bind === true, maxWrites }));
        return 0;
      }
      if (sub === 'sync' && rest.length === 1 && rest[0] === 'record') {
        print(recordSync(home, parseJson(readStdin(), 'The sync record input')));
        return 0;
      }
      if (sub === 'sync' && rest.length === 1 && rest[0] === 'unbind') {
        print(unbindSync(home));
        return 0;
      }
      throw usage();
    case 'cv':
      if (sub === 'match' && rest.length === 0) {
        print(matchCvTags(parseJson(readStdin(), 'The cv match input')));
        return 0;
      }
      if (sub === 'decide' && rest.length <= 1) {
        const jobId = rest[0] ?? null;
        const raw = jobId && stdinIsTerminal() ? '' : readStdin();
        const input = jobId && !raw.trim() ? {} : parseJson(raw, 'The cv decide input');
        print(decideCvForJob(home, input, { jobId }));
        return 0;
      }
      if (sub === 'check' && rest.length === 0) {
        print(checkCvForSampleContent(parseJson(readStdin(), 'The cv check input')));
        return 0;
      }
      if (sub === 'delete' && rest.length === 1 && rest[0] === 'plan') {
        print(planCvDeletion(home, parseJson(readStdin(), 'The cv delete plan input')));
        return 0;
      }
      if (sub === 'delete' && rest.length === 1 && rest[0] === 'record') {
        print(recordDeletedCvs(home, parseJson(readStdin(), 'The cv delete record input')));
        return 0;
      }
      if (sub === 'job-copy') {
        const [action, ...args] = rest;
        if (action === 'on' && args.length === 0) {
          print(updateDocument(home, 'config', (config) => enableJobCopy(config)));
          return 0;
        }
        if (action === 'off' && args.length === 0) {
          print(updateDocument(home, 'config', (config) => disableJobCopy(config)));
          return 0;
        }
        if (action === 'sync' && args.length === 0) {
          print(syncJobCopySetting(home, parseJson(readStdin(), 'The cv job-copy sync input'), {
            confirmLocalOn: values['confirm-local-on'] === true,
            followSite: values['follow-site'] === true,
          }));
          return 0;
        }
        if (action === 'sync' && args.length === 1 && args[0] === 'record') {
          if (values['confirm-local-on'] === true || values['follow-site'] === true) {
            throw new UserError('--confirm-local-on and --follow-site apply only to cv job-copy sync.');
          }
          print(recordJobCopySetting(home, parseJson(readStdin(), 'The cv job-copy sync record input')));
          return 0;
        }
        if (action === 'plan' && args.length === 1) {
          let baseVersion = null;
          if (values['base-version'] !== undefined) {
            if (!/^\d+$/.test(values['base-version'])) {
              throw new UserError('--base-version must be a whole number, 0 or higher.');
            }
            baseVersion = Number(values['base-version']);
            if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
              throw new UserError('--base-version must be a whole number, 0 or higher.');
            }
          }
          print(planJobCopy(home, args[0], parseJson(readStdin(), 'The cv job-copy plan input'), {
            unattended: values.unattended === true,
            allowSameCompany: values['allow-same-company'] === true,
            inPlace: values['in-place'] === true,
            baseVersion,
          }));
          return 0;
        }
        if (action === 'check' && args.length === 1) {
          print(checkJobCopy(home, args[0], parseJson(readStdin(), 'The cv job-copy check input')));
          return 0;
        }
        if (action === 'record' && args.length === 1) {
          print(recordJobCopy(home, args[0], parseJson(readStdin(), 'The cv job-copy record input')));
          return 0;
        }
        if (action === 'undo' && args.length === 1) {
          print(undoJobCopy(home, args[0], parseJson(readStdin(), 'The cv job-copy undo input')));
          return 0;
        }
        if (action === 'skip' && args.length === 1) {
          print(skipJobCopy(home, args[0]));
          return 0;
        }
        if (action === 'redo' && args.length === 1) {
          print(redoJobCopy(home, args[0]));
          return 0;
        }
        if (action === 'source' && args.length === 2) {
          print(setJobCopySource(home, args[0], args[1], parseJson(readStdin(), 'The cv job-copy source input')));
          return 0;
        }
        if (action === 'list' && args.length === 0) {
          print(listJobCopies(home, parseJson(readStdin(), 'The cv job-copy list input')));
          return 0;
        }
        throw usage();
      }
      if (sub === 'local') {
        const [action, arg, ...extra] = rest;
        if (action === 'add' && arg !== undefined && extra.length === 0) {
          print(addLocalCv(home, arg));
          return 0;
        }
        if (action === 'show' && arg !== undefined && extra.length === 0) {
          print(showLocalCv(home, arg));
          return 0;
        }
        if (action === 'list' && arg === undefined) {
          print(listLocalCvs(home));
          return 0;
        }
        if (action === 'remove' && arg !== undefined && extra.length === 0) {
          print(removeLocalCv(home, arg));
          return 0;
        }
      }
      throw usage();
    case 'cap':
      if ((sub === undefined || sub === 'show') && rest.length === 0) {
        const config = readDocument(home, 'config');
        const pending = readOptionalDocument(home, 'pending');
        const applications = readOptionalDocument(home, 'applications');
        print(capStatus({ config, pending, applications }));
        return 0;
      }
      if (sub === 'set' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => setDailyCap(config, rest[0], values['accept-risk'] === true, undefined, { target: 'all' })));
        return 0;
      }
      if (sub === 'set' && rest.length === 2) {
        print(updateDocument(home, 'config', (config) => setDailyCap(config, rest[1], values['accept-risk'] === true, undefined, { target: rest[0] })));
        return 0;
      }
      throw usage();
    case 'detail':
      if (sub === 'set' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => setLinkedinDetail(config, rest[0])));
        return 0;
      }
      if (sub === 'request' && rest.length > 0) {
        print(requestDetailJobs(home, rest));
        return 0;
      }
      if (sub === 'requests' && rest.length === 0) {
        print(listRequestedDetailJobs(home));
        return 0;
      }
      if (sub === 'clear') {
        print(clearRequestedDetailJobs(home, rest));
        return 0;
      }
      if (sub === 'read') {
        for (const [key, value] of Object.entries(values)) {
          if (value !== undefined && key !== 'headed') {
            throw new UserError(`--${key} is not accepted by detail read.`);
          }
        }
        if (rest.length !== 1) {
          throw new UserError('detail read takes exactly one saved LinkedIn job id.');
        }
        const { result, exitCode } = await readSingleLinkedInDetail({
          home,
          jobId: rest[0],
          headed: values.headed === true,
          agentBrowserVersion: agentBrowserVersion(),
          browserFactory: (options) => createAgentBrowser({ bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', ...options }),
        });
        print(result);
        return exitCode;
      }
      throw usage();
    case 'profile': {
      if (sub === 'list' && rest.length === 0) {
        print(readDocument(home, 'profiles').profiles);
        return 0;
      }
      if (sub === 'upsert' && rest.length === 0) {
        const input = parseJson(readStdin(), 'The profile input');
        assertNotJobCopy(home, input?.cvId);
        print(updateDocument(home, 'profiles', (doc) => upsertProfile(doc, input, undefined, { localCv: (id) => readLocalCv(home, id) })));
        return 0;
      }
      if (sub === 'from-url' && rest.length === 0) {
        print(parseSearchUrl(readStdin()));
        return 0;
      }
      if (sub === 'remove' && rest.length === 1) {
        const removed = updateDocument(home, 'profiles', (doc) => removeProfile(doc, rest[0]));
        rmSync(join(home, 'pdfs', `${removed.id}.pdf`), { force: true });
        print(removed);
        return 0;
      }
      throw usage();
    }
    case 'priorities':
      if (Object.keys(values).length > 0) {
        throw new UserError('priorities commands take no flags; pass input on stdin only.');
      }
      if (sub === 'check' && rest.length === 0) {
        print(checkPriorities(home));
        return 0;
      }
      if (sub === 'install') {
        if (rest.length > 0) {
          throw new UserError('Do not pass priorities text in command arguments; priorities install reads priorities.md text on stdin only.');
        }
        if (stdinIsTerminal()) {
          throw new UserError('priorities install needs priorities.md text on stdin.');
        }
        const raw = readBoundedStdin(MAX_PRIORITIES_BYTES, PRIORITIES_FILE);
        print(installPriorities(home, raw));
        return 0;
      }
      if (sub === 'sync') {
        if (rest.length > 0) {
          throw new UserError('Do not pass priorities data in command arguments; priorities sync reads get_job_priorities JSON on stdin only.');
        }
        if (stdinIsTerminal()) {
          throw new UserError('priorities sync needs get_job_priorities JSON on stdin.');
        }
        const raw = readBoundedStdin(MAX_PRIORITIES_SYNC_BYTES, 'The priorities sync input');
        if (!raw.trim()) {
          throw new UserError('priorities sync needs get_job_priorities JSON on stdin.');
        }
        print(syncPrioritiesFromDashboard(home, parseJson(raw, 'The priorities sync input')));
        return 0;
      }
      throw usage();
    case 'pdf':
      if (sub === 'auto' && rest.length === 1) {
        const profile = updateDocument(home, 'profiles', (doc) => useAutoPdf(doc, rest[0]));
        print({ ...profile, note: `Before applying with this search profile, run pdf generate ${profile.id} so cv-apply makes or reuses its CV PDF.` });
        return 0;
      }
      if (sub === 'generate' && rest.length === 1) {
        const jobId = singleJobOption(values.job);
        const raw = stdinIsTerminal() ? '' : readStdin();
        const standing = jobId ? standingInboxApprovalFor(home, jobId) : null;
        const approval = standing ? { cvId: standing.cvId, cvVersion: standing.cvVersion ?? null, verified: false } : null;
        print(await generatePdf({
          home,
          profileId: rest[0],
          jobId,
          approval,
          input: parseJson(raw.trim() ? raw : '{}', 'The pdf generate input'),
          agentBrowserVersion: agentBrowserVersion(),
          browserFactory: ({ session, profileDir }) => createAgentBrowser({ bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', session, profileDir }),
        }));
        return 0;
      }
      if (sub === 'own' && rest.length === 2) {
        print(updateDocument(home, 'profiles', (doc) => useOwnPdf(home, doc, rest[0], rest[1])));
        return 0;
      }
      throw usage();
    case 'blocklist':
      if (sub === 'list' && rest.length === 0) {
        print(readDocument(home, 'config').companyBlocklist);
        return 0;
      }
      if (sub === 'add' && rest.length > 0) {
        print(updateDocument(home, 'config', (config) => addToBlocklist(config, rest)));
        return 0;
      }
      if (sub === 'remove' && rest.length > 0) {
        print(updateDocument(home, 'config', (config) => removeFromBlocklist(config, rest)));
        return 0;
      }
      throw usage();
    case 'board':
      if (sub === 'list' && rest.length === 0) {
        print(listBoards(readDocument(home, 'config')));
        return 0;
      }
      if (sub === 'presets' && rest.length === 0) {
        print(listBoardPresetsStatus(readDocument(home, 'config')));
        return 0;
      }
      if (sub === 'add' && rest.length === 2) {
        print(updateDocument(home, 'config', (config) => addBoard(config, { source: rest[0], board: rest[1], company: values.company, region: values.region, locationFilter: values['location-filter'] })));
        return 0;
      }
      if (sub === 'add-preset' && rest.length >= 1) {
        print(updateDocument(home, 'config', (config) => addBoardPreset(config, rest)));
        return 0;
      }
      if (sub === 'remove-preset' && rest.length >= 1) {
        print(updateDocument(home, 'config', (config) => removeBoardPreset(config, rest)));
        return 0;
      }
      if (sub === 'remove' && rest.length === 2) {
        print(updateDocument(home, 'config', (config) => removeBoard(config, rest[0], rest[1])));
        return 0;
      }
      throw usage();
    case 'source':
      if (sub === 'on' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => enableSource(config, rest[0])));
        return 0;
      }
      if (sub === 'off' && rest.length === 1) {
        print(updateDocument(home, 'config', (config) => disableSource(config, rest[0])));
        return 0;
      }
      if (sub === 'list' && rest.length === 0) {
        print(listSources(readDocument(home, 'config')).map((entry) => ({
          ...entry,
          readAllowed: VN_SOURCE_TERMS[entry.source].readAllowed,
          termsUrl: VN_SOURCE_TERMS[entry.source].termsUrl,
          regulationUrl: VN_SOURCE_TERMS[entry.source].regulationUrl,
          checkedAt: VN_SOURCE_TERMS[entry.source].checkedAt,
        })));
        return 0;
      }
      if (sub === 'check') {
        if (isRetiredSource(rest[0])) throw new UserError(TOPDEV_CLOSED_MESSAGE);
        throw new UserError('source check is retired; ITviec no longer opens an agent-browser check window. Use source read itviec --live (--search <keyword> | --url <jobUrl>) in a live Claude Code chat with Claude in Chrome, or paste the job link and description with job add.');
      }
      if (sub === 'read' && rest.length === 1) {
        const allowedSourceReadOptions = new Set(['live', 'search', 'url', 'pick', 'accept-risk', 'unattended']);
        for (const [key, value] of Object.entries(values)) {
          if (value !== undefined && !allowedSourceReadOptions.has(key)) {
            throw new UserError(`--${key} is not accepted by source read itviec.`);
          }
        }
        const source = rest[0];
        if (source !== 'itviec') {
          if (isRetiredSource(source)) throw new UserError(TOPDEV_CLOSED_MESSAGE);
          throw new UserError('Only ITviec supports source read itviec.');
        }
        assertAttendedReaderPreflight({ live: values.live === true, unattended: values.unattended === true });
        const outcome = await withRunLock(home, () => readItviecAttended(home, {
          live: values.live === true,
          unattended: values.unattended === true,
          search: values.search,
          url: values.url,
          pick: values.pick,
          acceptRisk: values['accept-risk'] === true,
        }));
        print(outcome.result);
        return outcome.exitCode;
      }
      if (sub === 'discard-profile' && rest.length === 1) {
        const source = rest[0];
        if (source !== 'itviec') {
          throw new UserError('Only the ITviec browser profile can be discarded with source discard-profile itviec.');
        }
        const result = await withRunLock(home, async () => {
          const config = readDocument(home, 'config');
          return discardItviecProfile(home, {
            config,
            closeBrowser: ({ session, profileDir }) => {
              const browser = createAgentBrowser({
                bin: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser',
                session,
                profileDir,
                headed: true,
              });
              try {
                browser.close();
              } catch (err) {
                if (!(err instanceof BrowserError) || !/\bENOENT\b/i.test(err.message)) {
                  throw new UserError(`Could not close the ITviec browser window: ${err.message}`);
                }
              }
            },
          });
        });
        print(result);
        return 0;
      }
      throw usage();
    case 'inbox':
      if (sub === 'status' && rest.length === 0) {
        print(inboxStatus(home));
        return 0;
      }
      if (sub === 'upload' && rest.length === 1 && rest[0] === 'on') {
        print(updateDocument(home, 'config', (config) => setInboxUploadConsent(config, 'granted', { acceptUpload: values['accept-upload'] === true })));
        return 0;
      }
      if (sub === 'upload' && rest.length === 1 && rest[0] === 'off') {
        print(updateDocument(home, 'config', (config) => setInboxUploadConsent(config, 'declined')));
        return 0;
      }
      if (sub === 'remote-send' && rest.length === 1 && rest[0] === 'on') {
        print(updateDocument(home, 'config', (config) => enableInboxRemoteSend(config, values['accept-risk'] === true)));
        return 0;
      }
      if (sub === 'remote-send' && rest.length === 1 && rest[0] === 'off') {
        print(updateDocument(home, 'config', (config) => disableInboxRemoteSend(config)));
        return 0;
      }
      if (sub === 'tools-missing' && rest.length === 0) {
        print(recordInboxToolsMissing(home));
        return 0;
      }
      if (sub === 'push' && rest.length >= 1 && rest[0] === 'plan') {
        const account = readAccountStdin('inbox push plan');
        print(planInboxPush(home, { account, jobIds: rest.slice(1), prepare: values.prepare === true }));
        return 0;
      }
      if (sub === 'push' && rest.length === 2 && rest[0] === 'record') {
        print(recordInboxPush(home, rest[1], parseJson(readStdin(), 'inbox push record')));
        return 0;
      }
      if (sub === 'pull' && rest.length === 0) {
        print(ingestInboxList(home, parseJson(readStdin(), 'inbox pull')));
        return 0;
      }
      if (sub === 'verify' && rest.length === 1) {
        print(verifyInboxApproval(home, rest[0], parseJson(readStdin(), 'inbox verify')));
        return 0;
      }
      if (sub === 'claim' && rest.length === 1) {
        print(recordInboxClaim(home, rest[0], parseJson(readStdin(), 'inbox claim')));
        return 0;
      }
      if (sub === 'report' && rest.length === 1) {
        print(recordInboxReport(home, rest[0], parseJson(readStdin(), 'inbox report')));
        return 0;
      }
      throw usage();
    default:
      throw usage();
  }
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (err) {
  const known = err instanceof UserError || (typeof err?.code === 'string' && err.code.startsWith('ERR_PARSE_ARGS'));
  const payload = {
    error: safeCliError(err, { known }),
    ...(err && typeof err === 'object' && Object.hasOwn(err, 'inboxAction') ? { inboxAction: err.inboxAction } : {}),
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = known ? 2 : 1;
}
