import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FetchError, SOURCE_BUDGET_MS, SOURCE_TERMS, USER_AGENT, boardSources, matchingProfiles, parseGreenhouseJobs, parseRobots, readBoardSource, robotsAllows, titleMatches } from '../scripts/lib/ats.mjs';
import { identifyJobUrl } from '../scripts/lib/sources.mjs';

const fixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');
const robotsUrl = SOURCE_TERMS.greenhouse.robotsUrl;
const boardUrl = 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs';
const profiles = [{ id: 'mobile', search: { keywords: ['Flutter', 'iOS'] } }, { id: 'systems', search: { keywords: ['C'] } }];
const entry = { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' };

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

test('robots errors stop board reads while 404 allows them', async () => {
  for (const route of [{ status: 503 }, new Error('offline'), { status: 401 }]) {
    const { promise, calls } = readerSetup({ [robotsUrl]: route });
    const result = await promise;
    assert.equal(result.status, 'error');
    assert.equal(calls.length, 1);
    assert.equal(result.closeScope, null);
  }
  const { promise, calls } = readerSetup({ [robotsUrl]: { status: 404 }, [boardUrl]: { body: fixture } });
  assert.equal((await promise).status, 'ok');
  assert.equal(calls.length, 2);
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
