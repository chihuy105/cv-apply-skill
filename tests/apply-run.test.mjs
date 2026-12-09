import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { closeFormWindow, fillApply, reviewApply } from '../scripts/lib/apply-run.mjs';
import { FORM_PROFILE_DIR } from '../scripts/lib/form-browser.mjs';
import { validateSnapshot } from '../scripts/lib/form-page.mjs';
import { parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { answerQuestion, loadForm, saveForm } from '../scripts/lib/questions.mjs';
import { disableApply, enableApply, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readApplyLock, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const leverHtml = readFileSync(new URL('./fixtures/lever-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-01T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50 }, pollMs: 1, settleMs: 1, passes: 3 };

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, envExtra = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, TZ: 'UTC', ...envExtra },
    encoding: 'utf8',
  });
}

function readyGreenhouseFixture() {
  const parsed = JSON.parse(greenhouseRaw);
  parsed.compliance = parsed.compliance.filter((block) => block.type === 'eeoc');
  return JSON.stringify(parsed);
}

function setupGreenhouse(t) {
  const home = makeHome(t);
  const jobId = 'greenhouse:4012345';
  const profileId = 'backend';
  const cvId = 'cv-backend-1';
  const title = 'Backend Engineer (Python)';

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend Python roles',
        cvId,
        cvTitle: 'Backend CV',
        search: {
          keywords: ['Python'],
          locations: ['Remote, Canada'],
          workTypes: ['remote'],
          seniority: ['mid-senior'],
          postedWithin: 'week',
        },
      },
      NOW,
    );
    writeFileSync(join(home, `pdfs/${profileId}.pdf`), PDF_BYTES, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: `pdfs/${profileId}.pdf` };
  });

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@example.com',
        phone: '+1 555 0100',
        location: 'Remote, Canada',
        currentCompany: 'Current Co',
        links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }],
        cvId,
      },
      { confirmed: true, now: NOW },
    );
    enableApply(config, 'greenhouse', false, NOW);
    config.autoSubmit.dailyCap = 3;
    config.autoSubmit.riskAcceptedAt = NOW;
  });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId] = {
      id: jobId,
      source: 'greenhouse',
      sourceId: '4012345',
      board: 'examplecorp',
      url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
      title,
      company: 'Example Corp',
      location: 'Remote, Canada',
      status: 'potential',
      selectedProfileId: profileId,
      descriptionSha256: null,
      alternates: [],
      cvDecision: {
        action: 'use',
        cvId,
        profileId,
        overlapPercent: 75,
        jobTitle: title,
        descriptionSha256: null,
        decidedAt: NOW,
      },
    };
  });

  const form = parseGreenhouseForm(readyGreenhouseFixture());
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
  });

  const answers = [
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1002').questionId, value: 'No', scope: 'never' },
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1003').questionId, value: 'No', scope: 'region' },
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1004').questionId, value: 'No', scope: 'never' },
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1005').questionId, value: 'Canada', scope: 'never' },
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1007').questionId, value: 5, scope: 'global' },
    { questionId: form.fields.find((f) => f.fieldKey === 'question_1011').questionId, value: true, scope: 'never' },
  ];
  for (const item of answers) {
    answerQuestion(home, { jobId, ...item }, { now: NOW });
  }

  return { home, jobId, profileId, cvId, form };
}

function setupLever(t) {
  const home = makeHome(t);
  const uuid = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  const jobId = `lever:${uuid}`;
  const profileId = 'backend';
  const cvId = 'cv-backend-1';
  const title = 'Backend Engineer';

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend roles',
        cvId,
        cvTitle: 'Backend CV',
        search: {
          keywords: ['Python'],
          locations: ['Remote, Canada'],
          workTypes: ['remote'],
          seniority: ['mid-senior'],
          postedWithin: 'week',
        },
      },
      NOW,
    );
    writeFileSync(join(home, `pdfs/${profileId}.pdf`), PDF_BYTES, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: `pdfs/${profileId}.pdf` };
  });

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@example.com',
        phone: '+1 555 0100',
        location: 'Remote, Canada',
        currentCompany: null,
        links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }],
        cvId,
      },
      { confirmed: true, now: NOW },
    );
    enableApply(config, 'lever', false, NOW);
    config.autoSubmit.dailyCap = 3;
    config.autoSubmit.riskAcceptedAt = NOW;
  });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId] = {
      id: jobId,
      source: 'lever',
      sourceId: uuid,
      board: 'examplecorp',
      url: `https://jobs.lever.co/examplecorp/${uuid}`,
      title,
      company: 'Example Corp',
      location: 'Remote, Canada',
      status: 'potential',
      selectedProfileId: profileId,
      descriptionSha256: null,
      alternates: [],
      cvDecision: {
        action: 'use',
        cvId,
        profileId,
        overlapPercent: 75,
        jobTitle: title,
        descriptionSha256: null,
        decidedAt: NOW,
      },
    };
  });

  const form = parseLeverForm(leverHtml);
  saveForm(home, jobId, {
    source: 'lever',
    formUrl: `https://jobs.lever.co/examplecorp/${uuid}/apply`,
    readFrom: `https://jobs.lever.co/examplecorp/${uuid}/apply`,
    fetchedAt: NOW,
    ...form,
  });

  const answers = [
    { questionId: form.fields.find((f) => f.fieldKey.endsWith('[field0]') && f.label.includes('legally authorized')).questionId, value: 'Yes', scope: 'region' },
    { questionId: form.fields.find((f) => f.fieldKey.endsWith('[field1]') && f.label.includes('sponsorship')).questionId, value: 'No', scope: 'region' },
    { questionId: form.fields.find((f) => f.label.startsWith('Language Skill')).questionId, value: ['English (ENG)'], scope: 'never' },
    { questionId: form.fields.find((f) => f.label.startsWith('How did you hear')).questionId, value: 'LinkedIn', scope: 'never' },
    { questionId: form.fields.find((f) => f.label.includes('AI notetakers')).questionId, value: 'Yes, I consent', scope: 'never' },
  ];
  for (const item of answers) {
    answerQuestion(home, { jobId, ...item }, { now: NOW });
  }

  return { home, jobId, profileId, cvId, form };
}

function buildStateFromPlan(home, plan, savedForm) {
  const source = plan.form.source;
  const fieldByKey = new Map(savedForm.fields.map((f) => [f.fieldKey.split(',')[0], f]));
  const controls = [];

  for (const field of plan.fields) {
    const key = field.fieldKey.split(',')[0];
    const formField = fieldByKey.get(key);
    const id = source === 'greenhouse' ? key : '';
    const name = source === 'lever' ? key : key;

    if (field.kind === 'file') {
      controls.push({
        tag: 'input',
        type: 'file',
        id,
        name,
        label: field.label,
        required: field.required === true,
        visible: false,
        files: [],
      });
      continue;
    }

    if (source === 'greenhouse') {
      if (field.kind === 'yes-no' || field.kind === 'single-choice' || field.kind === 'multi-choice' || field.kind === 'checkbox') {
        controls.push({
          tag: 'input',
          type: 'text',
          id,
          name,
          label: field.label,
          required: field.required === true,
          visible: true,
          combobox: true,
          selected: [],
          options: formField ? [...formField.options] : [],
        });
      } else {
        controls.push({
          tag: 'input',
          type: 'text',
          id,
          name,
          label: field.label,
          required: field.required === true,
          visible: true,
          value: '',
        });
      }
      continue;
    }

    if (field.kind === 'yes-no' || (field.kind === 'single-choice' && !key.endsWith('[field2]'))) {
      for (const option of formField?.options ?? []) {
        controls.push({
          tag: 'input',
          type: 'radio',
          id: '',
          name: key,
          label: field.label,
          required: field.required === true,
          visible: true,
          value: option,
          checked: false,
        });
      }
    } else if (field.kind === 'multi-choice') {
      for (const option of formField?.options ?? []) {
        controls.push({
          tag: 'input',
          type: 'checkbox',
          id: '',
          name: key,
          label: field.label,
          required: field.required === true,
          visible: true,
          value: option,
          checked: false,
        });
      }
    } else if (field.kind === 'single-choice') {
      controls.push({
        tag: 'select',
        type: 'select',
        id: '',
        name: key,
        label: field.label,
        required: field.required === true,
        visible: true,
        options: formField ? [...formField.options] : [],
        selected: [],
      });
    } else {
      controls.push({
        tag: formField?.multiline ? 'textarea' : 'input',
        type: formField?.multiline ? 'textarea' : 'text',
        id: '',
        name: key,
        label: field.label,
        required: field.required === true,
        visible: true,
        value: '',
      });
    }
  }

  return {
    url: source === 'greenhouse' ? plan.form.formUrl : plan.form.formUrl,
    title: plan.title,
    text: 'Application form',
    form: { found: true, id: 'application-form' },
    controls,
    menuOptions: [],
    iframes: [],
    alerts: [],
    sensitiveInputs: 0,
    submit: { present: true, visible: true, disabled: false, text: 'Submit application' },
    resume: { working: false, success: false, failure: false },
  };
}

function matchSelector(control, selector) {
  const idMatch = /\[id="([^"]+)"\]/.exec(selector);
  const nameMatch = /\[name="([^"]+)"\]/.exec(selector);
  const valMatch = /\[value="([^"]+)"\]/.exec(selector);
  if (idMatch && control.id !== idMatch[1]) return false;
  if (nameMatch && control.name !== nameMatch[1]) return false;
  if (valMatch && control.value !== valMatch[1]) return false;
  return Boolean(idMatch || nameMatch);
}

function createFakeBrowserHarness(home, plan, savedForm, hooks = {}) {
  const state = buildStateFromPlan(home, plan, savedForm);
  const log = [];
  let openComboKey = null;
  let leverReadAfterUpload = 0;

  function factory({ page }) {
    const profileDir = join(home, FORM_PROFILE_DIR);
    return {
      resetProfile() {
        log.push({ op: 'resetProfile' });
        mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      },
      close() {
        log.push({ op: 'close' });
      },
      removeProfile() {
        log.push({ op: 'removeProfile' });
        rmSync(profileDir, { recursive: true, force: true });
      },
      open() {
        log.push({ op: 'open', url: page.url });
        if (hooks.onOpen) hooks.onOpen();
      },
      url() {
        log.push({ op: 'url' });
        return state.url;
      },
      read() {
        log.push({ op: 'read' });
        if (hooks.onRead) hooks.onRead(state, { leverReadAfterUpload });
        if (state.resume.working) {
          leverReadAfterUpload += 1;
          if (hooks.leverFinishAt && leverReadAfterUpload >= hooks.leverFinishAt) {
            state.resume.working = false;
            state.resume.success = true;
            if (hooks.onLeverSuccess) hooks.onLeverSuccess(state);
          }
        }
        return validateSnapshot(structuredClone(state));
      },
      fill(selector, text) {
        log.push({ op: 'fill', selector, text });
        if (hooks.ignoreFill && hooks.ignoreFill(selector)) return;
        const hits = state.controls.filter((c) => matchSelector(c, selector));
        for (const c of hits) {
          if (c.combobox) {
            const opts = hooks.menuOverride?.[c.id] ?? c.options ?? [];
            state.menuOptions = opts
              .filter((o) => o.toLowerCase().includes(text.toLowerCase()) || o === text)
              .map((o, i) => ({ id: `react-select-${c.id}-option-${i}`, text: o, selected: false }));
          } else {
            c.value = text;
          }
        }
      },
      check(selector) {
        log.push({ op: 'check', selector });
        for (const c of state.controls.filter((item) => matchSelector(item, selector))) {
          if (c.type === 'radio') {
            for (const sib of state.controls.filter((s) => s.name === c.name)) sib.checked = false;
          }
          c.checked = true;
        }
      },
      uncheck(selector) {
        log.push({ op: 'uncheck', selector });
        for (const c of state.controls.filter((item) => matchSelector(item, selector))) {
          c.checked = false;
        }
      },
      select(selector, label) {
        log.push({ op: 'select', selector, label });
        for (const c of state.controls.filter((item) => matchSelector(item, selector))) {
          c.selected = [label];
        }
      },
      click(selector) {
        log.push({ op: 'click', selector });
        if (selector.startsWith('[id="react-select-')) {
          const optId = /\[id="([^"]+)"\]/.exec(selector)[1];
          const opt = state.menuOptions.find((o) => o.id === optId);
          if (opt && openComboKey) {
            const combo = state.controls.find((c) => c.id === openComboKey);
            if (combo) {
              if (!combo.selected.includes(opt.text)) combo.selected.push(opt.text);
              if (hooks.onSelect) hooks.onSelect(openComboKey, opt.text, state);
            }
          }
          state.menuOptions = [];
          openComboKey = null;
          return;
        }
        const combo = state.controls.find((c) => matchSelector(c, selector) && c.combobox);
        if (combo) {
          if (openComboKey === combo.id) {
            state.menuOptions = [];
            openComboKey = null;
          } else {
            openComboKey = combo.id;
            const opts = hooks.menuOverride?.[combo.id] ?? combo.options ?? [];
            state.menuOptions = opts.map((o, i) => ({ id: `react-select-${combo.id}-option-${i}`, text: o, selected: false }));
          }
        }
      },
      upload(selector) {
        log.push({ op: 'upload', selector });
        const target = state.controls.find((c) => matchSelector(c, selector));
        if (target) target.files = [plan.pdf.name];
        if (hooks.onUpload) hooks.onUpload(state);
      },
      screenshot(path) {
        log.push({ op: 'screenshot', path });
        writeFileSync(path, 'PNG', { mode: 0o600 });
      },
      wait(ms) {
        log.push({ op: 'wait', ms });
      },
    };
  }

  return { state, log, factory };
}

test('fillApply fills a Greenhouse form to review without tokens or submit calls', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(result.step, 'fill');
  assert.match(result.screenSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.window, 'open');
  assert.match(result.note, /Nothing has been sent/);
  assert.equal(result.fields.find((r) => r.fieldKey === 'first_name').onScreen, 'Jane');
  assert.equal(result.fields.find((r) => r.fieldKey === 'question_1005').onScreen, 'Canada');
  assert.deepEqual(result.fields.find((r) => r.fieldKey === 'question_1011').onScreen, ['I certify']);

  const ops = harness.log.map((e) => e.op);
  assert.equal(ops[0], 'resetProfile');
  assert.equal(ops[1], 'open');
  assert.ok(ops.indexOf('upload') < ops.indexOf('fill'));
  assert.equal(harness.log.some((e) => /submit/i.test(e.selector || '')), false);

  const shotPath = join(home, result.screenshot);
  assert.equal(existsSync(shotPath), true);
  assert.equal(statSync(shotPath).mode & 0o777, 0o600);
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  const pending = readOptionalDocument(home, 'pending');
  assert.deepEqual(pending.tokens, []);
  assert.deepEqual(pending.pending, []);
});

test('fillApply handles Lever CV parse wait, settle re-check and clearing prefilled fields', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let overwroteOnSettle = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverFinishAt: 3,
    onUpload(state) {
      state.resume.working = true;
    },
    onLeverSuccess(state) {
      state.controls.find((c) => c.name === 'org').value = 'Wrong Parsed Co';
    },
    onRead(state) {
      if (!overwroteOnSettle && state.controls.find((c) => c.name === 'email').value === 'jane@example.com') {
        overwroteOnSettle = true;
        state.controls.find((c) => c.name === 'email').value = 'parsed-wrong@example.com';
      }
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(result.fields.find((r) => r.fieldKey === 'email').onScreen, 'jane@example.com');
  assert.equal(result.fields.find((r) => r.fieldKey === 'org').onScreen, '');
  assert.equal(harness.log.filter((e) => e.op === 'fill' && e.selector === '[name="email"]').length, 2);
});

test('fillApply stops on persistent mismatch, closes window and releases lock', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    ignoreFill: (selector) => selector === '[id="first_name"]',
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.equal(result.window, 'closed');
  assert.ok(harness.log.some((e) => e.op === 'close'));
  assert.ok(harness.log.some((e) => e.op === 'removeProfile'));
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal(existsSync(join(home, FORM_PROFILE_DIR)), false);
});

test('fillApply saves revealed unplanned question so user can answer, prepare and fill again', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSelect(key, _val, state) {
      if (key === 'question_1002' && !state.controls.some((c) => c.id === 'question_999')) {
        state.controls.push({
          tag: 'input',
          type: 'text',
          id: 'question_999',
          name: 'question_999',
          label: 'Describe your visa details*',
          required: true,
          visible: true,
          value: '',
        });
      }
    },
  });

  const first = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(first.outcome, 'stopped');
  assert.equal(first.kind, 'unplanned');
  assert.equal(first.questions.length, 1);
  assert.equal(first.questions[0].saved, true);

  const updatedForm = loadForm(home, jobId);
  const revealed = updatedForm.fields.find((f) => f.fieldKey === 'question_999');
  assert.ok(revealed);
  assert.equal(revealed.revealed, true);

  answerQuestion(home, { jobId, questionId: revealed.questionId, value: 'Citizen', scope: 'never' }, { now: NOW });
  const secondPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(secondPlan.fields.find((f) => f.fieldKey === 'question_999').value, 'Citizen');

  const harness2 = createFakeBrowserHarness(home, secondPlan, loadForm(home, jobId));
  const second = fillApply(home, jobId, { browserFactory: harness2.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(second.outcome, 'review');
  assert.equal(second.fields.find((r) => r.fieldKey === 'question_999').onScreen, 'Citizen');
});

test('revealed optional absent field passes while plain missing required field stops', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
    fields: [
      ...form.fields,
      {
        fieldKey: 'question_opt_rev',
        label: 'Optional revealed detail',
        description: '',
        required: false,
        kind: 'text',
        multiline: false,
        options: [],
        block: null,
        questionId: 'q-optrev000001',
        revealed: true,
      },
    ],
  });
  answerQuestion(home, { jobId, questionId: 'q-optrev000001', value: 'Extra', scope: 'never' }, { now: NOW });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, loadForm(home, jobId));
  harness.state.controls = harness.state.controls.filter((c) => c.id !== 'question_opt_rev');

  const okRes = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(okRes.outcome, 'review');

  closeFormWindow(home, { browserFactory: harness.factory });
  const { home: home2, jobId: jobId2, form: form2 } = setupGreenhouse(t);
  const plan2 = prepareApply(home2, jobId2, { now: NOW, timeZone: TZ });
  const harness2 = createFakeBrowserHarness(home2, plan2, form2);
  harness2.state.controls = harness2.state.controls.filter((c) => c.id !== 'question_1002');
  const stopRes = fillApply(home2, jobId2, { browserFactory: harness2.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(stopRes.outcome, 'stopped');
  assert.equal(stopRes.kind, 'missing');
});

test('captcha check keeps window and lock open, and reviewApply finishes without mutating form or browser', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let injected = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead(state) {
      if (!injected && state.controls.find((c) => c.id === 'first_name').value === 'Jane') {
        injected = true;
        state.iframes.push({ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true });
      }
    },
  });

  const stopped = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.kind, 'check');
  assert.equal(stopped.window, 'open');
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(harness.log.some((e) => e.op === 'close'), false);

  harness.state.iframes = [];
  const formPath = join(home, 'forms', 'greenhouse_4012345.json');
  const mtimeBefore = statSync(formPath).mtimeMs;
  const logLenBefore = harness.log.length;

  const reviewed = reviewApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ });
  assert.equal(reviewed.outcome, 'review');
  assert.equal(reviewed.step, 'review');
  assert.equal(statSync(formPath).mtimeMs, mtimeBefore);
  const reviewOps = harness.log.slice(logLenBefore).map((e) => e.op);
  assert.deepEqual(reviewOps, ['read', 'screenshot']);
});

test('reviewApply requires lock and fillApply refuses when lock is held for another job', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let calls = 0;
  const factory = () => {
    calls += 1;
    return {};
  };
  assert.throws(
    () => reviewApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /No application/.test(err.message),
  );
  acquireApplyLock(home, 'lever:11111111-1111-1111-1111-111111111111', NOW);
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /already in progress/.test(err.message),
  );
  assert.equal(calls, 0);
});

test('fillApply re-runs gates and rejects disabled source, changed answers or changed PDF before opening browser', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let calls = 0;
  const factory = () => {
    calls += 1;
    return {};
  };

  updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /Greenhouse is off/.test(err.message),
  );
  assert.equal(readApplyLock(home, NOW), null);

  updateDocument(home, 'config', (config) => enableApply(config, 'greenhouse', false, NOW));
  answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === 'question_1002').questionId, value: 'Yes', scope: 'never' }, { now: NOW });
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /saved answers or the form changed/.test(err.message),
  );

  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const changedPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 /Kids [2 0 R 3 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
  writeFileSync(join(home, 'pdfs/backend.pdf'), changedPdf);
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /CV PDF changed/.test(err.message),
  );
  assert.equal(calls, 0);
});

test('optional empty unknown control goes in leftEmpty; prefilled optional unknown stops as unplanned', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  harness.state.controls.push({ tag: 'input', type: 'text', id: 'extra_opt', name: 'extra_opt', label: 'How did you hear?', required: false, visible: true, value: '' });

  const okRes = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(okRes.outcome, 'review');
  assert.deepEqual(okRes.leftEmpty, [{ label: 'How did you hear?', required: false }]);

  const { home: home2, jobId: jobId2, form: form2 } = setupGreenhouse(t);
  const plan2 = prepareApply(home2, jobId2, { now: NOW, timeZone: TZ });
  const harness2 = createFakeBrowserHarness(home2, plan2, form2);
  harness2.state.controls.push({ tag: 'input', type: 'text', id: 'extra_prefill', name: 'extra_prefill', label: 'Referral code', required: false, visible: true, value: 'PREFILLED' });
  const stopRes = fillApply(home2, jobId2, { browserFactory: harness2.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(stopRes.outcome, 'stopped');
  assert.equal(stopRes.kind, 'unplanned');
});

test('combobox missing option stops with mismatch naming the option', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    menuOverride: { question_1005: ['United Kingdom', 'Vietnam'] },
  });

  const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'mismatch');
  assert.match(res.reason, /Canada/);
});

test('open throwing cleans up window, profile and lock before rethrowing', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onOpen() {
      throw new Error('browser crashed');
    },
  });

  assert.throws(() => fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ }), /browser crashed/);
  assert.ok(harness.log.some((e) => e.op === 'close'));
  assert.ok(harness.log.some((e) => e.op === 'removeProfile'));
  assert.equal(readApplyLock(home, NOW), null);
});

test('Lever upload failure stops with kind upload', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onUpload(state) {
      state.resume.failure = true;
    },
  });

  const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'upload');
  assert.equal(readApplyLock(home, NOW), null);
});

test('closeFormWindow returns false without profile dir and true after closing and deleting it', (t) => {
  const home = makeHome(t);
  let calls = 0;
  const factory = () => {
    calls += 1;
    return {
      close() {
        calls += 1;
      },
      removeProfile() {
        calls += 1;
      },
    };
  };
  assert.equal(closeFormWindow(home, { browserFactory: factory }), false);
  assert.equal(calls, 0);

  const profileDir = join(home, FORM_PROFILE_DIR);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  assert.equal(closeFormWindow(home, { browserFactory: factory }), true);
  assert.equal(calls, 3);
  assert.equal(existsSync(profileDir), false);
});

test('CLI apply fill, review and abort work with fake agent-browser executable', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  const unprepared = runCli(home, ['apply', 'fill', jobId]);
  assert.equal(unprepared.status, 2);

  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const noLockReview = runCli(home, ['apply', 'review', jobId]);
  assert.equal(noLockReview.status, 2);

  const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-cli-ab-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + '\\n');
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('screenshot')) {
  const idx = argv.indexOf('screenshot');
  writeFileSync(argv[idx + 1], 'PNG');
  process.stdout.write(JSON.stringify({ success: true, data: { path: argv[idx + 1] } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  const snap = {
    url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    title: 'Backend Engineer',
    text: 'Apply',
    form: { found: true, id: 'application-form' },
    controls: [],
    menuOptions: [],
    iframes: [{ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true }],
    alerts: [],
    sensitiveInputs: 0,
    submit: { present: true, visible: true, disabled: false, text: 'Submit' },
    resume: { working: false, success: false, failure: false },
  };
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(snap) } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const filled = runCli(home, ['apply', 'fill', jobId], { CV_APPLY_AGENT_BROWSER: binPath });
  assert.equal(filled.status, 3, filled.stderr);
  const fillOut = JSON.parse(filled.stdout);
  assert.equal(fillOut.outcome, 'stopped');
  assert.equal(fillOut.kind, 'check');

  const logsAfterFill = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).argv);
  for (const cmd of ['fill', 'click', 'upload', 'press']) {
    assert.equal(logsAfterFill.some((argv) => argv.includes(cmd)), false);
  }

  const aborted = runCli(home, ['apply', 'abort', jobId], { CV_APPLY_AGENT_BROWSER: binPath });
  assert.equal(aborted.status, 0, aborted.stderr);
  assert.equal(JSON.parse(aborted.stdout).windowClosed, true);

  const countBeforeSecondAbort = readFileSync(logPath, 'utf8').trim().split('\n').length;
  const secondAbort = runCli(home, ['apply', 'abort', jobId], { CV_APPLY_AGENT_BROWSER: binPath });
  assert.equal(secondAbort.status, 0, secondAbort.stderr);
  assert.equal(JSON.parse(secondAbort.stdout).windowClosed, false);
  const countAfterSecondAbort = readFileSync(logPath, 'utf8').trim().split('\n').length;
  assert.equal(countAfterSecondAbort, countBeforeSecondAbort);
});
