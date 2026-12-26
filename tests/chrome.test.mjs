import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CHROME_DETAIL_READ_SCRIPT,
  CHROME_READ_SCRIPT,
  FEED_URL,
  cardsFromRead,
  checkChromePage,
  checkChromeSession,
  ingestChromeDetails,
  ingestChromeRun,
  planChromeDetails,
  planChromeRun,
  readChecksum,
  readMatchesTarget,
  validateDetailReadEntry,
  validateReadEntry,
} from '../scripts/lib/chrome.mjs';
import { newRunSummary, writeRunSummary } from '../scripts/lib/discover.mjs';
import { LINKEDIN_DAILY_PAGE_LIMIT } from '../scripts/lib/linkedin-guard.mjs';
import { parseJobPage } from '../scripts/lib/linkedin-detail.mjs';
import { parseSearchResults } from '../scripts/lib/jobs.mjs';
import { addBoard, setLinkedinDetail, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const liveFixture = readFileSync(new URL('./fixtures/linkedin-search-results-live.html', import.meta.url), 'utf8');
const greenhouseFixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');
const jobFixture = readFileSync(new URL('./fixtures/linkedin-job-page.html', import.meta.url), 'utf8');
const FIXTURE_JOB = '4200000001';
const EASY_BUTTON = '<button type="button" componentkey="00000000-0000-4000-8000-000000000003" aria-label="Easy Apply to this job"><span><svg aria-hidden="true"></svg><span>Easy Apply</span></span></button>';
const EXTERNAL_APPLY = '<a href="https://www.linkedin.com/redir/redirect/?url=https%3A%2F%2Fjobs.example.com%2Fapply%2F1" aria-label="Apply on company website"><span>Apply</span></a>';
const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const FIXED = () => new Date('2026-12-03T08:00:00.000Z');
const MEMBER = { member: 3, guest: 0 };
const SEARCH_URL = 'https://www.linkedin.com/jobs/search-results/?keywords=Flutter';
const probe = spawnSync('agent-browser', ['--version'], { encoding: 'utf8' });
const hasAgentBrowser = !probe.error && probe.status === 0;
const execFileAsync = promisify(execFile);

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-chrome-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupHome(t) {
  const home = join(makeTmp(t), 'home');
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.companyBlocklist = ['Contoso Ltd'];
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Flutter'], locations: ['Remote', 'Singapore'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
    });
  });
  return home;
}

function entry(read) {
  return { read, sum: readChecksum(JSON.stringify(read)) };
}

function card(id, title, company = 'Acme', place = 'Remote (Remote)') {
  return { id, hidden: title, lines: [`${title} (Verified job)`, company, place, 'Easy Apply'], link: null, time: null };
}

function cardsRange(start, count) {
  return Array.from({ length: count }, (_, index) => card(String(4500000000 + start + index), `Flutter Engineer ${start + index}`));
}

function searchRead(url, cards, overrides = {}) {
  return { url, title: 'Flutter jobs | LinkedIn', links: MEMBER, locationLabel: null, headings: [], cards, ...overrides };
}

function feedRead(overrides = {}) {
  return { url: FEED_URL, title: 'Feed | LinkedIn', links: MEMBER, locationLabel: null, headings: [], cards: [], ...overrides };
}

function byId(cards) {
  return [...cards].sort((a, b) => a.id.localeCompare(b.id));
}

function runFiles(home) {
  const runs = join(home, 'runs');
  return existsSync(runs) ? readdirSync(runs) : [];
}

function jobPageHtml(id, page = jobFixture) {
  const html = page.replaceAll(FIXTURE_JOB, id);
  const top = html.slice(html.indexOf('<section'), html.indexOf('</section>') + '</section>'.length);
  const boxStart = html.indexOf('<span tabindex="-1" data-testid="expandable-text-box">');
  const box = html.slice(boxStart, html.indexOf('</button></span>', boxStart) + '</button></span>'.length);
  return [top, '<h2>About the job</h2>', box].join('\n');
}

function jobRead(id, overrides = {}) {
  return { url: `https://www.linkedin.com/jobs/view/${id}/`, title: 'Flutter Engineer | LinkedIn', links: MEMBER, html: jobPageHtml(id), ...overrides };
}

function jobPages(plan, reads) {
  return { planId: plan.planId, pages: reads.map((read, n) => ({ n, ...entry(read) })) };
}

function idOf(target) {
  return target.jobId.slice('linkedin:'.length);
}

async function chromeRun(t, cards = cardsRange(0, 3), dailyCap = 10) {
  const home = setupHome(t);
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = dailyCap;
  });
  const plan = planChromeRun({ home, pages: '1' });
  const input = {
    planId: plan.planId,
    session: entry(feedRead()),
    pages: [
      { n: 0, ...entry(searchRead(plan.targets[0].url, cards)) },
      { n: 1, ...entry(searchRead(plan.targets[1].url, [], { headings: ['No results found'] })) },
    ],
  };
  const { summary } = await ingestChromeRun({ home, pages: '1', input, clock: FIXED });
  return { home, runId: summary.id };
}

function savedRun(home, runId) {
  return JSON.parse(readFileSync(join(home, 'runs', `${runId}.json`), 'utf8'));
}

async function pageBrowser(t, name, respond) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(respond(request.url));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-chrome-'));
  const launch = ['--session', `cv-apply-test-${name}-${process.pid}`, '--json', '--profile', profileDir, '--no-webmcp'];
  t.after(() => {
    spawnSync('agent-browser', [...launch, 'close'], { encoding: 'utf8', timeout: 30000 });
    server.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = async (args, input) => {
    const child = execFileAsync('agent-browser', [...launch, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    child.child.stdin.end(input ?? '');
    const { stdout } = await child;
    return JSON.parse(stdout).data;
  };
  const evaluate = async (script) => {
    const data = await run(['eval', '--stdin'], `JSON.stringify(${script})`);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };
  return { run, evaluate, base: `http://127.0.0.1:${server.address().port}` };
}

test('validateReadEntry accepts an exact read and rejects any hand-copy change', () => {
  const read = searchRead(SEARCH_URL, [card('4488625975', 'Sr. Flutter Engineer')]);
  const good = entry(read);
  assert.ok(CHROME_READ_SCRIPT.includes('function readChecksum(text)'));
  assert.equal(validateReadEntry(good, 'Page 0'), good.read);
  const changed = JSON.parse(JSON.stringify(good));
  changed.read.cards[0].id = '4488625976';
  assert.throws(() => validateReadEntry(changed, 'Page 0'), (err) => err instanceof UserError && /does not match its sum/.test(err.message));
  const reordered = { read: { title: read.title, ...read }, sum: good.sum };
  assert.throws(() => validateReadEntry(reordered, 'Page 0'), /does not match its sum/);
  assert.throws(() => validateReadEntry({ read }, 'Page 0'), /no valid sum/);
  assert.throws(() => validateReadEntry(entry({ ...read, cards: [{ ...read.cards[0], id: 'abc' }] }), 'Page 0'), /6 to 20 digits/);
  assert.throws(() => validateReadEntry(entry({ ...read, cards: [read.cards[0], read.cards[0]] }), 'Page 0'), /appears twice/);
});

test('cardsFromRead maps read script fields the same way the HTML parser does', () => {
  const expected = parseSearchResults(liveFixture).cards.find((item) => item.id === '4488625975');
  const read = searchRead(
    SEARCH_URL,
    [card('4488625975', 'Sr. Flutter Engineer', 'Telna', 'Ontario, Canada (Hybrid)'), { id: '4488625999', hidden: null, lines: [], link: null, time: null }],
    { locationLabel: 'Location Canada', headings: ['No results found'] },
  );
  const parsed = cardsFromRead(read);
  assert.deepEqual(parsed.cards[0], {
    id: '4488625975',
    source: 'linkedin',
    url: 'https://www.linkedin.com/jobs/view/4488625975/',
    title: 'Sr. Flutter Engineer',
    company: 'Telna',
    location: 'Ontario, Canada',
    workType: 'hybrid',
    postedAt: null,
    easyApply: true,
  });
  assert.deepEqual(parsed.cards[0], expected);
  assert.deepEqual(parsed.incomplete, ['4488625999']);
  assert.equal(parsed.emptyMarker, true);
  assert.equal(parsed.locationFilter, 'Canada');
});

test('Chrome page and session checks fail closed without signed-in menu links', () => {
  assert.equal(checkChromeSession(feedRead()).state, 'ok');
  assert.equal(checkChromeSession(feedRead({ url: 'https://www.linkedin.com/' })).state, 'unknown');
  assert.equal(checkChromePage(searchRead(SEARCH_URL, [])).state, 'ok');
  assert.equal(checkChromePage(searchRead(SEARCH_URL, [], { links: { member: 0, guest: 2 } })).state, 'signed-out');
  assert.equal(checkChromePage(searchRead(SEARCH_URL, [], { links: { member: 2, guest: 1 } })).state, 'signed-out');
  const unconfirmed = checkChromePage(searchRead(SEARCH_URL, [], { links: { member: 0, guest: 0 } }));
  assert.equal(unconfirmed.state, 'unknown');
  assert.match(unconfirmed.reason, /Chrome/);
  assert.equal(checkChromePage(searchRead('https://www.linkedin.com/checkpoint/challenge/abc', [])).state, 'checkpoint');
  assert.equal(checkChromePage(searchRead('https://example.com/jobs/search/', [])).state, 'off-site');
  assert.equal(checkChromePage(searchRead('https://www.linkedin.com/login?session_redirect=x', [], { links: { member: 0, guest: 1 } })).state, 'signed-out');
});

test('readMatchesTarget binds a read to its own search', () => {
  const target = 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Remote&start=25';
  assert.equal(readMatchesTarget('https://www.linkedin.com/jobs/search-results/?keywords=Flutter&start=25&currentJobId=1', target), true);
  assert.equal(readMatchesTarget('https://www.linkedin.com/jobs/search-results/?keywords=Flutter', target), true);
  assert.equal(readMatchesTarget('https://www.linkedin.com/jobs/search-results/?keywords=Flutter&start=50', target), false);
  assert.equal(readMatchesTarget('https://www.linkedin.com/jobs/search-results/?keywords=iOS', target), false);
  assert.equal(readMatchesTarget('https://www.linkedin.com/feed/', target), false);
});

test('ingestChromeRun saves jobs and writes the run summary', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '1' });
  assert.equal(plan.targets.length, 2);
  assert.equal(plan.readScript, CHROME_READ_SCRIPT);
  assert.equal(plan.sessionUrl, FEED_URL);
  const input = {
    planId: plan.planId,
    session: entry(feedRead()),
    pages: [
      { n: 0, ...entry(searchRead(plan.targets[0].url, [...cardsRange(0, 2), card('4500000099', 'Flutter Lead', 'Contoso Ltd')])) },
      { n: 1, ...entry(searchRead(plan.targets[1].url, cardsRange(10, 2))) },
    ],
  };
  const { summary, exitCode } = await ingestChromeRun({ home, pages: '1', input, clock: FIXED });
  assert.equal(exitCode, 0);
  assert.equal(summary.outcome, 'completed');
  assert.equal(summary.options.browser, 'chrome');
  assert.deepEqual(summary.totals, { pages: 2, found: 5, new: 4, seenAgain: 0, reposts: 0, blocked: 1, closed: 0, incomplete: 0, unrecognisedPages: 0, locationIgnored: 0, filtersDropped: 0 });
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 4);
  assert.equal(runFiles(home).length, 2);
  assert.deepEqual(summary.sources.map((entry) => [entry.source, entry.status, entry.complete]), [['linkedin', 'ok', true]]);
  assert.equal(summary.sources[0].new, summary.totals.new);
  assert.equal(summary.allSourcesFailed, false);
});

test('ingestChromeRun reads listed Greenhouse boards', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'config', (config) => addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' }));
  const plan = planChromeRun({ home, pages: '1' });
  const input = { planId: plan.planId, session: entry(feedRead()), pages: plan.targets.map((target, n) => ({ n, ...entry(searchRead(target.url, cardsRange(n * 10, 2))) })) };
  const fetchImpl = async (url) => url.endsWith('/robots.txt') ? new Response('User-agent: *\n') : new Response(greenhouseFixture);
  const { summary, exitCode } = await ingestChromeRun({ home, pages: '1', input, clock: FIXED, fetchImpl, sleep: async () => {} });
  assert.equal(exitCode, 0);
  assert.ok(Object.values(readDocument(home, 'jobs').jobs).some((job) => job.source === 'greenhouse'));
  assert.equal(summary.boards.length, 1);
  assert.equal(summary.boards[0].status, 'ok');
});

test('ingestChromeRun stops before any search when the feed is not signed in', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '1' });
  const input = { planId: plan.planId, session: entry(feedRead({ url: 'https://www.linkedin.com/login', links: { member: 0, guest: 1 } })), pages: [] };
  const { summary, exitCode } = await ingestChromeRun({ home, pages: '1', input, clock: FIXED });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.deepEqual({ state: summary.stop.state, profileId: summary.stop.profileId, searchUrl: summary.stop.searchUrl }, { state: 'signed-out', profileId: null, searchUrl: FEED_URL });
  assert.deepEqual(summary.profiles, []);
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 0);
  assert.equal(summary.sources[0].status, 'blocked');
  assert.equal(summary.allSourcesFailed, true);
});

test('ingestChromeRun stops at a checkpoint and keeps the jobs read before it', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '2' });
  const input = {
    planId: plan.planId,
    session: entry(feedRead()),
    pages: [
      { n: 0, ...entry(searchRead(plan.targets[0].url, cardsRange(0, 25))) },
      { n: 1, ...entry(searchRead('https://www.linkedin.com/checkpoint/challenge/abc', [])) },
    ],
  };
  const { summary, exitCode } = await ingestChromeRun({ home, pages: '2', input, clock: FIXED });
  assert.equal(exitCode, 3);
  assert.equal(summary.stop.state, 'checkpoint');
  assert.equal(summary.stop.searchUrl, plan.targets[1].url);
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 25);
});

test('ingestChromeRun skips finished locations, ignores extra reads and rejects missing pages', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '2' });
  const done = await ingestChromeRun({
    home,
    pages: '2',
    clock: FIXED,
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(plan.targets[0].url, cardsRange(0, 3))) },
        { n: 1, ...entry(searchRead(plan.targets[1].url, cardsRange(30, 3))) },
        { n: 2, ...entry(searchRead(plan.targets[2].url, cardsRange(60, 3))) },
      ],
    },
  });
  assert.equal(done.exitCode, 0);
  assert.equal(done.summary.totals.pages, 2);
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 6);

  const other = setupHome(t);
  const otherPlan = planChromeRun({ home: other, pages: '1' });
  await assert.rejects(
    ingestChromeRun({ home: other, pages: '1', clock: FIXED, input: { planId: otherPlan.planId, session: entry(feedRead()), pages: [{ n: 1, ...entry(searchRead(otherPlan.targets[1].url, cardsRange(0, 2))) }] } }),
    (err) => err instanceof UserError && /Page 0 .* is missing/.test(err.message),
  );
  assert.deepEqual(runFiles(other), []);
  assert.equal(Object.keys(readDocument(other, 'jobs').jobs).length, 0);
});

test('ingestChromeRun rejects a changed plan and a read pasted against the wrong target', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '1' });
  await assert.rejects(
    ingestChromeRun({ home, pages: '1', clock: FIXED, input: { planId: 'deadbeef', session: entry(feedRead()), pages: [] } }),
    /plan changed/,
  );
  await assert.rejects(
    ingestChromeRun({
      home,
      pages: '1',
      clock: FIXED,
      input: { planId: plan.planId, session: entry(feedRead()), pages: [{ n: 0, ...entry(searchRead('https://www.linkedin.com/jobs/search-results/?keywords=iOS', cardsRange(0, 2))) }] },
    }),
    /not the search the plan lists/,
  );
  assert.deepEqual(runFiles(home), []);
});

test('ingestChromeRun reports a location LinkedIn ignored as location-ignored', async (t) => {
  const home = setupHome(t);
  const plan = planChromeRun({ home, pages: '1' });
  const misplaced = [card('4500000201', 'Flutter Developer', 'Acme', 'Toronto, Canada (Hybrid)')];
  const { summary, exitCode } = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(plan.targets[0].url, cardsRange(0, 2))) },
        { n: 1, ...entry(searchRead(plan.targets[1].url, misplaced, { locationLabel: 'Location Canada' })) },
      ],
    },
  });
  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'location-ignored');
  assert.equal(summary.profiles[0].searches[1].locationShown, 'Canada');
  assert.equal(summary.profiles[0].searches[1].finalUrl, plan.targets[1].url);
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 2);
});

test('discover detail plan picks the run\'s new matching LinkedIn jobs up to the per-run cap', async (t) => {
  const { home, runId } = await chromeRun(t, [...cardsRange(0, 3), card('4500000099', 'Flutter Lead', 'Contoso Ltd'), card('4500000050', 'Product Designer')]);
  updateDocument(home, 'config', (config) => setLinkedinDetail(config, 2));
  const plan = planChromeDetails({ home, runId });
  assert.equal(plan.runId, runId);
  assert.equal(plan.limit, 2);
  assert.equal(plan.deferred, 1);
  assert.equal(plan.reason, null);
  assert.equal(plan.readScript, CHROME_DETAIL_READ_SCRIPT);
  assert.deepEqual(plan.targets, [
    { n: 0, jobId: 'linkedin:4500000000', url: 'https://www.linkedin.com/jobs/view/4500000000/' },
    { n: 1, jobId: 'linkedin:4500000001', url: 'https://www.linkedin.com/jobs/view/4500000001/' },
  ]);
  assert.equal(planChromeDetails({ home, runId }).planId, plan.planId);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4500000000'].lastSeenAt = '2026-12-01T00:00:00.000Z';
  });
  assert.deepEqual(planChromeDetails({ home, runId }).targets.map((target) => target.jobId), ['linkedin:4500000001', 'linkedin:4500000002']);
});

test('discover detail plan refuses runs it cannot read job pages for', async (t) => {
  const { home, runId } = await chromeRun(t);
  assert.throws(() => planChromeDetails({ home, runId: 'latest' }), (err) => err instanceof UserError && /--run must be/.test(err.message));
  assert.throws(() => planChromeDetails({ home, runId: '20261203T090000Z' }), /missing or could not be read/);
  const other = newRunSummary({ startedAt: '2026-12-04T00:00:00.000Z', pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
  writeRunSummary(home, other);
  assert.throws(() => planChromeDetails({ home, runId: other.id }), /not a Claude in Chrome discovery run/);
  assert.equal(planChromeDetails({ home, runId }).targets.length, 3);

  const blocked = setupHome(t);
  const searchPlan = planChromeRun({ home: blocked, pages: '1' });
  const { summary } = await ingestChromeRun({ home: blocked, pages: '1', clock: FIXED, input: { planId: searchPlan.planId, session: entry(feedRead({ url: 'https://www.linkedin.com/login', links: { member: 0, guest: 1 } })), pages: [] } });
  const none = planChromeDetails({ home: blocked, runId: summary.id });
  assert.deepEqual(none.targets, []);
  assert.match(none.reason, /LinkedIn was not read/);
});

test('discover detail ingest saves descriptions and apply details into the same run summary', async (t) => {
  const { home, runId } = await chromeRun(t);
  const plan = planChromeDetails({ home, runId });
  const ids = plan.targets.map(idOf);
  const external = jobRead(ids[1], { html: jobPageHtml(ids[1], jobFixture.replace(EASY_BUTTON, EXTERNAL_APPLY)) });
  const input = jobPages(plan, [jobRead(ids[0]), external, jobRead(ids[2])]);
  const { summary, exitCode } = await ingestChromeDetails({ home, runId, input, clock: FIXED });
  assert.equal(exitCode, 0);
  assert.equal(summary.id, runId);
  assert.deepEqual(summary.descriptions.jobPages, {
    limit: 10,
    opened: 3,
    saved: 3,
    failed: 0,
    failures: [],
    deferred: 0,
    reason: null,
    stop: null,
    counts: {
      sightings: 3,
      distinct: 3,
      alreadyDescribed: 0,
      excluded: 0,
      eligible: 3,
      exact: 3,
      variant: 0,
      selected: 3,
      opened: 3,
      saved: 3,
      failed: 0,
      deferred: 0,
      excludedByReason: { blocked: 0, repost: 0, status: 0, forgotten: 0, invalid: 0, profile: 0, title: 0, workType: 0, level: 0, laterRun: 0 },
    },
    jobs: [
      { jobId: 'linkedin:4500000000', sourceId: '4500000000', title: 'Flutter Engineer 0', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
      { jobId: 'linkedin:4500000001', sourceId: '4500000001', title: 'Flutter Engineer 1', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
      { jobId: 'linkedin:4500000002', sourceId: '4500000002', title: 'Flutter Engineer 2', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
    ],
  });
  assert.equal(summary.descriptions.saved, 3);
  assert.equal(runFiles(home).length, 2);
  assert.deepEqual(savedRun(home, runId).descriptions.jobPages, summary.descriptions.jobPages);
  assert.match(readFileSync(join(home, 'runs', `${runId}.md`), 'utf8'), /## LinkedIn job pages/);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs[`linkedin:${ids[0]}`].descriptionSource, 'detail-page');
  assert.ok(jobs[`linkedin:${ids[0]}`].descriptionFile);
  assert.equal(jobs[`linkedin:${ids[0]}`].easyApply, true);
  assert.equal(jobs[`linkedin:${ids[0]}`].workType, 'remote');
  assert.equal(jobs[`linkedin:${ids[1]}`].easyApply, false);
  assert.equal(jobs[`linkedin:${ids[1]}`].applyUrl, 'https://jobs.example.com/apply/1');
  assert.equal(jobs[`linkedin:${ids[1]}`].workType, 'remote');
  await assert.rejects(ingestChromeDetails({ home, runId, input, clock: FIXED }), /already has its LinkedIn job pages read/);
  assert.throws(() => planChromeDetails({ home, runId }), /already has its LinkedIn job pages read/);
});

test('discover detail ingest stops at a guard page and after two unreadable pages', async (t) => {
  const stopped = await chromeRun(t);
  const stopPlan = planChromeDetails({ home: stopped.home, runId: stopped.runId });
  const stopIds = stopPlan.targets.map(idOf);
  const checkpoint = jobRead(stopIds[1], { url: 'https://www.linkedin.com/checkpoint/challenge/abc', links: { member: 0, guest: 0 }, html: '' });
  const first = await ingestChromeDetails({ home: stopped.home, runId: stopped.runId, input: jobPages(stopPlan, [jobRead(stopIds[0]), checkpoint]), clock: FIXED });
  assert.equal(first.exitCode, 3);
  assert.equal(first.summary.outcome, 'stopped');
  assert.equal(first.summary.stop.state, 'checkpoint');
  assert.equal(first.summary.stop.searchUrl, stopPlan.targets[1].url);
  assert.deepEqual(
    { opened: first.summary.descriptions.jobPages.opened, saved: first.summary.descriptions.jobPages.saved, deferred: first.summary.descriptions.jobPages.deferred, state: first.summary.descriptions.jobPages.stop.state },
    { opened: 2, saved: 1, deferred: 2, state: 'checkpoint' },
  );

  const unreadable = await chromeRun(t);
  const plan = planChromeDetails({ home: unreadable.home, runId: unreadable.runId });
  const ids = plan.targets.map(idOf);
  const { summary, exitCode } = await ingestChromeDetails({ home: unreadable.home, runId: unreadable.runId, input: jobPages(plan, [jobRead(ids[0], { html: '' }), jobRead(ids[1], { html: '' })]), clock: FIXED });
  assert.equal(exitCode, 0);
  assert.deepEqual({ opened: summary.descriptions.jobPages.opened, failed: summary.descriptions.jobPages.failed, deferred: summary.descriptions.jobPages.deferred }, { opened: 2, failed: 2, deferred: 1 });
  assert.match(summary.descriptions.jobPages.reason, /2 LinkedIn job pages in a row/);
  assert.equal(readDocument(unreadable.home, 'jobs').jobs[`linkedin:${ids[0]}`].descriptionFailedAt, FIXED().toISOString());
  assert.equal(readDocument(unreadable.home, 'jobs').jobs[`linkedin:${ids[0]}`].descriptionFailedReason, 'no-description');
  assert.deepEqual(summary.descriptions.jobPages.failures.map((entry) => entry.reason), ['no-description', 'no-description']);
});

test('discover detail ingest accepts a shorter read only at the time limit', async (t) => {
  const { home, runId } = await chromeRun(t);
  const plan = planChromeDetails({ home, runId });
  const ids = plan.targets.map(idOf);
  const short = jobPages(plan, [jobRead(ids[0])]);
  await assert.rejects(ingestChromeDetails({ home, runId, input: short, clock: FIXED }), (err) => err instanceof UserError && /Job page 1 .* is missing/.test(err.message));
  assert.equal(savedRun(home, runId).descriptions.jobPages.opened, 0);
  assert.equal(readDocument(home, 'jobs').jobs[`linkedin:${ids[0]}`].descriptionFile, undefined);
  const { summary, exitCode } = await ingestChromeDetails({ home, runId, input: { ...short, timeUp: true }, clock: FIXED });
  assert.equal(exitCode, 0);
  assert.deepEqual({ opened: summary.descriptions.jobPages.opened, saved: summary.descriptions.jobPages.saved, deferred: summary.descriptions.jobPages.deferred }, { opened: 1, saved: 1, deferred: 2 });
  assert.match(summary.descriptions.jobPages.reason, /were used up/);
});

test('discover detail ingest rejects hand-copy changes, gaps, a wrong n and a changed plan', async (t) => {
  const { home, runId } = await chromeRun(t);
  const plan = planChromeDetails({ home, runId });
  const ids = plan.targets.map(idOf);
  const good = jobPages(plan, [jobRead(ids[0]), jobRead(ids[1]), jobRead(ids[2])]);
  const ingest = (input) => ingestChromeDetails({ home, runId, input, clock: FIXED });
  await assert.rejects(ingest({ ...good, planId: 'deadbeef' }), /changed since discover detail plan/);
  await assert.rejects(ingest({ planId: plan.planId, pages: [] }), /starts with job page 0/);
  await assert.rejects(ingest({ planId: plan.planId, pages: [{ ...good.pages[1] }] }), /needs n 0/);
  const changed = JSON.parse(JSON.stringify(good));
  changed.pages[0].read.html = changed.pages[0].read.html.replace('Flutter', 'Kotlin');
  await assert.rejects(ingest(changed), /does not match its sum/);
  await assert.rejects(ingest(jobPages(plan, [jobRead(ids[1])])), /job page 1 of the plan/);
  await assert.rejects(ingest(jobPages(plan, [jobRead(ids[0], { html: 'x'.repeat(60001) })])), /read\.html must be text of at most 60000/);
  assert.equal(savedRun(home, runId).descriptions.jobPages.opened, 0);
  assert.ok(Object.values(readDocument(home, 'jobs').jobs).every((job) => !job.descriptionFile));
});

test('discover detail plan and ingest follow today\'s daily cap plus 3 spare and accept a prefix after a send', async (t) => {
  const capOne = await chromeRun(t, cardsRange(0, 6), 1);
  const planOne = planChromeDetails({ home: capOne.home, runId: capOne.runId, clock: FIXED, timeZone: 'UTC' });
  assert.equal(planOne.limit, 4);
  assert.equal(planOne.targets.length, 4);
  assert.equal(planOne.deferred, 2);
  assert.equal(planOne.reason, null);

  const capZero = await chromeRun(t, cardsRange(0, 5), 0);
  const planZero = planChromeDetails({ home: capZero.home, runId: capZero.runId, clock: FIXED, timeZone: 'UTC' });
  assert.deepEqual(planZero.targets, []);
  assert.equal(planZero.limit, 0);
  assert.equal(planZero.deferred, 5);
  assert.match(planZero.reason, /daily cap is 0/);

  updateDocument(capOne.home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'greenhouse:1', source: 'greenhouse', mode: 'assisted', submittedAt: FIXED().toISOString(), localDate: '2026-12-03' });
  });
  assert.equal(planChromeDetails({ home: capOne.home, runId: capOne.runId, clock: FIXED, timeZone: 'UTC' }).limit, 4);
  updateDocument(capOne.home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'linkedin:1', source: 'linkedin', mode: 'assisted', submittedAt: FIXED().toISOString(), localDate: '2026-12-03' });
  });
  assert.equal(planChromeDetails({ home: capOne.home, runId: capOne.runId, clock: FIXED, timeZone: 'UTC' }).limit, 0);
  const reads = planOne.targets.map((target) => jobRead(idOf(target)));
  const ingested = await ingestChromeDetails({ home: capOne.home, runId: capOne.runId, input: jobPages(planOne, reads), clock: FIXED, timeZone: 'UTC' });
  assert.equal(ingested.exitCode, 0);
  assert.equal(ingested.summary.descriptions.jobPages.saved, 4);
  assert.equal(ingested.summary.descriptions.jobPages.limit, planOne.targets.length);
  assert.equal(ingested.summary.descriptions.jobPages.deferred, 2);

  const other = await chromeRun(t, cardsRange(0, 4), 1);
  const otherInput = jobPages({ planId: '00000000' }, [jobRead('4500000000')]);
  await assert.rejects(ingestChromeDetails({ home: other.home, runId: other.runId, input: otherInput, clock: FIXED, timeZone: 'UTC' }), /changed since discover detail plan/);
});

test('validateDetailReadEntry checks the sum and the page fields', () => {
  const good = entry(jobRead('4500000000'));
  assert.equal(validateDetailReadEntry(good, 'Job page 0'), good.read);
  assert.ok(CHROME_DETAIL_READ_SCRIPT.includes('function readChecksum(text)'));
  assert.throws(() => validateDetailReadEntry(entry({ ...good.read, links: null }), 'Job page 0'), /read\.links must be an object/);
  assert.throws(() => validateDetailReadEntry(entry({ ...good.read, html: null }), 'Job page 0'), /read\.html must be text/);
});

test('cv-apply CLI chrome and discover plan/ingest commands', (t) => {
  const home = setupHome(t);
  const env = { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser' };
  const cli = (args, input) => spawnSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8', input });

  const script = cli(['chrome', 'script']);
  assert.equal(script.status, 0);
  assert.deepEqual(JSON.parse(script.stdout), { sessionUrl: FEED_URL, readScript: CHROME_READ_SCRIPT });

  assert.equal(cli(['chrome', 'check'], JSON.stringify(entry(feedRead()))).status, 0);
  const guest = cli(['chrome', 'check'], JSON.stringify(entry(feedRead({ links: { member: 0, guest: 1 } }))));
  assert.equal(guest.status, 3);
  assert.equal(JSON.parse(guest.stdout).state, 'signed-out');

  const planned = cli(['discover', 'plan']);
  assert.equal(planned.status, 0);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.targets.length, 2);
  assert.equal(cli(['discover', 'plan', '--headed']).status, 2);

  const input = {
    planId: plan.planId,
    session: entry(feedRead()),
    pages: plan.targets.map((target, index) => ({ n: target.n, ...entry(searchRead(target.url, cardsRange(index * 10, 2))) })),
  };
  const ingested = cli(['discover', 'ingest'], JSON.stringify(input));
  assert.equal(ingested.status, 0, ingested.stderr);
  assert.equal(JSON.parse(ingested.stdout).totals.new, 4);

  const status = cli(['status', '--browser', 'chrome']);
  assert.equal(status.status, 0);
  const parsedStatus = JSON.parse(status.stdout);
  assert.equal(parsedStatus.browserPath, 'chrome');
  assert.ok(!parsedStatus.missing.includes('agent-browser'));
  assert.ok(!parsedStatus.missing.includes('linkedin-sign-in'));
  assert.equal(cli(['status', '--browser', 'firefox']).status, 2);
});

test('cv-apply CLI discover detail plan and ingest commands', (t) => {
  const home = setupHome(t);
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
  });
  const env = { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser' };
  const cli = (args, input) => spawnSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8', input });
  const plan = JSON.parse(cli(['discover', 'plan']).stdout);
  const input = { planId: plan.planId, session: entry(feedRead()), pages: plan.targets.map((target, index) => ({ n: target.n, ...entry(searchRead(target.url, cardsRange(index * 10, 2))) })) };
  const ingested = cli(['discover', 'ingest'], JSON.stringify(input));
  assert.equal(ingested.status, 0, ingested.stderr);
  const runId = JSON.parse(ingested.stdout).id;
  assert.equal(cli(['discover', 'detail', 'plan']).status, 2);
  assert.equal(cli(['discover', 'detail', 'plan', '--run', runId, '--pages', '2']).status, 2);
  const planned = cli(['discover', 'detail', 'plan', '--run', runId]);
  assert.equal(planned.status, 0, planned.stderr);
  const detailPlan = JSON.parse(planned.stdout);
  assert.equal(detailPlan.targets.length, 4);
  const done = cli(['discover', 'detail', 'ingest', '--run', runId], JSON.stringify(jobPages(detailPlan, detailPlan.targets.map((target) => jobRead(idOf(target))))));
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(done.stdout).descriptions.jobPages.saved, 4);
});

test('the read script reads the saved LinkedIn page like the HTML parser', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const page = `<!doctype html><html><head><title>Flutter jobs | LinkedIn</title></head><body><nav><a href="https://www.linkedin.com/mynetwork/">My Network</a></nav>${liveFixture}</body></html>`;
  const { run, evaluate, base } = await pageBrowser(t, 'search', () => page);
  await run(['open', `${base}/jobs/search-results/?keywords=Flutter`]);
  const read = validateReadEntry(await evaluate(CHROME_READ_SCRIPT), 'The read');
  assert.deepEqual(read.links, { member: 1, guest: 0 });
  assert.deepEqual(byId(cardsFromRead(read).cards), byId(parseSearchResults(liveFixture).cards));

  await run(['eval', '--stdin'], `(() => {
    const original = document.querySelector('[componentkey="job-card-component-ref-4488625975"]');
    const copy = original.cloneNode(true);
    copy.querySelectorAll('[componentkey="job-card-component-ref-4488625975"]').forEach((element) => element.setAttribute('componentkey', 'job-card-component-ref-4999999999'));
    copy.setAttribute('componentkey', 'job-card-component-ref-4999999999');
    original.parentElement.appendChild(copy);
    original.remove();
    return true;
  })()`);
  const again = validateReadEntry(await evaluate(CHROME_READ_SCRIPT), 'The second read');
  const ids = again.cards.map((item) => item.id);
  assert.ok(ids.includes('4999999999'));
  assert.ok(ids.includes('4488625975'));
  assert.equal(again.cards.length, read.cards.length + 1);
});

test('the job page read script returns a small part of the page that the job page parser reads like the saved page', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const signedIn = jobFixture.replace('<body>', '<body><nav><a href="https://www.linkedin.com/notifications/">Notifications</a></nav>');
  const pages = {
    [`/jobs/view/${FIXTURE_JOB}/`]: signedIn,
    '/jobs/view/4200000002/': signedIn.replaceAll(FIXTURE_JOB, '4200000002').replace(EASY_BUTTON, EXTERNAL_APPLY),
    '/jobs/view/4200000003/': signedIn.replaceAll(FIXTURE_JOB, '4200000003').replaceAll('data-testid="expandable-text-box"', 'data-testid="other-box"'),
    '/jobs/view/4200000004/': signedIn
      .replaceAll(FIXTURE_JOB, '4200000004')
      .replace('<span>Remote</span>', '<span>Full-time</span>')
      .replace('<section class="bjx01a bjx02b" aria-label="Primary content">', '<section class="bjx01a bjx02b" aria-label="Primary content"><h1><span>Remote</span></h1><div role="heading"><span>Remote</span></div><div><span>Hybrid</span></div>'),
  };
  const { run, evaluate, base } = await pageBrowser(t, 'detail', (path) => pages[path] ?? '<!doctype html><title>Not found</title>');
  const readAt = async (id) => {
    await run(['open', `${base}/jobs/view/${id}/`]);
    return validateDetailReadEntry(await evaluate(CHROME_DETAIL_READ_SCRIPT), `Job page ${id}`);
  };
  const easy = await readAt(FIXTURE_JOB);
  assert.deepEqual(easy.links, { member: 1, guest: 0 });
  assert.deepEqual(parseJobPage(easy.html, FIXTURE_JOB), parseJobPage(jobFixture, FIXTURE_JOB));
  assert.ok(!easy.html.includes('class='));
  assert.ok(!easy.html.includes('<svg'));
  assert.ok(!easy.html.includes('Save the job'));
  assert.ok(!easy.html.includes('90K CAD'));
  const external = await readAt('4200000002');
  assert.deepEqual(parseJobPage(external.html, '4200000002'), { ...parseJobPage(jobFixture, FIXTURE_JOB), easyApply: false, applyUrl: 'https://jobs.example.com/apply/1' });
  const empty = await readAt('4200000003');
  assert.equal(empty.html, '');
  const decoy = await readAt('4200000004');
  const decoyPrimary = decoy.html.slice(0, decoy.html.indexOf('</section>') + '</section>'.length);
  assert.equal(decoyPrimary.includes('Remote'), false);
  assert.equal(decoyPrimary.includes('Hybrid'), false);
  assert.equal(parseJobPage(decoy.html, '4200000004').workType, null);
});

test('planChromeRun targets carry locationMode', (t) => {
  const home = setupHome(t);
  const initialPlan = planChromeRun({ home, pages: '1' });
  assert.deepEqual(initialPlan.targets.map((target) => target.locationMode), ['all', 'all']);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locationMode = 'fallback';
  });
  const fallbackPlan = planChromeRun({ home, pages: '1' });
  assert.deepEqual(fallbackPlan.targets.map((target) => target.locationMode), ['fallback', 'fallback']);
});

test('ingestChromeRun skips unread later location when fallback earlier location had cards', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locationMode = 'fallback';
  });
  const plan = planChromeRun({ home, pages: '1' });
  const { summary, exitCode } = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [{ n: 0, ...entry(searchRead(plan.targets[0].url, cardsRange(0, 2))) }],
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(summary.profiles[0].skippedLocations, ['Singapore']);
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 2);
});

test('ingestChromeRun refuses a missing later location when the earlier fallback location was ignored by LinkedIn', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locationMode = 'fallback';
  });
  const plan = planChromeRun({ home, pages: '1' });
  const misplaced = [card('4500000201', 'Flutter Developer', 'Acme', 'Toronto, Canada (Hybrid)')];
  await assert.rejects(
    ingestChromeRun({
      home,
      pages: '1',
      clock: FIXED,
      input: {
        planId: plan.planId,
        session: entry(feedRead()),
        pages: [{ n: 0, ...entry(searchRead(plan.targets[0].url, misplaced, { locationLabel: 'Location Canada' })) }],
      },
    }),
    (err) => err instanceof UserError && /is missing/.test(err.message),
  );
  assert.deepEqual(runFiles(home), []);
});

test('Chrome ingest and detail plan account for distinct IDs, zero targets, approved variant, live rechecks and exclude old unrelated jobs', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Mobile Developer'], locations: ['Remote', 'Singapore'], workTypes: ['remote'], postedWithin: 'week' },
    });
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4599999999'] = {
      id: 'linkedin:4599999999',
      source: 'linkedin',
      sourceId: '4599999999',
      url: 'https://www.linkedin.com/jobs/view/4599999999/',
      title: 'Mobile Developer',
      normalizedTitle: 'mobile developer',
      company: 'Old Unrelated Co',
      normalizedCompany: 'old unrelated co',
      location: 'Remote',
      workType: 'remote',
      postedAt: '2026-12-03',
      firstSeenAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: FIXED().toISOString(),
      profileIds: ['mobile'],
      alternates: [],
      status: 'new',
    };
  });

  const planZero = planChromeRun({ home, pages: '1' });
  const zeroIngest = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    input: {
      planId: planZero.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(planZero.targets[0].url, [card('4500000301', 'Mobile Developer', 'Contoso Ltd'), card('4500000302', 'Product Designer', 'Acme')])) },
        { n: 1, ...entry(searchRead(planZero.targets[1].url, [], { headings: ['No results found'] })) },
      ],
    },
  });
  assert.equal(zeroIngest.exitCode, 0);
  assert.equal(zeroIngest.summary.descriptions.jobPages.counts.distinct, 2);
  assert.equal(zeroIngest.summary.descriptions.jobPages.counts.selected, 0);
  assert.ok(zeroIngest.summary.descriptions.jobPages.reason);

  const detailPlanZero = planChromeDetails({ home, runId: zeroIngest.summary.id, clock: FIXED });
  assert.deepEqual(detailPlanZero.targets, []);
  assert.equal(detailPlanZero.counts.distinct, 2);
  assert.equal(detailPlanZero.counts.excluded, 2);
  assert.match(detailPlanZero.reason, /0 of 2 distinct LinkedIn/);

  const planLive = planChromeRun({ home, pages: '1' });
  const liveIngest = await ingestChromeRun({
    home,
    pages: '1',
    clock: () => new Date('2026-12-03T10:30:00.000Z'),
    input: {
      planId: planLive.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(planLive.targets[0].url, [card('4500000311', 'Mobile Developer', 'Ready Co', 'Remote (Remote)')])) },
        { n: 1, ...entry(searchRead(planLive.targets[1].url, [], { headings: ['No results found'] })) },
      ],
    },
  });
  assert.equal(liveIngest.exitCode, 0);
  assert.equal(liveIngest.summary.descriptions.jobPages.counts.selected, 1);
  assert.equal(liveIngest.summary.descriptions.jobPages.counts.deferred, 0);
  assert.equal(liveIngest.summary.descriptions.jobPages.jobs[0].outcome, 'selected');
  assert.equal(liveIngest.summary.descriptions.jobPages.jobs[0].reason, 'exact');
  assert.equal(savedRun(home, liveIngest.summary.id).descriptions.jobPages.jobs[0].outcome, 'selected');
  assert.match(readFileSync(join(home, liveIngest.summary.files.markdown), 'utf8'), /1 selected; 0 of at most/);
  const detailPlanLive = planChromeDetails({ home, runId: liveIngest.summary.id, clock: () => new Date('2026-12-03T10:30:00.000Z') });
  assert.deepEqual(detailPlanLive.targets.map((target) => target.jobId), ['linkedin:4500000311']);

  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 0;
  });
  const planTwo = planChromeRun({ home, pages: '1' });
  const ingestTwo = await ingestChromeRun({
    home,
    pages: '1',
    clock: () => new Date('2026-12-03T13:00:00.000Z'),
    input: {
      planId: planTwo.planId,
      session: entry(feedRead()),
      pages: [
        {
          n: 0,
          ...entry(searchRead(planTwo.targets[0].url, [
            card('4500000401', 'Senior Mobile Application Developer', 'Variant Co', 'Remote (Remote)'),
            card('4500000402', 'Mobile Developer', 'Exact Co', 'Remote (Remote)'),
            card('4500000403', 'Mobile Developer', 'Late Block Co', 'Remote (Remote)'),
          ])),
        },
        {
          n: 1,
          ...entry(searchRead(planTwo.targets[1].url, [
            card('4500000401', 'Senior Mobile Application Developer', 'Variant Co', 'Remote (Remote)'),
          ])),
        },
      ],
    },
  });
  assert.equal(ingestTwo.summary.descriptions.jobPages.counts.distinct, 3);
  assert.equal(ingestTwo.summary.descriptions.jobPages.counts.eligible, 3);
  assert.equal(ingestTwo.summary.descriptions.jobPages.counts.selected, 0);
  assert.match(ingestTwo.summary.descriptions.jobPages.reason, /daily cap is 0/);

  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.companyBlocklist.push('Late Block Co');
  });
  const detailPlanTwo = planChromeDetails({ home, runId: ingestTwo.summary.id, clock: FIXED });
  assert.equal(detailPlanTwo.counts.distinct, 3);
  assert.equal(detailPlanTwo.counts.excludedByReason.blocked, 1);
  assert.deepEqual(detailPlanTwo.targets.map((target) => target.jobId), ['linkedin:4500000402', 'linkedin:4500000401']);
  assert.equal(detailPlanTwo.targets.some((target) => target.jobId === 'linkedin:4599999999'), false);

  const stopRead = jobRead('4500000401', { url: 'https://www.linkedin.com/checkpoint/challenge/abc', links: { member: 0, guest: 0 }, html: '' });
  const detailIngested = await ingestChromeDetails({
    home,
    runId: ingestTwo.summary.id,
    input: jobPages(detailPlanTwo, [jobRead('4500000402'), stopRead]),
    clock: FIXED,
  });
  assert.equal(detailIngested.exitCode, 3);
  assert.equal(detailIngested.summary.descriptions.jobPages.counts.saved, 1);
  assert.equal(detailIngested.summary.descriptions.jobPages.counts.deferred, 1);
  const perJob = new Map(detailIngested.summary.descriptions.jobPages.jobs.map((item) => [item.jobId, item]));
  assert.equal(perJob.get('linkedin:4500000402').outcome, 'saved');
  assert.equal(perJob.get('linkedin:4500000402').match, 'exact');
  assert.equal(perJob.get('linkedin:4500000401').outcome, 'deferred');
  assert.equal(perJob.get('linkedin:4500000401').reason, 'stopped');
  assert.equal(perJob.get('linkedin:4500000403').reason, 'blocked');
});

test('Chrome ingest reflects employer descriptions saved onto LinkedIn aliases before planning detail budget', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 1 };
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' });
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Mobile Developer'], locations: ['Remote'], workTypes: ['remote'], postedWithin: 'week' },
    });
  });
  const plan = planChromeRun({ home, pages: '1' });
  const ghJobs = {
    jobs: [
      { id: 501, title: 'Mobile Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/501', updated_at: '2026-12-03T08:00:00.000Z' },
    ],
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\n');
    if (url.endsWith('/jobs')) return new Response(JSON.stringify(ghJobs));
    return new Response(JSON.stringify({ id: 501, content: '<p>Employer description for alias 501.</p>' }));
  };
  const ingested = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    fetchImpl,
    sleep: async () => {},
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [
        {
          n: 0,
          ...entry(searchRead(plan.targets[0].url, [
            card('4500000501', 'Mobile Developer', 'Example Corp', 'Remote (Remote)'),
            card('4500000502', 'Mobile Developer', 'Only LinkedIn Co', 'Remote (Remote)'),
          ])),
        },
      ],
    },
  });
  assert.equal(ingested.exitCode, 0);
  const jp = ingested.summary.descriptions.jobPages;
  assert.equal(jp.counts.alreadyDescribed, 1);
  assert.equal(jp.counts.selected, 1);
  assert.equal(jp.counts.deferred, 0);
  const detailPlan = planChromeDetails({ home, runId: ingested.summary.id, clock: FIXED });
  assert.deepEqual(detailPlan.targets.map((target) => target.jobId), ['linkedin:4500000502']);

  const zeroPlan = planChromeRun({ home, pages: '1' });
  const zeroIngest = await ingestChromeRun({
    home,
    pages: '1',
    clock: () => new Date('2026-12-03T10:00:00.000Z'),
    fetchImpl,
    sleep: async () => {},
    input: {
      planId: zeroPlan.planId,
      session: entry(feedRead()),
      pages: [{ n: 0, ...entry(searchRead(zeroPlan.targets[0].url, [card('4500000501', 'Mobile Developer', 'Example Corp', 'Remote (Remote)')])) }],
    },
  });
  assert.equal(zeroIngest.summary.descriptions.jobPages.counts.alreadyDescribed, 1);
  assert.equal(zeroIngest.summary.descriptions.jobPages.counts.selected, 0);
  assert.equal(zeroIngest.summary.descriptions.jobPages.counts.deferred, 0);
  assert.match(zeroIngest.summary.descriptions.jobPages.reason, /1 already described/);
  const zeroDetailPlan = planChromeDetails({ home, runId: zeroIngest.summary.id, clock: FIXED });
  assert.deepEqual(zeroDetailPlan.targets, []);
  assert.match(zeroDetailPlan.reason, /1 already described/);
});

test('ingestChromeDetails threads run.startedAt for same-run conflicts, later resolutions, stale older reads and applied guard', async (t) => {
  const { home, runId } = await chromeRun(t);
  const plan = planChromeDetails({ home, runId, clock: FIXED });
  const ids = plan.targets.map(idOf);
  const laterClock = () => new Date('2026-12-03T12:00:00.000Z');
  const onsitePage = jobPageHtml(ids[0], jobFixture.replace('<span>Remote</span>', '<span>On-site</span>'));
  const appliedPage = jobPageHtml(ids[1], jobFixture.replace('<span>Remote</span>', '<span>Hybrid</span>'));
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: `linkedin:${ids[1]}`, appliedDate: '2026-12-03', status: 'applied' });
  });
  await ingestChromeDetails({
    home,
    runId,
    input: jobPages(plan, [jobRead(ids[0], { html: onsitePage }), jobRead(ids[1], { html: appliedPage }), jobRead(ids[2])]),
    clock: laterClock,
  });
  const jobs1 = readDocument(home, 'jobs').jobs;
  assert.equal(jobs1[`linkedin:${ids[0]}`].workType, null);
  assert.equal(jobs1[`linkedin:${ids[0]}`].workTypeConflict, true);
  assert.equal(jobs1[`linkedin:${ids[1]}`].workType, 'remote');
  assert.equal(jobs1[`linkedin:${ids[1]}`].workTypeConflict, undefined);
  assert.equal(jobs1[`linkedin:${ids[2]}`].workType, 'remote');
  assert.equal(jobs1[`linkedin:${ids[2]}`].workTypeConflict, undefined);

  const run2Clock = () => new Date('2026-12-04T08:00:00.000Z');
  const searchPlan2 = planChromeRun({ home, pages: '1' });
  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs[`linkedin:${ids[0]}`].descriptionFile;
  });
  const card0Unspecified = card(ids[0], 'Flutter Engineer 0', 'Acme', 'Canada');
  const card2Hybrid = card(ids[2], 'Flutter Engineer 2', 'Acme', 'Canada (Hybrid)');
  const ingest2 = await ingestChromeRun({
    home,
    pages: '1',
    clock: run2Clock,
    input: {
      planId: searchPlan2.planId,
      session: entry(feedRead()),
      pages: searchPlan2.targets.map((target) => ({ n: target.n, ...entry(searchRead(target.url, [card0Unspecified, card2Hybrid])) })),
    },
  });
  const detailPlan2 = planChromeDetails({ home, runId: ingest2.summary.id, clock: run2Clock });
  assert.ok(detailPlan2.targets.some((tgt) => idOf(tgt) === ids[0]));
  await ingestChromeDetails({
    home,
    runId: ingest2.summary.id,
    input: jobPages(detailPlan2, detailPlan2.targets.map((tgt) => (idOf(tgt) === ids[0] ? jobRead(ids[0], { html: onsitePage }) : jobRead(idOf(tgt))))),
    clock: () => new Date('2026-12-04T09:00:00.000Z'),
  });
  const jobs2 = readDocument(home, 'jobs').jobs;
  assert.equal(jobs2[`linkedin:${ids[0]}`].workType, 'onsite');
  assert.equal(jobs2[`linkedin:${ids[0]}`].workTypeConflict, undefined);
  assert.equal(jobs2[`linkedin:${ids[0]}`].workTypeObservedAt, '2026-12-04T08:00:00.000Z');

  const delayedRun = await chromeRun(t, cardsRange(0, 1));
  const delayedId = delayedRun.runId;
  const delayedPlan = planChromeDetails({ home: delayedRun.home, runId: delayedId, clock: FIXED });
  const delayedJobId = idOf(delayedPlan.targets[0]);
  updateDocument(delayedRun.home, 'jobs', (doc) => {
    doc.jobs[`linkedin:${delayedJobId}`].workType = 'remote';
    doc.jobs[`linkedin:${delayedJobId}`].workTypeObservedAt = '2026-12-05T08:00:00.000Z';
  });
  await ingestChromeDetails({
    home: delayedRun.home,
    runId: delayedId,
    input: jobPages(delayedPlan, [jobRead(delayedJobId, { html: jobPageHtml(delayedJobId, jobFixture.replace('<span>Remote</span>', '<span>On-site</span>')) })]),
    clock: () => new Date('2026-12-05T09:00:00.000Z'),
  });
  const delayedJob = readDocument(delayedRun.home, 'jobs').jobs[`linkedin:${delayedJobId}`];
  assert.equal(delayedJob.workType, 'remote');
  assert.equal(delayedJob.workTypeObservedAt, '2026-12-05T08:00:00.000Z');
  assert.equal(delayedJob.workTypeConflict, undefined);
});

test('ingestChromeRun records filterChecks and filtersDropped for dropped, changed, and unparseable f_AL and f_TPR', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.easyApplyOnly = true;
  });
  const plan = planChromeRun({ home, pages: '1' });

  const url0 = new URL(plan.targets[0].url);
  url0.pathname = '/jobs/search-results/';
  url0.searchParams.delete('f_AL');
  url0.searchParams.set('f_TPR', 'r2592000');

  const url1 = new URL(plan.targets[1].url);
  url1.pathname = '/jobs/search-results/';
  url1.searchParams.set('f_AL', 'false');
  url1.searchParams.set('f_TPR', 'bogus');

  const { summary, exitCode } = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(url0.toString(), cardsRange(0, 1))) },
        { n: 1, ...entry(searchRead(url1.toString(), cardsRange(1, 1))) },
      ],
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.totals.filtersDropped, 2);
  const [first, second] = summary.profiles[0].searches;
  assert.deepEqual(first.filtersDropped, ['postedWithin', 'easyApply']);
  assert.deepEqual(first.filterChecks.postedWithin, { param: 'f_TPR', requested: 'week', observed: 'month', status: 'dropped' });
  assert.deepEqual(first.filterChecks.easyApply, { param: 'f_AL', requested: true, observed: null, status: 'dropped' });
  assert.deepEqual(second.filtersDropped, ['easyApply']);
  assert.deepEqual(second.filterChecks.easyApply, { param: 'f_AL', requested: true, observed: false, status: 'dropped' });
  assert.deepEqual(second.filterChecks.postedWithin, { param: 'f_TPR', requested: 'week', observed: null, status: 'unknown' });
});

test('ingestChromeRun fallback refuses missing second location when first location cards fail cardEligibleForFallback, and advances when provided', async (t) => {
  const home = setupHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = ['Remote', 'Singapore', 'Australia'];
    doc.profiles[0].search.locationMode = 'fallback';
    doc.profiles[0].search.workTypes = ['remote'];
  });
  const plan = planChromeRun({ home, pages: '1' });
  const unfitFirst = [
    card('4500000301', 'Flutter Engineer 1', 'Contoso Ltd', 'Remote (Remote)'),
    card('4500000302', 'Flutter Engineer 2', 'Acme', 'Remote (On-site)'),
  ];

  await assert.rejects(
    ingestChromeRun({
      home,
      pages: '1',
      clock: FIXED,
      input: {
        planId: plan.planId,
        session: entry(feedRead()),
        pages: [{ n: 0, ...entry(searchRead(plan.targets[0].url, unfitFirst)) }],
      },
    }),
    (err) => err instanceof UserError && /is missing/.test(err.message),
  );
  assert.deepEqual(runFiles(home), []);

  const fitSecond = [card('4500000303', 'Flutter Engineer 3', 'Bright Apps', 'Singapore (Remote)')];
  const { summary, exitCode } = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [
        { n: 0, ...entry(searchRead(plan.targets[0].url, unfitFirst)) },
        { n: 1, ...entry(searchRead(plan.targets[1].url, fitSecond)) },
      ],
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(summary.profiles[0].skippedLocations, ['Australia']);
  assert.equal(summary.profiles[0].searches[0].cards, 2);
  assert.equal(summary.profiles[0].searches[0].eligibleCards, 0);
  assert.equal(summary.profiles[0].searches[1].cards, 1);
  assert.equal(summary.profiles[0].searches[1].eligibleCards, 1);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.ok(jobs['linkedin:4500000302']);
  assert.ok(jobs['linkedin:4500000303']);
  assert.equal(jobs['linkedin:4500000301'], undefined);
});

test('planChromeRun exposes maxSearchPages and refuses when remaining <= 1, and ingestChromeRun stops fallback at maxSearchPages', async (t) => {
  const homeExhausted = setupHome(t);
  updateDocument(homeExhausted, 'pending', (doc) => {
    doc.limits = { linkedin: { dailyPageLoads: { utcDate: '2026-12-03', count: LINKEDIN_DAILY_PAGE_LIMIT - 1 } } };
  });
  assert.throws(
    () => planChromeRun({ home: homeExhausted, pages: '1', clock: FIXED, timeZone: 'UTC' }),
    (err) => err instanceof UserError && /Today's cautious limit of 30 LinkedIn page loads/.test(err.message),
  );

  const home = setupHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = ['Remote', 'Singapore'];
    doc.profiles[0].search.locationMode = 'fallback';
    doc.profiles[0].search.workTypes = ['remote'];
  });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { linkedin: { dailyPageLoads: { utcDate: '2026-12-03', count: LINKEDIN_DAILY_PAGE_LIMIT - 2 } } };
  });

  const plan = planChromeRun({ home, pages: '1', clock: FIXED, timeZone: 'UTC' });
  assert.equal(plan.maxSearchPages, 1);

  const unfitFirst = [card('4500000401', 'Flutter Engineer 1', 'Acme', 'Remote (On-site)')];
  const { summary, exitCode } = await ingestChromeRun({
    home,
    pages: '1',
    clock: FIXED,
    timeZone: 'UTC',
    input: {
      planId: plan.planId,
      session: entry(feedRead()),
      pages: [{ n: 0, ...entry(searchRead(plan.targets[0].url, unfitFirst)) }],
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.totals.pages, 1);
  assert.equal(summary.profiles[0].searches[0].eligibleCards, 0);
  assert.ok(readDocument(home, 'jobs').jobs['linkedin:4500000401']);

  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'ok');
  assert.equal(linkedin.complete, false);
  assert.match(linkedin.reason, /Today's cautious limit of 30 LinkedIn page loads/);
  assert.equal(readDocument(home, 'pending').limits.linkedin.dailyPageLoads.count, LINKEDIN_DAILY_PAGE_LIMIT);
});
