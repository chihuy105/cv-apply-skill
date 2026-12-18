import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowance, nextAllowanceAt, normalizeLimits } from '../scripts/lib/apply-limits.mjs';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { fillApply, sendApply } from '../scripts/lib/apply-run.mjs';
import { checkReachable, preflightAutopilot } from '../scripts/lib/autopilot.mjs';
import { ingestChromeDetails, ingestChromeRun, planChromeDetails, planChromeRun, readChecksum } from '../scripts/lib/chrome.mjs';
import { BrowserError, discover } from '../scripts/lib/discover.mjs';
import { readDetailPages } from '../scripts/lib/linkedin-detail.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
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
  hasSessionCookie,
  linkedinPageBudgetStatus,
  linkedinRestStatus,
  readLinkedInAccess,
  recordLinkedInPageLoads,
  recordLinkedInRest,
  resumeLinkedInRest,
  updateLinkedInAccess,
} from '../scripts/lib/linkedin-guard.mjs';
import { bindApplicationsAccount } from '../scripts/lib/applications.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { MIN_AGENT_BROWSER, addBoard, enableApply, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';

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
    { error: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) },
    { error: new BrowserError('agent-browser open failed: timed out after 60000 ms') },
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
    { httpStatus: 429 },
    { httpStatus: 999 },
    { error: new BrowserError('HTTP 429 Too Many Requests') },
    { title: '999 Request denied' },
    { url: 'https://www.linkedin.com/login' },
    { url: 'https://www.linkedin.com/checkpoint/challenge/AgF' },
    { url: 'https://www.linkedin.com/feed/', title: 'Security check' },
    { notice: { kind: 'limit', record: 'limit', reason: 'You reached the limit.' } },
    { notice: { kind: 'unusual-activity', record: 'unusual-activity', reason: 'Unusual activity detected.' } },
  ];
  for (const input of refusedCases) {
    const issue = classifyLinkedInIssue(input);
    assert.equal(issue?.case, CASE_REFUSED, JSON.stringify(input));
    assert.equal(issue?.retryable, false);
  }

  assert.equal(classifyLinkedInIssue({ error: new BrowserError('SingletonLock: profile is already in use') }), null);
  assert.equal(classifyLinkedInIssue({ error: new BrowserError('the browser profile folder /tmp/p is already open in another agent-browser window') }), null);
  assert.equal(classifyLinkedInIssue({ error: Object.assign(new Error('spawn agent-browser ENOENT'), { code: 'ENOENT' }) }), null);
  assert.equal(classifyLinkedInIssue({ error: new UserError('timed out after 60000 ms') }), null);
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

test('discover retries transient Case 1 twice (>=30s) and clears rest streak on recovery', async (t) => {
  const home = setupDiscoverHome(t);
  let opens = 0;
  const sleeps = [];
  const browserFactory = () => ({
    close() {},
    open() {
      opens += 1;
      if (opens <= 2) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
    },
    url() {
      return 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote';
    },
    title() {
      return 'Jobs | LinkedIn';
    },
    cookies() {
      return VALID_COOKIES;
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
  assert.equal(sleeps.filter((ms) => ms === NETWORK_RETRY_DELAY_MS).length, 2);
  const access = readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ });
  assert.equal(access.rest.active, false);
  assert.equal(access.rest.streak, 0);
  assert.equal(access.pageLoads.used, 4);
  assert.equal(access.discoveryGap.lastDiscoveryAt, FIXED_TIME);
});

test('discover stops Case 1 after 2 retries, saves 30m rest, keeps Greenhouse running, and gates multi-source vs LinkedIn-only', async (t) => {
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
  const sleeps = [];
  const failingFactory = () => ({
    close() {},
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
    fetchImpl: fakeGreenhouseFetch(),
    sleep: async (ms) => sleeps.push(ms),
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
    timeZone: TZ,
  });

  assert.equal(openCalls, NETWORK_RETRY_MAX + 1);
  assert.equal(sleeps.filter((ms) => ms === NETWORK_RETRY_DELAY_MS).length, 2);
  assert.equal(first.summary.sources[0].status, 'error');
  assert.equal(first.summary.sources[1].status, 'ok');
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000099'].status, 'new');
  assert.equal(FORBIDDEN_ADVICE.test(first.summary.sources[0].reason), false);

  const access = readLinkedInAccess(home, { now: FIXED_TIME, timeZone: TZ });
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
    openPage: () => {
      retryCalls += 1;
      throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
    },
    isBrowserError: (err) => err instanceof BrowserError,
    canOpenPage: () => ({ ok: usedInDetail < 30, reason: 'daily limit reached' }),
    onOpenPage: () => {
      usedInDetail += 1;
    },
    sleep: async () => {},
    now: () => 0,
  });
  assert.equal(retryCalls, 1);
  assert.equal(detailRetryResult.reason, 'daily limit reached');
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

test('apply-run readLinkedIn and linkedinOutcomeNow stop on rate-limited and network-unreachable before browser.read()', (t) => {
  const cvId = 'cv-backend-1';
  const jobId = 'linkedin:4000000001';
  const setupApplyHome = () => {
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
      config.autoSubmit.dailyCap = 3;
      config.browser.profileDir = 'browser-profile';
      config.browser.signedInAt = FIXED_TIME;
    });
    updateDocument(home, 'jobs', (doc) => {
      const entry = {
        id: jobId,
        source: 'linkedin',
        sourceId: '4000000001',
        url: 'https://www.linkedin.com/jobs/view/4000000001/',
        title: 'Backend Engineer',
        company: 'Acme',
        location: 'Remote',
        easyApply: true,
        status: 'potential',
        selectedProfileId: 'backend',
        workType: 'remote',
        descriptionSha256: null,
        alternates: [],
      };
      entry.cvDecision = buildCvDecisionRecord(
        home,
        readDocument(home, 'profiles'),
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
    });
    bindApplicationsAccount(home, { account: { email: 'alex@example.com' } }, { now: FIXED_TIME });
    const plan = prepareApply(home, jobId, { now: '2026-12-10T03:00:00.000Z', timeZone: TZ });
    assert.equal(plan.ready, true);
    return home;
  };

  for (const state of ['rate-limited', 'network-unreachable']) {
    const home = setupApplyHome();
    let readCalled = false;
    const res = fillApply(home, jobId, {
      now: '2026-12-10T03:00:00.000Z',
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      linkedinBrowserFactory: () => ({
        open() {},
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
  }

  const sendHome = setupApplyHome();
  const prepPlan = prepareApply(sendHome, jobId, { now: '2026-12-10T03:00:00.000Z', timeZone: TZ });
  const pdfName = prepPlan.pdf.name;
  const reviewModel = {
    url: 'https://www.linkedin.com/jobs/view/4000000001/',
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
  const makeReviewBrowser = () => {
    let step = 0;
    let uploaded = false;
    return {
      open() {},
      close() {},
      wait() {},
      resetProfile() {},
      removeProfile() {},
      discardAndClose() {},
      wasClicked: () => false,
      installUploadHook() {},
      uploadTargets: () => 1,
      upload() {
        uploaded = true;
      },
      press(ref) {
        if (ref === 'e8') step = 1;
      },
      pageState: () => ({ state: 'ok', reason: 'ok', url: reviewModel.url }),
      read: () =>
        step === 0
          ? {
              url: reviewModel.url,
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
          : reviewModel,
      reviewShots: () => ['review-1.png'],
      stopShot: () => null,
    };
  };
  const readRes = fillApply(sendHome, jobId, {
    now: '2026-12-10T03:00:00.000Z',
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    linkedinBrowserFactory: makeReviewBrowser,
  });
  assert.equal(readRes.kind, 'read', JSON.stringify(readRes));
  prepareApply(sendHome, jobId, { now: '2026-12-10T03:00:00.000Z', timeZone: TZ });
  const fillRes = fillApply(sendHome, jobId, {
    now: '2026-12-10T03:00:00.000Z',
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    linkedinBrowserFactory: makeReviewBrowser,
  });
  assert.equal(fillRes.outcome, 'review', JSON.stringify(fillRes));
  let submitted = false;
  let postSubmitReadCalled = false;
  const sendRes = sendApply(sendHome, jobId, {
    token: fillRes.sendToken,
    account: { email: 'alex@example.com' },
    now: '2026-12-10T03:00:00.000Z',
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
});
