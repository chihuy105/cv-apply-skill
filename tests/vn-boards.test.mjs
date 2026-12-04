import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashId } from '../scripts/lib/sources.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';
import {
  VN_SOURCE_TERMS,
  ROBOTS_RETRY_MS,
  WALL_CHECKS,
  WALL_WAIT_MS,
  ITVIEC_CHECK_URL,
  applyFallback,
  detectWall,
  finishCheckWindow,
  looksLikeCheck,
  newSearchEntry,
  openCheckWindow,
  parseEvidence,
  parseItviecSearch,
  parseTopdevSearch,
  planFallback,
  readVnSource,
} from '../scripts/lib/vn-boards.mjs';

const itviec = readFileSync(new URL('./fixtures/itviec-search.html', import.meta.url), 'utf8');
const itviecChallenge = readFileSync(new URL('./fixtures/itviec-challenge.html', import.meta.url), 'utf8');
const itviecEmpty = readFileSync(new URL('./fixtures/itviec-empty.html', import.meta.url), 'utf8');
const topdev = readFileSync(new URL('./fixtures/topdev-search.html', import.meta.url), 'utf8');
const topdevEmpty = readFileSync(new URL('./fixtures/topdev-empty.html', import.meta.url), 'utf8');
const profiles = [
  { id: 'mobile', search: { keywords: ['Java', 'React'] } },
  { id: 'systems', search: { keywords: ['java'] } },
];

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-vn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBrowser(pages, evidence = null) {
  const calls = [];
  let current = null;
  let titleRead = 0;
  return {
    calls,
    close() { calls.push(['close']); },
    async open(url) { calls.push(['open', url]); current = pages(url); titleRead = 0; },
    async wait(ms) { calls.push(['wait', ms]); },
    url() { return current.url; },
    title() {
      if (Array.isArray(current.titleSequence)) {
        const title = current.titleSequence[Math.min(titleRead, current.titleSequence.length - 1)];
        titleRead += 1;
        return title;
      }
      return current.title ?? '';
    },
    bodyHtml() { return current.html; },
    async evaluate(script) { calls.push(['evaluate', script]); return JSON.stringify(evidence); },
  };
}

function fetchFor(body = 'User-agent: *\nAllow: /\n', status = 200) {
  const calls = [];
  return {
    calls,
    async fetchImpl(url) { calls.push(url); return new Response(body, { status }); },
  };
}

test('parseItviecSearch recognises results, totals, links, locations and work types', () => {
  const parsed = parseItviecSearch(itviec, { keyword: 'Java', finalUrl: 'https://itviec.com/it-jobs/java' });
  assert.equal(parsed.state, 'ok');
  assert.equal(parsed.total, 3);
  assert.deepEqual(parsed.cards.map(({ id, url, title, company, location, workType }) => ({ id, url, title, company, location, workType })), [
    { id: hashId('senior-react-developer-example-tech-1234'), url: 'https://itviec.com/it-jobs/senior-react-developer-example-tech-1234', title: 'Senior React Developer', company: 'Example Tech', location: 'Ho Chi Minh', workType: 'onsite' },
    { id: hashId('backend-engineer-acme-software-2345'), url: 'https://itviec.com/it-jobs/backend-engineer-acme-software-2345', title: 'Backend Engineer (Java, Spring)', company: 'Acme Software', location: 'Ha Noi', workType: 'hybrid' },
    { id: hashId('qa-automation-engineer-sample-labs-3456'), url: 'https://itviec.com/it-jobs/qa-automation-engineer-sample-labs-3456', title: 'QA Automation Engineer', company: 'Sample Labs', location: 'Da Nang', workType: 'remote' },
  ]);
  assert.equal(parsed.searchKept, true);
  assert.equal(parseItviecSearch(itviec.replace('>3 <span', '>84 <span'), { keyword: 'Java', finalUrl: 'https://itviec.com/it-jobs/java' }).total, 84);
  assert.equal(parseItviecSearch(itviecEmpty, { keyword: 'zzqx', finalUrl: 'https://itviec.com/it-jobs?query=zzqx' }).state, 'empty');
  assert.equal(parseItviecSearch(itviecEmpty, { keyword: 'zzqx', finalUrl: 'https://itviec.com/it-jobs?query=zzqx' }).total, 0);
  assert.equal(parseItviecSearch(itviec, { keyword: 'Kotlin', finalUrl: 'https://itviec.com/it-jobs/java' }).searchKept, false);
  assert.equal(parseItviecSearch(itviec, { keyword: 'Java', finalUrl: 'https://itviec.com/it-jobs/java' }).state, 'ok');
  assert.equal(parseItviecSearch(itviec.replace(/<h1[^>]*>[\s\S]*?<\/h1>/, ''), { keyword: 'Java', finalUrl: 'https://itviec.com/it-jobs/java' }).state, 'unrecognised');
});

test('parseTopdevSearch excludes carousels, detail panes and no-match suggestions', () => {
  const parsed = parseTopdevSearch(topdev, { keyword: 'react', finalUrl: 'https://topdev.vn/jobs/search?keyword=React' });
  assert.equal(parsed.state, 'ok');
  assert.equal(parsed.total, 2);
  assert.deepEqual(parsed.cards.map(({ id, company, location }) => [id, company, location]), [['2149151', 'Example Tech', 'Ho Chi Minh'], ['2149152', 'Acme Software', 'Ha Noi']]);
  assert.equal(parseTopdevSearch(topdevEmpty, { keyword: 'zzqx', finalUrl: 'https://topdev.vn/jobs/search?keyword=zzqx' }).state, 'empty');
  assert.deepEqual(parseTopdevSearch(topdevEmpty, { keyword: 'zzqx', finalUrl: 'https://topdev.vn/jobs/search?keyword=zzqx' }).cards, []);
  assert.equal(parseTopdevSearch(topdev, { keyword: 'react', finalUrl: 'https://topdev.vn/jobs/search' }).state, 'unrecognised');
});

test('detectWall catches challenge pages and redirects outside the source host', () => {
  const args = { source: 'itviec', url: 'https://itviec.com/it-jobs/java', title: '', html: '' };
  assert.match(detectWall({ ...args, title: 'Just a moment...' }), /check or block page/);
  assert.match(detectWall({ ...args, html: 'window._cf_chl_opt={' }), /check or block page/);
  assert.match(detectWall({ ...args, html: '<div id="challenge-running">' }), /check or block page/);
  assert.equal(detectWall({ ...args, html: `var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=abc'; cf-chl- ${itviec}` }), null);
  assert.equal(detectWall({ source: 'itviec', url: 'https://itviec.com/it-jobs/java', title: 'java Jobs in Viet Nam | ITviec', html: itviec }), null);
  assert.match(detectWall({ ...args, url: 'https://example.com/' }), /sent cv-apply to example.com/);
  assert.equal(detectWall({ ...args, html: itviec }), null);
  assert.equal(detectWall({ ...args, source: 'topdev', url: 'https://topdev.vn/jobs/search', html: topdev }), null);
  assert.equal(looksLikeCheck({ title: 'Just a moment...', html: '' }), true);
});

test('readVnSource groups keyword searches and attributes cards to each matching profile', async () => {
  const home = makeTmp({ after: () => {} });
  const fetch = fetchFor();
  const browser = fakeBrowser((url) => {
    const react = new URL(url).searchParams.get('query') === 'React';
    return { url: `https://itviec.com/it-jobs/${react ? 'react' : 'java'}`, html: react ? itviec.replace('>java</span>', '>React</span>') : itviec };
  });
  const summary = { searches: [] };
  const found = [];
  const sleeps = [];
  const result = await readVnSource({ source: 'itviec', profiles, summary, found, browser, browserReady: true, browserReason: null, fetchImpl: fetch.fetchImpl, sleep: async (ms) => sleeps.push(ms), random: () => 0.5, home, runBase: '20261204T120000Z' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.closeScope, { profileIds: ['mobile', 'systems'] });
  assert.equal(summary.searches.length, 2);
  assert.equal(browser.calls.filter(([name]) => name === 'open').length, 2);
  assert.deepEqual(sleeps, [6500]);
  assert.deepEqual(found.filter(({ card }) => card.title === 'Senior React Developer').map(({ profileId }) => profileId), ['mobile', 'systems', 'mobile']);
  assert.deepEqual(fetch.calls, ['https://itviec.com/robots.txt']);
});

test('readVnSource obeys robots, terms, browser readiness, crawl delay and caps', async (t) => {
  const home = makeTmp(t);
  const oneProfile = [{ id: 'p', search: { keywords: ['Java'] } }];
  const allowedBrowser = () => fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', html: itviec }));
  const read = async (overrides = {}) => {
    const summary = { searches: [] };
    const browser = overrides.browser ?? allowedBrowser();
    const fetch = overrides.fetch ?? fetchFor(overrides.robots ?? 'User-agent: *\nAllow: /\n');
    const result = await readVnSource({ source: 'itviec', profiles: oneProfile, summary, found: [], browser, browserReady: true, browserReason: null, fetchImpl: fetch.fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z', ...overrides });
    return { result, summary, browser, fetch };
  };
  const denied = await read({ robots: 'User-agent: *\nDisallow: /it-jobs\n' });
  assert.equal(denied.result.status, 'skipped');
  assert.equal(denied.browser.calls.filter(([name]) => name === 'open').length, 0);
  const failedFetch = { fetchImpl: async () => { throw new Error('offline'); } };
  const failed = await read({ fetch: failedFetch });
  assert.equal(failed.result.status, 'error');
  assert.equal(failed.browser.calls.filter(([name]) => name === 'open').length, 0);
  const termsFetch = fetchFor();
  const termsBrowser = allowedBrowser();
  const termsResult = await read({ fetch: termsFetch, browser: termsBrowser, terms: { ...VN_SOURCE_TERMS.itviec, readAllowed: false } });
  assert.equal(termsResult.result.status, 'skipped');
  assert.deepEqual(termsFetch.calls, []);
  assert.equal(termsBrowser.calls.filter(([name]) => name === 'open').length, 0);
  assert.equal((await read({ browserReady: false, browserReason: 'not installed.' })).result.reason, 'not installed.');
  assert.equal((await read({ robots: 'User-agent: *\nCrawl-delay: 20\n' })).result.status, 'skipped');
  const unavailable = await read({ fetch: fetchFor('', 404) });
  assert.equal(unavailable.result.status, 'ok');
  const profiles11 = [{ id: 'p', search: { keywords: Array.from({ length: 11 }, (_, index) => `keyword${index}`) } }];
  const browser = fakeBrowser((url) => {
    const query = new URL(url).searchParams.get('query') ?? '';
    return { url: `https://itviec.com/it-jobs?query=${encodeURIComponent(query)}`, title: '', html: itviec.replace('>java</span>', `>${query}</span>`) };
  });
  const cappedSummary = { searches: [] };
  const capped = await readVnSource({ source: 'itviec', profiles: profiles11, summary: cappedSummary, found: [], browser, browserReady: true, fetchImpl: fetchFor().fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(capped.status, 'ok');
  assert.equal(browser.calls.filter(([name]) => name === 'open').length, 10);
  assert.match(cappedSummary.searches[10].reason, /limit of 10/);
  assert.equal(capped.complete, false);
});

test('readVnSource blocks walls, checks final URL robots and writes bounded fallback evidence', async (t) => {
  const home = makeTmp(t);
  const evidence = { url: 'https://itviec.com/it-jobs/java', title: 'Search', links: [{ href: 'https://itviec.com/it-jobs/example-tech-1234', text: 'Senior Engineer', context: 'Senior Engineer Example Tech Ho Chi Minh' }] };
  const browser = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', title: '', html: '<main>changed</main>' }), evidence);
  const summary = { searches: [] };
  const result = await readVnSource({ source: 'itviec', profiles: [{ id: 'p', search: { keywords: ['Java'] } }], summary, found: [], browser, browserReady: true, fetchImpl: fetchFor().fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(result.layout, true);
  assert.equal(summary.searches[0].status, 'unrecognised');
  assert.equal(summary.searches[0].evidenceFile, 'runs/fallback/20261204T120000Z-itviec-1.json');
  assert.equal(statSync(join(home, summary.searches[0].evidenceFile)).mode & 0o777, 0o600);
  assert.equal(parseEvidence('{bad'), null);
  const blocked = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', title: 'Just a moment...', html: '' }));
  const stopped = await readVnSource({ source: 'itviec', profiles, summary: { searches: [] }, found: [], browser: blocked, browserReady: true, fetchImpl: fetchFor().fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(stopped.status, 'blocked');
  assert.equal(blocked.calls.filter(([name]) => name === 'open').length, 1);
  const disallowed = fakeBrowser(() => ({ url: 'https://itviec.com/blocked/path', title: '', html: itviec }));
  const afterRobots = await readVnSource({ source: 'itviec', profiles: [{ id: 'p', search: { keywords: ['Java'] } }], summary: { searches: [] }, found: [], browser: disallowed, browserReady: true, fetchImpl: fetchFor('User-agent: *\nDisallow: /blocked\n').fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(afterRobots.status, 'error');
  const wrongSearch = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/other', title: '', html: '<main>changed</main>' }), evidence);
  const wrongSummary = { searches: [] };
  await readVnSource({ source: 'itviec', profiles: [{ id: 'p', search: { keywords: ['Java'] } }], summary: wrongSummary, found: [], browser: wrongSearch, browserReady: true, fetchImpl: fetchFor().fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(wrongSummary.searches[0].evidenceFile, null);
  assert.equal(wrongSearch.calls.some(([name]) => name === 'evaluate'), false);
});

test('readVnSource marks only ITviec human checks for the user', async (t) => {
  const home = makeTmp(t);
  const fetchImpl = fetchFor().fetchImpl;
  const challenged = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', title: 'Just a moment...', html: itviecChallenge }));
  const summary = { searches: [] };
  const result = await readVnSource({ source: 'itviec', profiles, summary, found: [], browser: challenged, browserReady: true, fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(result.status, 'blocked');
  assert.equal(summary.searches[0].status, 'blocked');
  assert.equal(summary.searches[0].userCheck, true);
  assert.equal(summary.searches[1].status, 'skipped');
  assert.equal(summary.searches[1].userCheck, false);
  const redirectedSummary = { searches: [] };
  const redirected = fakeBrowser(() => ({ url: 'https://example.com/', title: 'Just a moment...', html: itviecChallenge }));
  const redirectedResult = await readVnSource({ source: 'itviec', profiles: profiles.slice(0, 1), summary: redirectedSummary, found: [], browser: redirected, browserReady: true, fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(redirectedResult.status, 'blocked');
  assert.equal(redirectedSummary.searches[0].userCheck, false);
  const topdevSummary = { searches: [] };
  const topdevBrowser = fakeBrowser(() => ({ url: 'https://topdev.vn/jobs/search?keyword=Java', title: 'Just a moment...', html: itviecChallenge }));
  const topdevResult = await readVnSource({ source: 'topdev', profiles: profiles.slice(0, 1), summary: topdevSummary, found: [], browser: topdevBrowser, browserReady: true, fetchImpl: fetchFor().fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(topdevResult.status, 'blocked');
  assert.equal(topdevSummary.searches[0].userCheck, false);
  for (const browser of [challenged, redirected, topdevBrowser]) {
    assert.ok(browser.calls.every(([name]) => ['open', 'wait', 'close', 'url', 'title', 'bodyHtml'].includes(name)));
  }
});

test('manual ITviec check windows open, recheck and close without browser interaction', async () => {
  const calls = [];
  const browser = {
    close() { calls.push(['close']); },
    async open(url) { calls.push(['open', url]); },
  };
  const opened = await openCheckWindow({ source: 'itviec', browser });
  assert.deepEqual(calls, [['close'], ['open', ITVIEC_CHECK_URL]]);
  assert.equal(opened.opened, ITVIEC_CHECK_URL);
  const failedCalls = [];
  await assert.rejects(openCheckWindow({ source: 'itviec', browser: {
    close() { failedCalls.push(['close']); },
    async open(url) { failedCalls.push(['open', url]); throw new Error('missing binary'); },
  } }), /could not open the ITviec window/);
  assert.deepEqual(failedCalls, [['close'], ['open', ITVIEC_CHECK_URL], ['close']]);
  const unsupportedCalls = [];
  await assert.rejects(openCheckWindow({ source: 'topdev', browser: { async open(url) { unsupportedCalls.push(['open', url]); } } }), /Only ITviec/);
  assert.deepEqual(unsupportedCalls, []);
  const challengeCalls = [];
  const challengeResult = await finishCheckWindow({ source: 'itviec', browser: {
    url() { challengeCalls.push(['url']); return ITVIEC_CHECK_URL; },
    title() { challengeCalls.push(['title']); return 'Just a moment...'; },
    bodyHtml() { challengeCalls.push(['bodyHtml']); return itviecChallenge; },
    close() { challengeCalls.push(['close']); },
  } });
  assert.equal(challengeResult.cleared, false);
  assert.match(challengeResult.reason, /check or block page/);
  assert.deepEqual(challengeCalls.at(-1), ['close']);
  const clearCalls = [];
  const clearResult = await finishCheckWindow({ source: 'itviec', browser: {
    url() { clearCalls.push(['url']); return 'https://itviec.com/it-jobs/java'; },
    title() { clearCalls.push(['title']); return 'java Jobs in Viet Nam | ITviec'; },
    bodyHtml() { clearCalls.push(['bodyHtml']); return itviec; },
    close() { clearCalls.push(['close']); },
  } });
  assert.equal(clearResult.cleared, true);
  assert.equal(clearResult.reason, null);
  assert.deepEqual(clearCalls.at(-1), ['close']);
  const unreadableCalls = [];
  const unreadable = await finishCheckWindow({ source: 'itviec', browser: {
    url() { unreadableCalls.push(['url']); throw new Error('session missing'); },
    close() { unreadableCalls.push(['close']); },
  } });
  assert.equal(unreadable.cleared, false);
  assert.match(unreadable.reason, /could not read the ITviec window/);
  assert.deepEqual(unreadableCalls.at(-1), ['close']);
  for (const browserCalls of [calls, failedCalls, unsupportedCalls, challengeCalls, clearCalls, unreadableCalls]) {
    assert.ok(browserCalls.every(([name]) => ['open', 'wait', 'close', 'url', 'title', 'bodyHtml'].includes(name)));
  }
});

test('readVnSource waits for an automatic check and blocks one that stays', async (t) => {
  const home = makeTmp(t);
  const profile = [{ id: 'p', search: { keywords: ['Java'] } }];
  const fetchImpl = fetchFor().fetchImpl;
  const clearing = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', titleSequence: ['Just a moment...', 'Just a moment...', 'Jobs | ITviec'], html: itviec }));
  const clearResult = await readVnSource({ source: 'itviec', profiles: profile, summary: { searches: [] }, found: [], browser: clearing, browserReady: true, fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(clearResult.status, 'ok');
  assert.deepEqual(clearing.calls.filter(([name, ms]) => name === 'wait' && ms === WALL_WAIT_MS).map(([, ms]) => ms), [WALL_WAIT_MS, WALL_WAIT_MS]);
  const blocked = fakeBrowser(() => ({ url: 'https://itviec.com/it-jobs/java', titleSequence: ['Just a moment...'], html: itviec }));
  const blockedResult = await readVnSource({ source: 'itviec', profiles: profile, summary: { searches: [] }, found: [], browser: blocked, browserReady: true, fetchImpl, sleep: async () => {}, home, runBase: '20261204T120000Z' });
  assert.equal(blockedResult.status, 'blocked');
  assert.equal(blocked.calls.filter(([name, ms]) => name === 'wait' && ms === WALL_WAIT_MS).length, WALL_CHECKS - 1);
});

test('readVnSource retries transient robots errors and leaves HTTP failures settled', async (t) => {
  const home = makeTmp(t);
  const profile = [{ id: 'p', search: { keywords: ['Java'] } }];
  const run = async (fetchImpl) => {
    const events = [];
    let fetches = 0;
    const browser = fakeBrowser((url) => {
      events.push('open');
      return { url: 'https://itviec.com/it-jobs/java', html: itviec };
    });
    const result = await readVnSource({
      source: 'itviec', profiles: profile, summary: { searches: [] }, found: [], browser, browserReady: true,
      fetchImpl: async (...args) => { fetches += 1; events.push('fetch'); return fetchImpl(...args); },
      sleep: async (ms) => { events.push(`sleep:${ms}`); }, home, runBase: '20261204T120000Z',
    });
    return { result, events, fetches, browser };
  };
  let successes = 0;
  const recovered = await run(async () => {
    successes += 1;
    if (successes < 3) throw new Error('connection reset');
    return new Response('User-agent: *\nAllow: /\n');
  });
  assert.equal(recovered.result.status, 'ok');
  assert.equal(recovered.fetches, 3);
  assert.deepEqual(recovered.events.filter((event) => event.startsWith('sleep:')), [`sleep:${ROBOTS_RETRY_MS}`, `sleep:${ROBOTS_RETRY_MS}`]);
  assert.deepEqual(recovered.events.slice(0, 5), ['fetch', `sleep:${ROBOTS_RETRY_MS}`, 'fetch', `sleep:${ROBOTS_RETRY_MS}`, 'fetch']);
  assert.ok(recovered.events.indexOf('open') > recovered.events.lastIndexOf('fetch'));
  const failed = await run(async () => { throw new Error('offline'); });
  assert.equal(failed.result.status, 'error');
  assert.equal(failed.fetches, 3);
  assert.equal(failed.browser.calls.filter(([name]) => name === 'open').length, 0);
  const serverError = await run(async () => new Response('', { status: 503 }));
  assert.equal(serverError.result.status, 'error');
  assert.equal(serverError.fetches, 1);
  assert.equal(serverError.browser.calls.filter(([name]) => name === 'open').length, 0);
});

test('planFallback grounds jobs in evidence and applyFallback never closes unseen jobs', (t) => {
  const home = makeTmp(t);
  initHome(home);
  const runId = '20261204T120000Z';
  const entry = newSearchEntry('itviec', 'Java', ['mobile', 'systems'], 'https://itviec.com/it-jobs?query=Java');
  assert.equal(entry.userCheck, false);
  entry.status = 'unrecognised';
  entry.evidenceFile = `runs/fallback/${runId}-itviec-1.json`;
  const evidence = { url: 'https://itviec.com/it-jobs/java', title: 'Search', links: [
    { href: 'https://itviec.com/it-jobs/senior-engineer-example-tech-1234', text: 'Senior Engineer', context: 'Senior Engineer Example Tech Ho Chi Minh' },
    { href: 'https://itviec.com/it-jobs/backend-engineer-acme-software-2345', text: 'Backend Engineer', context: 'Backend Engineer Acme Software Da Nang' },
  ] };
  mkdirSync(join(home, 'runs', 'fallback'), { recursive: true });
  writeFileSync(join(home, entry.evidenceFile), JSON.stringify(evidence));
  writeFileSync(join(home, 'runs', `${runId}.json`), JSON.stringify({ kind: 'discover', searches: [entry] }));
  const input = { run: runId, search: 0, jobs: [{ url: evidence.links[0].href, title: 'Senior Engineer', company: 'Example Tech', location: 'Ho Chi Minh' }] };
  const invalidInputs = [
    {},
    { ...input, run: 'bad-run' },
    { ...input, jobs: [{ ...input.jobs[0], url: 'https://itviec.com/it-jobs/not-saved-1234' }] },
    { ...input, jobs: [{ ...input.jobs[0], title: 'Not in the evidence' }] },
    { ...input, jobs: [{ ...input.jobs[0], company: 'Acme Software' }] },
    { ...input, jobs: [{ ...input.jobs[0], url: 'https://topdev.vn/detail-jobs/job-example-tech-2149151' }] },
    { ...input, jobs: [{ ...input.jobs[0], extra: true }] },
    { ...input, jobs: Array.from({ length: 61 }, () => input.jobs[0]) },
    { ...input, jobs: [input.jobs[0], input.jobs[0]] },
  ];
  for (const invalid of invalidInputs) assert.throws(() => planFallback({ home, input: invalid, profiles }), UserError);
  const droppedProfiles = profiles.map((profile) => ({ ...profile, search: { ...profile.search, keywords: ['React'] } }));
  assert.throws(() => planFallback({ home, input, profiles: droppedProfiles }), /None of the search profiles/);
  const newerRun = join(home, 'runs', '20261205T120000Z.json');
  writeFileSync(newerRun, JSON.stringify({ kind: 'discover', searches: [] }));
  assert.throws(() => planFallback({ home, input, profiles }), /Only the newest discovery run/);
  unlinkSync(newerRun);
  const plan = planFallback({ home, input, profiles });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['itviec:aaaaaaaaaaaaaaaaaaaa'] = {
      id: 'itviec:aaaaaaaaaaaaaaaaaaaa', source: 'itviec', sourceId: 'aaaaaaaaaaaaaaaaaaaa', url: 'https://itviec.com/it-jobs/old-role-example-tech-9876', title: 'Old Role', normalizedTitle: 'old role', company: 'Example Tech', normalizedCompany: 'example tech', location: 'Remote', workType: null, postedAt: null, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-10-20T00:00:00.000Z', profileIds: ['mobile'], alternates: [], easyApply: null, applyUrl: null, status: 'new', closedAt: null, closedReason: null, score: null, bestProfileId: null, gaps: [], hidden: false,
    };
  });
  const applied = applyFallback({ home, ...plan, blocklist: [], now: '2026-12-04T12:30:00.000Z' });
  assert.equal(applied.new, 1);
  const job = readDocument(home, 'jobs').jobs[`itviec:${hashId('senior-engineer-example-tech-1234')}`];
  assert.deepEqual(job.profileIds, ['mobile', 'systems']);
  assert.equal(readDocument(home, 'jobs').jobs['itviec:aaaaaaaaaaaaaaaaaaaa'].status, 'new');
  assert.equal(JSON.parse(readFileSync(join(home, 'runs', `${runId}.json`), 'utf8')).searches[0].fallback.jobs, 1);
  assert.throws(() => planFallback({ home, input, profiles }), UserError);
  assert.throws(() => planFallback({ home, input: { ...input, jobs: [{ ...input.jobs[0], url: 'https://itviec.com/it-jobs/other-1234', title: 'Different title' }] }, profiles }), UserError);
});
