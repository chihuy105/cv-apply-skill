import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncAnswers } from '../scripts/lib/answer-sync.mjs';
import { bindApplicationsAccount } from '../scripts/lib/applications.mjs';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { revealedField } from '../scripts/lib/form-page.mjs';
import { parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { parseEasyApplyDialog } from '../scripts/lib/linkedin-apply.mjs';
import { answerQuestion, checkValue, currencyKey, forgetStandardAnswer, listStandardAnswers, normalizePlainSalaryDecimal, questionIdFor, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { enableApply, enableUnattended, setApplicant as setApplicantConfig, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const leverFixture = readFileSync(new URL('./fixtures/lever-apply.html', import.meta.url), 'utf8');
const greenhouseFixture = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const linkedInFixture = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-14T10:00:00.000Z';

const LEVER_A = 'lever:6ed76ce8-4156-4b60-b120-403538bd66cd';
const LEVER_B = 'lever:11111111-2222-4333-8444-555555555555';
const LEVER_C = 'lever:22222222-3333-4444-8555-666666666666';
const LEVER_D = 'lever:33333333-4444-4555-8666-777777777777';
const LEVER_E = 'lever:44444444-5555-4666-8777-888888888888';

const AUTHORISED = 'Are you legally authorized to work in the country for which you are applying?';
const SPONSORSHIP_PREFIX = 'Will you now or in the future require sponsorship';
const EDUCATION = "Have you completed the following level of education: Bachelor's Degree?";
const REACT_YEARS = 'How many years of work experience do you have with React.js?';
const SWIFT_YEARS = 'How many years of work experience do you have with Swift (Programming Language)?';
const OVERALL_YEARS = 'How many years of work experience do you have?';
const CANADA_AUTHORISED = 'Are you legally authorized to work in Canada?';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-standard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function addJob(home, id, source, location) {
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[id] = {
      id,
      source,
      sourceId: id.split(':')[1],
      url: `https://example.com/${id.split(':')[1]}`,
      title: 'Engineer',
      company: 'Example Corp',
      location,
      status: 'new',
    };
  });
}

function setApplicant(home, location) {
  updateDocument(home, 'config', (config) => {
    config.applicant = { firstName: 'Alex', lastName: 'Example', email: 'alex@example.com', phone: null, location, currentCompany: null, links: [], cvId: 'cv-1', confirmedAt: NOW };
  });
}

function saveFields(home, jobId, source, fields) {
  saveForm(home, jobId, { source, formUrl: null, readFrom: null, fetchedAt: NOW, fields, standard: [], onScreenOnly: [] });
}

function field(label, kind, { options = [], multiline = false, description = '', block = null, key = null, required = true } = {}) {
  return { questionId: questionIdFor(label), fieldKey: key ?? questionIdFor(label), label, description, required, kind, multiline, options, block };
}

function saveStandards(home) {
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Canada' }, { now: NOW });
  setStandardAnswer(home, { topic: 'sponsorship', value: 'No', country: 'Canada' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '90000', currency: 'USD/year' }, { now: NOW });
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  setStandardAnswer(home, { topic: 'relocation', value: 'Yes' }, { now: NOW });
}

function answerOf(resolved, label) {
  const question = resolved.questions.find((item) => item.label === label);
  assert.ok(question, `no question labelled ${label}`);
  return question.answer;
}

function answerStarting(resolved, prefix) {
  const question = resolved.questions.find((item) => item.label.startsWith(prefix));
  assert.ok(question, `no question starting ${prefix}`);
  return question.answer;
}

function linkedInState(name) {
  const parts = linkedInFixture.split(/<!-- state: (\w+) -->/);
  return parts[parts.indexOf(name) + 1].trim();
}

function linkedInQuestions(html) {
  let next = 0;
  const tagged = html.replace(/<(input|select|textarea|button)\b/g, (match) => `${match} data-cv-apply-ref="${(next += 1)}"`);
  return parseEasyApplyDialog(tagged).questions;
}

function linkedInFields(html) {
  const questions = linkedInQuestions(html);
  assert.equal(questions.length, 3);
  return questions.map((q) => {
    const revealed = revealedField({ key: q.key, label: q.label, kind: q.kind, options: q.options, required: q.required, multiline: q.multiline });
    assert.ok(revealed);
    return revealed;
  });
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input,
    encoding: 'utf8',
  });
}

function refuses(pattern) {
  return (err) => err instanceof UserError && pattern.test(err.message);
}

test('setStandardAnswer validates topics, keys, countries, currencies and values', (t) => {
  const home = makeHome(t);
  const first = setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Canada' }, { now: NOW });
  assert.equal(first.saved.country, 'CA');
  assert.equal(first.saved.countryName, 'Canada');
  assert.equal(first.replaced, false);
  assert.equal(setStandardAnswer(home, { topic: 'work-authorisation', value: 'No', country: 'CA' }, { now: NOW }).replaced, true);
  assert.equal(setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'CAN' }, { now: NOW }).saved.country, 'CA');
  assert.equal(setStandardAnswer(home, { topic: 'relocation', value: 'yes' }, { now: NOW }).saved.value, 'Yes');
  assert.equal(setStandardAnswer(home, { topic: 'years', value: '6' }, { now: NOW }).saved.value, 6);

  const refused = [
    [{ topic: 'eeo', value: 'x' }, /never get a standard answer/],
    [{ topic: 'location', value: 'x' }, /applicant set/],
    [{ topic: 'notice', value: '2 weeks', country: 'Canada' }, /not accepted/],
    [{ topic: 'sponsorship', value: 'No' }, /country must name/],
    [{ topic: 'sponsorship', value: 'No', country: 'Atlantis' }, /country must name/],
    [{ topic: 'salary', value: '90000', currency: 'usd/year' }, /currency must be/],
    [{ topic: 'salary', value: '90000', currency: 'USD/week' }, /currency must be/],
    [{ topic: 'years', value: 81 }, /0 to 80/],
    [{ topic: 'notice', value: 'two\nweeks' }, /one line/],
    [{ topic: 'work-authorisation', value: 'Maybe', country: 'Canada' }, /Yes or No/],
  ];
  for (const [input, pattern] of refused) {
    assert.throws(() => setStandardAnswer(home, input, { now: NOW }), refuses(pattern), JSON.stringify(input));
  }
});

test('listStandardAnswers and forgetStandardAnswer', (t) => {
  const home = makeHome(t);
  saveStandards(home);
  setApplicant(home, 'Ho Chi Minh City, Vietnam');
  const listed = listStandardAnswers(home);
  assert.equal(listed.answers.length, 6);
  for (const answer of listed.answers) assert.equal(typeof answer.reuse, 'string');
  assert.deepEqual(listed.missing, []);
  assert.equal(listed.location.value, 'Ho Chi Minh City, Vietnam');

  assert.throws(() => forgetStandardAnswer(home, 'work-authorisation', null), refuses(/needs the country/));
  assert.throws(() => forgetStandardAnswer(home, 'notice', 'x'), refuses(/one standard answer/));
  forgetStandardAnswer(home, 'salary', 'USD/year');
  forgetStandardAnswer(home, 'work-authorisation', 'Canada');
  const after = listStandardAnswers(home);
  assert.equal(after.answers.length, 4);
  assert.ok(after.missing.includes('salary'));
  assert.ok(after.missing.includes('work-authorisation'));
  assert.throws(() => forgetStandardAnswer(home, 'salary', 'USD/year'), refuses(/No standard answer/));
});

test("Lever form: work authorisation and sponsorship come from standard answers only for the job's country", (t) => {
  const home = makeHome(t);
  const parsed = parseLeverForm(leverFixture);
  saveStandards(home);
  addJob(home, LEVER_A, 'lever', 'Toronto, Ontario, Canada');
  saveForm(home, LEVER_A, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
  const resolved = resolveForm(home, LEVER_A);

  const authorised = answerOf(resolved, AUTHORISED);
  assert.equal(authorised.state, 'saved');
  assert.equal(authorised.value, 'Yes');
  assert.equal(authorised.scope, 'region');
  assert.equal(authorised.origin, 'standard-answer');
  assert.deepEqual(authorised.standard, { topic: 'work-authorisation', country: 'CA', currency: null });
  assert.equal(authorised.givenFor, null);

  const sponsorship = answerStarting(resolved, SPONSORSHIP_PREFIX);
  assert.equal(sponsorship.state, 'saved');
  assert.equal(sponsorship.value, 'No');
  assert.equal(sponsorship.standard.topic, 'sponsorship');
  assert.equal(resolved.counts.standard, 2);
  assert.equal(answerOf(resolved, 'LinkedIn URL').state, 'ask');
  assert.equal(answerOf(resolved, 'Why do you want to work at Example Corp?').state, 'ask');

  const others = [[LEVER_B, 'Remote'], [LEVER_C, 'Atlanta, Georgia'], [LEVER_D, 'Remote, North America']];
  for (const [id, location] of others) {
    addJob(home, id, 'lever', location);
    saveForm(home, id, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
    const other = resolveForm(home, id);
    assert.equal(answerOf(other, AUTHORISED).state, 'ask', location);
    assert.equal(answerStarting(other, SPONSORSHIP_PREFIX).state, 'ask', location);
  }
});

test('Greenhouse form: skill years, own-place sponsorship, EEO and legal questions are never filled; country of residence comes from the applicant', (t) => {
  const home = makeHome(t);
  const parsed = parseGreenhouseForm(greenhouseFixture);
  const jobId = 'greenhouse:4012345';
  addJob(home, jobId, 'greenhouse', 'Toronto, Ontario, Canada');
  saveForm(home, jobId, { source: 'greenhouse', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
  saveStandards(home);
  setApplicant(home, 'Ho Chi Minh City, Vietnam');
  const resolved = resolveForm(home, jobId);

  assert.equal(answerOf(resolved, 'How many years of experience do you have with Python?').state, 'ask');
  assert.equal(answerStarting(resolved, 'Will you now or in the future require sponsorship for a visa to remain').state, 'ask');
  const residence = answerOf(resolved, 'What is your current country of residence?');
  assert.equal(residence.state, 'saved');
  assert.equal(residence.value, 'Vietnam');
  assert.equal(residence.standard.topic, 'location');
  assert.equal(residence.origin, 'standard-answer');
  assert.equal(answerOf(resolved, 'VeteranStatus').state, 'ask');
  assert.equal(answerOf(resolved, 'I certify that the information I submit is accurate').state, 'ask');
  assert.equal(answerOf(resolved, 'Have you previously worked at or consulted for Example Corp?').state, 'ask');
});

test('LinkedIn capture: technology years and education stay unanswered with only overall years saved', (t) => {
  const home = makeHome(t);
  const fields = linkedInFields(linkedInState('questions'));
  const jobId = 'linkedin:4000000003';
  addJob(home, jobId, 'linkedin', 'Canada (Remote)');
  saveFields(home, jobId, 'linkedin', fields);
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Canada' }, { now: NOW });
  const resolved = resolveForm(home, jobId);

  for (const label of [EDUCATION, REACT_YEARS, SWIFT_YEARS]) assert.equal(answerOf(resolved, label).state, 'ask', label);
  assert.equal(resolved.counts.standard, 0);
});

test('Synthetic LinkedIn state (labels replaced in the scrubbed capture): overall years and work authorisation are filled', (t) => {
  const home = makeHome(t);
  const html = linkedInState('questions').split(REACT_YEARS).join(OVERALL_YEARS).split(EDUCATION).join(CANADA_AUTHORISED);
  const fields = linkedInFields(html);
  const jobId = 'linkedin:4000000002';
  addJob(home, jobId, 'linkedin', 'Canada (Remote)');
  saveFields(home, jobId, 'linkedin', fields);
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Canada' }, { now: NOW });
  const resolved = resolveForm(home, jobId);

  const years = answerOf(resolved, OVERALL_YEARS);
  assert.equal(years.state, 'saved');
  assert.strictEqual(years.value, 6);
  assert.equal(years.standard.topic, 'years');
  const authorised = answerOf(resolved, CANADA_AUTHORISED);
  assert.equal(authorised.state, 'saved');
  assert.equal(authorised.value, 'Yes');
  assert.equal(authorised.standard.country, 'CA');
  assert.equal(answerOf(resolved, SWIFT_YEARS).state, 'ask');
});

test('A per-question answer wins over a standard answer', (t) => {
  const home = makeHome(t);
  const parsed = parseLeverForm(leverFixture);
  saveStandards(home);
  addJob(home, LEVER_A, 'lever', 'Toronto, Ontario, Canada');
  saveForm(home, LEVER_A, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
  answerQuestion(home, { jobId: LEVER_A, questionId: questionIdFor(AUTHORISED), value: 'No' }, { now: NOW });
  const authorised = answerOf(resolveForm(home, LEVER_A), AUTHORISED);
  assert.equal(authorised.state, 'saved');
  assert.equal(authorised.value, 'No');
  assert.equal(authorised.standard, undefined);
});

test('Matchers fail closed on wording they do not fully understand', (t) => {
  const home = makeHome(t);
  const yesNo = ['Yes', 'No'];
  const rows = [
    ['Are you legally authorized to work in Canada?', 'yes-no', yesNo, {}, 'Yes'],
    ['Are you legally authorized to work in the United States?', 'yes-no', yesNo, {}, null],
    ['Are you legally authorized to work in the US without sponsorship?', 'yes-no', yesNo, {}, null],
    ['Are you not authorized to work in Canada?', 'yes-no', yesNo, {}, null],
    ["Don't you require sponsorship to work in Canada?", 'yes-no', yesNo, {}, null],
    ['Will you now or in the future require sponsorship to work in Canada?', 'yes-no', yesNo, {}, 'No'],
    ['Have you ever been sponsored for a visa?', 'yes-no', yesNo, {}, null],
    ['Are you authorized to work in Canada or the UK?', 'yes-no', yesNo, {}, null],
    ['Are you authorized to work in Georgia?', 'yes-no', yesNo, {}, null],
    ['Are you authorized to work in North America?', 'yes-no', yesNo, {}, null],
    ['Are you a Canadian citizen?', 'yes-no', yesNo, {}, null],
    ['Will you require sponsorship?', 'single-choice', ['No', 'Yes, H-1B', 'Yes, other'], {}, 'No'],
    ['What is your expected salary in USD per year?', 'text', [], {}, '90000'],
    ['What is your current salary in USD per year?', 'text', [], {}, null],
    ['What is your expected salary?', 'text', [], {}, null],
    ['What is your expected salary in EUR per year?', 'text', [], {}, null],
    ['What is your notice period?', 'text', [], {}, '2 weeks'],
    ['What is your notice period?', 'text', [], { description: 'In days', key: 'notice-days' }, null],
    ['How many days notice do you need to give?', 'text', [], {}, null],
    ['How many years of work experience do you have?', 'text', [], {}, 6],
    ['How many years of relevant experience do you have?', 'text', [], {}, null],
    ['Are you willing to relocate?', 'yes-no', yesNo, {}, 'Yes'],
    ['Are you willing to relocate to Austin, TX?', 'yes-no', yesNo, {}, null],
    ['Do you require relocation assistance?', 'yes-no', yesNo, {}, null],
    ['Where are you currently located?', 'text', [], {}, 'Ho Chi Minh City, Vietnam'],
    ['Current city', 'text', [], {}, 'Ho Chi Minh City'],
    ['What is your gender?', 'single-choice', ['Male', 'Female', 'Decline to self-identify'], {}, null],
    ['Have you ever been convicted of a crime?', 'yes-no', yesNo, {}, null],
    ['Why are you willing to relocate?', 'text', [], { multiline: true }, null],
  ];
  const fields = rows.map(([label, kind, options, extra], index) => field(label, kind, { options, ...extra, key: extra.key ?? `row-${index}` }));
  addJob(home, LEVER_E, 'lever', 'Toronto, Ontario, Canada');
  saveFields(home, LEVER_E, 'lever', fields);
  saveStandards(home);
  setApplicant(home, 'Ho Chi Minh City, Vietnam');
  const resolved = resolveForm(home, LEVER_E);

  rows.forEach(([label, , , , expected], index) => {
    const question = resolved.questions.find((item) => item.fieldKey === fields[index].fieldKey);
    assert.ok(question, label);
    if (expected === null) {
      assert.equal(question.answer.state, 'ask', `${label} should ask, got ${JSON.stringify(question.answer.value)}`);
    } else {
      assert.equal(question.answer.state, 'saved', `${label} should be saved`);
      assert.deepEqual(question.answer.value, expected, label);
    }
  });
});

test('question sync keeps standard answers and writes exact onboarding-* records', (t) => {
  const home = makeHome(t);
  saveStandards(home);
  const res = syncAnswers(home, { pages: [{ account: { email: 'alex@example.com' }, counts: { total: 0 }, hasMore: false, answers: [] }] }, { bind: true, now: NOW });
  assert.equal(readDocument(home, 'questions').standard.length, 6);
  assert.equal(res.writes.length, 6);
  assert.deepEqual(
    res.writes.map((w) => w.args.questionId).sort(),
    [
      'onboarding-notice-period',
      'onboarding-relocation',
      'onboarding-salary',
      'onboarding-visa-sponsorship',
      'onboarding-work-authorisation',
      'onboarding-years-experience',
    ],
  );
});

test('synced onboarding standard answers fill forms automatically while per-question answers still win', (t) => {
  const home = makeHome(t);
  const parsed = parseLeverForm(leverFixture);
  addJob(home, LEVER_A, 'lever', 'Toronto, Ontario, Canada');
  saveForm(home, LEVER_A, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });

  syncAnswers(
    home,
    {
      pages: [
        {
          account: { email: 'alex@example.com' },
          counts: { total: 2 },
          hasMore: false,
          answers: [
            {
              id: 'onb-auth',
              questionId: 'onboarding-work-authorisation',
              label: 'Work authorisation in this country or region',
              category: 'work-authorisation',
              kind: 'yes-no',
              options: ['Yes', 'No'],
              value: 'Yes',
              scope: 'region',
              scopeKey: 'canada',
              reuseKey: 'region:canada',
              source: 'manual',
              jobId: null,
              jobTitle: null,
              createdAt: '2026-12-14 09:00:00',
              updatedAt: '2026-12-14 09:00:00',
            },
            {
              id: 'onb-spon',
              questionId: 'onboarding-visa-sponsorship',
              label: 'Visa sponsorship requirement in this country or region',
              category: 'work-authorisation',
              kind: 'yes-no',
              options: ['Yes', 'No'],
              value: 'No',
              scope: 'region',
              scopeKey: 'canada',
              reuseKey: 'region:canada',
              source: 'manual',
              jobId: null,
              jobTitle: null,
              createdAt: '2026-12-14 09:00:00',
              updatedAt: '2026-12-14 09:00:00',
            },
          ],
        },
      ],
    },
    { bind: true, now: NOW },
  );

  const beforeOverride = resolveForm(home, LEVER_A);
  assert.equal(answerOf(beforeOverride, AUTHORISED).state, 'saved');
  assert.equal(answerOf(beforeOverride, AUTHORISED).value, 'Yes');
  assert.equal(answerOf(beforeOverride, AUTHORISED).origin, 'standard-answer');
  assert.equal(answerStarting(beforeOverride, SPONSORSHIP_PREFIX).value, 'No');

  answerQuestion(home, { jobId: LEVER_A, questionId: questionIdFor(AUTHORISED), value: 'No' }, { now: NOW });
  const afterOverride = resolveForm(home, LEVER_A);
  assert.equal(answerOf(afterOverride, AUTHORISED).value, 'No');
  assert.equal(answerOf(afterOverride, AUTHORISED).standard, undefined);
  assert.equal(answerStarting(afterOverride, SPONSORSHIP_PREFIX).value, 'No');
});

test('CLI question standard set, list and forget', (t) => {
  const home = makeHome(t);
  const set = runCli(home, ['question', 'standard', 'set'], JSON.stringify({ topic: 'years', value: 7 }));
  assert.equal(set.status, 0, set.stderr);
  assert.equal(JSON.parse(set.stdout).saved.value, 7);

  const listed = runCli(home, ['question', 'standard']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).answers.length, 1);

  const refused = runCli(home, ['question', 'standard', 'set'], JSON.stringify({ topic: 'eeo', value: 'x' }));
  assert.equal(refused.status, 2);

  const missing = runCli(home, ['question', 'standard', 'forget', 'work-authorisation', 'United', 'States']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /No standard answer/);

  const forgotten = runCli(home, ['question', 'standard', 'forget', 'years']);
  assert.equal(forgotten.status, 0, forgotten.stderr);
});

test('Salary ranges fill plain text and exact choices, never fill single-amount or number fields, and single numbers fill number fields with unit null', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '2000-2500', currency: 'USD/month' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '90000', currency: 'USD/year' }, { now: NOW });

  addJob(home, LEVER_A, 'lever', 'Remote');
  const fields = [
    field('What is your expected salary in USD per month?', 'text', { key: 'sal-text' }),
    field('What is your expected salary in USD per month?', 'single-choice', { options: ['1500-2000', '2000-2500', '2500-3000'], key: 'sal-choice-match' }),
    field('What is your expected salary in USD per month?', 'number', { key: 'sal-num' }),
    field('What is your expected salary in USD per month (numbers only)?', 'text', { key: 'sal-numbers-only' }),
    field('What is your expected salary in USD per month (numeric)?', 'text', { key: 'sal-numeric' }),
    field('What is your expected salary in USD per month (whole number)?', 'text', { key: 'sal-whole' }),
    field('What is your expected salary in USD per month (single amount only)?', 'text', { key: 'sal-single-amount' }),
    field('What is your expected salary in USD per month?', 'single-choice', { options: ['2000', '2500', '3000'], key: 'sal-choice-points' }),
    field('What is your expected salary in USD per year?', 'number', { key: 'sal-year-num' }),
  ];
  saveFields(home, LEVER_A, 'lever', fields);

  const resolved = resolveForm(home, LEVER_A);
  const byKey = new Map(resolved.questions.map((q) => [q.fieldKey, q]));

  assert.equal(byKey.get('sal-text').answer.state, 'saved');
  assert.equal(byKey.get('sal-text').answer.value, '2000-2500');

  assert.equal(byKey.get('sal-choice-match').answer.state, 'saved');
  assert.equal(byKey.get('sal-choice-match').answer.value, '2000-2500');

  for (const key of ['sal-num', 'sal-numbers-only', 'sal-numeric', 'sal-whole', 'sal-single-amount', 'sal-choice-points']) {
    assert.equal(byKey.get(key).answer.state, 'ask', `expected ${key} to ask`);
  }

  const yearNum = byKey.get('sal-year-num');
  assert.equal(yearNum.unit, null);
  assert.equal(yearNum.answer.state, 'saved');
  assert.equal(yearNum.answer.value, 90000);

  // collectStandardCoverage picks up kind: 'number' salary fields on potential jobs
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[LEVER_B] = {
      id: LEVER_B,
      source: 'lever',
      sourceId: LEVER_B.split(':')[1],
      url: 'https://example.com/potential',
      title: 'Engineer',
      company: 'Example Corp',
      location: 'Remote',
      status: 'potential',
    };
  });
  saveFields(home, LEVER_B, 'lever', [field('What is your expected salary in CAD per year?', 'number')]);
  const listed = listStandardAnswers(home);
  assert.equal(listed.coverage.currencies.includes('CAD/year'), true);
  assert.equal(listed.coverage.salary.missing.includes('CAD/year'), true);
});

test('Per-question currency-scoped salary range is not reused on single-amount fields, while job-specific numeric answers apply', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Remote');
  addJob(home, LEVER_B, 'lever', 'Remote');
  const textLabel = 'What is your expected salary in USD per month (single amount only)?';
  saveFields(home, LEVER_A, 'lever', [field(textLabel, 'text')]);
  saveFields(home, LEVER_B, 'lever', [field(textLabel, 'text')]);
  answerQuestion(home, { jobId: LEVER_A, questionId: questionIdFor(textLabel), value: '2000-2500', scope: 'currency' }, { now: NOW });

  // Reusing LEVER_A's currency-scoped range on LEVER_B is refused with salary-single-amount-required -> asks user
  const resolvedB = resolveForm(home, LEVER_B);
  assert.equal(answerOf(resolvedB, textLabel).state, 'ask');
  assert.equal(answerOf(resolvedB, textLabel).reason, 'salary-single-amount-required');

  // Job-specific numeric answer on LEVER_B still applies
  answerQuestion(home, { jobId: LEVER_B, questionId: questionIdFor(textLabel), value: '2400', scope: 'never' }, { now: NOW });
  const resolvedBAfter = resolveForm(home, LEVER_B);
  assert.equal(answerOf(resolvedBAfter, textLabel).state, 'saved');
  assert.equal(answerOf(resolvedBAfter, textLabel).value, '2400');

  // Same-job answer on LEVER_A itself still applies
  const resolvedA = resolveForm(home, LEVER_A);
  assert.equal(answerOf(resolvedA, textLabel).state, 'saved');
  assert.equal(answerOf(resolvedA, textLabel).value, '2000-2500');
});

test('currencyKey and resolveForm reject mixed currency and period alternatives', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '90000', currency: 'USD/year' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '3000', currency: 'USD/month' }, { now: NOW });

  const ambiguous = [
    'What is your expected salary in USD or THB per month?',
    'What is your expected salary in USD per month or per week?',
    'What is your expected salary in USD or SGD per month?',
  ];
  for (const label of ambiguous) {
    assert.equal(currencyKey(label), null, `expected currencyKey(${JSON.stringify(label)}) === null`);
  }

  addJob(home, LEVER_C, 'lever', 'Remote');
  saveFields(home, LEVER_C, 'lever', ambiguous.map((label, idx) => field(label, 'text', { key: `amb-${idx}` })));
  const resolved = resolveForm(home, LEVER_C);
  for (const q of resolved.questions) {
    assert.equal(q.answer.state, 'ask', `${q.label} must not guess currency/period`);
  }
});

test('number validation rejects lossy decimals and boundary overflows', (t) => {
  for (const bad of ['999999999.99999999', '0.0000001', '1000000000.1', 1e-7, 1000000000.1]) {
    assert.equal(normalizePlainSalaryDecimal(bad), null, String(bad));
    assert.throws(() => checkValue(bad, 'number', []), UserError);
  }
  assert.equal(checkValue('2500.50', 'number', []), 2500.5);
  assert.equal(checkValue(1000000000, 'number', []), 1000000000);

  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '999999999.99999999', currency: 'USD/year' }, { now: NOW });
  addJob(home, LEVER_A, 'lever', 'Remote');
  saveFields(home, LEVER_A, 'lever', [field('Expected salary in USD per year', 'number')]);
  const resolved = resolveForm(home, LEVER_A);
  assert.equal(resolved.questions[0].answer.state, 'ask');
  assert.equal(resolved.questions[0].answer.reason, 'salary-single-amount-required');
});

test('legacy text answers, same-job incompatible clarification, broader preservation, and number reuse on text', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Remote');
  addJob(home, LEVER_B, 'lever', 'Remote');
  addJob(home, LEVER_C, 'lever', 'Remote');

  const salLabel = 'What is your expected salary in USD per month?';
  const noticeLabel = 'Notice period';
  const salId = questionIdFor(salLabel);
  const noticeId = questionIdFor(noticeLabel);

  // Legacy kind: 'text' numeric answers survive when field switches to kind: 'number'
  saveFields(home, LEVER_A, 'lever', [field(salLabel, 'text'), field(noticeLabel, 'text')]);
  answerQuestion(home, { jobId: LEVER_A, questionId: salId, value: '2500', scope: 'never' }, { now: NOW });
  answerQuestion(home, { jobId: LEVER_A, questionId: noticeId, value: '30', scope: 'never' }, { now: NOW });
  saveFields(home, LEVER_A, 'lever', [field(salLabel, 'number'), field(noticeLabel, 'number')]);
  const resolvedA = resolveForm(home, LEVER_A);
  assert.equal(answerOf(resolvedA, salLabel).state, 'saved');
  assert.equal(answerOf(resolvedA, salLabel).value, '2500');
  assert.equal(answerOf(resolvedA, noticeLabel).state, 'saved');
  assert.equal(answerOf(resolvedA, noticeLabel).value, '30');

  // Non-numeric text answers saved for the same job are refused without falling back to standard or another job
  setStandardAnswer(home, { topic: 'salary', value: '2250', currency: 'USD/month' }, { now: NOW });
  saveFields(home, LEVER_B, 'lever', [field(salLabel, 'text'), field(noticeLabel, 'text')]);
  answerQuestion(home, { jobId: LEVER_B, questionId: salId, value: '2000-2500', scope: 'currency' }, { now: NOW });
  answerQuestion(home, { jobId: LEVER_B, questionId: noticeId, value: '2 weeks', scope: 'global' }, { now: NOW });

  // Attach remote ids to broader text answers in bank and also save another job's currency-scoped numeric salary
  updateDocument(home, 'questions', (doc) => {
    const salEntry = doc.questions.find((item) => item.id === salId);
    salEntry.answers.find((item) => item.jobId === LEVER_B).remote = { id: 'rem-sal-1' };
    const noticeEntry = doc.questions.find((item) => item.id === noticeId);
    noticeEntry.answers.find((item) => item.jobId === LEVER_B).remote = { id: 'rem-not-1' };
  });
  saveFields(home, LEVER_C, 'lever', [field(salLabel, 'number'), field(noticeLabel, 'number')]);
  answerQuestion(home, { jobId: LEVER_C, questionId: salId, value: 2300, scope: 'currency' }, { now: NOW });
  // Ensure LEVER_B still has its own incompatible currency-scoped text answer (save LEVER_B's range explicitly)
  saveFields(home, LEVER_B, 'lever', [field(salLabel, 'text'), field(noticeLabel, 'text')]);
  answerQuestion(home, { jobId: LEVER_B, questionId: salId, value: '2000-2500', scope: 'never' }, { now: NOW });
  saveFields(home, LEVER_B, 'lever', [field(salLabel, 'number'), field(noticeLabel, 'number')]);
  const resolvedB = resolveForm(home, LEVER_B);
  assert.equal(answerOf(resolvedB, salLabel).state, 'ask');
  assert.equal(answerOf(resolvedB, salLabel).reason, 'salary-single-amount-required');
  assert.equal(answerOf(resolvedB, noticeLabel).state, 'ask');
  assert.equal(answerOf(resolvedB, noticeLabel).reason, 'number-value-required');

  // Broader text answers + remote.id preserved when answering a number field with default scope
  addJob(home, LEVER_D, 'lever', 'Remote');
  addJob(home, LEVER_E, 'lever', 'Remote');
  const salRangeLabel = 'Target salary in USD per month';
  const salRangeId = questionIdFor(salRangeLabel);
  saveFields(home, LEVER_D, 'lever', [field(salRangeLabel, 'text')]);
  answerQuestion(home, { jobId: LEVER_D, questionId: salRangeId, value: '2000-2500' }, { now: NOW });
  updateDocument(home, 'questions', (doc) => {
    doc.questions.find((item) => item.id === salRangeId).answers[0].remote = { id: 'rem-range' };
  });
  saveFields(home, LEVER_E, 'lever', [field(salRangeLabel, 'number'), field(noticeLabel, 'number')]);
  const savedOneSal = answerQuestion(home, { jobId: LEVER_E, questionId: salRangeId, value: 2500 }, { now: NOW });
  assert.equal(savedOneSal.saved.scope, 'never');
  const savedOneNot = answerQuestion(home, { jobId: LEVER_E, questionId: noticeId, value: 14 }, { now: NOW });
  assert.equal(savedOneNot.saved.scope, 'never');

  const qDoc = readDocument(home, 'questions');
  const salRangeAnswers = qDoc.questions.find((item) => item.id === salRangeId).answers;
  assert.equal(salRangeAnswers.find((item) => item.scope === 'currency')?.remote?.id, 'rem-range');
  assert.equal(salRangeAnswers.find((item) => item.scope === 'currency')?.value, '2000-2500');
  const noticeAnswers = qDoc.questions.find((item) => item.id === noticeId).answers;
  assert.equal(noticeAnswers.find((item) => item.scope === 'global')?.remote?.id, 'rem-not-1');
  assert.equal(noticeAnswers.find((item) => item.scope === 'global')?.value, '2 weeks');

  // Text form still reuses preserved broader range/notice
  saveFields(home, LEVER_D, 'lever', [field(salRangeLabel, 'text'), field(noticeLabel, 'text')]);
  const resolvedD = resolveForm(home, LEVER_D);
  assert.equal(answerOf(resolvedD, salRangeLabel).value, '2000-2500');
  assert.equal(answerOf(resolvedD, noticeLabel).value, '2 weeks');

  // Explicit scope replaces broader answer when requested
  const explicit = answerQuestion(home, { jobId: LEVER_E, questionId: salRangeId, value: 2600, scope: 'currency' }, { now: NOW });
  assert.equal(explicit.saved.scope, 'currency');

  // Number answer reuses on single-line text, refused on multiline text
  const customNumLabel = 'Team size led';
  saveFields(home, LEVER_A, 'lever', [field(customNumLabel, 'number')]);
  // Force global scope via bank entry or use notice-like global number
  const otherNotLabel = 'How long is your notice period?';
  saveFields(home, LEVER_A, 'lever', [field(otherNotLabel, 'number')]);
  answerQuestion(home, { jobId: LEVER_A, questionId: questionIdFor(otherNotLabel), value: 30, scope: 'global' }, { now: NOW });
  saveFields(home, LEVER_B, 'lever', [
    field(otherNotLabel, 'text', { key: 'not-single' }),
    field(otherNotLabel, 'text', { key: 'not-multi', multiline: true }),
  ]);
  const resolvedReuse = resolveForm(home, LEVER_B);
  assert.equal(resolvedReuse.questions.find((q) => q.fieldKey === 'not-single').answer.state, 'saved');
  assert.equal(resolvedReuse.questions.find((q) => q.fieldKey === 'not-single').answer.value, 30);
  assert.equal(resolvedReuse.questions.find((q) => q.fieldKey === 'not-multi').answer.state, 'ask');
  assert.equal(resolvedReuse.questions.find((q) => q.fieldKey === 'not-multi').answer.reason, 'kind-changed');
});

test('years and notice on number fields and unattended optional incompatible number blocking', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '2000-2500', currency: 'USD/month' }, { now: NOW });

  addJob(home, LEVER_A, 'lever', 'Remote, Canada');
  saveFields(home, LEVER_A, 'lever', [
    field(OVERALL_YEARS, 'number'),
    field(REACT_YEARS, 'number'),
    field('Notice period', 'number', { required: false }),
    field('Expected salary in USD per month', 'number', { required: false }),
    field('Portfolio bonus target', 'number', { required: false }),
  ]);

  const resolved = resolveForm(home, LEVER_A);
  assert.equal(answerOf(resolved, OVERALL_YEARS).state, 'saved');
  assert.equal(answerOf(resolved, OVERALL_YEARS).value, 6);
  assert.equal(answerOf(resolved, REACT_YEARS).state, 'ask');
  assert.equal(answerOf(resolved, 'Notice period').state, 'ask');
  assert.equal(answerOf(resolved, 'Notice period').reason, 'number-value-required');
  assert.equal(answerOf(resolved, 'Expected salary in USD per month').state, 'ask');
  assert.equal(answerOf(resolved, 'Expected salary in USD per month').reason, 'salary-single-amount-required');
  assert.equal(answerOf(resolved, 'Portfolio bonus target').state, 'ask');
  assert.equal(answerOf(resolved, 'Portfolio bonus target').reason, 'no-answer');

  // Set up profile/PDF/applicant/cvDecision for unattended prepareApply
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-1',
      cvTitle: 'Backend CV',
      tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
      search: { keywords: ['Python'], locations: ['Remote, Canada'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
    }, NOW);
    writeFileSync(join(home, 'pdfs/backend.pdf'), pdfBytes, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  updateDocument(home, 'config', (cfg) => {
    setApplicantConfig(cfg, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', phone: '+1 555 0100', location: 'Remote, Canada', currentCompany: null, links: [], cvId: 'cv-1' }, { confirmed: true, now: NOW });
    enableApply(cfg, 'lever', false, NOW);
    enableUnattended(cfg, true, NOW);
    cfg.autoSubmit.dailyCap = 3;
    cfg.autoSubmit.riskAcceptedAt = NOW;
  });
  bindApplicationsAccount(home, { account: { email: 'jane@example.com' } }, { now: NOW });
  const profilesDoc = readDocument(home, 'profiles');
  updateDocument(home, 'jobs', (doc) => {
    const job = doc.jobs[LEVER_A];
    job.board = 'example';
    job.url = 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd';
    job.workType = 'remote';
    job.status = 'potential';
    job.selectedProfileId = 'backend';
    job.cvDecision = buildCvDecisionRecord(home, profilesDoc, job, {
      action: 'use',
      cvId: 'cv-1',
      profileId: 'backend',
      overlapPercent: 80,
      jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
      jobTagSource: 'input',
      matchedTags: ['Backend', 'Python', 'PostgreSQL'],
      matchedSkills: ['Python', 'PostgreSQL'],
      matchedRoles: ['Backend'],
      missingTags: ['AWS'],
      missingSkills: ['AWS'],
    }, NOW);
  });

  // Optional incompatible number fields block unattended prepareApply
  saveForm(home, LEVER_A, {
    source: 'lever',
    formUrl: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd',
    readFrom: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd/apply',
    fetchedAt: NOW,
    fields: [
      field(OVERALL_YEARS, 'number'),
      field('Notice period', 'number', { required: false }),
      field('Expected salary in USD per month', 'number', { required: false }),
    ],
    standard: [],
    onScreenOnly: [],
  });
  const blockedPlan = prepareApply(home, LEVER_A, { unattended: true, now: NOW, timeZone: 'UTC' });
  assert.equal(blockedPlan.ready, false);
  const unattendedGate = blockedPlan.gates.find((g) => g.gate === 'unattended');
  assert.equal(unattendedGate?.ok, false);
  assert.match(unattendedGate?.reason, /optional number-only/);

  // Genuinely unanswered optional number field ('no-answer') still passes unattended as left-empty
  saveForm(home, LEVER_A, {
    source: 'lever',
    formUrl: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd',
    readFrom: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd/apply',
    fetchedAt: NOW,
    fields: [
      field(OVERALL_YEARS, 'number'),
      field('Portfolio bonus target', 'number', { required: false }),
    ],
    standard: [],
    onScreenOnly: [],
  });
  const readyPlan = prepareApply(home, LEVER_A, { unattended: true, now: NOW, timeZone: 'UTC' });
  assert.equal(readyPlan.ready, true, JSON.stringify(readyPlan.gates));
  assert.equal(readyPlan.fields.find((f) => f.label === 'Portfolio bonus target')?.origin, 'left-empty');
});

test('skill-years validation, CLI set/list/forget, and coverage optionality', (t) => {
  const home = makeHome(t);
  // Multi-word skill, bounds 0..80, taxonomy parenthetical stripping
  const savedRn = setStandardAnswer(home, { topic: 'skill-years', skill: 'React Native', value: 3.5 }, { now: NOW });
  assert.equal(savedRn.saved.topic, 'skill-years');
  assert.equal(savedRn.saved.skill, 'React Native');
  assert.equal(savedRn.saved.skillKey, 'react native');
  assert.equal(savedRn.saved.value, 3.5);
  assert.equal(savedRn.saved.country, null);
  assert.equal(savedRn.saved.currency, null);
  assert.match(savedRn.reuse, /React Native alone/);

  const savedZero = setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin (Programming Language)', value: 0 }, { now: NOW });
  assert.equal(savedZero.saved.skill, 'Kotlin');
  assert.equal(savedZero.saved.value, 0);

  const savedMax = setStandardAnswer(home, { topic: 'skill-years', skill: 'Go', value: 80 }, { now: NOW });
  assert.equal(savedMax.saved.value, 80);

  // Reject out-of-bounds, missing skill, multi-skill strings, generic words, extra keys
  assert.throws(() => setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: -1 }), UserError);
  assert.throws(() => setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 81 }), UserError);
  assert.throws(() => setStandardAnswer(home, { topic: 'skill-years', value: 4 }), UserError);
  assert.throws(() => setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 4, country: 'CA' }), UserError);
  for (const badSkill of ['Flutter and Dart', 'Java / Kotlin', 'React, Vue', 'Flutter + Dart', 'Flutter & Firebase', 'overall', 'work', 'experience', 'kinh nghiệm']) {
    assert.throws(() => setStandardAnswer(home, { topic: 'skill-years', skill: badSkill, value: 4 }), UserError, `expected ${badSkill} rejected`);
  }

  // Missing coverage does not require skill-years
  const listedBefore = listStandardAnswers(home);
  assert.equal(listedBefore.missing.includes('skill-years'), false);
  assert.equal(listedBefore.coverage.missingItems.some((item) => item.topic === 'skill-years'), false);

  // CLI set, list, forget (multi-word skill)
  const cliSet = runCli(home, ['question', 'standard', 'set'], JSON.stringify({ topic: 'skill-years', skill: 'React Native', value: 4 }));
  assert.equal(cliSet.status, 0, cliSet.stderr);
  assert.equal(JSON.parse(cliSet.stdout).replaced, true);

  const cliList = runCli(home, ['question', 'standard']);
  assert.equal(cliList.status, 0, cliList.stderr);
  const parsedList = JSON.parse(cliList.stdout);
  assert.equal(parsedList.missing.includes('skill-years'), false);
  assert.equal(parsedList.answers.find((a) => a.topic === 'skill-years' && a.skill === 'React Native')?.value, 4);

  const cliForgetMissing = runCli(home, ['question', 'standard', 'forget', 'skill-years']);
  assert.equal(cliForgetMissing.status, 2);

  const cliForget = runCli(home, ['question', 'standard', 'forget', 'skill-years', 'React', 'Native']);
  assert.equal(cliForget.status, 0, cliForget.stderr);
  assert.equal(JSON.parse(cliForget.stdout).removed.skillKey, 'react native');
});

test('skill-years matches English and Vietnamese text, number, choice, and threshold fields', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Ho Chi Minh City, Vietnam');
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Flutter', value: 4 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Go', value: 3 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 0 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Rust', value: 0.5 }, { now: NOW });

  const labels = [
    field('How many years of experience do you have with Flutter?', 'text'),
    field('Years of Flutter experience', 'number'),
    field('Flutter experience (years)', 'text'),
    field('How many years have you worked with Go?', 'text'),
    field('Bạn có bao nhiêu năm kinh nghiệm với Flutter?', 'text'),
    field('Số năm kinh nghiệm làm việc với Flutter', 'number'),
    field('Kinh nghiệm làm việc với Flutter (năm)', 'text'),
    field('Ban co bao nhieu nam kinh nghiem voi Flutter?', 'text'),
    field('Bạn đã làm việc với Flutter bao nhiêu năm?', 'number'),
    field('How many years of experience do you have with Flutter? (exact)', 'single-choice', { options: ['0', '1', '2', '3', '4', '5+'] }),
    field('Bạn có bao nhiêu năm kinh nghiệm với Flutter? (exact vi)', 'single-choice', { options: ['0 năm', '1 năm', '2 năm', '3 năm', '4 năm', '5+ năm'] }),
    field('How many years of experience do you have with Flutter? (range)', 'single-choice', { options: ['Less than 1 year', '1-2 years', '3-5 years', '6+ years'] }),
    field('How many years of experience do you have with Kotlin? (zero)', 'single-choice', { options: ['None', 'Less than 1 year', '1-3 years', '4-6 years'] }),
    field('How many years of experience do you have with Rust? (half)', 'single-choice', { options: ['None', 'Less than 1 year', '1-3 years', '4-6 years'] }),
    field('Bạn có bao nhiêu năm kinh nghiệm với Flutter? (range vi)', 'single-choice', { options: ['Chưa có kinh nghiệm', 'Dưới 1 năm', '1 - 2 năm', '3 - 5 năm', 'Trên 5 năm'] }),
    field('Số năm kinh nghiệm với Flutter (từ 3)', 'single-choice', { options: ['Dưới 1 năm', '1 - 2 năm', 'Từ 3 năm trở lên'] }),
    field('How many years of experience do you have with Rust? (months)', 'single-choice', { options: ['6 months', '1 year', '2 years'] }),
    field('How many years of experience do you have with Flutter? (months)', 'single-choice', { options: ['6 months', '1 year', '2 years'] }),
    field('Do you have at least 3 years of experience with Flutter?', 'yes-no', { options: ['Yes', 'No'] }),
    field('Do you have 5+ years of experience with Flutter?', 'yes-no', { options: ['Yes', 'No'] }),
    field('Do you have more than 4 years of experience with Flutter?', 'yes-no', { options: ['Yes', 'No'] }),
    field('Bạn có ít nhất 3 năm kinh nghiệm với Flutter không?', 'single-choice', { options: ['Có', 'Không'] }),
    field('Bạn có trên 4 năm kinh nghiệm với Flutter không?', 'single-choice', { options: ['Có', 'Không'] }),
    field('Bạn có từ 3 năm kinh nghiệm với Flutter trở lên không?', 'single-choice', { options: ['Có', 'Không'] }),
  ];

  // Give unique labels for fields sharing questionId by appending benign format parentheticals where needed
  const formFields = [
    field('How many years of experience do you have with Flutter?', 'text', { key: 'f1' }),
    field('Years of Flutter experience', 'number', { key: 'f2' }),
    field('Flutter experience (years)', 'text', { key: 'f3' }),
    field('How many years have you worked with Go?', 'text', { key: 'f4' }),
    field('Bạn có bao nhiêu năm kinh nghiệm với Flutter?', 'text', { key: 'f5' }),
    field('Số năm kinh nghiệm làm việc với Flutter', 'number', { key: 'f6' }),
    field('Kinh nghiệm làm việc với Flutter (năm)', 'text', { key: 'f7' }),
    field('Ban co bao nhieu nam kinh nghiem voi Flutter?', 'text', { key: 'f8' }),
    field('Bạn đã làm việc với Flutter bao nhiêu năm?', 'number', { key: 'f9' }),
    field('Years of experience with Flutter (in years)', 'single-choice', { key: 'f10', options: ['0', '1', '2', '3', '4', '5+'] }),
    field('Số năm kinh nghiệm với Flutter (năm)', 'single-choice', { key: 'f11', options: ['0 năm', '1 năm', '2 năm', '3 năm', '4 năm', '5+ năm'] }),
    field('Flutter work experience (years)', 'single-choice', { key: 'f12', options: ['Less than 1 year', '1-2 years', '3-5 years', '6+ years'] }),
    field('How many years of experience do you have with Kotlin?', 'single-choice', { key: 'f13', options: ['None', 'Less than 1 year', '1-3 years', '4-6 years'] }),
    field('How many years of experience do you have with Rust?', 'single-choice', { key: 'f14', options: ['None', 'Less than 1 year', '1-3 years', '4-6 years'] }),
    field('Kinh nghiệm với Flutter (số năm)', 'single-choice', { key: 'f15', options: ['Chưa có kinh nghiệm', 'Dưới 1 năm', '1 - 2 năm', '3 - 5 năm', 'Trên 5 năm'] }),
    field('Tổng số năm kinh nghiệm với Flutter (tính bằng năm)', 'single-choice', { key: 'f16', options: ['Dưới 1 năm', '1 - 2 năm', 'Từ 3 năm trở lên'] }),
    field('Years of experience with Rust (yrs)', 'single-choice', { key: 'f17', options: ['6 months', '1 year', '2 years'] }),
    field('Years of experience with Flutter (yrs)', 'single-choice', { key: 'f18', options: ['6 months', '1 year', '2 years'] }),
    field('Do you have at least 3 years of experience with Flutter?', 'yes-no', { key: 'f19', options: ['Yes', 'No'] }),
    field('Do you have 5+ years of experience with Flutter?', 'yes-no', { key: 'f20', options: ['Yes', 'No'] }),
    field('Do you have more than 4 years of experience with Flutter?', 'yes-no', { key: 'f21', options: ['Yes', 'No'] }),
    field('Bạn có ít nhất 3 năm kinh nghiệm với Flutter không?', 'single-choice', { key: 'f22', options: ['Có', 'Không'] }),
    field('Bạn có trên 4 năm kinh nghiệm với Flutter không?', 'single-choice', { key: 'f23', options: ['Có', 'Không'] }),
    field('Bạn có từ 3 năm kinh nghiệm với Flutter trở lên không?', 'single-choice', { key: 'f24', options: ['Có', 'Không'] }),
  ];
  assert.ok(labels.length === formFields.length);

  saveFields(home, LEVER_A, 'lever', formFields);
  const resolved = resolveForm(home, LEVER_A);

  assert.equal(answerOf(resolved, 'How many years of experience do you have with Flutter?').value, 4);
  assert.equal(answerOf(resolved, 'Years of Flutter experience').value, 4);
  assert.equal(answerOf(resolved, 'Flutter experience (years)').value, 4);
  assert.equal(answerOf(resolved, 'How many years have you worked with Go?').value, 3);
  assert.equal(answerOf(resolved, 'Bạn có bao nhiêu năm kinh nghiệm với Flutter?').value, 4);
  assert.equal(answerOf(resolved, 'Số năm kinh nghiệm làm việc với Flutter').value, 4);
  assert.equal(answerOf(resolved, 'Kinh nghiệm làm việc với Flutter (năm)').value, 4);
  assert.equal(answerOf(resolved, 'Ban co bao nhieu nam kinh nghiem voi Flutter?').value, 4);
  assert.equal(answerOf(resolved, 'Bạn đã làm việc với Flutter bao nhiêu năm?').value, 4);
  assert.equal(answerOf(resolved, 'Years of experience with Flutter (in years)').value, '4');
  assert.equal(answerOf(resolved, 'Số năm kinh nghiệm với Flutter (năm)').value, '4 năm');
  assert.equal(answerOf(resolved, 'Flutter work experience (years)').value, '3-5 years');
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Kotlin?').value, 'None');
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Rust?').value, 'Less than 1 year');
  assert.equal(answerOf(resolved, 'Kinh nghiệm với Flutter (số năm)').value, '3 - 5 năm');
  assert.equal(answerOf(resolved, 'Tổng số năm kinh nghiệm với Flutter (tính bằng năm)').value, 'Từ 3 năm trở lên');
  assert.equal(answerOf(resolved, 'Years of experience with Rust (yrs)').value, '6 months');
  assert.equal(answerOf(resolved, 'Years of experience with Flutter (yrs)').state, 'ask');
  assert.equal(answerOf(resolved, 'Do you have at least 3 years of experience with Flutter?').value, 'Yes');
  assert.equal(answerOf(resolved, 'Do you have 5+ years of experience with Flutter?').value, 'No');
  assert.equal(answerOf(resolved, 'Do you have more than 4 years of experience with Flutter?').value, 'No');
  assert.equal(answerOf(resolved, 'Bạn có ít nhất 3 năm kinh nghiệm với Flutter không?').value, 'Có');
  assert.equal(answerOf(resolved, 'Bạn có trên 4 năm kinh nghiệm với Flutter không?').value, 'Không');
  assert.equal(answerOf(resolved, 'Bạn có từ 3 năm kinh nghiệm với Flutter trở lên không?').value, 'Có');
});

test('skill-years enforces strict isolation, valid aliases, and fail-closed rejections', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Remote, Canada');
  setStandardAnswer(home, { topic: 'years', value: 9 }, { now: NOW });
  for (const [skill, value] of [
    ['Java', 5],
    ['React', 4],
    ['C', 1],
    ['Swift', 3],
    ['Spring', 2],
    ['Ruby', 2],
    ['Angular', 3],
    ['.NET', 4],
    ['Flutter', 4],
    ['HTML', 6],
    ['CSS', 6],
    ['Python', 5],
    ['Go', 3],
    ['Node.js', 4],
    ['PostgreSQL', 5],
    ['Kubernetes', 2],
    ['C++', 7],
    ['CI/CD', 4],
  ]) {
    setStandardAnswer(home, { topic: 'skill-years', skill, value }, { now: NOW });
  }
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Rust', value: 2.5 }, { now: NOW });

  const mustAskLabels = [
    // Total vs skill separation
    ['How many years of experience do you have with Dart?', 'number'],
    ['How many years of experience do you have with JavaScript?', 'number'],
    ['How many years of experience do you have with React Native?', 'number'],
    ['How many years of experience do you have with C#?', 'number'],
    ['How many years of experience do you have with SwiftUI?', 'number'],
    ['How many years of experience do you have with Spring Boot?', 'number'],
    ['How many years of experience do you have with Ruby on Rails?', 'number'],
    ['How many years of experience do you have with AngularJS?', 'number'],
    ['How many years of experience do you have with ASP.NET?', 'number'],
    ['How many years of experience do you have with HTML5?', 'number'],
    ['How many years of experience do you have with CSS3?', 'number'],
    ['How many years of experience do you have with Python 3?', 'number'],
    // Multi-skill, qualifiers, months, no-years, negation
    ['How many years of experience do you have with Flutter and Dart?', 'number'],
    ['How many years of experience do you have with Flutter or React Native?', 'number'],
    ['How many years of experience do you have with Flutter/Dart?', 'number'],
    ['How many years of experience do you have with Flutter & Firebase?', 'number'],
    ['How many years of experience do you have with Flutter + Dart?', 'number'],
    ['Bạn có bao nhiêu năm kinh nghiệm với Flutter và Dart?', 'number'],
    ['Bạn có bao nhiêu năm kinh nghiệm với Flutter hoặc React Native?', 'number'],
    ['How many years of experience do you have with React, Vue?', 'number'],
    ['How many years of experience do you have with Elixir?', 'number'],
    ['How many years of commercial experience do you have with Flutter?', 'number'],
    ['How many years of experience do you have with Flutter in production?', 'number'],
    ['How many years of leadership experience do you have with Flutter?', 'number'],
    ['How many years of relevant experience do you have with Flutter?', 'number'],
    ['How many months of experience do you have with Flutter?', 'number'],
    ['Bạn có bao nhiêu tháng kinh nghiệm với Flutter?', 'number'],
    ['Kinh nghiệm với Flutter', 'text'],
    ['Do you have experience with Flutter?', 'yes-no'],
    ['Do you not have 3 years of experience with Flutter?', 'yes-no'],
    ['Bạn chưa có kinh nghiệm với Flutter phải không?', 'yes-no'],
    ['Bạn không có kinh nghiệm với Flutter phải không?', 'yes-no'],
    // Non-integer on whole number
    ['How many years of experience do you have with Rust? (whole number)', 'number'],
  ];

  const fields = [
    ...mustAskLabels.map(([label, kind], idx) => field(label, kind, { key: `ask_${idx}`, options: kind === 'yes-no' ? ['Yes', 'No'] : [] })),
    field('How many years of experience do you have with Flutter? (ambig)', 'single-choice', { key: 'ambig', options: ['1-2 years', '3-5 years', '5-8 years'] }),
    field('Years of experience with Flutter (extra text)', 'single-choice', { key: 'extra', options: ['1-2 years', '3-5 years', '5+ years (Lead only)'] }),
    field('How many years of experience do you have with Flutter? (desc)', 'number', { key: 'desc', description: 'Explain your projects.' }),
    field('How many years of experience do you have with Flutter? (multi)', 'text', { key: 'multi', multiline: true }),
    // Valid aliases and taxonomy parentheticals
    field('How many years of experience do you have with React.js?', 'number', { key: 'a1' }),
    field('How many years of experience do you have with ReactJS?', 'number', { key: 'a2' }),
    field('How many years of experience do you have with Swift (Programming Language)?', 'number', { key: 'a3' }),
    field('How many years of experience do you have with Golang?', 'number', { key: 'a4' }),
    field('How many years of experience do you have with NodeJS?', 'number', { key: 'a5' }),
    field('How many years of experience do you have with Postgres?', 'number', { key: 'a6' }),
    field('How many years of experience do you have with K8s?', 'number', { key: 'a7' }),
    field('How many years of experience do you have with CPP?', 'number', { key: 'a8' }),
    field('How many years of experience do you have with CICD?', 'number', { key: 'a9' }),
    // Overall years stays overall
    field('How many years of work experience do you have?', 'number', { key: 'ov1' }),
    field('Bạn có bao nhiêu năm kinh nghiệm?', 'number', { key: 'ov2' }),
  ];

  // Adjust ambiguous test: 5 years in overlapping 3-5 and 5-8 fails closed
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Java', value: 5 }, { now: NOW });
  fields.push(field('How many years of experience do you have with Java? (overlap)', 'single-choice', { key: 'overlap', options: ['1-2 years', '3-5 years', '5-8 years'] }));

  saveFields(home, LEVER_A, 'lever', fields);
  const resolved = resolveForm(home, LEVER_A);

  for (const [label] of mustAskLabels) {
    assert.equal(answerOf(resolved, label).state, 'ask', `expected ${label} to ask`);
  }
  assert.equal(answerOf(resolved, 'Years of experience with Flutter (extra text)').state, 'ask');
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Flutter? (desc)').state, 'ask');
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Flutter? (multi)').state, 'ask');
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Java? (overlap)').state, 'ask');

  assert.equal(answerOf(resolved, 'How many years of experience do you have with React.js?').value, 4);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with ReactJS?').value, 4);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Swift (Programming Language)?').value, 3);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Golang?').value, 3);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with NodeJS?').value, 4);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with Postgres?').value, 5);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with K8s?').value, 2);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with CPP?').value, 7);
  assert.equal(answerOf(resolved, 'How many years of experience do you have with CICD?').value, 4);

  assert.equal(answerOf(resolved, 'How many years of work experience do you have?').value, 9);
  assert.equal(answerOf(resolved, 'How many years of work experience do you have?').standard.topic, 'years');
  assert.equal(answerOf(resolved, 'Bạn có bao nhiêu năm kinh nghiệm?').state, 'ask');
});

test('questionIdFor keeps C, C++, and C# distinct across forms, per-question overrides, and legacy bank entries', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Remote, Canada');
  addJob(home, LEVER_B, 'lever', 'Remote, Canada');

  const rawGh = JSON.stringify({
    id: 4012999,
    title: 'Systems Engineer',
    questions: [
      { label: 'How many years of experience with C?', required: true, description: null, fields: [{ name: 'q_c', type: 'input_text', values: [] }] },
      { label: 'How many years of experience with C++?', required: true, description: null, fields: [{ name: 'q_cpp', type: 'input_text', values: [] }] },
      { label: 'How many years of experience with C#?', required: true, description: null, fields: [{ name: 'q_cs', type: 'input_text', values: [] }] },
    ],
    location_questions: [],
    compliance: [],
  });
  const parsed = parseGreenhouseForm(rawGh);
  assert.equal(parsed.fields.length, 3);
  assert.equal(parsed.onScreenOnly.length, 0);
  assert.equal(new Set(parsed.fields.map((f) => f.questionId)).size, 3);

  saveForm(home, LEVER_A, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
  saveForm(home, LEVER_B, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });

  const cppField = parsed.fields.find((f) => f.label.includes('C++'));
  answerQuestion(home, { jobId: LEVER_A, questionId: cppField.questionId, value: 7 }, { now: NOW });

  const resolvedB = resolveForm(home, LEVER_B);
  assert.equal(answerOf(resolvedB, 'How many years of experience with C++?').value, 7);
  assert.equal(answerOf(resolvedB, 'How many years of experience with C?').state, 'ask');
  assert.equal(answerOf(resolvedB, 'How many years of experience with C#?').state, 'ask');

  // Legacy colliding bank entry stored under legacy questionId for C++ does not answer C or C#
  const cLabel = 'How many years of experience with C?';
  const legacyCId = questionIdFor(cLabel);
  updateDocument(home, 'questions', (doc) => {
    doc.questions.push({
      id: legacyCId,
      text: 'How many years of experience with C++?',
      category: 'years',
      sensitive: false,
      answers: [{ value: 11, kind: 'number', options: [], scope: 'global', jobId: LEVER_A, region: null, currency: null, source: 'manual', draftable: false, category: 'years', savedAt: NOW }],
      createdAt: NOW,
      updatedAt: NOW,
    });
  });
  const resolvedGuarded = resolveForm(home, LEVER_B);
  assert.equal(answerOf(resolvedGuarded, cLabel).state, 'ask');
  assert.equal(answerOf(resolvedGuarded, 'How many years of experience with C#?').state, 'ask');
});

test('prepareApply includes standard.skill for skill-years and lets per-question answers win', (t) => {
  const home = makeHome(t);
  addJob(home, LEVER_A, 'lever', 'Remote, Canada');
  setApplicant(home, 'Remote, Canada');
  updateDocument(home, 'config', (cfg) => {
    cfg.applicant.confirmedAt = NOW;
    enableApply(cfg, 'lever', false, NOW);
    enableUnattended(cfg, true, NOW);
    cfg.autoSubmit.dailyCap = 3;
    cfg.autoSubmit.riskAcceptedAt = NOW;
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-1',
      cvTitle: 'Mobile CV',
      tags: ['Mobile', 'Flutter', 'Kotlin'],
      search: { keywords: ['Flutter'], locations: ['Remote, Canada'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
    }, NOW);
    writeFileSync(join(home, 'pdfs/mobile.pdf'), '%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' };
  });
  bindApplicationsAccount(home, { account: { email: 'jane@example.com' } }, { now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    const profilesDoc = readDocument(home, 'profiles');
    const job = doc.jobs[LEVER_A];
    job.board = 'example';
    job.url = 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd';
    job.workType = 'remote';
    job.status = 'potential';
    job.selectedProfileId = 'mobile';
    job.cvDecision = buildCvDecisionRecord(home, profilesDoc, job, {
      action: 'use',
      cvId: 'cv-1',
      profileId: 'mobile',
      overlapPercent: 90,
      jobTags: ['Mobile', 'Flutter', 'Kotlin'],
      jobTagSource: 'input',
      matchedTags: ['Mobile', 'Flutter', 'Kotlin'],
      matchedSkills: ['Flutter', 'Kotlin'],
      matchedRoles: ['Mobile'],
      missingTags: [],
      missingSkills: [],
    }, NOW);
  });

  setStandardAnswer(home, { topic: 'skill-years', skill: 'Flutter', value: 4 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 3 }, { now: NOW });

  const flutterField = field('How many years of experience do you have with Flutter?', 'number', { key: 'f_fl' });
  const kotlinField = field('How many years of experience do you have with Kotlin?', 'number', { key: 'f_kt' });
  saveForm(home, LEVER_A, {
    source: 'lever',
    formUrl: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd',
    readFrom: 'https://jobs.lever.co/example/6ed76ce8-4156-4b60-b120-403538bd66cd/apply',
    fetchedAt: NOW,
    fields: [flutterField, kotlinField],
    standard: [],
    onScreenOnly: [],
  });
  answerQuestion(home, { jobId: LEVER_A, questionId: kotlinField.questionId, value: 5, scope: 'never' }, { now: NOW });

  const plan = prepareApply(home, LEVER_A, { unattended: true, now: NOW, timeZone: 'UTC' });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  const flPlan = plan.fields.find((f) => f.questionId === flutterField.questionId);
  assert.equal(flPlan.origin, 'standard-answer');
  assert.equal(flPlan.value, 4);
  assert.deepEqual(flPlan.standard, { topic: 'skill-years', country: null, currency: null, skill: 'Flutter' });
  const ktPlan = plan.fields.find((f) => f.questionId === kotlinField.questionId);
  assert.equal(ktPlan.origin, 'question-bank');
  assert.equal(ktPlan.value, 5);
});
