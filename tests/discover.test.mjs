import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrowserError, LOAD_CARDS_SCRIPT, createAgentBrowser, discover, itviecCandidates, newRunSummary, runDiscovery } from '../scripts/lib/discover.mjs';
import { LINKEDIN_DAILY_PAGE_LIMIT, classifyLinkedInPage } from '../scripts/lib/linkedin-guard.mjs';
import { buildSearchUrl } from '../scripts/lib/search-url.mjs';
import { MIN_AGENT_BROWSER, addBoard, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { identityKeys } from '../scripts/lib/apply.mjs';
import { selectJobs } from '../scripts/lib/applications.mjs';
import { decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { addLocalCv, readLocalCv } from '../scripts/lib/local-cv.mjs';
import { hashId } from '../scripts/lib/sources.mjs';
import { UserError, browserSessions, defaultDocument, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const fixture = readFileSync(new URL('./fixtures/linkedin-search-cards.html', import.meta.url), 'utf8');
const liveFixture = readFileSync(new URL('./fixtures/linkedin-search-results-live.html', import.meta.url), 'utf8');
const emptyFixture = readFileSync(new URL('./fixtures/linkedin-search-results-empty.html', import.meta.url), 'utf8');
const greenhouseFixture = readFileSync(new URL('./fixtures/ats-greenhouse.json', import.meta.url), 'utf8');
const itviecFixture = readFileSync(new URL('./fixtures/itviec-search.html', import.meta.url), 'utf8');
const topdevFixture = readFileSync(new URL('./fixtures/topdev-search.html', import.meta.url), 'utf8');
const jobPageFixture = readFileSync(new URL('./fixtures/linkedin-job-page.html', import.meta.url), 'utf8');
const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const FIXED_TIME = '2026-11-30T10:20:30.000Z';

function runnerSummary() {
  return newRunSummary({ startedAt: FIXED_TIME, pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
}

function okLinkedIn() {
  return { source: 'linkedin', read: async () => ({ status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } }) };
}

const VALID_COOKIES = {
  success: true,
  data: {
    cookies: [{ name: 'li_at', value: 'SECRET-LI-AT', domain: '.linkedin.com' }],
  },
};

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-discover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupHome(t, { withLeader = true } = {}) {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = '2026-11-30T00:00:00.000Z';
    config.companyBlocklist = ['Contoso Ltd'];
    config.linkedinDetail = { perRun: 0 };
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
        workTypes: ['remote'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
    if (withLeader) {
      upsertProfile(doc, {
        id: 'leader',
        name: 'Leader',
        description: 'Engineering leader roles',
        cvId: 'cv-2',
        cvTitle: 'Leader CV',
        search: {
          keywords: ['Engineering Manager'],
          locations: ['Remote'],
          workTypes: ['remote'],
          seniority: ['director'],
          postedWithin: 'week',
        },
      });
    }
  });
  return home;
}

function makeFakeBrowser({ pagesByLocation = {}, pagesByOpenIndex = {}, throwOnOpenIndex = null, throwOnOpenFrom = null, jobPage = null } = {}) {
  const calls = [];
  const instances = [];
  let openIndex = -1;

  function resolvePage(openedUrl, index) {
    const loc = new URL(openedUrl).searchParams.get('location') ?? '';
    const base = {
      url: openedUrl,
      title: 'Jobs | LinkedIn',
      cookies: VALID_COOKIES,
      cardsHtml: fixture,
      bodyHtml: '<div>results</div>',
      evaluateResult: '',
    };
    const byLoc = typeof pagesByLocation[loc] === 'function' ? pagesByLocation[loc](openedUrl, index) : pagesByLocation[loc];
    const byIdx = typeof pagesByOpenIndex[index] === 'function' ? pagesByOpenIndex[index](openedUrl, index) : pagesByOpenIndex[index];
    const view = /\/jobs\/view\/(\d+)\//.exec(openedUrl);
    const byJob = view && typeof jobPage === 'function' ? jobPage(view[1], openedUrl) : null;
    return { ...base, ...(byLoc ?? {}), ...(byIdx ?? {}), ...(byJob ?? {}) };
  }

  const factory = (options) => {
    const instanceCalls = [];
    let current = null;
    let guardStep = 0;

    function activePage() {
      if (!current) return { url: 'https://www.linkedin.com/jobs/search/', title: 'Jobs | LinkedIn', cookies: VALID_COOKIES, cardsHtml: '', bodyHtml: '' };
      if (current.switchAfterGuard && guardStep > current.switchAfterGuard.after) {
        return { ...current, ...current.switchAfterGuard.state };
      }
      return current;
    }

    const record = (entry) => {
      calls.push(entry);
      instanceCalls.push(entry);
    };

    record({ method: 'create', options });
    instances.push({ options, calls: instanceCalls });

    return {
      close() {
        record({ method: 'close' });
      },
      open(url) {
        openIndex += 1;
        record({ method: 'open', url, openIndex });
        if (throwOnOpenIndex === openIndex || (throwOnOpenFrom !== null && openIndex >= throwOnOpenFrom)) {
          throw new BrowserError('agent-browser open failed: timed out after 60000 ms');
        }
        current = resolvePage(url, openIndex);
        guardStep = 0;
      },
      url() {
        guardStep += 1;
        const page = activePage();
        record({ method: 'url', value: page.url, guardStep });
        return page.url;
      },
      title() {
        const page = activePage();
        record({ method: 'title', value: page.title });
        return page.title;
      },
      cookies() {
        const page = activePage();
        record({ method: 'cookies' });
        return page.cookies;
      },
      wait(ms) {
        record({ method: 'wait', ms });
      },
      loadCards() {
        const page = activePage();
        record({ method: 'loadCards' });
        return page.cardsHtml;
      },
      bodyHtml() {
        const page = activePage();
        record({ method: 'bodyHtml' });
        return page.bodyHtml;
      },
      evaluate(script) {
        record({ method: 'evaluate', script });
        return activePage().evaluateResult;
      },
    };
  };

  return { factory, calls, instances };
}

function seededJob(id, fields) {
  return {
    id,
    source: 'linkedin',
    sourceId: id.slice('linkedin:'.length),
    url: `https://www.linkedin.com/jobs/view/${id.slice('linkedin:'.length)}/`,
    title: 'Old Role',
    normalizedTitle: 'old role',
    company: 'Acme',
    normalizedCompany: 'acme',
    location: 'Remote',
    workType: null,
    postedAt: null,
    firstSeenAt: '2026-09-01T00:00:00.000Z',
    lastSeenAt: '2026-09-01T00:00:00.000Z',
    profileIds: ['mobile'],
    easyApply: null,
    applyUrl: null,
    status: 'new',
    score: null,
    bestProfileId: null,
    gaps: [],
    hidden: false,
    ...fields,
  };
}

function seedJobs(home) {
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000001'] = seededJob('linkedin:4000000001', { title: 'Senior Flutter Engineer', company: 'Northwind Labs', location: 'Ho Chi Minh City, Vietnam', firstSeenAt: '2026-11-20T00:00:00.000Z', lastSeenAt: '2026-11-20T00:00:00.000Z' });
    doc.jobs['linkedin:4000000002'] = seededJob('linkedin:4000000002', { title: 'Staff Mobile Engineer', company: 'Fabrikam', location: 'Berlin, Germany', firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' });
    doc.jobs['linkedin:4000000003'] = seededJob('linkedin:4000000003', {});
    doc.jobs['linkedin:4000000004'] = seededJob('linkedin:4000000004', { profileIds: ['other'] });
    doc.jobs['linkedin:4000000005'] = seededJob('linkedin:4000000005', { status: 'potential' });
  });
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'linkedin:4000000002', profileId: 'mobile', cvId: 'cv-1', submittedAt: '2026-01-02T00:00:00.000Z', mode: 'manual', ats: 'linkedin', status: 'submitted', notes: '' });
  });
}

function flutterCards() {
  return ['4300000001', '4300000002', '4300000003']
    .map((id, index) => `<li><div componentkey="job-card-component-ref-${id}"><a href="https://www.linkedin.com/jobs/view/${id}/"><p><span aria-hidden="true">${index === 2 ? 'Backend Engineer' : 'Senior Flutter Engineer'} ${id}</span></p></a><p>Acme Mobile ${id}</p><p>Remote</p></div></li>`)
    .join('');
}

function detailJobPage(fields = {}) {
  return (id, url) => ({ title: 'Senior Flutter Engineer | Acme | LinkedIn', evaluateResult: JSON.stringify({ url, html: jobPageFixture.replaceAll('4200000001', id) }), ...fields });
}

function linkedinCard(id, title = 'Senior Flutter Engineer') {
  return { id, source: 'linkedin', url: `https://www.linkedin.com/jobs/view/${id}/`, title, company: `Acme ${id}`, location: 'Remote', workType: null, postedAt: null, easyApply: null };
}

test('discover skips reposts, keeps them as alternates and closes unseen new jobs after a complete run', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  updateDocument(home, 'config', (config) => {
    config.browser.session = 'cv-apply';
  });
  const browser = makeFakeBrowser();
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(browser.calls.find((call) => call.method === 'create').options.session, browserSessions(home).linkedin);
  assert.equal(summary.totals.pages, 2);
  assert.equal(summary.totals.reposts, 4);
  assert.equal(summary.totals.new, 2);
  assert.equal(summary.totals.seenAgain, 2);
  assert.equal(summary.totals.blocked, 2);
  assert.equal(summary.totals.closed, 1);
  assert.equal(summary.profiles[0].reposts, 4);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4100000001'], undefined);
  assert.equal(jobs['linkedin:4100000004'], undefined);
  assert.deepEqual(jobs['linkedin:4000000001'].alternates, [{ id: 'linkedin:4100000001', url: 'https://www.linkedin.com/jobs/view/4100000001/', firstSeenAt: FIXED_TIME, lastSeenAt: FIXED_TIME }]);
  assert.equal(jobs['linkedin:4000000002'].alternates[0].id, 'linkedin:4100000004');
  assert.equal(jobs['linkedin:4000000002'].status, 'new');
  assert.equal(jobs['linkedin:4000000003'].status, 'closed');
  assert.equal(jobs['linkedin:4000000003'].closedAt, FIXED_TIME);
  assert.equal(jobs['linkedin:4000000003'].closedReason, 'unseen');
  assert.equal(jobs['linkedin:4000000004'].status, 'new');
  assert.equal(jobs['linkedin:4000000005'].status, 'potential');
  assert.deepEqual(jobs['linkedin:4100000002'].alternates, []);
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.ok(markdown.includes('4 skipped as reposts'));
  assert.ok(markdown.includes('Marked 1 job closed because no run has seen it for 30 days.'));
  assert.equal(summary.schemaVersion, 2);
  assert.deepEqual(summary.options.sources, ['linkedin']);
  assert.equal(summary.allSourcesFailed, false);
  assert.deepEqual(summary.sources, [{ source: 'linkedin', label: 'LinkedIn', status: 'ok', complete: true, reason: null, found: summary.totals.found, new: 2, seenAgain: 2, reposts: 4, blocked: 2, closed: 1 }]);
  assert.deepEqual(summary.boards, []);
  assert.ok(markdown.includes('## Sources'));
  assert.ok(markdown.includes('- LinkedIn: read completely;'));
  assert.equal(markdown.includes('Every job source failed'), false);
});

test('discover does not close jobs after a failed run', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: makeFakeBrowser({ throwOnOpenFrom: 1 }).factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.totals.closed, 0);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'new');
  assert.equal(summary.totals.reposts, 2);
  assert.equal(summary.sources[0].status, 'error');
  assert.equal(summary.sources[0].complete, false);
  assert.ok(summary.sources[0].reason.includes('timed out'));
  assert.equal(summary.sources[0].closed, 0);
  assert.equal(summary.allSourcesFailed, true);
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('Every job source failed this run.'));
});

test('discover completes across profiles, merges jobs, skips blocklisted, paces and writes run summaries', async (t) => {
  const home = setupHome(t);
  const { factory, calls } = makeFakeBrowser();
  const sleeps = [];
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.outcome, 'completed');
  assert.equal(summary.totals.pages, 3);
  assert.equal(summary.totals.blocked, 3);
  assert.equal(summary.totals.incomplete, 3);

  const jobsDoc = readDocument(home, 'jobs');
  assert.deepEqual(jobsDoc.jobs['linkedin:4100000001'].profileIds, ['mobile', 'leader']);
  assert.equal(jobsDoc.jobs['linkedin:4100000003'], undefined);

  const methodCalls = calls.filter((item) => item.method !== 'create').map((item) => item.method);
  assert.equal(methodCalls[0], 'close');
  assert.equal(methodCalls[methodCalls.length - 1], 'close');
  assert.equal(methodCalls.filter((method) => method === 'bodyHtml').length, 3);
  assert.deepEqual(sleeps, [5000, 5000]);

  const jsonPath = join(home, summary.files.json);
  const mdPath = join(home, summary.files.markdown);
  assert.equal(summary.files.json, `runs/${summary.id}.json`);
  assert.equal(existsSync(jsonPath), true);
  assert.equal(existsSync(mdPath), true);
  assert.equal(statSync(jsonPath).mode & 0o777, 0o600);
  assert.equal(statSync(mdPath).mode & 0o777, 0o600);

  const rawJson = readFileSync(jsonPath, 'utf8');
  assert.equal(JSON.stringify(summary).includes('SECRET-LI-AT'), false);
  assert.equal(rawJson.includes('SECRET-LI-AT'), false);
});

test('discover sends a location geoId while keeping the run summary location name', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [{ name: 'Singapore', geoId: '102454443' }];
  });
  const { factory, calls } = makeFakeBrowser();
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  const opened = calls.find((item) => item.method === 'open');
  assert.equal(new URL(opened.url).searchParams.get('geoId'), '102454443');
  assert.equal(summary.profiles[0].searches[0].location, 'Singapore');
});

test('discover with pages: 2 stops paging a location when page 0 has fewer than 25 cards', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory, calls } = makeFakeBrowser();
  const { summary, exitCode } = await discover({
    home,
    pages: 2,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.totals.pages, 2);
  const opens = calls.filter((item) => item.method === 'open');
  assert.equal(opens.length, 2);
  assert.deepEqual(
    opens.map((item) => new URL(item.url).searchParams.get('start')),
    [null, null],
  );
});

test('discover stops on guard checkpoint, records searchUrl without checkpoint token and saves earlier jobs', async (t) => {
  const home = setupHome(t);
  const profilesDoc = readDocument(home, 'profiles');
  const leaderProfile = profilesDoc.profiles.find((item) => item.id === 'leader');
  const leaderSearchUrl = buildSearchUrl(leaderProfile.search, 'Remote', 0);
  const checkpointReason = classifyLinkedInPage({
    url: 'https://www.linkedin.com/checkpoint/challenge/AgF123',
    title: 'Security Verification',
    sessionCookie: true,
  }).reason;

  const { factory, calls } = makeFakeBrowser({
    pagesByOpenIndex: {
      2: {
        url: 'https://www.linkedin.com/checkpoint/challenge/AgF123',
        title: 'Security Verification',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.deepEqual(summary.stop, {
    state: 'checkpoint',
    reason: checkpointReason,
    profileId: 'leader',
    searchUrl: leaderSearchUrl,
  });
  assert.equal(JSON.stringify(summary.stop).includes('AgF123'), false);
  assert.equal(summary.sources[0].status, 'blocked');
  assert.equal(summary.sources[0].reason, summary.stop.reason);
  assert.equal(summary.allSourcesFailed, true);

  const jobsDoc = readDocument(home, 'jobs');
  assert.deepEqual(jobsDoc.jobs['linkedin:4100000001'].profileIds, ['mobile']);

  const opens = calls.filter((item) => item.method === 'open');
  assert.equal(opens.length, 3);
  assert.equal(calls[calls.length - 1].method, 'close');
});

test('discover stops when checkpoint appears after settle wait without calling loadCards', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory, calls } = makeFakeBrowser({
    pagesByOpenIndex: {
      0: {
        switchAfterGuard: {
          after: 1,
          state: {
            url: 'https://www.linkedin.com/checkpoint/challenge/AgF999',
            title: 'Security Verification',
          },
        },
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.equal(calls.some((item) => item.method === 'loadCards'), false);
});

test('discover distinguishes layout-unrecognised zero-card pages from valid empty results', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const unrecognisedBrowser = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        cardsHtml: '<div>mystery markup</div>',
        bodyHtml: '<div>mystery markup</div>',
      },
    },
  });

  const first = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: unrecognisedBrowser.factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(first.exitCode, 4);
  assert.equal(first.summary.outcome, 'layout-unrecognised');
  assert.equal(first.summary.profiles[0].searches[1].recognised, false);
  assert.deepEqual([first.summary.sources[0].status, first.summary.sources[0].complete, first.summary.sources[0].closed], ['ok', false, 0]);
  assert.equal(first.summary.allSourcesFailed, false);
  assert.equal(first.summary.error, null);
  const jobsDoc = readDocument(home, 'jobs');
  assert.ok(jobsDoc.jobs['linkedin:4100000001']);

  const emptyBrowser = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        cardsHtml: '',
        bodyHtml: '<div class="jobs-search-no-results-banner"></div>',
      },
    },
  });

  const second = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: emptyBrowser.factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date('2026-11-30T13:25:00.000Z'),
  });

  assert.equal(second.exitCode, 0);
  assert.equal(second.summary.outcome, 'completed');
  assert.equal(second.summary.profiles[0].searches[1].empty, true);
  assert.equal(second.summary.profiles[0].searches[1].recognised, true);
});

test('discover reports every page unrecognised as a failed source but keeps exit 4', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const browser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: '<div>mystery markup</div>', bodyHtml: '<div>mystery markup</div>' }, Singapore: { cardsHtml: '<div>mystery markup</div>', bodyHtml: '<div>mystery markup</div>' } } });
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'layout-unrecognised');
  assert.equal(summary.error, null);
  assert.equal(summary.sources[0].status, 'error');
  assert.ok(summary.sources[0].reason.startsWith('None of the LinkedIn result pages could be used'));
  assert.equal(summary.allSourcesFailed, true);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'new');
});

test('runDiscovery closes unseen jobs for a complete source even when another source fails', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [okLinkedIn(), { source: 'greenhouse', read: async () => { throw new Error('board down'); } }], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.error, 'an unexpected error occurred');
  assert.deepEqual(summary.sources.map((entry) => entry.status), ['ok', 'error']);
  assert.equal(summary.sources[0].closed, 1);
  assert.equal(summary.sources[1].closed, 0);
  assert.equal(summary.totals.closed, 1);
  assert.equal(summary.allSourcesFailed, false);
  assert.deepEqual(summary.options.sources, ['linkedin', 'greenhouse']);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'closed');
});

test('runDiscovery treats a returned error as a failed run', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [okLinkedIn(), { source: 'lever', read: async () => ({ status: 'error', reason: 'lever said no' }) }], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.error, 'lever said no');
});

test('runDiscovery stops on a blocked source but still closes for the complete one', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [okLinkedIn(), { source: 'ashby', read: async () => ({ status: 'blocked', reason: 'captcha shown' }) }], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.deepEqual(summary.stop, { state: 'blocked', reason: 'captcha shown', profileId: null, searchUrl: null });
  assert.equal(summary.sources[1].reason, 'captcha shown');
  assert.equal(summary.sources[0].closed, 1);
  assert.equal(summary.allSourcesFailed, false);
});

test('runDiscovery completes with a skipped source and closes nothing for it', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [{ source: 'greenhouse', read: async () => ({ status: 'skipped', reason: 'no boards listed' }) }], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.equal(summary.outcome, 'completed');
  assert.equal(summary.sources[0].status, 'skipped');
  assert.equal(summary.totals.closed, 0);
  assert.equal(summary.allSourcesFailed, false);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'new');
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('- Greenhouse: skipped. Reason: no boards listed'));
});

test('runDiscovery rethrows a UserError from the first source and writes nothing', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const sources = [
    { source: 'linkedin', read: async (found) => { found.push({ profileId: 'mobile', card: { id: '4100000999', source: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4100000999/', title: 'Role', company: 'Acme', location: 'Remote', workType: null, postedAt: null, easyApply: null } }); throw new UserError('Page 1 is missing'); } },
    { source: 'greenhouse', read: async () => { throw new Error('must not run'); } },
  ];
  await assert.rejects(runDiscovery({ home, summary: runnerSummary(), sources, blocklist: [], clock: () => new Date(FIXED_TIME) }), UserError);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4100000999'], undefined);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'new');
  assert.equal(readdirSync(join(home, 'runs')).length, 0);
});

test('runDiscovery records a UserError from a later source as its failure and keeps earlier jobs', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const sources = [
    { source: 'linkedin', read: async (found) => { found.push({ profileId: 'mobile', card: { id: '4100000999', source: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4100000999/', title: 'Role', company: 'Acme', location: 'Remote', workType: null, postedAt: null, easyApply: null } }); return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } }; } },
    { source: 'greenhouse', read: async () => { throw new UserError('The board list is not valid.'); } },
  ];
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources, blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.error, 'The board list is not valid.');
  assert.deepEqual(summary.sources.map((entry) => entry.status), ['ok', 'error']);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4100000999'].status, 'new');
  assert.equal(jobs['linkedin:4000000003'].status, 'closed');
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('Jobs read before the failure, and jobs from the other sources, were saved.'));
});

test('runDiscovery keeps reading after LinkedIn is blocked, saves every source and exits 3', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const sources = [
    { source: 'linkedin', read: async (found) => { found.push({ profileId: 'mobile', card: { id: '4100000999', source: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4100000999/', title: 'Role', company: 'Acme', location: 'Remote', workType: null, postedAt: null, easyApply: null } }); return { status: 'blocked', reason: 'LinkedIn shows a captcha.' }; } },
    { source: 'greenhouse', read: async (found) => { found.push({ profileId: 'mobile', card: { id: '5100000001', source: 'greenhouse', board: 'acme', url: 'https://job-boards.greenhouse.io/acme/jobs/5100000001', title: 'Flutter Engineer', company: 'Acme Boards', location: 'Singapore', workType: null, postedAt: null, easyApply: null } }); return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } }; } },
  ];
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources, blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.equal(summary.allSourcesFailed, false);
  assert.deepEqual(summary.sources.map((entry) => [entry.source, entry.status, entry.found, entry.new, entry.closed]), [['linkedin', 'blocked', 1, 1, 0], ['greenhouse', 'ok', 1, 1, 0]]);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4100000999'].status, 'new');
  assert.equal(jobs['greenhouse:5100000001'].board, 'acme');
  assert.equal(jobs['linkedin:4000000003'].status, 'new');
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('LinkedIn shows a captcha. Jobs read before the stop, and jobs from the other sources, were saved.'));
});

test('runDiscovery closes unseen jobs only for the source that was read completely', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:5100000002'] = seededJob('greenhouse:5100000002', { source: 'greenhouse', sourceId: '5100000002', board: 'acme', url: 'https://job-boards.greenhouse.io/acme/jobs/5100000002' });
  });
  const { summary } = await runDiscovery({ home, summary: runnerSummary(), sources: [okLinkedIn()], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(summary.sources[0].closed, 1);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4000000003'].status, 'closed');
  assert.equal(jobs['greenhouse:5100000002'].status, 'new');
});

test('runDiscovery ignores a source key inside a returned close scope', async (t) => {
  const home = setupHome(t, { withLeader: false });
  seedJobs(home);
  const sources = [{ source: 'greenhouse', read: async () => ({ status: 'ok', reason: null, complete: true, closeScope: { source: 'linkedin', profileIds: ['mobile'] } }) }];
  const { summary } = await runDiscovery({ home, summary: runnerSummary(), sources, blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(summary.totals.closed, 0);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000003'].status, 'new');
});

test('discover reads listed Greenhouse boards after LinkedIn and keeps profile counts LinkedIn-only', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' }));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /embed/\n');
    return new Response(greenhouseFixture);
  };
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory, sleep: async () => {}, fetchImpl, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.deepEqual(summary.options.sources, ['linkedin', 'greenhouse']);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['greenhouse:1000000001'].board, 'examplecorp');
  assert.equal(jobs['greenhouse:1000000001'].company, 'Example Corp');
  assert.deepEqual(jobs['greenhouse:1000000001'].profileIds, ['mobile']);
  assert.equal(summary.boards[0].status, 'ok');
  assert.equal(summary.sources[1].found, summary.boards[0].matched);
  assert.equal(summary.profiles[0].found, summary.sources[0].found);
  assert.equal(calls.length, 3);
  assert.equal(summary.descriptions.failed, 1);
});

test('discover reads an enabled ITviec source without requiring LinkedIn sign-in', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
  });
  const browser = makeFakeBrowser({ pagesByOpenIndex: { 0: { url: 'https://itviec.com/it-jobs/flutter', title: '', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') } } });
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://itviec.com/robots.txt');
    return new Response('User-agent: *\nAllow: /\n');
  };
  const { summary, exitCode } = await discover({ home, sources: ['itviec'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: browser.factory, sleep: async () => {}, fetchImpl, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.deepEqual(summary.options.sources, ['itviec']);
  assert.equal(browser.instances.length, 1);
  assert.deepEqual(browser.instances[0].options, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile'), headed: false });
  assert.equal(existsSync(join(home, 'topdev-profile')), false);
  assert.equal(browser.calls.some((call) => call.method === 'open' && call.url.includes('linkedin.com')), false);
  assert.equal(summary.searches[0].status, 'ok');
  assert.ok(readDocument(home, 'jobs').jobs['itviec:184e3bf38144e39b651c']);
  assert.deepEqual(readDocument(home, 'jobs').jobs['itviec:184e3bf38144e39b651c'].profileIds, ['mobile']);
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('ITviec "Flutter"'));
});

test('default discovery reads enabled Vietnamese sources after LinkedIn and omits disabled sources', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => { config.sources.itviec = { enabledAt: FIXED_TIME }; });
  const browser = makeFakeBrowser({ pagesByOpenIndex: { 2: (url) => ({ url: 'https://itviec.com/it-jobs/flutter', title: '', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') }) } });
  const fetchImpl = async (url) => url.endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /\n') : new Response('');
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: browser.factory, sleep: async () => {}, fetchImpl, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.deepEqual(summary.options.sources, ['linkedin', 'itviec']);
  assert.equal(browser.instances.length, 2);
  assert.deepEqual(browser.instances[0].options, { session: browserSessions(home).linkedin, profileDir: join(home, 'browser-profile'), headed: false });
  assert.deepEqual(browser.instances[1].options, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile'), headed: false });
  const opens = browser.calls.filter((call) => call.method === 'open').map((call) => call.url);
  assert.ok(opens.at(-1).startsWith('https://itviec.com/'));
  const offHome = setupHome(t, { withLeader: false });
  const offBrowser = makeFakeBrowser();
  await discover({ home: offHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: offBrowser.factory, sleep: async () => {}, clock: () => new Date(FIXED_TIME) });
  assert.equal(offBrowser.calls.some((call) => call.method === 'open' && call.url.includes('itviec.com')), false);
});

test('discover validates source selection and records unrecognised Vietnamese pages', async (t) => {
  const home = setupHome(t, { withLeader: false });
  await assert.rejects(() => discover({ home, sources: ['topdev'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory }), UserError);
  await assert.rejects(() => discover({ home, sources: ['greenhouse'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory }), UserError);
  await assert.rejects(() => discover({ home, sources: ['bogus'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory }), UserError);
  updateDocument(home, 'config', (config) => { config.sources.itviec = { enabledAt: FIXED_TIME }; });
  const browser = makeFakeBrowser({ pagesByOpenIndex: { 0: { url: 'https://itviec.com/it-jobs/flutter', title: '', bodyHtml: '<main>changed</main>' } } });
  const { summary, exitCode } = await discover({ home, sources: ['itviec'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: browser.factory, sleep: async () => {}, fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'), clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'layout-unrecognised');
  assert.equal(summary.totals.unrecognisedPages, 1);
});

test('an enabled Vietnamese source is skipped and summarized when agent-browser is unavailable', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
  });
  const { summary, exitCode } = await discover({
    home,
    sources: ['itviec'],
    agentBrowserVersion: null,
    browserFactory: () => { throw new Error('browser factory must not run'); },
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(summary.sources[0].status, 'skipped');
  assert.match(summary.sources[0].reason, /agent-browser is not installed/);
  assert.deepEqual(summary.options.sources, ['itviec']);
});

test('complete ITviec reads close unseen jobs while incomplete reads keep them open', async (t) => {
  const makeVnHome = (testContext, count) => {
    const home = setupHome(testContext, { withLeader: false });
    updateDocument(home, 'config', (config) => {
      config.sources.itviec = { enabledAt: FIXED_TIME };
      config.companyBlocklist = [];
    });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs['itviec:aaaaaaaaaaaaaaaaaaaa'] = {
        id: 'itviec:aaaaaaaaaaaaaaaaaaaa', source: 'itviec', sourceId: 'aaaaaaaaaaaaaaaaaaaa', url: 'https://itviec.com/it-jobs/old-role-example-tech-1234', title: 'Old Role', normalizedTitle: 'old role', company: 'Example Tech', normalizedCompany: 'example tech', location: 'Remote', workType: null, postedAt: null, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-10-20T00:00:00.000Z', profileIds: ['mobile'], alternates: [], easyApply: null, applyUrl: null, status: 'new', closedAt: null, closedReason: null, score: null, bestProfileId: null, gaps: [], hidden: false,
      };
    });
    const html = count === 3 ? itviecFixture.replace('>java</span>', '>Flutter</span>') : itviecFixture.replace('>3 <span', '>84 <span').replace('>java</span>', '>Flutter</span>');
    const browser = makeFakeBrowser({ pagesByOpenIndex: { 0: { url: 'https://itviec.com/it-jobs/flutter', title: '', bodyHtml: html } } });
    return { home, browser };
  };
  for (const [total, status] of [[3, 'closed'], [84, 'new']]) {
    const { home, browser } = makeVnHome(t, total);
    await discover({ home, sources: ['itviec'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: browser.factory, sleep: async () => {}, fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'), clock: () => new Date(FIXED_TIME) });
    assert.equal(readDocument(home, 'jobs').jobs['itviec:aaaaaaaaaaaaaaaaaaaa'].status, status);
  }
});

test('discover closes complete board scope while failed board stays open', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' });
    addBoard(config, { source: 'greenhouse', board: 'missingco', company: 'Missing Corp' });
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:9000000001'] = seededJob('greenhouse:9000000001', { source: 'greenhouse', sourceId: '9000000001', board: 'examplecorp', company: 'Example Corp', lastSeenAt: '2026-10-21T00:00:00.000Z' });
    doc.jobs['greenhouse:9000000002'] = seededJob('greenhouse:9000000002', { source: 'greenhouse', sourceId: '9000000002', board: 'missingco', company: 'Missing Corp', lastSeenAt: '2026-10-21T00:00:00.000Z' });
  });
  const fetchImpl = async (url) => url.endsWith('/robots.txt') ? new Response('User-agent: *\n') : url.includes('/missingco/') ? new Response('', { status: 404 }) : new Response(greenhouseFixture);
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory, sleep: async () => {}, fetchImpl, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['greenhouse:9000000001'].status, 'closed');
  assert.equal(jobs['greenhouse:9000000001'].closedReason, 'unseen');
  assert.equal(jobs['greenhouse:9000000002'].status, 'new');
  assert.ok(jobs['greenhouse:1000000001']);
});

test('discover reads listed boards after a LinkedIn checkpoint', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' }));
  const fetchImpl = async (url) => url.endsWith('/robots.txt') ? new Response('User-agent: *\n') : new Response(greenhouseFixture);
  const browser = makeFakeBrowser({ pagesByOpenIndex: { 0: { url: 'https://www.linkedin.com/checkpoint/challenge/test', title: 'Security Verification' } } });
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: browser.factory, sleep: async () => {}, fetchImpl, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.equal(summary.sources[0].status, 'blocked');
  assert.equal(summary.sources[1].status, 'ok');
  assert.ok(readDocument(home, 'jobs').jobs['greenhouse:1000000001']);
});

test('discover makes no board requests when no boards are listed', async (t) => {
  const home = setupHome(t, { withLeader: false });
  let calls = 0;
  const { summary } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory, sleep: async () => {}, fetchImpl: async () => { calls += 1; return new Response(); }, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(calls, 0);
  assert.deepEqual(summary.sources.map((entry) => entry.source), ['linkedin']);
});

test('runDiscovery applies board-scoped closes for an error result', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:9000000001'] = seededJob('greenhouse:9000000001', { source: 'greenhouse', sourceId: '9000000001', board: 'examplecorp', lastSeenAt: '2026-10-01T00:00:00.000Z' });
    doc.jobs['greenhouse:9000000002'] = seededJob('greenhouse:9000000002', { source: 'greenhouse', sourceId: '9000000002', board: 'other', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  });
  const sources = [{ source: 'greenhouse', read: async () => ({ status: 'error', reason: 'x', closeScope: { profileIds: ['mobile'], boards: ['examplecorp'] } }) }];
  await runDiscovery({ home, summary: runnerSummary(), sources, blocklist: [], clock: () => new Date(FIXED_TIME) });
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['greenhouse:9000000001'].status, 'closed');
  assert.equal(jobs['greenhouse:9000000002'].status, 'new');
});

test('discover treats a page redirected to /feed/ as zero cards and unrecognised', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        url: 'https://www.linkedin.com/feed/',
        title: 'Feed | LinkedIn',
        cardsHtml: fixture,
        bodyHtml: '<div class="jobs-search-no-results-banner"></div>',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'layout-unrecognised');
  assert.equal(summary.profiles[0].searches[1].cards, 0);
  assert.equal(summary.profiles[0].searches[1].recognised, false);
});

test('discover handles browser failure on second page by saving first page jobs and writing summary', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory, calls } = makeFakeBrowser({ throwOnOpenFrom: 1 });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 1);
  assert.equal(summary.outcome, 'failed');
  assert.ok(summary.error.includes('timed out'));
  const jobsDoc = readDocument(home, 'jobs');
  assert.ok(jobsDoc.jobs['linkedin:4100000001']);
  assert.equal(calls[calls.length - 1].method, 'close');
  assert.equal(existsSync(join(home, summary.files.json)), true);
  assert.equal(existsSync(join(home, summary.files.markdown)), true);
});

test('discover validates preconditions before running or writing summaries', async (t) => {
  const home = setupHome(t);
  const { factory } = makeFakeBrowser();

  await assert.rejects(
    () => discover({ home, profileIds: ['nope'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('No search profile with id "nope"'),
  );
  await assert.rejects(
    () => discover({ home, pages: '9', agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('--pages must be a whole number'),
  );
  await assert.rejects(
    () => discover({ home, pages: '0', agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('--pages must be a whole number'),
  );
  await assert.rejects(
    () => discover({ home, agentBrowserVersion: null, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('agent-browser is not installed'),
  );
  await assert.rejects(
    () => discover({ home, agentBrowserVersion: '0.30.0', browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('older than'),
  );

  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
  });
  await assert.rejects(
    () => discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('not signed in yet'),
  );

  const emptyHome = join(makeTmp(t), 'empty-home');
  initHome(emptyHome);
  updateDocument(emptyHome, 'config', (config) => {
    config.browser.signedInAt = '2026-11-30T00:00:00.000Z';
  });
  await assert.rejects(
    () => discover({ home: emptyHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory }),
    (err) => err instanceof UserError && err.message.includes('no search profiles yet'),
  );

  assert.deepEqual(readdirSync(join(home, 'runs')), []);
  assert.deepEqual(readdirSync(join(emptyHome, 'runs')), []);
});

test('discover enforces run lock for live pid, recovers from dead pid and cleans up lock', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const lockDir = join(home, '.discover-lock');
  const ownerFile = join(lockDir, 'owner.json');
  mkdirSync(lockDir, { mode: 0o700 });
  writeFileSync(ownerFile, `${JSON.stringify({ pid: process.pid, startedAt: FIXED_TIME })}\n`, { mode: 0o600 });

  const { factory } = makeFakeBrowser();
  await assert.rejects(
    () => discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory, sleep: async () => {} }),
    (err) => err instanceof UserError && /Another discovery run/.test(err.message),
  );
  assert.equal(existsSync(lockDir), true);

  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(ownerFile, `${JSON.stringify({ pid: deadPid, startedAt: FIXED_TIME })}\n`, { mode: 0o600 });

  const { exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(existsSync(lockDir), false);
});

test('createAgentBrowser spawns agent-browser with expected flags, handles close, hides cookie output and times out', (t) => {
  const tmp = makeTmp(t);
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');
  const statePath = join(tmp, 'state.json');

  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
if (process.env.FAKE_AB_LOG) {
  appendFileSync(process.env.FAKE_AB_LOG, JSON.stringify({ argv, stdin }) + '\\n');
}
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (state.profileLocked && argv.includes('open')) {
  process.stderr.write('Chrome exited early (exit code: 21) Failed to create /x/browser-profile/SingletonLock: File exists (17)\\n');
  process.exit(1);
}
if (argv.includes('close')) {
  if (state.closeMode === 'no-session') {
    process.stdout.write(JSON.stringify({ success: false, error: 'No active session' }) + '\\n');
    process.exit(1);
  }
  if (state.closeMode === 'other-error') {
    process.stdout.write(JSON.stringify({ success: false, error: 'Daemon crashed' }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ success: true, data: { closed: true } }) + '\\n');
  process.exit(0);
}
if (argv.includes('cookies')) {
  if (state.failCookies) {
    process.stdout.write('SUPER-SECRET-COOKIE-STDOUT\\n');
    process.stderr.write('SUPER-SECRET-COOKIE-STDERR\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ success: true, data: { cookies: [] } }) + '\\n');
  process.exit(0);
}
if (argv.includes('wait')) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  process.stdout.write(JSON.stringify({ success: true, data: { ms: 2000, waited: 'timeout' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  process.stdout.write(JSON.stringify({ success: true, data: { origin: 'https://www.linkedin.com', result: 'eval-cards-html' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/search/' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('title')) {
  process.stdout.write(JSON.stringify({ success: true, data: { title: 'Jobs | LinkedIn' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('html')) {
  process.stdout.write(JSON.stringify({ success: true, data: { html: '<body>ok</body>' } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/search/' } }) + '\\n');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const prevLog = process.env.FAKE_AB_LOG;
  process.env.FAKE_AB_LOG = logPath;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_AB_LOG;
    else process.env.FAKE_AB_LOG = prevLog;
  });

  const profileDir = join(tmp, 'profile');
  const browser = createAgentBrowser({ bin: binPath, session: 'cv-apply', profileDir, headed: false });
  browser.open('https://www.linkedin.com/jobs/search/?page=1');
  browser.open('https://www.linkedin.com/jobs/search/?page=2');
  assert.equal(browser.url(), 'https://www.linkedin.com/jobs/search/');
  assert.equal(browser.title(), 'Jobs | LinkedIn');
  assert.equal(browser.bodyHtml(), '<body>ok</body>');
  assert.equal(browser.loadCards(), 'eval-cards-html');

  const headedBrowser = createAgentBrowser({ bin: binPath, session: 'cv-apply', profileDir, headed: true });
  headedBrowser.open('https://www.linkedin.com/jobs/search/?headed=1');

  const logs = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const nonHeadedPrefix = ['--session', 'cv-apply', '--json', '--profile', profileDir, '--no-webmcp'];
  const headedPrefix = ['--session', 'cv-apply', '--json', '--profile', profileDir, '--headed', '--no-webmcp'];
  for (const entry of logs.slice(0, 6)) {
    assert.deepEqual(entry.argv.slice(0, 6), nonHeadedPrefix);
  }
  assert.deepEqual(logs[0].argv, [...nonHeadedPrefix, 'open', 'https://www.linkedin.com/jobs/search/?page=1']);
  assert.deepEqual(logs[1].argv, [...nonHeadedPrefix, 'open', 'https://www.linkedin.com/jobs/search/?page=2']);
  assert.equal(logs[5].stdin, LOAD_CARDS_SCRIPT);
  assert.deepEqual(logs[6].argv, [...headedPrefix, 'open', 'https://www.linkedin.com/jobs/search/?headed=1']);

  writeFileSync(statePath, JSON.stringify({ closeMode: 'no-session' }));
  browser.close();
  const afterCloseLogs = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(afterCloseLogs[7].argv, [...nonHeadedPrefix, 'close']);

  writeFileSync(statePath, JSON.stringify({ closeMode: 'other-error' }));
  assert.throws(
    () => browser.close(),
    (err) => err instanceof BrowserError && err.message.includes('Daemon crashed'),
  );

  writeFileSync(statePath, JSON.stringify({ failCookies: true }));
  assert.throws(
    () => browser.cookies(),
    (err) => err instanceof BrowserError && !err.message.includes('SUPER-SECRET-COOKIE'),
  );

  writeFileSync(statePath, JSON.stringify({}));
  const fastTimeoutBrowser = createAgentBrowser({ bin: binPath, session: 'cv-apply', profileDir, timeouts: { other: 300 } });
  assert.throws(
    () => fastTimeoutBrowser.wait(10),
    (err) => err instanceof BrowserError && /timed out/.test(err.message),
  );
  writeFileSync(statePath, JSON.stringify({ profileLocked: true }));
  assert.throws(
    () => browser.open('https://www.linkedin.com/feed/'),
    (err) => err instanceof BrowserError && err.message.includes('is already open in another agent-browser window') && err.message.includes(profileDir),
  );
});

test('cv-apply CLI discover exits 2 on uninitialised home or invalid --pages', (t) => {
  const uninitHome = join(makeTmp(t), 'uninit');
  const first = spawnSync(process.execPath, [cliPath, 'discover'], {
    env: { ...process.env, CV_APPLY_HOME: uninitHome },
    encoding: 'utf8',
  });
  assert.equal(first.status, 2);
  assert.ok(JSON.parse(first.stderr).error.includes('run init first'));

  const home = setupHome(t, { withLeader: false });
  const second = spawnSync(process.execPath, [cliPath, 'discover', '--pages', '9'], {
    env: { ...process.env, CV_APPLY_HOME: home },
    encoding: 'utf8',
  });
  assert.equal(second.status, 2);
  assert.ok(JSON.parse(second.stderr).error.includes('--pages must be a whole number'));
});

test('discover reports a location LinkedIn ignored as location-ignored and saves none of its jobs', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        cardsHtml: liveFixture,
        bodyHtml: '<div role="button" aria-label="Location Canada"></div>',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'location-ignored');
  assert.equal(summary.totals.locationIgnored, 1);
  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'ok');
  assert.equal(linkedin.complete, false);
  assert.match(linkedin.reason, /Singapore \(LinkedIn showed Canada\)/);
  assert.match(linkedin.reason, /from a LinkedIn search URL/);
  assert.equal(summary.allSourcesFailed, false);
  const singaporeSearch = summary.profiles[0].searches.find((search) => search.location === 'Singapore');
  assert.equal(singaporeSearch.recognised, false);
  assert.equal(singaporeSearch.locationShown, 'Canada');
  assert.equal(singaporeSearch.cards, 0);
  assert.equal(typeof singaporeSearch.finalUrl, 'string');
  assert.ok(singaporeSearch.finalUrl.startsWith('https://www.linkedin.com/'));

  const jobsDoc = readDocument(home, 'jobs');
  assert.equal(jobsDoc.jobs['linkedin:4488625975'], undefined);
  assert.ok(jobsDoc.jobs['linkedin:4100000001']);
});

test('discover reports location-ignored when every LinkedIn search was misplaced and keeps the source ok', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [{ name: 'Worldwide', geoId: null }];
  });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Worldwide: {
        cardsHtml: liveFixture,
        bodyHtml: '<div role="button" aria-label="Location Canada"></div>',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'location-ignored');
  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'ok');
  assert.equal(summary.allSourcesFailed, false);
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.equal(markdown.includes('Every job source failed'), false);
  assert.equal(markdown.includes('LinkedIn searched a different place than asked'), true);
});

test('discover notes work type and seniority filters LinkedIn dropped, keeps the outcome and saves the jobs', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: (openedUrl) => {
        const redirected = new URL(openedUrl);
        redirected.pathname = '/jobs/search-results/';
        redirected.searchParams.delete('f_WT');
        redirected.searchParams.delete('f_E');
        return { url: redirected.toString() };
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.outcome, 'completed');
  assert.equal(summary.totals.filtersDropped, 1);
  assert.equal(summary.totals.unrecognisedPages, 0);
  const remote = summary.profiles[0].searches.find((search) => search.location === 'Remote');
  assert.deepEqual(remote.filtersDropped, []);
  const singapore = summary.profiles[0].searches.find((search) => search.location === 'Singapore');
  assert.deepEqual(singapore.filtersDropped, ['workType', 'seniority']);
  assert.ok(singapore.finalUrl.includes('/jobs/search-results/'));
  assert.equal(singapore.recognised, true);
  assert.ok(singapore.cards > 0);
  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'ok');
  assert.match(linkedin.reason, /LinkedIn ignored the work type and seniority filters the search profile asked for on Singapore page 1/);
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.ok(markdown.includes('Filters ignored by LinkedIn: Singapore page 1 dropped the work type and seniority filter'));
  assert.equal(markdown.includes('Outcome: completed.'), true);
  assert.ok(readDocument(home, 'jobs').jobs['linkedin:4100000001']);
});

test('discover reports layout-unrecognised when one search is misplaced and another has no readable cards', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Remote: {
        cardsHtml: '<div>nothing</div>',
        bodyHtml: '<div>nothing</div>',
      },
      Singapore: {
        cardsHtml: liveFixture,
        bodyHtml: '<div role="button" aria-label="Location Canada"></div>',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 4);
  assert.equal(summary.outcome, 'layout-unrecognised');
  assert.equal(summary.totals.unrecognisedPages, 2);
  assert.equal(summary.totals.locationIgnored, 1);
  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'error');
  assert.equal(linkedin.reason.includes('Some LinkedIn result pages had no job cards'), true);
  assert.equal(linkedin.reason.includes('LinkedIn showed Canada'), true);
});

test('LOAD_CARDS_SCRIPT selects job-card-component-ref- elements', () => {
  assert.equal(LOAD_CARDS_SCRIPT.includes('job-card-component-ref-'), true);
});

test('runDiscovery saves board list descriptions on first write and updates only when changed', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const card = {
    id: '0a1b2c3d-0000-4000-8000-000000000001',
    source: 'lever',
    board: 'acme',
    url: 'https://jobs.lever.co/acme/0a1b2c3d-0000-4000-8000-000000000001',
    title: 'Flutter Engineer',
    company: 'Acme',
    location: 'Remote',
    workType: 'remote',
    postedAt: null,
    easyApply: null,
  };
  let description = 'Build apps.';
  const leverSource = {
    source: 'lever',
    read: async (found) => {
      found.push({ profileId: 'mobile', card, description });
      return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'], boards: ['acme'] } };
    },
  };
  const first = await runDiscovery({ home, summary: runnerSummary(), sources: [leverSource], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(first.summary.descriptions.fromBoardLists, 1);
  assert.equal(first.summary.descriptions.saved, 1);
  const key = `lever:${card.id}`;
  const job = readDocument(home, 'jobs').jobs[key];
  assert.equal(job.descriptionFile, `descriptions/lever_${card.id}.txt`);
  assert.equal(job.descriptionSource, 'board-api');
  assert.equal(job.descriptionTruncated, false);
  assert.match(job.descriptionSha256, /^[0-9a-f]{64}$/);
  const file = join(home, job.descriptionFile);
  assert.equal(readFileSync(file, 'utf8'), 'Build apps.\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const sha1 = job.descriptionSha256;

  const second = await runDiscovery({ home, summary: runnerSummary(), sources: [leverSource], blocklist: [], clock: () => new Date('2026-12-01T00:00:00.000Z') });
  assert.equal(second.summary.descriptions.fromBoardLists, 0);
  assert.equal(second.summary.descriptions.saved, 0);

  description = 'Build mobile apps.';
  const third = await runDiscovery({ home, summary: runnerSummary(), sources: [leverSource], blocklist: [], clock: () => new Date('2026-12-02T00:00:00.000Z') });
  assert.equal(third.summary.descriptions.fromBoardLists, 1);
  assert.equal(readFileSync(file, 'utf8'), 'Build mobile apps.\n');
  assert.notEqual(readDocument(home, 'jobs').jobs[key].descriptionSha256, sha1);
});

test('runDiscovery respects pasted, legacy, forgotten, closed, blocklisted and repost guards for descriptions', async (t) => {
  const home = setupHome(t, { withLeader: false });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000001.txt'), 'Pasted.\n', { mode: 0o600 });
  writeFileSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000002.txt'), 'Legacy.\n', { mode: 0o600 });
  writeFileSync(join(home, 'descriptions', 'linkedin_4000000009.txt'), 'Original.\n', { mode: 0o600 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['lever:0a1b2c3d-0000-4000-8000-000000000001'] = seededJob('lever:0a1b2c3d-0000-4000-8000-000000000001', {
      source: 'lever',
      sourceId: '0a1b2c3d-0000-4000-8000-000000000001',
      board: 'acme',
      descriptionFile: 'descriptions/lever_0a1b2c3d-0000-4000-8000-000000000001.txt',
      descriptionSource: 'pasted',
    });
    doc.jobs['lever:0a1b2c3d-0000-4000-8000-000000000002'] = seededJob('lever:0a1b2c3d-0000-4000-8000-000000000002', {
      source: 'lever',
      sourceId: '0a1b2c3d-0000-4000-8000-000000000002',
      board: 'acme',
      descriptionFile: 'descriptions/lever_0a1b2c3d-0000-4000-8000-000000000002.txt',
    });
    doc.jobs['lever:0a1b2c3d-0000-4000-8000-000000000003'] = seededJob('lever:0a1b2c3d-0000-4000-8000-000000000003', {
      source: 'lever',
      sourceId: '0a1b2c3d-0000-4000-8000-000000000003',
      board: 'acme',
      descriptionForgottenAt: '2026-11-29T00:00:00.000Z',
    });
    doc.jobs['lever:0a1b2c3d-0000-4000-8000-000000000004'] = seededJob('lever:0a1b2c3d-0000-4000-8000-000000000004', {
      source: 'lever',
      sourceId: '0a1b2c3d-0000-4000-8000-000000000004',
      board: 'acme',
      status: 'closed',
      closedAt: '2026-11-29T00:00:00.000Z',
      closedReason: 'manual',
    });
    doc.jobs['linkedin:4000000009'] = seededJob('linkedin:4000000009', {
      title: 'Flutter Engineer',
      normalizedTitle: 'flutter engineer',
      company: 'Fabrikam',
      normalizedCompany: 'fabrikam',
      location: 'Remote',
      firstSeenAt: '2026-11-20T00:00:00.000Z',
      descriptionFile: 'descriptions/linkedin_4000000009.txt',
      descriptionSource: 'detail-page',
    });
  });
  const card = (id, company = 'Acme', title = 'Old Role') => ({
    id,
    source: 'lever',
    board: 'acme',
    url: `https://jobs.lever.co/acme/${id}`,
    title,
    company,
    location: 'Remote',
    workType: null,
    postedAt: null,
    easyApply: null,
  });
  const sources = [{
    source: 'lever',
    read: async (found) => {
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000001'), description: 'Board overwrite 1' });
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000002'), description: 'Board overwrite 2' });
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000003'), description: 'Forgotten' });
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000004'), description: 'Closed' });
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000005', 'Contoso Ltd'), description: 'Blocked' });
      found.push({ profileId: 'mobile', card: card('0a1b2c3d-0000-4000-8000-000000000006', 'Fabrikam', 'Flutter Engineer'), description: 'Repost' });
      return { status: 'ok', reason: null, complete: true };
    },
  }];
  const { summary } = await runDiscovery({ home, summary: runnerSummary(), sources, blocklist: ['Contoso Ltd'], clock: () => new Date(FIXED_TIME) });
  assert.equal(summary.descriptions.fromBoardLists, 0);
  assert.equal(readFileSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000001.txt'), 'utf8'), 'Pasted.\n');
  assert.equal(readFileSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000002.txt'), 'utf8'), 'Legacy.\n');
  assert.equal(readFileSync(join(home, 'descriptions', 'linkedin_4000000009.txt'), 'utf8'), 'Original.\n');
  assert.equal(existsSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000003.txt')), false);
  assert.equal(existsSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000004.txt')), false);
  assert.equal(existsSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000005.txt')), false);
  assert.equal(existsSync(join(home, 'descriptions', 'lever_0a1b2c3d-0000-4000-8000-000000000006.txt')), false);
});

test('runDiscovery reads Greenhouse descriptions one by one, orders candidates and retries deferred and failed', async (t) => {
  const home = setupHome(t, { withLeader: false });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'greenhouse_102.txt'), 'Already here.\n', { mode: 0o600 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:101'] = seededJob('greenhouse:101', {
      source: 'greenhouse',
      sourceId: '101',
      board: 'acme',
      firstSeenAt: '2026-11-10T00:00:00.000Z',
      descriptionFailedAt: '2026-11-15T00:00:00.000Z',
    });
    doc.jobs['greenhouse:102'] = seededJob('greenhouse:102', {
      source: 'greenhouse',
      sourceId: '102',
      board: 'acme',
      firstSeenAt: '2026-11-20T00:00:00.000Z',
      descriptionFile: 'descriptions/greenhouse_102.txt',
      descriptionSource: 'board-api',
    });
  });
  const ghCard = (id) => ({
    id,
    source: 'greenhouse',
    board: 'acme',
    url: `https://job-boards.greenhouse.io/acme/jobs/${id}`,
    title: `Flutter Engineer ${id}`,
    company: 'Acme',
    location: 'Remote',
    workType: null,
    postedAt: null,
    easyApply: null,
  });
  const calls = [];
  let mode = 'defer-103';
  const ghSource = {
    source: 'greenhouse',
    read: async (found) => {
      for (const id of ['101', '102', '103', '104']) found.push({ profileId: 'mobile', card: ghCard(id) });
      return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'], boards: ['acme'] } };
    },
    describe: async (candidates) => {
      calls.push(candidates);
      if (mode === 'defer-103') {
        return { texts: new Map([['greenhouse:104', 'Role 104']]), fetched: 1, failed: [], deferred: 2, reason: 'deferred' };
      }
      return { texts: new Map([['greenhouse:103', 'Role 103']]), fetched: 1, failed: ['greenhouse:101'], deferred: 0, reason: null };
    },
  };
  const first = await runDiscovery({ home, summary: runnerSummary(), sources: [ghSource], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.deepEqual(calls[0], [
    { id: 'greenhouse:103', board: 'acme', sourceId: '103' },
    { id: 'greenhouse:104', board: 'acme', sourceId: '104' },
    { id: 'greenhouse:101', board: 'acme', sourceId: '101' },
  ]);
  assert.equal(first.summary.descriptions.readOneByOne, 1);
  assert.equal(first.summary.descriptions.deferred, 2);
  assert.equal(readFileSync(join(home, 'descriptions', 'greenhouse_104.txt'), 'utf8'), 'Role 104\n');

  mode = 'finish';
  const second = await runDiscovery({ home, summary: runnerSummary(), sources: [ghSource], blocklist: [], clock: () => new Date('2026-12-01T00:00:00.000Z') });
  assert.deepEqual(calls[1], [
    { id: 'greenhouse:103', board: 'acme', sourceId: '103' },
    { id: 'greenhouse:101', board: 'acme', sourceId: '101' },
  ]);
  assert.equal(second.summary.descriptions.readOneByOne, 1);
  assert.equal(second.summary.descriptions.failed, 1);
  assert.equal(readFileSync(join(home, 'descriptions', 'greenhouse_103.txt'), 'utf8'), 'Role 103\n');
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:101'].descriptionFailedAt, '2026-12-01T00:00:00.000Z');
});

test('runDiscovery leaves run outcome and closes untouched when describe exhausts budget or throws', async (t) => {
  const ghCard = {
    id: '201',
    source: 'greenhouse',
    board: 'acme',
    url: 'https://job-boards.greenhouse.io/acme/jobs/201',
    title: 'Flutter Engineer',
    company: 'Acme',
    location: 'Remote',
    workType: null,
    postedAt: null,
    easyApply: null,
  };
  const runWith = async (describe) => {
    const home = setupHome(t, { withLeader: false });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs['greenhouse:900'] = seededJob('greenhouse:900', { source: 'greenhouse', sourceId: '900', board: 'acme', lastSeenAt: '2026-10-01T00:00:00.000Z' });
    });
    const source = {
      source: 'greenhouse',
      read: async (found) => {
        found.push({ profileId: 'mobile', card: ghCard });
        return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'], boards: ['acme'] } };
      },
      ...(describe ? { describe } : {}),
    };
    const res = await runDiscovery({ home, summary: runnerSummary(), sources: [source], blocklist: [], clock: () => new Date(FIXED_TIME) });
    return { ...res, closedStatus: readDocument(home, 'jobs').jobs['greenhouse:900'].status };
  };

  const baseline = await runWith(null);
  const exhausted = await runWith(async () => ({ texts: new Map(), fetched: 0, failed: [], deferred: 3, reason: 'the 120 seconds ... were used up' }));
  assert.equal(exhausted.exitCode, baseline.exitCode);
  assert.equal(exhausted.summary.outcome, baseline.summary.outcome);
  assert.deepEqual(exhausted.summary.boards, baseline.summary.boards);
  assert.deepEqual(exhausted.summary.sources.map((s) => s.closed), baseline.summary.sources.map((s) => s.closed));
  assert.equal(exhausted.closedStatus, baseline.closedStatus);
  assert.equal(exhausted.summary.descriptions.deferred, 3);

  const thrown = await runWith(async () => { throw new Error('describe exploded'); });
  assert.equal(thrown.exitCode, baseline.exitCode);
  assert.equal(thrown.summary.outcome, baseline.summary.outcome);
  assert.match(thrown.summary.descriptions.reason, /an unexpected error occurred/);
  assert.doesNotMatch(thrown.summary.descriptions.reason, /describe exploded/);
});

test('runDiscovery prunes closed descriptions older than 60 days', async (t) => {
  const home = setupHome(t, { withLeader: false });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'greenhouse_901.txt'), 'Old closed.\n', { mode: 0o600 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:901'] = seededJob('greenhouse:901', {
      source: 'greenhouse',
      sourceId: '901',
      board: 'acme',
      status: 'closed',
      closedAt: '2026-09-01T00:00:00.000Z',
      closedReason: 'unseen',
      descriptionFile: 'descriptions/greenhouse_901.txt',
      descriptionSource: 'board-api',
    });
  });
  const { summary } = await runDiscovery({ home, summary: runnerSummary(), sources: [okLinkedIn()], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(summary.descriptions.removed, 1);
  assert.equal(existsSync(join(home, 'descriptions', 'greenhouse_901.txt')), false);
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:901'].descriptionFile, undefined);
});

test('discover opens new matching LinkedIn job pages after saving jobs and saves their descriptions', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
  });
  let firstSavedBeforeSecond = null;
  const pageBuilder = detailJobPage();
  const { factory, calls } = makeFakeBrowser({
    pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: flutterCards() } },
    jobPage: (id, url) => {
      if (id === '4300000002') firstSavedBeforeSecond = readDocument(home, 'jobs').jobs['linkedin:4300000001'].descriptionFile;
      return pageBuilder(id, url);
    },
  });
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.equal(firstSavedBeforeSecond, 'descriptions/linkedin_4300000001.txt');
  assert.deepEqual(summary.descriptions.jobPages, {
    limit: 2,
    opened: 2,
    saved: 2,
    failed: 0,
    failures: [],
    deferred: 0,
    reason: null,
    stop: null,
    counts: {
      sightings: 6,
      distinct: 3,
      alreadyDescribed: 0,
      excluded: 1,
      eligible: 2,
      exact: 2,
      variant: 0,
      selected: 2,
      opened: 2,
      saved: 2,
      failed: 0,
      deferred: 0,
      excludedByReason: { blocked: 0, repost: 0, status: 0, forgotten: 0, invalid: 0, profile: 0, title: 1, workType: 0, level: 0, laterRun: 0 },
    },
    jobs: [
      { jobId: 'linkedin:4300000001', sourceId: '4300000001', title: 'Senior Flutter Engineer 4300000001', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
      { jobId: 'linkedin:4300000002', sourceId: '4300000002', title: 'Senior Flutter Engineer 4300000002', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
      { jobId: 'linkedin:4300000003', sourceId: '4300000003', title: 'Backend Engineer 4300000003', mergeOutcome: 'new', outcome: 'excluded', reason: 'title', match: null, detail: 'Job title did not match any search profile keyword.' },
    ],
  });
  assert.equal(summary.descriptions.saved, 2);
  const opened = calls.filter((call) => call.method === 'open' && call.url.includes('/jobs/view/')).map((call) => call.url);
  assert.deepEqual(opened, ['https://www.linkedin.com/jobs/view/4300000001/', 'https://www.linkedin.com/jobs/view/4300000002/']);
  assert.equal(calls.at(-1).method, 'close');
  const jobs = readDocument(home, 'jobs').jobs;
  for (const id of ['linkedin:4300000001', 'linkedin:4300000002']) {
    assert.equal(jobs[id].descriptionSource, 'detail-page');
    assert.equal(jobs[id].easyApply, true);
    assert.ok(readFileSync(join(home, jobs[id].descriptionFile), 'utf8').startsWith('Senior Flutter Engineer\n'));
  }
  assert.equal(jobs['linkedin:4300000003'].descriptionFile, undefined);
  assert.match(readFileSync(join(home, summary.files.markdown), 'utf8'), /## LinkedIn job pages/);
});

test('discover stops with exit 3 when a LinkedIn job page shows a wall, after jobs were saved and closed', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
  });
  const { factory, calls } = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: flutterCards() } }, jobPage: detailJobPage({ url: 'https://www.linkedin.com/checkpoint/challenge/abc' }) });
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.equal(summary.sources[0].status, 'ok');
  assert.equal(summary.stop.state, 'checkpoint');
  assert.equal(summary.stop.searchUrl, 'https://www.linkedin.com/jobs/view/4300000001/');
  assert.equal(summary.descriptions.jobPages.stop.state, 'checkpoint');
  assert.equal(summary.descriptions.jobPages.opened, 1);
  assert.equal(summary.descriptions.jobPages.deferred, 2);
  assert.equal(calls.filter((call) => call.method === 'open' && call.url.includes('/jobs/view/')).length, 1);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4300000001'].status, 'new');
  assert.equal(jobs['linkedin:4300000001'].descriptionFile, undefined);
});

test('discover opens no job page when the LinkedIn search itself was stopped', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
  });
  const { factory, calls } = makeFakeBrowser({ pagesByLocation: { Remote: { url: 'https://www.linkedin.com/checkpoint/challenge/abc' } }, jobPage: detailJobPage() });
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(calls.some((call) => call.method === 'open' && call.url.includes('/jobs/view/')), false);
  assert.equal(summary.descriptions.jobPages.opened, 0);
});

test('runDiscovery lets a LinkedIn job page stop replace a blocked ITviec stop', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const linkedin = {
    source: 'linkedin',
    read: async (found) => {
      found.push({ profileId: 'mobile', card: linkedinCard('4300000001') });
      return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } };
    },
    describe: async () => ({ descriptionSource: 'detail-page', limit: 2, texts: new Map(), details: new Map(), failed: [], deferred: 1, opened: 1, reason: null, stop: { state: 'checkpoint', reason: 'LinkedIn is showing a security checkpoint, verification code or 2FA step.', url: 'https://www.linkedin.com/jobs/view/4300000001/' } }),
  };
  const itviec = { source: 'itviec', read: async () => ({ status: 'blocked', reason: 'ITviec showed a check page.' }) };
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [linkedin, itviec], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 3);
  assert.equal(summary.stop.state, 'checkpoint');
  assert.equal(summary.stop.searchUrl, 'https://www.linkedin.com/jobs/view/4300000001/');
  assert.equal(summary.descriptions.jobPages.stop.state, 'checkpoint');
});

test('runDiscovery saves job page details, keeps Greenhouse counters apart and never touches a pasted description', async (t) => {
  const home = setupHome(t, { withLeader: false });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'linkedin_4300000002.txt'), 'Pasted by hand.\n', { mode: 0o600 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4300000002'] = seededJob('linkedin:4300000002', { title: 'Senior Flutter Engineer', company: 'Acme 4300000002', normalizedCompany: 'acme 4300000002', descriptionFile: 'descriptions/linkedin_4300000002.txt', descriptionSource: 'pasted' });
  });
  const seen = [];
  const linkedin = {
    source: 'linkedin',
    read: async (found) => {
      found.push({ profileId: 'mobile', card: linkedinCard('4300000001') }, { profileId: 'mobile', card: linkedinCard('4300000002') });
      return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } };
    },
    describe: async (candidates, { onPage }) => {
      seen.push(...candidates.map((job) => job.id));
      await onPage({ job: candidates[0], url: 'https://www.linkedin.com/jobs/view/4300000001/', text: 'Role from the job page', detail: { easyApply: false, applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/123' }, failure: null });
      return {
        descriptionSource: 'detail-page',
        limit: 2,
        texts: new Map([['linkedin:4300000001', 'Role from the job page']]),
        details: new Map([['linkedin:4300000001', { easyApply: false, applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/123' }]]),
        failed: [],
        deferred: 2,
        opened: 1,
        reason: 'linkedin note',
        stop: null,
      };
    },
  };
  const greenhouse = {
    source: 'greenhouse',
    read: async (found) => {
      found.push({ profileId: 'mobile', card: { id: '501', source: 'greenhouse', board: 'acme', url: 'https://job-boards.greenhouse.io/acme/jobs/501', title: 'Flutter Engineer', company: 'Acme', location: 'Remote', workType: null, postedAt: null, easyApply: null } });
      return { status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'], boards: ['acme'] } };
    },
    describe: async () => ({ texts: new Map(), fetched: 0, failed: ['greenhouse:501'], deferred: 0, reason: 'greenhouse note' }),
  };
  const { summary, exitCode } = await runDiscovery({ home, summary: runnerSummary(), sources: [linkedin, greenhouse], blocklist: [], clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.deepEqual(seen, ['linkedin:4300000001']);
  assert.equal(summary.descriptions.failed, 1);
  assert.equal(summary.descriptions.deferred, 0);
  assert.equal(summary.descriptions.reason, 'greenhouse note');
  assert.equal(summary.descriptions.readOneByOne, 0);
  assert.deepEqual(summary.descriptions.jobPages, {
    limit: 0,
    opened: 1,
    saved: 1,
    failed: 0,
    failures: [],
    deferred: 2,
    reason: 'linkedin note',
    stop: null,
    counts: {
      sightings: 2,
      distinct: 2,
      alreadyDescribed: 1,
      excluded: 0,
      eligible: 1,
      exact: 1,
      variant: 0,
      selected: 1,
      opened: 1,
      saved: 1,
      failed: 0,
      deferred: 2,
      excludedByReason: { blocked: 0, repost: 0, status: 0, forgotten: 0, invalid: 0, profile: 0, title: 0, workType: 0, level: 0, laterRun: 0 },
    },
    jobs: [
      { jobId: 'linkedin:4300000001', sourceId: '4300000001', title: 'Senior Flutter Engineer', mergeOutcome: 'new', outcome: 'saved', reason: 'exact', match: 'exact', detail: 'Saved description from LinkedIn job page.' },
      { jobId: 'linkedin:4300000002', sourceId: '4300000002', title: 'Senior Flutter Engineer', mergeOutcome: 'seen-again', outcome: 'already-described', reason: 'already-described', match: null, detail: 'Already has a saved description (pasted).' },
    ],
  });
  assert.equal(summary.descriptions.saved, 1);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4300000001'].descriptionSource, 'detail-page');
  assert.equal(jobs['linkedin:4300000001'].easyApply, false);
  assert.equal(jobs['linkedin:4300000001'].applyUrl, 'https://job-boards.greenhouse.io/acme/jobs/123');
  assert.ok(identityKeys(jobs['linkedin:4300000001']).includes('greenhouse:123'));
  assert.equal(readFileSync(join(home, 'descriptions', 'linkedin_4300000002.txt'), 'utf8'), 'Pasted by hand.\n');
  assert.equal(jobs['linkedin:4300000002'].descriptionSource, 'pasted');
});

test('discover opens no LinkedIn job page when the daily cap is 0 or used up', async (t) => {
  const homeZero = setupHome(t, { withLeader: false });
  updateDocument(homeZero, 'config', (config) => {
    config.linkedinDetail = { perRun: 2 };
  });
  const zeroBrowser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: flutterCards() } }, jobPage: detailJobPage() });
  const zero = await discover({ home: homeZero, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: zeroBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME), timeZone: 'UTC' });
  assert.equal(zero.exitCode, 0);
  assert.equal(zeroBrowser.calls.some((call) => call.method === 'open' && call.url.includes('/jobs/view/')), false);
  assert.equal(zero.summary.descriptions.jobPages.limit, 0);
  assert.equal(zero.summary.descriptions.jobPages.opened, 0);
  assert.equal(zero.summary.descriptions.jobPages.deferred, 2);
  assert.match(zero.summary.descriptions.jobPages.reason, /daily cap is 0/);

  const homeUsed = setupHome(t, { withLeader: false });
  updateDocument(homeUsed, 'config', (config) => {
    config.autoSubmit.dailyCap = 1;
    config.linkedinDetail = { perRun: 2 };
  });
  updateDocument(homeUsed, 'applications', (doc) => {
    doc.applications.push({ jobId: 'greenhouse:1', mode: 'assisted', submittedAt: FIXED_TIME, localDate: '2026-11-30' });
  });
  const usedBrowser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: flutterCards() } }, jobPage: detailJobPage() });
  const used = await discover({ home: homeUsed, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: usedBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME), timeZone: 'UTC' });
  assert.equal(used.exitCode, 0);
  assert.equal(usedBrowser.calls.some((call) => call.method === 'open' && call.url.includes('/jobs/view/')), false);
  assert.equal(used.summary.descriptions.jobPages.limit, 0);
  assert.equal(used.summary.descriptions.jobPages.opened, 0);
  assert.equal(used.summary.descriptions.jobPages.deferred, 2);
  assert.match(used.summary.descriptions.jobPages.reason, /used up/);
});

test('discover records descriptionFailedReason on failed LinkedIn job pages and lists them in the run summary', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
  });
  const pageBuilder = detailJobPage();
  const { factory } = makeFakeBrowser({
    pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: flutterCards() } },
    jobPage: (id, url) => (id === '4300000001' ? { ...pageBuilder(id, url), evaluateResult: JSON.stringify({ url, html: '<div>nothing here</div>' }) } : pageBuilder(id, url)),
  });
  const { summary, exitCode } = await discover({ home, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4300000001'].descriptionFailedReason, 'no-description');
  assert.equal(jobs['linkedin:4300000001'].descriptionFailedAt, FIXED_TIME);
  assert.deepEqual(summary.descriptions.jobPages.failures, [{ jobId: 'linkedin:4300000001', url: 'https://www.linkedin.com/jobs/view/4300000001/', reason: 'no-description' }]);
  assert.equal(summary.descriptions.jobPages.saved, 1);
  assert.ok(readFileSync(join(home, summary.files.markdown), 'utf8').includes('Could not read: https://www.linkedin.com/jobs/view/4300000001/ (no-description).'));
});

test('discover fallback stops at the first place with jobs and skips later locations', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [{ name: 'Remote', geoId: null }, { name: 'Singapore', geoId: null }, { name: 'Australia', geoId: null }];
    doc.profiles[0].search.locationMode = 'fallback';
  });
  const { factory, calls } = makeFakeBrowser({
    pagesByLocation: {
      Remote: { cardsHtml: '', bodyHtml: emptyFixture },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  const opens = calls.filter((call) => call.method === 'open');
  assert.equal(opens.length, 2);
  assert.equal(new URL(opens[0].url).searchParams.get('location'), 'Remote');
  assert.equal(new URL(opens[1].url).searchParams.get('location'), 'Singapore');
  assert.equal(summary.profiles[0].locationMode, 'fallback');
  assert.deepEqual(summary.profiles[0].skippedLocations, ['Australia']);
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.ok(markdown.includes('Locations tried in order: Remote (no jobs), Singapore ('));
  assert.ok(markdown.includes('Not searched because an earlier place had jobs: Australia.'));
});

test('discover fallback falls through when LinkedIn ignores the earlier location', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [{ name: 'Singapore', geoId: null }, { name: 'Remote', geoId: null }];
    doc.profiles[0].search.locationMode = 'fallback';
  });
  const { factory, calls } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        bodyHtml: '<div role="button" aria-label="Location Canada"></div>',
        cardsHtml: liveFixture,
      },
    },
  });

  const { summary } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(calls.filter((call) => call.method === 'open').length, 2);
  assert.equal(summary.profiles[0].searches[0].locationShown, 'Canada');
  assert.deepEqual(summary.profiles[0].skippedLocations, []);
  assert.equal(summary.outcome, 'location-ignored');
  const jobsDoc = readDocument(home, 'jobs');
  assert.equal(jobsDoc.jobs['linkedin:4488625975'], undefined);
  assert.ok(jobsDoc.jobs['linkedin:4100000001']);
});

test('discover mode all searches every location even when the first has jobs', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory, calls } = makeFakeBrowser();

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.equal(calls.filter((call) => call.method === 'open').length, 2);
  assert.equal(summary.profiles[0].locationMode, 'all');
  assert.deepEqual(summary.profiles[0].skippedLocations, []);
});

test('discover fallback closes unseen jobs only in places that run searched', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [{ name: 'Remote', geoId: null }, { name: 'Australia', geoId: null }];
    doc.profiles[0].search.locationMode = 'fallback';
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000011'] = seededJob('linkedin:4000000011', {
      profileIds: ['mobile'],
      firstSeenAt: '2026-09-01T00:00:00.000Z',
      lastSeenAt: '2026-09-01T00:00:00.000Z',
      location: 'Remote',
    });
    doc.jobs['linkedin:4000000012'] = seededJob('linkedin:4000000012', {
      profileIds: ['mobile'],
      firstSeenAt: '2026-09-01T00:00:00.000Z',
      lastSeenAt: '2026-09-01T00:00:00.000Z',
      location: 'Sydney, Australia',
    });
  });
  const { factory } = makeFakeBrowser();

  const { exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['linkedin:4000000011'].status, 'closed');
  assert.equal(jobs['linkedin:4000000012'].status, 'new');
});

test('discover accounts once per distinct LinkedIn ID across sightings, exclusions, approved variant, ATS protection and interrupts', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 3 };
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' });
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
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-2',
      cvTitle: 'Backend CV',
      search: { keywords: ['Backend Engineer'], locations: ['Remote'], workTypes: ['onsite'], postedWithin: 'week' },
    });
  });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'linkedin_4300000101.txt'), 'Saved desc.\n', { mode: 0o600 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4300000101'] = seededJob('linkedin:4300000101', { title: 'Mobile Developer', company: 'Known Co', descriptionFile: 'descriptions/linkedin_4300000101.txt', descriptionSource: 'pasted' });
    doc.jobs['linkedin:4300000102'] = seededJob('linkedin:4300000102', { title: 'Mobile Developer', company: 'Forgotten Co', descriptionForgottenAt: '2026-11-29T00:00:00.000Z' });
    doc.jobs['linkedin:4300000103'] = seededJob('linkedin:4300000103', { title: 'Mobile Developer', company: 'Applied Co', status: 'applied' });
    doc.jobs['linkedin:4300000104'] = seededJob('linkedin:4300000104', { title: 'Mobile Developer', company: 'Original Repost Co', location: 'Remote', firstSeenAt: '2026-11-25T00:00:00.000Z', lastSeenAt: '2026-11-25T00:00:00.000Z' });
  });
  const cardHtml = (id, title, company, place) =>
    `<li><div componentkey="job-card-component-ref-${id}"><a href="https://www.linkedin.com/jobs/view/${id}/"><p><span aria-hidden="true">${title}</span></p></a><p>${company}</p><p>${place}</p></div></li>`;
  const remoteCards = [
    cardHtml('4300000101', 'Mobile Developer', 'Known Co', 'Remote'),
    cardHtml('4300000102', 'Mobile Developer', 'Forgotten Co', 'Remote'),
    cardHtml('4300000103', 'Mobile Developer', 'Applied Co', 'Remote'),
    cardHtml('4300000105', 'Mobile Developer', 'Original Repost Co', 'Remote'),
    cardHtml('4300000105', 'Mobile Developer', 'Original Repost Co', 'Remote'),
    cardHtml('4300000106', 'Mobile Developer', 'Contoso Ltd', 'Remote'),
    cardHtml('4300000107', 'Product Designer', 'Design Co', 'Remote'),
    cardHtml('4300000108', 'Mobile Application Developer', 'Mixed Onsite Co', 'Remote (On-site)'),
    cardHtml('4300000109', 'Senior Mobile Application Developer', 'New Variant Co', 'Remote (Remote)'),
    cardHtml('4300000110', 'Mobile Developer', 'Older Exact Co', 'Remote'),
    cardHtml('4300000111', 'Mobile Developer', 'Deferred Variant Target', 'Remote'),
    cardHtml('4300000112', 'Mobile Application Developer', 'Deferred Extra Co', 'Remote (Remote)'),
  ].join('');
  const singaporeCards = [
    cardHtml('4300000109', 'Senior Mobile Application Developer', 'New Variant Co', 'Remote (Remote)'),
    cardHtml('4300000110', 'Mobile Developer', 'Older Exact Co', 'Remote'),
  ].join('');
  const backendCards = [
    cardHtml('4300000108', 'Mobile Application Developer', 'Mixed Onsite Co', 'Remote (On-site)'),
  ].join('');
  const pageBuilder = detailJobPage();
  const { factory, calls } = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { cardsHtml: remoteCards },
      1: { cardsHtml: singaporeCards },
      2: { cardsHtml: backendCards },
    },
    jobPage: (id, url) => {
      if (id === '4300000111') {
        return { ...pageBuilder(id, url), evaluateResult: JSON.stringify({ url, html: '<div>no box</div>' }) };
      }
      return pageBuilder(id, url);
    },
  });
  const ghVariantPayload = JSON.stringify({
    jobs: [
      { id: 901, title: 'Senior Mobile Application Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/901', updated_at: '2026-11-29T00:00:00.000Z' },
      { id: 902, title: 'Mobile Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/902', updated_at: '2026-11-29T00:00:00.000Z' },
    ],
  });
  const fetchImpl = async (url) => (url.endsWith('/robots.txt') ? new Response('User-agent: *\n') : new Response(ghVariantPayload));
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    fetchImpl,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['greenhouse:901'], undefined);
  assert.ok(jobs['greenhouse:902']);

  const openedUrls = calls.filter((call) => call.method === 'open' && call.url.includes('/jobs/view/')).map((call) => call.url);
  assert.deepEqual(openedUrls, [
    'https://www.linkedin.com/jobs/view/4300000110/',
    'https://www.linkedin.com/jobs/view/4300000111/',
    'https://www.linkedin.com/jobs/view/4300000109/',
  ]);
  assert.equal(jobs['linkedin:4300000109'].descriptionSource, 'detail-page');
  assert.equal(jobs['linkedin:4300000110'].descriptionSource, 'detail-page');

  const jp = summary.descriptions.jobPages;
  assert.equal(jp.counts.sightings, 14);
  assert.equal(jp.counts.distinct, 11);
  assert.equal(jp.counts.alreadyDescribed, 1);
  assert.equal(jp.counts.excluded, 6);
  assert.equal(jp.counts.eligible, 4);
  assert.equal(jp.counts.exact, 2);
  assert.equal(jp.counts.variant, 2);
  assert.equal(jp.counts.selected, 3);
  assert.equal(jp.counts.saved, 2);
  assert.equal(jp.counts.failed, 1);
  assert.equal(jp.counts.deferred, 1);
  assert.equal(jp.counts.excludedByReason.blocked, 1);
  assert.equal(jp.counts.excludedByReason.forgotten, 1);
  assert.equal(jp.counts.excludedByReason.status, 1);
  assert.equal(jp.counts.excludedByReason.title, 1);
  assert.equal(jp.counts.excludedByReason.workType, 1);
  assert.equal(jp.counts.excludedByReason.repost, 1);
  const byJob = new Map(jp.jobs.map((entry) => [entry.jobId, entry]));
  assert.equal(byJob.get('linkedin:4300000101').outcome, 'already-described');
  assert.equal(byJob.get('linkedin:4300000102').reason, 'forgotten');
  assert.equal(byJob.get('linkedin:4300000103').reason, 'status');
  assert.equal(byJob.get('linkedin:4300000105').reason, 'repost');
  assert.equal(byJob.get('linkedin:4300000106').reason, 'blocked');
  assert.equal(byJob.get('linkedin:4300000107').reason, 'title');
  assert.equal(byJob.get('linkedin:4300000108').reason, 'work-type');
  assert.equal(byJob.get('linkedin:4300000109').outcome, 'saved');
  assert.equal(byJob.get('linkedin:4300000109').match, 'variant');
  assert.equal(byJob.get('linkedin:4300000110').outcome, 'saved');
  assert.equal(byJob.get('linkedin:4300000110').match, 'exact');
  assert.equal(byJob.get('linkedin:4300000111').outcome, 'failed');
  assert.equal(byJob.get('linkedin:4300000112').outcome, 'deferred');
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.match(markdown, /11 distinct LinkedIn jobs/);
});

test('discover explains zero selections for no hits, excluded-only, detail off, and reconciles interrupted reads', async (t) => {
  const noHitsHome = setupHome(t, { withLeader: false });
  updateDocument(noHitsHome, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 5 };
  });
  const noHitsBrowser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: '', bodyHtml: emptyFixture }, Singapore: { cardsHtml: '', bodyHtml: emptyFixture } } });
  const noHits = await discover({ home: noHitsHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: noHitsBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(noHits.exitCode, 0);
  assert.equal(noHits.summary.descriptions.jobPages.counts.distinct, 0);
  assert.equal(noHits.summary.descriptions.jobPages.counts.selected, 0);
  assert.ok(noHits.summary.descriptions.jobPages.reason);
  assert.match(readFileSync(join(noHitsHome, noHits.summary.files.markdown), 'utf8'), /## LinkedIn job pages[\s\S]*0 distinct LinkedIn jobs/);

  const exclHome = setupHome(t, { withLeader: false });
  updateDocument(exclHome, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 5 };
  });
  const exclHtml = '<li><div componentkey="job-card-component-ref-4300000201"><a href="https://www.linkedin.com/jobs/view/4300000201/"><p><span aria-hidden="true">Product Manager</span></p></a><p>Acme</p><p>Remote</p></div></li>';
  const exclBrowser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: exclHtml }, Singapore: { cardsHtml: '', bodyHtml: emptyFixture } } });
  const excl = await discover({ home: exclHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: exclBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(excl.exitCode, 0);
  assert.equal(excl.summary.descriptions.jobPages.counts.distinct, 1);
  assert.equal(excl.summary.descriptions.jobPages.counts.excluded, 1);
  assert.equal(excl.summary.descriptions.jobPages.counts.selected, 0);
  assert.match(excl.summary.descriptions.jobPages.reason, /0 of 1 distinct LinkedIn/);
  assert.match(readFileSync(join(exclHome, excl.summary.files.markdown), 'utf8'), /## LinkedIn job pages/);

  const offHome = setupHome(t, { withLeader: false });
  updateDocument(offHome, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 0 };
  });
  const offBrowser = makeFakeBrowser({ pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: '', bodyHtml: emptyFixture } } });
  const off = await discover({ home: offHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: offBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(off.exitCode, 0);
  assert.equal(off.summary.descriptions.jobPages.counts.eligible, 2);
  assert.equal(off.summary.descriptions.jobPages.counts.selected, 0);
  assert.equal(off.summary.descriptions.jobPages.deferred, 2);
  assert.match(off.summary.descriptions.jobPages.reason, /detail set 0|turned off/);

  const stopHome = setupHome(t, { withLeader: false });
  updateDocument(stopHome, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 5 };
  });
  const pageBuilder = detailJobPage();
  const stopBrowser = makeFakeBrowser({
    pagesByLocation: { Remote: { cardsHtml: flutterCards() }, Singapore: { cardsHtml: '', bodyHtml: emptyFixture } },
    jobPage: (id, url) => (id === '4300000002' ? { ...pageBuilder(id, url), url: 'https://www.linkedin.com/checkpoint/challenge/abc' } : pageBuilder(id, url)),
  });
  const stopped = await discover({ home: stopHome, agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: stopBrowser.factory, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(stopped.exitCode, 3);
  assert.equal(stopped.summary.descriptions.jobPages.counts.saved, 1);
  assert.equal(stopped.summary.descriptions.jobPages.counts.deferred, 1);
  const stopJobs = new Map(stopped.summary.descriptions.jobPages.jobs.map((entry) => [entry.jobId, entry]));
  assert.equal(stopJobs.get('linkedin:4300000001').outcome, 'saved');
  assert.equal(stopJobs.get('linkedin:4300000002').outcome, 'deferred');
  assert.equal(stopJobs.get('linkedin:4300000002').reason, 'stopped');
});

test('discover keeps no-LinkedIn Markdown behavior when LinkedIn is not a source', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' });
  });
  const fetchImpl = async (url) => (url.endsWith('/robots.txt') ? new Response('User-agent: *\n') : new Response(greenhouseFixture));
  const { summary, exitCode } = await discover({ home, sources: ['greenhouse'], agentBrowserVersion: MIN_AGENT_BROWSER, browserFactory: makeFakeBrowser().factory, fetchImpl, sleep: async () => {}, random: () => 0.5, clock: () => new Date(FIXED_TIME) });
  assert.equal(exitCode, 0);
  assert.equal(summary.descriptions.jobPages.counts.distinct, 0);
  assert.equal(summary.descriptions.jobPages.reason, null);
  assert.equal(readFileSync(join(home, summary.files.markdown), 'utf8').includes('## LinkedIn job pages'), false);
});

test('discover uses current run profileIds rather than historical profileIds on live jobs', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 5 };
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile-remote',
      name: 'Mobile Remote',
      description: 'Remote mobile roles',
      cvId: 'cv-2',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Mobile Developer'], locations: ['Remote'], workTypes: ['remote'], postedWithin: 'week' },
    });
    upsertProfile(doc, {
      id: 'mobile-onsite',
      name: 'Mobile Onsite',
      description: 'Onsite mobile roles',
      cvId: 'cv-3',
      cvTitle: 'Onsite CV',
      search: { keywords: ['Mobile Developer'], locations: ['Remote'], workTypes: ['onsite'], postedWithin: 'week' },
    });
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4300000901'] = seededJob('linkedin:4300000901', {
      title: 'Mobile Developer',
      company: 'Historical Co',
      workType: 'remote',
      profileIds: ['mobile-remote'],
    });
  });
  const cardHtml = '<li><div componentkey="job-card-component-ref-4300000901"><a href="https://www.linkedin.com/jobs/view/4300000901/"><p><span aria-hidden="true">Mobile Developer</span></p></a><p>Historical Co</p><p>Remote (Remote)</p></div></li>';
  const { factory, calls } = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { cardsHtml: '', bodyHtml: emptyFixture },
      1: { cardsHtml: cardHtml },
    },
  });
  const { summary, exitCode } = await discover({
    home,
    profileIds: ['mobile-remote', 'mobile-onsite'],
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(calls.some((call) => call.method === 'open' && call.url.includes('/jobs/view/')), false);
  const jp = summary.descriptions.jobPages;
  assert.equal(jp.counts.eligible, 0);
  assert.equal(jp.counts.excludedByReason.workType, 1);
  assert.equal(jp.jobs[0].reason, 'work-type');
});

test('discover classifies LinkedIn details after saving employer descriptions, sparing detail slots and keeping fallback', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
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
  const cardHtml = [
    '<li><div componentkey="job-card-component-ref-4300000911"><a href="https://www.linkedin.com/jobs/view/4300000911/"><p><span aria-hidden="true">Mobile Developer</span></p></a><p>Example Corp</p><p>Remote (Remote)</p></div></li>',
    '<li><div componentkey="job-card-component-ref-4300000912"><a href="https://www.linkedin.com/jobs/view/4300000912/"><p><span aria-hidden="true">Senior Mobile Developer</span></p></a><p>Example Corp</p><p>Remote (Remote)</p></div></li>',
    '<li><div componentkey="job-card-component-ref-4300000913"><a href="https://www.linkedin.com/jobs/view/4300000913/"><p><span aria-hidden="true">Mobile Developer</span></p></a><p>Solo Mobile Co</p><p>Remote (Remote)</p></div></li>',
  ].join('');
  const { factory, calls } = makeFakeBrowser({
    pagesByOpenIndex: { 0: { cardsHtml: cardHtml } },
    jobPage: detailJobPage(),
  });
  const boardPayload = JSON.stringify({
    jobs: [
      { id: 911, title: 'Mobile Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/911', updated_at: '2026-11-29T00:00:00.000Z' },
      { id: 912, title: 'Senior Mobile Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/912', updated_at: '2026-11-29T00:00:00.000Z' },
    ],
  });
  const fetchImpl = async (url) => {
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\n');
    if (url.endsWith('/jobs')) return new Response(boardPayload);
    if (url.endsWith('/jobs/911')) return new Response(JSON.stringify({ id: 911, content: '<p>From Greenhouse alias 911.</p>' }));
    return new Response('Not found', { status: 404 });
  };
  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    fetchImpl,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  const openedUrls = calls.filter((call) => call.method === 'open' && call.url.includes('/jobs/view/')).map((call) => call.url);
  assert.deepEqual(openedUrls, [
    'https://www.linkedin.com/jobs/view/4300000913/',
    'https://www.linkedin.com/jobs/view/4300000912/',
  ]);
  const jp = summary.descriptions.jobPages;
  assert.equal(jp.counts.alreadyDescribed, 1);
  assert.equal(jp.counts.selected, 2);
  assert.equal(jp.counts.saved, 2);
  assert.equal(jp.counts.deferred, 0);
  assert.equal(jp.deferred, 0);
  const byJob = new Map(jp.jobs.map((entry) => [entry.jobId, entry]));
  assert.equal(byJob.get('linkedin:4300000911').outcome, 'already-described');
  assert.equal(byJob.get('linkedin:4300000912').outcome, 'saved');
  assert.equal(byJob.get('linkedin:4300000913').outcome, 'saved');

  const onlyFilledHome = setupHome(t, { withLeader: false });
  updateDocument(onlyFilledHome, 'config', (config) => {
    config.autoSubmit.dailyCap = 10;
    config.linkedinDetail = { perRun: 2 };
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp' });
  });
  updateDocument(onlyFilledHome, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Mobile Developer'], locations: ['Remote'], workTypes: ['remote'], postedWithin: 'week' },
    });
  });
  const onlyFilledCard = '<li><div componentkey="job-card-component-ref-4300000915"><a href="https://www.linkedin.com/jobs/view/4300000915/"><p><span aria-hidden="true">Mobile Developer</span></p></a><p>Example Corp</p><p>Remote (Remote)</p></div></li>';
  const onlyFilledBrowser = makeFakeBrowser({ pagesByOpenIndex: { 0: { cardsHtml: onlyFilledCard } }, jobPage: detailJobPage() });
  const onlyFilledFetch = async (url) => {
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\n');
    if (url.endsWith('/jobs')) {
      return new Response(JSON.stringify({ jobs: [{ id: 915, title: 'Mobile Developer', company_name: 'Example Corp', location: { name: 'Remote' }, absolute_url: 'https://job-boards.greenhouse.io/examplecorp/jobs/915', updated_at: '2026-11-29T00:00:00.000Z' }] }));
    }
    return new Response(JSON.stringify({ id: 915, content: '<p>Filled before LinkedIn.</p>' }));
  };
  const onlyFilled = await discover({
    home: onlyFilledHome,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: onlyFilledBrowser.factory,
    fetchImpl: onlyFilledFetch,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(onlyFilled.exitCode, 0);
  assert.equal(onlyFilledBrowser.calls.some((call) => call.method === 'open' && call.url.includes('/jobs/view/')), false);
  assert.equal(onlyFilled.summary.descriptions.jobPages.counts.alreadyDescribed, 1);
  assert.equal(onlyFilled.summary.descriptions.jobPages.counts.selected, 0);
  assert.equal(onlyFilled.summary.descriptions.jobPages.counts.deferred, 0);
  assert.match(onlyFilled.summary.descriptions.jobPages.reason, /1 already described/);
});

const itviecEnDetail = `
<html><head><title>Senior React Developer | ITviec</title></head><body><main>
  <div>At office</div>
  <section class="job-description"><h2>Job description</h2><p>Build web apps with React, TypeScript and Flutter integration across teams.</p></section>
  <section class="job-experiences"><h2>Your skills and experience</h2><ul><li>3+ years React and TypeScript</li><li>Flutter or Dart experience</li></ul></section>
</main></body></html>
`;

const itviecViDetail = `
<html><head><title>Backend Engineer | ITviec</title></head><body><main class="job-details">
  <h2>Mô tả công việc</h2><p>Phát triển hệ thống backend với Java, Spring Boot và PostgreSQL cho sản phẩm fintech.</p>
  <h2>Yêu cầu công việc</h2><ul><li>Thành thạo Java, Spring Boot và Docker</li></ul>
</main></body></html>
`;

test('discover --source itviec --headed reads detail pages, updates itviecPages without touching jobPages, and flows into cv decide and handoff', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const tmpPdf = join(home, 'tmp-mobile-cv.pdf');
  writeFileSync(tmpPdf, buildPdf(['Nguyen Van A Senior React TypeScript Flutter Dart Engineer']), { mode: 0o600 });
  const localCv = addLocalCv(home, tmpPdf);
  rmSync(tmpPdf, { force: true });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
    setApplicant(config, {
      firstName: 'Nguyen',
      lastName: 'Van A',
      email: 'a@example.com',
      phone: '+84901234567',
      location: 'Ho Chi Minh City',
      cvId: localCv.cvId,
    }, { confirmed: true, now: FIXED_TIME });
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'React and Flutter roles',
      cvId: localCv.cvId,
      cvTitle: 'Mobile Local CV',
      tags: ['React', 'TypeScript', 'Flutter', 'Dart'],
      search: { keywords: ['Flutter'], locations: ['Ho Chi Minh'], workTypes: ['onsite', 'hybrid', 'remote'], postedWithin: 'week' },
    }, FIXED_TIME, { localCv: (id) => readLocalCv(home, id) });
  });

  const slug1 = 'senior-react-developer-example-tech-1234';
  const slug2 = 'backend-engineer-acme-software-2345';
  const slug3 = 'qa-automation-engineer-sample-labs-3456';
  const detailMap = {
    [`https://itviec.com/it-jobs/${slug1}`]: { url: `https://itviec.com/it-jobs/${slug1}`, title: 'Senior React Developer | ITviec', bodyHtml: itviecEnDetail },
    [`https://itviec.com/it-jobs/${slug2}`]: { url: `https://itviec.com/it-jobs/${slug2}`, title: 'Backend Engineer | ITviec', bodyHtml: itviecViDetail },
    [`https://itviec.com/it-jobs/${slug3}`]: { url: `https://itviec.com/it-jobs/${slug3}`, title: 'QA Automation | ITviec', bodyHtml: itviecEnDetail },
  };
  const browser = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { url: 'https://itviec.com/it-jobs/flutter', title: 'Flutter Jobs | ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') },
      1: (url) => detailMap[url],
      2: (url) => detailMap[url],
      3: (url) => detailMap[url],
    },
  });
  const { summary, exitCode } = await discover({
    home,
    sources: ['itviec'],
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(summary.descriptions.jobPages.opened, 0);
  assert.equal(summary.descriptions.jobPages.saved, 0);
  assert.deepEqual(summary.descriptions.itviecPages, {
    limit: 10,
    opened: 3,
    saved: 3,
    failed: 0,
    failures: [],
    deferred: 0,
    reason: null,
    stop: null,
  });
  assert.equal(summary.descriptions.saved, 3);
  const md = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.match(md, /## ITviec job pages/);
  assert.match(md, /3 of at most 10 opened, 3 descriptions saved/);

  assert.equal(browser.instances.length, 1);
  assert.deepEqual(browser.instances[0].options, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile'), headed: true });
  const openCalls = browser.calls.map((c, idx) => ({ ...c, idx })).filter((c) => c.method === 'open');
  const closeIndices = browser.calls.map((c, idx) => ({ ...c, idx })).filter((c) => c.method === 'close').map((c) => c.idx);
  const firstSearchOpenIdx = openCalls[0].idx;
  const lastDetailOpenIdx = openCalls[3].idx;
  assert.equal(closeIndices.some((i) => i > firstSearchOpenIdx && i < lastDetailOpenIdx), false);
  assert.ok(closeIndices.at(-1) > lastDetailOpenIdx);

  const jobId = `itviec:${hashId(slug1)}`;
  const stored = readDocument(home, 'jobs').jobs[jobId];
  assert.equal(stored.descriptionSource, 'detail-page');
  assert.match(readFileSync(join(home, stored.descriptionFile), 'utf8'), /React, TypeScript and Flutter/);

  const decided = decideCvForJob(home, { jobId }, { now: FIXED_TIME });
  assert.equal(decided.action, 'use');
  assert.equal(decided.overlapPercent, 100);
  selectJobs(home, [jobId], 'mobile', { now: FIXED_TIME });
  const handoff = await prepareHandoff(home, jobId, { now: FIXED_TIME });
  assert.equal(handoff.ready, true, JSON.stringify(handoff.gates));
  assert.equal(handoff.job.hasDescription, true);
  assert.equal(handoff.job.site, 'itviec');
  assert.equal(handoff.job.siteLabel, 'ITviec');
});

test('discover --source itviec headless skips ITviec detail pages and records deferred count', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
  });
  const browser = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { url: 'https://itviec.com/it-jobs/flutter', title: 'Flutter Jobs | ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') },
    },
  });
  const { summary, exitCode } = await discover({
    home,
    sources: ['itviec'],
    headed: false,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.equal(browser.instances.length, 1);
  assert.deepEqual(browser.instances[0].options, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile'), headed: false });
  assert.equal(browser.calls.filter((c) => c.method === 'close').length, 2);
  assert.equal(browser.calls.filter((c) => c.method === 'open').length, 1);
  assert.equal(summary.descriptions.itviecPages.opened, 0);
  assert.equal(summary.descriptions.itviecPages.saved, 0);
  assert.equal(summary.descriptions.itviecPages.deferred, 3);
  assert.match(summary.descriptions.itviecPages.reason, /--headed session/);
});

test('discover --headed with topdev and itviec orders topdev before itviec and keeps ITviec window open for details', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
  });
  const browser = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { url: 'https://topdev.vn/jobs/search?keyword=Flutter', title: 'TopDev', bodyHtml: topdevFixture.replace('keyword=React', 'keyword=Flutter') },
      1: { url: 'https://itviec.com/it-jobs/flutter', title: 'ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') },
      2: (url) => ({ url, title: 'Detail', bodyHtml: itviecEnDetail }),
      3: (url) => ({ url, title: 'Detail', bodyHtml: itviecEnDetail }),
      4: (url) => ({ url, title: 'Detail', bodyHtml: itviecEnDetail }),
    },
  });
  const { summary, exitCode } = await discover({
    home,
    sources: ['itviec', 'topdev'],
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(summary.options.sources, ['topdev', 'itviec']);
  assert.equal(browser.instances.length, 2);
  assert.deepEqual(browser.instances[0].options, { session: browserSessions(home).topdev, profileDir: join(home, 'topdev-profile'), headed: true });
  assert.deepEqual(browser.instances[1].options, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile'), headed: true });
  assert.equal(browser.instances[0].calls.filter((c) => c.method === 'close').length, 2);
  assert.equal(browser.instances[1].calls.filter((c) => c.method === 'close').length, 2);
  assert.equal(summary.descriptions.itviecPages.opened, 3);
  assert.equal(summary.descriptions.itviecPages.saved, 3);
  const opens = browser.calls.filter((c) => c.method === 'open').map((c) => c.url);
  assert.ok(opens[0].startsWith('https://topdev.vn/'));
  assert.ok(opens[1].startsWith('https://itviec.com/it-jobs?'));
  assert.ok(opens[2].startsWith('https://itviec.com/it-jobs/'));
});

test('discover --source itviec --headed stops with exit 3 on mid-run sign-in wall and preserves earlier descriptions', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
  });
  const browser = makeFakeBrowser({
    pagesByOpenIndex: {
      0: { url: 'https://itviec.com/it-jobs/flutter', title: 'ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') },
      1: (url) => ({ url, title: 'Detail 1', bodyHtml: itviecEnDetail }),
      2: { url: 'https://itviec.com/users/sign_in', title: 'Sign in | ITviec', bodyHtml: '<form><input type="password"></form>' },
    },
  });
  const { summary, exitCode } = await discover({
    home,
    sources: ['itviec'],
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: browser.factory,
    sleep: async () => {},
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  assert.equal(summary.stop?.state, 'sign-in');
  assert.equal(summary.descriptions.itviecPages.opened, 2);
  assert.equal(summary.descriptions.itviecPages.saved, 1);
  assert.equal(summary.descriptions.itviecPages.deferred, 2);
  assert.equal(summary.descriptions.itviecPages.stop?.state, 'sign-in');
  assert.equal(browser.calls.filter((c) => c.method === 'open').length, 3);
});

test('itviecCandidates skips applied, potential, blocklisted, forgotten, and already-described jobs', () => {
  const makeCard = (slug, company = 'Example Tech') => ({
    profileId: 'mobile',
    card: { id: hashId(slug), source: 'itviec', url: `https://itviec.com/it-jobs/${slug}`, title: 'Engineer', company },
  });
  const slugs = ['new-one-1', 'applied-two-2', 'potential-three-3', 'described-four-4', 'forgotten-five-5', 'blocked-six-6'];
  const found = slugs.map((s, i) => makeCard(s, i === 5 ? 'Contoso Ltd' : 'Example Tech'));
  const doc = {
    jobs: {
      [`itviec:${hashId(slugs[0])}`]: { id: `itviec:${hashId(slugs[0])}`, source: 'itviec', sourceId: hashId(slugs[0]), url: found[0].card.url, title: 'Engineer', normalizedCompany: 'example tech', status: 'new', firstSeenAt: '2026-12-01T00:00:00Z' },
      [`itviec:${hashId(slugs[1])}`]: { id: `itviec:${hashId(slugs[1])}`, source: 'itviec', sourceId: hashId(slugs[1]), url: found[1].card.url, title: 'Engineer', normalizedCompany: 'example tech', status: 'new', firstSeenAt: '2026-12-01T00:00:00Z' },
      [`itviec:${hashId(slugs[2])}`]: { id: `itviec:${hashId(slugs[2])}`, source: 'itviec', sourceId: hashId(slugs[2]), url: found[2].card.url, title: 'Engineer', normalizedCompany: 'example tech', status: 'potential', firstSeenAt: '2026-12-01T00:00:00Z' },
      [`itviec:${hashId(slugs[3])}`]: { id: `itviec:${hashId(slugs[3])}`, source: 'itviec', sourceId: hashId(slugs[3]), url: found[3].card.url, title: 'Engineer', normalizedCompany: 'example tech', status: 'new', descriptionFile: 'descriptions/x.txt', firstSeenAt: '2026-12-01T00:00:00Z' },
      [`itviec:${hashId(slugs[4])}`]: { id: `itviec:${hashId(slugs[4])}`, source: 'itviec', sourceId: hashId(slugs[4]), url: found[4].card.url, title: 'Engineer', normalizedCompany: 'example tech', status: 'new', descriptionForgottenAt: '2026-12-01T00:00:00Z', firstSeenAt: '2026-12-01T00:00:00Z' },
      [`itviec:${hashId(slugs[5])}`]: { id: `itviec:${hashId(slugs[5])}`, source: 'itviec', sourceId: hashId(slugs[5]), url: found[5].card.url, title: 'Engineer', normalizedCompany: 'contoso ltd', status: 'new', firstSeenAt: '2026-12-01T00:00:00Z' },
    },
  };
  const candidates = itviecCandidates(doc, found, {
    appliedIds: [`itviec:${hashId(slugs[1])}`],
    blocklist: ['Contoso Ltd'],
  });
  assert.deepEqual(candidates.map((c) => c.id), [`itviec:${hashId(slugs[0])}`]);
});

function cardHtml(id, { title = 'Senior Flutter Engineer', company = 'Northwind Labs', location = 'Singapore (Remote)', postedAt = '2026-11-28' } = {}) {
  return `<li class="ember-view occludable-update scaffold-layout__list-item" data-occludable-job-id="${id}">
  <div class="job-card-container" data-job-id="${id}">
    <a class="job-card-container__link" href="/jobs/view/${id}/"><span aria-hidden="true"><strong>${title}</strong></span></a>
    <div class="artdeco-entity-lockup__subtitle"><span class="job-card-container__primary-description">${company}</span></div>
    <ul class="job-card-container__metadata-wrapper"><li class="job-card-container__metadata-item"><span dir="ltr">${location}</span></li></ul>
    ${postedAt ? `<time datetime="${postedAt}">${postedAt}</time>` : ''}
  </div>
</li>`;
}

test('discover reports dropped and changed f_AL and f_TPR filters and unknown filter values', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.easyApplyOnly = true;
  });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Remote: (openedUrl) => {
        const redirected = new URL(openedUrl);
        redirected.pathname = '/jobs/search-results/';
        redirected.searchParams.delete('f_AL');
        redirected.searchParams.set('f_TPR', 'r2592000');
        return { url: redirected.toString() };
      },
      Singapore: (openedUrl) => {
        const redirected = new URL(openedUrl);
        redirected.pathname = '/jobs/search-results/';
        redirected.searchParams.set('f_AL', 'false');
        redirected.searchParams.set('f_TPR', 'bogus');
        return { url: redirected.toString() };
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.equal(summary.outcome, 'completed');
  assert.equal(summary.totals.filtersDropped, 2);

  const [remote, singapore] = summary.profiles[0].searches;
  assert.deepEqual(remote.filtersDropped, ['postedWithin', 'easyApply']);
  assert.deepEqual(remote.filterChecks.postedWithin, { param: 'f_TPR', requested: 'week', observed: 'month', status: 'dropped' });
  assert.deepEqual(remote.filterChecks.easyApply, { param: 'f_AL', requested: true, observed: null, status: 'dropped' });

  assert.deepEqual(singapore.filtersDropped, ['easyApply']);
  assert.deepEqual(singapore.filterChecks.easyApply, { param: 'f_AL', requested: true, observed: false, status: 'dropped' });
  assert.deepEqual(singapore.filterChecks.postedWithin, { param: 'f_TPR', requested: 'week', observed: null, status: 'unknown' });

  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.status, 'ok');
  assert.match(linkedin.reason, /posting date: requested week, observed month; Easy Apply: requested true, observed none/);
  assert.match(linkedin.reason, /Easy Apply: requested true, observed false/);
  assert.match(linkedin.reason, /Could not verify the posting date filter on Singapore page 1 \(posting date: requested week, observed unknown\)\./);

  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.ok(markdown.includes('Remote page 1 dropped the posting date and Easy Apply filter (posting date: requested week, observed month; Easy Apply: requested true, observed none)'));
  assert.ok(markdown.includes('Singapore page 1 dropped the Easy Apply filter (Easy Apply: requested true, observed false)'));
  assert.ok(markdown.includes("may not match the profile's posting date or Easy Apply."));
  assert.ok(markdown.includes('Filters not verified by LinkedIn: Singapore page 1 (posting date: requested week, observed unknown).'));
});

test('discover leaves filterChecks null on stopped unread search pages and emits no false unknown-filter warning', async (t) => {
  const home = setupHome(t, { withLeader: false });
  const { factory } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: {
        url: 'https://www.linkedin.com/checkpoint/challenge',
        title: 'Security Verification | LinkedIn',
      },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 3);
  assert.equal(summary.outcome, 'stopped');
  const [remote, singapore] = summary.profiles[0].searches;
  assert.ok(remote.filterChecks);
  assert.equal(singapore.filterChecks, null);

  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(linkedin.reason.includes('Could not verify'), false);
  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.equal(markdown.includes('Filters not verified by LinkedIn'), false);
  assert.equal(markdown.includes('Singapore page 1'), false);
});

test('discover fallback continues past locations where no remaining card passes cardEligibleForFallback, saves all cards, and respects pages and detail limits', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 1 };
  });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [
      { name: 'Singapore', geoId: null },
      { name: 'Remote', geoId: null },
      { name: 'Australia', geoId: null },
    ];
    doc.profiles[0].search.locationMode = 'fallback';
    doc.profiles[0].search.workTypes = ['remote'];
    doc.profiles[0].search.firmLimits = { workType: true, country: true, seniority: true, postedWithin: true };
  });

  const sgUnfitCards = [
    cardHtml('4400000101', { title: 'Senior Flutter Engineer', company: 'Contoso Ltd', location: 'Singapore (Remote)', postedAt: '2026-11-29' }),
    cardHtml('4400000102', { title: 'Senior Flutter Engineer', company: 'Northwind Two', location: 'Singapore (On-site)', postedAt: '2026-11-29' }),
    cardHtml('4400000103', { title: 'Senior Flutter Engineer', company: 'Northwind Three', location: 'Toronto, Canada (Remote)', postedAt: '2026-11-29' }),
    cardHtml('4400000104', { title: 'Junior Flutter Engineer', company: 'Northwind Four', location: 'Singapore (Remote)', postedAt: '2026-11-29' }),
    cardHtml('4400000105', { title: 'Senior Flutter Engineer', company: 'Northwind Five', location: 'Singapore (Remote)', postedAt: '2026-10-01' }),
  ].join('\n');

  const remotePage0Cards = Array.from({ length: 25 }, (_, index) =>
    cardHtml(String(4400000200 + index), {
      title: 'Senior Flutter Engineer',
      company: 'Contoso Ltd',
      location: 'Remote (Remote)',
      postedAt: '2026-11-29',
    }),
  ).join('\n');
  const remotePage1Cards = [
    cardHtml('4400000301', { title: 'Senior Flutter Engineer', company: 'Bright Apps', location: 'Remote', postedAt: '2026-11-29' }),
    cardHtml('4400000302', { title: 'Senior Flutter Engineer', company: 'Oak Mobile', location: 'Remote (Remote)', postedAt: '2026-11-29' }),
  ].join('\n');

  const { factory, calls } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: { cardsHtml: sgUnfitCards },
      Remote: (openedUrl) => {
        const start = new URL(openedUrl).searchParams.get('start');
        return { cardsHtml: start === '25' ? remotePage1Cards : remotePage0Cards };
      },
    },
    jobPage: (id, openedUrl) => ({
      evaluateResult: JSON.stringify({ url: openedUrl, html: jobPageFixture.replaceAll('4200000001', id) }),
    }),
  });

  const { summary, exitCode } = await discover({
    home,
    pages: 2,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  const searchOpens = calls
    .filter((call) => call.method === 'open' && call.url.includes('/jobs/search/'))
    .map((call) => `${new URL(call.url).searchParams.get('location')}:${new URL(call.url).searchParams.get('start') ?? '0'}`);
  assert.deepEqual(searchOpens, ['Singapore:0', 'Remote:0', 'Remote:25']);

  assert.deepEqual(summary.profiles[0].skippedLocations, ['Australia']);
  const searches = summary.profiles[0].searches;
  assert.equal(searches[0].cards, 5);
  assert.equal(searches[0].eligibleCards, 0);
  assert.equal(searches[1].cards, 25);
  assert.equal(searches[1].eligibleCards, 0);
  assert.equal(searches[2].cards, 2);
  assert.equal(searches[2].eligibleCards, 2);

  const jobs = readDocument(home, 'jobs').jobs;
  for (const id of ['4400000102', '4400000103', '4400000104', '4400000105', '4400000301', '4400000302']) {
    assert.ok(jobs[`linkedin:${id}`], `expected linkedin:${id} saved in jobs.json`);
  }
  assert.equal(summary.descriptions.jobPages.opened, 1);
  assert.equal(summary.descriptions.jobPages.saved, 1);

  const markdown = readFileSync(join(home, summary.files.markdown), 'utf8');
  assert.ok(markdown.includes('Locations tried in order: Singapore (5 jobs, none fit), Remote (27 jobs).'));
  assert.ok(markdown.includes('Not searched because an earlier place had jobs: Australia.'));
});

test('discover fallback stops before opening next location when daily page budget allows only 1 page load', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.locations = [
      { name: 'Singapore', geoId: null },
      { name: 'Remote', geoId: null },
    ];
    doc.profiles[0].search.locationMode = 'fallback';
    doc.profiles[0].search.workTypes = ['remote'];
  });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { linkedin: { dailyPageLoads: { utcDate: '2026-12-03', count: LINKEDIN_DAILY_PAGE_LIMIT - 1 } } };
  });

  const sgOnsite = cardHtml('4400000401', {
    title: 'Senior Flutter Engineer',
    company: 'Northwind Six',
    location: 'Singapore (On-site)',
    postedAt: '2026-12-02',
  });
  const { factory, calls } = makeFakeBrowser({
    pagesByLocation: {
      Singapore: { cardsHtml: sgOnsite },
    },
  });

  const { summary, exitCode } = await discover({
    home,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: factory,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date('2026-12-03T08:00:00.000Z'),
  });

  assert.equal(exitCode, 0);
  const opens = calls.filter((call) => call.method === 'open');
  assert.equal(opens.length, 1);
  assert.equal(new URL(opens[0].url).searchParams.get('location'), 'Singapore');
  assert.equal(summary.totals.pages, 1);
  assert.ok(readDocument(home, 'jobs').jobs['linkedin:4400000401']);

  const linkedin = summary.sources.find((entry) => entry.source === 'linkedin');
  assert.equal(summary.sources.find((entry) => entry.source === 'linkedin').status, 'ok');
  assert.equal(linkedin.complete, false);
  assert.match(linkedin.reason, /Today's cautious limit of 30 LinkedIn page loads/);
  assert.equal(readDocument(home, 'pending').limits.linkedin.dailyPageLoads.count, LINKEDIN_DAILY_PAGE_LIMIT);
});

function makeIsolatedSiteBrowserFactory(home, { onOpen, onClose, onEvaluate } = {}) {
  const sessions = browserSessions(home);
  const expectedBySession = new Map([
    [sessions.linkedin, { site: 'linkedin', profileDir: join(home, 'browser-profile'), hosts: ['www.linkedin.com', 'linkedin.com'] }],
    [sessions.itviec, { site: 'itviec', profileDir: join(home, 'itviec-profile'), hosts: ['itviec.com', 'www.itviec.com'] }],
    [sessions.topdev, { site: 'topdev', profileDir: join(home, 'topdev-profile'), hosts: ['topdev.vn', 'www.topdev.vn'] }],
  ]);
  const instances = [];

  const factory = (options) => {
    const spec = expectedBySession.get(options?.session);
    assert.ok(spec, `unexpected browser session: ${options?.session}`);
    assert.equal(options.profileDir, spec.profileDir, `profileDir mismatch for ${spec.site}`);
    const calls = [];
    let current = { url: '', title: '', bodyHtml: '', cardsHtml: '', cookies: VALID_COOKIES, evaluateResult: '' };
    const instance = { site: spec.site, options, calls };
    instances.push(instance);
    calls.push({ method: 'create', options });

    return {
      close() {
        calls.push({ method: 'close' });
        if (typeof onClose === 'function') onClose(spec.site, instance);
      },
      open(url) {
        const host = new URL(url).hostname;
        assert.ok(spec.hosts.includes(host), `cross-routing ${host} onto ${spec.site} controller`);
        calls.push({ method: 'open', url });
        current = onOpen(spec.site, url, instance);
      },
      url() {
        calls.push({ method: 'url', value: current.url });
        return current.url;
      },
      title() {
        calls.push({ method: 'title', value: current.title });
        return current.title;
      },
      cookies() {
        assert.equal(spec.site, 'linkedin', `cookies() must not run on ${spec.site} controller`);
        calls.push({ method: 'cookies' });
        return current.cookies ?? VALID_COOKIES;
      },
      wait(ms) {
        calls.push({ method: 'wait', ms });
      },
      loadCards() {
        calls.push({ method: 'loadCards' });
        return current.cardsHtml ?? '';
      },
      bodyHtml() {
        calls.push({ method: 'bodyHtml' });
        return current.bodyHtml ?? '';
      },
      evaluate(script) {
        calls.push({ method: 'evaluate', script });
        if (typeof onEvaluate === 'function') return onEvaluate(spec.site, current, instance);
        return current.evaluateResult ?? '';
      },
    };
  };

  return { factory, instances, sessions };
}

test('discover isolates LinkedIn, TopDev, and ITviec controllers in mixed headed discovery without cross-routing', async (t) => {
  const home = setupHome(t, { withLeader: false });
  updateDocument(home, 'config', (config) => {
    addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp', now: FIXED_TIME });
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 1 };
  });

  const slug1 = 'senior-react-developer-example-tech-1234';
  const slug2 = 'backend-engineer-acme-software-2345';
  const slug3 = 'qa-automation-engineer-sample-labs-3456';
  const detailPages = {
    [`https://itviec.com/it-jobs/${slug1}`]: { url: `https://itviec.com/it-jobs/${slug1}`, title: 'Detail 1 | ITviec', bodyHtml: itviecEnDetail },
    [`https://itviec.com/it-jobs/${slug2}`]: { url: `https://itviec.com/it-jobs/${slug2}`, title: 'Detail 2 | ITviec', bodyHtml: itviecViDetail },
    [`https://itviec.com/it-jobs/${slug3}`]: { url: `https://itviec.com/it-jobs/${slug3}`, title: 'Detail 3 | ITviec', bodyHtml: itviecEnDetail },
  };
  const tracker = makeIsolatedSiteBrowserFactory(home, {
    onOpen(site, url) {
      if (site === 'linkedin') {
        const view = /\/jobs\/view\/(\d+)\//.exec(url);
        if (view) {
          return {
            url,
            title: 'Senior Flutter Engineer | Acme | LinkedIn',
            bodyHtml: '<div>detail</div>',
            cookies: VALID_COOKIES,
            evaluateResult: JSON.stringify({ url, html: jobPageFixture.replaceAll('4200000001', view[1]) }),
          };
        }
        return { url, title: 'Jobs | LinkedIn', bodyHtml: '<div>results</div>', cardsHtml: flutterCards(), cookies: VALID_COOKIES };
      }
      if (site === 'topdev') {
        return { url: 'https://topdev.vn/jobs/search?keyword=Flutter', title: 'TopDev', bodyHtml: topdevFixture.replace('keyword=React', 'keyword=Flutter') };
      }
      if (detailPages[url]) return detailPages[url];
      return { url: 'https://itviec.com/it-jobs/flutter', title: 'Flutter Jobs | ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') };
    },
  });

  const fetchImpl = async (url) => {
    if (String(url).endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n');
    return new Response(greenhouseFixture);
  };

  const { summary, exitCode } = await discover({
    home,
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: tracker.factory,
    fetchImpl,
    sleep: async () => {},
    random: () => 0.5,
    clock: () => new Date(FIXED_TIME),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(summary.options.sources, ['linkedin', 'greenhouse', 'topdev', 'itviec']);
  assert.equal(tracker.instances.length, 3);
  assert.deepEqual(tracker.instances.map((i) => i.site), ['linkedin', 'topdev', 'itviec']);
  assert.equal(summary.descriptions.jobPages.saved, 1);
  assert.equal(summary.descriptions.itviecPages.opened, 3);
  assert.equal(summary.descriptions.itviecPages.saved, 3);
  assert.equal(statSync(join(home, 'itviec-profile')).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'topdev-profile')).mode & 0o777, 0o700);

  const [liInst, tdInst, itvInst] = tracker.instances;
  assert.equal(liInst.calls.filter((c) => c.method === 'close').length, 2);
  assert.equal(liInst.calls.some((c) => c.method === 'cookies'), true);
  assert.equal(tdInst.calls.filter((c) => c.method === 'close').length, 2);
  assert.equal(itvInst.calls.filter((c) => c.method === 'close').length, 2);
  const itvOpens = itvInst.calls.map((c, idx) => ({ ...c, idx })).filter((c) => c.method === 'open');
  const itvCloses = itvInst.calls.map((c, idx) => ({ ...c, idx })).filter((c) => c.method === 'close').map((c) => c.idx);
  assert.equal(itvOpens.length, 4);
  assert.equal(itvCloses.some((idx) => idx > itvOpens[0].idx && idx < itvOpens[3].idx), false);
});

test('discover skips LinkedIn controller when gated or board-only and runs isolated ITviec and TopDev cleanly', async (t) => {
  const gatedHome = setupHome(t, { withLeader: false });
  updateDocument(gatedHome, 'config', (config) => {
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
  });
  updateDocument(gatedHome, 'pending', (doc) => {
    doc.limits = { linkedin: { rest: { until: '2026-12-01T10:20:30.000Z', streak: 1, reason: 'Rest active', sourceCommand: 'discover', setAt: FIXED_TIME } } };
  });

  const gatedTracker = makeIsolatedSiteBrowserFactory(gatedHome, {
    onOpen(site, url) {
      if (site === 'topdev') return { url: 'https://topdev.vn/jobs/search?keyword=Flutter', title: 'TopDev', bodyHtml: topdevFixture.replace('keyword=React', 'keyword=Flutter') };
      if (url.includes('senior-react-developer') || url.includes('backend-engineer') || url.includes('qa-automation')) {
        return { url, title: 'Detail | ITviec', bodyHtml: itviecEnDetail };
      }
      return { url: 'https://itviec.com/it-jobs/flutter', title: 'ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') };
    },
  });

  const gatedRes = await discover({
    home: gatedHome,
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: gatedTracker.factory,
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(gatedRes.exitCode, 0);
  assert.equal(gatedRes.summary.sources.find((s) => s.source === 'linkedin').status, 'skipped');
  assert.deepEqual(gatedTracker.instances.map((i) => i.site), ['topdev', 'itviec']);
  assert.equal(gatedRes.summary.descriptions.itviecPages.opened, 3);

  const boardOnlyHome = setupHome(t, { withLeader: false });
  updateDocument(boardOnlyHome, 'config', (config) => addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp', now: FIXED_TIME }));
  const boardOnlyRes = await discover({
    home: boardOnlyHome,
    sources: ['greenhouse'],
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { throw new Error('browserFactory must not run for board-only discovery'); },
    fetchImpl: async (url) => (String(url).endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /\n') : new Response(greenhouseFixture)),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(boardOnlyRes.exitCode, 0);
  assert.equal(existsSync(join(boardOnlyHome, 'itviec-profile')), false);
  assert.equal(existsSync(join(boardOnlyHome, 'topdev-profile')), false);

  const suppressedHome = setupHome(t, { withLeader: false });
  updateDocument(suppressedHome, 'config', (config) => addBoard(config, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp', now: FIXED_TIME }));
  updateDocument(suppressedHome, 'pending', (doc) => {
    doc.limits = { linkedin: { rest: { until: '2026-12-01T10:20:30.000Z', streak: 1, reason: 'Rest active', sourceCommand: 'discover', setAt: FIXED_TIME } } };
  });
  const suppressedRes = await discover({
    home: suppressedHome,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { throw new Error('browserFactory must not run when LinkedIn is gated and no VN source is on'); },
    fetchImpl: async (url) => (String(url).endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /\n') : new Response(greenhouseFixture)),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(suppressedRes.exitCode, 0);
  assert.equal(existsSync(join(suppressedHome, 'itviec-profile')), false);
  assert.equal(existsSync(join(suppressedHome, 'topdev-profile')), false);
});

test('discover cleans up retained ITviec browser when finishRun skips describe or LinkedIn cleanup throws', async (t) => {
  const skipHome = setupHome(t, { withLeader: false });
  updateDocument(skipHome, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
  });
  const skipTracker = makeIsolatedSiteBrowserFactory(skipHome, {
    onOpen: () => ({ url: 'https://itviec.com/it-jobs/flutter', title: 'ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') }),
  });
  mkdirSync(join(skipHome, `jobs.json.tmp-${process.pid}`));
  const skipRes = await discover({
    home: skipHome,
    sources: ['itviec'],
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: skipTracker.factory,
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(skipRes.exitCode, 1);
  assert.equal(skipTracker.instances.length, 1);
  assert.equal(skipTracker.instances[0].calls.filter((c) => c.method === 'close').length, 2);

  const errHome = setupHome(t, { withLeader: false });
  updateDocument(errHome, 'config', (config) => {
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.companyBlocklist = [];
    config.autoSubmit.dailyCap = 5;
    config.linkedinDetail = { perRun: 1 };
  });
  let liCloseCount = 0;
  const errTracker = makeIsolatedSiteBrowserFactory(errHome, {
    onOpen(site, url) {
      if (site === 'linkedin') {
        if (url.includes('/jobs/view/')) return { url, title: 'Job | LinkedIn', bodyHtml: '<div>detail</div>', cookies: VALID_COOKIES };
        return { url, title: 'Jobs | LinkedIn', bodyHtml: '<div>results</div>', cardsHtml: fixture, cookies: VALID_COOKIES };
      }
      return { url: 'https://itviec.com/it-jobs/flutter', title: 'ITviec', bodyHtml: itviecFixture.replace('>java</span>', '>Flutter</span>') };
    },
    onClose(site) {
      if (site === 'linkedin') {
        liCloseCount += 1;
        if (liCloseCount >= 2) throw new Error('simulated linkedin close failure');
      }
    },
    onEvaluate(site) {
      if (site === 'linkedin') throw new Error('simulated linkedin describe failure');
      return '';
    },
  });
  const errRes = await discover({
    home: errHome,
    headed: true,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: errTracker.factory,
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(errRes.exitCode, 0);
  const itvInst = errTracker.instances.find((i) => i.site === 'itviec');
  assert.ok(itvInst);
  assert.equal(itvInst.calls.filter((c) => c.method === 'close').length, 2);
});

test('discover rejects profile aliases before any browserFactory call in mixed discovery', async (t) => {
  const cleanHome = setupHome(t, { withLeader: false });
  updateDocument(cleanHome, 'config', (config) => {
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
  });
  const cleanTracker = makeIsolatedSiteBrowserFactory(cleanHome, {
    onOpen: (site) => (site === 'linkedin'
      ? { url: 'https://www.linkedin.com/jobs/search/', title: 'Jobs | LinkedIn', bodyHtml: emptyFixture, cardsHtml: '', cookies: VALID_COOKIES }
      : {
        url: site === 'topdev' ? 'https://topdev.vn/jobs/search?keyword=Flutter' : 'https://itviec.com/it-jobs/flutter',
        title: site,
        bodyHtml: site === 'topdev' ? topdevFixture.replace('keyword=React', 'keyword=Flutter') : itviecFixture.replace('>java</span>', '>Flutter</span>'),
      }),
  });
  const cleanRes = await discover({
    home: cleanHome,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: cleanTracker.factory,
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(cleanRes.exitCode, 0);
  assert.equal(cleanTracker.instances.length, 3);

  const directAliasHome = setupHome(t, { withLeader: false });
  updateDocument(directAliasHome, 'config', (config) => {
    config.browser.profileDir = 'sub/../itviec-profile';
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
  });
  let factoryCalls = 0;
  await assert.rejects(() => discover({
    home: directAliasHome,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { factoryCalls += 1; throw new Error('must not run'); },
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  }), UserError);
  assert.equal(factoryCalls, 0);
  assert.equal(existsSync(join(directAliasHome, 'itviec-profile')), false);
  assert.equal(existsSync(join(directAliasHome, 'topdev-profile')), false);

  const mixedSymHome = setupHome(t, { withLeader: false });
  updateDocument(mixedSymHome, 'config', (config) => {
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
  });
  symlinkSync(join(mixedSymHome, 'itviec-profile'), join(mixedSymHome, 'topdev-profile'));
  let mixedFactoryCalls = 0;
  await assert.rejects(() => discover({
    home: mixedSymHome,
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { mixedFactoryCalls += 1; throw new Error('must not run'); },
    fetchImpl: async () => new Response('User-agent: *\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  }), UserError);
  assert.equal(mixedFactoryCalls, 0);
  assert.equal(existsSync(join(mixedSymHome, 'itviec-profile')), false);
});

test('discover revalidates board profile after robots wait and avoids creating profiles for robots failures or skipped sources', async (t) => {
  const swapHome = setupHome(t, { withLeader: false });
  updateDocument(swapHome, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
  });
  let factoryCalls = 0;
  await assert.rejects(() => discover({
    home: swapHome,
    sources: ['itviec'],
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => {
      factoryCalls += 1;
      throw new Error('browserFactory must not run after symlink swap');
    },
    fetchImpl: async () => {
      rmSync(join(swapHome, 'itviec-profile'), { recursive: true, force: true });
      symlinkSync(join(swapHome, 'browser-profile'), join(swapHome, 'itviec-profile'));
      return new Response('User-agent: *\nAllow: /\n');
    },
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  }), UserError);
  assert.equal(factoryCalls, 0);

  const robotsFailHome = setupHome(t, { withLeader: false });
  updateDocument(robotsFailHome, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
    config.sources.topdev = { enabledAt: FIXED_TIME };
  });
  const robotsFailRes = await discover({
    home: robotsFailHome,
    sources: ['itviec', 'topdev'],
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { throw new Error('browserFactory must not run on robots failure'); },
    fetchImpl: async () => new Response('Server Error', { status: 500 }),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(robotsFailRes.exitCode, 1);
  assert.equal(existsSync(join(robotsFailHome, 'itviec-profile')), false);
  assert.equal(existsSync(join(robotsFailHome, 'topdev-profile')), false);

  const crawlSkipHome = setupHome(t, { withLeader: false });
  updateDocument(crawlSkipHome, 'config', (config) => {
    config.browser.signedInAt = null;
    config.sources.itviec = { enabledAt: FIXED_TIME };
  });
  const crawlSkipRes = await discover({
    home: crawlSkipHome,
    sources: ['itviec'],
    agentBrowserVersion: MIN_AGENT_BROWSER,
    browserFactory: () => { throw new Error('browserFactory must not run when crawl-delay skips source'); },
    fetchImpl: async () => new Response('User-agent: *\nCrawl-delay: 60\nAllow: /\n'),
    sleep: async () => {},
    clock: () => new Date(FIXED_TIME),
  });
  assert.equal(crawlSkipRes.exitCode, 0);
  assert.equal(crawlSkipRes.summary.sources[0].status, 'skipped');
  assert.equal(existsSync(join(crawlSkipHome, 'itviec-profile')), false);
});
