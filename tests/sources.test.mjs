import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildMcpPayload, listApplications, listJobs } from '../scripts/lib/applications.mjs';
import {
  JOB_SOURCES,
  KNOWN_JOB_SOURCES,
  TOPDEV_CLOSED_MESSAGE,
  canonicalJobUrl,
  greenhouseRegionOfUrl,
  hashId,
  identifyJobUrl,
  isKnownJobSource,
  isRetiredSource,
  jobSiteOf,
  parseJobId,
  sourceLabel,
} from '../scripts/lib/sources.mjs';
import { jobKey, mergeJobs } from '../scripts/lib/jobs.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { UserError, initHome, updateDocument } from '../scripts/lib/store.mjs';

test('JOB_SOURCES lists active sources and KNOWN_JOB_SOURCES retains retired TopDev', () => {
  assert.deepEqual(JOB_SOURCES, ['linkedin', 'manual', 'greenhouse', 'lever', 'ashby', 'itviec']);
  assert.equal(KNOWN_JOB_SOURCES.includes('topdev'), true);
  assert.equal(isKnownJobSource('topdev'), true);
  assert.equal(isRetiredSource('topdev'), true);
  assert.equal(sourceLabel('topdev'), 'TopDev');
});

test('identifyJobUrl keys ITviec job links by a hash of their slug', () => {
  const slug = 'senior-react-developer-example-tech-1234';
  const expected = { source: 'itviec', sourceId: hashId(slug), url: `https://itviec.com/it-jobs/${slug}` };
  for (const raw of [
    `https://itviec.com/it-jobs/${slug}?lab_feature=preview_jd_page`,
    `https://itviec.com/it-jobs/react?job_selected=${slug}`,
    `https://www.itviec.com/it-jobs/${slug}`,
  ]) assert.deepEqual(identifyJobUrl(raw), expected, raw);
  assert.match(expected.sourceId, /^[0-9a-f]{20}$/);
  const longSlug = `senior-${'software-engineer-'.repeat(4)}example-tech-1234`;
  assert.equal(identifyJobUrl(`https://itviec.com/it-jobs/${longSlug}`).sourceId, hashId(longSlug));
  for (const raw of ['https://itviec.com/it-jobs/react', 'https://itviec.com/companies/example-tech']) {
    assert.throws(() => identifyJobUrl(raw), (err) => err instanceof UserError && err.message.includes('https://itviec.com/it-jobs/<job-name>-<number>'), raw);
  }
});

test('identifyJobUrl rejects TopDev links while keeping lookalikes manual and legacy id helpers compatible', () => {
  for (const raw of [
    'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151?src=topdev_home',
    'https://www.topdev.vn/jobs/search?keyword=React',
    'https://jobs.topdev.vn/role-123',
    'http://topdev.vn/',
  ]) {
    assert.throws(
      () => identifyJobUrl(raw),
      (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
      raw,
    );
  }
  for (const raw of [
    'https://evil-topdev.vn/detail-jobs/a-12345',
    'https://topdev.vn.evil.example/detail-jobs/a-12345',
  ]) {
    assert.equal(identifyJobUrl(raw).source, 'manual', raw);
  }
  assert.throws(() => jobKey('topdev', '2149151'), Error);
  assert.doesNotThrow(() => jobKey('itviec', hashId('senior-react-developer-example-tech-1234')));
  assert.deepEqual(parseJobId('topdev:2149151'), { source: 'topdev', sourceId: '2149151' });
  assert.deepEqual(
    jobSiteOf({ source: 'topdev', url: 'https://topdev.vn/detail-jobs/old-2149151' }),
    { site: 'topdev', siteLabel: 'TopDev' },
  );
});

test('identifyJobUrl keys LinkedIn job links by their job id', () => {
  for (const raw of [
    'https://www.linkedin.com/jobs/view/4012345678/',
    'https://www.linkedin.com/jobs/view/4012345678',
    'https://linkedin.com/jobs/view/senior-flutter-engineer-at-acme-4012345678/?trk=public_jobs&refId=abc',
    'https://vn.linkedin.com/jobs/view/4012345678?utm_source=share',
    'https://www.linkedin.com/comm/jobs/view/4012345678/',
    'https://www.linkedin.com/jobs/search-results/?currentJobId=4012345678&keywords=flutter',
    'https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4012345678',
  ]) {
    assert.deepEqual(identifyJobUrl(raw), { source: 'linkedin', sourceId: '4012345678', url: 'https://www.linkedin.com/jobs/view/4012345678/' }, raw);
  }
});

test('identifyJobUrl rejects LinkedIn links that are not job links', () => {
  for (const raw of ['https://www.linkedin.com/feed/', 'https://www.linkedin.com/jobs/search/?keywords=flutter', 'https://www.linkedin.com/company/acme/']) {
    assert.throws(() => identifyJobUrl(raw), (err) => err instanceof UserError && /not a job link/.test(err.message), raw);
  }
});

test('identifyJobUrl keys other links by a hash of the canonical link', () => {
  const plain = identifyJobUrl('https://careers.example.com/jobs/123?b=2&a=1');
  assert.equal(plain.source, 'manual');
  assert.match(plain.sourceId, /^[0-9a-f]{20}$/);
  assert.equal(plain.url, 'https://careers.example.com/jobs/123?a=1&b=2');
  assert.deepEqual(identifyJobUrl('  HTTPS://Careers.Example.com/jobs/123?utm_source=x&b=2&gclid=y&a=1#apply  '), plain);
  assert.notEqual(identifyJobUrl('https://careers.example.com/jobs/124').sourceId, plain.sourceId);
  const routedA = identifyJobUrl('https://example.com/careers#/jobs/123');
  const routedB = identifyJobUrl('https://example.com/careers#/jobs/456');
  assert.notEqual(routedA.sourceId, routedB.sourceId);
  assert.equal(routedA.url, 'https://example.com/careers#/jobs/123');
  assert.notEqual(identifyJobUrl('https://example.com/jobs?ref=123').sourceId, identifyJobUrl('https://example.com/jobs?ref=456').sourceId);
  assert.notEqual(identifyJobUrl('https://evil-linkedin.com/jobs/view/4012345678/').source, 'linkedin');
});

test('canonicalJobUrl rejects bad links', () => {
  for (const raw of ['', '   ', 'not a url', 'ftp://example.com/job', 'javascript:alert(1)', 'https://user:pass@example.com/job', `https://example.com/${'a'.repeat(2000)}`, 42, null]) {
    assert.throws(() => canonicalJobUrl(raw), UserError, String(raw).slice(0, 40));
  }
});

test('identifyJobUrl keys Greenhouse, Lever and Ashby job links by the provider job id and keeps the board', () => {
  const lever = 'ad208490-4052-4f91-a57e-433f2d1e484b';
  const ashby = '34413f8d-26bf-4bbc-8ade-eb309a0e2245';
  const cases = [
    ['https://boards.greenhouse.io/acme/jobs/8172510', { source: 'greenhouse', sourceId: '8172510', board: 'acme', url: 'https://boards.greenhouse.io/acme/jobs/8172510' }],
    ['https://job-boards.greenhouse.io/acme/jobs/8172510/?gh_src=abc&utm_source=x', { source: 'greenhouse', sourceId: '8172510', board: 'acme', url: 'https://job-boards.greenhouse.io/acme/jobs/8172510' }],
    ['https://job-boards.greenhouse.io/embed/job_app?for=acme&token=8172510', { source: 'greenhouse', sourceId: '8172510', board: 'acme', url: 'https://job-boards.greenhouse.io/acme/jobs/8172510' }],
    ['https://boards.greenhouse.io/embed/job_app?token=8172510', { source: 'greenhouse', sourceId: '8172510', board: null, url: 'https://boards.greenhouse.io/embed/job_app?token=8172510' }],
    ['https://job-boards.eu.greenhouse.io/acme/jobs/4400123', { source: 'greenhouse', sourceId: '4400123', board: 'acme', url: 'https://job-boards.eu.greenhouse.io/acme/jobs/4400123' }],
    ['https://boards.eu.greenhouse.io/acme/jobs/4400123?gh_src=x', { source: 'greenhouse', sourceId: '4400123', board: 'acme', url: 'https://boards.eu.greenhouse.io/acme/jobs/4400123' }],
    ['https://job-boards.eu.greenhouse.io/embed/job_app?for=acme&token=4400123', { source: 'greenhouse', sourceId: '4400123', board: 'acme', url: 'https://job-boards.eu.greenhouse.io/acme/jobs/4400123' }],
    ['https://careers.acme.example/jobs/search?gh_jid=8172510&utm_medium=x', { source: 'greenhouse', sourceId: '8172510', board: null, url: 'https://careers.acme.example/jobs/search?gh_jid=8172510' }],
    [`https://jobs.lever.co/acme/${lever.toUpperCase()}/apply?lever-source=LinkedIn`, { source: 'lever', sourceId: lever, board: 'acme', url: `https://jobs.lever.co/acme/${lever}` }],
    [`https://jobs.eu.lever.co/acme/${lever}/`, { source: 'lever', sourceId: lever, board: 'acme', url: `https://jobs.eu.lever.co/acme/${lever}` }],
    [`https://jobs.ashbyhq.com/Acme/${ashby}/application?utm_source=x`, { source: 'ashby', sourceId: ashby, board: 'Acme', url: `https://jobs.ashbyhq.com/Acme/${ashby}` }],
    [`https://JOBS.ASHBYHQ.COM/acme/${ashby}`, { source: 'ashby', sourceId: ashby, board: 'acme', url: `https://jobs.ashbyhq.com/acme/${ashby}` }],
  ];
  for (const [raw, expected] of cases) assert.deepEqual(identifyJobUrl(raw), expected, raw);
});

test('identifyJobUrl rejects Greenhouse, Lever and Ashby links that are not one job', () => {
  for (const raw of [
    'https://boards.greenhouse.io/acme',
    'https://job-boards.greenhouse.io/acme/jobs/abc',
    'https://boards.greenhouse.io/embed/job_app?for=acme',
    'https://jobs.lever.co/acme',
    'https://jobs.lever.co/acme/not-a-uuid',
    'https://jobs.ashbyhq.com/acme',
    'https://jobs.ashbyhq.com/acme/34413f8d-26bf-4bbc-8ade-eb309a0e2245/extra',
  ]) {
    assert.throws(() => identifyJobUrl(raw), (err) => err instanceof UserError && /not a job link; use the job's own link/.test(err.message), raw);
  }
});

test('identifyJobUrl keeps lookalike hosts and non-numeric gh_jid links under manual', () => {
  for (const raw of [
    'https://jobs.lever.co.evil.example/acme/ad208490-4052-4f91-a57e-433f2d1e484b',
    'https://evil-greenhouse.io/acme/jobs/8172510',
    'https://greenhouse.io.example.com/acme/jobs/8172510',
    'https://job-boards.eu.greenhouse.io.evil.example/acme/jobs/8172510',
    'https://eu.greenhouse.io/acme/jobs/8172510',
    'https://careers.acme.example/jobs?gh_jid=abc',
    'http://constructor/acme/jobs/1',
  ]) {
    const identity = identifyJobUrl(raw);
    assert.equal(identity.source, 'manual', raw);
    assert.equal('board' in identity, false, raw);
  }
});

test('greenhouseRegionOfUrl names the region only for exact Greenhouse job page hosts over https', () => {
  assert.equal(greenhouseRegionOfUrl('https://job-boards.greenhouse.io/acme/jobs/1'), 'us');
  assert.equal(greenhouseRegionOfUrl('https://boards.greenhouse.io/acme/jobs/1'), 'us');
  assert.equal(greenhouseRegionOfUrl('https://job-boards.eu.greenhouse.io/acme/jobs/1'), 'eu');
  assert.equal(greenhouseRegionOfUrl('https://boards.eu.greenhouse.io/acme/jobs/1'), 'eu');
  for (const raw of [
    'http://job-boards.eu.greenhouse.io/acme/jobs/1',
    'https://job-boards.eu.greenhouse.io.evil.example/acme/jobs/1',
    'https://eu.greenhouse.io/acme/jobs/1',
    'https://user@job-boards.eu.greenhouse.io/acme/jobs/1',
    'https://job-boards.eu.greenhouse.io:8443/acme/jobs/1',
    'https://careers.example.com/jobs?gh_jid=1',
    'not a url',
    undefined,
    null,
  ]) {
    assert.equal(greenhouseRegionOfUrl(raw), null, String(raw));
  }
});

test('legacy TopDev jobs and applications remain readable, listable, dedupable, and MCP-syncable while new TopDev URLs are rejected', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cva-legacy-topdev-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  const now = '2026-12-10T10:00:00.000Z';

  assert.throws(
    () => addManualJob(home, {
      url: 'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151',
      title: 'Senior Software Engineer',
      company: 'Example Tech',
      location: 'Ho Chi Minh City',
    }, { now }),
    (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
  );

  const legacyJob = {
    id: 'topdev:2149151',
    source: 'topdev',
    sourceId: '2149151',
    url: 'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151',
    title: 'Senior Software Engineer',
    company: 'Example Tech',
    location: 'Ho Chi Minh City',
    workType: 'hybrid',
    status: 'new',
    firstSeenAt: now,
    lastSeenAt: now,
    profileIds: ['backend'],
  };
  const legacyApp = {
    jobId: 'topdev:2149151',
    source: 'topdev',
    title: 'Senior Software Engineer',
    company: 'Example Tech',
    location: 'Ho Chi Minh City',
    url: 'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151?utm_source=x',
    status: 'applied',
    appliedDate: '2026-12-09',
    submittedAt: '2026-12-09T08:00:00.000Z',
  };

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[legacyJob.id] = legacyJob;
  });
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push(legacyApp);
  });

  const jobsRawBefore = readFileSync(join(home, 'jobs.json'), 'utf8');
  const appsRawBefore = readFileSync(join(home, 'applications.json'), 'utf8');

  const listedJobs = listJobs(home, { now });
  assert.equal(listedJobs.jobs.length, 1);
  assert.equal(listedJobs.jobs[0].id, 'topdev:2149151');
  assert.equal(listedJobs.jobs[0].source, 'topdev');
  assert.equal(listedJobs.jobs[0].site, 'topdev');
  assert.equal(listedJobs.jobs[0].siteLabel, 'TopDev');

  const listedApps = listApplications(home);
  assert.equal(listedApps.applications.length, 1);
  assert.equal(listedApps.applications[0].jobId, 'topdev:2149151');
  assert.equal(listedApps.applications[0].source, 'topdev');
  assert.equal(listedApps.applications[0].site, 'topdev');
  assert.equal(listedApps.applications[0].siteLabel, 'TopDev');

  const mcp = buildMcpPayload(legacyApp, legacyJob);
  assert.equal(mcp.source, 'topdev');
  assert.equal(mcp.externalJobKey, 'topdev:2149151');
  assert.equal(mcp.jobUrl, 'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151');

  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), jobsRawBefore);
  assert.equal(readFileSync(join(home, 'applications.json'), 'utf8'), appsRawBefore);

  const dupManual = addManualJob(home, {
    url: 'https://careers.example.com/jobs/senior-software-engineer',
    title: 'Senior Software Engineer',
    company: 'Example Tech',
    location: 'Ho Chi Minh City',
  }, { now });
  assert.equal(dupManual.outcome, 'duplicate');
  assert.equal(dupManual.duplicateOf, 'topdev:2149151');

  const mergeResult = mergeJobs(
    { schemaVersion: 1, jobs: { [legacyJob.id]: { ...legacyJob } } },
    [{
      profileId: 'backend',
      card: {
        id: '999888',
        source: 'greenhouse',
        sourceId: '999888',
        url: 'https://job-boards.greenhouse.io/exampletech/jobs/999888',
        title: 'Senior Software Engineer',
        company: 'Example Tech',
        location: 'Ho Chi Minh City',
      },
    }],
    { now },
  );
  assert.equal(mergeResult.outcomes[0].outcome, 'repost');
  assert.equal(mergeResult.outcomes[0].repostOf, 'topdev:2149151');
});
