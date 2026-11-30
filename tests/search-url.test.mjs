import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSearchUrl, buildSearchUrls, keywordQuery } from '../scripts/lib/search-url.mjs';

test('buildSearchUrls expands locations and pages in order with expected parameters', () => {
  const profile = {
    search: {
      keywords: ['Flutter', 'iOS'],
      locations: ['Remote', 'Ho Chi Minh City'],
      workTypes: ['remote'],
      seniority: ['mid-senior'],
      postedWithin: 'week',
    },
  };
  const targets = buildSearchUrls(profile, { pages: 2 });
  assert.equal(targets.length, 4);
  assert.deepEqual(
    targets.map(({ location, page }) => ({ location, page })),
    [
      { location: 'Remote', page: 0 },
      { location: 'Remote', page: 1 },
      { location: 'Ho Chi Minh City', page: 0 },
      { location: 'Ho Chi Minh City', page: 1 },
    ],
  );

  const first = new URL(targets[0].url);
  assert.equal(`${first.origin}${first.pathname}`, 'https://www.linkedin.com/jobs/search/');
  assert.equal(first.searchParams.get('keywords'), '"Flutter" OR "iOS"');
  assert.equal(first.searchParams.get('location'), 'Remote');
  assert.equal(first.searchParams.get('f_TPR'), 'r604800');
  assert.equal(first.searchParams.get('f_WT'), '2');
  assert.equal(first.searchParams.get('f_E'), '4');
  assert.equal(first.searchParams.get('sortBy'), 'DD');
  assert.equal(first.searchParams.has('start'), false);

  const second = new URL(targets[1].url);
  assert.equal(second.searchParams.get('start'), '25');

  const third = new URL(targets[2].url);
  assert.equal(third.searchParams.get('location'), 'Ho Chi Minh City');
  assert.equal(third.searchParams.has('start'), false);

  const fourth = new URL(targets[3].url);
  assert.equal(fourth.searchParams.get('location'), 'Ho Chi Minh City');
  assert.equal(fourth.searchParams.get('start'), '25');
});

test('buildSearchUrl joins multiple workTypes and seniority codes', () => {
  const url = new URL(
    buildSearchUrl(
      {
        keywords: ['Mobile'],
        workTypes: ['onsite', 'hybrid'],
        seniority: ['entry', 'director'],
        postedWithin: 'week',
      },
      'Singapore',
    ),
  );
  assert.equal(url.searchParams.get('f_WT'), '1,3');
  assert.equal(url.searchParams.get('f_E'), '2,5');
});

test('buildSearchUrl omits empty workTypes and seniority and maps postedWithin codes', () => {
  const dayUrl = new URL(
    buildSearchUrl(
      {
        keywords: ['Mobile'],
        workTypes: [],
        seniority: [],
        postedWithin: 'day',
      },
      'Remote',
    ),
  );
  assert.equal(dayUrl.searchParams.has('f_WT'), false);
  assert.equal(dayUrl.searchParams.has('f_E'), false);
  assert.equal(dayUrl.searchParams.get('f_TPR'), 'r86400');

  const monthUrl = new URL(
    buildSearchUrl(
      {
        keywords: ['Mobile'],
        postedWithin: 'month',
      },
      'Remote',
    ),
  );
  assert.equal(monthUrl.searchParams.has('f_WT'), false);
  assert.equal(monthUrl.searchParams.has('f_E'), false);
  assert.equal(monthUrl.searchParams.get('f_TPR'), 'r2592000');
});

test('keywordQuery sanitizes quotes, collapses whitespace and drops blank keywords', () => {
  assert.equal(keywordQuery(['Senior "Flutter"', 'React   Native', '   ']), '"Senior Flutter" OR "React Native"');
});
