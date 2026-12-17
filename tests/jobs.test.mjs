import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { appliedJobIds, formatRunMarkdown, jobKey, locationHonoured, mergeJobs, normalizeTitle, parseSearchResults, placeMatches } from '../scripts/lib/jobs.mjs';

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
    { profileId: 'mobile', source: 'linkedin', id: 'linkedin:4100000003', outcome: 'blocked' },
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
    workTypeObservedAt: firstNow,
    postedAt: '2026-11-28',
    firstSeenAt: firstNow,
    lastSeenAt: firstNow,
    profileIds: ['mobile'],
    alternates: [],
    easyApply: true,
    applyUrl: null,
    status: 'new',
    closedAt: null,
    closedReason: null,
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
  assert.deepEqual(second.outcomes, [{ profileId: 'leader', source: 'linkedin', id: 'linkedin:4100000001', outcome: 'seen-again' }]);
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
    { profileId: 'mobile', source: 'linkedin', id: 'linkedin:4100000001', outcome: 'new' },
    { profileId: 'leader', source: 'linkedin', id: 'linkedin:4100000001', outcome: 'seen-again' },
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
    allSourcesFailed: false,
    sources: [],
    profiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        searches: [{ location: 'Remote', page: 0, recognised: true }],
        found: 1,
        new: 1,
        seenAgain: 0,
        reposts: 0,
        blocked: 0,
      },
    ],
    totals: { closed: 0 },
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
  assert.ok(markdown.includes('0 skipped as reposts'));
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
  assert.equal(jobKey('manual', '0123456789abcdef0123'), 'manual:0123456789abcdef0123');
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
    allSourcesFailed: false,
    sources: [],
    profiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        searches: [{ location: 'Vietnam', page: 0, recognised: false, locationShown: 'Canada' }],
        found: 0,
        new: 0,
        seenAgain: 0,
        reposts: 0,
        blocked: 0,
      },
    ],
    totals: { closed: 0 },
    newJobs: [],
  });
  assert.ok(markdown.includes('Location ignored by LinkedIn: Vietnam page 1 showed Canada'));
  assert.equal(markdown.includes('Not recognised:'), false);
});

test('formatRunMarkdown reports location-ignored without blaming a site change', () => {
  const markdown = formatRunMarkdown({
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'location-ignored',
    stop: null,
    allSourcesFailed: false,
    sources: [],
    profiles: [
      {
        id: 'mobile',
        name: 'Mobile',
        searches: [{ location: 'Vietnam', page: 0, recognised: false, locationShown: 'Canada' }],
        found: 0,
        new: 0,
        seenAgain: 0,
        reposts: 0,
        blocked: 0,
      },
    ],
    totals: { closed: 0 },
    newJobs: [],
  });
  assert.ok(markdown.includes('Outcome: LinkedIn searched a different place than the profile asked for'));
  assert.ok(markdown.includes('Set the location again from a LinkedIn search URL'));
  assert.equal(markdown.includes('may need an update'), false);
});

test('mergeJobs keeps same-title jobs in different locations apart', () => {
  const { cards } = parseSearchResults(liveFixture);
  const doc = { schemaVersion: 1, jobs: {} };
  const result = mergeJobs(doc, cards.map((card) => ({ profileId: 'mobile', card })), { now: '2026-11-30T00:00:00.000Z' });
  assert.equal(Object.keys(doc.jobs).length, 6);
  assert.ok(doc.jobs['linkedin:4491844981']);
  assert.ok(doc.jobs['linkedin:4492589978']);
  assert.equal(result.outcomes.some(({ outcome }) => outcome === 'repost'), false);
});

test('mergeJobs skips a repost within 30 days and keeps it as an alternate', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  mergeJobs(doc, [{ profileId: 'mobile', card: cards[0] }], { now: '2026-11-20T00:00:00.000Z' });
  const repost = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  const now = '2026-11-30T00:00:00.000Z';
  const result = mergeJobs(doc, [{ profileId: 'leader', card: repost }], { now });
  assert.deepEqual(result.outcomes, [{ profileId: 'leader', source: 'linkedin', id: 'linkedin:4100000101', outcome: 'repost', repostOf: 'linkedin:4100000001' }]);
  assert.equal(doc.jobs['linkedin:4100000101'], undefined);
  const stored = doc.jobs['linkedin:4100000001'];
  assert.deepEqual(stored.alternates, [{ id: 'linkedin:4100000101', url: repost.url, firstSeenAt: now, lastSeenAt: now }]);
  assert.deepEqual(stored.profileIds, ['mobile', 'leader']);
  assert.equal(stored.lastSeenAt, '2026-11-20T00:00:00.000Z');
  assert.deepEqual(result.newJobs, []);
  const later = '2027-01-15T00:00:00.000Z';
  const repeated = mergeJobs(doc, [{ profileId: 'leader', card: repost }], { now: later });
  assert.deepEqual(repeated.outcomes, [{ profileId: 'leader', source: 'linkedin', id: 'linkedin:4100000101', outcome: 'repost', repostOf: 'linkedin:4100000001' }]);
  assert.equal(stored.alternates.length, 1);
  assert.equal(stored.alternates[0].lastSeenAt, later);
});

test('mergeJobs stores a same-title job first seen more than 30 days later as new', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  mergeJobs(doc, [{ profileId: 'mobile', card: cards[0] }], { now: '2026-10-01T00:00:00.000Z' });
  const card = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  const result = mergeJobs(doc, [{ profileId: 'leader', card }], { now: '2026-11-30T00:00:00.000Z' });
  assert.equal(result.outcomes[0].outcome, 'new');
  assert.ok(doc.jobs['linkedin:4100000101']);
});

test('mergeJobs treats a match with an applied job as a repost at any age', () => {
  const { cards } = parseSearchResults(fixture);
  const card = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  const makeDoc = () => {
    const doc = { schemaVersion: 1, jobs: {} };
    mergeJobs(doc, [{ profileId: 'mobile', card: cards[0] }], { now: '2025-06-01T00:00:00.000Z' });
    return doc;
  };
  const oldNow = '2026-11-30T00:00:00.000Z';
  const applied = makeDoc();
  applied.jobs['linkedin:4100000001'].status = 'applied';
  assert.equal(mergeJobs(applied, [{ profileId: 'leader', card }], { now: oldNow }).outcomes[0].outcome, 'repost');
  const listed = makeDoc();
  assert.equal(mergeJobs(listed, [{ profileId: 'leader', card }], { now: oldNow, appliedIds: ['linkedin:4100000001'] }).outcomes[0].outcome, 'repost');
});

test('mergeJobs catches a repost inside one call', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  const repost = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  const result = mergeJobs(doc, [{ profileId: 'mobile', card: cards[0] }, { profileId: 'leader', card: repost }], { now: '2026-11-30T00:00:00.000Z' });
  assert.deepEqual(result.outcomes.map(({ outcome }) => outcome), ['new', 'repost']);
  assert.equal(Object.keys(doc.jobs).length, 1);
});

test('mergeJobs never matches jobs without a company', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  const missingCompany = { ...cards[0], company: null };
  mergeJobs(doc, [{ profileId: 'mobile', card: missingCompany }], { now: '2026-11-20T00:00:00.000Z' });
  const copy = { ...missingCompany, id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  assert.equal(mergeJobs(doc, [{ profileId: 'leader', card: copy }], { now: '2026-11-30T00:00:00.000Z' }).outcomes[0].outcome, 'new');
});

test('mergeJobs re-indexes a job whose location was filled in the same call', () => {
  const { cards } = parseSearchResults(fixture);
  const doc = { schemaVersion: 1, jobs: {} };
  mergeJobs(doc, [{ profileId: 'mobile', card: { ...cards[0], location: null } }], { now: '2026-11-20T00:00:00.000Z' });
  const repost = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  const result = mergeJobs(doc, [{ profileId: 'leader', card: cards[0] }, { profileId: 'leader', card: repost }], { now: '2026-11-30T00:00:00.000Z' });
  assert.deepEqual(result.outcomes.map(({ outcome }) => outcome), ['seen-again', 'repost']);
});

test('mergeJobs reopens unseen closures when seen again unless applied', () => {
  const { cards } = parseSearchResults(fixture);
  const makeDoc = () => {
    const doc = { schemaVersion: 1, jobs: {} };
    mergeJobs(doc, [{ profileId: 'mobile', card: cards[0] }], { now: '2026-11-20T00:00:00.000Z' });
    Object.assign(doc.jobs['linkedin:4100000001'], { status: 'closed', closedAt: '2026-11-01T00:00:00.000Z', closedReason: 'unseen' });
    return doc;
  };
  const seen = makeDoc();
  assert.equal(mergeJobs(seen, [{ profileId: 'mobile', card: cards[0] }], { now: '2026-11-30T00:00:00.000Z' }).outcomes[0].outcome, 'seen-again');
  assert.deepEqual([seen.jobs['linkedin:4100000001'].status, seen.jobs['linkedin:4100000001'].closedAt, seen.jobs['linkedin:4100000001'].closedReason], ['new', null, null]);
  const applied = makeDoc();
  mergeJobs(applied, [{ profileId: 'mobile', card: cards[0] }], { now: '2026-11-30T00:00:00.000Z', appliedIds: ['linkedin:4100000001'] });
  assert.equal(applied.jobs['linkedin:4100000001'].status, 'closed');
  const alternate = makeDoc();
  alternate.jobs['linkedin:4100000001'].alternates = [{ id: 'linkedin:4100000101', url: 'u', firstSeenAt: 'x', lastSeenAt: 'x' }];
  const repost = { ...cards[0], id: '4100000101', url: 'https://www.linkedin.com/jobs/view/4100000101/' };
  assert.equal(mergeJobs(alternate, [{ profileId: 'leader', card: repost }], { now: '2026-11-30T00:00:00.000Z' }).outcomes[0].outcome, 'repost');
  assert.equal(alternate.jobs['linkedin:4100000001'].status, 'new');
});

test('formatRunMarkdown reports closed jobs with singular and plural wording', () => {
  const summary = {
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'completed',
    allSourcesFailed: false,
    sources: [],
    profiles: [],
    newJobs: [],
    totals: { closed: 2 },
  };
  assert.ok(formatRunMarkdown(summary).includes('Marked 2 jobs closed because no run has seen them for 30 days.'));
  assert.ok(formatRunMarkdown({ ...summary, totals: { closed: 1 } }).includes('Marked 1 job closed because no run has seen it for 30 days.'));
});

test('formatRunMarkdown lists each source and shows the banner when every source failed', () => {
  const summary = {
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'stopped',
    stop: { state: 'captcha', reason: 'LinkedIn shows a captcha.' },
    error: null,
    allSourcesFailed: true,
    sources: [
      { source: 'linkedin', label: 'LinkedIn', status: 'blocked', complete: false, reason: 'LinkedIn shows a captcha.', found: 3, new: 1, seenAgain: 2, reposts: 0, blocked: 0, closed: 0 },
      { source: 'greenhouse', label: 'Greenhouse', status: 'error', complete: false, reason: 'board down', found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 },
    ],
    profiles: [],
    totals: { closed: 0 },
    newJobs: [],
  };
  const markdown = formatRunMarkdown(summary);
  assert.ok(markdown.includes('> **Every job source failed this run.**'));
  assert.ok(markdown.includes('- LinkedIn: blocked; 3 jobs found, 1 new, 2 already known, 0 skipped as reposts, 0 skipped as blocklisted, 0 closed as unseen. Reason: LinkedIn shows a captcha.'));
  assert.ok(markdown.includes('- Greenhouse: failed; 0 jobs found'));
  const partial = formatRunMarkdown({ ...summary, allSourcesFailed: false, sources: [{ ...summary.sources[0], status: 'ok', complete: false }] });
  assert.equal(partial.includes('Every job source failed'), false);
  assert.ok(partial.includes('- LinkedIn: read, but not completely, so none of its jobs were closed as unseen;'));
});

test('formatRunMarkdown lists company boards only when present', () => {
  const base = { id: 'run', startedAt: 'now', finishedAt: 'now', outcome: 'completed', allSourcesFailed: false, sources: [], profiles: [], totals: { closed: 0 }, newJobs: [] };
  const boards = [
    { source: 'greenhouse', board: 'acme', company: 'Acme', status: 'ok', complete: true, jobs: 5, matched: 2, reason: null },
    { source: 'greenhouse', board: 'beta', company: 'Beta', status: 'ok', complete: false, jobs: 3, matched: 1, reason: 'partial response' },
    { source: 'greenhouse', board: 'missing', company: 'Missing', status: 'error', complete: false, jobs: 0, matched: 0, reason: 'not found' },
  ];
  const markdown = formatRunMarkdown({ ...base, boards });
  assert.ok(markdown.includes('## Company job boards'));
  assert.ok(markdown.includes('- Greenhouse acme (Acme): 5 jobs on the board, 2 matched a search profile keyword.'));
  assert.ok(markdown.includes('- Greenhouse beta (Beta): 3 jobs on the board, 1 matched a search profile keyword; not read completely. Reason: partial response'));
  assert.ok(markdown.includes('- Greenhouse missing (Missing): failed. Reason: not found'));
  assert.equal(formatRunMarkdown({ ...base, boards: [] }).includes('## Company job boards'), false);
});

test('formatRunMarkdown lists Vietnamese search outcomes and names site layout failures generally', () => {
  const base = { id: 'run', startedAt: 'now', finishedAt: 'now', outcome: 'layout-unrecognised', allSourcesFailed: false, sources: [], profiles: [], totals: { closed: 0 }, newJobs: [] };
  const markdown = formatRunMarkdown({ ...base, searches: [
    { source: 'itviec', keyword: 'Java', profileIds: ['mobile', 'systems'], status: 'ok', cards: 3, total: 3, complete: true, reason: null },
    { source: 'topdev', keyword: 'React', profileIds: ['mobile'], status: 'unrecognised', reason: 'page changed' },
  ] });
  assert.ok(markdown.includes('## ITviec and TopDev searches'));
  assert.ok(markdown.includes('- ITviec "Java" (mobile, systems): 3 jobs read of 3.'));
  assert.ok(markdown.includes('- TopDev "React" (mobile): page not recognised. page changed'));
  assert.ok(markdown.includes('or the site searched something other than what was asked'));
});

test('appliedJobIds lists string job ids from applications.json', () => {
  assert.deepEqual(appliedJobIds({ applications: [{ jobId: 'linkedin:1' }, { jobId: 42 }, {}, { jobId: 'manual:abc' }] }), ['linkedin:1', 'manual:abc']);
  assert.deepEqual(appliedJobIds({ applications: null }), []);
});

test('formatRunMarkdown names the other sources after a stop or failure and shows a partly read source reason', () => {
  const base = {
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'stopped',
    stop: { state: 'captcha', reason: 'LinkedIn shows a captcha.' },
    error: null,
    allSourcesFailed: false,
    profiles: [],
    totals: { closed: 0 },
    newJobs: [],
  };
  const linkedin = { source: 'linkedin', label: 'LinkedIn', status: 'blocked', complete: false, reason: 'LinkedIn shows a captcha.', found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 };
  const greenhouse = { source: 'greenhouse', label: 'Greenhouse', status: 'ok', complete: false, reason: 'Board acme answered HTTP 404.', found: 2, new: 2, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 };
  assert.ok(formatRunMarkdown({ ...base, sources: [linkedin] }).includes('Outcome: stopped (captcha). LinkedIn shows a captcha. Jobs read before the stop were saved.'));
  const both = formatRunMarkdown({ ...base, sources: [linkedin, greenhouse] });
  assert.ok(both.includes('Outcome: stopped (captcha). LinkedIn shows a captcha. Jobs read before the stop, and jobs from the other sources, were saved.'));
  assert.ok(both.includes('- Greenhouse: read, but not completely, so none of its jobs were closed as unseen; 2 jobs found, 2 new, 0 already known, 0 skipped as reposts, 0 skipped as blocklisted, 0 closed as unseen. Reason: Board acme answered HTTP 404.'));
  const failed = formatRunMarkdown({ ...base, outcome: 'failed', stop: null, error: 'board down', sources: [{ ...linkedin, status: 'ok', complete: true, reason: null }, { ...greenhouse, status: 'error', reason: 'board down' }] });
  assert.ok(failed.includes('Outcome: failed. board down Jobs read before the failure, and jobs from the other sources, were saved.'));
  assert.ok(failed.includes('- LinkedIn: read completely; 0 jobs found, 0 new, 0 already known, 0 skipped as reposts, 0 skipped as blocklisted, 0 closed as unseen.\n'));
});

test('formatRunMarkdown lists LinkedIn job page failures with reasons and tolerates summaries without failures', () => {
  const base = {
    id: '20261130T000000Z',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:01:00.000Z',
    outcome: 'completed',
    stop: null,
    error: null,
    allSourcesFailed: false,
    sources: [],
    profiles: [],
    totals: { closed: 0 },
    newJobs: [],
  };
  const withFailures = formatRunMarkdown({
    ...base,
    descriptions: {
      jobPages: {
        limit: 3,
        opened: 2,
        saved: 1,
        failed: 1,
        failures: [{ jobId: 'linkedin:4300000001', url: 'https://www.linkedin.com/jobs/view/4300000001/', reason: 'wrong-job' }],
        deferred: 1,
        reason: null,
        stop: null,
      },
    },
  });
  assert.ok(withFailures.includes('Could not read: https://www.linkedin.com/jobs/view/4300000001/ (wrong-job).'));
  const withoutFailures = formatRunMarkdown({
    ...base,
    descriptions: {
      jobPages: { limit: 3, opened: 2, saved: 1, failed: 1, deferred: 1, reason: null, stop: null },
    },
  });
  assert.equal(withoutFailures.includes('Could not read'), false);
});

test('mergeJobs refreshes work type in both directions, clears stale matching state and preserves history', () => {
  const remoteHtml = fixture.replace('(Hybrid)', '(Remote)');
  const onsiteHtml = fixture.replace('(Hybrid)', '(On-site)');
  const [remoteCard] = parseSearchResults(remoteHtml).cards;
  const [onsiteCard] = parseSearchResults(onsiteHtml).cards;

  const doc = { schemaVersion: 1, jobs: {} };
  const t1 = '2026-11-30T00:00:00.000Z';
  const t2 = '2026-12-01T00:00:00.000Z';
  const t3 = '2026-12-02T00:00:00.000Z';
  mergeJobs(doc, [{ profileId: 'mobile', card: remoteCard }], { now: t1 });
  const job = doc.jobs['linkedin:4100000001'];
  Object.assign(job, {
    status: 'potential',
    selectedProfileId: 'mobile',
    cvDecision: { action: 'use', cvId: 'cv-1', overlapPercent: 85, decidedAt: t1 },
    score: 85,
    bestProfileId: 'mobile',
    gaps: ['kotlin'],
    hidden: true,
    descriptionFile: 'descriptions/linkedin_4100000001.txt',
    descriptionSource: 'detail-page',
  });

  // No-op on missing / unrecognized work type preserves known workType, selection, and workTypeObservedAt
  mergeJobs(doc, [{ profileId: 'mobile', card: { ...remoteCard, workType: null } }], { now: '2026-11-30T12:00:00.000Z' });
  mergeJobs(doc, [{ profileId: 'mobile', card: { ...remoteCard, workType: 'contract' } }], { now: '2026-11-30T13:00:00.000Z' });
  assert.equal(job.workType, 'remote');
  assert.equal(job.workTypeObservedAt, t1);
  assert.equal(job.status, 'potential');
  assert.equal(job.selectedProfileId, 'mobile');

  // Identical evidence updates workTypeObservedAt without clearing matching state or bumping revision
  mergeJobs(doc, [{ profileId: 'mobile', card: remoteCard }], { now: '2026-11-30T14:00:00.000Z' });
  assert.equal(job.workType, 'remote');
  assert.equal(job.workTypeObservedAt, '2026-11-30T14:00:00.000Z');
  assert.equal(job.status, 'potential');
  assert.equal(job.selectedProfileId, 'mobile');
  assert.equal(job.cvDecision.action, 'use');
  assert.equal(job.workTypeRevision ?? 0, 0);

  // Material change remote -> onsite resets potential/selection/cvDecision/cached fields, keeps description/history/flags
  mergeJobs(doc, [{ profileId: 'mobile', card: onsiteCard }], { now: t2 });
  assert.equal(job.workType, 'onsite');
  assert.equal(job.workTypeObservedAt, t2);
  assert.equal(job.status, 'new');
  assert.equal(job.selectedProfileId, null);
  assert.equal(job.cvDecision, undefined);
  assert.equal(job.score, null);
  assert.equal(job.bestProfileId, null);
  assert.deepEqual(job.gaps, []);
  assert.equal(job.hidden, true);
  assert.equal(job.descriptionFile, 'descriptions/linkedin_4100000001.txt');
  assert.equal(job.firstSeenAt, t1);
  assert.equal(job.workTypeRevision, 1);

  // Reverse direction onsite -> remote
  Object.assign(job, {
    status: 'potential',
    selectedProfileId: 'mobile',
    cvDecision: { action: 'use', cvId: 'cv-1', overlapPercent: 85, decidedAt: t2 },
    score: 85,
    bestProfileId: 'mobile',
    gaps: ['swift'],
  });
  mergeJobs(doc, [{ profileId: 'mobile', card: remoteCard }], { now: t3 });
  assert.equal(job.workType, 'remote');
  assert.equal(job.workTypeObservedAt, t3);
  assert.equal(job.status, 'new');
  assert.equal(job.selectedProfileId, null);
  assert.equal(job.cvDecision, undefined);
  assert.equal(job.score, null);
  assert.equal(job.bestProfileId, null);
  assert.deepEqual(job.gaps, []);
  assert.equal(job.workTypeRevision, 2);
});

test('mergeJobs flags simultaneous disagreement regardless of order or duplicates and clears on fresh consistent evidence', () => {
  const remoteCard = parseSearchResults(fixture.replace('(Hybrid)', '(Remote)')).cards[0];
  const onsiteCard = parseSearchResults(fixture.replace('(Hybrid)', '(On-site)')).cards[0];
  const hybridCard = parseSearchResults(fixture).cards[0];
  const nullCard = { ...remoteCard, workType: null };

  // Duplicate segments in parseSearchResults for the same id
  const dupSegHtml = `${fixture.replace('(Hybrid)', '(Remote)')}\n${fixture.replace('(Hybrid)', '(On-site)')}`;
  const parsedDup = parseSearchResults(dupSegHtml);
  const dupCard = parsedDup.cards.find((c) => c.id === '4100000001');
  assert.equal(dupCard.workType, null);
  assert.equal(dupCard.workTypeConflict, true);

  for (const entries of [
    [{ profileId: 'p1', card: remoteCard }, { profileId: 'p2', card: onsiteCard }],
    [{ profileId: 'p1', card: onsiteCard }, { profileId: 'p2', card: remoteCard }],
    [{ profileId: 'p1', card: remoteCard }, { profileId: 'p2', card: onsiteCard }, { profileId: 'p3', card: onsiteCard }],
  ]) {
    const doc = { schemaVersion: 1, jobs: {} };
    mergeJobs(doc, [{ profileId: 'p1', card: remoteCard }], { now: '2026-11-30T00:00:00.000Z' });
    doc.jobs['linkedin:4100000001'].status = 'potential';
    doc.jobs['linkedin:4100000001'].selectedProfileId = 'p1';
    mergeJobs(doc, entries, { now: '2026-12-01T00:00:00.000Z' });
    const job = doc.jobs['linkedin:4100000001'];
    assert.equal(job.workType, null);
    assert.equal(job.workTypeConflict, true);
    assert.equal(job.status, 'new');
    assert.equal(job.selectedProfileId, null);

    // Missing data does not clear conflict
    mergeJobs(doc, [{ profileId: 'p1', card: nullCard }], { now: '2026-12-02T00:00:00.000Z' });
    assert.equal(job.workType, null);
    assert.equal(job.workTypeConflict, true);

    // Fresh consistent evidence clears conflict
    mergeJobs(doc, [{ profileId: 'p1', card: hybridCard }], { now: '2026-12-03T00:00:00.000Z' });
    assert.equal(job.workType, 'hybrid');
    assert.equal(job.workTypeConflict, undefined);
  }

  // One explicit + one null in the same batch is NOT a conflict (either order)
  const docOk = { schemaVersion: 1, jobs: {} };
  mergeJobs(docOk, [{ profileId: 'p1', card: nullCard }, { profileId: 'p2', card: remoteCard }], { now: '2026-11-30T00:00:00.000Z' });
  assert.equal(docOk.jobs['linkedin:4100000001'].workType, 'remote');
  assert.equal(docOk.jobs['linkedin:4100000001'].workTypeConflict, undefined);
});

test('mergeJobs protects applied, inactive, reposts, and manual/board precedence on workType', () => {
  const remoteCard = parseSearchResults(fixture.replace('(Hybrid)', '(Remote)')).cards[0];
  const onsiteCard = parseSearchResults(fixture.replace('(Hybrid)', '(On-site)')).cards[0];

  // Applied by status and by appliedIds: preserves missing fields and prevents descriptive overwrites
  for (const mode of ['status', 'appliedIds']) {
    const doc = { schemaVersion: 1, jobs: {} };
    mergeJobs(doc, [{ profileId: 'mobile', card: { ...remoteCard, workType: null, postedAt: null, location: null } }], { now: '2026-11-20T00:00:00.000Z' });
    const job = doc.jobs['linkedin:4100000001'];
    if (mode === 'status') job.status = 'applied';
    mergeJobs(doc, [{ profileId: 'leader', card: onsiteCard }], {
      now: '2026-11-30T00:00:00.000Z',
      appliedIds: mode === 'appliedIds' ? ['linkedin:4100000001'] : [],
    });
    assert.equal(job.workType, null);
    assert.equal(job.postedAt, null);
    assert.equal(job.location, null);
    assert.equal(job.workTypeConflict, undefined);
  }

  // Inactive skipped & non-unseen closed keep workType; reopened unseen updates workType
  const inactiveDoc = { schemaVersion: 1, jobs: {} };
  mergeJobs(inactiveDoc, [{ profileId: 'mobile', card: remoteCard }], { now: '2026-11-20T00:00:00.000Z' });
  inactiveDoc.jobs['linkedin:4100000001'].status = 'skipped';
  mergeJobs(inactiveDoc, [{ profileId: 'mobile', card: onsiteCard }], { now: '2026-11-25T00:00:00.000Z' });
  assert.equal(inactiveDoc.jobs['linkedin:4100000001'].workType, 'remote');

  inactiveDoc.jobs['linkedin:4100000001'].status = 'closed';
  inactiveDoc.jobs['linkedin:4100000001'].closedReason = 'manual';
  mergeJobs(inactiveDoc, [{ profileId: 'mobile', card: onsiteCard }], { now: '2026-11-26T00:00:00.000Z' });
  assert.equal(inactiveDoc.jobs['linkedin:4100000001'].workType, 'remote');

  inactiveDoc.jobs['linkedin:4100000001'].closedReason = 'unseen';
  mergeJobs(inactiveDoc, [{ profileId: 'mobile', card: onsiteCard }], { now: '2026-11-27T00:00:00.000Z' });
  assert.equal(inactiveDoc.jobs['linkedin:4100000001'].status, 'new');
  assert.equal(inactiveDoc.jobs['linkedin:4100000001'].workType, 'onsite');

  // Repost with different id does not change original workType
  const repostDoc = { schemaVersion: 1, jobs: {} };
  mergeJobs(repostDoc, [{ profileId: 'mobile', card: remoteCard }], { now: '2026-11-20T00:00:00.000Z' });
  repostDoc.jobs['linkedin:4100000001'].status = 'potential';
  repostDoc.jobs['linkedin:4100000001'].selectedProfileId = 'mobile';
  mergeJobs(repostDoc, [{ profileId: 'leader', card: { ...onsiteCard, id: '4100000999', url: 'https://www.linkedin.com/jobs/view/4100000999/' } }], { now: '2026-11-25T00:00:00.000Z' });
  assert.equal(repostDoc.jobs['linkedin:4100000001'].workType, 'remote');
  assert.equal(repostDoc.jobs['linkedin:4100000001'].status, 'potential');

  // Manual repeat never supersedes explicit board data; board takeover invalidates stale selection
  const manualDoc = { schemaVersion: 1, jobs: {} };
  mergeJobs(manualDoc, [{ profileId: null, card: { ...remoteCard, origin: 'manual' } }], { now: '2026-11-20T00:00:00.000Z' });
  manualDoc.jobs['linkedin:4100000001'].status = 'potential';
  manualDoc.jobs['linkedin:4100000001'].selectedProfileId = 'mobile';
  mergeJobs(manualDoc, [{ profileId: 'mobile', card: onsiteCard }], { now: '2026-11-25T00:00:00.000Z' });
  assert.equal(manualDoc.jobs['linkedin:4100000001'].workType, 'onsite');
  assert.equal(manualDoc.jobs['linkedin:4100000001'].status, 'new');
  assert.equal(manualDoc.jobs['linkedin:4100000001'].selectedProfileId, null);

  mergeJobs(manualDoc, [{ profileId: null, card: { ...remoteCard, origin: 'manual' } }], { now: '2026-11-30T00:00:00.000Z' });
  assert.equal(manualDoc.jobs['linkedin:4100000001'].workType, 'onsite');
});
