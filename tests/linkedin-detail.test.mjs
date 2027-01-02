import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DETAIL_BUDGET_MS,
  DETAIL_FAILURE_REASONS,
  DETAIL_MIN_DELAY_MS,
  DETAIL_READ_SCRIPT,
  DETAIL_SETTLE_MS,
  MAX_REQUESTED_DETAIL_JOBS,
  checkRequestedDetailJob,
  checkSingleDetailJob,
  classifyLinkedInDetailRun,
  clearRequestedDetailJobs,
  detailCandidates,
  externalApplyUrl,
  listRequestedDetailJobs,
  parseJobPage,
  pickDetailJobs,
  readLinkedInDetails,
  requestDetailJobs,
} from '../scripts/lib/linkedin-detail.mjs';
import { BrowserError, EXIT_CODES, discover, finishRun, newRunSummary, readSingleLinkedInDetail } from '../scripts/lib/discover.mjs';
import { ingestChromeDetails, ingestChromeRun, planChromeDetails, planChromeRun, readChecksum } from '../scripts/lib/chrome.mjs';
import { forgetDescription, showJob, writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { evaluateFirmLimits } from '../scripts/lib/firm-limits.mjs';
import { readJobTags } from '../scripts/lib/job-tags.mjs';
import { parsePriorities } from '../scripts/lib/priorities.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
  INITIAL_NETWORK_RETRY_DELAYS_MS,
  INITIAL_NETWORK_RETRY_MAX,
  LINKEDIN_DAILY_PAGE_LIMIT,
  LINKEDIN_DISCOVERY_GAP_MS,
  NETWORK_REST_BASE_MS,
  REFUSED_REST_BASE_MS,
  readLinkedInAccess,
} from '../scripts/lib/linkedin-guard.mjs';
import { LINKEDIN_DETAIL_DEFAULT, LINKEDIN_DETAIL_MAX, LINKEDIN_DETAIL_SPARE, linkedinDetailLimit, linkedinDetailToday, normalizeCompanyName, setLinkedinDetail, upsertProfile } from '../scripts/lib/settings.mjs';
import { DISCOVER_LOCK_DIR, UserError, acquireApplyLock, initHome, readDocument, releaseApplyLock, updateDocument } from '../scripts/lib/store.mjs';

const fixture = readFileSync(new URL('./fixtures/linkedin-job-page.html', import.meta.url), 'utf8');
const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const JOB_ID = '4200000001';
const EASY_BUTTON = '<button type="button" componentkey="00000000-0000-4000-8000-000000000003" aria-label="Easy Apply to this job"><span><svg aria-hidden="true"></svg><span>Easy Apply</span></span></button>';
const profiles = [
  { id: 'mobile', search: { keywords: ['Flutter'] } },
  { id: 'leader', search: { keywords: ['Engineering Manager'] } },
];

function withApply(control) {
  assert.ok(fixture.includes(EASY_BUTTON));
  return fixture.replace(EASY_BUTTON, control);
}

function fragment() {
  const top = fixture.slice(fixture.indexOf('<section'), fixture.indexOf('</section>') + '</section>'.length);
  const boxStart = fixture.indexOf('<span tabindex="-1" data-testid="expandable-text-box">');
  const box = fixture.slice(boxStart, fixture.indexOf('</button></span>', boxStart) + '</button></span>'.length);
  return [top, '<h2>About the job</h2>', box].join('\n');
}

function applyOf(page) {
  return { easyApply: page.easyApply, applyUrl: page.applyUrl };
}

function candidate(id, fields = {}) {
  return { id: `linkedin:${id}`, sourceId: id, title: 'Flutter Engineer', normalizedCompany: 'acme', postedAt: null, firstSeenAt: '2026-12-01T00:00:00.000Z', descriptionFailedAt: null, profileIds: ['mobile'], ...fields };
}

function jobUrl(id) {
  return `https://www.linkedin.com/jobs/view/${id}/`;
}

function fakeBrowser(pages) {
  const calls = [];
  let current = null;
  const browser = {
    calls,
    checks: 0,
    current: () => current,
    open(url) {
      calls.push(['open', url]);
      current = pages[url] ?? { html: '' };
      browser.checks = 0;
      if (current.throwOnOpen) throw current.throwOnOpen;
    },
    wait(ms) {
      calls.push(['wait', ms]);
    },
    evaluate(script) {
      calls.push(['evaluate']);
      assert.equal(script, DETAIL_READ_SCRIPT);
      return current.raw ?? JSON.stringify({ url: current.finalUrl ?? 'about:blank', html: current.html });
    },
    close() {
      calls.push(['close']);
    },
  };
  return browser;
}

function guard(browser) {
  browser.checks += 1;
  const page = browser.current();
  const url = page.finalUrl ?? browser.calls.filter(([method]) => method === 'open').at(-1)[1];
  if (page.stop && page.stop.at === browser.checks) return { state: page.stop.state, reason: 'LinkedIn is showing a security checkpoint, verification code or 2FA step.', url };
  return { state: 'ok', reason: 'Signed in to LinkedIn in the dedicated profile.', url };
}

function jobPage(id) {
  return { html: fixture.replaceAll(JOB_ID, id) };
}

test('parseJobPage reads the description, Easy Apply and the job id from the saved job page and from the read script shape', () => {
  for (const html of [fixture, fragment()]) {
    const page = parseJobPage(html, JOB_ID);
    assert.equal(page.jobShown, true);
    assert.equal(page.easyApply, true);
    assert.equal(page.applyUrl, null);
    assert.equal(page.workType, 'remote');
    assert.equal(page.workTypeConflict, false);
    assert.ok(page.description.startsWith('Senior Flutter Engineer\n'), page.description);
    assert.ok(page.description.includes('\n- Build features in Flutter and Dart.\n'), page.description);
    assert.ok(page.description.includes('iOS and Android & work with designers'), page.description);
    assert.ok(page.description.endsWith('Nice to have: Kotlin, Swift and CI/CD for mobile.'), page.description);
    for (const unwanted of ['more', '…', 'About the company', 'retail banks', 'Save the job', 'Over 100 applicants']) assert.equal(page.description.includes(unwanted), false, unwanted);
  }
  assert.equal(parseJobPage(fixture, '4200000999').jobShown, false);
});

test('parseJobPage finds nothing on a page without a description box', () => {
  assert.deepEqual(parseJobPage('<section aria-label="Primary content"><p>Title</p></section>', JOB_ID), { jobShown: null, description: null, easyApply: null, applyUrl: null, workType: null, workTypeConflict: false });
  assert.deepEqual(parseJobPage('', JOB_ID), { jobShown: null, description: null, easyApply: null, applyUrl: null, workType: null, workTypeConflict: false });
});

test('parseJobPage reads an external Apply link without a click (synthetic layout, not seen live)', () => {
  const redirect = withApply('<a href="https://www.linkedin.com/redir/redirect/?url=https%3A%2F%2Fjob-boards.greenhouse.io%2Facme%2Fjobs%2F123%3Fgh_src%3Dli&amp;urlhash=AbCd" aria-label="Apply on company website"><span>Apply</span></a>');
  assert.deepEqual(applyOf(parseJobPage(redirect, JOB_ID)), { easyApply: false, applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/123?gh_src=li' });
  const direct = withApply('<a href="https://jobs.lever.co/acme/0a1b2c3d-0000-4000-8000-000000000001?a=1&amp;b=2" aria-label="Apply to Senior Flutter Engineer on company website">Apply</a>');
  assert.deepEqual(applyOf(parseJobPage(direct, JOB_ID)), { easyApply: false, applyUrl: 'https://jobs.lever.co/acme/0a1b2c3d-0000-4000-8000-000000000001?a=1&b=2' });
  const relative = withApply('<a href="/redir/redirect?trk=x&amp;url=https%3A%2F%2Fjobs.ashbyhq.com%2Facme%2Fabc" aria-label="Apply">Apply</a>');
  assert.deepEqual(applyOf(parseJobPage(relative, JOB_ID)), { easyApply: false, applyUrl: 'https://jobs.ashbyhq.com/acme/abc' });
  const button = withApply('<button type="button" aria-label="Apply on company website">Apply</button>');
  assert.deepEqual(applyOf(parseJobPage(button, JOB_ID)), { easyApply: false, applyUrl: null });
});

test('parseJobPage ignores apply links inside the job description', () => {
  const html = fixture.replace('<p>Nice to have:', '<p><a href="https://evil.example/apply" aria-label="Apply now">Apply now</a></p><p>Nice to have:');
  assert.deepEqual(applyOf(parseJobPage(html, JOB_ID)), { easyApply: true, applyUrl: null });
});

test('parseJobPage extracts exact top-card work-type badges only from scoped primary content on verified job', () => {
  assert.equal(parseJobPage(fixture.replace('<span>Remote</span>', '<span>Hybrid</span>'), JOB_ID).workType, 'hybrid');
  assert.equal(parseJobPage(fixture.replace('<span>Remote</span>', '<span>On-site</span>'), JOB_ID).workType, 'onsite');
  assert.equal(parseJobPage(fixture.replace('<span>Remote</span>', '<span>Onsite</span>'), JOB_ID).workType, 'onsite');

  const noBadge = fixture.replace('<span>Remote</span>', '<span>Full-time</span>');
  assert.equal(parseJobPage(noBadge, JOB_ID).workType, null);
  assert.equal(parseJobPage(noBadge, JOB_ID).workTypeConflict, false);

  const contradicted = fixture.replace('<span>Full-time</span>', '<span>On-site</span>');
  assert.equal(parseJobPage(contradicted, JOB_ID).workType, null);
  assert.equal(parseJobPage(contradicted, JOB_ID).workTypeConflict, true);

  const noisy = noBadge
    .replace('Northwind Mobile', 'Remote')
    .replace('<p>Senior Flutter Engineer</p>', '<p>Remote</p>')
    .replace('<span>Canada</span>', '<span>Remote</span>')
    .replace('Nice to have:', 'On-site Hybrid Remote. Nice to have:')
    .replace('</main>', '<section aria-label="Recommendations"><a><span>Hybrid</span></a></section></main>');
  assert.equal(parseJobPage(noisy, JOB_ID).workType, null);
  assert.equal(parseJobPage(noisy, JOB_ID).workTypeConflict, false);

  for (const decoy of [
    '<h1><span>Remote</span></h1>',
    '<div role="heading"><span>Remote</span></div>',
    '<div><span>Remote</span></div>',
    '<div role="heading"><a href="https://www.linkedin.com/"><span>Remote</span></a></div>',
  ]) {
    const withDecoy = noBadge.replace(
      '<section class="bjx01a bjx02b" aria-label="Primary content">',
      `<section class="bjx01a bjx02b" aria-label="Primary content">${decoy}`,
    );
    const parsedDecoy = parseJobPage(withDecoy, JOB_ID);
    assert.equal(parsedDecoy.workType, null, decoy);
    assert.equal(parsedDecoy.workTypeConflict, false, decoy);
  }

  assert.equal(parseJobPage(fixture, '4200000999').jobShown, false);
  assert.equal(parseJobPage(fixture, '4200000999').workType, null);
  assert.equal(parseJobPage(fixture, '4200000999').workTypeConflict, false);
});

test('externalApplyUrl keeps only https links off LinkedIn of at most 2000 characters', () => {
  assert.equal(externalApplyUrl('http://jobs.lever.co/acme/1'), null);
  assert.equal(externalApplyUrl('https://www.linkedin.com/jobs/view/4200000001/'), null);
  assert.equal(externalApplyUrl('https://www.linkedin.com/redir/redirect/?url=https%3A%2F%2Fwww.linkedin.com%2Ffeed%2F'), null);
  assert.equal(externalApplyUrl('https://user:pw@jobs.lever.co/acme/1'), null);
  assert.equal(externalApplyUrl('javascript:alert(1)'), null);
  assert.equal(externalApplyUrl(''), null);
  assert.equal(externalApplyUrl(`https://example.com/${'a'.repeat(2000)}`), null);
  assert.equal(externalApplyUrl('https://example.com/careers/1'), 'https://example.com/careers/1');
  assert.equal(externalApplyUrl('https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fjobs.lever.co%2Facme%2F1&urlhash=abc'), 'https://jobs.lever.co/acme/1');
  assert.equal(externalApplyUrl('https://www.linkedin.com/jobs/view/externalApply/4200000001?url=https%3A%2F%2Fboards.greenhouse.io%2Facme%2Fjobs%2F7'), 'https://boards.greenhouse.io/acme/jobs/7');
  assert.equal(externalApplyUrl('https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fwww.linkedin.com%2Ffeed%2F'), null);
  assert.equal(externalApplyUrl('https://www.linkedin.com/jobs/view/externalApply/abc?url=https%3A%2F%2Fexample.com%2F'), null);
});

test('pickDetailJobs keeps titled, unblocked jobs of the run profiles, fresh and newest first, and caps them', () => {
  const candidates = [
    candidate('4200000001', { postedAt: '2026-12-01' }),
    candidate('4200000002', { postedAt: '2026-12-05' }),
    candidate('4200000003'),
    candidate('4200000004', { descriptionFailedAt: '2026-12-02T00:00:00.000Z', postedAt: '2026-12-09' }),
    candidate('4200000005', { title: 'Backend Engineer' }),
    candidate('4200000006', { normalizedCompany: normalizeCompanyName('Contoso Ltd') }),
    candidate('4200000007', { title: 'Engineering Manager, Flutter', profileIds: ['leader'] }),
    candidate('4200000008', { profileIds: ['other'] }),
    candidate('42'),
  ];
  const picked = pickDetailJobs(candidates, { profiles, blocklist: ['Contoso Ltd'], limit: 4 });
  assert.deepEqual(picked.jobs.map((job) => job.sourceId), ['4200000002', '4200000001', '4200000003', '4200000007']);
  assert.equal(picked.deferred, 1);
  assert.deepEqual(pickDetailJobs(candidates, { profiles, blocklist: ['Contoso Ltd'], limit: 10 }).jobs.at(-1).sourceId, '4200000004');
  assert.deepEqual(pickDetailJobs(candidates, { profiles, blocklist: [], limit: 0 }), { jobs: [], deferred: 6 });
  assert.deepEqual(pickDetailJobs(candidates, { profiles, blocklist: [], limit: -1 }), { jobs: [], deferred: 0 });
});

test('pickDetailJobs skips a job whose known work type no matching profile accepts', () => {
  const remoteOnly = [
    { id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['remote'] } },
    { id: 'leader', search: { keywords: ['Engineering Manager'], workTypes: [] } },
  ];
  const candidates = [
    candidate('4200000001', { workType: 'hybrid' }),
    candidate('4200000002', { workType: 'remote' }),
    candidate('4200000003', { workType: null }),
    candidate('4200000004'),
    candidate('4200000005', { title: 'Engineering Manager, Flutter', workType: 'onsite', profileIds: ['mobile', 'leader'] }),
    candidate('4200000006', { workType: 'onsite', profileIds: ['mobile', 'leader'] }),
  ];
  const picked = pickDetailJobs(candidates, { profiles: remoteOnly, limit: 10 });
  assert.deepEqual(picked.jobs.map((job) => job.sourceId).sort(), ['4200000002', '4200000003', '4200000004', '4200000005']);
  assert.equal(picked.deferred, 0);
  const anyType = pickDetailJobs(candidates, { profiles: [{ id: 'mobile', search: { keywords: ['Flutter'] } }], limit: 10 });
  assert.ok(anyType.jobs.some((job) => job.sourceId === '4200000001'));
});

test('pickDetailJobs and classifyLinkedInDetailRun respect firmLimits.workType: false vs true vs omitted', () => {
  const candidates = [
    candidate('4200000011', { workType: 'onsite' }),
    candidate('4200000012', { workType: 'hybrid' }),
    candidate('4200000013', { workType: 'remote' }),
    candidate('4200000014', { workType: null }),
  ];
  const liveJobs = Object.fromEntries(
    candidates.map((item) => [item.id, { ...item, source: 'linkedin', status: 'new', lastSeenAt: '2026-12-01T00:00:00.000Z' }]),
  );
  const distinct = candidates.map((item) => ({ ...item, mergeOutcome: 'new', repostOf: null }));

  const softProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['remote'], firmLimits: { workType: false } } }];
  const pickedSoft = pickDetailJobs(candidates, { profiles: softProfile, limit: 10 });
  assert.deepEqual(pickedSoft.jobs.map((j) => j.sourceId).sort(), ['4200000011', '4200000012', '4200000013', '4200000014']);
  const classifiedSoft = classifyLinkedInDetailRun({ sightings: 4, distinct, liveJobs, profiles: softProfile, limit: 10, perRun: 10 });
  assert.equal(classifiedSoft.counts.excludedByReason.workType, 0);
  assert.equal(classifiedSoft.counts.eligible, 4);

  for (const firmLimits of [{ workType: true }, undefined]) {
    const strictProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['remote'], ...(firmLimits ? { firmLimits } : {}) } }];
    const pickedStrict = pickDetailJobs(candidates, { profiles: strictProfile, limit: 10 });
    assert.deepEqual(pickedStrict.jobs.map((j) => j.sourceId).sort(), ['4200000013', '4200000014']);
    const classifiedStrict = classifyLinkedInDetailRun({ sightings: 4, distinct, liveJobs, profiles: strictProfile, limit: 10, perRun: 10 });
    assert.equal(classifiedStrict.counts.excludedByReason.workType, 2);
    assert.equal(classifiedStrict.counts.eligible, 2);
  }
});

test('detailCandidates carries the job work type, null when unknown', () => {
  const base = { source: 'linkedin', status: 'new', title: 'Flutter Engineer', profileIds: ['mobile'] };
  const [hybrid, unknown] = detailCandidates([
    { ...base, id: 'linkedin:4200000001', sourceId: '4200000001', workType: 'hybrid' },
    { ...base, id: 'linkedin:4200000002', sourceId: '4200000002' },
  ]);
  assert.equal(hybrid.workType, 'hybrid');
  assert.equal(unknown.workType, null);
});

test('readLinkedInDetails reads each picked job page with a pause, three guards and one close', async () => {
  const browser = fakeBrowser({
    [jobUrl('4200000001')]: jobPage('4200000001'),
    [jobUrl('4200000002')]: { ...jobPage('4200000002'), finalUrl: 'https://www.linkedin.com/jobs/view/senior-flutter-engineer-at-acme-4200000002/' },
  });
  const sleeps = [];
  const result = await readLinkedInDetails({ browser, guard, candidates: [candidate('4200000001', { postedAt: '2026-12-02' }), candidate('4200000002', { postedAt: '2026-12-01' })], profiles, limit: 10, sleep: async (ms) => sleeps.push(ms), random: () => 0.5, now: () => 0 });
  assert.equal(result.descriptionSource, 'detail-page');
  assert.equal(result.opened, 2);
  assert.deepEqual([...result.texts.keys()], ['linkedin:4200000001', 'linkedin:4200000002']);
  assert.ok(result.texts.get('linkedin:4200000002').startsWith('Senior Flutter Engineer\n'));
  assert.deepEqual(result.details.get('linkedin:4200000001'), { easyApply: true, applyUrl: null, workType: 'remote', workTypeConflict: false });
  assert.deepEqual(result.failed, []);
  assert.equal(result.deferred, 0);
  assert.equal(result.reason, null);
  assert.equal(result.stop, null);
  assert.deepEqual(sleeps, [DETAIL_MIN_DELAY_MS + 3500, DETAIL_MIN_DELAY_MS + 3500]);
  assert.deepEqual(browser.calls.filter(([method]) => method === 'wait'), [['wait', DETAIL_SETTLE_MS], ['wait', DETAIL_SETTLE_MS]]);
  assert.deepEqual(browser.calls.filter(([method]) => method === 'open').map(([, url]) => url), [jobUrl('4200000001'), jobUrl('4200000002')]);
  assert.deepEqual(browser.calls.at(-1), ['close']);
  assert.equal(browser.calls.filter(([method]) => method === 'close').length, 1);
});

test('readLinkedInDetails stops every further page at a guard stop after open, after the settle wait or after the read', async () => {
  for (const at of [1, 2, 3]) {
    const browser = fakeBrowser({ [jobUrl('4200000001')]: { ...jobPage('4200000001'), stop: { at, state: 'checkpoint' } }, [jobUrl('4200000002')]: jobPage('4200000002') });
    const result = await readLinkedInDetails({ browser, guard, candidates: [candidate('4200000001', { postedAt: '2026-12-02' }), candidate('4200000002', { postedAt: '2026-12-01' })], profiles, limit: 10, sleep: async () => {}, random: () => 0, now: () => 0 });
    assert.deepEqual(result.stop, { state: 'checkpoint', reason: 'LinkedIn is showing a security checkpoint, verification code or 2FA step.', url: jobUrl('4200000001') });
    assert.equal(result.opened, 1);
    assert.equal(result.deferred, 2);
    assert.equal(result.texts.size, 0);
    assert.deepEqual(result.failed, []);
    assert.equal(browser.calls.some(([method]) => method === 'evaluate'), at === 3);
    assert.deepEqual(browser.calls.at(-1), ['close']);
  }
});

test('readLinkedInDetails marks a wrong page or a page without a description as failed and stops after two in a row', async () => {
  const browser = fakeBrowser({
    [jobUrl('4200000001')]: { ...jobPage('4200000001'), finalUrl: jobUrl('4200000999') },
    [jobUrl('4200000002')]: { html: '<div>nothing here</div>' },
    [jobUrl('4200000003')]: jobPage('4200000003'),
  });
  const result = await readLinkedInDetails({ browser, guard, candidates: ['4200000001', '4200000002', '4200000003'].map((id) => candidate(id)), profiles, limit: 10, sleep: async () => {}, random: () => 0, now: () => 0 });
  assert.deepEqual(result.failed, ['linkedin:4200000001', 'linkedin:4200000002']);
  assert.deepEqual(result.failures.map((entry) => entry.reason), ['wrong-page', 'no-description']);
  assert.equal(result.opened, 2);
  assert.equal(result.deferred, 1);
  assert.match(result.reason, /2 LinkedIn job pages in a row/);
  assert.equal(result.stop, null);
});

test('readLinkedInDetails hands each page to onPage before the next page opens, with a fixed reason for each failure', async () => {
  const ids = ['4200000001', '4200000002', '4200000003', '4200000004', '4200000005', '4200000006', '4200000007'];
  const browser = fakeBrowser({
    [jobUrl(ids[0])]: jobPage(ids[0]),
    [jobUrl(ids[1])]: { ...jobPage(ids[1]), finalUrl: jobUrl('4200000999') },
    [jobUrl(ids[2])]: jobPage(ids[2]),
    [jobUrl(ids[3])]: { html: fixture.replaceAll(JOB_ID, '4200000999') },
    [jobUrl(ids[4])]: jobPage(ids[4]),
    [jobUrl(ids[5])]: { html: '<div>nothing here</div>' },
    [jobUrl(ids[6])]: { raw: 'not json' },
  });
  const seen = [];
  const onPage = async ({ job, url, text, detail, failure }) => {
    seen.push({ id: job.id, url, text: text === null ? null : 'text', detail, failure, opened: browser.calls.filter(([method]) => method === 'open').length });
  };
  const result = await readLinkedInDetails({ browser, guard, candidates: ids.map((id) => candidate(id)), profiles, limit: 10, onPage, sleep: async () => {}, random: () => 0, now: () => 0 });
  assert.deepEqual(DETAIL_FAILURE_REASONS, ['no-read', 'wrong-page', 'wrong-job', 'no-description']);
  assert.deepEqual(seen.map((page) => page.opened), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(seen.map((page) => page.failure), [null, 'wrong-page', null, 'wrong-job', null, 'no-description', 'no-read']);
  assert.deepEqual(seen[0].detail, { easyApply: true, applyUrl: null, workType: 'remote', workTypeConflict: false });
  assert.equal(seen[0].text, 'text');
  assert.equal(seen[1].text, null);
  assert.equal(seen[1].detail, null);
  assert.deepEqual(result.failures, [
    { jobId: `linkedin:${ids[1]}`, url: jobUrl(ids[1]), reason: 'wrong-page' },
    { jobId: `linkedin:${ids[3]}`, url: jobUrl(ids[3]), reason: 'wrong-job' },
    { jobId: `linkedin:${ids[5]}`, url: jobUrl(ids[5]), reason: 'no-description' },
    { jobId: `linkedin:${ids[6]}`, url: jobUrl(ids[6]), reason: 'no-read' },
  ]);
  assert.match(result.reason, /2 LinkedIn job pages in a row/);
});

test('readLinkedInDetails stops when onPage fails and leaves that page for a later run', async () => {
  const ids = ['4200000001', '4200000002', '4200000003'];
  const browser = fakeBrowser(Object.fromEntries(ids.map((id) => [jobUrl(id), jobPage(id)])));
  const onPage = async ({ job }) => {
    if (job.id === `linkedin:${ids[1]}`) throw new Error('disk full');
  };
  const result = await readLinkedInDetails({ browser, guard, candidates: ids.map((id) => candidate(id)), profiles, limit: 10, onPage, sleep: async () => {}, random: () => 0, now: () => 0 });
  assert.deepEqual([...result.texts.keys()], [`linkedin:${ids[0]}`]);
  assert.deepEqual(result.failed, []);
  assert.equal(result.opened, 2);
  assert.equal(result.deferred, 2);
  assert.equal(result.reason, `jobs.json was not updated with LinkedIn job page ${jobUrl(ids[1])}: disk full; the rest are read in a later run.`);
  assert.deepEqual(browser.calls.at(-1), ['close']);
});

test('readLinkedInDetails keeps what it read when the browser fails, and rethrows other errors', async () => {
  class FakeBrowserError extends Error {}
  const pages = { [jobUrl('4200000001')]: jobPage('4200000001'), [jobUrl('4200000002')]: { throwOnOpen: new FakeBrowserError('agent-browser open failed: timed out after 60000 ms') } };
  const candidates = [candidate('4200000001', { postedAt: '2026-12-02' }), candidate('4200000002', { postedAt: '2026-12-01' })];
  const browser = fakeBrowser(pages);
  const result = await readLinkedInDetails({ browser, guard, isBrowserError: (err) => err instanceof FakeBrowserError, candidates, profiles, limit: 10, sleep: async () => {}, random: () => 0, now: () => 0 });
  assert.deepEqual([...result.texts.keys()], ['linkedin:4200000001']);
  assert.equal(result.opened, 2);
  assert.equal(result.deferred, 1);
  assert.match(result.reason, /timed out after 60000 ms/);
  assert.deepEqual(browser.calls.at(-1), ['close']);
  await assert.rejects(readLinkedInDetails({ browser: fakeBrowser(pages), guard, candidates, profiles, limit: 10, sleep: async () => {}, random: () => 0, now: () => 0 }), FakeBrowserError);
});

test('readLinkedInDetails opens nothing when turned off and stops at its time budget', async () => {
  const off = fakeBrowser({});
  const none = await readLinkedInDetails({ browser: off, guard, candidates: [candidate('4200000001')], profiles, limit: 0, sleep: async () => {}, random: () => 0, now: () => 0 });
  assert.equal(none.opened, 0);
  assert.equal(none.deferred, 1);
  assert.deepEqual(off.calls, []);
  const ids = ['4200000001', '4200000002', '4200000003'];
  const browser = fakeBrowser(Object.fromEntries(ids.map((id) => [jobUrl(id), jobPage(id)])));
  const sleeps = [];
  const result = await readLinkedInDetails({ browser, guard, candidates: ids.map((id) => candidate(id)), profiles, limit: 10, sleep: async (ms) => sleeps.push(ms), random: () => 0, now: () => (sleeps.length >= 2 ? DETAIL_BUDGET_MS : 0) });
  assert.equal(result.opened, 2);
  assert.equal(result.texts.size, 2);
  assert.equal(result.deferred, 1);
  assert.match(result.reason, /used up/);
});

test('detail set accepts 0 to 10, defaults to 10 and clamps a hand-edited number', () => {
  const config = {};
  assert.equal(LINKEDIN_DETAIL_MAX, 10);
  assert.equal(linkedinDetailLimit(config), LINKEDIN_DETAIL_DEFAULT);
  assert.deepEqual(setLinkedinDetail(config, '2'), { linkedinDetail: { perRun: 2, max: LINKEDIN_DETAIL_MAX } });
  assert.equal(linkedinDetailLimit(config), 2);
  setLinkedinDetail(config, 0);
  assert.equal(linkedinDetailLimit(config), 0);
  for (const bad of ['11', '26', '-1', '2.5', 'ten', '']) assert.throws(() => setLinkedinDetail(config, bad), UserError);
  assert.equal(linkedinDetailLimit({ linkedinDetail: { perRun: 99 } }), LINKEDIN_DETAIL_MAX);
  assert.equal(linkedinDetailLimit({ linkedinDetail: { perRun: -3 } }), 0);
  assert.equal(linkedinDetailLimit({ linkedinDetail: { perRun: '5' } }), LINKEDIN_DETAIL_DEFAULT);
});

test('linkedinDetailToday matches job pages to today\'s remaining applies plus 3', () => {
  const now = '2026-12-12T03:00:00.000Z';
  const timeZone = 'UTC';
  assert.equal(LINKEDIN_DETAIL_SPARE, 3);
  const cfg = (dailyCap, perRun = 10) => ({ autoSubmit: { dailyCap }, linkedinDetail: { perRun } });
  const sent = (jobId, localDate, submittedAt = `${localDate}T01:00:00.000Z`, source = jobId.split(':')[0]) => ({ jobId, source, mode: 'assisted', submittedAt, localDate });

  const capZero = linkedinDetailToday({ config: cfg(0, 10), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(capZero.limit, 0);
  assert.equal(capZero.spare, 3);
  assert.match(capZero.reason, /daily cap is 0/);

  const nonLinkedinIgnored = linkedinDetailToday({
    config: cfg(2, 10),
    applications: { applications: [sent('greenhouse:1', '2026-12-12'), sent('itviec:2', '2026-12-12')] },
    pending: null,
    now,
    timeZone,
  });
  assert.equal(nonLinkedinIgnored.limit, 5);
  assert.equal(nonLinkedinIgnored.reason, null);

  const usedUp = linkedinDetailToday({ config: cfg(2, 10), applications: { applications: [sent('linkedin:1', '2026-12-12'), sent('linkedin:2', '2026-12-12')] }, pending: null, now, timeZone });
  assert.equal(usedUp.limit, 0);
  assert.match(usedUp.reason, /used up/);

  const oneSent = linkedinDetailToday({ config: cfg(2, 10), applications: { applications: [sent('linkedin:1', '2026-12-12')] }, pending: null, now, timeZone });
  assert.equal(oneSent.limit, 4);
  assert.equal(oneSent.reason, null);

  const freshTen = linkedinDetailToday({ config: cfg(10, 10), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(freshTen.limit, 7);
  assert.equal(freshTen.reason, null);

  const lowerPerRun = linkedinDetailToday({ config: cfg(10, 2), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(lowerPerRun.limit, 2);
  assert.equal(lowerPerRun.reason, null);

  const detailOff = linkedinDetailToday({ config: cfg(0, 0), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(detailOff.limit, 0);
  assert.equal(detailOff.reason, null);

  const yesterday = linkedinDetailToday({ config: cfg(1, 10), applications: { applications: [sent('linkedin:1', '2026-12-11')] }, pending: null, now, timeZone });
  assert.equal(yesterday.limit, 4);

  const pendingCounts = linkedinDetailToday({ config: cfg(1, 10), applications: { applications: [] }, pending: { pending: [sent('linkedin:1', '2026-12-12')] }, now, timeZone });
  assert.equal(pendingCounts.limit, 0);
  assert.match(pendingCounts.reason, /used up/);
});

test('the detail set command saves the number and status prints it', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-detail-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  initHome(home);
  const env = { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: join(home, 'no-agent-browser') };
  const set = spawnSync(process.execPath, [cliPath, 'detail', 'set', '2'], { env, encoding: 'utf8' });
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(JSON.parse(set.stdout), { linkedinDetail: { perRun: 2, max: LINKEDIN_DETAIL_MAX } });
  assert.deepEqual(readDocument(home, 'config').linkedinDetail, { perRun: 2 });
  const status = spawnSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).linkedinDetail, { perRun: 2, max: LINKEDIN_DETAIL_MAX, spare: 3, today: 0 });
  const bad = spawnSync(process.execPath, [cliPath, 'detail', 'set', '30'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

test('finishRun threads run timestamp to detail saver for same-run conflict vs later detail resolution', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-detail-wt-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  initHome(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: [] },
    });
  });

  const baseCard = { id: JOB_ID, source: 'linkedin', url: jobUrl(JOB_ID), title: 'Senior Flutter Engineer', company: 'Northwind Mobile', location: 'Canada', postedAt: null, easyApply: null };
  const runFinish = async (startedAt, cardWorkType, badgeText, stepMs = 15000) => {
    let ticks = 0;
    const clock = () => new Date(Date.parse(startedAt) + (ticks++ * stepMs));
    const summary = newRunSummary({ startedAt, pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
    summary.sources.push({ source: 'linkedin', label: 'LinkedIn', status: 'ok', complete: true, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 });
    const detailSource = {
      source: 'linkedin',
      describe: async (candidates, { onPage }) => {
        const parsed = parseJobPage(fixture.replace('<span>Remote</span>', `<span>${badgeText}</span>`), JOB_ID);
        await onPage({
          job: candidates[0],
          url: jobUrl(JOB_ID),
          text: parsed.description,
          detail: { easyApply: parsed.easyApply, applyUrl: parsed.applyUrl, workType: parsed.workType, workTypeConflict: parsed.workTypeConflict },
          failure: null,
        });
        return { descriptionSource: 'detail-page', limit: 10, texts: new Map(), details: new Map(), failed: [], deferred: 0, opened: 1, reason: null, stop: null };
      },
    };
    await finishRun({ home, summary, found: [{ profileId: 'mobile', card: { ...baseCard, workType: cardWorkType } }], scopes: [], blocklist: [], clock, sources: [detailSource] });
    return readDocument(home, 'jobs').jobs[`linkedin:${JOB_ID}`];
  };

  const afterRun1 = await runFinish('2026-12-01T10:00:00.000Z', 'remote', 'On-site', 15000);
  assert.equal(afterRun1.workType, null);
  assert.equal(afterRun1.workTypeConflict, true);
  assert.equal(afterRun1.workTypeObservedAt, '2026-12-01T10:00:00.000Z');

  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs[`linkedin:${JOB_ID}`].descriptionFile;
  });
  const afterRun2 = await runFinish('2026-12-02T10:00:00.000Z', null, 'On-site', 20000);
  assert.equal(afterRun2.workType, 'onsite');
  assert.equal(afterRun2.workTypeConflict, undefined);
  assert.equal(afterRun2.workTypeObservedAt, '2026-12-02T10:00:00.000Z');

  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs[`linkedin:${JOB_ID}`].descriptionFile;
  });
  const afterRun3 = await runFinish('2026-12-03T10:00:00.000Z', null, 'Hybrid', 60000);
  assert.equal(afterRun3.workType, 'hybrid');
  assert.equal(afterRun3.workTypeConflict, undefined);
  assert.equal(afterRun3.workTypeObservedAt, '2026-12-03T10:00:00.000Z');
});

test('finishRun protects board-api descriptions of applied jobs from board list overwrites', async (t) => {
  for (const mode of ['status', 'applications']) {
    const home = mkdtempSync(join(tmpdir(), 'cv-apply-board-applied-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    initHome(home);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs['lever:job-1'] = {
        id: 'lever:job-1',
        source: 'lever',
        sourceId: 'job-1',
        board: 'acme',
        url: 'https://jobs.lever.co/acme/job-1',
        title: 'Flutter Engineer',
        normalizedTitle: 'flutter engineer',
        company: 'Acme',
        normalizedCompany: 'acme',
        location: 'Remote',
        workType: 'remote',
        postedAt: null,
        firstSeenAt: '2026-11-30T00:00:00.000Z',
        lastSeenAt: '2026-11-30T00:00:00.000Z',
        profileIds: ['mobile'],
        alternates: [],
        easyApply: null,
        applyUrl: null,
        status: mode === 'status' ? 'applied' : 'new',
        closedAt: null,
        closedReason: null,
        score: null,
        bestProfileId: null,
        gaps: [],
        hidden: false,
        descriptionFile: 'descriptions/lever_job-1.txt',
        descriptionSource: 'board-api',
        descriptionSha256: 'orig-sha',
      };
    });
    if (mode === 'applications') {
      updateDocument(home, 'applications', (doc) => {
        doc.applications.push({ jobId: 'lever:job-1', appliedDate: '2026-12-01', status: 'applied' });
      });
    }
    const summary = newRunSummary({ startedAt: '2026-12-02T00:00:00.000Z', pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
    summary.sources.push({ source: 'lever', label: 'Lever', status: 'ok', complete: true, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 });
    await finishRun({
      home,
      summary,
      found: [{
        profileId: 'mobile',
        card: { id: 'job-1', source: 'lever', board: 'acme', url: 'https://jobs.lever.co/acme/job-1', title: 'Flutter Engineer', company: 'Acme', location: 'Onsite', workType: 'onsite', postedAt: null, easyApply: null },
        description: 'Changed board description text.',
      }],
      scopes: [],
      blocklist: [],
      clock: () => new Date('2026-12-02T00:00:00.000Z'),
      sources: [],
    });
    const saved = readDocument(home, 'jobs').jobs['lever:job-1'];
    assert.equal(saved.workType, 'remote');
    assert.equal(saved.descriptionSha256, 'orig-sha');
  }
});

test('pickDetailJobs and classifyLinkedInDetailRun skip work-type place mismatches and excluded levels while keeping conflicts', () => {
  const ruledProfiles = [
    {
      id: 'mobile',
      search: {
        keywords: ['Flutter'],
        workTypes: ['remote', 'hybrid'],
        workTypeCountries: { hybrid: ['VN'] },
        excludedLevels: ['internship', 'fresher'],
      },
    },
  ];
  const candidates = [
    candidate('4200000101', { title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' }),
    candidate('4200000102', { title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' }),
    candidate('4200000103', { title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' }),
    candidate('4200000104', { title: 'Flutter Developer', workType: null, workTypeConflict: true, location: 'Singapore' }),
  ];
  const liveJobs = Object.fromEntries(
    candidates.map((item) => [item.id, { ...item, source: 'linkedin', status: 'new', lastSeenAt: '2026-12-01T00:00:00.000Z' }]),
  );
  const distinct = candidates.map((item) => ({ ...item, mergeOutcome: 'new', repostOf: null }));

  const picked = pickDetailJobs(candidates, { profiles: ruledProfiles, limit: 10 });
  assert.deepEqual(picked.jobs.map((job) => job.sourceId).sort(), ['4200000103', '4200000104']);

  const classified = classifyLinkedInDetailRun({ sightings: 4, distinct, liveJobs, profiles: ruledProfiles, limit: 10, perRun: 10 });
  assert.equal(classified.counts.excludedByReason.workType, 1);
  assert.equal(classified.counts.excludedByReason.level, 1);
  assert.equal(classified.counts.eligible, 2);

  const sgHybrid = classified.jobs.find((entry) => entry.sourceId === '4200000101');
  assert.equal(sgHybrid.outcome, 'excluded');
  assert.equal(sgHybrid.reason, 'work-type');
  assert.equal(sgHybrid.detail, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');

  const intern = classified.jobs.find((entry) => entry.sourceId === '4200000102');
  assert.equal(intern.outcome, 'excluded');
  assert.equal(intern.reason, 'level');
  assert.equal(intern.detail, 'This is an internship job, and the search profile skips internship and fresher jobs.');

  const conflicted = classified.jobs.find((entry) => entry.sourceId === '4200000104');
  assert.equal(conflicted.outcome, 'selected');
});

function makeSavedLinkedInJob(id, overrides = {}) {
  const sourceId = id.startsWith('linkedin:') ? id.slice('linkedin:'.length) : id;
  const fullId = `linkedin:${sourceId}`;
  return {
    id: fullId,
    source: 'linkedin',
    sourceId,
    url: jobUrl(sourceId),
    title: 'Flutter Engineer',
    normalizedTitle: 'flutter engineer',
    company: 'Acme',
    normalizedCompany: 'acme',
    location: 'Remote',
    workType: 'remote',
    postedAt: '2026-12-01',
    firstSeenAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-01T00:00:00.000Z',
    profileIds: ['mobile'],
    alternates: [],
    easyApply: null,
    applyUrl: null,
    status: 'new',
    closedAt: null,
    closedReason: null,
    score: null,
    bestProfileId: null,
    gaps: [],
    hidden: false,
    ...overrides,
  };
}

function makeCliEnv(home) {
  return {
    ...process.env,
    HOME: home,
    CV_APPLY_HOME: home,
    CV_APPLY_AGENT_BROWSER: join(home, 'no-agent-browser'),
  };
}

function runCli(home, args) {
  return spawnSync(process.execPath, [cliPath, ...args], { env: makeCliEnv(home), encoding: 'utf8' });
}

function setupDetailHome(t, { dailyCap = 10, perRun = 10, customProfiles = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-detail-rank-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = '2026-12-01T00:00:00.000Z';
    config.companyBlocklist = ['Contoso Ltd'];
    config.autoSubmit.dailyCap = dailyCap;
    config.linkedinDetail = { perRun };
  });
  updateDocument(home, 'profiles', (doc) => {
    const list = customProfiles ?? [
      {
        id: 'mobile',
        name: 'Mobile',
        description: 'Mobile roles',
        cvId: 'cv-1',
        cvTitle: 'Mobile CV',
        search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote', 'hybrid', 'onsite'] },
      },
    ];
    for (const profile of list) upsertProfile(doc, profile);
  });
  return home;
}

function searchCardsHtml(cards) {
  return cards
    .map((card) => {
      const wt = card.workType === 'onsite' ? 'On-site' : card.workType === 'hybrid' ? 'Hybrid' : card.workType === 'remote' ? 'Remote' : '';
      const loc = wt ? `${card.location ?? 'Vietnam'} (${wt})` : (card.location ?? 'Vietnam');
      const time = card.postedAt ? `<time datetime="${card.postedAt}">${card.postedAt}</time>` : '';
      return `<li data-occludable-job-id="${card.id}"><a href="https://www.linkedin.com/jobs/view/${card.id}/"><strong>${card.title}</strong></a><div class="job-card-container__company-name">${card.company ?? 'Acme'}</div><div class="job-card-container__metadata-item">${loc}</div>${time}</li>`;
    })
    .join('\n');
}

function makeDiscoverBrowser({ cardsByUrl = {}, defaultCards = [], jobPages = {} } = {}) {
  let currentUrl = 'https://www.linkedin.com/feed/';
  const openedJobUrls = [];
  return {
    openedJobUrls,
    open(url) {
      currentUrl = url;
      if (url.includes('/jobs/view/')) openedJobUrls.push(url);
    },
    wait() {},
    close() {},
    url() {
      return currentUrl;
    },
    title() {
      return 'LinkedIn Jobs';
    },
    cookies() {
      return [{ name: 'li_at', value: 'x', domain: '.linkedin.com' }];
    },
    loadCards() {
      const cards = cardsByUrl[currentUrl] ?? defaultCards;
      return searchCardsHtml(cards);
    },
    bodyHtml() {
      const cards = cardsByUrl[currentUrl] ?? defaultCards;
      return cards.length > 0 ? searchCardsHtml(cards) : '<h2>No results found</h2>';
    },
    evaluate(script) {
      if (script === DETAIL_READ_SCRIPT) {
        const match = /\/jobs\/view\/(\d+)/.exec(currentUrl);
        const id = match?.[1];
        const page = jobPages[id] ?? { html: fixture.replaceAll(JOB_ID, id) };
        return JSON.stringify({ url: currentUrl, html: page.html });
      }
      return '';
    },
  };
}

function chromeEntry(read) {
  return { read, sum: readChecksum(JSON.stringify(read)) };
}

function chromeJobRead(id, overrides = {}) {
  const html = fixture.replaceAll(JOB_ID, id);
  const top = html.slice(html.indexOf('<section'), html.indexOf('</section>') + '</section>'.length);
  const boxStart = html.indexOf('<span tabindex="-1" data-testid="expandable-text-box">');
  const box = html.slice(boxStart, html.indexOf('</button></span>', boxStart) + '</button></span>'.length);
  return {
    url: jobUrl(id),
    title: 'Flutter Engineer | LinkedIn',
    links: { member: 3, guest: 0 },
    html: [top, '<h2>About the job</h2>', box].join('\n'),
    ...overrides,
  };
}

test('work-type ranking orders profile workTypes, custom order, neutral unknown/conflict, unlisted soft-limit, and empty workTypes', () => {
  const standardProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['remote', 'hybrid', 'onsite'] } }];
  const mixed = [
    candidate('4200000201', { workType: 'onsite', postedAt: '2026-12-10' }),
    candidate('4200000202', { workType: 'hybrid', postedAt: '2026-12-09' }),
    candidate('4200000203', { workType: 'remote', postedAt: '2026-12-01' }),
    candidate('4200000204', { workType: 'remote', postedAt: '2026-12-05' }),
  ];
  const pickedStandard = pickDetailJobs(mixed, { profiles: standardProfile, limit: 10 });
  assert.deepEqual(pickedStandard.jobs.map((j) => j.sourceId), ['4200000204', '4200000203', '4200000202', '4200000201']);

  const customProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['hybrid', 'remote'] } }];
  const pickedCustom = pickDetailJobs(mixed.slice(1), { profiles: customProfile, limit: 10 });
  assert.deepEqual(pickedCustom.jobs.map((j) => j.sourceId), ['4200000202', '4200000204', '4200000203']);

  const softProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: ['remote', 'hybrid'], firmLimits: { workType: false } } }];
  const withNeutralAndUnlisted = [
    candidate('4200000211', { workType: 'onsite', postedAt: '2026-12-12' }),
    candidate('4200000212', { workType: null, postedAt: '2026-12-08' }),
    candidate('4200000213', { workType: null, workTypeConflict: true, postedAt: '2026-12-11' }),
    candidate('4200000214', { workType: 'hybrid', postedAt: '2026-12-02' }),
    candidate('4200000215', { workType: 'remote', postedAt: '2026-12-01' }),
  ];
  const pickedSoft = pickDetailJobs(withNeutralAndUnlisted, { profiles: softProfile, limit: 10 });
  assert.deepEqual(pickedSoft.jobs.map((j) => j.sourceId), ['4200000215', '4200000214', '4200000213', '4200000212', '4200000211']);

  const liveJobs = Object.fromEntries(
    withNeutralAndUnlisted.map((item) => [item.id, makeSavedLinkedInJob(item.id, item)]),
  );
  const distinct = withNeutralAndUnlisted.map((item) => ({ ...item, mergeOutcome: 'new', repostOf: null }));
  const classifiedSoft = classifyLinkedInDetailRun({ sightings: 5, distinct, liveJobs, profiles: softProfile, limit: 10, perRun: 10 });
  assert.deepEqual(classifiedSoft.picked.jobs.map((j) => j.sourceId), ['4200000215', '4200000214', '4200000213', '4200000212', '4200000211']);

  const emptyWtProfile = [{ id: 'mobile', search: { keywords: ['Flutter'], workTypes: [] } }];
  const pickedEmpty = pickDetailJobs(mixed, { profiles: emptyWtProfile, limit: 10 });
  assert.deepEqual(pickedEmpty.jobs.map((j) => j.sourceId), ['4200000201', '4200000202', '4200000204', '4200000203']);
});

test('priority category order and category workTypes order rank ahead of unmatched jobs and respect target and usedCounts', () => {
  const priorities = parsePriorities([
    '# Job priorities v1',
    '- fallback: next',
    '',
    '## ai',
    '- site: linkedin',
    '- titles: AI Engineer',
    '- work: remote, hybrid',
    '- target: 2',
    '',
    '## flutter',
    '- site: linkedin',
    '- titles: Flutter Engineer',
    '- work: remote, hybrid',
  ].join('\n'));

  const runProfiles = [
    { id: 'ai', search: { keywords: ['AI Engineer'], workTypes: ['hybrid', 'remote'] } },
    { id: 'flutter', search: { keywords: ['Flutter Engineer'], workTypes: ['hybrid', 'remote'] } },
    { id: 'backend', search: { keywords: ['Backend Engineer'], workTypes: ['remote', 'hybrid'] } },
  ];

  const items = [
    candidate('4200000301', { title: 'Backend Engineer', workType: 'remote', postedAt: '2026-12-12', profileIds: ['backend'] }),
    candidate('4200000302', { title: 'Flutter Engineer', workType: 'remote', postedAt: '2026-12-11', profileIds: ['flutter'] }),
    candidate('4200000303', { title: 'AI Engineer', workType: 'hybrid', postedAt: '2026-12-10', profileIds: ['ai'] }),
    candidate('4200000304', { title: 'AI Engineer', workType: 'remote', postedAt: '2026-12-01', profileIds: ['ai'] }),
    candidate('4200000305', { title: 'AI Engineer', workType: 'hybrid', postedAt: '2026-12-02', profileIds: ['ai'] }),
  ];

  // target: 2 with 0 used -> ai takes 4200000304 (remote) and 4200000303 (newer hybrid);
  // 4200000305 overflows behind flutter (4200000302), and backend (4200000301) is unmatched last.
  const pickedZeroUsed = pickDetailJobs(items, { profiles: runProfiles, limit: 10, priorities, usedCounts: new Map() });
  assert.deepEqual(
    pickedZeroUsed.jobs.map((j) => j.sourceId),
    ['4200000304', '4200000303', '4200000302', '4200000305', '4200000301'],
  );

  // target: 2 with 1 already used -> ai primary takes 1 (4200000304), remaining 2 overflow behind flutter.
  const pickedOneUsed = pickDetailJobs(items, { profiles: runProfiles, limit: 10, priorities, usedCounts: new Map([['ai', 1]]) });
  assert.deepEqual(
    pickedOneUsed.jobs.map((j) => j.sourceId),
    ['4200000304', '4200000302', '4200000303', '4200000305', '4200000301'],
  );
});

test('multi-run anti-starvation increments detailDeferredCount on limit deferral, beats same-rank newer jobs, clears on save/forget, and skips 0-open runs', async (t) => {
  const home = setupDetailHome(t, { dailyCap: 10, perRun: 2 });

  const makeDetailSource = () => ({
    source: 'linkedin',
    describe: async (candidates, { onPage }) => {
      for (const job of candidates) {
        const parsed = parseJobPage(fixture.replaceAll(JOB_ID, job.sourceId), job.sourceId);
        await onPage({
          job,
          url: jobUrl(job.sourceId),
          text: parsed.description,
          detail: { easyApply: parsed.easyApply, applyUrl: parsed.applyUrl, workType: parsed.workType, workTypeConflict: parsed.workTypeConflict },
          failure: null,
        });
      }
      return {
        descriptionSource: 'detail-page',
        limit: 2,
        texts: new Map(candidates.map((j) => [j.id, 'desc'])),
        details: new Map(),
        failed: [],
        failures: [],
        deferred: 0,
        opened: candidates.length,
        reason: null,
        stop: null,
      };
    },
  });

  // Run 1: 3 remote jobs and 1 hybrid job with perRun=2.
  // Selected: 4200000403 (newest remote), 4200000402 (next remote).
  // Deferred with reason 'limit': 4200000401 (older remote) and 4200000404 (hybrid).
  const run1Summary = newRunSummary({ startedAt: '2026-12-01T10:00:00.000Z', pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
  run1Summary.sources.push({ source: 'linkedin', label: 'LinkedIn', status: 'ok', complete: true, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 });
  const cardsRun1 = [
    { id: '4200000401', source: 'linkedin', url: jobUrl('4200000401'), title: 'Flutter Engineer', company: 'Acme 1', location: 'Remote (Remote)', workType: 'remote', postedAt: '2026-11-28', easyApply: null },
    { id: '4200000402', source: 'linkedin', url: jobUrl('4200000402'), title: 'Flutter Engineer', company: 'Acme 2', location: 'Remote (Remote)', workType: 'remote', postedAt: '2026-11-29', easyApply: null },
    { id: '4200000403', source: 'linkedin', url: jobUrl('4200000403'), title: 'Flutter Engineer', company: 'Acme 3', location: 'Remote (Remote)', workType: 'remote', postedAt: '2026-11-30', easyApply: null },
    { id: '4200000404', source: 'linkedin', url: jobUrl('4200000404'), title: 'Flutter Engineer', company: 'Acme 4', location: 'HCMC (Hybrid)', workType: 'hybrid', postedAt: '2026-12-01', easyApply: null },
  ].map((card) => ({ profileId: 'mobile', card }));

  await finishRun({
    home,
    summary: run1Summary,
    found: cardsRun1,
    scopes: [],
    blocklist: [],
    clock: () => new Date('2026-12-01T10:05:00.000Z'),
    sources: [makeDetailSource()],
    detail: () => ({ limit: 2, perRun: 2, reason: null }),
  });

  const jobsAfterRun1 = readDocument(home, 'jobs').jobs;
  assert.equal(jobsAfterRun1['linkedin:4200000401'].detailDeferredCount, 1);
  assert.equal(jobsAfterRun1['linkedin:4200000404'].detailDeferredCount, 1);
  assert.equal(jobsAfterRun1['linkedin:4200000402'].detailDeferredCount, undefined);

  // Zero-open run (cap-zero / detail set 0) must NOT increment detailDeferredCount
  const zeroOpenSummary = newRunSummary({ startedAt: '2026-12-01T14:00:00.000Z', pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
  zeroOpenSummary.sources.push({ source: 'linkedin', label: 'LinkedIn', status: 'ok', complete: true, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 });
  await finishRun({
    home,
    summary: zeroOpenSummary,
    found: cardsRun1,
    scopes: [],
    blocklist: [],
    clock: () => new Date('2026-12-01T14:05:00.000Z'),
    sources: [],
    detail: () => ({ limit: 0, perRun: 0, reason: null }),
  });
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4200000401'].detailDeferredCount, 1);
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4200000404'].detailDeferredCount, 1);

  // Run 2: brand-new remote job 4200000405 (newer postedAt) and brand-new remote 4200000406.
  // Deferred remote 4200000401 (detailDeferredCount=1) beats brand-new remote 4200000405 & 4200000406;
  // Deferred hybrid 4200000404 (detailDeferredCount=1) does NOT jump ahead of remote 4200000405/4200000406.
  const run2Summary = newRunSummary({ startedAt: '2026-12-02T10:00:00.000Z', pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
  run2Summary.sources.push({ source: 'linkedin', label: 'LinkedIn', status: 'ok', complete: true, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 });
  const cardsRun2 = [
    ...cardsRun1.map((c) => c.card),
    { id: '4200000405', source: 'linkedin', url: jobUrl('4200000405'), title: 'Flutter Engineer', company: 'Acme 5', location: 'Remote (Remote)', workType: 'remote', postedAt: '2026-12-02', easyApply: null },
    { id: '4200000406', source: 'linkedin', url: jobUrl('4200000406'), title: 'Flutter Engineer', company: 'Acme 6', location: 'Remote (Remote)', workType: 'remote', postedAt: '2026-12-02', easyApply: null },
  ].map((card) => ({ profileId: 'mobile', card }));

  const res2 = await finishRun({
    home,
    summary: run2Summary,
    found: cardsRun2,
    scopes: [],
    blocklist: [],
    clock: () => new Date('2026-12-02T10:05:00.000Z'),
    sources: [makeDetailSource()],
    detail: () => ({ limit: 2, perRun: 2, reason: null }),
  });

  const savedInRun2 = res2.summary.descriptions.jobPages.jobs.filter((e) => e.outcome === 'saved').map((e) => e.sourceId);
  assert.deepEqual(savedInRun2, ['4200000401', '4200000405']);
  const jobsAfterRun2 = readDocument(home, 'jobs').jobs;
  // Saved job has detailDeferredCount cleared; deferred jobs incremented
  assert.equal(jobsAfterRun2['linkedin:4200000401'].detailDeferredCount, undefined);
  assert.ok(jobsAfterRun2['linkedin:4200000401'].descriptionFile);
  assert.equal(jobsAfterRun2['linkedin:4200000406'].detailDeferredCount, 1);
  assert.equal(jobsAfterRun2['linkedin:4200000404'].detailDeferredCount, 2);

  // Forgetting a deferred job also clears detailDeferredCount
  forgetDescription(home, 'linkedin:4200000404', { now: '2026-12-02T11:00:00.000Z' });
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4200000404'].detailDeferredCount, undefined);

  // Direct writeJobDescription clears detailDeferredCount and detailRequestedAt
  updateDocument(home, 'jobs', (doc) => {
    const job = makeSavedLinkedInJob('4200000407', { detailDeferredCount: 3, detailRequestedAt: '2026-12-02T09:00:00.000Z' });
    doc.jobs[job.id] = job;
    assert.equal(writeJobDescription(home, job, 'Saved description', { source: 'pasted', now: '2026-12-02T12:00:00.000Z' }), true);
    assert.equal(job.detailDeferredCount, undefined);
    assert.equal(job.detailRequestedAt, undefined);
  });
});

test('detail request/requests/clear and --job CLI validation enforce bounds and eligibility rules', (t) => {
  const home = setupDetailHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000501'] = makeSavedLinkedInJob('4200000501', { title: 'Saved 1' });
    doc.jobs['linkedin:4200000502'] = makeSavedLinkedInJob('4200000502', { title: 'Saved 2' });
    doc.jobs['linkedin:4200000503'] = makeSavedLinkedInJob('4200000503', { title: 'Saved 3' });
    doc.jobs['linkedin:4200000504'] = makeSavedLinkedInJob('4200000504', { title: 'Saved 4' });
    doc.jobs['linkedin:4200000505'] = makeSavedLinkedInJob('4200000505', { title: 'Saved 5' });
    doc.jobs['greenhouse:gh-1'] = { id: 'greenhouse:gh-1', source: 'greenhouse', sourceId: 'gh-1', status: 'new', title: 'GH' };
    doc.jobs['linkedin:bad'] = makeSavedLinkedInJob('bad', { sourceId: 'bad' });
    doc.jobs['linkedin:4200000506'] = makeSavedLinkedInJob('4200000506', { descriptionFile: 'descriptions/linkedin_4200000506.txt' });
    doc.jobs['linkedin:4200000507'] = makeSavedLinkedInJob('4200000507', { descriptionForgottenAt: '2026-12-01T00:00:00.000Z' });
    doc.jobs['linkedin:4200000508'] = makeSavedLinkedInJob('4200000508', { status: 'skipped' });
    doc.jobs['linkedin:4200000509'] = makeSavedLinkedInJob('4200000509', { status: 'new' });
    doc.jobs['linkedin:4200000510'] = makeSavedLinkedInJob('4200000510', { company: 'Contoso Ltd', normalizedCompany: normalizeCompanyName('Contoso Ltd') });
  });
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'linkedin:4200000509', appliedDate: '2026-12-01', status: 'applied' });
  });

  // Invalid single requests
  assert.equal(MAX_REQUESTED_DETAIL_JOBS, 4);
  for (const [id, pattern] of [
    ['linkedin:4200009999', /not found/],
    ['greenhouse:gh-1', /not a LinkedIn job/],
    ['linkedin:bad', /valid LinkedIn job id/],
    ['linkedin:4200000506', /already has a saved description/],
    ['linkedin:4200000507', /forgotten/],
    ['linkedin:4200000508', /status "skipped"/],
    ['linkedin:4200000509', /already applied/],
    ['linkedin:4200000510', /blocklisted company/],
  ]) {
    const res = runCli(home, ['detail', 'request', id]);
    assert.equal(res.status, 2, `${id}: ${res.stdout} ${res.stderr}`);
    assert.match(JSON.parse(res.stderr).error, pattern);
  }

  // > 4 in one CLI call rejected without mutating
  const five = runCli(home, ['detail', 'request', 'linkedin:4200000501', 'linkedin:4200000502', 'linkedin:4200000503', 'linkedin:4200000504', 'linkedin:4200000505']);
  assert.equal(five.status, 2);
  assert.match(five.stderr, /At most 4/);
  assert.equal(listRequestedDetailJobs(home).count, 0);

  // Queue 2, then 2 more (total 4), then try 5th -> rejected cleanly
  const q1 = runCli(home, ['detail', 'request', 'linkedin:4200000501', 'linkedin:4200000502']);
  assert.equal(q1.status, 0, q1.stderr);
  assert.equal(JSON.parse(q1.stdout).count, 2);

  const q2 = runCli(home, ['detail', 'request', 'linkedin:4200000503', 'linkedin:4200000504']);
  assert.equal(q2.status, 0, q2.stderr);
  assert.equal(JSON.parse(q2.stdout).count, 4);

  const q5 = runCli(home, ['detail', 'request', 'linkedin:4200000505']);
  assert.equal(q5.status, 2);
  assert.match(q5.stderr, /currently 4 queued/);

  const listed = runCli(home, ['detail', 'requests']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout).requested.map((r) => r.jobId),
    ['linkedin:4200000501', 'linkedin:4200000502', 'linkedin:4200000503', 'linkedin:4200000504'],
  );

  // Clear one, then clear all
  const clearOne = runCli(home, ['detail', 'clear', 'linkedin:4200000502']);
  assert.equal(clearOne.status, 0, clearOne.stderr);
  assert.deepEqual(JSON.parse(clearOne.stdout).cleared, ['linkedin:4200000502']);
  assert.equal(JSON.parse(clearOne.stdout).remaining.length, 3);

  const clearAll = runCli(home, ['detail', 'clear']);
  assert.equal(clearAll.status, 0, clearAll.stderr);
  assert.deepEqual(JSON.parse(clearAll.stdout).remaining, []);
  assert.equal(listRequestedDetailJobs(home).count, 0);
  assert.deepEqual(clearRequestedDetailJobs(home, []).cleared, []);

  // CLI --job rejections on disallowed commands / multiple --job on single-job commands
  const badPlan = runCli(home, ['discover', 'plan', '--job', 'linkedin:4200000501']);
  assert.equal(badPlan.status, 2);
  assert.match(badPlan.stderr, /not discover plan\/ingest/);

  const badIngest = runCli(home, ['discover', 'ingest', '--job', 'linkedin:4200000501']);
  assert.equal(badIngest.status, 2);
  assert.match(badIngest.stderr, /not discover plan\/ingest/);

  const badQList = runCli(home, ['question', 'list', '--job', 'linkedin:4200000501', '--job', 'linkedin:4200000502']);
  assert.equal(badQList.status, 2);
  assert.match(badQList.stderr, /only once/);

  const badQForget = runCli(home, ['question', 'forget', 'q-123456789012', '--job', 'linkedin:4200000501', '--job', 'linkedin:4200000502']);
  assert.equal(badQForget.status, 2);
  assert.match(badQForget.stderr, /only once/);

  const badPdfGen = runCli(home, ['pdf', 'generate', 'mobile', '--job', 'linkedin:4200000501', '--job', 'linkedin:4200000502']);
  assert.equal(badPdfGen.status, 2);
  assert.match(badPdfGen.stderr, /only once/);

  const badStatus = runCli(home, ['status', '--job', 'linkedin:4200000501']);
  assert.equal(badStatus.status, 2);
});

test('discover --job and detail request read saved off-card LinkedIn jobs first while enforcing all limits, caps, and gates', async (t) => {
  // 1. --job rejected before browser opens when LinkedIn is excluded
  const homeNoLi = setupDetailHome(t);
  updateDocument(homeNoLi, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000601'] = makeSavedLinkedInJob('4200000601');
  });
  let openedNoLi = false;
  await assert.rejects(
    () =>
      discover({
        home: homeNoLi,
        sources: ['greenhouse'],
        readJobIds: ['linkedin:4200000601'],
        agentBrowserVersion: '0.38.1',
        browserFactory: () => ({ open() { openedNoLi = true; } }),
        clock: () => new Date('2026-12-02T10:00:00.000Z'),
      }),
    (err) => err instanceof UserError && /only when LinkedIn is included/.test(err.message),
  );
  assert.equal(openedNoLi, false);

  // 2. Request 4 saved off-card jobs (including cross-profile / non-matching title) when limit=2:
  //    only 2 pages open, remaining 2 keep detailRequestedAt; opened 2 clear detailRequestedAt.
  const home = setupDetailHome(t, { dailyCap: 10, perRun: 2 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000601'] = makeSavedLinkedInJob('4200000601', { title: 'Unrelated Staff Role', profileIds: ['other'], workType: 'onsite' });
    doc.jobs['linkedin:4200000602'] = makeSavedLinkedInJob('4200000602', { title: 'Saved Older 2', profileIds: [] });
    doc.jobs['linkedin:4200000603'] = makeSavedLinkedInJob('4200000603', { title: 'Saved Older 3' });
    doc.jobs['linkedin:4200000604'] = makeSavedLinkedInJob('4200000604', { title: 'Saved Older 4' });
    // Stale queued job (already described) should be cleared cleanly on run
    doc.jobs['linkedin:4200000605'] = makeSavedLinkedInJob('4200000605', {
      descriptionFile: 'descriptions/linkedin_4200000605.txt',
      detailRequestedAt: '2026-12-01T00:00:00.000Z',
    });
  });
  requestDetailJobs(home, ['linkedin:4200000602', '4200000603'.replace(/^/, 'linkedin:'), 'linkedin:4200000604'], { now: '2026-12-01T09:00:00.000Z' });

  const browser = makeDiscoverBrowser({
    defaultCards: [{ id: '4200000699', title: 'Flutter Engineer', company: 'Acme', workType: 'remote', postedAt: '2026-12-02' }],
  });
  const run1 = await discover({
    home,
    readJobIds: ['linkedin:4200000601'],
    agentBrowserVersion: '0.38.1',
    browserFactory: () => browser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-02T10:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(run1.exitCode, 0);
  assert.equal(run1.summary.descriptions.jobPages.opened, 2);
  assert.equal(run1.summary.descriptions.jobPages.saved, 2);
  assert.deepEqual(browser.openedJobUrls, [jobUrl('4200000601'), jobUrl('4200000602')]);

  const jobsAfter1 = readDocument(home, 'jobs').jobs;
  assert.ok(jobsAfter1['linkedin:4200000601'].descriptionFile);
  assert.equal(jobsAfter1['linkedin:4200000601'].detailRequestedAt, undefined);
  assert.ok(jobsAfter1['linkedin:4200000602'].descriptionFile);
  assert.equal(jobsAfter1['linkedin:4200000602'].detailRequestedAt, undefined);
  assert.equal(jobsAfter1['linkedin:4200000603'].detailRequestedAt, '2026-12-01T09:00:00.001Z');
  assert.equal(jobsAfter1['linkedin:4200000604'].detailRequestedAt, '2026-12-01T09:00:00.002Z');
  assert.equal(jobsAfter1['linkedin:4200000605'].detailRequestedAt, undefined);
  assert.equal(jobsAfter1['linkedin:4200000603'].detailDeferredCount, 1);

  // 3. 2-hour discovery gap is still enforced even with --job
  await assert.rejects(
    () =>
      discover({
        home,
        readJobIds: ['linkedin:4200000603'],
        agentBrowserVersion: '0.38.1',
        browserFactory: () => makeDiscoverBrowser(),
        clock: () => new Date(Date.parse('2026-12-02T10:00:00.000Z') + LINKEDIN_DISCOVERY_GAP_MS - 60_000),
        timeZone: 'UTC',
      }),
    UserError,
  );

  // 4. Cap === 0, detail set 0, and daily page budget exhausted open 0 pages even when queued/inline requested
  const zeroCapHome = setupDetailHome(t, { dailyCap: 0, perRun: 10 });
  updateDocument(zeroCapHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000701'] = makeSavedLinkedInJob('4200000701');
  });
  const zeroCapBrowser = makeDiscoverBrowser({ defaultCards: [] });
  const zeroCapRun = await discover({
    home: zeroCapHome,
    readJobIds: ['linkedin:4200000701'],
    agentBrowserVersion: '0.38.1',
    browserFactory: () => zeroCapBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-02T10:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(zeroCapRun.summary.descriptions.jobPages.opened, 0);
  assert.deepEqual(zeroCapBrowser.openedJobUrls, []);

  // Daily page budget exhausted after search page
  const budgetHome = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  updateDocument(budgetHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000702'] = makeSavedLinkedInJob('4200000702');
  });
  updateDocument(budgetHome, 'pending', (doc) => {
    doc.limits = { linkedin: { dailyPageLoads: { utcDate: '2026-12-02', count: LINKEDIN_DAILY_PAGE_LIMIT - 1 } } };
  });
  const budgetBrowser = makeDiscoverBrowser({ defaultCards: [] });
  const budgetRun = await discover({
    home: budgetHome,
    readJobIds: ['linkedin:4200000702'],
    agentBrowserVersion: '0.38.1',
    browserFactory: () => budgetBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-02T10:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(budgetRun.summary.descriptions.jobPages.opened, 0);
  assert.deepEqual(budgetBrowser.openedJobUrls, []);

  // detail set 0 and active rest open 0 pages
  const offHome = setupDetailHome(t, { dailyCap: 10, perRun: 0 });
  updateDocument(offHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000704'] = makeSavedLinkedInJob('4200000704');
  });
  const offBrowser = makeDiscoverBrowser({ defaultCards: [] });
  const offRun = await discover({
    home: offHome,
    readJobIds: ['linkedin:4200000704'],
    agentBrowserVersion: '0.38.1',
    browserFactory: () => offBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-02T10:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(offRun.summary.descriptions.jobPages.opened, 0);
  assert.deepEqual(offBrowser.openedJobUrls, []);

  const restHome = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  updateDocument(restHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000705'] = makeSavedLinkedInJob('4200000705');
  });
  updateDocument(restHome, 'pending', (doc) => {
    doc.limits = { linkedin: { rest: { kind: 'linkedin-refused', until: '2026-12-03T10:00:00.000Z', streak: 1 } } };
  });
  await assert.rejects(
    () =>
      discover({
        home: restHome,
        readJobIds: ['linkedin:4200000705'],
        agentBrowserVersion: '0.38.1',
        browserFactory: () => makeDiscoverBrowser(),
        clock: () => new Date('2026-12-02T10:00:00.000Z'),
        timeZone: 'UTC',
      }),
    UserError,
  );

  // 5. Failed requested job clears detailRequestedAt
  const failHome = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  updateDocument(failHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000703'] = makeSavedLinkedInJob('4200000703');
  });
  requestDetailJobs(failHome, ['linkedin:4200000703'], { now: '2026-12-01T00:00:00.000Z' });
  const failBrowser = makeDiscoverBrowser({
    defaultCards: [],
    jobPages: { '4200000703': { html: '<div>no description</div>' } },
  });
  const failRun = await discover({
    home: failHome,
    agentBrowserVersion: '0.38.1',
    browserFactory: () => failBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-02T10:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(failRun.summary.descriptions.jobPages.failed, 1);
  assert.equal(readDocument(failHome, 'jobs').jobs['linkedin:4200000703'].detailRequestedAt, undefined);
});

test('Chrome discover detail plan and ingest honor persisted requests, inline --job, and deferral counts without mutating on plan', async (t) => {
  const home = setupDetailHome(t, { dailyCap: 10, perRun: 2 });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000801'] = makeSavedLinkedInJob('4200000801', { title: 'Saved Off-Card 1', profileIds: ['other'] });
    doc.jobs['linkedin:4200000802'] = makeSavedLinkedInJob('4200000802', { title: 'Saved Persisted 2' });
    doc.jobs['linkedin:4200000803'] = makeSavedLinkedInJob('4200000803', { title: 'Saved Persisted 3' });
  });
  requestDetailJobs(home, ['linkedin:4200000802', 'linkedin:4200000803'], { now: '2026-12-02T00:00:00.000Z' });

  const searchPlan = planChromeRun({ home, pages: '1', clock: () => new Date('2026-12-03T08:00:00.000Z'), timeZone: 'UTC' });
  const searchCard = {
    id: '4200000804',
    hidden: 'Flutter Engineer',
    lines: ['Flutter Engineer (Verified job)', 'Acme', 'Remote (Remote)', 'Easy Apply'],
    link: null,
    time: null,
  };
  const ingestSearch = await ingestChromeRun({
    home,
    pages: '1',
    clock: () => new Date('2026-12-03T08:00:00.000Z'),
    timeZone: 'UTC',
    input: {
      planId: searchPlan.planId,
      session: chromeEntry({ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', links: { member: 3, guest: 0 }, locationLabel: null, headings: [], cards: [] }),
      pages: searchPlan.targets.map((target) => ({
        n: target.n,
        ...chromeEntry({ url: target.url, title: 'Flutter jobs | LinkedIn', links: { member: 3, guest: 0 }, locationLabel: null, headings: [], cards: [searchCard] }),
      })),
    },
  });
  const runId = ingestSearch.summary.id;

  // Read-only plan with inline --job 4200000801 + persisted 4200000802, 4200000803 + search card 4200000804
  const detailPlan = planChromeDetails({ home, runId, readJobIds: ['linkedin:4200000801'], clock: () => new Date('2026-12-03T08:05:00.000Z'), timeZone: 'UTC' });
  assert.deepEqual(detailPlan.targets.map((tgt) => tgt.jobId), ['linkedin:4200000801', 'linkedin:4200000802']);
  assert.equal(detailPlan.deferred, 2);
  // Plan must remain read-only
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4200000802'].detailRequestedAt, '2026-12-02T00:00:00.000Z');
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4200000803'].detailDeferredCount, undefined);

  const detailIngest = await ingestChromeDetails({
    home,
    runId,
    readJobIds: ['linkedin:4200000801'],
    clock: () => new Date('2026-12-03T08:10:00.000Z'),
    timeZone: 'UTC',
    input: {
      planId: detailPlan.planId,
      pages: [
        { n: 0, ...chromeEntry(chromeJobRead('4200000801')) },
        { n: 1, ...chromeEntry(chromeJobRead('4200000802')) },
      ],
    },
  });
  assert.equal(detailIngest.exitCode, 0);
  assert.equal(detailIngest.summary.descriptions.jobPages.saved, 2);
  assert.equal(detailIngest.summary.descriptions.jobPages.deferred, 2);

  const finalJobs = readDocument(home, 'jobs').jobs;
  assert.ok(finalJobs['linkedin:4200000801'].descriptionFile);
  assert.ok(finalJobs['linkedin:4200000802'].descriptionFile);
  assert.equal(finalJobs['linkedin:4200000802'].detailRequestedAt, undefined);
  assert.equal(finalJobs['linkedin:4200000803'].detailRequestedAt, '2026-12-02T00:00:00.001Z');
  assert.equal(finalJobs['linkedin:4200000803'].detailDeferredCount, 1);
  assert.equal(finalJobs['linkedin:4200000804'].detailDeferredCount, 1);
});

test('multi-city remote LinkedIn postings skip opening the second page when first is selected or already read, while non-remote different descriptions stay separate', async (t) => {
  // 1. Both remote siblings arrive in the same discover run -> only ONE page opened
  const sameRunHome = setupDetailHome(t, {
    dailyCap: 10,
    perRun: 10,
    customProfiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        description: 'Mobile roles',
        cvId: 'cv-1',
        cvTitle: 'Mobile CV',
        search: { keywords: ['Senior Mobile Engineer'], locations: ['Remote'], workTypes: ['remote', 'hybrid', 'onsite'] },
      },
    ],
  });
  const sameRunBrowser = makeDiscoverBrowser({
    defaultCards: [
      { id: '4458513457', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'London, England, United Kingdom', workType: 'remote', postedAt: '2026-12-02' },
      { id: '4458502899', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'Warsaw, Mazowieckie, Poland', workType: 'remote', postedAt: '2026-12-02' },
    ],
  });
  const sameRunRes = await discover({
    home: sameRunHome,
    agentBrowserVersion: '0.38.1',
    browserFactory: () => sameRunBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-03T08:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(sameRunRes.exitCode, 0);
  assert.equal(sameRunRes.summary.descriptions.jobPages.opened, 1);
  assert.equal(sameRunBrowser.openedJobUrls.length, 1);
  const excludedEntry = sameRunRes.summary.descriptions.jobPages.jobs.find((j) => j.outcome === 'excluded');
  assert.ok(excludedEntry);
  assert.equal(excludedEntry.reason, 'repost');

  // 2. When 4458513457 is already read, 4458502899 in a subsequent run is NOT opened
  const subseqHome = setupDetailHome(t, {
    dailyCap: 10,
    perRun: 10,
    customProfiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        description: 'Mobile roles',
        cvId: 'cv-1',
        cvTitle: 'Mobile CV',
        search: { keywords: ['Senior Mobile Engineer'], locations: ['Remote'], workTypes: ['remote', 'hybrid', 'onsite'] },
      },
    ],
  });
  updateDocument(subseqHome, 'jobs', (doc) => {
    const first = makeSavedLinkedInJob('4458513457', {
      title: 'Senior Mobile Engineer',
      company: 'Fuse Energy',
      normalizedCompany: 'fuse energy',
      location: 'London, England, United Kingdom',
      workType: 'remote',
      firstSeenAt: '2026-12-01T00:00:00.000Z',
      alternates: [{ id: 'linkedin:4458599999', url: jobUrl('4458599999'), firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z' }],
    });
    writeJobDescription(subseqHome, first, '5+ years building mobile applications, deep in Swift or Kotlin.', { source: 'detail-page', now: '2026-12-01T00:00:00.000Z' });
    doc.jobs['linkedin:4458513457'] = first;
  });
  // checkRequestedDetailJob also resolves alternates on already-described jobs
  const altCheck = checkRequestedDetailJob('linkedin:4458599999', { liveJobs: readDocument(subseqHome, 'jobs').jobs });
  assert.equal(altCheck.ok, false);
  assert.equal(altCheck.reason, 'already-described');

  const subseqBrowser = makeDiscoverBrowser({
    defaultCards: [
      { id: '4458502899', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'Warsaw, Mazowieckie, Poland', workType: 'remote', postedAt: '2026-12-02' },
    ],
  });
  const subseqRes = await discover({
    home: subseqHome,
    agentBrowserVersion: '0.38.1',
    browserFactory: () => subseqBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-03T08:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(subseqRes.exitCode, 0);
  assert.equal(subseqRes.summary.descriptions.jobPages.opened, 0);
  assert.deepEqual(subseqBrowser.openedJobUrls, []);
  const subseqEntry = subseqRes.summary.descriptions.jobPages.jobs.find((j) => j.jobId === 'linkedin:4458502899');
  assert.equal(subseqEntry.outcome, 'excluded');
  assert.equal(subseqEntry.reason, 'repost');

  // 3. Non-remote jobs with the same company + title and DIFFERENT descriptions both open and stay separate,
  //    while identical descriptions fold into alternates
  const nonRemoteHome = setupDetailHome(t, {
    dailyCap: 10,
    perRun: 10,
    customProfiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        description: 'Mobile roles',
        cvId: 'cv-1',
        cvTitle: 'Mobile CV',
        search: { keywords: ['Senior Mobile Engineer'], locations: ['London'], workTypes: ['remote', 'hybrid', 'onsite'] },
      },
    ],
  });
  const diffPageA = fixture.replaceAll(JOB_ID, '4458600001').replace('Build features in Flutter and Dart.', 'Build iOS Swift apps in London.');
  const diffPageB = fixture.replaceAll(JOB_ID, '4458600002').replace('Build features in Flutter and Dart.', 'Build Android Kotlin apps in Warsaw.');
  const samePageC = fixture.replaceAll(JOB_ID, '4458600003').replace('Build features in Flutter and Dart.', 'Build iOS Swift apps in London.');
  const nonRemoteBrowser = makeDiscoverBrowser({
    defaultCards: [
      { id: '4458600001', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'London, UK', workType: 'hybrid', postedAt: '2026-12-02' },
      { id: '4458600002', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'Warsaw, Poland', workType: 'hybrid', postedAt: '2026-12-02' },
      { id: '4458600003', title: 'Senior Mobile Engineer', company: 'Fuse Energy', location: 'Paris, France', workType: 'hybrid', postedAt: '2026-12-02' },
    ],
    jobPages: {
      '4458600001': { html: diffPageA },
      '4458600002': { html: diffPageB },
      '4458600003': { html: samePageC },
    },
  });
  const nonRemoteRes = await discover({
    home: nonRemoteHome,
    agentBrowserVersion: '0.38.1',
    browserFactory: () => nonRemoteBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date('2026-12-03T08:00:00.000Z'),
    timeZone: 'UTC',
  });
  assert.equal(nonRemoteRes.exitCode, 0);
  assert.equal(nonRemoteRes.summary.descriptions.jobPages.opened, 3);
  const nonRemoteJobs = readDocument(nonRemoteHome, 'jobs').jobs;
  assert.ok(nonRemoteJobs['linkedin:4458600001']);
  assert.ok(nonRemoteJobs['linkedin:4458600002']);
  assert.equal(Object.hasOwn(nonRemoteJobs, 'linkedin:4458600003'), false);
  assert.ok(nonRemoteJobs['linkedin:4458600001'].alternates.some((a) => a.id === 'linkedin:4458600003'));
});

test('detail read CLI validation and one-sentence refusals for ineligible jobs open nothing', (t) => {
  const home = setupDetailHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000901'] = makeSavedLinkedInJob('4200000901', { status: 'closed' });
    doc.jobs['linkedin:4200000902'] = makeSavedLinkedInJob('4200000902', { status: 'applied' });
    doc.jobs['linkedin:4200000903'] = makeSavedLinkedInJob('4200000903', { status: 'new' });
    doc.jobs['linkedin:4200000904'] = makeSavedLinkedInJob('4200000904', { descriptionFile: 'descriptions/linkedin_4200000904.txt' });
    doc.jobs['greenhouse:gh-901'] = { id: 'greenhouse:gh-901', source: 'greenhouse', sourceId: 'gh-901', status: 'new', title: 'GH' };
    doc.jobs['linkedin:bad-id'] = makeSavedLinkedInJob('bad-id', { sourceId: 'bad-id' });
    doc.jobs['linkedin:4200000905'] = makeSavedLinkedInJob('4200000905', { company: 'Contoso Ltd', normalizedCompany: normalizeCompanyName('Contoso Ltd') });
    doc.jobs['linkedin:4200000906'] = makeSavedLinkedInJob('4200000906', { descriptionForgottenAt: '2026-12-01T00:00:00.000Z' });
    doc.jobs['linkedin:4200000907'] = makeSavedLinkedInJob('4200000907', { status: 'skipped' });
    doc.jobs['linkedin:4200000908'] = makeSavedLinkedInJob('4200000908', { status: 'new' });
  });
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'linkedin:4200000903', appliedDate: '2026-12-01', status: 'applied' });
  });

  for (const [id, pattern] of [
    ['linkedin:4200009999', /was not found in jobs\.json/],
    ['linkedin:4200000901', /is closed, so no job page was opened/],
    ['linkedin:4200000902', /already been applied to, so no job page was opened/],
    ['linkedin:4200000903', /already been applied to, so no job page was opened/],
    ['linkedin:4200000904', /already has a saved description, so no job page was opened/],
    ['greenhouse:gh-901', /not a LinkedIn job/],
    ['linkedin:bad-id', /valid LinkedIn job id/],
    ['linkedin:4200000905', /blocklisted company, so no job page was opened/],
    ['linkedin:4200000906', /forgotten with job forget/],
    ['linkedin:4200000907', /has status "skipped", so no job page was opened/],
  ]) {
    const res = runCli(home, ['detail', 'read', id]);
    assert.equal(res.status, 2, `${id}: ${res.stdout} ${res.stderr}`);
    const err = JSON.parse(res.stderr).error;
    assert.match(err, pattern);
    assert.equal(err.includes('\n'), false);
    assert.equal(err.endsWith('.'), true);
  }

  for (const args of [
    ['detail', 'read'],
    ['detail', 'read', 'linkedin:4200000908', 'linkedin:4200000901'],
    ['detail', 'read', 'linkedin:4200000908', '--pages', '2'],
    ['detail', 'read', 'linkedin:4200000908', '--source', 'linkedin'],
    ['detail', 'read', 'linkedin:4200000908', '--profile', 'mobile'],
    ['detail', 'read', 'linkedin:4200000908', '--job', 'linkedin:4200000908'],
  ]) {
    const res = runCli(home, args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout} ${res.stderr}`);
  }

  // --headed is accepted on detail read (fails later only because test stub agent-browser is missing)
  const headedRes = runCli(home, ['detail', 'read', 'linkedin:4200000908', '--headed']);
  assert.equal(headedRes.status, 2);
  assert.match(JSON.parse(headedRes.stderr).error, /agent-browser is not installed/);
  assert.equal(checkSingleDetailJob('linkedin:4200000908', { liveJobs: readDocument(home, 'jobs').jobs }).ok, true);
});

test('readSingleLinkedInDetail reads one page inside 2h gap, clears request & rest, preserves lastDiscoveryAt, and matches search read', async (t) => {
  const home = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  const priorDiscoveryAt = '2026-12-03T09:50:00.000Z';
  const readAt = '2026-12-03T10:00:00.000Z';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200001001'] = makeSavedLinkedInJob('4200001001', { title: 'Flutter Engineer' });
  });
  requestDetailJobs(home, ['linkedin:4200001001'], { now: '2026-12-03T08:00:00.000Z' });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = {
      linkedin: {
        lastDiscoveryAt: priorDiscoveryAt,
        dailyPageLoads: { utcDate: '2026-12-03', count: 5 },
        rest: { kind: 'network-unreachable', until: '2026-12-03T09:00:00.000Z', streak: 2 },
      },
    };
  });

  const openedUrls = [];
  const sleeps = [];
  let guardUrlCalls = 0;
  let guardTitleCalls = 0;
  let guardCookieCalls = 0;
  let closed = 0;
  let seenHeaded = null;
  let reachHost = null;
  const pageHtml = fixture.replaceAll(JOB_ID, '4200001001');

  const res = await readSingleLinkedInDetail({
    home,
    jobId: 'linkedin:4200001001',
    headed: true,
    agentBrowserVersion: '0.38.1',
    checkReachable: async (host) => {
      reachHost = host;
      return { host, reachable: true, ms: 5, reason: null, classification: null };
    },
    browserFactory: (opts) => {
      seenHeaded = opts.headed;
      return {
        open(url) {
          openedUrls.push(url);
        },
        wait() {},
        close() {
          closed += 1;
        },
        url() {
          guardUrlCalls += 1;
          return 'https://www.linkedin.com/jobs/view/4200001001/';
        },
        title() {
          guardTitleCalls += 1;
          return 'Flutter Engineer | LinkedIn';
        },
        cookies() {
          guardCookieCalls += 1;
          return [{ name: 'li_at', value: 'x', domain: '.linkedin.com' }];
        },
        evaluate(script) {
          assert.equal(script, DETAIL_READ_SCRIPT);
          return JSON.stringify({ url: 'https://www.linkedin.com/jobs/view/4200001001/', html: pageHtml });
        },
      };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    clock: () => new Date(readAt),
    timeZone: 'UTC',
  });

  assert.equal(res.exitCode, EXIT_CODES.completed);
  assert.equal(reachHost, 'www.linkedin.com');
  assert.equal(seenHeaded, true);
  assert.deepEqual(openedUrls, ['https://www.linkedin.com/jobs/view/4200001001/']);
  assert.deepEqual(sleeps, [DETAIL_MIN_DELAY_MS]);
  assert.equal(guardUrlCalls, 3);
  assert.equal(guardTitleCalls, 3);
  assert.equal(guardCookieCalls, 3);
  assert.equal(closed, 1);

  assert.equal(res.result.outcome, 'saved');
  assert.equal(res.result.saved, true);
  assert.equal(res.result.opened, 1);
  assert.equal(res.result.clearedRequest, true);
  assert.equal(res.result.mergedInto, null);
  assert.equal(res.result.descriptionSource, 'detail-page');
  assert.equal(res.result.easyApply, true);
  assert.equal(res.result.workType, 'remote');

  assert.equal(listRequestedDetailJobs(home).count, 0);
  const access = readLinkedInAccess(home, { now: readAt, timeZone: 'UTC' });
  assert.equal(access.pageLoads.used, 6);
  assert.equal(access.rest.streak, 0);
  assert.equal(access.rest.active, false);
  assert.equal(access.discoveryGap.lastDiscoveryAt, priorDiscoveryAt);

  // Compare saved job shape against a search read and check downstream showJob / readJobTags / evaluateFirmLimits
  const searchHome = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  const searchBrowser = makeDiscoverBrowser({
    defaultCards: [{ id: '4200001001', title: 'Flutter Engineer', company: 'Acme', workType: 'remote', postedAt: '2026-12-02' }],
  });
  await discover({
    home: searchHome,
    agentBrowserVersion: '0.38.1',
    browserFactory: () => searchBrowser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date(readAt),
    timeZone: 'UTC',
  });
  const singleJob = readDocument(home, 'jobs').jobs['linkedin:4200001001'];
  const searchJob = readDocument(searchHome, 'jobs').jobs['linkedin:4200001001'];
  for (const field of ['descriptionFile', 'descriptionSource', 'descriptionFetchedAt', 'descriptionSha256', 'descriptionTextSha256', 'descriptionTruncated', 'easyApply', 'applyUrl', 'workType']) {
    assert.equal(singleJob[field], searchJob[field], `mismatch on ${field}`);
  }
  assert.equal(singleJob.detailRequestedAt, undefined);

  const shown = showJob(home, 'linkedin:4200001001');
  assert.match(shown.description, /Build features in Flutter and Dart/);
  const tags = readJobTags(home, 'linkedin:4200001001');
  assert.ok(tags.tags.length > 0);
  const profile = readDocument(home, 'profiles').profiles[0];
  const rules = evaluateFirmLimits({ job: singleJob, profile, description: shown.description, now: readAt, timeZone: 'UTC' });
  assert.equal(rules.ok, true);
});

test('readSingleLinkedInDetail merges duplicate descriptions atomically and clears detailRequestedAt', async (t) => {
  const home = setupDetailHome(t, { dailyCap: 10, perRun: 10 });
  const readAt = '2026-12-03T10:00:00.000Z';
  updateDocument(home, 'jobs', (doc) => {
    const existing = makeSavedLinkedInJob('4200001101', {
      title: 'Flutter Engineer',
      company: 'Acme',
      normalizedCompany: 'acme',
      workType: 'hybrid',
      firstSeenAt: '2026-12-01T00:00:00.000Z',
    });
    const parsed = parseJobPage(fixture.replaceAll(JOB_ID, '4200001101'), '4200001101');
    writeJobDescription(home, existing, parsed.description, { source: 'detail-page', now: '2026-12-01T00:00:00.000Z' });
    doc.jobs['linkedin:4200001101'] = existing;
    doc.jobs['linkedin:4200001102'] = makeSavedLinkedInJob('4200001102', {
      title: 'Flutter Engineer',
      company: 'Acme',
      normalizedCompany: 'acme',
      workType: 'hybrid',
      firstSeenAt: '2026-12-02T00:00:00.000Z',
    });
  });
  requestDetailJobs(home, ['linkedin:4200001102'], { now: '2026-12-03T08:00:00.000Z' });

  const browser = makeDiscoverBrowser({
    jobPages: { '4200001102': { html: fixture.replaceAll(JOB_ID, '4200001102') } },
  });
  const res = await readSingleLinkedInDetail({
    home,
    jobId: 'linkedin:4200001102',
    agentBrowserVersion: '0.38.1',
    checkReachable: async () => ({ host: 'www.linkedin.com', reachable: true, ms: 1, reason: null, classification: null }),
    browserFactory: () => browser,
    sleep: async () => {},
    random: () => 0,
    clock: () => new Date(readAt),
    timeZone: 'UTC',
  });

  assert.equal(res.exitCode, EXIT_CODES.completed);
  assert.equal(res.result.outcome, 'saved');
  assert.equal(res.result.saved, true);
  assert.equal(res.result.mergedInto, 'linkedin:4200001101');
  assert.equal(res.result.savedJobId, 'linkedin:4200001101');
  assert.equal(res.result.clearedRequest, true);
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(Object.hasOwn(jobs, 'linkedin:4200001102'), false);
  assert.equal(jobs['linkedin:4200001101'].detailRequestedAt, undefined);
  assert.ok(jobs['linkedin:4200001101'].alternates.some((a) => a.id === 'linkedin:4200001102'));
  assert.equal(listRequestedDetailJobs(home).count, 0);
});

test('readSingleLinkedInDetail enforces window, caps, limits, pauses, rest, locks, network drops, and refusals', async (t) => {
  const makeEligibleHome = (opts = {}) => {
    const h = setupDetailHome(t, opts);
    updateDocument(h, 'jobs', (doc) => {
      doc.jobs['linkedin:4200001201'] = makeSavedLinkedInJob('4200001201', { title: 'Flutter Engineer' });
    });
    return h;
  };
  const okReach = async () => ({ host: 'www.linkedin.com', reachable: true, ms: 1, reason: null, classification: null });
  const neverOpenFactory = (label) => () => {
    throw new Error(`browser should not be constructed: ${label}`);
  };

  // 1. 09:00-19:00 local window: refused at 08:59 and 19:00; allowed at 09:00 and 18:59
  for (const iso of ['2026-12-03T08:59:59.000Z', '2026-12-03T19:00:00.000Z']) {
    const h = makeEligibleHome();
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: h,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: async () => {
            throw new Error('checkReachable should not run outside window');
          },
          browserFactory: neverOpenFactory(iso),
          clock: () => new Date(iso),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /09:00 and 19:00/.test(err.message),
    );
  }
  for (const iso of ['2026-12-03T09:00:00.000Z', '2026-12-03T18:59:00.000Z']) {
    const h = makeEligibleHome();
    const res = await readSingleLinkedInDetail({
      home: h,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: okReach,
      browserFactory: () => makeDiscoverBrowser(),
      sleep: async () => {},
      random: () => 0,
      clock: () => new Date(iso),
      timeZone: 'UTC',
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.result.saved, true);
  }

  // 2. Daily 30/UTC-day page-load limit exhausted
  {
    const h = makeEligibleHome();
    updateDocument(h, 'pending', (doc) => {
      doc.limits = { linkedin: { dailyPageLoads: { utcDate: '2026-12-03', count: LINKEDIN_DAILY_PAGE_LIMIT } } };
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: h,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('page-limit'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /30 LinkedIn page loads/.test(err.message),
    );
  }

  // 3. detail set 0, dailyCap === 0, and daily LinkedIn cap used up today
  {
    const hOff = makeEligibleHome({ dailyCap: 10, perRun: 0 });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hOff,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('detail-set-0'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /detail set 0/.test(err.message),
    );

    const hCap0 = makeEligibleHome({ dailyCap: 0, perRun: 10 });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hCap0,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('cap-0'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /daily cap is 0/.test(err.message),
    );

    const hCapUsed = makeEligibleHome({ dailyCap: 1, perRun: 10 });
    updateDocument(hCapUsed, 'applications', (doc) => {
      doc.applications.push({
        jobId: 'linkedin:4200009000',
        source: 'linkedin',
        mode: 'auto',
        submittedAt: '2026-12-03T09:30:00.000Z',
        localDate: '2026-12-03',
      });
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hCapUsed,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('cap-used'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /daily cap of 1 is used up/.test(err.message),
    );
  }

  // 4. Pause states: apply.linkedinOff, pausedUtcDate, pausedLocalDate
  {
    const hOff = makeEligibleHome();
    updateDocument(hOff, 'config', (cfg) => {
      cfg.apply.linkedinOff = { reason: 'restriction', at: '2026-12-03T09:00:00.000Z' };
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hOff,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('linkedinOff'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /switched off/.test(err.message),
    );

    const hUtcPause = makeEligibleHome();
    updateDocument(hUtcPause, 'pending', (doc) => {
      doc.limits = { linkedin: { pausedUtcDate: '2026-12-03' } };
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hUtcPause,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('pausedUtcDate'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /paused for the rest of this UTC day/.test(err.message),
    );

    const hLocalPause = makeEligibleHome();
    updateDocument(hLocalPause, 'pending', (doc) => {
      doc.limits = { pausedLocalDate: '2026-12-03' };
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hLocalPause,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('pausedLocalDate'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /Applying is paused/.test(err.message),
    );
  }

  // 5. Active rests (network-unreachable and linkedin-refused)
  for (const kind of [CASE_NETWORK, CASE_REFUSED]) {
    const h = makeEligibleHome();
    updateDocument(h, 'pending', (doc) => {
      doc.limits = { linkedin: { rest: { kind, until: '2026-12-03T15:00:00.000Z', streak: 1 } } };
    });
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: h,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory(kind),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /resting until/.test(err.message),
    );
  }

  // 6. Pre-open network check failure: 30m doubling rest, 0 page loads, no browser, keeps detailRequestedAt and lastDiscoveryAt
  {
    const h = makeEligibleHome();
    const priorDiscovery = '2026-12-03T09:30:00.000Z';
    const nowIso = '2026-12-03T10:00:00.000Z';
    requestDetailJobs(h, ['linkedin:4200001201'], { now: '2026-12-03T08:00:00.000Z' });
    updateDocument(h, 'pending', (doc) => {
      doc.limits = { linkedin: { lastDiscoveryAt: priorDiscovery } };
    });
    const res = await readSingleLinkedInDetail({
      home: h,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: async () => ({
        host: 'www.linkedin.com',
        reachable: false,
        ms: 8000,
        reason: 'ETIMEDOUT',
        classification: null,
      }),
      browserFactory: neverOpenFactory('reach-fail'),
      clock: () => new Date(nowIso),
      timeZone: 'UTC',
    });
    assert.equal(res.exitCode, EXIT_CODES.failed);
    assert.equal(res.result.outcome, 'failed');
    assert.equal(res.result.saved, false);
    assert.equal(res.result.opened, 0);
    assert.equal(res.result.clearedRequest, false);
    assert.equal(res.result.rest.kind, CASE_NETWORK);
    assert.equal(Date.parse(res.result.rest.until) - Date.parse(nowIso), NETWORK_REST_BASE_MS);
    const access = readLinkedInAccess(h, { now: nowIso, timeZone: 'UTC' });
    assert.equal(access.pageLoads.used, 0);
    assert.equal(access.discoveryGap.lastDiscoveryAt, priorDiscovery);
    assert.equal(listRequestedDetailJobs(h).count, 1);
  }

  // 7. Mid-open network drop: retries via createLinkedInNetworkPolicy (1,2,4,8s zero-cost) and recovers, or records 30m rest on exhaustion
  {
    const hRec = makeEligibleHome();
    let opens = 0;
    const sleeps = [];
    const resRec = await readSingleLinkedInDetail({
      home: hRec,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: okReach,
      browserFactory: () => ({
        open() {
          opens += 1;
          if (opens <= 2) throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_RESET');
        },
        wait() {},
        close() {},
        url: () => 'https://www.linkedin.com/jobs/view/4200001201/',
        title: () => 'Flutter Engineer | LinkedIn',
        cookies: () => [{ name: 'li_at', value: 'x', domain: '.linkedin.com' }],
        evaluate: () => JSON.stringify({ url: 'https://www.linkedin.com/jobs/view/4200001201/', html: fixture.replaceAll(JOB_ID, '4200001201') }),
      }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
      clock: () => new Date('2026-12-03T10:00:00.000Z'),
      timeZone: 'UTC',
    });
    assert.equal(resRec.exitCode, 0);
    assert.equal(resRec.result.saved, true);
    assert.equal(opens, 3);
    assert.deepEqual(sleeps, [DETAIL_MIN_DELAY_MS, INITIAL_NETWORK_RETRY_DELAYS_MS[0], INITIAL_NETWORK_RETRY_DELAYS_MS[1]]);
    assert.equal(readLinkedInAccess(hRec, { now: '2026-12-03T10:00:00.000Z', timeZone: 'UTC' }).pageLoads.used, 1);

    const hExhaust = makeEligibleHome();
    let exhaustOpens = 0;
    let exhaustCloses = 0;
    const exhaustSleeps = [];
    const resExhaust = await readSingleLinkedInDetail({
      home: hExhaust,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: okReach,
      browserFactory: () => ({
        open() {
          exhaustOpens += 1;
          throw new BrowserError('agent-browser open failed: net::ERR_CONNECTION_CLOSED');
        },
        wait() {},
        close() {
          exhaustCloses += 1;
        },
        url: () => 'chrome-error://chromewebdata/',
        title: () => '',
        cookies: () => [],
        evaluate: () => '',
      }),
      sleep: async (ms) => {
        exhaustSleeps.push(ms);
      },
      random: () => 0,
      clock: () => new Date('2026-12-03T10:00:00.000Z'),
      timeZone: 'UTC',
    });
    assert.equal(resExhaust.exitCode, EXIT_CODES.failed);
    assert.equal(resExhaust.result.saved, false);
    assert.equal(exhaustOpens, INITIAL_NETWORK_RETRY_MAX + 1);
    assert.equal(exhaustCloses, 1);
    assert.deepEqual(exhaustSleeps, [DETAIL_MIN_DELAY_MS, ...INITIAL_NETWORK_RETRY_DELAYS_MS]);
    assert.equal(resExhaust.result.rest.kind, CASE_NETWORK);
    assert.equal(readLinkedInAccess(hExhaust, { now: '2026-12-03T10:00:00.000Z', timeZone: 'UTC' }).pageLoads.used, 0);
  }

  // 8. LinkedIn refusal (checkpoint / captcha / signed-out / 429) stops immediately with exit 3, 0 retries, charges 1 load, 24h rest, closes browser, keeps request
  for (const [label, guardUrl, guardTitle] of [
    ['signed-out', 'https://www.linkedin.com/login', 'LinkedIn Login'],
    ['checkpoint', 'https://www.linkedin.com/checkpoint/challenge/AgF', 'Security Verification | LinkedIn'],
    ['captcha', 'https://www.linkedin.com/feed/', "Verify you're human"],
    ['rate-limited', 'https://www.linkedin.com/jobs/view/4200001201/', '429 Too Many Requests'],
  ]) {
    const h = makeEligibleHome();
    requestDetailJobs(h, ['linkedin:4200001201'], { now: '2026-12-03T08:00:00.000Z' });
    let opens = 0;
    let closes = 0;
    const nowIso = '2026-12-03T10:00:00.000Z';
    const res = await readSingleLinkedInDetail({
      home: h,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: okReach,
      browserFactory: () => ({
        open() {
          opens += 1;
        },
        wait() {},
        close() {
          closes += 1;
        },
        url: () => guardUrl,
        title: () => guardTitle,
        cookies: () => [{ name: 'li_at', value: 'x', domain: '.linkedin.com' }],
        evaluate() {
          throw new Error('evaluate should not run after guard stop');
        },
      }),
      sleep: async () => {},
      random: () => 0,
      clock: () => new Date(nowIso),
      timeZone: 'UTC',
    });
    assert.equal(res.exitCode, EXIT_CODES.stopped, label);
    assert.equal(res.result.outcome, 'stopped', label);
    assert.equal(res.result.saved, false, label);
    assert.equal(res.result.clearedRequest, false, label);
    assert.equal(opens, 1, label);
    assert.equal(closes, 1, label);
    assert.equal(res.result.rest.kind, CASE_REFUSED, label);
    assert.equal(Date.parse(res.result.rest.until) - Date.parse(nowIso), REFUSED_REST_BASE_MS, label);
    assert.equal(readLinkedInAccess(h, { now: nowIso, timeZone: 'UTC' }).pageLoads.used, 1, label);
    assert.equal(listRequestedDetailJobs(h).count, 1, label);
  }

  // 9. Unreadable job page (no-description): records descriptionFailedAt/Reason, exit 1, keeps detailRequestedAt
  {
    const h = makeEligibleHome();
    requestDetailJobs(h, ['linkedin:4200001201'], { now: '2026-12-03T08:00:00.000Z' });
    const res = await readSingleLinkedInDetail({
      home: h,
      jobId: 'linkedin:4200001201',
      agentBrowserVersion: '0.38.1',
      checkReachable: okReach,
      browserFactory: () => makeDiscoverBrowser({ jobPages: { '4200001201': { html: '<div>no description</div>' } } }),
      sleep: async () => {},
      random: () => 0,
      clock: () => new Date('2026-12-03T10:00:00.000Z'),
      timeZone: 'UTC',
    });
    assert.equal(res.exitCode, EXIT_CODES.failed);
    assert.equal(res.result.outcome, 'failed');
    assert.equal(res.result.failure, 'no-description');
    assert.equal(res.result.clearedRequest, false);
    const saved = readDocument(h, 'jobs').jobs['linkedin:4200001201'];
    assert.equal(saved.descriptionFailedReason, 'no-description');
    assert.equal(saved.descriptionFailedAt, '2026-12-03T10:00:00.000Z');
    assert.equal(listRequestedDetailJobs(h).count, 1);
  }

  // 10. Browser locks: refused while .discover-lock/ or .apply-lock/ is active, opening nothing
  {
    const hDisc = makeEligibleHome();
    const discLockDir = join(hDisc, DISCOVER_LOCK_DIR);
    mkdirSync(discLockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(discLockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-12-03T09:59:00.000Z' }));
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hDisc,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('discover-lock'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /Another discovery run is in progress/.test(err.message),
    );
    rmSync(discLockDir, { recursive: true, force: true });

    const hApply = makeEligibleHome();
    acquireApplyLock(hApply, 'linkedin:4200001201');
    await assert.rejects(
      () =>
        readSingleLinkedInDetail({
          home: hApply,
          jobId: 'linkedin:4200001201',
          agentBrowserVersion: '0.38.1',
          checkReachable: okReach,
          browserFactory: neverOpenFactory('apply-lock'),
          clock: () => new Date('2026-12-03T10:00:00.000Z'),
          timeZone: 'UTC',
        }),
      (err) => err instanceof UserError && /An application for/.test(err.message),
    );
    releaseApplyLock(hApply, 'linkedin:4200001201');
  }
});
