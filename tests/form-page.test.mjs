import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { FORM_PROFILE_DIR, FORM_SESSION, READ_SCRIPT, createFormBrowser, guardScript } from '../scripts/lib/form-browser.mjs';
import {
  FormStop,
  SENSITIVE_TEXT,
  compareField,
  controlsFor,
  fieldSelector,
  formPage,
  guardVerdict,
  pageStop,
  readField,
  revealedField,
  screenHash,
  submitOutcome,
  unplannedControls,
  validateSnapshot,
} from '../scripts/lib/form-page.mjs';
import { questionIdFor } from '../scripts/lib/questions.mjs';
import { UserError } from '../scripts/lib/store.mjs';

const greenhouseFixture = readFileSync(new URL('./fixtures/greenhouse-form.html', import.meta.url), 'utf8');
const leverFixture = readFileSync(new URL('./fixtures/lever-form.html', import.meta.url), 'utf8');
const greenhouseConfirmationFixture = readFileSync(new URL('./fixtures/greenhouse-confirmation.html', import.meta.url), 'utf8');
const leverThanksFixture = readFileSync(new URL('./fixtures/lever-thanks.html', import.meta.url), 'utf8');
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
    (err) => err instanceof UserError && /US job boards/.test(err.message),
  );

  const uuid = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  const euLever = formPage({ source: 'lever', url: `https://jobs.eu.lever.co/palantir/${uuid}` });
  assert.equal(euLever.source, 'lever');
  assert.equal(euLever.url, `https://jobs.eu.lever.co/palantir/${uuid}/apply`);
  assert.equal(euLever.resumeSelector, '[name="resume"]');
  assert.equal(euLever.check(`https://jobs.eu.lever.co/palantir/${uuid}/apply`), null);
  assert.match(euLever.check(`https://jobs.eu.lever.co/palantir/00000000-0000-0000-0000-000000000000/apply`), /left the job's form page/);
  assert.match(euLever.check(`https://jobs.eu.lever.co/other/${uuid}/apply`), /left the job's form page/);

  assert.throws(
    () => formPage({ source: 'ashby', url: 'https://jobs.ashbyhq.com/acme/123' }),
    (err) => err instanceof UserError && /Greenhouse and Lever/.test(err.message),
  );
  assert.throws(
    () => formPage({ source: 'linkedin', sourceId: '123456' }),
    (err) => err instanceof UserError && /Greenhouse and Lever/.test(err.message),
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

  assert.equal(readField(textField, controlsFor(snapshot, 'greenhouse', 'does_not_exist'), { snapshot }).present, false);
  assert.equal(readField(textField, controlsFor(snapshot, 'greenhouse', 'q_hidden'), { snapshot }).present, false);
  assert.equal(fieldSelector('greenhouse', 'first_name,extra'), '[id="first_name"]');
  assert.equal(fieldSelector('lever', 'cards[1][field0]', 'Yes'), '[name="cards[1][field0]"][value="Yes"]');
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
  mkdirSync(join(home, 'pdfs'), { recursive: true });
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
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(state.guard || { count: 1, tag: 'input', type: 'text' }) } }) + '\\n');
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
    pdf: { file: 'pdfs/ada.pdf', name: 'ada.pdf', sha256: pdfSha },
  });

  assert.equal('press' in browser, false);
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

  writeFileSync(pdfPath, Buffer.from('tampered'));
  assert.throws(
    () => browser.upload('[id="resume"]'),
    (err) => err instanceof FormStop && err.kind === 'upload',
  );

  const logs = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const expectedPrefix = ['--session', FORM_SESSION, '--json', '--profile', profileDir, '--headed', '--no-webmcp'];
  for (const entry of logs) {
    assert.deepEqual(entry.argv.slice(0, expectedPrefix.length), expectedPrefix);
  }
  assert.equal(logs.some((entry) => entry.argv.includes('fill')), false);
  assert.equal(logs.some((entry) => entry.argv.includes('click')), false);
  const uploadLog = logs.find((entry) => entry.argv.includes('upload'));
  assert.deepEqual(uploadLog.argv.slice(expectedPrefix.length), ['upload', '[id="resume"]', realpathSync(pdfPath)]);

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
  assert.deepEqual(lvSnap.resume, { working: false, success: false, failure: false });

  await run(['eval', '--stdin'], '(() => { document.querySelector(".resume-upload-success").style.display = "inline-block"; return true; })()');
  const lvSuccess = validateSnapshot(await evalJson(READ_SCRIPT));
  assert.equal(lvSuccess.resume.success, true);

  const lvSubmitGuard = await evalJson(guardScript('form#application-form #btn-submit, form#application-form .template-btn-submit'));
  assert.equal(lvSubmitGuard.count, 1);
  assert.equal(lvSubmitGuard.submitLike, true);
  assert.equal(lvSubmitGuard.visible, true);
  assert.equal(lvSubmitGuard.disabled, false);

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

test('createFormBrowser submit flips to post-submit read-only state and supports afterSubmit mode', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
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
  const expectedPrefix = ['--session', FORM_SESSION, '--json', '--profile', profileDir, '--headed', '--no-webmcp'];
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
