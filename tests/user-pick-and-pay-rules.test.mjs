import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, recordApplication, selectJobs } from '../scripts/lib/applications.mjs';
import {
  ITVIEC_MAX_PDF_BYTES,
  beginSubmit,
  createItviecAttendedContext,
  evaluateGates,
  evaluateUnattendedGates,
  issueToken,
  prepareApply,
  submissionDir,
  writePrivateJson,
} from '../scripts/lib/apply.mjs';
import { localDateOf } from '../scripts/lib/apply-limits.mjs';
import { loadContext, readReviewContent, reviewWithToken } from '../scripts/lib/apply-run.mjs';
import { previewAutopilot, reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { evaluateFirmLimits, parseSalaryText } from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import {
  buildItviecUnattendedReview,
  computeTrustedReviewSha256,
  generateItviecApprovalKeyPair,
} from '../scripts/lib/itviec-apply.mjs';
import {
  ITVIEC_UNATTENDED_OUTCOME_FILE,
  ITVIEC_UNATTENDED_SESSION_FILE,
  approveItviecUnattended,
  startItviecUnattended,
} from '../scripts/lib/itviec-unattended.mjs';
import { evaluatePayAndContractRules, siteGroupOf } from '../scripts/lib/job-rules.mjs';
import { diffPriorities, installPriorities, parsePriorities, syncPrioritiesFromDashboard } from '../scripts/lib/priorities.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { assertScheduledFill, assertScheduledSend, checkScheduledCommand, decideToolUse } from '../scripts/lib/schedule-guard.mjs';
import {
  addToBlocklist,
  disableUnattended,
  enableApply,
  enableAutopilot,
  enableItviecUnattended,
  enableSource,
  enableUnattended,
  markSignedIn,
  setApplicant,
  setDailyCap,
  upsertProfile,
} from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readApplyLock, readDocument, readOptionalDocument, releaseApplyLock, updateDocument } from '../scripts/lib/store.mjs';
import {
  USER_PICK_TTL_DAYS,
  collectUserPickHolds,
  computeUserPickSha,
  previewUserPick,
  recordUserPick,
  removeUserPick,
  showUserPick,
  validateUserPick,
} from '../scripts/lib/user-pick.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const NOW = '2026-12-25T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const TODAY = localDateOf(NOW, TZ);
const ACCOUNT_EMAIL = 'captain@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Minh Tran Full Stack TypeScript Node React PostgreSQL 6 years experience']);
const OTHER_PDF = buildPdf(['Minh Tran Updated Full Stack TypeScript Node React PostgreSQL 7 years']);
const FAST_LIMITS = { linkedinPageDelayMs: [0, 0], linkedinSubmitDelayMs: [0, 0], pageDelayMs: [0, 0] };

const PRIORITIES_WITH_RULES = [
  '# Job priorities v2',
  '',
  '## rules',
  '### hybrid-fulltime-pay',
  '- match-work: hybrid',
  '- require-employment: full-time',
  '- min-pay: > 50M VND/month',
  '- no-pay: hold',
  '',
  '### short-contract-remote',
  '- match-contract: <= 6 months',
  '- require-work: remote',
].join('\n');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-user-pick-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, { input = undefined, env = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, ...env },
    input,
    encoding: 'utf8',
  });
}

function setupWorld(t, {
  prioritiesText = PRIORITIES_WITH_RULES,
  unattended = true,
  itviecUnattended = true,
  autopilot = false,
  dailyCap = 10,
  profileOverrides = {},
  searchOverrides = {},
} = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableApply(config, 'lever', true, NOW);
    enableApply(config, 'linkedin', true, NOW);
    config.apply.linkedinApplyRiskAcceptedAt = NOW;
    markSignedIn(config, '0.21.0');
    enableSource(config, 'itviec', NOW);
    config.sources.itviec.applyRiskAcceptedAt = NOW;
    if (unattended) enableUnattended(config, true, NOW);
    if (itviecUnattended) enableItviecUnattended(config, true, NOW);
    if (autopilot) enableAutopilot(config, true, NOW);
    setDailyCap(config, dailyCap, true, NOW);
    config.autoSubmit = { ...(config.autoSubmit ?? {}), dailyCap, riskAcceptedAt: NOW };
    setApplicant(config, {
      firstName: 'Minh',
      lastName: 'Tran',
      email: ACCOUNT_EMAIL,
      phone: '+84 909 000 111',
      location: 'Ho Chi Minh City, Vietnam',
      cvId: 'cv-fullstack',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'fullstack',
      name: 'Fullstack',
      description: 'Fullstack TypeScript Node React roles',
      cvId: 'cv-fullstack',
      cvTitle: 'Fullstack CV',
      cvUpdatedAt: '2026-12-20T00:00:00.000Z',
      yearsOfExperience: 6,
      experienceLevel: 'senior',
      tags: ['typescript', 'node', 'react', 'postgresql'],
      search: {
        keywords: ['Fullstack', 'TypeScript'],
        locations: ['Ho Chi Minh City, Vietnam'],
        workTypes: ['remote', 'hybrid'],
        workTypeCountries: { hybrid: ['Vietnam'] },
        workTypeCities: { hybrid: ['Ho Chi Minh City'] },
        excludedLevels: ['internship', 'fresher'],
        workRightCountries: ['Vietnam'],
        ...searchOverrides,
      },
      ...profileOverrides,
    }, NOW);
    writeFileSync(join(home, 'pdfs/fullstack.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/fullstack.pdf' };
  });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { ...doc.limits, ...FAST_LIMITS };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  if (prioritiesText) installPriorities(home, prioritiesText);
  return home;
}

function saveDummyForm(home, job) {
  if (job.source === 'greenhouse') {
    const parsed = JSON.parse(greenhouseRaw);
    parsed.compliance = [];
    parsed.questions = [];
    parsed.absolute_url = job.url;
    parsed.id = Number(job.sourceId) || 9001;
    const form = parseGreenhouseForm(JSON.stringify(parsed));
    saveForm(home, job.id, {
      jobId: job.id,
      source: 'greenhouse',
      formUrl: job.url,
      fetchedAt: NOW,
      readFrom: `https://boards-api.greenhouse.io/v1/boards/acme/jobs/${job.sourceId}?questions=true`,
      ...form,
    });
  } else if (job.source === 'linkedin') {
    saveForm(home, job.id, {
      jobId: job.id,
      source: 'linkedin',
      formUrl: job.url,
      readFrom: job.url,
      fetchedAt: NOW,
      fields: [],
      standard: [
        { fieldKey: 'email', role: 'email', label: 'Email address', kind: 'single-choice', required: true, options: [ACCOUNT_EMAIL] },
        { fieldKey: 'phone', role: 'phone', label: 'Mobile phone number', kind: 'text', required: true },
        { fieldKey: 'resume', role: 'resume', label: 'Resume', kind: 'file', required: true },
      ],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 2, total: 2 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
  } else if (job.source === 'itviec') {
    saveForm(home, job.id, {
      jobId: job.id,
      source: 'itviec',
      formUrl: job.url,
      readFrom: job.url,
      fetchedAt: NOW,
      standard: [
        { fieldKey: 'full_name', role: 'name', label: 'Full Name', required: true },
        { fieldKey: 'cv_file', role: 'resume', kind: 'file', label: 'Upload CV', required: true },
      ],
      fields: [],
      onScreenOnly: [],
    });
  }
}

function seedJob(home, overrides = {}, {
  description = 'Senior Backend Engineer (Hybrid in Ho Chi Minh City). Build Node and TypeScript services.',
  decisionOverrides = {},
  withForm = true,
} = {}) {
  const id = overrides.id ?? 'greenhouse:9001';
  const [source, sourceId] = id.split(':');
  const defaultUrl = source === 'linkedin'
    ? `https://www.linkedin.com/jobs/view/${sourceId}/`
    : source === 'itviec'
      ? `https://itviec.com/it-jobs/engineer-${sourceId}`
      : `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`;
  const profilesDoc = readDocument(home, 'profiles');
  let created;
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id,
      source,
      sourceId,
      ...(source === 'greenhouse' ? { board: 'acme' } : {}),
      ...(source === 'linkedin' ? { easyApply: true } : {}),
      url: defaultUrl,
      title: 'Senior Fullstack Engineer',
      company: `Acme-${sourceId}`,
      location: 'Ho Chi Minh City, Vietnam',
      workType: 'hybrid',
      postedAt: '2026-12-24',
      status: 'potential',
      selectedProfileId: 'fullstack',
      selectedBy: 'manual',
      firstSeenAt: '2026-12-24T00:00:00.000Z',
      lastSeenAt: '2026-12-24T00:00:00.000Z',
      alternates: [],
      profileIds: ['fullstack'],
      ...overrides,
    };
    doc.jobs[id] = job;
    if (description !== null) {
      writeJobDescription(home, job, description, { source: 'board-api', now: NOW });
    }
    created = job;
  });
  if (decisionOverrides !== null) {
    updateDocument(home, 'jobs', (doc) => {
      const job = doc.jobs[created.id];
      job.cvDecision = buildCvDecisionRecord(home, profilesDoc, job, {
        action: 'use',
        cvId: 'cv-fullstack',
        profileId: 'fullstack',
        overlapPercent: 100,
        jobTags: ['typescript', 'node', 'react', 'postgresql'],
        matchedTags: ['typescript', 'node', 'react', 'postgresql'],
        missingTags: [],
        missingSkills: [],
        missingMustHaves: [],
        genericOnly: false,
        needsReview: false,
        jobTagSource: 'input',
        ...decisionOverrides,
      }, NOW);
      created = job;
    });
  }
  if (withForm) saveDummyForm(home, created);
  return readDocument(home, 'jobs').jobs[created.id];
}

function makePickAndRecord(home, jobId, profileId = 'fullstack', now = NOW) {
  const preview = previewUserPick(home, jobId, { profileId, now, timeZone: TZ });
  assert.equal(preview.eligible, true, `Expected ${jobId} to be eligible for pick, nonCoverable=${JSON.stringify(preview.nonCoverable)} holds=${JSON.stringify(preview.holds)}`);
  return recordUserPick(home, jobId, {
    profileId,
    confirmHolds: preview.holdsSha256,
    now,
    timeZone: TZ,
    scheduledRun: false,
  });
}

// ============================================================================
// 1. Part 2 — Per-site-group no-pay rules
// ============================================================================
test('Part 2: per-site-group no-pay rules default hold, allow other or linkedin selectively, fail below min-pay, and preserve sync', (t) => {
  const defaultPriorities = parsePriorities(PRIORITIES_WITH_RULES);
  assert.equal(defaultPriorities.rules[0].minPay.noPay, 'hold');
  assert.equal(defaultPriorities.rules[0].minPay.noPayBySiteGroup, undefined);

  const otherPickPriorities = parsePriorities([
    '# Job priorities v2',
    '',
    '## rules',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- no-pay-linkedin: hold',
    '- no-pay-other: pick',
  ].join('\n'));
  assert.deepEqual(otherPickPriorities.rules[0].minPay.noPayBySiteGroup, { linkedin: 'hold', other: 'pick' });

  const baseHybridFulltime = {
    title: 'Senior Fullstack Engineer',
    workType: 'hybrid',
    location: 'Ho Chi Minh City, Vietnam',
  };
  const descNoPay = 'Employment type: Full-time\nHybrid role in Ho Chi Minh City.';
  const descNegotiable = 'Employment type: Full-time\nHybrid role in Ho Chi Minh City. Salary: Negotiable.';
  const descLowPay = 'Employment type: Full-time\nHybrid role in Ho Chi Minh City. Salary: 30M VND/month.';
  const descAmbiguousPay = 'Employment type: Full-time\nHybrid role in Ho Chi Minh City. Salary: 60M - 80M VND/month gross or net.';

  // Default hold on all sites
  for (const src of ['linkedin', 'itviec', 'greenhouse', 'lever', 'topdev']) {
    const res = evaluatePayAndContractRules({
      job: { ...baseHybridFulltime, source: src, url: src === 'linkedin' ? 'https://www.linkedin.com/jobs/view/1' : 'https://example.com/1' },
      description: descNoPay,
      priorities: defaultPriorities,
      parseSalary: parseSalaryText,
    });
    assert.equal(res.status, 'unknown', `Default should hold unshown pay on ${src}`);
  }

  // no-pay-other: pick passes unshown & negotiable on non-LinkedIn sites, holds on LinkedIn, LinkedIn manual URL, and unknown site
  for (const [label, job, site] of [
    ['itviec', { ...baseHybridFulltime, source: 'itviec', url: 'https://itviec.com/it-jobs/a' }, null],
    ['greenhouse', { ...baseHybridFulltime, source: 'greenhouse', url: 'https://job-boards.greenhouse.io/x/jobs/1' }, null],
    ['lever', { ...baseHybridFulltime, source: 'lever', url: 'https://jobs.lever.co/x/1' }, null],
    ['topdev', { ...baseHybridFulltime, source: 'topdev', url: 'https://topdev.vn/1' }, null],
    ['manual non-linkedin', { ...baseHybridFulltime, source: 'manual', url: 'https://careers.acme.com/jobs/1' }, null],
  ]) {
    assert.equal(siteGroupOf(job, site), 'other');
    assert.equal(evaluatePayAndContractRules({ job, description: descNoPay, priorities: otherPickPriorities, parseSalary: parseSalaryText, site }).status, 'pass', `${label} no-pay`);
    assert.equal(evaluatePayAndContractRules({ job, description: descNegotiable, priorities: otherPickPriorities, parseSalary: parseSalaryText, site }).status, 'pass', `${label} negotiable`);
  }

  for (const [label, job, site] of [
    ['linkedin', { ...baseHybridFulltime, source: 'linkedin', url: 'https://www.linkedin.com/jobs/view/1' }, null],
    ['manual linkedin URL', { ...baseHybridFulltime, source: 'manual', url: 'https://uk.linkedin.com/jobs/view/1' }, null],
    ['site override linkedin', { ...baseHybridFulltime, source: 'manual', url: 'https://careers.acme.com/1' }, 'linkedin'],
  ]) {
    assert.equal(siteGroupOf(job, site), 'linkedin');
    assert.equal(evaluatePayAndContractRules({ job, description: descNoPay, priorities: otherPickPriorities, parseSalary: parseSalaryText, site }).status, 'unknown', `${label} must hold`);
    assert.equal(evaluatePayAndContractRules({ job, description: descNegotiable, priorities: otherPickPriorities, parseSalary: parseSalaryText, site }).status, 'unknown', `${label} negotiable must hold`);
  }

  // Unknown site group fails closed
  const unknownSiteJob = { ...baseHybridFulltime, source: null, url: 'https://careers.acme.com/1' };
  assert.equal(siteGroupOf(unknownSiteJob, null), null);
  assert.equal(evaluatePayAndContractRules({ job: unknownSiteJob, description: descNoPay, priorities: otherPickPriorities, parseSalary: parseSalaryText, site: null }).status, 'unknown');

  // no-pay-linkedin: pick passes LinkedIn while holding other sites
  const linkedinPickPriorities = parsePriorities([
    '# Job priorities v2',
    '',
    '## rules',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- no-pay-linkedin: pick',
    '- no-pay-other: hold',
  ].join('\n'));
  assert.equal(evaluatePayAndContractRules({ job: { ...baseHybridFulltime, source: 'linkedin' }, description: descNoPay, priorities: linkedinPickPriorities, parseSalary: parseSalaryText }).status, 'pass');
  assert.equal(evaluatePayAndContractRules({ job: { ...baseHybridFulltime, source: 'itviec' }, description: descNoPay, priorities: linkedinPickPriorities, parseSalary: parseSalaryText }).status, 'unknown');

  // Shown pay below minimum STILL FAILS on both site groups even when pick is set
  const bothPickPriorities = parsePriorities([
    '# Job priorities v2',
    '',
    '## rules',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- no-pay-linkedin: pick',
    '- no-pay-other: pick',
  ].join('\n'));
  for (const src of ['linkedin', 'itviec']) {
    const lowRes = evaluatePayAndContractRules({ job: { ...baseHybridFulltime, source: src }, description: descLowPay, priorities: bothPickPriorities, parseSalary: parseSalaryText });
    assert.equal(lowRes.status, 'fail', `Low shown pay must fail on ${src}`);
    const ambRes = evaluatePayAndContractRules({ job: { ...baseHybridFulltime, source: src }, description: descAmbiguousPay, priorities: bothPickPriorities, parseSalary: parseSalaryText });
    assert.equal(ambRes.status, 'unknown', `Ambiguous pay must stay unknown on ${src}`);
  }

  // Validation errors
  assert.throws(() => parsePriorities('# Job priorities v2\n## rules\n### r1\n- require-work: remote\n- no-pay-other: pick\n'), /requires "- min-pay:"/);
  assert.throws(() => parsePriorities('# Job priorities v2\n## rules\n### r1\n- require-work: remote\n- no-pay-linkedin: pick\n'), /requires "- min-pay:"/);
  assert.throws(() => parsePriorities('# Job priorities v2\n## rules\n### r1\n- min-pay: > 50M VND/month\n- no-pay-other: skip\n'), /no-pay-other must be "hold" or "pick"/);
  assert.throws(() => parsePriorities('# Job priorities v2\n## rules\n### r1\n- min-pay: > 50M VND/month\n- no-pay-other: pick\n- no-pay-other: hold\n'), /duplicate "- no-pay-other:"/);

  // priorities sync preserves v2 site-group rules and diffPriorities detects changes
  const home = setupWorld(t, { prioritiesText: null });
  const localMd = [
    '# Job priorities v2',
    '- fallback: next',
    '',
    '## backend',
    '- site: itviec',
    '- titles: Backend Engineer',
    '- work: remote, hybrid',
    '',
    '## rules',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- no-pay-linkedin: hold',
    '- no-pay-other: pick',
  ].join('\n');
  installPriorities(home, localMd);
  const dashMd = '# Job priorities v1\n- fallback: stop\n\n## backend\n- site: itviec\n- titles: Backend Engineer\n- work: remote, hybrid\n';
  const syncRes = syncPrioritiesFromDashboard(home, { account: LIVE_ACCOUNT.account, enabled: true, markdown: dashMd });
  assert.equal(syncRes.preservedLocalRules, true);
  assert.deepEqual(syncRes.priorities.rules[0].minPay.noPayBySiteGroup, { linkedin: 'hold', other: 'pick' });
  const diff = diffPriorities(defaultPriorities, otherPickPriorities);
  assert.equal(diff.jobRulesChanged, true);
  assert.equal(diff.rulesChanged, true);
});

// ============================================================================
// 2. Part 1 — Two-step CLI, Employment Hero & Deliveree flows
// ============================================================================
test('Part 1: two-step job pick CLI writes nothing on preview, validates hash, keeps unattended switches off, and unlocks Employment Hero & Deliveree', async (t) => {
  const home = setupWorld(t, { unattended: false, itviecUnattended: false, autopilot: false });
  const jobGh = seedJob(home, {
    id: 'greenhouse:eh1',
    workType: 'hybrid',
    title: 'Software Engineer',
  }, {
    description: 'Software Engineer (Hybrid in Ho Chi Minh City). Full-time role.',
    decisionOverrides: {
      overlapPercent: 100,
      jobTags: ['software engineer'],
      matchedTags: ['software engineer'],
      matchedSkills: [],
      matchedRoles: ['software engineer'],
      genericOnly: true,
      needsReview: true,
      reviewReasons: ['Only generic role tags matched (software engineer) with no specific supporting skills.'],
    },
  });

  const beforeJobs = readFileSync(join(home, 'jobs.json'), 'utf8');
  const beforeConfig = readFileSync(join(home, 'config.json'), 'utf8');

  // Step 1: read-only preview
  const step1 = runCli(home, ['job', 'pick', jobGh.id]);
  assert.equal(step1.status, 0, step1.stderr);
  const preview = JSON.parse(step1.stdout);
  assert.equal(preview.recorded, false);
  assert.equal(preview.eligible, true);
  assert.ok(preview.holds.some((h) => h.key === 'cv:generic-only'));
  assert.ok(preview.plainList.length > 0);
  assert.match(preview.holdsSha256, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), beforeJobs);
  assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), beforeConfig);

  // Wrong hash rejected with exit 2 and no write
  const badHash = '0'.repeat(64);
  const badStep = runCli(home, ['job', 'pick', jobGh.id, '--confirm-holds', badHash]);
  assert.equal(badStep.status, 2);
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), beforeJobs);

  // Step 2: valid confirm-holds records userPick without enabling unattended switches
  const step2 = runCli(home, ['job', 'pick', jobGh.id, '--confirm-holds', preview.holdsSha256]);
  assert.equal(step2.status, 0, step2.stderr);
  const recorded = JSON.parse(step2.stdout);
  assert.equal(recorded.recorded, true);
  assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), beforeConfig);

  const cfgAfterPick = readDocument(home, 'config');
  assert.equal(cfgAfterPick.apply?.unattended ?? null, null);
  assert.equal(cfgAfterPick.apply?.itviecUnattended ?? null, null);
  assert.equal(cfgAfterPick.apply?.autopilot ?? null, null);

  // Refused while unattended switch is off
  const blockedWhenOff = prepareApply(home, jobGh.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(blockedWhenOff.ready, false);
  assert.match(blockedWhenOff.gates.find((g) => g.gate === 'unattended').reason, /Unattended sending is off/);

  // Turn unattended on: Employment Hero passes on Greenhouse, LinkedIn, and ITviec
  updateDocument(home, 'config', (c) => {
    enableUnattended(c, true, NOW);
    enableItviecUnattended(c, true, NOW);
  });
  const ghReady = prepareApply(home, jobGh.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(ghReady.ready, true, JSON.stringify(ghReady.gates));

  const jobLi = seedJob(home, {
    id: 'linkedin:eh2',
    workType: 'hybrid',
    title: 'Software Engineer',
  }, {
    description: 'Software Engineer (Hybrid in Ho Chi Minh City). Full-time role.',
    decisionOverrides: {
      overlapPercent: 100,
      jobTags: ['software engineer'],
      matchedTags: ['software engineer'],
      matchedSkills: [],
      matchedRoles: ['software engineer'],
      genericOnly: true,
      needsReview: true,
      reviewReasons: ['Only generic role tags matched (software engineer) with no specific supporting skills.'],
    },
  });
  makePickAndRecord(home, jobLi.id);
  const liReady = prepareApply(home, jobLi.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(liReady.ready, true, JSON.stringify(liReady.gates));

  const jobIt = seedJob(home, {
    id: 'itviec:1003',
    workType: 'hybrid',
    title: 'Software Engineer',
  }, {
    description: 'Software Engineer (Hybrid in Ho Chi Minh City). Full-time role.',
    decisionOverrides: {
      overlapPercent: 100,
      jobTags: ['software engineer'],
      matchedTags: ['software engineer'],
      matchedSkills: [],
      matchedRoles: ['software engineer'],
      genericOnly: true,
      needsReview: true,
      reviewReasons: ['Only generic role tags matched (software engineer) with no specific supporting skills.'],
    },
  });
  makePickAndRecord(home, jobIt.id);
  const itPre = await startItviecUnattended(home, jobIt.id, {
    account: LIVE_ACCOUNT,
    now: NOW,
    env: {},
    platform: 'darwin',
    checkHost: () => ({ ok: true }),
    checkCli: () => {},
    checkHookAndTools: async () => ({ ok: true }),
    notify: () => {},
    dryRun: true,
    spawnSupervisor: ({ policy, outcomeFile }) => {
      const ctx = createItviecAttendedContext({
        jobId: jobIt.id,
        runId: policy.runId,
        lockId: policy.lockId,
        routeId: policy.routeId,
        sourceId: policy.sourceId,
        url: policy.canonicalUrl,
        mode: 'auto',
      });
      const plan = prepareApply(home, jobIt.id, { unattended: true, runId: policy.runId, itviecContext: ctx, now: NOW, timeZone: TZ });
      assert.equal(plan.ready, true, JSON.stringify(plan.gates));
      assert.ok(plan.userPick);
      releaseApplyLock(home, { runId: policy.runId });
      writePrivateJson(outcomeFile, { outcome: 'dry-run-ok', exitCode: 0, jobId: jobIt.id, runId: policy.runId });
      return { pid: process.pid, done: Promise.resolve() };
    },
  });
  assert.equal(itPre.exitCode, 0);

  // Deliveree: 66.67% match, missing ['pytorch', 'tensorflow'], unknown contract/employment/pay rules
  const deliveree = seedJob(home, {
    id: 'itviec:1004',
    workType: 'hybrid',
    title: 'Senior ML & Backend Engineer',
  }, {
    description: 'Hybrid in Ho Chi Minh City. Skills: TypeScript, Node, React, PostgreSQL, PyTorch, TensorFlow.',
    decisionOverrides: {
      overlapPercent: 66.67,
      jobTags: ['typescript', 'node', 'react', 'postgresql', 'pytorch', 'tensorflow'],
      matchedTags: ['typescript', 'node', 'react', 'postgresql'],
      matchedSkills: ['typescript', 'node', 'react', 'postgresql'],
      missingTags: ['pytorch', 'tensorflow'],
      missingSkills: ['pytorch', 'tensorflow'],
      missingMustHaves: [],
      genericOnly: false,
      needsReview: false,
    },
  });
  const delPreview = previewUserPick(home, deliveree.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.equal(delPreview.eligible, true);
  assert.deepEqual(delPreview.missingTags, ['pytorch', 'tensorflow']);
  assert.ok(delPreview.holds.some((h) => h.key === 'cv:match-percent'));
  assert.ok(delPreview.holds.some((h) => h.key === 'job-rule:hybrid-fulltime-pay:minPay'));
  assert.ok(delPreview.holds.some((h) => h.key === 'job-rule:hybrid-fulltime-pay:employment'));
  makePickAndRecord(home, deliveree.id);

  const itviecCtx = createItviecAttendedContext({
    jobId: deliveree.id,
    runId: 'run-deliveree',
    lockId: 'lock-deliveree',
    routeId: deliveree.id,
    sourceId: deliveree.sourceId,
    url: deliveree.url,
    mode: 'auto',
  });
  const delGate = evaluateUnattendedGates({
    home,
    config: readDocument(home, 'config'),
    profilesDoc: readDocument(home, 'profiles'),
    jobsDoc: readDocument(home, 'jobs'),
    appsDoc: readDocument(home, 'applications'),
    pendingDoc: readOptionalDocument(home, 'pending'),
    job: readDocument(home, 'jobs').jobs[deliveree.id],
    route: { id: deliveree.id, source: 'itviec', sourceId: deliveree.sourceId, url: deliveree.url },
    now: NOW,
    timeZone: TZ,
    itviecContext: itviecCtx,
    pdfSizeCheck: (b) => (b > ITVIEC_MAX_PDF_BYTES ? 'too big' : null),
  });
  assert.equal(delGate.gates.every((g) => g.ok), true, JSON.stringify(delGate.gates));

  // With - no-pay-other: pick, only contract and employment remain unknown on ITviec (minPay disappears)
  installPriorities(home, [
    '# Job priorities v2',
    '',
    '## rules',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- no-pay-linkedin: hold',
    '- no-pay-other: pick',
    '',
    '### short-contract-remote',
    '- match-contract: <= 6 months',
    '- require-work: remote',
  ].join('\n'));
  const delPreviewOther = previewUserPick(home, deliveree.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.equal(delPreviewOther.holds.some((h) => h.key === 'job-rule:hybrid-fulltime-pay:minPay'), false);
  assert.equal(delPreviewOther.holds.some((h) => h.key === 'job-rule:hybrid-fulltime-pay:employment'), true);
  assert.equal(delPreviewOther.holds.some((h) => h.key === 'job-rule:short-contract-remote:matcher'), true);
});

// ============================================================================
// 3. Every single thing a pick MUST NOT cover
// ============================================================================
test('Part 1: hard blockers are never coverable via job pick OR forged userPick in jobs.json', async (t) => {
  function forgePick(home, job) {
    const pick = {
      version: 1,
      jobId: job.id,
      profileId: 'fullstack',
      cvId: 'cv-fullstack',
      cvTitle: 'Fullstack CV',
      recordedAt: NOW,
      expiresAt: new Date(Date.parse(NOW) + USER_PICK_TTL_DAYS * 86400_000).toISOString(),
      holdsSha256: 'a'.repeat(64),
      holds: [{ key: 'cv:match-percent', kind: 'cv-match-percent', label: 'forged', reason: 'forged' }],
      plainList: ['forged'],
      missingTags: [],
      snapshot: {},
    };
    pick.pickSha256 = computeUserPickSha(pick);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[job.id].userPick = pick;
    });
  }

  function assertBlockedBothWays(home, jobId, expectedPattern) {
    const preview = previewUserPick(home, jobId, { profileId: 'fullstack', now: NOW, timeZone: TZ });
    assert.equal(preview.eligible, false, `Expected ${jobId} preview ineligible`);
    assert.equal(preview.holdsSha256, null);
    assert.throws(() => recordUserPick(home, jobId, { profileId: 'fullstack', confirmHolds: 'a'.repeat(64), now: NOW, timeZone: TZ }), UserError);

    const job = readDocument(home, 'jobs').jobs[jobId];
    forgePick(home, job);
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false, `Expected forged pick on ${jobId} to fail prepareApply`);
    if (expectedPattern) {
      const reasons = plan.gates.filter((g) => !g.ok).map((g) => g.reason).join(' ');
      assert.match(reasons, expectedPattern, `Unexpected gate reasons for ${jobId}: ${reasons}`);
    }
  }

  // (a) onsite job & workTypeConflict
  {
    const home = setupWorld(t);
    const onsiteJob = seedJob(home, { id: 'greenhouse:onsite1', workType: 'onsite' });
    assertBlockedBothWays(home, onsiteJob.id, /onsite/i);

    const conflictJob = seedJob(home, { id: 'greenhouse:conflict1', workType: 'remote', workTypeConflict: true });
    assertBlockedBothWays(home, conflictJob.id, /conflict/i);
  }

  // (b) pay shown below stated minimum (min-pay fail & profile salary fail)
  {
    const home = setupWorld(t, { searchOverrides: { minSalary: { amount: 60_000_000, currency: 'VND', period: 'month' } } });
    const lowRulePay = seedJob(home, { id: 'greenhouse:lowpay1', workType: 'hybrid', salary: '30M VND/month' }, {
      description: 'Hybrid in Ho Chi Minh City. Full-time. Salary: 30M VND/month.',
    });
    assertBlockedBothWays(home, lowRulePay.id, /does not meet|minimum|salary|below/i);
  }

  // (c) intern / fresher (fail & unknown)
  {
    const home = setupWorld(t);
    const internJob = seedJob(home, { id: 'greenhouse:intern1', title: 'Software Engineer Intern', workType: 'remote' });
    assertBlockedBothWays(home, internJob.id, /intern/i);

    const unknownLevelJob = seedJob(home, { id: 'greenhouse:levelunk1', title: 'Senior / Intern Software Developer', workType: 'remote' });
    assertBlockedBothWays(home, unknownLevelJob.id, /fresher|level|intern/i);
  }

  // (d) visa / work rights / clearance
  {
    const home = setupWorld(t);
    const visaFail = seedJob(home, { id: 'greenhouse:visa1', workType: 'remote', location: 'United States' }, {
      description: 'Remote US only. Must be authorized to work in the United States without sponsorship.',
    });
    assertBlockedBothWays(home, visaFail.id, /work|united states|sponsorship|country/i);

    const clearanceJob = seedJob(home, { id: 'greenhouse:clear1', workType: 'remote', location: 'Remote' }, {
      description: 'Remote role. Must hold active Top Secret security clearance.',
    });
    assertBlockedBothWays(home, clearanceJob.id, /clearance/i);
  }

  // (e) relocation / office visit / presence
  {
    const home = setupWorld(t);
    const presenceJob = seedJob(home, { id: 'greenhouse:pres1', workType: 'remote' }, {
      description: 'Remote role with mandatory relocation to Hanoi and quarterly onsite office visits.',
    });
    assertBlockedBothWays(home, presenceJob.id, /relocat|onsite|office|presence/i);
  }

  // (f) company blocklist
  {
    const home = setupWorld(t);
    updateDocument(home, 'config', (c) => addToBlocklist(c, ['BlockedCorp']));
    const blockedJob = seedJob(home, { id: 'greenhouse:blk1', company: 'BlockedCorp', workType: 'remote' });
    assertBlockedBothWays(home, blockedJob.id, /blocklist/i);
  }

  // (g) same company within 30 days
  {
    const home = setupWorld(t);
    const prevJob = seedJob(home, { id: 'greenhouse:prev1', company: 'SameCo', workType: 'remote', status: 'applied' });
    recordApplication(home, { jobId: prevJob.id, status: 'applied', appliedDate: TODAY }, { now: NOW, timeZone: TZ });
    const sameCo = seedJob(home, { id: 'greenhouse:sameco1', company: 'SameCo', workType: 'remote' });
    assertBlockedBothWays(home, sameCo.id, /30 days|already applied/i);
  }

  // (h) closed, applied, skipped
  {
    const home = setupWorld(t);
    for (const status of ['closed', 'applied', 'skipped']) {
      const j = seedJob(home, { id: `greenhouse:st_${status}`, status, workType: 'remote' });
      assertBlockedBothWays(home, j.id, new RegExp(status, 'i'));
    }
  }

  // (i) non-generic CV review triggers
  {
    const home = setupWorld(t);
    const missingMh = seedJob(home, { id: 'greenhouse:mh1', workType: 'remote' }, {
      decisionOverrides: { missingMustHaves: ['Kubernetes'], overlapPercent: 80, needsReview: true },
    });
    assertBlockedBothWays(home, missingMh.id, /must-have/i);

    const lowPct = seedJob(home, { id: 'greenhouse:lowpct1', workType: 'remote' }, {
      decisionOverrides: { overlapPercent: 50, needsReview: false },
    });
    assertBlockedBothWays(home, lowPct.id, /60%|50%/);

    const unverifiedReq = seedJob(home, { id: 'greenhouse:unver1', workType: 'remote' }, {
      decisionOverrides: { unverifiedRequirements: ['5 years GraphQL'], needsReview: true, reviewReasons: ['Unverified skill duration'] },
    });
    assertBlockedBothWays(home, unverifiedReq.id, /review/i);

    const kwOnly = seedJob(home, { id: 'greenhouse:kw1', workType: 'remote' }, {
      decisionOverrides: { keywordOnlySkills: true, needsReview: true, reviewReasons: ['Skills only matched search keywords'] },
    });
    assertBlockedBothWays(home, kwOnly.id, /review/i);

    const countryUnconf = seedJob(home, { id: 'greenhouse:cu1', workType: 'remote', countryRule: 'unconfirmed' }, {
      decisionOverrides: { countryRule: 'unconfirmed', countryRuleUnconfirmed: true, needsReview: true, reviewReasons: ['Country rule unconfirmed'] },
    });
    assertBlockedBothWays(home, countryUnconf.id, /review/i);

    const unverifiedExt = seedJob(home, { id: 'greenhouse:ext1', workType: 'remote' }, {
      decisionOverrides: { unverifiedExternalCandidate: true, needsReview: false },
    });
    assertBlockedBothWays(home, unverifiedExt.id, /external candidate/i);
  }

  // (j) daily limit reached, pacing gap, site pauses, linkedinOff, unattended switches off
  {
    const home = setupWorld(t, { dailyCap: 1 });
    const j = seedJob(home, { id: 'greenhouse:cap1', workType: 'hybrid' });
    makePickAndRecord(home, j.id);
    // Simulate 1 application sent today
    updateDocument(home, 'applications', (doc) => {
      doc.applications.push({ jobId: 'greenhouse:sent1', source: 'greenhouse', appliedDate: TODAY, localDate: TODAY, submittedAt: NOW, mode: 'auto', status: 'applied' });
    });
    const capPlan = prepareApply(home, j.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(capPlan.ready, false);
    assert.match(capPlan.gates.find((g) => g.gate === 'limits').reason, /limit|cap/i);

    // Pacing gap via evaluateUnattendedGates
    const homePace = setupWorld(t, { dailyCap: 10 });
    const jPace = seedJob(homePace, { id: 'greenhouse:pace1', workType: 'hybrid' });
    makePickAndRecord(homePace, jPace.id);
    updateDocument(homePace, 'pending', (doc) => {
      doc.limits = { ...doc.limits, pacing: { lastSubmitAt: NOW, nextAt: { any: new Date(Date.parse(NOW) + 30000).toISOString() } } };
    });
    const paceRes = evaluateUnattendedGates({
      home: homePace,
      config: readDocument(homePace, 'config'),
      profilesDoc: readDocument(homePace, 'profiles'),
      jobsDoc: readDocument(homePace, 'jobs'),
      appsDoc: readDocument(homePace, 'applications'),
      pendingDoc: readDocument(homePace, 'pending'),
      job: readDocument(homePace, 'jobs').jobs[jPace.id],
      route: { id: jPace.id, source: 'greenhouse', url: jPace.url },
      now: NOW,
      timeZone: TZ,
      ignorePacing: false,
    });
    assert.equal(paceRes.limits.ok, false);

    // Site pause (greenhouse) & linkedin pausedUtcDate & linkedinOff
    const homePause = setupWorld(t);
    const jGhPause = seedJob(homePause, { id: 'greenhouse:9301', workType: 'hybrid' });
    makePickAndRecord(homePause, jGhPause.id);
    updateDocument(homePause, 'pending', (doc) => {
      doc.limits.sitePauses = { greenhouse: { until: new Date(Date.parse(NOW) + 3600_000).toISOString(), localDate: TODAY, kind: 'limit', reason: 'limit', at: NOW } };
    });
    const ghPausedPlan = prepareApply(homePause, jGhPause.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(ghPausedPlan.ready, false);
    assert.equal(ghPausedPlan.gates.find((g) => g.gate === 'limits').ok, false);

    const jPause = seedJob(homePause, { id: 'linkedin:pause1', workType: 'hybrid' });
    makePickAndRecord(homePause, jPause.id);
    updateDocument(homePause, 'pending', (doc) => {
      doc.limits.sitePauses = {};
      doc.limits.linkedin = { ...(doc.limits.linkedin ?? {}), pausedUtcDate: NOW.slice(0, 10) };
    });
    const pausedPlan = prepareApply(homePause, jPause.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(pausedPlan.ready, false);
    assert.equal(pausedPlan.gates.find((g) => g.gate === 'limits').ok, false);

    updateDocument(homePause, 'pending', (doc) => {
      doc.limits.linkedin = { ...(doc.limits.linkedin ?? {}), pausedUtcDate: null };
    });
    updateDocument(homePause, 'config', (c) => {
      c.apply.linkedinOff = { at: NOW, reason: 'restriction' };
    });
    const liOffPlan = prepareApply(homePause, jPause.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(liOffPlan.ready, false);
    assert.equal(liOffPlan.gates.find((g) => g.gate === 'source').ok, false);

    // Unattended switches off
    updateDocument(homePause, 'config', (c) => {
      delete c.apply.linkedinOff;
      disableUnattended(c);
    });
    const unattOff = prepareApply(homePause, jPause.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(unattOff.ready, false);
    assert.equal(unattOff.gates.find((g) => g.gate === 'unattended').ok, false);
  }

  // (k) missing required answer (LinkedIn/ATS questions gate & ITviec missing-answers)
  {
    const home = setupWorld(t);
    const j = seedJob(home, { id: 'greenhouse:q1', workType: 'hybrid' }, { withForm: false });
    const parsed = JSON.parse(greenhouseRaw);
    parsed.compliance = [];
    parsed.questions = [
      {
        label: 'Why Acme?',
        required: true,
        fields: [{ name: 'question_101', type: 'input_text', values: [] }],
      },
    ];
    parsed.absolute_url = j.url;
    parsed.id = 1001;
    const form = parseGreenhouseForm(JSON.stringify(parsed));
    saveForm(home, j.id, {
      jobId: j.id,
      source: 'greenhouse',
      formUrl: j.url,
      fetchedAt: NOW,
      readFrom: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/1001?questions=true',
      ...form,
    });
    makePickAndRecord(home, j.id);
    const qPlan = prepareApply(home, j.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(qPlan.ready, false);
    assert.equal(qPlan.gates.find((g) => g.gate === 'questions').ok, false);

    const jIt = seedJob(home, { id: 'itviec:1005', workType: 'hybrid' }, { withForm: false });
    saveForm(home, jIt.id, {
      jobId: jIt.id,
      source: 'itviec',
      formUrl: jIt.url,
      readFrom: jIt.url,
      fetchedAt: NOW,
      standard: [{ fieldKey: 'full_name', role: 'name', label: 'Full Name', required: true }],
      fields: [{ fieldKey: 'q_it', questionId: 'q_it', label: 'Expected salary?', kind: 'text', required: true, options: [], block: null }],
      onScreenOnly: [],
    });
    makePickAndRecord(home, jIt.id);
    const itRes = await startItviecUnattended(home, jIt.id, {
      account: LIVE_ACCOUNT,
      now: NOW,
      env: {},
      platform: 'darwin',
      checkHost: () => ({ ok: true }),
      checkCli: () => {},
      checkHookAndTools: async () => ({ ok: true }),
      notify: () => {},
    });
    assert.equal(itRes.result.outcome, 'missing-answers');
  }

  // (l) separate reviewer failed verdict (beginSubmit & approveItviecUnattended)
  {
    const home = setupWorld(t);
    const j = seedJob(home, { id: 'greenhouse:revfail1', workType: 'hybrid' });
    makePickAndRecord(home, j.id);
    const plan = prepareApply(home, j.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    const lock = acquireApplyLock(home, j.id, NOW, { runId: 'run-rf' });
    const screenSha = 'b'.repeat(64);
    const { token } = issueToken(home, { jobId: j.id, planSha256: plan.planSha256, screenSha256: screenSha, screenshots: 1, runId: 'run-rf', now: NOW });
    assert.throws(
      () => beginSubmit(home, {
        jobId: j.id,
        token,
        planSha256: plan.planSha256,
        screenSha256: screenSha,
        account: LIVE_ACCOUNT,
        autoReview: { verdict: 'failed', screenSha256: screenSha, screenshots: 1, notes: 'Overclaimed skill' },
        runId: 'run-rf',
        now: NOW,
        timeZone: TZ,
      }),
      /did not pass/,
    );
    releaseApplyLock(home, { runId: 'run-rf' });

    const jIt = seedJob(home, { id: 'itviec:1006', workType: 'hybrid' });
    makePickAndRecord(home, jIt.id);
    const keys = generateItviecApprovalKeyPair();
    const runIdIt = 'itviec-auto-rf';
    const lockIt = acquireApplyLock(home, jIt.id, NOW, { runId: runIdIt });
    const ctx = createItviecAttendedContext({
      jobId: jIt.id,
      runId: runIdIt,
      lockId: lockIt.lockId,
      routeId: jIt.id,
      sourceId: jIt.sourceId,
      url: jIt.url,
      mode: 'auto',
    });
    const itPlan = prepareApply(home, jIt.id, { unattended: true, runId: runIdIt, itviecContext: ctx, now: NOW, timeZone: TZ });
    const revOut = reviewWithToken(home, {
      home,
      plan: itPlan,
      planSha256: itPlan.planSha256,
      lock: lockIt,
      page: { url: `${jIt.url}/job_applications/new` },
      runId: runIdIt,
      itviecContext: ctx,
      now: NOW,
    }, { rows: [], optional: [] }, { url: `${jIt.url}/job_applications/new` }, 'review', NOW, [], 'c'.repeat(64));
    const trustedReview = buildItviecUnattendedReview({ review: revOut, plan: itPlan, policy: { jobId: jIt.id, runId: runIdIt, canonicalUrl: jIt.url } });
    const reviewSha256 = computeTrustedReviewSha256(trustedReview);
    const subDir = submissionDir(home, jIt.id);
    const stateFile = join(subDir, 'hook-state.json');
    const approvalFile = join(subDir, 'auto-decision.json');
    const keyFile = join(subDir, 'approval.key');
    const sessionFile = join(subDir, ITVIEC_UNATTENDED_SESSION_FILE);
    const outcomeFile = join(subDir, ITVIEC_UNATTENDED_OUTCOME_FILE);
    writeFileSync(keyFile, keys.privateKeyPem, { mode: 0o600 });
    writePrivateJson(stateFile, {
      version: 1,
      jobId: jIt.id,
      runId: runIdIt,
      lockId: lockIt.lockId,
      phase: 'review_ready',
      planSha256: itPlan.planSha256,
      screenSha256: revOut.screenSha256,
      reviewSha256,
      approvalConsumed: false,
      approvalInvalidated: false,
      approvalExpiresAt: new Date(Date.parse(NOW) + 600_000).toISOString(),
    });
    writePrivateJson(sessionFile, {
      version: 1,
      jobId: jIt.id,
      runId: runIdIt,
      lockId: lockIt.lockId,
      accountEmail: ACCOUNT_EMAIL,
      canonicalUrl: jIt.url,
      supervisorPid: process.pid,
      approvalNonce: 'nonce-rf',
      stagedPdfSha256: itPlan.pdf.sha256,
      stagedPdfBytes: itPlan.pdf.bytes,
      stateFile,
      approvalFile,
      approvalPrivateKeyPath: keyFile,
      reviewFile: join(subDir, 'trusted-review.json'),
      outcomeFile,
      createdAt: NOW,
      expiresAt: new Date(Date.parse(NOW) + 600_000).toISOString(),
    });
    writePrivateJson(join(subDir, 'trusted-review.json'), { ...trustedReview, reviewSha256 });
    const timer = setTimeout(() => {
      writePrivateJson(outcomeFile, { outcome: 'review-failed', verdict: 'failed', exitCode: 3, jobId: jIt.id, runId: runIdIt });
      rmSync(sessionFile, { force: true });
    }, 30);
    const appRes = await approveItviecUnattended(home, jIt.id, {
      runId: runIdIt,
      account: LIVE_ACCOUNT,
      autoReview: { verdict: 'failed', screenSha256: revOut.screenSha256, reviewSha256, screenshots: 0, notes: 'Claimed missing skill' },
      now: NOW,
      waitTimeoutMs: 2000,
    });
    clearTimeout(timer);
    assert.equal(appRes.result.verdict, 'failed');
    assert.equal(appRes.exitCode, 3);
    releaseApplyLock(home, { runId: runIdIt });
  }
});

// ============================================================================
// 4. Every change that voids a pick & drift between prepare and submit
// ============================================================================
test('Part 1: every drift, mutation, rule change, expiry, tampering, and removal voids a pick', (t) => {
  const baseCheck = (mutateFn, nowOverride = NOW) => {
    const home = setupWorld(t);
    const job = seedJob(home, { id: 'greenhouse:drift1', workType: 'hybrid' });
    makePickAndRecord(home, job.id);
    mutateFn(home, job);
    const jobsDoc = readDocument(home, 'jobs');
    const profilesDoc = readDocument(home, 'profiles');
    const config = readDocument(home, 'config');
    const appsDoc = readDocument(home, 'applications');
    const pendingDoc = readDocument(home, 'pending');
    const curJob = jobsDoc.jobs[job.id];
    const profile = profilesDoc.profiles.find((p) => p.id === 'fullstack');
    const desc = readFileSync(join(home, curJob.descriptionFile), 'utf8');
    const firmLimits = evaluateFirmLimits({
      job: curJob,
      profile,
      description: desc,
      priorities: parsePriorities(readFileSync(join(home, 'priorities.md'), 'utf8')),
      now: nowOverride,
      timeZone: TZ,
      site: 'greenhouse',
    });
    const res = validateUserPick({
      home,
      config,
      jobsDoc,
      appsDoc,
      pendingDoc,
      job: curJob,
      profile,
      decision: curJob.cvDecision,
      firmLimits,
      description: desc,
      now: nowOverride,
      timeZone: TZ,
    });
    return { home, res, curJob };
  };

  // Job field changes
  for (const field of [
    { title: 'Staff Fullstack Engineer' },
    { company: 'RenamedCo' },
    { location: 'Da Nang, Vietnam' },
    { workType: 'remote' },
    { url: 'https://job-boards.greenhouse.io/acme/jobs/other' },
    { salary: '60M VND/month' },
  ]) {
    const { res } = baseCheck((home, job) => {
      updateDocument(home, 'jobs', (doc) => Object.assign(doc.jobs[job.id], field));
    });
    assert.equal(res.valid, false, `Mutating ${Object.keys(field)[0]} must void pick`);
  }

  // Description changed or deleted
  {
    const { res } = baseCheck((home, job) => {
      updateDocument(home, 'jobs', (doc) => {
        writeJobDescription(home, doc.jobs[job.id], 'Completely rewritten job description.', { source: 'board-api', now: NOW });
      });
    });
    assert.equal(res.valid, false);
  }
  {
    const home = setupWorld(t);
    const job = seedJob(home, { id: 'greenhouse:deldesc', workType: 'hybrid' });
    makePickAndRecord(home, job.id);
    rmSync(join(home, job.descriptionFile));
    const plan = prepareApply(home, job.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
  }

  // Profile / CV changed: cvUpdatedAt, tags, yearsOfExperience, PDF bytes
  for (const mut of [
    (p) => { p.cvUpdatedAt = '2026-12-25T09:00:00.000Z'; },
    (p) => { p.tags = ['typescript', 'node']; },
    (p) => { p.yearsOfExperience = 8; },
    (p) => { p.cvId = 'cv-other'; },
  ]) {
    const { res } = baseCheck((home) => {
      updateDocument(home, 'profiles', (doc) => { mut(doc.profiles[0]); });
    });
    assert.equal(res.valid, false);
  }
  {
    const { res } = baseCheck((home) => {
      writeFileSync(join(home, 'pdfs/fullstack.pdf'), OTHER_PDF, { mode: 0o600 });
    });
    assert.equal(res.valid, false);
  }

  // Priorities rule changed (existing unknown disappears or new unknown appears)
  {
    const { res } = baseCheck((home) => {
      installPriorities(home, [
        '# Job priorities v2',
        '',
        '## rules',
        '### hybrid-fulltime-pay',
        '- match-work: hybrid',
        '- require-employment: full-time',
        '- min-pay: > 50M VND/month',
        '- no-pay: hold',
        '### new-rule',
        '- match-work: hybrid',
        '- min-contract: >= 12 months',
      ].join('\n'));
    });
    assert.equal(res.valid, false);
  }

  // Expiry after 7 days & tampered expiresAt beyond 7 days
  {
    const after7d = new Date(Date.parse(NOW) + USER_PICK_TTL_DAYS * 86400_000).toISOString();
    const { res } = baseCheck(() => {}, after7d);
    assert.equal(res.valid, false);
    assert.equal(res.expired, true);
  }
  {
    const { res } = baseCheck((home, job) => {
      updateDocument(home, 'jobs', (doc) => {
        const p = doc.jobs[job.id].userPick;
        p.expiresAt = new Date(Date.parse(NOW) + 8 * 86400_000).toISOString();
        p.pickSha256 = computeUserPickSha(p);
      });
    });
    assert.equal(res.valid, false);
  }

  // Tampered pickSha256 / holdsSha256
  {
    const { res } = baseCheck((home, job) => {
      updateDocument(home, 'jobs', (doc) => {
        doc.jobs[job.id].userPick.pickSha256 = 'f'.repeat(64);
      });
    });
    assert.equal(res.valid, false);
  }

  // Removal via job pick remove
  {
    const home = setupWorld(t);
    const job = seedJob(home, { id: 'greenhouse:rm1', workType: 'hybrid' });
    makePickAndRecord(home, job.id);
    const shown = showUserPick(home, job.id, { now: NOW, timeZone: TZ });
    assert.equal(shown.valid, true);
    const rem = removeUserPick(home, job.id, { now: NOW });
    assert.equal(rem.removed, true);
    const shownAfter = showUserPick(home, job.id, { now: NOW, timeZone: TZ });
    assert.equal(shownAfter.userPick, null);
    assert.equal(shownAfter.valid, false);
  }

  // Drift between prepareApply and loadContext / issueToken / beginSubmit
  {
    const home = setupWorld(t);
    const job = seedJob(home, { id: 'greenhouse:9101', workType: 'hybrid' });
    makePickAndRecord(home, job.id);
    const plan = prepareApply(home, job.id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);

    const lock = acquireApplyLock(home, job.id, NOW, { runId: 'run-mid' });
    const screenSha = 'd'.repeat(64);
    const { token } = issueToken(home, { jobId: job.id, planSha256: plan.planSha256, screenSha256: screenSha, screenshots: 1, runId: 'run-mid', now: NOW });

    // Remove pick after prepare/issueToken
    removeUserPick(home, job.id, { now: NOW });
    assert.throws(() => loadContext(home, job.id, { runId: 'run-mid', now: NOW, timeZone: TZ }), /user pick/i);
    assert.throws(
      () => issueToken(home, { jobId: job.id, planSha256: plan.planSha256, screenSha256: screenSha, screenshots: 1, runId: 'run-mid', now: NOW }),
      /user pick/i,
    );
    assert.throws(
      () => beginSubmit(home, {
        jobId: job.id,
        token,
        planSha256: plan.planSha256,
        screenSha256: screenSha,
        account: LIVE_ACCOUNT,
        autoReview: { verdict: 'passed', screenSha256: screenSha, screenshots: 1, notes: 'ok' },
        runId: 'run-mid',
        now: NOW,
        timeZone: TZ,
      }),
      /user pick/i,
    );
    releaseApplyLock(home, { runId: 'run-mid' });
  }
});

// ============================================================================
// 5. Autopilot & scheduled runs
// ============================================================================
test('Part 1: autopilot honours existing userPick without auto-picking; scheduled run refuses job pick and honours existing pick', (t) => {
  const home = setupWorld(t, { autopilot: true });
  const unpickedNew = seedJob(home, {
    id: 'greenhouse:9201',
    status: 'new',
    selectedProfileId: null,
    selectedBy: null,
    workType: 'hybrid',
  }, {
    decisionOverrides: { overlapPercent: 66.67, missingTags: ['pytorch'], missingSkills: ['pytorch'] },
  });

  const pickedNew = seedJob(home, {
    id: 'greenhouse:9202',
    status: 'new',
    selectedProfileId: null,
    selectedBy: null,
    workType: 'hybrid',
  }, {
    decisionOverrides: { overlapPercent: 66.67, missingTags: ['pytorch'], missingSkills: ['pytorch'] },
  });
  makePickAndRecord(home, pickedNew.id, 'fullstack');

  const pickedPotential = seedJob(home, {
    id: 'greenhouse:9203',
    status: 'potential',
    selectedProfileId: 'fullstack',
    selectedBy: 'manual',
    workType: 'hybrid',
  }, {
    decisionOverrides: {
      overlapPercent: 100,
      jobTags: ['software engineer'],
      matchedTags: ['software engineer'],
      matchedSkills: [],
      matchedRoles: ['software engineer'],
      genericOnly: true,
      needsReview: true,
      reviewReasons: ['Only generic role tags matched (software engineer) with no specific supporting skills.'],
    },
  });
  makePickAndRecord(home, pickedPotential.id, 'fullstack');

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.ok(preview.wouldAttempt.some((item) => item.jobId === pickedNew.id), `Expected pickedNew in preview.wouldAttempt: ${JSON.stringify({ wouldAttempt: preview.wouldAttempt, heldForReview: preview.heldForReview, excluded: preview.excluded })}`);
  assert.equal(preview.wouldAttempt.some((item) => item.jobId === unpickedNew.id), false);
  // Autopilot preview never creates a pick
  assert.equal(readDocument(home, 'jobs').jobs[unpickedNew.id].userPick ?? null, null);

  // reportAutopilot does not list pickedNew in needsYou.review
  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(report.needsYou.review.some((r) => r.jobId === pickedNew.id), false);

  const shortlist = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.ok(shortlist.selected.some((item) => item.jobId === pickedNew.id));
  assert.equal(shortlist.selected.some((item) => item.jobId === unpickedNew.id), false);
  const jobsAfter = readDocument(home, 'jobs').jobs;
  assert.equal(jobsAfter[unpickedNew.id].userPick ?? null, null);
  assert.equal(jobsAfter[pickedNew.id].status, 'potential');

  // Scheduled run refuses job pick in checkScheduledCommand, decideToolUse, recordUserPick, and CLI
  assert.throws(() => checkScheduledCommand(['job', 'pick', pickedNew.id], {}), /not available in a scheduled run/);
  const hookRes = decideToolUse(
    {
      tool_name: 'Bash',
      tool_input: { command: `node "${cliPath}" job pick ${pickedNew.id}` },
    },
    { scriptPath: cliPath, nodePath: process.execPath },
  );
  assert.equal(hookRes.decision, 'deny');
  assert.throws(
    () => recordUserPick(home, unpickedNew.id, { profileId: 'fullstack', confirmHolds: 'a'.repeat(64), scheduledRun: true }),
    /scheduled run or autopilot cannot record a user pick/,
  );
  const schedCli = runCli(home, ['job', 'pick', unpickedNew.id, '--profile', 'fullstack'], {
    env: { CV_APPLY_SCHEDULED_RUN: '1' },
  });
  assert.notEqual(schedCli.status, 0);

  // Scheduled run allows apply prepare --unattended / assertScheduledFill / assertScheduledSend for already-picked job
  const schedPlan = prepareApply(home, pickedPotential.id, { unattended: true, scheduledRun: true, now: NOW, timeZone: TZ });
  assert.equal(schedPlan.ready, true, JSON.stringify(schedPlan.gates));
  assert.doesNotThrow(() => assertScheduledFill(home, pickedPotential.id));
  assert.doesNotThrow(() => assertScheduledSend(home, pickedPotential.id, {}));
});

// ============================================================================
// 6. Reviewer visibility
// ============================================================================
test('Part 1: reviewer payloads surface userPick, covered holds, missingTags, and instructions on LinkedIn/ATS and ITviec', (t) => {
  const home = setupWorld(t);
  const jobGh = seedJob(home, { id: 'greenhouse:rev1', workType: 'hybrid' }, {
    decisionOverrides: {
      overlapPercent: 66.67,
      jobTags: ['typescript', 'node', 'react', 'postgresql', 'pytorch', 'tensorflow'],
      matchedTags: ['typescript', 'node', 'react', 'postgresql'],
      matchedSkills: ['typescript', 'node', 'react', 'postgresql'],
      missingTags: ['pytorch', 'tensorflow'],
      missingSkills: ['pytorch', 'tensorflow'],
    },
  });
  makePickAndRecord(home, jobGh.id);
  const ghPlan = prepareApply(home, jobGh.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.deepEqual(ghPlan.cvDecision.missingTags, ['pytorch', 'tensorflow']);
  assert.ok(ghPlan.userPick);

  const lock = acquireApplyLock(home, jobGh.id, NOW, { runId: 'run-rev1' });
  const shotPath = join(submissionDir(home, jobGh.id), 'review-1.png');
  writeFileSync(shotPath, 'fake-png');
  const redacted = reviewWithToken(
    home,
    {
      home,
      plan: ghPlan,
      planSha256: ghPlan.planSha256,
      lock,
      page: { url: jobGh.url },
      runId: 'run-rev1',
      now: NOW,
    },
    { rows: [], optional: [] },
    { url: jobGh.url },
    'review',
    NOW,
    [shotPath],
    'e'.repeat(64),
  );
  assert.ok(redacted.userPick);
  assert.deepEqual(redacted.userPick.missingTags, ['pytorch', 'tensorflow']);
  assert.deepEqual(redacted.cvMatch.missingTags, ['pytorch', 'tensorflow']);
  assert.match(redacted.note, /user pick/i);
  assert.match(redacted.note, /pytorch, tensorflow/);
  assert.match(redacted.note, /not stated in the CV/i);

  const authReview = readReviewContent(home, jobGh.id, { runId: 'run-rev1', now: NOW });
  assert.deepEqual(authReview.userPick, redacted.userPick);
  assert.ok(authReview.userPick.covered.length >= 2);
  assert.ok(authReview.userPick.plainList.length >= 2);
  assert.ok(authReview.userPick.recordedAt);
  assert.ok(authReview.userPick.expiresAt);
  releaseApplyLock(home, { runId: 'run-rev1' });

  // ITviec unattended review
  const jobIt = seedJob(home, { id: 'itviec:1007', workType: 'hybrid' }, {
    decisionOverrides: {
      overlapPercent: 66.67,
      jobTags: ['typescript', 'node', 'react', 'postgresql', 'pytorch', 'tensorflow'],
      matchedTags: ['typescript', 'node', 'react', 'postgresql'],
      matchedSkills: ['typescript', 'node', 'react', 'postgresql'],
      missingTags: ['pytorch', 'tensorflow'],
      missingSkills: ['pytorch', 'tensorflow'],
    },
  });
  makePickAndRecord(home, jobIt.id);
  const lockIt = acquireApplyLock(home, jobIt.id, NOW, { runId: 'run-rev2' });
  const ctxIt = createItviecAttendedContext({
    jobId: jobIt.id,
    runId: 'run-rev2',
    lockId: lockIt.lockId,
    routeId: jobIt.id,
    sourceId: jobIt.sourceId,
    url: jobIt.url,
    mode: 'auto',
  });
  const itPlan = prepareApply(home, jobIt.id, { unattended: true, runId: 'run-rev2', itviecContext: ctxIt, now: NOW, timeZone: TZ });
  const trusted = buildItviecUnattendedReview({
    review: { jobId: jobIt.id, title: jobIt.title, company: jobIt.company, url: jobIt.url, fields: [], leftEmpty: [], policyNotices: [], planSha256: itPlan.planSha256, screenSha256: 'f'.repeat(64), approvalExpiresAt: NOW },
    plan: itPlan,
    policy: { jobId: jobIt.id, runId: 'run-rev2', canonicalUrl: jobIt.url, dryRun: false },
  });
  assert.ok(trusted.userPick);
  assert.deepEqual(trusted.userPick.missingTags, ['pytorch', 'tensorflow']);
  assert.ok(trusted.userPick.covered.length >= 2);
  assert.ok(trusted.userPick.plainList.length >= 2);
  const shaA = computeTrustedReviewSha256(trusted);
  trusted.userPick.missingTags.push('rust');
  const shaB = computeTrustedReviewSha256(trusted);
  assert.notEqual(shaA, shaB, 'userPick must be covered by computeTrustedReviewSha256');
  releaseApplyLock(home, { runId: 'run-rev2' });
});

// ============================================================================
// 3. CV-choice review ("Job title matches more than one CV") covered by a pick
// ============================================================================

const CHOICE_REASON = 'Job title matches more than one CV (Full Stack, AI Engineering); confirm which CV to use.';

function choiceDecision(overrides = {}) {
  return {
    overlapPercent: 100,
    genericOnly: false,
    needsReview: true,
    choiceUnclear: true,
    reviewReasons: [CHOICE_REASON],
    ...overrides,
  };
}

test('CV choice: a choice-only review becomes a coverable cv:choice hold, any other trigger does not', () => {
  const { holds } = collectUserPickHolds({ decision: { action: 'use', ...choiceDecision() }, firmLimits: null });
  assert.deepEqual(holds.map((h) => h.key), ['cv:choice']);
  assert.match(holds[0].reason, /confirm which CV to use/);

  const other = [
    { missingMustHaves: ['docker'] },
    { unverifiedExternalCandidate: true },
    { countryRuleUnconfirmed: true },
    { keywordOnlySkills: true },
    { choiceBasis: 'manual' },
    { overlapPercent: 40 },
    { action: 'hold' },
    { reviewReasons: [CHOICE_REASON, 'Only generic role tags matched (engineer) with no specific supporting skills.'] },
  ];
  for (const extra of other) {
    const result = collectUserPickHolds({ decision: { action: 'use', ...choiceDecision(), ...extra }, firmLimits: null });
    assert.equal(result.holds.some((h) => h.key === 'cv:choice'), false, JSON.stringify(extra));
  }
});

test('CV choice: a pick for the chosen CV lets an unattended job through, and only that pick', (t) => {
  const home = setupWorld(t, { prioritiesText: null });
  const job = seedJob(home, { id: 'greenhouse:choice1', title: 'Senior Full Stack Developer (AI Solutions)' }, {
    description: 'Senior Full Stack Developer (AI Solutions). Hybrid in Ho Chi Minh City. Build Node and TypeScript services.',
    decisionOverrides: choiceDecision(),
  });

  const before = prepareApply(home, job.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(before.ready, false);
  assert.match(JSON.stringify(before.gates), /confirm which CV to use/);

  const preview = previewUserPick(home, job.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.equal(preview.eligible, true, JSON.stringify(preview.nonCoverable));
  assert.deepEqual(preview.holds.map((h) => h.key), ['cv:choice']);

  const recorded = makePickAndRecord(home, job.id);
  assert.equal(recorded.cvId, 'cv-fullstack');
  assert.equal(recorded.userPick.profileId, 'fullstack');

  const after = prepareApply(home, job.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(after.ready, true, JSON.stringify(after.gates));

  // A second job with the same review is not covered by the first job's pick.
  const other = seedJob(home, { id: 'greenhouse:choice2', title: 'Senior Full Stack Developer (AI Solutions)' }, {
    description: 'Senior Full Stack Developer (AI Solutions). Hybrid in Ho Chi Minh City. Build Node and TypeScript services.',
    decisionOverrides: choiceDecision(),
  });
  const notCovered = prepareApply(home, other.id, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(notCovered.ready, false);
});

test('CV choice: the pick never lowers the skill match minimum or covers missing must-haves', (t) => {
  const home = setupWorld(t, { prioritiesText: null });
  const lowMatch = seedJob(home, { id: 'greenhouse:choice3', title: 'Senior Full Stack Developer (AI Solutions)' }, {
    description: 'Senior Full Stack Developer (AI Solutions). Hybrid in Ho Chi Minh City.',
    decisionOverrides: choiceDecision({ overlapPercent: 50 }),
  });
  const low = previewUserPick(home, lowMatch.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.equal(low.eligible, false);

  const missing = seedJob(home, { id: 'greenhouse:choice4', title: 'Senior Full Stack Developer (AI Solutions)' }, {
    description: 'Senior Full Stack Developer (AI Solutions). Hybrid in Ho Chi Minh City.',
    decisionOverrides: choiceDecision({ missingMustHaves: ['docker'] }),
  });
  const held = previewUserPick(home, missing.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.equal(held.eligible, false);
  assert.match(held.nonCoverable.join(' '), /Missing must-have skills cannot be covered/);
});

test('CV choice: a scheduled run cannot record the choice', (t) => {
  const home = setupWorld(t, { prioritiesText: null });
  const job = seedJob(home, { id: 'greenhouse:choice5', title: 'Senior Full Stack Developer (AI Solutions)' }, {
    description: 'Senior Full Stack Developer (AI Solutions). Hybrid in Ho Chi Minh City.',
    decisionOverrides: choiceDecision(),
  });
  const preview = previewUserPick(home, job.id, { profileId: 'fullstack', now: NOW, timeZone: TZ });
  assert.throws(
    () => recordUserPick(home, job.id, { profileId: 'fullstack', confirmHolds: preview.holdsSha256, now: NOW, timeZone: TZ, scheduledRun: true }),
    /only the user can pick/,
  );
});
