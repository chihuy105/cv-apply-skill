import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateWorkTypeLimit, normalizeFirmLimits } from '../scripts/lib/firm-limits.mjs';
import { upsertProfile } from '../scripts/lib/settings.mjs';

function profile(search = {}) {
  return { id: 'ai', search: { workTypes: ['remote', 'hybrid', 'onsite'], firmLimits: { workType: true }, ...search } };
}

function check(job, search) {
  const p = profile(search);
  return evaluateWorkTypeLimit(job, p, normalizeFirmLimits(p));
}

test('on-site jobs are accepted only from the listed sites', () => {
  const search = { onsiteSources: ['itviec'] };
  assert.equal(check({ workType: 'onsite', source: 'itviec' }, search).status, 'pass');
  const other = check({ workType: 'onsite', source: 'linkedin' }, search);
  assert.equal(other.status, 'fail');
  assert.match(other.reason, /on-site jobs only from itviec/);
  assert.equal(check({ workType: 'remote', source: 'linkedin' }, search).status, 'pass');
  assert.equal(check({ workType: 'hybrid', source: 'linkedin' }, search).status, 'pass');
});

test('without onsiteSources every site is accepted for on-site jobs', () => {
  assert.equal(check({ workType: 'onsite', source: 'linkedin' }, {}).status, 'pass');
});

test('profile upsert keeps onsiteSources, lowercases it and needs onsite in workTypes', () => {
  const doc = { profiles: [] };
  const saved = upsertProfile(doc, { name: 'AI', description: 'AI jobs', keywords: ['AI'], cvId: 'cv-1', cvTitle: 'AI', search: { keywords: ['AI'], locations: ['Vietnam'], workTypes: ['remote', 'onsite'], onsiteSources: [' ITviec ', 'itviec'] } });
  assert.deepEqual(saved.search.onsiteSources, ['itviec']);
  assert.throws(() => upsertProfile({ profiles: [] }, { name: 'AI2', description: 'd', cvId: 'cv-2', cvTitle: 'AI', search: { keywords: ['AI'], locations: ['Vietnam'], workTypes: ['remote'], onsiteSources: ['itviec'] } }), /requires "onsite"/);
  assert.throws(() => upsertProfile({ profiles: [] }, { name: 'AI3', description: 'd', cvId: 'cv-3', cvTitle: 'AI', search: { keywords: ['AI'], locations: ['Vietnam'], workTypes: ['onsite'], onsiteSources: ['bad id'] } }), /job site id/);
});
