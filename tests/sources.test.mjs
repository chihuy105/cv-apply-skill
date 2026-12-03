import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JOB_SOURCES, canonicalJobUrl, identifyJobUrl } from '../scripts/lib/sources.mjs';
import { UserError } from '../scripts/lib/store.mjs';

test('JOB_SOURCES lists linkedin and manual', () => {
  assert.deepEqual(JOB_SOURCES, ['linkedin', 'manual']);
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
