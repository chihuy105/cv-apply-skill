import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JOB_SOURCES, canonicalJobUrl, greenhouseRegionOfUrl, hashId, identifyJobUrl } from '../scripts/lib/sources.mjs';
import { jobKey } from '../scripts/lib/jobs.mjs';
import { UserError } from '../scripts/lib/store.mjs';

test('JOB_SOURCES lists linkedin, manual and the ATS sources', () => {
  assert.deepEqual(JOB_SOURCES, ['linkedin', 'manual', 'greenhouse', 'lever', 'ashby', 'itviec', 'topdev']);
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

test('identifyJobUrl keys TopDev job links by their trailing numeric id', () => {
  const expected = { source: 'topdev', sourceId: '2149151', url: 'https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151' };
  assert.deepEqual(identifyJobUrl('https://topdev.vn/detail-jobs/senior-software-engineer-example-tech-2149151?src=topdev_home&medium=superhotjobs'), expected);
  assert.throws(() => identifyJobUrl('https://topdev.vn/jobs/search?keyword=React'), UserError);
  assert.doesNotThrow(() => jobKey('itviec', hashId('senior-react-developer-example-tech-1234')));
  assert.doesNotThrow(() => jobKey('topdev', '2149151'));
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
