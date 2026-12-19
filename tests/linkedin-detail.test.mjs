import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DETAIL_BUDGET_MS, DETAIL_FAILURE_REASONS, DETAIL_MIN_DELAY_MS, DETAIL_READ_SCRIPT, DETAIL_SETTLE_MS, classifyLinkedInDetailRun, detailCandidates, externalApplyUrl, parseJobPage, pickDetailJobs, readLinkedInDetails } from '../scripts/lib/linkedin-detail.mjs';
import { finishRun, newRunSummary } from '../scripts/lib/discover.mjs';
import { LINKEDIN_DETAIL_DEFAULT, LINKEDIN_DETAIL_MAX, LINKEDIN_DETAIL_SPARE, linkedinDetailLimit, linkedinDetailToday, normalizeCompanyName, setLinkedinDetail, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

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
  const sent = (jobId, localDate, submittedAt = `${localDate}T01:00:00.000Z`) => ({ jobId, mode: 'assisted', submittedAt, localDate });

  const capZero = linkedinDetailToday({ config: cfg(0, 10), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(capZero.limit, 0);
  assert.equal(capZero.spare, 3);
  assert.match(capZero.reason, /daily cap is 0/);

  const usedUp = linkedinDetailToday({ config: cfg(2, 10), applications: { applications: [sent('greenhouse:1', '2026-12-12'), sent('greenhouse:2', '2026-12-12')] }, pending: null, now, timeZone });
  assert.equal(usedUp.limit, 0);
  assert.match(usedUp.reason, /used up/);

  const oneSent = linkedinDetailToday({ config: cfg(2, 10), applications: { applications: [sent('greenhouse:1', '2026-12-12')] }, pending: null, now, timeZone });
  assert.equal(oneSent.limit, 4);
  assert.equal(oneSent.reason, null);

  const freshTen = linkedinDetailToday({ config: cfg(10, 10), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(freshTen.limit, 10);
  assert.equal(freshTen.reason, null);

  const lowerPerRun = linkedinDetailToday({ config: cfg(10, 2), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(lowerPerRun.limit, 2);
  assert.equal(lowerPerRun.reason, null);

  const detailOff = linkedinDetailToday({ config: cfg(0, 0), applications: { applications: [] }, pending: null, now, timeZone });
  assert.equal(detailOff.limit, 0);
  assert.equal(detailOff.reason, null);

  const yesterday = linkedinDetailToday({ config: cfg(1, 10), applications: { applications: [sent('greenhouse:1', '2026-12-11')] }, pending: null, now, timeZone });
  assert.equal(yesterday.limit, 4);

  const pendingCounts = linkedinDetailToday({ config: cfg(1, 10), applications: { applications: [] }, pending: { pending: [sent('greenhouse:1', '2026-12-12')] }, now, timeZone });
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
