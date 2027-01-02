import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowance, nextAllowanceAt, normalizeLimits } from '../scripts/lib/apply-limits.mjs';
import { abortApply, listPending, prepareApply } from '../scripts/lib/apply.mjs';
import { fillApply, sendApply } from '../scripts/lib/apply-run.mjs';
import { checkReachable, preflightAutopilot } from '../scripts/lib/autopilot.mjs';
import { ingestChromeDetails, ingestChromeRun, planChromeDetails, planChromeRun, readChecksum } from '../scripts/lib/chrome.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { BrowserError, discover } from '../scripts/lib/discover.mjs';
import { SEND_FAILURE_REASONS, failedInboxAction, planInboxPush, recordInboxClaim, recordInboxPush, verifyInboxApproval } from '../scripts/lib/inbox.mjs';
import { readDetailPages, readLinkedInDetails } from '../scripts/lib/linkedin-detail.mjs';
import { loadForm, saveForm } from '../scripts/lib/questions.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
  INITIAL_NETWORK_RETRY_DELAYS_MS,
  INITIAL_NETWORK_RETRY_MAX,
  LINKEDIN_DAILY_PAGE_LIMIT,
  LINKEDIN_DISCOVERY_GAP_MS,
  NETWORK_REST_BASE_MS,
  NETWORK_RETRY_DELAY_MS,
  NETWORK_RETRY_MAX,
  REFUSED_REST_BASE_MS,
  checkLinkedInAccessGate,
  classifyLinkedInIssue,
  classifyLinkedInPage,
  clearLinkedInRestOnSuccess,
  createLinkedInNetworkPolicy,
  hasSessionCookie,
  linkedinPageBudgetStatus,
  linkedinRestStatus,
  probeRefusalOnError,
  readLinkedInAccess,
  recordLinkedInPageLoads,
  recordLinkedInRest,
  resumeLinkedInRest,
  shouldChargeLinkedInAttempt,
  updateLinkedInAccess,
} from '../scripts/lib/linkedin-guard.mjs';
import { bindApplicationsAccount } from '../scripts/lib/applications.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { MIN_AGENT_BROWSER, addBoard, enableApply, setApplicant, setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { TOPDEV_CLOSED_MESSAGE } from '../scripts/lib/sources.mjs';
import { UserError, browserSessions, initHome, readApplyLock, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const searchCardsFixture = readFileSync(new URL('./fixtures/linkedin-search-cards.html', import.meta.url), 'utf8');
const jobPageFixture = readFileSync(new URL('./fixtures/linkedin-job-page.html', import.meta.url), 'utf8');
const greenhouseFixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');

const VALID_COOKIES = {
  success: true,
  data: { cookies: [{ name: 'li_at', value: 'SECRET-LI-AT', domain: '.linkedin.com' }] },
};
const FIXED_TIME = '2026-12-10T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const FORBIDDEN_ADVICE = /browser flag|vpn|proxy|proxies|anti-detect|stealth|hide the site/i;
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };

function makeTmp(t, prefix = 'cv-apply-guard-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupDiscoverHome(t, { withBoard = false, detailPerRun = 0, dailyCap = 5 } = {}) {
  const home = join(makeTmp(t), 'home');
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = '2026-12-01T00:00:00.000Z';
    config.autoSubmit.dailyCap = dailyCap;
    config.linkedinDetail = { perRun: detailPerRun };
    if (withBoard) addBoard(config, { source: 'greenhouse', board: 'acme', company: 'Acme Corp' });
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: {
        keywords: ['Flutter'],
        locations: ['Remote', 'Singapore'],
        workTypes: ['remote', 'hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });
  return home;
}

function runCli(home, args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    encoding: 'utf8',
  });
}

function chromeEntry(read) {
  return { read, sum: readChecksum(JSON.stringify(read)) };
}

function chromeCard(id, title, company = 'Acme', place = 'Remote (Remote)') {
  return { id, hidden: title, lines: [`${title} (Verified job)`, company, place, 'Easy Apply'], link: null, time: null };
}

function fakeGreenhouseFetch() {
  return async (url) => (String(url).endsWith('/robots.txt') ? new Response('User-agent: *\n') : new Response(greenhouseFixture));
}

test('classifyLinkedInPage table', () => {
  const cases = [
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: false }, 'unknown'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn' }, 'unknown'],
    [{ url: 'https://www.linkedin.com/jobs/search/?keywords=flutter', title: 'Flutter Jobs | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/login?session_redirect=x', title: 'LinkedIn Login, Sign in | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/uas/login', title: '', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/authwall?trk=x', title: 'Sign Up | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/signup/cold-join', title: '', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Sign In | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/regional/x', title: 'Regional | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/checkpoint/challenge/AgF', title: 'Security Verification | LinkedIn', sessionCookie: true }, 'checkpoint'],
    [{ url: 'https://www.linkedin.com/checkpoint/lg/login-submit', title: '', sessionCookie: true }, 'checkpoint'],
    [{ url: 'https://www.linkedin.com/feed/', title: "Let's do a quick security check", sessionCookie: true }, 'captcha'],
    [{ url: 'https://www.linkedin.com/feed/', title: "Verify you're human", sessionCookie: true }, 'captcha'],
    [{ url: 'https://www.linkedin.com/feed/', title: '429 Too Many Requests', sessionCookie: true }, 'rate-limited'],
    [{ url: 'https://www.linkedin.com/feed/', title: '999 Request denied', sessionCookie: true }, 'rate-limited'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true, httpStatus: 429 }, 'rate-limited'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true, httpStatus: 999 }, 'rate-limited'],
    [{ url: 'chrome-error://chromewebdata/', title: 'www.linkedin.com', sessionCookie: false }, 'network-unreachable'],
    [{ url: 'https://www.google.com/', title: 'Google', sessionCookie: true }, 'off-site'],
    [{ url: 'https://notlinkedin.com/feed/', title: 'x', sessionCookie: true }, 'off-site'],
    [{ url: 'http://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true }, 'off-site'],
    [{ url: 'not a url', title: '', sessionCookie: true }, 'unknown'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(classifyLinkedInPage(input).state, expected, JSON.stringify(input));
  }
});

test('hasSessionCookie detects valid li_at cookies across payload shapes', () => {
  assert.equal(hasSessionCookie([{ name: 'li_at', value: 'v', domain: '.www.linkedin.com' }]), true);
  assert.equal(
    hasSessionCookie({
      success: true,
      data: {
        cookies: [
          { name: 'JSESSIONID', value: 'a', domain: '.linkedin.com' },
          { name: 'li_at', value: 'v', domain: '.linkedin.com' },
        ],
      },
    }),
    true,
  );
  assert.equal(hasSessionCookie({ warnings: [], cookies: [{ name: 'li_at', value: 'v' }] }), true);
  assert.equal(hasSessionCookie([{ name: 'li_at', value: '', domain: '.linkedin.com' }]), false);
  assert.equal(hasSessionCookie([{ name: 'li_at', value: 'v', domain: '.evil.com' }]), false);
  assert.equal(hasSessionCookie([{ name: 'other', value: 'v', domain: '.linkedin.com' }]), false);
  assert.equal(hasSessionCookie([]), false);
  assert.equal(hasSessionCookie({}), false);
  assert.equal(hasSessionCookie(null), false);
  assert.equal(hasSessionCookie('text'), false);
});

test('classifyLinkedInIssue separates Case 1 network drops, Case 2 refusals, and local runtime errors', () => {
  const networkCases = [
    { error: new BrowserError('agent-browser open failed: net::ERR_CONNECTION_CLOSED') },
    { error: new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET') },
    { error: new BrowserError('agent-browser open failed: net::ERR_TIMED_OUT') },
    { error: new BrowserError('agent-browser open failed: net::ERR_DNS_NO_MATCHING_SUPPORTED_ALPN') },
    { error: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) },
    { error: new BrowserError('agent-browser open failed: timed out after 60000 ms') },
    { error: new BrowserError('agent-browser open failed: chrome-error://chromewebdata/') },
    { url: 'chrome-error://chromewebdata/' },
    { reachable: false, reason: 'connection closed' },
  ];
  for (const input of networkCases) {
    const issue = classifyLinkedInIssue(input);
    assert.equal(issue?.case, CASE_NETWORK, JSON.stringify(input));
    assert.equal(issue?.retryable, true);
    assert.match(issue.reason, /network/i);
    assert.equal(FORBIDDEN_ADVICE.test(`${issue.reason} ${issue.next}`), false);
  }
  const timeoutIssue = classifyLinkedInIssue({ error: new BrowserError('agent-browser open failed: timed out after 60000 ms') });
  assert.match(timeoutIssue.reason, /timed out after 60000 ms/);

  const refusedCases = [
    { httpStatus: 401 },
    { httpStatus: 403 },
    { httpStatus: 429 },
    { httpStatus: 999 },
    { error: new BrowserError('HTTP 429 Too Many Requests') },
    { title: '999 Request denied' },
    { url: 'https://www.linkedin.com/login' },
    { url: 'https://www.linkedin.com/checkpoint/challenge/AgF' },
    { url: 'https://www.linkedin.com/feed/', title: 'Security check' },
    { error: new BrowserError('agent-browser open failed: timed out after 60000 ms'), pageState: { state: 'checkpoint', reason: 'Checkpoint' } },
    { error: new BrowserError('agent-browser open failed: timed out after 60000 ms'), pageState: { state: 'rate-limited', reason: 'HTTP 429' } },
    { error: new BrowserError('agent-browser open failed: timed out after 60000 ms'), url: 'https://www.linkedin.com/checkpoint/challenge/AgF' },
    { notice: { kind: 'limit', record: 'limit', reason: 'You reached the limit.' } },
    { notice: { kind: 'unusual-activity', record: 'unusual-activity', reason: 'Unusual activity detected.' } },
  ];
  for (const input of refusedCases) {
    const issue = classifyLinkedInIssue(input);
    assert.equal(issue?.case, CASE_REFUSED, JSON.stringify(input));
    assert.equal(issue?.retryable, false);
  }

  assert.equal(probeRefusalOnError(() => ({ state: 'checkpoint' }))?.state, 'checkpoint');
  assert.equal(probeRefusalOnError(() => ({ state: 'ok' })), null);
  assert.equal(probeRefusalOnError(() => ({ state: 'network-unreachable' })), null);
  assert.equal(probeRefusalOnError(() => { throw new Error('closed'); }), null);

  assert.equal(classifyLinkedInIssue({ error: new BrowserError('SingletonLock: profile is already in use') }), null);
  assert.equal(classifyLinkedInIssue({ error: new BrowserError('the browser profile folder /tmp/p is already open in another agent-browser window') }), null);
  assert.equal(classifyLinkedInIssue({ error: Object.assign(new Error('spawn agent-browser ENOENT'), { code: 'ENOENT' }) }), null);
  assert.equal(classifyLinkedInIssue({ error: new UserError('timed out after 60000 ms') }), null);
});

test('a read step that times out on a loaded page is named a stalled page, not a blocked network, and still rests LinkedIn', () => {
  const stalled = classifyLinkedInIssue({ error: new BrowserError('agent-browser eval failed: timed out after 120000 ms') });
  assert.equal(stalled.case, CASE_NETWORK);
  assert.equal(stalled.retryable, true);
  assert.match(stalled.reason, /page stopped answering/);
  assert.doesNotMatch(stalled.reason, /not letting LinkedIn through/);
  const open = classifyLinkedInIssue({ error: new BrowserError('agent-browser open failed: timed out after 60000 ms') });
  assert.match(open.reason, /not letting LinkedIn through/);
  const dropped = classifyLinkedInIssue({ error: new BrowserError('agent-browser eval failed: net::ERR_CONNECTION_RESET timed out after 1000 ms') });
  assert.match(dropped.reason, /not letting LinkedIn through/);
});

test('createLinkedInNetworkPolicy models 5 initial attempts (1,2,4,8s), switches to slow on first navigation/success, respects zero overrides and charging rules', () => {
  const netIssue = classifyLinkedInIssue({ error: new BrowserError('net::ERR_DNS_NO_MATCHING_SUPPORTED_ALPN') });
  const refusedIssue = classifyLinkedInIssue({ httpStatus: 429 });

  const exhausted = createLinkedInNetworkPolicy();
  const delays = [];
  for (let i = 0; i < 4; i += 1) {
    const d = exhausted.nextRetry({ issue: netIssue, navigated: false });
    assert.equal(d.retry, true);
    assert.equal(d.mode, 'initial');
    delays.push(d.delayMs);
  }
  assert.deepEqual(delays, INITIAL_NETWORK_RETRY_DELAYS_MS);
  assert.equal(INITIAL_NETWORK_RETRY_MAX, 4);
  const finalStop = exhausted.nextRetry({ issue: netIssue, navigated: false });
  assert.equal(finalStop.retry, false);
  assert.equal(finalStop.reason, 'exhausted');

  const recovered = createLinkedInNetworkPolicy();
  assert.deepEqual(recovered.nextRetry({ issue: netIssue, navigated: false }), { retry: true, reason: null, delayMs: 1000, mode: 'initial' });
  recovered.markConnected();
  assert.deepEqual(recovered.nextRetry({ issue: netIssue, navigated: false }), { retry: true, reason: null, delayMs: NETWORK_RETRY_DELAY_MS, mode: 'slow' });
  assert.deepEqual(recovered.nextRetry({ issue: netIssue, navigated: false }), { retry: true, reason: null, delayMs: NETWORK_RETRY_DELAY_MS, mode: 'slow' });
  assert.equal(recovered.nextRetry({ issue: netIssue, navigated: false }).retry, false);

  const postNav = createLinkedInNetworkPolicy();
  const afterNav = postNav.nextRetry({ issue: netIssue, navigated: true });
  assert.deepEqual(afterNav, { retry: true, reason: null, delayMs: NETWORK_RETRY_DELAY_MS, mode: 'slow' });
  assert.equal(postNav.connected, true);
  assert.equal(postNav.initialUsed, 0);
  assert.equal(postNav.slowUsed, 1);

  assert.equal(recovered.nextRetry({ issue: refusedIssue, navigated: false }).retry, false);
  const zero = createLinkedInNetworkPolicy({ initialMax: 0, slowMax: 0 });
  assert.equal(zero.nextRetry({ issue: netIssue, navigated: false }).retry, false);
  const timedOutBudget = createLinkedInNetworkPolicy();
  assert.equal(timedOutBudget.nextRetry({ issue: netIssue, navigated: false, canFitDelay: () => false }).reason, 'time-budget');
  assert.equal(timedOutBudget.initialUsed, 0);
  assert.equal(timedOutBudget.nextRetry({ issue: netIssue, navigated: false, canRetry: () => false }).reason, 'budget');
  assert.equal(timedOutBudget.initialUsed, 0);

  assert.equal(shouldChargeLinkedInAttempt({ navigated: false, issue: netIssue }), false);
  assert.equal(shouldChargeLinkedInAttempt({ navigated: false, pageState: { state: 'network-unreachable' } }), false);
  assert.equal(shouldChargeLinkedInAttempt({ navigated: true, issue: netIssue }), true);
  assert.equal(shouldChargeLinkedInAttempt({ navigated: false, issue: refusedIssue }), true);
  assert.equal(shouldChargeLinkedInAttempt({ navigated: false, pageState: { state: 'ok' } }), true);
});

test('rest time doubling, Case 2 protection, success reset, resume streak preservation, atomic pending creation, and allowance integration', (t) => {
  const home = join(makeTmp(t), 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  assert.equal(existsSync(join(home, 'pending.json')), false);

  const t0 = '2026-12-10T10:00:00.000Z';
  const netIssue = classifyLinkedInIssue({ error: new BrowserError('ERR_CONNECTION_CLOSED') });
  const first = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: t0, sourceCommand: 'discover', timeZone: TZ }));
  assert.equal(existsSync(join(home, 'pending.json')), true);
  assert.equal(first.active, true);
  assert.equal(first.kind, CASE_NETWORK);
  assert.equal(first.streak, 1);
  assert.equal(Date.parse(first.until) - Date.parse(t0), NETWORK_REST_BASE_MS);

  const t1 = '2026-12-10T10:35:00.000Z';
  const second = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: t1, sourceCommand: 'discover', timeZone: TZ }));
  assert.equal(second.streak, 2);
  assert.equal(Date.parse(second.until) - Date.parse(t1), NETWORK_REST_BASE_MS * 2);

  const t2 = '2026-12-10T11:40:00.000Z';
  const third = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: t2, sourceCommand: 'discover', timeZone: TZ }));
  assert.equal(third.streak, 3);
  assert.equal(Date.parse(third.until) - Date.parse(t2), NETWORK_REST_BASE_MS * 4);

  const refusedIssue = classifyLinkedInIssue({ httpStatus: 429 });
  const r1 = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, refusedIssue, { now: t2, sourceCommand: 'discover', timeZone: TZ }));
  assert.equal(r1.kind, CASE_REFUSED);
  assert.equal(r1.streak, 1);
  assert.equal(Date.parse(r1.until) - Date.parse(t2), REFUSED_REST_BASE_MS);

  const rNetDuringRefused = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: '2026-12-10T12:00:00.000Z', timeZone: TZ }));
  assert.equal(rNetDuringRefused.kind, CASE_REFUSED);
  assert.equal(rNetDuringRefused.until, r1.until);

  assert.throws(
    () => updateLinkedInAccess(home, (limits) => resumeLinkedInRest(limits, { mode: 'network-changed', now: '2026-12-10T12:05:00.000Z', timeZone: TZ })),
    UserError,
  );

  const resumedRefused = updateLinkedInAccess(home, (limits) => resumeLinkedInRest(limits, { mode: 'opened-linkedin', now: '2026-12-10T12:10:00.000Z', timeZone: TZ }));
  assert.equal(resumedRefused.rest.active, false);
  assert.equal(resumedRefused.streakPreserved, 1);

  const r2 = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, refusedIssue, { now: '2026-12-10T12:15:00.000Z', timeZone: TZ }));
  assert.equal(r2.streak, 2);
  assert.equal(Date.parse(r2.until) - Date.parse('2026-12-10T12:15:00.000Z'), REFUSED_REST_BASE_MS * 2);

  updateLinkedInAccess(home, (limits) => clearLinkedInRestOnSuccess(limits, '2026-12-10T13:00:00.000Z'));
  const afterClear = readLinkedInAccess(home, { now: '2026-12-10T13:00:00.000Z', timeZone: TZ });
  assert.equal(afterClear.rest.active, false);
  assert.equal(afterClear.rest.streak, 0);

  const n1 = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: '2026-12-10T13:05:00.000Z', timeZone: TZ }));
  assert.equal(n1.streak, 1);
  const resumedNet = updateLinkedInAccess(home, (limits) => resumeLinkedInRest(limits, { mode: 'network-changed', now: '2026-12-10T13:06:00.000Z', timeZone: TZ }));
  assert.equal(resumedNet.rest.active, false);
  assert.equal(resumedNet.streakPreserved, 1);
  const n2 = updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, netIssue, { now: '2026-12-10T13:07:00.000Z', timeZone: TZ }));
  assert.equal(n2.streak, 2);
  assert.equal(Date.parse(n2.until) - Date.parse('2026-12-10T13:07:00.000Z'), NETWORK_REST_BASE_MS * 2);

  const pendingDoc = readDocument(home, 'pending');
  const limits = normalizeLimits(pendingDoc.limits);
  const cfg = { autoSubmit: { dailyCap: 5 }, apply: { sources: { linkedin: { enabledAt: t0 } } } };
  const blocked = allowance({ config: cfg, limits, records: [], source: 'linkedin', now: '2026-12-10T03:00:00.000Z', timeZone: TZ });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reasons.some((r) => r.includes(n2.until)));
  const next = nextAllowanceAt({ config: cfg, limits, records: [], source: 'linkedin', now: '2026-12-10T13:08:00.000Z', timeZone: TZ });
  assert.equal(next.available, false);
  assert.ok(next.nextRestart === null || Date.parse(next.nextRestart.at) >= Date.parse(n2.until));
});

test('discover recovers from 4 initial drops (1,2,4,8s) with one browser connection, zero-cost drops, and clears rest streak', async (t) => {
  const home = setupDiscoverHome(t);
  let opens = 0;
  let closes = 0;
  const sleeps = [];
  const browserFactory = () => ({
    close() {
      closes += 1;
    },
    open() {
      opens += 1;
      if (opens === 1) throw new BrowserError('agent-browser open failed: net::ERR_DNS_NO_MATCHING_SUPPORTED_ALPN');
      if (opens === 2) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
      if (opens === 4) throw new BrowserError('agent-browser open failed: timed out after 60000 ms');
    },
    url() {
      if (opens === 3) return 'chrome-error://chromewebdata/';
      return 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote';
    },
    title() {
      return opens === 3 ? '' : 'Jobs | LinkedIn';
    },
    cookies() {
      return opens === 3 ? [] : VALID_COOKIES;
    },
    wait() {},
    loadCards() {
      return searchCardsFixture;
    },
    bodyHtml() {
      return '<div>results</div>';
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
    timeZone: TZ,
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.sources[0].status, 'ok');
  assert.equal(opens, 6);
  assert.equal(closes, 2);
  assert.deepEqual(sleeps.slice(0, 4), INITIAL_NETWORK_RETRY_DELAYS_MS);
  const access = readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ });
  assert.equal(access.rest.active, false);
  assert.equal(access.rest.streak, 0);
  assert.equal(access.pageLoads.used, 2);
  assert.equal(access.discoveryGap.lastDiscoveryAt, FIXED_TIME);
});

test('discover stops Case 1 after 5 initial attempts without charging loads, saves 30m rest, keeps Greenhouse running, and gates multi-source vs LinkedIn-only', async (t) => {
  const home = setupDiscoverHome(t, { withBoard: true });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000099'] = {
      id: 'linkedin:4000000099',
      source: 'linkedin',
      sourceId: '4000000099',
      url: 'https://www.linkedin.com/jobs/view/4000000099/',
      title: 'Mobile Engineer',
      company: 'Old Co',
      status: 'new',
      profileIds: ['mobile'],
      alternates: [],
    };
  });
  let openCalls = 0;
  let closes = 0;
  let linkedinDone = false;
  const linkedinSleeps = [];
  const failingFactory = () => ({
    close() {
      closes += 1;
    },
    open() {
      openCalls += 1;
      throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_CLOSED');
    },
    url: () => 'chrome-error://chromewebdata/',
    title: () => '',
    cookies: () => [],
    wait() {},
    loadCards: () => '',
    bodyHtml: () => '',
  });

  const first = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: failingFactory,
    fetchImpl: async (url) => {
      linkedinDone = true;
      return fakeGreenhouseFetch()(url);
    },
    sleep: async (ms) => {
      if (!linkedinDone) linkedinSleeps.push(ms);
    },
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
    timeZone: TZ,
  });

  assert.equal(openCalls, INITIAL_NETWORK_RETRY_MAX + 1);
  assert.equal(closes, 2);
  assert.deepEqual(linkedinSleeps, INITIAL_NETWORK_RETRY_DELAYS_MS);
  assert.equal(first.summary.sources[0].status, 'error');
  assert.equal(first.summary.sources[1].status, 'ok');
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000099'].status, 'new');
  assert.equal(FORBIDDEN_ADVICE.test(first.summary.sources[0].reason), false);

  const access = readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ });
  assert.equal(access.pageLoads.used, 0);
  assert.equal(access.rest.active, true);
  assert.equal(access.rest.kind, CASE_NETWORK);
  assert.equal(access.discoveryGap.lastDiscoveryAt, null);

  await assert.rejects(
    () =>
      discover({
        home,
        sources: ['linkedin'],
        agentBrowserVersion: MIN_AGENT_BROWSER,
        browserFactory: failingFactory,
        clock: () => new Date('2026-12-10T10:10:00.000Z'),
        timeZone: TZ,
      }),
    (err) => err instanceof UserError && err.message.includes(access.rest.until),
  );

  let secondBrowserCreated = false;
  const secondMulti = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => {
      secondBrowserCreated = true;
      throw new Error('browser should not open while LinkedIn rests');
    },
    fetchImpl: fakeGreenhouseFetch(),
    sleep: async () => {},
    clock: () => new Date('2026-12-10T10:10:00.000Z'),
    timeZone: TZ,
  });
  assert.equal(secondBrowserCreated, false);
  assert.equal(secondMulti.exitCode, 0);
  assert.equal(secondMulti.summary.sources[0].status, 'skipped');
  assert.ok(secondMulti.summary.sources[0].reason.includes(access.rest.until));
  assert.equal(secondMulti.summary.sources[1].status, 'ok');
});

test('discover makes zero retries on Case 2 refusal, does not block intermittent Case 1 with 2h gap, and enforces 2h discovery gap', async (t) => {
  const home = setupDiscoverHome(t);
  let openCalls = 0;
  const intermittentFactory = () => ({
    close() {},
    open() {
      openCalls += 1;
      if (openCalls >= 2) throw new BrowserError('agent-browser open failed: net::ERR_TIMED_OUT');
    },
    url: () => 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote',
    title: () => 'Jobs | LinkedIn',
    cookies: () => VALID_COOKIES,
    wait() {},
    loadCards: () => searchCardsFixture,
    bodyHtml: () => '<div>results</div>',
  });

  await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: intermittentFactory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
    timeZone: TZ,
  });

  updateLinkedInAccess(home, (limits) => resumeLinkedInRest(limits, { mode: 'network-changed', now: '2026-12-10T10:05:00.000Z', timeZone: TZ }));
  const afterResumeGate = checkLinkedInAccessGate(normalizeLimits(readDocument(home, 'pending').limits), { now: '2026-12-10T10:06:00.000Z', timeZone: TZ, kind: 'discover' });
  assert.equal(afterResumeGate.ok, true);

  let cleanOpens = 0;
  const cleanFactory = () => ({
    close() {},
    open() {
      cleanOpens += 1;
    },
    url: () => 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote',
    title: () => 'Jobs | LinkedIn',
    cookies: () => VALID_COOKIES,
    wait() {},
    loadCards: () => searchCardsFixture,
    bodyHtml: () => '<div>results</div>',
  });
  await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: cleanFactory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date('2026-12-10T10:06:00.000Z'),
    timeZone: TZ,
  });
  assert.equal(cleanOpens, 2);

  await assert.rejects(
    () =>
      discover({
        home,
        agentBrowserVersion: MIN_AGENT_BROWSER,
        browserFactory: cleanFactory,
        sleep: async () => {},
        clock: () => new Date('2026-12-10T11:30:00.000Z'),
        timeZone: TZ,
      }),
    (err) => err instanceof UserError && /2 hours/.test(err.message),
  );

  let refusedOpens = 0;
  const refusedFactory = () => ({
    close() {},
    open() {
      refusedOpens += 1;
      throw new BrowserError('HTTP 429 Too Many Requests');
    },
    url: () => 'https://www.linkedin.com/jobs/search/',
    title: () => '429 Too Many Requests',
    cookies: () => VALID_COOKIES,
    wait() {},
    loadCards: () => '',
    bodyHtml: () => '',
  });
  const afterGapTime = new Date(Date.parse('2026-12-10T10:06:00.000Z') + LINKEDIN_DISCOVERY_GAP_MS).toISOString();
  const stopped = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: refusedFactory,
    sleep: async () => {},
    clock: () => new Date(afterGapTime),
    timeZone: TZ,
  });
  assert.equal(refusedOpens, 1);
  assert.equal(stopped.exitCode, 3);
  const refusedAccess = readLinkedInAccess(home, { now: afterGapTime, timeZone: TZ });
  assert.equal(refusedAccess.rest.active, true);
  assert.equal(refusedAccess.rest.kind, CASE_REFUSED);
});

test('30/UTC-day LinkedIn page-load limit recomputes detail budget, stops retries at 0, and resets next UTC day', async (t) => {
  const home = setupDiscoverHome(t, { detailPerRun: 10, dailyCap: 10 });
  updateLinkedInAccess(home, (limits) => recordLinkedInPageLoads(limits, 27, FIXED_TIME));

  let detailOpens = 0;
  const browserFactory = () => ({
    close() {},
    open(url) {
      if (url.includes('/jobs/view/')) detailOpens += 1;
    },
    url() {
      return detailOpens > 0 ? 'https://www.linkedin.com/jobs/view/4100000001/' : 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote';
    },
    title: () => 'Jobs | LinkedIn',
    cookies: () => VALID_COOKIES,
    wait() {},
    loadCards: () => searchCardsFixture,
    bodyHtml: () => '<div>results</div>',
    evaluate: () => JSON.stringify({ html: jobPageFixture }),
  });

  const run1 = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
    timeZone: TZ,
  });
  assert.equal(run1.summary.descriptions.jobPages.limit, 1);
  assert.equal(detailOpens, 1);
  assert.equal(readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ }).pageLoads.used, LINKEDIN_DAILY_PAGE_LIMIT);

  const nextDay = '2026-12-11T00:05:00.000Z';
  const nextBudget = linkedinPageBudgetStatus(readDocument(home, 'pending').limits, nextDay, TZ);
  assert.equal(nextBudget.used, 0);
  assert.equal(nextBudget.remaining, LINKEDIN_DAILY_PAGE_LIMIT);

  let retryCalls = 0;
  let usedInDetail = 29;
  const detailRetryResult = await readDetailPages({
    picked: { jobs: [{ id: 'linkedin:4200000001', sourceId: '4200000001' }], deferred: 0 },
    limit: 1,
    openPage: (_url, { markNavigated }) => {
      retryCalls += 1;
      if (retryCalls <= 2) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
      markNavigated();
      throw new BrowserError('agent-browser evaluate failed: net::ERR_CONNECTION_RESET');
    },
    isBrowserError: (err) => err instanceof BrowserError,
    canOpenPage: () => ({ ok: usedInDetail < 30, reason: 'daily limit reached' }),
    onOpenPage: () => {
      usedInDetail += 1;
    },
    sleep: async () => {},
    now: () => 0,
  });
  assert.equal(retryCalls, 3);
  assert.equal(usedInDetail, 30);
  assert.equal(detailRetryResult.reason, 'daily limit reached');
});

test('discover keeps one browser connection across search, mixed sources, and details, shares slow retries, and refuses on ambiguous timeout', async (t) => {
  {
    const home = setupDiscoverHome(t, { detailPerRun: 5, dailyCap: 5 });
    const events = [];
    const sleeps = [];
    let searchOpens = 0;
    let detailOpens = 0;
    let currentUrl = '';
    const browserFactory = () => {
      events.push('create');
      return {
        close() {
          events.push('close');
        },
        open(url) {
          events.push(`open:${url}`);
          currentUrl = url;
          if (url.includes('/jobs/search/')) {
            searchOpens += 1;
            if (searchOpens <= 2) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
          } else if (url.includes('/jobs/view/')) {
            detailOpens += 1;
            if (detailOpens === 1) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_CLOSED');
          }
        },
        url: () => currentUrl,
        title: () => 'Jobs | LinkedIn',
        cookies: () => VALID_COOKIES,
        wait() {},
        loadCards: () => searchCardsFixture,
        bodyHtml: () => '<div>results</div>',
        evaluate: () => {
          const jobId = /\/jobs\/view\/(\d+)/.exec(currentUrl)?.[1] ?? '4200000001';
          return JSON.stringify({ url: currentUrl, html: jobPageFixture.replaceAll('4200000001', jobId) });
        },
      };
    };

    const { summary, exitCode } = await discover({
      home,
      agentBrowserVersion: MIN_AGENT_BROWSER,
      browserFactory,
      sleep: async (ms) => sleeps.push(ms),
      random: () => 0.5,
      clock: () => new Date(FIXED_TIME),
      timeZone: TZ,
    });
    assert.equal(exitCode, 0);
    assert.equal(summary.sources[0].status, 'ok');
    assert.ok(summary.descriptions.jobPages.saved >= 1);
    assert.equal(events[0], 'create');
    assert.equal(events[1], 'close');
    assert.equal(events.at(-1), 'close');
    assert.equal(events.filter((e) => e === 'close').length, 2);
    assert.deepEqual(sleeps.slice(0, 2), [1000, 2000]);
    assert.ok(sleeps.includes(NETWORK_RETRY_DELAY_MS));
  }

  {
    const home = setupDiscoverHome(t, { withBoard: true, detailPerRun: 1, dailyCap: 5 });
    updateDocument(home, 'config', (config) => {
      config.sources = { itviec: { enabledAt: null }, topdev: { enabledAt: FIXED_TIME } };
    });
    const makeIsolatedFactory = () => {
      const controllers = [];
      const browserFactory = (options) => {
        const events = [];
        let currentUrl = '';
        controllers.push({ options, events });
        return {
          close() {
            events.push('close');
          },
          open(url) {
            events.push(`open:${new URL(url).hostname}`);
            currentUrl = url;
          },
          url: () => currentUrl,
          title: () => (currentUrl.includes('topdev') ? 'Flutter Jobs | TopDev' : 'Jobs | LinkedIn'),
          cookies: () => {
            events.push('cookies');
            return VALID_COOKIES;
          },
          wait() {},
          loadCards: () => searchCardsFixture,
          bodyHtml: () => (currentUrl.includes('topdev') ? '<div>No matching jobs found</div>' : '<div>results</div>'),
          evaluate: () => JSON.stringify({ html: jobPageFixture }),
        };
      };
      return { controllers, browserFactory };
    };
    const fetchImpl = async (url) => (String(url).endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /\n') : new Response(greenhouseFixture));
    const mixedTracker = makeIsolatedFactory();
    const mixed = await discover({
      home,
      agentBrowserVersion: MIN_AGENT_BROWSER,
      browserFactory: mixedTracker.browserFactory,
      fetchImpl,
      sleep: async () => {},
      random: () => 0.5,
      clock: () => new Date(FIXED_TIME),
      timeZone: TZ,
    });
    assert.equal(mixed.summary.sources.length, 2);
    assert.deepEqual(mixed.summary.sources.map((s) => s.source), ['linkedin', 'greenhouse']);
    assert.equal(mixedTracker.controllers.length, 1);
    const sessions = browserSessions(home);
    const liCtrl = mixedTracker.controllers.find((c) => c.options?.session === sessions.linkedin);
    assert.ok(liCtrl);
    assert.equal(liCtrl.options.profileDir, join(home, 'browser-profile'));
    assert.equal(liCtrl.events[0], 'close');
    assert.equal(liCtrl.events.at(-1), 'close');
    assert.equal(liCtrl.events.filter((e) => e === 'close').length, 2);
    assert.ok(liCtrl.events.includes('cookies'));
    assert.equal(liCtrl.events.some((e) => e.startsWith('open:') && e !== 'open:www.linkedin.com'), false);
    assert.equal(readDocument(home, 'config').sources.topdev.enabledAt, FIXED_TIME);

    const vnTracker = makeIsolatedFactory();
    await assert.rejects(
      () => discover({
        home,
        sources: ['topdev'],
        agentBrowserVersion: MIN_AGENT_BROWSER,
        browserFactory: vnTracker.browserFactory,
        fetchImpl,
        sleep: async () => {},
        random: () => 0.5,
        clock: () => new Date('2026-12-10T10:05:00.000Z'),
        timeZone: TZ,
      }),
      (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
    );
    assert.equal(vnTracker.controllers.length, 0);
  }

  {
    const home = setupDiscoverHome(t);
    let opens = 0;
    const sleeps = [];
    const res = await discover({
      home,
      agentBrowserVersion: MIN_AGENT_BROWSER,
      browserFactory: () => ({
        close() {},
        open() {
          opens += 1;
          throw new BrowserError('agent-browser open failed: timed out after 60000 ms');
        },
        url: () => 'https://www.linkedin.com/checkpoint/challenge/AgF',
        title: () => 'Security Verification | LinkedIn',
        cookies: () => VALID_COOKIES,
        wait() {},
        loadCards: () => '',
        bodyHtml: () => '',
      }),
      sleep: async (ms) => sleeps.push(ms),
      random: () => 0.5,
      clock: () => new Date(FIXED_TIME),
      timeZone: TZ,
    });
    assert.equal(res.exitCode, 3);
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    const access = readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ });
    assert.equal(access.pageLoads.used, 1);
    assert.equal(access.rest.kind, CASE_REFUSED);
  }
});

test('successful open followed by first guard/settle timeout at 29/30 charges 1 and stops at budget, and ambiguous open timeout protects loaded target without charging stale prior page', async (t) => {
  {
    const home = setupDiscoverHome(t);
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, FIXED_TIME));
    let opens = 0;
    let cookieCalls = 0;
    const sleeps = [];
    const res = await discover({
      home,
      agentBrowserVersion: MIN_AGENT_BROWSER,
      browserFactory: () => ({
        close() {},
        open() {
          opens += 1;
        },
        url: () => 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote',
        title: () => 'Jobs | LinkedIn',
        cookies() {
          cookieCalls += 1;
          if (cookieCalls === 1) throw new BrowserError('agent-browser cookies failed: timed out after 30000 ms');
          return VALID_COOKIES;
        },
        wait() {},
        loadCards: () => searchCardsFixture,
        bodyHtml: () => '<div>results</div>',
      }),
      sleep: async (ms) => sleeps.push(ms),
      random: () => 0.5,
      clock: () => new Date(FIXED_TIME),
      timeZone: TZ,
    });
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(res.summary.sources[0].status, 'error');
    assert.equal(readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ }).pageLoads.used, 30);
  }

  {
    let opens = 0;
    let guardCalls = 0;
    let used = 29;
    const sleeps = [];
    const detailBrowser = {
      open() {
        opens += 1;
      },
      wait() {},
      evaluate: () => JSON.stringify({ url: 'https://www.linkedin.com/jobs/view/4200000001/', html: jobPageFixture }),
      close() {},
    };
    const res = await readLinkedInDetails({
      browser: detailBrowser,
      guard: () => {
        guardCalls += 1;
        if (guardCalls === 1) throw new BrowserError('agent-browser get url failed: timed out after 30000 ms');
        return { state: 'ok', reason: 'ok', url: 'https://www.linkedin.com/jobs/view/4200000001/' };
      },
      isBrowserError: (err) => err instanceof BrowserError,
      candidates: [{ id: 'linkedin:4200000001', sourceId: '4200000001', title: 'Flutter Engineer', company: 'Acme', status: 'new', profileIds: ['mobile'], postedAt: '2026-12-02' }],
      profiles: [{ id: 'mobile', search: { keywords: ['Flutter'] } }],
      limit: 1,
      canOpenPage: () => ({ ok: used < 30, reason: 'daily limit reached' }),
      onOpenPage: () => {
        used += 1;
      },
      sleep: async (ms) => sleeps.push(ms),
      random: () => 0,
      now: () => 0,
    });
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, [8000]);
    assert.equal(used, 30);
    assert.equal(res.reason, 'daily limit reached');
  }

  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    let opens = 0;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => ({
        open() {
          opens += 1;
        },
        close() {},
        wait() {
          throw new BrowserError('agent-browser wait failed: timed out after 30000 ms');
        },
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => false,
        pageState: () => ({ state: 'ok', reason: 'ok', url: 'https://www.linkedin.com/jobs/view/4000000001/' }),
        read() { throw new Error('unused'); },
        reviewShots: () => [],
        stopShot: () => null,
      }),
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.case, CASE_NETWORK);
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).pageLoads.used, 30);
  }

  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    let opens = 0;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => ({
        open() {
          opens += 1;
          throw new BrowserError('agent-browser open failed: timed out after 60000 ms');
        },
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => false,
        pageState: () => ({ state: 'ok', reason: 'ok', url: 'https://www.linkedin.com/jobs/view/4000000001/' }),
        read() { throw new Error('unused'); },
        reviewShots: () => [],
        stopShot: () => null,
      }),
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).pageLoads.used, 30);
  }

  {
    const home = setupDiscoverHome(t);
    let opens = 0;
    let firstUrl = '';
    const sleeps = [];
    const res = await discover({
      home,
      agentBrowserVersion: MIN_AGENT_BROWSER,
      browserFactory: () => ({
        close() {},
        open(url) {
          opens += 1;
          if (opens === 1) firstUrl = url;
          if (opens >= 2) throw new BrowserError('agent-browser open failed: timed out after 60000 ms');
        },
        url: () => firstUrl,
        title: () => 'Jobs | LinkedIn',
        cookies: () => VALID_COOKIES,
        wait() {},
        loadCards: () => searchCardsFixture,
        bodyHtml: () => '<div>results</div>',
      }),
      sleep: async (ms) => sleeps.push(ms),
      random: () => 0.5,
      clock: () => new Date(FIXED_TIME),
      timeZone: TZ,
    });
    assert.equal(res.summary.sources[0].status, 'error');
    assert.equal(opens, 4);
    assert.equal(sleeps.filter((ms) => ms === NETWORK_RETRY_DELAY_MS).length, 2);
    assert.equal(readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ }).pageLoads.used, 1);
  }
});

test('chrome.mjs gates planChromeRun/ingestChromeRun, recomputes detail budget, and counts ingestChromeDetails once', async (t) => {
  const home = setupDiscoverHome(t, { detailPerRun: 10, dailyCap: 5 });
  const t0 = '2026-12-12T08:00:00.000Z';
  const plan1 = planChromeRun({ home, pages: '1', clock: () => new Date(t0), timeZone: TZ });

  updateLinkedInAccess(home, (limits) => recordLinkedInPageLoads(limits, 25, t0));
  const sessionRead = chromeEntry({
    url: 'https://www.linkedin.com/feed/',
    title: 'Feed | LinkedIn',
    links: { member: 3, guest: 0 },
    locationLabel: null,
    headings: [],
    cards: [],
  });
  const ingest1 = await ingestChromeRun({
    home,
    pages: '1',
    clock: () => new Date(t0),
    timeZone: TZ,
    input: {
      planId: plan1.planId,
      session: sessionRead,
      pages: [
        {
          n: 0,
          ...chromeEntry({
            url: plan1.targets[0].url,
            title: 'Jobs | LinkedIn',
            links: { member: 3, guest: 0 },
            locationLabel: null,
            headings: [],
            cards: [chromeCard('4500000311', 'Flutter Developer', 'Ready Co'), chromeCard('4500000312', 'Flutter Engineer', 'Ready Two')],
          }),
        },
        {
          n: 1,
          ...chromeEntry({
            url: plan1.targets[1].url,
            title: 'Jobs | LinkedIn',
            links: { member: 3, guest: 0 },
            locationLabel: null,
            headings: ['No results found'],
            cards: [],
          }),
        },
      ],
    },
  });
  assert.equal(ingest1.summary.descriptions.jobPages.limit, 2);
  assert.equal(readLinkedInAccess(home, { now: t0, timeZone: TZ }).pageLoads.used, 28);

  const detailPlan = planChromeDetails({ home, runId: ingest1.summary.id, clock: () => new Date(t0), timeZone: TZ });
  assert.equal(detailPlan.targets.length, 2);

  const detailIngest = await ingestChromeDetails({
    home,
    runId: ingest1.summary.id,
    clock: () => new Date('2026-12-12T08:02:00.000Z'),
    timeZone: TZ,
    input: {
      planId: detailPlan.planId,
      pages: [
        {
          n: 0,
          ...chromeEntry({
            url: detailPlan.targets[0].url,
            title: 'Flutter Developer | LinkedIn',
            links: { member: 3, guest: 0 },
            html: jobPageFixture,
          }),
        },
        {
          n: 1,
          ...chromeEntry({
            url: detailPlan.targets[1].url,
            title: 'Security Verification | LinkedIn',
            links: { member: 3, guest: 0 },
            html: '<div>checkpoint</div>',
          }),
        },
      ],
    },
  });
  assert.equal(detailIngest.exitCode, 3);
  const afterDetail = readLinkedInAccess(home, { now: '2026-12-12T08:02:00.000Z', timeZone: TZ });
  assert.equal(afterDetail.pageLoads.used, 30);
  assert.equal(afterDetail.rest.active, true);
  assert.equal(afterDetail.rest.kind, CASE_REFUSED);

  assert.throws(() => planChromeRun({ home, pages: '1', clock: () => new Date('2026-12-12T08:05:00.000Z'), timeZone: TZ }), UserError);
});

test('autopilot preflight, checkReachable, CLI linkedin status/resume, and skip live probe when resting', async (t) => {
  const closedSocketConnect = () => {
    const sock = new EventEmitter();
    sock.destroy = () => {};
    queueMicrotask(() => sock.emit('close'));
    return sock;
  };
  const reach = await checkReachable('www.linkedin.com', { connect: closedSocketConnect });
  assert.equal(reach.reachable, false);
  assert.equal(reach.classification?.case, CASE_NETWORK);

  const preflight = preflightAutopilot({
    status: { configured: true, missing: [], connector: { verifiedAt: FIXED_TIME }, agentBrowser: { installed: true, supported: true }, apply: { sources: {}, cap: { effectiveCap: 0, remainingToday: 0 }, unattended: { on: false }, autopilot: { on: false }, linkedin: {} } },
    standard: { missing: [] },
    network: { linkedin: reach },
    profiles: { profiles: [] },
  });
  const warn = preflight.warnings.find((w) => w.id === 'linkedin-network');
  assert.ok(warn);
  assert.match(warn.reason, /network is not letting www\.linkedin\.com through/);
  assert.match(warn.fix, /Greenhouse and Lever jobs are unaffected/);
  assert.equal(FORBIDDEN_ADVICE.test(`${warn.reason} ${warn.fix}`), false);

  const home = setupDiscoverHome(t);
  updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, classifyLinkedInIssue({ error: new BrowserError('ERR_CONNECTION_CLOSED') }), { now: new Date().toISOString(), timeZone: TZ }));

  const st = runCli(home, ['linkedin', 'status']);
  assert.equal(st.status, 0);
  const parsedStatus = JSON.parse(st.stdout);
  assert.equal(parsedStatus.rest.active, true);
  assert.equal(parsedStatus.rest.kind, CASE_NETWORK);

  const preCli = runCli(home, ['autopilot', 'preflight', '--network']);
  assert.equal(preCli.status, 0);
  const preParsed = JSON.parse(preCli.stdout);
  assert.ok(preParsed.warnings.some((w) => w.id === 'linkedin-network' && /resting until/.test(w.reason)));

  const resNet = runCli(home, ['linkedin', 'resume', '--network-changed']);
  assert.equal(resNet.status, 0);
  assert.equal(JSON.parse(resNet.stdout).rest.active, false);

  updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, classifyLinkedInIssue({ httpStatus: 429 }), { now: new Date().toISOString(), timeZone: TZ }));
  const refusedNet = runCli(home, ['linkedin', 'resume', '--network-changed']);
  assert.equal(refusedNet.status, 2);

  const resOpened = runCli(home, ['linkedin', 'resume', '--opened-linkedin']);
  assert.equal(resOpened.status, 0);
  assert.equal(JSON.parse(resOpened.stdout).rest.active, false);
});

const APPLY_NOW = '2026-12-10T03:00:00.000Z';

function setupLinkedInApplyHome(t, { jobId = 'linkedin:4000000001', easyApply = true, withCompleteForm = false, withPartialForm = false, withDescription = false, extraJob = null } = {}) {
  const cvId = 'cv-backend-1';
  const home = join(makeTmp(t), 'home');
  initHome(home);
  const profileDir = join(home, 'browser-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, 'Cookies'), 'li-cookie');
  updateDocument(home, 'profiles', (doc) => {
    const p = upsertProfile(
      doc,
      {
        id: 'backend',
        name: 'Backend',
        description: 'Backend roles',
        cvId,
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python'],
        search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
      },
      FIXED_TIME,
    );
    writeFileSync(join(home, 'pdfs/backend.pdf'), '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', { mode: 0o600 });
    p.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      { firstName: 'Alex', lastName: 'Example', email: 'alex@example.com', phone: '+84 123 456 789', location: 'Remote', currentCompany: 'Acme', links: [], cvId },
      { confirmed: true, now: FIXED_TIME },
    );
    enableApply(config, 'linkedin', true, FIXED_TIME);
    if (extraJob?.source) enableApply(config, extraJob.source, true, FIXED_TIME);
    if (withDescription) setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: FIXED_TIME });
    config.autoSubmit.dailyCap = 3;
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = FIXED_TIME;
  });
  const profilesDoc = readDocument(home, 'profiles');
  updateDocument(home, 'jobs', (doc) => {
    const sourceId = jobId.split(':')[1] || '4000000001';
    const entry = {
      id: jobId,
      source: 'linkedin',
      sourceId,
      url: `https://www.linkedin.com/jobs/view/${sourceId}/`,
      title: 'Backend Engineer',
      company: 'Acme',
      location: 'Remote',
      easyApply,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    if (withDescription) {
      writeJobDescription(home, entry, 'Backend Python engineer building distributed services.', { source: 'detail-page', now: FIXED_TIME });
    }
    entry.cvDecision = buildCvDecisionRecord(
      home,
      profilesDoc,
      entry,
      {
        action: 'use',
        cvId,
        profileId: 'backend',
        overlapPercent: 100,
        jobTags: ['Backend', 'Python'],
        jobTagSource: 'input',
        matchedTags: ['Backend', 'Python'],
        matchedSkills: ['Python'],
        matchedRoles: ['Backend'],
        missingTags: [],
        missingSkills: [],
      },
      FIXED_TIME,
    );
    doc.jobs[jobId] = entry;
    if (extraJob) {
      if (withDescription) {
        writeJobDescription(home, extraJob, 'Backend Python engineer building distributed services.', { source: 'board-api', now: FIXED_TIME });
      }
      extraJob.cvDecision = buildCvDecisionRecord(
        home,
        profilesDoc,
        extraJob,
        {
          action: 'use',
          cvId,
          profileId: 'backend',
          overlapPercent: 100,
          jobTags: ['Backend', 'Python'],
          jobTagSource: 'input',
          matchedTags: ['Backend', 'Python'],
          matchedSkills: ['Python'],
          matchedRoles: ['Backend'],
          missingTags: [],
          missingSkills: [],
        },
        FIXED_TIME,
      );
      doc.jobs[extraJob.id] = extraJob;
    }
  });
  bindApplicationsAccount(home, { account: { email: 'alex@example.com' } }, { now: FIXED_TIME });
  if (withCompleteForm || withPartialForm) {
    const sourceId = jobId.split(':')[1] || '4000000001';
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: `https://www.linkedin.com/jobs/view/${sourceId}/`,
      readFrom: `https://www.linkedin.com/jobs/view/${sourceId}/`,
      fetchedAt: APPLY_NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: {
        state: withCompleteForm ? 'complete' : 'partial',
        complete: withCompleteForm,
        needs: withCompleteForm ? null : 'needs-cv',
        step: { current: withCompleteForm ? 2 : 1, total: 2 },
        unsavable: false,
        updatedAt: APPLY_NOW,
        completedAt: withCompleteForm ? APPLY_NOW : null,
      },
    });
  }
  return { home, jobId, cvId };
}

function makeLinkedInModels(pdfName, url = 'https://www.linkedin.com/jobs/view/4000000001/') {
  const reviewModel = {
    url,
    sensitiveInputs: 0,
    challenge: false,
    otherDialogs: [],
    alerts: [],
    dialog: {
      final: true,
      review: true,
      pageKey: 'review',
      heading: 'Review your application',
      pages: '100%',
      contact: { email: { onScreen: 'alex@example.com' }, phoneCountry: { onScreen: 'Vietnam (+84)' }, phone: { onScreen: '123456789' } },
      resume: null,
      questions: [],
      errors: [],
      follow: { checked: false },
      text: `alex@example.com ${pdfName}`,
      footer: [{ text: 'Submit application', ref: 'e9', disabled: false }],
    },
  };
  const makeBrowserFactory = ({ onOpen, onRead, onPress, onUpload } = {}) => {
    let opens = 0;
    let closes = 0;
    let discards = 0;
    return () => {
      let step = 0;
      let uploaded = false;
      return {
        open() {
          opens += 1;
          onOpen?.(opens);
        },
        close() {
          closes += 1;
        },
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {
          discards += 1;
        },
        wasClicked: () => false,
        installUploadHook() {},
        uploadTargets: () => 1,
        upload() {
          onUpload?.();
          uploaded = true;
        },
        press(ref, action) {
          onPress?.(ref, action);
          if (ref === 'e8') step = 1;
        },
        pageState: () => ({ state: 'ok', reason: 'ok', url }),
        read: () => {
          onRead?.(step, opens);
          return step === 0
            ? {
                url,
                sensitiveInputs: 0,
                challenge: false,
                otherDialogs: [],
                alerts: [],
                dialog: {
                  final: false,
                  review: false,
                  pageKey: 'step-0',
                  heading: 'Resume',
                  pages: '50%',
                  contact: { email: { onScreen: 'alex@example.com' }, phoneCountry: { onScreen: 'Vietnam (+84)' }, phone: { onScreen: '123456789' } },
                  resume: { rows: uploaded ? [{ id: 'r1', name: pdfName, checked: true }] : [] },
                  uploadRef: 'e5',
                  questions: [],
                  errors: [],
                  follow: null,
                  text: `alex@example.com ${pdfName}`,
                  footer: [{ text: 'Review', ref: 'e8', disabled: false }],
                },
              }
            : reviewModel;
        },
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      };
    };
  };
  return { reviewModel, makeBrowserFactory };
}

test('apply-run readLinkedIn and linkedinOutcomeNow stop on rate-limited and network-unreachable before browser.read()', (t) => {
  const { home: baseHome, jobId } = setupLinkedInApplyHome(t);
  const basePlan = prepareApply(baseHome, jobId, { now: APPLY_NOW, timeZone: TZ });
  assert.equal(basePlan.ready, true);

  for (const state of ['rate-limited', 'network-unreachable']) {
    const { home } = setupLinkedInApplyHome(t);
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    let readCalled = false;
    let opens = 0;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => ({
        open() {
          opens += 1;
        },
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => false,
        pageState: () => ({ state, reason: `stopped: ${state}`, url: 'https://www.linkedin.com/jobs/view/4000000001/' }),
        read() {
          readCalled = true;
          throw new Error('read() must not be called on non-ok pageState');
        },
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    });
    assert.equal(readCalled, false);
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, state === 'rate-limited' ? 'limit' : 'error');
    const access = readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ });
    if (state === 'network-unreachable') {
      assert.equal(opens, INITIAL_NETWORK_RETRY_MAX + 1);
      assert.deepEqual(sleeps, INITIAL_NETWORK_RETRY_DELAYS_MS);
      assert.equal(access.pageLoads.used, 0);
      assert.equal(access.rest.active, true);
      assert.equal(access.rest.kind, CASE_NETWORK);
      assert.equal(FORBIDDEN_ADVICE.test(`${res.reason} ${res.next}`), false);
    } else {
      assert.equal(opens, 1);
      assert.deepEqual(sleeps, []);
      assert.equal(access.pageLoads.used, 1);
      assert.equal(access.rest.active, true);
      assert.equal(access.rest.kind, CASE_REFUSED);
      assert.equal(FORBIDDEN_ADVICE.test(`${res.reason} ${res.next}`), false);
    }
  }

  const { home: sendHome } = setupLinkedInApplyHome(t);
  const prepPlan = prepareApply(sendHome, jobId, { now: APPLY_NOW, timeZone: TZ });
  const pdfName = prepPlan.pdf.name;
  const { reviewModel, makeBrowserFactory } = makeLinkedInModels(pdfName);
  const readRes = fillApply(sendHome, jobId, {
    now: APPLY_NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    sleep: () => {},
    linkedinBrowserFactory: makeBrowserFactory(),
  });
  assert.equal(readRes.kind, 'read', JSON.stringify(readRes));
  prepareApply(sendHome, jobId, { now: APPLY_NOW, timeZone: TZ });
  const fillRes = fillApply(sendHome, jobId, {
    now: APPLY_NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    sleep: () => {},
    linkedinBrowserFactory: makeBrowserFactory(),
  });
  assert.equal(fillRes.outcome, 'review', JSON.stringify(fillRes));
  let submitted = false;
  let postSubmitReadCalled = false;
  const sendRes = sendApply(sendHome, jobId, {
    token: fillRes.sendToken,
    account: { email: 'alex@example.com' },
    now: APPLY_NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    browserFactory: () => {
      throw new Error('unused');
    },
    linkedinBrowserFactory: () => ({
      open() {},
      close() {},
      wait() {},
      resetProfile() {},
      removeProfile() {},
      discardAndClose() {},
      wasClicked: () => submitted,
      checkConnection: () => ({ ok: true, status: 200 }),
      pageState: () => (submitted ? { state: 'rate-limited', reason: 'HTTP 429', url: reviewModel.url } : { state: 'ok', reason: 'ok', url: reviewModel.url }),
      read: () => {
        if (submitted) {
          postSubmitReadCalled = true;
          throw new Error('read() must not be called on rate-limited post-submit pageState');
        }
        return reviewModel;
      },
      submit() {
        submitted = true;
      },
      reviewShots: () => ['review-1.png'],
      stopShot: () => null,
    }),
  });
  assert.equal(submitted, true);
  assert.equal(postSubmitReadCalled, false);
  assert.equal(sendRes.outcome, 'unconfirmed');
  assert.equal(sendRes.kind, 'limit');
  assert.equal(sendRes.case, CASE_REFUSED);
  assert.equal(readLinkedInAccess(sendHome, { now: APPLY_NOW, timeZone: TZ }).rest.kind, CASE_REFUSED);
});

test('LinkedIn Easy Apply pre-start rest and remaining-pages gate (1 for complete, 2 for unread/partial, 0 for send)', (t) => {
  // Active rest blocks prepareApply and fillApply
  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInRest(l, classifyLinkedInIssue({ httpStatus: 429 }), { now: APPLY_NOW, timeZone: TZ }));
    const blockedPrep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(blockedPrep.ready, false);
    assert.match(blockedPrep.gates.find((g) => g.gate === 'limits').reason, /resting until/);

    resumeLinkedInRest(readDocument(home, 'pending').limits, { mode: 'opened-linkedin', now: APPLY_NOW, timeZone: TZ });
    updateLinkedInAccess(home, (l) => resumeLinkedInRest(l, { mode: 'opened-linkedin', now: APPLY_NOW, timeZone: TZ }));
    const okPrep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(okPrep.ready, true);

    updateLinkedInAccess(home, (l) => recordLinkedInRest(l, classifyLinkedInIssue({ error: new BrowserError('net::ERR_CONNECTION_RESET') }), { now: APPLY_NOW, timeZone: TZ }));
    assert.throws(
      () => fillApply(home, jobId, { now: APPLY_NOW, timeZone: TZ, limits: FAST_LIMITS, sleep: () => {}, linkedinBrowserFactory: () => { throw new Error('must not open'); } }),
      /resting until/,
    );
  }

  // 29/30 used: unread and partial forms block (need 2), complete form passes (needs 1) and send succeeds at 30/30
  for (const opts of [{}, { withPartialForm: true }]) {
    const { home, jobId } = setupLinkedInApplyHome(t, opts);
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    assert.throws(
      () => fillApply(home, jobId, { now: APPLY_NOW, timeZone: TZ, limits: FAST_LIMITS, sleep: () => {}, linkedinBrowserFactory: () => { throw new Error('must not open'); } }),
      /needs at least 2/,
    );
    const blockedPrep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(blockedPrep.ready, false);
    assert.match(blockedPrep.gates.find((g) => g.gate === 'limits').reason, /Only 1 of today's cautious limit of 30 LinkedIn page loads remain.*needs at least 2/);
  }

  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    const prep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(prep.ready, true, JSON.stringify(prep.gates));
    const { reviewModel, makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
    const filled = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: () => {},
      linkedinBrowserFactory: makeBrowserFactory(),
    });
    assert.equal(filled.outcome, 'review');
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).pageLoads.used, 30);

    let sentSubmitted = false;
    const sent = sendApply(home, jobId, {
      token: filled.sendToken,
      account: { email: 'alex@example.com' },
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: () => ({
        open() {},
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => sentSubmitted,
        checkConnection: () => ({ ok: true, status: 200 }),
        pageState: () => ({ state: 'ok', reason: 'ok', url: reviewModel.url }),
        read: () => (sentSubmitted
          ? { url: reviewModel.url, sensitiveInputs: 0, challenge: false, otherDialogs: [], alerts: [], toasts: ['Your application was sent to Acme!'], dialog: null, applied: true }
          : reviewModel),
        submit() { sentSubmitted = true; },
        screenshot() {},
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    });
    assert.equal(sent.outcome, 'sent');
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).pageLoads.used, 30);

    // 30/30 blocks even complete form
    const { home: fullHome, jobId: fullJob } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(fullHome, (l) => recordLinkedInPageLoads(l, 30, APPLY_NOW));
    const zeroPrep = prepareApply(fullHome, fullJob, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(zeroPrep.ready, false);
    assert.match(zeroPrep.gates.find((g) => g.gate === 'limits').reason, /Today's cautious limit of 30 LinkedIn page loads is used up/);
  }
});

test('LinkedIn open-page initial drops recover (1,2,4,8s) with one resetProfile, and never retry past 30/day after loaded read failure', (t) => {
  // Recovery after 3 transient BrowserErrors resets profile once, closes 0 times, charges 1, and clears preserved rest streak
  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    const prep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    updateLinkedInAccess(home, (l) => {
      recordLinkedInRest(l, classifyLinkedInIssue({ error: new BrowserError('net::ERR_CONNECTION_RESET') }), { now: APPLY_NOW, timeZone: TZ });
      resumeLinkedInRest(l, { mode: 'network-changed', now: APPLY_NOW, timeZone: TZ });
    });
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).rest.streak, 1);

    const { makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
    let opens = 0;
    let resets = 0;
    let closes = 0;
    const sleeps = [];
    const baseFactory = makeBrowserFactory({
      onOpen(n) {
        opens = n;
        if (n <= 3) throw new BrowserError('net::ERR_CONNECTION_RESET');
      },
    });
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => {
        const b = baseFactory();
        return {
          ...b,
          resetProfile() {
            resets += 1;
            b.resetProfile();
          },
          close() {
            closes += 1;
            b.close();
          },
        };
      },
    });
    assert.equal(res.outcome, 'review');
    assert.equal(opens, 4);
    assert.equal(resets, 1);
    assert.equal(closes, 0);
    assert.deepEqual(sleeps, [1000, 2000, 4000]);
    const access = readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(access.pageLoads.used, 1);
    assert.equal(access.rest.streak, 0);
    assert.equal(readOptionalDocument(home, 'pending').limits.linkedin.rest.clearedReason, 'successful-read');
  }

  // Starting at 29/30 with complete form: thrown open drops cost 0 so retries succeed on 3rd attempt (30/30)
  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    const prep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(prep.ready, true);
    const { makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
    let opens = 0;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: makeBrowserFactory({
        onOpen(n) {
          opens = n;
          if (n <= 2) throw new BrowserError('net::ERR_CONNECTION_RESET');
        },
      }),
    });
    assert.equal(res.outcome, 'review');
    assert.equal(opens, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).pageLoads.used, 30);
  }

  // Starting at 29/30 with complete form: actual page loads (30/30) then read() fails -> stops without retrying past 30
  {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    updateLinkedInAccess(home, (l) => recordLinkedInPageLoads(l, 29, APPLY_NOW));
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    let opens = 0;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => ({
        open() {
          opens += 1;
        },
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => false,
        pageState: () => ({ state: 'ok', reason: 'ok', url: 'https://www.linkedin.com/jobs/view/4000000001/' }),
        read() {
          throw new BrowserError('net::ERR_CONNECTION_RESET');
        },
        reviewShots: () => [],
        stopShot: () => null,
      }),
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'error');
    assert.equal(res.case, CASE_NETWORK);
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    const access = readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ });
    assert.equal(access.pageLoads.used, 30);
    assert.equal(access.rest.active, true);
    assert.equal(access.rest.kind, CASE_NETWORK);
  }
});

test('LinkedIn mid-form network drop never retries and records 30m rest', (t) => {
  const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
  const prep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
  const { makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
  let opens = 0;
  let closed = false;
  let discarded = false;
  const sleeps = [];
  const baseFactory = makeBrowserFactory({
    onOpen(n) { opens = n; },
    onUpload() { throw new BrowserError('net::ERR_CONNECTION_CLOSED'); },
  });
  const res = fillApply(home, jobId, {
    now: APPLY_NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    sleep: (ms) => sleeps.push(ms),
    linkedinBrowserFactory: () => {
      const b = baseFactory();
      return {
        ...b,
        close() { closed = true; },
        discardAndClose() { discarded = true; },
      };
    },
  });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'error');
  assert.equal(res.case, CASE_NETWORK);
  assert.equal(opens, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(closed, true);
  assert.equal(discarded, false);
  assert.equal(readApplyLock(home, APPLY_NOW), null);
  const access = readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ });
  assert.equal(access.rest.active, true);
  assert.equal(access.rest.kind, CASE_NETWORK);
  assert.equal(access.rest.sourceCommand, 'apply-fill');
});

test('LinkedIn handles all non-ok pageState values, HTTP 429/999 BrowserErrors, and pageNotice refusals without retrying', (t) => {
  const cases = [
    { label: 'rate-limited', pageState: { state: 'rate-limited', reason: 'HTTP 429', url: 'https://www.linkedin.com/jobs/view/4000000001/' }, kind: 'limit', expectedCase: CASE_REFUSED },
    { label: 'checkpoint', pageState: { state: 'checkpoint', reason: 'Checkpoint', url: 'https://www.linkedin.com/checkpoint/challenge/' }, kind: 'verification', expectedCase: CASE_REFUSED },
    { label: 'captcha', pageState: { state: 'captcha', reason: 'Captcha', url: 'https://www.linkedin.com/jobs/view/4000000001/' }, kind: 'captcha', expectedCase: CASE_REFUSED },
    { label: 'signed-out', pageState: { state: 'signed-out', reason: 'Sign in wall', url: 'https://www.linkedin.com/login' }, kind: 'sign-in', expectedCase: CASE_REFUSED },
    { label: 'off-site', pageState: { state: 'off-site', reason: 'Off site', url: 'https://example.com/' }, kind: 'host', expectedCase: null },
    { label: 'unknown', pageState: { state: 'unknown', reason: 'No cookie', url: 'https://www.linkedin.com/jobs/view/4000000001/' }, kind: 'sign-in', expectedCase: null },
    { label: 'http-429-err', openErr: new BrowserError('HTTP status 429 Too Many Requests'), kind: 'limit', expectedCase: CASE_REFUSED },
    { label: 'http-999-err', readErr: new BrowserError('HTTP status 999 Request Denied'), kind: 'limit', expectedCase: CASE_REFUSED },
    { label: 'notice-dialog', model: { url: 'https://www.linkedin.com/jobs/view/4000000001/', sensitiveInputs: 0, challenge: false, otherDialogs: [{ heading: 'Limit', text: 'You have reached a limit', isDiscardPrompt: false }], alerts: [], dialog: null }, kind: 'limit', expectedCase: CASE_REFUSED },
  ];

  for (const tc of cases) {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    assert.equal(prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ }).ready, true);
    let opens = 0;
    let closed = false;
    let discarded = false;
    const sleeps = [];
    const res = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: () => ({
        open() {
          opens += 1;
          if (tc.openErr) throw tc.openErr;
        },
        close() { closed = true; },
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() { discarded = true; },
        wasClicked: () => false,
        pageState: () => tc.pageState ?? { state: 'ok', reason: 'ok', url: 'https://www.linkedin.com/jobs/view/4000000001/' },
        read() {
          if (tc.readErr) throw tc.readErr;
          return tc.model;
        },
        reviewShots: () => [],
        stopShot: () => null,
      }),
    });
    assert.equal(res.outcome, 'stopped', tc.label);
    assert.equal(res.kind, tc.kind, tc.label);
    assert.equal(opens, 1, tc.label);
    assert.deepEqual(sleeps, [], tc.label);
    if (tc.expectedCase === CASE_REFUSED) {
      assert.equal(closed, true, tc.label);
      assert.equal(discarded, false, tc.label);
      assert.equal(res.case, CASE_REFUSED, tc.label);
      const access = readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ });
      assert.equal(access.rest.active, true, tc.label);
      assert.equal(access.rest.kind, CASE_REFUSED, tc.label);
      assert.equal(Date.parse(access.rest.until) - Date.parse(APPLY_NOW), REFUSED_REST_BASE_MS, tc.label);
    }
  }
});

test('sendLinkedIn post-submit never retries on BrowserError or non-ok pageState, keeps pending, keeps inboxAction null, and records rest', (t) => {
  const prepReview = (home, jobId) => {
    const prep = prepareApply(home, jobId, { now: APPLY_NOW, timeZone: TZ });
    const { reviewModel, makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
    const fillRes = fillApply(home, jobId, {
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: () => {},
      linkedinBrowserFactory: makeBrowserFactory(),
    });
    assert.equal(fillRes.outcome, 'review');
    return { prep, fillRes, reviewModel };
  };

  // Post-click submit throws BrowserError (network drop and HTTP 429) -> skips awaitLinkedInOutcome polling
  for (const scenario of [
    { err: new BrowserError('net::ERR_CONNECTION_CLOSED'), expectedCase: CASE_NETWORK, expectedKind: 'error' },
    { err: new BrowserError('HTTP 429 Too Many Requests'), expectedCase: CASE_REFUSED, expectedKind: 'limit' },
  ]) {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true, withDescription: true });
    const planPush = planInboxPush(home, { account: { account: { email: 'alex@example.com' } }, jobIds: [jobId], prepare: true, now: APPLY_NOW });
    const pushed = { job: { id: 'app-li-1', externalJobKey: jobId, inboxState: 'prepared', inboxRevision: 'rev-1' } };
    recordInboxPush(home, jobId, { account: { account: { email: 'alex@example.com' } }, result: pushed, materialHash: planPush.calls[0].materialHash, now: APPLY_NOW });
    const detail = {
      account: { email: 'alex@example.com' },
      job: {
        id: 'app-li-1',
        externalJobKey: jobId,
        inboxState: 'approved',
        inboxRevision: 'rev-2',
        jobTitle: 'Backend Engineer',
        company: 'Acme',
        jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
        workType: 'remote',
        description: 'Backend Python engineer building distributed services.',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        cvCurrentVersion: 1,
        cvDeleted: false,
        cvHasData: true,
        selectedAnswerIds: [],
        selectedAnswers: [],
      },
    };
    const listCvs = { account: { email: 'alex@example.com' }, cvs: [{ id: 'cv-backend-1', title: 'Backend CV', updatedAt: FIXED_TIME, version: 1 }] };
    const verified = verifyInboxApproval(home, jobId, { listCvs, detail, now: APPLY_NOW, timeZone: TZ });
    assert.equal(verified.valid, true, JSON.stringify(verified));

    const prepInbox = prepareApply(home, jobId, { inboxApproved: true, runId: 'run-post-1', now: APPLY_NOW, timeZone: TZ });
    const { reviewModel, makeBrowserFactory } = makeLinkedInModels(prepInbox.pdf.name);
    const fillRes = fillApply(home, jobId, {
      runId: 'run-post-1',
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: () => {},
      linkedinBrowserFactory: makeBrowserFactory(),
    });
    assert.equal(fillRes.outcome, 'review');

    recordInboxClaim(home, jobId, {
      account: { account: { email: 'alex@example.com' } },
      claim: { attemptId: 'att-1', job: { id: 'app-li-1', externalJobKey: jobId, inboxState: 'sending', inboxRevision: 'rev-3' } },
      now: APPLY_NOW,
      timeZone: TZ,
    });

    let clicked = false;
    let submitCalls = 0;
    let postPageStateCalls = 0;
    const sendRes = sendApply(home, jobId, {
      token: fillRes.sendToken,
      runId: 'run-post-1',
      account: { email: 'alex@example.com' },
      inboxClaim: { applicationId: 'app-li-1', attemptId: 'att-1', revision: 'rev-2' },
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: () => ({
        open() {},
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => clicked,
        checkConnection: () => ({ ok: true, status: 200 }),
        pageState: () => {
          if (clicked) postPageStateCalls += 1;
          return { state: 'ok', reason: 'ok', url: reviewModel.url };
        },
        read: () => reviewModel,
        submit() {
          submitCalls += 1;
          clicked = true;
          throw scenario.err;
        },
        screenshot() {},
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    });
    assert.equal(submitCalls, 1);
    assert.equal(postPageStateCalls, 0);
    assert.equal(sendRes.outcome, 'unconfirmed');
    assert.equal(sendRes.kind, scenario.expectedKind);
    assert.equal(sendRes.case, scenario.expectedCase);
    assert.equal(sendRes.inboxAction, null);
    assert.equal(listPending(home).pending.length, 1);
    const postPendingDoc = readOptionalDocument(home, 'pending');
    assert.equal(postPendingDoc.claims.length, 1);
    assert.equal(postPendingDoc.claims[0].status, 'submitted');
    assert.equal(postPendingDoc.claims[0].runId, 'run-post-1');
    abortApply(home, jobId, { now: APPLY_NOW, runId: 'run-post-1' });
    assert.equal(readOptionalDocument(home, 'pending').claims.length, 1);
    assert.throws(
      () => prepareApply(home, jobId, { runId: 'run-other-2', now: APPLY_NOW, timeZone: TZ }),
      /Another run already claimed the send/,
    );
    assert.match(sendRes.next, /never retry or resend/i);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).rest.kind, scenario.expectedCase);
    assert.equal(FORBIDDEN_ADVICE.test(`${sendRes.reason} ${sendRes.next}`), false);
  }

  // Post-submit pageState returns signed-out, checkpoint, captcha, rate-limited, or network-unreachable -> stops in 1 poll
  for (const postState of [
    { state: 'signed-out', expectedKind: 'sign-in', expectedCase: CASE_REFUSED },
    { state: 'checkpoint', expectedKind: 'verification', expectedCase: CASE_REFUSED },
    { state: 'captcha', expectedKind: 'captcha', expectedCase: CASE_REFUSED },
    { state: 'rate-limited', expectedKind: 'limit', expectedCase: CASE_REFUSED },
    { state: 'network-unreachable', expectedKind: 'error', expectedCase: CASE_NETWORK },
  ]) {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true });
    const { fillRes, reviewModel } = prepReview(home, jobId);
    let clicked = false;
    let postPolls = 0;
    let postReads = 0;
    const sendRes = sendApply(home, jobId, {
      token: fillRes.sendToken,
      account: { email: 'alex@example.com' },
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: () => ({
        open() {},
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => clicked,
        checkConnection: () => ({ ok: true, status: 200 }),
        pageState: () => {
          if (!clicked) return { state: 'ok', reason: 'ok', url: reviewModel.url };
          postPolls += 1;
          return { state: postState.state, reason: `post ${postState.state}`, url: reviewModel.url };
        },
        read: () => {
          if (clicked) postReads += 1;
          return reviewModel;
        },
        submit() { clicked = true; },
        screenshot() {},
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    });
    assert.equal(postPolls, 1, postState.state);
    assert.equal(postReads, 0, postState.state);
    assert.equal(sendRes.outcome, 'unconfirmed', postState.state);
    assert.equal(sendRes.kind, postState.expectedKind, postState.state);
    assert.equal(sendRes.case, postState.expectedCase, postState.state);
    assert.equal(listPending(home).pending.length, 1, postState.state);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).rest.kind, postState.expectedCase, postState.state);
  }
});

test('sendLinkedIn pre-submit notClicked on CASE_NETWORK or CASE_REFUSED skips failed-submit streak, records rest, and emits inboxAction failed', (t) => {
  for (const scenario of [
    { err: new BrowserError('net::ERR_CONNECTION_RESET'), expectedCase: CASE_NETWORK, expectedKind: 'error' },
    { err: new BrowserError('HTTP 429 Too Many Requests'), expectedCase: CASE_REFUSED, expectedKind: 'limit' },
  ]) {
    const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true, withDescription: true });
    const planPush = planInboxPush(home, { account: { account: { email: 'alex@example.com' } }, jobIds: [jobId], prepare: true, now: APPLY_NOW });
    recordInboxPush(home, jobId, {
      account: { account: { email: 'alex@example.com' } },
      result: { job: { id: 'app-li-pre-1', externalJobKey: jobId, inboxState: 'prepared', inboxRevision: 'rev-0' } },
      materialHash: planPush.calls[0].materialHash,
      now: APPLY_NOW,
    });
    verifyInboxApproval(home, jobId, {
      listCvs: { account: { email: 'alex@example.com' }, cvs: [{ id: 'cv-backend-1', title: 'Backend CV', updatedAt: FIXED_TIME, version: 1 }] },
      detail: {
        account: { email: 'alex@example.com' },
        job: {
          id: 'app-li-pre-1',
          externalJobKey: jobId,
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          jobTitle: 'Backend Engineer',
          company: 'Acme',
          jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
          workType: 'remote',
          description: 'Backend Python engineer building distributed services.',
          cvId: 'cv-backend-1',
          cvVersion: 1,
          cvCurrentVersion: 1,
          cvDeleted: false,
          cvHasData: true,
          selectedAnswerIds: [],
          selectedAnswers: [],
        },
      },
      now: APPLY_NOW,
      timeZone: TZ,
    });
    const prep = prepareApply(home, jobId, { inboxApproved: true, runId: 'run-pre-1', now: APPLY_NOW, timeZone: TZ });
    const { reviewModel, makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
    const fillRes = fillApply(home, jobId, {
      runId: 'run-pre-1',
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: () => {},
      linkedinBrowserFactory: makeBrowserFactory(),
    });
    assert.equal(fillRes.outcome, 'review');

    recordInboxClaim(home, jobId, {
      account: { account: { email: 'alex@example.com' } },
      claim: { attemptId: 'att-pre-1', job: { id: 'app-li-pre-1', externalJobKey: jobId, inboxState: 'sending', inboxRevision: 'rev-2' } },
      now: APPLY_NOW,
      timeZone: TZ,
    });

    let closed = false;
    const sendRes = sendApply(home, jobId, {
      token: fillRes.sendToken,
      runId: 'run-pre-1',
      account: { email: 'alex@example.com' },
      inboxClaim: { applicationId: 'app-li-pre-1', attemptId: 'att-pre-1', revision: 'rev-1' },
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: () => ({
        open() {},
        close() { closed = true; },
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => false,
        checkConnection: () => ({ ok: true, status: 200 }),
        pageState: () => ({ state: 'ok', reason: 'ok', url: reviewModel.url }),
        read: () => reviewModel,
        submit() { throw scenario.err; },
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    });
    assert.equal(closed, true);
    assert.equal(sendRes.outcome, 'stopped');
    assert.equal(sendRes.kind, scenario.expectedKind);
    assert.equal(sendRes.case, scenario.expectedCase);
    assert.deepEqual(
      sendRes.inboxAction,
      failedInboxAction(
        { applicationId: 'app-li-pre-1', attemptId: 'att-pre-1' },
        scenario.expectedCase === CASE_NETWORK
          ? SEND_FAILURE_REASONS['linkedin-connection']
          : SEND_FAILURE_REASONS['linkedin-limit'],
      ),
    );
    assert.equal(listPending(home).pending.length, 0);
    assert.deepEqual(readOptionalDocument(home, 'pending').claims, []);
    assert.equal(readApplyLock(home, APPLY_NOW), null);
    assert.equal(readOptionalDocument(home, 'pending').limits.streaks.failedSubmits, 0);
    assert.equal(readLinkedInAccess(home, { now: APPLY_NOW, timeZone: TZ }).rest.kind, scenario.expectedCase);
  }
});

test('CVBuilderKit inbox verify and claim block LinkedIn Easy Apply while resting, allow Greenhouse and handoffs, and unblock after resume', (t) => {
  const ghJob = {
    id: 'greenhouse:7001',
    source: 'greenhouse',
    sourceId: '7001',
    board: 'acme',
    region: 'us',
    url: 'https://job-boards.greenhouse.io/acme/jobs/7001',
    title: 'Backend Engineer',
    company: 'Acme',
    location: 'Remote',
    status: 'potential',
    selectedProfileId: 'backend',
    workType: 'remote',
    descriptionSha256: null,
    alternates: [],
  };
  const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true, withDescription: true, extraJob: ghJob });
  updateDocument(home, 'jobs', (doc) => {
    const ext = {
      id: 'linkedin:4000000002',
      source: 'linkedin',
      sourceId: '4000000002',
      url: 'https://www.linkedin.com/jobs/view/4000000002/',
      title: 'External LinkedIn Role',
      company: 'Acme',
      location: 'Remote',
      easyApply: false,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    writeJobDescription(home, ext, 'Backend Python engineer building distributed services.', { source: 'detail-page', now: FIXED_TIME });
    ext.cvDecision = buildCvDecisionRecord(
      home,
      readDocument(home, 'profiles'),
      ext,
      {
        action: 'use',
        cvId: 'cv-backend-1',
        profileId: 'backend',
        overlapPercent: 100,
        jobTags: ['Backend', 'Python'],
        jobTagSource: 'input',
        matchedTags: ['Backend', 'Python'],
        matchedSkills: ['Python'],
        matchedRoles: ['Backend'],
        missingTags: [],
        missingSkills: [],
      },
      FIXED_TIME,
    );
    doc.jobs[ext.id] = ext;
  });
  saveForm(home, ghJob.id, {
    source: 'greenhouse',
    board: 'acme',
    formUrl: ghJob.url,
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/7001?questions=true',
    page: { url: ghJob.url, region: 'us' },
    fetchedAt: APPLY_NOW,
    fields: [],
    standard: [],
    onScreenOnly: [],
  });

  const account = { account: { email: 'alex@example.com' } };
  const listCvs = { account: { email: 'alex@example.com' }, cvs: [{ id: 'cv-backend-1', title: 'Backend CV', updatedAt: FIXED_TIME, version: 1 }] };
  const pushAll = planInboxPush(home, { account, jobIds: [jobId, ghJob.id, 'linkedin:4000000002'], prepare: true, now: APPLY_NOW });
  assert.equal(pushAll.calls.length, 3);
  const byJob = new Map(pushAll.calls.map((c) => [c.jobId, c]));

  const makeDetail = (jId, appId, url, rev) => ({
    account: { email: 'alex@example.com' },
    job: {
      id: appId,
      externalJobKey: jId,
      inboxState: 'approved',
      inboxRevision: rev,
      jobTitle: readDocument(home, 'jobs').jobs[jId].title,
      company: 'Acme',
      jobUrl: url,
      workType: 'remote',
      description: 'Backend Python engineer building distributed services.',
      cvId: 'cv-backend-1',
      cvVersion: 1,
      cvCurrentVersion: 1,
      cvDeleted: false,
      cvHasData: true,
      selectedAnswerIds: [],
      selectedAnswers: [],
    },
  });

  for (const [jId, appId, rev] of [
    [jobId, 'app-li', 'rev-li-1'],
    [ghJob.id, 'app-gh', 'rev-gh-1'],
    ['linkedin:4000000002', 'app-ext', 'rev-ext-1'],
  ]) {
    recordInboxPush(
      home,
      jId,
      { account, result: { job: { id: appId, externalJobKey: jId, inboxState: 'prepared', inboxRevision: 'r0' } }, materialHash: byJob.get(jId).materialHash, now: APPLY_NOW },
    );
  }

  // Activate LinkedIn rest
  updateLinkedInAccess(home, (l) => recordLinkedInRest(l, classifyLinkedInIssue({ httpStatus: 429 }), { now: APPLY_NOW, timeZone: TZ }));

  const liBlocked = verifyInboxApproval(home, jobId, {
    listCvs,
    detail: makeDetail(jobId, 'app-li', 'https://www.linkedin.com/jobs/view/4000000001/', 'rev-li-1'),
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(liBlocked.valid, false);
  assert.equal(liBlocked.reprepare, false);
  assert.deepEqual(liBlocked.driftReasons, ['linkedin-rest']);
  assert.equal(liBlocked.consumeArgs, undefined);
  assert.equal(liBlocked.linkedinRest.active, true);

  assert.throws(
    () => recordInboxClaim(home, jobId, {
      account,
      claim: { attemptId: 'att-blocked', job: { id: 'app-li', externalJobKey: jobId, inboxState: 'sending', inboxRevision: 'rev-li-2' } },
      now: APPLY_NOW,
      timeZone: TZ,
    }),
    (err) => {
      assert.equal(err instanceof UserError, true);
      assert.deepEqual(
        err.inboxAction,
        failedInboxAction({ applicationId: 'app-li', attemptId: 'att-blocked' }, SEND_FAILURE_REASONS['linkedin-rest']),
      );
      return true;
    },
  );

  // Greenhouse and external handoff LinkedIn jobs are unaffected
  const ghOk = verifyInboxApproval(home, ghJob.id, {
    listCvs,
    detail: makeDetail(ghJob.id, 'app-gh', ghJob.url, 'rev-gh-1'),
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(ghOk.valid, true);
  assert.ok(ghOk.consumeArgs);

  const extOk = verifyInboxApproval(home, 'linkedin:4000000002', {
    listCvs,
    detail: makeDetail('linkedin:4000000002', 'app-ext', 'https://www.linkedin.com/jobs/view/4000000002/', 'rev-ext-1'),
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(extOk.valid, true);
  assert.equal(extOk.action, 'handoff');
  assert.ok(extOk.consumeArgs);
  const extClaimed = recordInboxClaim(home, 'linkedin:4000000002', {
    account,
    claim: { attemptId: 'att-ext', job: { id: 'app-ext', externalJobKey: 'linkedin:4000000002', inboxState: 'sending', inboxRevision: 'rev-ext-2' } },
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(extClaimed.inboxState, 'sending');

  // Post-handoff manual sync claim (attemptId: null in applications.json) is allowed even while resting
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000003'] = {
      id: 'linkedin:4000000003',
      source: 'linkedin',
      sourceId: '4000000003',
      url: 'https://www.linkedin.com/jobs/view/4000000003/',
      title: 'Manual LinkedIn Role',
      company: 'Acme',
      location: 'Remote',
      easyApply: true,
      status: 'applied',
      selectedProfileId: 'backend',
      workType: 'remote',
      alternates: [],
    };
  });
  updateDocument(home, 'applications', (apps) => {
    apps.applications.push({
      jobId: 'linkedin:4000000003',
      accountEmail: 'alex@example.com',
      source: 'linkedin',
      inbox: { applicationId: 'app-li-manual', attemptId: null },
    });
  });
  const postHandoffClaim = recordInboxClaim(home, 'linkedin:4000000003', {
    account,
    claim: { attemptId: 'att-manual', job: { id: 'app-li-manual', externalJobKey: 'linkedin:4000000003', inboxState: 'sending', inboxRevision: 'rev-m-2' } },
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(postHandoffClaim.attemptId, 'att-manual');

  // Clear rest -> verifyInboxApproval succeeds and returns consumeArgs
  updateLinkedInAccess(home, (l) => resumeLinkedInRest(l, { mode: 'opened-linkedin', now: APPLY_NOW, timeZone: TZ }));
  const liUnblocked = verifyInboxApproval(home, jobId, {
    listCvs,
    detail: makeDetail(jobId, 'app-li', 'https://www.linkedin.com/jobs/view/4000000001/', 'rev-li-1'),
    now: APPLY_NOW,
    timeZone: TZ,
  });
  assert.equal(liUnblocked.valid, true, JSON.stringify(liUnblocked));
  assert.deepEqual(liUnblocked.consumeArgs, { applicationId: 'app-li', revision: 'rev-li-1' });
});

test('reference docs contain no AGENT_BROWSER_ARGS or browser-flag/proxy/VPN/stealth recommendations and fix stale LinkedIn apply claim', () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  for (const rel of ['references/discovery.md', 'references/autopilot.md', 'references/applying.md', 'references/data-layout.md']) {
    const content = readFileSync(join(rootDir, rel), 'utf8');
    assert.equal(/AGENT_BROWSER_ARGS/i.test(content), false, `${rel} must not mention AGENT_BROWSER_ARGS`);
    for (const line of content.split('\n')) {
      if (FORBIDDEN_ADVICE.test(line)) {
        assert.match(line, /\bNever (?:suggest|use)\b/i, `${rel} recommends forbidden workaround: ${line}`);
      }
    }
  }
  const dataLayout = readFileSync(join(rootDir, 'references/data-layout.md'), 'utf8');
  assert.equal(/no LinkedIn apply flow/i.test(dataLayout), false);
});

test('sendLinkedIn post-click confirmed recording failure sets err.inboxAction to null', (t) => {
  const { home, jobId } = setupLinkedInApplyHome(t, { withCompleteForm: true, withDescription: true });
  const planPush = planInboxPush(home, { account: { account: { email: 'alex@example.com' } }, jobIds: [jobId], prepare: true, now: APPLY_NOW });
  recordInboxPush(home, jobId, {
    account: { account: { email: 'alex@example.com' } },
    result: { job: { id: 'app-li-post-err', externalJobKey: jobId, inboxState: 'prepared', inboxRevision: 'rev-0' } },
    materialHash: planPush.calls[0].materialHash,
    now: APPLY_NOW,
  });
  verifyInboxApproval(home, jobId, {
    listCvs: { account: { email: 'alex@example.com' }, cvs: [{ id: 'cv-backend-1', title: 'Backend CV', updatedAt: FIXED_TIME, version: 1 }] },
    detail: {
      account: { email: 'alex@example.com' },
      job: {
        id: 'app-li-post-err',
        externalJobKey: jobId,
        inboxState: 'approved',
        inboxRevision: 'rev-1',
        jobTitle: 'Backend Engineer',
        company: 'Acme',
        jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
        workType: 'remote',
        description: 'Backend Python engineer building distributed services.',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        cvCurrentVersion: 1,
        cvDeleted: false,
        cvHasData: true,
        selectedAnswerIds: [],
        selectedAnswers: [],
      },
    },
    now: APPLY_NOW,
    timeZone: TZ,
  });
  const prep = prepareApply(home, jobId, { inboxApproved: true, runId: 'run-post-err', now: APPLY_NOW, timeZone: TZ });
  const { reviewModel, makeBrowserFactory } = makeLinkedInModels(prep.pdf.name);
  const fillRes = fillApply(home, jobId, {
    runId: 'run-post-err',
    now: APPLY_NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    sleep: () => {},
    linkedinBrowserFactory: makeBrowserFactory(),
  });
  assert.equal(fillRes.outcome, 'review');

  recordInboxClaim(home, jobId, {
    account: { account: { email: 'alex@example.com' } },
    claim: { attemptId: 'att-post-err', job: { id: 'app-li-post-err', externalJobKey: jobId, inboxState: 'sending', inboxRevision: 'rev-2' } },
    now: APPLY_NOW,
    timeZone: TZ,
  });

  let clicked = false;
  const confirmedModel = {
    url: reviewModel.url,
    dialog: null,
    applied: true,
    topText: 'Applied',
    toasts: ['Your application was sent to Acme!'],
    alerts: [],
    otherDialogs: [],
  };

  assert.throws(
    () => sendApply(home, jobId, {
      token: fillRes.sendToken,
      runId: 'run-post-err',
      account: { email: 'alex@example.com' },
      inboxClaim: { applicationId: 'app-li-post-err', attemptId: 'att-post-err', revision: 'rev-1' },
      now: APPLY_NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: () => ({
        open() {},
        close() {},
        wait() {},
        resetProfile() {},
        removeProfile() {},
        discardAndClose() {},
        wasClicked: () => clicked,
        checkConnection: () => ({ ok: true, status: 200 }),
        pageState: () => ({ state: 'ok', reason: 'ok', url: reviewModel.url }),
        read: () => (clicked ? confirmedModel : reviewModel),
        submit() {
          clicked = true;
          writeFileSync(join(home, 'applications.json'), '{broken-json');
        },
        screenshot() {},
        reviewShots: () => ['review-1.png'],
        stopShot: () => null,
      }),
    }),
    (err) => {
      assert.equal(err instanceof UserError, true);
      assert.equal(err.inboxAction, null);
      return true;
    },
  );
});
