import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FetchError, SOURCE_BUDGET_MS, SOURCE_TERMS, USER_AGENT, boardSources, matchingProfiles, parseAshbyJobs, parseGreenhouseJobs, parseLeverJobs, parseRobots, readBoardSource, readGreenhouseDescriptions, robotsAllows, robotsUnavailable, titleMatches } from '../scripts/lib/ats.mjs';
import { identifyJobUrl } from '../scripts/lib/sources.mjs';

const fixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');
const leverFixture = readFileSync(new URL('./fixtures/ats-lever.json', import.meta.url), 'utf8');
const ashbyFixture = readFileSync(new URL('./fixtures/ats-ashby.json', import.meta.url), 'utf8');
const robotsUrl = 'https://boards-api.greenhouse.io/robots.txt';
const leverRobots = 'https://api.lever.co/robots.txt';
const leverEuRobots = 'https://api.eu.lever.co/robots.txt';
const ashbyRobots = 'https://api.ashbyhq.com/robots.txt';
const boardUrl = 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs';
const leverUrl = 'https://api.lever.co/v0/postings/examplecorp?mode=json';
const leverTailUrl = 'https://api.lever.co/v0/postings/examplecorp?mode=json&skip=5&limit=1';
const ashbyUrl = 'https://api.ashbyhq.com/posting-api/job-board/examplecorp';
const profiles = [{ id: 'mobile', search: { keywords: ['Flutter', 'iOS'] } }, { id: 'systems', search: { keywords: ['C'] } }];
const entry = { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' };
const leverEntry = { source: 'lever', board: 'examplecorp', company: 'Example Corp' };
const ashbyEntry = { source: 'ashby', board: 'examplecorp', company: 'Example Corp' };
const leverRobotsBody = 'User-agent: *\nAllow: /\nCrawl-delay: 1\n';

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route instanceof Error) throw route;
    if (!route) return new Response('missing', { status: 599 });
    return new Response(route.body ?? '', { status: route.status ?? 200 });
  };
  return { fetchImpl, calls };
}

function readerSetup(routes, options = {}) {
  const { fetchImpl, calls } = stubFetch(routes);
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  const summary = { boards: [] };
  const found = [];
  const promise = readBoardSource({ source: 'greenhouse', boards: [entry], profiles, summary, found, fetchImpl, sleep, ...options });
  return { promise, calls, sleeps, summary, found };
}

test('robots parsing selects groups and applies longest matching rules', () => {
  const greenhouse = parseRobots('User-agent: *\nDisallow: /embed/\n');
  assert.equal(robotsAllows(greenhouse, '/v1/boards/examplecorp/jobs'), true);
  assert.equal(robotsAllows(greenhouse, '/embed/job_app'), false);
  const own = parseRobots('User-agent: *\nDisallow: /v1/\n\nUser-agent: cv-apply\nAllow: /v1/\n');
  assert.equal(robotsAllows(own, '/v1/jobs'), true);
  const rules = parseRobots('User-agent: *\nDisallow: /jobs/*\nAllow: /jobs/open$\nDisallow: /tie\nAllow: /tie\n');
  assert.equal(robotsAllows(rules, '/jobs/open'), true);
  assert.equal(robotsAllows(rules, '/jobs/closed'), false);
  assert.equal(robotsAllows(rules, '/tie'), true);
  assert.equal(parseRobots('User-agent: *\nCrawl-delay: 2').crawlDelayMs, 2000);
  assert.equal(robotsAllows(parseRobots(''), '/anything'), true);
});

test('titleMatches applies whole-word normalized phrase matching', () => {
  assert.equal(titleMatches('Retail Manager', 'AI'), false);
  assert.equal(titleMatches('Biostatistician', 'iOS'), false);
  assert.equal(titleMatches('Senior C++ Engineer', 'C'), false);
  assert.equal(titleMatches('Senior C++ Engineer', 'C++'), true);
  assert.equal(titleMatches('C#/.NET Developer', 'C#'), true);
  assert.equal(titleMatches('Senior Full-Stack Engineer', 'Full Stack'), true);
  assert.equal(titleMatches('SENIOR FLUTTER ENGINEER', 'flutter'), true);
});

test('parseGreenhouseJobs maps synthetic fixture data and validates entries', () => {
  const parsed = parseGreenhouseJobs(fixture, { board: 'ExampleCorp', company: 'Example Corp' });
  assert.equal(parsed.cards.length, 5);
  assert.deepEqual([parsed.listed, parsed.total, parsed.invalid], [5, 5, 0]);
  assert.deepEqual({ id: parsed.cards[0].id, url: parsed.cards[0].url, company: parsed.cards[0].company, workType: parsed.cards[0].workType, postedAt: parsed.cards[0].postedAt, board: parsed.cards[0].board }, { id: '1000000001', url: 'https://job-boards.greenhouse.io/examplecorp/jobs/1000000001', company: 'Example Corp', workType: 'remote', postedAt: '2026-11-20', board: 'examplecorp' });
  assert.equal(parsed.cards[3].workType, 'hybrid');
  assert.equal(parsed.cards[4].postedAt, null);
  for (const card of parsed.cards) {
    const identity = identifyJobUrl(card.url);
    assert.equal(identity.source, 'greenhouse');
    assert.equal(identity.sourceId, card.id);
  }
  const invalid = parseGreenhouseJobs(JSON.stringify({ jobs: [{ id: '2', title: 'String ID' }, { id: 1 }, { id: 2 ** 60, title: 'Large ID' }], meta: { total: 3 } }), entry);
  assert.equal(invalid.invalid, 3);
  assert.throws(() => parseGreenhouseJobs('{', entry), FetchError);
  assert.throws(() => parseGreenhouseJobs('{}', entry), FetchError);
});

test('parseGreenhouseJobs links jobs on Greenhouse EU job boards to the EU host and keeps the job number as id', () => {
  const doc = {
    jobs: [
      { id: 4999299101, title: 'Pre-Sales Engineer', absolute_url: 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101', location: { name: 'Munich, Germany' } },
      { id: 4999299102, title: 'Backend Engineer', absolute_url: 'https://job-boards.eu.greenhouse.io.evil.example/idnow/jobs/4999299102', location: { name: 'Munich, Germany' } },
      { id: 4999299103, title: 'Mobile Engineer', absolute_url: 'https://boards.greenhouse.io/idnow/jobs/4999299103', location: { name: 'Remote' } },
    ],
    meta: { total: 3 },
  };
  const parsed = parseGreenhouseJobs(JSON.stringify(doc), { board: 'IDnow', company: 'IDnow' });
  assert.deepEqual(parsed.cards.map((card) => [card.id, card.url]), [
    ['4999299101', 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101'],
    ['4999299102', 'https://job-boards.greenhouse.io/idnow/jobs/4999299102'],
    ['4999299103', 'https://job-boards.greenhouse.io/idnow/jobs/4999299103'],
  ]);
  for (const card of parsed.cards) assert.equal(identifyJobUrl(card.url).sourceId, card.id);
});

test('matchingProfiles returns one id for each profile with a matching keyword', () => {
  assert.deepEqual(matchingProfiles('Senior Flutter Engineer', profiles), ['mobile']);
  assert.deepEqual(matchingProfiles('Senior C++ Engineer', profiles), []);
});

test('readBoardSource reads robots and a board and reports complete matches', async () => {
  const { promise, calls, sleeps, summary, found } = readerSetup({ [robotsUrl]: { body: 'User-agent: *\nDisallow: /embed/\n' }, [boardUrl]: { body: fixture } });
  const result = await promise;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.redirect, 'manual');
  assert.equal(calls[1].init.headers['user-agent'], USER_AGENT);
  assert.deepEqual(sleeps, [1000]);
  assert.deepEqual(found.map(({ profileId, card }) => [profileId, card.id]), [['mobile', '1000000001'], ['mobile', '1000000002']]);
  assert.deepEqual(summary.boards[0], { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp', status: 'ok', complete: true, jobs: 5, matched: 2, reason: null });
  assert.deepEqual(result, { status: 'ok', complete: true, reason: null, closeScope: { profileIds: ['mobile', 'systems'], boards: ['examplecorp'] } });
});

test('robots errors stop board reads while other 4xx answers allow them', async () => {
  for (const route of [{ status: 503 }, new Error('offline'), { status: 429 }]) {
    const { promise, calls } = readerSetup({ [robotsUrl]: route });
    const result = await promise;
    assert.equal(result.status, 'error');
    assert.equal(calls.length, 1);
    assert.equal(result.closeScope, null);
  }
  for (const status of [404, 401, 403, 410]) {
    const { promise, calls } = readerSetup({ [robotsUrl]: { status }, [boardUrl]: { body: fixture } });
    assert.equal((await promise).status, 'ok');
    assert.equal(calls.length, 2);
  }
});

test('robots disallow and long crawl delay skip boards', async () => {
  const denied = readerSetup({ [robotsUrl]: { body: 'User-agent: *\nDisallow: /v1/\n' }, [boardUrl]: { body: fixture } });
  assert.equal((await denied.promise).status, 'skipped');
  assert.equal(denied.calls.length, 1);
  const long = readerSetup({ [robotsUrl]: { body: 'User-agent: *\nCrawl-delay: 30\n' } });
  assert.equal((await long.promise).status, 'skipped');
  assert.equal(long.calls.length, 1);
  const delay = readerSetup({ [robotsUrl]: { body: 'User-agent: *\nCrawl-delay: 2\n' }, [boardUrl]: { body: fixture } });
  await delay.promise;
  assert.deepEqual(delay.sleeps, [2000]);
});

test('a failed board does not erase complete board close scope', async () => {
  const missing = { ...entry, board: 'missingco' };
  const missingUrl = 'https://boards-api.greenhouse.io/v1/boards/missingco/jobs';
  const { fetchImpl } = stubFetch({ [robotsUrl]: { body: 'User-agent: *\n' }, [missingUrl]: { status: 404 }, [boardUrl]: { body: fixture } });
  const summary = { boards: [] };
  const found = [];
  const result = await readBoardSource({ source: 'greenhouse', boards: [missing, entry], profiles, summary, found, fetchImpl, sleep: async () => {} });
  assert.equal(result.status, 'error');
  assert.match(result.reason, /no job board named "missingco"/);
  assert.deepEqual(result.closeScope.boards, ['examplecorp']);
  assert.ok(found.some(({ card }) => card.board === 'examplecorp'));
});

test('a board rate limit stops the remaining requests', async () => {
  const second = { ...entry, board: 'second' };
  const secondUrl = 'https://boards-api.greenhouse.io/v1/boards/second/jobs';
  const { fetchImpl, calls } = stubFetch({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { status: 429 }, [secondUrl]: { body: fixture } });
  const summary = { boards: [] };
  const result = await readBoardSource({ source: 'greenhouse', boards: [entry, second], profiles, summary, found: [], fetchImpl, sleep: async () => {} });
  assert.equal(result.status, 'error');
  assert.equal(calls.length, 2);
  assert.equal(summary.boards[1].status, 'skipped');
  assert.ok(summary.boards[1].reason);
});

test('an incomplete board is not eligible for closing', async () => {
  const body = JSON.parse(fixture);
  body.meta.total = 6;
  const { promise, summary } = readerSetup({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { body: JSON.stringify(body) } });
  const result = await promise;
  assert.equal(summary.boards[0].status, 'ok');
  assert.equal(summary.boards[0].complete, false);
  assert.equal(result.status, 'ok');
  assert.equal(result.complete, false);
  assert.equal(result.closeScope, null);
});

test('invalid-only jobs and redirects fail a board', async () => {
  const invalidBody = JSON.stringify({ jobs: [{ id: 'x', title: 'Invalid' }], meta: { total: 1 } });
  const invalid = readerSetup({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { body: invalidBody } });
  assert.equal((await invalid.promise).status, 'error');
  const redirect = readerSetup({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { status: 302 } });
  const result = await redirect.promise;
  assert.equal(result.status, 'error');
  assert.match(redirect.summary.boards[0].reason, /HTTP 302/);
});

test('board responses are capped', async () => {
  const { promise, summary } = readerSetup({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { body: fixture } }, { terms: { ...SOURCE_TERMS.greenhouse, maxResponseBytes: 100 } });
  assert.equal((await promise).status, 'error');
  assert.match(summary.boards[0].reason, /larger than 100 bytes/);
});

test('request cap skips later boards', async () => {
  const second = { ...entry, board: 'second' };
  const secondUrl = 'https://boards-api.greenhouse.io/v1/boards/second/jobs';
  const { fetchImpl, calls } = stubFetch({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { body: fixture }, [secondUrl]: { body: fixture } });
  const summary = { boards: [] };
  const result = await readBoardSource({ source: 'greenhouse', boards: [entry, second], profiles, summary, found: [], fetchImpl, sleep: async () => {}, terms: { ...SOURCE_TERMS.greenhouse, maxRequestsPerRun: 2 } });
  assert.equal(result.status, 'ok');
  assert.equal(calls.length, 2);
  assert.match(summary.boards[1].reason, /limit of 2/);
});

test('time budget prevents a board request', async () => {
  let count = 0;
  const { promise, calls, summary } = readerSetup({ [robotsUrl]: { body: 'User-agent: *\n' }, [boardUrl]: { body: fixture } }, { now: () => (count++ === 0 ? 0 : SOURCE_BUDGET_MS) });
  assert.equal((await promise).status, 'skipped');
  assert.equal(calls.length, 1);
  assert.match(summary.boards[0].reason, /seconds/);
});

test('boardSources creates no source without boards and one source when listed', () => {
  const summary = { boards: [] };
  const common = { profiles, summary, fetchImpl: async () => new Response(), sleep: async () => {} };
  assert.deepEqual(boardSources({ ...common, boards: [] }), []);
  const sources = boardSources({ ...common, boards: [entry] });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].source, 'greenhouse');
});

test('robotsUnavailable treats 4xx other than 429 as no rules', () => {
  assert.deepEqual([400, 401, 403, 404, 410, 451].map(robotsUnavailable), [true, true, true, true, true, true]);
  assert.deepEqual([429, 500, 503, 200, 302].map(robotsUnavailable), [false, false, false, false, false]);
});

test('parseLeverJobs maps synthetic postings and keeps the board name case in links', () => {
  const parsed = parseLeverJobs(leverFixture, { board: 'ExampleCorp', company: 'Example Corp' });
  assert.deepEqual([parsed.cards.length, parsed.listed, parsed.total, parsed.invalid], [5, 5, 5, 0]);
  assert.deepEqual({ id: parsed.cards[0].id, source: parsed.cards[0].source, url: parsed.cards[0].url, title: parsed.cards[0].title, location: parsed.cards[0].location, postedAt: parsed.cards[0].postedAt, board: parsed.cards[0].board }, { id: '0a1b2c3d-0000-4000-8000-000000000001', source: 'lever', url: 'https://jobs.lever.co/ExampleCorp/0a1b2c3d-0000-4000-8000-000000000001', title: 'Senior Flutter Engineer', location: 'Ho Chi Minh City', postedAt: '2026-11-20', board: 'examplecorp' });
  assert.equal(parsed.cards[1].id, '0a1b2c3d-0000-4000-8000-000000000002');
  assert.deepEqual(parsed.cards.map((card) => card.workType), ['remote', 'hybrid', 'onsite', 'hybrid', 'remote']);
  assert.equal(parsed.cards[4].postedAt, null);
  for (const card of parsed.cards) {
    const identity = identifyJobUrl(card.url);
    assert.equal(identity.source, 'lever');
    assert.equal(identity.sourceId, card.id);
  }
  const eu = parseLeverJobs(leverFixture, { board: 'examplecorp', company: 'Example Corp', region: 'eu' });
  assert.equal(eu.cards[0].url, 'https://jobs.eu.lever.co/examplecorp/0a1b2c3d-0000-4000-8000-000000000001');
  assert.equal(identifyJobUrl(eu.cards[0].url).sourceId, eu.cards[0].id);
  const invalid = parseLeverJobs(JSON.stringify([{ id: 'not-a-uuid', text: 'Bad id' }, { id: '0a1b2c3d-0000-4000-8000-000000000009' }]), leverEntry);
  assert.equal(invalid.invalid, 2);
  assert.throws(() => parseLeverJobs('{}', leverEntry), FetchError);
  assert.throws(() => parseLeverJobs('{', leverEntry), FetchError);
});

test('parseAshbyJobs maps listed jobs and prefers workplaceType over isRemote', () => {
  const parsed = parseAshbyJobs(ashbyFixture, { board: 'ExampleCorp', company: 'Example Corp' });
  assert.deepEqual([parsed.cards.length, parsed.listed, parsed.total, parsed.invalid], [4, 4, 4, 0]);
  assert.ok(!parsed.cards.some((card) => card.id.endsWith('000000000004')));
  assert.deepEqual(parsed.cards.map((card) => card.workType), ['hybrid', 'remote', 'onsite', null]);
  assert.deepEqual(parsed.cards.map((card) => card.postedAt), ['2026-11-20', '2026-11-18', '2026-11-17', null]);
  assert.equal(parsed.cards[0].url, 'https://jobs.ashbyhq.com/examplecorp/1b2c3d4e-0000-4000-8000-000000000001');
  for (const card of parsed.cards) {
    const identity = identifyJobUrl(card.url);
    assert.equal(identity.source, 'ashby');
    assert.equal(identity.sourceId, card.id);
    assert.equal(card.board, 'examplecorp');
  }
  assert.throws(() => parseAshbyJobs('[]', ashbyEntry), FetchError);
});

test('readBoardSource reads a Lever board and confirms its tail is empty', async () => {
  const { fetchImpl, calls } = stubFetch({ [leverRobots]: { body: leverRobotsBody }, [leverUrl]: { body: leverFixture }, [leverTailUrl]: { body: '[]' } });
  const sleeps = [];
  const summary = { boards: [] };
  const found = [];
  const result = await readBoardSource({ source: 'lever', boards: [leverEntry], profiles, summary, found, fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(calls.map((call) => call.url), [leverRobots, leverUrl, leverTailUrl]);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.deepEqual(found.map(({ profileId, card }) => [profileId, card.id]), [['mobile', '0a1b2c3d-0000-4000-8000-000000000001'], ['mobile', '0a1b2c3d-0000-4000-8000-000000000002']]);
  assert.deepEqual(summary.boards[0], { source: 'lever', board: 'examplecorp', company: 'Example Corp', status: 'ok', complete: true, jobs: 5, matched: 2, reason: null });
  assert.deepEqual(result, { status: 'ok', complete: true, reason: null, closeScope: { profileIds: ['mobile', 'systems'], boards: ['examplecorp'] } });
});

test('a Lever board with more jobs past the response is not complete', async () => {
  for (const tail of [{ body: leverFixture }, { status: 500 }, new Error('offline')]) {
    const { fetchImpl } = stubFetch({ [leverRobots]: { body: leverRobotsBody }, [leverUrl]: { body: leverFixture }, [leverTailUrl]: tail });
    const summary = { boards: [] };
    const result = await readBoardSource({ source: 'lever', boards: [leverEntry], profiles, summary, found: [], fetchImpl, sleep: async () => {} });
    assert.equal(summary.boards[0].status, 'ok');
    assert.equal(summary.boards[0].complete, false);
    assert.match(summary.boards[0].reason, /could not confirm/);
    assert.equal(result.closeScope, null);
  }
});

test('Lever EU boards use their own host and robots failure stays on that host', async () => {
  const euEntry = { source: 'lever', board: 'eucorp', company: 'EU Corp', region: 'eu' };
  const euUrl = 'https://api.eu.lever.co/v0/postings/eucorp?mode=json';
  const { fetchImpl, calls } = stubFetch({ [leverRobots]: { body: leverRobotsBody }, [leverUrl]: { body: leverFixture }, [leverTailUrl]: { body: '[]' }, [leverEuRobots]: { status: 503 }, [euUrl]: { body: leverFixture } });
  const summary = { boards: [] };
  const result = await readBoardSource({ source: 'lever', boards: [leverEntry, euEntry], profiles, summary, found: [], fetchImpl, sleep: async () => {} });
  assert.deepEqual(calls.map((call) => call.url), [leverRobots, leverUrl, leverTailUrl, leverEuRobots]);
  assert.equal(summary.boards[1].status, 'error');
  assert.match(summary.boards[1].reason, /api\.eu\.lever\.co\/robots\.txt/);
  assert.equal(result.status, 'error');
  assert.deepEqual(result.closeScope.boards, ['examplecorp']);
  const ok = stubFetch({ [leverEuRobots]: { body: leverRobotsBody }, [euUrl]: { body: leverFixture }, ['https://api.eu.lever.co/v0/postings/eucorp?mode=json&skip=5&limit=1']: { body: '[]' } });
  const found = [];
  const euResult = await readBoardSource({ source: 'lever', boards: [euEntry], profiles, summary: { boards: [] }, found, fetchImpl: ok.fetchImpl, sleep: async () => {} });
  assert.equal(euResult.status, 'ok');
  assert.ok(found.every(({ card }) => card.url.startsWith('https://jobs.eu.lever.co/eucorp/')));
});

test('a missing Lever board points at the EU option', async () => {
  const { fetchImpl } = stubFetch({ [leverRobots]: { body: leverRobotsBody }, [leverUrl]: { status: 404 } });
  const summary = { boards: [] };
  await readBoardSource({ source: 'lever', boards: [leverEntry], profiles, summary, found: [], fetchImpl, sleep: async () => {} });
  assert.match(summary.boards[0].reason, /--region eu/);
});

test('readBoardSource reads an Ashby board when robots.txt answers 401', async () => {
  const { fetchImpl, calls } = stubFetch({ [ashbyRobots]: { status: 401, body: 'Unauthorized' }, [ashbyUrl]: { body: ashbyFixture } });
  const summary = { boards: [] };
  const found = [];
  const result = await readBoardSource({ source: 'ashby', boards: [ashbyEntry], profiles, summary, found, fetchImpl, sleep: async () => {} });
  assert.deepEqual(calls.map((call) => call.url), [ashbyRobots, ashbyUrl]);
  assert.equal(calls[1].init.redirect, 'manual');
  assert.deepEqual(summary.boards[0], { source: 'ashby', board: 'examplecorp', company: 'Example Corp', status: 'ok', complete: true, jobs: 4, matched: 2, reason: null });
  assert.deepEqual(result.closeScope, { profileIds: ['mobile', 'systems'], boards: ['examplecorp'] });
  const capped = stubFetch({ [ashbyRobots]: { status: 401 }, [ashbyUrl]: { body: ashbyFixture } });
  const cappedSummary = { boards: [] };
  await readBoardSource({ source: 'ashby', boards: [ashbyEntry], profiles, summary: cappedSummary, found: [], fetchImpl: capped.fetchImpl, sleep: async () => {}, terms: { ...SOURCE_TERMS.ashby, maxResponseBytes: 100 } });
  assert.match(cappedSummary.boards[0].reason, /larger than 100 bytes/);
});

test('source terms cap Lever and Ashby responses and requests', () => {
  assert.deepEqual([SOURCE_TERMS.lever.maxResponseBytes, SOURCE_TERMS.lever.maxRequestsPerRun, SOURCE_TERMS.lever.minDelayMs], [16 * 1024 * 1024, 64, 1000]);
  assert.deepEqual([SOURCE_TERMS.ashby.maxResponseBytes, SOURCE_TERMS.ashby.maxRequestsPerRun, SOURCE_TERMS.ashby.minDelayMs], [32 * 1024 * 1024, 40, 1000]);
  assert.deepEqual(SOURCE_TERMS.lever.hosts, { default: 'api.lever.co', eu: 'api.eu.lever.co' });
});

test('boardSources orders Greenhouse, Lever and Ashby', () => {
  const summary = { boards: [] };
  const common = { profiles, summary, fetchImpl: async () => new Response(), sleep: async () => {} };
  const ordered = boardSources({ ...common, boards: [ashbyEntry, leverEntry, entry] });
  assert.deepEqual(ordered.map((item) => item.source), ['greenhouse', 'lever', 'ashby']);
  assert.equal(typeof ordered[0].describe, 'function');
  assert.equal(ordered[1].describe, undefined);
  assert.equal(ordered[2].describe, undefined);
});

test('board parsers collect descriptions for Lever and Ashby and leave Greenhouse empty', () => {
  const greenhouse = parseGreenhouseJobs(fixture, entry);
  assert.equal(greenhouse.descriptions.size, 0);

  const lever = parseLeverJobs(leverFixture, leverEntry);
  assert.equal(lever.descriptions.get(lever.cards[0].id), 'Synthetic description.');

  const leverInline = parseLeverJobs(JSON.stringify([{
    id: '0a1b2c3d-0000-4000-8000-000000000010',
    text: 'Senior Flutter Engineer',
    descriptionPlain: 'Intro',
    lists: [{ text: 'Requirements', content: '<li>Python</li><li>SQL</li>' }],
    additionalPlain: 'Benefits',
  }]), leverEntry);
  assert.equal(
    leverInline.descriptions.get('0a1b2c3d-0000-4000-8000-000000000010'),
    'Intro\n\nRequirements\n- Python\n- SQL\n\nBenefits',
  );

  const ashby = parseAshbyJobs(JSON.stringify({
    jobs: [
      { id: '1b2c3d4e-0000-4000-8000-000000000011', title: 'One', descriptionPlain: 'Plain text', descriptionHtml: '<p>Html text</p>' },
      { id: '1b2c3d4e-0000-4000-8000-000000000012', title: 'Two', descriptionPlain: '  \n ', descriptionHtml: '<p>One</p><p>Two</p>' },
      { id: '1b2c3d4e-0000-4000-8000-000000000013', title: 'Three', descriptionHtml: '<p>One</p><p>Two</p>' },
    ],
  }), ashbyEntry);
  assert.equal(ashby.descriptions.get('1b2c3d4e-0000-4000-8000-000000000011'), 'Plain text');
  assert.equal(ashby.descriptions.get('1b2c3d4e-0000-4000-8000-000000000012'), 'One\nTwo');
  assert.equal(ashby.descriptions.get('1b2c3d4e-0000-4000-8000-000000000013'), 'One\nTwo');
});

test('readBoardSource attaches descriptions only to matched Lever postings', async () => {
  const { fetchImpl } = stubFetch({ [leverRobots]: { body: leverRobotsBody }, [leverUrl]: { body: leverFixture }, [leverTailUrl]: { body: '[]' } });
  const found = [];
  await readBoardSource({ source: 'lever', boards: [leverEntry], profiles, summary: { boards: [] }, found, fetchImpl, sleep: async () => {} });
  assert.equal(found.length, 2);
  for (const item of found) {
    assert.ok(item.profileId);
    assert.ok(item.card);
    assert.equal(item.description, 'Synthetic description.');
  }
});

test('readGreenhouseDescriptions reads up to 25 jobs, decodes entity HTML and defers the rest', async () => {
  const jobs = Array.from({ length: 27 }, (_, i) => {
    const sourceId = String(1000000100 + i);
    return { id: `greenhouse:${sourceId}`, board: 'examplecorp', sourceId };
  });
  const routes = { [robotsUrl]: { body: 'User-agent: *\nAllow: /\n' } };
  for (const job of jobs) {
    const content = job === jobs[0]
      ? '&lt;h2&gt;Requirements&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;Python&lt;/li&gt;&lt;/ul&gt;'
      : `<p>Role ${job.sourceId}</p>`;
    routes[`https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/${job.sourceId}`] = {
      body: JSON.stringify({ id: Number(job.sourceId), content }),
    };
  }
  const { fetchImpl, calls } = stubFetch(routes);
  const sleeps = [];
  const shared = { robotsByHost: new Map(), rateLimited: false };
  const result = await readGreenhouseDescriptions({ jobs, shared, fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, now: () => 0 });
  assert.equal(calls.length, 26);
  assert.equal(sleeps.length, 25);
  assert.ok(sleeps.every((ms) => ms === 1000));
  assert.equal(result.fetched, 25);
  assert.equal(result.deferred, 2);
  assert.deepEqual(result.failed, []);
  assert.equal(result.reason, null);
  assert.equal(result.texts.get(jobs[0].id), 'Requirements\n- Python');
});

test('readGreenhouseDescriptions stops on time budget, rate limits, 5xx and network errors', async () => {
  const jobs = [1, 2, 3].map((n) => ({ id: `greenhouse:${n}`, board: 'examplecorp', sourceId: String(n) }));
  const routes = {
    [robotsUrl]: { body: 'User-agent: *\nAllow: /\n' },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/1': { body: JSON.stringify({ id: 1, content: '<p>One</p>' }) },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/2': { body: JSON.stringify({ id: 2, content: '<p>Two</p>' }) },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/3': { body: JSON.stringify({ id: 3, content: '<p>Three</p>' }) },
  };
  let tick = 0;
  const budgetFetch = stubFetch(routes);
  const budget = await readGreenhouseDescriptions({
    jobs,
    shared: { robotsByHost: new Map(), rateLimited: false },
    fetchImpl: budgetFetch.fetchImpl,
    sleep: async () => {},
    now: () => (tick++ * 60000),
  });
  assert.equal(budget.fetched, 1);
  assert.equal(budget.deferred, 2);
  assert.match(budget.reason, /120 seconds/);

  const limitedShared = { robotsByHost: new Map(), rateLimited: false };
  const fetch429 = stubFetch({
    ...routes,
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/2': { status: 429 },
  });
  const res429 = await readGreenhouseDescriptions({ jobs, shared: limitedShared, fetchImpl: fetch429.fetchImpl, sleep: async () => {}, now: () => 0 });
  assert.equal(limitedShared.rateLimited, true);
  assert.equal(res429.fetched, 1);
  assert.equal(res429.deferred, 2);
  assert.match(res429.reason, /HTTP 429/);

  const skippedFetch = stubFetch(routes);
  const skipped = await readGreenhouseDescriptions({ jobs, shared: limitedShared, fetchImpl: skippedFetch.fetchImpl, sleep: async () => {}, now: () => 0 });
  assert.equal(skippedFetch.calls.length, 0);
  assert.equal(skipped.deferred, 3);
  assert.match(skipped.reason, /slow down/);

  for (const route of [{ status: 503 }, new Error('socket hang up')]) {
    const stopFetch = stubFetch({
      ...routes,
      'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/2': route,
    });
    const stopped = await readGreenhouseDescriptions({
      jobs,
      shared: { robotsByHost: new Map(), rateLimited: false },
      fetchImpl: stopFetch.fetchImpl,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(stopped.fetched, 1);
    assert.equal(stopped.deferred, 2);
    assert.ok(stopped.reason);
  }
});

test('readGreenhouseDescriptions marks bad responses failed, reuses robots and obeys disallow', async () => {
  const jobs = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `greenhouse:${n}`, board: n === 6 ? 'secret' : 'examplecorp', sourceId: String(n) }));
  const { fetchImpl, calls } = stubFetch({
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/1': { status: 404 },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/2': { body: '{not json' },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/3': { body: JSON.stringify({ id: 999, content: '<p>Mismatch</p>' }) },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4': { body: JSON.stringify({ id: 4, content: '   ' }) },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/5': { body: 'x'.repeat(2 * 1024 * 1024 + 1) },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/7': { body: JSON.stringify({ id: 7, content: '<p>Good</p>' }) },
  });
  const shared = {
    robotsByHost: new Map([['boards-api.greenhouse.io', { robots: parseRobots('User-agent: *\nDisallow: /v1/boards/secret/\n') }]]),
    rateLimited: false,
  };
  const result = await readGreenhouseDescriptions({ jobs, shared, fetchImpl, sleep: async () => {}, now: () => 0 });
  assert.equal(calls.some((call) => call.url.endsWith('/robots.txt')), false);
  assert.equal(calls.some((call) => call.url.includes('/secret/')), false);
  assert.deepEqual(result.failed, ['greenhouse:1', 'greenhouse:2', 'greenhouse:3', 'greenhouse:4', 'greenhouse:5', 'greenhouse:6']);
  assert.equal(result.fetched, 1);
  assert.equal(result.texts.get('greenhouse:7'), 'Good');
});
