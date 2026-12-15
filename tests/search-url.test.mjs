import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSearchUrl, buildSearchUrls, droppedFilters, keywordQuery, parseSearchUrl } from '../scripts/lib/search-url.mjs';
import { UserError } from '../scripts/lib/store.mjs';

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
  assert.equal(targets[0].geoId, null);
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

test('buildSearchUrl includes a location geoId after keywords and keeps string locations compatible', () => {
  const search = { keywords: ['Flutter'], workTypes: [], seniority: [], postedWithin: 'week' };
  const withGeo = buildSearchUrl(search, { name: 'Vietnam', geoId: '104195383' });
  assert.deepEqual([...new URL(withGeo).searchParams.keys()].slice(0, 4), ['keywords', 'geoId', 'location', 'f_TPR']);
  assert.equal(new URL(withGeo).searchParams.get('geoId'), '104195383');
  const withoutGeo = new URL(buildSearchUrl(search, 'Vietnam'));
  assert.equal(withoutGeo.searchParams.has('geoId'), false);
});

test('buildSearchUrls keeps the location name and geoId in each target', () => {
  const targets = buildSearchUrls({
    search: { keywords: ['Flutter'], locations: [{ name: 'Vietnam', geoId: '104195383' }], postedWithin: 'week' },
  });
  assert.deepEqual({ location: targets[0].location, geoId: targets[0].geoId }, { location: 'Vietnam', geoId: '104195383' });
});

test('parseSearchUrl maps LinkedIn search terms and filters', () => {
  assert.deepEqual(
    parseSearchUrl('https://www.linkedin.com/jobs/search/?keywords=Flutter%20OR%20%22iOS%20developer%22&geoId=104195383&location=Vietnam&f_TPR=r604800&f_WT=2%2C3&f_E=4&sortBy=DD&f_AL=true'),
    {
      keywords: ['Flutter', 'iOS developer'],
      location: { name: 'Vietnam', geoId: '104195383' },
      workTypes: ['remote', 'hybrid'],
      seniority: ['mid-senior'],
      postedWithin: 'week',
      easyApplyOnly: true,
      ignored: [],
    },
  );
});

test('parseSearchUrl accepts redirected result URLs and missing location names', () => {
  assert.deepEqual(
    parseSearchUrl('https://www.linkedin.com/jobs/search-results/?currentJobId=4488625975&keywords=%22Flutter%22&f_TPR=r2592000'),
    {
      keywords: ['Flutter'],
      location: { name: null, geoId: null },
      workTypes: [],
      seniority: [],
      postedWithin: 'month',
      easyApplyOnly: false,
      ignored: [],
    },
  );
  assert.deepEqual(
    parseSearchUrl('https://www.linkedin.com/jobs/search-results/?keywords=Flutter&geoId=104195383').location,
    { name: null, geoId: '104195383' },
  );
  assert.equal(parseSearchUrl('https://www.linkedin.com/jobs/search/?geoId=12ab').location.geoId, null);
});

test('parseSearchUrl round trips supported search filters', () => {
  const search = { keywords: ['Flutter', 'iOS developer'], workTypes: ['remote', 'hybrid'], seniority: ['mid-senior'], postedWithin: 'week' };
  const parsed = parseSearchUrl(buildSearchUrl(search, { name: 'Ho Chi Minh City', geoId: '102267004' }));
  assert.deepEqual(parsed.keywords, search.keywords);
  assert.deepEqual(parsed.location, { name: 'Ho Chi Minh City', geoId: '102267004' });
  assert.deepEqual(parsed.workTypes, search.workTypes);
  assert.deepEqual(parsed.seniority, search.seniority);
  assert.equal(parsed.postedWithin, search.postedWithin);
  assert.equal(parsed.easyApplyOnly, false);
  assert.equal(parseSearchUrl(buildSearchUrl({ ...search, easyApplyOnly: true }, 'Ho Chi Minh City')).easyApplyOnly, true);
});

test('buildSearchUrl sends the Easy Apply filter only when the profile asks for it', () => {
  const base = { keywords: ['Mobile'], postedWithin: 'week' };
  assert.equal(new URL(buildSearchUrl(base, 'Vietnam')).searchParams.has('f_AL'), false);
  assert.equal(new URL(buildSearchUrl({ ...base, easyApplyOnly: false }, 'Vietnam')).searchParams.has('f_AL'), false);
  assert.equal(new URL(buildSearchUrl({ ...base, easyApplyOnly: true }, 'Vietnam')).searchParams.get('f_AL'), 'true');
});

test('parseSearchUrl rejects non-LinkedIn job search URLs', () => {
  for (const raw of [
    'not a url',
    'http://www.linkedin.com/jobs/search/?keywords=x',
    'https://evil.example/jobs/search/?keywords=x',
    'https://www.linkedin.com.evil.example/jobs/search/',
    'https://www.linkedin.com/feed/',
  ]) {
    assert.throws(() => parseSearchUrl(raw), UserError);
  }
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

test('droppedFilters names each requested work type or seniority filter the final address no longer carries', () => {
  const asked = 'https://www.linkedin.com/jobs/search/?keywords=%22Flutter%22&location=Singapore&f_WT=2&f_E=4&sortBy=DD';
  assert.deepEqual(droppedFilters(asked, asked), []);
  assert.deepEqual(droppedFilters(asked, 'https://www.linkedin.com/jobs/search-results/?keywords=%22Flutter%22&location=Singapore'), ['workType', 'seniority']);
  assert.deepEqual(droppedFilters(asked, 'https://www.linkedin.com/jobs/search-results/?keywords=%22Flutter%22&f_E=4'), ['workType']);
  assert.deepEqual(droppedFilters(asked, 'https://www.linkedin.com/jobs/search-results/?f_WT=3%2C2&f_E=4'), []);
  assert.deepEqual(droppedFilters('https://www.linkedin.com/jobs/search/?keywords=a', 'https://www.linkedin.com/jobs/search-results/'), []);
  assert.deepEqual(droppedFilters(asked, null), []);
});
