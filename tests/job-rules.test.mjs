import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, listJobs, selectJobs } from '../scripts/lib/applications.mjs';
import { beginSubmit, issueToken, prepareApply } from '../scripts/lib/apply.mjs';
import { shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, currentCvDecision, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import {
  EXCLUDABLE_LEVELS,
  evaluateExcludedLevels,
  evaluateFirmLimits,
  jobRuleIssue,
  searchRuleIssue,
  statedLevels,
} from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { planInboxPush } from '../scripts/lib/inbox.mjs';
import {
  evaluateWorkTypePlace,
  resolvePlaceCountries,
  searchWorkTypes,
  workTypeCountriesFor,
} from '../scripts/lib/location.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { buildSearchUrl } from '../scripts/lib/search-url.mjs';
import { enableApply, enableAutopilot, enableUnattended, setApplicant, setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, updateDocument, withLock } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const SCREEN_SHA = 'c'.repeat(64);
const ACCOUNT_EMAIL = 'minh@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Minh Tran Mobile Developer Flutter Dart iOS Android 4 years experience']);
const TAGS = ['flutter', 'dart', 'mobile', 'ios', 'android'];
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-job-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', TZ: 'UTC' },
    input,
    encoding: 'utf8',
  });
}

function setupProfileWorld(t, { search = {} } = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableApply(config, 'lever', true, NOW);
    config.autoSubmit = { dailyCap: 10, riskAcceptedAt: NOW };
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    setApplicant(config, {
      firstName: 'Minh',
      lastName: 'Tran',
      email: ACCOUNT_EMAIL,
      phone: '+84 909 000 222',
      location: 'Ho Chi Minh City, Vietnam',
      cvId: 'cv-mobile',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Flutter mobile roles',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: TAGS,
      search: {
        keywords: ['Flutter'],
        locations: ['Vietnam', 'Singapore', 'United Kingdom'],
        workTypes: ['remote', 'hybrid'],
        workTypeCountries: { hybrid: ['Vietnam'] },
        excludedLevels: ['internship', 'fresher'],
        postedWithin: 'week',
        ...search,
      },
    }, NOW);
    writeFileSync(join(home, 'pdfs/mobile.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  return home;
}

function seedJob(home, overrides = {}, { description = 'Flutter Dart mobile engineer building iOS and Android apps.' } = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  const id = overrides.id ?? 'greenhouse:5001';
  const [source, sourceId] = id.split(':');
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id,
      source,
      sourceId,
      board: 'acme',
      url: `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`,
      title: 'Flutter Developer',
      company: `Acme ${sourceId}`,
      location: 'Ho Chi Minh City, Vietnam',
      workType: 'remote',
      postedAt: '2026-12-09',
      status: 'new',
      firstSeenAt: '2026-12-08T00:00:00.000Z',
      lastSeenAt: '2026-12-09T00:00:00.000Z',
      alternates: [],
      profileIds: ['mobile'],
      ...overrides,
    };
    doc.jobs[id] = job;
    writeJobDescription(home, job, description, { source: 'board-api', now: NOW });
    job.cvDecision = buildCvDecisionRecord(
      home,
      profilesDoc,
      job,
      { jobTags: TAGS, jobTagSource: 'job-description', cvId: 'cv-mobile', profileId: 'mobile', overlapPercent: 100 },
      NOW,
    );
  });
}

function seedCleanGreenhouseForm(home, jobId) {
  const parsed = JSON.parse(greenhouseRaw);
  parsed.compliance = [];
  parsed.questions = parsed.questions.slice(0, 5);
  const job = readDocument(home, 'jobs').jobs[jobId];
  parsed.absolute_url = job.url;
  parsed.id = Number(job.sourceId) || 1;
  const form = parseGreenhouseForm(JSON.stringify(parsed));
  saveForm(home, jobId, {
    jobId,
    source: 'greenhouse',
    board: job.board ?? 'acme',
    region: job.region ?? 'us',
    formUrl: job.url,
    readFrom: 'board-api',
    fetchedAt: NOW,
    ...form,
  });
}

function gateOf(plan, name) {
  return plan.gates.find((g) => g.gate === name);
}

test('reproduction: shortlistAutopilot excludes Flutter Developer Intern', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5001', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  const result = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(result.selected, []);
  const entry = result.excluded.find((item) => item.jobId === 'greenhouse:5001');
  assert.ok(entry);
  assert.equal(entry.detail, 'This is an internship job, and the search profile skips internship and fresher jobs.');
});

test('reproduction: shortlistAutopilot excludes hybrid job in Singapore when hybrid is limited to Vietnam', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5002', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  const result = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(result.selected, []);
  const entry = result.excluded.find((item) => item.jobId === 'greenhouse:5002');
  assert.ok(entry);
  assert.equal(entry.detail, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');
});

test('shortlistAutopilot keeps matching jobs, excludes mismatches, and routes unclear jobs to needsReview', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5011', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5012', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5013', title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' });
  seedJob(home, { id: 'greenhouse:5014', title: 'Flutter Developer', workType: 'remote', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5015', title: 'Flutter Developer', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5016', title: 'Flutter Developer', workType: 'hybrid', location: '' });
  seedJob(home, { id: 'greenhouse:5017', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam' });
  seedJob(
    home,
    { id: 'greenhouse:5018', title: 'Flutter Developer', workType: 'remote', location: 'Remote', countryRule: 'unconfirmed' },
    { description: 'Flutter Dart mobile engineer building iOS and Android apps. Must be based in the United Kingdom.' },
  );

  const result = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(result.selected.map((s) => s.jobId).sort(), ['greenhouse:5013', 'greenhouse:5014', 'greenhouse:5015']);

  const ex5011 = result.excluded.find((e) => e.jobId === 'greenhouse:5011');
  assert.equal(ex5011.detail, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');
  const ex5012 = result.excluded.find((e) => e.jobId === 'greenhouse:5012');
  assert.equal(ex5012.detail, 'This is an internship job, and the search profile skips internship and fresher jobs.');

  const reviewIds = result.needsReview.map((r) => r.jobId).sort();
  assert.deepEqual(reviewIds, ['greenhouse:5016', 'greenhouse:5017', 'greenhouse:5018']);
  const rev5016 = result.needsReview.find((r) => r.jobId === 'greenhouse:5016');
  assert.ok(rev5016.reviewReasons.some((r) => /cannot tell which country it is in/.test(r)));
  const rev5017 = result.needsReview.find((r) => r.jobId === 'greenhouse:5017');
  assert.ok(rev5017.reviewReasons.some((r) => /names several levels \(fresher and senior\)/.test(r)));
});

test('prepareApply assisted and unattended handle clear mismatches and unclear cases', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5021', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore', status: 'potential', selectedProfileId: 'mobile' });
  seedJob(home, { id: 'greenhouse:5022', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam', status: 'potential', selectedProfileId: 'mobile' });
  seedJob(home, { id: 'greenhouse:5023', title: 'Flutter Developer', workType: 'hybrid', location: '', status: 'potential', selectedProfileId: 'mobile' });
  seedJob(home, { id: 'greenhouse:5024', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam', status: 'potential', selectedProfileId: 'mobile' });
  for (const id of ['greenhouse:5021', 'greenhouse:5022', 'greenhouse:5023', 'greenhouse:5024']) {
    seedCleanGreenhouseForm(home, id);
  }

  for (const unattended of [false, true]) {
    const placeFail = prepareApply(home, 'greenhouse:5021', { unattended, now: NOW, timeZone: TZ });
    assert.equal(placeFail.ready, false);
    assert.equal(gateOf(placeFail, 'worktype').ok, false);
    assert.equal(gateOf(placeFail, 'worktype').reason, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');

    const levelFail = prepareApply(home, 'greenhouse:5022', { unattended, now: NOW, timeZone: TZ });
    assert.equal(levelFail.ready, false);
    assert.equal(gateOf(levelFail, 'firm-limits').ok, false);
    assert.equal(gateOf(levelFail, 'firm-limits').reason, 'This is an internship job, and the search profile skips internship and fresher jobs.');
  }

  const assistedPlaceUnknown = prepareApply(home, 'greenhouse:5023', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedPlaceUnknown.ready, true);
  assert.ok(assistedPlaceUnknown.firmLimits.warnings.some((w) => w.startsWith('Check with the user: ') && w.includes('cannot tell which country it is in')));

  const autoPlaceUnknown = prepareApply(home, 'greenhouse:5023', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlaceUnknown.ready, false);
  assert.equal(gateOf(autoPlaceUnknown, 'unattended').ok, false);
  assert.match(gateOf(autoPlaceUnknown, 'unattended').reason, /cannot tell which country it is in/);

  const assistedLevelUnknown = prepareApply(home, 'greenhouse:5024', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedLevelUnknown.ready, true);
  assert.ok(assistedLevelUnknown.firmLimits.warnings.some((w) => w.startsWith('Check with the user: ') && w.includes('names several levels (fresher and senior)')));

  const autoLevelUnknown = prepareApply(home, 'greenhouse:5024', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoLevelUnknown.ready, false);
  assert.equal(gateOf(autoLevelUnknown, 'unattended').ok, false);
  assert.match(gateOf(autoLevelUnknown, 'unattended').reason, /names several levels \(fresher and senior\)/);
});

test('beginSubmit refuses when location or title changes to mismatch rules after prepareApply', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5031', title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', status: 'potential', selectedProfileId: 'mobile' });
  seedCleanGreenhouseForm(home, 'greenhouse:5031');

  const plan = prepareApply(home, 'greenhouse:5031', { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);

  withLock(home, () => acquireApplyLock(home, 'greenhouse:5031', NOW));
  const issuedLoc = issueToken(home, { jobId: 'greenhouse:5031', planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:5031'].location = 'Singapore';
  });
  assert.throws(
    () => beginSubmit(home, { jobId: 'greenhouse:5031', token: issuedLoc.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /hybrid in Singapore/.test(err.message),
  );

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:5031'].location = 'Ho Chi Minh City, Vietnam';
  });
  const issuedTitle = issueToken(home, { jobId: 'greenhouse:5031', planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:5031'].title = 'Flutter Developer Intern';
  });
  assert.throws(
    () => beginSubmit(home, { jobId: 'greenhouse:5031', token: issuedTitle.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /internship job/.test(err.message),
  );
});

test('level matching handles English and Vietnamese titles, false-positive boundaries, and stated description lines', () => {
  const profile = { search: { excludedLevels: ['internship', 'fresher'] } };

  const shouldFail = [
    'Flutter Intern',
    'Flutter Interns',
    'Thực tập sinh Flutter',
    'TTS Lập trình viên Flutter',
    'Fresher Flutter',
    'Graduate Software Engineer',
    'Entry-level Developer',
    'Lập trình viên mới tốt nghiệp',
  ];
  for (const title of shouldFail) {
    const res = evaluateExcludedLevels({ job: { title }, profile });
    assert.equal(res.status, 'fail', title);
  }

  const shouldPass = [
    'Flutter Developer',
    'Internal Tools Developer',
    'International Payments Engineer',
    'TTS Engineer',
    'Junior Flutter Developer',
    'Senior Flutter Developer',
  ];
  for (const title of shouldPass) {
    const res = evaluateExcludedLevels({ job: { title }, profile });
    assert.equal(res.status, 'pass', title);
  }

  assert.deepEqual(statedLevels('Internals Engineer'), []);
  assert.deepEqual(statedLevels('Internally Built'), []);
  assert.deepEqual(statedLevels('Internet Platform Engineer'), []);
  assert.deepEqual(statedLevels('Thực tập trung'), []);
  assert.deepEqual(statedLevels('Sinh viên năm cuối'), ['fresher']);
  assert.deepEqual(statedLevels('Sinh viên năm 4'), ['fresher']);

  assert.equal(
    evaluateExcludedLevels({ job: { title: 'Flutter Developer' }, profile, description: 'Cấp bậc: Thực tập sinh' }).status,
    'fail',
  );
  assert.equal(
    evaluateExcludedLevels({ job: { title: 'Flutter Developer' }, profile, description: 'Seniority level\nInternship' }).status,
    'fail',
  );
  assert.equal(
    evaluateExcludedLevels({ job: { title: 'Flutter Developer' }, profile, description: 'Trình độ: Graduate' }).status,
    'pass',
  );
});

test('country helpers resolve metro names, workTypeCountriesFor, searchWorkTypes, and evaluateWorkTypePlace', () => {
  assert.deepEqual(resolvePlaceCountries('Ho Chi Minh City Metropolitan Area'), ['VN']);
  assert.deepEqual(resolvePlaceCountries('Greater Ho Chi Minh City Area'), ['VN']);
  assert.deepEqual(resolvePlaceCountries('Hanoi Capital Region'), ['VN']);
  assert.deepEqual(resolvePlaceCountries('TP. Hồ Chí Minh'), ['VN']);
  assert.deepEqual(resolvePlaceCountries('Greater London'), ['GB']);
  assert.deepEqual(resolvePlaceCountries('Greater Sydney Area'), ['AU']);
  assert.deepEqual(resolvePlaceCountries(''), []);
  assert.deepEqual(resolvePlaceCountries('Remote'), []);
  assert.deepEqual(resolvePlaceCountries('APAC'), []);

  assert.equal(workTypeCountriesFor({}, 'hybrid'), null);
  assert.equal(workTypeCountriesFor({ workTypeCountries: {} }, 'hybrid'), null);
  assert.deepEqual(workTypeCountriesFor({ workTypeCountries: { hybrid: ['VN', 42] } }, 'hybrid'), ['VN']);
  assert.deepEqual(workTypeCountriesFor({ workTypeCountries: { hybrid: 'VN' } }, 'hybrid'), []);
  assert.deepEqual(workTypeCountriesFor({ workTypeCountries: 'bad' }, 'hybrid'), []);

  const search = { workTypes: ['remote', 'hybrid'], workTypeCountries: { hybrid: ['VN'] } };
  assert.deepEqual(searchWorkTypes(search, 'Vietnam'), ['remote', 'hybrid']);
  assert.deepEqual(searchWorkTypes(search, 'Singapore'), ['remote']);
  assert.deepEqual(searchWorkTypes(search, 'Remote'), ['remote', 'hybrid']);
  assert.deepEqual(searchWorkTypes({ workTypes: ['hybrid'], workTypeCountries: { hybrid: ['VN'] } }, 'Singapore'), []);

  assert.equal(evaluateWorkTypePlace({ location: 'Vietnam', workType: 'hybrid', allowedCountries: [] }).status, 'unknown');
  assert.equal(evaluateWorkTypePlace({ location: '', workType: 'hybrid', allowedCountries: ['VN'] }).status, 'unknown');
  assert.equal(evaluateWorkTypePlace({ location: 'Singapore', workType: 'hybrid', allowedCountries: ['VN'] }).status, 'fail');
  assert.equal(evaluateWorkTypePlace({ location: 'Ho Chi Minh City, Vietnam; Singapore', workType: 'hybrid', allowedCountries: ['VN'] }).status, 'unknown');
  assert.equal(evaluateWorkTypePlace({ location: 'Ho Chi Minh City, Vietnam', workType: 'hybrid', allowedCountries: ['VN'] }).status, 'pass');
  assert.equal(
    evaluateWorkTypePlace({
      location: 'Ho Chi Minh City, Vietnam',
      description: 'Must reside in United States.',
      workType: 'hybrid',
      allowedCountries: ['VN'],
    }).status,
    'unknown',
  );
  assert.equal(evaluateWorkTypePlace({ location: 'Remote', workType: 'remote', allowedCountries: ['VN'] }).status, 'unknown');
});

test('settings normalize and validate workTypeCountries and excludedLevels and keep absent keys unwritten', () => {
  const doc = { schemaVersion: 1, profiles: [] };
  const baseInput = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    search: {
      keywords: ['Flutter'],
      locations: ['Vietnam', 'Singapore'],
      workTypes: ['remote', 'hybrid'],
      seniority: ['mid-senior'],
    },
  };

  const savedPlain = upsertProfile(doc, baseInput, NOW);
  assert.equal(Object.hasOwn(savedPlain.search, 'workTypeCountries'), false);
  assert.equal(Object.hasOwn(savedPlain.search, 'excludedLevels'), false);

  const savedRuled = upsertProfile(doc, {
    ...baseInput,
    search: {
      ...baseInput.search,
      workTypeCountries: { hybrid: ['Vietnam'] },
      excludedLevels: ['internship', 'fresher'],
    },
  }, NOW);
  assert.deepEqual(savedRuled.search.workTypeCountries, { hybrid: ['VN'] });
  assert.deepEqual(savedRuled.search.excludedLevels, ['internship', 'fresher']);

  const savedCleared = upsertProfile(doc, {
    ...baseInput,
    search: { ...baseInput.search, workTypeCountries: {}, excludedLevels: [] },
  }, NOW);
  assert.equal(Object.hasOwn(savedCleared.search, 'workTypeCountries'), false);
  assert.equal(Object.hasOwn(savedCleared.search, 'excludedLevels'), false);

  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workTypeCountries: ['VN'] } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workTypeCountries: { contract: ['VN'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workTypeCountries: { onsite: ['VN'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workTypeCountries: { hybrid: [] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workTypeCountries: { hybrid: ['Atlantis'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, {
      ...baseInput,
      search: { ...baseInput.search, firmLimits: { workType: false }, workTypeCountries: { hybrid: ['VN'] } },
    }, NOW),
    /firmLimits\.workType is false/,
  );
  assert.throws(
    () => upsertProfile(doc, {
      ...baseInput,
      search: { ...baseInput.search, workTypes: ['hybrid'], workTypeCountries: { hybrid: ['VN'] } },
    }, NOW),
    /Singapore.*remove "Singapore".*allow a work type there/i,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, excludedLevels: ['bogus'] } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, excludedLevels: ['mid-senior'] } }, NOW),
    /seniority/,
  );
  assert.deepEqual(EXCLUDABLE_LEVELS, ['internship', 'fresher', 'junior', 'associate', 'mid-senior', 'director', 'executive']);
});

test('buildSearchUrl filters f_WT by place via workTypeCountries and stays identical without it', () => {
  const plain = {
    keywords: ['Flutter'],
    locations: ['Vietnam', 'Singapore'],
    workTypes: ['remote', 'hybrid'],
    seniority: [],
    postedWithin: 'week',
  };
  const ruled = { ...plain, workTypeCountries: { hybrid: ['VN'] } };

  const vnPlain = new URL(buildSearchUrl(plain, 'Vietnam'));
  const vnRuled = new URL(buildSearchUrl(ruled, 'Vietnam'));
  assert.equal(vnPlain.searchParams.get('f_WT'), '2,3');
  assert.equal(vnRuled.searchParams.get('f_WT'), '2,3');
  assert.equal(vnRuled.toString(), vnPlain.toString());

  const sgPlain = new URL(buildSearchUrl(plain, 'Singapore'));
  const sgRuled = new URL(buildSearchUrl(ruled, 'Singapore'));
  assert.equal(sgPlain.searchParams.get('f_WT'), '2,3');
  assert.equal(sgRuled.searchParams.get('f_WT'), '2');
});

test('searchRuleIssue and jobRuleIssue summarize clear fails and ignore workTypeConflict', () => {
  const profile = {
    id: 'mobile',
    search: {
      workTypes: ['remote', 'hybrid'],
      workTypeCountries: { hybrid: ['VN'] },
      excludedLevels: ['internship'],
    },
  };
  const conflictedHybridSg = {
    id: 'linkedin:1',
    title: 'Flutter Developer',
    workType: 'hybrid',
    workTypeConflict: true,
    location: 'Singapore',
    profileIds: ['mobile'],
  };
  assert.equal(
    searchRuleIssue(conflictedHybridSg, profile),
    'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.',
  );
  assert.equal(
    jobRuleIssue(conflictedHybridSg, [profile]),
    'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.',
  );
  assert.equal(searchRuleIssue({ id: 'linkedin:2', title: 'Flutter Developer', workType: 'remote', location: 'Singapore' }, profile), null);
  assert.equal(searchRuleIssue({ id: 'linkedin:3', title: 'Flutter Intern', workType: 'hybrid', location: 'Vietnam' }, { id: 'plain', search: { workTypes: ['remote', 'hybrid'] } }), null);
  assert.equal(
    jobRuleIssue({ id: 'linkedin:4', title: 'Flutter Intern', workType: 'remote', location: 'Vietnam', profileIds: ['mobile', 'other'] }, [
      profile,
      { id: 'other', search: { workTypes: ['remote'] } },
    ]),
    null,
  );
});

test('manual selectJobs enforces search rules when set and leaves profiles without keys unchanged', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5041', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5042', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5043', title: 'Flutter Developer', workType: 'hybrid', location: '' });
  seedJob(home, { id: 'greenhouse:5044', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5045', title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' });

  assert.throws(
    () => selectJobs(home, ['greenhouse:5041'], 'mobile', { now: NOW }),
    (err) => err instanceof UserError
      && err.message.includes('This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.')
      && err.message.includes('apply handoff greenhouse:5041 --profile mobile --allow-firm-limits'),
  );
  assert.throws(
    () => selectJobs(home, ['greenhouse:5042'], 'mobile', { now: NOW }),
    (err) => err instanceof UserError
      && err.message.includes('This is an internship job, and the search profile skips internship and fresher jobs.')
      && err.message.includes('apply handoff greenhouse:5042 --profile mobile --allow-firm-limits'),
  );

  const selectedRuled = selectJobs(home, ['greenhouse:5043', 'greenhouse:5044', 'greenhouse:5045'], 'mobile', { now: NOW });
  assert.deepEqual(selectedRuled.selected.map((s) => s.id), ['greenhouse:5043', 'greenhouse:5044', 'greenhouse:5045']);

  const plainHome = setupProfileWorld(t, { search: { workTypeCountries: undefined, excludedLevels: undefined } });
  seedJob(plainHome, { id: 'greenhouse:5041', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(plainHome, { id: 'greenhouse:5042', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  const selectedPlain = selectJobs(plainHome, ['greenhouse:5041', 'greenhouse:5042'], 'mobile', { now: NOW });
  assert.deepEqual(selectedPlain.selected.map((s) => s.id), ['greenhouse:5041', 'greenhouse:5042']);
});

test('runCli job select refusal names the exact apply handoff command that passes job and rule gates', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5046', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });

  const selRes = runCli(home, ['job', 'select', 'greenhouse:5046', '--profile', 'mobile']);
  assert.equal(selRes.status, 2);
  const errMsg = JSON.parse(selRes.stderr).error;
  const cmdMatch = /apply handoff \S+ --profile \S+ --allow-firm-limits/.exec(errMsg);
  assert.ok(cmdMatch, errMsg);
  assert.equal(cmdMatch[0], 'apply handoff greenhouse:5046 --profile mobile --allow-firm-limits');

  const handoffRes = runCli(home, cmdMatch[0].split(' '));
  assert.equal(handoffRes.status, 0, handoffRes.stderr);
  const handoffOut = JSON.parse(handoffRes.stdout);
  assert.equal(handoffOut.ready, true);
  assert.equal(gateOf(handoffOut, 'job').ok, true);
  assert.equal(gateOf(handoffOut, 'worktype').ok, true);
  assert.equal(gateOf(handoffOut, 'firm-limits').ok, true);
  assert.ok(handoffOut.warnings.some((w) => w.startsWith('Continuing past firm work type limit: ') && w.includes('hybrid in Singapore')));
});

test('listJobs sets skipReason only on new or potential mismatches when rules are active', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5051', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5052', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5053', title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' });
  seedJob(home, { id: 'greenhouse:5054', title: 'Flutter Developer', workType: 'hybrid', location: '' });
  seedJob(home, { id: 'greenhouse:5055', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5056', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore', status: 'skipped' });

  const listed = listJobs(home);
  const byId = new Map(listed.jobs.map((j) => [j.id, j]));
  assert.equal(byId.get('greenhouse:5051').skipReason, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');
  assert.equal(byId.get('greenhouse:5052').skipReason, 'This is an internship job, and the search profile skips internship and fresher jobs.');
  assert.equal(Object.hasOwn(byId.get('greenhouse:5053'), 'skipReason'), false);
  assert.equal(Object.hasOwn(byId.get('greenhouse:5054'), 'skipReason'), false);
  assert.equal(Object.hasOwn(byId.get('greenhouse:5055'), 'skipReason'), false);
  assert.equal(Object.hasOwn(byId.get('greenhouse:5056'), 'skipReason'), false);

  const plainHome = setupProfileWorld(t, { search: { workTypeCountries: undefined, excludedLevels: undefined } });
  seedJob(plainHome, { id: 'greenhouse:5057', title: 'Flutter Developer Intern', workType: 'hybrid', location: 'Singapore' });
  const plainListed = listJobs(plainHome);
  assert.equal(Object.hasOwn(plainListed.jobs[0], 'skipReason'), false);
});

test('prepareHandoff reports clear mismatches and unknown warnings, and allows --allow-firm-limits via CLI', async (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5061', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'greenhouse:5062', title: 'Flutter Developer', workType: 'hybrid', location: '' });
  seedJob(home, { id: 'greenhouse:5063', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam' });

  const blocked = await prepareHandoff(home, 'greenhouse:5061', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(blocked.ready, false);
  assert.equal(gateOf(blocked, 'firm-limits').ok, false);
  assert.match(gateOf(blocked, 'firm-limits').reason, /This is an internship job, and the search profile skips internship and fresher jobs\./);

  const cliOverride = runCli(home, ['apply', 'handoff', 'greenhouse:5061', '--profile', 'mobile', '--allow-firm-limits']);
  assert.equal(cliOverride.status, 0, cliOverride.stderr);
  const overridden = JSON.parse(cliOverride.stdout);
  assert.equal(overridden.ready, true);
  assert.ok(overridden.warnings.some((w) => w.startsWith('Continuing past firm level limit: ') && w.includes('This is an internship job')));

  const unknownPlace = await prepareHandoff(home, 'greenhouse:5062', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(unknownPlace.ready, true);
  assert.equal(unknownPlace.warnings.filter((w) => w.includes('cannot tell which country it is in')).length, 1);

  const unknownLevel = await prepareHandoff(home, 'greenhouse:5063', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(unknownLevel.ready, true);
  assert.equal(unknownLevel.warnings.filter((w) => w.includes('names several levels (fresher and senior)')).length, 1);
});

test('planInboxPush skips search rule mismatches including manual jobs matched by CV decision', (t) => {
  const home = setupProfileWorld(t);
  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
  });

  seedJob(home, { id: 'greenhouse:5071', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5072', title: 'Flutter Developer Intern', workType: 'remote', location: 'Vietnam' });
  seedJob(home, { id: 'manual:5073', board: undefined, url: 'https://example.com/jobs/5073', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore', profileIds: [], origin: 'manual' });
  seedJob(home, { id: 'greenhouse:5074', title: 'Flutter Developer', workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' });
  seedJob(home, { id: 'greenhouse:5075', title: 'Flutter Developer', workType: 'hybrid', location: '' });
  seedJob(home, { id: 'greenhouse:5076', title: 'Fresher/Senior Flutter Developer', workType: 'remote', location: 'Vietnam' });

  for (const prepare of [false, true]) {
    const plan = planInboxPush(home, { account: LIVE_ACCOUNT, prepare, now: NOW });
    const skippedById = new Map(plan.skippedJobs.map((s) => [s.jobId, s]));
    assert.equal(skippedById.get('greenhouse:5071')?.reason, 'outside-search-rules');
    assert.equal(skippedById.get('greenhouse:5071')?.detail, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');
    assert.equal(skippedById.get('greenhouse:5072')?.reason, 'outside-search-rules');
    assert.equal(skippedById.get('greenhouse:5072')?.detail, 'This is an internship job, and the search profile skips internship and fresher jobs.');
    assert.equal(skippedById.get('manual:5073')?.reason, 'outside-search-rules');
    assert.equal(skippedById.get('manual:5073')?.detail, 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.');
    assert.deepEqual(plan.calls.map((c) => c.jobId).sort(), ['greenhouse:5074', 'greenhouse:5075', 'greenhouse:5076']);
  }
});

test('decideCvForJob returns searchRules without storing it in job.cvDecision', (t) => {
  const home = setupProfileWorld(t);
  seedJob(home, { id: 'greenhouse:5081', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  seedJob(home, { id: 'greenhouse:5082', title: 'Flutter Developer', workType: 'remote', location: 'Vietnam' });
  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs['greenhouse:5081'].cvDecision;
    delete doc.jobs['greenhouse:5082'].cvDecision;
  });

  const failRes = decideCvForJob(home, { jobTags: TAGS }, { jobId: 'greenhouse:5081', now: NOW });
  assert.equal(failRes.saved, true);
  assert.deepEqual(failRes.searchRules, {
    ok: false,
    reason: 'This job is hybrid in Singapore, and the search profile accepts hybrid jobs only in Vietnam.',
  });

  const passRes = decideCvForJob(home, { jobTags: TAGS }, { jobId: 'greenhouse:5082', now: NOW });
  assert.equal(passRes.saved, true);
  assert.deepEqual(passRes.searchRules, { ok: true, reason: null });

  const jobsDoc = readDocument(home, 'jobs');
  const profilesDoc = readDocument(home, 'profiles');
  assert.equal(Object.hasOwn(jobsDoc.jobs['greenhouse:5081'].cvDecision, 'searchRules'), false);
  assert.equal(Object.hasOwn(jobsDoc.jobs['greenhouse:5082'].cvDecision, 'searchRules'), false);
  assert.ok(currentCvDecision(jobsDoc.jobs['greenhouse:5081'], { home, profilesDoc }));

  const plainHome = setupProfileWorld(t, { search: { workTypeCountries: undefined, excludedLevels: undefined } });
  seedJob(plainHome, { id: 'greenhouse:5083', title: 'Flutter Developer', workType: 'hybrid', location: 'Singapore' });
  const plainRes = decideCvForJob(plainHome, { jobTags: TAGS }, { jobId: 'greenhouse:5083', now: NOW });
  assert.equal(Object.hasOwn(plainRes, 'searchRules'), false);
});

test('runCli round trip saves workTypeCountries as ISO codes and excludedLevels in profile list', (t) => {
  const home = makeHome(t);
  const payload = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    tags: TAGS,
    search: {
      keywords: ['Flutter'],
      locations: ['Vietnam', 'Singapore'],
      workTypes: ['remote', 'hybrid'],
      workTypeCountries: { hybrid: ['Vietnam'] },
      excludedLevels: ['internship', 'fresher'],
    },
  };
  const upsertRes = runCli(home, ['profile', 'upsert'], JSON.stringify(payload));
  assert.equal(upsertRes.status, 0, upsertRes.stderr);

  const listRes = runCli(home, ['profile', 'list']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listed = JSON.parse(listRes.stdout);
  const saved = listed.find((p) => p.id === 'mobile');
  assert.deepEqual(saved.search.workTypeCountries, { hybrid: ['VN'] });
  assert.deepEqual(saved.search.excludedLevels, ['internship', 'fresher']);
});
