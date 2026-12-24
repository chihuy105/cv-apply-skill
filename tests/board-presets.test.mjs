import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BOARD_PRESETS,
  BOARD_PRESET_IDS,
  descriptionConfirmsCountry,
  getBoardPreset,
  matchBoardLocation,
} from '../scripts/lib/board-presets.mjs';
import {
  MAX_BOARDS,
  addBoard,
  addBoardPreset,
  enableApply,
  enableAutopilot,
  listBoardPresetsStatus,
  removeBoardPreset,
  setApplicant,
  upsertProfile,
} from '../scripts/lib/settings.mjs';
import { BOARD_NAME } from '../scripts/lib/sources.mjs';
import {
  boardSources,
  parseAshbyJobs,
  parseGreenhouseJobs,
  parseLeverJobs,
  readBoardSource,
} from '../scripts/lib/ats.mjs';
import { newRunSummary, runDiscovery } from '../scripts/lib/discover.mjs';
import { forgetDescription, pruneDescriptions, readDescriptionText, saveBoardDescriptions } from '../scripts/lib/descriptions.mjs';
import { buildCvDecisionRecord, currentCvDecision, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { selectJobs } from '../scripts/lib/applications.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { UserError, defaultDocument, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-presets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', TZ: 'UTC' },
  });
}

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const entry = routes[url];
    if (entry instanceof Error) throw entry;
    if (!entry) return new Response('Not Found', { status: 404 });
    return new Response(entry.body ?? '', { status: entry.status ?? 200, headers: entry.headers });
  };
  return { fetchImpl, calls };
}

test('curated board presets inventory has expected counts, slugs, flags, and no duplicates', () => {
  assert.deepEqual(BOARD_PRESET_IDS, ['vietnam-it', 'apac-remote-it']);
  const vn = getBoardPreset('vietnam-it');
  const apac = getBoardPreset('APAC-REMOTE-IT');
  assert.equal(vn.boards.length, 15);
  assert.equal(apac.boards.length, 8);

  const clearer = vn.boards.find((b) => b.source === 'lever');
  assert.equal(clearer.board, 'Clearer');
  assert.equal(vn.boards.find((b) => b.board === 'opswat').directApply, false);
  assert.equal(vn.boards.find((b) => b.board === 'avepoint').directApply, false);
  assert.equal(vn.boards.find((b) => b.board === 'axon').directApply, true);
  assert.equal(vn.boards.find((b) => b.board === 'doit').directApply, true);
  assert.equal(apac.boards.find((b) => b.board === 'bitwarden').directApply, false);
  assert.equal(apac.boards.find((b) => b.board === 'canonical').directApply, true);
  assert.equal(apac.boards.find((b) => b.board === 'supabase').directApply, true);

  const seen = new Set();
  for (const preset of BOARD_PRESETS) {
    for (const item of preset.boards) {
      assert.ok(BOARD_NAME.test(item.board), `Invalid board slug: ${item.board}`);
      const key = `${item.source}:${item.board.toLowerCase()}`;
      assert.equal(seen.has(key), false, `Duplicate board across/within presets: ${key}`);
      seen.add(key);
    }
  }
  assert.equal(seen.size, 23);
  assert.throws(() => getBoardPreset('unknown-pack'), UserError);
});

test('addBoardPreset, removeBoardPreset, addBoard, and listBoardPresetsStatus preserve manual boards and idempotency', () => {
  assert.equal(MAX_BOARDS, 50);
  const config = defaultDocument('config');
  const beforeApply = JSON.stringify(config.apply);
  const beforeAutoSubmit = JSON.stringify(config.autoSubmit);
  const beforeSources = JSON.stringify(config.sources);

  // Pre-existing manual board overlapping with vietnam-it (axon)
  addBoard(config, { source: 'greenhouse', board: 'axon', company: 'Axon Enterprise' }, '2026-12-01T00:00:00.000Z');
  assert.equal(config.boards[0].preset, undefined);
  assert.equal(config.boards[0].locationFilter, undefined);

  const firstAdd = addBoardPreset(config, ['vietnam-it'], '2026-12-05T00:00:00.000Z');
  assert.equal(firstAdd.added.length, 14);
  assert.equal(firstAdd.kept.length, 1);
  assert.equal(firstAdd.kept[0].company, 'Axon Enterprise');
  assert.equal(firstAdd.kept[0].preset, undefined);
  assert.equal(firstAdd.kept[0].locationFilter, undefined);
  assert.equal(config.boards.length, 15);
  assert.ok(firstAdd.added.every((b) => b.preset === 'vietnam-it' && b.locationFilter === 'vietnam'));
  assert.equal(JSON.stringify(config.apply), beforeApply);
  assert.equal(JSON.stringify(config.autoSubmit), beforeAutoSubmit);
  assert.equal(JSON.stringify(config.sources), beforeSources);

  // Idempotent second run
  const secondAdd = addBoardPreset(config, ['vietnam-it'], '2026-12-06T00:00:00.000Z');
  assert.equal(secondAdd.added.length, 0);
  assert.equal(secondAdd.kept.length, 15);
  assert.equal(config.boards.find((b) => b.board === 'opswat').addedAt, '2026-12-05T00:00:00.000Z');

  // Adding second pack brings total to 23
  const thirdAdd = addBoardPreset(config, ['apac-remote-it'], '2026-12-07T00:00:00.000Z');
  assert.equal(thirdAdd.added.length, 8);
  assert.equal(config.boards.length, 23);

  const status = listBoardPresetsStatus(config);
  assert.equal(status.maxBoards, 50);
  assert.equal(status.listedBoards, 23);
  assert.equal(status.remainingSlots, 27);
  assert.equal(status.presets[0].enabled, true);
  assert.equal(status.presets[0].presentBoards, 15);
  assert.equal(status.presets[0].presetBoards, 14);
  assert.equal(status.presets[0].directApplyBoards, 13);
  assert.equal(status.presets[0].handOverBoards, 2);
  assert.equal(status.presets[1].enabled, true);
  assert.equal(status.presets[1].directApplyBoards, 7);
  assert.equal(status.presets[1].handOverBoards, 1);

  // Editing a preset board via addBoard clears preset ownership
  addBoard(config, { source: 'greenhouse', board: 'opswat', company: 'OPSWAT Custom', locationFilter: 'all' }, '2026-12-08T00:00:00.000Z');
  const opswat = config.boards.find((b) => b.board === 'opswat');
  assert.equal(opswat.preset, undefined);
  assert.equal(opswat.locationFilter, undefined);
  assert.equal(opswat.company, 'OPSWAT Custom');

  // Removing vietnam-it removes only preset-owned entries and preserves axon + opswat + apac-remote-it
  const removed = removeBoardPreset(config, ['vietnam-it']);
  assert.equal(removed.removed.length, 13);
  assert.equal(removed.keptManual.length, 2);
  assert.deepEqual(removed.keptManual.map((b) => b.board).sort(), ['axon', 'opswat']);
  assert.equal(config.boards.length, 10);

  // Idempotent second remove
  const removedAgain = removeBoardPreset(config, ['vietnam-it']);
  assert.equal(removedAgain.removed.length, 0);
  assert.equal(config.boards.length, 10);

  // Atomic overflow check
  const nearFull = defaultDocument('config');
  for (let i = 0; i < 40; i += 1) {
    addBoard(nearFull, { source: 'greenhouse', board: `manual-${i}`, company: `Manual ${i}` }, NOW);
  }
  const snapshotBeforeOverflow = JSON.stringify(nearFull.boards);
  assert.throws(() => addBoardPreset(nearFull, ['vietnam-it'], NOW), UserError);
  assert.equal(JSON.stringify(nearFull.boards), snapshotBeforeOverflow);
});

test('matchBoardLocation and descriptionConfirmsCountry handle Vietnam, APAC/global remote, and exclusions', () => {
  const vnMatches = [
    'Vietnam',
    'Việt Nam',
    'Ho Chi Minh City',
    'Hồ Chí Minh',
    'HCMC',
    'TP.HCM',
    'Saigon',
    'Hanoi',
    'Hà Nội',
    'Da Nang',
    'Đà Nẵng',
    'Hanoi OR Ho Chi Minh City',
    'Bengaluru, India; Ho Chi Minh City, Vietnam',
    '(On-site) Da Nang, Da Nang, Vietnam ',
    'Vietnam (Remote)',
    'Vietnam Office',
    'Remote, VN',
  ];
  for (const location of vnMatches) {
    const res = matchBoardLocation({ location, filter: 'vietnam' });
    assert.equal(res.matched, true, `Expected vietnam match for "${location}"`);
    assert.equal(res.countryRule, 'confirmed');
    assert.equal(res.countryRuleTarget, 'VN');
    assert.equal(res.countryRuleConfirmedBy, 'location');
  }
  assert.equal(matchBoardLocation({ location: 'Remote', country: 'VN', filter: 'vietnam' }).matched, true);

  for (const location of ['Remote', 'Remote, Global', 'Remote, APAC', 'Singapore', 'HCM Consultant', 'Blue Hue']) {
    const res = matchBoardLocation({ location, filter: 'vietnam' });
    assert.equal(res.matched, false, `Expected vietnam rejection for "${location}"`);
  }

  // apac-remote confirmed via Vietnam location
  assert.deepEqual(matchBoardLocation({ location: 'Hanoi, Vietnam', filter: 'apac-remote' }), {
    matched: true,
    countryRule: 'confirmed',
    countryRuleTarget: 'VN',
    countryRuleConfirmedBy: 'location',
  });

  // apac-remote unconfirmed broad/APAC matches
  const broadMatches = [
    { location: 'Remote' },
    { location: 'Distributed' },
    { location: 'Distributed; Hybrid' },
    { location: 'Home based - Worldwide' },
    { location: 'Home Based - APAC' },
    { location: 'Home Based - Americas; Home Based - APAC' },
    { location: 'Remote, Global' },
    { location: 'Remote, APAC' },
    { location: 'Remote - APAC' },
    { location: 'Remote Roles - APAC' },
    { location: 'Remote - EMEA / APAC' },
    { location: 'Global', workType: null },
    { location: 'APAC', workType: 'remote' },
    { location: 'APAC', workType: null },
    { location: 'Southeast Asia (Remote)' },
  ];
  for (const input of broadMatches) {
    const res = matchBoardLocation({ ...input, filter: 'apac-remote' });
    assert.equal(res.matched, true, `Expected apac-remote match for ${JSON.stringify(input)}`);
    assert.equal(res.countryRule, 'unconfirmed');
    assert.equal(res.countryRuleTarget, 'VN');
    assert.equal(res.countryRuleConfirmedBy, null);
  }

  // apac-remote rejections
  const apacRejects = [
    { location: 'Remote UT' },
    { location: 'Florida-Remote' },
    { location: 'United Kingdom-Remote' },
    { location: 'Remote UK' },
    { location: 'Remote, U.S.' },
    { location: 'US Remote' },
    { location: 'ANZ Remote' },
    { location: 'Remote Mexico' },
    { location: 'Remote, Canada' },
    { location: 'Remote, Netherlands' },
    { location: 'AMER - Remote' },
    { location: 'EMEA' },
    { location: 'Americas' },
    { location: 'Remote Roles - EMEA' },
    { location: 'Remote Roles - LATAM' },
    { location: 'Northeast Asia (Remote)' },
    { location: 'South Asia (Remote)' },
    { location: 'Central region' },
    { location: 'Taiwan (Remote)' },
    { location: 'Singapore- Remote' },
    { location: 'India (Remote)' },
    { location: 'Office Based - Taipei, Taiwan' },
    { location: 'APAC', workType: 'onsite' },
    { location: 'Remote', country: 'US' },
  ];
  for (const input of apacRejects) {
    const res = matchBoardLocation({ ...input, filter: 'apac-remote' });
    assert.equal(res.matched, false, `Expected apac-remote rejection for ${JSON.stringify(input)}`);
  }

  // descriptionConfirmsCountry
  assert.equal(descriptionConfirmsCountry('We are hiring remotely in Vietnam, Singapore, and Thailand.', 'VN'), true);
  assert.equal(descriptionConfirmsCountry('Eligible countries: Japan, Vietnam', 'VN'), true);
  assert.equal(descriptionConfirmsCountry('Remote across APAC.', 'VN'), false);
  assert.equal(descriptionConfirmsCountry('Our customers in Vietnam love our product.', 'VN'), false);
  assert.equal(descriptionConfirmsCountry('Remote APAC, excluding Vietnam.', 'VN'), false);
  assert.equal(descriptionConfirmsCountry('Hiring across APAC. Unable to hire in Vietnam at this time.', 'VN'), false);
});

test('board parsers and readBoardSource capture directApply, extra locations, locationFilter, and countryRule', async () => {
  const ghBody = JSON.stringify({
    meta: { total: 4 },
    jobs: [
      { id: 101, title: 'Senior Backend Engineer', location: { name: 'Ho Chi Minh City, Vietnam' }, absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/101', first_published: '2026-12-01T00:00:00Z' },
      { id: 102, title: 'Backend Engineer', location: { name: 'Remote, APAC' }, absolute_url: 'https://careers.example.com/jobs?gh_jid=102', first_published: '2026-12-01T00:00:00Z' },
      { id: 103, title: 'Backend Engineer', location: { name: 'Remote, US' }, absolute_url: 'https://job-boards.eu.greenhouse.io/acme/jobs/103', first_published: '2026-12-01T00:00:00Z' },
      { id: 104, title: 'Sales Manager', location: { name: 'Remote, US' }, absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/104', first_published: '2026-12-01T00:00:00Z' },
    ],
  });
  const ghParsed = parseGreenhouseJobs(ghBody, { source: 'greenhouse', board: 'acme', company: 'Acme' });
  assert.deepEqual(ghParsed.cards.map((c) => [c.id, c.directApply]), [['101', true], ['102', false], ['103', true], ['104', true]]);

  const leverBody = JSON.stringify([
    {
      id: '0a1b2c3d-0000-4000-8000-000000000001',
      text: 'Backend Engineer',
      categories: { location: 'Remote', allLocations: ['Remote', 'Ho Chi Minh City'] },
      country: 'VN',
      workplaceType: 'remote',
      createdAt: 1763596800000,
      descriptionPlain: 'Build backend services.',
    },
    {
      id: '0a1b2c3d-0000-4000-8000-000000000002',
      text: 'Backend Engineer',
      categories: { location: 'Remote', allLocations: ['Remote - APAC'] },
      country: 'US',
      workplaceType: 'remote',
      createdAt: 1763596800000,
      descriptionPlain: 'US only.',
    },
  ]);
  const leverParsed = parseLeverJobs(leverBody, { source: 'lever', board: 'Acme', company: 'Acme' });
  assert.equal(leverParsed.cards[0].directApply, true);

  const ashbyBody = JSON.stringify({
    jobs: [
      {
        id: '1b2c3d4e-0000-4000-8000-000000000001',
        title: 'Backend Engineer',
        location: 'EMEA',
        secondaryLocations: [{ location: 'APAC' }],
        workplaceType: 'Remote',
        isListed: true,
        publishedAt: '2026-12-01T00:00:00Z',
        descriptionPlain: 'Hiring remotely in Vietnam and Singapore.',
      },
      {
        id: '1b2c3d4e-0000-4000-8000-000000000002',
        title: 'Backend Engineer',
        location: 'EMEA',
        secondaryLocations: [{ location: 'LATAM' }],
        workplaceType: 'Remote',
        isListed: true,
        publishedAt: '2026-12-01T00:00:00Z',
        descriptionPlain: 'EMEA only.',
      },
    ],
  });
  const ashbyParsed = parseAshbyJobs(ashbyBody, { source: 'ashby', board: 'revenuecat', company: 'RevenueCat' });
  assert.equal(ashbyParsed.cards[0].directApply, true);

  const profiles = [{ id: 'backend', search: { keywords: ['Backend'] } }];
  const { fetchImpl } = stubFetch({
    'https://boards-api.greenhouse.io/robots.txt': { body: 'User-agent: *\nAllow: /\n' },
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs': { body: ghBody },
    'https://api.lever.co/robots.txt': { body: 'User-agent: *\nAllow: /\n' },
    'https://api.lever.co/v0/postings/Acme?mode=json': { body: leverBody },
    'https://api.lever.co/v0/postings/Acme?mode=json&skip=2&limit=1': { body: '[]' },
    'https://api.ashbyhq.com/robots.txt': { status: 401 },
    'https://api.ashbyhq.com/posting-api/job-board/revenuecat': { body: ashbyBody },
  });

  const summary = { boards: [] };
  const found = [];
  await readBoardSource({
    source: 'greenhouse',
    boards: [{ source: 'greenhouse', board: 'acme', company: 'Acme', locationFilter: 'apac-remote' }],
    profiles,
    summary,
    found,
    fetchImpl,
    sleep: async () => {},
  });
  await readBoardSource({
    source: 'lever',
    boards: [{ source: 'lever', board: 'Acme', company: 'Acme', locationFilter: 'apac-remote' }],
    profiles,
    summary,
    found,
    fetchImpl,
    sleep: async () => {},
  });
  await readBoardSource({
    source: 'ashby',
    boards: [{ source: 'ashby', board: 'revenuecat', company: 'RevenueCat', locationFilter: 'apac-remote' }],
    profiles,
    summary,
    found,
    fetchImpl,
    sleep: async () => {},
  });

  assert.equal(summary.boards[0].locationFilter, 'apac-remote');
  assert.equal(summary.boards[0].locationFiltered, 1);
  assert.equal(summary.boards[0].matched, 2);
  assert.equal(summary.boards[1].locationFiltered, 1);
  assert.equal(summary.boards[1].matched, 1);
  assert.equal(summary.boards[2].locationFiltered, 1);
  assert.equal(summary.boards[2].matched, 1);

  assert.deepEqual(
    found.map(({ card }) => [card.source, card.id, card.countryRule, card.countryRuleConfirmedBy ?? null, card.directApply]),
    [
      ['greenhouse', '101', 'confirmed', 'location', true],
      ['greenhouse', '102', 'unconfirmed', null, false],
      ['lever', '0a1b2c3d-0000-4000-8000-000000000001', 'confirmed', 'location', true],
      ['ashby', '1b2c3d4e-0000-4000-8000-000000000001', 'confirmed', 'description', true],
    ],
  );
});

test('discovery, description confirmation/forget/prune, summary.newJobs, and review routing work end to end', async (t) => {
  const home = makeHome(t);
  mkdirSync(join(home, 'pdfs'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'pdfs/backend.pdf'), PDF_BYTES, { mode: 0o600 });

  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    config.autoSubmit = { dailyCap: 3, riskAcceptedAt: NOW };
    enableAutopilot(config, true, NOW);
    setApplicant(config, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', cvId: 'cv-backend' }, { confirmed: true, now: NOW });
    config.connector = { verifiedAt: NOW, cvCount: 1 };
    addBoard(config, { source: 'greenhouse', board: 'remoteinc', company: 'Remote Inc', locationFilter: 'apac-remote' }, NOW);
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['backend', 'go', 'postgresql', 'kubernetes'],
      search: { keywords: ['Backend'], locations: ['Vietnam'], workTypes: ['remote'] },
      pdf: { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' },
    }, NOW);
    doc.profiles[0].pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });

  const ghBoardJson = JSON.stringify({
    meta: { total: 4 },
    jobs: [
      { id: 201, title: 'Backend Engineer', location: { name: 'Ho Chi Minh City, Vietnam (Remote)' }, absolute_url: 'https://job-boards.greenhouse.io/remoteinc/jobs/201', first_published: '2026-12-09T00:00:00Z' },
      { id: 202, title: 'Backend Engineer', location: { name: 'Remote, APAC' }, absolute_url: 'https://job-boards.greenhouse.io/remoteinc/jobs/202', first_published: '2026-12-09T00:00:00Z' },
      { id: 203, title: 'Backend Engineer', location: { name: 'Remote, Global' }, absolute_url: 'https://job-boards.greenhouse.io/remoteinc/jobs/203', first_published: '2026-12-09T00:00:00Z' },
      { id: 204, title: 'Backend Engineer', location: { name: 'Remote, US' }, absolute_url: 'https://job-boards.greenhouse.io/remoteinc/jobs/204', first_published: '2026-12-09T00:00:00Z' },
    ],
  });

  const { fetchImpl } = stubFetch({
    'https://boards-api.greenhouse.io/robots.txt': { body: 'User-agent: *\nAllow: /\n' },
    'https://boards-api.greenhouse.io/v1/boards/remoteinc/jobs': { body: ghBoardJson },
    'https://boards-api.greenhouse.io/v1/boards/remoteinc/jobs/201': {
      body: JSON.stringify({ id: 201, content: '<p>Build and maintain backend services.</p><h3>Requirements</h3><ul><li>Go and PostgreSQL</li><li>Kubernetes</li></ul>' }),
    },
    'https://boards-api.greenhouse.io/v1/boards/remoteinc/jobs/202': {
      body: JSON.stringify({ id: 202, content: '<p>Build and maintain backend services.</p><h3>Requirements</h3><ul><li>Go and PostgreSQL</li><li>Kubernetes</li></ul><p>Remote across APAC.</p>' }),
    },
    'https://boards-api.greenhouse.io/v1/boards/remoteinc/jobs/203': {
      body: JSON.stringify({ id: 203, content: '<p>Build and maintain backend services.</p><h3>Requirements</h3><ul><li>Go and PostgreSQL</li><li>Kubernetes</li></ul><p>Hiring in Vietnam and Singapore.</p>' }),
    },
  });

  const summary = newRunSummary({ startedAt: NOW, pages: 1, headed: false, profileIds: ['backend'], browser: 'agent-browser' });
  const boards = readDocument(home, 'config').boards;
  const profiles = readDocument(home, 'profiles').profiles;
  const sources = boardSources({ boards, profiles, summary, fetchImpl, sleep: async () => {} });
  const res = await runDiscovery({ home, summary, sources, blocklist: [], clock: () => new Date(NOW), profiles });
  assert.equal(res.exitCode, 0);

  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs['greenhouse:204'], undefined);
  assert.equal(jobs['greenhouse:201'].countryRule, 'confirmed');
  assert.equal(jobs['greenhouse:201'].countryRuleConfirmedBy, 'location');
  assert.equal(jobs['greenhouse:201'].directApply, true);

  assert.equal(jobs['greenhouse:202'].countryRule, 'unconfirmed');
  assert.equal(jobs['greenhouse:202'].countryRuleConfirmedBy, undefined);

  // 203 upgraded from unconfirmed to confirmed via description read, AND reflected in summary.newJobs
  assert.equal(jobs['greenhouse:203'].countryRule, 'confirmed');
  assert.equal(jobs['greenhouse:203'].countryRuleConfirmedBy, 'description');
  const summaryById = new Map(summary.newJobs.map((j) => [j.id, j]));
  assert.equal(summaryById.get('greenhouse:201').countryRule, 'confirmed');
  assert.equal(summaryById.get('greenhouse:202').countryRule, 'unconfirmed');
  assert.equal(summaryById.get('greenhouse:203').countryRule, 'confirmed');

  // cv decide on 202 (unconfirmed) vs 201 and 203 (confirmed)
  const decide201 = decideCvForJob(home, {}, { jobId: 'greenhouse:201', now: NOW });
  assert.equal(decide201.needsReview, false);
  const decide203 = decideCvForJob(home, {}, { jobId: 'greenhouse:203', now: NOW });
  assert.equal(decide203.needsReview, false);
  const decide202 = decideCvForJob(home, {}, { jobId: 'greenhouse:202', now: NOW });
  assert.equal(decide202.needsReview, true);
  assert.equal(decide202.countryRuleUnconfirmed, true);
  assert.match(decide202.reviewReasons[0], /does not confirm eligibility from Vietnam/);

  // autopilot shortlist selects 201 (and skips 203 for same-company limit), skips 202 into needsReview
  const shortlisted = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(shortlisted.selected.map((s) => s.jobId), ['greenhouse:201']);
  assert.equal(shortlisted.skipped['company-queued'], 1);
  assert.deepEqual(shortlisted.needsReview.map((r) => r.jobId), ['greenhouse:202']);
  assert.match(shortlisted.needsReview[0].reviewReasons[0], /does not confirm eligibility from Vietnam/);

  // autopilot report exposes 202 in needsYou.review
  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(report.needsYou.review.map((r) => r.jobId), ['greenhouse:202']);

  // Unattended prepareApply refuses 202 for review, while assisted prepareApply succeeds for user-reviewed apply
  selectJobs(home, ['greenhouse:202'], 'backend', { now: NOW });
  saveForm(home, 'greenhouse:202', {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/remoteinc/jobs/202',
    fetchedAt: NOW,
    readFrom: 'api',
    page: { region: 'us', url: 'https://job-boards.greenhouse.io/remoteinc/jobs/202' },
    standard: [],
    fields: [],
    onScreenOnly: [],
  });
  const unattendedPrep = prepareApply(home, 'greenhouse:202', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(unattendedPrep.ready, false);
  assert.match(unattendedPrep.gates.find((b) => b.gate === 'unattended').reason, /does not confirm eligibility from Vietnam/);

  const assistedPrep = prepareApply(home, 'greenhouse:202', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedPrep.ready, true);

  // saveBoardDescriptions reconciles even on unchanged sha256
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:202'].countryRule = 'unconfirmed';
    doc.jobs['greenhouse:205'] = {
      ...doc.jobs['greenhouse:202'],
      id: 'greenhouse:205',
      sourceId: '205',
      status: 'new',
      selectedProfileId: null,
      cvDecision: undefined,
      descriptionFile: doc.jobs['greenhouse:203'].descriptionFile,
      descriptionSha256: doc.jobs['greenhouse:203'].descriptionSha256,
      countryRule: 'unconfirmed',
      countryRuleTarget: 'VN',
    };
    delete doc.jobs['greenhouse:205'].countryRuleConfirmedBy;
    const savedText = readDescriptionText(home, doc.jobs['greenhouse:203']);
    const saved = saveBoardDescriptions(
      home,
      doc,
      new Map([['greenhouse:205', savedText]]),
      { now: NOW },
    );
    assert.equal(saved.saved, 0);
    assert.equal(doc.jobs['greenhouse:205'].countryRule, 'confirmed');
    assert.equal(doc.jobs['greenhouse:205'].countryRuleConfirmedBy, 'description');
  });

  // forgetDescription and pruneDescriptions revert description-confirmed status and invalidate currentCvDecision
  const profilesDoc = readDocument(home, 'profiles');
  updateDocument(home, 'jobs', (doc) => {
    const j = doc.jobs['greenhouse:205'];
    j.cvDecision = buildCvDecisionRecord(home, profilesDoc, j, { jobTags: ['backend', 'go', 'postgresql', 'kubernetes'] }, NOW);
    assert.ok(currentCvDecision(j, { home, profilesDoc }));
  });
  forgetDescription(home, 'greenhouse:205', { now: NOW });
  const afterForget = readDocument(home, 'jobs').jobs['greenhouse:205'];
  assert.equal(afterForget.countryRule, 'unconfirmed');
  assert.equal(afterForget.countryRuleConfirmedBy, undefined);
  assert.equal(currentCvDecision(afterForget, { home, profilesDoc }), null);

  // Test pruneDescriptions reverting aged closed job confirmed by description
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:206'] = {
      ...doc.jobs['greenhouse:203'],
      id: 'greenhouse:206',
      sourceId: '206',
      status: 'closed',
      closedAt: '2026-09-01T00:00:00.000Z',
      countryRule: 'confirmed',
      countryRuleTarget: 'VN',
      countryRuleConfirmedBy: 'description',
    };
    const removed = pruneDescriptions(home, doc, { now: NOW });
    assert.ok(removed >= 1);
    assert.equal(doc.jobs['greenhouse:206'].countryRule, 'unconfirmed');
    assert.equal(doc.jobs['greenhouse:206'].countryRuleConfirmedBy, undefined);
  });
});

test('CLI board presets, add-preset, remove-preset, and --location-filter work end to end', (t) => {
  const home = makeHome(t);

  const presetsRes = runCli(home, ['board', 'presets']);
  assert.equal(presetsRes.status, 0, presetsRes.stderr);
  const presetsJson = JSON.parse(presetsRes.stdout);
  assert.equal(presetsJson.maxBoards, 50);
  assert.equal(presetsJson.presets.length, 2);

  // Pre-existing manual board overlapping vietnam-it
  const manualAdd = runCli(home, ['board', 'add', 'greenhouse', 'axon', '--company', 'Axon Hand Added', '--location-filter', 'vietnam']);
  assert.equal(manualAdd.status, 0, manualAdd.stderr);
  assert.equal(JSON.parse(manualAdd.stdout).board.locationFilter, 'vietnam');

  const addBoth = runCli(home, ['board', 'add-preset', 'vietnam-it', 'apac-remote-it']);
  assert.equal(addBoth.status, 0, addBoth.stderr);
  const addBothOut = JSON.parse(addBoth.stdout);
  assert.equal(addBothOut.added.length, 22);
  assert.equal(addBothOut.kept.length, 1);
  assert.equal(addBothOut.boards.length, 23);

  // Idempotent second call
  const addAgain = runCli(home, ['board', 'add-preset', 'vietnam-it', 'apac-remote-it']);
  assert.equal(addAgain.status, 0, addAgain.stderr);
  assert.equal(JSON.parse(addAgain.stdout).added.length, 0);

  // Clear filter on a manual board with --location-filter all
  const clearFilter = runCli(home, ['board', 'add', 'greenhouse', 'axon', '--company', 'Axon Hand Added', '--location-filter', 'all']);
  assert.equal(clearFilter.status, 0, clearFilter.stderr);
  assert.equal(JSON.parse(clearFilter.stdout).board.locationFilter, undefined);

  // Remove vietnam-it preserves manual axon and apac-remote-it
  const remVn = runCli(home, ['board', 'remove-preset', 'vietnam-it']);
  assert.equal(remVn.status, 0, remVn.stderr);
  const remOut = JSON.parse(remVn.stdout);
  assert.equal(remOut.removed.length, 14);
  assert.equal(remOut.keptManual.length, 1);
  assert.equal(remOut.boards.length, 9);

  // Invalid inputs exit 2
  assert.equal(runCli(home, ['board', 'add-preset', 'nope']).status, 2);
  assert.equal(runCli(home, ['board', 'remove-preset', 'nope']).status, 2);
  assert.equal(runCli(home, ['board', 'add', 'greenhouse', 'acme', '--company', 'Acme', '--location-filter', 'mars']).status, 2);
});
