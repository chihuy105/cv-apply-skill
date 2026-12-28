import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { FORM_PROFILE_DIR, FORM_UPLOAD_DIR, MAX_TRACE_CALLS, READ_SCRIPT, createFormBrowser, fillScript, guardScript, scrubBrowserText, selectScript, stagePdf } from '../scripts/lib/form-browser.mjs';
import { BrowserError } from '../scripts/lib/discover.mjs';
import {
  FormStop,
  NUMBER_FILL_REFUSAL,
  SENSITIVE_TEXT,
  choosePlace,
  compareField,
  controlsFor,
  fieldSelector,
  formPage,
  guardVerdict,
  pageStop,
  placeQuestion,
  placeSearches,
  readAshbyField,
  readField,
  resolvePlaceTarget,
  revealedField,
  screenHash,
  submitOutcome,
  unplannedAshbyEntries,
  unplannedControls,
  urlVerdict,
  validateSnapshot,
} from '../scripts/lib/form-page.mjs';
import { parseAshbyForm, parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { questionIdFor } from '../scripts/lib/questions.mjs';
import { UserError, browserSessions, initHome, updateDocument } from '../scripts/lib/store.mjs';

const greenhouseFixture = readFileSync(new URL('./fixtures/greenhouse-form.html', import.meta.url), 'utf8');
const leverFixture = readFileSync(new URL('./fixtures/lever-form.html', import.meta.url), 'utf8');
const ashbyFixture = readFileSync(new URL('./fixtures/ashby-form.html', import.meta.url), 'utf8');
const greenhouseConfirmationFixture = readFileSync(new URL('./fixtures/greenhouse-confirmation.html', import.meta.url), 'utf8');
const leverThanksFixture = readFileSync(new URL('./fixtures/lever-thanks.html', import.meta.url), 'utf8');
const greenhouseLocationRead = JSON.parse(readFileSync(new URL('./fixtures/greenhouse-location-read.json', import.meta.url), 'utf8'));
const greenhouseCheckboxRead = JSON.parse(readFileSync(new URL('./fixtures/greenhouse-checkbox-read.json', import.meta.url), 'utf8'));
const probe = spawnSync('agent-browser', ['--version'], { encoding: 'utf8' });
const hasAgentBrowser = !probe.error && probe.status === 0;
const execFileAsync = promisify(execFile);

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-form-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function emptySnapshot(overrides = {}) {
  return validateSnapshot({
    url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002',
    title: 'Job Application',
    text: 'Apply for this job',
    form: { found: true, id: 'application-form' },
    controls: [],
    menuOptions: [],
    iframes: [],
    alerts: [],
    sensitiveInputs: 0,
    submit: { present: true, visible: true, disabled: false, text: 'Submit application' },
    resume: { working: false, success: false, failure: false },
    ...overrides,
  });
}

test('formPage validates Greenhouse and Lever URLs and checks allowed hosts and paths', () => {
  const ghPage = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'GitLab' });
  assert.equal(ghPage.source, 'greenhouse');
  assert.equal(ghPage.url, 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002');
  assert.equal(ghPage.resumeSelector, '[id="resume"]');
  assert.equal(ghPage.check('https://job-boards.greenhouse.io/gitlab/jobs/8955474002'), null);
  assert.equal(ghPage.check('https://job-boards.greenhouse.io/gitlab/jobs/8955474002/'), null);
  assert.equal(ghPage.check('https://boards.greenhouse.io/gitlab/jobs/8955474002?gh_jid=1'), null);
  assert.match(ghPage.check('https://job-boards.greenhouse.io/gitlab/jobs/9999999999'), /left the job's form page/);
  assert.match(ghPage.check('https://evil.example/gitlab/jobs/8955474002'), /https:\/\/evil\.example/);
  assert.match(ghPage.check('http://job-boards.greenhouse.io/gitlab/jobs/8955474002'), /http:\/\/job-boards\.greenhouse\.io/);
  assert.match(ghPage.check('https://job-boards.greenhouse.io/otherboard/jobs/8955474002'), /left the job's form page/);

  assert.throws(
    () => formPage({ source: 'greenhouse', sourceId: 'eu-8955474002', board: 'gitlab' }),
    (err) => err instanceof UserError && /earlier cv-apply/.test(err.message),
  );
  const euPage = formPage({ source: 'greenhouse', sourceId: '4999299101', board: 'IDnow', url: 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101' });
  assert.equal(euPage.url, 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101');
  assert.equal(euPage.check('https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101'), null);
  assert.equal(euPage.checkSubmitted('https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101/confirmation'), null);
  assert.match(euPage.check('https://job-boards.greenhouse.io/idnow/jobs/4999299101'), /https:\/\/job-boards\.greenhouse\.io/);
  assert.match(euPage.check('https://boards.greenhouse.io/idnow/jobs/4999299101'), /left the job's form page/);
  assert.match(euPage.checkSubmitted('https://job-boards.greenhouse.io/idnow/jobs/4999299101/confirmation'), /left the job's own pages/);
  assert.match(ghPage.check('https://job-boards.eu.greenhouse.io/gitlab/jobs/8955474002'), /https:\/\/job-boards\.eu\.greenhouse\.io/);
  assert.equal(formPage({ source: 'greenhouse', sourceId: '4999299101', board: 'idnow', url: 'https://job-boards.greenhouse.io/idnow/jobs/4999299101' }).url, 'https://job-boards.greenhouse.io/idnow/jobs/4999299101');

  const uuid = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  const euLever = formPage({ source: 'lever', url: `https://jobs.eu.lever.co/palantir/${uuid}` });
  assert.equal(euLever.source, 'lever');
  assert.equal(euLever.url, `https://jobs.eu.lever.co/palantir/${uuid}/apply`);
  assert.equal(euLever.resumeSelector, '[name="resume"]');
  assert.equal(euLever.check(`https://jobs.eu.lever.co/palantir/${uuid}/apply`), null);
  assert.match(euLever.check(`https://jobs.eu.lever.co/palantir/00000000-0000-0000-0000-000000000000/apply`), /left the job's form page/);
  assert.match(euLever.check(`https://jobs.eu.lever.co/other/${uuid}/apply`), /left the job's form page/);

  const ashbyPage = formPage({ source: 'ashby', url: 'https://jobs.ashbyhq.com/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2' });
  assert.equal(ashbyPage.source, 'ashby');
  assert.equal(ashbyPage.url, 'https://jobs.ashbyhq.com/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application');
  assert.equal(ashbyPage.resumeSelector, '[id="_systemfield_resume"]');
  assert.equal(ashbyPage.submitSelector, 'button.ashby-application-form-submit-button');
  assert.equal(ashbyPage.confirmationPath, '/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application');
  assert.equal(ashbyPage.check(ashbyPage.url), null);
  assert.equal(ashbyPage.checkSubmitted(ashbyPage.url), null);
  assert.match(ashbyPage.check('https://evil.example/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application'), /left the job's form page/);
  assert.throws(
    () => formPage({ source: 'linkedin', sourceId: '123456' }),
    (err) => err instanceof UserError && /Greenhouse, Lever and Ashby/.test(err.message),
  );
});

test('guardVerdict enforces sensitive, target-count, click, fill and upload rules', () => {
  assert.match(guardVerdict({ count: 0 }, 'fill', { text: 'a' }), /matches 0 elements/);
  assert.match(guardVerdict({ count: 2 }, 'click'), /matches 2 elements/);

  const base = { count: 1, tag: 'input', type: 'text', id: '', name: '', autocomplete: '', ariaLabel: '', label: '', text: '', multiline: false, submitLike: false, reactSelectPart: false };
  for (const sensitive of [
    { ...base, type: 'password' },
    { ...base, autocomplete: 'one-time-code' },
    { ...base, label: 'Verification code' },
    { ...base, text: 'Sign in with Google', tag: 'button', reactSelectPart: true },
  ]) {
    assert.match(guardVerdict(sensitive, 'fill', { text: '1234' }), /sign-in, password or verification/);
    assert.match(guardVerdict(sensitive, 'click'), /sign-in, password or verification/);
  }

  assert.match(guardVerdict({ ...base, tag: 'button', reactSelectPart: false }, 'click'), /only parts of a dropdown/);
  assert.match(guardVerdict({ ...base, tag: 'div', reactSelectPart: true, submitLike: true }, 'click'), /only parts of a dropdown/);
  assert.match(guardVerdict({ ...base, tag: 'a', submitLike: true }, 'click'), /only parts of a dropdown/);
  assert.equal(guardVerdict({ ...base, tag: 'div', role: 'option', reactSelectPart: true, submitLike: false }, 'click'), null);

  assert.match(guardVerdict(base, 'fill', { text: 'line1\nline2' }), /multi-line value/);
  assert.equal(guardVerdict({ ...base, tag: 'textarea', multiline: true }, 'fill', { text: 'line1\nline2' }), null);

  assert.equal(guardVerdict({ ...base, type: 'file' }, 'upload'), null);
  assert.match(guardVerdict({ ...base, type: 'text' }, 'upload'), /not a file input/);
});

test('SENSITIVE_TEXT matches sign-in words only as whole words', () => {
  for (const harmless of [
    'Describe your experience designing APIs',
    'Are you open to a signing bonus?',
    'assigning tasks',
    'product catalog in Spanish',
    'This is a one time relocation',
    'Passport country',
  ]) {
    assert.equal(SENSITIVE_TEXT.test(harmless), false, harmless);
  }
  for (const sensitive of [
    'Password',
    'Passcode',
    'Please sign in',
    'Sign-in email',
    'Login',
    'Log in with Google',
    'One-time code',
    'Enter the OTP',
    'Verification code',
    'Security code',
    'Create an account',
    'Single sign on',
  ]) {
    assert.equal(SENSITIVE_TEXT.test(sensitive), true, sensitive);
  }
  assert.equal(guardVerdict({ count: 1, tag: 'input', type: 'text', label: 'Are you open to a signing bonus?' }, 'fill', { text: 'Yes' }), null);
});

test('pageStop classifies host, sign-in, human check, applied, closed and no-form in order', () => {
  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });

  assert.equal(pageStop(emptySnapshot(), page), null);

  const anchorOnly = emptySnapshot({
    iframes: [{ host: 'www.google.com', path: '/recaptcha/enterprise/anchor', width: 256, height: 60, visible: true }],
  });
  assert.equal(pageStop(anchorOnly, page), null);

  const bframe = emptySnapshot({
    iframes: [{ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true }],
  });
  assert.equal(pageStop(bframe, page)?.kind, 'check');

  const hcaptcha = emptySnapshot({
    iframes: [{ host: 'newassets.hcaptcha.com', path: '/captcha/v1/challenge', width: 400, height: 500, visible: true }],
  });
  assert.equal(pageStop(hcaptcha, page)?.kind, 'check');

  const signIn = emptySnapshot({ sensitiveInputs: 1 });
  assert.equal(pageStop(signIn, page)?.kind, 'sign-in');

  const applied = emptySnapshot({ text: 'Thank you. You have already applied for this position.' });
  assert.equal(pageStop(applied, page)?.kind, 'applied');

  const closed = emptySnapshot({ text: 'Sorry, this company is no longer accepting applications.' });
  assert.equal(pageStop(closed, page)?.kind, 'closed');

  const noForm = emptySnapshot({ form: { found: false, id: '' } });
  assert.equal(pageStop(noForm, page)?.kind, 'no-form');

  const offHost = emptySnapshot({
    url: 'https://accounts.example.com/login',
    sensitiveInputs: 1,
    form: { found: false, id: '' },
  });
  assert.equal(pageStop(offHost, page)?.kind, 'host');
});

test('readField and compareField handle every control kind, visibility and tolerance', () => {
  const snapshot = emptySnapshot({
    text: 'Resume uploaded: ada-cv.pdf',
    controls: [
      { tag: 'input', type: 'text', id: 'first_name', name: 'first_name', visible: true, value: '  Ada   Lovelace ' },
      { tag: 'input', type: 'text', id: 'location', name: 'location', visible: true, value: 'Remote, Canada, North America' },
      { tag: 'input', type: 'text', id: 'q_combo', name: '', visible: true, combobox: true, selected: ['Yes'] },
      { tag: 'select', type: 'select', id: 'q_select', name: 'q_select', visible: true, options: ['A', 'B'], selected: ['B'] },
      { tag: 'input', type: 'radio', id: '', name: 'q_radio', visible: true, value: 'Yes', checked: false },
      { tag: 'input', type: 'radio', id: '', name: 'q_radio', visible: true, value: 'No', checked: true },
      { tag: 'input', type: 'checkbox', id: '', name: 'q_multi', visible: true, value: 'English', checked: true },
      { tag: 'input', type: 'checkbox', id: '', name: 'q_multi', visible: true, value: 'French', checked: false },
      { tag: 'input', type: 'checkbox', id: '', name: 'q_multi', visible: true, value: 'German', checked: true },
      { tag: 'input', type: 'checkbox', id: 'q_single_cb', name: 'q_single_cb', visible: true, value: 'yes', checked: false },
      { tag: 'input', type: 'text', id: 'q_one_opt', name: '', visible: true, combobox: true, selected: ['I agree'] },
      { tag: 'input', type: 'text', id: 'q_empty', name: '', visible: true, value: 'unexpected' },
      { tag: 'input', type: 'text', id: 'q_hidden', name: '', visible: false, value: 'secret' },
      { tag: 'input', type: 'file', id: 'resume', name: 'resume', visible: false, files: ['ada-cv.pdf'] },
      { tag: 'input', type: 'file', id: 'resume_text_fallback', name: 'resume_text_fallback', visible: false, files: [] },
    ],
  });

  const textField = { fieldKey: 'first_name', label: 'First Name', kind: 'text', value: 'Ada Lovelace' };
  const textRead = readField(textField, controlsFor(snapshot, 'greenhouse', 'first_name'), { snapshot });
  assert.equal(textRead.present, true);
  assert.equal(compareField(textField, textRead), null);
  assert.match(compareField({ ...textField, value: 'Grace Hopper' }, textRead), /First Name.*Ada Lovelace.*Grace Hopper/);

  const locField = { fieldKey: 'location', label: 'Location', kind: 'text', origin: 'applicant', value: 'Remote, Canada' };
  const locRead = readField(locField, controlsFor(snapshot, 'greenhouse', 'location'), { snapshot });
  assert.equal(compareField(locField, locRead, { applicantLocation: 'Remote, Canada' }), null);

  const comboField = { fieldKey: 'q_combo', label: 'US?', kind: 'yes-no', value: 'Yes' };
  assert.equal(compareField(comboField, readField(comboField, controlsFor(snapshot, 'greenhouse', 'q_combo'), { snapshot })), null);

  const selectField = { fieldKey: 'q_select', label: 'Pick', kind: 'single-choice', value: 'B' };
  assert.equal(compareField(selectField, readField(selectField, controlsFor(snapshot, 'lever', 'q_select'), { snapshot })), null);

  const radioField = { fieldKey: 'q_radio', label: 'Authorized?', kind: 'yes-no', value: 'No' };
  assert.equal(compareField(radioField, readField(radioField, controlsFor(snapshot, 'lever', 'q_radio'), { snapshot })), null);

  const multiField = { fieldKey: 'q_multi', label: 'Languages', kind: 'multi-choice', value: ['German', 'English'] };
  assert.equal(compareField(multiField, readField(multiField, controlsFor(snapshot, 'lever', 'q_multi'), { snapshot })), null);

  const singleCbField = { fieldKey: 'q_single_cb', label: 'Agree', kind: 'checkbox', value: false };
  const singleCbRead = readField(singleCbField, controlsFor(snapshot, 'greenhouse', 'q_single_cb'), { snapshot });
  assert.equal(singleCbRead.onScreen, false);
  assert.equal(compareField(singleCbField, singleCbRead), null);

  const oneOptField = { fieldKey: 'q_one_opt', label: 'Consent', kind: 'checkbox', value: true };
  const oneOptRead = readField(oneOptField, controlsFor(snapshot, 'greenhouse', 'q_one_opt'), { snapshot, options: ['I agree'] });
  assert.deepEqual(oneOptRead.onScreen, ['I agree']);
  assert.equal(compareField(oneOptField, oneOptRead, { options: ['I agree'] }), null);

  const leftEmptyField = { fieldKey: 'q_empty', label: 'Optional', kind: 'text', value: null };
  assert.match(compareField(leftEmptyField, readField(leftEmptyField, controlsFor(snapshot, 'greenhouse', 'q_empty'), { snapshot })), /leaves it empty/);

  const resumeField = { fieldKey: 'resume', label: 'Resume', kind: 'file', value: 'ada-cv.pdf' };
  const resumeRead = readField(resumeField, controlsFor(snapshot, 'greenhouse', 'resume'), { snapshot, pdfName: 'ada-cv.pdf' });
  assert.equal(resumeRead.present, true);
  assert.equal(resumeRead.onScreen, 'ada-cv.pdf');
  assert.equal(compareField(resumeField, resumeRead), null);

  const resumeTextRead = readField(resumeField, controlsFor(snapshot, 'greenhouse', 'resume_text_fallback'), { snapshot, pdfName: 'ada-cv.pdf' });
  assert.equal(resumeTextRead.present, true);
  assert.equal(resumeTextRead.onScreen, 'ada-cv.pdf');

  const ghPending = emptySnapshot({
    text: 'ada-cv.pdf',
    controls: [{ tag: 'input', type: 'file', id: 'resume', name: 'resume', visible: false, files: ['ada-cv.pdf'] }],
    resume: { working: false, success: false, failure: false, group: true, fieldText: 'Resume/CV* Attach Enter manually', uploaderReady: true },
  });
  assert.equal(readField(resumeField, controlsFor(ghPending, 'greenhouse', 'resume'), { snapshot: ghPending, pdfName: 'ada-cv.pdf', source: 'greenhouse' }).onScreen, null);
  const ghAttached = emptySnapshot({ resume: { working: false, success: false, failure: false, group: true, fieldText: 'Resume/CV* ada-cv.pdf', uploaderReady: true } });
  const ghAttachedRead = readField(resumeField, [], { snapshot: ghAttached, pdfName: 'ada-cv.pdf', source: 'greenhouse' });
  assert.equal(ghAttachedRead.present, true);
  assert.equal(ghAttachedRead.onScreen, 'ada-cv.pdf');
  assert.equal(readField(resumeField, controlsFor(snapshot, 'greenhouse', 'resume'), { snapshot, pdfName: 'ada-cv.pdf', source: 'greenhouse' }).onScreen, 'ada-cv.pdf');

  assert.equal(readField(textField, controlsFor(snapshot, 'greenhouse', 'does_not_exist'), { snapshot }).present, false);
  assert.equal(readField(textField, controlsFor(snapshot, 'greenhouse', 'q_hidden'), { snapshot }).present, false);
  assert.equal(fieldSelector('greenhouse', 'first_name,extra'), '[id="first_name"]');
  assert.equal(fieldSelector('lever', 'cards[1][field0]', 'Yes'), '[name="cards[1][field0]"][value="Yes"]');
});

test('a saved Greenhouse page read maps the location field to its candidate-location place picker', () => {
  const snapshot = validateSnapshot(structuredClone(greenhouseLocationRead));
  const controls = controlsFor(snapshot, 'greenhouse', 'location');
  assert.equal(controls.length, 1);
  assert.equal(controls[0].id, 'candidate-location');
  assert.equal(controls[0].combobox, true);
  assert.equal(controls[0].required, true);

  const field = { fieldKey: 'location', label: 'Location', kind: 'text', origin: 'applicant', value: 'London, England, United Kingdom' };
  const read = readField(field, controls, { snapshot, source: 'greenhouse' });
  assert.deepEqual(read, { present: true, onScreen: 'London, England, United Kingdom' });
  assert.equal(compareField(field, read, { applicantLocation: field.value }), null);
  assert.match(compareField({ ...field, value: 'London, Ontario, Canada' }, read, { applicantLocation: 'London, Ontario, Canada' }), /"Location" shows "London, England, United Kingdom"/);

  const known = new Set(['first_name', 'last_name', 'preferred_name', 'email', 'phone', 'location', 'resume', 'resume_text', 'cover_letter', 'cover_letter_text', 'question_31032358002', 'question_31032359002', 'question_32181260002', 'question_32184243002']);
  assert.deepEqual(unplannedControls(snapshot, 'greenhouse', known), []);
  const withoutLocation = new Set([...known].filter((key) => key !== 'location'));
  assert.equal(unplannedControls(snapshot, 'greenhouse', withoutLocation).some((entry) => entry.key === 'candidate-location'), true);
});

test('a saved Greenhouse page read maps a checkbox-list question to its checkboxes by name and label', () => {
  const snapshot = validateSnapshot(structuredClone(greenhouseCheckboxRead));
  const key = 'question_38697187002[]';
  const labels = ['TikTok', 'Meta / Instagram / Facebook', 'WhatNot', 'YouTube', 'Other', 'None'];
  const controls = controlsFor(snapshot, 'greenhouse', key);
  assert.deepEqual(controls.map((control) => control.label), labels);
  assert.equal(controls.every((control) => control.type === 'checkbox' && control.id.startsWith(`${key}_`)), true);

  const field = { fieldKey: key, label: 'Do you have experience in the Creator Economy beyond Twitch?', kind: 'multi-choice', origin: 'question-bank', value: ['None'] };
  const empty = readField(field, controls, { snapshot, options: labels, source: 'greenhouse' });
  assert.deepEqual(empty, { present: true, onScreen: [] });
  assert.match(compareField(field, empty), /shows \[\] but the plan says \["None"\]/);

  const checked = validateSnapshot(structuredClone(greenhouseCheckboxRead));
  checked.controls.find((control) => control.name === key && control.label === 'None').checked = true;
  const read = readField(field, controlsFor(checked, 'greenhouse', key), { snapshot: checked, options: labels, source: 'greenhouse' });
  assert.deepEqual(read, { present: true, onScreen: ['None'] });
  assert.equal(compareField(field, read), null);

  const group = (known) => unplannedControls(snapshot, 'greenhouse', known).filter((entry) => entry.key.startsWith('question_38697187002')).map(({ key: entryKey, kind, options, required, empty: isEmpty }) => ({ key: entryKey, kind, options, required, empty: isEmpty }));
  assert.deepEqual(group(new Set([key])), []);
  assert.deepEqual(group(new Set()), [{ key, kind: 'multi-choice', options: labels, required: true, empty: true }]);
});

test('an unplanned Greenhouse consent checkbox is grouped by name with no options and stays known by its id', () => {
  const label = `By checking this box, I consent to ${'the collection of my answers '.repeat(10)}`.trim();
  const snapshot = emptySnapshot({ controls: [{ tag: 'input', type: 'checkbox', id: 'gdpr_demographic_data_consent_given_1', name: 'gdpr_demographic_data_consent_given', label, required: true, visible: true, value: '1', checked: false }] });
  const entries = unplannedControls(snapshot, 'greenhouse', new Set());
  assert.deepEqual(entries.map(({ key, kind, options, required }) => ({ key, kind, options, required })), [{ key: 'gdpr_demographic_data_consent_given', kind: 'checkbox', options: [], required: true }]);
  const revealed = revealedField(entries[0]);
  assert.equal(revealed.fieldKey, 'gdpr_demographic_data_consent_given');
  assert.equal(revealed.kind, 'checkbox');
  assert.deepEqual(revealed.options, []);
  assert.deepEqual(unplannedControls(snapshot, 'greenhouse', new Set(['gdpr_demographic_data_consent_given_1'])), []);
  assert.deepEqual(unplannedControls(snapshot, 'greenhouse', new Set(['gdpr_demographic_data_consent_given'])), []);
});

const greenhouseDemographicRead = JSON.parse(readFileSync(new URL('./fixtures/greenhouse-demographic-read.json', import.meta.url), 'utf8'));
const greenhouseDemographicApi = readFileSync(new URL('./fixtures/greenhouse-demographic.json', import.meta.url), 'utf8');
const greenhouseGdprRead = JSON.parse(readFileSync(new URL('./fixtures/greenhouse-gdpr-read.json', import.meta.url), 'utf8'));

test('a saved Dataiku page read matches both Greenhouse GDPR consent boxes and guardVerdict refuses a disabled checkbox', () => {
  const snapshot = validateSnapshot(structuredClone(greenhouseGdprRead));
  const processingControls = controlsFor(snapshot, 'greenhouse', 'gdpr_processing_consent_given');
  assert.deepEqual(processingControls.map((control) => control.id), ['gdpr_processing_consent_given_1']);
  const retentionControls = controlsFor(snapshot, 'greenhouse', 'gdpr_retention_consent_given');
  assert.deepEqual(retentionControls.map((control) => control.id), ['gdpr_retention_consent_given_1']);

  const readRetention = readField(
    { fieldKey: 'gdpr_retention_consent_given', label: 'Retention', kind: 'checkbox', value: null },
    retentionControls,
    { snapshot, options: [], source: 'greenhouse' },
  );
  assert.equal(readRetention.present, true);

  const known = new Set();
  for (const control of snapshot.controls) {
    if (control.name?.startsWith('gdpr_')) continue;
    if (control.id) known.add(control.id);
    if (control.type === 'checkbox' && control.name) known.add(control.name);
  }
  const unplanned = unplannedControls(snapshot, 'greenhouse', known);
  assert.deepEqual(
    unplanned.map(({ key, kind, required }) => ({ key, kind, required })),
    [
      { key: 'gdpr_processing_consent_given', kind: 'checkbox', required: true },
      { key: 'gdpr_retention_consent_given', kind: 'checkbox', required: false },
    ],
  );
  known.add('gdpr_processing_consent_given');
  known.add('gdpr_retention_consent_given');
  assert.deepEqual(unplannedControls(snapshot, 'greenhouse', known), []);

  assert.equal(
    guardVerdict({ count: 1, tag: 'input', type: 'checkbox', visible: true, disabled: true }, 'check'),
    'cv-apply refused to check: the checkbox or radio button is disabled.',
  );
  assert.equal(
    guardVerdict({ count: 1, tag: 'input', type: 'checkbox', visible: true, disabled: false }, 'check'),
    null,
  );
});

test('a saved Discord page read has no required unplanned control once its demographic questions and consent checkbox are planned', () => {
  const snapshot = validateSnapshot(structuredClone(greenhouseDemographicRead));
  const form = parseGreenhouseForm(greenhouseDemographicApi);
  const known = new Set([...form.standard, ...form.fields].flatMap((entry) => String(entry.fieldKey).split(',').map((key) => key.trim())));
  assert.deepEqual(unplannedControls(snapshot, 'greenhouse', known).filter((entry) => entry.required), []);
  for (const field of form.fields.filter((f) => f.block === 'eeoc')) {
    const controls = controlsFor(snapshot, 'greenhouse', field.fieldKey);
    assert.equal(controls.length, 1, field.fieldKey);
    assert.equal(controls[0].combobox, true, field.fieldKey);
  }
  const consentControls = controlsFor(snapshot, 'greenhouse', 'gdpr_demographic_data_consent_given');
  assert.deepEqual(consentControls.map((control) => control.id), ['gdpr_demographic_data_consent_given_1']);
  const read = readField({ fieldKey: 'gdpr_demographic_data_consent_given', label: 'Consent', kind: 'checkbox', value: true }, consentControls, { snapshot, options: [], source: 'greenhouse' });
  assert.deepEqual(read, { present: true, onScreen: false });
});

test('an unplanned Greenhouse checkbox list takes its question text from its legend, not its first option', () => {
  const raw = structuredClone(greenhouseCheckboxRead);
  for (const control of raw.controls) {
    if (control.name === 'question_38697187002[]') control.groupLabel = 'Do you have experience in the Creator Economy beyond Twitch? *';
  }
  const snapshot = validateSnapshot(raw);
  const entry = unplannedControls(snapshot, 'greenhouse', new Set()).find((item) => item.key === 'question_38697187002[]');
  assert.equal(entry.label, 'Do you have experience in the Creator Economy beyond Twitch? *');
  assert.equal(entry.required, true);
  assert.equal(revealedField(entry).label, 'Do you have experience in the Creator Economy beyond Twitch?');
  const single = emptySnapshot({ controls: [{ tag: 'input', type: 'checkbox', id: 'consent_1', name: 'consent', label: 'I agree', groupLabel: 'Consent section', required: true, visible: true, value: '1', checked: false }] });
  assert.equal(unplannedControls(single, 'greenhouse', new Set())[0].label, 'I agree');
});

test('choosePlace picks only a Lever place in the applicant country', () => {
  const rows = (names) => names.map((text, i) => ({ id: `location-${i}`, text, selected: false }));
  assert.equal(choosePlace(rows(['Toronto, ON, CAN']), 'Toronto, Ontario, Canada')?.id, 'location-0');
  assert.equal(choosePlace(rows(['Ho Chi Minh City, Ho Chi Minh, VNM', 'Ho Chi Minh City, VNM']), 'Ho Chi Minh City, Vietnam')?.id, 'location-0');
  assert.equal(choosePlace(rows(['London, ON, CAN', 'London, Greater London, England, GBR']), 'London, Greater London, England, GBR')?.id, 'location-1');
  assert.equal(choosePlace(rows(['London, ON, CAN', 'London, Greater London, England, GBR']), 'London, England, United Kingdom')?.id, 'location-1');
  assert.equal(choosePlace(rows(['London, ON, CAN']), 'London, England, United Kingdom'), null);
  assert.equal(choosePlace(rows(['Toronto, ON, CAN']), 'Toronto, Germany'), null);
  assert.equal(choosePlace(rows(['Toronto, ON, CAN', 'Toronto, OH, USA', 'Toronto, Durham, England, GBR', 'Toronto, IN, USA']), 'Toronto'), null);
  assert.equal(choosePlace(rows(['Toronto, ON, CAN', 'Toronto, OH, USA', 'Toronto, Durham, England, GBR']), 'Toronto, Canada')?.id, 'location-0');
  assert.equal(choosePlace(rows(['Toronto, ON, CAN']), 'Toronto'), null);
  assert.equal(choosePlace(rows(['Canada', 'Cañada, Alicante, Comunidad Valenciana, ESP']), 'Remote, Canada')?.id, 'location-0');
  assert.equal(choosePlace(rows(['Cañada, Alicante, Comunidad Valenciana, ESP', 'Canada']), 'Canada (Remote)')?.id, 'location-1');
  assert.equal(choosePlace(rows(['Toronto, ON, CAN', 'Remote, OR, USA']), 'Remote, Canada'), null);
  assert.equal(choosePlace(rows(['Springfield, IL, USA', 'Springfield, MO, USA']), 'Springfield, USA'), null);
  assert.equal(choosePlace(rows(['Springfield, IL, USA', 'Springfield, MO, USA']), 'Springfield, Missouri, USA')?.id, 'location-1');
  assert.equal(choosePlace(rows(['Paris, TN, USA']), 'Paris, Texas, USA'), null);
  assert.equal(choosePlace(rows(['Denver, CO, USA']), 'Denver, California, USA'), null);
  assert.equal(choosePlace(rows(['Seattle, WA, USA']), 'Remote / US'), null);
  assert.equal(choosePlace(rows(['United States', 'Seattle, WA, USA']), 'Remote / US')?.id, 'location-0');
  assert.equal(choosePlace([], 'Toronto, Ontario, Canada'), null);
});

test('placeSearches and placeQuestion turn the applicant location into Lever searches and a question', () => {
  assert.deepEqual(placeSearches('Remote, Canada'), ['Canada']);
  assert.deepEqual(placeSearches('Canada (Remote)'), ['Canada']);
  assert.deepEqual(placeSearches('Toronto, Ontario, Canada'), ['Toronto, Ontario, Canada', 'Toronto']);
  assert.deepEqual(placeSearches('Remote'), ['Remote']);
  assert.match(placeQuestion('Current location', 'Toronto'), /^"Current location" needs a real place from the site's suggestions, and "Toronto" names no country; ask the user for the city and country they live in, save it as the applicant location/);
  assert.match(placeQuestion('Current location', 'Remote, Canada'), /^"Current location" has no site suggestion for Canada on its own; ask the user which city in Canada they live in/);
  assert.match(placeQuestion('Current location', 'London, England, United Kingdom'), /^"Current location" has no single site suggestion for London in United Kingdom; ask the user which of the suggestions the site shows is where they live/);
});

test('resolvePlaceTarget inherits applicant country/regions only when matching or country-only, and preserves explicit city+country', () => {
  assert.equal(resolvePlaceTarget('Ho Chi Minh City', 'Ho Chi Minh City, Viet Nam'), 'Ho Chi Minh City, Viet Nam');
  assert.equal(resolvePlaceTarget('London', 'London, England, United Kingdom'), 'London, England, United Kingdom');
  assert.equal(resolvePlaceTarget('Ho Chi Minh City', 'Remote, Vietnam'), 'Ho Chi Minh City, Vietnam');
  assert.equal(resolvePlaceTarget('London', 'Ho Chi Minh City, Vietnam'), 'London');
  assert.equal(resolvePlaceTarget('London', 'Testland'), 'London');
  assert.equal(resolvePlaceTarget('London, Canada', 'London, England, United Kingdom'), 'London, Canada');
  assert.equal(resolvePlaceTarget('London, United Kingdom', 'London, England, United Kingdom'), 'London, England, United Kingdom');
});

test('a Lever location counts as filled only when a place suggestion was picked', () => {
  const field = { fieldKey: 'location', label: 'Current location', kind: 'text', origin: 'applicant', value: 'Toronto, Ontario, Canada' };
  const snap = (text, hidden) => ({
    controls: [
      { tag: 'input', type: 'text', id: 'location-input', name: 'location', visible: true, value: text },
      { tag: 'input', type: 'hidden', id: 'selected-location', name: 'selectedLocation', visible: false, value: hidden },
    ],
  });
  const read = (snapshot) => readField(field, controlsFor(snapshot, 'lever', 'location'), { snapshot, source: 'lever' });
  const picked = read(snap('Toronto, ON, CAN', JSON.stringify({ name: 'Toronto, ON, CAN', id: '8ad109e4993f75b443a030d2ec55c492edd9c842' })));
  assert.deepEqual(picked, { present: true, onScreen: 'Toronto, ON, CAN', picked: true });
  assert.equal(compareField(field, picked, { applicantLocation: field.value }), null);
  const typed = read(snap('Toronto, Ontario, Canada', ''));
  assert.equal(typed.picked, false);
  assert.match(compareField(field, typed, { applicantLocation: field.value }), /no place was picked from the site's suggestions/);
  assert.equal(read(snap('', JSON.stringify({ name: '' }))).picked, false);
  const elsewhere = read(snap('London, Greater London, England, GBR', JSON.stringify({ name: 'London, Greater London, England, GBR', id: 'x' })));
  assert.match(compareField(field, elsewhere, { applicantLocation: field.value }), /shows "London, Greater London, England, GBR" but the plan says "Toronto, Ontario, Canada"/);
  const remote = { ...field, value: 'Remote, Canada' };
  const country = read(snap('Canada', JSON.stringify({ name: 'Canada', id: 'c' })));
  assert.equal(compareField(remote, country, { applicantLocation: remote.value }), null);
  const london = { ...field, value: 'London, England, United Kingdom' };
  const lookalike = read(snap('London, ON, CAN', JSON.stringify({ name: 'London, ON, CAN', id: 'l' })));
  assert.match(compareField(london, lookalike, { applicantLocation: london.value }), /shows "London, ON, CAN" but the plan says "London, England, United Kingdom"/);
  const greenhouse = readField(field, [{ tag: 'input', type: 'text', id: 'location', name: 'location', visible: true, value: 'Toronto, Ontario, Canada' }], { snapshot: { controls: [] }, source: 'greenhouse' });
  assert.equal('picked' in greenhouse, false);
  assert.equal(compareField(field, greenhouse, { applicantLocation: field.value }), null);
});

test('guardVerdict lets cv-apply click a Lever place suggestion row', () => {
  assert.equal(guardVerdict({ count: 1, tag: 'div', locationOption: true, submitLike: false }, 'click'), null);
  assert.match(guardVerdict({ count: 1, tag: 'div', locationOption: false, reactSelectPart: false }, 'click'), /clicks only parts of a dropdown/);
  assert.match(guardVerdict({ count: 1, tag: 'div', locationOption: true, submitLike: true }, 'click'), /clicks only parts of a dropdown/);
});

test('unplannedControls and revealedField filter, group and validate discovered fields', () => {
  const snapshot = emptySnapshot({
    controls: [
      { tag: 'input', type: 'text', id: 'first_name', label: 'First Name*', required: true, visible: true, value: 'Ada' },
      { tag: 'input', type: 'text', id: 'country', label: 'Country', visible: true, combobox: true },
      { tag: 'input', type: 'text', id: 'hidden_ctrl', label: 'Hidden', visible: false },
      { tag: 'input', type: 'text', id: 'aria_ctrl', label: 'Aria Hidden', visible: true, ariaHidden: true },
      { tag: 'input', type: 'text', id: 'unknown_req', label: 'Portfolio URL', required: true, visible: true, value: '' },
      { tag: 'input', type: 'text', id: 'unknown_star', label: 'Notice Period*', required: false, visible: true, value: '' },
      { tag: 'input', type: 'radio', id: 'r1', name: 'q_radio', label: 'Eligible?*', visible: true, value: 'Yes', checked: false },
      { tag: 'input', type: 'radio', id: 'r2', name: 'q_radio', label: 'Eligible?*', visible: true, value: 'No', checked: false },
    ],
  });

  const ghUnplanned = unplannedControls(snapshot, 'greenhouse', new Set(['first_name']));
  assert.deepEqual(ghUnplanned.map((entry) => entry.key), ['unknown_req', 'unknown_star', 'r1', 'r2']);
  assert.equal(ghUnplanned[0].required, true);
  assert.equal(ghUnplanned[1].required, true);

  const leverUnplanned = unplannedControls(snapshot, 'lever', new Set(['first_name']));
  assert.equal(leverUnplanned.length, 1);
  assert.equal(leverUnplanned[0].key, 'q_radio');
  assert.equal(leverUnplanned[0].kind, 'single-choice');
  assert.deepEqual(leverUnplanned[0].options, ['Yes', 'No']);
  assert.equal(leverUnplanned[0].empty, true);

  const revealed = revealedField(leverUnplanned[0]);
  assert.equal(revealed.kind, 'yes-no');
  assert.equal(revealed.label, 'Eligible?');
  assert.equal(revealed.revealed, true);
  assert.equal(revealed.questionId, questionIdFor('Eligible?'));

  assert.equal(revealedField({ key: 'k', label: 'x'.repeat(2001), required: false, kind: 'text', options: [] }), null);
  assert.equal(revealedField({ key: 'k', label: 'Q', required: false, kind: 'single-choice', options: Array.from({ length: 501 }, (_, i) => `o${i}`) }), null);
  assert.equal(revealedField({ key: 'k', label: 'Q', required: false, kind: 'single-choice', options: ['Same', 'Same'] }), null);
  assert.equal(revealedField({ key: 'k', label: 'Q', required: false, kind: 'single-choice', options: [] }), null);
});

test('screenHash ignores query strings and unplanned key order, and detects value changes', () => {
  const base = {
    url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002?utm_source=test',
    fields: [{ fieldKey: 'first_name', onScreen: 'Ada' }],
    resumeShown: true,
    unplannedKeys: ['b', 'a'],
  };
  const reordered = {
    ...base,
    url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002?gh_src=other',
    unplannedKeys: ['a', 'b'],
  };
  const changed = {
    ...base,
    fields: [{ fieldKey: 'first_name', onScreen: 'Grace' }],
  };
  assert.equal(screenHash(base), screenHash(reordered));
  assert.notEqual(screenHash(base), screenHash(changed));
});

test('validateSnapshot clips oversized labels and caps controls at 400', () => {
  const rawControls = Array.from({ length: 1000 }, (_, i) => ({
    tag: 'input',
    type: 'text',
    id: `c_${i}`,
    label: 'L'.repeat(2500),
    visible: true,
  }));
  const snap = validateSnapshot({ controls: rawControls });
  assert.equal(snap.controls.length, 400);
  assert.equal(snap.controls[0].label.length, 2000);
});

test('createFormBrowser enforces session flags, host checks, guard scripts, pdf sha256 and profile reset', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(join(home, 'pdfs'), { recursive: true, mode: 0o700 });
  const pdfPath = join(home, 'pdfs', 'ada.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4\nfake-cv\n');
  writeFileSync(pdfPath, pdfBytes);
  const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');
  const statePath = join(tmp, 'state.json');

  const fakeScript = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + '\\n');
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (argv.includes('close')) {
  process.stdout.write(JSON.stringify({ success: true, data: { closed: true } }) + '\\n');
  process.exit(0);
}
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: state.url || 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  const result = stdin.includes('HTMLInputElement.prototype') || stdin.includes('HTMLSelectElement.prototype')
    ? { ok: true }
    : (state.guard || { count: 1, tag: 'input', type: 'text' });
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(result) } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const browser = createFormBrowser({
    bin: binPath,
    home,
    page,
    pdf: { file: 'pdfs/ada.pdf', name: 'Ada_Lovelace_CV.pdf', sha256: pdfSha },
  });

  assert.equal('keyboard' in browser, false);
  assert.equal('evaluate' in browser, false);
  assert.equal('cookies' in browser, false);

  browser.resetProfile();
  const profileDir = join(home, FORM_PROFILE_DIR);
  assert.deepEqual(readdirSync(profileDir), []);
  assert.equal(statSync(profileDir).mode & 0o777, 0o700);

  browser.open();

  writeFileSync(statePath, JSON.stringify({ guard: { count: 1, tag: 'input', type: 'password' } }));
  assert.throws(
    () => browser.fill('[id="pw"]', 'secret'),
    (err) => err instanceof FormStop && err.kind === 'refused',
  );

  writeFileSync(statePath, JSON.stringify({ guard: { count: 1, tag: 'button', type: 'submit', submitLike: true, reactSelectPart: true } }));
  assert.throws(
    () => browser.click('button[type="submit"]'),
    (err) => err instanceof FormStop && err.kind === 'refused',
  );

  writeFileSync(statePath, JSON.stringify({ url: 'https://evil.example/phish', guard: { count: 1, tag: 'input', type: 'text' } }));
  const beforeOffHost = readFileSync(logPath, 'utf8').trim().split('\n').length;
  assert.throws(
    () => browser.fill('[id="first_name"]', 'Ada'),
    (err) => err instanceof FormStop && err.kind === 'host',
  );
  const afterOffHost = readFileSync(logPath, 'utf8').trim().split('\n');
  assert.equal(afterOffHost.length, beforeOffHost + 1);
  assert.ok(afterOffHost[beforeOffHost].includes('"url"'));

  writeFileSync(statePath, JSON.stringify({ guard: { count: 1, tag: 'input', type: 'file' } }));
  assert.throws(
    () => browser.upload('[id="other"]'),
    (err) => err instanceof FormStop && err.kind === 'upload',
  );

  browser.upload('[id="resume"]');
  const staged = join(home, FORM_UPLOAD_DIR, 'Ada_Lovelace_CV.pdf');
  assert.deepEqual(readFileSync(staged), pdfBytes);
  assert.equal(statSync(staged).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, FORM_UPLOAD_DIR)).mode & 0o777, 0o700);
  assert.deepEqual(readFileSync(pdfPath), pdfBytes);

  const badNameBrowser = createFormBrowser({
    bin: binPath,
    home,
    page,
    pdf: { file: 'pdfs/ada.pdf', name: '../evil.pdf', sha256: pdfSha },
  });
  assert.throws(
    () => badNameBrowser.upload('[id="resume"]'),
    (err) => err instanceof FormStop && err.kind === 'upload',
  );

  writeFileSync(pdfPath, Buffer.from('tampered'));
  assert.throws(
    () => browser.upload('[id="resume"]'),
    (err) => err instanceof FormStop && err.kind === 'upload',
  );

  const logs = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const expectedPrefix = ['--session', browserSessions(home).form, '--json', '--profile', profileDir, '--headed', '--no-webmcp'];
  for (const entry of logs) {
    assert.deepEqual(entry.argv.slice(0, expectedPrefix.length), expectedPrefix);
  }
  assert.equal(logs.some((entry) => entry.argv.includes('fill')), false);
  assert.equal(logs.some((entry) => entry.argv.includes('click')), false);
  const uploadLog = logs.find((entry) => entry.argv.includes('upload'));
  assert.deepEqual(uploadLog.argv.slice(expectedPrefix.length), ['upload', '[id="resume"]', join(home, FORM_UPLOAD_DIR, 'Ada_Lovelace_CV.pdf')]);

  browser.removeProfile();
  assert.equal(existsSync(join(home, FORM_UPLOAD_DIR)), false);

  const missingBrowser = createFormBrowser({ bin: join(tmp, 'does-not-exist'), home, page });
  assert.doesNotThrow(() => missingBrowser.close());
});

test('READ_SCRIPT and guardScript read saved Greenhouse and Lever forms in real agent-browser', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  let currentHtml = greenhouseFixture;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(currentHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-real-form-'));
  const session = `cv-apply-test-${process.pid}`;
  const launch = ['--session', session, '--json', '--profile', profileDir, '--no-webmcp'];
  t.after(() => {
    spawnSync('agent-browser', [...launch, 'close'], { encoding: 'utf8', timeout: 30000 });
    server.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = async (args, input) => {
    const child = execFileAsync('agent-browser', [...launch, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    child.child.stdin.end(input ?? '');
    const { stdout } = await child;
    return JSON.parse(stdout).data;
  };
  const evalJson = async (script) => {
    const data = await run(['eval', '--stdin'], script);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };

  const port = server.address().port;
  await run(['open', `http://127.0.0.1:${port}/gitlab/jobs/8955474002`]);

  const ghSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(ghSnap.form.found, true);
  assert.equal(ghSnap.form.id, 'application-form');

  const firstName = ghSnap.controls.find((control) => control.id === 'first_name');
  assert.ok(firstName);
  assert.equal(firstName.visible, true);
  assert.equal(firstName.type, 'text');

  const combo = ghSnap.controls.find((control) => control.combobox && control.id.startsWith('question_'));
  assert.ok(combo);

  const resume = ghSnap.controls.find((control) => control.id === 'resume');
  assert.ok(resume);
  assert.equal(resume.type, 'file');
  assert.equal(resume.visible, false);
  assert.equal(ghSnap.resume.group, true);
  assert.equal(ghSnap.resume.uploaderReady, false);
  assert.match(ghSnap.resume.fieldText, /Resume\/CV/);
  assert.equal(ghSnap.resume.fieldText.includes('ada-cv.pdf'), false);

  await run(['eval', '--stdin'], "(() => { fetch('/uncacheable_attributes/presigned_fields?fields[]=resume&fields[]=cover_letter'); return true; })()");
  let ghReady = validateSnapshot(await evalJson(READ_SCRIPT));
  for (let attempt = 0; attempt < 30 && !ghReady.resume.uploaderReady; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ghReady = validateSnapshot(await evalJson(READ_SCRIPT));
  }
  assert.equal(ghReady.resume.uploaderReady, true);

  await run(['eval', '--stdin'], "(() => { const name = document.createElement('p'); name.textContent = 'ada-cv.pdf'; document.querySelector('[aria-labelledby=\"upload-label-resume\"]').appendChild(name); return true; })()");
  const ghAttachedSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(ghAttachedSnap.resume.fieldText.includes('ada-cv.pdf'), true);

  await run(['eval', '--stdin'], '(() => { document.getElementById("cv-fixture-menu").style.display = "block"; return true; })()');
  const ghMenuSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.deepEqual(
    ghMenuSnap.menuOptions.map((opt) => ({ id: opt.id, text: opt.text })),
    [
      { id: 'react-select-question_39315135002-option-0', text: 'Yes' },
      { id: 'react-select-question_39315135002-option-1', text: 'No' },
    ],
  );

  await run(['eval', '--stdin'], `(() => {
    const el = document.getElementById('first_name');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, 'Ada');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const ghAfterInput = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(ghAfterInput.controls.find((control) => control.id === 'first_name').value, 'Ada');

  const ghFirstGuard = await evalJson(guardScript('[id="first_name"]'));
  assert.equal(ghFirstGuard.count, 1);
  assert.equal(ghFirstGuard.tag, 'input');
  assert.equal(ghFirstGuard.submitLike, false);

  const ghSubmitGuard = await evalJson(guardScript('form#application-form button[type="submit"]'));
  assert.equal(ghSubmitGuard.count, 1);
  assert.equal(ghSubmitGuard.submitLike, true);
  assert.equal(ghSubmitGuard.visible, true);
  assert.equal(ghSubmitGuard.disabled, false);
  assert.match(ghSubmitGuard.text, /submit/i);

  currentHtml = greenhouseConfirmationFixture;
  await run(['open', `http://127.0.0.1:${port}/gitlab/jobs/8704363002/confirmation`]);
  const ghConfSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.ok(ghConfSnap.headings.some((heading) => /Thank you for applying/.test(heading)));

  currentHtml = leverFixture;
  await run(['open', `http://127.0.0.1:${port}/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd/apply`]);

  const lvSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(lvSnap.form.found, true);
  assert.equal(lvSnap.controls.find((control) => control.name === 'name')?.visible, true);
  assert.equal(lvSnap.controls.find((control) => control.name === 'email')?.visible, true);
  const radios = lvSnap.controls.filter((control) => control.type === 'radio');
  assert.ok(radios.length > 0);
  assert.ok(radios.some((control) => control.value === 'Yes') && radios.some((control) => control.value === 'No'));
  assert.deepEqual(lvSnap.resume, { working: false, success: false, failure: false, group: false, fieldText: '', uploaderReady: false });

  await run(['eval', '--stdin'], '(() => { document.querySelector(".resume-upload-success").style.display = "inline-block"; return true; })()');
  const lvSuccess = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(lvSuccess.resume.success, true);

  const lvSubmitGuard = await evalJson(guardScript('form#application-form #btn-submit, form#application-form .template-btn-submit'));
  assert.equal(lvSubmitGuard.count, 1);
  assert.equal(lvSubmitGuard.submitLike, true);
  assert.equal(lvSubmitGuard.visible, true);
  assert.equal(lvSubmitGuard.disabled, false);

  const schoolName = 'cards[3da58b41-acf5-40a1-945e-c7f047ef8050][field0]';
  const schoolSelect = `[name="${schoolName}"]`;
  const longSchools = Array.from({ length: 3300 }, (_, i) => `School ${i + 1}`);
  longSchools.splice(2000, 0, 'Stanford University');
  const selectStart = leverFixture.indexOf(`<select name="${schoolName}"`);
  const selectEnd = leverFixture.indexOf('</select>', selectStart);
  assert.ok(selectStart > 0 && selectEnd > selectStart);
  currentHtml = `${leverFixture.slice(0, selectStart)}<select name="${schoolName}" required><option value="">Click Here</option>${longSchools.map((school) => `<option value="${school}">${school}</option>`).join('')}${leverFixture.slice(selectEnd)}`;
  await run(['open', `http://127.0.0.1:${port}/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd/apply`]);
  const longSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  const untouched = longSnap.controls.find((control) => control.name === schoolName);
  assert.deepEqual(untouched.selected, []);
  assert.equal(untouched.options.length, 500);
  assert.equal(untouched.options.includes('Click Here'), false);
  const schoolGuard = await evalJson(guardScript(schoolSelect));
  assert.equal(schoolGuard.text, '');
  assert.equal(guardVerdict(schoolGuard, 'select'), null);
  await run(['select', schoolSelect, 'Stanford University']);
  const pickedSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.deepEqual(pickedSnap.controls.find((control) => control.name === schoolName).selected, ['Stanford University']);

  currentHtml = leverThanksFixture;
  await run(['open', `http://127.0.0.1:${port}/palantir/ac978161-6f46-4f6b-ad9e-a258e642751c/thanks`]);
  const lvThanksSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(lvThanksSnap.confirmation.success, true);
  assert.match(lvThanksSnap.confirmation.text, /Application submitted/);
});

test('formPage checks submit selectors and checkSubmitted rules for Greenhouse and Lever', () => {
  const ghPage = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  assert.equal(ghPage.submitSelector, 'form#application-form button[type="submit"]');
  assert.equal(ghPage.confirmationPath, '/gitlab/jobs/8955474002/confirmation');
  assert.equal(ghPage.checkSubmitted('https://job-boards.greenhouse.io/gitlab/jobs/8955474002'), null);
  assert.equal(ghPage.checkSubmitted('https://job-boards.greenhouse.io/gitlab/jobs/8955474002/confirmation'), null);
  assert.match(ghPage.check('https://job-boards.greenhouse.io/gitlab/jobs/8955474002/confirmation'), /left the job's form page/);
  assert.match(ghPage.checkSubmitted('http://job-boards.greenhouse.io/gitlab/jobs/8955474002/confirmation'), /left the job's own pages/);
  assert.match(ghPage.checkSubmitted('https://evil.example/gitlab/jobs/8955474002/confirmation'), /left the job's own pages/);
  assert.match(ghPage.checkSubmitted('https://job-boards.greenhouse.io/gitlab/jobs/1/confirmation'), /left the job's own pages/);
  assert.match(ghPage.checkSubmitted('https://job-boards.greenhouse.io:8443/gitlab/jobs/8955474002/confirmation'), /left the job's own pages/);

  const uuid = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  const lvPage = formPage({ source: 'lever', url: `https://jobs.eu.lever.co/palantir/${uuid}` });
  assert.equal(lvPage.submitSelector, 'form#application-form #btn-submit, form#application-form .template-btn-submit');
  assert.equal(lvPage.confirmationPath, `/palantir/${uuid}/thanks`);
  assert.equal(lvPage.checkSubmitted(`https://jobs.eu.lever.co/palantir/${uuid}/apply`), null);
  assert.equal(lvPage.checkSubmitted(`https://jobs.eu.lever.co/palantir/${uuid}/thanks`), null);
  assert.match(lvPage.check(`https://jobs.eu.lever.co/palantir/${uuid}/thanks`), /left the job's form page/);
  assert.match(lvPage.checkSubmitted(`http://jobs.eu.lever.co/palantir/${uuid}/thanks`), /left the job's own pages/);
  assert.match(lvPage.checkSubmitted(`https://jobs.eu.lever.co:8443/palantir/${uuid}/thanks`), /left the job's own pages/);
  assert.match(lvPage.checkSubmitted(`https://jobs.eu.lever.co/palantir/00000000-0000-0000-0000-000000000000/thanks`), /left the job's own pages/);
});

test('guardVerdict enforces submit button rules', () => {
  const valid = { count: 1, tag: 'button', type: 'submit', submitLike: true, visible: true, disabled: false, text: 'Submit application' };
  assert.equal(guardVerdict(valid, 'submit'), null);
  assert.match(guardVerdict({ ...valid, visible: false }, 'submit'), /hidden or disabled/);
  assert.match(guardVerdict({ ...valid, disabled: true }, 'submit'), /hidden or disabled/);
  assert.match(guardVerdict({ ...valid, submitLike: false }, 'submit'), /not the form's submit button/);
  assert.match(guardVerdict({ ...valid, text: 'Cancel' }, 'submit'), /does not say submit, apply or send/);
  assert.match(guardVerdict({ ...valid, tag: 'a' }, 'submit'), /not the form's submit button/);
  assert.match(guardVerdict({ ...valid, count: 2 }, 'submit'), /matches 2 elements/);
  assert.match(guardVerdict({ ...valid, label: 'Sign in' }, 'submit'), /sign-in, password or verification/);
});

test('submitOutcome classifies left, confirmed, check, code, error and waiting in order', () => {
  const ghPage = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const confUrl = 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002/confirmation';

  assert.equal(submitOutcome(emptySnapshot({ url: confUrl, headings: ['Thank you for applying to GitLab!'] }), ghPage).kind, 'confirmed');
  assert.equal(submitOutcome(emptySnapshot({ url: confUrl, headings: [] }), ghPage).kind, 'waiting');
  assert.equal(submitOutcome(emptySnapshot({ iframes: [{ host: 'www.google.com', path: '/recaptcha/api2/anchor', width: 304, height: 78, visible: true }] }), ghPage).kind, 'check');
  assert.equal(submitOutcome(emptySnapshot({ codeInputs: 1 }), ghPage).kind, 'code');
  assert.equal(submitOutcome(emptySnapshot({ dialogs: ['We sent a verification code to your email'] }), ghPage).kind, 'code');
  assert.equal(submitOutcome(emptySnapshot({ text: 'Please enter the security code shown earlier' }), ghPage).kind, 'waiting');
  assert.equal(submitOutcome(emptySnapshot({ alerts: ['Please fix the error'] }), ghPage).kind, 'error');
  assert.equal(submitOutcome(emptySnapshot({ url: 'https://evil.example/other' }), ghPage).kind, 'left');

  const uuid = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  const lvPage = formPage({ source: 'lever', url: `https://jobs.lever.co/palantir/${uuid}` });
  const thanksUrl = `https://jobs.lever.co/palantir/${uuid}/thanks`;
  assert.equal(submitOutcome(emptySnapshot({ url: thanksUrl, confirmation: { success: true, text: 'Application submitted!' } }), lvPage).kind, 'confirmed');
  assert.equal(submitOutcome(emptySnapshot({ url: thanksUrl, confirmation: { success: false, text: 'Application submitted!' } }), lvPage).kind, 'waiting');
});

test('submitOutcome reads Ashby success, failure, blocked, badge and challenge states', () => {
  const ashbyPage = formPage({ source: 'ashby', url: 'https://jobs.ashbyhq.com/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2' });
  const appUrl = ashbyPage.url;

  const confirmed = submitOutcome(emptySnapshot({
    url: appUrl,
    confirmation: { success: true, text: 'Success Thanks for applying!', failure: false, failureText: '', formShown: false },
  }), ashbyPage);
  assert.equal(confirmed.kind, 'confirmed');
  assert.equal(confirmed.text, 'Success Thanks for applying!');

  assert.equal(submitOutcome(emptySnapshot({
    url: appUrl,
    confirmation: { success: true, text: 'Success', failure: false, failureText: '', formShown: true },
  }), ashbyPage).kind, 'waiting');

  assert.equal(submitOutcome(emptySnapshot({
    url: appUrl,
    confirmation: { success: true, text: 'Success', failure: true, failureText: "We couldn't submit your application", formShown: false },
  }), ashbyPage).kind, 'error');

  const failed = submitOutcome(emptySnapshot({
    url: appUrl,
    confirmation: { success: false, text: '', failure: true, failureText: "We couldn't submit your application Please try again.", formShown: true },
  }), ashbyPage);
  assert.equal(failed.kind, 'error');
  assert.equal(failed.text, "We couldn't submit your application Please try again.");

  assert.equal(submitOutcome(emptySnapshot({
    url: appUrl,
    confirmation: { success: false, text: '', failure: true, failureText: "We couldn't submit your application", formShown: true },
    iframes: [{ host: 'www.recaptcha.net', path: '/recaptcha/enterprise/bframe', width: 400, height: 580, visible: true }],
  }), ashbyPage).kind, 'check');

  assert.equal(submitOutcome(emptySnapshot({
    url: appUrl,
    iframes: [{ host: 'www.recaptcha.net', path: '/recaptcha/enterprise/anchor', width: 256, height: 60, visible: true, badge: true }],
  }), ashbyPage).kind, 'waiting');

  assert.equal(submitOutcome(emptySnapshot({
    url: appUrl,
    iframes: [{ host: 'www.recaptcha.net', path: '/recaptcha/enterprise/anchor', width: 256, height: 60, visible: true, badge: false }],
  }), ashbyPage).kind, 'check');

  assert.equal(submitOutcome(emptySnapshot({ url: appUrl }), ashbyPage).kind, 'waiting');
  assert.equal(submitOutcome(emptySnapshot({ url: 'https://evil.example/other' }), ashbyPage).kind, 'left');

  const ghPage = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  assert.equal(submitOutcome(emptySnapshot({
    iframes: [{ host: 'www.google.com', path: '/recaptcha/api2/anchor', width: 256, height: 60, visible: true, badge: true }],
  }), ghPage).kind, 'waiting');
  assert.equal(submitOutcome(emptySnapshot({
    iframes: [{ host: 'www.google.com', path: '/recaptcha/api2/anchor', width: 256, height: 60, visible: true, badge: false }],
  }), ghPage).kind, 'check');
});

test('createFormBrowser submit flips to post-submit read-only state and supports afterSubmit mode', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');
  const statePath = join(tmp, 'state.json');

  const fakeScript = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + '\\n');
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: state.url || 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(state.guard || { count: 1, tag: 'button', type: 'submit', submitLike: true, visible: true, disabled: false, text: 'Submit application' }) } }) + '\\n');
  process.exit(0);
}
if (argv.includes('screenshot')) {
  const idx = argv.indexOf('screenshot');
  writeFileSync(argv[idx + 1], 'PNG');
  process.stdout.write(JSON.stringify({ success: true, data: { path: argv[idx + 1] } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const profileDir = join(home, FORM_PROFILE_DIR);
  const expectedPrefix = ['--session', browserSessions(home).form, '--json', '--profile', profileDir, '--headed', '--no-webmcp'];
  const browser = createFormBrowser({ bin: binPath, home, page });

  writeFileSync(statePath, JSON.stringify({
    guard: { count: 1, tag: 'button', type: 'submit', submitLike: true, visible: true, disabled: false, text: 'Submit application' },
  }));
  browser.submit();

  const logsAfterSubmit = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const clickLogs = logsAfterSubmit.filter((entry) => entry.argv.includes('click'));
  assert.equal(clickLogs.length, 1);
  assert.deepEqual(clickLogs[0].argv.slice(expectedPrefix.length), ['click', 'form#application-form button[type="submit"]']);

  const countBeforeFill = logsAfterSubmit.length;
  assert.throws(
    () => browser.fill('[id="first_name"]', 'Ada'),
    (err) => err instanceof FormStop && err.kind === 'refused',
  );
  const logsAfterFill = readFileSync(logPath, 'utf8').trim().split('\n');
  assert.equal(logsAfterFill.length, countBeforeFill);

  writeFileSync(statePath, JSON.stringify({ url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002/confirmation' }));
  const shotPath = join(tmp, 'confirmation.png');
  assert.doesNotThrow(() => browser.screenshot(shotPath));
  assert.equal(existsSync(shotPath), true);

  const readOnlyBrowser = createFormBrowser({ bin: binPath, home, page, afterSubmit: true });
  for (const fn of [
    () => readOnlyBrowser.fill('[id="first_name"]', 'Ada'),
    () => readOnlyBrowser.click('[id="first_name"]'),
    () => readOnlyBrowser.open(),
    () => readOnlyBrowser.submit(),
  ]) {
    assert.throws(fn, (err) => err instanceof FormStop && err.kind === 'refused');
  }
});

test('createFormBrowser turns a covered click into a covered stop and leaves a covered submit unclicked', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');
  const statePath = join(tmp, 'state.json');

  const fakeScript = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + '\\n');
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  const result = stdin.includes('HTMLInputElement.prototype') || stdin.includes('HTMLSelectElement.prototype')
    ? { ok: true }
    : state.guard;
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(result) } }) + '\\n');
  process.exit(0);
}
if (state.fail && (argv.includes('click') || argv.includes('check'))) {
  process.stdout.write(JSON.stringify({ success: false, error: state.fail }) + '\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const browser = createFormBrowser({ bin: binPath, home, page });
  const radioGuard = { count: 1, tag: 'input', type: 'radio', visible: true, disabled: false };
  const submitGuard = { count: 1, tag: 'button', type: 'submit', submitLike: true, visible: true, disabled: false, text: 'Submit application' };
  const covered = "Element '[id=\"question_1\"]' is covered by <h4.text-white> at its click point, so the input would land on that element instead. Dismiss or interact with the covering element first (it is often a dialog, banner, or sticky header).";
  const logs = () => readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  writeFileSync(statePath, JSON.stringify({ guard: radioGuard, fail: covered }));
  assert.throws(
    () => browser.check('[id="question_1"]'),
    (err) => err instanceof FormStop && err.kind === 'covered' && err.details.pageText === '<h4.text-white>' && !err.message.includes('<h4'),
  );
  const checkEval = logs().filter((entry) => entry.argv.includes('eval')).at(-1);
  assert.ok(checkEval.stdin.includes('const reveal = true;'));

  writeFileSync(statePath, JSON.stringify({ guard: submitGuard, fail: covered }));
  browser.checkSubmit();
  const submitCheckEval = logs().filter((entry) => entry.argv.includes('eval')).at(-1);
  assert.ok(submitCheckEval.stdin.includes('const reveal = false;'));

  assert.throws(
    () => browser.submit(),
    (err) => err instanceof FormStop && err.kind === 'covered',
  );
  assert.equal(browser.wasClicked(), false);
  const submitEval = logs().filter((entry) => entry.argv.includes('eval')).at(-1);
  assert.ok(submitEval.stdin.includes('const reveal = true;'));

  writeFileSync(statePath, JSON.stringify({ guard: { count: 1, tag: 'input', type: 'text' } }));
  assert.doesNotThrow(() => browser.fill('[id="first_name"]', 'Ada'));

  writeFileSync(statePath, JSON.stringify({ guard: submitGuard, fail: 'timed out waiting for the page' }));
  assert.throws(
    () => browser.submit(),
    (err) => !(err instanceof FormStop) && /\btimed out\b/.test(err.message),
  );
  assert.equal(browser.wasClicked(), true);
});

test('createFormBrowser moves a control out from under the Lever cookie banner on the saved Palantir form in real agent-browser', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const banner = '<div role="dialog" aria-live="polite" aria-label="cookieconsent" class="cc-window cc-banner cc-type-opt-in cc-theme-block cc-bottom" style="position:fixed;left:0;right:0;bottom:0;height:84px;z-index:9999;overflow:hidden;background:#111"><div class="momentum-body"><div class="message message-inverse flex-column"><div class="message-buttons cc-desktop" style="position:absolute;right:16px;top:24px"><button class="button button-sm cc-btn cc-deny">Deny</button><button class="button button-sm button-primary cc-btn cc-allow">Accept</button></div><h4 class="text-white" style="margin:0;color:#fff;height:84px;line-height:84px;padding-left:16px">Privacy Notice</h4></div></div></div>';
  const html = leverFixture.replace('</body>', `${banner}</body>`);
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-cover-'));
  const pageDir = mkdtempSync(join(tmpdir(), 'cv-apply-cover-page-'));
  const pagePath = join(pageDir, 'apply.html');
  writeFileSync(pagePath, html);
  const session = `cv-apply-cover-test-${process.pid}`;
  const url = pathToFileURL(pagePath).href;
  const page = {
    source: 'lever',
    url,
    check: () => null,
    checkSubmitted: () => null,
    resumeSelector: '[id="resume-upload-input"]',
    submitSelector: 'form#application-form #btn-submit, form#application-form .template-btn-submit',
  };
  const browser = createFormBrowser({ home, page, session, headed: false });
  t.after(() => {
    browser.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(pageDir, { recursive: true, force: true });
  });

  const launch = ['--session', session, '--json', '--profile', join(home, FORM_PROFILE_DIR), '--no-webmcp'];
  const run = (args, input) => {
    const result = spawnSync('agent-browser', [...launch, ...args], { encoding: 'utf8', timeout: 120000, input: input ?? '', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout).data;
  };
  const evalJson = (script) => {
    const data = run(['eval', '--stdin'], script);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };
  const consent = '[name="cards[73796cde-fc01-4758-9002-c85155f3503d][field0]"][value="Yes, I consent"]';
  const noConsent = '[name="cards[73796cde-fc01-4758-9002-c85155f3503d][field0]"][value="No, I do not consent"]';
  const submitButton = '#btn-submit';
  const underBanner = (selector) => `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    const box = element.getBoundingClientRect();
    window.scrollBy(0, box.top + box.height / 2 - (window.innerHeight - 40));
    return JSON.stringify(true);
  })()`;
  const probe = (selector) => `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const banner = document.querySelector('.cc-window');
    const style = banner ? getComputedStyle(banner) : null;
    return JSON.stringify({
      checked: element.checked === true,
      underBanner: Boolean(hit && hit.closest('.cc-window')),
      hitSelf: hit === element,
      bannerShown: Boolean(banner && banner.isConnected && style.display !== 'none' && style.visibility !== 'hidden'),
      scrollY: window.scrollY,
      cookie: document.cookie,
    });
  })()`;

  browser.resetProfile();
  browser.open();
  run(['set', 'viewport', '1280', '720']);

  evalJson(underBanner(consent));
  const before = evalJson(probe(consent));
  assert.equal(before.underBanner, true);
  assert.equal(before.checked, false);
  browser.check(consent);
  const after = evalJson(probe(consent));
  assert.equal(after.checked, true);
  assert.equal(after.hitSelf, true);
  assert.equal(after.bannerShown, true);
  assert.equal(after.cookie.includes('cookieconsent_status'), false);

  evalJson(underBanner(submitButton));
  const submitBefore = evalJson(probe(submitButton));
  assert.equal(submitBefore.underBanner, true);
  browser.checkSubmit();
  assert.equal(evalJson(probe(submitButton)).scrollY, submitBefore.scrollY);

  evalJson(`(() => {
    const overlay = document.createElement('div');
    overlay.id = 'cv-fixture-modal';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.4)';
    document.body.appendChild(overlay);
    return JSON.stringify(true);
  })()`);
  assert.throws(
    () => browser.check(noConsent),
    (err) => err instanceof FormStop && err.kind === 'covered' && err.details.pageText.includes('cv-fixture-modal'),
  );
  assert.deepEqual(
    evalJson(`(() => JSON.stringify({
      yes: document.querySelector(${JSON.stringify(consent)}).checked,
      no: document.querySelector(${JSON.stringify(noConsent)}).checked,
      overlay: Boolean(document.getElementById('cv-fixture-modal')),
      banner: Boolean(document.querySelector('.cc-window')),
    }))()`),
    { yes: true, no: false, overlay: true, banner: true },
  );
  assert.throws(
    () => browser.submit(),
    (err) => err instanceof FormStop && err.kind === 'covered',
  );
  assert.equal(browser.wasClicked(), false);
});

test('createFormBrowser picks a Lever place suggestion that survives the next field on the saved Palantir form in real agent-browser', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const stub = `<script>(() => {
  const places = { 'Toronto, Ontario, Canada': [{ name: 'Toronto, ON, CAN', id: '8ad109e4993f75b443a030d2ec55c492edd9c842' }] };
  const input = document.getElementById('location-input');
  const hidden = document.getElementById('selected-location');
  const box = document.querySelector('.dropdown-container');
  const results = document.querySelector('.dropdown-results');
  let found;
  let timer;
  const empty = () => { results.innerHTML = ''; found = undefined; };
  box.style.display = 'none';
  input.addEventListener('input', () => { box.style.display = 'flex'; });
  input.addEventListener('keydown', (event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      empty();
      found = places[input.value] || [];
      found.forEach((place, index) => {
        const row = document.createElement('div');
        row.className = 'break-word dropdown-location width-full py1 px2';
        row.id = 'location-' + index;
        row.textContent = place.name;
        results.appendChild(row);
      });
    }, 500);
  });
  input.addEventListener('blur', () => {
    if (box.style.display !== 'none') {
      box.style.display = 'none';
      empty();
      input.value = '';
      hidden.value = '';
    }
  });
  document.addEventListener('mousedown', (event) => {
    const row = event.target.closest('.dropdown-location');
    if (!row) return;
    box.style.display = 'none';
    input.value = row.textContent;
    hidden.value = JSON.stringify(found[Number(row.id.split('-')[1])]);
    empty();
  });
})();</script>`;
  const html = leverFixture.replace('</body>', `${stub}</body>`);
  const home = mkdtempSync(join(tmpdir(), 'cv-apply-place-'));
  const pageDir = mkdtempSync(join(tmpdir(), 'cv-apply-place-page-'));
  const pagePath = join(pageDir, 'apply.html');
  writeFileSync(pagePath, html);
  const session = `cv-apply-place-test-${process.pid}`;
  const page = {
    source: 'lever',
    url: pathToFileURL(pagePath).href,
    check: () => null,
    checkSubmitted: () => null,
    resumeSelector: '[id="resume-upload-input"]',
    submitSelector: 'form#application-form #btn-submit, form#application-form .template-btn-submit',
  };
  const browser = createFormBrowser({ home, page, session, headed: false });
  t.after(() => {
    browser.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(pageDir, { recursive: true, force: true });
  });
  const field = { fieldKey: 'location', label: 'Current location', kind: 'text', origin: 'applicant', value: 'Toronto, Ontario, Canada' };
  const onScreen = () => {
    const snapshot = browser.read();
    return readField(field, controlsFor(snapshot, 'lever', 'location'), { snapshot, source: 'lever' });
  };

  browser.resetProfile();
  browser.open();
  browser.fill('[name="location"]', field.value);
  browser.fill('[name="org"]', 'Example Co');
  assert.deepEqual(onScreen(), { present: true, onScreen: '', picked: false });

  browser.search('[name="location"]', field.value);
  let rows = [];
  for (let tries = 0; tries < 20 && rows.length === 0; tries += 1) {
    browser.wait(250);
    rows = browser.read().menuOptions;
  }
  assert.deepEqual(rows.map((row) => [row.id, row.text]), [['location-0', 'Toronto, ON, CAN']]);
  browser.click(`[id="${choosePlace(rows, field.value).id}"]`);
  browser.fill('[name="org"]', 'Example Co');
  browser.wait(500);
  const after = onScreen();
  assert.deepEqual(after, { present: true, onScreen: 'Toronto, ON, CAN', picked: true });
  assert.equal(compareField(field, after, { applicantLocation: field.value }), null);
});

test('two data folders open application forms in their own agent-browser windows', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, (t) => {
  const pageDir = mkdtempSync(join(tmpdir(), 'cv-apply-side-page-'));
  const windows = ['a', 'b'].map((name) => {
    const home = mkdtempSync(join(tmpdir(), `cv-apply-side-${name}-`));
    const pagePath = join(pageDir, `apply-${name}.html`);
    writeFileSync(pagePath, `<!doctype html><html><head><title>Form ${name}</title></head><body><form id="application-form"><input id="name" name="name"></form></body></html>`);
    const url = pathToFileURL(pagePath).href;
    const page = { source: 'lever', url, check: () => null, checkSubmitted: () => null, resumeSelector: '#resume', submitSelector: '#submit' };
    return { home, url, browser: createFormBrowser({ home, page, headed: false }) };
  });
  t.after(() => {
    for (const { home, browser } of windows) {
      try {
        browser.close();
      } catch {
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    rmSync(pageDir, { recursive: true, force: true });
  });
  assert.notEqual(browserSessions(windows[0].home).form, browserSessions(windows[1].home).form);
  for (const { browser } of windows) {
    browser.resetProfile();
    browser.open();
  }
  for (const { url, browser } of windows) {
    assert.equal(browser.url(), url);
  }
});

test('READ_SCRIPT reads saved Ashby form in real agent-browser and parseAshbyForm classifies every entry', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(ashbyFixture);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-real-ashby-'));
  const session = `cv-apply-ashby-test-${process.pid}`;
  const launch = ['--session', session, '--json', '--profile', profileDir, '--no-webmcp'];
  t.after(() => {
    spawnSync('agent-browser', [...launch, 'close'], { encoding: 'utf8', timeout: 30000 });
    server.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = async (args, input) => {
    const child = execFileAsync('agent-browser', [...launch, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    child.child.stdin.end(input ?? '');
    const { stdout } = await child;
    return JSON.parse(stdout).data;
  };
  const evalJson = async (script) => {
    const data = await run(['eval', '--stdin'], script);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };

  const port = server.address().port;
  await run(['open', `http://127.0.0.1:${port}/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application`]);

  const snap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(snap.form.found, true);
  assert.equal(snap.form.id, 'form');
  assert.equal(snap.fieldEntriesTruncated, false);
  assert.ok(snap.fieldEntries.every((entry) => entry.path !== ''));

  const form = parseAshbyForm(snap);
  const stdByKey = new Map(form.standard.map((entry) => [entry.fieldKey, entry]));
  assert.equal(stdByKey.get('_systemfield_name')?.role, 'name');
  assert.equal(stdByKey.get('_systemfield_name')?.required, true);
  assert.equal(stdByKey.get('_systemfield_name')?.kind, 'text');
  assert.equal(stdByKey.get('_systemfield_email')?.role, 'email');
  assert.equal(stdByKey.get('_systemfield_email')?.required, true);
  assert.equal(stdByKey.get('4b71793a-c95c-4cc9-9d06-02e6ef7c5777')?.role, 'phone');
  assert.equal(stdByKey.get('4b71793a-c95c-4cc9-9d06-02e6ef7c5777')?.required, true);
  assert.equal(stdByKey.get('6686ff1d-a7f9-484b-af56-4c32ff8cd99f')?.role, 'cover_letter');
  assert.equal(stdByKey.get('6686ff1d-a7f9-484b-af56-4c32ff8cd99f')?.kind, 'file');
  assert.equal(stdByKey.get('6686ff1d-a7f9-484b-af56-4c32ff8cd99f')?.required, false);
  assert.equal(stdByKey.get('_systemfield_resume')?.role, 'resume');
  assert.equal(stdByKey.get('_systemfield_resume')?.kind, 'file');
  assert.equal(stdByKey.get('_systemfield_resume')?.required, false);
  assert.equal(stdByKey.get('_systemfield_location')?.role, 'location');
  assert.equal(stdByKey.get('_systemfield_location')?.kind, 'text');
  assert.equal(stdByKey.get('_systemfield_location')?.required, true);

  const fieldByKey = new Map(form.fields.map((entry) => [entry.fieldKey, entry]));
  assert.equal(fieldByKey.get('2f73c135-4c72-40cf-84bc-ba7700192f2f')?.kind, 'text');
  assert.equal(fieldByKey.get('2f73c135-4c72-40cf-84bc-ba7700192f2f')?.required, true);
  assert.equal(fieldByKey.get('2f73c135-4c72-40cf-84bc-ba7700192f2f')?.block, null);
  assert.equal(fieldByKey.get('c96f681c-a8cf-4bf2-b6cf-fc08420a01d8')?.kind, 'text');
  assert.equal(fieldByKey.get('c96f681c-a8cf-4bf2-b6cf-fc08420a01d8')?.required, false);
  assert.equal(fieldByKey.get('9dbddae8-2594-40be-b4b9-92420e945f18')?.kind, 'yes-no');
  assert.equal(fieldByKey.get('9dbddae8-2594-40be-b4b9-92420e945f18')?.required, true);
  assert.deepEqual(fieldByKey.get('9dbddae8-2594-40be-b4b9-92420e945f18')?.options, ['Yes', 'No']);
  for (const id of ['f890254e-5bf6-483d-87cb-a8cb9ec59a83', '5668eabe-daee-426a-bfac-e22ee07a4a5e']) {
    assert.equal(fieldByKey.get(id)?.kind, 'text');
    assert.equal(fieldByKey.get(id)?.multiline, true);
    assert.equal(fieldByKey.get(id)?.required, true);
  }
  const gender = fieldByKey.get('cf0f1bc7-7ce6-4eb3-aebc-b6562141cb68');
  assert.equal(gender?.kind, 'single-choice');
  assert.equal(gender?.options.length, 6);
  assert.ok(gender?.options.includes('I prefer not to answer'));
  assert.equal(gender?.block, 'eeoc');
  assert.equal(gender?.required, false);

  assert.equal(fieldByKey.get('8d7dcc65-3a0b-476a-b679-574b869780bb')?.kind, 'single-choice');
  assert.equal(fieldByKey.get('8d7dcc65-3a0b-476a-b679-574b869780bb')?.options.length, 5);
  assert.equal(fieldByKey.get('8d7dcc65-3a0b-476a-b679-574b869780bb')?.block, 'eeoc');

  assert.equal(fieldByKey.get('1e21d43f-548e-481a-aa5f-f048c73f3de3')?.kind, 'multi-choice');
  assert.equal(fieldByKey.get('1e21d43f-548e-481a-aa5f-f048c73f3de3')?.options.length, 8);
  assert.equal(fieldByKey.get('1e21d43f-548e-481a-aa5f-f048c73f3de3')?.block, 'eeoc');

  assert.equal(fieldByKey.get('a76e67f9-eeb8-4d06-a9a5-b1596a9726e7')?.kind, 'multi-choice');
  assert.equal(fieldByKey.get('a76e67f9-eeb8-4d06-a9a5-b1596a9726e7')?.options.length, 7);
  assert.equal(fieldByKey.get('a76e67f9-eeb8-4d06-a9a5-b1596a9726e7')?.block, 'eeoc');

  assert.ok(form.fields.every((field) => typeof field.questionId === 'string' && field.questionId.length > 0));
  assert.deepEqual(form.onScreenOnly, []);

  const nameEntry = snap.fieldEntries.find((entry) => entry.path === '_systemfield_name');
  assert.equal(nameEntry?.inputId, '_systemfield_name');
  assert.equal(nameEntry?.value, '');
  assert.equal(snap.fieldEntries.find((entry) => entry.path === '_systemfield_location')?.widget, 'autocomplete');
  const ageEntry = snap.fieldEntries.find((entry) => entry.path === 'cf0f1bc7-7ce6-4eb3-aebc-b6562141cb68');
  assert.equal(ageEntry?.options.length, 6);
  assert.equal(ageEntry?.optionFor.length, 6);
  assert.deepEqual(ageEntry?.selected, []);
  assert.deepEqual(snap.fieldEntries.find((entry) => entry.path === '9dbddae8-2594-40be-b4b9-92420e945f18')?.selected, []);

  const buttonCount = await evalJson('(() => { const list = Array.from(document.querySelectorAll("button")); list.forEach((btn, i) => btn.setAttribute("data-test-button", String(i))); return JSON.stringify(list.length); })()');
  const passedButtons = [];
  const refusedTexts = [];
  for (let i = 0; i < buttonCount; i += 1) {
    const info = await evalJson(guardScript(`[data-test-button="${i}"]`));
    const verdict = guardVerdict(info, 'press', { text: info.text });
    if (verdict === null) passedButtons.push(info.text);
    else refusedTexts.push(info.text);
  }
  assert.deepEqual(passedButtons, ['Yes', 'No']);
  assert.ok(refusedTexts.includes('Submit Application'));
  assert.equal(refusedTexts.filter((text) => text === 'Upload File').length, 2);
  assert.ok(refusedTexts.includes('Upload file'));
  assert.ok(refusedTexts.some((text) => text !== 'Yes' && text !== 'No' && text !== 'Submit Application' && text !== 'Upload File' && text !== 'Upload file'));

  const ageOptionSel = `[data-field-path="cf0f1bc7-7ce6-4eb3-aebc-b6562141cb68"] label[for="${ageEntry.optionFor[1]}"]`;
  const ageGuard = await evalJson(guardScript(ageOptionSel));
  assert.equal(guardVerdict(ageGuard, 'pick', { text: '30-39' }), null);
  assert.notEqual(guardVerdict(ageGuard, 'pick', { text: 'Under 30' }), null);
  await run(['click', ageOptionSel]);
  const afterAgeSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.deepEqual(afterAgeSnap.fieldEntries.find((entry) => entry.path === 'cf0f1bc7-7ce6-4eb3-aebc-b6562141cb68')?.selected, ['30-39']);

  const ethEntry = snap.fieldEntries.find((entry) => entry.path === '1e21d43f-548e-481a-aa5f-f048c73f3de3');
  const ethOptionText = ethEntry.options[0];
  const ethOptionSel = `[data-field-path="1e21d43f-548e-481a-aa5f-f048c73f3de3"] label[for="${ethEntry.optionFor[0]}"]`;
  const ethGuard = await evalJson(guardScript(ethOptionSel));
  assert.equal(guardVerdict(ethGuard, 'pick', { text: ethOptionText }), null);
  await run(['click', ethOptionSel]);
  const afterEthClick = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.ok(afterEthClick.fieldEntries.find((entry) => entry.path === '1e21d43f-548e-481a-aa5f-f048c73f3de3')?.selected.includes(ethOptionText));
  await run(['click', ethOptionSel]);
  const afterEthUnclick = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(afterEthUnclick.fieldEntries.find((entry) => entry.path === '1e21d43f-548e-481a-aa5f-f048c73f3de3')?.selected.includes(ethOptionText), false);

  const titleGuard = await evalJson(guardScript('label[for="cf0f1bc7-7ce6-4eb3-aebc-b6562141cb68"]'));
  assert.notEqual(guardVerdict(titleGuard, 'pick', { text: 'What is your current age?' }), null);

  await run(['eval', '--stdin'], `(() => {
    const loc = document.querySelector('label[for="_systemfield_location"]');
    for (const cls of [...loc.classList]) {
      if (cls.startsWith('_required_')) loc.classList.remove(cls);
    }
    const res = document.querySelector('label[for="_systemfield_resume"]');
    res.classList.add('_required_f7cvd_91');
    return true;
  })()`);
  const flipped = parseAshbyForm(validateSnapshot(await evalJson(READ_SCRIPT)));
  const flippedStd = new Map(flipped.standard.map((entry) => [entry.fieldKey, entry]));
  assert.equal(flippedStd.get('_systemfield_resume')?.required, true);
  assert.equal(flippedStd.get('_systemfield_location')?.required, false);

  assert.equal(guardVerdict(await evalJson(guardScript('button.ashby-application-form-submit-button')), 'submit'), null);

  const initialConfSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(initialConfSnap.confirmation.formShown, true);
  assert.equal(initialConfSnap.confirmation.success, false);
  assert.equal(initialConfSnap.confirmation.failure, false);

  const failureHtml = '<div class="ashby-application-form-failure-container" role="alert"><h3>We couldn\'t submit your application</h3><p>Please try again.</p></div>';
  await run(['eval', '--stdin'], `(() => {
    const formEl = document.getElementById('form');
    const wrap = document.createElement('div');
    wrap.innerHTML = ${JSON.stringify(failureHtml)};
    formEl.prepend(wrap.firstElementChild);
    const badgeWrap = document.createElement('div');
    badgeWrap.className = 'grecaptcha-badge';
    badgeWrap.style.cssText = 'width:256px;height:60px';
    const f1 = document.createElement('iframe');
    f1.src = 'about:blank';
    f1.style.cssText = 'width:256px;height:60px;border:0';
    badgeWrap.appendChild(f1);
    document.body.appendChild(badgeWrap);
    const f2 = document.createElement('iframe');
    f2.src = 'about:blank?size=invisible';
    f2.style.cssText = 'width:256px;height:60px;border:0';
    document.body.appendChild(f2);
    return true;
  })()`);
  const failureSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(failureSnap.confirmation.failure, true);
  assert.ok(failureSnap.confirmation.failureText.includes("couldn't submit"));
  assert.equal(failureSnap.confirmation.formShown, true);
  const blankFrames = failureSnap.iframes.filter((frame) => frame.host === '');
  assert.equal(blankFrames.length, 2);
  assert.ok(blankFrames.every((frame) => frame.badge === true));

  const successHtml = '<div class="ashby-application-form-success-container" role="status"><h2>Success</h2><p>Thanks for applying.</p></div>';
  await run(['eval', '--stdin'], `(() => {
    document.getElementById('form').innerHTML = ${JSON.stringify(successHtml)};
    return true;
  })()`);
  const successSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(successSnap.confirmation.success, true);
  assert.ok(successSnap.confirmation.text.includes('Thanks for applying'));
  assert.equal(successSnap.confirmation.failure, false);
  assert.equal(successSnap.confirmation.formShown, false);

  const blockedHtml = '<div class="ashby-application-form-blocked-application-container" role="alert"><h3>We couldn\'t submit your application</h3><div>Applications are closed for you.</div></div>';
  await run(['eval', '--stdin'], `(() => {
    document.getElementById('form').innerHTML = ${JSON.stringify(blockedHtml)};
    return true;
  })()`);
  const blockedSnap = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(blockedSnap.confirmation.failure, true);
  assert.equal(blockedSnap.confirmation.success, false);
  assert.equal(blockedSnap.confirmation.formShown, false);
});

test('parseAshbyForm handles edge cases, drift canary, unsupported widgets, tel rules and urlVerdict', () => {
  const baseEntry = {
    hasTitle: true,
    titleRequired: false,
    controlRequired: false,
    description: '',
    widget: 'text',
    inputType: 'text',
    options: [],
    visible: true,
    survey: false,
    section: '',
  };
  const makeSnap = (extraEntries, overrides = {}) => validateSnapshot({
    url: 'https://jobs.ashbyhq.com/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application',
    form: { found: true, id: 'form' },
    fieldEntries: [
      { ...baseEntry, path: '_systemfield_name', title: 'Name', titleRequired: true, controlRequired: true },
      { ...baseEntry, path: '_systemfield_email', title: 'Email', titleRequired: true, controlRequired: true, inputType: 'email' },
      ...extraEntries,
    ],
    ...overrides,
  });

  assert.throws(
    () => parseAshbyForm(validateSnapshot({
      url: 'https://jobs.ashbyhq.com/ashby/x/application',
      form: { found: true, id: 'form' },
      fieldEntries: [
        { ...baseEntry, path: '_systemfield_name', title: 'Name', titleRequired: false, controlRequired: true },
        { ...baseEntry, path: '_systemfield_email', title: 'Email', titleRequired: false, controlRequired: true, inputType: 'email' },
      ],
    })),
    (err) => err instanceof UserError && /could not tell which Ashby questions are required/.test(err.message),
  );

  assert.throws(
    () => parseAshbyForm(makeSnap([], { fieldEntriesTruncated: true })),
    (err) => err instanceof UserError && /more questions than cv-apply reads/.test(err.message),
  );

  assert.throws(
    () => parseAshbyForm(validateSnapshot({ url: 'https://jobs.ashbyhq.com/ashby/x/application', form: { found: true, id: 'form' }, fieldEntries: [] })),
    (err) => err instanceof UserError && /found no questions/.test(err.message),
  );

  assert.throws(
    () => parseAshbyForm(validateSnapshot({
      url: 'https://jobs.ashbyhq.com/ashby/x/application',
      form: { found: true, id: 'form' },
      fieldEntries: [{ ...baseEntry, path: '_systemfield_name', title: 'Name', titleRequired: true, controlRequired: true }],
    })),
    (err) => err instanceof UserError && /no email field/.test(err.message),
  );

  const unsupportedForm = parseAshbyForm(makeSnap([
    { ...baseEntry, path: 'u_auto', title: 'City', widget: 'autocomplete' },
    { ...baseEntry, path: 'u_drop', title: 'Source', widget: 'dropdown' },
    { ...baseEntry, path: 'u_date', title: 'Start date', widget: 'date' },
    { ...baseEntry, path: 'u_edu', title: 'Education', widget: 'education' },
    { ...baseEntry, path: 'u_unk', title: 'Custom', widget: 'unknown' },
    { ...baseEntry, path: 'u_file', title: 'Portfolio', widget: 'file' },
  ]));
  const skipByKey = new Map(unsupportedForm.onScreenOnly.map((entry) => [entry.fieldKey, entry]));
  assert.match(skipByKey.get('u_auto')?.reason, /search-as-you-type/);
  assert.match(skipByKey.get('u_drop')?.reason, /dropdown/);
  assert.match(skipByKey.get('u_date')?.reason, /date question/);
  assert.match(skipByKey.get('u_edu')?.reason, /education history/);
  assert.match(skipByKey.get('u_unk')?.reason, /question type/);
  assert.equal(skipByKey.get('u_file')?.reason, 'asks for a file cv-apply does not upload');

  const telForm = parseAshbyForm(makeSnap([
    { ...baseEntry, path: 'p_emerg', title: 'Emergency contact phone', inputType: 'tel' },
    { ...baseEntry, path: 'p_one', title: 'Phone', inputType: 'tel' },
    { ...baseEntry, path: 'p_two', title: 'Phone number', inputType: 'tel' },
  ]));
  assert.equal(telForm.standard.find((entry) => entry.fieldKey === 'p_one')?.role, 'phone');
  assert.equal(telForm.fields.find((entry) => entry.fieldKey === 'p_emerg')?.kind, 'text');
  assert.equal(telForm.fields.find((entry) => entry.fieldKey === 'p_two')?.kind, 'text');

  const surveyForm = parseAshbyForm(makeSnap([
    { ...baseEntry, path: 's_cand', title: 'Work preferences', survey: true, section: 'Candidate Questionnaire' },
    { ...baseEntry, path: 's_eeo', title: 'Gender', survey: true, section: 'Diversity Survey' },
  ]));
  assert.equal(surveyForm.fields.find((entry) => entry.fieldKey === 's_cand')?.block, null);
  assert.equal(surveyForm.fields.find((entry) => entry.fieldKey === 's_eeo')?.block, 'eeoc');

  const noTitleForm = parseAshbyForm(makeSnap([
    { ...baseEntry, path: 'q_notitle', title: '', hasTitle: false },
  ]));
  assert.deepEqual(noTitleForm.onScreenOnly[0], {
    fieldKey: 'q_notitle',
    label: '',
    required: true,
    reason: 'has no question text',
  });

  const longOptForm = parseAshbyForm(makeSnap([
    { ...baseEntry, path: 'q_longopt', title: 'Pick one', widget: 'radio-group', options: ['a'.repeat(205), 'Ok'] },
  ]));
  assert.equal(longOptForm.onScreenOnly[0]?.reason, 'has an option longer than 200 characters');

  assert.equal(urlVerdict('https://jobs.ashbyhq.com/ashby/x/application', ['jobs.ashbyhq.com'], ['/ashby/x/application'], 'L'), null);
  assert.match(urlVerdict('https://evil.example/ashby/x/application', ['jobs.ashbyhq.com'], ['/ashby/x/application'], 'L'), /now on https:\/\/evil\.example/);
});

test('guardVerdict press and pick allow only Ashby answer controls', () => {
  const pressBase = {
    count: 1,
    tag: 'button',
    typeAttr: null,
    yesnoOption: true,
    inYesno: true,
    dataOption: 'no',
    formOwner: false,
    formAttr: false,
    inSubmitArea: false,
    fieldPath: 'q1',
    submitLike: true,
    visible: true,
    disabled: false,
    text: 'No',
  };
  assert.equal(guardVerdict(pressBase, 'press', { text: 'No' }), null);
  for (const [override, opts] of [
    [{}, { text: '' }],
    [{}, { text: 'Yes' }],
    [{ typeAttr: 'submit' }, { text: 'No' }],
    [{ formOwner: true }, { text: 'No' }],
    [{ formAttr: true }, { text: 'No' }],
    [{ inSubmitArea: true }, { text: 'No' }],
    [{ yesnoOption: false }, { text: 'No' }],
    [{ inYesno: false }, { text: 'No' }],
    [{ dataOption: 'maybe' }, { text: 'No' }],
    [{ fieldPath: '' }, { text: 'No' }],
    [{ tag: 'a' }, { text: 'No' }],
  ]) {
    assert.notEqual(guardVerdict({ ...pressBase, ...override }, 'press', opts), null);
  }
  assert.match(guardVerdict({ ...pressBase, visible: false }, 'press', { text: 'No' }), /hidden or disabled/);

  const pickBase = {
    count: 1,
    tag: 'label',
    optionLabel: true,
    controlType: 'radio',
    fieldPath: 'q2',
    controlFieldPath: 'q2',
    submitLike: false,
    interactiveChild: false,
    controlDisabled: false,
    visible: true,
    text: '30-39',
  };
  assert.equal(guardVerdict(pickBase, 'pick', { text: '30-39' }), null);
  assert.equal(guardVerdict({ ...pickBase, controlType: 'checkbox' }, 'pick', { text: '30-39' }), null);
  for (const [override, opts] of [
    [{}, { text: '' }],
    [{}, { text: 'Under 30' }],
    [{ tag: 'div' }, { text: '30-39' }],
    [{ optionLabel: false }, { text: '30-39' }],
    [{ controlType: 'text' }, { text: '30-39' }],
    [{ fieldPath: '', controlFieldPath: '' }, { text: '30-39' }],
    [{ controlFieldPath: 'other' }, { text: '30-39' }],
    [{ submitLike: true }, { text: '30-39' }],
    [{ interactiveChild: true }, { text: '30-39' }],
    [{ controlDisabled: true }, { text: '30-39' }],
  ]) {
    assert.notEqual(guardVerdict({ ...pickBase, ...override }, 'pick', opts), null);
  }
});

test('validateSnapshot keeps Ashby options and optionFor aligned, and readAshbyField and unplannedAshbyEntries read entries', () => {
  const snap = validateSnapshot({
    fieldEntries: [
      { path: 'e1', options: ['A', '', 'C'], optionFor: ['a', 'b', 'c'] },
      { path: 'e2', options: ['X', 'Y'] },
    ],
  });
  assert.deepEqual(snap.fieldEntries[0].options, ['A', 'C']);
  assert.deepEqual(snap.fieldEntries[0].optionFor, ['a', 'c']);
  assert.deepEqual(snap.fieldEntries[1].optionFor, []);

  assert.deepEqual(readAshbyField({ kind: 'text' }, { visible: true, value: ' Jane ' }), { present: true, onScreen: 'Jane' });
  assert.deepEqual(readAshbyField({ kind: 'yes-no' }, { visible: true, selected: ['No'] }), { present: true, onScreen: 'No' });
  assert.deepEqual(readAshbyField({ kind: 'multi-choice' }, { visible: true, selected: ['English', 'French'] }), { present: true, onScreen: ['English', 'French'] });
  assert.deepEqual(readAshbyField({ kind: 'file' }, { text: 'Resume backend.pdf Replace', busy: false }, { pdfName: 'backend.pdf' }), { present: true, onScreen: 'backend.pdf' });
  assert.deepEqual(readAshbyField({ kind: 'file' }, { text: 'Resume backend.pdf Replace', busy: true }, { pdfName: 'backend.pdf' }), { present: true, onScreen: null });
  assert.deepEqual(readAshbyField({ kind: 'text' }, null), { present: false, onScreen: '' });
  assert.deepEqual(readAshbyField({ kind: 'file' }, null, { pdfName: 'backend.pdf' }), { present: false, onScreen: null });

  const unplanned = unplannedAshbyEntries({
    fieldEntries: [
      { path: 'k', title: 'Known', hasTitle: true, widget: 'text', visible: true, value: '' },
      { path: 'u_yn', title: 'Sponsor?*', hasTitle: true, titleRequired: true, widget: 'yesno', options: ['Yes', 'No'], visible: true, value: '' },
      { path: 'u_txt', title: 'Website', hasTitle: true, titleRequired: false, controlRequired: false, widget: 'text', visible: true, value: '' },
      { path: 'u_date', title: 'Start date', hasTitle: true, titleRequired: false, widget: 'date', visible: true, value: '' },
      { path: 'u_hid', title: 'Hidden', hasTitle: true, titleRequired: true, widget: 'text', visible: false, value: '' },
    ],
  }, ['k']);
  assert.equal(unplanned.length, 3);
  assert.deepEqual(unplanned.map((entry) => entry.key), ['u_yn', 'u_txt', 'u_date']);
  assert.equal(unplanned[0].kind, 'yes-no');
  assert.equal(unplanned[0].required, true);
  assert.equal(unplanned[0].empty, true);
  assert.equal(unplanned[1].required, false);
  assert.equal(unplanned[1].empty, true);
  assert.equal(unplanned[2].kind, 'on-screen-only');

  assert.equal(revealedField({ key: 'x', label: 'When can you start?', kind: 'on-screen-only', options: [], required: true }, []), null);
});

test('createFormBrowser guards and clicks the Ashby submit button once', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');

  const ashbyPage = formPage({ source: 'ashby', url: 'https://jobs.ashbyhq.com/acme/7458d4e9-da2e-47bd-98cb-adfda43d42b2' });
  const fakeScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + '\\n');
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: ${JSON.stringify(ashbyPage.url)} } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify({ count: 1, tag: 'button', type: '', submitLike: true, visible: true, disabled: false, text: 'Submit Application' }) } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const expectedPrefix = ['--session', browserSessions(home).form, '--json', '--profile', join(home, FORM_PROFILE_DIR), '--headed', '--no-webmcp'];
  const browser = createFormBrowser({ bin: binPath, home, page: ashbyPage });

  browser.checkSubmit();
  let logs = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(logs.some((entry) => entry.argv.includes('click')), false);

  browser.submit();
  logs = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const clickLogs = logs.filter((entry) => entry.argv.includes('click'));
  assert.equal(clickLogs.length, 1);
  assert.deepEqual(clickLogs[0].argv.slice(expectedPrefix.length), ['click', 'button.ashby-application-form-submit-button']);

  assert.throws(
    () => browser.fill('[id="_systemfield_name"]', 'Ada'),
    (err) => err instanceof FormStop && err.kind === 'refused',
  );
});

test('createFormBrowser keeps a redacted trace of its browser calls and marks a vanished target with targetCount 0', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(join(home, 'pdfs'), { recursive: true, mode: 0o700 });
  const pdfPath = join(home, 'pdfs', 'ada.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4\nfake-cv\n');
  writeFileSync(pdfPath, pdfBytes);
  const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

  const binPath = join(tmp, 'fake-agent-browser');
  const statePath = join(tmp, 'state.json');

  const fakeScript = `#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (argv.includes('eval') && (stdin.includes('HTMLInputElement.prototype') || stdin.includes('HTMLSelectElement.prototype'))) {
  if (state.failFill) {
    process.stdout.write(JSON.stringify({ success: false, error: 'fill failed typing Ada Secret Answer at https://job-boards.greenhouse.io/gitlab/jobs/1?token=abc123' }) + '\\n');
    process.exit(1);
  }
  if (state.failEvalReason) {
    process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: false, reason: 'fill failed typing Ada Secret Answer at https://job-boards.greenhouse.io/gitlab/jobs/1?token=abc123' }) } }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: true }) } }) + '\\n');
  process.exit(0);
}
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: state.url || 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  const result = stdin.includes('HTMLInputElement.prototype') || stdin.includes('HTMLSelectElement.prototype')
    ? { ok: true }
    : (state.guard || { count: 1, tag: 'input', type: 'text' });
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(result) } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  let tick = 1000;
  const clock = () => {
    const current = tick;
    tick += 10;
    return current;
  };

  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const browser = createFormBrowser({
    bin: binPath,
    home,
    page,
    pdf: { file: 'pdfs/ada.pdf', name: 'Ada_Lovelace_CV.pdf', sha256: pdfSha },
    clock,
  });

  browser.open();
  browser.fill('[id="first_name"]', 'Ada Secret Answer');
  writeFileSync(statePath, JSON.stringify({ guard: { count: 1, tag: 'input', type: 'file' } }));
  browser.upload('[id="resume"]');
  browser.screenshot(join(home, 'submissions', 'shot.png'));
  browser.read();

  writeFileSync(statePath, JSON.stringify({ guard: { count: 0 } }));
  assert.throws(
    () => browser.click('[id="react-select-x-option-0"]'),
    (err) => err instanceof FormStop && err.kind === 'refused' && err.details?.targetCount === 0,
  );

  writeFileSync(statePath, JSON.stringify({ guard: { count: 2 } }));
  assert.throws(
    () => browser.click('[id="react-select-x-option-0"]'),
    (err) => err instanceof FormStop && err.kind === 'refused' && err.details?.targetCount === 2,
  );

  writeFileSync(statePath, JSON.stringify({ failFill: true, guard: { count: 1, tag: 'input', type: 'text' } }));
  assert.throws(
    () => browser.fill('[id="first_name"]', 'Ada Secret Answer'),
  );

  writeFileSync(statePath, JSON.stringify({ failEvalReason: true, guard: { count: 1, tag: 'input', type: 'text' } }));
  assert.throws(
    () => browser.fill('[id="first_name"]', 'Ada Secret Answer'),
  );

  const trace = browser.trace();
  const serialized = JSON.stringify(trace);
  assert.equal(serialized.includes('Ada Secret Answer'), false);
  assert.equal(serialized.includes('token=abc123'), false);
  assert.equal(serialized.includes('Ada_Lovelace_CV'), false);
  assert.equal(serialized.includes(home), false);
  assert.equal(serialized.includes('shot.png'), false);

  assert.ok(trace.calls.some((entry) => entry.call === 'guard' && entry.guard?.count === 0 && typeof entry.refused === 'string'));
  const readEntry = trace.calls.find((entry) => entry.call === 'read');
  assert.ok(readEntry);
  assert.equal(typeof readEntry.read?.controls, 'number');
  assert.equal(typeof readEntry.read?.alerts, 'number');
  assert.equal(typeof readEntry.read?.menuOptionCount, 'number');
  assert.ok(Array.isArray(readEntry.read?.menuOptions));

  const fillEntry = trace.calls.find((entry) => entry.call === 'fill' && !entry.error);
  assert.deepEqual(fillEntry?.target, '[id="first_name"]');
  assert.equal('text' in fillEntry, false);

  const errorEntries = trace.calls.filter((entry) => typeof entry.error === 'string');
  assert.equal(errorEntries.length, 2);
  assert.equal(errorEntries[0].error, 'agent-browser eval failed (exit 1)');
  assert.ok(errorEntries[1].error.includes('<redacted>'));
  assert.ok(errorEntries[1].error.includes('https://job-boards.greenhouse.io/gitlab/jobs/1'));
  assert.equal(errorEntries[1].error.includes('Ada Secret Answer'), false);
  assert.equal(errorEntries[1].error.includes('?token'), false);

  for (const entry of trace.calls) {
    assert.equal(typeof entry.at, 'number');
    assert.equal(typeof entry.ms, 'number');
  }
});

test('createFormBrowser keeps only the newest MAX_TRACE_CALLS calls', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  let tick = 1000;
  const clock = () => {
    const current = tick;
    tick += 10;
    return current;
  };
  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const browser = createFormBrowser({
    home,
    page,
    clock,
    spawn: () => ({ status: 0, stdout: JSON.stringify({ success: true, data: { ok: true } }) + '\n', stderr: '' }),
  });

  for (let i = 0; i < MAX_TRACE_CALLS + 5; i += 1) {
    browser.wait(1);
  }

  const trace = browser.trace();
  assert.equal(trace.dropped, 5);
  assert.equal(trace.truncated, true);
  assert.equal(trace.calls.length, MAX_TRACE_CALLS);
  assert.ok(trace.calls[0].at > 0);
});

test('parseAshbyForm and parseLeverForm detect number-only inputs', () => {
  const baseEntry = {
    hasTitle: true,
    titleRequired: false,
    controlRequired: false,
    description: '',
    widget: 'text',
    inputType: 'text',
    options: [],
    visible: true,
    survey: false,
    section: '',
  };
  const ashby = parseAshbyForm(validateSnapshot({
    url: 'https://jobs.ashbyhq.com/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application',
    form: { found: true, id: 'form' },
    fieldEntries: [
      { ...baseEntry, path: '_systemfield_name', title: 'Name', titleRequired: true, controlRequired: true },
      { ...baseEntry, path: '_systemfield_email', title: 'Email', titleRequired: true, controlRequired: true, inputType: 'email' },
      { ...baseEntry, path: 'n_salary', title: 'Expected salary (USD/year)', inputType: 'number' },
      { ...baseEntry, path: 'n_years', title: 'How many years of experience do you have?', inputType: 'number' },
      { ...baseEntry, path: 'n_notice', title: 'Notice period', inputType: 'number' },
      { ...baseEntry, path: 'n_other', title: 'Team size managed', inputType: 'number' },
    ],
  }));
  const ashbyByKey = new Map(ashby.fields.map((field) => [field.fieldKey, field]));
  for (const key of ['n_salary', 'n_years', 'n_notice', 'n_other']) {
    assert.equal(ashbyByKey.get(key)?.kind, 'number');
    assert.equal(ashbyByKey.get(key)?.multiline, false);
  }

  const cardTemplate = JSON.stringify({
    fields: [
      { id: 'f0', text: 'Expected salary (USD/year)', type: 'text', required: true },
      { id: 'f1', text: 'Notice period in days', type: 'number', required: false },
    ],
  }).replace(/"/g, '&quot;');
  const cardId = '11111111-1111-4111-8111-111111111111';
  const lever = parseLeverForm(`
    <form>
      <input type="text" name="name" required />
      <input type="email" name="email" required />
      <input type="hidden" name="cards[${cardId}][baseTemplate]" value="${cardTemplate}" />
      <input type="number" name="cards[${cardId}][field0]" required />
      <input type="text" name="cards[${cardId}][field1]" />
    </form>
  `);
  const leverByKey = new Map(lever.fields.map((field) => [field.fieldKey, field]));
  assert.equal(leverByKey.get(`cards[${cardId}][field0]`)?.kind, 'number');
  assert.equal(leverByKey.get(`cards[${cardId}][field0]`)?.multiline, false);
  assert.equal(leverByKey.get(`cards[${cardId}][field1]`)?.kind, 'number');
  assert.equal(leverByKey.get(`cards[${cardId}][field1]`)?.multiline, false);
});

test('READ_SCRIPT reads inputType number even when a hidden input precedes it in an Ashby entry', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const html = `<!doctype html><html><body>
    <div class="ashby-application-form-container">
      <form id="form">
        <div class="ashby-application-form-field-entry" data-field-path="_systemfield_email">
          <label class="ashby-application-form-question-title _required_" for="_systemfield_email">Email</label>
          <input id="_systemfield_email" type="email" required />
        </div>
        <div class="ashby-application-form-field-entry" data-field-path="sal_num">
          <label class="ashby-application-form-question-title _required_" for="sal_num">Expected salary (USD/year)</label>
          <input type="hidden" name="sal_num_hidden" value="1" />
          <input id="sal_num" type="number" required />
        </div>
      </form>
    </div>
  </body></html>`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-real-ashby-num-'));
  const session = `cv-apply-ashby-num-${process.pid}`;
  const launch = ['--session', session, '--json', '--profile', profileDir, '--no-webmcp'];
  t.after(() => {
    spawnSync('agent-browser', [...launch, 'close'], { encoding: 'utf8', timeout: 30000 });
    server.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = async (args, input) => {
    const child = execFileAsync('agent-browser', [...launch, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    child.child.stdin.end(input ?? '');
    const { stdout } = await child;
    return JSON.parse(stdout).data;
  };
  const evalJson = async (script) => {
    const data = await run(['eval', '--stdin'], script);
    return JSON.parse(typeof data === 'string' ? data : data.result);
  };

  const port = server.address().port;
  await run(['open', `http://127.0.0.1:${port}/ashby/test/application`]);
  const snap = validateSnapshot(await evalJson(READ_SCRIPT));
  const salaryEntry = snap.fieldEntries.find((entry) => entry.path === 'sal_num');
  assert.equal(salaryEntry?.widget, 'text');
  assert.equal(salaryEntry?.inputType, 'number');
  assert.equal(salaryEntry?.inputId, 'sal_num');
  const parsed = parseAshbyForm(snap);
  assert.equal(parsed.fields.find((field) => field.fieldKey === 'sal_num')?.kind, 'number');
});

test('unplannedControls, unplannedAshbyEntries, revealedField, guardVerdict, createFormBrowser, and screenHash handle number inputs', () => {
  const unplanned = unplannedControls({
    controls: [
      { tag: 'input', type: 'number', name: 'q_num', label: 'Expected salary (USD/year)', required: true, visible: true, value: '' },
    ],
  }, 'lever', new Set());
  assert.equal(unplanned.length, 1);
  assert.equal(unplanned[0].kind, 'number');

  const ashbyUnplanned = unplannedAshbyEntries({
    fieldEntries: [
      { path: 'u_num', title: 'Notice period', hasTitle: true, titleRequired: true, widget: 'text', inputType: 'number', options: ['ignored'], visible: true, value: '' },
    ],
  }, []);
  assert.equal(ashbyUnplanned.length, 1);
  assert.equal(ashbyUnplanned[0].kind, 'number');
  assert.deepEqual(ashbyUnplanned[0].options, []);

  const rev = revealedField({ key: 'u_num', label: 'Notice period', required: true, kind: 'number', multiline: true, options: [] }, []);
  assert.equal(rev?.kind, 'number');
  assert.equal(rev?.multiline, false);

  const numInfo = { count: 1, tag: 'input', type: 'number', id: 'sal', name: 'sal', autocomplete: '', ariaLabel: '', label: 'Salary', text: '', multiline: false, submitLike: false, reactSelectPart: false };
  assert.equal(guardVerdict(numInfo, 'fill', { text: '' }), null);
  assert.equal(guardVerdict(numInfo, 'fill', { text: '2500' }), null);
  assert.equal(guardVerdict(numInfo, 'fill', { text: '2500.5' }), null);
  for (const bad of ['2000-2500', '90,000', '2 weeks', '-10', ' 2500 ', '999999999.99999999', '0.0000001']) {
    assert.equal(guardVerdict(numInfo, 'fill', { text: bad }), NUMBER_FILL_REFUSAL, bad);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-guard-num-'));
  try {
    const home = join(tmp, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
    const browser = createFormBrowser({
      home,
      page,
      spawn: (_bin, args) => {
        if (args.includes('url')) return { status: 0, stdout: JSON.stringify({ success: true, data: { url: page.url } }) + '\n', stderr: '' };
        if (args.includes('eval')) return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(numInfo) } }) + '\n', stderr: '' };
        return { status: 0, stdout: JSON.stringify({ success: true, data: { ok: true } }) + '\n', stderr: '' };
      },
    });
    assert.throws(
      () => browser.fill('[name="sal"]', '2000-2500'),
      (err) => err instanceof FormStop && err.kind === 'refused' && err.details?.numberInput === true && err.message === NUMBER_FILL_REFUSAL,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const textHash = screenHash({
    url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002',
    fields: [{ fieldKey: 'q_sal', onScreen: '2000', controlKind: 'text' }],
    resumeShown: true,
    unplannedKeys: [],
  });
  const numberHash = screenHash({
    url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002',
    fields: [{ fieldKey: 'q_sal', onScreen: '2000', controlKind: 'number' }],
    resumeShown: true,
    unplannedKeys: [],
  });
  assert.notEqual(textHash, numberHash);
});

test('createFormBrowser and stagePdf verify storage safety before spawning agent-browser or staging files', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;
  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });

  let spawns = 0;
  const countingSpawn = () => {
    spawns += 1;
    return { status: 0, stdout: JSON.stringify({ success: true, data: { ok: true } }) + '\n', stderr: '' };
  };

  const permHome = join(tmp, 'perm-home');
  mkdirSync(permHome, { mode: 0o755 });
  chmodSync(permHome, 0o755);
  assert.throws(() => createFormBrowser({ home: permHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);

  const realHome = join(tmp, 'real-home');
  mkdirSync(realHome, { mode: 0o700 });
  const symHome = join(tmp, 'sym-home');
  symlinkSync(realHome, symHome);
  assert.throws(() => createFormBrowser({ home: symHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);

  const uidHome = join(tmp, 'uid-home');
  initHome(uidHome);
  assert.throws(() => createFormBrowser({ home: uidHome, page, spawn: countingSpawn, expectedUid: wrongUid }), UserError);
  assert.equal(spawns, 0);

  const badProfileHome = join(tmp, 'bad-profile-home');
  initHome(badProfileHome);
  writeFileSync(join(badProfileHome, 'browser-profile', 'Cookies'), 'keep-me', { mode: 0o600 });

  mkdirSync(join(badProfileHome, FORM_PROFILE_DIR), { mode: 0o755 });
  chmodSync(join(badProfileHome, FORM_PROFILE_DIR), 0o755);
  assert.throws(() => createFormBrowser({ home: badProfileHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);
  rmSync(join(badProfileHome, FORM_PROFILE_DIR), { recursive: true, force: true });

  writeFileSync(join(badProfileHome, FORM_PROFILE_DIR), 'not-a-dir', { mode: 0o600 });
  assert.throws(() => createFormBrowser({ home: badProfileHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);
  rmSync(join(badProfileHome, FORM_PROFILE_DIR), { force: true });

  mkdirSync(join(badProfileHome, FORM_PROFILE_DIR), { mode: 0o700 });
  assert.throws(() => createFormBrowser({ home: badProfileHome, page, spawn: countingSpawn, expectedUid: wrongUid }), UserError);
  assert.equal(spawns, 0);
  rmSync(join(badProfileHome, FORM_PROFILE_DIR), { recursive: true, force: true });

  symlinkSync(join(badProfileHome, 'browser-profile'), join(badProfileHome, FORM_PROFILE_DIR));
  assert.throws(() => createFormBrowser({ home: badProfileHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);
  assert.equal(lstatSync(join(badProfileHome, FORM_PROFILE_DIR)).isSymbolicLink(), true);
  assert.equal(readFileSync(join(badProfileHome, 'browser-profile', 'Cookies'), 'utf8'), 'keep-me');
  unlinkSync(join(badProfileHome, FORM_PROFILE_DIR));

  symlinkSync(join(badProfileHome, 'browser-profile'), join(badProfileHome, FORM_UPLOAD_DIR));
  assert.throws(() => createFormBrowser({ home: badProfileHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);
  assert.equal(lstatSync(join(badProfileHome, FORM_UPLOAD_DIR)).isSymbolicLink(), true);
  assert.equal(readFileSync(join(badProfileHome, 'browser-profile', 'Cookies'), 'utf8'), 'keep-me');
  unlinkSync(join(badProfileHome, FORM_UPLOAD_DIR));

  const aliasHome = join(tmp, 'alias-home');
  initHome(aliasHome);
  updateDocument(aliasHome, 'config', (cfg) => {
    cfg.browser.profileDir = FORM_PROFILE_DIR;
  });
  assert.throws(() => createFormBrowser({ home: aliasHome, page, spawn: countingSpawn }), UserError);
  assert.equal(spawns, 0);

  const liveHome = join(tmp, 'live-home');
  initHome(liveHome);
  writeFileSync(join(liveHome, 'browser-profile', 'Cookies'), 'untouched', { mode: 0o600 });
  const browser = createFormBrowser({ home: liveHome, page, spawn: countingSpawn });
  mkdirSync(join(liveHome, FORM_PROFILE_DIR), { mode: 0o700 });
  chmodSync(join(liveHome, FORM_PROFILE_DIR), 0o755);
  assert.throws(() => browser.open(), UserError);
  assert.throws(() => browser.resetProfile(), UserError);
  assert.throws(() => browser.removeProfile(), UserError);
  assert.throws(() => browser.close(), UserError);
  assert.equal(spawns, 0);
  assert.equal(statSync(join(liveHome, FORM_PROFILE_DIR)).mode & 0o777, 0o755);

  rmSync(join(liveHome, FORM_PROFILE_DIR), { recursive: true, force: true });
  symlinkSync(join(liveHome, 'browser-profile'), join(liveHome, FORM_PROFILE_DIR));
  assert.throws(() => browser.open(), UserError);
  assert.throws(() => browser.resetProfile(), UserError);
  assert.throws(() => browser.removeProfile(), UserError);
  assert.throws(() => browser.close(), UserError);
  assert.equal(spawns, 0);
  assert.equal(readFileSync(join(liveHome, 'browser-profile', 'Cookies'), 'utf8'), 'untouched');

  const stageRoot = join(tmp, 'stage-root');
  mkdirSync(stageRoot, { mode: 0o700 });
  const uploadDir = join(stageRoot, FORM_UPLOAD_DIR);
  const staged = stagePdf(uploadDir, 'Ada_CV.pdf', Buffer.from('%PDF-1.4\n'));
  assert.equal(statSync(uploadDir).mode & 0o777, 0o700);
  assert.equal(statSync(staged).mode & 0o777, 0o600);

  assert.throws(() => stagePdf(uploadDir, '../evil.pdf', Buffer.from('x')), UserError);

  chmodSync(uploadDir, 0o755);
  assert.throws(() => stagePdf(uploadDir, 'Ada_CV.pdf', Buffer.from('%PDF-1.4\n')), UserError);
  rmSync(uploadDir, { recursive: true, force: true });

  const symTarget = join(tmp, 'sym-stage-target');
  mkdirSync(symTarget, { mode: 0o700 });
  symlinkSync(symTarget, uploadDir);
  assert.throws(() => stagePdf(uploadDir, 'Ada_CV.pdf', Buffer.from('%PDF-1.4\n')), UserError);
  unlinkSync(uploadDir);

  chmodSync(stageRoot, 0o755);
  assert.throws(() => stagePdf(uploadDir, 'Ada_CV.pdf', Buffer.from('%PDF-1.4\n')), UserError);
});

test('createFormBrowser fill, search, and select deliver values via eval --stdin without argv exposure and scrub BrowserError', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-stdin-fill-'));
  try {
    const home = join(tmp, 'secret-home-dir');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
    const calls = [];
    let failMode = null;
    const browser = createFormBrowser({
      home,
      page,
      spawn: (_bin, args, opts) => {
        calls.push({ args, input: opts?.input ?? '' });
        if (args.includes('url')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { url: page.url } }) + '\n', stderr: '' };
        }
        if (args.includes('eval')) {
          const input = String(opts?.input ?? '');
          const isAction = input.includes('HTMLInputElement.prototype') || input.includes('HTMLSelectElement.prototype');
          if (isAction && failMode === 'secret') {
            return {
              status: 1,
              stdout: JSON.stringify({
                success: false,
                error: `action failed with ${home} value=TopSecretAnswer42 option=ChoiceSecret99 at https://job-boards.greenhouse.io/gitlab/jobs/8955474002?token=leak123#frag`,
              }) + '\n',
              stderr: '',
            };
          }
          if (isAction && failMode === 'eval-reason') {
            return {
              status: 0,
              stdout: JSON.stringify({
                success: true,
                data: {
                  result: JSON.stringify({
                    ok: false,
                    reason: `action failed with ${home} value=TopSecretAnswer42 option=ChoiceSecret99 at https://job-boards.greenhouse.io/gitlab/jobs/8955474002?token=leak123#frag`,
                  }),
                },
              }) + '\n',
              stderr: '',
            };
          }
          if (isAction && failMode === 'covered') {
            return {
              status: 1,
              stdout: JSON.stringify({
                success: false,
                error: `Element '[id="q_1"]' is covered by <div class="modal-backdrop"> when filling TopSecretAnswer42`,
              }) + '\n',
              stderr: '',
            };
          }
          const result = isAction
            ? { ok: true }
            : { count: 1, tag: input.includes('q_sel') ? 'select' : 'input', type: 'text', visible: true, disabled: false };
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(result) } }) + '\n', stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: { ok: true } }) + '\n', stderr: '' };
      },
    });

    browser.fill('[id="q_text"]', 'TopSecretAnswer42');
    browser.search('[id="q_loc"]', 'SecretLocation88');
    browser.select('[id="q_sel"]', 'ChoiceSecret99');

    for (const c of calls) {
      const joinedArgs = c.args.join(' ');
      assert.equal(joinedArgs.includes('TopSecretAnswer42'), false);
      assert.equal(joinedArgs.includes('SecretLocation88'), false);
      assert.equal(joinedArgs.includes('ChoiceSecret99'), false);
    }
    assert.ok(calls.some((c) => c.args.includes('eval') && c.args.includes('--stdin') && c.input.includes('TopSecretAnswer42')));
    assert.ok(calls.some((c) => c.args.includes('eval') && c.args.includes('--stdin') && c.input.includes('SecretLocation88')));
    assert.ok(calls.some((c) => c.args.includes('eval') && c.args.includes('--stdin') && c.input.includes('ChoiceSecret99')));

    failMode = 'secret';
    assert.throws(
      () => browser.fill('[id="q_text"]', 'TopSecretAnswer42'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message, 'agent-browser eval failed (exit 1)');
        assert.equal(err.message.includes('TopSecretAnswer42'), false);
        assert.equal(err.message.includes('ChoiceSecret99'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('token=leak123'), false);
        assert.equal(err.message.includes('#frag'), false);
        return true;
      },
    );
    assert.throws(
      () => browser.select('[id="q_sel"]', 'ChoiceSecret99'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message, 'agent-browser eval failed (exit 1)');
        assert.equal(err.message.includes('TopSecretAnswer42'), false);
        assert.equal(err.message.includes('ChoiceSecret99'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('token=leak123'), false);
        assert.equal(err.message.includes('#frag'), false);
        return true;
      },
    );

    failMode = 'eval-reason';
    assert.throws(
      () => browser.fill('[id="q_text"]', 'TopSecretAnswer42'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message.includes('TopSecretAnswer42'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('token=leak123'), false);
        assert.equal(err.message.includes('#frag'), false);
        assert.ok(err.message.includes('<redacted>'));
        assert.ok(err.message.includes('https://job-boards.greenhouse.io/gitlab/jobs/8955474002'));
        return true;
      },
    );
    assert.throws(
      () => browser.select('[id="q_sel"]', 'ChoiceSecret99'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message.includes('ChoiceSecret99'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('token=leak123'), false);
        assert.equal(err.message.includes('#frag'), false);
        assert.ok(err.message.includes('<redacted>'));
        assert.ok(err.message.includes('https://job-boards.greenhouse.io/gitlab/jobs/8955474002'));
        return true;
      },
    );

    failMode = 'covered';
    assert.throws(
      () => browser.fill('[id="q_text"]', 'TopSecretAnswer42'),
      (err) => err instanceof FormStop && err.kind === 'covered' && err.details?.pageText === '<div class="modal-backdrop">',
    );

    const fScript = fillScript('[id="q"]', 'val');
    const sScript = selectScript('[id="s"]', 'Opt');
    assert.ok(fScript.includes('HTMLInputElement.prototype') && fScript.includes('_valueTracker'));
    assert.ok(sScript.includes('HTMLSelectElement.prototype'));
    assert.equal(scrubBrowserText('covered by <div class="a"> at https://x.com/p?k=1#h with sec', ['sec']).includes('covered by <div class="a">'), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
