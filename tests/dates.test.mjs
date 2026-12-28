import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeStartDate,
  datesMatchOnScreen,
  formatDateForInput,
  formatYmd,
  hasDateHintText,
  isStartOrAvailabilityDateQuestion,
  isValidYmd,
  parseDateAnswer,
  parseDateFormat,
} from '../scripts/lib/dates.mjs';
import {
  answerQuestion,
  questionIdFor,
  resolveField,
  saveForm,
} from '../scripts/lib/questions.mjs';
import {
  applySettings,
  buildStatus,
  clearStartDateSetting,
  setStartDateSetting,
  startDateSettings,
} from '../scripts/lib/settings.mjs';
import { initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

function runCli(home, args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser' },
  });
}

test('parseDateFormat and hasDateHintText parse placeholder and hint formats', () => {
  assert.deepEqual(parseDateFormat('mm/dd/yyyy'), {
    order: 'MDY',
    sep: '/',
    padMonth: true,
    padDay: true,
    yearDigits: 4,
    template: 'mm/dd/yyyy',
  });
  assert.deepEqual(parseDateFormat('dd/mm/yyyy'), {
    order: 'DMY',
    sep: '/',
    padMonth: true,
    padDay: true,
    yearDigits: 4,
    template: 'dd/mm/yyyy',
  });
  assert.deepEqual(parseDateFormat('yyyy-mm-dd'), {
    order: 'YMD',
    sep: '-',
    padMonth: true,
    padDay: true,
    yearDigits: 4,
    template: 'yyyy-mm-dd',
  });
  assert.deepEqual(parseDateFormat('m/d/yyyy'), {
    order: 'MDY',
    sep: '/',
    padMonth: false,
    padDay: false,
    yearDigits: 4,
    template: 'm/d/yyyy',
  });
  assert.deepEqual(parseDateFormat('dd.mm.yyyy'), {
    order: 'DMY',
    sep: '.',
    padMonth: true,
    padDay: true,
    yearDigits: 4,
    template: 'dd.mm.yyyy',
  });
  assert.equal(parseDateFormat('e.g. mm/dd/yyyy')?.order, 'MDY');
  assert.equal(parseDateFormat('(dd/mm/yyyy)')?.order, 'DMY');
  assert.equal(parseDateFormat(''), null);
  assert.equal(parseDateFormat('Enter your answer'), null);

  assert.equal(hasDateHintText('mm/dd/yyyy'), true);
  assert.equal(hasDateHintText('Please select a date'), true);
  assert.equal(hasDateHintText('Enter a date in the box'), true);
  assert.equal(hasDateHintText('Your phone number'), false);
});

test('isValidYmd, formatYmd, and parseDateAnswer validate and normalize dates safely', () => {
  assert.equal(isValidYmd(2027, 1, 15), true);
  assert.equal(isValidYmd(2024, 2, 29), true);
  assert.equal(isValidYmd(2027, 2, 29), false);
  assert.equal(isValidYmd(2027, 4, 31), false);
  assert.equal(formatYmd(2027, 1, 5), '2027-01-05');

  assert.equal(parseDateAnswer('2027-01-15'), '2027-01-15');
  assert.equal(parseDateAnswer('01/15/2027'), '2027-01-15');
  assert.equal(parseDateAnswer('1/15/2027'), '2027-01-15');
  assert.equal(parseDateAnswer('15/01/2027'), '2027-01-15');
  assert.equal(parseDateAnswer('15 January 2027'), '2027-01-15');
  assert.equal(parseDateAnswer('January 15, 2027'), '2027-01-15');
  assert.equal(parseDateAnswer('Jan 15, 2027'), '2027-01-15');

  assert.equal(parseDateAnswer('03/04/2027'), null);
  assert.equal(parseDateAnswer('03/04/2027', { placeholder: 'mm/dd/yyyy' }), '2027-03-04');
  assert.equal(parseDateAnswer('03/04/2027', { placeholder: 'dd/mm/yyyy' }), '2027-04-03');
  assert.equal(parseDateAnswer('15/01/2027', { placeholder: 'mm/dd/yyyy', strictOrder: true }), null);

  assert.equal(parseDateAnswer('2 weeks notice'), null);
  assert.equal(parseDateAnswer('2'), null);
  assert.equal(parseDateAnswer('ASAP'), null);
  assert.equal(parseDateAnswer('2027-02-29'), null);
  assert.equal(parseDateAnswer('2027-04-31'), null);
  assert.equal(parseDateAnswer('13/15/2027'), null);
  assert.equal(parseDateAnswer(''), null);
  assert.equal(parseDateAnswer(20270115), null);
});

test('formatDateForInput and datesMatchOnScreen enforce placeholder order and day > 12 rule', () => {
  assert.deepEqual(formatDateForInput('2027-01-15', { placeholder: 'mm/dd/yyyy' }), {
    ok: true,
    text: '01/15/2027',
    order: 'MDY',
  });
  assert.deepEqual(formatDateForInput('2027-01-05', { placeholder: 'dd/mm/yyyy' }), {
    ok: true,
    text: '05/01/2027',
    order: 'DMY',
  });
  assert.deepEqual(formatDateForInput('2027-01-05', { placeholder: 'yyyy-mm-dd' }), {
    ok: true,
    text: '2027-01-05',
    order: 'YMD',
  });
  assert.deepEqual(formatDateForInput('2027-01-05', { inputType: 'date' }), {
    ok: true,
    text: '2027-01-05',
    order: 'YMD',
  });
  assert.deepEqual(formatDateForInput('2027-01-15', { placeholder: '' }), {
    ok: true,
    text: '01/15/2027',
    order: 'MDY-unambiguous-day',
  });
  const noOrder = formatDateForInput('2027-01-05', { placeholder: '' });
  assert.equal(noOrder.ok, false);
  assert.equal(noOrder.reason, 'no-date-order');

  assert.equal(datesMatchOnScreen('1/15/2027', '2027-01-15', { placeholder: 'mm/dd/yyyy' }), true);
  assert.equal(datesMatchOnScreen('01/15/2027', '2027-01-15', { placeholder: 'mm/dd/yyyy' }), true);
  assert.equal(datesMatchOnScreen('2', '2027-01-15', { placeholder: 'mm/dd/yyyy' }), false);
  assert.equal(datesMatchOnScreen('01/16/2027', '2027-01-15', { placeholder: 'mm/dd/yyyy' }), false);
  assert.equal(datesMatchOnScreen('01/05/2027', '2027-01-05', { placeholder: 'dd/mm/yyyy' }), false);
  assert.equal(datesMatchOnScreen('05/01/2027', '2027-01-05', { placeholder: 'dd/mm/yyyy' }), true);
  assert.equal(datesMatchOnScreen('2027-01-05', '2027-01-05', { inputType: 'date' }), true);
  assert.equal(datesMatchOnScreen('01/05/2027', '2027-01-05', { inputType: 'date' }), false);
});

test('computeStartDate handles weekdays, weekend-to-Monday, and timezone local boundaries', () => {
  // 2027-01-04 is Monday in UTC and Asia/Ho_Chi_Minh
  // +14 days = 2027-01-18 (Monday)
  assert.equal(computeStartDate({ daysAfterApplying: 14, weekendToMonday: true }, { now: '2027-01-04T09:00:00Z', timeZone: 'UTC' }), '2027-01-18');
  // 2027-01-02 is Saturday; +14 days = 2027-01-16 (Saturday) -> Monday 2027-01-18
  assert.equal(computeStartDate({ daysAfterApplying: 14, weekendToMonday: true }, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' }), '2027-01-18');
  // 2027-01-03 is Sunday; +14 days = 2027-01-17 (Sunday) -> Monday 2027-01-18
  assert.equal(computeStartDate({ daysAfterApplying: 14, weekendToMonday: true }, { now: '2027-01-03T09:00:00Z', timeZone: 'UTC' }), '2027-01-18');
  // weekendToMonday: false keeps Saturday
  assert.equal(computeStartDate({ daysAfterApplying: 14, weekendToMonday: false }, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' }), '2027-01-16');
  // Local date boundary: 2027-01-01T20:00:00Z is already 2027-01-02 (Saturday) in Asia/Ho_Chi_Minh (+07:00)
  assert.equal(computeStartDate({ daysAfterApplying: 14, weekendToMonday: true }, { now: '2027-01-01T20:00:00Z', timeZone: 'Asia/Ho_Chi_Minh' }), '2027-01-18');
});

test('isStartOrAvailabilityDateQuestion enforces strict denylist and positive allowlist', () => {
  assert.equal(isStartOrAvailabilityDateQuestion('Date Available'), true);
  assert.equal(isStartOrAvailabilityDateQuestion('Earliest start date'), true);
  assert.equal(isStartOrAvailabilityDateQuestion('When can you start?'), true);
  assert.equal(isStartOrAvailabilityDateQuestion('Available to start'), true);
  assert.equal(isStartOrAvailabilityDateQuestion('Preferred start date'), true);

  assert.equal(isStartOrAvailabilityDateQuestion('Date of birth'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('DOB'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Graduation date'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Previous employment start date'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Last day worked'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Visa expiration date'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Available for interview'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Date'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('End date'), false);
  assert.equal(isStartOrAvailabilityDateQuestion('Event date'), false);
});

test('settings.mjs and CLI apply start-date manage config.apply.startDate safely', () => {
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-start-date-'));
  try {
    initHome(home);
    const initialStatus = buildStatus({ home, config: readDocument(home, 'config'), profiles: readDocument(home, 'profiles'), agentBrowserVersion: '0.20.0', browserProfileExists: true, fileExists: () => true });
    assert.deepEqual(initialStatus.apply.startDate, {
      on: false,
      daysAfterApplying: null,
      weekendToMonday: false,
      updatedAt: null,
    });
    assert.equal(startDateSettings(readDocument(home, 'config')), null);

    const getOff = runCli(home, ['apply', 'start-date']);
    assert.equal(getOff.status, 0);
    assert.equal(JSON.parse(getOff.stdout).startDate.on, false);

    const set14 = runCli(home, ['apply', 'start-date', 'set', '14']);
    assert.equal(set14.status, 0);
    const parsed14 = JSON.parse(set14.stdout);
    assert.equal(parsed14.startDate.on, true);
    assert.equal(parsed14.startDate.daysAfterApplying, 14);
    assert.equal(parsed14.startDate.weekendToMonday, true);

    const getOn = runCli(home, ['apply', 'start-date']);
    assert.equal(getOn.status, 0);
    assert.equal(JSON.parse(getOn.stdout).startDate.daysAfterApplying, 14);

    const setStdin = runCli(home, ['apply', 'start-date', 'set'], JSON.stringify({ daysAfterApplying: 7, weekendToMonday: false }));
    assert.equal(setStdin.status, 0);
    const parsedStdin = JSON.parse(setStdin.stdout);
    assert.equal(parsedStdin.startDate.daysAfterApplying, 7);
    assert.equal(parsedStdin.startDate.weekendToMonday, false);

    const bad = runCli(home, ['apply', 'start-date', 'set', '-1']);
    assert.notEqual(bad.status, 0);
    const tooLarge = runCli(home, ['apply', 'start-date', 'set', '400']);
    assert.notEqual(tooLarge.status, 0);

    const turnedOff = runCli(home, ['apply', 'start-date', 'off']);
    assert.equal(turnedOff.status, 0);
    assert.equal(JSON.parse(turnedOff.stdout).startDate.on, false);
    assert.equal(JSON.parse(turnedOff.stdout).wasOn, true);

    const cfg = readDocument(home, 'config');
    setStartDateSetting(cfg, { daysAfterApplying: 10, weekendToMonday: true }, '2027-01-04T09:00:00Z');
    assert.equal(applySettings(cfg).startDate.daysAfterApplying, 10);
    clearStartDateSetting(cfg);
    assert.equal(applySettings(cfg).startDate, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('questions.mjs date validation, legacy answer compatibility, startDateSetting precedence, and denylist', () => {
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-questions-date-'));
  try {
    initHome(home);
    const jobId = 'linkedin:999000111';
    const otherJobId = 'linkedin:999000222';
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId] = {
        id: jobId,
        source: 'linkedin',
        sourceId: '999000111',
        title: 'Engineer',
        company: 'Acme',
        url: 'https://www.linkedin.com/jobs/view/999000111/',
        status: 'shortlisted',
      };
      doc.jobs[otherJobId] = {
        id: otherJobId,
        source: 'linkedin',
        sourceId: '999000222',
        title: 'Engineer 2',
        company: 'Beta',
        url: 'https://www.linkedin.com/jobs/view/999000222/',
        status: 'shortlisted',
      };
      return doc;
    });

    const qAvailId = questionIdFor('Date Available');
    const qDobId = questionIdFor('Date of birth');
    const qGradId = questionIdFor('Graduation date');
    const fieldAvail = {
      fieldKey: 'li-100001',
      questionId: qAvailId,
      label: 'Date Available',
      kind: 'date',
      required: true,
      multiline: false,
      placeholder: 'mm/dd/yyyy',
      options: [],
    };
    const fieldDob = {
      fieldKey: 'li-100002',
      questionId: qDobId,
      label: 'Date of birth',
      kind: 'date',
      required: true,
      multiline: false,
      placeholder: 'mm/dd/yyyy',
      options: [],
    };
    const fieldGrad = {
      fieldKey: 'li-100003',
      questionId: qGradId,
      label: 'Graduation date',
      kind: 'date',
      required: false,
      multiline: false,
      placeholder: 'mm/dd/yyyy',
      options: [],
    };

    saveForm(home, jobId, {
      source: 'linkedin',
      fields: [fieldAvail, fieldDob, fieldGrad],
      standard: [],
      onScreenOnly: [],
    });

    // Rejects non-date text in answerQuestion
    assert.throws(
      () => answerQuestion(home, { jobId, questionId: qAvailId, value: '2 weeks notice' }),
      /YYYY-MM-DD/,
    );

    // Accepts legacy format and saves canonical YYYY-MM-DD with scope 'never'
    const saved = answerQuestion(home, { jobId, questionId: qAvailId, value: '01/15/2027' });
    assert.equal(saved.saved.value, '2027-01-15');
    assert.equal(saved.saved.scope, 'never');

    // Legacy text answer '01/15/2027' for same job resolves as '2027-01-15'
    const legacyBank = [
      {
        id: qAvailId,
        text: 'Date Available',
        answers: [{ value: '01/15/2027', kind: 'text', scope: 'never', jobId, savedAt: '2027-01-01T00:00:00Z' }],
      },
    ];
    const resolvedLegacy = resolveField({
      bank: legacyBank,
      field: fieldAvail,
      job: { id: jobId, location: null },
      startDateSetting: { daysAfterApplying: 14, weekendToMonday: true, updatedAt: '2027-01-04T00:00:00Z' },
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedLegacy.answer.state, 'saved');
    assert.equal(resolvedLegacy.answer.value, '2027-01-15');

    // Concrete calendar date on another job is NOT reused globally
    const resolvedOther = resolveField({
      bank: legacyBank,
      field: fieldAvail,
      job: { id: otherJobId, location: null },
      startDateSetting: null,
    });
    assert.equal(resolvedOther.answer.state, 'ask');

    // Incompatible job-specific text answer ('2 weeks notice') stops with date-value-required even when startDateSetting is on
    const badTextBank = [
      {
        id: qAvailId,
        text: 'Date Available',
        answers: [{ value: '2 weeks notice', kind: 'text', scope: 'never', jobId, savedAt: '2027-01-01T00:00:00Z' }],
      },
    ];
    const resolvedBad = resolveField({
      bank: badTextBank,
      field: fieldAvail,
      job: { id: jobId, location: null },
      startDateSetting: { daysAfterApplying: 14, weekendToMonday: true, updatedAt: '2027-01-04T00:00:00Z' },
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedBad.answer.state, 'ask');
    assert.equal(resolvedBad.answer.reason, 'date-value-required');

    // With no job answer, startDateSetting fills kind='date' start/availability question ONLY
    const startSetting = { daysAfterApplying: 14, weekendToMonday: true, updatedAt: '2027-01-04T00:00:00Z' };
    const resolvedStart = resolveField({
      bank: [],
      field: fieldAvail,
      job: { id: jobId, location: null },
      startDateSetting: startSetting,
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedStart.answer.state, 'saved');
    assert.equal(resolvedStart.answer.value, '2027-01-18');
    assert.equal(resolvedStart.answer.origin, 'start-date-setting');

    // Never fills kind='text'
    const resolvedText = resolveField({
      bank: [],
      field: { ...fieldAvail, kind: 'text' },
      job: { id: jobId, location: null },
      startDateSetting: startSetting,
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedText.answer.state, 'ask');

    // Never fills birth or graduation date
    const resolvedDob = resolveField({
      bank: [],
      field: fieldDob,
      job: { id: jobId, location: null },
      startDateSetting: startSetting,
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedDob.answer.state, 'ask');

    const resolvedGrad = resolveField({
      bank: [],
      field: fieldGrad,
      job: { id: jobId, location: null },
      startDateSetting: startSetting,
      now: '2027-01-04T09:00:00Z',
      timeZone: 'UTC',
    });
    assert.equal(resolvedGrad.answer.state, 'ask');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
