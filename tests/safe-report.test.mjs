import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, buildMcpPayload } from '../scripts/lib/applications.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import {
  BrowserError,
  createAgentBrowserCall,
  newRunSummary,
  recordPage,
  rewriteRunSummary,
  runDiscovery,
  writeRunSummary,
} from '../scripts/lib/discover.mjs';
import { planInboxPush } from '../scripts/lib/inbox.mjs';
import { formatRunMarkdown } from '../scripts/lib/jobs.mjs';
import {
  safeBrowserErrorDetail,
  safeCliError,
  safeErrorText,
  safeJobId,
  safeJobUrl,
  safeReportText,
  safeReportUrl,
  safeSearchUrl,
  safeWallLabel,
  sanitizeFallbackEvidence,
  sanitizeRunSummary,
} from '../scripts/lib/safe-report.mjs';
import { setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { openSignInLink } from '../scripts/lib/sign-in-link.mjs';
import { hashId } from '../scripts/lib/sources.mjs';
import { UserError, initHome, updateDocument } from '../scripts/lib/store.mjs';
import {
  classifyVnWall,
  finishCheckWindow,
  openCheckWindow,
  parseEvidence,
  readItviecDetails,
  readVnSource,
} from '../scripts/lib/vn-boards.mjs';
import { writeRecorder } from './helpers/opener.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const itviecHtml = readFileSync(new URL('./fixtures/itviec-search.html', import.meta.url), 'utf8');
const itviecChallengeHtml = readFileSync(new URL('./fixtures/itviec-challenge.html', import.meta.url), 'utf8');
const itviecDetailHtml = `
<html>
<head>
  <title>Senior React Developer | ITviec</title>
  <link rel="canonical" href="https://itviec.com/it-jobs/senior-react-developer-example-tech-1234">
</head>
<body>
  <main>
    <div class="job-header-info"><h1>Senior React Developer</h1><div class="d-inline-block">Hybrid</div></div>
    <section class="job-description">
      <h2>Job description</h2>
      <p>Build web applications using React, TypeScript and GraphQL. Collaborate closely with backend engineers and write reliable services.</p>
    </section>
  </main>
</body>
</html>
`;

const SECRET_TOKEN = 'SECRET_MARKER_TOKEN_9X7Q';
const SECRET_COOKIE = 'SECRET_MARKER_COOKIE_4M2P';
const SECRET_QUERY = 'SECRET_MARKER_QUERY_8K5R';
const SECRET_TITLE = 'SECRET_MARKER_TITLE_3W9Z';
const SECRET_ERR = 'SECRET_MARKER_ERR_6V1N';
const ALL_MARKERS = [SECRET_TOKEN, SECRET_COOKIE, SECRET_QUERY, SECRET_TITLE, SECRET_ERR];

function assertNoSecrets(value, label = 'output') {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const marker of ALL_MARKERS) {
    assert.equal(text.includes(marker), false, `${label} leaked ${marker}`);
  }
}

function makeTmp(t, prefix = 'cv-apply-safe-report-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeFetchRobots(text = 'User-agent: *\nAllow: /\n') {
  return async () => new Response(text, { status: 200, headers: { 'content-type': 'text/plain' } });
}

test('1. unit allowlist helpers validate IDs, canonicalize URLs, scrub secrets, and sanitize summaries', () => {
  assert.equal(safeJobId(' linkedin:4100000001 '), 'linkedin:4100000001');
  assert.equal(safeJobId('lever:6ed76ce8-4156-4b60-b120-403538bd66cd'), 'lever:6ed76ce8-4156-4b60-b120-403538bd66cd');
  assert.equal(safeJobId('itviec:abc_123'), 'itviec:abc_123');
  assert.equal(safeJobId('topdev:12345'), 'topdev:12345');
  assert.equal(safeJobId('unknown:123'), null);
  assert.equal(safeJobId('linkedin:-bad'), null);
  assert.equal(safeJobId(`linkedin:${SECRET_TOKEN}`), 'linkedin:SECRET_MARKER_TOKEN_9X7Q');
  assert.equal(safeJobId(`https://evil.example/${SECRET_TOKEN}`), null);
  assert.equal(safeJobId(`linkedin:${'a'.repeat(65)}`), null);
  assert.equal(safeJobId(null), null);

  assert.equal(
    safeJobUrl(`https://www.linkedin.com/jobs/view/4100000001/?tracking=${SECRET_QUERY}#${SECRET_TOKEN}`),
    'https://www.linkedin.com/jobs/view/4100000001/',
  );
  assert.equal(
    safeJobUrl(`https://itviec.com/it-jobs/backend-dev-1234?ref=${SECRET_QUERY}#${SECRET_TOKEN}`),
    'https://itviec.com/it-jobs/backend-dev-1234',
  );
  assert.equal(
    safeJobUrl(`https://topdev.vn/detail-jobs/react-dev-12345?utm_source=x&secret=${SECRET_QUERY}`),
    null,
  );
  assert.equal(
    safeJobUrl(`https://topdev.vn/detail-jobs/react-dev-12345?utm_source=x&secret=${SECRET_QUERY}`, { allowManual: true }),
    'https://topdev.vn/detail-jobs/react-dev-12345',
  );
  assert.equal(
    safeJobUrl(`https://job-boards.greenhouse.io/acme/jobs/987654?token=${SECRET_TOKEN}`),
    'https://job-boards.greenhouse.io/acme/jobs/987654',
  );
  assert.equal(
    safeJobUrl(`https://boards.greenhouse.io/embed/job_app?token=555666&secret=${SECRET_TOKEN}`),
    'https://boards.greenhouse.io/embed/job_app?token=555666',
  );
  assert.equal(
    safeJobUrl(`https://acme.com/careers?gh_jid=777888&utm_campaign=x&token=${SECRET_TOKEN}#/${SECRET_QUERY}`),
    'https://acme.com/careers?gh_jid=777888',
  );
  assert.equal(
    safeJobUrl('https://jobs.lever.co/acme/6ed76ce8-4156-4b60-b120-403538bd66cd/apply?source=x'),
    'https://jobs.lever.co/acme/6ed76ce8-4156-4b60-b120-403538bd66cd',
  );
  assert.equal(
    safeJobUrl('https://jobs.ashbyhq.com/acme/6ed76ce8-4156-4b60-b120-403538bd66cd/application?t=1'),
    'https://jobs.ashbyhq.com/acme/6ed76ce8-4156-4b60-b120-403538bd66cd',
  );
  assert.equal(
    safeJobUrl(`https://careers.example.com/jobs/123?token=${SECRET_TOKEN}#${SECRET_QUERY}`, { allowManual: true }),
    'https://careers.example.com/jobs/123',
  );
  assert.equal(
    safeJobUrl(`https://careers.example.com/jobs/123?token=${SECRET_TOKEN}`, { allowManual: false }),
    null,
  );
  assert.equal(
    safeJobUrl(`https://api.cvbuilderkit.com/authorize?token=${SECRET_TOKEN}`, { allowManual: true }),
    null,
  );
  assert.equal(
    safeJobUrl(`https://user:${SECRET_TOKEN}@careers.example.com/jobs/123`, { allowManual: true }),
    null,
  );
  assert.equal(
    safeJobUrl('https://itviec.com/it-jobs/backend-dev-1234', { expectedSource: 'greenhouse' }),
    null,
  );

  assert.equal(
    safeSearchUrl(`https://www.linkedin.com/jobs/search-results/?keywords=Flutter&location=Vietnam&token=${SECRET_TOKEN}&li_at=${SECRET_COOKIE}#frag`),
    'https://www.linkedin.com/jobs/search-results/?keywords=Flutter&location=Vietnam',
  );
  assert.equal(
    safeSearchUrl(`https://www.linkedin.com/jobs/search/?keywords=Bearer+${SECRET_TOKEN}&location=https://evil.example/${SECRET_QUERY}`),
    'https://www.linkedin.com/jobs/search/',
  );
  assert.equal(
    safeSearchUrl(`https://www.itviec.com/it-jobs/java?query=Java&page=2&token=${SECRET_TOKEN}#${SECRET_QUERY}`),
    'https://itviec.com/it-jobs/java?query=Java&page=2',
  );
  assert.equal(safeSearchUrl('https://itviec.com/it-jobs/senior-dev-1234', { source: 'itviec' }), null);
  assert.equal(
    safeSearchUrl(`https://www.topdev.vn/jobs/search?keyword=React&page=1&secret=${SECRET_TOKEN}#${SECRET_QUERY}`),
    null,
  );
  assert.equal(safeSearchUrl('https://topdev.vn/jobs/search?keyword=React', { source: 'topdev' }), null);
  assert.equal(safeSearchUrl('https://topdev.vn:8443/jobs/search?keyword=React'), null);

  assert.equal(safeReportUrl(`https://www.linkedin.com/feed/?trk=${SECRET_QUERY}#${SECRET_TOKEN}`), 'https://www.linkedin.com/feed/');
  assert.equal(
    safeReportUrl(`https://www.linkedin.com/jobs/search/?keywords=Node&secret=${SECRET_TOKEN}`, { allowManual: true }),
    'https://www.linkedin.com/jobs/search/?keywords=Node',
  );

  assert.equal(safeWallLabel('sign-in', `Sign in ${SECRET_TITLE}`), 'sign-in');
  assert.equal(safeWallLabel('block', `Just a moment... ${SECRET_TITLE}`), 'Just a moment...');
  assert.equal(safeWallLabel('block', `403 Forbidden ${SECRET_TITLE}`), '403 Forbidden');
  assert.equal(safeWallLabel('block', `Unknown Gate ${SECRET_TITLE}`), 'access check');

  assert.equal(safeBrowserErrorDetail(`error ${SECRET_ERR} net::ERR_CONNECTION_RESET cookie=${SECRET_COOKIE}`), 'ERR_CONNECTION_RESET');
  assert.equal(safeBrowserErrorDetail(`Daemon crashed while reading ${SECRET_ERR}`), 'Daemon crashed');
  assert.equal(safeBrowserErrorDetail(`timed out after 1500 ms with ${SECRET_TOKEN}`), 'timed out after 1500 ms');
  assert.equal(safeBrowserErrorDetail(`HTTP status 429 too many requests ${SECRET_ERR}`), 'HTTP 429 (too many requests)');
  assert.equal(safeBrowserErrorDetail(`raw stack ${SECRET_ERR} https://evil.example/${SECRET_QUERY}`), '');

  const diagnosticCases = [
    [`Failed to launch Chrome at "/secret/path/${SECRET_ERR}"`, 'Failed to launch Chrome'],
    [`Chrome exited early #t=${SECRET_TOKEN}`, 'Chrome exited'],
    [`Session name '${SECRET_ERR}' is too long. Socket path would be 150 bytes`, 'session name too long (AGENT_BROWSER_SOCKET_DIR)'],
    [`Failed to create socket directory: Read-only file system ${SECRET_ERR}`, 'Failed to create socket directory; Read-only file system'],
    [`Permission denied ${SECRET_ERR}`, 'Permission denied'],
    [`No space left ${SECRET_ERR}`, 'No space left'],
    [`spawnSync agent-browser ENOENT ${SECRET_ERR}`, 'spawn ENOENT'],
    [`browser connection failed ${SECRET_ERR}`, 'browser connection failed'],
    [`browser connection closed ${SECRET_ERR}`, 'browser connection closed; connection closed'],
    [`Element '[id="q"]' is covered by <div data-x="${SECRET_ERR}"> when filling ${SECRET_TOKEN}`, 'element is covered'],
    [`Browser is not running ${SECRET_ERR}`, 'No active session'],
  ];
  for (const [raw, expected] of diagnosticCases) {
    const detail = safeBrowserErrorDetail(raw);
    assert.equal(detail, expected);
    assertNoSecrets(detail, `safeBrowserErrorDetail(${expected})`);
    assert.equal(detail.includes('/secret/path'), false);
    assert.equal(detail.includes('<div'), false);
    assert.equal(detail.includes('data-x'), false);
  }

  assert.equal(
    safeErrorText(new Error(`agent-browser open failed (exit 2): Daemon crashed ${SECRET_ERR}`)),
    'agent-browser open failed (exit 2): Daemon crashed',
  );
  assert.equal(safeErrorText(new Error(`plain error ${SECRET_ERR}`)), 'an unexpected error occurred');
  assert.equal(safeErrorText(Object.assign(new Error(`open failed ${SECRET_ERR}`), { code: 'ENOENT' })), 'ENOENT');

  const scrubbed = safeReportText(
    `See https://api.cvbuilderkit.com/authorize and https://api.cvbuilderkit.com/authorize?token=${SECRET_TOKEN} and https://www.linkedin.com/jobs/view/4100000001/?s=${SECRET_QUERY} Bearer ${SECRET_TOKEN} Cookie: li_at=${SECRET_COOKIE}; JSESSIONID=xyz Authorization: Bearer ${SECRET_TOKEN} state=${SECRET_QUERY}\u0007`,
  );
  assertNoSecrets(scrubbed, 'safeReportText');
  assert.ok(scrubbed.includes('https://api.cvbuilderkit.com/authorize '));
  assert.ok(scrubbed.includes('[redacted-url]'));
  assert.ok(scrubbed.includes('https://www.linkedin.com/jobs/view/4100000001/'));
  assert.equal(
    safeReportText(`See https://topdev.vn/jobs/search?token=${SECRET_TOKEN}`),
    'See [redacted-url]',
  );

  assertNoSecrets(safeCliError(new UserError(`Bad link https://evil.example/cb?token=${SECRET_TOKEN}`), { known: true }));
  assert.equal(safeCliError(new Error(`Secret crash ${SECRET_ERR}`), { known: false }), 'Unexpected error: the command failed.');

  const cleanEvidence = sanitizeFallbackEvidence({
    url: `https://www.itviec.com/it-jobs/java?query=Java&token=${SECRET_TOKEN}#${SECRET_QUERY}`,
    title: `Search https://evil.example/title?t=${SECRET_TITLE} Bearer ${SECRET_TOKEN}`,
    links: [
      {
        href: `https://www.itviec.com/it-jobs/backend-dev-1234?ref=${SECRET_QUERY}#${SECRET_TOKEN}`,
        text: `Role token=${SECRET_TOKEN}`,
        context: `Cookie: li_at=${SECRET_COOKIE} Backend Engineer`,
      },
      {
        href: `https://evil.example/phish?token=${SECRET_TOKEN}`,
        text: 'Evil',
        context: 'Bad',
      },
    ],
  }, { source: 'itviec' });
  assertNoSecrets(cleanEvidence, 'sanitizeFallbackEvidence');
  assert.equal(cleanEvidence.url, 'https://itviec.com/it-jobs/java?query=Java');
  assert.deepEqual(cleanEvidence.links.map((l) => l.href), ['https://itviec.com/it-jobs/backend-dev-1234']);

  const cleanSummary = sanitizeRunSummary({
    error: `failed token=${SECRET_TOKEN} https://evil.example/?x=${SECRET_QUERY}`,
    stop: { state: 'blocked', reason: `Bearer ${SECRET_TOKEN}`, url: `https://evil.example/?x=${SECRET_QUERY}`, searchUrl: `https://www.linkedin.com/jobs/search/?keywords=Go&s=${SECRET_QUERY}` },
    sources: [{ source: 'itviec', reason: `Cookie: ${SECRET_COOKIE}` }],
    boards: [{ source: 'greenhouse', reason: `https://evil.example/${SECRET_ERR}` }],
    searches: [{ source: 'itviec', url: `https://itviec.com/it-jobs?query=Java&s=${SECRET_QUERY}`, finalUrl: `https://evil.example/${SECRET_QUERY}`, reason: `token=${SECRET_TOKEN}` }],
    profiles: [{ id: 'p', searches: [{ url: `https://www.linkedin.com/jobs/search/?keywords=Go&t=${SECRET_TOKEN}`, finalUrl: `https://evil.example/${SECRET_QUERY}`, locationShown: `Ho Chi Minh token=${SECRET_TOKEN}` }] }],
    descriptions: {
      reason: `Authorization: Bearer ${SECRET_TOKEN}`,
      jobPages: {
        reason: `secret=${SECRET_TOKEN}`,
        stop: { state: 'blocked', reason: `Bearer ${SECRET_TOKEN}`, url: `https://evil.example/${SECRET_QUERY}` },
        failures: [{ jobId: 'bad id', url: `https://evil.example/${SECRET_QUERY}`, reason: `cookie=${SECRET_COOKIE}` }],
      },
      itviecPages: {
        reason: `token=${SECRET_TOKEN}`,
        stop: { state: 'blocked', reason: `secret=${SECRET_ERR}`, url: `https://itviec.com/it-jobs/backend-dev-1234?s=${SECRET_QUERY}` },
        failures: [{ jobId: 'itviec:abc123', url: `https://itviec.com/it-jobs/backend-dev-1234?s=${SECRET_QUERY}`, reason: `Bearer ${SECRET_TOKEN}` }],
      },
    },
    newJobs: [{ id: 'linkedin:4100000001', title: `Role token=${SECRET_TOKEN}`, company: `Co token=${SECRET_TITLE}`, location: `VN`, url: `https://www.linkedin.com/jobs/view/4100000001/?s=${SECRET_QUERY}` }],
  });
  assertNoSecrets(cleanSummary, 'sanitizeRunSummary');
  assert.equal(cleanSummary.searches[0].finalUrl, null);
  assert.equal(cleanSummary.profiles[0].searches[0].finalUrl, null);
  assert.equal(cleanSummary.descriptions.jobPages.failures[0].jobId, null);
  assert.equal(cleanSummary.descriptions.jobPages.failures[0].url, null);
  assert.equal(cleanSummary.descriptions.itviecPages.stop.url, 'https://itviec.com/it-jobs/backend-dev-1234');
  assert.equal(cleanSummary.newJobs[0].url, 'https://www.linkedin.com/jobs/view/4100000001/');
});

test('2. openSignInLink and connector open CLI never echo or copy OAuth query secrets', async (t) => {
  const oauthLink = `https://api.cvbuilderkit.com/authorize?response_type=code&client_id=abc&code_challenge=${SECRET_QUERY}&state=${SECRET_TOKEN}&token=${SECRET_COOKIE}`;
  const clipCalls = [];
  const spawnFail = () => {
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('exit', 1));
    return child;
  };
  const direct = await openSignInLink(oauthLink, {
    platform: 'darwin',
    env: {},
    spawn: spawnFail,
    runSync: (...args) => { clipCalls.push(args); return { status: 0 }; },
  });
  assert.deepEqual(direct, { opened: false, copied: false, reason: 'The browser could not be opened.' });
  assert.equal('url' in direct, false);
  assert.equal(clipCalls.length, 0);

  if (process.platform !== 'win32') {
    const dir = makeTmp(t, 'cv-apply-safe-signin-');
    const opener = writeRecorder(dir, 'opened');
    const res = spawnSync(process.execPath, [cliPath, 'connector', 'open'], {
      env: { ...process.env, CV_APPLY_HOME: join(dir, 'home'), CV_APPLY_LINK_OPENER: opener.path },
      input: `${oauthLink}\n`,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed, { opened: true, copied: false });
    assert.equal('url' in parsed, false);
    assertNoSecrets(res.stdout, 'connector open stdout');
    assertNoSecrets(res.stderr, 'connector open stderr');
    assert.equal(await opener.recorded(), oauthLink);
  }
});

test('3. vn-boards.mjs redacts walls, robots redirects, browser errors, fallback evidence, and detail/check errors', async (t) => {
  const home = makeTmp(t, 'cv-apply-safe-vn-');
  const profiles = [{ id: 'p', search: { keywords: ['Java'] } }];

  // Page 1 wall redirect
  const wallBrowser1 = {
    close() {},
    async open() {},
    async wait() {},
    url: () => `https://itviec.com/users/sign_in?next=${SECRET_QUERY}#${SECRET_TOKEN}`,
    title: () => `Sign in ${SECRET_TITLE}`,
    bodyHtml: () => '<form><input type="password"></form>',
  };
  const wallSummary1 = { searches: [] };
  const wallRes1 = await readVnSource({
    source: 'itviec',
    profiles,
    summary: wallSummary1,
    found: [],
    browser: wallBrowser1,
    browserReady: true,
    fetchImpl: fakeFetchRobots(),
    sleep: async () => {},
    home,
    runBase: '20261204T120001Z',
  });
  assert.equal(wallRes1.status, 'blocked');
  assert.equal(wallSummary1.searches[0].finalUrl, null);
  assertNoSecrets(wallRes1, 'vn wallRes1');
  assertNoSecrets(wallSummary1, 'vn wallSummary1');

  // Page 2 wall redirect
  let openCount = 0;
  const wallBrowser2 = {
    close() {},
    async open() { openCount += 1; },
    async wait() {},
    url: () => (openCount === 1
      ? 'https://itviec.com/it-jobs/java'
      : `https://itviec.com/it-jobs?query=Java&page=2&token=${SECRET_TOKEN}#${SECRET_QUERY}`),
    title: () => (openCount === 1 ? 'Java Jobs' : `Just a moment... ${SECRET_TITLE}`),
    bodyHtml: () => (openCount === 1
      ? itviecHtml.replace('>3 <span', '>10 <span')
      : itviecChallengeHtml),
  };
  const wallSummary2 = { searches: [] };
  const wallRes2 = await readVnSource({
    source: 'itviec',
    profiles,
    summary: wallSummary2,
    found: [],
    browser: wallBrowser2,
    browserReady: true,
    fetchImpl: fakeFetchRobots(),
    sleep: async () => {},
    home,
    runBase: '20261204T120002Z',
    pages: 2,
  });
  assert.equal(wallRes2.status, 'blocked');
  assert.equal(wallSummary2.searches[0].finalUrl, null);
  assertNoSecrets(wallRes2, 'vn wallRes2');
  assertNoSecrets(wallSummary2, 'vn wallSummary2');

  // Robots-disallowed redirect
  const robotsSummary = { searches: [] };
  const robotsBrowser = {
    close() {},
    async open() {},
    async wait() {},
    url: () => `https://itviec.com/blocked?secret=${SECRET_QUERY}`,
    title: () => 'Blocked',
    bodyHtml: () => itviecHtml,
  };
  const robotsRes = await readVnSource({
    source: 'itviec',
    profiles,
    summary: robotsSummary,
    found: [],
    browser: robotsBrowser,
    browserReady: true,
    fetchImpl: fakeFetchRobots('User-agent: *\nDisallow: /blocked\n'),
    sleep: async () => {},
    home,
    runBase: '20261204T120003Z',
  });
  assert.equal(robotsRes.status, 'error');
  assert.equal(robotsSummary.searches[0].finalUrl, null);
  assertNoSecrets(robotsRes, 'vn robotsRes');
  assertNoSecrets(robotsSummary, 'vn robotsSummary');

  // Browser throw
  const errSummary = { searches: [] };
  const errBrowser = {
    close() {},
    async open() { throw new Error(`ERR_CONNECTION_RESET token=${SECRET_TOKEN} ${SECRET_ERR}`); },
  };
  const errRes = await readVnSource({
    source: 'itviec',
    profiles: [{ id: 'p', search: { keywords: ['Java', 'Kotlin'] } }],
    summary: errSummary,
    found: [],
    browser: errBrowser,
    browserReady: true,
    fetchImpl: fakeFetchRobots(),
    sleep: async () => {},
    home,
    runBase: '20261204T120004Z',
  });
  assert.equal(errRes.status, 'error');
  assert.match(errRes.reason, /ERR_CONNECTION_RESET/);
  assertNoSecrets(errRes, 'vn errRes');
  assertNoSecrets(errSummary, 'vn errSummary');

  // Fallback evidence with secret markers
  const fbSummary = { searches: [] };
  const fbBrowser = {
    close() {},
    async open() {},
    async wait() {},
    url: () => `https://itviec.com/it-jobs/java?token=${SECRET_TOKEN}`,
    title: () => `Search ${SECRET_TITLE}`,
    bodyHtml: () => '<main>layout changed</main>',
    async evaluate() {
      return JSON.stringify({
        url: `https://itviec.com/it-jobs/java?secret=${SECRET_QUERY}#${SECRET_TOKEN}`,
        title: `Title https://evil.example/${SECRET_TITLE} Bearer ${SECRET_TOKEN}`,
        links: [
          {
            href: `https://itviec.com/it-jobs/senior-react-developer-example-tech-1234?t=${SECRET_QUERY}#${SECRET_TOKEN}`,
            text: `Senior React Bearer ${SECRET_TOKEN}`,
            context: `Cookie: li_at=${SECRET_COOKIE} Authorization: Bearer ${SECRET_TOKEN} Example Tech`,
          },
        ],
      });
    },
  };
  const fbRes = await readVnSource({
    source: 'itviec',
    profiles,
    summary: fbSummary,
    found: [],
    browser: fbBrowser,
    browserReady: true,
    fetchImpl: fakeFetchRobots(),
    sleep: async () => {},
    home,
    runBase: '20261204T120005Z',
  });
  assert.equal(fbRes.layout, true);
  assert.ok(fbSummary.searches[0].evidenceFile);
  const evidenceRaw = readFileSync(join(home, fbSummary.searches[0].evidenceFile), 'utf8');
  const evidenceJson = JSON.parse(evidenceRaw);
  assert.equal(evidenceJson.links[0].href, 'https://itviec.com/it-jobs/senior-react-developer-example-tech-1234');
  assertNoSecrets(evidenceRaw, 'fallback evidence file');
  assert.equal(parseEvidence('not-json'), null);

  // readItviecDetails: wall, robots-disallowed, onPage throw, unreadable-in-a-row, browser throw
  const slug1 = 'senior-react-developer-example-tech-1234';
  const slug2 = 'backend-engineer-acme-software-2345';
  const job1 = { id: `itviec:${hashId(slug1)}`, sourceId: hashId(slug1), url: `https://itviec.com/it-jobs/${slug1}`, title: 'React' };
  const job2 = { id: `itviec:${hashId(slug2)}`, sourceId: hashId(slug2), url: `https://itviec.com/it-jobs/${slug2}`, title: 'Backend' };

  const detailWall = await readItviecDetails({
    browser: {
      close() {},
      async open() {},
      async wait() {},
      url: () => `https://itviec.com/users/sign_in?token=${SECRET_TOKEN}#${SECRET_QUERY}`,
      title: () => `Sign in ${SECRET_TITLE}`,
      bodyHtml: () => '<form><input type="password"></form>',
    },
    robots: { rules: [], crawlDelayMs: 0 },
    candidates: [job1],
    sleep: async () => {},
    headed: true,
    searchStatus: 'ok',
  });
  assert.equal(detailWall.stop?.url, job1.url);
  assertNoSecrets(detailWall, 'detailWall');

  const detailRobots = await readItviecDetails({
    browser: {
      close() {},
      async open() {},
      async wait() {},
      url: () => `https://itviec.com/private/x?token=${SECRET_TOKEN}`,
      title: () => 'Ok',
      bodyHtml: () => itviecDetailHtml,
    },
    robots: { rules: [{ allow: false, path: '/private/' }], crawlDelayMs: 0 },
    candidates: [job1],
    sleep: async () => {},
    headed: true,
    searchStatus: 'ok',
  });
  assert.equal(detailRobots.failures[0].url, job1.url);
  assertNoSecrets(detailRobots, 'detailRobots');

  const detailOnPageThrow = await readItviecDetails({
    browser: {
      close() {},
      async open() {},
      async wait() {},
      url: () => `${job1.url}?secret=${SECRET_QUERY}`,
      title: () => 'Ok',
      bodyHtml: () => itviecDetailHtml,
    },
    robots: { rules: [], crawlDelayMs: 0 },
    candidates: [job1],
    onPage: async () => { throw new Error(`disk fail EACCES ${SECRET_ERR}`); },
    sleep: async () => {},
    headed: true,
    searchStatus: 'ok',
  });
  assert.ok(detailOnPageThrow.reason.includes(job1.url));
  assert.ok(detailOnPageThrow.reason.includes('EACCES'));
  assertNoSecrets(detailOnPageThrow, 'detailOnPageThrow');

  const detailUnreadable = await readItviecDetails({
    browser: {
      close() {},
      async open() {},
      async wait() {},
      url: () => `${job2.url}?secret=${SECRET_QUERY}`,
      title: () => 'Short',
      bodyHtml: () => '<main><p>Too short</p></main>',
    },
    robots: { rules: [], crawlDelayMs: 0 },
    candidates: [job1, job2],
    sleep: async () => {},
    headed: true,
    searchStatus: 'ok',
  });
  assertNoSecrets(detailUnreadable, 'detailUnreadable');

  const detailThrow = await readItviecDetails({
    browser: {
      close() {},
      async open() { throw new Error(`Daemon crashed ${SECRET_ERR}`); },
    },
    robots: { rules: [], crawlDelayMs: 0 },
    candidates: [job1],
    sleep: async () => {},
    headed: true,
    searchStatus: 'ok',
  });
  assert.ok(detailThrow.reason.includes('Daemon crashed'));
  assertNoSecrets(detailThrow, 'detailThrow');

  // openCheckWindow and finishCheckWindow errors
  await assert.rejects(
    openCheckWindow({
      source: 'itviec',
      browser: { close() {}, async open() { throw new Error(`ENOENT ${SECRET_ERR}`); } },
    }),
    (err) => err instanceof UserError && err.message.includes('ENOENT') && !err.message.includes(SECRET_ERR),
  );
  const checkFinish = await finishCheckWindow({
    source: 'itviec',
    browser: {
      url() { throw new Error(`No active session ${SECRET_ERR}`); },
      close() {},
    },
  });
  assert.equal(checkFinish.cleared, false);
  assert.ok(checkFinish.reason.includes('No active session'));
  assertNoSecrets(checkFinish, 'finishCheckWindow');
  assertNoSecrets(classifyVnWall({ source: 'itviec', url: `https://itviec.com/it-jobs/java?q=${SECRET_QUERY}`, title: `Just a moment... ${SECRET_TITLE}`, html: itviecChallengeHtml }), 'classifyVnWall');
});

test('4. discover.mjs filters browser errors and sanitizes run summaries in JSON, Markdown, and stdout', async (t) => {
  const { call } = createAgentBrowserCall({
    session: 'cv-apply-test',
    profileDir: '/tmp/profile',
    spawn: (_bin, _args, _opts) => ({
      error: null,
      status: 1,
      stdout: JSON.stringify({ success: false, error: `ERR_CONNECTION_RESET ${SECRET_ERR} cookie=${SECRET_COOKIE}` }),
      stderr: `stderr ${SECRET_TOKEN}`,
    }),
  });
  assert.throws(
    () => call('open', ['open', 'https://www.linkedin.com/feed/']),
    (err) => err instanceof BrowserError
      && err.message.includes('ERR_CONNECTION_RESET')
      && !err.message.includes(SECRET_ERR)
      && !err.message.includes(SECRET_COOKIE)
      && !err.message.includes(SECRET_TOKEN),
  );

  const { call: spawnErrCall } = createAgentBrowserCall({
    session: 'cv-apply-test',
    profileDir: '/tmp/profile',
    spawn: () => ({ error: Object.assign(new Error(`Daemon crashed ${SECRET_ERR}`), { code: 'EACCES' }), status: null, stdout: '', stderr: '' }),
  });
  assert.throws(
    () => spawnErrCall('get url', ['get', 'url']),
    (err) => err instanceof BrowserError && err.message.includes('Daemon crashed') && !err.message.includes(SECRET_ERR),
  );

  const { call: secretOnlyCall } = createAgentBrowserCall({
    session: 'cv-apply-test',
    profileDir: '/tmp/profile',
    spawn: () => ({ error: null, status: 2, stdout: '', stderr: `Bearer ${SECRET_TOKEN} https://evil.example/${SECRET_QUERY}` }),
  });
  assert.throws(
    () => secretOnlyCall('eval', ['eval']),
    (err) => err instanceof BrowserError
      && err.message === 'agent-browser eval failed (exit 2)'
      && !err.message.includes(SECRET_TOKEN)
      && !err.message.includes(SECRET_QUERY),
  );

  const { call: coveredCall } = createAgentBrowserCall({
    session: 'cv-apply-test',
    profileDir: '/tmp/profile',
    spawn: () => ({
      error: null,
      status: 1,
      stdout: JSON.stringify({
        success: false,
        error: `Element '[id="q"]' is covered by <div class="modal" data-secret="${SECRET_ERR}"> ${SECRET_TOKEN}`,
      }),
      stderr: '',
    }),
  });
  assert.throws(
    () => coveredCall('click', ['click', '[id="q"]']),
    (err) => {
      assert.equal(err instanceof BrowserError, true);
      assert.equal(err.message, 'agent-browser click failed (exit 1): element is covered');
      assertNoSecrets(err.message, 'coveredCall err.message');
      assertNoSecrets(JSON.stringify(err), 'coveredCall JSON.stringify(err)');
      assert.equal(Object.keys(err).includes('coveredBy'), false);
      assert.equal(err.coveredBy, `<div class="modal" data-secret="${SECRET_ERR}">`);
      return true;
    },
  );

  const home = makeTmp(t, 'cv-apply-safe-discover-');
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = '2026-11-30T00:00:00.000Z';
    config.linkedinDetail = { perRun: 0 };
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Flutter'], locations: ['Remote'] },
    });
  });

  const summary = newRunSummary({
    startedAt: '2026-11-30T10:20:30.000Z',
    pages: 1,
    headed: false,
    profileIds: ['mobile'],
    browser: 'agent-browser',
  });
  summary.profiles.push({
    id: 'mobile',
    name: 'Mobile',
    locationMode: 'all',
    skippedLocations: [],
    searches: [{
      location: 'Remote',
      page: 0,
      url: 'https://www.linkedin.com/jobs/search/?keywords=Flutter',
      finalUrl: null,
      cards: 0,
      eligibleCards: 0,
      incomplete: 0,
      empty: false,
      recognised: true,
      locationShown: null,
      filtersDropped: [],
      filterChecks: null,
    }],
    found: 0,
    new: 0,
    seenAgain: 0,
    reposts: 0,
    blocked: 0,
  });

  recordPage({
    search: summary.profiles[0].searches[0],
    location: 'Remote',
    profileId: 'mobile',
    parsed: { cards: [], incomplete: [], emptyMarker: true, locationFilter: null },
    page: { emptyMarker: true, locationFilter: null },
    found: [],
    finalUrl: `https://www.linkedin.com/jobs/search/?keywords=Flutter&secret=${SECRET_QUERY}#${SECRET_TOKEN}`,
  });
  assert.equal(summary.profiles[0].searches[0].finalUrl, 'https://www.linkedin.com/jobs/search/?keywords=Flutter');

  const result = await runDiscovery({
    home,
    summary,
    blocklist: [],
    clock: () => new Date('2026-11-30T10:21:00.000Z'),
    sources: [
      {
        source: 'linkedin',
        read: async (found) => {
          found.push({
            profileId: 'mobile',
            card: {
              id: '4100000001',
              source: 'linkedin',
              url: `https://www.linkedin.com/jobs/view/4100000001/?token=${SECRET_TOKEN}`,
              title: `Flutter Engineer Bearer ${SECRET_TOKEN}`,
              company: `Example token=${SECRET_TITLE}`,
              location: 'Remote',
              workType: 'remote',
              postedAt: null,
              easyApply: true,
            },
          });
          return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } };
        },
      },
      {
        source: 'itviec',
        read: async () => {
          summary.searches.push({
            source: 'itviec',
            keyword: 'Flutter',
            profileIds: ['mobile'],
            url: `https://itviec.com/it-jobs?query=Flutter&token=${SECRET_TOKEN}`,
            finalUrl: `https://itviec.com/users/sign_in?secret=${SECRET_QUERY}`,
            status: 'blocked',
            total: null,
            cards: 0,
            complete: false,
            reason: `ITviec showed a sign-in page (sign-in); token=${SECRET_TOKEN}`,
            evidenceFile: null,
            fallback: null,
            userCheck: false,
          });
          return { status: 'blocked', reason: `blocked https://evil.example/${SECRET_QUERY}` };
        },
      },
      {
        source: 'greenhouse',
        read: async () => {
          throw new Error(`Browser crashed ${SECRET_ERR} token=${SECRET_TOKEN}`);
        },
      },
    ],
  });

  // Inject tainted detail stop & failure and rewrite summary to verify rewriteRunSummary + formatRunMarkdown
  result.summary.descriptions.itviecPages = {
    limit: 10,
    opened: 1,
    saved: 0,
    failed: 1,
    failures: [{ jobId: 'itviec:abc123', url: `https://evil.example/${SECRET_QUERY}`, reason: `Cookie: ${SECRET_COOKIE}` }],
    deferred: 1,
    reason: `Authorization: Bearer ${SECRET_TOKEN}`,
    stop: { state: 'blocked', reason: `secret=${SECRET_ERR}`, url: `https://evil.example/${SECRET_QUERY}` },
  };
  rewriteRunSummary(home, result.summary);

  const jsonText = readFileSync(join(home, result.summary.files.json), 'utf8');
  const mdText = readFileSync(join(home, result.summary.files.markdown), 'utf8');
  assertNoSecrets(result.summary, 'discover stdout summary');
  assertNoSecrets(jsonText, 'runs/<id>.json');
  assertNoSecrets(mdText, 'runs/<id>.md');
  assert.equal(mdText.includes('at null:'), false);
  assert.equal(mdText.includes('null ('), false);
});

test('5. scripts/cv-apply.mjs CLI stderr sanitizes both known UserErrors and unexpected runtime errors', (t) => {
  const dir = makeTmp(t, 'cv-apply-safe-cli-');
  const home = join(dir, 'home');
  initHome(home);

  const badSignIn = spawnSync(process.execPath, [cliPath, 'connector', 'open'], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input: `https://evil.example/authorize?token=${SECRET_TOKEN}&state=${SECRET_QUERY}\n`,
    encoding: 'utf8',
  });
  assert.equal(badSignIn.status, 2);
  assertNoSecrets(badSignIn.stderr, 'connector open UserError stderr');

  const badFromUrl = spawnSync(process.execPath, [cliPath, 'profile', 'from-url'], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input: `https://evil.example/jobs?secret=${SECRET_QUERY}&token=${SECRET_TOKEN}\n`,
    encoding: 'utf8',
  });
  assert.equal(badFromUrl.status, 2);
  assertNoSecrets(badFromUrl.stderr, 'profile from-url UserError stderr');

  // Force an unexpected ENOTDIR error inside initHome -> CLI exits 1 with sanitized stderr
  const blockedFile = join(dir, SECRET_ERR);
  writeFileSync(blockedFile, 'not-a-directory');
  const unexpected = spawnSync(process.execPath, [cliPath, 'init'], {
    env: { ...process.env, CV_APPLY_HOME: join(blockedFile, 'home') },
    encoding: 'utf8',
  });
  assert.equal(unexpected.status, 1);
  const parsedErr = JSON.parse(unexpected.stderr.trim());
  assert.match(parsedErr.error, /^Unexpected error: /);
  assert.equal(parsedErr.error.includes(blockedFile), false);
  assertNoSecrets(unexpected.stderr, 'unexpected CLI stderr');
});

test('6. planInboxPush and buildMcpPayload enforce shared job-id and URL allowlists', (t) => {
  const home = makeTmp(t, 'cv-apply-safe-connector-');
  initHome(home);
  const now = '2026-12-01T10:00:00.000Z';
  const email = 'jane@example.com';

  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now });
  });
  bindApplicationsAccount(home, { account: { email } }, { now });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend Engineer',
      cvId: 'cv-1',
      cvTitle: 'Backend CV',
      search: { keywords: ['Backend'], locations: ['Remote'] },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:4012345'] = {
      id: 'greenhouse:4012345',
      source: 'greenhouse',
      sourceId: '4012345',
      board: null,
      url: `https://acme.com/careers?gh_jid=4012345&token=${SECRET_TOKEN}#${SECRET_QUERY}`,
      title: 'Backend Engineer',
      company: 'Acme',
      location: 'Remote',
      status: 'new',
      workType: 'remote',
      alternates: [],
    };
    doc.jobs['manual:deadbeef'] = {
      id: 'manual:deadbeef',
      source: 'manual',
      sourceId: 'deadbeef',
      url: `https://careers.example.com/jobs/123?secret=${SECRET_QUERY}#${SECRET_TOKEN}`,
      title: 'Manual Backend Role',
      company: 'Example Co',
      location: 'Remote',
      status: 'new',
      workType: 'remote',
      alternates: [],
    };
    doc.jobs['manual:oauthbad'] = {
      id: 'manual:oauthbad',
      source: 'manual',
      sourceId: 'oauthbad',
      url: `https://api.cvbuilderkit.com/authorize?token=${SECRET_TOKEN}&state=${SECRET_QUERY}`,
      title: 'Blocked Auth Link Role',
      company: 'Auth Co',
      location: 'Remote',
      status: 'new',
      workType: 'remote',
      alternates: [],
    };
    doc.jobs[`https://evil.example/${SECRET_TOKEN}`] = {
      id: `https://evil.example/${SECRET_TOKEN}`,
      source: 'manual',
      sourceId: 'bad',
      url: 'https://careers.example.com/jobs/999',
      title: 'Bad Id Role',
      company: 'Bad Co',
      location: 'Remote',
      status: 'new',
      workType: 'remote',
      alternates: [],
    };
  });

  const plan = planInboxPush(home, { account: { account: { email } }, now });
  assertNoSecrets(plan, 'planInboxPush');
  const ghCall = plan.calls.find((c) => c.jobId === 'greenhouse:4012345');
  assert.equal(ghCall.args.jobUrl, 'https://acme.com/careers?gh_jid=4012345');
  const manualCall = plan.calls.find((c) => c.jobId === 'manual:deadbeef');
  assert.equal(manualCall.args.jobUrl, 'https://careers.example.com/jobs/123');
  const authCall = plan.calls.find((c) => c.jobId === 'manual:oauthbad');
  assert.equal('jobUrl' in authCall.args, false);
  assert.ok(plan.skippedJobs.some((s) => s.jobId === null && s.reason === 'invalid-job-id'));

  const mcpGh = buildMcpPayload({
    jobId: 'greenhouse:4012345',
    title: 'Backend Engineer',
    company: 'Acme',
    url: `https://acme.com/careers?gh_jid=4012345&token=${SECRET_TOKEN}#${SECRET_QUERY}`,
    source: 'greenhouse',
    appliedDate: '2026-12-01',
    status: 'applied',
  });
  assert.equal(mcpGh.jobUrl, 'https://acme.com/careers?gh_jid=4012345');
  assertNoSecrets(mcpGh, 'buildMcpPayload gh_jid');

  const mcpManual = buildMcpPayload({
    jobId: 'manual:deadbeef',
    title: 'Manual Backend Role',
    company: 'Example Co',
    url: `https://careers.example.com/jobs/123?secret=${SECRET_QUERY}#${SECRET_TOKEN}`,
    source: 'manual',
    appliedDate: '2026-12-01',
    status: 'applied',
  });
  assert.equal(mcpManual.jobUrl, 'https://careers.example.com/jobs/123');
  assertNoSecrets(mcpManual, 'buildMcpPayload manual');

  const mcpAuthDropped = buildMcpPayload({
    jobId: 'manual:oauthbad',
    title: 'Blocked Auth Link Role',
    company: 'Auth Co',
    url: `https://api.cvbuilderkit.com/authorize?token=${SECRET_TOKEN}`,
    source: 'manual',
    appliedDate: '2026-12-01',
    status: 'applied',
  });
  assert.equal('jobUrl' in mcpAuthDropped, false);
  assertNoSecrets(mcpAuthDropped, 'buildMcpPayload auth dropped');

  assert.throws(
    () => buildMcpPayload({
      jobId: `https://evil.example/${SECRET_TOKEN}`,
      title: 'Bad Id',
      company: 'Bad Co',
      status: 'applied',
      appliedDate: '2026-12-01',
    }),
    (err) => err instanceof UserError && !err.message.includes(SECRET_TOKEN),
  );
});
