import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formatRunMarkdown, mergeJobs, normalizeTitle, parseSearchResults } from '../scripts/lib/jobs.mjs';

const fixture = readFileSync(new URL('./fixtures/linkedin-search-cards.html', import.meta.url), 'utf8');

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

  assert.equal(doc.jobs['4100000003'], undefined);
  assert.deepEqual(
    result.outcomes.find((item) => item.id === '4100000003'),
    { profileId: 'mobile', id: '4100000003', outcome: 'blocked' },
  );
  assert.deepEqual(doc.jobs['4100000001'], {
    id: '4100000001',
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

  doc.jobs['4100000001'].status = 'potential';
  doc.jobs['4100000001'].postedAt = null;
  const secondNow = '2026-12-01T00:00:00.000Z';
  const second = mergeJobs(doc, [{ profileId: 'leader', card: cards[0] }], { now: secondNow });

  assert.equal(doc.jobs['4100000001'].firstSeenAt, firstNow);
  assert.equal(doc.jobs['4100000001'].lastSeenAt, secondNow);
  assert.deepEqual(doc.jobs['4100000001'].profileIds, ['mobile', 'leader']);
  assert.equal(doc.jobs['4100000001'].status, 'potential');
  assert.equal(doc.jobs['4100000001'].postedAt, '2026-11-28');
  assert.deepEqual(second.outcomes, [{ profileId: 'leader', id: '4100000001', outcome: 'seen-again' }]);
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
  assert.deepEqual(doc.jobs['4100000001'].profileIds, ['mobile', 'leader']);
  assert.deepEqual(result.outcomes, [
    { profileId: 'mobile', id: '4100000001', outcome: 'new' },
    { profileId: 'leader', id: '4100000001', outcome: 'seen-again' },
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
        id: '4100000001',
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
