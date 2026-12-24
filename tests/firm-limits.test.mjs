import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectJobs } from '../scripts/lib/applications.mjs';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { preflightAutopilot, reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import {
  cardEligibleForFallback,
  evaluateFirmLimits,
  evaluatePostedWithinLimit,
  evaluateSalaryLimit,
  evaluateSeniorityLimit,
  extractJobSeniority,
  parseSalaryText,
} from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import {
  evaluateCountryEligibility,
  locationCountries,
  locationMatchesProfile,
  parseLocation,
} from '../scripts/lib/location.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { addToBlocklist, enableApply, enableAutopilot, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const CLEAN_PDF = buildPdf(['Nguyen Van Duc Senior Backend Engineer Go PostgreSQL Kubernetes 6 years experience']);

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-firm-limits-'));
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

function setupWorld(t, { search = {}, autopilot = true } = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableApply(config, 'lever', true, NOW);
    config.autoSubmit = { dailyCap: 3, riskAcceptedAt: NOW };
    if (autopilot) enableAutopilot(config, true, NOW);
    setApplicant(config, {
      firstName: 'Duc',
      lastName: 'Nguyen',
      email: 'duc@example.com',
      phone: '+84 909 000 111',
      location: 'Ho Chi Minh City, Vietnam',
      cvId: 'cv-backend',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Senior Backend Go roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['backend', 'go', 'postgresql', 'kubernetes'],
      search: {
        keywords: ['Backend', 'Go'],
        locations: ['Ho Chi Minh City, Vietnam'],
        workTypes: ['remote', 'hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
        ...search,
      },
    }, NOW);
    writeFileSync(join(home, 'pdfs/backend.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  return home;
}

function addJob(home, overrides = {}, { description = 'Senior Backend Go PostgreSQL Kubernetes engineer.', overlapPercent = 100 } = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  const id = overrides.id ?? 'greenhouse:1001';
  const [source, sourceId] = id.split(':');
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id,
      source,
      sourceId,
      board: 'acme',
      url: source === 'greenhouse'
        ? `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`
        : `https://itviec.com/it-jobs/${sourceId}`,
      title: 'Senior Backend Engineer',
      company: `Company ${sourceId}`,
      location: 'Ho Chi Minh City, Vietnam',
      workType: 'remote',
      postedAt: '2026-12-08',
      status: 'new',
      firstSeenAt: '2026-12-08T00:00:00.000Z',
      lastSeenAt: '2026-12-09T00:00:00.000Z',
      alternates: [],
      profileIds: ['backend'],
      ...overrides,
    };
    doc.jobs[id] = job;
    if (description) writeJobDescription(home, job, description, { source: 'board-api', now: NOW });
    job.cvDecision = buildCvDecisionRecord(home, profilesDoc, job, {
      cvId: 'cv-backend',
      profileId: 'backend',
      overlapPercent,
      jobTags: ['backend', 'go', 'postgresql', 'kubernetes'],
      jobTagSource: 'job-description',
    }, NOW);
  });
  if (source === 'greenhouse') {
    const formUrl = `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`;
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl,
      readFrom: `https://boards-api.greenhouse.io/v1/boards/acme/jobs/${sourceId}?questions=true`,
      fetchedAt: NOW,
      ...parseGreenhouseForm(JSON.stringify({
        id: Number(sourceId) || 1001,
        title: overrides.title ?? 'Senior Backend Engineer',
        absolute_url: formUrl,
        location: { name: overrides.location ?? 'Ho Chi Minh City, Vietnam' },
        questions: [],
        compliance: [],
      })),
    });
  }
}

test('1. Shared location helper: VN cities, US/CA/AU disambiguation, multi-location, Remote, regions, and JD cues', () => {
  for (const place of ['Ho Chi Minh City', 'HCMC', 'TP.HCM', 'Sài Gòn', 'Hà Nội', 'Đà Nẵng', 'Hải Phòng', 'Bình Dương']) {
    assert.deepEqual(locationCountries(place), ['VN'], place);
  }
  assert.deepEqual(locationCountries('San Francisco, CA'), ['US']);
  assert.deepEqual(locationCountries('London, Ontario, Canada'), ['CA']);
  assert.deepEqual(locationCountries('Sydney, NSW'), ['AU']);
  assert.deepEqual(locationCountries('Ho Chi Minh City; Singapore'), ['SG', 'VN']);
  assert.deepEqual(locationCountries('Hanoi / Da Nang'), ['VN']);
  assert.deepEqual(locationCountries('US | UK'), ['GB', 'US']);

  const bareRemote = evaluateCountryEligibility({ location: 'Remote', allowedCountries: ['VN'] });
  assert.equal(bareRemote.status, 'unknown');
  assert.equal(bareRemote.isRemoteOnly, true);

  assert.equal(evaluateCountryEligibility({ location: 'Remote - US', allowedCountries: ['VN'] }).status, 'fail');
  assert.equal(evaluateCountryEligibility({ location: 'United States (Remote)', allowedCountries: ['VN'] }).status, 'fail');
  assert.equal(evaluateCountryEligibility({ location: 'Remote - Vietnam', allowedCountries: ['VN'] }).status, 'pass');
  assert.equal(evaluateCountryEligibility({ location: 'Vietnam (Remote)', allowedCountries: ['VN'] }).status, 'pass');
  assert.equal(evaluateCountryEligibility({ location: 'Remote - EMEA', allowedCountries: ['VN'] }).status, 'fail');
  assert.equal(evaluateCountryEligibility({ location: 'Remote - APAC', allowedCountries: ['VN'] }).status, 'unknown');

  const worldParsed = parseLocation('Remote - Worldwide');
  assert.equal(worldParsed.isWorldwide, true);
  assert.equal(evaluateCountryEligibility({ location: 'Remote - Worldwide', allowedCountries: ['VN'] }).status, 'pass');

  // Description cues override Remote / Worldwide
  assert.equal(
    evaluateCountryEligibility({ location: 'Remote', description: 'US residents only. Must be based in the United States.', allowedCountries: ['VN'] }).status,
    'fail',
  );
  assert.equal(
    evaluateCountryEligibility({ location: 'Worldwide', description: 'Must be based in the United States.', allowedCountries: ['VN'] }).status,
    'fail',
  );
  assert.equal(
    evaluateCountryEligibility({ location: 'Remote', description: 'Open to candidates in Vietnam.', allowedCountries: ['VN'] }).status,
    'pass',
  );
  assert.equal(
    evaluateCountryEligibility({ location: 'Remote', description: 'Làm việc tại Việt Nam.', allowedCountries: ['VN'] }).status,
    'pass',
  );
  for (const excludedText of [
    'Remote across APAC, except Vietnam.',
    'Not hiring in Vietnam at this time.',
    'We cannot hire in Vietnam right now.',
    'Open to candidates outside Vietnam.',
  ]) {
    assert.equal(
      evaluateCountryEligibility({ location: 'Remote - APAC', description: excludedText, allowedCountries: ['VN'] }).status,
      'fail',
      excludedText,
    );
  }

  // locationMatchesProfile helper
  const strictProfile = { search: { locations: [{ name: 'Vietnam' }], firmLimits: { country: true } } };
  const prefProfile = { search: { locations: [{ name: 'Vietnam' }] } };
  assert.equal(locationMatchesProfile('HCMC', strictProfile).matched, true);
  assert.equal(locationMatchesProfile('Remote - US', strictProfile).matched, false);
  assert.equal(locationMatchesProfile('Remote', strictProfile).matched, false);
  assert.equal(locationMatchesProfile('Remote', strictProfile).status, 'unknown');
  assert.equal(locationMatchesProfile('Remote', prefProfile).matched, true);
  assert.equal(locationMatchesProfile('Remote - US', prefProfile).matched, false);
});

test('2. Salary parser & evaluator: VND, USD, negotiable, false positives, non-USD, gross/net, period, and straddling', () => {
  assert.deepEqual(
    { ...parseSalaryText('25 - 40 triệu/tháng', { isSalaryField: true }), assumptions: [] },
    { status: 'parsed', min: 25_000_000, max: 40_000_000, currency: 'VND', period: 'month', basis: null, qualifier: 'range', assumptions: [], uncertainty: null },
  );
  assert.equal(parseSalaryText('25tr - 40tr/tháng', { isSalaryField: true }).min, 25_000_000);
  assert.equal(parseSalaryText('25,5 - 35,5 triệu/tháng', { isSalaryField: true }).min, 25_500_000);
  assert.equal(parseSalaryText('25,5 - 35,5 triệu/tháng', { isSalaryField: true }).max, 35_500_000);
  assert.equal(parseSalaryText('30.000.000 - 45.000.000 VNĐ/tháng', { isSalaryField: true }).min, 30_000_000);
  assert.equal(parseSalaryText('30.000.000 - 45.000.000 VNĐ/tháng', { isSalaryField: true }).max, 45_000_000);
  assert.equal(parseSalaryText('Lên đến 50 triệu/tháng', { isSalaryField: true }).qualifier, 'up-to');
  assert.equal(parseSalaryText('Lên đến 50 triệu/tháng', { isSalaryField: true }).max, 50_000_000);
  assert.equal(parseSalaryText('Từ 35 triệu/tháng', { isSalaryField: true }).qualifier, 'from');
  assert.equal(parseSalaryText('Từ 35 triệu/tháng', { isSalaryField: true }).min, 35_000_000);
  assert.equal(parseSalaryText('40M VND/month gross', { isSalaryField: true }).basis, 'gross');
  assert.equal(parseSalaryText('35 triệu net/tháng', { isSalaryField: true }).basis, 'net');

  const usdRange = parseSalaryText('$2,000 - $3,500/month', { isSalaryField: true });
  assert.equal(usdRange.min, 2000);
  assert.equal(usdRange.max, 3500);
  assert.equal(usdRange.currency, 'USD');
  assert.equal(usdRange.period, 'month');

  const usdAnnual = parseSalaryText('$120k - $150k/year', { isSalaryField: true });
  assert.equal(usdAnnual.min, 120_000);
  assert.equal(usdAnnual.max, 150_000);
  assert.equal(usdAnnual.period, 'year');

  assert.equal(parseSalaryText('Up to $4,000/month', { isSalaryField: true }).max, 4000);
  assert.equal(parseSalaryText('From $3,500/month', { isSalaryField: true }).min, 3500);
  assert.equal(parseSalaryText('3,000 USD/tháng', { isSalaryField: true }).min, 3000);
  assert.equal(parseSalaryText('$3,500 gross/month', { isSalaryField: true }).basis, 'gross');
  assert.equal(parseSalaryText('$3,000 net/month', { isSalaryField: true }).basis, 'net');

  for (const neg of ['Thoả thuận', 'Thỏa thuận', 'Lương thỏa thuận', 'Thương lượng', 'Negotiable', 'Competitive', "You'll love it"]) {
    assert.equal(parseSalaryText(neg, { isSalaryField: true }).status, 'negotiable', neg);
  }

  // Non-salary false positives and .NET guard
  assert.equal(parseSalaryText('We raised $50M Series B with 100M users.\nBuild .NET Core and ASP.NET services.').status, 'none');
  const dotnetWithPay = parseSalaryText('Senior .NET Core Developer\nSalary: $3,500/month');
  assert.equal(dotnetWithPay.basis, null);
  assert.equal(dotnetWithPay.min, 3500);

  // Non-USD dollars & bare $ in SG/AU
  assert.equal(parseSalaryText('S$5,000/month', { isSalaryField: true }).currency, 'SGD');
  assert.equal(parseSalaryText('A$120k/year', { isSalaryField: true }).currency, 'AUD');
  assert.equal(parseSalaryText('€80,000/year', { isSalaryField: true }).currency, 'EUR');
  assert.equal(parseSalaryText('$5,000/month', { locationCountry: 'SG', isSalaryField: true }).status, 'ambiguous');
  assert.equal(parseSalaryText('$120k/year', { locationCountry: 'AU', isSalaryField: true }).status, 'ambiguous');

  const usdMinProfile = { search: { minSalary: { amount: 3000, currency: 'USD', period: 'month' } } };
  const usdNetProfile = { search: { minSalary: { amount: 3000, currency: 'USD', period: 'month', basis: 'net' } } };
  const usdGrossProfile = { search: { minSalary: { amount: 3000, currency: 'USD', period: 'month', basis: 'gross' } } };

  // Never convert currency or gross <-> net silently
  assert.equal(evaluateSalaryLimit({ job: { salary: 'S$5,000/month' }, profile: usdMinProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: '$4,000 gross/month' }, profile: usdNetProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: '$4,000 net/month' }, profile: usdGrossProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: '$4,000/month' }, profile: usdNetProfile }).status, 'unknown');

  // Unset basis compares with explicit assumption
  const unsetBasisEval = evaluateSalaryLimit({ job: { salary: '$3,500 gross/month' }, profile: usdMinProfile });
  assert.equal(unsetBasisEval.status, 'pass');
  assert.match(unsetBasisEval.assumptions[0], /does not specify gross or net/);

  // Month <-> year conversion at 12 months/year; hour never converts
  const yearToMonth = evaluateSalaryLimit({ job: { salary: '$48,000/year' }, profile: usdMinProfile });
  assert.equal(yearToMonth.status, 'pass');
  assert.match(yearToMonth.assumptions[0], /12 months\/year/);
  assert.equal(evaluateSalaryLimit({ job: { salary: '$50/hr' }, profile: usdMinProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: '25 - 40 triệu' }, profile: { search: { minSalary: { amount: 25_000_000, currency: 'VND', period: 'month' } } } }).status, 'unknown');

  // Bounds & qualifiers
  assert.equal(evaluateSalaryLimit({ job: { salary: '$2,000 - $4,000/month' }, profile: usdMinProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: 'Up to $2,500/month' }, profile: usdMinProfile }).status, 'fail');
  assert.equal(evaluateSalaryLimit({ job: { salary: 'Up to $4,000/month' }, profile: usdMinProfile }).status, 'unknown');
  assert.equal(evaluateSalaryLimit({ job: { salary: 'From $3,500/month' }, profile: usdMinProfile }).status, 'pass');
});

test('3. Seniority & posting date firm limits', () => {
  assert.deepEqual(extractJobSeniority({ job: { title: 'Senior Flutter Engineer' } }), ['mid-senior']);
  assert.deepEqual(extractJobSeniority({ job: { title: 'Thực tập sinh Backend' } }), ['internship']);
  assert.deepEqual(extractJobSeniority({ job: { title: 'Fresher NodeJS Developer' } }), ['entry']);
  assert.deepEqual(extractJobSeniority({ job: { title: 'Director of Engineering' } }), ['director']);
  assert.deepEqual(extractJobSeniority({ job: { title: 'CTO' } }), ['executive']);

  const seniorProfile = { search: { seniority: ['mid-senior'], postedWithin: 'week' } };
  assert.equal(evaluateSeniorityLimit({ job: { title: 'Senior Flutter Engineer' }, profile: seniorProfile }).status, 'pass');
  assert.equal(evaluateSeniorityLimit({ job: { title: 'Junior Flutter Developer' }, profile: seniorProfile }).status, 'fail');
  assert.equal(evaluateSeniorityLimit({ job: { title: 'Junior / Senior Flutter Developer' }, profile: seniorProfile }).status, 'unknown');
  assert.equal(evaluateSeniorityLimit({ job: { title: 'Flutter Developer' }, profile: seniorProfile }).status, 'unknown');

  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-12-09' }, profile: { search: { postedWithin: 'day' } }, now: NOW, timeZone: TZ }).status, 'pass');
  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-12-07' }, profile: { search: { postedWithin: 'day' } }, now: NOW, timeZone: TZ }).status, 'fail');
  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-12-05' }, profile: { search: { postedWithin: 'week' } }, now: NOW, timeZone: TZ }).status, 'pass');
  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-11-25' }, profile: { search: { postedWithin: 'week' } }, now: NOW, timeZone: TZ }).status, 'fail');
  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-11-15' }, profile: { search: { postedWithin: 'month' } }, now: NOW, timeZone: TZ }).status, 'pass');
  assert.equal(evaluatePostedWithinLimit({ job: { postedAt: '2026-11-01' }, profile: { search: { postedWithin: 'month' } }, now: NOW, timeZone: TZ }).status, 'fail');
  assert.equal(evaluatePostedWithinLimit({ job: {}, profile: { search: { postedWithin: 'week' } }, now: NOW, timeZone: TZ }).status, 'unknown');
});

test('4. Profile upsert, backward compatibility, and preflight workType warning', () => {
  const doc = { profiles: [] };
  const legacy = upsertProfile(doc, {
    id: 'legacy',
    name: 'Legacy',
    description: 'Legacy profile',
    cvId: 'cv-1',
    cvTitle: 'CV 1',
    search: {
      keywords: ['Go'],
      locations: ['Ho Chi Minh City'],
      workTypes: ['remote'],
      seniority: ['mid-senior'],
      minSalary: { amount: 3000, currency: 'USD', period: 'month' },
    },
  }, NOW);
  assert.equal('firmLimits' in legacy.search, false);
  assert.deepEqual(legacy.search.minSalary, { amount: 3000, currency: 'USD', period: 'month' });

  // Legacy profile: only workType is firm, salary/country/seniority/postedWithin are preference-only
  const legacyEval = evaluateFirmLimits({
    job: { id: 'j1', title: 'Junior Go Dev', location: 'Berlin, Germany', workType: 'remote', postedAt: '2026-01-01' },
    profile: legacy,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(legacyEval.ok, true);
  assert.equal(legacyEval.checks.salary.firm, false);
  assert.equal(legacyEval.checks.country.firm, false);

  const strict = upsertProfile(doc, {
    id: 'strict',
    name: 'Strict',
    description: 'Strict profile',
    cvId: 'cv-2',
    cvTitle: 'CV 2',
    search: {
      keywords: ['Go'],
      locations: ['Remote'],
      workTypes: ['remote'],
      seniority: ['mid-senior'],
      minSalary: { amount: 3000, currency: 'USD', period: 'month', basis: 'net' },
      firmLimits: { salary: true, country: true, countries: ['Vietnam'], seniority: true, workType: false, postedWithin: true },
    },
  }, NOW);
  assert.equal(strict.search.minSalary.basis, 'net');
  assert.deepEqual(strict.search.firmLimits.countries, ['VN']);
  assert.equal(strict.search.firmLimits.workType, false);

  // Cross-field validation rejections
  assert.throws(() => upsertProfile({ profiles: [] }, {
    name: 'Bad1', description: 'd', cvId: 'c1', cvTitle: 't1',
    search: { keywords: ['Go'], locations: ['Vietnam'], firmLimits: { salary: true } },
  }, NOW), (e) => e instanceof UserError && /minSalary/.test(e.message));
  assert.throws(() => upsertProfile({ profiles: [] }, {
    name: 'Bad2', description: 'd', cvId: 'c2', cvTitle: 't2',
    search: { keywords: ['Go'], locations: ['Remote'], firmLimits: { country: true } },
  }, NOW), (e) => e instanceof UserError && /country/.test(e.message));
  assert.throws(() => upsertProfile({ profiles: [] }, {
    name: 'Bad3', description: 'd', cvId: 'c3', cvTitle: 't3',
    search: { keywords: ['Go'], locations: ['Vietnam'], firmLimits: { seniority: true } },
  }, NOW), (e) => e instanceof UserError && /seniority/.test(e.message));
  assert.throws(() => upsertProfile({ profiles: [] }, {
    name: 'Bad4', description: 'd', cvId: 'c4', cvTitle: 't4',
    search: { keywords: ['Go'], locations: ['Vietnam'], firmLimits: { workType: true } },
  }, NOW), (e) => e instanceof UserError && /workTypes/.test(e.message));
  assert.throws(() => upsertProfile({ profiles: [] }, {
    name: 'Bad5', description: 'd', cvId: 'c5', cvTitle: 't5',
    search: { keywords: ['Go'], locations: ['Vietnam'], firmLimits: { extra: true } },
  }, NOW), (e) => e instanceof UserError && /unknown key/.test(e.message));

  // preflightAutopilot warns when firmLimits.workType is false
  const pf = preflightAutopilot({
    status: {
      missing: [],
      agentBrowser: { installed: true, version: '0.40.0', minimum: '0.38.1', supported: true },
      connector: { verifiedAt: NOW, cvCount: 1 },
      browser: { signedInAt: NOW },
      apply: { sources: [{ source: 'greenhouse', on: true }], cap: { effectiveCap: 3, usedToday: 0, remainingToday: 3 }, applicant: { confirmedAt: NOW, cvId: 'cv-2' }, held: 0, pending: 0, unattended: { on: true, aiAnswers: { on: false } } },
      profiles: [{ id: 'strict' }],
    },
    standard: { missing: [] },
    profiles: { profiles: [strict] },
  });
  const wtWarn = pf.warnings.find((w) => w.id === 'worktype');
  assert.ok(wtWarn);
  assert.match(wtWarn.reason, /firmLimits\.workType is false/);
});

test('5. Shared gates across apply prepare, apply handoff (--allow-firm-limits), and CLI flag guard', async (t) => {
  const home = setupWorld(t, {
    search: {
      minSalary: { amount: 3000, currency: 'USD', period: 'month', basis: 'net' },
      firmLimits: { salary: true, country: true, seniority: true, workType: true, postedWithin: true },
    },
  });

  addJob(home, {
    id: 'greenhouse:2001',
    status: 'potential',
    selectedProfileId: 'backend',
    title: 'Junior Backend Engineer',
    location: 'Berlin, Germany',
    workType: 'onsite',
    postedAt: '2026-11-01',
  }, { description: 'Salary: $2,000 net/month' });

  addJob(home, {
    id: 'greenhouse:2002',
    status: 'potential',
    selectedProfileId: 'backend',
    title: 'Senior Backend Engineer',
    location: 'Remote',
    workType: 'remote',
    postedAt: '2026-12-09',
  }, { description: 'Lương thỏa thuận' });

  addJob(home, {
    id: 'itviec:3001',
    status: 'potential',
    selectedProfileId: 'backend',
    title: 'Senior Backend Engineer',
    location: 'Remote',
    workType: null,
    postedAt: '2026-12-09',
  }, { description: 'Lương thỏa thuận' });

  addJob(home, {
    id: 'itviec:3002',
    status: 'potential',
    selectedProfileId: 'backend',
    title: 'Senior Backend Engineer',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'remote',
    workTypeConflict: true,
    postedAt: '2026-12-09',
  }, { description: 'Salary: $4,000 net/month' });

  // Assisted & unattended prepareApply both block and expose firmLimits
  const assisted = prepareApply(home, 'greenhouse:2001', { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, false);
  assert.equal(assisted.gates.find((g) => g.gate === 'firm-limits').ok, false);
  assert.equal(assisted.gates.find((g) => g.gate === 'worktype').ok, false);
  assert.equal(assisted.firmLimits.checks.salary.status, 'fail');
  assert.equal(assisted.firmLimits.checks.country.status, 'fail');
  assert.equal(assisted.firmLimits.checks.seniority.status, 'fail');
  assert.equal(assisted.firmLimits.checks.postedWithin.status, 'fail');
  const savedPlan = JSON.parse(readFileSync(join(home, assisted.planFile), 'utf8'));
  assert.equal(savedPlan.firmLimits.checks.salary.status, 'fail');

  const auto = prepareApply(home, 'greenhouse:2002', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(auto.ready, false);
  assert.equal(auto.gates.find((g) => g.gate === 'firm-limits').ok, false);
  assert.match(auto.gates.find((g) => g.gate === 'unattended').reason, /Unattended sending paused for review/);

  // apply handoff blocks by default with --allow-firm-limits hint
  const blockedHandoff = await prepareHandoff(home, 'itviec:3001', { now: NOW, timeZone: TZ });
  assert.equal(blockedHandoff.ready, false);
  assert.match(blockedHandoff.gates.find((g) => g.gate === 'firm-limits').reason, /--allow-firm-limits/);
  assert.match(blockedHandoff.gates.find((g) => g.gate === 'worktype').reason, /--allow-firm-limits/);

  // apply handoff succeeds with --allow-firm-limits via CLI and emits override warnings
  const cliAllowed = runCli(home, ['apply', 'handoff', 'itviec:3001', '--allow-firm-limits']);
  assert.equal(cliAllowed.status, 0, cliAllowed.stderr);
  const parsedHandoff = JSON.parse(cliAllowed.stdout);
  assert.equal(parsedHandoff.ready, true);
  assert.equal(parsedHandoff.firmLimits.overridden, true);
  assert.ok(parsedHandoff.warnings.some((w) => /Continuing past firm salary limit/.test(w)));
  assert.ok(parsedHandoff.warnings.some((w) => /Continuing past firm country limit/.test(w)));
  assert.ok(parsedHandoff.warnings.some((w) => /Continuing past firm work type limit/.test(w)));

  // --allow-firm-limits NEVER overrides workTypeConflict
  const conflictHandoff = await prepareHandoff(home, 'itviec:3002', { allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(conflictHandoff.ready, false);
  assert.match(conflictHandoff.gates.find((g) => g.gate === 'worktype').reason, /workTypeConflict/);

  // --allow-firm-limits rejected on other commands
  const badPrep = runCli(home, ['apply', 'prepare', 'greenhouse:2001', '--allow-firm-limits']);
  assert.equal(badPrep.status, 2);
  assert.match(badPrep.stderr, /--allow-firm-limits applies only to apply handoff/);
  const badSend = runCli(home, ['apply', 'send', 'greenhouse:2001', '--token', 'tok', '--allow-firm-limits']);
  assert.equal(badSend.status, 2);
});

test('6. Autopilot shortlist, reportAutopilot, unattended selectJobs, and cardEligibleForFallback', (t) => {
  const home = setupWorld(t, {
    search: {
      minSalary: { amount: 3000, currency: 'USD', period: 'month', basis: 'net' },
      firmLimits: { salary: true, country: true, seniority: true, workType: true, postedWithin: true },
    },
  });
  updateDocument(home, 'config', (config) => {
    addToBlocklist(config, ['Blocked Corp']);
  });

  // Pass everything
  addJob(home, { id: 'greenhouse:4001', company: 'Good Corp', location: 'Ho Chi Minh City, Vietnam', postedAt: '2026-12-09' }, { description: 'Senior Backend engineer building Go Kubernetes PostgreSQL services\nSalary: $4,000 net/month' });
  // Unknown firm limits (negotiable salary + bare Remote) -> needsReview even when room = 1 is filled by 4001!
  addJob(home, { id: 'greenhouse:4002', company: 'Review Corp', location: 'Remote', postedAt: '2026-12-09' }, { description: 'Senior Backend Go Kubernetes PostgreSQL\nSalary: Negotiable' });
  // Definite fail (low salary) -> skipped['firm-limits'], NOT needsReview
  addJob(home, { id: 'greenhouse:4003', company: 'LowPay Corp', location: 'Ho Chi Minh City, Vietnam', postedAt: '2026-12-09' }, { description: 'Senior Backend Go Kubernetes PostgreSQL\nSalary: $1,500 net/month' });
  // Blocklisted company that ALSO has unknown salary -> skipped.blocklist, NOT needsReview
  addJob(home, { id: 'greenhouse:4004', company: 'Blocked Corp', location: 'Remote', postedAt: '2026-12-09' }, { description: 'Senior Backend Go Kubernetes PostgreSQL\nSalary: Negotiable' });

  const shortlist = shortlistAutopilot(home, { max: 1, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((j) => j.jobId), ['greenhouse:4001']);
  assert.equal(shortlist.skipped['firm-limits'], 1);
  assert.equal(shortlist.skipped.blocklist, 1);
  assert.equal(shortlist.skipped['needs-review'], 1);
  assert.deepEqual(shortlist.needsReview.map((j) => j.jobId), ['greenhouse:4002']);
  assert.ok(shortlist.needsReview[0].reviewReasons.some((r) => /negotiable/i.test(r)));
  assert.ok(shortlist.needsReview[0].reviewReasons.some((r) => /Remote/i.test(r)));

  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(report.needsYou.review.map((j) => j.jobId), ['greenhouse:4002']);

  // Unattended selectJobs refuses unknown and failing firm limits
  assert.throws(
    () => selectJobs(home, ['greenhouse:4002'], 'backend', { now: NOW, unattended: true }),
    (err) => err instanceof UserError && /negotiable/i.test(err.message),
  );
  assert.throws(
    () => selectJobs(home, ['greenhouse:4003'], 'backend', { now: NOW, unattended: true }),
    (err) => err instanceof UserError && /below your firm minimum/i.test(err.message),
  );

  // cardEligibleForFallback excludes blocklist and definite fails, keeps unknowns for detail read
  const profile = readDocument(home, 'profiles').profiles[0];
  assert.equal(cardEligibleForFallback({ company: 'Blocked Corp', location: 'HCMC', workType: 'remote', postedAt: '2026-12-09', title: 'Senior Go' }, profile, { blocklist: ['Blocked Corp'], now: NOW, timeZone: TZ }), false);
  assert.equal(cardEligibleForFallback({ company: 'Other Corp', location: 'Berlin, Germany', workType: 'remote', postedAt: '2026-12-09', title: 'Senior Go' }, profile, { now: NOW, timeZone: TZ }), false);
  assert.equal(cardEligibleForFallback({ company: 'Other Corp', location: 'Remote', workType: 'remote', postedAt: '2026-12-09', title: 'Senior Go' }, profile, { now: NOW, timeZone: TZ }), true);
});
