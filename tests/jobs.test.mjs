import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formatRunMarkdown, jobKey, locationHonoured, mergeJobs, normalizeTitle, parseSearchResults, placeMatches } from '../scripts/lib/jobs.mjs';

const fixture = readFileSync(new URL('./fixtures/linkedin-search-cards.html', import.meta.url), 'utf8');
const liveFixture = readFileSync(new URL('./fixtures/linkedin-search-results-live.html', import.meta.url), 'utf8');
const emptyFixture = readFileSync(new URL('./fixtures/linkedin-search-results-empty.html', import.meta.url), 'utf8');

test('parseSearchResults extracts cards and incomplete ids from synthetic fixture', () => {
  const parsed = parseSearchResults(fixture);
  assert.deepEqual(
    parsed.cards.map((card) => card.id),
    ['4100000001', '4100000002', '4100000003', '4100000004', '4100000006'],
  );
  assert.deepEqual(parsed.incomplete, ['4100000005']);
  assert.equal(parsed.emptyMarker, false);

  assert.deepEqual(parsed.cards[0], {
    id: '4100000001',
    source: 'linkedin',
    url: 'https://www.linkedin.com/jobs/view/4100000001/',
    title: 'Senior Flutter Engineer',
    company: 'Northwind Labs',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'hybrid',
    postedAt: '2026-11-28',
    easyApply: true,
  });

  assert.deepEqual(parsed.cards[1], {
    id: '4100000002',
    source: 'linkedin',
    url: 'https://www.linkedin.com/jobs/view/4100000002/',
    title: 'React Native Developer \u2013 Payments',
    company: 'Smith & Kline Digital',
    location: 'United States',
    workType: 'remote',
    postedAt: null,
    easyApply: null,
  });

  assert.equal(parsed.cards[2].company, 'Contoso Ltd');
  assert.equal(parsed.cards[2].location, 'Singapore');
  assert.equal(parsed.cards[2].workType, 'onsite');

  assert.equal(parsed.cards[3].title, 'Staff Mobile Engineer');
  assert.equal(parsed.cards[3].company, 'Fabrikam');
  assert.equal(parsed.cards[3].location, 'Berlin, Germany');
  assert.equal(parsed.cards[3].workType, null);

  assert.equal(parsed.cards[4].title, 'Senior iOS Engineer');
  assert.equal(parsed.cards[4].company, 'Tailspin Toys');
  assert.equal(parsed.cards[4].location, 'London, England, United Kingdom');
  assert.equal(parsed.cards[4].postedAt, '2026-11-29');
  assert.equal(parsed.cards[4].url, 'https://www.linkedin.com/jobs/view/4100000006/');
});

test('parseSearchResults detects empty marker and handles empty input', () => {
  const noResults = parseSearchResults('<div class="jobs-search-no-results-banner"><h2>No matching jobs found.</h2></div>');
  assert.deepEqual(noResults.cards, []);
  assert.deepEqual(noResults.incomplete, []);
  assert.equal(noResults.emptyMarker, true);

  const blank = parseSearchResults('');
  assert.deepEqual(blank.cards, []);
  assert.deepEqual(blank.incomplete, []);
  assert.equal(blank.emptyMarker, false);
});

test('parseSearchResults caps title length at 300 and strips control characters', () => {
  const longRaw = `${'a'.repeat(400)}\u0007`;
  const html = `<li data-occludable-job-id="4100000099"><a href="/jobs/view/4100000099/"><strong>${longRaw}</strong></a></li>`;
  const parsed = parseSearchResults(html);
  assert.equal(parsed.cards.length, 1);
  assert.equal(parsed.cards[0].title.length, 300);
  assert.equal(parsed.cards[0].title.includes('\u0007'), false);
  assert.equal(parsed.cards[0].title, 'a'.repeat(300));
});

test('normalizeTitle normalizes text and handles null', () => {
  assert.equal(normalizeTitle('Senior Flutter Engineer (Remote)!'), 'senior flutter engineer remote');
  assert.equal(normalizeTitle(null), null);
});

test('mergeJobs inserts new jobs, skips blocklisted companies and updates existing jobs', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  const firstNow = '2026-11-30T00:00:00.000Z';
  const result = mergeJobs(
    doc,
    cards.map((card) => ({ profileId: 'mobile', card })),
    { now: firstNow, blocklist: ['  contoso   LTD '] },
  );

  assert.equal(doc.jobs['linkedin:4100000003'], undefined);
  assert.deepEqual(
    result.outcomes.find((item) => item.id === 'linkedin:4100000003'),
    { profileId: 'mobile', id: 'linkedin:4100000003', outcome: 'blocked' },
  );
  assert.deepEqual(doc.jobs['linkedin:4100000001'], {
    id: 'linkedin:4100000001',
    source: 'linkedin',
    sourceId: '4100000001',
    url: 'https://www.linkedin.com/jobs/view/4100000001/',
    title: 'Senior Flutter Engineer',
    normalizedTitle: 'senior flutter engineer',
    company: 'Northwind Labs',
    normalizedCompany: 'northwind labs',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'hybrid',
    postedAt: '2026-11-28',
    firstSeenAt: firstNow,
    lastSeenAt: firstNow,
    profileIds: ['mobile'],
    easyApply: true,
    applyUrl: null,
    status: 'new',
    score: null,
    bestProfileId: null,
    gaps: [],
    hidden: false,
  });
  assert.equal(result.newJobs.length, 4);
  assert.deepEqual(result.newJobs.map(({ id }) => id), [
    'linkedin:4100000001',
    'linkedin:4100000002',
    'linkedin:4100000004',
    'linkedin:4100000006',
  ]);

  doc.jobs['linkedin:4100000001'].status = 'potential';
  doc.jobs['linkedin:4100000001'].postedAt = null;
  const secondNow = '2026-12-01T00:00:00.000Z';
  const second = mergeJobs(doc, [{ profileId: 'leader', card: cards[0] }], { now: secondNow });

  assert.equal(doc.jobs['linkedin:4100000001'].firstSeenAt, firstNow);
  assert.equal(doc.jobs['linkedin:4100000001'].lastSeenAt, secondNow);
  assert.deepEqual(doc.jobs['linkedin:4100000001'].profileIds, ['mobile', 'leader']);
  assert.equal(doc.jobs['linkedin:4100000001'].status, 'potential');
  assert.equal(doc.jobs['linkedin:4100000001'].postedAt, '2026-11-28');
  assert.deepEqual(second.outcomes, [{ profileId: 'leader', id: 'linkedin:4100000001', outcome: 'seen-again' }]);
  assert.deepEqual(second.newJobs, []);
});

test('mergeJobs deduplicates the same card found by two profiles in one call', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  const result = mergeJobs(
    doc,
    [
      { profileId: 'mobile', card: cards[0] },
      { profileId: 'leader', card: cards[0] },
    ],
    { now: '2026-11-30T00:00:00.000Z' },
  );
  assert.equal(Object.keys(doc.jobs).length, 1);
  assert.deepEqual(doc.jobs['linkedin:4100000001'].profileIds, ['mobile', 'leader']);
  assert.deepEqual(result.outcomes, [
    { profileId: 'mobile', id: 'linkedin:4100000001', outcome: 'new' },
    { profileId: 'leader', id: 'linkedin:4100000001', outcome: 'seen-again' },
  ]);
  assert.equal(result.newJobs.length, 1);
  assert.deepEqual(result.newJobs[0].profileIds, ['mobile', 'leader']);
});

test('formatRunMarkdown renders stopped outcome and new jobs list', () => {
  const markdown = formatRunMarkdown({
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'stopped',
    stop: { state: 'checkpoint', reason: 'LinkedIn is showing a security checkpoint.' },
    profiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        searches: [{ location: 'Remote', page: 0, recognised: true }],
        found: 1,
        new: 1,
        seenAgain: 0,
        blocked: 0,
      },
    ],
    newJobs: [
      {
        id: 'linkedin:4100000001',
        title: 'Senior Flutter Engineer',
        company: 'Northwind Labs',
        location: 'Ho Chi Minh City, Vietnam',
        url: 'https://www.linkedin.com/jobs/view/4100000001/',
        profileIds: ['mobile'],
      },
    ],
  });
  assert.ok(markdown.includes('Outcome: stopped (checkpoint).'));
  assert.ok(markdown.includes('- Senior Flutter Engineer - Northwind Labs - Ho Chi Minh City, Vietnam: https://www.linkedin.com/jobs/view/4100000001/'));
});

test('parseSearchResults extracts cards from live search-results fixture', () => {
  const parsed = parseSearchResults(liveFixture);
  assert.equal(parsed.cards.length, 6);
  assert.deepEqual(parsed.incomplete, []);
  assert.equal(parsed.emptyMarker, false);
  assert.deepEqual(
    parsed.cards.map(({ id, source, title, company, location, workType }) => ({ id, source, title, company, location, workType })),
    [
      { id: '4488625975', source: 'linkedin', title: 'Sr. Flutter Engineer', company: 'Telna', location: 'Ontario, Canada', workType: 'hybrid' },
      {
        id: '4493486504',
        source: 'linkedin',
        title: 'Senior Mobile Developer | D\u00e9veloppeur\u00b7euse mobile senior',
        company: 'Jesta I.S.',
        location: 'Montreal, QC',
        workType: 'hybrid',
      },
      { id: '4491844981', source: 'linkedin', title: 'Full-stack Software Engineer - Canada', company: 'McAfee', location: 'Ontario, Canada', workType: 'onsite' },
      { id: '4492589978', source: 'linkedin', title: 'Full-stack Software Engineer - Canada', company: 'McAfee', location: 'Waterloo, ON', workType: 'onsite' },
      {
        id: '4411805967',
        source: 'linkedin',
        title: 'Concepteur(trice) logiciel - Flutter/Dart',
        company: 'EXFO',
        location: 'Montreal, QC',
        workType: 'hybrid',
      },
      { id: '4494456061', source: 'linkedin', title: 'Software Designer', company: 'EXFO', location: 'Qu\u00e9bec, QC', workType: null },
    ],
  );
  assert.equal(parsed.cards[0].easyApply, true);
  assert.equal(parsed.cards[1].easyApply, null);
  assert.equal(parsed.cards[4].easyApply, true);
});

test('jobKey validates and namespaces job source ids', () => {
  assert.equal(jobKey('linkedin', '4012345678'), 'linkedin:4012345678');
  for (const [source, sourceId] of [['indeed', '1'], ['linkedin', ''], ['linkedin', 'a:b'], ['linkedin', 42]]) {
    assert.throws(() => jobKey(source, sourceId), Error);
  }
});

test('mergeJobs rejects cards without an explicit source', () => {
  const { cards } = parseSearchResults(fixture);
  const card = { ...cards[0] };
  delete card.source;
  assert.throws(() => mergeJobs({ jobs: {} }, [{ profileId: 'mobile', card }], { now: '2026-11-30T00:00:00.000Z' }), Error);
});

test('parseSearchResults detects empty marker on live empty search-results fixture', () => {
  const parsed = parseSearchResults(emptyFixture);
  assert.deepEqual(parsed.cards, []);
  assert.equal(parsed.emptyMarker, true);
});

test('parseSearchResults reads aria-label Location filter when present', () => {
  assert.equal(parseSearchResults('<div role="button" aria-label="Location Canada"></div>').locationFilter, 'Canada');
  assert.equal(parseSearchResults('<div>x</div>').locationFilter, null);
});

test('placeMatches and locationHonoured validate requested location against filter and cards', () => {
  assert.equal(placeMatches('Vietnam', 'Ho Chi Minh City, Vietnam'), true);
  assert.equal(placeMatches('Ho Chi Minh City', 'Ho Chi Minh City, Vietnam'), true);
  assert.equal(placeMatches('Vietnam', 'Canada'), false);
  assert.equal(placeMatches('Remote', 'Remote'), true);

  const liveCards = parseSearchResults(liveFixture).cards;
  assert.equal(locationHonoured('Vietnam', { locationFilter: null, cards: liveCards }), true);
  assert.equal(locationHonoured('Vietnam', { locationFilter: 'Canada', cards: liveCards }), false);
  assert.equal(
    locationHonoured('Vietnam', {
      locationFilter: 'Canada',
      cards: [{ location: 'Hanoi, Vietnam', workType: 'onsite' }],
    }),
    true,
  );
  assert.equal(
    locationHonoured('Remote', {
      locationFilter: 'Canada',
      cards: [{ location: 'Ontario, Canada', workType: 'remote' }],
    }),
    true,
  );
});

test('formatRunMarkdown reports location ignored by LinkedIn separately from Not recognised', () => {
  const markdown = formatRunMarkdown({
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'layout-unrecognised',
    stop: null,
    profiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        searches: [{ location: 'Vietnam', page: 0, recognised: false, locationShown: 'Canada' }],
        found: 0,
        new: 0,
        seenAgain: 0,
        blocked: 0,
      },
    ],
    newJobs: [],
  });
  assert.ok(markdown.includes('Location ignored by LinkedIn: Vietnam page 1 showed Canada'));
  assert.equal(markdown.includes('Not recognised:'), false);
});
