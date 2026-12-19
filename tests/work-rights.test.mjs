import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, listJobs, selectJobs } from '../scripts/lib/applications.mjs';
import { beginSubmit, issueToken, prepareApply } from '../scripts/lib/apply.mjs';
import { reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { evaluateFirmLimits, evaluateWorkRightLimit } from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { planInboxPush } from '../scripts/lib/inbox.mjs';
import { answerQuestion, questionIdFor, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { enableApply, enableAutopilot, enableUnattended, setApplicant, setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, releaseApplyLock, updateDocument, withLock } from '../scripts/lib/store.mjs';
import { evaluateWorkRights, findWorkRightStatements, requiresWorkElsewhere } from '../scripts/lib/work-rights.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-work-rights-'));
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
        workRightCountries: ['VN'],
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

function seedJob(home, overrides = {}, { description = 'Flutter Dart mobile engineer building iOS and Android apps.', withDecision = true } = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  const id = overrides.id ?? 'greenhouse:6001';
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
    if (withDecision) {
      job.cvDecision = buildCvDecisionRecord(
        home,
        profilesDoc,
        job,
        { jobTags: TAGS, jobTagSource: 'job-description', cvId: 'cv-mobile', profileId: 'mobile', overlapPercent: 100 },
        NOW,
      );
    }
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

test('A. evaluateWorkRights handles fail, pass, unknown, regions, CRLF, all-caps, and 200k chars', () => {
  const failRows = [
    ['United Kingdom', 'This is a fully remote role within the UK. You must have the right to work in the UK.'],
    ['Remote', 'Fully remote within the UK'],
    ['Singapore', 'Must be based in Singapore.'],
    ['Remote', 'Must be based in Singapore and work closely with our Vietnam team.'],
    ['Remote', 'Must be authorized to work in the U.S. without sponsorship. We offer great benefits.'],
    ['Remote', 'Must be legally authorized to work in the US, UK, or Canada'],
    ['Worldwide', 'Applicants must have the right to work in the UK.'],
    ['Remote - APAC', 'Must be based in Singapore'],
    ['Remote', '- Right to work in the United Kingdom'],
    ['Remote', 'Candidates without the right to work in the UK will not be considered.'],
    ['Remote', 'We are unable to consider applicants who do not have the right to work in Australia.'],
    ['Remote', 'US citizens only'],
    ['Remote', 'Must be a Singapore citizen or PR.'],
    ['Remote', 'Only Singaporeans or PRs'],
    ['Remote', 'U.S. citizenship is required.'],
    ['Remote', 'Australian or New Zealand citizens only'],
    ['Remote', 'You must hold a valid EU work permit.'],
    ['Remote', 'Must have full working rights in Australia'],
    ['Remote', 'Must reside in California'],
    ['Remote (US only)', 'Build Flutter apps.'],
    ['Leeds, United Kingdom', 'Must be based in Leeds.'],
    ['Remote', 'Must be based in the UK, ideally London.'],
    ['Remote', 'Must have the right to work in the UK and not require sponsorship.'],
    ['Remote', 'This role requires visa sponsorship.'],
    ['Remote', 'Ứng viên phải có quyền làm việc hợp pháp tại Singapore.'],
    ['Remote', 'Bắt buộc sinh sống tại Nhật Bản.'],
    ['Remote', 'Chỉ tuyển ứng viên đang sinh sống tại Úc'],
    ['Remote', 'Phải có giấy phép lao động tại Đức'],
    ['Remote', 'Ứng viên phải có quốc tịch Mỹ'],
    ['Remote', 'Ứng viên cần được bảo lãnh visa.'],
  ];

  for (const [location, description] of failRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'fail', `expected fail for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const titleOnlyFail = evaluateWorkRights({
    job: { title: 'Flutter Developer (UK only)', location: 'Remote' },
    description: '',
    allowedCountries: ['VN'],
  });
  assert.equal(titleOnlyFail.status, 'fail');
  assert.equal(titleOnlyFail.cause, 'place');
  assert.deepEqual(titleOnlyFail.countries, ['GB']);

  const passRows = [
    ['Remote', 'Flutter Dart mobile engineer.'],
    ['Singapore', 'Our office is based in Singapore.'],
    ['Worldwide', 'We do not sponsor visas.'],
    ['Remote - Worldwide', 'You must be legally authorized to work.'],
    ['Remote', 'Work from anywhere in the world. We do not sponsor visas.'],
    ['Vietnam', 'We do not sponsor visas.'],
    ['Ho Chi Minh City, Vietnam', 'Visa sponsorship is available for foreign engineers.'],
    ['Ho Chi Minh City, Vietnam', 'You must have a valid work permit.'],
    ['Remote', 'Must be based in Singapore or Vietnam.'],
    ['Remote', 'You must have the right to work in Vietnam. We do not sponsor visas.'],
    ['Remote', 'Must be based in APAC.'],
    ['Remote', 'Must be located in Southeast Asia'],
    ['Remote', 'You must have the right to work in your country of residence. No visa sponsorship.'],
    ['Remote', 'You do not need the right to work in the UK.'],
    ['Remote', 'Right to work in the UK is a plus.'],
    ['Remote', 'Preferably based in Singapore'],
    ['Remote', 'Must be based in a US time zone'],
    ['Remote', 'We hire regardless of citizenship, visa status or national origin.'],
    ['Remote', 'Eligible to work from home two days a week.'],
    ['Remote', 'You must have 5 years of experience, and our team is based in Singapore.'],
    ['Remote', 'We build banking apps serving US citizens.'],
    ['Remote', 'Health insurance (US only)'],
    ['Remote', 'You must work with us in a fast-paced IT team.'],
    ['Remote', 'Proud sponsor of community events.'],
    ['Remote', 'Không yêu cầu sinh sống tại Singapore.'],
    ['Remote', 'Ưu tiên ứng viên đang sống tại Singapore'],
    ['Hà Nội, Việt Nam', 'Phải làm việc tại văn phòng.'],
    ['Remote', 'Phải sinh sống tại Việt Nam.'],
  ];

  for (const [location, description] of passRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'pass', `expected pass for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const unknownRows = [
    ['Remote', 'We do not sponsor visas.'],
    ['Singapore', 'We are unable to provide visa sponsorship.'],
    ['Remote - APAC', 'We do not sponsor visas.'],
    ['Remote', 'Visa sponsorship is available.'],
    ['Remote', 'If you require visa sponsorship, let us know.'],
    ['Remote', 'You must have a valid work permit.'],
    ['Remote', 'You must have the right to work in the country of employment.'],
    ['Remote', 'Must be based in Leeds.'],
    ['Remote', 'Do you have the right to work in the UK?'],
    ['Remote', 'If you are in the US, you must be authorized to work in the US.'],
    ['Remote', 'Must be based in Singapore or willing to relocate.'],
    ['Vietnam', 'Must be based in Singapore.'],
    ['Remote', 'Open to candidates worldwide. You must be based in the UK.'],
    ['Remote', 'Công ty không hỗ trợ visa.'],
    ['Remote', 'Công ty hỗ trợ xin giấy phép lao động.'],
  ];

  for (const [location, description] of unknownRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'unknown', `expected unknown for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const euText = 'You must have the right to work in the EU. We do not sponsor visas.';
  assert.equal(evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: euText, allowedCountries: ['DE'] }).status, 'pass');
  assert.equal(evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: euText, allowedCountries: ['GB'] }).status, 'fail');
  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'Must be legally authorized to work in the US, UK, or Canada', allowedCountries: ['US'] }).status,
    'pass',
  );

  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'Role overview.\r\nMust be based in Singapore.\r\n', allowedCountries: ['VN'] }).status,
    'fail',
  );
  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'MUST BE AUTHORIZED TO WORK IN THE US', allowedCountries: ['VN'] }).status,
    'fail',
  );

  const big = 'Flutter Dart mobile engineer building apps. '.repeat(5000);
  assert.ok(big.length >= 200000);
  const start = Date.now();
  const bigRes = evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: big, allowedCountries: ['VN'] });
  const elapsed = Date.now() - start;
  assert.equal(bigRes.status, 'pass');
  assert.ok(elapsed < 2000, `200k char evaluation took ${elapsed}ms`);

  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', 'VN'), true);
  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', 'SG'), false);
  assert.equal(requiresWorkElsewhere('', 'VN'), false);
  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', ''), false);
  assert.ok(findWorkRightStatements('You must have the right to work in the UK.').some((s) => s.kind === 'place' && s.strong && s.countries.includes('GB')));
});

test('B. evaluateWorkRightLimit produces exact fail and unknown reasons', () => {
  const profile = { search: { workRightCountries: ['VN'] } };

  const ukFail = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'You must have the right to work in the UK.',
  });
  assert.equal(ukFail.status, 'fail');
  assert.equal(
    ukFail.reason,
    'This job is only for people who can already work or live in United Kingdom, and the search profile says you can work in Vietnam without visa sponsorship.',
  );

  const sponsorFail = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'This role requires visa sponsorship.',
  });
  assert.equal(sponsorFail.status, 'fail');
  assert.equal(
    sponsorFail.reason,
    'This job says the applicant needs visa sponsorship, and the search profile skips jobs that need it.',
  );

  const unknownRefused = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'We do not sponsor visas.',
  });
  assert.equal(unknownRefused.status, 'unknown');
  assert.equal(
    unknownRefused.reason,
    'This job says it does not sponsor visas, and cv-apply cannot tell whether people in Vietnam can apply; check it with the user.',
  );
});

test('C. setting normalization, evaluateFirmLimits without setting, and CLI round trip', (t) => {
  const home = makeHome(t);
  const job = { title: 'Dev', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' };
  const ukDesc = 'You must have the right to work in the UK.';

  const baseEval = evaluateFirmLimits({
    job,
    profile: { search: { workTypes: ['remote'], postedWithin: 'week' } },
    description: ukDesc,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(baseEval.checks.workRights.status, 'not-set');
  assert.equal(baseEval.checks.workRights.firm, false);
  assert.equal(baseEval.ok, true);
  assert.equal(baseEval.hasFailure, false);
  assert.equal(baseEval.hasUnknown, false);

  const doc = { schemaVersion: 1, profiles: [] };
  const baseInput = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    search: { keywords: ['Flutter'], locations: ['Vietnam'], workTypes: ['remote'] },
  };
  const saved = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: ['Vietnam', 'DE'] } }, NOW);
  assert.deepEqual(saved.search.workRightCountries, ['DE', 'VN']);

  for (const offVal of [undefined, null, []]) {
    const p = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: offVal } }, NOW);
    assert.equal(Object.hasOwn(p.search, 'workRightCountries'), false);
  }

  const eu27 = [
    'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
    'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  ];
  const saved27 = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: eu27 } }, NOW);
  assert.equal(saved27.search.workRightCountries.length, 27);

  assert.throws(() => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: ['Atlantis'] } }, NOW), UserError);
  assert.throws(() => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: 'VN' } }, NOW), UserError);

  const cliPayload = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    tags: TAGS,
    search: {
      keywords: ['Flutter'],
      locations: ['Vietnam'],
      workTypes: ['remote'],
      workRightCountries: ['Vietnam', 'DE'],
    },
  };
  const upRes = runCli(home, ['profile', 'upsert'], JSON.stringify(cliPayload));
  assert.equal(upRes.status, 0, upRes.stderr);
  const listRes = runCli(home, ['profile', 'list']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listed = JSON.parse(listRes.stdout).find((p) => p.id === 'mobile');
  assert.deepEqual(listed.search.workRightCountries, ['DE', 'VN']);
});

test('D. stages enforce workRightCountries across shortlist, report, prepareApply, beginSubmit, handoff, selectJobs, inbox, cv decide, and listJobs', async (t) => {
  const home = setupProfileWorld(t);

  // Use real decideCvForJob for shortlist cases so unverified must-have path is exercised
  seedJob(home, { id: 'greenhouse:6011', location: 'Remote', countryRule: 'unconfirmed' }, {
    description: 'Flutter Dart mobile engineer. You must have the right to work in the UK.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6012', location: 'Remote' }, {
    description: 'Flutter Dart mobile engineer. Must be based in Singapore.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6013', location: 'Remote' }, {
    description: 'Flutter Dart mobile engineer. We do not sponsor visas.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6014', location: 'Ho Chi Minh City, Vietnam' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps.',
    withDecision: false,
  });

  for (const id of ['greenhouse:6011', 'greenhouse:6012', 'greenhouse:6013', 'greenhouse:6014']) {
    decideCvForJob(home, { jobTags: TAGS }, { jobId: id, now: NOW });
  }
  const jobsAfterDecide = readDocument(home, 'jobs').jobs;
  assert.equal(jobsAfterDecide['greenhouse:6012'].cvDecision.needsReview, true);

  const reportBefore = reportAutopilot(home, { now: NOW, timeZone: TZ });
  const reviewIdsBefore = reportBefore.needsYou.review.map((r) => r.jobId);
  assert.equal(reviewIdsBefore.includes('greenhouse:6011'), false);
  assert.equal(reviewIdsBefore.includes('greenhouse:6012'), false);

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:6014']);
  const ex6011 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6011');
  const ex6012 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6012');
  assert.equal(ex6011.reason, 'firm-limits');
  assert.match(ex6011.detail, /United Kingdom/);
  assert.equal(ex6012.reason, 'firm-limits');
  assert.match(ex6012.detail, /Singapore/);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6011' || r.jobId === 'greenhouse:6012'), false);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6013'), true);

  // prepareApply assisted vs unattended
  seedJob(home, { id: 'greenhouse:6021', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'You must have the right to work in the UK.',
  });
  seedJob(home, { id: 'greenhouse:6022', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'We do not sponsor visas.',
  });
  seedJob(home, { id: 'greenhouse:6023', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'Flutter Dart mobile engineer.',
  });
  for (const id of ['greenhouse:6021', 'greenhouse:6022', 'greenhouse:6023']) {
    seedCleanGreenhouseForm(home, id);
  }

  const assistedFail = prepareApply(home, 'greenhouse:6021', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedFail.ready, false);
  assert.equal(gateOf(assistedFail, 'firm-limits').ok, false);

  const assistedUnknown = prepareApply(home, 'greenhouse:6022', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedUnknown.ready, true);
  assert.ok(assistedUnknown.firmLimits.warnings.some((w) => w.startsWith('Check with the user: ') && w.includes('does not sponsor visas')));

  const autoUnknown = prepareApply(home, 'greenhouse:6022', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoUnknown.ready, false);
  assert.equal(gateOf(autoUnknown, 'unattended').ok, false);

  // beginSubmit refuses when description changes to UK-only after prepareApply
  const readyPlan = prepareApply(home, 'greenhouse:6023', { now: NOW, timeZone: TZ });
  assert.equal(readyPlan.ready, true);
  withLock(home, () => acquireApplyLock(home, 'greenhouse:6023', NOW));
  const issued = issueToken(home, { jobId: 'greenhouse:6023', planSha256: readyPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  const job6023 = readDocument(home, 'jobs').jobs['greenhouse:6023'];
  writeJobDescription(home, job6023, 'You must have the right to work in the UK.', { source: 'board-api', now: NOW });
  assert.throws(
    () => beginSubmit(home, { jobId: 'greenhouse:6023', token: issued.token, planSha256: readyPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /United Kingdom/.test(err.message),
  );
  withLock(home, () => releaseApplyLock(home, 'greenhouse:6023'));

  // prepareHandoff
  const handoffUnknown = await prepareHandoff(home, 'greenhouse:6022', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(handoffUnknown.ready, true);
  assert.equal(handoffUnknown.warnings.filter((w) => w.includes('does not sponsor visas')).length, 1);

  const handoffFail = await prepareHandoff(home, 'greenhouse:6021', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(handoffFail.ready, false);
  assert.equal(gateOf(handoffFail, 'firm-limits').ok, false);

  const handoffOverride = await prepareHandoff(home, 'greenhouse:6021', { profileId: 'mobile', allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(handoffOverride.ready, true);

  // selectJobs
  seedJob(home, { id: 'greenhouse:6031', location: 'Remote' }, { description: 'You must have the right to work in the UK.' });
  seedJob(home, { id: 'greenhouse:6032', location: 'Remote' }, { description: 'We do not sponsor visas.' });
  assert.throws(
    () => selectJobs(home, ['greenhouse:6031'], 'mobile', { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('United Kingdom'),
  );
  const selectedUnknown = selectJobs(home, ['greenhouse:6032'], 'mobile', { now: NOW });
  assert.deepEqual(selectedUnknown.selected.map((s) => s.id), ['greenhouse:6032']);

  // planInboxPush
  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
  });
  const inboxPlan = planInboxPush(home, { account: LIVE_ACCOUNT, now: NOW });
  const skippedById = new Map(inboxPlan.skippedJobs.map((s) => [s.jobId, s]));
  assert.equal(skippedById.get('greenhouse:6031')?.reason, 'outside-search-rules');
  assert.equal(inboxPlan.calls.some((c) => c.jobId === 'greenhouse:6032'), true);

  // decideCvForJob
  const decFail = decideCvForJob(home, { jobTags: TAGS }, { jobId: 'greenhouse:6031', now: NOW });
  assert.equal(decFail.searchRules.ok, false);
  assert.match(decFail.searchRules.reason, /United Kingdom/);

  // listJobs
  const listed = listJobs(home);
  const byId = new Map(listed.jobs.map((j) => [j.id, j]));
  assert.match(byId.get('greenhouse:6031').skipReason, /United Kingdom/);
  assert.equal(Object.hasOwn(byId.get('greenhouse:6032'), 'skipReason'), false);
});

test('E. saved work-authorisation and sponsorship answers never cross countries', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'VN' }, { now: NOW });
  setStandardAnswer(home, { topic: 'sponsorship', value: 'No', country: 'VN' }, { now: NOW });

  const authLabel = 'Are you legally authorized to work in the country for which you are applying?';
  const sponsorLabel = 'Will you now or in the future require sponsorship for employment visa status?';
  const ukAuthLabel = 'Are you legally authorized to work in the United Kingdom?';

  const makeFields = (labels) => labels.map((label) => ({
    questionId: questionIdFor(label),
    fieldKey: questionIdFor(label),
    label,
    description: '',
    required: true,
    kind: 'yes-no',
    multiline: false,
    options: ['Yes', 'No'],
    block: null,
  }));

  const addAndSave = (id, location, description, labels = [authLabel, sponsorLabel]) => {
    seedJob(home, { id, location }, { description, withDecision: false });
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields(labels),
      standard: [],
      onScreenOnly: [],
    });
    return resolveForm(home, id);
  };

  for (const [id, loc, desc] of [
    ['greenhouse:7001', 'Singapore, Vietnam', 'Flutter engineer.'],
    ['greenhouse:7002', 'Singapore', 'Flutter engineer.'],
    ['greenhouse:7003', 'Remote', 'Flutter engineer.'],
    ['greenhouse:7004', 'Vietnam', 'Must have the right to work in Singapore.'],
  ]) {
    const res = addAndSave(id, loc, desc);
    assert.equal(res.questions[0].answer.state, 'ask', `${id} auth`);
    assert.equal(res.questions[1].answer.state, 'ask', `${id} sponsor`);
  }

  const vnPlain = addAndSave('greenhouse:7005', 'Ho Chi Minh City, Vietnam', 'Flutter engineer.', [authLabel, sponsorLabel, ukAuthLabel]);
  assert.equal(vnPlain.questions[0].answer.state, 'saved');
  assert.equal(vnPlain.questions[0].answer.value, 'Yes');
  assert.equal(vnPlain.questions[1].answer.state, 'saved');
  assert.equal(vnPlain.questions[1].answer.value, 'No');
  assert.equal(vnPlain.questions[2].answer.state, 'ask');

  // Region-scoped per-question answer reuse isolation
  const bankLabel = 'Do you hold permanent work authorization here?';
  seedJob(home, { id: 'greenhouse:7010', location: 'Vietnam' }, { description: 'Plain Vietnam job 1.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7011', location: 'Vietnam' }, { description: 'Plain Vietnam job 2.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7012', location: 'Vietnam' }, { description: 'Must be based in Singapore.', withDecision: false });

  for (const id of ['greenhouse:7010', 'greenhouse:7011', 'greenhouse:7012']) {
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields([bankLabel]),
      standard: [],
      onScreenOnly: [],
    });
  }

  const qId = questionIdFor(bankLabel);
  answerQuestion(home, { jobId: 'greenhouse:7010', questionId: qId, value: 'Yes', scope: 'region' }, { now: NOW });
  assert.equal(resolveForm(home, 'greenhouse:7011').questions[0].answer.state, 'saved');
  assert.equal(resolveForm(home, 'greenhouse:7012').questions[0].answer.state, 'ask');

  const bankLabel2 = 'Are you legally authorized to work without restrictions?';
  const qId2 = questionIdFor(bankLabel2);
  seedJob(home, { id: 'greenhouse:7013', location: 'Vietnam' }, { description: 'Must be based in Singapore.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7014', location: 'Vietnam' }, { description: 'Plain Vietnam job.', withDecision: false });
  for (const id of ['greenhouse:7013', 'greenhouse:7014']) {
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields([bankLabel2]),
      standard: [],
      onScreenOnly: [],
    });
  }
  answerQuestion(home, { jobId: 'greenhouse:7013', questionId: qId2, value: 'Yes', scope: 'region' }, { now: NOW });
  assert.equal(resolveForm(home, 'greenhouse:7014').questions[0].answer.state, 'ask');
});

