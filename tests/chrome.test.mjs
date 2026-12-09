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
  CHROME_READ_SCRIPT,
  FEED_URL,
  cardsFromRead,
  checkChromePage,
  checkChromeSession,
  ingestChromeRun,
  planChromeRun,
  readChecksum,
  readMatchesTarget,
  validateReadEntry,
} from '../scripts/lib/chrome.mjs';
import { parseSearchResults } from '../scripts/lib/jobs.mjs';
import { addBoard, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const liveFixture = readFileSync(new URL('./fixtures/linkedin-search-results-live.html', import.meta.url), 'utf8');
const greenhouseFixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');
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
  assert.deepEqual(summary.totals, { pages: 2, found: 5, new: 4, seenAgain: 0, reposts: 0, blocked: 1, closed: 0, incomplete: 0, unrecognisedPages: 0 });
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

test('ingestChromeRun reports a location LinkedIn ignored as layout-unrecognised', async (t) => {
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
  assert.equal(summary.outcome, 'layout-unrecognised');
  assert.equal(summary.profiles[0].searches[1].locationShown, 'Canada');
  assert.equal(Object.keys(readDocument(home, 'jobs').jobs).length, 2);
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

test('the read script reads the saved LinkedIn page like the HTML parser', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const page = `<!doctype html><html><head><title>Flutter jobs | LinkedIn</title></head><body><nav><a href="https://www.linkedin.com/mynetwork/">My Network</a></nav>${liveFixture}</body></html>`;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-chrome-'));
  const session = `cv-apply-test-${process.pid}`;
  const launch = ['--session', session, '--json', '--profile', profileDir, '--no-webmcp'];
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
  const evaluate = async () => {
    const data = await run(['eval', '--stdin'], `JSON.stringify(${CHROME_READ_SCRIPT})`);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };
  await run(['open', `http://127.0.0.1:${server.address().port}/jobs/search-results/?keywords=Flutter`]);
  const read = validateReadEntry(await evaluate(), 'The read');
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
  const again = validateReadEntry(await evaluate(), 'The second read');
  const ids = again.cards.map((item) => item.id);
  assert.ok(ids.includes('4999999999'));
  assert.ok(ids.includes('4488625975'));
  assert.equal(again.cards.length, read.cards.length + 1);
});
