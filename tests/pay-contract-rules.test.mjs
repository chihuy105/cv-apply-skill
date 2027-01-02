import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindApplicationsAccount, listJobs, selectJobs, setJobWorkType } from '../scripts/lib/applications.mjs';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { previewAutopilot, reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { evaluateFirmLimits, evaluateSalaryLimit, evaluateWorkTypeLimit, parseSalaryText } from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { planInboxPush } from '../scripts/lib/inbox.mjs';
import {
  convertCurrencyAmount,
  detectWorkTypeTextConflict,
  evaluatePayAndContractRules,
  extractContractLength,
  extractJobEmploymentType,
  extractTextWorkArrangements,
} from '../scripts/lib/job-rules.mjs';
import {
  canonicalCityKey,
  canonicalCityLabel,
  evaluateWorkTypeCities,
  extractJobCities,
  workTypeCitiesFor,
} from '../scripts/lib/location.mjs';
import {
  PRIORITIES_BACKUP_FILE,
  PRIORITIES_FILE,
  diffPriorities,
  installPriorities,
  parsePriorities,
  readPriorities,
  syncPrioritiesFromDashboard,
} from '../scripts/lib/priorities.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { applySuggestion, rejectJob } from '../scripts/lib/rejection-learning.mjs';
import { enableApply, enableAutopilot, enableUnattended, setApplicant, setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const ACCOUNT_EMAIL = 'captain@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Captain Developer Full Stack TypeScript Node React PostgreSQL 6 years experience']);
const TAGS = ['typescript', 'node', 'react', 'postgresql'];
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-pay-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function setupWorld(t, { search = {}, prioritiesText = null, dailyCap = 10 } = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableApply(config, 'lever', true, NOW);
    config.autoSubmit = { dailyCap, riskAcceptedAt: NOW };
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    setApplicant(config, {
      firstName: 'Minh',
      lastName: 'Tran',
      email: ACCOUNT_EMAIL,
      phone: '+84 909 000 111',
      location: 'Ho Chi Minh City, Vietnam',
      cvId: 'cv-fullstack',
    }, { confirmed: true, now: NOW });
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'fullstack',
      name: 'Fullstack',
      description: 'Fullstack TypeScript roles',
      cvId: 'cv-fullstack',
      cvTitle: 'Fullstack CV',
      yearsOfExperience: 6,
      experienceLevel: 'senior',
      tags: TAGS,
      search: {
        keywords: ['Fullstack', 'TypeScript'],
        locations: ['Ho Chi Minh City, Vietnam'],
        workTypes: ['remote', 'hybrid'],
        workTypeCountries: { hybrid: ['Vietnam'] },
        workTypeCities: { hybrid: ['Ho Chi Minh City'] },
        excludedLevels: ['internship', 'fresher'],
        workRightCountries: ['Vietnam'],
        postedWithin: 'week',
        ...search,
      },
    }, NOW);
    writeFileSync(join(home, 'pdfs/fullstack.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/fullstack.pdf' };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  if (prioritiesText) {
    installPriorities(home, prioritiesText);
  }
  return home;
}

function seedJob(home, overrides = {}, {
  description = 'Build TypeScript, Node, React, and PostgreSQL web applications.',
  overlapPercent = 100,
  jobTags = TAGS,
  withForm = true,
  cvDecisionOverrides = {},
} = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  const id = overrides.id ?? 'greenhouse:9001';
  const [source, sourceId] = id.split(':');
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id,
      source,
      sourceId,
      board: 'acme',
      url: `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`,
      title: 'Senior Fullstack Engineer',
      company: `Company-${sourceId}`,
      location: 'Ho Chi Minh City, Vietnam',
      workType: 'remote',
      postedAt: '2026-12-09',
      status: 'new',
      firstSeenAt: '2026-12-08T00:00:00.000Z',
      lastSeenAt: '2026-12-09T00:00:00.000Z',
      alternates: [],
      profileIds: ['fullstack'],
      ...overrides,
    };
    doc.jobs[id] = job;
    writeJobDescription(home, job, description, { source: 'board-api', now: NOW });
    if (cvDecisionOverrides !== null) {
      job.cvDecision = {
        ...buildCvDecisionRecord(home, profilesDoc, job, {
          jobTags,
          jobTagSource: 'job-description',
          cvId: 'cv-fullstack',
          profileId: 'fullstack',
          overlapPercent,
        }, NOW),
        ...cvDecisionOverrides,
      };
    }
  });
  if (withForm && source === 'greenhouse') {
    const parsed = JSON.parse(greenhouseRaw);
    parsed.compliance = [];
    parsed.questions = [];
    const job = readDocument(home, 'jobs').jobs[id];
    parsed.absolute_url = job.url;
    parsed.id = Number(sourceId) || 9001;
    const form = parseGreenhouseForm(JSON.stringify(parsed));
    saveForm(home, id, {
      jobId: id,
      source: 'greenhouse',
      formUrl: job.url,
      fetchedAt: NOW,
      readFrom: `https://boards-api.greenhouse.io/v1/boards/acme/jobs/${sourceId}?questions=true`,
      ...form,
    });
  }
}

test('1. priorities.md v2 parsing, validation, v1 backwards compatibility, and dashboard sync preservation', (t) => {
  const fullV2 = [
    '# Job priorities v2',
    '- fallback: next',
    '',
    '## fullstack',
    '- site: greenhouse',
    '- titles: Fullstack, TypeScript',
    '- work: remote, hybrid',
    '- target: 4',
    '',
    '## rules',
    '### remote-freelance',
    '- match-work: remote',
    '- match-employment: freelance',
    '- min-pay: >= 35M VND/month gross',
    '- range-end: top',
    '- no-pay: hold',
    '',
    '### contract-bounds',
    '- match-contract: >= 6 months',
    '- require-work: remote, hybrid',
    '- require-employment: contract',
    '- min-contract: > 90 days',
    '- max-contract: <= 2 years',
    '',
    '## exchange-rates',
    '- USD to VND: 25,000 (as of 2026-12-01)',
    '- EUR to USD: 1.08 (as of 2026-11-15)',
    '',
  ].join('\n');

  const parsedFull = parsePriorities(fullV2);
  assert.equal(parsedFull.version, 2);
  assert.equal(parsedFull.fallback, 'next');
  assert.equal(parsedFull.categories.length, 1);
  assert.equal(parsedFull.rules.length, 2);
  assert.deepEqual(parsedFull.rules[0].minPay, {
    comparator: '>=',
    amount: 35_000_000,
    currency: 'VND',
    period: 'month',
    basis: 'gross',
    rangeEnd: 'top',
    noPay: 'hold',
  });
  assert.deepEqual(parsedFull.rules[1].requireEmployment, ['fixed-term-contract']);
  assert.equal(parsedFull.rules[1].minContract.months, 3);
  assert.equal(parsedFull.rules[1].maxContract.months, 24);
  assert.deepEqual(parsedFull.exchangeRates, [
    { from: 'USD', to: 'VND', rate: 25000, asOf: '2026-12-01' },
    { from: 'EUR', to: 'USD', rate: 1.08, asOf: '2026-11-15' },
  ]);

  const rulesOnlyV2 = parsePriorities([
    '# Job priorities v2',
    '',
    '## rules',
    '### floor',
    '- min-pay: > 50k USD/year net',
    '- range-end: bottom',
    '- no-pay: pick',
    '- max-contract: < 24 weeks',
    '- match-contract: = 1 year',
  ].join('\n'));
  assert.equal(rulesOnlyV2.version, 2);
  assert.equal(rulesOnlyV2.fallback, null);
  assert.deepEqual(rulesOnlyV2.categories, []);
  assert.equal(rulesOnlyV2.rules[0].minPay.amount, 50000);
  assert.equal(rulesOnlyV2.rules[0].minPay.rangeEnd, 'bottom');
  assert.equal(rulesOnlyV2.rules[0].minPay.noPay, 'pick');

  // v1 backwards compatibility: exact shape with no extra keys
  const v1 = parsePriorities('# Job priorities v1\n- fallback: stop\n## ai\n- site: linkedin\n- titles: AI\n- work: remote\n');
  assert.deepEqual(Object.keys(v1), ['version', 'fallback', 'categories']);
  assert.equal(v1.version, 1);

  const sentinel = 'UNTRUSTED_SENTINEL_999';
  const invalidCases = [
    { name: 'missing requirement', text: `# Job priorities v2\n## rules\n### r1\n- match-work: remote\n`, line: 5, pattern: /at least one requirement/ },
    { name: 'range-end without min-pay', text: `# Job priorities v2\n## rules\n### r1\n- range-end: top\n- require-work: remote\n`, line: 4, pattern: /requires "- min-pay:"/ },
    { name: 'no-pay without min-pay', text: `# Job priorities v2\n## rules\n### r1\n- no-pay: hold\n- require-work: remote\n`, line: 4, pattern: /requires "- min-pay:"/ },
    { name: 'invalid comparator in min-pay', text: `# Job priorities v2\n## rules\n### r1\n- min-pay: < 50M VND/month\n`, line: 4, pattern: /invalid "- min-pay:"/ },
    { name: 'invalid currency', text: `# Job priorities v2\n## rules\n### r1\n- min-pay: >= 50M vn/month\n`, line: 4, pattern: /invalid "- min-pay:"/ },
    { name: 'invalid period', text: `# Job priorities v2\n## rules\n### r1\n- min-pay: >= 50M VND/week\n`, line: 4, pattern: /period/ },
    { name: 'invalid calendar date', text: `# Job priorities v2\n## rules\n### r1\n- require-work: remote\n## exchange-rates\n- USD to VND: 25000 (as of 2026-02-30)\n`, line: 6, pattern: /valid YYYY-MM-DD/ },
    { name: 'duplicate key in rule', text: `# Job priorities v2\n## rules\n### r1\n- require-work: remote\n- require-work: hybrid\n`, line: 5, pattern: /duplicate "- require-work:"/ },
    { name: 'duplicate rule slug', text: `# Job priorities v2\n## rules\n### r1\n- require-work: remote\n### r1\n- require-work: hybrid\n`, line: 5, pattern: /duplicate rule id/ },
    { name: 'inverted duplicate currency pair', text: `# Job priorities v2\n## rules\n### r1\n- require-work: remote\n## exchange-rates\n- USD to VND: 25000 (as of 2026-12-01)\n- VND to USD: 0.00004 (as of 2026-12-01)\n`, line: 7, pattern: /duplicate currency pair/ },
    { name: 'reserved rules as category', text: `# Job priorities v2\n- fallback: next\n## rules\n- site: ${sentinel}\n`, line: 4, pattern: /subsection heading/ },
    { name: 'reserved exchange-rates as category', text: `# Job priorities v2\n- fallback: next\n## exchange-rates\n- site: ${sentinel}\n`, line: 4, pattern: /invalid exchange-rate/ },
    { name: 'min-contract > max-contract', text: `# Job priorities v2\n## rules\n### r1\n- min-contract: >= 12 months\n- max-contract: <= 6 months\n`, line: 5, pattern: /min-contract cannot exceed max-contract/ },
    { name: 'category after ## rules', text: `# Job priorities v2\n## rules\n### r1\n- require-work: remote\n## ai\n- site: linkedin\n`, line: 5, pattern: /must appear before "## rules"/ },
    { name: 'exchange-rates only without categories or rules', text: `# Job priorities v2\n## exchange-rates\n- USD to VND: 25000 (as of 2026-12-01)\n`, line: 4, pattern: /at least one category section or rule/ },
  ];

  for (const tc of invalidCases) {
    assert.throws(
      () => parsePriorities(tc.text),
      (err) => {
        assert.ok(err instanceof UserError, tc.name);
        assert.match(err.message, new RegExp(`^priorities\\.md line ${tc.line}: `), `${tc.name}: got ${err.message}`);
        assert.match(err.message, tc.pattern, `${tc.name}: got ${err.message}`);
        assert.ok(!err.message.includes(sentinel), `${tc.name}: echoed sentinel`);
        return true;
      },
      tc.name,
    );
  }

  // diffPriorities v2 fields
  const diffSame = diffPriorities(parsedFull, parsedFull);
  assert.equal(diffSame.rulesChanged, false);
  assert.equal(diffSame.jobRulesChanged, false);
  assert.equal(diffSame.exchangeRatesChanged, false);

  // syncPrioritiesFromDashboard preserves local v2 rules & exchange-rates
  const home = makeHome(t);
  const localV2 = [
    '# Job priorities v2',
    '- fallback: stop',
    '',
    '## oldcat',
    '- site: lever',
    '- titles: Backend',
    '- work: remote',
    '',
    '## rules',
    '### remote-freelance',
    '- match-work: remote',
    '- match-employment: freelance',
    '- min-pay: >= 35M VND/month',
    '',
    '## exchange-rates',
    '- USD to VND: 25000 (as of 2026-12-01)',
    '',
  ].join('\n');
  installPriorities(home, localV2);

  const dashV1 = [
    '# Job priorities v1',
    '- fallback: next',
    '',
    '## ai',
    '- site: linkedin',
    '- titles: AI',
    '- work: remote',
  ].join('\n');

  const syncRes = syncPrioritiesFromDashboard(home, {
    account: { email: ACCOUNT_EMAIL },
    enabled: true,
    markdown: dashV1,
  });
  assert.equal(syncRes.preservedLocalRules, true);
  assert.equal(syncRes.action, 'updated');
  assert.equal(syncRes.backupCreated, true);
  assert.equal(syncRes.priorities.version, 2);
  assert.equal(syncRes.priorities.fallback, 'next');
  assert.equal(syncRes.priorities.categories[0].id, 'ai');
  assert.equal(syncRes.priorities.rules[0].id, 'remote-freelance');
  assert.equal(syncRes.priorities.exchangeRates[0].rate, 25000);
  assert.equal(readFileSync(join(home, PRIORITIES_BACKUP_FILE), 'utf8'), localV2);

  // Repeat identical dashboard sync -> in-sync
  const syncRepeat = syncPrioritiesFromDashboard(home, {
    account: { email: ACCOUNT_EMAIL },
    enabled: true,
    markdown: dashV1,
  });
  assert.equal(syncRepeat.action, 'in-sync');
  assert.equal(syncRepeat.changed, false);

  // enabled: false leaves local v2 untouched
  const beforeDisabled = readFileSync(join(home, PRIORITIES_FILE), 'utf8');
  const syncOff = syncPrioritiesFromDashboard(home, {
    account: { email: ACCOUNT_EMAIL },
    enabled: false,
    markdown: null,
  });
  assert.equal(syncOff.action, 'keep-local');
  assert.equal(readFileSync(join(home, PRIORITIES_FILE), 'utf8'), beforeDisabled);
});

test('2. search.workTypeCities validation, rejection-learning pruning, city extraction, and backwards compatibility', (t) => {
  assert.equal(canonicalCityKey('TP. Hồ Chí Minh'), 'hochiminh');
  assert.equal(canonicalCityKey('Sài Gòn'), 'hochiminh');
  assert.equal(canonicalCityLabel('hcmc'), 'Ho Chi Minh City');
  assert.equal(canonicalCityKey('Austin'), 'austin');

  const doc = { profiles: [] };
  const baseSearch = {
    keywords: ['TypeScript'],
    locations: ['Vietnam'],
    workTypes: ['remote', 'hybrid'],
    workTypeCountries: { hybrid: ['Vietnam'] },
  };

  // Deduplicates aliases and stores workTypeCities
  const saved = upsertProfile(doc, {
    id: 'p1',
    name: 'P1',
    description: 'desc',
    cvId: 'cv-1',
    cvTitle: 'CV 1',
    tags: TAGS,
    search: { ...baseSearch, workTypeCities: { hybrid: ['Ho Chi Minh City', 'HCMC', 'TP.HCM'] } },
  }, NOW);
  assert.equal(saved.search.workTypeCities.hybrid.length, 1);

  // Old profile without workTypeCities keeps key absent and passes unchanged
  const legacyProfile = upsertProfile({ profiles: [] }, {
    id: 'legacy',
    name: 'Legacy',
    description: 'desc',
    cvId: 'cv-2',
    cvTitle: 'CV 2',
    tags: TAGS,
    search: baseSearch,
  }, NOW);
  assert.equal(Object.hasOwn(legacyProfile.search, 'workTypeCities'), false);
  assert.equal(workTypeCitiesFor(legacyProfile.search, 'hybrid'), null);

  // Validation errors
  assert.throws(
    () => upsertProfile({ profiles: [] }, { id: 'e1', name: 'E1', description: 'd', cvId: 'c1', cvTitle: 'C1', tags: TAGS, search: { ...baseSearch, workTypeCities: { bogus: ['Hanoi'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile({ profiles: [] }, { id: 'e2', name: 'E2', description: 'd', cvId: 'c2', cvTitle: 'C2', tags: TAGS, search: { ...baseSearch, workTypeCities: { onsite: ['Hanoi'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile({ profiles: [] }, { id: 'e3', name: 'E3', description: 'd', cvId: 'c3', cvTitle: 'C3', tags: TAGS, search: { ...baseSearch, firmLimits: { workType: false }, workTypeCities: { hybrid: ['Hanoi'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile({ profiles: [] }, { id: 'e4', name: 'E4', description: 'd', cvId: 'c4', cvTitle: 'C4', tags: TAGS, search: { ...baseSearch, workTypeCities: { hybrid: ['Vietnam'] } } }, NOW),
    UserError,
  );
  assert.throws(
    () => upsertProfile({ profiles: [] }, { id: 'e5', name: 'E5', description: 'd', cvId: 'c5', cvTitle: 'C5', tags: TAGS, search: { ...baseSearch, workTypeCities: { hybrid: ['Singapore'] } } }, NOW),
    UserError,
  );

  // City matching & description fallback
  for (const loc of ['Ho Chi Minh City', 'HCMC', 'HCM', 'TP.HCM', 'Sài Gòn', 'District 1, Ho Chi Minh City, Vietnam']) {
    const res = evaluateWorkTypeCities({ location: loc, workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] });
    assert.equal(res.status, 'pass', loc);
  }
  for (const loc of ['Hanoi', 'Da Nang', 'Singapore']) {
    const res = evaluateWorkTypeCities({ location: loc, workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] });
    assert.equal(res.status, 'fail', loc);
  }
  assert.equal(evaluateWorkTypeCities({ location: 'Vietnam', workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] }).status, 'unknown');
  assert.equal(evaluateWorkTypeCities({ location: 'Ho Chi Minh City / Da Nang', workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] }).status, 'unknown');

  const descPass = evaluateWorkTypeCities({
    location: 'Vietnam',
    description: 'Headquartered in San Francisco.\nOffice: Ho Chi Minh City',
    workType: 'hybrid',
    allowedCities: ['Ho Chi Minh City'],
  });
  assert.equal(descPass.status, 'pass');
  assert.deepEqual(extractJobCities({ location: 'Vietnam', description: 'Headquartered in San Francisco.' }).cities, []);

  // Rejection-learning strips removed work type from workTypeCities
  const home = setupWorld(t);
  seedJob(home, { id: 'greenhouse:7001', workType: 'hybrid', company: 'H1' });
  seedJob(home, { id: 'greenhouse:7002', workType: 'hybrid', company: 'H2' });
  seedJob(home, { id: 'greenhouse:7003', workType: 'hybrid', company: 'H3' });
  rejectJob(home, 'greenhouse:7001', { reason: 'work-type', now: NOW });
  rejectJob(home, 'greenhouse:7002', { reason: 'work-type', now: NOW });
  const sug = rejectJob(home, 'greenhouse:7003', { reason: 'work-type', now: NOW });
  assert.equal(sug.suggestion.id, 'work-type:fullstack:hybrid');
  const applied = applySuggestion(home, 'work-type:fullstack:hybrid', { confirmed: true, now: NOW });
  assert.equal(applied.applied, true);
  const updatedSearch = readDocument(home, 'profiles').profiles[0].search;
  assert.deepEqual(updatedSearch.workTypes, ['remote']);
  assert.equal(Object.hasOwn(updatedSearch, 'workTypeCities'), false);
});

test('3. Posting extraction for employment type, contract length, salary text, and dated currency conversion', () => {
  // A benefit line (allowance, fund, stipend) is not a salary, even with an amount and a period.
  assert.equal(parseSalaryText('Learning and wellbeing fund: 4,200,000₫ per year to spend on anything that supports your learning.', { locationCountry: 'VN' }).status, 'none');
  assert.equal(parseSalaryText('Home office allowance of $500 per year.', {}).status, 'none');
  assert.equal(parseSalaryText('Salary: $4,000 - $6,000 per month plus a learning allowance of $500 per year', {}).min, 4000);
  // Employment type extraction
  assert.equal(extractJobEmploymentType({ job: { title: 'Backend Engineer' }, description: 'Employment type: Full-time' }).primary, 'full-time');
  assert.equal(extractJobEmploymentType({ job: { title: 'Freelance Developer' }, description: '8-month freelance contract' }).primary, 'freelance');
  assert.equal(extractJobEmploymentType({ job: { title: 'Developer' }, description: '8-month freelance contract' }).primary, 'freelance');
  assert.equal(extractJobEmploymentType({ job: { title: 'Developer' }, description: 'Employment type: Full-time, 6-month fixed-term contract' }).primary, 'fixed-term-contract');
  assert.equal(extractJobEmploymentType({ job: { title: 'Developer' }, description: 'Employment type: Part-time' }).primary, 'part-time');
  assert.equal(extractJobEmploymentType({ job: { title: 'Developer' }, description: 'Open to Full-time or Freelance candidates.' }).status, 'ambiguous');
  assert.equal(extractJobEmploymentType({ job: { title: 'Smart Contract Engineer' }, description: '5 years of full-time experience. Worked with freelance designers on API contract testing.' }).status, 'unknown');

  // Contract length extraction
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: '6-month contract' }).minMonths, 6);
  assert.deepEqual(extractContractLength({ job: { title: 'Developer' }, description: '3-6 month contract' }), { status: 'known', minMonths: 3, maxMonths: 6, uncertainty: null });
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: '1-year contract' }).minMonths, 12);
  assert.ok(Math.abs(extractContractLength({ job: { title: 'Developer' }, description: '24-week contract' }).minMonths - 5.6) < 0.01);
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: 'Hợp đồng 6 tháng' }).minMonths, 6);
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: '8-month freelance contract' }).minMonths, 8);
  assert.equal(extractContractLength({ job: { title: 'Developer', contractLengthMonths: 9 }, description: '' }).minMonths, 9);
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: '6 months experience, 2 months probation, 2 months notice, 13th month bonus.' }).status, 'unknown');
  assert.equal(extractContractLength({ job: { title: 'Developer' }, description: '6-month contract.\nDuration: 12 months' }).status, 'ambiguous');

  // Salary parsing enhancements
  const r1 = parseSalaryText('20-35M VND/month', { locationCountry: 'VN', isSalaryField: true });
  assert.equal(r1.status, 'parsed');
  assert.equal(r1.min, 20_000_000);
  assert.equal(r1.max, 35_000_000);
  assert.equal(r1.currency, 'VND');
  assert.equal(r1.period, 'month');

  const r2 = parseSalaryText('20-35 million VND a month', { locationCountry: 'VN', isSalaryField: true });
  assert.equal(r2.min, 20_000_000);
  assert.equal(r2.max, 35_000_000);
  assert.equal(r2.currency, 'VND');
  assert.equal(r2.period, 'month');

  const r3 = parseSalaryText('up to GBP 80,000 a year', { locationCountry: 'GB', isSalaryField: true });
  assert.equal(r3.qualifier, 'up-to');
  assert.equal(r3.max, 80000);
  assert.equal(r3.currency, 'GBP');
  assert.equal(r3.period, 'year');

  const r4 = parseSalaryText('USD 3,000 per month', { locationCountry: 'US', isSalaryField: true });
  assert.equal(r4.min, 3000);
  assert.equal(r4.currency, 'USD');
  assert.equal(r4.period, 'month');

  const r5 = parseSalaryText('VND 60,000,000 per month', { locationCountry: 'VN', isSalaryField: true });
  assert.equal(r5.min, 60_000_000);
  assert.equal(r5.currency, 'VND');

  const r6 = parseSalaryText('above 50M VND/month', { locationCountry: 'VN', isSalaryField: true });
  assert.equal(r6.qualifier, 'from');
  assert.equal(r6.min, 50_000_000);

  assert.equal(parseSalaryText('Negotiable', { isSalaryField: true }).status, 'negotiable');

  // Dated currency conversion (forward, inverse, and missing)
  const rates = [{ from: 'USD', to: 'VND', rate: 25000, asOf: '2026-12-01' }];
  const fwd = convertCurrencyAmount(2500, 'USD', 'VND', rates);
  assert.equal(fwd.ok, true);
  assert.equal(fwd.amount, 62_500_000);
  assert.match(fwd.assumption, /25000/);
  assert.match(fwd.assumption, /2026-12-01/);

  const inv = convertCurrencyAmount(50_000_000, 'VND', 'USD', rates);
  assert.equal(inv.ok, true);
  assert.equal(inv.amount, 2000);
  assert.match(inv.assumption, /2026-12-01/);

  assert.equal(convertCurrencyAmount(3000, 'EUR', 'VND', rates).ok, false);

  // evaluateSalaryLimit uses exchangeRates when configured and never converts silently
  const salPass = evaluateSalaryLimit({
    job: { location: 'Ho Chi Minh City', salary: 'USD 2,500 per month' },
    profile: { search: { minSalary: { amount: 50_000_000, currency: 'VND', period: 'month' } } },
    exchangeRates: rates,
  });
  assert.equal(salPass.status, 'pass');
  assert.match(salPass.assumptions[0], /2026-12-01/);

  const salNoRate = evaluateSalaryLimit({
    job: { location: 'Ho Chi Minh City', salary: 'EUR 2,500 per month' },
    profile: { search: { minSalary: { amount: 50_000_000, currency: 'VND', period: 'month' } } },
    exchangeRates: rates,
  });
  assert.equal(salNoRate.status, 'unknown');
  assert.match(salNoRate.reason, /never converts currencies silently/);
});

test('4. Synthetic rule matrix and alternative settings via priorities.md with zero code changes', () => {
  // match-contract hypothetical check: unstated contract length passes if requirements pass, holds if any fails
  const contractPriorities = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### short-contract-remote',
    '- match-contract: <= 6 months',
    '- require-work: remote',
  ].join('\n'));

  const remoteUnstated = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Backend Engineer' },
    description: 'TypeScript backend engineer.',
    priorities: contractPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(remoteUnstated.status, 'pass');

  const hybridUnstated = evaluatePayAndContractRules({
    job: { workType: 'hybrid', title: 'Backend Engineer' },
    description: 'TypeScript backend engineer.',
    priorities: contractPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybridUnstated.status, 'unknown');
  assert.match(hybridUnstated.reason, /short-contract-remote/);

  const hybrid6m = evaluatePayAndContractRules({
    job: { workType: 'hybrid', title: 'Backend Engineer' },
    description: '6-month fixed-term contract.',
    priorities: contractPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybrid6m.status, 'fail');

  // Alternative settings reading: allow hybrid contracts >= 12 months with range-end: bottom and no-pay: pick
  const altPriorities = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### hybrid-long-contract',
    '- match-work: hybrid',
    '- match-employment: fixed-term-contract',
    '- min-contract: >= 12 months',
    '- min-pay: >= 40M VND/month',
    '- range-end: bottom',
    '- no-pay: pick',
  ].join('\n'));

  assert.equal(
    evaluatePayAndContractRules({
      job: { workType: 'hybrid', title: 'Backend', salary: '45-60M VND/month' },
      description: '1-year fixed-term contract.',
      priorities: altPriorities,
      parseSalary: parseSalaryText,
    }).status,
    'pass',
  );
  assert.equal(
    evaluatePayAndContractRules({
      job: { workType: 'hybrid', title: 'Backend', salary: '30-60M VND/month' },
      description: '1-year fixed-term contract.',
      priorities: altPriorities,
      parseSalary: parseSalaryText,
    }).status,
    'fail',
  );
  assert.equal(
    evaluatePayAndContractRules({
      job: { workType: 'hybrid', title: 'Backend' },
      description: '1-year fixed-term contract.',
      priorities: altPriorities,
      parseSalary: parseSalaryText,
    }).status,
    'pass',
  );
  assert.equal(
    evaluatePayAndContractRules({
      job: { workType: 'hybrid', title: 'Backend' },
      description: '6-month fixed-term contract.',
      priorities: altPriorities,
      parseSalary: parseSalaryText,
    }).status,
    'fail',
  );

  // Missing period holds
  const missingPeriod = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Freelance Dev', salary: '50M VND' },
    description: 'Freelance role.',
    priorities: parsePriorities('# Job priorities v2\n## rules\n### r\n- min-pay: >= 35M VND/month\n'),
    parseSalary: parseSalaryText,
  });
  assert.equal(missingPeriod.status, 'unknown');
});

test('5. Captain intent end-to-end across autopilot shortlist, preview, apply, select, list, cv decide, and inbox', async (t) => {
  const captainPriorities = [
    '# Job priorities v2',
    '',
    '## rules',
    '### remote-freelance-pay',
    '- match-work: remote',
    '- match-employment: freelance',
    '- min-pay: >= 35M VND/month',
    '- range-end: top',
    '- no-pay: hold',
    '',
    '### hybrid-fulltime-pay',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- range-end: top',
    '- no-pay: hold',
    '',
    '## exchange-rates',
    '- USD to VND: 25000 (as of 2026-12-01)',
    '',
  ].join('\n');

  const home = setupWorld(t, { prioritiesText: captainPriorities, dailyCap: 10 });

  // 15 captain-intent jobs + 6 existing-protection jobs
  const BASE_DESC = 'Build and ship production web applications with TypeScript, Node, React, and PostgreSQL.';
  const specs = [
    {
      id: 'greenhouse:101',
      expect: 'picked',
      overrides: { workType: 'remote', location: 'Quang Trung, Ho Chi Minh City, Vietnam', salary: '20-35M VND/month' },
      description: `${BASE_DESC} Employment type: Freelance.`,
    },
    {
      id: 'greenhouse:102',
      expect: 'skipped',
      overrides: { workType: 'remote', location: 'Ho Chi Minh City, Vietnam', salary: '20-30M VND/month' },
      description: `${BASE_DESC} Freelance role.`,
    },
    {
      id: 'greenhouse:103',
      expect: 'held',
      overrides: { workType: 'remote', location: 'Ho Chi Minh City, Vietnam' },
      description: `${BASE_DESC} Freelance role.`,
    },
    {
      id: 'greenhouse:104',
      expect: 'picked',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '60M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:105',
      expect: 'skipped',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '50M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:106',
      expect: 'skipped',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '45M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:107',
      expect: 'held',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:108',
      expect: 'skipped',
      overrides: { workType: 'hybrid', location: 'Hanoi, Vietnam', salary: '70M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:109',
      expect: 'held',
      overrides: { workType: 'hybrid', location: 'Vietnam', salary: '70M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:110',
      expect: 'held',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '70M VND/month' },
      description: BASE_DESC,
    },
    {
      id: 'greenhouse:111',
      expect: 'skipped',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '70M VND/month' },
      description: `${BASE_DESC} Freelance role.`,
    },
    {
      id: 'greenhouse:112',
      expect: 'skipped',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '70M VND/month' },
      description: `${BASE_DESC} 6-month fixed-term contract.`,
    },
    {
      id: 'greenhouse:113',
      expect: 'picked',
      overrides: { workType: 'remote', location: 'Vietnam' },
      description: `${BASE_DESC} 6-month remote contract.`,
    },
    {
      id: 'greenhouse:114',
      expect: 'picked',
      overrides: { workType: 'remote', location: 'Vietnam' },
      description: BASE_DESC,
    },
    {
      id: 'greenhouse:115',
      expect: 'skipped',
      overrides: { workType: 'onsite', location: 'Ho Chi Minh City, Vietnam', salary: '80M VND/month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    {
      id: 'greenhouse:116',
      expect: 'picked',
      overrides: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: 'USD 2,500 per month' },
      description: `${BASE_DESC} Full-time role.`,
    },
    // Existing protections stay intact:
    {
      id: 'greenhouse:201',
      expect: 'held',
      overrides: { workType: 'remote', location: 'Vietnam' },
      description: `${BASE_DESC} Must be available for UK business hours and occasional London visits.`,
    },
    {
      id: 'greenhouse:202',
      expect: 'skipped',
      overrides: { workType: 'remote', location: 'Vietnam', title: 'Fullstack Intern' },
      description: BASE_DESC,
    },
    {
      id: 'greenhouse:203',
      expect: 'skipped',
      overrides: { workType: 'remote', location: 'Remote' },
      description: `${BASE_DESC} Must have the right to work in the US and not require sponsorship.`,
    },
    {
      id: 'greenhouse:204',
      expect: 'skipped',
      overrides: { workType: 'remote', location: 'Vietnam' },
      description: BASE_DESC,
      overlapPercent: 55,
    },
    {
      id: 'greenhouse:205',
      expect: 'skipped',
      overrides: { workType: 'remote', location: 'Vietnam' },
      description: BASE_DESC,
      overlapPercent: 70,
    },
    {
      id: 'greenhouse:206',
      expect: 'held',
      overrides: { workType: 'remote', location: 'Vietnam', title: 'TypeScript AI Coding Task Writer' },
      description: 'Write coding tasks and rate model outputs for LLM training. TypeScript Node React PostgreSQL.',
    },
  ];

  for (const spec of specs) {
    seedJob(home, { id: spec.id, company: `Co-${spec.id.split(':')[1]}`, ...spec.overrides }, {
      description: spec.description,
      overlapPercent: spec.overlapPercent ?? 100,
    });
  }

  // Run preview FIRST (read-only) and verify agreement with shortlistAutopilot
  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  const previewPicked = new Set(preview.wouldAttempt.map((j) => j.jobId));
  const previewHeld = new Set(preview.heldForReview.map((j) => j.jobId));
  const previewExcluded = new Map(preview.excluded.map((j) => [j.jobId, j]));

  const shortlist = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  const shortlistPicked = new Set(shortlist.selected.map((j) => j.jobId));
  const shortlistHeld = new Set(shortlist.needsReview.map((j) => j.jobId));
  const shortlistExcluded = new Map(shortlist.excluded.map((j) => [j.jobId, j]));

  assert.deepEqual([...previewPicked].sort(), [...shortlistPicked].sort());
  assert.deepEqual([...previewHeld].sort(), [...shortlistHeld].sort());

  for (const spec of specs) {
    if (spec.expect === 'picked') {
      assert.equal(shortlistPicked.has(spec.id), true, `Expected ${spec.id} to be picked`);
      assert.equal(previewPicked.has(spec.id), true, `Expected ${spec.id} in preview wouldAttempt`);
    } else if (spec.expect === 'held') {
      assert.equal(shortlistHeld.has(spec.id), true, `Expected ${spec.id} to be held for review`);
      assert.equal(previewHeld.has(spec.id), true, `Expected ${spec.id} in preview heldForReview`);
      const pEntry = preview.heldForReview.find((j) => j.jobId === spec.id);
      assert.ok(pEntry.reasons.length > 0 && pEntry.reasons.every((r) => typeof r === 'string' && !r.includes('\n')));
    } else {
      assert.equal(shortlistPicked.has(spec.id), false, `Expected ${spec.id} not picked`);
      assert.equal(shortlistHeld.has(spec.id), false, `Expected ${spec.id} not held`);
      assert.ok(shortlistExcluded.has(spec.id), `Expected ${spec.id} in excluded`);
      assert.ok(previewExcluded.has(spec.id), `Expected ${spec.id} in preview excluded`);
      const detail = shortlistExcluded.get(spec.id).detail;
      assert.ok(typeof detail === 'string' && detail.length > 0 && !detail.includes('\n'));
    }
  }

  // Verify 2,500 USD/month job holds when exchange rate is removed
  installPriorities(home, captainPriorities.replace(/## exchange-rates[\s\S]*$/, ''));
  const priorRemovedEval = evaluateFirmLimits({
    job: readDocument(home, 'jobs').jobs['greenhouse:116'],
    profile: readDocument(home, 'profiles').profiles[0],
    description: 'TypeScript Node React PostgreSQL. Full-time role.',
    priorities: readPriorities(home),
    applicantLocation: 'Ho Chi Minh City, Vietnam',
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(priorRemovedEval.hasUnknown, true);
  assert.match(priorRemovedEval.unknowns[0].reason, /no saved exchange rate/i);

  // Restore exchange rate and verify listJobs, selectJobs, prepareApply, prepareHandoff, decideCvForJob, and planInboxPush
  installPriorities(home, captainPriorities);

  // Reset status of skipped/held test jobs for direct gate testing
  const listed = listJobs(home, { statuses: ['new', 'potential'], limit: 50 });
  const listById = new Map(listed.jobs.map((j) => [j.id, j]));
  assert.match(listById.get('greenhouse:102').skipReason, /remote-freelance-pay/);
  assert.match(listById.get('greenhouse:108').skipReason, /Ho Chi Minh City/);
  assert.match(listById.get('greenhouse:111').skipReason, /hybrid-fulltime-pay/);
  assert.equal(listById.get('greenhouse:101').skipReason, undefined);

  // Manual selectJobs blocks clear failure (e.g. 102) and allows unknown/held job (e.g. 103) for assisted apply
  assert.throws(() => selectJobs(home, ['greenhouse:102'], 'fullstack', { now: NOW }), UserError);
  selectJobs(home, ['greenhouse:103'], 'fullstack', { now: NOW });

  // Assisted prepareApply & prepareHandoff warn on unknown jobRules (greenhouse:103), unattended pauses
  const assistedUnknown = prepareApply(home, 'greenhouse:103', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedUnknown.ready, true);
  assert.ok(assistedUnknown.firmLimits.reviewWarnings.some((w) => w.includes('Check with the user:') && w.includes('remote-freelance-pay')));

  const handoffUnknown = await prepareHandoff(home, 'greenhouse:103', { now: NOW, timeZone: TZ });
  assert.equal(handoffUnknown.ready, true);
  assert.ok(handoffUnknown.warnings.some((w) => w.includes('Check with the user:') && w.includes('remote-freelance-pay')));

  const unattendedUnknown = prepareApply(home, 'greenhouse:103', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(unattendedUnknown.ready, false);
  assert.ok(unattendedUnknown.gates.some((b) => !b.ok && b.gate === 'unattended' && b.reason.includes('remote-freelance-pay')));

  // Unattended prepareApply blocks hard failure if manually selected via --allow-firm-limits test
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:102'].status = 'potential';
    doc.jobs['greenhouse:102'].selectedProfileId = 'fullstack';
  });
  const assistedFail = prepareApply(home, 'greenhouse:102', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedFail.ready, false);
  assert.ok(assistedFail.gates.some((b) => !b.ok && b.gate === 'firm-limits' && b.reason.includes('remote-freelance-pay')));
  const handoffOverride = await prepareHandoff(home, 'greenhouse:102', { allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(handoffOverride.ready, true);

  // decideCvForJob returns searchRules failing on greenhouse:111
  const cvRes = decideCvForJob(home, {
    jobTags: TAGS,
    mustHaveTags: [],
    jobTagSource: 'job-description',
    candidates: [{ profileId: 'fullstack', cvId: 'cv-fullstack', cvTitle: 'Fullstack CV', tags: TAGS }],
  }, { jobId: 'greenhouse:111', now: NOW });
  assert.equal(cvRes.searchRules.ok, false);
  assert.match(cvRes.searchRules.reason, /hybrid-fulltime-pay/);

  // planInboxPush skips clear v2 rule failure (102, 111) and keeps passing (101)
  const inboxPlan = planInboxPush(home, {
    account: LIVE_ACCOUNT,
    jobIds: ['greenhouse:101', 'greenhouse:102', 'greenhouse:111'],
    now: NOW,
  });
  assert.deepEqual(inboxPlan.calls.map((c) => c.jobId), ['greenhouse:101']);
  assert.equal(inboxPlan.skippedJobs.filter((s) => s.reason === 'outside-search-rules').length, 2);
});

test('6. F34 dual freelance+fixed-term extraction and F35 full-time match-contract short-circuiting', (t) => {
  // F34 extraction: title and description variants
  for (const [label, input] of [
    ['title', { job: { title: 'Freelancer (8-Month Contract)' }, description: 'Build backend services.' }],
    ['description', { job: { title: 'Backend Engineer' }, description: 'Engagement: Freelancer (8-Month Contract).' }],
  ]) {
    const emp = extractJobEmploymentType(input);
    assert.equal(emp.status, 'known', `${label} status`);
    assert.equal(emp.primary, 'freelance', `${label} primary`);
    assert.ok(emp.types.includes('freelance'), `${label} includes freelance`);
    assert.ok(emp.types.includes('fixed-term-contract'), `${label} includes fixed-term-contract`);
    const len = extractContractLength(input);
    assert.equal(len.status, 'known', `${label} contract status`);
    assert.equal(len.minMonths, 8, `${label} minMonths`);
    assert.equal(len.maxMonths, 8, `${label} maxMonths`);
  }

  // Permanent/indefinite phrasing sets full-time without misreading as fixed-term-contract
  for (const desc of [
    'Permanent full-time role.',
    'Full-time, permanent opportunity.',
    'Employment type: Permanent contract',
    'Employment type: Indefinite contract',
    'Hop dong khong xac dinh thoi han.',
  ]) {
    const emp = extractJobEmploymentType({ job: { title: 'Backend Engineer' }, description: desc });
    assert.deepEqual(emp, { status: 'known', types: ['full-time'], primary: 'full-time' }, desc);
  }

  // F34 rule evaluation
  const f34Priorities = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### freelance-remote',
    '- match-employment: freelance',
    '- require-work: remote',
    '- min-pay: >= 35M VND/month',
    '- range-end: top',
    '- no-pay: pick',
    '### short-contract-remote',
    '- match-contract: <= 6 months',
    '- require-work: remote',
  ].join('\n'));

  const remote8mPass = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Freelancer (8-Month Contract)', salary: '20-35M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(remote8mPass.status, 'pass');
  assert.deepEqual(
    remote8mPass.ruleResults.find((r) => r.ruleId === 'freelance-remote'),
    { ruleId: 'freelance-remote', matched: true, status: 'pass', failures: [], unknowns: [] },
  );

  const remote8mLowPay = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Freelancer (8-Month Contract)', salary: '20-30M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(remote8mLowPay.status, 'fail');
  assert.match(remote8mLowPay.reason, /freelance-remote/);

  const hybrid8m = evaluatePayAndContractRules({
    job: { workType: 'hybrid', title: 'Freelancer (8-Month Contract)', salary: '60M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybrid8m.status, 'fail');
  assert.match(hybrid8m.reason, /freelance-remote/);

  const remote6m = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Freelancer (6-Month Contract)', salary: '40M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(remote6m.status, 'pass');
  assert.equal(remote6m.ruleResults.find((r) => r.ruleId === 'freelance-remote').matched, true);
  assert.equal(remote6m.ruleResults.find((r) => r.ruleId === 'freelance-remote').status, 'pass');
  assert.equal(remote6m.ruleResults.find((r) => r.ruleId === 'short-contract-remote').matched, true);
  assert.equal(remote6m.ruleResults.find((r) => r.ruleId === 'short-contract-remote').status, 'pass');

  const hybrid6m = evaluatePayAndContractRules({
    job: { workType: 'hybrid', title: 'Freelancer (6-Month Contract)', salary: '40M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybrid6m.status, 'fail');
  assert.equal(hybrid6m.ruleResults.find((r) => r.ruleId === 'freelance-remote').status, 'fail');
  assert.equal(hybrid6m.ruleResults.find((r) => r.ruleId === 'short-contract-remote').status, 'fail');

  assert.equal(
    evaluatePayAndContractRules({
      job: { workType: 'remote', title: 'Freelance Developer', salary: '40M VND/month' },
      description: 'TypeScript engineer.',
      priorities: f34Priorities,
      parseSalary: parseSalaryText,
    }).status,
    'pass',
  );
  const freelanceNoContractLow = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Freelance Developer', salary: '30M VND/month' },
    description: 'TypeScript engineer.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(freelanceNoContractLow.status, 'fail');
  assert.match(freelanceNoContractLow.reason, /freelance-remote/);

  const sixMonthRemote = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Backend Developer' },
    description: '6-month contract.',
    priorities: f34Priorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(sixMonthRemote.status, 'pass');
  assert.equal(sixMonthRemote.ruleResults.find((r) => r.ruleId === 'short-contract-remote').matched, true);

  // F35 full captain rule set evaluation and autopilot integration
  const captainPrioritiesText = [
    '# Job priorities v2',
    '## rules',
    '### freelance-remote',
    '- match-employment: freelance',
    '- require-work: remote',
    '- min-pay: >= 35M VND/month',
    '- range-end: top',
    '- no-pay: pick',
    '### short-contract-remote',
    '- match-contract: <= 6 months',
    '- require-work: remote',
    '### hybrid-full-time',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- range-end: top',
    '- no-pay: hold',
  ].join('\n');
  const captainPriorities = parsePriorities(captainPrioritiesText);

  const hybridFullTime = evaluatePayAndContractRules({
    job: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', title: 'Senior Fullstack Engineer', salary: '60M VND/month' },
    description: 'Full-time role.',
    priorities: captainPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybridFullTime.status, 'pass');
  assert.equal(hybridFullTime.ruleResults.find((r) => r.ruleId === 'short-contract-remote').matched, false);

  for (const desc of ['Permanent full-time.', 'Employment type: Permanent contract']) {
    const res = evaluatePayAndContractRules({
      job: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', title: 'Senior Fullstack Engineer', salary: '60M VND/month' },
      description: desc,
      priorities: captainPriorities,
      parseSalary: parseSalaryText,
    });
    assert.equal(res.status, 'pass', desc);
    assert.equal(res.ruleResults.find((r) => r.ruleId === 'short-contract-remote').matched, false, desc);
  }

  const hybridUnstated = evaluatePayAndContractRules({
    job: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', title: 'Senior Fullstack Engineer', salary: '60M VND/month' },
    description: 'Build web applications.',
    priorities: captainPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybridUnstated.status, 'unknown');
  assert.match(hybridUnstated.reason, /short-contract-remote/);

  const hybridAmbiguousContract = evaluatePayAndContractRules({
    job: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', title: 'Senior Fullstack Engineer', salary: '60M VND/month' },
    description: 'Full-time role.\nContract length: 6 months\nDuration: 12 months',
    priorities: captainPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybridAmbiguousContract.status, 'unknown');
  assert.match(hybridAmbiguousContract.reason, /short-contract-remote/);

  const hybridFixedTerm6m = evaluatePayAndContractRules({
    job: { workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', title: 'Senior Fullstack Engineer', salary: '60M VND/month' },
    description: 'Full-time, 6-month fixed-term contract.',
    priorities: captainPriorities,
    parseSalary: parseSalaryText,
  });
  assert.equal(hybridFixedTerm6m.status, 'fail');
  assert.equal(hybridFixedTerm6m.ruleResults.find((r) => r.ruleId === 'short-contract-remote').status, 'fail');
  assert.equal(hybridFixedTerm6m.ruleResults.find((r) => r.ruleId === 'hybrid-full-time').status, 'fail');

  const home = setupWorld(t, { prioritiesText: captainPrioritiesText, dailyCap: 10 });
  const baseDesc = 'Build and ship production web applications with TypeScript, Node, React, and PostgreSQL.';
  seedJob(home, {
    id: 'greenhouse:6101',
    workType: 'hybrid',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
    salary: '60M VND/month',
  }, { description: `${baseDesc} Full-time role.` });
  seedJob(home, {
    id: 'greenhouse:6102',
    workType: 'hybrid',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
    salary: '60M VND/month',
  }, { description: baseDesc });

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  const shortlist = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(preview.wouldAttempt.map((j) => j.jobId), ['greenhouse:6101']);
  assert.deepEqual(shortlist.selected.map((j) => j.jobId), ['greenhouse:6101']);
  assert.deepEqual(preview.heldForReview.map((j) => j.jobId), ['greenhouse:6102']);
  assert.deepEqual(shortlist.needsReview.map((j) => j.jobId), ['greenhouse:6102']);
});

test('7. F40 ITviec street/ward/district/city addresses resolve to one city while multi-city and cityless neighbours stay strict', () => {
  const hcmcAddresses = [
    '9th Floor, Viettel Tower, 285 Cach Mang Thang 8, Hoa Hung, Ho Chi Minh',
    '1/12 Hoàng Việt, Tan Son Nhat, Ho Chi Minh',
    'Viettel Tower (Tower B), 285 Cach Mang Thang 8, District 10, Ho Chi Minh',
    'eTown 2 - 364 Cong Hoa, Tan Binh, Ho Chi Minh',
    '12/3A/5 Nguyen Van Linh, Thu Duc, Ho Chi Minh City, Vietnam',
    '285 Cach Mang Thang 8, Ward 12, District 10, TP.HCM',
  ];
  for (const loc of hcmcAddresses) {
    const extracted = extractJobCities({ location: loc });
    assert.deepEqual(extracted.cities.map((c) => c.label), ['Ho Chi Minh City'], loc);
    const check = evaluateWorkTypeCities({ location: loc, workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] });
    assert.equal(check.status, 'pass', loc);
  }

  const hanoiAddresses = [
    'Tầng 2, Tòa B&T, số 3 ngõ 120 Trường Chinh, Dong Da, Ha Noi',
    'Tầng 14 & 15, Tòa Nhà Century Tower, 458 phố Minh Khai, Times City, Vinh Tuy, Ha Noi',
  ];
  for (const loc of hanoiAddresses) {
    const extracted = extractJobCities({ location: loc });
    assert.deepEqual(extracted.cities.map((c) => c.label), ['Hanoi'], loc);
    assert.equal(evaluateWorkTypeCities({ location: loc, workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] }).status, 'fail', loc);
    assert.equal(evaluateWorkTypeCities({ location: loc, workType: 'hybrid', allowedCities: ['Hanoi'] }).status, 'pass', loc);
  }

  for (const multiLoc of ['Ho Chi Minh, Ha Noi', 'Ho Chi Minh City / Da Nang', 'Nha Trang, Ho Chi Minh', 'Viettel Tower, Ho Chi Minh, Ha Noi']) {
    const extracted = extractJobCities({ location: multiLoc });
    assert.equal(extracted.cities.length, 2, `${multiLoc}: got ${JSON.stringify(extracted.cities)}`);
    const check = evaluateWorkTypeCities({ location: multiLoc, workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] });
    assert.equal(check.status, 'unknown', multiLoc);
  }

  assert.notEqual(
    evaluateWorkTypeCities({ location: '285 Cach Mang Thang 8, Hoa Hung, District 10', workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] }).status,
    'pass',
  );
  assert.notEqual(
    evaluateWorkTypeCities({ location: 'Thu Duc', workType: 'hybrid', allowedCities: ['Ho Chi Minh City'] }).status,
    'pass',
  );
});

test('8. Hourly work arrangements, full-time freelance, near misses, Vietnamese wording, and contradicting-evidence holds', (t) => {
  const freelancePayRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### remote-freelance-pay',
    '- match-work: remote',
    '- match-employment: freelance',
    '- min-pay: >= 35M VND/month',
    '- range-end: top',
    '- no-pay: hold',
    '### hybrid-full-time',
    '- match-work: hybrid',
    '- require-employment: full-time',
    '- min-pay: > 50M VND/month',
    '- range-end: top',
    '- no-pay: hold',
  ].join('\n'));
  const freelanceNoPayPickRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### remote-freelance-pay',
    '- match-work: remote',
    '- match-employment: freelance',
    '- min-pay: >= 35M VND/month',
    '- range-end: top',
    '- no-pay: pick',
  ].join('\n'));

  // 1. Crewlia exact wording (multiline, single-line collapsed, inline metadata, and structured employmentType)
  const crewliaCases = [
    ['multiline', { job: { title: 'Senior Fullstack Engineer' }, description: 'Type: Full Time\nAn hourly work arrangement with weekly hours agreed in advance' }],
    ['single-line', { job: { title: 'Senior Fullstack Engineer' }, description: 'Type: Full Time An hourly work arrangement with weekly hours agreed in advance' }],
    ['inline', { job: { title: 'Senior Fullstack Engineer' }, description: 'Location: Remote Type: Full Time An hourly work arrangement with weekly hours agreed in advance' }],
    ['structured', { job: { title: 'Senior Fullstack Engineer', employmentType: 'Full Time' }, description: 'An hourly work arrangement with weekly hours agreed in advance.' }],
  ];
  for (const [label, input] of crewliaCases) {
    const emp = extractJobEmploymentType(input);
    assert.deepEqual(emp, { status: 'known', types: ['freelance', 'fixed-term-contract'], primary: 'freelance' }, label);

    const noPayHold = evaluatePayAndContractRules({
      job: { ...input.job, workType: 'remote' },
      description: input.description,
      priorities: freelancePayRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(noPayHold.status, 'unknown', `${label} no-pay hold`);
    assert.match(noPayHold.reason, /remote-freelance-pay/);

    const noPayPick = evaluatePayAndContractRules({
      job: { ...input.job, workType: 'remote' },
      description: input.description,
      priorities: freelanceNoPayPickRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(noPayPick.status, 'pass', `${label} no-pay pick`);

    const lowPay = evaluatePayAndContractRules({
      job: { ...input.job, workType: 'remote', salary: '20-30M VND/month' },
      description: input.description,
      priorities: freelancePayRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(lowPay.status, 'fail', `${label} low pay`);

    const passPay = evaluatePayAndContractRules({
      job: { ...input.job, workType: 'remote', salary: '20-35M VND/month' },
      description: input.description,
      priorities: freelancePayRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(passPay.status, 'pass', `${label} pass pay`);

    const hybridFail = evaluatePayAndContractRules({
      job: { ...input.job, workType: 'hybrid', location: 'Ho Chi Minh City, Vietnam', salary: '60M VND/month' },
      description: input.description,
      priorities: freelancePayRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(hybridFail.status, 'fail', `${label} hybrid-full-time fail`);
    assert.match(hybridFail.reason, /hybrid-full-time/);
  }

  // 2. Additional hourly / per-hour arrangement phrasings (English & Vietnamese)
  for (const desc of [
    'This is a per-hour work arrangement.',
    'You will work on an hourly basis.',
    'Engagement is an hourly contract.',
    'Work arrangement: Hourly',
    'Contractors are billed hourly.',
    'Làm việc theo giờ.',
    'Hợp đồng theo giờ.',
    'Loại hình công việc: Toàn thời gian\nLàm việc theo giờ',
  ]) {
    const emp = extractJobEmploymentType({ job: { title: 'Backend Engineer' }, description: desc });
    assert.deepEqual(emp, { status: 'known', types: ['freelance', 'fixed-term-contract'], primary: 'freelance' }, desc);
  }

  // 3. Near misses that must NOT be read as freelance
  const permHourlyRate = extractJobEmploymentType({
    job: { title: 'Backend Engineer' },
    description: 'Permanent full-time role. Hourly rate: $50/hr with health insurance and 401(k).',
  });
  assert.deepEqual(permHourlyRate, { status: 'known', types: ['full-time'], primary: 'full-time' });
  const permSkipped = evaluatePayAndContractRules({
    job: { workType: 'remote', title: 'Backend Engineer' },
    description: 'Permanent full-time role. Hourly rate: $50/hr with health insurance and 401(k).',
    priorities: freelancePayRules,
    parseSalary: parseSalaryText,
  });
  assert.equal(permSkipped.status, 'pass');
  assert.equal(permSkipped.ruleResults.find((r) => r.ruleId === 'remote-freelance-pay').status, 'skipped');

  assert.deepEqual(
    extractJobEmploymentType({
      job: { title: 'Backend Engineer' },
      description: 'Full-time role. Benefits include health insurance and PTO. Hourly rate: $45/hr.',
    }),
    { status: 'known', types: ['full-time'], primary: 'full-time' },
  );
  assert.deepEqual(
    extractJobEmploymentType({
      job: { title: 'Backend Engineer' },
      description: 'Salary: $90,000/year ($45/hour) with full benefits.',
    }),
    { status: 'unknown', types: [], primary: null },
  );
  assert.deepEqual(
    extractJobEmploymentType({
      job: { title: 'Backend Engineer' },
      description: 'Type: Full Time. Benefits include flexible 40 weekly hours, medical insurance, and paid leave.',
    }),
    { status: 'known', types: ['full-time'], primary: 'full-time' },
  );
  assert.deepEqual(
    extractJobEmploymentType({
      job: { title: 'Backend Engineer' },
      description: 'Permanent full-time position, salaried, not an hourly arrangement.',
    }),
    { status: 'known', types: ['full-time'], primary: 'full-time' },
  );
  assert.deepEqual(
    extractJobEmploymentType({
      job: { title: 'Backend Engineer' },
      description: 'Return type: contract. Build APIs.',
    }),
    { status: 'unknown', types: [], primary: null },
  );

  // 4. "full-time freelance" variants
  for (const desc of [
    'Full-time freelance',
    'Full-time freelance role.',
    'Employment type: Full-time freelance',
    'Type: Full Time\nFreelance developer',
  ]) {
    const emp = extractJobEmploymentType({ job: { title: 'Developer' }, description: desc });
    assert.deepEqual(emp, { status: 'known', types: ['freelance'], primary: 'freelance' }, desc);
    const evalRes = evaluatePayAndContractRules({
      job: { workType: 'remote', title: 'Developer', salary: '40M VND/month' },
      description: desc,
      priorities: freelancePayRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(evalRes.status, 'pass', desc);
    assert.equal(evalRes.ruleResults.find((r) => r.ruleId === 'remote-freelance-pay').status, 'pass', desc);
  }

  // 5. Vietnamese wording already supported + mixed hourly pay near miss
  for (const [desc, expected] of [
    ['Loại hình công việc: Toàn thời gian', { status: 'known', types: ['full-time'], primary: 'full-time' }],
    ['Nhân viên chính thức.', { status: 'known', types: ['full-time'], primary: 'full-time' }],
    ['Hợp đồng không xác định thời hạn.', { status: 'known', types: ['full-time'], primary: 'full-time' }],
    ['Cộng tác viên.', { status: 'known', types: ['freelance'], primary: 'freelance' }],
    ['Làm việc freelance.', { status: 'known', types: ['freelance'], primary: 'freelance' }],
    ['Hợp đồng có thời hạn.', { status: 'known', types: ['fixed-term-contract'], primary: 'fixed-term-contract' }],
    ['Bán thời gian.', { status: 'known', types: ['part-time'], primary: 'part-time' }],
    ['Toàn thời gian.\nLàm việc freelance.', { status: 'known', types: ['freelance'], primary: 'freelance' }],
    ['Nhân viên chính thức. Lương theo giờ: 300,000 VND/giờ.', { status: 'known', types: ['full-time'], primary: 'full-time' }],
  ]) {
    assert.deepEqual(extractJobEmploymentType({ job: { title: 'Developer' }, description: desc }), expected, desc);
  }

  // 6. Contradicting evidence that cannot be settled
  const bothMatchRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### remote-either',
    '- match-work: remote',
    '- match-employment: full-time, freelance',
    '- min-pay: >= 35M VND/month',
    '- no-pay: pick',
  ].join('\n'));
  const noEmpMatcherRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### pay-floor',
    '- min-pay: >= 35M VND/month',
  ].join('\n'));
  const requireBothRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### remote-require-either',
    '- match-work: remote',
    '- require-employment: full-time, freelance',
    '- min-pay: >= 35M VND/month',
    '- no-pay: pick',
  ].join('\n'));

  const contradictions = [
    {
      desc: 'Permanent full-time position.\nAn hourly work arrangement with weekly hours agreed in advance.',
      a: /Permanent full-time position/,
      b: /An hourly work arrangement with weekly hours agreed in advance/,
    },
    {
      desc: 'Nhân viên chính thức.\nLàm việc theo giờ.',
      a: /Nhân viên chính thức/,
      b: /Làm việc theo giờ/,
    },
    {
      desc: 'Permanent employee.\nFreelance role.',
      a: /Permanent employee/,
      b: /Freelance role/,
    },
    {
      desc: 'Open to Full-time or Freelance candidates.',
      a: /Open to Full-time or Freelance candidates/,
      b: /Open to Full-time or Freelance candidates/,
    },
  ];

  for (const item of contradictions) {
    const emp = extractJobEmploymentType({ job: { title: 'Developer' }, description: item.desc });
    assert.equal(emp.status, 'ambiguous', item.desc);
    assert.ok(Array.isArray(emp.statements) && emp.statements.length >= 1, item.desc);
    assert.equal(typeof emp.uncertainty, 'string', item.desc);
    assert.equal(emp.uncertainty.includes('\n'), false, item.desc);
    assert.match(emp.uncertainty, item.a, item.desc);
    assert.match(emp.uncertainty, item.b, item.desc);

    for (const [ruleName, rules, salary] of [
      ['no-pay hold', freelancePayRules, undefined],
      ['no-pay pick', freelanceNoPayPickRules, undefined],
      ['passing pay', freelancePayRules, '40M VND/month'],
      ['match-employment allMatch', bothMatchRules, '40M VND/month'],
      ['require-employment allMatch', requireBothRules, '40M VND/month'],
      ['no employment matcher', noEmpMatcherRules, '40M VND/month'],
    ]) {
      const res = evaluatePayAndContractRules({
        job: { workType: 'remote', title: 'Developer', ...(salary ? { salary } : {}) },
        description: item.desc,
        priorities: rules,
        parseSalary: parseSalaryText,
      });
      assert.equal(res.status, 'unknown', `${ruleName} -> ${item.desc}`);
      assert.equal(res.reason.includes('\n'), false, `${ruleName} single-line`);
      assert.match(res.reason, item.a, `${ruleName} names A`);
      assert.match(res.reason, item.b, `${ruleName} names B`);
    }
  }

  // 7. Job with no employment evidence at all keeps today's behaviour
  const noEvidenceInput = {
    job: { workType: 'remote', title: 'Senior Fullstack Engineer' },
    description: 'Build TypeScript, Node, React, and PostgreSQL web applications.',
  };
  assert.deepEqual(extractJobEmploymentType(noEvidenceInput), { status: 'unknown', types: [], primary: null });
  const noEvidenceEval = evaluatePayAndContractRules({
    ...noEvidenceInput,
    priorities: freelancePayRules,
    parseSalary: parseSalaryText,
  });
  assert.equal(noEvidenceEval.status, 'pass');
  assert.equal(noEvidenceEval.ruleResults.find((r) => r.ruleId === 'remote-freelance-pay').status, 'skipped');

  // End-to-end autopilot integration: Crewlia no-pay and contradicting evidence are both held in needsReview / heldForReview
  const home = setupWorld(t, {
    prioritiesText: [
      '# Job priorities v2',
      '## rules',
      '### remote-freelance-pay',
      '- match-work: remote',
      '- match-employment: freelance',
      '- min-pay: >= 35M VND/month',
      '- range-end: top',
      '- no-pay: hold',
    ].join('\n'),
    dailyCap: 10,
  });
  const baseStack = 'Build TypeScript, Node, React, and PostgreSQL web applications.';
  seedJob(home, {
    id: 'greenhouse:8101',
    workType: 'remote',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
  }, {
    description: `${baseStack}\nType: Full Time\nAn hourly work arrangement with weekly hours agreed in advance`,
  });
  seedJob(home, {
    id: 'greenhouse:8102',
    workType: 'remote',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
    salary: '40M VND/month',
  }, {
    description: `${baseStack}\nPermanent full-time position.\nAn hourly work arrangement with weekly hours agreed in advance.`,
  });

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  const shortlist = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(preview.wouldAttempt, []);
  assert.deepEqual(shortlist.selected, []);
  assert.deepEqual(preview.heldForReview.map((j) => j.jobId).sort(), ['greenhouse:8101', 'greenhouse:8102']);
  assert.deepEqual(shortlist.needsReview.map((j) => j.jobId).sort(), ['greenhouse:8101', 'greenhouse:8102']);

  const heldCrewlia = preview.heldForReview.find((j) => j.jobId === 'greenhouse:8101');
  assert.ok(heldCrewlia.reasons.some((r) => r.includes('remote-freelance-pay') && !r.includes('\n')));
  const heldContraPreview = preview.heldForReview.find((j) => j.jobId === 'greenhouse:8102');
  const heldContraShortlist = shortlist.needsReview.find((j) => j.jobId === 'greenhouse:8102');
  for (const list of [heldContraPreview.reasons, heldContraShortlist.reviewReasons]) {
    assert.ok(list.some((r) => r.includes('Permanent full-time position') && r.includes('An hourly work arrangement with weekly hours agreed in advance') && !r.includes('\n')));
  }
});

test('9. Card-vs-text hidden hybrid/onsite holds, Velan Consulting posting, near misses, and user confirmation override', async (t) => {
  // 1. Exact Velan Consulting posting
  const velanJob = {
    id: 'linkedin:velan-1',
    title: 'Senior Fullstack Engineer',
    company: 'Velan Consulting',
    location: 'Canberra, Australia',
    workType: 'remote',
    postedAt: '2026-12-09',
  };
  const velanDesc = 'ACT | Hybrid with 2 days WFH\nLong-term Contract\nAustralian citizens with Baseline MUST';
  assert.equal(extractContractLength({ job: velanJob, description: velanDesc }).status, 'unknown');

  const velanRules = parsePriorities([
    '# Job priorities v2',
    '## rules',
    '### remote-contract',
    '- match-work: remote',
    '- min-contract: >= 6 months',
  ].join('\n'));

  for (const profile of [
    { search: { workTypes: ['remote'], workRightCountries: ['VN'], postedWithin: 'week' } },
    { search: { workTypes: ['remote', 'hybrid'], workRightCountries: ['US'], postedWithin: 'week' } },
  ]) {
    const limits = evaluateFirmLimits({
      job: velanJob,
      profile,
      description: velanDesc,
      priorities: velanRules,
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(limits.checks.workRights.status, 'fail');
    assert.deepEqual(limits.checks.workRights.observed.countries, ['AU']);
    assert.equal(limits.checks.workType.status, 'unknown');
    assert.equal(limits.checks.workType.observed, 'remote');
    assert.match(limits.checks.workType.reason, /remote/i);
    assert.match(limits.checks.workType.reason, /hybrid/i);
    assert.match(limits.checks.workType.reason, /ACT \| Hybrid with 2 days WFH/);
    assert.equal(limits.checks.jobRules.status, 'unknown');
    assert.match(limits.checks.jobRules.reason, /remote/i);
    assert.match(limits.checks.jobRules.reason, /hybrid/i);
    assert.equal(limits.hasFailure, true);
  }

  // 2. Contradicted remote card variants (without citizenship line)
  const rulesText = [
    '# Job priorities v2',
    '## rules',
    '### match-remote-pay',
    '- match-work: remote',
    '- min-pay: >= 35M VND/month',
    '### require-remote',
    '- match-employment: full-time',
    '- require-work: remote',
  ].join('\n');
  const parsedRules = parsePriorities(rulesText);

  const contradictedVariants = [
    ['Senior Fullstack Engineer', 'ACT | Hybrid with 2 days WFH', 'hybrid', /ACT \| Hybrid with 2 days WFH/],
    ['Senior Fullstack Engineer', 'Work arrangement: Hybrid', 'hybrid', /Work arrangement: Hybrid/],
    ['Senior Fullstack Engineer', 'This is a hybrid role based in Canberra.', 'hybrid', /hybrid role/i],
    ['Senior Fullstack Engineer', 'Expected in the office 3 days a week.', 'hybrid', /3 days a week/i],
    ['Senior Fullstack Engineer', 'This role is 100% onsite.', 'on-site', /100% onsite/i],
    ['Senior Fullstack Engineer', 'Work type: On-site', 'on-site', /Work type: On-site/],
    ['Senior Fullstack Engineer', 'Must work on-site from our office.', 'on-site', /Must work on-site/i],
    ['Senior Flutter Engineer (Hybrid)', 'Build TypeScript and Flutter apps.', 'hybrid', /Senior Flutter Engineer \(Hybrid\)/],
    ['Senior Fullstack Engineer', 'Làm việc hybrid', 'hybrid', /hybrid/i],
    ['Senior Fullstack Engineer', 'Làm việc trực tiếp tại văn phòng', 'on-site', /truc tiep tai van phong|trực tiếp tại văn phòng/i],
  ];

  const remoteProfile = {
    search: {
      workTypes: ['remote', 'hybrid'],
      workRightCountries: ['VN'],
    },
  };

  for (const [title, desc, expectedKind, expectedExcerptRe] of contradictedVariants) {
    const job = { id: 'greenhouse:test', title, location: 'Ho Chi Minh City, Vietnam', workType: 'remote', salary: '40M VND/month' };
    const wtCheck = evaluateWorkTypeLimit(job, remoteProfile, undefined, { description: `${desc}\nFull-time role.` });
    assert.equal(wtCheck.status, 'unknown', `${title} | ${desc}`);
    assert.equal(wtCheck.observed, 'remote', `${title} | ${desc}`);
    assert.equal(wtCheck.reason.includes('\n'), false, `${title} | ${desc}`);
    assert.match(wtCheck.reason, /\bremote\b/i, `${title} | ${desc}`);
    assert.match(wtCheck.reason, new RegExp(expectedKind, 'i'), `${title} | ${desc}`);
    assert.match(wtCheck.reason, expectedExcerptRe, `${title} | ${desc}`);

    const jrCheck = evaluatePayAndContractRules({
      job,
      description: `${desc}\nFull-time permanent role.`,
      priorities: parsedRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(jrCheck.status, 'unknown', `${title} | ${desc}`);
    assert.equal(jrCheck.reason.includes('\n'), false, `${title} | ${desc}`);
    assert.equal(jrCheck.ruleResults.find((r) => r.ruleId === 'match-remote-pay').status, 'unknown');
    assert.equal(jrCheck.ruleResults.find((r) => r.ruleId === 'require-remote').status, 'unknown');
    assert.match(jrCheck.reason, /\bremote\b/i);
    assert.match(jrCheck.reason, new RegExp(expectedKind, 'i'));
  }

  // End-to-end across shortlistAutopilot, previewAutopilot, reportAutopilot, prepareApply, selectJobs, prepareHandoff, and setJobWorkType override
  const home = setupWorld(t, { prioritiesText: rulesText, dailyCap: 10 });
  seedJob(home, {
    id: 'greenhouse:9201',
    workType: 'remote',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
    salary: '40M VND/month',
  }, {
    description: 'Build TypeScript, Node, React, and PostgreSQL web applications. Full-time role.\nACT | Hybrid with 2 days WFH',
  });
  seedJob(home, {
    id: 'greenhouse:9202',
    workType: 'remote',
    location: 'Ho Chi Minh City, Vietnam',
    title: 'Senior Fullstack Engineer',
    salary: '40M VND/month',
  }, {
    description: 'Build TypeScript, Node, React, and PostgreSQL web applications. Full-time role.\nBuild hybrid mobile apps with Flutter and Dart.',
  });

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(preview.wouldAttempt.map((j) => j.jobId), ['greenhouse:9202']);
  assert.deepEqual(preview.heldForReview.map((j) => j.jobId), ['greenhouse:9201']);

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:9202']);
  assert.deepEqual(shortlist.needsReview.map((r) => r.jobId), ['greenhouse:9201']);

  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(report.needsYou.review.map((r) => r.jobId), ['greenhouse:9201']);

  assert.throws(
    () => selectJobs(home, ['greenhouse:9201'], 'fullstack', { unattended: true, now: NOW }),
    UserError,
  );
  selectJobs(home, ['greenhouse:9201'], 'fullstack', { unattended: false, now: NOW });

  const heldPlan = prepareApply(home, 'greenhouse:9201', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(heldPlan.ready, false);
  assert.ok(heldPlan.gates.some((g) => !g.ok && g.gate === 'unattended'));

  const handoffWarn = await prepareHandoff(home, 'greenhouse:9201', { now: NOW, timeZone: TZ });
  assert.equal(handoffWarn.ready, true);
  assert.ok(handoffWarn.warnings.some((w) => /remote/i.test(w) && /hybrid/i.test(w)));

  // User confirmation clears the hold
  setJobWorkType(home, 'greenhouse:9201', 'remote', { confirmed: true, now: NOW });
  const confirmedPlan = prepareApply(home, 'greenhouse:9201', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(confirmedPlan.ready, true);
  assert.equal(confirmedPlan.firmLimits.checks.workType.status, 'pass');
  assert.equal(confirmedPlan.firmLimits.checks.jobRules.status, 'pass');

  // 3. Explicit near misses that MUST keep passing as remote
  const nearMisses = [
    ['Senior Fullstack Engineer', 'Remote or hybrid'],
    ['Senior Fullstack Engineer', 'Work model: Remote / Hybrid'],
    ['Senior Fullstack Engineer', 'Hybrid or remote (your choice)'],
    ['Senior Fullstack Engineer', 'Optional office days'],
    ['Senior Fullstack Engineer', 'This role is remote, or hybrid if you live near our Sydney office.'],
    ['Senior Fullstack Engineer', 'Our Sydney office is hybrid, while this role is fully remote.'],
    ['Senior Fullstack Engineer', 'Our Melbourne office operates on a hybrid schedule.'],
    ['Senior Fullstack Engineer', 'Other roles in our London office are hybrid.'],
    ['Senior Fullstack Engineer', 'Sales and marketing roles are hybrid.'],
    ['Senior Fullstack Engineer', 'Hybrid for US-based employees; remote elsewhere.'],
    ['Senior Fullstack Engineer', 'Build hybrid mobile apps with Flutter and Dart.'],
    ['Senior Fullstack Engineer', 'Experience developing hybrid apps (Flutter, React Native, Ionic).'],
    ['Senior Fullstack Engineer', 'Strong background in native and hybrid mobile development.'],
    ['Flutter / Hybrid Mobile Engineer', 'Build mobile applications.'],
    ['Senior Hybrid App Developer', 'Build mobile applications.'],
    ['Senior Fullstack Engineer', 'Hybrid (Flutter / Native)'],
    ['Senior Fullstack Engineer', 'Experience with hybrid frameworks such as Flutter or React Native.'],
    ['Senior Fullstack Engineer', 'Architect and deploy hybrid cloud solutions on AWS.'],
    ['Senior Fullstack Engineer', 'Hybrid multi-cloud infrastructure.'],
    ['Senior Fullstack Engineer', 'Build hybrid search (BM25 + vector) and hybrid RAG pipelines.'],
    ['Senior Fullstack Engineer', 'Hybrid AI inference model.'],
    ['Senior Fullstack Engineer', 'Collaborate with a distributed hybrid team.'],
    ['Senior Fullstack Engineer', 'We offer on-site parking, an on-site gym, and free lunch.'],
    ['Senior Fullstack Engineer', 'Optimize on-site SEO and on-site search conversion.'],
    ['Senior Fullstack Engineer', 'Not an onsite role; zero office days required.'],
  ];

  for (const [title, desc] of nearMisses) {
    const job = { title, location: 'Ho Chi Minh City, Vietnam', workType: 'remote', salary: '40M VND/month' };
    assert.equal(detectWorkTypeTextConflict({ job, description: desc }), null, `${title} | ${desc}`);
    const wtCheck = evaluateWorkTypeLimit(job, remoteProfile, undefined, { description: desc });
    assert.equal(wtCheck.status, 'pass', `${title} | ${desc}`);
    const jrCheck = evaluatePayAndContractRules({
      job,
      description: `${desc}\nFull-time permanent role.`,
      priorities: parsedRules,
      parseSalary: parseSalaryText,
    });
    assert.equal(jrCheck.status, 'pass', `${title} | ${desc}`);
  }

  // 4. Hybrid card with "Hybrid (3 days onsite, 2 days WFH)" passes normally
  const hybridJob = { title: 'Senior Fullstack Engineer', location: 'Ho Chi Minh City, Vietnam', workType: 'hybrid', salary: '40M VND/month' };
  const hybridDesc = 'Hybrid (3 days onsite, 2 days WFH)';
  assert.deepEqual(extractTextWorkArrangements({ title: hybridJob.title, description: hybridDesc }).workTypes, ['hybrid']);
  assert.equal(detectWorkTypeTextConflict({ job: hybridJob, description: hybridDesc }), null);
  assert.equal(evaluateWorkTypeLimit(hybridJob, remoteProfile, undefined, { description: hybridDesc }).status, 'pass');
});
