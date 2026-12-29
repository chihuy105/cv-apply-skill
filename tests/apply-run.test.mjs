import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, buildMcpPayload, switchApplicationsAccount, syncApplication } from '../scripts/lib/applications.mjs';
import { DIALOG_OUTLINE_FILE, FILL_TRACE_FILE, REVIEW_CONTENT_FILE, SEND_APPROVAL_FILE, TOKEN_MS, abortApply, beginSubmit, completeSubmit, createItviecAttendedContext, issueToken, listPending, prepareApply, readSendApproval, readyApply, releaseHold, submissionDir } from '../scripts/lib/apply.mjs';
import { closeApplyWindow, closeFormWindow, fillApply, loadContext, questionsApply, readReviewContent, resultApply, reviewApply, reviewWithToken, sendApply } from '../scripts/lib/apply-run.mjs';
import { BrowserError } from '../scripts/lib/discover.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { FORM_PROFILE_DIR, FORM_UPLOAD_DIR } from '../scripts/lib/form-browser.mjs';
import { allowance, normalizeLimits } from '../scripts/lib/apply-limits.mjs';
import { FormStop, NUMBER_FILL_REFUSAL, classifySiteBlock, formPage, pageStop, submitOutcome, validateSnapshot } from '../scripts/lib/form-page.mjs';
import { parseAshbyForm, parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { verifyInboxApproval, writeInboxDoc } from '../scripts/lib/inbox.mjs';
import {
  LINKEDIN_NO_RESULT,
  LINKEDIN_NO_REVIEW,
  LINKEDIN_ONE_PAGE_NO_CV_NOTICE,
  LINKEDIN_ONE_PAGE_RESUME_SHAPE,
  LINKEDIN_ONE_PAGE_SHAPE,
  LINKEDIN_OWN_EMAIL_ENABLE_CMD,
  LINKEDIN_OWN_EMAIL_NOTE,
  LINKEDIN_OWN_EMAIL_ORIGIN,
  expectedLinkedInPlanEmail,
  isValidLinkedInEmail,
  parseEasyApplyDialog,
  parseLinkedInRead,
  resolveLinkedInEmailField,
  reviewPageHasPlannedLinkedInEmail,
} from '../scripts/lib/linkedin-apply.mjs';
import { answerQuestion, forgetQuestion, loadForm, questionIdFor, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { clearReviewShots } from '../scripts/lib/review-shots.mjs';
import { assertScheduledFill, assertScheduledSend } from '../scripts/lib/schedule-guard.mjs';
import { disableApply, disableLinkedinOwnEmail, disableUnattended, enableApply, enableInboxRemoteSend, enableItviecUnattended, enableLinkedinOwnEmail, enableSource, enableUnattended, setApplicant, setStartDateSetting, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, browserSessions, initHome, readApplyLock, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const leverHtml = readFileSync(new URL('./fixtures/lever-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-01T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };
const linkedinEasyApplyRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');
const linkedinLocationRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-location.html', import.meta.url), 'utf8');
const linkedinOnePageRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page.html', import.meta.url), 'utf8').trim();
const linkedinOnePageLarionRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page-larion.html', import.meta.url), 'utf8').trim();
const linkedinOnePageLarionResumeRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page-larion-resume.html', import.meta.url), 'utf8').trim();
const ACCOUNT_EMAIL = 'jane@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const LINKEDIN_EMAIL = 'alex@example.com';
const LINKEDIN_ACCOUNT = { account: { email: LINKEDIN_EMAIL } };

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

function turnOnUnattended(home) {
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
}

function readyGreenhouseFixture() {
  const parsed = JSON.parse(greenhouseRaw);
  parsed.compliance = parsed.compliance.filter((block) => block.type === 'eeoc');
  return JSON.stringify(parsed);
}

function makeFreshDecision(home, job, overrides = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  return buildCvDecisionRecord(
    home,
    profilesDoc,
    job,
    {
      action: 'use',
      cvId: 'cv-backend-1',
      profileId: 'backend',
      overlapPercent: 75,
      jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
      jobTagSource: 'input',
      matchedTags: ['Backend', 'Python', 'PostgreSQL'],
      matchedSkills: ['Python', 'PostgreSQL'],
      matchedRoles: ['Backend'],
      missingTags: ['AWS'],
      missingSkills: ['AWS'],
      ...overrides,
    },
    NOW,
  );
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
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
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
    const entry = {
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
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 75 });
    doc.jobs[jobId] = entry;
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
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });

  return { home, jobId, profileId, cvId, form };
}

function setupGreenhouseWithLocation(t) {
  const setup = setupGreenhouse(t);
  const doc = JSON.parse(readyGreenhouseFixture());
  doc.location_questions = [
    { description: null, label: 'Longitude', required: true, fields: [{ name: 'longitude', type: 'input_hidden', values: [] }] },
    { description: null, label: 'Latitude', required: true, fields: [{ name: 'latitude', type: 'input_hidden', values: [] }] },
    { description: null, label: 'Location', required: true, fields: [{ name: 'location', type: 'input_text', values: [] }] },
  ];
  const form = parseGreenhouseForm(JSON.stringify(doc));
  saveForm(setup.home, setup.jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
  });
  return { ...setup, form };
}

function setupLever(t, { location = 'Remote, Canada' } = {}) {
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
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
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
        location,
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
    const entry = {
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
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 75 });
    doc.jobs[jobId] = entry;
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
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });

  return { home, jobId, profileId, cvId, form };
}

function buildStateFromPlan(home, plan, savedForm) {
  const source = plan.form.source;
  const fieldByKey = new Map(savedForm.fields.map((f) => [f.fieldKey.split(',')[0], f]));
  const controls = [];

  for (const field of plan.fields) {
    const key = field.fieldKey.split(',')[0];
    const formField = fieldByKey.get(key);
    const id = source === 'greenhouse' ? (key === 'location' ? 'candidate-location' : key) : '';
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
      if (key === 'location' || field.kind === 'yes-no' || field.kind === 'single-choice' || field.kind === 'multi-choice' || field.kind === 'checkbox') {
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

  if (source === 'lever' && plan.fields.some((field) => field.fieldKey.split(',')[0] === 'location')) {
    controls.push({ tag: 'input', type: 'hidden', id: 'selected-location', name: 'selectedLocation', label: '', required: false, visible: false, value: '' });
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
    resume: { working: false, success: false, failure: false, group: source === 'greenhouse', fieldText: source === 'greenhouse' ? 'Resume/CV* Attach Enter manually' : '', uploaderReady: true },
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
  const factoryCalls = [];
  let openComboKey = null;
  let leverReadAfterUpload = 0;

  function factory(opts) {
    const { page, pdf } = opts;
    factoryCalls.push(opts);
    const profileDir = join(home, FORM_PROFILE_DIR);
    let clicked = false;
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
      search(selector, text) {
        log.push({ op: 'search', selector, text });
        for (const c of state.controls.filter((item) => matchSelector(item, selector))) {
          c.value = text;
          const places = typeof hooks.leverPlaces === 'function' ? hooks.leverPlaces(text) : hooks.leverPlaces ?? [text];
          state.menuOptions = places.map((name, i) => ({ id: `location-${i}`, text: name, selected: false }));
        }
        const picked = state.controls.find((c) => c.name === 'selectedLocation');
        if (picked) picked.value = '';
      },
      check(selector) {
        log.push({ op: 'check', selector });
        for (const c of state.controls.filter((item) => matchSelector(item, selector))) {
          if (c.type === 'radio') {
            for (const sib of state.controls.filter((s) => s.name === c.name)) sib.checked = false;
          }
          c.checked = true;
        }
        if (hooks.onCheck) hooks.onCheck(selector, state);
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
          if (!Array.isArray(c.options) || c.options.includes(label)) c.selected = [label];
        }
      },
      click(selector) {
        log.push({ op: 'click', selector });
        if (hooks.refuseClick) {
          const count = hooks.refuseClick(selector, state);
          if (Number.isInteger(count)) {
            if (state.menuOptions.length === 0) openComboKey = null;
            throw new FormStop('refused', `cv-apply refused to click: the target matches ${count} elements, not exactly one.`, { targetCount: count });
          }
        }
        if (selector.startsWith('[id="location-')) {
          const optId = /\[id="([^"]+)"\]/.exec(selector)[1];
          const opt = state.menuOptions.find((o) => o.id === optId);
          if (opt) {
            state.controls.find((c) => c.name === 'location').value = opt.text;
            const picked = state.controls.find((c) => c.name === 'selectedLocation');
            if (picked && !hooks.dropLeverPick) picked.value = JSON.stringify({ name: opt.text, id: `place-${optId}` });
          }
          state.menuOptions = [];
          return;
        }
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
        if (state.resume.group) state.resume.fieldText = `Resume/CV* ${plan.pdf.name}`;
        if (hooks.onUpload) hooks.onUpload(state);
      },
      checkSubmit() {
        log.push({ op: 'checkSubmit' });
        if (hooks.refuseCheckSubmit) throw new FormStop('refused', 'refused');
      },
      submit() {
        log.push({ op: 'submit' });
        if (hooks.refuseSubmit) throw new FormStop('refused', 'refused');
        clicked = true;
        hooks.onSubmit?.(state);
        if (hooks.submitThrows) throw new Error('click timed out');
      },
      wasClicked() {
        return clicked;
      },
      screenshot(path) {
        log.push({ op: 'screenshot', path });
        writeFileSync(path, 'PNG', { mode: 0o600 });
      },
      reviewShots(dir) {
        log.push({ op: 'reviewShots', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'PNG', { mode: 0o600 });
        writeFileSync(join(dir, 'review-2.png'), 'PNG', { mode: 0o600 });
        hooks.onReviewShots?.(state);
        return ['review-1.png', 'review-2.png'];
      },
      stopShot(dir) {
        log.push({ op: 'stopShot', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'PNG', { mode: 0o600 });
        return ['review-1.png'];
      },
      wait(ms) {
        log.push({ op: 'wait', ms });
      },
      trace() {
        return hooks.trace ? hooks.trace() : { truncated: false, dropped: 0, calls: log.map((entry) => ({ call: entry.op, target: entry.selector ?? null })) };
      },
    };
  }

  return { state, log, factoryCalls, factory };
}

test('fillApply fills a Greenhouse form to review with one send token and no submit call', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(result.step, 'fill');
  assert.equal(result.redacted, true);
  assert.equal('sendToken' in result, false);
  assert.equal('applicant' in result, false);
  assert.match(result.screenSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.approvalExpiresAt, '2026-12-01T10:15:00.000Z');
  assert.equal(result.sendTokenExpiresAt, '2026-12-01T10:15:00.000Z');
  assert.equal(result.reviewFile, 'submissions/greenhouse_4012345/review.json');
  assert.equal(result.approvalFile, 'submissions/greenhouse_4012345/send-approval.json');
  assert.equal(result.window, 'open');
  assert.match(result.note, /Nothing has been sent/);
  assert.ok(result.fields.length > 0);
  assert.ok(result.fields.every((r) => r.redacted === true && !('value' in r) && !('onScreen' in r)));
  assert.equal(result.fieldSummary.total, result.fields.length);

  const review = readReviewContent(home, jobId, { now: NOW });
  assert.equal('sendToken' in review, false);
  assert.equal(review.applicant.email, 'jane@example.com');
  assert.equal(review.fields.find((r) => r.fieldKey === 'first_name').onScreen, 'Jane');
  assert.equal(review.fields.find((r) => r.fieldKey === 'question_1005').onScreen, 'Canada');
  assert.deepEqual(review.fields.find((r) => r.fieldKey === 'question_1011').onScreen, ['I certify']);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);

  const ops = harness.log.map((e) => e.op);
  assert.equal(ops[0], 'resetProfile');
  assert.equal(ops[1], 'open');
  assert.ok(ops.indexOf('upload') < ops.indexOf('fill'));
  assert.ok(ops.includes('checkSubmit'));
  assert.equal(ops.includes('submit'), false);
  assert.equal(harness.log.some((e) => /submit/i.test(e.selector || '')), false);

  assert.deepEqual(result.screenshots, [
    'submissions/greenhouse_4012345/review-1.png',
    'submissions/greenhouse_4012345/review-2.png',
  ]);
  for (const rel of result.screenshots) {
    const shotPath = join(home, rel);
    assert.equal(existsSync(shotPath), true);
    assert.equal(statSync(shotPath).mode & 0o777, 0o600);
  }
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  const pending = readOptionalDocument(home, 'pending');
  assert.equal(pending.tokens.length, 1);
  assert.equal(pending.tokens[0].screenshots, 2);
  assert.deepEqual(pending.pending, []);
});

test('fillApply picks the Greenhouse location from the place suggestions and reaches review', (t) => {
  const { home, jobId, form } = setupGreenhouseWithLocation(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates.filter((g) => !g.ok)));
  assert.deepEqual(plan.fields.filter((f) => f.fieldKey === 'location').map((f) => f.label), ['Location']);
  const harness = createFakeBrowserHarness(home, plan, form, { menuOverride: { 'candidate-location': ['Remote, Canada', 'Remote, Ontario, Canada'] } });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'Remote, Canada');
  const openAt = harness.log.findIndex((e) => e.op === 'click' && e.selector === '[id="candidate-location"]');
  const typeAt = harness.log.findIndex((e) => e.op === 'fill' && e.selector === '[id="candidate-location"]');
  const pickAt = harness.log.findIndex((e) => e.op === 'click' && e.selector === '[id="react-select-candidate-location-option-0"]');
  assert.ok(openAt >= 0 && openAt < typeAt && typeAt < pickAt, JSON.stringify(harness.log));
});

test('fillApply checks Greenhouse checkbox-list options by their own ids and labels and reaches review', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === 'question_1008').questionId, value: ['English', 'French'], scope: 'never' }, { now: NOW });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates.filter((g) => !g.ok)));
  const harness = createFakeBrowserHarness(home, plan, form);
  const checkbox = (key, value, label, checked = false) => ({ tag: 'input', type: 'checkbox', id: `${key}_${value}`, name: key, label, required: false, visible: true, value, checked });
  harness.state.controls = [
    ...harness.state.controls.filter((c) => c.id !== 'question_1008' && c.id !== 'question_1011'),
    checkbox('question_1008', '4001', 'English'),
    checkbox('question_1008', '4002', 'Vietnamese', true),
    checkbox('question_1008', '4003', 'French'),
    checkbox('question_1011', '5001', 'I certify'),
  ];

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  const review = readReviewContent(home, jobId, { now: NOW });
  assert.deepEqual(review.fields.find((r) => r.fieldKey === 'question_1008').onScreen, ['English', 'French']);
  assert.deepEqual(review.fields.find((r) => r.fieldKey === 'question_1011').onScreen, ['I certify']);
  const toggled = harness.log.filter((e) => e.op === 'check' || e.op === 'uncheck').map((e) => `${e.op} ${e.selector}`).sort();
  assert.deepEqual(toggled, ['check [id="question_1008_4001"]', 'check [id="question_1008_4003"]', 'check [id="question_1011_5001"]', 'uncheck [id="question_1008_4002"]']);
});

test('fillApply lists what the menu showed when a Greenhouse dropdown has no exact option', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, { menuOverride: { question_1002: ['Not sure', 'Maybe'] } });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped', JSON.stringify(result));
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /has no option "No" on screen/);
  assert.equal(result.pageText, 'Not sure');
});

test('fillApply waits while the new form window is still on about:blank', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let reads = 0;
  let formUrl = null;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead: (state) => {
      reads += 1;
      if (formUrl === null) formUrl = state.url;
      state.url = reads <= 2 ? 'about:blank' : formUrl;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.ok(reads > 3);
});

test('fillApply stops with host when the form window never leaves about:blank', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead: (state) => {
      state.url = 'about:blank';
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'host');
});

function moveGreenhouseToEu(home, jobId, form) {
  const euUrl = 'https://job-boards.eu.greenhouse.io/examplecorp/jobs/4012345';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].url = euUrl;
  });
  const euForm = { ...form, page: { url: euUrl, region: 'eu' } };
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: euUrl,
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...euForm,
  });
  return euForm;
}

test('fillApply fills a Greenhouse EU form on the EU job board to review', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const euForm = moveGreenhouseToEu(home, jobId, form);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  const harness = createFakeBrowserHarness(home, plan, euForm);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  const open = harness.log.find((e) => e.op === 'open');
  assert.equal(open.url, 'https://job-boards.eu.greenhouse.io/examplecorp/jobs/4012345');
});

test('fillApply stops with host when a Greenhouse EU form window moves to the US job board', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const euForm = moveGreenhouseToEu(home, jobId, form);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, euForm, {
    onRead: (state) => {
      state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345';
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'host');
});

test('fillApply stops when no Greenhouse place suggestion matches the applicant location exactly', (t) => {
  const { home, jobId, form } = setupGreenhouseWithLocation(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, { menuOverride: { 'candidate-location': ['Remote, Ontario, Canada'] } });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /"Location" has no single suggestion/);
  assert.equal(result.pageText, 'Remote, Ontario, Canada');
  assert.ok(harness.log.some((e) => e.op === 'fill' && e.selector === '[id="candidate-location"]' && e.text === 'Remote'), JSON.stringify(harness.log));
});

test('fillApply waits for the Greenhouse uploader before attaching the CV', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let reads = 0;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead: (state) => {
      reads += 1;
      if (reads === 3) state.resume.uploaderReady = true;
    },
  });
  harness.state.resume.uploaderReady = false;

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  const ops = harness.log.map((e) => e.op);
  const before = ops.slice(0, ops.indexOf('upload'));
  assert.equal(before.filter((op) => op === 'read').length, 3);
  assert.equal(before.filter((op) => op === 'wait').length, 1);
});

test('fillApply attaches the CV after the wait bound when the Greenhouse uploader never reports ready', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  harness.state.resume.uploaderReady = false;

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  const ops = harness.log.map((e) => e.op);
  const before = ops.slice(0, ops.indexOf('upload'));
  assert.equal(before.filter((op) => op === 'wait').length, FAST_LIMITS.formReadyMs / FAST_LIMITS.pollMs);
});

test('fillApply keeps the file input check on a Greenhouse page without the new upload field', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  harness.state.resume.group = false;
  harness.state.resume.fieldText = '';
  harness.state.resume.uploaderReady = false;

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  const ops = harness.log.map((e) => e.op);
  assert.equal(ops.slice(0, ops.indexOf('upload')).includes('wait'), false);
});

test('fillApply does not count a Greenhouse CV that only sits in the file input', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onUpload: (state) => {
      state.resume.fieldText = 'Resume/CV* Attach Enter manually';
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'upload');
  assert.match(result.reason, /Greenhouse did not show the CV file after the upload/);
  assert.deepEqual(harness.state.controls.find((c) => c.id === 'resume').files, [plan.pdf.name]);
});

test('fillApply stops with the page error when Greenhouse shows an upload error', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onUpload: (state) => {
      state.resume.fieldText = 'Resume/CV* Attach Enter manually';
      state.alerts = ["Cannot read properties of undefined (reading 'uploadFile')"];
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'error');
  assert.equal(result.reason, 'The form shows an error message.');
  assert.match(result.pageText, /uploadFile/);
  const ops = harness.log.map((e) => e.op);
  assert.equal(ops.slice(ops.indexOf('upload')).includes('wait'), false);
});

test('fillApply checks the page before attaching on the read where the Greenhouse uploader becomes ready', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let reads = 0;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead: (state) => {
      reads += 1;
      if (reads === 2) {
        state.resume.uploaderReady = true;
        state.text = 'This job is no longer accepting applications';
      }
    },
  });
  harness.state.resume.uploaderReady = false;

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'closed');
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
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
  const review = readReviewContent(home, jobId, { now: NOW });
  assert.equal(review.fields.find((r) => r.fieldKey === 'email').onScreen, 'jane@example.com');
  assert.equal(review.fields.find((r) => r.fieldKey === 'org').onScreen, '');
  assert.equal(harness.log.filter((e) => e.op === 'fill' && e.selector === '[name="email"]').length, 2);
});

test('fillApply selects a long Lever dropdown answer saved by search and reads it back', (t) => {
  const { home, jobId, form } = setupLever(t);
  const heard = form.fields.find((f) => f.label.startsWith('How did you hear'));
  const options = Array.from({ length: 3300 }, (_, i) => `Source ${i + 1}`);
  options.splice(2600, 0, 'Stanford University');
  heard.options = options;
  heard.search = true;
  const pageUrl = `https://jobs.lever.co/examplecorp/${jobId.slice('lever:'.length)}/apply`;
  saveForm(home, jobId, { source: 'lever', formUrl: pageUrl, readFrom: pageUrl, fetchedAt: NOW, ...form });
  answerQuestion(home, { jobId, questionId: heard.questionId, value: 'Stanford University', scope: 'never' }, { now: NOW });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  const harness = createFakeBrowserHarness(home, plan, form, {
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === heard.fieldKey).onScreen, 'Stanford University');
  assert.ok(harness.log.some((e) => e.op === 'select' && e.selector === `[name="${heard.fieldKey}"]` && e.label === 'Stanford University'));
});

test('fillApply leaves an optional unanswered Lever dropdown empty and reaches review', (t) => {
  const { home, jobId, form } = setupLever(t);
  const heard = form.fields.find((f) => f.label.startsWith('How did you hear'));
  heard.required = false;
  const pageUrl = `https://jobs.lever.co/examplecorp/${jobId.slice('lever:'.length)}/apply`;
  saveForm(home, jobId, { source: 'lever', formUrl: pageUrl, readFrom: pageUrl, fetchedAt: NOW, ...form });
  forgetQuestion(home, heard.questionId);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  assert.equal(plan.fields.find((f) => f.fieldKey === heard.fieldKey).value, null);
  const harness = createFakeBrowserHarness(home, plan, form, {
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === heard.fieldKey).onScreen, '');
  assert.equal(harness.log.some((e) => e.op === 'select' && e.selector === `[name="${heard.fieldKey}"]`), false);
});

test('fillApply picks the Lever country place for a remote applicant location and reaches review', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['Cañada, Alicante, Comunidad Valenciana, ESP', 'Canada'],
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'Canada');
  assert.ok(harness.log.some((e) => e.op === 'search' && e.selector === '[name="location"]' && e.text === 'Canada'));
  assert.ok(harness.log.some((e) => e.op === 'click' && e.selector === '[id="location-1"]'));
  assert.equal(harness.log.some((e) => e.op === 'fill' && e.selector === '[name="location"]'), false);
});

test('fillApply stops and asks for a city when Lever has no country place for a remote location', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['Remote, OR, USA', 'Toronto, ON, CAN'],
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /"Current location" has no site suggestion for Canada on its own; ask the user which city in Canada they live in/);
  assert.match(result.pageText, /Remote, OR, USA/);
  assert.equal(harness.log.some((e) => e.op === 'click' && e.selector.startsWith('[id="location-')), false);
});

test('fillApply refuses a lone Lever place in another country and asks the user', (t) => {
  const { home, jobId, form } = setupLever(t, { location: 'London, England, United Kingdom' });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['London, ON, CAN'],
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /"Current location" has no single site suggestion for London in United Kingdom/);
  assert.equal(result.pageText, 'London, ON, CAN');
  assert.deepEqual(harness.log.filter((e) => e.op === 'search').map((e) => e.text), ['London, England, United Kingdom', 'London']);
  assert.equal(harness.log.some((e) => e.op === 'click' && e.selector.startsWith('[id="location-')), false);
});

test('fillApply finds the Lever place in the applicant country through the city search', (t) => {
  const { home, jobId, form } = setupLever(t, { location: 'London, England, United Kingdom' });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: (text) => (text === 'London' ? ['London, ON, CAN', 'London, Greater London, England, GBR'] : []),
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'London, Greater London, England, GBR');
  assert.ok(harness.log.some((e) => e.op === 'click' && e.selector === '[id="location-1"]'));
});

test('fillApply stops and asks for a country when the applicant location names none', (t) => {
  const { home, jobId, form } = setupLever(t, { location: 'Toronto' });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['Toronto, ON, CAN'],
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /"Toronto" names no country; ask the user for the city and country they live in/);
  assert.equal(harness.log.some((e) => e.op === 'click' && e.selector.startsWith('[id="location-')), false);
});

test('fillApply does not count a typed Lever location that no suggestion pick backs', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    dropLeverPick: true,
    onUpload(state) {
      state.resume.success = true;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.match(result.reason, /no place was picked from the site's suggestions/);
});

test('fillApply picks the Lever location again when the CV parse already put another place there', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['Canada'],
    onUpload(state) {
      state.resume.success = true;
      state.controls.find((c) => c.name === 'location').value = 'Remote, OH, USA';
      state.controls.find((c) => c.name === 'selectedLocation').value = JSON.stringify({ name: 'Remote, OH, USA' });
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'Canada');
  assert.ok(harness.log.some((e) => e.op === 'search' && e.selector === '[name="location"]'));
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
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'question_999').onScreen, 'Citizen');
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
  assert.deepEqual(normalizeLimits(readOptionalDocument(home, 'pending').limits).sitePauses, {});

  harness.state.iframes = [];
  const formPath = join(home, 'forms', 'greenhouse_4012345.json');
  const mtimeBefore = statSync(formPath).mtimeMs;
  const logLenBefore = harness.log.length;

  const reviewed = reviewApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ });
  assert.equal(reviewed.outcome, 'review');
  assert.equal(reviewed.step, 'review');
  assert.equal(statSync(formPath).mtimeMs, mtimeBefore);
  const reviewOps = harness.log.slice(logLenBefore).map((e) => e.op);
  assert.deepEqual(reviewOps, ['read', 'checkSubmit', 'reviewShots', 'read', 'checkSubmit']);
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

  writeFileSync(join(home, 'pdfs/backend.pdf'), PDF_BYTES);
  const freshPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const planPath = join(home, freshPlan.planFile);
  const editedPlan = JSON.parse(readFileSync(planPath, 'utf8'));
  editedPlan.pdf.name = 'backend.pdf';
  writeFileSync(planPath, JSON.stringify(editedPlan, null, 2));
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /CV PDF changed/.test(err.message),
  );
  assert.equal(calls, 0);
});

test('fillApply asks for a new plan when only an answer source changed', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const whyId = form.fields.find((f) => f.fieldKey === 'question_1006').questionId;
  const text = 'I have built payments tooling in Python for five years and want to do that at Example Corp.';
  answerQuestion(home, { jobId, questionId: whyId, value: text }, { now: NOW });
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  answerQuestion(home, { jobId, questionId: whyId, value: text, source: 'ai-draft' }, { now: NOW });
  let calls = 0;
  const factory = () => {
    calls += 1;
    return {};
  };
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /saved answers or the form changed/.test(err.message),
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

test('combobox waits for filtered menu option to appear before picking', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let stashed = null;
  let delayedReads = 0;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onRead(state) {
      if (stashed === null && delayedReads === 0 && state.menuOptions.some((o) => o.id.startsWith('react-select-question_1005-option-'))) {
        stashed = state.menuOptions;
        state.menuOptions = [];
        delayedReads = 1;
      } else if (delayedReads === 1) {
        state.menuOptions = [];
        delayedReads = 2;
      } else if (delayedReads === 2 && stashed !== null) {
        state.menuOptions = stashed;
        stashed = null;
        delayedReads = 3;
      }
    },
  });

  const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'question_1005').onScreen, 'Canada');
  const fillIdx = harness.log.findIndex((e) => e.op === 'fill' && e.selector === '[id="question_1005"]');
  const clickIdx = harness.log.findIndex((e, i) => i > fillIdx && e.op === 'click' && e.selector.includes('react-select-question_1005-option-'));
  assert.ok(fillIdx >= 0 && clickIdx > fillIdx);
  assert.ok(harness.log.slice(fillIdx + 1, clickIdx).some((e) => e.op === 'wait'));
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
  const uploadDir = join(home, FORM_UPLOAD_DIR);
  mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(uploadDir, 'Jane_Doe_CV.pdf'), PDF_BYTES, { mode: 0o600 });
  assert.equal(closeFormWindow(home, { browserFactory: factory }), false);
  assert.equal(calls, 0);
  assert.equal(existsSync(uploadDir), false);

  const profileDir = join(home, FORM_PROFILE_DIR);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(uploadDir, 'Jane_Doe_CV.pdf'), PDF_BYTES, { mode: 0o600 });
  assert.equal(closeFormWindow(home, { browserFactory: factory }), true);
  assert.equal(calls, 3);
  assert.equal(existsSync(profileDir), false);
  assert.equal(existsSync(uploadDir), false);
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
  if (stdin.includes('REGION')) {
    const match = /const TOP = ([^;]+);/.exec(stdin);
    const parsedTop = match ? JSON.parse(match[1]) : null;
    const scrollTop = parsedTop === null ? 0 : parsedTop;
    process.stdout.write(JSON.stringify({
      success: true,
      data: {
        result: JSON.stringify({
          found: true,
          fixed: false,
          url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
          scrollTop,
          view: 800,
          regionTop: 0,
          regionBottom: 1200,
          maxScroll: 1000,
        }),
      },
    }) + '\\n');
    process.exit(0);
  }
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

test('sendApply confirms Greenhouse submission, records application and cleans up window and lock', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345/confirmation';
      state.form = { found: false, id: '' };
      state.headings = ['Thank you for applying to Example Corp!'];
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const sent = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.step, 'send');
  assert.equal(sent.confirmation, 'Thank you for applying to Example Corp!');
  assert.equal(sent.window, 'closed');
  assert.equal('mcpPayload' in sent, false);
  assert.match(sent.next, /apply sync/);
  assert.match(sent.next, /apply mark-synced/);

  const ops = harness.log.map((e) => e.op);
  const submitIdx = ops.indexOf('submit');
  assert.equal(ops.filter((op) => op === 'submit').length, 1);
  assert.ok(ops.indexOf('close', submitIdx) > submitIdx);
  assert.ok(ops.indexOf('removeProfile', submitIdx) > submitIdx);

  assert.equal(readApplyLock(home, NOW), null);
  assert.deepEqual(readOptionalDocument(home, 'pending').pending, []);
  const app = readDocument(home, 'applications').applications.find((item) => item.jobId === jobId);
  assert.ok(app);
  assert.equal(app.mode, 'assisted');
  assert.equal(app.accountEmail, ACCOUNT_EMAIL);
  assert.equal(syncApplication(home, jobId, { account: LIVE_ACCOUNT }).mcpPayload.externalJobKey, jobId);

  const subDir = join(home, 'submissions', 'greenhouse_4012345');
  assert.equal(existsSync(join(subDir, 'confirmation.png')), true);
  assert.equal(existsSync(join(subDir, 'confirmation.txt')), true);
  assert.equal(statSync(join(subDir, 'confirmation.png')).mode & 0o777, 0o600);
  assert.equal(statSync(join(subDir, 'confirmation.txt')).mode & 0o777, 0o600);
});

test('sendApply confirms Lever submission', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const thanksUrl = plan.form.formUrl.replace(/\/apply$/, '/thanks');
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverFinishAt: 2,
    onUpload(state) {
      state.resume.working = true;
    },
    onSubmit(state) {
      state.url = thanksUrl;
      state.form = { found: false, id: '' };
      state.confirmation = { success: true, text: 'Application submitted!' };
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const sent = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.confirmation, 'Application submitted!');
});

test('sendApply stops as mismatch when a field changes on screen after review', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  harness.state.controls.find((c) => c.id === 'first_name').value = 'Changed';

  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'mismatch');
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readApplyLock(home, NOW), null);
  const pending = readOptionalDocument(home, 'pending');
  assert.deepEqual(pending.pending, []);
  assert.equal(pending.tokens[0].usedAt, null);
});

test('sendApply rejects invalid, unknown, reused or expired tokens before clicking submit', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });

  let factoryCalls = 0;
  assert.throws(
    () => sendApply(home, jobId, { browserFactory: () => { factoryCalls += 1; return {}; }, token: 'not-hex', account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /--token/.test(err.message),
  );
  assert.equal(factoryCalls, 0);

  assert.throws(
    () => sendApply(home, jobId, { browserFactory: harness.factory, token: 'a'.repeat(64), account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError,
  );
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);

  const unconfirmed = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(unconfirmed.outcome, 'unconfirmed');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);

  assert.throws(
    () => sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError,
  );
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);

  const { home: home2, jobId: jobId2, form: form2 } = setupGreenhouse(t);
  const plan2 = prepareApply(home2, jobId2, { now: NOW, timeZone: TZ });
  const harness2 = createFakeBrowserHarness(home2, plan2, form2);
  const filled2 = fillApply(home2, jobId2, { browserFactory: harness2.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const expiredAt = '2026-12-01T10:16:00.000Z';
  assert.throws(
    () => sendApply(home2, jobId2, { browserFactory: harness2.factory, token: filled2.sendToken, account: LIVE_ACCOUNT, now: expiredAt, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /expired/.test(err.message),
  );
  assert.equal(harness2.log.some((e) => e.op === 'submit'), false);
});

test('sendApply hands over post-submit code check and resultApply completes after confirmation', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.headings = ['Enter the security code sent to your email'];
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const waiting = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(waiting.outcome, 'waiting-for-user');
  assert.equal(waiting.kind, 'code');
  assert.equal(waiting.window, 'open');
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(readOptionalDocument(home, 'pending').pending.length, 1);
  assert.equal(harness.log.some((e) => e.op === 'close'), false);

  harness.state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345/confirmation';
  harness.state.form = { found: false, id: '' };
  harness.state.headings = ['Thank you for applying to Example Corp!'];

  const callsBefore = harness.factoryCalls.length;
  const res = resultApply(home, jobId, { browserFactory: harness.factory, now: NOW, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'sent');
  assert.equal(harness.factoryCalls[callsBefore].afterSubmit, true);
});

test('sendApply hands over post-submit captcha as waiting-for-user kind check', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.iframes.push({ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true });
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'waiting-for-user');
  assert.equal(res.kind, 'check');
});

test('body text mentioning security code alone does not trigger waiting-for-user', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.text = 'This job requires working on security code systems.';
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
});

test('unconfirmed submit keeps window, lock and pending, counts one failed-submit streak, and blocks re-fill', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
  assert.equal(res.window, 'open');
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  const pendingDoc = readOptionalDocument(home, 'pending');
  assert.equal(pendingDoc.pending.length, 1);
  assert.equal(pendingDoc.limits.streaks.failedSubmits, 1);

  assert.throws(
    () => fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /pending submit/.test(err.message),
  );
  assert.throws(
    () => reviewApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /pending submit/.test(err.message),
  );
});

test('submit guard refusal inside submit removes pending, closes window and releases lock', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, { refuseSubmit: true });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'refused');
  assert.deepEqual(readOptionalDocument(home, 'pending').pending, []);
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal(readOptionalDocument(home, 'pending').limits.streaks.failedSubmits, 1);
});

test('submit call throwing after click still polls and confirms', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    submitThrows: true,
    onSubmit(state) {
      state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345/confirmation';
      state.form = { found: false, id: '' };
      state.headings = ['Thank you for applying to Example Corp!'];
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'sent');
});

test('transient post-submit alert followed by confirmation resolves to sent', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let readsAfterSubmit = 0;
  let submitted = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      submitted = true;
      state.alerts = ['Submitting'];
    },
    onRead(state) {
      if (!submitted) return;
      readsAfterSubmit += 1;
      if (readsAfterSubmit >= 2) {
        state.alerts = [];
        state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345/confirmation';
        state.form = { found: false, id: '' };
        state.headings = ['Thank you for applying to Example Corp!'];
      }
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'sent');
});

test('leaving job pages after submit returns unconfirmed with kind left', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.url = 'https://careers.example.com/thank-you';
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
  assert.equal(res.kind, 'left');
});

test('resultApply rejects missing pending record and another job holding lock', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  assert.throws(
    () => resultApply(home, jobId, { browserFactory: () => ({}), now: NOW }),
    (err) => err instanceof UserError && /No submitted application/.test(err.message),
  );

  updateDocument(home, 'pending', (doc) => {
    doc.pending.push({ jobId, source: 'greenhouse' });
  });
  acquireApplyLock(home, 'lever:11111111-1111-1111-1111-111111111111', NOW);
  assert.throws(
    () => resultApply(home, jobId, { browserFactory: () => ({}), now: NOW }),
    (err) => err instanceof UserError && /in progress/.test(err.message),
  );
});

test('CLI apply send, result and pending remove handle tokens and locks', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  const missingToken = runCli(home, ['apply', 'send', jobId]);
  assert.equal(missingToken.status, 2);

  const noPendingResult = runCli(home, ['apply', 'result', jobId]);
  assert.equal(noPendingResult.status, 2);

  const liveNow = new Date().toISOString();
  acquireApplyLock(home, jobId, liveNow);
  const issued = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: 'b'.repeat(64), screenshots: 2, now: liveNow });
  beginSubmit(home, { jobId, token: issued.token, planSha256: plan.planSha256, screenSha256: 'b'.repeat(64), account: LIVE_ACCOUNT, now: liveNow, timeZone: TZ });
  assert.equal(readApplyLock(home)?.jobId, jobId);

  const refused = runCli(home, ['apply', 'pending', 'remove', jobId]);
  assert.equal(refused.status, 2);
  assert.match(JSON.parse(refused.stderr).error, /in progress/);
  assert.equal(readOptionalDocument(home, 'pending').pending.length, 1);

  const aborted = runCli(home, ['apply', 'abort', jobId]);
  assert.equal(aborted.status, 0, aborted.stderr);
  assert.equal(readApplyLock(home), null);
  assert.equal(readOptionalDocument(home, 'pending').pending.length, 1);

  const removed = runCli(home, ['apply', 'pending', 'remove', jobId]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed, true);
  assert.deepEqual(readOptionalDocument(home, 'pending').pending, []);
});

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route instanceof Error) throw route;
    if (!route) return new Response('missing', { status: 599 });
    return new Response(route.body ?? '', { status: route.status ?? 200 });
  };
  return { fetchImpl, calls };
}

function setupAshby(t) {
  const home = makeHome(t);
  const uuid = '7458d4e9-da2e-47bd-98cb-adfda43d42b2';
  const jobId = `ashby:${uuid}`;
  const profileId = 'backend';
  const cvId = 'cv-backend-1';
  const title = 'Engineering Manager';

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend roles',
        cvId,
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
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
    enableApply(config, 'ashby', false, NOW);
    config.autoSubmit.dailyCap = 3;
    config.autoSubmit.riskAcceptedAt = NOW;
  });

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: jobId,
      source: 'ashby',
      sourceId: uuid,
      board: 'ashby',
      url: `https://jobs.ashbyhq.com/ashby/${uuid}`,
      title,
      company: 'Ashby',
      location: 'Remote, Canada',
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 75 });
    doc.jobs[jobId] = entry;
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });

  return { home, jobId, uuid, profileId, cvId };
}

function ashbySnapshot(overrides = {}) {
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
  return {
    url: 'https://jobs.ashbyhq.com/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application',
    form: { found: true, id: 'form' },
    fieldEntries: [
      { ...baseEntry, path: '_systemfield_name', title: 'Name', titleRequired: true, controlRequired: true },
      { ...baseEntry, path: '_systemfield_email', title: 'Email', titleRequired: true, controlRequired: true, inputType: 'email' },
      { ...baseEntry, path: '_systemfield_resume', title: 'Resume', widget: 'file' },
      { ...baseEntry, path: '_systemfield_location', title: 'Location', widget: 'autocomplete', titleRequired: true },
      { ...baseEntry, path: '4b71793a-c95c-4cc9-9d06-02e6ef7c5777', title: 'Phone', inputType: 'tel', titleRequired: true },
      { ...baseEntry, path: 'q_linkedin', title: 'LinkedIn Profile', titleRequired: true, controlRequired: true },
      { ...baseEntry, path: 'q_sponsor', title: 'Will you now or in the future require sponsorship?', widget: 'yesno', options: ['Yes', 'No'], titleRequired: true },
    ],
    ...overrides,
  };
}

function createAshbyReadHarness(home, reads) {
  const calls = [];
  let factoryCount = 0;
  let readIndex = 0;
  const profileDir = join(home, FORM_PROFILE_DIR);
  const factory = () => {
    factoryCount += 1;
    return {
      resetProfile() {
        calls.push('resetProfile');
        mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      },
      open() {
        calls.push('open');
      },
      read() {
        calls.push('read');
        const idx = Math.min(readIndex, reads.length - 1);
        readIndex += 1;
        return validateSnapshot(structuredClone(reads[idx]));
      },
      wait(ms) {
        calls.push(`wait:${ms}`);
      },
      close() {
        calls.push('close');
      },
      removeProfile() {
        calls.push('removeProfile');
        rmSync(profileDir, { recursive: true, force: true });
      },
      fill() {
        calls.push('fill');
      },
      click() {
        calls.push('click');
      },
      check() {
        calls.push('check');
      },
      select() {
        calls.push('select');
      },
      upload() {
        calls.push('upload');
      },
      submit() {
        calls.push('submit');
      },
    };
  };
  return { factory, calls, getFactoryCount: () => factoryCount };
}

const ASHBY_ROBOTS = { 'https://jobs.ashbyhq.com/robots.txt': { body: 'User-agent: *\nDisallow: /api/\n' } };

test('questionsApply reads and saves an Ashby form, enforces page stops, robots, locks and prepareApply', async (t) => {
  const { home, jobId, uuid } = setupAshby(t);
  const { fetchImpl } = stubFetch(ASHBY_ROBOTS);
  const harness = createAshbyReadHarness(home, [ashbySnapshot()]);

  const resolved = await questionsApply(home, jobId, { browserFactory: harness.factory, fetchImpl, now: NOW, limits: FAST_LIMITS });
  assert.equal(resolved.counts.questions, 2);

  const saved = loadForm(home, jobId);
  assert.equal(saved.source, 'ashby');
  assert.equal(saved.formUrl, `https://jobs.ashbyhq.com/ashby/${uuid}`);
  assert.equal(saved.readFrom, `https://jobs.ashbyhq.com/ashby/${uuid}/application`);
  const roles = new Map(saved.standard.map((entry) => [entry.fieldKey, entry.role]));
  assert.equal(roles.get('_systemfield_name'), 'name');
  assert.equal(roles.get('_systemfield_email'), 'email');
  assert.equal(roles.get('_systemfield_resume'), 'resume');
  assert.equal(roles.get('_systemfield_location'), 'location');
  assert.equal(roles.get('4b71793a-c95c-4cc9-9d06-02e6ef7c5777'), 'phone');

  assert.deepEqual(harness.calls, ['resetProfile', 'open', 'read', 'close', 'removeProfile']);
  for (const forbidden of ['fill', 'click', 'check', 'select', 'upload', 'submit']) {
    assert.equal(harness.calls.includes(forbidden), false);
  }
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal(existsSync(join(home, FORM_PROFILE_DIR)), false);

  const linkedinQ = resolved.questions.find((q) => q.fieldKey === 'q_linkedin');
  const sponsorQ = resolved.questions.find((q) => q.fieldKey === 'q_sponsor');
  answerQuestion(home, { jobId, questionId: linkedinQ.questionId, value: 'https://www.linkedin.com/in/janedoe', scope: 'never' }, { now: NOW });
  answerQuestion(home, { jobId, questionId: sponsorQ.questionId, value: 'No', scope: 'never' }, { now: NOW });

  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  const byKey = new Map(plan.fields.map((f) => [f.fieldKey, f]));
  assert.equal(byKey.get('_systemfield_name')?.value, 'Jane Doe');
  assert.equal(byKey.get('_systemfield_name')?.origin, 'applicant');
  assert.equal(byKey.get('_systemfield_email')?.value, 'jane@example.com');
  assert.equal(byKey.get('4b71793a-c95c-4cc9-9d06-02e6ef7c5777')?.value, '+1 555 0100');
  assert.equal(byKey.get('_systemfield_location')?.value, 'Remote, Canada');
  assert.equal(byKey.get('_systemfield_resume')?.value, 'Jane_Doe_CV.pdf');
  assert.equal(byKey.get('_systemfield_resume')?.origin, 'cv-pdf');
});

test('questionsApply rejects wrong host, sensitive inputs, and waits once when form is not ready', async (t) => {
  const s1 = setupAshby(t);
  const { fetchImpl } = stubFetch(ASHBY_ROBOTS);
  const evilHarness = createAshbyReadHarness(s1.home, [ashbySnapshot({ url: 'https://evil.example/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application' })]);
  await assert.rejects(
    () => questionsApply(s1.home, s1.jobId, { browserFactory: evilHarness.factory, fetchImpl, now: NOW, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /left the job's form page/.test(err.message),
  );
  assert.throws(() => loadForm(s1.home, s1.jobId));
  assert.equal(readApplyLock(s1.home, NOW), null);
  assert.ok(evilHarness.calls.includes('close'));
  assert.ok(evilHarness.calls.includes('removeProfile'));

  const s2 = setupAshby(t);
  const signInHarness = createAshbyReadHarness(s2.home, [ashbySnapshot({ sensitiveInputs: 1 })]);
  await assert.rejects(
    () => questionsApply(s2.home, s2.jobId, { browserFactory: signInHarness.factory, fetchImpl, now: NOW, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /sign-in, password or verification code/.test(err.message),
  );
  assert.equal(readApplyLock(s2.home, NOW), null);

  const s3 = setupAshby(t);
  const retryHarness = createAshbyReadHarness(s3.home, [ashbySnapshot({ form: { found: false, id: '' }, fieldEntries: [] }), ashbySnapshot()]);
  const res = await questionsApply(s3.home, s3.jobId, { browserFactory: retryHarness.factory, fetchImpl, now: NOW, limits: FAST_LIMITS });
  assert.equal(res.counts.questions, 2);
  assert.equal(retryHarness.calls.filter((c) => c.startsWith('wait:')).length, 1);
});

test('questionsApply rejects robots disallow, robots network failure, apply lock, form-profile, and delegates non-Ashby', async (t) => {
  const s1 = setupAshby(t);
  const h1 = createAshbyReadHarness(s1.home, []);
  await assert.rejects(
    () => questionsApply(s1.home, s1.jobId, { browserFactory: h1.factory, fetchImpl: stubFetch({ 'https://jobs.ashbyhq.com/robots.txt': { body: 'User-agent: *\nDisallow: /\n' } }).fetchImpl, now: NOW }),
    (err) => err instanceof UserError && /does not allow reading/.test(err.message),
  );
  assert.equal(h1.getFactoryCount(), 0);

  await assert.rejects(
    () => questionsApply(s1.home, s1.jobId, { browserFactory: h1.factory, fetchImpl: stubFetch({ 'https://jobs.ashbyhq.com/robots.txt': new Error('network down') }).fetchImpl, now: NOW }),
    (err) => err instanceof UserError && /Ashby could not be read/.test(err.message),
  );
  assert.equal(h1.getFactoryCount(), 0);

  const { fetchImpl } = stubFetch(ASHBY_ROBOTS);
  acquireApplyLock(s1.home, 'greenhouse:999', NOW);
  await assert.rejects(
    () => questionsApply(s1.home, s1.jobId, { browserFactory: h1.factory, fetchImpl, now: NOW }),
    (err) => err instanceof UserError && /in progress/.test(err.message),
  );
  assert.equal(h1.getFactoryCount(), 0);

  const s2 = setupAshby(t);
  const h2 = createAshbyReadHarness(s2.home, []);
  mkdirSync(join(s2.home, FORM_PROFILE_DIR), { recursive: true });
  await assert.rejects(
    () => questionsApply(s2.home, s2.jobId, { browserFactory: h2.factory, fetchImpl, now: NOW }),
    (err) => err instanceof UserError && /may still be open/.test(err.message),
  );
  assert.equal(h2.getFactoryCount(), 0);

  const gh = setupGreenhouse(t);
  const ghHarness = createAshbyReadHarness(gh.home, []);
  const ghFetch = stubFetch({
    'https://boards-api.greenhouse.io/robots.txt': { body: 'User-agent: *\nAllow: /\n' },
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true': { body: greenhouseRaw },
  });
  const ghRes = await questionsApply(gh.home, gh.jobId, { browserFactory: ghHarness.factory, fetchImpl: ghFetch.fetchImpl, now: NOW });
  assert.ok(ghRes.questions.length > 0);
  assert.equal(ghHarness.getFactoryCount(), 0);
});

test('unattended fill and send records mode auto, the auto review and an unattended dashboard note', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  turnOnUnattended(home);
  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.url = 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345/confirmation';
      state.form = { found: false, id: '' };
      state.headings = ['Thank you for applying to Example Corp!'];
    },
  });
  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(filled.outcome, 'review');
  assert.equal(filled.mode, 'auto');
  assert.match(filled.note, /read-only reviewer/);
  const sent = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: filled.screenSha256, screenshots: filled.screenshots.length, notes: 'Every field matches the plan.' }, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(sent.outcome, 'sent');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  const app = readDocument(home, 'applications').applications.find((item) => item.jobId === jobId);
  assert.equal(app.mode, 'auto');
  assert.equal(app.accountEmail, ACCOUNT_EMAIL);
  assert.equal('mcpPayload' in sent, false);
  assert.match(app.notes, /in unattended mode, confirmed on screen/);
  assert.match(syncApplication(home, jobId, { account: LIVE_ACCOUNT }).mcpPayload.notes, /unattended mode/);
  assert.equal(app.evidence.files.includes('auto-review.json'), true);
  assert.equal(readApplyLock(home, NOW), null);
});

test('unattended send clicks nothing without a passed review or after unattended is turned off, and closes the window', (t) => {
  const a = setupGreenhouse(t);
  turnOnUnattended(a.home);
  const aPlan = prepareApply(a.home, a.jobId, { unattended: true, now: NOW, timeZone: TZ });
  const aHarness = createFakeBrowserHarness(a.home, aPlan, a.form);
  const aFilled = fillApply(a.home, a.jobId, { browserFactory: aHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.throws(
    () => sendApply(a.home, a.jobId, { browserFactory: aHarness.factory, token: aFilled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /auto review/.test(err.message),
  );
  assert.equal(aHarness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readApplyLock(a.home, NOW), null);
  assert.equal(existsSync(join(a.home, FORM_PROFILE_DIR)), false);

  const b = setupGreenhouse(t);
  turnOnUnattended(b.home);
  const bPlan = prepareApply(b.home, b.jobId, { unattended: true, now: NOW, timeZone: TZ });
  const bHarness = createFakeBrowserHarness(b.home, bPlan, b.form);
  const bFilled = fillApply(b.home, b.jobId, { browserFactory: bHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const stopped = sendApply(b.home, b.jobId, { browserFactory: bHarness.factory, token: bFilled.sendToken, account: LIVE_ACCOUNT, autoReview: { verdict: 'failed', screenSha256: bFilled.screenSha256, screenshots: bFilled.screenshots.length, notes: 'The email on screen differs.' }, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.kind, 'review');
  assert.equal(stopped.window, 'closed');
  assert.equal(stopped.held, true);
  assert.equal(bHarness.log.some((e) => e.op === 'stopShot'), false);
  assert.deepEqual(stopped.screenshots, [
    'submissions/greenhouse_4012345/review-1.png',
    'submissions/greenhouse_4012345/review-2.png',
  ]);
  for (const rel of stopped.screenshots) {
    assert.equal(existsSync(join(b.home, rel)), true);
  }
  assert.equal(bHarness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readApplyLock(b.home, NOW), null);
  assert.equal(listPending(b.home).held.find((h) => h.jobId === b.jobId)?.kind, 'review');

  const c = setupGreenhouse(t);
  turnOnUnattended(c.home);
  const cPlan = prepareApply(c.home, c.jobId, { unattended: true, now: NOW, timeZone: TZ });
  const cHarness = createFakeBrowserHarness(c.home, cPlan, c.form);
  const cFilled = fillApply(c.home, c.jobId, { browserFactory: cHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  updateDocument(c.home, 'config', (config) => disableUnattended(config));
  assert.throws(
    () => sendApply(c.home, c.jobId, { browserFactory: cHarness.factory, token: cFilled.sendToken, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: cFilled.screenSha256, screenshots: cFilled.screenshots.length }, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /Unattended sending is off/.test(err.message),
  );
  assert.equal(cHarness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readApplyLock(c.home, NOW), null);
  assert.deepEqual(readOptionalDocument(c.home, 'pending').pending, []);
});

test('an unattended check stop closes the window, releases the lock and holds the job', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  turnOnUnattended(home);
  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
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
  assert.equal(stopped.window, 'closed');
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal(existsSync(join(home, FORM_PROFILE_DIR)), false);
  assert.equal(listPending(home).held[0].kind, 'check');
  const again = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(again.ready, false);
  assert.match(again.gates.find((g) => g.gate === 'unattended').reason, /apply unattended retry/);
});

test('an unattended fill stops on an optional unknown question that the assisted fill leaves empty', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  turnOnUnattended(home);
  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  harness.state.controls.push({ tag: 'input', type: 'text', id: 'extra_opt', name: 'extra_opt', label: 'How did you hear?', required: false, visible: true, value: '' });
  const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'unplanned');
  assert.equal(res.window, 'closed');
  assert.equal(listPending(home).held[0].kind, 'unplanned');
});

test('an unattended fill waits for the pacing time before opening a window', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  turnOnUnattended(home);
  prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { pacing: { lastSubmitAt: NOW, nextAt: { any: '2026-12-01T10:05:00.000Z' } } };
  });
  let calls = 0;
  assert.throws(
    () => fillApply(home, jobId, { browserFactory: () => { calls += 1; return {}; }, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /2026-12-01T10:05:00.000Z/.test(err.message),
  );
  assert.equal(calls, 0);
  assert.equal(readApplyLock(home, NOW), null);
});

test('a second unconfirmed submit in a row pauses applying for the day, and apply result does not count again', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { streaks: { failedSubmits: 1 } };
  });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
  const limits = readOptionalDocument(home, 'pending').limits;
  assert.equal(limits.streaks.failedSubmits, 2);
  assert.equal(limits.pausedLocalDate, '2026-12-01');
  const again = resultApply(home, jobId, { browserFactory: harness.factory, now: NOW, limits: FAST_LIMITS });
  assert.equal(again.outcome, 'unconfirmed');
  assert.equal(readOptionalDocument(home, 'pending').limits.streaks.failedSubmits, 2);
});

test('an unattended submit that meets an emailed code keeps the window for the user and holds the job', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  turnOnUnattended(home);
  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onSubmit(state) {
      state.headings = ['Enter the security code sent to your email'];
    },
  });
  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: filled.screenSha256, screenshots: filled.screenshots.length }, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'waiting-for-user');
  assert.equal(res.window, 'open');
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(readOptionalDocument(home, 'pending').pending.length, 1);
  assert.equal(listPending(home).held[0].kind, 'waiting-for-user');
});

function ashbyFillEntries() {
  const base = ashbySnapshot();
  return [
    ...base.fieldEntries,
    {
      hasTitle: true,
      title: 'What is your current age?',
      titleRequired: false,
      controlRequired: false,
      description: '',
      widget: 'radio-group',
      inputType: '',
      options: ['Under 30', '30-39'],
      optionFor: ['age-0', 'age-1'],
      visible: true,
      survey: true,
      section: 'Diversity Survey',
    },
    {
      hasTitle: true,
      title: 'Languages',
      titleRequired: true,
      controlRequired: false,
      description: '',
      widget: 'checkbox-group',
      inputType: '',
      options: ['English', 'French'],
      optionFor: ['lang-0', 'lang-1'],
      visible: true,
      survey: false,
      section: '',
    },
  ].map((entry, index, list) => {
    if (entry.path) return entry;
    const isAge = entry.widget === 'radio-group';
    return { ...entry, path: isAge ? 'q_age' : 'q_langs' };
  });
}

function setupAshbyFill(t) {
  const { home, jobId, uuid, cvId } = setupAshby(t);
  const formUrl = `https://jobs.ashbyhq.com/ashby/${uuid}`;
  const readFrom = `https://jobs.ashbyhq.com/ashby/${uuid}/application`;
  const snapshot = ashbySnapshot({ fieldEntries: ashbyFillEntries() });
  const form = parseAshbyForm(validateSnapshot(snapshot));
  saveForm(home, jobId, { source: 'ashby', formUrl, readFrom, fetchedAt: NOW, ...form });

  for (const [fieldKey, value] of [
    ['q_linkedin', 'https://www.linkedin.com/in/janedoe'],
    ['q_sponsor', 'No'],
    ['q_age', '30-39'],
    ['q_langs', ['English']],
  ]) {
    const questionId = form.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId, questionId, value, scope: 'never' }, { now: NOW });
  }

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@example.com',
        phone: '+1 555 0100',
        location: 'London, Greater London, England, United Kingdom',
        currentCompany: 'Current Co',
        links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }],
        cvId,
      },
      { confirmed: true, now: NOW },
    );
  });

  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  return { home, jobId, plan };
}

function createAshbyFillHarness(home, entries, hooks = {}) {
  const normalized = structuredClone(entries).map((entry) => ({
    ...entry,
    visible: entry.visible ?? true,
    ...(entry.widget === 'text' || entry.widget === 'textarea' ? { inputId: entry.inputId ?? entry.path, value: entry.value ?? '' } : {}),
  }));
  const state = {
    url: 'https://jobs.ashbyhq.com/ashby/7458d4e9-da2e-47bd-98cb-adfda43d42b2/application',
    title: 'Engineering Manager @ Ashby',
    text: 'Application form',
    form: { found: true, id: 'form' },
    controls: [],
    menuOptions: [],
    iframes: [],
    alerts: [],
    sensitiveInputs: 0,
    submit: { present: true, visible: true, disabled: false, text: 'Submit Application' },
    resume: { working: false, success: false, failure: false },
    fieldEntries: normalized,
  };
  const log = [];

  function factory(opts) {
    const { page, pdf } = opts;
    const profileDir = join(home, FORM_PROFILE_DIR);
    let clicked = false;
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
      },
      url() {
        log.push({ op: 'url' });
        return state.url;
      },
      read() {
        log.push({ op: 'read' });
        hooks.onRead?.(state);
        return validateSnapshot(structuredClone(state));
      },
      fill(selector, text) {
        log.push({ op: 'fill', selector, text });
        if (selector === '[data-field-path="_systemfield_location"] input[role="combobox"]') {
          const loc = state.fieldEntries.find((e) => e.path === '_systemfield_location');
          if (loc) loc.value = text;
          const suggestions = hooks.suggestions ?? ['London, Greater London, England, United Kingdom', 'London, Ontario, Canada'];
          state.menuOptions = suggestions.map((item, i) => ({ id: `:r${i + 3}:`, text: item, selected: false }));
          return;
        }
        const idMatch = /\[id="([^"]+)"\]/.exec(selector);
        if (idMatch) {
          const entry = state.fieldEntries.find((e) => e.inputId === idMatch[1]);
          if (entry) entry.value = text;
        }
      },
      click(selector) {
        log.push({ op: 'click', selector });
        if (hooks.refuseClick) {
          const count = hooks.refuseClick(selector, state);
          if (Number.isInteger(count)) {
            throw new FormStop('refused', `cv-apply refused to click: the target matches ${count} elements, not exactly one.`, { targetCount: count });
          }
        }
        const idMatch = /^\[id="(:r\d+:)"\]$/.exec(selector);
        if (idMatch) {
          const option = state.menuOptions.find((item) => item.id === idMatch[1]);
          const loc = state.fieldEntries.find((e) => e.path === '_systemfield_location');
          if (option && loc) loc.value = option.text;
          state.menuOptions = [];
        }
      },
      press(selector, label) {
        log.push({ op: 'press', selector, label });
        const pathMatch = /\[data-field-path="([^"]+)"\]/.exec(selector);
        if (pathMatch) {
          const entry = state.fieldEntries.find((e) => e.path === pathMatch[1]);
          if (entry) entry.selected = [label];
        }
      },
      pick(selector, label) {
        log.push({ op: 'pick', selector, label });
        const forMatch = /label\[for="([^"]+)"\]/.exec(selector);
        if (forMatch) {
          const entry = state.fieldEntries.find((e) => Array.isArray(e.optionFor) && e.optionFor.includes(forMatch[1]));
          if (entry) {
            if (entry.widget === 'radio-group') {
              entry.selected = [label];
            } else {
              const current = Array.isArray(entry.selected) ? entry.selected : [];
              entry.selected = current.includes(label) ? current.filter((item) => item !== label) : [...current, label];
            }
          }
        }
      },
      upload(selector) {
        log.push({ op: 'upload', selector });
        if (!hooks.noResumeText) {
          const res = state.fieldEntries.find((e) => e.path === '_systemfield_resume');
          if (res) {
            res.text = `Resume ${pdf.name} Replace`;
            res.files = [pdf.name];
          }
        }
        hooks.onUpload?.(state);
      },
      checkSubmit() {
        log.push({ op: 'checkSubmit' });
      },
      submit() {
        log.push({ op: 'submit' });
        clicked = true;
        hooks.onSubmit?.(state);
      },
      wasClicked() {
        return clicked;
      },
      screenshot(path) {
        log.push({ op: 'screenshot', path });
        writeFileSync(path, 'PNG', { mode: 0o600 });
      },
      reviewShots(dir) {
        log.push({ op: 'reviewShots', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'PNG', { mode: 0o600 });
        writeFileSync(join(dir, 'review-2.png'), 'PNG', { mode: 0o600 });
        hooks.onReviewShots?.(state);
        return ['review-1.png', 'review-2.png'];
      },
      stopShot(dir) {
        log.push({ op: 'stopShot', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'PNG', { mode: 0o600 });
        return ['review-1.png'];
      },
      wait(ms) {
        log.push({ op: 'wait', ms });
      },
      trace() {
        return hooks.trace ? hooks.trace() : { truncated: false, dropped: 0, calls: log.map((entry) => ({ call: entry.op, target: entry.selector ?? null })) };
      },
    };
  }

  return { state, log, factory };
}

test('fillApply fills an Ashby form, uploads the CV last and returns one send token', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries());

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(result.redacted, true);
  assert.equal('sendToken' in result, false);
  assert.equal('applicant' in result, false);
  assert.ok(result.approvalExpiresAt);
  assert.ok(result.sendTokenExpiresAt);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);

  const review = readReviewContent(home, jobId, { now: NOW });
  assert.equal('sendToken' in review, false);
  const row = (key) => review.fields.find((r) => r.fieldKey === key);
  assert.equal(row('_systemfield_name').onScreen, 'Jane Doe');
  assert.equal(row('_systemfield_location').onScreen, 'London, Greater London, England, United Kingdom');
  assert.equal(row('q_sponsor').onScreen, 'No');
  assert.equal(row('q_age').onScreen, '30-39');
  assert.deepEqual(row('q_langs').onScreen, ['English']);

  const ops = harness.log.map((e) => e.op);
  assert.equal(ops[0], 'resetProfile');
  assert.equal(ops[1], 'open');
  const uploadEntry = harness.log.find((e) => e.op === 'upload');
  assert.equal(uploadEntry.selector, '[id="_systemfield_resume"]');
  const uploadIdx = ops.indexOf('upload');
  assert.ok(uploadIdx > 0);
  for (const op of ['fill', 'press', 'pick', 'click']) {
    const idx = ops.indexOf(op);
    assert.ok(idx >= 0 && idx < uploadIdx, `${op} should appear before upload`);
  }
  const afterUpload = harness.log.slice(uploadIdx + 1);
  assert.equal(afterUpload.some((e) => e.op === 'press' || e.op === 'pick' || e.op === 'click'), false);
  const pressEntry = harness.log.find((e) => e.op === 'press');
  assert.equal(pressEntry.label, 'No');
  assert.match(pressEntry.selector, /data-option="no"/);
  assert.ok(harness.log.some((e) => e.op === 'pick' && e.selector === '[data-field-path="q_age"] label[for="age-1"]'));
  assert.ok(harness.log.some((e) => e.op === 'click' && e.selector === '[id=":r3:"]'));
  assert.equal(ops.slice(0, uploadIdx).filter((op) => op === 'checkSubmit').length, 1);
  assert.equal(afterUpload.filter((e) => e.op === 'checkSubmit').length, 2);
  assert.equal(ops.includes('submit'), false);

  assert.equal((readOptionalDocument(home, 'pending').tokens ?? []).length, 1);
  assert.deepEqual(result.screenshots, [
    'submissions/ashby_7458d4e9-da2e-47bd-98cb-adfda43d42b2/review-1.png',
    'submissions/ashby_7458d4e9-da2e-47bd-98cb-adfda43d42b2/review-2.png',
  ]);
  for (const rel of result.screenshots) {
    const shotPath = join(home, rel);
    assert.equal(existsSync(shotPath), true);
    assert.equal(statSync(shotPath).mode & 0o777, 0o600);
  }
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
});

test('an Ashby location with no single exact suggestion stops and lists the suggestions', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    suggestions: ['London, Ontario, Canada', 'Londonderry, Northern Ireland, United Kingdom'],
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'mismatch');
  assert.ok(result.pageText.includes('London, Ontario, Canada'));
  assert.equal(result.window, 'closed');
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
  assert.equal(readApplyLock(home, NOW), null);
});

test('an Ashby resume that never shows stops with kind upload after the questions were filled', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), { noResumeText: true });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'upload');
  assert.match(result.reason, /Ashby did not show the CV file/);
  const fillIdx = harness.log.findIndex((e) => e.op === 'fill');
  const uploadIdx = harness.log.findIndex((e) => e.op === 'upload');
  assert.ok(fillIdx >= 0 && fillIdx < uploadIdx);
});

test('an Ashby form with no field entries stops before uploading the CV', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, []);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'no-form');
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
});

test('the Ashby settle re-check refills a field the page changed after the first pass', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  let overwrote = false;
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onRead(state) {
      const name = state.fieldEntries.find((e) => e.path === '_systemfield_name');
      if (!overwrote && name && name.value === 'Jane Doe') {
        overwrote = true;
        name.value = 'Parsed Name';
      }
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === '_systemfield_name').onScreen, 'Jane Doe');
  assert.equal(harness.log.filter((e) => e.op === 'fill' && e.selector === '[id="_systemfield_name"]').length, 2);
});

test('an unknown required Ashby question stops the fill and is saved for the user', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const entries = [
    ...ashbyFillEntries(),
    {
      path: 'q_new',
      hasTitle: true,
      title: 'Are you over 18?',
      titleRequired: true,
      controlRequired: false,
      description: '',
      widget: 'yesno',
      inputType: '',
      options: ['Yes', 'No'],
      visible: true,
      survey: false,
      section: '',
    },
  ];
  const harness = createAshbyFillHarness(home, entries);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'unplanned');
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
  assert.ok(loadForm(home, jobId).fields.some((f) => f.fieldKey === 'q_new'));
});

test('an Ashby form error before the CV upload stops without uploading', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onRead(state) {
      const loc = state.fieldEntries.find((e) => e.path === '_systemfield_location');
      if (loc && loc.value === 'London, Greater London, England, United Kingdom' && state.alerts.length === 0) {
        state.alerts.push('Something went wrong');
      }
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'error');
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
});

test('the Ashby refill after the CV upload restores a field the upload changed', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onUpload(state) {
      const name = state.fieldEntries.find((e) => e.path === '_systemfield_name');
      if (name) name.value = 'Parsed Name';
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === '_systemfield_name').onScreen, 'Jane Doe');
  const uploadIdx = harness.log.findIndex((e) => e.op === 'upload');
  assert.ok(harness.log.slice(uploadIdx + 1).some((e) => e.op === 'fill' && e.selector === '[id="_systemfield_name"]'));
});

test('reviewApply on an open Ashby form returns a review with a new send token', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries());

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(filled.outcome, 'review');
  const logLenBefore = harness.log.length;

  const reviewed = reviewApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ });
  assert.equal(reviewed.outcome, 'review');
  assert.equal(reviewed.step, 'review');
  assert.equal(reviewed.redacted, true);
  assert.equal('sendToken' in reviewed, false);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
  assert.equal(readReviewContent(home, jobId, { now: NOW }).step, 'review');
  assert.equal(harness.log.slice(logLenBefore).some((e) => e.op === 'checkSubmit'), true);
});

test('sendApply confirms an Ashby submission on its success message', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onSubmit(state) {
      state.fieldEntries = [];
      state.form = { found: false, id: '' };
      state.confirmation = { success: true, text: 'Success Thanks for applying to Ashby.', failure: false, failureText: '', formShown: false };
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const sent = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.confirmation, 'Success Thanks for applying to Ashby.');
  assert.equal(sent.window, 'closed');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  assert.equal(readApplyLock(home, NOW), null);
  assert.deepEqual(readOptionalDocument(home, 'pending').pending, []);
  assert.ok(readDocument(home, 'applications').applications.some((item) => item.jobId === jobId));
});

test('an Ashby failure message after the click leaves the send unconfirmed', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onSubmit(state) {
      state.confirmation = { success: false, text: '', failure: true, failureText: "We couldn't submit your application Please try again.", formShown: true };
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
  assert.equal(res.kind, 'error');
  assert.ok(res.pageText.includes("couldn't submit"));
  assert.equal(res.window, 'open');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  assert.ok(readOptionalDocument(home, 'pending').pending.some((item) => item.jobId === jobId));
});

test('an Ashby blocked message after the click leaves the send unconfirmed', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    onSubmit(state) {
      state.fieldEntries = [];
      state.form = { found: false, id: '' };
      state.confirmation = { success: false, text: '', failure: true, failureText: "We couldn't submit your application Applications are closed for you.", formShown: false };
    },
  });

  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(res.outcome, 'unconfirmed');
  assert.equal(res.kind, 'error');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
});

test('apply prepare --unattended refuses an Ashby job', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  turnOnUnattended(home);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ, unattended: true });
  assert.equal(plan.ready, false);
  const gate = plan.gates.find((g) => g.gate === 'unattended');
  assert.equal(gate?.ok, false);
  assert.match(gate?.reason, /only after the user types send/);
});

function splitLinkedInStates(raw) {
  const parts = raw.split(/<!-- state: (\w+) -->/);
  const out = {};
  for (let i = 1; i < parts.length; i += 2) {
    out[parts[i]] = parts[i + 1].trim();
  }
  return out;
}

const linkedinStates = splitLinkedInStates(linkedinEasyApplyRaw);
const linkedinLocationStates = splitLinkedInStates(linkedinLocationRaw);

function tagLinkedInRefs(html) {
  let n = 0;
  const refs = [];
  const parseTagAttrs = (attrPart) => {
    const attrs = {};
    for (const m of attrPart.matchAll(/([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    return attrs;
  };
  let tagged = html.replace(/<(input|select|textarea|button|a)(\s[^>]*?)?>/gi, (full, tagName, attrPart = '', offset = 0) => {
    if (tagName.toLowerCase() === 'a' && !/\bhref\s*=/.test(attrPart)) return full;
    n += 1;
    const ref = String(n);
    const attrs = parseTagAttrs(attrPart);
    const textMatch = new RegExp(`^<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i').exec(html.slice(offset));
    const innerText = textMatch ? textMatch[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', name: attrs.name ?? '', attrs, innerText });
    return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
  });
  tagged = tagged.replace(/<([a-z0-9-]+)([^>]*\brole\s*=\s*(?:"(?:listbox|option|button)"|'(?:listbox|option|button)')[^>]*)>/gi, (full, tagName, attrPart, offset) => {
    if (/\bdata-cv-apply-ref\s*=/.test(attrPart)) return full;
    n += 1;
    const ref = String(n);
    const attrs = parseTagAttrs(attrPart);
    const textMatch = new RegExp(`^<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i').exec(tagged.slice(offset));
    const innerText = textMatch ? textMatch[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', name: attrs.name ?? '', attrs, innerText });
    return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
  });
  return { html: tagged, refs };
}

function setupLinkedIn(t, { email = 'alex@example.com', phone = '+84 123 456 789', location = 'Testland' } = {}) {
  const home = makeHome(t);
  const jobId = 'linkedin:4000000001';
  const profileId = 'backend';
  const cvId = 'cv-backend-1';
  const profileDir = join(home, 'browser-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, 'Cookies'), 'li-cookie');

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend Python roles',
        cvId,
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
        search: { keywords: ['Python'], locations: [location], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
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
        firstName: 'Alex',
        lastName: 'Example',
        email,
        phone,
        location,
        currentCompany: 'Example Corp',
        links: [],
        cvId,
      },
      { confirmed: true, now: NOW },
    );
    enableApply(config, 'linkedin', true, NOW);
    config.autoSubmit.dailyCap = 3;
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = NOW;
  });

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: jobId,
      source: 'linkedin',
      sourceId: '4000000001',
      url: 'https://www.linkedin.com/jobs/view/4000000001/',
      title: 'Senior Engineer',
      company: 'Example Labs',
      location: 'Testland',
      easyApply: true,
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 85 });
    doc.jobs[jobId] = entry;
  });
  bindApplicationsAccount(home, { account: { email } }, { now: NOW });

  return { home, jobId, profileDir, cookieFile: join(profileDir, 'Cookies') };
}

function createFakeLinkedInHarness(hooks = {}) {
  const log = [];
  const state = { extraReviewText: '' };
  let step = hooks.initialStep ?? 'job-page';
  let uploaded = false;
  let uploadHookInstalled = false;
  let targets = 0;
  let loadingRemaining = 0;
  let currentRefs = [];
  const inputValues = new Map();
  const checkedState = new Map([
    ['_r_1a_', true],
    ['_r_1e_', false],
    ['_r_59_', true],
    ['_r_5b_', false],
    ['_r_5g_', true],
  ]);
  const selectedState = new Map([
    ['_r_11_', [hooks.emailOnScreen ?? 'alex@example.com']],
    ['_r_13_', [hooks.countryOnScreen ?? 'Vietnam (+84)']],
  ]);
  const order = hooks.order ?? ['contact', 'resume', 'questions', 'review'];

  function buildDialogHtml(pdfName) {
    if (step === 'job-page' || step === 'discard' || step === 'sent' || step === 'limit') return null;
    if (hooks.closedAtStep && hooks.closedAtStep === step) return null;
    let html = (hooks.states && hooks.states[step]) ?? linkedinStates[step];
    const slot = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
    if ((step === 'resume' || step === 'one-page') && uploaded && pdfName && html.includes(slot)) {
      const row = `<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>${pdfName}</span></p><p>12/12/2026</p></div></div><div><div aria-label="${pdfName}"><input id="_r_uploaded_" aria-label="${pdfName}" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div></div>`;
      html = html.replace(slot, row);
      checkedState.set('_r_1a_', false);
      checkedState.set('_r_uploaded_', true);
    }
    if (step === 'questions' && hooks.extraQuestionHtml) {
      html = html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${hooks.extraQuestionHtml}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
    }
    if (step === 'review' && uploaded && pdfName) {
      html = html.replace('Alex_Example_Resume.pdf', pdfName);
    }
    if (step === 'review' && state.extraReviewText) {
      html = html.replace('<h3>Review your application</h3>', `<h3>Review your application</h3><p>${state.extraReviewText}</p>`);
    }
    if (typeof hooks.transformHtml === 'function') {
      html = hooks.transformHtml({ step, html, uploaded, pdfName, inputValues, checkedState, selectedState, state });
    }
    return html;
  }

  function factory(opts) {
    const { page, pdf, session } = opts;
    log.push({ op: 'factory', session });
    let clicked = false;
    return {
      resetProfile() {
        log.push({ op: 'resetProfile' });
      },
      removeProfile() {
        log.push({ op: 'removeProfile' });
      },
      close() {
        log.push({ op: 'close' });
      },
      open() {
        log.push({ op: 'open', url: page.url });
      },
      pageState() {
        log.push({ op: 'pageState' });
        if (hooks.pageState) return hooks.pageState({ step, url: page.url });
        return { state: 'ok', reason: 'Signed in to LinkedIn in the dedicated profile.', url: page.url };
      },
      ...(hooks.omitCheckConnection
        ? {}
        : {
            checkConnection() {
              log.push({ op: 'checkConnection' });
              if (hooks.checkConnection) return hooks.checkConnection({ step, url: page.url, state });
              return { ok: true, status: 200 };
            },
          }),
      read() {
        log.push({ op: 'read', step });
        hooks.onRead?.({ step, uploaded, inputValues, checkedState, selectedState, setStep: (next) => { step = next; } });
        const showLoading = step === 'contact' && loadingRemaining > 0;
        if (showLoading) loadingRemaining -= 1;
        const dialogHtml = showLoading ? null : buildDialogHtml(pdf?.name ?? null);
        const taggedDialog = dialogHtml ? tagLinkedInRefs(dialogHtml) : { html: null, refs: [] };
        const otherHtmls = [];
        if (showLoading && hooks.loadingHtml) otherHtmls.push(hooks.loadingHtml);
        if (step === 'discard') otherHtmls.push(linkedinStates.discard);
        if (step === 'sent') {
          otherHtmls.push('<dialog open><h2>Application sent</h2><p>Your application was sent to Example Labs!</p><button type="button">Done</button></dialog>');
        }
        if (hooks.otherDialogs) otherHtmls.push(...(typeof hooks.otherDialogs === 'function' ? hooks.otherDialogs({ step, uploaded }) : hooks.otherDialogs));
        const taggedOthers = otherHtmls.map((h) => tagLinkedInRefs(h));
        const allRefs = [...taggedDialog.refs, ...taggedOthers.flatMap((o) => o.refs)];
        currentRefs = allRefs;
        const readState = allRefs.map((r) => {
          const type = (r.attrs.type ?? (r.tag === 'input' ? 'text' : r.tag)).toLowerCase();
          const disabled = typeof hooks.isDisabled === 'function'
            ? Boolean(hooks.isDisabled({ step, ref: r.ref, entry: r, uploaded, inputValues, checkedState, selectedState }))
            : false;
          const visible = typeof hooks.isVisible === 'function'
            ? Boolean(hooks.isVisible({ step, ref: r.ref, entry: r, uploaded, inputValues, checkedState, selectedState, state }))
            : true;
          return {
            ref: r.ref,
            tag: r.tag,
            type,
            id: r.id,
            value: inputValues.has(r.id) ? inputValues.get(r.id) : (r.tag === 'button' || r.tag === 'a' || type === 'file' ? '' : (r.attrs.value ?? '')),
            checked: checkedState.has(r.id) ? checkedState.get(r.id) : 'checked' in r.attrs,
            selected: selectedState.has(r.id) ? selectedState.get(r.id) : [],
            selectedPlaceholder: r.tag === 'select' && (
              hooks.selectedPlaceholder === true
              || (selectedState.get(r.id) ?? []).some((val) => /^select an option$/i.test(String(val)))
            ),
            disabled,
            visible,
          };
        });
        const alerts = step === 'limit'
          ? ["You've reached the Easy Apply application limit for today"]
          : (hooks.alerts ? hooks.alerts({ step, uploaded }) : []);
        const raw = {
          url: page.url,
          title: 'Senior Engineer | LinkedIn',
          easyApply: taggedDialog.html,
          otherDialogs: taggedOthers.map((o) => o.html),
          state: readState,
          applyButton: step === 'job-page' ? { count: 1, ref: '100' } : { count: 0, ref: '' },
          topText: step === 'sent' ? 'Applied 1 second ago' : (hooks.topText ?? ''),
          alerts,
          toasts: hooks.toasts ?? [],
          iframes: hooks.iframes ?? [],
          sensitiveInputs: hooks.sensitiveInputs ?? 0,
          calendarOpen: typeof hooks.calendarOpen === 'function' ? Boolean(hooks.calendarOpen({ step, inputValues, state })) : Boolean(hooks.calendarOpen),
        };
        const model = parseLinkedInRead(raw);
        hooks.onModel?.({ step, uploaded, pdfName: pdf?.name ?? null, model });
        return model;
      },
      press(ref, action, expected = '') {
        const refEntry = currentRefs.find((r) => r.ref === ref);
        const text = refEntry?.innerText || refEntry?.attrs?.['aria-label'] || expected || action;
        log.push({ op: 'press', ref, action, expected, text, step });
        if (action === 'open') {
          step = order[0] ?? 'contact';
          loadingRemaining = hooks.loadingReads ?? 0;
        } else if (action === 'advance') {
          if (typeof hooks.canAdvance === 'function' && !hooks.canAdvance({ step, uploaded, inputValues, checkedState, selectedState })) {
            return;
          }
          if (typeof hooks.onAdvance === 'function') {
            const next = hooks.onAdvance({ step, uploaded, inputValues, checkedState, selectedState });
            if (next) {
              step = next;
              return;
            }
          }
          const idx = order.indexOf(step);
          if (idx >= 0 && idx < order.length - 1) step = order[idx + 1];
        } else if (action === 'upload-button') {
          targets = hooks.uploadTargets !== undefined ? hooks.uploadTargets : (uploadHookInstalled ? 1 : 0);
        } else if (action === 'dismiss') {
          step = 'discard';
        } else if (action === 'discard') {
          step = 'job-page';
        } else if (action === 'suggestion') {
          hooks.onSuggestionPress?.({ step, ref, expected, text, entry: refEntry, inputValues, state });
        } else if (action === 'calendar-toggle') {
          hooks.onCalendarToggle?.({ step, ref, entry: refEntry, inputValues, state });
        }
      },
      fill(ref, text) {
        log.push({ op: 'fill', ref, text });
        const refEntry = currentRefs.find((r) => r.ref === ref);
        if (refEntry?.id) inputValues.set(refEntry.id, text);
        hooks.onFill?.({ step, ref, text, entry: refEntry, inputValues, state });
      },
      blur(ref) {
        log.push({ op: 'blur', ref, step });
        const refEntry = currentRefs.find((r) => r.ref === ref);
        hooks.onBlur?.({ step, ref, entry: refEntry, inputValues, state });
      },
      clickDialogHeading() {
        log.push({ op: 'clickDialogHeading', step });
        return hooks.onClickDialogHeading?.({ step, inputValues, state }) ?? { ok: true };
      },
      select(ref, label) {
        log.push({ op: 'select', ref, label });
        const refEntry = currentRefs.find((r) => r.ref === ref);
        if (refEntry?.id) selectedState.set(refEntry.id, [label]);
      },
      check(ref) {
        log.push({ op: 'check', ref });
        const refEntry = currentRefs.find((r) => r.ref === ref);
        if (refEntry?.id) {
          if (refEntry.name) {
            for (const other of currentRefs) {
              if (other.name === refEntry.name && other.id) checkedState.set(other.id, false);
            }
          }
          checkedState.set(refEntry.id, true);
        }
      },
      uncheck(ref) {
        log.push({ op: 'uncheck', ref });
        const refEntry = currentRefs.find((r) => r.ref === ref);
        if (refEntry?.id) checkedState.set(refEntry.id, false);
      },
      installUploadHook() {
        log.push({ op: 'installUploadHook' });
        uploadHookInstalled = true;
      },
      uploadTargets() {
        log.push({ op: 'uploadTargets' });
        return targets;
      },
      upload() {
        log.push({ op: 'upload' });
        uploaded = true;
      },
      submit(ref) {
        log.push({ op: 'submit', ref });
        clicked = true;
        step = hooks.afterSubmit === 'silent' ? 'review' : (hooks.afterSubmit ?? 'sent');
      },
      wasClicked() {
        return clicked;
      },
      screenshot(path) {
        log.push({ op: 'screenshot', path });
        writeFileSync(path, 'png');
      },
      reviewShots(dir) {
        log.push({ op: 'reviewShots', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'png', { mode: 0o600 });
        writeFileSync(join(dir, 'review-2.png'), 'png', { mode: 0o600 });
        hooks.onReviewShots?.({ setStep: (next) => { step = next; } });
        return ['review-1.png', 'review-2.png'];
      },
      stopShot(dir) {
        log.push({ op: 'stopShot', dir });
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'png', { mode: 0o600 });
        return ['review-1.png'];
      },
      wait(ms) {
        log.push({ op: 'wait', ms });
      },
      discardAndClose() {
        log.push({ op: 'discardAndClose' });
        step = 'job-page';
      },
    };
  }

  return { factory, log, state };
}

function answeredLinkedIn(t, opts = {}) {
  const { home, jobId, cookieFile } = setupLinkedIn(t, opts);
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hRead = createFakeLinkedInHarness();
  fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const form = loadForm(home, jobId);
  for (const [fieldKey, value] of [
    ['li-32963561428', 'Yes'],
    ['li-32963561420', '6'],
    ['li-32963561412', '1'],
  ]) {
    const qid = form.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  return { home, jobId, cookieFile };
}

test('LinkedIn read walk collects questions without uploading or filling, then stops read when answered', (t) => {
  const { home, jobId, cookieFile } = setupLinkedIn(t);
  const plan1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan1.ready, true, JSON.stringify(plan1.gates));
  assert.equal(plan1.form.known, false);

  const harness1 = createFakeLinkedInHarness();
  const res1 = fillApply(home, jobId, { linkedinBrowserFactory: harness1.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res1.outcome, 'stopped');
  assert.equal(res1.kind, 'unplanned');
  assert.equal(res1.questions.length, 3);
  assert.equal(harness1.log.some((e) => ['upload', 'fill', 'check', 'select'].includes(e.op)), false);
  assert.equal(harness1.log.some((e) => e.op === 'discardAndClose'), true);
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal(existsSync(cookieFile), true);

  const savedForm = loadForm(home, jobId);
  assert.equal(savedForm.source, 'linkedin');
  assert.equal(savedForm.fields.length, 3);
  assert.equal(savedForm.progress?.state, 'complete');
  assert.equal(savedForm.progress?.complete, true);

  for (const [fieldKey, value] of [
    ['li-32963561428', 'Yes'],
    ['li-32963561420', '6'],
    ['li-32963561412', '1'],
  ]) {
    const qid = savedForm.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  rmSync(join(home, 'forms', `${jobId.replace(':', '_')}.json`));

  const plan2 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan2.form.known, false);
  const harness2 = createFakeLinkedInHarness();
  const res2 = fillApply(home, jobId, { linkedinBrowserFactory: harness2.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res2.outcome, 'stopped');
  assert.equal(res2.kind, 'read');
  assert.equal(harness2.log.some((e) => e.op === 'discardAndClose'), true);
  assert.equal(existsSync(cookieFile), true);
});

test('LinkedIn full walk uploads CV, fills answers, unticks Follow, stops at review and issues a send token', (t) => {
  const { home, jobId, cookieFile } = answeredLinkedIn(t);

  const harness = createFakeLinkedInHarness();
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res.outcome, 'review');
  assert.equal(res.redacted, true);
  assert.equal('sendToken' in res, false);
  assert.equal('applicant' in res, false);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
  assert.match(res.screenSha256, /^[0-9a-f]{64}$/);
  assert.ok(res.approvalExpiresAt);
  assert.ok(res.sendTokenExpiresAt);
  assert.equal(res.window, 'open');
  assert.deepEqual(res.screenshots, [
    'submissions/linkedin_4000000001/review-1.png',
    'submissions/linkedin_4000000001/review-2.png',
  ]);
  for (const rel of res.screenshots) {
    assert.equal(existsSync(join(home, rel)), true);
  }
  assert.equal(harness.log.filter((e) => e.op === 'upload').length, 1);
  assert.equal(harness.log.some((e) => e.op === 'uncheck'), true);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.equal(harness.log.some((e) => e.op === 'press' && /submit/i.test(e.text)), false);
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(harness.log.find((e) => e.op === 'factory')?.session, browserSessions(home).linkedin);
  assert.equal(existsSync(cookieFile), true);
});

test('sendApply sends LinkedIn application once and confirms on invented confirmation', (t) => {
  const { home, jobId, cookieFile } = answeredLinkedIn(t);
  const harness = createFakeLinkedInHarness();
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res.outcome, 'review');

  const sent = sendApply(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: res.sendToken,
    account: LINKEDIN_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(sent.outcome, 'sent');
  assert.equal('mcpPayload' in sent, false);
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  const submitIdx = harness.log.findIndex((e) => e.op === 'submit');
  assert.equal(harness.log.slice(submitIdx + 1).some((e) => e.op === 'discardAndClose'), false);
  const app = readDocument(home, 'applications').applications.find((item) => item.jobId === jobId);
  assert.ok(app);
  assert.equal(app.accountEmail, LINKEDIN_EMAIL);
  assert.deepEqual(listPending(home).pending, []);
  assert.equal(readApplyLock(home, NOW), null);
  assert.equal('rampStartedAt' in (readOptionalDocument(home, 'pending').limits.linkedin ?? {}), false);
  assert.equal(existsSync(join(home, 'submissions', 'linkedin_4000000001', 'confirmation.png')), true);
  assert.equal(existsSync(cookieFile), true);
});

test('sendApply leaves LinkedIn silent after click as unconfirmed, keeps pending and lock, and abort only closes', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const harness = createFakeLinkedInHarness({ afterSubmit: 'silent' });
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });

  const out = sendApply(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: res.sendToken,
    account: LINKEDIN_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(out.outcome, 'unconfirmed');
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  assert.equal(out.window, 'open');
  assert.ok(listPending(home).pending.some((item) => item.jobId === jobId));
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);
  assert.equal(existsSync(join(home, 'submissions', 'linkedin_4000000001', 'confirmation.txt')), true);
  assert.equal(readOptionalDocument(home, 'pending').limits.streaks.linkedinStops, 1);

  assert.throws(
    () => sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    }),
    UserError,
  );
  assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);

  const lenBeforeClose = harness.log.length;
  closeApplyWindow(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    browserFactory: () => { throw new Error('unused'); },
    lockHeld: true,
  });
  const afterClose = harness.log.slice(lenBeforeClose);
  assert.equal(afterClose.some((e) => e.op === 'close'), true);
  assert.equal(afterClose.some((e) => e.op === 'discardAndClose'), false);
});

test('sendApply records limit notice after LinkedIn Submit click', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const harness = createFakeLinkedInHarness({ afterSubmit: 'limit' });
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });

  const out = sendApply(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: res.sendToken,
    account: LINKEDIN_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(out.outcome, 'unconfirmed');
  assert.equal(out.kind, 'limit');
  assert.ok(out.linkedin.includes('linkedin-halved-7-days'));
  assert.ok(out.linkedin.includes('linkedin-paused-today'));
  assert.equal(readOptionalDocument(home, 'pending').limits.streaks.linkedinStops, 1);
});

test('sendApply stops with mismatch when LinkedIn review page changed before click', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const harness = createFakeLinkedInHarness();
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  harness.state.extraReviewText = 'Changed';

  const out = sendApply(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: res.sendToken,
    account: LINKEDIN_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(out.outcome, 'stopped');
  assert.equal(out.kind, 'mismatch');
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.equal(harness.log.some((e) => e.op === 'discardAndClose'), true);
  assert.equal(readApplyLock(home, NOW), null);
});

test('sendApply enforces LinkedIn pacing before clicking and leaves token unused', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const harness = createFakeLinkedInHarness();
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = {
      ...(doc.limits ?? {}),
      pacing: {
        lastSubmitAt: NOW,
        nextAt: { linkedin: new Date(Date.parse(NOW) + 5 * 60000).toISOString() },
      },
    };
  });

  assert.throws(
    () => sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    }),
    (err) => err instanceof UserError && /may be sent at/.test(err.message),
  );
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readOptionalDocument(home, 'pending').tokens[0].usedAt, null);
});

test('unattended LinkedIn fill and send holds on failed review and confirms on invented confirmation after release', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const autoPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlan.ready, true, JSON.stringify(autoPlan.gates));

  const hFail = createFakeLinkedInHarness();
  const resFail = fillApply(home, jobId, { linkedinBrowserFactory: hFail.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resFail.outcome, 'review');
  assert.equal(resFail.mode, 'auto');

  const stopped = sendApply(home, jobId, {
    linkedinBrowserFactory: hFail.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: resFail.sendToken,
    account: LINKEDIN_ACCOUNT,
    autoReview: { verdict: 'failed', screenSha256: resFail.screenSha256, screenshots: resFail.screenshots.length, notes: 'Example failure' },
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.held, true);
  assert.equal(hFail.log.some((e) => e.op === 'submit'), false);
  assert.ok(listPending(home).held.some((h) => h.jobId === jobId));

  releaseHold(home, jobId);
  const autoPlan2 = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlan2.ready, true);

  const hPass = createFakeLinkedInHarness();
  const resPass = fillApply(home, jobId, { linkedinBrowserFactory: hPass.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resPass.outcome, 'review');

  const sent = sendApply(home, jobId, {
    linkedinBrowserFactory: hPass.factory,
    browserFactory: () => { throw new Error('unused'); },
    token: resPass.sendToken,
    account: LINKEDIN_ACCOUNT,
    autoReview: { verdict: 'passed', screenSha256: resPass.screenSha256, screenshots: resPass.screenshots.length, notes: '' },
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(sent.outcome, 'sent');
  assert.equal(hPass.log.filter((e) => e.op === 'submit').length, 1);
  const app = readDocument(home, 'applications').applications.find((item) => item.jobId === jobId);
  assert.equal(app.mode, 'auto');
});

test('LinkedIn walk stops on contact mismatch, upload failure, unplanned question, notices, and checkpoint', (t) => {
  {
    const { home, jobId, cookieFile } = setupLinkedIn(t, { email: 'custom@example.com' });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({ emailOnScreen: 'alex.work@example.com' });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.kind, 'mismatch');
    assert.ok(res.reason.includes(LINKEDIN_OWN_EMAIL_ENABLE_CMD));
    assert.equal(res.reason.includes('custom@example.com'), false);
    assert.equal(res.reason.includes('alex.work@example.com'), false);
    assert.equal(harness.log.some((e) => e.op === 'select' || e.op === 'upload'), false);
    assert.equal(harness.log.some((e) => e.op === 'discardAndClose'), true);
    assert.equal(readApplyLock(home, NOW), null);
    assert.equal(existsSync(cookieFile), true);
  }

  {
    const { home, jobId, cookieFile } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness();
    fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(home, jobId);
    for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const hUpload = createFakeLinkedInHarness({ uploadTargets: 0 });
    const resUpload = fillApply(home, jobId, { linkedinBrowserFactory: hUpload.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resUpload.kind, 'upload');
    assert.equal(existsSync(cookieFile), true);

    const hAlert = createFakeLinkedInHarness({ alerts: () => ['Your account has been temporarily restricted'] });
    const resAlert = fillApply(home, jobId, { linkedinBrowserFactory: hAlert.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resAlert.kind, 'restriction');
    assert.ok(resAlert.linkedin.includes('linkedin-switched-off'));
    assert.ok(readDocument(home, 'config').apply.linkedinOff);
    assert.equal(existsSync(cookieFile), true);
  }

  {
    const { home, jobId, cookieFile } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness();
    fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(home, jobId);
    for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const extraHtml = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999888777"><p>Why do you want to join?*</p><input id="_r_extra_" aria-label="Why do you want to join?" type="text" value=""></div>';
    const hExtra = createFakeLinkedInHarness({ extraQuestionHtml: extraHtml });
    const resExtra = fillApply(home, jobId, { linkedinBrowserFactory: hExtra.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resExtra.kind, 'unplanned');
    assert.equal(loadForm(home, jobId).fields.some((f) => f.fieldKey === 'li-999888777'), true);
    assert.equal(loadForm(home, jobId).progress?.state, 'partial');
    assert.equal(existsSync(cookieFile), true);
  }

  {
    const { home, jobId, cookieFile } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hOther = createFakeLinkedInHarness({ otherDialogs: ['<dialog open><h2>Notice</h2><p>Unexpected popup</p></dialog>'] });
    const resOther = fillApply(home, jobId, { linkedinBrowserFactory: hOther.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resOther.kind, 'notice');
    assert.ok(resOther.linkedin.includes('linkedin-paused-today'));
    assert.equal(existsSync(cookieFile), true);
  }

  {
    const { home, jobId, cookieFile } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hCheckpoint = createFakeLinkedInHarness({ pageState: () => ({ state: 'checkpoint', reason: 'Checkpoint reached.', url: 'https://www.linkedin.com/checkpoint/challenge/' }) });
    const resCheckpoint = fillApply(home, jobId, { linkedinBrowserFactory: hCheckpoint.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resCheckpoint.kind, 'verification');
    assert.equal(hCheckpoint.log.some((e) => e.op === 'close'), true);
    assert.equal(hCheckpoint.log.some((e) => e.op === 'discardAndClose'), false);
    assert.equal(existsSync(cookieFile), true);
  }
});

test('LinkedIn fill polls past loading Easy Apply shell, expires as no-form without pause, and still pauses on unknown post-click dialog', (t) => {
  const loadingShell = '<dialog data-testid="dialog" aria-labelledby="dialog-header" open=""><button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span></span></button><div><header id="dialog-header"><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><div class="mystery-ring"></div></div></div><section><h2 data-testid="toasts-title">0 notifications</h2></section></dialog>';

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({ loadingReads: 3, loadingHtml: loadingShell });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');
    assert.equal(res.redacted, true);
    assert.equal('sendToken' in res, false);
    assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
    const openIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'open');
    assert.equal(harness.log.filter((e) => e.op === 'press' && e.action === 'open').length, 1);
    assert.equal(harness.log.slice(openIdx).filter((e) => e.op === 'wait' && e.ms === FAST_LIMITS.pollMs).length, 3);
    assert.equal(harness.log.filter((e) => e.op === 'upload').length, 1);
    assert.equal(harness.log.some((e) => e.op === 'uncheck'), true);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.pausedUtcDate ?? null, null);
  }

  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({ loadingReads: 1000, loadingHtml: loadingShell });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'no-form');
    assert.equal(res.linkedin.includes('linkedin-paused-today'), false);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.pausedUtcDate ?? null, null);
    const openIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'open');
    assert.equal(harness.log.filter((e) => e.op === 'press' && e.action === 'open').length, 1);
    assert.equal(harness.log.slice(openIdx).filter((e) => e.op === 'wait' && e.ms === FAST_LIMITS.pollMs).length, FAST_LIMITS.formReadyMs / FAST_LIMITS.pollMs);
  }

  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      loadingReads: 1,
      loadingHtml: '<dialog open><h2>Notice</h2><p>Unexpected popup</p></dialog>',
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'notice');
    assert.ok(res.linkedin.includes('linkedin-paused-today'));
    const openIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'open');
    assert.equal(harness.log.slice(openIdx).filter((e) => e.op === 'wait' && e.ms === FAST_LIMITS.pollMs).length, 0);
  }
});

test('reviewApply and resultApply refuse LinkedIn jobs without opening a browser', (t) => {
  const { home, jobId } = setupLinkedIn(t);
  let called = false;
  const factory = () => {
    called = true;
    throw new Error('should not be called');
  };
  assert.throws(
    () => reviewApply(home, jobId, { linkedinBrowserFactory: factory, browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && err.message === LINKEDIN_NO_REVIEW.replaceAll('<jobId>', jobId) && err.message.includes('apply fill linkedin:4000000001'),
  );
  assert.throws(
    () => resultApply(home, jobId, { linkedinBrowserFactory: factory, browserFactory: factory, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && err.message === LINKEDIN_NO_RESULT.replaceAll('<jobId>', jobId) && err.message.includes('apply pending confirm linkedin:4000000001'),
  );
  assert.equal(called, false);

  const stubDir = mkdtempSync(join(tmpdir(), 'cv-apply-stub-'));
  t.after(() => rmSync(stubDir, { recursive: true, force: true }));
  const stub = join(stubDir, 'agent-browser');
  writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const cliRes = runCli(home, ['apply', 'send', jobId, '--token', 'a'.repeat(64)], { CV_APPLY_AGENT_BROWSER: stub, input: JSON.stringify(LINKEDIN_ACCOUNT) });
  assert.equal(cliRes.status, 2);
  assert.equal(cliRes.stdout.includes('a'.repeat(64)), false);
  assert.equal(cliRes.stderr.includes('a'.repeat(64)), false);
});

test('closeApplyWindow discards LinkedIn application only when lockHeld is true and keeps profile dir', (t) => {
  const { home, jobId, cookieFile } = setupLinkedIn(t);
  const harness = createFakeLinkedInHarness({ initialStep: 'review' });
  assert.equal(closeApplyWindow(home, jobId, { linkedinBrowserFactory: harness.factory, browserFactory: () => { throw new Error('unused'); }, lockHeld: false }), false);
  assert.equal(harness.log.length, 0);

  assert.equal(closeApplyWindow(home, jobId, { linkedinBrowserFactory: harness.factory, browserFactory: () => { throw new Error('unused'); }, lockHeld: true }), true);
  assert.equal(harness.log.find((e) => e.op === 'factory')?.session, browserSessions(home).linkedin);
  assert.equal(harness.log.filter((e) => e.op === 'discardAndClose').length, 1);
  assert.equal(existsSync(cookieFile), true);
});

function setupGreenhouseWithGdpr(t, { answerRetention = false } = {}) {
  const setup = setupGreenhouse(t);
  const doc = JSON.parse(readyGreenhouseFixture());
  doc.company_name = 'Dataiku';
  doc.data_compliance = [
    {
      type: 'gdpr',
      requires_consent: true,
      requires_processing_consent: true,
      requires_retention_consent: true,
      retention_period: 720,
      demographic_data_consent_applies: false,
    },
  ];
  const form = parseGreenhouseForm(JSON.stringify(doc));
  saveForm(setup.home, setup.jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
  });
  const processing = form.fields.find((f) => f.fieldKey === 'gdpr_processing_consent_given');
  answerQuestion(setup.home, { jobId: setup.jobId, questionId: processing.questionId, value: true }, { now: NOW });
  if (answerRetention) {
    const retention = form.fields.find((f) => f.fieldKey === 'gdpr_retention_consent_given');
    answerQuestion(setup.home, { jobId: setup.jobId, questionId: retention.questionId, value: true }, { now: NOW });
  }
  return { ...setup, form };
}

test('fillApply ticks Greenhouse privacy consent boxes in order, waiting for the retention box to enable', (t) => {
  const { home, jobId, form } = setupGreenhouseWithGdpr(t, { answerRetention: true });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onCheck(selector, state) {
      if (selector === '[id="gdpr_processing_consent_given_1"]') {
        const retentionControl = state.controls.find((c) => c.id === 'gdpr_retention_consent_given_1');
        if (retentionControl) retentionControl.disabled = false;
      }
    },
  });
  harness.state.controls = harness.state.controls.filter(
    (c) => c.name !== 'gdpr_processing_consent_given' && c.name !== 'gdpr_retention_consent_given',
  );
  harness.state.controls.push(
    {
      tag: 'input',
      type: 'checkbox',
      id: 'gdpr_processing_consent_given_1',
      name: 'gdpr_processing_consent_given',
      label: form.fields.find((f) => f.fieldKey === 'gdpr_processing_consent_given').label,
      required: true,
      visible: true,
      disabled: false,
      value: '1',
      checked: false,
    },
    {
      tag: 'input',
      type: 'checkbox',
      id: 'gdpr_retention_consent_given_1',
      name: 'gdpr_retention_consent_given',
      label: form.fields.find((f) => f.fieldKey === 'gdpr_retention_consent_given').label,
      required: false,
      visible: true,
      disabled: true,
      value: '1',
      checked: false,
    },
  );

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review', JSON.stringify(result));
  assert.equal(harness.state.controls.find((c) => c.id === 'gdpr_processing_consent_given_1').checked, true);
  assert.equal(harness.state.controls.find((c) => c.id === 'gdpr_retention_consent_given_1').checked, true);

  const processingIdx = harness.log.findIndex((e) => e.op === 'check' && e.selector === '[id="gdpr_processing_consent_given_1"]');
  const retentionIdx = harness.log.findIndex((e) => e.op === 'check' && e.selector === '[id="gdpr_retention_consent_given_1"]');
  assert.ok(processingIdx >= 0);
  assert.ok(retentionIdx > processingIdx);
  assert.ok(harness.log.slice(processingIdx + 1, retentionIdx).some((e) => e.op === 'read'));
});

test('fillApply stops and asks for a legacy Greenhouse consent box instead of reporting the planned ones missing', (t) => {
  const { home, jobId, form } = setupGreenhouseWithGdpr(t, { answerRetention: false });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);
  harness.state.controls = harness.state.controls.filter(
    (c) => c.name !== 'gdpr_processing_consent_given' && c.name !== 'gdpr_retention_consent_given',
  );
  harness.state.controls.push({
    tag: 'input',
    type: 'checkbox',
    id: 'gdpr_consent_given_1',
    name: 'gdpr_consent_given',
    label: 'Dataiku has my consent to collect, store, and process my data for the purpose of considering my employment, and for up to 720 days thereafter.*',
    required: true,
    visible: true,
    disabled: false,
    value: '1',
    checked: false,
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'unplanned');
  const saved = loadForm(home, jobId);
  assert.ok(saved.fields.some((f) => f.fieldKey === 'gdpr_consent_given'));
});

test('a Greenhouse dropdown option that re-rendered before the click is re-read and picked', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let refused = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    refuseClick(selector, state) {
      if (!refused && selector.startsWith('[id="react-select-question_1005-option-')) {
        refused = true;
        state.menuOptions = state.menuOptions.map((option) => ({ ...option, id: 'react-select-question_1005-option-9' }));
        return 0;
      }
      return null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'question_1005').onScreen, 'Canada');
  assert.ok(harness.log.some((e) => e.op === 'click' && e.selector === '[id="react-select-question_1005-option-9"]'));
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('a Greenhouse dropdown option that keeps vanishing stops as refused after three clicks', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    refuseClick(selector) {
      return selector.startsWith('[id="react-select-question_1005-option-') ? 0 : null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'refused');
  assert.equal(result.window, 'closed');
  assert.equal(harness.log.filter((e) => e.op === 'click' && e.selector.startsWith('[id="react-select-question_1005-option-')).length, 3);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('a Greenhouse dropdown refusal that is not a vanished target is not retried', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    refuseClick(selector) {
      return selector.startsWith('[id="react-select-question_1005-option-') ? 2 : null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.kind, 'refused');
  assert.equal(harness.log.filter((e) => e.op === 'click' && e.selector.startsWith('[id="react-select-question_1005-option-')).length, 1);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('a Greenhouse dropdown whose menu closed before the click is reopened and picked', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let refused = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    refuseClick(selector, state) {
      if (!refused && selector.startsWith('[id="react-select-question_1005-option-')) {
        refused = true;
        state.menuOptions = [];
        return 0;
      }
      return null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'question_1005').onScreen, 'Canada');
  const refusedIdx = harness.log.findIndex((e) => e.op === 'click' && e.selector.startsWith('[id="react-select-question_1005-option-'));
  const reopenClickIdx = harness.log.findIndex((e, i) => i > refusedIdx && e.op === 'click' && e.selector === '[id="question_1005"]');
  const reopenFillIdx = harness.log.findIndex((e, i) => i > reopenClickIdx && e.op === 'fill' && e.selector === '[id="question_1005"]');
  const pickedIdx = harness.log.findIndex((e, i) => i > reopenFillIdx && e.op === 'click' && e.selector.startsWith('[id="react-select-question_1005-option-'));
  assert.ok(refusedIdx >= 0 && reopenClickIdx > refusedIdx && reopenFillIdx > reopenClickIdx && pickedIdx > reopenFillIdx);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('a Greenhouse location suggestion whose menu closed before the click is reopened and picked', (t) => {
  const { home, jobId, form } = setupGreenhouseWithLocation(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let refused = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    menuOverride: { 'candidate-location': ['Remote, Canada', 'Remote, Ontario, Canada'] },
    refuseClick(selector, state) {
      if (!refused && selector === '[id="react-select-candidate-location-option-0"]') {
        refused = true;
        state.menuOptions = [];
        return 0;
      }
      return null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'Remote, Canada');
  const refusedIdx = harness.log.findIndex((e) => e.op === 'click' && e.selector === '[id="react-select-candidate-location-option-0"]');
  assert.ok(refusedIdx >= 0);
  assert.ok(harness.log.slice(refusedIdx + 1).some((e) => e.op === 'click' && e.selector === '[id="candidate-location"]'));
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('a Lever place suggestion that vanished before the click is searched again and picked', (t) => {
  const { home, jobId, form } = setupLever(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  let refused = false;
  const harness = createFakeBrowserHarness(home, plan, form, {
    leverPlaces: ['Cañada, Alicante, Comunidad Valenciana, ESP', 'Canada'],
    onUpload(state) {
      state.resume.success = true;
    },
    refuseClick(selector, state) {
      if (!refused && selector.startsWith('[id="location-')) {
        refused = true;
        state.menuOptions = [];
        return 0;
      }
      return null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'location').onScreen, 'Canada');
  const refusedIdx = harness.log.findIndex((e) => e.op === 'click' && e.selector.startsWith('[id="location-'));
  assert.ok(refusedIdx >= 0);
  assert.ok(harness.log.slice(refusedIdx + 1).some((e) => e.op === 'search'));
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('apply fill writes a private fill trace on review and on a stop', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form);

  const reviewRes = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(reviewRes.outcome, 'review');
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);

  const tracePath = join(submissionDir(home, jobId), FILL_TRACE_FILE);
  assert.equal(existsSync(tracePath), true);
  assert.equal(statSync(tracePath).mode & 0o777, 0o600);
  const reviewTrace = JSON.parse(readFileSync(tracePath, 'utf8'));
  assert.equal(reviewTrace.outcome, 'review');
  assert.equal(reviewTrace.kind, null);
  assert.equal(reviewTrace.jobId, jobId);
  assert.equal(reviewTrace.startedAt, NOW);
  assert.deepEqual(reviewTrace.calls, harness.log.map((entry) => ({ call: entry.op, target: entry.selector ?? null })));

  const stopSetup = setupGreenhouse(t);
  const stopPlan = prepareApply(stopSetup.home, stopSetup.jobId, { now: NOW, timeZone: TZ });
  const stopHarness = createFakeBrowserHarness(stopSetup.home, stopPlan, stopSetup.form, {
    refuseClick(selector) {
      return selector.startsWith('[id="react-select-question_1005-option-') ? 2 : null;
    },
  });

  const stopRes = fillApply(stopSetup.home, stopSetup.jobId, { browserFactory: stopHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(stopRes.outcome, 'stopped');
  assert.equal(stopHarness.log.some((e) => e.op === 'submit'), false);

  const stopTracePath = join(submissionDir(stopSetup.home, stopSetup.jobId), FILL_TRACE_FILE);
  assert.equal(existsSync(stopTracePath), true);
  assert.equal(statSync(stopTracePath).mode & 0o777, 0o600);
  const stopTrace = JSON.parse(readFileSync(stopTracePath, 'utf8'));
  assert.equal(stopTrace.outcome, 'stopped');
  assert.equal(stopTrace.kind, 'refused');
});

test('a failing fill trace never changes the fill result', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    trace() {
      throw new Error('trace boom');
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(existsSync(join(submissionDir(home, jobId), FILL_TRACE_FILE)), false);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('apply fill writes an error trace when the window cannot open', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeBrowserHarness(home, plan, form, {
    onOpen() {
      throw new Error('launch failed');
    },
  });

  assert.throws(
    () => fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof Error && err.message === 'launch failed',
  );
  const tracePath = join(submissionDir(home, jobId), FILL_TRACE_FILE);
  assert.equal(existsSync(tracePath), true);
  const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
  assert.equal(trace.outcome, 'error');
  assert.equal(trace.kind, 'Error');
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('an Ashby autocomplete suggestion that vanished before the click is refilled and picked', (t) => {
  const { home, jobId } = setupAshbyFill(t);
  let refused = false;
  const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
    refuseClick(selector, state) {
      if (!refused && selector === '[id=":r3:"]') {
        refused = true;
        state.menuOptions = [];
        return 0;
      }
      return null;
    },
  });

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === '_systemfield_location').onScreen, 'London, Greater London, England, United Kingdom');
  const refusedIdx = harness.log.findIndex((e) => e.op === 'click' && e.selector === '[id=":r3:"]');
  assert.ok(refusedIdx >= 0);
  assert.ok(harness.log.slice(refusedIdx + 1).some((e) => e.op === 'fill' && e.selector === '[data-field-path="_systemfield_location"] input[role="combobox"]'));
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
});

test('reviewShots clears stale files, stops on mismatch during capture, and stopShot keeps one review-1.png', (t) => {
  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const subDir = join(home, 'submissions/greenhouse_4012345');
    writeFileSync(join(subDir, 'review.png'), 'legacy', { mode: 0o600 });
    writeFileSync(join(subDir, 'review-5.png'), 'stale', { mode: 0o600 });
    const harness = createFakeBrowserHarness(home, plan, form);
    const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(result.outcome, 'review');
    assert.equal(existsSync(join(subDir, 'review.png')), false);
    assert.equal(existsSync(join(subDir, 'review-5.png')), false);
  }

  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form, {
      onReviewShots(state) {
        state.controls.find((c) => c.id === 'first_name').value = 'Changed';
      },
    });
    const stopped = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'mismatch');
    assert.deepEqual(stopped.screenshots, ['submissions/greenhouse_4012345/review-1.png']);
    assert.equal(existsSync(join(home, 'submissions/greenhouse_4012345/review-1.png')), true);
    assert.equal(existsSync(join(home, 'submissions/greenhouse_4012345/review-2.png')), false);
    assert.deepEqual(readOptionalDocument(home, 'pending').tokens, []);
  }

  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form);
    harness.state.iframes.push({ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true });
    const stopped = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'check');
    assert.deepEqual(stopped.screenshots, ['submissions/greenhouse_4012345/review-1.png']);
    assert.equal(existsSync(join(home, 'submissions/greenhouse_4012345/review-1.png')), true);
  }

  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness();
    fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(home, jobId);
    for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hMismatch = createFakeLinkedInHarness({
      onReviewShots({ setStep }) {
        setStep('questions');
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: hMismatch.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.deepEqual(res.screenshots, ['submissions/linkedin_4000000001/review-1.png']);
  }
});

test('sendApply refuses and persists recomputed cvDecision when profile tags change after fillApply', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  const harness = createFakeBrowserHarness(home, plan, form);
  const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(filled.outcome, 'review');

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['Rust'];
  });
  assert.throws(
    () => sendApply(home, jobId, { token: filled.sendToken, browserFactory: harness.factory, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /needs-variant-confirm|CV match changed/.test(err.message),
  );
  const updated = readDocument(home, 'jobs').jobs[jobId].cvDecision;
  assert.equal(updated.action, 'needs-variant-confirm');
  assert.equal(updated.overlapPercent, 0);
});

test('fillApply and sendApply fail closed before uploads, clicks, or pending creation on missing, mismatched, or stale account binding', (t) => {
  const gh = setupGreenhouse(t);
  prepareApply(gh.home, gh.jobId, { now: NOW, timeZone: TZ });
  switchApplicationsAccount(
    gh.home,
    { account: { email: 'other@example.com' }, from: ACCOUNT_EMAIL, to: 'other@example.com' },
    { confirmed: true, now: '2026-12-01T10:02:00.000Z' },
  );
  let ghFactoryCalls = 0;
  assert.throws(
    () => fillApply(gh.home, gh.jobId, { browserFactory: () => { ghFactoryCalls += 1; return {}; }, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /run apply prepare again/.test(err.message),
  );
  assert.equal(ghFactoryCalls, 0);

  const gh2 = setupGreenhouse(t);
  const gh2Plan = prepareApply(gh2.home, gh2.jobId, { now: NOW, timeZone: TZ });
  const gh2Harness = createFakeBrowserHarness(gh2.home, gh2Plan, gh2.form);
  const gh2Filled = fillApply(gh2.home, gh2.jobId, { browserFactory: gh2Harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  const logBeforeMismatch = gh2Harness.log.length;
  assert.throws(
    () => sendApply(gh2.home, gh2.jobId, { browserFactory: gh2Harness.factory, token: gh2Filled.sendToken, account: { account: { email: 'wrong@example.com' } }, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /jane@example\.com/.test(err.message),
  );
  assert.throws(
    () => sendApply(gh2.home, gh2.jobId, { browserFactory: gh2Harness.factory, token: gh2Filled.sendToken, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /account\.email/.test(err.message),
  );
  assert.equal(gh2Harness.log.length, logBeforeMismatch);
  assert.equal(readOptionalDocument(gh2.home, 'pending').pending.length, 0);

  const li = answeredLinkedIn(t);
  const liHarness = createFakeLinkedInHarness();
  const liFilled = fillApply(li.home, li.jobId, { linkedinBrowserFactory: liHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const liLogBefore = liHarness.log.length;
  assert.throws(
    () => sendApply(li.home, li.jobId, { linkedinBrowserFactory: liHarness.factory, browserFactory: () => { throw new Error('unused'); }, token: liFilled.sendToken, account: { account: { email: 'wrong@example.com' } }, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
    (err) => err instanceof UserError && /alex@example\.com/.test(err.message),
  );
  assert.equal(liHarness.log.length, liLogBefore);
  assert.equal(readOptionalDocument(li.home, 'pending').pending.length, 0);

  const unbound = setupGreenhouse(t);
  updateDocument(unbound.home, 'applications', (doc) => {
    delete doc.sync;
  });
  const unboundPlan = prepareApply(unbound.home, unbound.jobId, { now: NOW, timeZone: TZ });
  const unboundHarness = createFakeBrowserHarness(unbound.home, unboundPlan, unbound.form);
  const unboundFilled = fillApply(unbound.home, unbound.jobId, { browserFactory: unboundHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.throws(
    () => sendApply(unbound.home, unbound.jobId, { browserFactory: unboundHarness.factory, token: unboundFilled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
    (err) => err instanceof UserError && /not bound/.test(err.message),
  );
  assert.equal(unboundHarness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readOptionalDocument(unbound.home, 'pending').pending.length, 0);

  const cliSendEmpty = spawnSync(process.execPath, [cliPath, 'apply', 'send', gh2.jobId], {
    env: { ...process.env, CV_APPLY_HOME: gh2.home, TZ: 'UTC' },
    encoding: 'utf8',
  });
  assert.equal(cliSendEmpty.status, 2);
  assert.match(JSON.parse(cliSendEmpty.stderr).error, /account/);

  const cliRejectToken = spawnSync(process.execPath, [cliPath, 'apply', 'send', gh2.jobId, '--token', 'SecretArgToken999'], {
    env: { ...process.env, CV_APPLY_HOME: gh2.home, TZ: 'UTC' },
    input: JSON.stringify(LIVE_ACCOUNT),
    encoding: 'utf8',
  });
  assert.equal(cliRejectToken.status, 2);
  assert.match(JSON.parse(cliRejectToken.stderr).error, /--token/);
  assert.equal(cliRejectToken.stdout.includes('SecretArgToken999'), false);
  assert.equal(cliRejectToken.stderr.includes('SecretArgToken999'), false);
});

test('LinkedIn disabled Next and enabled stall on mandatory CV with no questions save partial progress, require approval, and never token until fresh complete plan', (t) => {
  for (const mode of ['disabled', 'enabled-stall']) {
    const { home, jobId } = setupLinkedIn(t);
    const plan1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan1.ready, true);
    assert.equal(plan1.form.known, false);
    assert.equal(plan1.form.progress, 'unread');

    const hookArgs = {
      order: ['contact', 'resume', 'review'],
      isDisabled: ({ step, entry, uploaded }) => mode === 'disabled' && step === 'resume' && !uploaded && entry.tag === 'button' && entry.innerText === 'Next',
      canAdvance: ({ step, uploaded }) => !(step === 'resume' && !uploaded),
    };

    const hRead = createFakeLinkedInHarness(hookArgs);
    const res1 = fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res1.outcome, 'stopped');
    assert.equal(res1.kind, 'read');
    assert.equal(res1.needs, 'needs-cv');
    assert.equal(res1.progress, 'partial');
    assert.deepEqual(res1.questions, []);
    assert.match(res1.reason, /CV|resume/i);
    assert.match(res1.next, /--approve-plan/);
    assert.equal(hRead.log.some((e) => ['upload', 'fill', 'check', 'select', 'uncheck', 'submit'].includes(e.op)), false);
    if (mode === 'disabled') {
      assert.equal(hRead.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'resume'), false);
    }
    assert.equal(hRead.log.some((e) => e.op === 'discardAndClose'), true);
    assert.equal(readApplyLock(home, NOW), null);

    const partialForm = loadForm(home, jobId);
    assert.equal(partialForm.fields.length, 0);
    assert.equal(partialForm.progress.state, 'partial');
    assert.equal(partialForm.progress.complete, false);
    assert.equal(partialForm.progress.needs, 'needs-cv');
    assert.deepEqual(partialForm.progress.step, { current: 2, total: 4 });

    const resolved = resolveForm(home, jobId);
    assert.equal(resolved.progress.state, 'partial');
    assert.equal(resolved.progress.needs, 'needs-cv');

    const partialPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(partialPlan.ready, true);
    assert.equal(partialPlan.form.known, false);
    assert.equal(partialPlan.form.progress, 'partial');

    let browserCalled = false;
    const guardFactory = () => {
      browserCalled = true;
      throw new Error('browser should not be called');
    };
    assert.throws(
      () => fillApply(home, jobId, { linkedinBrowserFactory: guardFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
      UserError,
    );
    assert.throws(
      () => fillApply(home, jobId, { linkedinBrowserFactory: guardFactory, approvePlan: 'f'.repeat(64), now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
      UserError,
    );
    assert.equal(readApplyLock(home, NOW), null);
    assert.equal(browserCalled, false);

    const later = '2026-12-01T10:05:00.000Z';
    saveForm(home, jobId, {
      ...partialForm,
      progress: { ...partialForm.progress, updatedAt: later },
    });
    assert.throws(
      () => fillApply(home, jobId, { linkedinBrowserFactory: guardFactory, approvePlan: partialPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
      UserError,
    );
    assert.equal(readApplyLock(home, NOW), null);
    assert.equal(browserCalled, false);

    const freshPartial = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hCont = createFakeLinkedInHarness(hookArgs);
    const resCont = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, approvePlan: freshPartial.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resCont.outcome, 'stopped');
    assert.equal(resCont.kind, 'read');
    assert.equal(resCont.progress, 'complete');
    assert.equal(resCont.sendToken, undefined);
    assert.equal(hCont.log.filter((e) => e.op === 'upload').length, 1);
    assert.equal(hCont.log.some((e) => e.op === 'uncheck'), false);
    assert.equal(hCont.log.some((e) => e.op === 'submit'), false);
    assert.equal(hCont.log.some((e) => e.op === 'discardAndClose'), true);
    assert.equal(readApplyLock(home, NOW), null);

    assert.throws(
      () => fillApply(home, jobId, { linkedinBrowserFactory: guardFactory, approvePlan: freshPartial.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
      UserError,
    );

    const completePlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(completePlan.ready, true);
    assert.equal(completePlan.form.known, true);
    assert.equal(completePlan.form.progress, 'complete');

    assert.throws(
      () => fillApply(home, jobId, { linkedinBrowserFactory: guardFactory, approvePlan: completePlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
      UserError,
    );
    assert.equal(browserCalled, false);

    const hFull = createFakeLinkedInHarness(hookArgs);
    const resFull = fillApply(home, jobId, { linkedinBrowserFactory: hFull.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resFull.outcome, 'review');
    assert.equal(resFull.redacted, true);
    assert.equal('sendToken' in resFull, false);
    assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
    assert.equal(hFull.log.filter((e) => e.op === 'upload').length, 1);
    assert.equal(hFull.log.some((e) => e.op === 'uncheck'), true);
    assert.equal(hFull.log.some((e) => e.op === 'submit'), false);
  }
});

test('LinkedIn conditional follow-up on continuation and reread downgrades complete forms, prevents dead ends, and keeps auto holds', (t) => {
  const { home, jobId } = setupLinkedIn(t);
  const conditionalQuestionHtml = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999777666"><p>Which degree field?*</p><input required="" id="_r_cond_" aria-label="Which degree field?" type="text" value=""></div>';
  const baseQuestionsHtml = linkedinStates.questions;

  const discoveryHooks = {
    isDisabled: ({ step, entry, inputValues }) => {
      if (step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review') {
        return !inputValues.get('_r_5c_') || !inputValues.get('_r_5d_');
      }
      return false;
    },
    canAdvance: ({ step, inputValues }) => !(step === 'questions' && (!inputValues.get('_r_5c_') || !inputValues.get('_r_5d_'))),
  };

  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hDisc = createFakeLinkedInHarness(discoveryHooks);
  const resDisc = fillApply(home, jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resDisc.outcome, 'stopped');
  assert.equal(resDisc.kind, 'unplanned');
  assert.equal(resDisc.needs, 'needs-answer');
  assert.equal(resDisc.progress, 'partial');
  assert.equal(resDisc.questions.length, 3);
  assert.equal(hDisc.log.some((e) => ['upload', 'fill', 'check', 'select'].includes(e.op)), false);
  assert.equal(hDisc.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'questions'), false);

  const saved1 = loadForm(home, jobId);
  assert.equal(saved1.progress.state, 'partial');
  for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
    answerQuestion(home, { jobId, questionId: saved1.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
  }

  turnOnUnattended(home);
  const blockedAuto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(blockedAuto.ready, false);
  assert.deepEqual(blockedAuto.gates.filter((g) => !g.ok).map((g) => g.gate), ['unattended']);
  assert.throws(
    () => fillApply(home, jobId, { linkedinBrowserFactory: () => { throw new Error('unused'); }, approvePlan: blockedAuto.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
    UserError,
  );

  const contPlan1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(contPlan1.ready, true);
  assert.equal(contPlan1.form.progress, 'partial');
  const contHooks = {
    ...discoveryHooks,
    transformHtml: ({ step, html, inputValues }) => {
      if (step === 'questions' && inputValues.get('_r_5c_') === '6') {
        return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${conditionalQuestionHtml}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
      }
      return html;
    },
  };
  const hCont1 = createFakeLinkedInHarness(contHooks);
  const resCont1 = fillApply(home, jobId, { linkedinBrowserFactory: hCont1.factory, approvePlan: contPlan1.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resCont1.outcome, 'stopped');
  assert.equal(resCont1.kind, 'unplanned');
  assert.equal(resCont1.needs, 'needs-answer');
  assert.equal(resCont1.questions.length, 1);
  assert.equal(resCont1.questions[0].label, 'Which degree field?');
  assert.equal(hCont1.log.some((e) => e.op === 'fill' && e.text === 'Computer Science'), false);
  assert.equal(resCont1.sendToken, undefined);

  const saved2 = loadForm(home, jobId);
  assert.equal(saved2.progress.state, 'partial');
  assert.equal(saved2.fields.length, 4);
  answerQuestion(home, { jobId, questionId: saved2.fields.find((f) => f.fieldKey === 'li-999777666').questionId, value: 'Computer Science', scope: 'never' }, { now: NOW });

  const contPlan2 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hCont2 = createFakeLinkedInHarness(contHooks);
  const resCont2 = fillApply(home, jobId, { linkedinBrowserFactory: hCont2.factory, approvePlan: contPlan2.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resCont2.outcome, 'stopped');
  assert.equal(resCont2.kind, 'read');
  assert.equal(resCont2.progress, 'complete');
  assert.equal(resCont2.sendToken, undefined);
  assert.equal(loadForm(home, jobId).progress.state, 'complete');
  assert.equal(loadForm(home, jobId).fields.length, 4);
  assert.equal(loadForm(home, jobId).fields.some((f) => f.fieldKey === 'li-999777666'), true);

  const reviewReadyPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(reviewReadyPlan.ready, true);
  assert.equal(reviewReadyPlan.form.known, true);
  const hDynamicFull = createFakeLinkedInHarness(contHooks);
  const resDynamicFull = fillApply(home, jobId, { linkedinBrowserFactory: hDynamicFull.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resDynamicFull.outcome, 'review');
  assert.equal(resDynamicFull.redacted, true);
  assert.equal('sendToken' in resDynamicFull, false);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((f) => f.fieldKey === 'li-999777666')?.onScreen, 'Computer Science');
  abortApply(home, jobId, { now: NOW });

  const autoPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlan.ready, true);
  assert.equal(autoPlan.form.known, true);

  const secondConditional = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666555"><p>Graduation year?*</p><input required="" id="_r_grad_" aria-label="Graduation year?" type="text" value=""></div>';
  const hAutoDowngrade = createFakeLinkedInHarness({
    transformHtml: ({ step, html, inputValues }) => {
      if (step === 'questions' && inputValues.get('_r_5c_') === '6') {
        return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${conditionalQuestionHtml}${secondConditional}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
      }
      return html;
    },
  });
  const resAutoStop = fillApply(home, jobId, { linkedinBrowserFactory: hAutoDowngrade.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resAutoStop.outcome, 'stopped');
  assert.equal(resAutoStop.kind, 'unplanned');
  assert.equal(resAutoStop.held, true);
  assert.ok(listPending(home).held.some((h) => h.jobId === jobId));
  assert.equal(loadForm(home, jobId).progress.state, 'partial');
  assert.equal(prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ }).ready, false);

  releaseHold(home, jobId);
  const saved3 = loadForm(home, jobId);
  answerQuestion(home, { jobId, questionId: saved3.fields.find((f) => f.fieldKey === 'li-32963561428').questionId, value: 'No', scope: 'never' }, { now: NOW });
  assert.equal(prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ }).ready, false);
  const contNoBranch1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(contNoBranch1.ready, true, JSON.stringify(contNoBranch1.gates));
  const hNoBranch = createFakeLinkedInHarness({ states: { questions: baseQuestionsHtml } });
  const resNoBranch = fillApply(home, jobId, { linkedinBrowserFactory: hNoBranch.factory, approvePlan: contNoBranch1.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resNoBranch.outcome, 'stopped');
  assert.equal(resNoBranch.kind, 'read');
  assert.equal(resNoBranch.progress, 'complete');
  assert.equal(hNoBranch.log.some((e) => e.op === 'fill' && e.text === '6'), true);
  assert.equal(hNoBranch.log.some((e) => e.op === 'fill' && e.text === '1'), true);
  const finalSaved = loadForm(home, jobId);
  assert.equal(finalSaved.progress.state, 'complete');
  assert.equal(finalSaved.fields.length, 3);
  assert.equal(finalSaved.fields.some((f) => f.fieldKey === 'li-999777666' || f.fieldKey === 'li-999666555'), false);

  const finalAuto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(finalAuto.ready, true);
  const hFinal = createFakeLinkedInHarness({ states: { questions: baseQuestionsHtml } });
  const resFinal = fillApply(home, jobId, { linkedinBrowserFactory: hFinal.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resFinal.outcome, 'review');
  assert.equal(resFinal.redacted, true);
  assert.equal('sendToken' in resFinal, false);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
  assert.equal(hFinal.log.some((e) => e.op === 'submit'), false);
});

test('LinkedIn post-upload reveal, same-key label change protection, and still-visible dependent question re-blocking', (t) => {
  {
    const { home, jobId } = setupLinkedIn(t);
    const postUploadHtml = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999555444"><p>Portfolio URL*</p><input required="" id="_r_port_" aria-label="Portfolio URL" type="text" value=""></div>';
    const postUploadHooks = {
      order: ['contact', 'resume', 'review'],
      transformHtml: ({ step, html, uploaded }) => {
        if (step === 'resume' && uploaded) {
          return html.replace('</div></div></div></div><div><div><hr role="presentation"><footer>', `${postUploadHtml}</div></div></div></div><div><div><hr role="presentation"><footer>`);
        }
        return html;
      },
    };
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hDisc = createFakeLinkedInHarness(postUploadHooks);
    const resDisc = fillApply(home, jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resDisc.outcome, 'stopped');
    assert.equal(resDisc.kind, 'read');
    assert.equal(resDisc.progress, 'complete');
    assert.equal(loadForm(home, jobId).fields.length, 0);

    const completePlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hFirstFill = createFakeLinkedInHarness(postUploadHooks);
    const resFirstFill = fillApply(home, jobId, { linkedinBrowserFactory: hFirstFill.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resFirstFill.outcome, 'stopped');
    assert.equal(resFirstFill.kind, 'unplanned');
    assert.equal(resFirstFill.questions[0].label, 'Portfolio URL');
    assert.equal(loadForm(home, jobId).progress.state, 'partial');

    const saved = loadForm(home, jobId);
    answerQuestion(home, { jobId, questionId: saved.fields.find((f) => f.fieldKey === 'li-999555444').questionId, value: 'https://alex.example.com', scope: 'never' }, { now: NOW });
    const contPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hCont = createFakeLinkedInHarness(postUploadHooks);
    const resCont = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, approvePlan: contPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resCont.outcome, 'stopped');
    assert.equal(resCont.kind, 'read');
    assert.equal(resCont.progress, 'complete');
    assert.equal(loadForm(home, jobId).fields.some((f) => f.fieldKey === 'li-999555444'), true);

    const freshPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    for (const refreshCase of [
      {
        name: 'lost selection tick on reread',
        mutate: ({ checkedState, html }) => {
          checkedState.set('_r_uploaded_', false);
          checkedState.set('_r_1a_', true);
          return html;
        },
        reason: /did not show the uploaded CV as the chosen resume/i,
        pageText: null,
      },
      {
        name: 'lost resume section on reread',
        mutate: ({ html }) => html.replace(/<fieldset\b[^>]*>[\s\S]*?<\/fieldset>/, ''),
        reason: /did not show the uploaded CV as the chosen resume/i,
        pageText: null,
      },
      {
        name: 'genuine upload error on reread',
        mutate: ({ html }) => html.replace('<footer>', '<div role="alert">Uploaded file rejected after scan.</div><footer>'),
        reason: /did not accept/i,
        pageText: 'Uploaded file rejected after scan.',
      },
    ]) {
      const hRefresh = createFakeLinkedInHarness({
        ...postUploadHooks,
        transformHtml: (ctx) => {
          const base = postUploadHooks.transformHtml(ctx);
          if (ctx.step === 'resume' && ctx.uploaded && ctx.inputValues.get('_r_port_') === 'https://alex.example.com') {
            return refreshCase.mutate({ ...ctx, html: base });
          }
          return base;
        },
      });
      const resRefresh = fillApply(home, jobId, { linkedinBrowserFactory: hRefresh.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(resRefresh.outcome, 'stopped', refreshCase.name);
      assert.equal(resRefresh.kind, 'upload', refreshCase.name);
      assert.match(resRefresh.reason, refreshCase.reason, refreshCase.name);
      if (refreshCase.pageText) assert.ok(String(resRefresh.pageText ?? '').includes(refreshCase.pageText), refreshCase.name);
      assert.equal(hRefresh.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'resume'), false, refreshCase.name);
      assert.equal(hRefresh.log.some((e) => e.op === 'submit'), false, refreshCase.name);
      assert.equal(readSendApproval(home, jobId), null, refreshCase.name);
    }

    const hFull = createFakeLinkedInHarness(postUploadHooks);
    const resFull = fillApply(home, jobId, { linkedinBrowserFactory: hFull.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resFull.outcome, 'review');
    assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((f) => f.fieldKey === 'li-999555444')?.onScreen, 'https://alex.example.com');
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const hChangedLabel = createFakeLinkedInHarness({
      transformHtml: ({ step, html }) => {
        if (step === 'questions') {
          return html.replaceAll('How many years of work experience do you have with React.js?', 'How many years of work experience do you have with Rust?');
        }
        return html;
      },
    });
    const resChanged = fillApply(home, jobId, { linkedinBrowserFactory: hChangedLabel.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resChanged.outcome, 'stopped');
    assert.equal(resChanged.kind, 'unplanned');
    assert.equal(hChangedLabel.log.some((e) => e.op === 'fill' && e.text === '6'), false);
    const saved = loadForm(home, jobId);
    assert.equal(saved.progress.state, 'partial');
    assert.equal(saved.fields.some((f) => f.label.includes('Rust')), true);
    assert.equal(prepareApply(home, jobId, { now: NOW, timeZone: TZ }).ready, false);
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const alwaysExtra = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666555"><p>Graduation year?*</p><input required="" id="_r_grad_" aria-label="Graduation year?" type="text" value=""></div>';
    const hDowngrade = createFakeLinkedInHarness({ extraQuestionHtml: alwaysExtra });
    const resStop = fillApply(home, jobId, { linkedinBrowserFactory: hDowngrade.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resStop.outcome, 'stopped');
    assert.equal(resStop.kind, 'unplanned');

    const saved = loadForm(home, jobId);
    answerQuestion(home, { jobId, questionId: saved.fields.find((f) => f.fieldKey === 'li-32963561428').questionId, value: 'No', scope: 'never' }, { now: NOW });
    const contPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(contPlan.ready, true);
    const hStillVisible = createFakeLinkedInHarness({ extraQuestionHtml: alwaysExtra });
    const resStillVisible = fillApply(home, jobId, { linkedinBrowserFactory: hStillVisible.factory, approvePlan: contPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resStillVisible.outcome, 'stopped');
    assert.equal(resStillVisible.kind, 'unplanned');
    assert.equal(resStillVisible.questions.some((q) => q.label === 'Graduation year?'), true);
    assert.equal(prepareApply(home, jobId, { now: NOW, timeZone: TZ }).ready, false);
  }
});

function injectLinkedInAlerts(html, alertHtml) {
  return alertHtml ? html.replace('<div><hr role="presentation"><footer>', `${alertHtml}<div><hr role="presentation"><footer>`) : html;
}

test('LinkedIn upload confirmation waits past delayed success alert and ignores lingering review alert', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  let postUploadPolls = 0;
  let sawReviewAlert = false;
  const harness = createFakeLinkedInHarness({
    transformHtml: ({ step, html, uploaded, checkedState }) => {
      if (!uploaded) return html;
      if (step === 'resume') {
        postUploadPolls += 1;
        if (postUploadPolls === 1) {
          checkedState.set('_r_1a_', false);
          checkedState.set('_r_1e_', false);
          checkedState.set('_r_uploaded_', false);
        }
        return injectLinkedInAlerts(html, '<div role="alert">Resume uploaded successfully</div>');
      }
      if (step === 'review') {
        sawReviewAlert = true;
        return injectLinkedInAlerts(html, '<div role="alert">Resume uploaded successfully</div>');
      }
      return html;
    },
  });
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res.outcome, 'review');
  assert.equal(sawReviewAlert, true);
  const uploadIdx = harness.log.findIndex((e) => e.op === 'upload');
  const advanceIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'advance' && e.step === 'resume');
  assert.ok(uploadIdx >= 0 && advanceIdx > uploadIdx);
  const between = harness.log.slice(uploadIdx + 1, advanceIdx);
  assert.ok(between.filter((e) => e.op === 'read' && e.step === 'resume').length >= 2);
  assert.ok(between.some((e) => e.op === 'wait'));
  assert.equal(harness.log.filter((e) => e.op === 'upload').length, 1);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.ok(readSendApproval(home, jobId)?.token);
});

test('LinkedIn upload confirmation rejects genuine and mixed upload errors on first poll even with simultaneous tick', (t) => {
  for (const tc of [
    {
      name: 'standalone real upload error before tick',
      alertHtml: '<div role="alert">Unable to upload resume. Please try again.</div>',
      untick: true,
      expectedPageText: 'Unable to upload resume. Please try again.',
    },
    {
      name: 'mixed success alert and real error with simultaneous tick',
      alertHtml: '<div role="alert">Resume uploaded successfully</div><div role="alert">File could not be parsed.</div>',
      untick: false,
      expectedPageText: 'File could not be parsed.',
    },
  ]) {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      transformHtml: ({ step, html, uploaded, checkedState }) => {
        if (step !== 'resume' || !uploaded) return html;
        if (tc.untick) {
          checkedState.set('_r_1a_', false);
          checkedState.set('_r_uploaded_', false);
        }
        return injectLinkedInAlerts(html, tc.alertHtml);
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', tc.name);
    assert.equal(res.kind, 'upload', tc.name);
    assert.match(res.reason, /did not accept/i, tc.name);
    assert.ok(String(res.pageText ?? '').includes(tc.expectedPageText), tc.name);
    assert.equal(String(res.pageText ?? '').includes('Resume uploaded successfully'), false, tc.name);
    const uploadIdx = harness.log.findIndex((e) => e.op === 'upload');
    assert.equal(harness.log.slice(uploadIdx + 1).some((e) => e.op === 'wait'), false, tc.name);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'resume'), false, tc.name);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false, tc.name);
    assert.equal(readSendApproval(home, jobId), null, tc.name);
  }
});

test('LinkedIn upload confirmation blocks ambiguous same-name selections and preserves slot and new-id positive paths', (t) => {
  const emptySlotHtml = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
  const uploadedSlotRe = /<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef">[\s\S]*?<label for="_r_uploaded_"><\/label><\/div><\/div><\/div><\/div><\/div>/;

  const assertTimeoutStop = (harness, home, jobId, name) => {
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', name);
    assert.equal(res.kind, 'upload', name);
    assert.match(res.reason, /did not show the uploaded CV as the chosen resume/i, name);
    const uploadIdx = harness.log.findIndex((e) => e.op === 'upload');
    assert.ok(harness.log.slice(uploadIdx + 1).some((e) => e.op === 'wait'), name);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'resume'), false, name);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false, name);
    assert.equal(readSendApproval(home, jobId), null, name);
  };

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      transformHtml: ({ step, html, uploaded, checkedState }) => {
        if (step !== 'resume' || !uploaded) return html;
        checkedState.set('_r_1a_', false);
        checkedState.set('_r_uploaded_', false);
        return injectLinkedInAlerts(html, '<div role="alert">Resume uploaded successfully</div>');
      },
    });
    assertTimeoutStop(harness, home, jobId, 'timeout with no selection');
  }

  const runSameNameTimeoutCase = ({ name, mutateUploaded, verify }) => {
    const { home, jobId } = answeredLinkedIn(t);
    let preResume = null;
    let postResume = null;
    let plannedName = null;
    const harness = createFakeLinkedInHarness({
      transformHtml: (ctx) => {
        if (ctx.step !== 'resume') return ctx.html;
        const out = ctx.html.replaceAll('Alex_Example_Resume.pdf', ctx.pdfName);
        return ctx.uploaded ? mutateUploaded({ ...ctx, html: out }) : out;
      },
      onModel: ({ step, uploaded, pdfName, model }) => {
        if (step !== 'resume') return;
        plannedName = pdfName;
        if (!uploaded) preResume = model.dialog.resume;
        else if (!postResume) postResume = model.dialog.resume;
      },
    });
    assertTimeoutStop(harness, home, jobId, name);
    verify({ preResume, postResume, plannedName });
  };

  runSameNameTimeoutCase({
    name: 'same-name older row ticked and new slot row unticked',
    mutateUploaded: ({ html, checkedState }) => {
      checkedState.set('_r_uploaded_', false);
      checkedState.set('_r_1a_', true);
      return injectLinkedInAlerts(html, '<div role="alert">Resume uploaded successfully</div>');
    },
    verify: ({ preResume, postResume, plannedName }) => {
      assert.ok(plannedName && !plannedName.includes('backend.pdf'));
      assert.equal(preResume.rows.filter((r) => r.name === plannedName && r.checked).length, 1);
      assert.equal(postResume.rows.filter((r) => r.name === plannedName).length, 2);
      assert.equal(postResume.rows.find((r) => r.id === '_r_1a_')?.checked, true);
      assert.equal(postResume.rows.find((r) => r.inUploadSlot)?.checked, false);
    },
  });

  runSameNameTimeoutCase({
    name: 'same-name saved row changes DOM id before upload slot populates',
    mutateUploaded: ({ html, checkedState }) => {
      checkedState.set('_r_1a_rerender_', true);
      checkedState.set('_r_uploaded_', false);
      return html.replace(uploadedSlotRe, emptySlotHtml).replaceAll('_r_1a_', '_r_1a_rerender_');
    },
    verify: ({ preResume, postResume, plannedName }) => {
      assert.equal(preResume.rows.some((r) => r.id === '_r_1a_' && r.name === plannedName && r.checked), true);
      assert.equal(postResume.uploadSlotEmpty, true);
      assert.equal(postResume.rows.some((r) => r.id === '_r_1a_rerender_' && r.name === plannedName && r.checked && !r.inUploadSlot), true);
    },
  });

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      transformHtml: ({ step, html, pdfName }) => (step === 'resume' ? html.replaceAll('Alex_Example_Resume.pdf', pdfName) : html),
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      transformHtml: ({ step, html, uploaded, pdfName, checkedState }) => {
        if (step !== 'resume' || !uploaded) return html;
        checkedState.set('_r_1a_', false);
        checkedState.set('_r_new_fallback_', true);
        return html
          .replace(uploadedSlotRe, emptySlotHtml)
          .replace('</fieldset>', `<div><input id="_r_new_fallback_" aria-label="${pdfName}" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_new_fallback_"></label></div></fieldset>`);
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');
  }
});

test('LinkedIn upload confirmation stops when a planned question reread reveals a late resume section', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const resumeSectionMatch = /<fieldset aria-describedby="error-message-_r_16_"[\s\S]*?<\/fieldset>/.exec(linkedinStates.resume);
  assert.ok(resumeSectionMatch);
  const harness = createFakeLinkedInHarness({
    order: ['contact', 'questions', 'review'],
    transformHtml: ({ step, html, inputValues }) => {
      if (step === 'questions' && inputValues.get('_r_5c_') === '6') {
        return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${resumeSectionMatch[0]}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
      }
      return html;
    },
  });
  const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(res.outcome, 'stopped');
  assert.equal(res.kind, 'upload');
  assert.match(res.reason, /did not show the uploaded CV as the chosen resume/i);
  assert.equal(harness.log.some((e) => e.op === 'upload'), false);
  assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance' && e.step === 'questions'), false);
  assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  assert.equal(readSendApproval(home, jobId), null);
});

test('LinkedIn saves durable partial progress on empty-step interruption, preserves saved questions, avoids false missing input, and enforces CLI --approve-plan', (t) => {
  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const hInterrupt = createFakeLinkedInHarness({
      otherDialogs: ({ step }) => (step === 'resume' ? ['<dialog open><h2>Notice</h2><p>Unexpected popup</p></dialog>'] : []),
    });
    const resInterrupt = fillApply(home, jobId, { linkedinBrowserFactory: hInterrupt.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resInterrupt.outcome, 'stopped');
    assert.equal(resInterrupt.kind, 'notice');
    assert.doesNotMatch(resInterrupt.reason, /unanswered|missing input|needs-cv/i);
    const savedEmpty = loadForm(home, jobId);
    assert.equal(savedEmpty.progress.state, 'partial');
    assert.equal(savedEmpty.fields.length, 0);
  }

  {
    const { home, jobId } = setupLinkedIn(t);
    const existingFields = [
      {
        fieldKey: 'li-32963561420',
        label: 'How many years of work experience do you have with React.js?',
        description: '',
        required: true,
        kind: 'text',
        multiline: false,
        options: [],
        block: null,
        questionId: 'q-react-years',
        revealed: true,
      },
    ];
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: existingFields,
      standard: [],
      onScreenOnly: [],
      progress: { state: 'partial', complete: false, needs: 'continue', step: { current: 3, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
    });
    answerQuestion(home, { jobId, questionId: 'q-react-years', value: '6', scope: 'never' }, { now: NOW });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true, JSON.stringify(plan.gates));
    const hDrop = createFakeLinkedInHarness({ closedAtStep: 'resume' });
    const resDrop = fillApply(home, jobId, { linkedinBrowserFactory: hDrop.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resDrop.outcome, 'stopped');
    assert.equal(resDrop.kind, 'error');
    assert.equal(loadForm(home, jobId).fields.length, 1);
    assert.equal(loadForm(home, jobId).progress.state, 'partial');

    const prepWithFlag = runCli(home, ['apply', 'prepare', jobId, '--approve-plan', plan.planSha256]);
    assert.equal(prepWithFlag.status, 2);
    const fillMissingFlag = runCli(home, ['apply', 'fill', jobId]);
    assert.equal(fillMissingFlag.status, 2);
  }

  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const emptySelectHtml = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999111222"><p>Empty dropdown*</p><select id="_r_unsavable_" aria-label="Empty dropdown" required=""><option value=""></option></select></div>';
    const hUnsavable = createFakeLinkedInHarness({ extraQuestionHtml: emptySelectHtml });
    const resUnsavable = fillApply(home, jobId, { linkedinBrowserFactory: hUnsavable.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resUnsavable.outcome, 'stopped');
    assert.equal(resUnsavable.kind, 'error');
    const saved = loadForm(home, jobId);
    assert.equal(saved.progress.state, 'partial');
    assert.equal(saved.progress.complete, false);
    assert.equal(saved.progress.unsavable, true);
  }
});

test('fill-time number-input guards across Ashby, Greenhouse/Lever, late guard rejection, screenHash, and stale plans', (t) => {
  // 1. Ashby: saved as text with range/notice facing live inputType: 'number' never fills, upgrades saved form to number, stops unplanned
  for (const [fieldKey, label, badVal] of [
    ['q_sal', 'Expected salary in USD per month', '2000-2500'],
    ['q_notice', 'Notice period', '2 weeks'],
  ]) {
    const { home, jobId, uuid } = setupAshby(t);
    const formUrl = `https://jobs.ashbyhq.com/ashby/${uuid}`;
    const readFrom = `https://jobs.ashbyhq.com/ashby/${uuid}/application`;
    const textEntries = [
      ...ashbyFillEntries(),
      { hasTitle: true, title: label, titleRequired: true, controlRequired: true, description: '', widget: 'text', inputType: 'text', options: [], visible: true, survey: false, section: '', path: fieldKey },
    ];
    const form = parseAshbyForm(validateSnapshot(ashbySnapshot({ fieldEntries: textEntries })));
    saveForm(home, jobId, { source: 'ashby', formUrl, readFrom, fetchedAt: NOW, ...form });
    for (const [k, v] of [['q_linkedin', 'https://www.linkedin.com/in/janedoe'], ['q_sponsor', 'No'], ['q_age', '30-39'], ['q_langs', ['English']], [fieldKey, badVal]]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === k).questionId, value: v, scope: 'never' }, { now: NOW });
    }
    updateDocument(home, 'config', (cfg) => {
      setApplicant(cfg, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', phone: '+1 555 0100', location: 'London, Greater London, England, United Kingdom', currentCompany: 'Current Co', links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }], cvId: 'cv-backend-1' }, { confirmed: true, now: NOW });
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const liveEntries = textEntries.map((e) => (e.path === fieldKey ? { ...e, inputType: 'number' } : e));
    const harness = createAshbyFillHarness(home, liveEntries);
    const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.match(res.reason, /accepts only one number/);
    assert.equal(res.questions[0]?.kind, 'number');
    assert.equal(harness.log.some((e) => e.op === 'fill' && e.selector === `[id="${fieldKey}"]`), false);
    const updatedField = loadForm(home, jobId).fields.find((f) => f.fieldKey === fieldKey);
    assert.equal(updatedField?.kind, 'number');
    assert.equal(updatedField?.multiline, false);
  }

  // Ashby: saved as text with valid plain numeric '2500' facing inputType: 'number' fills '2500' and reaches review
  {
    const { home, jobId, uuid } = setupAshby(t);
    const formUrl = `https://jobs.ashbyhq.com/ashby/${uuid}`;
    const readFrom = `https://jobs.ashbyhq.com/ashby/${uuid}/application`;
    const textEntries = [
      ...ashbyFillEntries(),
      { hasTitle: true, title: 'Expected salary in USD per month', titleRequired: true, controlRequired: true, description: '', widget: 'text', inputType: 'text', options: [], visible: true, survey: false, section: '', path: 'q_sal' },
    ];
    const form = parseAshbyForm(validateSnapshot(ashbySnapshot({ fieldEntries: textEntries })));
    saveForm(home, jobId, { source: 'ashby', formUrl, readFrom, fetchedAt: NOW, ...form });
    for (const [k, v] of [['q_linkedin', 'https://www.linkedin.com/in/janedoe'], ['q_sponsor', 'No'], ['q_age', '30-39'], ['q_langs', ['English']], ['q_sal', '2500']]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === k).questionId, value: v, scope: 'never' }, { now: NOW });
    }
    updateDocument(home, 'config', (cfg) => {
      setApplicant(cfg, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', phone: '+1 555 0100', location: 'London, Greater London, England, United Kingdom', currentCompany: 'Current Co', links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }], cvId: 'cv-backend-1' }, { confirmed: true, now: NOW });
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const liveEntries = textEntries.map((e) => (e.path === 'q_sal' ? { ...e, inputType: 'number' } : e));
    const harness = createAshbyFillHarness(home, liveEntries);
    const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'review');
    assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'q_sal')?.onScreen, '2500');
  }

  // 2. Greenhouse/Lever: assisted stops unplanned + upgrades to number; unattended closes window and holds in pending.json
  for (const auto of [false, true]) {
    const { home, jobId } = setupGreenhouse(t);
    const form = loadForm(home, jobId);
    const salField = { fieldKey: 'question_sal', questionId: 'q-sal-num', label: 'Expected salary in USD per month', description: '', required: true, kind: 'text', multiline: false, options: [], block: null };
    const nextForm = { ...form, fields: [...form.fields, salField] };
    saveForm(home, jobId, nextForm);
    answerQuestion(home, { jobId, questionId: salField.questionId, value: '2000-2500', scope: 'never' }, { now: NOW });
    if (auto) turnOnUnattended(home);
    const plan = prepareApply(home, jobId, { unattended: auto, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true, JSON.stringify(plan.gates));

    const harness = createFakeBrowserHarness(home, plan, nextForm);
    const salCtrl = harness.state.controls.find((c) => c.name === 'question_sal');
    salCtrl.type = 'number';

    const res = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.equal(res.window, 'closed');
    assert.equal(res.held, auto);
    assert.equal(harness.log.some((e) => e.op === 'fill' && e.selector.includes('question_sal')), false);
    assert.equal(loadForm(home, jobId).fields.find((f) => f.fieldKey === 'question_sal')?.kind, 'number');
    if (auto) {
      assert.equal(listPending(home).held.some((h) => h.jobId === jobId && h.kind === 'unplanned'), true);
    }
  }

  // 3. Late guard-level numberInput: true rejection on Greenhouse upgrades saved form and holds in auto
  for (const auto of [false, true]) {
    const { home, jobId } = setupGreenhouse(t);
    const form = loadForm(home, jobId);
    const notField = { fieldKey: 'question_not', questionId: 'q-not-num', label: 'Notice period', description: '', required: true, kind: 'text', multiline: false, options: [], block: null };
    const nextForm = { ...form, fields: [...form.fields, notField] };
    saveForm(home, jobId, nextForm);
    answerQuestion(home, { jobId, questionId: notField.questionId, value: '2 weeks', scope: 'never' }, { now: NOW });
    if (auto) turnOnUnattended(home);
    const plan = prepareApply(home, jobId, { unattended: auto, now: NOW, timeZone: TZ });

    const harness = createFakeBrowserHarness(home, plan, nextForm);
    const wrappedFactory = (opts) => {
      const inner = harness.factory(opts);
      return {
        ...inner,
        fill(selector, text) {
          if (selector.includes('question_not')) {
            throw new FormStop('refused', NUMBER_FILL_REFUSAL, { targetCount: 1, numberInput: true });
          }
          return inner.fill(selector, text);
        },
      };
    };
    const res = fillApply(home, jobId, { browserFactory: wrappedFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.equal(res.held, auto);
    assert.equal(loadForm(home, jobId).fields.find((f) => f.fieldKey === 'question_not')?.kind, 'number');
  }

  // 4. Type-only change (text -> number keeping '2000') during reviewShots and between review and sendApply
  {
    const { home, jobId } = setupGreenhouse(t);
    const form = loadForm(home, jobId);
    const salField = { fieldKey: 'question_sal', questionId: 'q-sal-type-flip', label: 'Expected salary in USD per month', description: '', required: true, kind: 'text', multiline: false, options: [], block: null };
    const nextForm = { ...form, fields: [...form.fields, salField] };
    saveForm(home, jobId, nextForm);
    answerQuestion(home, { jobId, questionId: salField.questionId, value: '2000', scope: 'never' }, { now: NOW });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const harnessShotFlip = createFakeBrowserHarness(home, plan, nextForm, {
      onReviewShots(state) {
        state.controls.find((c) => c.name === 'question_sal').type = 'number';
      },
    });
    const resShotFlip = fillApply(home, jobId, { browserFactory: harnessShotFlip.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(resShotFlip.outcome, 'stopped');
    assert.equal(resShotFlip.kind, 'mismatch');

    const harnessSendFlip = createFakeBrowserHarness(home, plan, nextForm);
    const reviewed = fillApply(home, jobId, { browserFactory: harnessSendFlip.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(reviewed.outcome, 'review');
    harnessSendFlip.state.controls.find((c) => c.name === 'question_sal').type = 'number';
    const sendRes = sendApply(home, jobId, { browserFactory: harnessSendFlip.factory, token: reviewed.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(sendRes.outcome, 'stopped');
    assert.equal(sendRes.kind, 'mismatch');
  }

  // 5. Stale plan rejected by loadContext when saved form changes from text to number (including years whose classified kind was already number)
  {
    const { home, jobId } = setupGreenhouse(t);
    const form = loadForm(home, jobId);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    const upgradedFields = form.fields.map((f) => (f.fieldKey === 'question_1007' ? { ...f, kind: 'number', multiline: false } : f));
    saveForm(home, jobId, { ...form, fields: upgradedFields });
    const harness = createFakeBrowserHarness(home, plan, form);
    assert.throws(
      () => fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS }),
      (err) => err instanceof UserError && /saved answers or the form changed/.test(err.message),
    );
  }
});

test('LinkedIn Easy Apply number inputs: discovery, incompatible refusal, kind-change downgrade, and late guard recovery', (t) => {
  const numQuestionsHtml = `
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999000001"><p>How many years of work experience do you have?*</p><input id="_r_yrs_" aria-label="How many years of work experience do you have?" type="number" required="" /></div>
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999000002"><p>Expected salary in USD per month*</p><input id="_r_sal_" aria-label="Expected salary in USD per month" type="number" required="" /></div>
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999000003"><p>Notice period*</p><input id="_r_not_" aria-label="Notice period" type="number" required="" /></div>
  `;
  const withQuestions = (bodyHtml) => ({ step, html }) => {
    if (step !== 'questions') return html;
    return html.replace(
      /<p>Additional Questions<\/p><div>[\s\S]*?<div><div><hr role="presentation"><footer>/,
      `<p>Additional Questions</p><div>${bodyHtml}</div></div></div></div></div><div><div><hr role="presentation"><footer>`,
    );
  };
  const replaceQuestions = withQuestions(numQuestionsHtml);

  // 1. Discovery records kind: 'number', asks on salary range '2000-2500' and notice '2 weeks', fills years 6 and single salary 2500
  {
    const { home, jobId } = setupLinkedIn(t);
    setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
    setStandardAnswer(home, { topic: 'salary', value: '2000-2500', currency: 'USD/month' }, { now: NOW });
    setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const hDisc = createFakeLinkedInHarness({ transformHtml: replaceQuestions });
    const resDisc = fillApply(home, jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resDisc.outcome, 'stopped');
    assert.equal(resDisc.kind, 'unplanned');
    assert.equal(resDisc.questions.length, 2);
    assert.equal(hDisc.log.some((e) => e.op === 'fill'), false);

    const saved = loadForm(home, jobId);
    assert.deepEqual(saved.fields.map((f) => [f.fieldKey, f.kind]), [
      ['li-999000001', 'number'],
      ['li-999000002', 'number'],
      ['li-999000003', 'number'],
    ]);

    const salQid = saved.fields.find((f) => f.fieldKey === 'li-999000002').questionId;
    const notQid = saved.fields.find((f) => f.fieldKey === 'li-999000003').questionId;
    answerQuestion(home, { jobId, questionId: salQid, value: 2500, scope: 'never' }, { now: NOW });
    answerQuestion(home, { jobId, questionId: notQid, value: 30, scope: 'never' }, { now: NOW });

    const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(prep.ready, true, JSON.stringify(prep.gates));
    const hFill = createFakeLinkedInHarness({ transformHtml: replaceQuestions });
    const resFill = fillApply(home, jobId, { linkedinBrowserFactory: hFill.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resFill.outcome, 'review');
    assert.ok(hFill.log.some((e) => e.op === 'fill' && e.text === '6'));
    assert.ok(hFill.log.some((e) => e.op === 'fill' && e.text === '2500'));
    assert.ok(hFill.log.some((e) => e.op === 'fill' && e.text === '30'));
  }

  // 2. Complete saved LinkedIn form (kind: 'text') with salary range '2000-2500' facing <input type="number">
  for (const auto of [false, true]) {
    const { home, jobId } = setupLinkedIn(t);
    const salLabel = 'Expected salary in USD per month';
    const salQid = questionIdFor(salLabel);
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [{ fieldKey: 'li-999000002', questionId: salQid, label: salLabel, description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true }],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    answerQuestion(home, { jobId, questionId: salQid, value: '2000-2500', scope: 'never' }, { now: NOW });
    if (auto) turnOnUnattended(home);
    const prep = prepareApply(home, jobId, { unattended: auto, now: NOW, timeZone: TZ });
    assert.equal(prep.ready, true, JSON.stringify(prep.gates));

    const salOnlyHtml = withQuestions('<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999000002"><p>Expected salary in USD per month*</p><input id="_r_sal_" aria-label="Expected salary in USD per month" type="number" required="" /></div>');
    const h = createFakeLinkedInHarness({ transformHtml: salOnlyHtml });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.equal(res.held, auto);
    assert.equal(h.log.some((e) => e.op === 'fill'), false);
    const downgraded = loadForm(home, jobId);
    assert.equal(downgraded.progress.state, 'partial');
    assert.equal(downgraded.fields[0].kind, 'number');
  }

  // 3. Complete saved LinkedIn form (kind: 'text') with valid '2500' or years facing <input type="number"> downgrades to partial without silently approving, preserves saved answer, then fills after prepare + --approve-plan
  for (const [fieldKey, label, typeName, val, expectedFill] of [
    ['li-999000002', 'Expected salary in USD per month', 'text', '2500', '2500'],
    ['li-999000001', 'How many years of work experience do you have?', 'text', 6, '6'],
  ]) {
    const { home, jobId } = setupLinkedIn(t);
    const qid = questionIdFor(label);
    const idAttr = fieldKey === 'li-999000002' ? '_r_sal_' : '_r_yrs_';
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [{ fieldKey, questionId: qid, label, description: '', required: true, kind: typeName, multiline: false, options: [], block: null, revealed: true }],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    if (fieldKey === 'li-999000002') {
      answerQuestion(home, { jobId, questionId: qid, value: val, scope: 'never' }, { now: NOW });
    } else {
      setStandardAnswer(home, { topic: 'years', value: val }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const onlyNumHtml = withQuestions(`<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_${fieldKey.slice(3)}"><p>${label}*</p><input id="${idAttr}" aria-label="${label}" type="number" required="" /></div>`);
    const hFirst = createFakeLinkedInHarness({ transformHtml: onlyNumHtml });
    const resFirst = fillApply(home, jobId, { linkedinBrowserFactory: hFirst.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resFirst.outcome, 'stopped');
    assert.equal(resFirst.kind, 'read');
    assert.equal(hFirst.log.some((e) => e.op === 'fill'), false);
    const afterDowngrade = loadForm(home, jobId);
    assert.equal(afterDowngrade.progress.state, 'partial');
    assert.equal(afterDowngrade.progress.needs, 'continue');
    assert.equal(afterDowngrade.fields[0].kind, 'number');

    const approvedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hSecond = createFakeLinkedInHarness({ transformHtml: onlyNumHtml });
    const resSecond = fillApply(home, jobId, { linkedinBrowserFactory: hSecond.factory, approvePlan: approvedPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resSecond.outcome, 'stopped');
    assert.equal(resSecond.kind, 'read');
    assert.equal(loadForm(home, jobId).progress.state, 'complete');
    assert.ok(hSecond.log.some((e) => e.op === 'fill' && e.text === expectedFill));

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hThird = createFakeLinkedInHarness({ transformHtml: onlyNumHtml });
    const resThird = fillApply(home, jobId, { linkedinBrowserFactory: hThird.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resThird.outcome, 'review');
    assert.ok(hThird.log.some((e) => e.op === 'fill' && e.text === expectedFill));
  }

  // 4. Late guard-level numberInput: true on LinkedIn downgrades and stops unplanned (and holds in auto)
  for (const auto of [false, true]) {
    const { home, jobId } = setupLinkedIn(t);
    const salLabel = 'Expected salary in USD per month';
    const salQid = questionIdFor(salLabel);
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [{ fieldKey: 'li-999000002', questionId: salQid, label: salLabel, description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true }],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    answerQuestion(home, { jobId, questionId: salQid, value: '2000-2500', scope: 'never' }, { now: NOW });
    if (auto) turnOnUnattended(home);
    prepareApply(home, jobId, { unattended: auto, now: NOW, timeZone: TZ });

    const salTextHtml = withQuestions('<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999000002"><p>Expected salary in USD per month*</p><input id="_r_sal_" aria-label="Expected salary in USD per month" type="text" required="" /></div>');
    const hLate = createFakeLinkedInHarness({ transformHtml: salTextHtml });
    const wrappedFactory = (opts) => {
      const inner = hLate.factory(opts);
      return {
        ...inner,
        fill(ref, text) {
          if (text === '2000-2500') {
            throw new FormStop('refused', NUMBER_FILL_REFUSAL, { numberInput: true });
          }
          return inner.fill(ref, text);
        },
      };
    };
    const resLate = fillApply(home, jobId, { linkedinBrowserFactory: wrappedFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resLate.outcome, 'stopped');
    assert.equal(resLate.kind, 'unplanned');
    assert.equal(resLate.held, auto);
    const saved = loadForm(home, jobId);
    assert.equal(saved.progress.state, 'partial');
    assert.equal(saved.fields[0].kind, 'number');
  }
});

test('LinkedIn job label alerts stop only that job without pausing LinkedIn, while real notices still stop LinkedIn', (t) => {
  for (const [labelText, expectedKind] of [
    ['No longer accepting applications', 'closed'],
    ['Applied 2 weeks ago', 'applied'],
  ]) {
    for (const topText of [labelText, '']) {
      const { home, jobId } = answeredLinkedIn(t);
      const harness = createFakeLinkedInHarness({ topText, alerts: () => [labelText] });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, expectedKind);
      assert.equal('case' in res, false);
      assert.equal('rest' in res, false);
      assert.deepEqual(res.linkedin, []);
      const limits = readOptionalDocument(home, 'pending')?.limits;
      assert.equal(limits?.linkedin?.rest?.until ?? null, null);
      assert.equal(limits?.linkedin?.rest?.streak ?? 0, 0);
      assert.equal(limits?.streaks?.linkedinStops ?? 0, 0);
      assert.equal(limits?.linkedin?.pausedUtcDate ?? null, null);
      assert.equal(Boolean(readDocument(home, 'config').apply.linkedinOff), false);
      assert.equal(harness.log.some((e) => ['press', 'fill', 'upload', 'submit'].includes(e.op)), false);
      assert.equal(readApplyLock(home, NOW), null);
      if (expectedKind === 'closed') {
        assert.match(res.next, /go on with the next shortlisted job/);
        const closedJob = readDocument(home, 'jobs').jobs[jobId];
        assert.equal(closedJob.status, 'closed');
        assert.equal(closedJob.closedReason, 'no-longer-accepting-applications');
        assert.equal(closedJob.selectedProfileId, null);
        assert.ok(Array.isArray(closedJob.history) && closedJob.history.some((h) => h.event === 'closed' && /no longer accepts applications/i.test(h.reason)));
        assert.equal(readyApply(home, { now: NOW, timeZone: TZ }).jobs.some((j) => j.id === jobId), false);
        const closedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
        assert.equal(closedPlan.ready, false);

        const job2Id = 'linkedin:4000000002';
        updateDocument(home, 'jobs', (doc) => {
          const entry = {
            id: job2Id,
            source: 'linkedin',
            sourceId: '4000000002',
            url: 'https://www.linkedin.com/jobs/view/4000000002/',
            title: 'Staff Engineer',
            company: 'Other Labs',
            location: 'Testland',
            easyApply: true,
            status: 'potential',
            selectedProfileId: 'backend',
            workType: 'remote',
            descriptionSha256: null,
            alternates: [],
          };
          entry.cvDecision = makeFreshDecision(home, entry, { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
          doc.jobs[job2Id] = entry;
        });
        const form1 = loadForm(home, jobId);
        saveForm(home, job2Id, { ...form1, jobId: job2Id });
        for (const [fieldKey, value] of [
          ['li-32963561428', 'Yes'],
          ['li-32963561420', '6'],
          ['li-32963561412', '1'],
        ]) {
          const qid = form1.fields.find((f) => f.fieldKey === fieldKey).questionId;
          answerQuestion(home, { jobId: job2Id, questionId: qid, value, scope: 'never' }, { now: NOW });
        }
        const plan2 = prepareApply(home, job2Id, { now: NOW, timeZone: TZ });
        assert.equal(plan2.ready, true, JSON.stringify(plan2.gates));
        const hOk = createFakeLinkedInHarness();
        const resOk = fillApply(home, job2Id, { linkedinBrowserFactory: hOk.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
        assert.equal(resOk.outcome, 'review');
      } else {
        const plan2 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
        assert.equal(plan2.ready, true, JSON.stringify(plan2.gates));
        const hOk = createFakeLinkedInHarness();
        const resOk = fillApply(home, jobId, { linkedinBrowserFactory: hOk.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
        assert.equal(resOk.outcome, 'review');
      }
    }
  }

  for (const noticeText of ['Please confirm your details', 'Your account has been temporarily restricted']) {
    const alone = answeredLinkedIn(t);
    const hAlone = createFakeLinkedInHarness({ alerts: () => [noticeText] });
    const resAlone = fillApply(alone.home, alone.jobId, { linkedinBrowserFactory: hAlone.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });

    const withClosed = answeredLinkedIn(t);
    const hWithClosed = createFakeLinkedInHarness({ alerts: () => ['No longer accepting applications', noticeText] });
    const resWithClosed = fillApply(withClosed.home, withClosed.jobId, { linkedinBrowserFactory: hWithClosed.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });

    assert.equal(resWithClosed.outcome, 'stopped');
    assert.equal(resWithClosed.kind, resAlone.kind);
    assert.equal(resWithClosed.case, resAlone.case);
    assert.deepEqual(resWithClosed.linkedin, resAlone.linkedin);
    assert.deepEqual(resWithClosed.rest, resAlone.rest);
    const aloneLimits = readOptionalDocument(alone.home, 'pending')?.limits;
    const withClosedLimits = readOptionalDocument(withClosed.home, 'pending')?.limits;
    assert.deepEqual(withClosedLimits?.linkedin?.rest, aloneLimits?.linkedin?.rest);
    assert.equal(withClosedLimits?.streaks?.linkedinStops, aloneLimits?.streaks?.linkedinStops);
    assert.equal(withClosedLimits?.linkedin?.pausedUtcDate, aloneLimits?.linkedin?.pausedUtcDate);
    assert.equal(Boolean(readDocument(withClosed.home, 'config').apply.linkedinOff), Boolean(readDocument(alone.home, 'config').apply.linkedinOff));
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      alerts: ({ step }) => (step === 'questions' ? ['No longer accepting applications'] : []),
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'closed');
    assert.equal('sendToken' in res, false);
    assert.deepEqual(res.linkedin, []);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.pausedUtcDate ?? null, null);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.rest?.until ?? null, null);
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    let closedBeforeSend = false;
    const harness = createFakeLinkedInHarness({
      alerts: () => (closedBeforeSend ? ['No longer accepting applications'] : []),
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    closedBeforeSend = true;
    const out = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'closed');
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    assert.deepEqual(out.linkedin, []);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.pausedUtcDate ?? null, null);
    assert.equal(readOptionalDocument(home, 'pending')?.limits?.linkedin?.rest?.until ?? null, null);
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      alerts: ({ step }) => (step === 'sent' ? ['Applied 1 second ago'] : []),
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    const sent = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
    assert.equal(harness.log.filter((e) => e.op === 'submit').length, 1);
  }
});

test('sendApply LinkedIn connectivity check is mandatory, blocks send on failed probe, and rechecks review before beginSubmit', (t) => {
  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({ omitCheckConnection: true });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    const out = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'error');
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    assert.deepEqual(listPending(home).pending, []);
    assert.equal(readApplyLock(home, NOW), null);
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      checkConnection() {
        throw new BrowserError('agent-browser eval failed: net::ERR_CONNECTION_CLOSED');
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    const out = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'error');
    assert.equal(out.case, 'network-unreachable');
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    assert.deepEqual(listPending(home).pending, []);
    assert.equal(readApplyLock(home, NOW), null);
  }

  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      checkConnection({ state }) {
        state.extraReviewText = 'Changed during probe';
        return { ok: true, status: 200 };
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    const out = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.equal(harness.log.some((e) => e.op === 'checkConnection'), true);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    assert.deepEqual(listPending(home).pending, []);
    assert.equal(readApplyLock(home, NOW), null);
  }

  for (const invalidResult of [{ ok: false }, undefined, null, {}]) {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      checkConnection: () => invalidResult,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'review');

    const out = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      token: res.sendToken,
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'error');
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    assert.deepEqual(listPending(home).pending, []);
    assert.equal(readApplyLock(home, NOW), null);
  }
});

test('fillApply in unattended mode fills skill-years standard answers and asks reviewer to check exact single-skill matching', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  turnOnUnattended(home);
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 4 }, { now: NOW });

  const parsedDoc = JSON.parse(readyGreenhouseFixture());
  parsedDoc.questions.push(
    {
      label: 'How many years of experience do you have with Kotlin?',
      required: true,
      description: null,
      fields: [{ name: 'question_1012', type: 'input_text', values: [] }],
    },
    {
      label: 'Do you have at least 3 years of experience with Kotlin?',
      required: true,
      description: null,
      fields: [{ name: 'question_1013', type: 'multi_value_single_select', values: [{ label: 'Yes', value: 1 }, { label: 'No', value: 0 }] }],
    },
  );
  const form = parseGreenhouseForm(JSON.stringify(parsedDoc));
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
  });

  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  const harness = createFakeBrowserHarness(home, plan, form);

  const result = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(result.outcome, 'review');
  assert.equal(harness.log.some((e) => e.op === 'submit' || /submit/i.test(e.selector || '')), false);
  assert.equal(result.redacted, true);
  assert.equal('sendToken' in result, false);
  assert.match(readSendApproval(home, jobId).token, /^[0-9a-f]{64}$/);
  assert.equal(readApplyLock(home, NOW)?.jobId, jobId);

  const review = readReviewContent(home, jobId, { now: NOW });
  const kotlinTextRow = review.fields.find((r) => r.fieldKey === 'question_1012');
  assert.equal(kotlinTextRow.origin, 'standard-answer');
  assert.equal(kotlinTextRow.onScreen, '4');

  const kotlinChoiceRow = review.fields.find((r) => r.fieldKey === 'question_1013');
  assert.equal(kotlinChoiceRow.origin, 'standard-answer');
  assert.equal(kotlinChoiceRow.onScreen, 'Yes');

  assert.match(result.note, /overall years used for one skill, or skill-years used for a different skill or several skills/);
});

test('CLI apply refuses --token without echoing the secret across apply send and other commands', (t) => {
  const { home, jobId } = setupGreenhouse(t);
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const secret = 'SecretTokenValueShouldNeverEcho12345';

  for (const [args, input] of [
    [['apply', 'send', jobId, '--token', secret], JSON.stringify(LIVE_ACCOUNT)],
    [['apply', 'send', jobId, '--token', secret], ''],
    [['apply', 'fill', jobId, '--token', secret], ''],
  ]) {
    const res = runCli(home, args, input ? { input } : {});
    assert.equal(res.status, 2);
    assert.match(JSON.parse(res.stderr).error, /--token/);
    assert.equal(res.stdout.includes(secret), false);
    assert.equal(res.stderr.includes(secret), false);
  }
});

test('CLI apply fill stdout is redacted and apply review show enforces lock, runId, expiry, and 0600 non-symlink checks', (t) => {
  const { home, jobId, form } = setupGreenhouse(t);
  const liveNow = new Date().toISOString();
  const plan = prepareApply(home, jobId, { now: liveNow, timeZone: TZ, runId: 'run-show-1' });
  const harness = createFakeBrowserHarness(home, plan, form);

  const fillOut = fillApply(home, jobId, { browserFactory: harness.factory, runId: 'run-show-1', now: liveNow, timeZone: TZ, limits: FAST_LIMITS });
  assert.equal(fillOut.outcome, 'review');
  assert.equal(fillOut.redacted, true);
  assert.equal('sendToken' in fillOut, false);
  assert.equal('applicant' in fillOut, false);

  const approval = readSendApproval(home, jobId, { runId: 'run-show-1' });
  const fillText = JSON.stringify(fillOut);
  assert.equal(fillText.includes(approval.token), false);
  assert.equal(fillText.includes('jane@example.com'), false);
  assert.equal(fillText.includes('+1 555 0100'), false);

  const cliShow = runCli(home, ['apply', 'review', 'show', jobId, '--run-id', 'run-show-1']);
  assert.equal(cliShow.status, 0, cliShow.stderr);
  assert.equal(cliShow.stdout.includes(approval.token), false);
  const shown = JSON.parse(cliShow.stdout);
  assert.equal('sendToken' in shown, false);
  assert.equal(shown.applicant.email, 'jane@example.com');
  assert.equal(shown.fields.find((r) => r.fieldKey === 'first_name').onScreen, 'Jane');

  // Wrong runId rejected via CLI and JS without touching approval/review
  const cliWrongRun = runCli(home, ['apply', 'review', 'show', jobId, '--run-id', 'run-other']);
  assert.equal(cliWrongRun.status, 2);
  assert.equal(cliShow.status, 0);
  const subDir = submissionDir(home, jobId);
  const reviewPath = join(subDir, REVIEW_CONTENT_FILE);
  assert.equal(existsSync(reviewPath), true);
  assert.equal(statSync(reviewPath).mode & 0o777, 0o600);

  // Expired token rejected by readReviewContent
  const expiredNow = new Date(Date.parse(liveNow) + 16 * 60 * 1000).toISOString();
  assert.throws(
    () => readReviewContent(home, jobId, { runId: 'run-show-1', now: expiredNow }),
    (err) => err instanceof UserError && /expired|no longer active/i.test(err.message),
  );

  // Permissive mode and symlink rejected
  chmodSync(reviewPath, 0o644);
  assert.throws(() => readReviewContent(home, jobId, { runId: 'run-show-1', now: liveNow }), /permissive/);
  chmodSync(reviewPath, 0o600);

  const decoy = join(home, 'review-decoy.json');
  writeFileSync(decoy, readFileSync(reviewPath), { mode: 0o600 });
  rmSync(reviewPath);
  symlinkSync(decoy, reviewPath);
  assert.equal(lstatSync(reviewPath).isSymbolicLink(), true);
  assert.throws(() => readReviewContent(home, jobId, { runId: 'run-show-1', now: liveNow }), /regular file/);
  rmSync(reviewPath);

  // Missing lock rejected
  abortApply(home, jobId, { now: liveNow, runId: 'run-show-1' });
  assert.equal(runCli(home, ['apply', 'review', 'show', jobId]).status, 2);
});

test('early screen mismatch, LinkedIn between-check mismatch, and stdin screenSha256 mismatch invalidate send-approval.json', (t) => {
  // 1. Company form screen mismatch before beginSubmit
  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form);
    fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true);

    harness.state.controls.find((c) => c.id === 'first_name').value = 'Tampered';
    const res = sendApply(home, jobId, { browserFactory: harness.factory, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.ok(readOptionalDocument(home, 'pending').tokens[0]?.voidedAt);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  }

  // 2. LinkedIn initial screen mismatch before beginSubmit
  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness();
    fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true);

    harness.state.extraReviewText = 'Tampered before probe';
    const res = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.ok(readOptionalDocument(home, 'pending').tokens[0]?.voidedAt);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  }

  // 3. LinkedIn between-check mismatch (during checkConnection)
  {
    const { home, jobId } = answeredLinkedIn(t);
    const harness = createFakeLinkedInHarness({
      checkConnection({ state }) {
        state.extraReviewText = 'Tampered during probe';
        return { ok: true, status: 200 };
      },
    });
    fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true);

    const res = sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      account: LINKEDIN_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.ok(readOptionalDocument(home, 'pending').tokens[0]?.voidedAt);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
  }

  // 4. Optional expectedScreenSha256 mismatch
  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form);
    fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);

    const res = sendApply(home, jobId, {
      browserFactory: harness.factory,
      expectedScreenSha256: 'c'.repeat(64),
      account: LIVE_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.ok(readOptionalDocument(home, 'pending').tokens[0]?.voidedAt);
  }
});

test('attended LinkedIn flow via private local approval channel preserves expiry, one-time consumption, screen binding, and review show', (t) => {
  const { home, jobId } = answeredLinkedIn(t);
  const liveNow = new Date().toISOString();
  const utcHour = new Date(liveNow).getUTCHours();
  let offset = 12 - utcHour;
  if (offset > 12) offset -= 24;
  if (offset < -11) offset += 24;
  const liveTz = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
  const harness = createFakeLinkedInHarness();
  const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: liveNow, timeZone: liveTz, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled.outcome, 'review');
  assert.equal(filled.redacted, true);
  assert.equal('sendToken' in filled, false);
  assert.equal('applicant' in filled, false);

  const cliShow = runCli(home, ['apply', 'review', 'show', jobId]);
  assert.equal(cliShow.status, 0, cliShow.stderr);
  const shown = JSON.parse(cliShow.stdout);
  assert.equal('sendToken' in shown, false);
  assert.equal(shown.applicant.email, LINKEDIN_EMAIL);
  assert.equal(shown.screenSha256, filled.screenSha256);

  const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
  assert.equal(existsSync(approvalPath), true);
  assert.equal(statSync(approvalPath).mode & 0o777, 0o600);

  // Expiry check at +16 minutes fails and unlinks approval
  const expiredNow = new Date(Date.parse(liveNow) + 16 * 60 * 1000).toISOString();
  assert.throws(
    () => sendApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      browserFactory: () => { throw new Error('unused'); },
      account: LINKEDIN_ACCOUNT,
      now: expiredNow,
      timeZone: liveTz,
      limits: FAST_LIMITS,
      random: () => 0,
    }),
    (err) => err instanceof UserError && /expired/.test(err.message),
  );
  assert.equal(existsSync(approvalPath), false);
  abortApply(home, jobId, { now: liveNow });

  // Re-fill and send via private local channel without passing token
  const harness2 = createFakeLinkedInHarness();
  const filled2 = fillApply(home, jobId, { linkedinBrowserFactory: harness2.factory, now: liveNow, timeZone: liveTz, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled2.outcome, 'review');
  assert.equal(existsSync(approvalPath), true);

  const sent = sendApply(home, jobId, {
    linkedinBrowserFactory: harness2.factory,
    browserFactory: () => { throw new Error('unused'); },
    account: LINKEDIN_ACCOUNT,
    now: liveNow,
    timeZone: liveTz,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(sent.outcome, 'sent');
  assert.equal(existsSync(approvalPath), false);
  assert.equal(harness2.log.filter((e) => e.op === 'submit').length, 1);
  assert.ok(readDocument(home, 'applications').applications.some((item) => item.jobId === jobId));
});

test('LinkedIn blocked Easy Apply step names refused field, quotes safe error text, hides user answers, ignores prior helper text, and handles disabled button', (t) => {
  const salaryQuestionHtml = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666555"><p>Expected salary (USD)*</p><input required="" id="_r_sal_" aria-label="Expected salary (USD)" type="text" value=""></div>';

  function setupAnsweredSalary(extraQuestion = salaryQuestionHtml, { unattended = false, email = 'alex@example.com', phone = '+84 123 456 789' } = {}) {
    const { home, jobId } = setupLinkedIn(t, { email, phone });
    if (unattended) {
      updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness({ extraQuestionHtml: extraQuestion });
    fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(home, jobId);
    for (const [fieldKey, value] of [
      ['li-32963561428', 'Yes'],
      ['li-32963561420', '6'],
      ['li-32963561412', '1'],
      ['li-999666555', '2500-3000 USD'],
    ]) {
      const f = form.fields.find((item) => item.fieldKey === fieldKey);
      if (f) answerQuestion(home, { jobId, questionId: f.questionId, value, scope: 'never' }, { now: NOW });
    }
    return { home, jobId, form };
  }

  function snapshotTextFiles(dir, out = new Map()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        snapshotTextFiles(full, out);
      } else if (/\.(?:json|jsonl|txt|md)$/i.test(entry.name)) {
        out.set(full, readFileSync(full, 'utf8'));
      }
    }
    return out;
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>Invalid input</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'error');
    assert.equal(res.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Invalid input".');
    assert.equal(res.pageText, 'Invalid input');
    assert.match(res.next, /question answer/);
    assert.match(res.next, /apply prepare/);
    assert.match(res.next, /apply fill/);
    assert.match(res.note, /quoted text in reason/);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p id="error-message-_r_sal_">Invalid input</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Invalid input".');
    assert.equal(res.pageText, 'Invalid input');
  }

  {
    const { home, jobId } = setupAnsweredSalary(salaryQuestionHtml, { unattended: true });
    prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    const beforeFiles = snapshotTextFiles(home);
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>Value 2500-3000 usd is invalid</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.held, true);
    assert.equal(res.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Value [your answer] is invalid".');
    assert.equal(res.pageText, 'Value [your answer] is invalid');
    assert.match(res.next, /apply unattended retry/);
    assert.match(res.next, /question answer/);

    const pending = readDocument(home, 'pending');
    const hold = pending.holds.find((h) => h.jobId === jobId);
    assert.ok(hold);
    assert.ok(hold.reason.includes('[your answer]'));

    const afterFiles = snapshotTextFiles(home);
    const checkNoAnswer = (str, where) => {
      assert.equal(/2500-3000\s*usd/i.test(str), false, where);
    };
    checkNoAnswer(res.reason, 'reason');
    checkNoAnswer(res.pageText, 'pageText');
    checkNoAnswer(res.next, 'next');
    checkNoAnswer(hold.reason, 'hold.reason');
    for (const [filePath, content] of afterFiles) {
      if (beforeFiles.get(filePath) !== content) {
        checkNoAnswer(content, filePath);
      }
    }
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_5d_')) return html;
        return html.replace(
          'id="_r_5d_" dir="auto" aria-describedby="_r_5d_-info"',
          'id="_r_5d_" dir="auto" aria-invalid="true" aria-describedby="_r_5d_-info err-swift"',
        ).replace(
          '<footer>',
          '<p id="err-swift">1 is outside between 10 and 99</p><footer>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.pageText, '[your answer] is outside between 10 and 99');
    assert.match(res.reason, /\[your answer\] is outside between 10 and 99/);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'contact',
      transformHtml: ({ step, html }) => {
        if (step !== 'contact') return html;
        return html.replace(
          'aria-describedby="_r_15_-info" type="tel" value="0123456789"></div>',
          'aria-describedby="_r_15_-info" type="tel" value="0123456789"></div><p id="error-message-_r_15_">Call 0123456789 or +84 123 456 789 or ALEX@EXAMPLE.COM</p>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not accept "Mobile phone number"; the page says: "Call [your answer] or [your answer] or [your answer]".');
    assert.equal(res.pageText, 'Call [your answer] or [your answer] or [your answer]');
    assert.equal(/0123456789|alex@example\.com|123 456 789/i.test(res.reason), false);
    assert.equal(/0123456789|alex@example\.com|123 456 789/i.test(res.pageText), false);
  }

  {
    const helperQ1 = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666555"><p>Expected salary (USD)*</p><p>Enter whole numbers only</p><input required="" id="_r_sal_" aria-label="Expected salary (USD)" type="text" value=""></div>';
    const helperQ2 = '<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666444"><p>Bonus expectation*</p><p>Helper for later question</p><input required="" id="_r_bon_" aria-label="Bonus expectation" type="text" value=""></div>';
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness({
      extraQuestionHtml: helperQ1,
      transformHtml: ({ step, html, inputValues }) => {
        if (step === 'questions' && inputValues.has('_r_sal_')) {
          return html.replace('<footer>', `${helperQ2}<footer>`);
        }
        return html;
      },
    });
    fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(home, jobId);
    for (const [fieldKey, value] of [
      ['li-32963561428', 'Yes'],
      ['li-32963561420', '6'],
      ['li-32963561412', '1'],
      ['li-999666555', '2500-3000 USD'],
    ]) {
      answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hCont = createFakeLinkedInHarness({
      extraQuestionHtml: helperQ1,
      transformHtml: ({ step, html, inputValues }) => {
        if (step === 'questions' && inputValues.has('_r_sal_')) {
          return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${helperQ2}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
        }
        return html;
      },
    });
    const rCont = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(rCont.kind, 'unplanned');
    const form2 = loadForm(home, jobId);
    answerQuestion(home, { jobId, questionId: form2.fields.find((f) => f.fieldKey === 'li-999666444').questionId, value: '500 USD', scope: 'never' }, { now: NOW });
    const contPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hCont2 = createFakeLinkedInHarness({
      extraQuestionHtml: helperQ1,
      transformHtml: ({ step, html, inputValues }) => {
        if (step === 'questions' && inputValues.has('_r_sal_')) {
          return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${helperQ2}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
        }
        return html;
      },
    });
    fillApply(home, jobId, { linkedinBrowserFactory: hCont2.factory, approvePlan: contPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const hBlocked = createFakeLinkedInHarness({
      extraQuestionHtml: helperQ1,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step === 'questions' && inputValues.has('_r_sal_')) {
          return html.replace('</div></div></div></div></div><div><div><hr role="presentation"><footer>', `${helperQ2}</div></div></div></div></div><div><div><hr role="presentation"><footer>`);
        }
        return html;
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: hBlocked.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not move to the next Easy Apply page.');
    assert.equal(res.pageText, null);
  }

  {
    const longLabel = 'L'.repeat(140);
    const longText = 'E'.repeat(140);
    const longQuestionHtml = `<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999666555"><p>${longLabel}*</p><input required="" id="_r_sal_" aria-label="${longLabel}" type="text" value=""></div>`;
    const { home, jobId } = setupAnsweredSalary(longQuestionHtml);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: longQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html
          .replace(`aria-label="${longLabel}" type="text" value=""></div>`, `aria-label="${longLabel}" type="text" value=""><p id="error-message-_r_sal_">${longText}</p></div>`)
          .replace('id="_r_5d_-info">', 'id="_r_5d_-info"><p>Second field error</p>');
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.ok(res.reason.length < 300, `Expected reason < 300, got ${res.reason.length}: ${res.reason}`);
    assert.ok(res.reason.includes(`"${'L'.repeat(100)}"`));
    assert.ok(res.reason.includes(`"${'E'.repeat(100)}"`));
    assert.match(res.reason, /1 more field\(s\) on this page also show an error\.$/);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>Say &quot;hello&quot; and \u201cworld\u201d\u200b\u0007</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Say \'hello\' and \'world\'".');
    assert.equal(res.pageText, "Say 'hello' and 'world'");
    assert.equal(/[\p{Cc}\p{Cf}\u201c\u201d]/u.test(res.reason), false);
    assert.equal(/[\p{Cc}\p{Cf}\u201c\u201d]/u.test(res.pageText), false);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hWithErr = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      isDisabled: ({ step, entry }) => step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>Invalid input</p></div>',
        );
      },
    });
    const resWithErr = fillApply(home, jobId, { linkedinBrowserFactory: hWithErr.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resWithErr.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Invalid input".');

    const hNoErr = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      isDisabled: ({ step, entry }) => step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review',
    });
    const resNoErr = fillApply(home, jobId, { linkedinBrowserFactory: hNoErr.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resNoErr.reason, 'LinkedIn kept the Next, Review or Continue button disabled on this Easy Apply page.');
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>2500-3000 USD</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not move to the next Easy Apply page.');
    assert.equal(res.pageText, null);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>13/20</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not move to the next Easy Apply page.');
    assert.equal(res.pageText, null);
  }

  {
    const { home, jobId } = setupAnsweredSalary();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      extraQuestionHtml: salaryQuestionHtml,
      canAdvance: ({ step }) => step !== 'questions',
      transformHtml: ({ step, html, inputValues }) => {
        if (step !== 'questions' || !inputValues.has('_r_sal_')) return html;
        return html.replace(
          'aria-label="Expected salary (USD)" type="text" value=""></div>',
          'aria-label="Expected salary (USD)" type="text" value=""><p>13/20</p><p>Invalid input</p></div>',
        );
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.reason, 'LinkedIn did not accept "Expected salary (USD)"; the page says: "Invalid input".');
    assert.equal(res.pageText, 'Invalid input');
  }
});

test('LinkedIn one-page Contact-only LARION watched flow: discovery, prepare, review disclosure, once-only send, and no-CV recording', (t) => {
  const { home, jobId } = setupLinkedIn(t);
  const jobTermsSentence = 'By applying, you agree to LARION Privacy Policy (https://larion.com/privacy) and recruitment terms.';
  const description = [
    'Build scalable Backend Python PostgreSQL AWS services at LARION.',
    jobTermsSentence,
  ].join('\n');
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].company = 'LARION';
    writeJobDescription(home, doc.jobs[jobId], description, { source: 'detail-page', now: NOW });
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
  });

  // 1. Discovery on unread one-page Contact-only form
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const discoveryHarness = createFakeLinkedInHarness({
    order: ['one-page'],
    states: { 'one-page': linkedinOnePageRaw },
  });
  const discovery = fillApply(home, jobId, { linkedinBrowserFactory: discoveryHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(discovery.outcome, 'stopped');
  assert.equal(discovery.kind, 'read');
  assert.equal(discovery.progress, 'complete');
  assert.match(discovery.next, /fill the complete form/);
  assert.equal(discoveryHarness.log.some((entry) => entry.op === 'submit' || entry.op === 'upload' || entry.op === 'select'), false);

  const savedForm = loadForm(home, jobId);
  assert.equal(savedForm.shape, LINKEDIN_ONE_PAGE_SHAPE);
  assert.equal(savedForm.progress.state, 'complete');

  // 2. Prepare exposes one-page no-CV shape and omits resume
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  assert.equal(plan.form.shape, LINKEDIN_ONE_PAGE_SHAPE);
  assert.equal(plan.form.onePageContactOnly, true);
  assert.equal(plan.form.noCv, true);
  assert.equal(plan.form.noCvNotice, LINKEDIN_ONE_PAGE_NO_CV_NOTICE);
  assert.equal(plan.fields.some((f) => f.kind === 'file' || f.fieldKey === 'resume'), false);
  assert.equal(plan.fields.some((f) => f.fieldKey === 'linkedin-email'), true);

  // 3. Fill reaches review with explicit no-CV and job terms disclosures
  const fillHarness = createFakeLinkedInHarness({
    order: ['one-page'],
    states: { 'one-page': linkedinOnePageRaw },
  });
  const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled.outcome, 'review');
  assert.equal(filled.cvAttached, false);
  assert.equal(filled.noCvNotice, LINKEDIN_ONE_PAGE_NO_CV_NOTICE);
  assert.deepEqual(filled.jobTermsNotices, [jobTermsSentence]);
  assert.deepEqual(filled.cv, {
    attached: false,
    title: null,
    basedOnCvId: null,
    pdf: null,
    pages: null,
    notice: LINKEDIN_ONE_PAGE_NO_CV_NOTICE,
  });
  assert.ok(filled.note.includes(LINKEDIN_ONE_PAGE_NO_CV_NOTICE));
  assert.ok(filled.note.includes('jobTermsNotices'));
  assert.ok(filled.note.includes('Type send to submit this application, or stop.'));

  const reviewContent = readReviewContent(home, jobId, { now: NOW });
  assert.equal(reviewContent.cvAttached, false);
  assert.equal(reviewContent.noCvNotice, LINKEDIN_ONE_PAGE_NO_CV_NOTICE);
  assert.deepEqual(reviewContent.jobTermsNotices, [jobTermsSentence]);
  assert.deepEqual(
    reviewContent.fields.map((row) => ({ fieldKey: row.fieldKey, label: row.label, onScreen: row.onScreen })),
    [
      { fieldKey: 'linkedin-email', label: 'Email address', onScreen: 'alex@example.com' },
      { fieldKey: 'linkedin-phone-country', label: 'Phone country code', onScreen: 'Vietnam (+84)' },
      { fieldKey: 'linkedin-phone', label: 'Mobile phone number', onScreen: '0123456789' },
    ],
  );

  // 4. Send clicks Submit application once, confirms, and records no-CV application + MCP payload
  const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent.outcome, 'sent');
  assert.equal(fillHarness.log.filter((entry) => entry.op === 'submit').length, 1);
  assert.equal(fillHarness.log.filter((entry) => entry.op === 'checkConnection').length, 1);

  const appsDoc = readDocument(home, 'applications');
  assert.equal(appsDoc.applications.length, 1);
  const app = appsDoc.applications[0];
  assert.equal(app.cvAttached, false);
  assert.equal(app.cvId, null);
  assert.equal(app.cvTitle, null);
  assert.equal(app.pdfSha256, null);
  assert.ok(app.notes.includes(', with no CV attached (LinkedIn profile and contact details only)'));

  const mcpPayload = buildMcpPayload(app, readDocument(home, 'jobs').jobs[jobId]);
  assert.equal(Object.hasOwn(mcpPayload, 'cvId'), false);
  assert.match(mcpPayload.notes, /no cv attached/i);
});

test('LinkedIn one-page uncertain submit keeps unconfirmed flow, never clicks twice, and user confirm records no-CV', (t) => {
  const { home, jobId } = setupLinkedIn(t);
  saveForm(home, jobId, {
    jobId,
    source: 'linkedin',
    shape: LINKEDIN_ONE_PAGE_SHAPE,
    formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
    readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
    fetchedAt: NOW,
    fields: [],
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const harness = createFakeLinkedInHarness({
    order: ['one-page'],
    states: { 'one-page': linkedinOnePageRaw },
    afterSubmit: 'silent',
  });
  fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const unconfirmed = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(unconfirmed.outcome, 'unconfirmed');
  assert.equal(harness.log.filter((entry) => entry.op === 'submit').length, 1);

  const pendingDoc = readOptionalDocument(home, 'pending');
  assert.equal(pendingDoc.pending[0].cvAttached, false);
  assert.equal(pendingDoc.pending[0].cvId, null);
  assert.equal(pendingDoc.pending[0].cvTitle, null);
  assert.equal(pendingDoc.pending[0].pdfSha256, null);

  abortApply(home, jobId, { now: NOW });
  const confirmed = completeSubmit(home, { jobId, confirmedBy: 'user', now: NOW, timeZone: TZ });
  assert.equal(confirmed.application.cvAttached, false);
  assert.equal(confirmed.application.cvId, null);
  assert.equal(confirmed.application.cvTitle, null);
  assert.equal(confirmed.application.pdfSha256, null);
  assert.ok(confirmed.application.notes.includes(', with no CV attached (LinkedIn profile and contact details only)'));
});

test('LinkedIn one-page email choice flow: asks user when options differ, selects chosen or matched email via browser.select', (t) => {
  // Part A: applicant email not in LinkedIn options -> asks user via unplanned, never guesses
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'custom@example.com' });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const discoveryHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: discoveryHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.equal(res.needs, 'needs-answer');
    assert.equal(res.questions.length, 1);
    assert.deepEqual(res.questions[0].options, ['alex@example.com', 'alex.work@example.com']);
    assert.equal(discoveryHarness.log.some((entry) => entry.op === 'select' || entry.op === 'submit'), false);

    const saved = loadForm(home, jobId);
    assert.equal(saved.shape, LINKEDIN_ONE_PAGE_SHAPE);
    assert.equal(saved.fields.length, 1);
    assert.equal(saved.fields[0].fieldKey, 'linkedin-email');

    answerQuestion(home, {
      jobId,
      questionId: saved.fields[0].questionId,
      fieldKey: 'linkedin-email',
      value: 'alex@example.com',
      scope: 'never',
    }, { now: NOW });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.fields.filter((f) => f.fieldKey === 'linkedin-email').length, 1);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex@example.com');

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(fillHarness.log.some((entry) => entry.op === 'select' && entry.label === 'alex@example.com'), true);
    assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'linkedin-email').onScreen, 'alex@example.com');

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'custom@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
  }

  // Part B: applicant email is in LinkedIn options while another option is pre-selected -> selects applicant email
  {
    const { home, jobId } = setupLinkedIn(t);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(harness.log.some((entry) => entry.op === 'select' && entry.label === 'alex@example.com'), true);
  }
});

test('LinkedIn one-page phone verification stops on mismatch and required empty phone or country', (t) => {
  for (const scenario of [
    { phone: '+84 999 888 777', countryOnScreen: 'Vietnam (+84)', html: linkedinOnePageRaw, match: /differs from the confirmed phone number/ },
    { phone: '+84 123 456 789', countryOnScreen: 'Vietnam (+84)', html: linkedinOnePageRaw.replace('value="0123456789"', 'value=""'), match: /"Mobile phone number" on LinkedIn is empty/ },
    { phone: '+84 123 456 789', countryOnScreen: '', html: linkedinOnePageRaw, match: /"Phone country code" on LinkedIn is empty/ },
  ]) {
    const { home, jobId } = setupLinkedIn(t, { phone: scenario.phone });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': scenario.html },
      countryOnScreen: scenario.countryOnScreen,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, scenario.match);
    assert.equal(harness.log.some((entry) => entry.op === 'fill' || entry.op === 'submit'), false);
  }
});

test('LinkedIn one-page near misses stop with named failed checks, plain reasons, and sanitized dialog-outline.json with zero fills or submits', (t) => {
  const cases = [
    {
      name: 'one page with extra question',
      order: ['near'],
      states: { near: linkedinOnePageRaw.replace('<footer>', '<div><label for="_r_q_">City*</label><input id="_r_q_" type="text" value=""></div><footer>') },
      expectedChecks: ['no-extra-questions', 'no-unknown-controls'],
      expectedReasons: ['1 extra question field (text)', 'an unexpected control: a text input in the dialog body'],
    },
    {
      name: 'one page with consent checkbox',
      order: ['near'],
      states: { near: linkedinOnePageRaw.replace('<footer>', '<div><input id="_r_c_" type="checkbox"><label for="_r_c_">I agree to the Privacy Policy</label></div><footer>') },
      expectedChecks: ['no-extra-questions', 'no-unknown-controls'],
      expectedReasons: ['1 extra question field (checkbox)', 'an unexpected control: a checkbox in the dialog body'],
    },
    {
      name: 'one page with Next and Submit application',
      order: ['near'],
      states: { near: linkedinOnePageRaw.replace('<footer>', '<footer><button type="button"><span>Next</span></button>') },
      expectedChecks: ['single-footer-button', 'no-advance-or-back-button'],
      expectedReasons: ['footer has 2 buttons instead of 1', 'page has a Next, Review, Continue or Back button'],
    },
    {
      name: 'two-page form whose second page has no Review heading (2/2 pages)',
      order: ['contact', 'near'],
      states: {
        contact: linkedinStates.contact,
        near: linkedinOnePageRaw.replace('1/1 pages', '2/2 pages'),
      },
      expectedChecks: ['single-page-indicator', 'first-page'],
      expectedReasons: ['page counter shows 2/2 pages instead of 1/1', 'not the first page of the Easy Apply dialog'],
    },
    {
      name: 'two-page form whose second page omits pages text and looks like Contact info',
      order: ['contact', 'near'],
      states: {
        contact: linkedinStates.contact,
        near: linkedinOnePageRaw.replace('<p componentkey="sduiA11y_screenStart">1/1 pages</p>', ''),
      },
      expectedChecks: ['first-page'],
      expectedReasons: ['not the first page of the Easy Apply dialog'],
    },
  ];

  for (const c of cases) {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: c.order,
      states: c.states,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', c.name);
    assert.equal(res.kind, 'mismatch', c.name);
    assert.ok(res.reason.startsWith("LinkedIn's last Easy Apply page is not its Review your application page ("), c.name);
    assert.ok(res.reason.endsWith('); nothing was sent.'), c.name);
    assert.deepEqual(res.failedChecks, c.expectedChecks, c.name);
    assert.deepEqual(res.failedCheckReasons, c.expectedReasons, c.name);
    assert.equal(res.reason, `LinkedIn's last Easy Apply page is not its Review your application page (${res.failedCheckReasons.join('; ')}); nothing was sent.`, c.name);
    assert.equal(res.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`, c.name);

    const outlinePath = join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE);
    assert.equal(existsSync(outlinePath), true, c.name);
    if (process.platform !== 'win32') {
      assert.equal(statSync(outlinePath).mode & 0o777, 0o600, c.name);
    }
    const rawOutline = readFileSync(outlinePath, 'utf8');
    const outline = JSON.parse(rawOutline);
    assert.deepEqual(outline.failedChecks, c.expectedChecks, c.name);
    assert.deepEqual(outline.failedCheckReasons, c.expectedReasons, c.name);
    assert.ok(outline.summary && typeof outline.summary === 'object', c.name);
    assert.ok(outline.tree && typeof outline.tree === 'object', c.name);
    for (const forbidden of ['Alex Example', 'alex@example.com', '0123456789', 'Testland', 'Privacy Policy', 'City*']) {
      assert.equal(rawOutline.includes(forbidden), false, `${c.name}: outline leaked "${forbidden}"`);
    }
    assert.equal(harness.log.some((entry) => entry.op === 'fill' || entry.op === 'submit' || entry.op === 'upload'), false, c.name);
  }
});

test('LinkedIn one-page handles standalone vs fixture-backed profile card links, clears stale dialog-outline.json, excludes it from evidence, and records outline on sendApply stop', (t) => {
  // 1. Standalone <span role="link"> in profile card stops with plain reason and private outline not in evidence/MCP payload
  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const badHtml = linkedinOnePageLarionRaw
      .replace('<span>Alex Example</span>', '<span role="link" tabindex="0">Alex Example</span>')
      .replace('<footer>', '<a href="https://evil.example.com/?token=cvk_secret12345" role="link">Help</a><footer>');
    const harness = createFakeLinkedInHarness({
      order: ['near'],
      states: { near: badHtml },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.ok(res.failedChecks.includes('no-unknown-controls'));
    assert.ok(res.failedCheckReasons.includes('an unexpected control: a link in the profile card'));
    assert.ok(res.reason.includes('an unexpected control: a link in the profile card'));
    assert.equal(res.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);

    const outlinePath = join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE);
    const rawOutline = readFileSync(outlinePath, 'utf8');
    for (const forbidden of ['Alex Example', 'alex@example.com', '0123456789', 'Testland', 'evil.example.com', 'cvk_secret12345']) {
      assert.equal(rawOutline.includes(forbidden), false, `outline leaked "${forbidden}"`);
    }

    // Complete a subsequent valid run and confirm dialog-outline.json is cleared and never part of evidence or buildMcpPayload
    const contPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(existsSync(outlinePath), true);
    const goodHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const discovery = fillApply(home, jobId, { linkedinBrowserFactory: goodHarness.factory, approvePlan: contPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(existsSync(outlinePath), false);

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: goodHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(existsSync(outlinePath), false);

    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: goodHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
    const appsDoc = readDocument(home, 'applications');
    const app = appsDoc.applications[0];
    assert.equal(app.evidence.files.includes(DIALOG_OUTLINE_FILE), false);
    const mcpPayload = buildMcpPayload(app, readDocument(home, 'jobs').jobs[jobId]);
    assert.equal(JSON.stringify(mcpPayload).includes(DIALOG_OUTLINE_FILE), false);
  }

  // 2. Fixture-backed <a href>...<span role="link"> inside profile card succeeds through discovery + fill to review
  {
    const { home, jobId } = setupLinkedIn(t);
    const fixtureCardHtml = linkedinOnePageLarionRaw.replace(
      '<p><span>Alex Example</span></p>',
      '<a href="https://www.linkedin.com/in/example/"><figure><img alt="Alex Example" src="https://example.com/photo.jpg"></figure><p><span role="link" tabindex="0">Alex Example</span></p></a>',
    );
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': fixtureCardHtml },
    });
    const discovery = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(loadForm(home, jobId).shape, LINKEDIN_ONE_PAGE_SHAPE);

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(existsSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE)), false);
  }

  // 3. Tampered one-page dialog on sendApply returns failedChecks, failedCheckReasons, plain reason, and writes dialog-outline.json
  {
    const { home, jobId } = setupLinkedIn(t);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let tamper = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      transformHtml: ({ html }) => (
        tamper
          ? html.replace('<footer>', '<div><input id="_r_c_" type="checkbox"><label for="_r_c_">I agree to Terms</label></div><footer>')
          : html
      ),
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    tamper = true;
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.deepEqual(sent.failedChecks, ['no-extra-questions', 'no-unknown-controls']);
    assert.deepEqual(sent.failedCheckReasons, ['1 extra question field (checkbox)', 'an unexpected control: a checkbox in the dialog body']);
    assert.ok(sent.reason.includes('1 extra question field (checkbox); an unexpected control: a checkbox in the dialog body'));
    assert.equal(sent.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    assert.equal(existsSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE)), true);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }
});

test('LinkedIn one-page stops on changes between review and click, and between checkConnection and pre-click read', (t) => {
  // 1. Phone/dialog changes between fillApply and sendApply
  for (const mutation of ['email', 'phone', 'extra-question']) {
    const { home, jobId } = setupLinkedIn(t);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let tamper = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
      transformHtml: ({ html }) => {
        if (!tamper) return html;
        if (mutation === 'extra-question') {
          return html.replace('<footer>', '<div><input id="_r_c_" type="checkbox"><label for="_r_c_">I agree to Terms</label></div><footer>');
        }
        return html;
      },
      onRead: ({ inputValues, selectedState }) => {
        if (!tamper) return;
        if (mutation === 'email') selectedState.set('_r_11_', ['alex.work@example.com']);
        if (mutation === 'phone') inputValues.set('_r_15_', '0999999999');
      },
    });
    fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.ok(readSendApproval(home, jobId));
    tamper = true;
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped', mutation);
    assert.equal(sent.kind, 'mismatch', mutation);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false, mutation);
    assert.equal(readSendApproval(home, jobId), null, mutation);
  }

  // 2. Dialog changes between checkConnection and second pre-click read
  {
    const { home, jobId } = setupLinkedIn(t);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let tamperOnSecondRead = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
      checkConnection: () => {
        tamperOnSecondRead = true;
        return { ok: true, status: 200 };
      },
      onRead: ({ inputValues }) => {
        if (tamperOnSecondRead) inputValues.set('_r_15_', '0888888888');
      },
    });
    fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
    assert.equal(readSendApproval(home, jobId), null);
  }
});

test('LinkedIn one-page stops with plain reasons across unattended, daily scheduled, and inbox-remote runs', (t) => {
  // 1. Unattended prepare + auto live discovery stop & hold
  {
    const { home, jobId } = setupLinkedIn(t);
    turnOnUnattended(home);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    const autoPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(autoPlan.ready, false);
    const gate = autoPlan.gates.find((g) => g.gate === 'unattended');
    assert.equal(gate.ok, false);
    assert.match(gate.reason, /single Contact info page with no CV step and no Review page/i);
    assert.match(gate.reason, /watched run/i);
  }
  {
    const { home, jobId } = setupLinkedIn(t);
    turnOnUnattended(home);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.held, true);
    assert.match(res.reason, /single Contact info page with no CV step and no Review page/i);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }

  // 2. Daily scheduled run stops on unread live discovery, prepared plan, and schedule-guard
  {
    const { home, jobId } = setupLinkedIn(t);
    const prevSched = process.env.CV_APPLY_SCHEDULED_RUN;
    process.env.CV_APPLY_SCHEDULED_RUN = '1';
    try {
      prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const harness = createFakeLinkedInHarness({
        order: ['one-page'],
        states: { 'one-page': linkedinOnePageRaw },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.match(res.reason, /daily run stops on it/i);
      assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);

      const schedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      assert.equal(schedPlan.ready, false);
      const formGate = schedPlan.gates.find((g) => g.gate === 'form');
      assert.equal(formGate.ok, false);
      assert.match(formGate.reason, /daily run stops on it/i);

      assert.throws(() => assertScheduledFill(home, jobId), /one-page LinkedIn Easy Apply form with no CV step/);
      assert.throws(() => assertScheduledSend(home, jobId, { inboxClaim: null }), /one-page LinkedIn Easy Apply form with no CV step/);
    } finally {
      if (prevSched === undefined) delete process.env.CV_APPLY_SCHEDULED_RUN;
      else process.env.CV_APPLY_SCHEDULED_RUN = prevSched;
    }
  }

  // 3. Remote sending of approved inbox jobs sets canRemoteSend: false and stops
  {
    const { home, jobId } = setupLinkedIn(t);
    const desc = 'Backend Python PostgreSQL AWS Senior Engineer role.';
    updateDocument(home, 'jobs', (doc) => {
      writeJobDescription(home, doc.jobs[jobId], desc, { source: 'detail-page', now: NOW });
      doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
    });
    updateDocument(home, 'config', (config) => {
      enableInboxRemoteSend(config, true, NOW);
    });
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    const verified = verifyInboxApproval(home, jobId, {
      listCvs: { account: { email: LINKEDIN_EMAIL } },
      detail: {
        account: { email: LINKEDIN_EMAIL },
        job: {
          id: 'app-li-one-page',
          externalJobKey: jobId,
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          jobTitle: 'Senior Engineer',
          company: 'Example Labs',
          jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
          workType: 'remote',
          description: desc,
          cvId: 'cv-backend-1',
          cvHasData: true,
          cvVersion: 1,
          cvCurrentVersion: 1,
          selectedAnswerIds: [],
          selectedAnswers: [],
        },
      },
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(verified.valid, true);
    assert.equal(verified.canRemoteSend, false);
    assert.equal(verified.action, 'assisted-send');

    writeInboxDoc(home, {
      schemaVersion: 1,
      entries: {
        [`${LINKEDIN_EMAIL}::${jobId}`]: {
          applicationId: 'app-li-one-page',
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          verifiedApproval: {
            applicationId: 'app-li-one-page',
            revision: 'rev-1',
            accountEmail: LINKEDIN_EMAIL,
            jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
            routeId: jobId,
            cvId: 'cv-backend-1',
            cvVersion: 1,
            answerIds: [],
            materialHash: verified.materialHash,
            remoteSend: true,
            unstoreableForRemote: false,
            verifiedAt: NOW,
          },
        },
      },
    });
    const remotePlan = prepareApply(home, jobId, { inboxRemote: true, now: NOW, timeZone: TZ });
    assert.equal(remotePlan.ready, false);
    const gate = remotePlan.gates.find((g) => g.gate === 'unattended');
    assert.equal(gate.ok, false);
    assert.match(gate.reason, /remote sending for approved inbox jobs stops on it/i);

    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: `https://www.linkedin.com/jobs/view/4000000001/`,
      readFrom: `https://www.linkedin.com/jobs/view/4000000001/`,
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    const remoteReadyPlan = prepareApply(home, jobId, { inboxRemote: true, now: NOW, timeZone: TZ });
    assert.equal(remoteReadyPlan.ready, true);
    const remoteLiveHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageRaw },
    });
    const remoteFillRes = fillApply(home, jobId, { linkedinBrowserFactory: remoteLiveHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(remoteFillRes.outcome, 'stopped');
    assert.match(remoteFillRes.reason, /remote sending for approved inbox jobs stops on it/i);
    assert.equal(remoteLiveHarness.log.some((entry) => entry.op === 'submit'), false);
  }
});

test('LinkedIn exact LARION short-label fixture: full watched flow, real labels, duplicate stops, and watched-only guards', (t) => {
  const jobTermsSentence = 'By applying, you agree to LARION Privacy Policy (https://larion.com/privacy) and recruitment terms.';
  const setupLarionJob = (opts = {}) => {
    const setup = setupLinkedIn(t, opts);
    updateDocument(setup.home, 'jobs', (doc) => {
      doc.jobs[setup.jobId].company = 'LARION';
      writeJobDescription(setup.home, doc.jobs[setup.jobId], `Backend Python PostgreSQL AWS at LARION.\n${jobTermsSentence}`, { source: 'detail-page', now: NOW });
      doc.jobs[setup.jobId].cvDecision = makeFreshDecision(setup.home, doc.jobs[setup.jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
    });
    return setup;
  };

  // 1. Full watched path: dry plan -> discovery -> complete plan -> review -> submit -> confirmation -> no-CV recording
  {
    const { home, jobId } = setupLarionJob();
    const dryPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(dryPlan.ready, true);
    assert.equal(dryPlan.form.known, false);

    const discoveryHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const discovery = fillApply(home, jobId, { linkedinBrowserFactory: discoveryHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(discovery.progress, 'complete');
    assert.equal(discoveryHarness.log.some((entry) => entry.op === 'submit' || entry.op === 'upload' || entry.op === 'select'), false);

    const savedForm = loadForm(home, jobId);
    assert.equal(savedForm.shape, LINKEDIN_ONE_PAGE_SHAPE);
    assert.deepEqual(savedForm.contactLabels, { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.onePageContactOnly, true);
    assert.equal(plan.form.noCv, true);
    assert.equal(plan.fields.some((f) => f.kind === 'file' || f.fieldKey === 'resume'), false);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email')?.label, 'Email');
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-phone')?.label, 'Phone');

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.cvAttached, false);
    assert.equal(filled.noCvNotice, LINKEDIN_ONE_PAGE_NO_CV_NOTICE);
    assert.deepEqual(filled.jobTermsNotices, [jobTermsSentence]);

    const reviewContent = readReviewContent(home, jobId, { now: NOW });
    assert.deepEqual(
      reviewContent.fields.map((row) => ({ fieldKey: row.fieldKey, label: row.label, onScreen: row.onScreen })),
      [
        { fieldKey: 'linkedin-email', label: 'Email', onScreen: 'alex@example.com' },
        { fieldKey: 'linkedin-phone-country', label: 'Phone country code', onScreen: 'Vietnam (+84)' },
        { fieldKey: 'linkedin-phone', label: 'Phone', onScreen: '0123456789' },
      ],
    );

    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
    assert.match(sent.confirmation, /application was sent/i);
    assert.match(sent.screenshot, /confirmation\.png$/);
    assert.equal(fillHarness.log.filter((entry) => entry.op === 'submit').length, 1);

    const appsDoc = readDocument(home, 'applications');
    assert.equal(appsDoc.applications.length, 1);
    assert.equal(appsDoc.applications[0].cvAttached, false);
    const mcpPayload = buildMcpPayload(appsDoc.applications[0], readDocument(home, 'jobs').jobs[jobId]);
    assert.equal(Object.hasOwn(mcpPayload, 'cvId'), false);
  }

  // 2. Real-label messages on LARION fixture (empty Phone, differing Phone, empty Phone country code, missing email option, email choice, post-review tamper)
  for (const scenario of [
    { phone: '+84 999 888 777', countryOnScreen: 'Vietnam (+84)', html: linkedinOnePageLarionRaw, match: /^"Phone" on LinkedIn differs from the confirmed phone number/ },
    { phone: '+84 123 456 789', countryOnScreen: 'Vietnam (+84)', html: linkedinOnePageLarionRaw.replace('value="0123456789"', 'value=""'), match: /^"Phone" on LinkedIn is empty/ },
    { phone: '+84 123 456 789', countryOnScreen: '', html: linkedinOnePageLarionRaw, match: /^"Phone country code" on LinkedIn is empty/ },
  ]) {
    const { home, jobId } = setupLarionJob({ phone: scenario.phone });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': scenario.html },
      countryOnScreen: scenario.countryOnScreen,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, scenario.match);
    assert.equal(harness.log.some((entry) => entry.op === 'fill' || entry.op === 'submit'), false);
  }

  {
    const { home, jobId } = setupLarionJob({ email: 'custom@example.com' });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'unplanned');
    assert.match(res.reason, /None of LinkedIn's "Email" options matches/);
    assert.equal(res.questions[0].label, 'Email');

    const saved = loadForm(home, jobId);
    answerQuestion(home, {
      jobId,
      questionId: saved.fields[0].questionId,
      fieldKey: 'linkedin-email',
      value: 'alex@example.com',
      scope: 'never',
    }, { now: NOW });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email')?.label, 'Email');

    let tamperEmail = false;
    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
      onRead: ({ selectedState }) => {
        if (tamperEmail) selectedState.set('_r_11_', ['alex.work@example.com']);
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');

    // Tamper email before submit -> real label "Email" in checkLinkedInReview mismatch
    tamperEmail = true;
    const sent = sendApply(home, jobId, {
      account: { account: { email: 'custom@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.match(sent.reason, /^"Email" on LinkedIn does not match/);
    assert.equal(fillHarness.log.some((entry) => entry.op === 'submit'), false);
  }

  // 3. Duplicate contact fields stop with mismatch and zero fills/submits on one-page and multi-page Contact info
  for (const dupCase of [
    {
      name: 'one-page duplicate Email',
      order: ['one-page'],
      states: {
        'one-page': linkedinOnePageLarionRaw.replace('<footer>', '<div><label for="_r_dup_e_">Email address*</label><select id="_r_dup_e_"><option value="alex@example.com">alex@example.com</option></select></div><footer>'),
      },
      match: /"Email" and "Email address"/,
    },
    {
      name: 'multi-page duplicate Phone',
      order: ['contact', 'resume', 'review'],
      states: {
        contact: linkedinStates.contact.replace('<footer>', '<div><label for="_r_dup_p_">Phone*</label><input id="_r_dup_p_" type="tel" value="0123456789"></div><footer>'),
      },
      match: /"Mobile phone number" and "Phone"/,
    },
  ]) {
    const { home, jobId } = setupLarionJob();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: dupCase.order,
      states: dupCase.states,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', dupCase.name);
    assert.equal(res.kind, 'mismatch', dupCase.name);
    assert.match(res.reason, dupCase.match, dupCase.name);
    assert.equal(harness.log.some((entry) => entry.op === 'fill' || entry.op === 'select' || entry.op === 'submit'), false, dupCase.name);
  }

  // 4. Watched-only guards stop on LARION short-label fixture
  {
    const { home, jobId } = setupLarionJob();
    turnOnUnattended(home);
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.held, true);
    assert.match(res.reason, /single Contact info page with no CV step and no Review page/i);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }
  {
    const { home, jobId } = setupLarionJob();
    const prevSched = process.env.CV_APPLY_SCHEDULED_RUN;
    process.env.CV_APPLY_SCHEDULED_RUN = '1';
    try {
      prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const harness = createFakeLinkedInHarness({
        order: ['one-page'],
        states: { 'one-page': linkedinOnePageLarionRaw },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.match(res.reason, /daily run stops on it/i);
      assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
    } finally {
      if (prevSched === undefined) delete process.env.CV_APPLY_SCHEDULED_RUN;
      else process.env.CV_APPLY_SCHEDULED_RUN = prevSched;
    }
  }
  {
    const { home, jobId } = setupLarionJob();
    updateDocument(home, 'config', (config) => {
      enableInboxRemoteSend(config, true, NOW);
    });
    const desc = `Backend Python PostgreSQL AWS at LARION.\n${jobTermsSentence}`;
    const verified = verifyInboxApproval(home, jobId, {
      listCvs: { account: { email: LINKEDIN_EMAIL } },
      detail: {
        account: { email: LINKEDIN_EMAIL },
        job: {
          id: 'app-li-larion',
          externalJobKey: jobId,
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          jobTitle: 'Senior Engineer',
          company: 'LARION',
          jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
          workType: 'remote',
          description: desc,
          cvId: 'cv-backend-1',
          cvHasData: true,
          cvVersion: 1,
          cvCurrentVersion: 1,
          selectedAnswerIds: [],
          selectedAnswers: [],
        },
      },
      now: NOW,
      timeZone: TZ,
    });
    writeInboxDoc(home, {
      schemaVersion: 1,
      entries: {
        [`${LINKEDIN_EMAIL}::${jobId}`]: {
          applicationId: 'app-li-larion',
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          verifiedApproval: {
            applicationId: 'app-li-larion',
            revision: 'rev-1',
            accountEmail: LINKEDIN_EMAIL,
            jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
            routeId: jobId,
            cvId: 'cv-backend-1',
            cvVersion: 1,
            answerIds: [],
            materialHash: verified.materialHash,
            remoteSend: true,
            unstoreableForRemote: false,
            verifiedAt: NOW,
          },
        },
      },
    });
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { inboxRemote: true, now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.match(res.reason, /remote sending for approved inbox jobs stops on it/i);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }
});

test('LinkedIn saved Email and Phone question answers: matching pass, differing stop, never-scoped other-job pass, and explicit linkedinEmailChoice', (t) => {
  const seedSavedContactAnswer = (home, { label, value, scope = 'global', jobId = 'greenhouse:9999999' }) => {
    updateDocument(home, 'questions', (doc) => {
      if (!Array.isArray(doc.questions)) doc.questions = [];
      const id = questionIdFor(label);
      let entry = doc.questions.find((item) => item.id === id);
      if (!entry) {
        entry = {
          id,
          text: label,
          normalizedText: label.toLowerCase(),
          category: 'other',
          sensitive: false,
          answers: [],
          createdAt: NOW,
          updatedAt: NOW,
        };
        doc.questions.push(entry);
      }
      entry.answers.push({
        value,
        kind: 'text',
        options: [],
        scope,
        jobId,
        region: null,
        currency: null,
        source: 'manual',
        draftable: false,
        category: 'other',
        savedAt: NOW,
      });
    });
  };

  // 1. Matching saved answers for Email and Phone (local + international) + unrelated scope:never on another job do NOT break LARION end-to-end
  for (const phoneAnswer of ['0123456789', '+84 123 456 789']) {
    const { home, jobId } = setupLinkedIn(t);
    seedSavedContactAnswer(home, { label: 'Email', value: 'alex@example.com', scope: 'global' });
    seedSavedContactAnswer(home, { label: 'Phone', value: phoneAnswer, scope: 'global' });
    seedSavedContactAnswer(home, { label: 'Email', value: 'unrelated@example.com', scope: 'never', jobId: 'greenhouse:8888888' });
    seedSavedContactAnswer(home, { label: 'Phone', value: '0999888777', scope: 'never', jobId: 'greenhouse:8888888' });

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const discHarness = createFakeLinkedInHarness({ order: ['one-page'], states: { 'one-page': linkedinOnePageLarionRaw } });
    const disc = fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(disc.outcome, 'stopped');
    assert.equal(disc.kind, 'read');
    assert.equal(disc.progress, 'complete');

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    const fillHarness = createFakeLinkedInHarness({ order: ['one-page'], states: { 'one-page': linkedinOnePageLarionRaw } });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');

    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
  }

  // 2. Differing saved answer for Email (job-scoped and global) stops with mismatch naming "Email" and zero selects/fills/submits
  for (const scopeCase of [
    { scope: 'never', ownerJobId: 'linkedin:4000000001' },
    { scope: 'global', ownerJobId: 'greenhouse:9999999' },
  ]) {
    const { home, jobId } = setupLinkedIn(t);
    seedSavedContactAnswer(home, { label: 'Email', value: 'other@example.com', scope: scopeCase.scope, jobId: scopeCase.ownerJobId });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, /saved question answer for "Email" differs from the confirmed applicant email/i);
    assert.equal(harness.log.some((entry) => entry.op === 'select' || entry.op === 'fill' || entry.op === 'submit'), false);
  }

  // 3. Differing saved answer for Phone (job-scoped and global) stops with mismatch naming "Phone" and zero fills/submits
  for (const scopeCase of [
    { scope: 'never', ownerJobId: 'linkedin:4000000001' },
    { scope: 'global', ownerJobId: 'greenhouse:9999999' },
  ]) {
    const { home, jobId } = setupLinkedIn(t);
    seedSavedContactAnswer(home, { label: 'Phone', value: '0999888777', scope: scopeCase.scope, jobId: scopeCase.ownerJobId });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, /saved question answer for "Phone" differs from the confirmed phone number/i);
    assert.equal(harness.log.some((entry) => entry.op === 'fill' || entry.op === 'submit'), false);
  }

  // 4. When applicant email is NOT in LinkedIn's options:
  //    - ordinary saved "Email" answer matching an option still stops instead of overriding
  //    - explicit answerQuestion for linkedin-email works end-to-end and names "Email"
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'custom@example.com' });
    seedSavedContactAnswer(home, { label: 'Email', value: 'alex@example.com', scope: 'global', jobId: 'greenhouse:9999999' });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const conflictHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const conflictRes = fillApply(home, jobId, { linkedinBrowserFactory: conflictHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(conflictRes.outcome, 'stopped');
    assert.equal(conflictRes.kind, 'mismatch');
    assert.match(conflictRes.reason, /saved question answer for "Email" differs/i);
    assert.equal(conflictHarness.log.some((entry) => entry.op === 'select' || entry.op === 'submit'), false);
  }
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'custom@example.com' });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const discHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const discRes = fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(discRes.outcome, 'stopped');
    assert.equal(discRes.kind, 'unplanned');
    assert.match(discRes.reason, /"Email" options/);

    const saved = loadForm(home, jobId);
    answerQuestion(home, {
      jobId,
      questionId: saved.fields[0].questionId,
      fieldKey: 'linkedin-email',
      value: 'alex@example.com',
      scope: 'never',
    }, { now: NOW });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email')?.label, 'Email');

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionRaw },
      emailOnScreen: 'alex.work@example.com',
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'linkedin-email')?.label, 'Email');

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'custom@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
  }
});

test('LinkedIn one-page Contact + Resume LARION flow: watched upload/untick/review/send/CV recording and failure/refusal gates', (t) => {
  const jobTermsSentence = 'By applying, you agree to LARION Privacy Policy (https://larion.com/privacy) and recruitment terms.';
  const setupLarionResumeJob = (opts = {}) => {
    const setup = setupLinkedIn(t, opts);
    updateDocument(setup.home, 'jobs', (doc) => {
      doc.jobs[setup.jobId].company = 'LARION';
      writeJobDescription(setup.home, doc.jobs[setup.jobId], `Backend Python PostgreSQL AWS at LARION.\n${jobTermsSentence}`, { source: 'detail-page', now: NOW });
      doc.jobs[setup.jobId].cvDecision = makeFreshDecision(setup.home, doc.jobs[setup.jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
    });
    return setup;
  };
  const completeResumeForm = (home, jobId) => {
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: null, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
  };
  const followBlock = '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03"><div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03"><div><div><div><input id="_r_5g_" tabindex="0" aria-label="Follow LARION to stay up to date with their page" type="checkbox" checked=""><label for="_r_5g_"></label></div></div><div><p>Follow LARION to stay up to date with their page</p></div></div></div></div>';

  // 1. Full watched path: dry plan -> discovery -> complete plan -> fill (upload + untick + review) -> send -> CV recorded
  {
    const { home, jobId } = setupLarionResumeJob();
    const dryPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(dryPlan.ready, true);
    assert.equal(dryPlan.form.known, false);

    const discoveryHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const discovery = fillApply(home, jobId, { linkedinBrowserFactory: discoveryHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(discovery.progress, 'complete');
    assert.match(discovery.reason, /Contact info and Resume, no Review page/);
    assert.equal(discoveryHarness.log.some((entry) => entry.op === 'upload' || entry.op === 'uncheck' || entry.op === 'submit'), false);

    const savedForm = loadForm(home, jobId);
    assert.equal(savedForm.shape, LINKEDIN_ONE_PAGE_RESUME_SHAPE);
    assert.deepEqual(savedForm.contactLabels, { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.shape, LINKEDIN_ONE_PAGE_RESUME_SHAPE);
    assert.equal(plan.form.onePageWithResume, true);
    assert.equal(Object.hasOwn(plan.form, 'noCv'), false);
    assert.equal(Object.hasOwn(plan.form, 'noCvNotice'), false);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'resume')?.value, plan.pdf.name);

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.cvAttached, true);
    assert.equal(Object.hasOwn(filled, 'noCvNotice'), false);
    assert.equal(filled.cv.attached, true);
    assert.equal(filled.cv.pdf, plan.pdf.name);
    assert.deepEqual(filled.jobTermsNotices, [jobTermsSentence]);
    assert.ok(filled.note.includes(plan.pdf.name));
    assert.equal(filled.note.includes(LINKEDIN_ONE_PAGE_NO_CV_NOTICE), false);
    assert.equal(fillHarness.log.filter((entry) => entry.op === 'upload').length, 1);
    assert.equal(fillHarness.log.filter((entry) => entry.op === 'uncheck').length, 1);

    const reviewContent = readReviewContent(home, jobId, { now: NOW });
    assert.equal(reviewContent.cvAttached, true);
    assert.equal(reviewContent.cv.attached, true);
    assert.equal(reviewContent.cv.pdf, plan.pdf.name);
    assert.deepEqual(
      reviewContent.fields.map((row) => ({ fieldKey: row.fieldKey, label: row.label, onScreen: row.onScreen })),
      [
        { fieldKey: 'resume', label: 'Resume', onScreen: plan.pdf.name },
        { fieldKey: 'linkedin-email', label: 'Email', onScreen: 'alex@example.com' },
        { fieldKey: 'linkedin-phone-country', label: 'Phone country code', onScreen: 'Vietnam (+84)' },
        { fieldKey: 'linkedin-phone', label: 'Phone', onScreen: '0123456789' },
      ],
    );

    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
    assert.match(sent.confirmation, /application was sent/i);
    assert.equal(fillHarness.log.filter((entry) => entry.op === 'submit').length, 1);

    const appsDoc = readDocument(home, 'applications');
    assert.equal(appsDoc.applications.length, 1);
    assert.equal(Object.hasOwn(appsDoc.applications[0], 'cvAttached'), false);
    assert.equal(appsDoc.applications[0].cvId, 'cv-backend-1');
    assert.equal(appsDoc.applications[0].cvTitle, 'Backend CV');
    assert.equal(appsDoc.applications[0].pdfSha256, plan.pdf.sha256);
    const mcpPayload = buildMcpPayload(appsDoc.applications[0], readDocument(home, 'jobs').jobs[jobId]);
    assert.equal(mcpPayload.cvId, 'cv-backend-1');
  }

  // 2. Optional absent Follow checkbox succeeds end-to-end
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const noFollowHtml = linkedinOnePageLarionResumeRaw.replace(followBlock, '');
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': noFollowHtml },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.cvAttached, true);
    assert.equal(harness.log.some((entry) => entry.op === 'uncheck'), false);
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
  }

  // 3. Upload failures: no file input, LinkedIn error after upload, uploaded row never appears
  for (const uploadFailCase of [
    {
      name: 'uploadTargets 0',
      hooks: { uploadTargets: 0 },
      reasonRe: /opened no file input/i,
    },
    {
      name: 'error after upload',
      hooks: {
        transformHtml: ({ html, uploaded }) => (uploaded
          ? html.replace('</fieldset>', '</fieldset><div id="error-message-_r_16_" role="alert">Please upload a smaller file</div>')
          : html),
      },
      reasonRe: /did not accept the CV file/i,
    },
    {
      name: 'uploaded row never appears',
      hooks: {
        states: {
          'one-page': linkedinOnePageLarionResumeRaw.replace(
            '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>',
            '<div id="easyApplyUploadedResumeRef" data-no-inject="1" componentkey="easyApplyUploadedResumeRef"></div>',
          ),
        },
      },
      reasonRe: /did not show the uploaded CV as the chosen resume/i,
    },
  ]) {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      ...uploadFailCase.hooks,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', uploadFailCase.name);
    assert.equal(res.kind, 'upload', uploadFailCase.name);
    assert.match(res.reason, uploadFailCase.reasonRe, uploadFailCase.name);
    assert.equal(existsSync(join(submissionDir(home, jobId), SEND_APPROVAL_FILE)), false, uploadFailCase.name);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false, uploadFailCase.name);
  }

  // 4a. Same-named older resume stays checked during fill (both with unticked upload slot row and empty upload slot)
  for (const sameNameCase of [
    {
      name: 'unticked upload slot row',
      transformHtml: ({ html, uploaded, checkedState }) => {
        if (uploaded) {
          checkedState.set('_r_1a_', true);
          checkedState.set('_r_uploaded_', false);
        }
        return html;
      },
    },
    {
      name: 'empty upload slot with same-named older row checked',
      htmlMutate: (raw) => raw.replace(
        '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>',
        '<div id="easyApplyUploadedResumeRef" data-no-inject="1" componentkey="easyApplyUploadedResumeRef"></div>',
      ),
    },
  ]) {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const baseSameName = linkedinOnePageLarionResumeRaw.replaceAll('Alex_Example_Resume.pdf', plan.pdf.name);
    const sameNameHtml = sameNameCase.htmlMutate ? sameNameCase.htmlMutate(baseSameName) : baseSameName;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': sameNameHtml },
      ...sameNameCase,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped', sameNameCase.name);
    assert.equal(res.kind, 'upload', sameNameCase.name);
    assert.equal(existsSync(join(submissionDir(home, jobId), SEND_APPROVAL_FILE)), false, sameNameCase.name);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false, sameNameCase.name);
  }

  // 4b. Post-review tamper switching radio from uploaded row to same-named older saved resume invalidates approval
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const sameNameHtml = linkedinOnePageLarionResumeRaw.replaceAll('Alex_Example_Resume.pdf', plan.pdf.name);
    let tamperRadio = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': sameNameHtml },
      transformHtml: ({ html, checkedState }) => {
        if (tamperRadio) {
          checkedState.set('_r_1a_', true);
          checkedState.set('_r_uploaded_', false);
        }
        return html;
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true);

    tamperRadio = true;
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped');
    assert.ok(sent.kind === 'upload' || sent.kind === 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }

  // 5. Follow cannot be unticked
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      onRead: ({ checkedState }) => {
        checkedState.set('_r_5g_', true);
      },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, /still ticks "Follow"/);
    assert.equal(existsSync(join(submissionDir(home, jobId), SEND_APPROVAL_FILE)), false);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }

  // 6a. Extra question or consent box on discovery/fill refuses with failedChecks + outline, zero uploads/submits
  for (const unsafeHtml of [
    linkedinOnePageLarionResumeRaw.replace('<footer>', '<div><label for="_r_city_">City*</label><input id="_r_city_" type="text" value="HCMC"></div><footer>'),
    linkedinOnePageLarionResumeRaw.replace('<footer>', '<div><input id="_r_consent_" type="checkbox"><label for="_r_consent_">I agree</label></div><footer>'),
  ]) {
    const { home, jobId } = setupLarionResumeJob();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': unsafeHtml },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.ok(res.failedChecks.includes('no-extra-questions') || res.failedChecks.includes('no-unknown-controls'));
    assert.equal(res.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    assert.equal(existsSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE)), true);
    assert.equal(harness.log.some((entry) => entry.op === 'upload' || entry.op === 'submit'), false);
  }

  // 6b. Consent box tampered onto page before sendApply refuses and invalidates approval
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let tamperConsent = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html }) => (tamperConsent
        ? html.replace('<footer>', '<div><input id="_r_consent_" type="checkbox"><label for="_r_consent_">I agree</label></div><footer>')
        : html),
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true);

    tamperConsent = true;
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.equal(existsSync(approvalPath), false);
    assert.equal(harness.log.some((entry) => entry.op === 'submit'), false);
  }

  // 7. Prepared one-page-contact-resume changing to multi-page stops on page 0 without advancing or uploading
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['contact', 'resume', 'questions', 'review'],
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.equal(harness.log.some((entry) => entry.op === 'press' && entry.action === 'advance'), false);
    assert.equal(harness.log.some((entry) => entry.op === 'upload' || entry.op === 'submit'), false);
  }

  // 8. Unattended, daily scheduled (including assertScheduledFill / assertScheduledSend), and inbox-remote refusals
  {
    const { home, jobId } = setupLarionResumeJob();
    turnOnUnattended(home);
    completeResumeForm(home, jobId);
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    const gate = plan.gates.find((g) => g.gate === 'unattended');
    assert.equal(gate.ok, false);
    assert.match(gate.reason, /single page with no Review page/i);
    assert.equal(/with no CV step/i.test(gate.reason), false);

    // Live unattended stop when saved form was multi-page
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.held, true);
    assert.match(res.reason, /single page with no Review page/i);
    assert.equal(/with no CV step/i.test(res.reason), false);
    assert.equal(harness.log.some((entry) => entry.op === 'upload' || entry.op === 'submit'), false);
  }
  {
    const { home, jobId } = setupLarionResumeJob();
    completeResumeForm(home, jobId);
    const prevSched = process.env.CV_APPLY_SCHEDULED_RUN;
    process.env.CV_APPLY_SCHEDULED_RUN = '1';
    try {
      const schedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      assert.equal(schedPlan.ready, false);
      const formGate = schedPlan.gates.find((g) => g.gate === 'form');
      assert.equal(formGate.ok, false);
      assert.match(formGate.reason, /single page with no Review page/i);
      assert.equal(/with no CV step/i.test(formGate.reason), false);

      assert.throws(() => assertScheduledFill(home, jobId), /no Review page/i);
      assert.throws(() => assertScheduledSend(home, jobId, {}), /no Review page/i);
    } finally {
      if (prevSched === undefined) delete process.env.CV_APPLY_SCHEDULED_RUN;
      else process.env.CV_APPLY_SCHEDULED_RUN = prevSched;
    }
  }
  {
    const { home, jobId } = setupLarionResumeJob();
    updateDocument(home, 'config', (config) => {
      enableInboxRemoteSend(config, true, NOW);
    });
    completeResumeForm(home, jobId);
    const desc = `Backend Python PostgreSQL AWS at LARION.\n${jobTermsSentence}`;
    const verified = verifyInboxApproval(home, jobId, {
      listCvs: { account: { email: LINKEDIN_EMAIL } },
      detail: {
        account: { email: LINKEDIN_EMAIL },
        job: {
          id: 'app-li-larion-resume',
          externalJobKey: jobId,
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          jobTitle: 'Senior Engineer',
          company: 'LARION',
          jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
          workType: 'remote',
          description: desc,
          cvId: 'cv-backend-1',
          cvHasData: true,
          cvVersion: 1,
          cvCurrentVersion: 1,
          selectedAnswerIds: [],
          selectedAnswers: [],
        },
      },
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(verified.canRemoteSend, false);
    writeInboxDoc(home, {
      schemaVersion: 1,
      entries: {
        [`${LINKEDIN_EMAIL}::${jobId}`]: {
          applicationId: 'app-li-larion-resume',
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          verifiedApproval: {
            applicationId: 'app-li-larion-resume',
            revision: 'rev-1',
            accountEmail: LINKEDIN_EMAIL,
            jobUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
            routeId: jobId,
            cvId: 'cv-backend-1',
            cvVersion: 1,
            answerIds: [],
            materialHash: verified.materialHash,
            remoteSend: true,
            unstoreableForRemote: false,
            verifiedAt: NOW,
          },
        },
      },
    });
    const remotePlan = prepareApply(home, jobId, { inboxRemote: true, now: NOW, timeZone: TZ });
    assert.equal(remotePlan.ready, false);
    const gate = remotePlan.gates.find((g) => g.gate === 'unattended');
    assert.equal(gate.ok, false);
    assert.match(gate.reason, /single page with no Review page/i);
    assert.equal(/with no CV step/i.test(gate.reason), false);

    // Live inbox-remote stop when saved form was multi-page
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { inboxRemote: true, now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.match(res.reason, /single page with no Review page/i);
    assert.equal(/with no CV step/i.test(res.reason), false);
    assert.equal(harness.log.some((entry) => entry.op === 'upload' || entry.op === 'submit'), false);
  }
});

test('LinkedIn one-page Contact + Resume post-upload notice handling: transient wait, persistent notice, post-approval disappearance, strict refusals, and 25-row stop outline', (t) => {
  const setupLarionResumePrepared = () => {
    const setup = setupLinkedIn(t);
    updateDocument(setup.home, 'jobs', (doc) => {
      doc.jobs[setup.jobId].company = 'LARION';
      writeJobDescription(setup.home, doc.jobs[setup.jobId], 'Backend Python PostgreSQL AWS at LARION.', { source: 'detail-page', now: NOW });
      doc.jobs[setup.jobId].cvDecision = makeFreshDecision(setup.home, doc.jobs[setup.jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
    });
    saveForm(setup.home, setup.jobId, {
      jobId: setup.jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: null, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(setup.home, setup.jobId, { now: NOW, timeZone: TZ });
    return setup;
  };

  const replaceToastSection = (html, nextSection) =>
    html.replace('<section><h2 data-testid="toasts-title">0 notifications</h2></section>', nextSection);

  // 1a. Non-matching detached button appears right after upload, disappears after 3 polls -> waits without clicking, reaches review and send
  {
    const { home, jobId } = setupLarionResumePrepared();
    let postUploadReads = 0;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html, uploaded }) => {
        if (!uploaded) return html;
        postUploadReads += 1;
        if (postUploadReads <= 4) {
          return replaceToastSection(
            html,
            '<section><h2 data-testid="toasts-title">1 notification</h2><div><button type="button" aria-label="Transient close">×</button></div></section>',
          );
        }
        return html;
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.deepEqual(
      harness.log.filter((e) => e.op === 'press').map((e) => e.action),
      ['open', 'upload-button'],
    );
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
  }

  // 1b. Detached button that does NOT disappear within limits.uploadNoticeMs stops with no-unknown-controls and saves outline
  {
    const { home, jobId } = setupLarionResumePrepared();
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html, uploaded }) => (uploaded
        ? replaceToastSection(
            html,
            '<section><h2 data-testid="toasts-title">1 notification</h2><div><button type="button" aria-label="Stuck transient">×</button></div></section>',
          )
        : html),
    });
    const stopped = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: { ...FAST_LIMITS, uploadNoticeMs: 3, pollMs: 1 },
      random: () => 0,
    });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'mismatch');
    assert.deepEqual(stopped.failedChecks, ['no-unknown-controls']);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);
    const outlineDoc = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
    assert.equal(JSON.stringify(outlineDoc.tree).includes('"unknownControl":"button"'), true);
  }

  // 2. Persistent "Resume uploaded successfully" toast with safe close button stays through fill, screenshots, and send without being clicked
  {
    const { home, jobId } = setupLarionResumePrepared();
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html, uploaded }) => (uploaded
        ? replaceToastSection(
            html,
            '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert"><p>Resume uploaded successfully</p><button type="button" aria-label="Dismiss notification">×</button></div></section>',
          )
        : html),
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent');
    assert.deepEqual(
      harness.log.filter((e) => e.op === 'press').map((e) => e.action),
      ['open', 'upload-button'],
    );
  }

  // 3. Notice disappears after approval (dialog-level toast, inline [data-sdui-screen], and mid-send between checkConnection and final read); real change still invalidates approval
  for (const placement of ['dialog-toast', 'inline-sdui', 'mid-send-disappear']) {
    const { home, jobId } = setupLarionResumePrepared();
    let showNotice = true;
    const injectNotice = (html) => {
      if (!showNotice) return html;
      if (placement === 'inline-sdui') {
        return html.replace(
          '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
          '<div role="alert">Resume uploaded successfully<button type="button" aria-label="Dismiss">×</button></div><div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
        );
      }
      return replaceToastSection(
        html,
        '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully<button type="button" aria-label="Dismiss">×</button></div></section>',
      );
    };
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html, uploaded }) => (uploaded ? injectNotice(html) : html),
      checkConnection: () => {
        if (placement === 'mid-send-disappear') showNotice = false;
        return { ok: true, status: 200 };
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review', placement);
    if (placement !== 'mid-send-disappear') {
      showNotice = false;
    }
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'sent', placement);
  }

  for (const tamperKind of ['extra-text', 'follow-reticked']) {
    const { home, jobId } = setupLarionResumePrepared();
    let tamper = false;
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html, uploaded, checkedState }) => {
        let next = uploaded
          ? replaceToastSection(
              html,
              '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully<button type="button">×</button></div></section>',
            )
          : html;
        if (tamper) {
          if (tamperKind === 'extra-text') {
            next = next.replace('<footer>', '<p>Unexpected added terms</p><footer>');
          } else {
            checkedState.set('_r_5g_', true);
          }
        }
        return next;
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review', tamperKind);
    const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
    assert.equal(existsSync(approvalPath), true, tamperKind);
    tamper = true;
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped', tamperKind);
    assert.equal(sent.kind, 'mismatch', tamperKind);
    assert.equal(existsSync(approvalPath), false, tamperKind);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false, tamperKind);
  }

  // 4 & 5. Second unknown button OR notice with other text (both during fillApply after upload and before sendApply)
  for (const badCase of [
    {
      name: 'second unknown button alongside valid notice',
      mutate: (html) =>
        replaceToastSection(
          html,
          '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully<button type="button">×</button></div></section>',
        ).replace('<footer>', '<button type="button">Extra</button><footer>'),
    },
    {
      name: 'notice with Profile updated text',
      mutate: (html) =>
        replaceToastSection(
          html,
          '<section><h2 data-testid="toasts-title">1 notification</h2><div role="status">Profile updated<button type="button">×</button></div></section>',
        ),
    },
    {
      name: 'notice with extra terms text',
      mutate: (html) =>
        replaceToastSection(
          html,
          '<section><h2 data-testid="toasts-title">1 notification</h2><div role="status">Resume uploaded successfully. Please accept terms.<button type="button">×</button></div></section>',
        ),
    },
  ]) {
    // During fillApply
    {
      const { home, jobId } = setupLarionResumePrepared();
      const harness = createFakeLinkedInHarness({
        order: ['one-page'],
        states: { 'one-page': linkedinOnePageLarionResumeRaw },
        transformHtml: ({ html, uploaded }) => (uploaded ? badCase.mutate(html) : html),
      });
      const stopped = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(stopped.outcome, 'stopped', `${badCase.name} (fill)`);
      assert.equal(stopped.kind, 'mismatch', `${badCase.name} (fill)`);
      assert.deepEqual(stopped.failedChecks, ['no-unknown-controls'], `${badCase.name} (fill)`);
      assert.equal(harness.log.some((e) => e.op === 'submit'), false, `${badCase.name} (fill)`);
      const outlineDoc = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(JSON.stringify(outlineDoc.tree).includes('"unknownControl":"button"'), true, `${badCase.name} (fill)`);
    }

    // Before sendApply
    {
      const { home, jobId } = setupLarionResumePrepared();
      let injectBeforeSend = false;
      const harness = createFakeLinkedInHarness({
        order: ['one-page'],
        states: { 'one-page': linkedinOnePageLarionResumeRaw },
        transformHtml: ({ html }) => (injectBeforeSend ? badCase.mutate(html) : html),
      });
      const filled = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(filled.outcome, 'review', `${badCase.name} (send)`);
      const approvalPath = join(submissionDir(home, jobId), SEND_APPROVAL_FILE);
      assert.equal(existsSync(approvalPath), true, `${badCase.name} (send)`);
      injectBeforeSend = true;
      const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(sent.outcome, 'stopped', `${badCase.name} (send)`);
      assert.equal(sent.kind, 'mismatch', `${badCase.name} (send)`);
      assert.deepEqual(sent.failedChecks, ['no-unknown-controls'], `${badCase.name} (send)`);
      assert.equal(existsSync(approvalPath), false, `${badCase.name} (send)`);
      assert.equal(harness.log.some((e) => e.op === 'submit'), false, `${badCase.name} (send)`);
      const outlineDoc = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(JSON.stringify(outlineDoc.tree).includes('"unknownControl":"button"'), true, `${badCase.name} (send)`);
    }
  }

  // 6. Stop outline with 25 saved resume rows collapses repeated rows and preserves trailing unexpected button + ancestors + siblings without PII/URLs
  {
    const { home, jobId } = setupLarionResumePrepared();
    const makeSavedRow = (idx) =>
      `<div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Secret_Saved_${idx}.pdf</span></p><p>12/1/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SECRET_${idx}" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_saved_${idx}_" aria-label="Secret_Saved_${idx}.pdf" tabindex="0" type="radio" name="radio-group-_r_16_"${idx === 1 ? ' checked=""' : ''}><label for="_r_saved_${idx}_"></label></div></div></div>`;
    const rows25Html = Array.from({ length: 25 }, (_, i) => makeSavedRow(i + 1)).join('');
    const base25Html = linkedinOnePageLarionResumeRaw.replace(
      /<fieldset[\s\S]*?<\/fieldset>/,
      `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div><div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>${rows25Html}</div></fieldset>`,
    );
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': base25Html },
      transformHtml: ({ html, uploaded, checkedState }) => {
        if (uploaded) {
          checkedState.set('_r_saved_1_', false);
          return replaceToastSection(
            html,
            '<section><h2 data-testid="toasts-title">1 notification</h2><div role="status"><button type="button">Unexpected Toast Button</button></div></section>',
          );
        }
        return html;
      },
    });
    const stopped = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'mismatch');
    assert.deepEqual(stopped.failedChecks, ['no-unknown-controls']);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);

    const outlineRaw = readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8');
    for (const forbidden of ['Secret_Saved_', 'SECRET_', 'Unexpected Toast Button', 'alex@example.com', 'https://']) {
      assert.equal(outlineRaw.includes(forbidden), false, `outline must not leak "${forbidden}"`);
    }
    const outlineDoc = JSON.parse(outlineRaw);
    assert.equal(outlineDoc.truncated, false);
    const flat = [];
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      flat.push(node);
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(outlineDoc.tree);
    assert.deepEqual(
      flat.filter((n) => typeof n.collapsedResumeRows === 'number').map((n) => n.collapsedResumeRows),
      [24],
    );
    assert.equal(flat.some((n) => n.tag === 'button' && n.unknownControl === 'button'), true);
    assert.equal(
      flat.some((n) => n.tag === 'section' && Array.isArray(n.children) && n.children.some((c) => c.tag === 'h2') && n.children.some((c) => c.role === 'status')),
      true,
    );
  }
});

test('LinkedIn stops write mode-0600 dialog-outline.json with kind, sanitized reason, and followCheckbox priority while read leaves none', (t) => {
  const setupLarionPrepared = () => {
    const setup = setupLinkedIn(t);
    updateDocument(setup.home, 'jobs', (doc) => {
      doc.jobs[setup.jobId].company = 'LARION';
      writeJobDescription(setup.home, doc.jobs[setup.jobId], 'Backend Python PostgreSQL AWS at LARION.', { source: 'detail-page', now: NOW });
      doc.jobs[setup.jobId].cvDecision = makeFreshDecision(setup.home, doc.jobs[setup.jobId], { cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 85 });
    });
    saveForm(setup.home, setup.jobId, {
      jobId: setup.jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: null, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(setup.home, setup.jobId, { now: NOW, timeZone: TZ });
    return setup;
  };

  // 1. Normal read discovery writes no dialog-outline.json
  {
    const { home, jobId } = setupLinkedIn(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRead = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'read');
    assert.equal(res.dialogOutlineFile, undefined);
    assert.equal(existsSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE)), false);
  }

  // 2. Refused Follow uncheck writes mode-0600 dialog-outline.json with kind='refused', reason, and followCheckbox even with 25 resume rows
  {
    const { home, jobId } = setupLarionPrepared();
    const makeSavedRow = (idx) =>
      `<div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Secret_Saved_${idx}.pdf</span></p><p>12/1/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SECRET_${idx}" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_saved_${idx}_" aria-label="Secret_Saved_${idx}.pdf" tabindex="0" type="radio" name="radio-group-_r_16_"${idx === 1 ? ' checked=""' : ''}><label for="_r_saved_${idx}_"></label></div></div></div>`;
    const rows25Html = Array.from({ length: 25 }, (_, i) => makeSavedRow(i + 1)).join('');
    const html25 = linkedinOnePageLarionResumeRaw.replace(
      /<fieldset[\s\S]*?<\/fieldset>/,
      `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div><div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>${rows25Html}</div></fieldset>`,
    );
    const harness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': html25 },
    });
    const refusingFactory = (opts) => {
      const api = harness.factory(opts);
      return {
        ...api,
        uncheck() {
          throw new FormStop('refused', 'cv-apply refused to uncheck: the target is hidden.');
        },
      };
    };
    const res = fillApply(home, jobId, { linkedinBrowserFactory: refusingFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'refused');
    assert.equal(res.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    assert.equal(harness.log.some((e) => e.op === 'submit'), false);

    const outlinePath = join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE);
    assert.equal(existsSync(outlinePath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(outlinePath).mode & 0o777, 0o600);
    }
    const rawOutline = readFileSync(outlinePath, 'utf8');
    for (const forbidden of ['alex@example.com', '0123456789', 'Alex Example', 'Secret_Saved_', 'https://']) {
      assert.equal(rawOutline.includes(forbidden), false, `outline leaked "${forbidden}"`);
    }
    const outlineDoc = JSON.parse(rawOutline);
    assert.equal(outlineDoc.kind, 'refused');
    assert.equal(outlineDoc.reason, 'cv-apply refused to uncheck: the target is hidden.');
    assert.equal(JSON.stringify(outlineDoc.tree).includes('"followCheckbox":true'), true);
  }

  // 3. Upload stop, PII/URL scrubbing in stop reason, Follow disappearance on re-read, and send-step refusal all write sanitized dialog-outline.json
  {
    const { home, jobId } = setupLarionPrepared();
    const hUpload = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      uploadTargets: 0,
    });
    const resUpload = fillApply(home, jobId, { linkedinBrowserFactory: hUpload.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resUpload.kind, 'upload');
    assert.equal(resUpload.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    const uploadOutline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
    assert.equal(uploadOutline.kind, 'upload');
    assert.match(uploadOutline.reason, /Upload resume button opened no file input/);
    assert.ok(uploadOutline.tree);
  }

  {
    const { home, jobId } = setupLarionPrepared();
    const hPii = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const piiFactory = (opts) => {
      const api = hPii.factory(opts);
      return {
        ...api,
        uncheck() {
          throw new FormStop('mismatch', 'Error for Alex Example (alex@example.com, +84 123 456 789, other@secret.org) at https://evil.example/cb?token=cvk_secret');
        },
      };
    };
    const resPii = fillApply(home, jobId, { linkedinBrowserFactory: piiFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resPii.kind, 'mismatch');
    assert.equal(resPii.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    const rawPii = readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8');
    for (const forbidden of ['Alex Example', 'alex@example.com', '+84 123 456 789', 'other@secret.org', 'https://evil.example', 'cvk_secret']) {
      assert.equal(rawPii.includes(forbidden), false, `scrubbed outline must not contain "${forbidden}"`);
    }
    const parsedPii = JSON.parse(rawPii);
    assert.equal(parsedPii.kind, 'mismatch');
    assert.ok(parsedPii.reason.includes('[url]'));
    assert.ok(parsedPii.reason.includes('[email]'));
  }

  {
    const { home, jobId } = setupLarionPrepared();
    let uncheckCalled = false;
    const hDisappear = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
      transformHtml: ({ html }) => (uncheckCalled
        ? html.replace(/<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">[\s\S]*?<\/div><\/div><\/div><\/div>(?=<div><div><hr role="presentation"><footer>)/, '')
        : html),
    });
    const trackFactory = (opts) => {
      const api = hDisappear.factory(opts);
      return {
        ...api,
        uncheck(ref) {
          uncheckCalled = true;
          return api.uncheck(ref);
        },
      };
    };
    const resDisappear = fillApply(home, jobId, { linkedinBrowserFactory: trackFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resDisappear.outcome, 'stopped');
    assert.equal(resDisappear.kind, 'mismatch');
    assert.match(resDisappear.reason, /still ticks "Follow"/);
    assert.equal(resDisappear.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    const disappearOutline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
    assert.equal(disappearOutline.kind, 'mismatch');
  }

  {
    const { home, jobId } = setupLarionPrepared();
    const hSendRefuse = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': linkedinOnePageLarionResumeRaw },
    });
    const sendRefuseFactory = (opts) => {
      const api = hSendRefuse.factory(opts);
      return {
        ...api,
        submit() {
          throw new FormStop('refused', 'cv-apply refused to submit for alex@example.com at https://evil.example/stop');
        },
      };
    };
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: sendRefuseFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: sendRefuseFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'refused');
    assert.equal(sent.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    const rawSendOutline = readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8');
    assert.equal(rawSendOutline.includes('alex@example.com'), false);
    assert.equal(rawSendOutline.includes('https://'), false);
    const sendOutline = JSON.parse(rawSendOutline);
    assert.equal(sendOutline.kind, 'refused');
    assert.ok(sendOutline.tree);
  }
});

test('LinkedIn multi-page radio, multi-choice checkbox, and single checkbox questions skip already-matching controls and prove state on re-read', (t) => {
  const questionsHtml = `
    <dialog data-testid="dialog" aria-labelledby="dialog-header" open="">
      <button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span></span></button>
      <div>
        <header id="dialog-header"><h2>Apply to Example Labs</h2></header>
        <div data-testid="dialog-content">
          <div data-sdui-screen="com.linkedin.sdui.flagshipnav.jobs.easyapply.EasyApply">
            <div>
              <div id="prog">75 percent complete</div>
              <p componentkey="sduiA11y_screenStart">3/4 pages</p>
              <div data-testid="lazy-column" data-component-type="LazyColumn">
                <div>
                  <p>Additional Questions</p>
                  <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_91000001">
                    <p>Already matching radio?*</p>
                    <fieldset role="radiogroup">
                      <div><input id="_r_q1_yes_" type="radio" checked="" name="rg_q1"><label for="_r_q1_yes_"></label><p>Yes</p></div>
                      <div><input id="_r_q1_no_" type="radio" name="rg_q1"><label for="_r_q1_no_"></label><p>No</p></div>
                    </fieldset>
                  </div>
                  <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_91000002">
                    <p>Needs switch radio?*</p>
                    <fieldset role="radiogroup">
                      <div><input id="_r_q2_yes_" type="radio" name="rg_q2"><label for="_r_q2_yes_"></label><p>Yes</p></div>
                      <div><input id="_r_q2_no_" type="radio" checked="" name="rg_q2"><label for="_r_q2_no_"></label><p>No</p></div>
                    </fieldset>
                  </div>
                  <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_91000003">
                    <p>Preferred work tools?*</p>
                    <fieldset>
                      <div><input id="_r_q3_a_" type="checkbox" checked=""><label for="_r_q3_a_"></label><p>Git</p></div>
                      <div><input id="_r_q3_b_" type="checkbox" checked=""><label for="_r_q3_b_"></label><p>Jira</p></div>
                      <div><input id="_r_q3_c_" type="checkbox"><label for="_r_q3_c_"></label><p>Docker</p></div>
                    </fieldset>
                  </div>
                  <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_91000004">
                    <input id="_r_q4_cb_" type="checkbox" checked=""><label for="_r_q4_cb_">Can start immediately?</label>
                  </div>
                </div>
              </div>
              <footer><button type="button"><span><span>Review</span></span></button></footer>
            </div>
          </div>
        </div>
      </div>
      <section><h2 data-testid="toasts-title">0 notifications</h2></section>
    </dialog>
  `;
  const reviewHtml = linkedinStates.review.replace(
    '<div><p>Have you completed the following level of education: Bachelor\'s Degree?</p><p>Yes</p></div><div><p>How many years of work experience do you have with React.js?</p><p>6</p></div><div><p>How many years of work experience do you have with Swift (Programming Language)?</p><p>1</p></div>',
    '<div><p>Already matching radio?</p><p>Yes</p></div>',
  );

  const { home, jobId } = setupLinkedIn(t);
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hRead = createFakeLinkedInHarness({
    order: ['contact', 'resume', 'questions', 'review'],
    states: { questions: questionsHtml, review: reviewHtml },
  });
  const readRes = fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(readRes.kind, 'unplanned');

  const form = loadForm(home, jobId);
  for (const [key, value] of [
    ['li-91000001', 'Yes'],
    ['li-91000002', 'Yes'],
    ['li-91000003', ['Git', 'Docker']],
    ['li-91000004', true],
  ]) {
    answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === key).questionId, value, scope: 'never' }, { now: NOW });
  }
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));

  const touchedIds = [];
  const hFill = createFakeLinkedInHarness({
    order: ['contact', 'resume', 'questions', 'review'],
    states: { questions: questionsHtml, review: reviewHtml },
  });
  const wrapFactory = (opts) => {
    const api = hFill.factory(opts);
    return {
      ...api,
      check(ref) {
        touchedIds.push({ op: 'check', ref });
        return api.check(ref);
      },
      uncheck(ref) {
        touchedIds.push({ op: 'uncheck', ref });
        return api.uncheck(ref);
      },
    };
  };
  const fillRes = fillApply(home, jobId, { linkedinBrowserFactory: wrapFactory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(fillRes.outcome, 'review');

  // Expect exactly 3 question toggles (q2 Yes check, q3 Jira uncheck, q3 Docker check) + 1 Follow uncheck on review = 4 total
  assert.equal(touchedIds.filter((e) => e.op === 'check').length, 2);
  assert.equal(touchedIds.filter((e) => e.op === 'uncheck').length, 2);
});

test('site block classification and Greenhouse/Lever/Ashby stops pause only that site while keeping assisted fill check open', (t) => {
  // 1. classifySiteBlock, pageStop (ignores job description text when form.found === true), and submitOutcome
  assert.equal(classifySiteBlock('429 Too Many Requests'), 'limit');
  assert.equal(classifySiteBlock('Sorry, you have been blocked'), 'restriction');
  assert.equal(classifySiteBlock('Automated tools detected'), 'automation-warning');
  assert.equal(classifySiteBlock('You are moving too fast, slow down'), 'speed');
  assert.equal(classifySiteBlock('Unusual activity detected'), 'unusual-activity');
  assert.equal(classifySiteBlock('Security verification required'), 'verification');
  assert.equal(classifySiteBlock('Just a moment... Verify you are human'), 'captcha');

  const ghPage = formPage({ source: 'greenhouse', sourceId: '4012345', board: 'examplecorp', url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345' });
  const formWithDescBlock = validateSnapshot({
    url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    form: { found: true, id: 'application_form' },
    submit: { present: true, visible: true, disabled: false, text: 'Submit' },
    text: 'This security verification team prevents bot detected incidents and rate limiting.',
    headings: ['Backend Engineer'],
    alerts: [],
    dialogs: [],
  });
  assert.equal(pageStop(formWithDescBlock, ghPage), null);

  const blockBanner = validateSnapshot({
    url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    form: { found: false, id: '' },
    headings: ['429 Too Many Requests'],
    alerts: [],
    dialogs: [],
    text: 'Too many requests, please wait before trying again.',
  });
  const ghBlockStop = pageStop(blockBanner, ghPage);
  assert.equal(ghBlockStop?.kind, 'limit');
  assert.equal(ghBlockStop?.record, 'limit');

  const postBlock = submitOutcome(
    validateSnapshot({
      url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
      formCount: 1,
      formFound: true,
      alerts: ['Sorry, you have been blocked by security policy.'],
      headings: [],
      dialogs: [],
    }),
    ghPage,
  );
  assert.equal(postBlock.kind, 'restriction');
  assert.equal(postBlock.record, 'restriction');

  // 2. Unattended Greenhouse captcha check closes window and pauses only Greenhouse
  {
    const { home, jobId, form } = setupGreenhouse(t);
    updateDocument(home, 'config', (config) => {
      enableUnattended(config, true, NOW);
    });
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form, {
      onRead(state) {
        state.iframes.push({ host: 'www.google.com', path: '/recaptcha/api2/bframe', width: 400, height: 580, visible: true });
      },
    });
    const stopped = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'check');
    assert.equal(stopped.window, 'closed');
    assert.equal(stopped.sitePaused, true);
    const limits = normalizeLimits(readOptionalDocument(home, 'pending').limits);
    assert.equal(limits.sitePauses.greenhouse?.kind, 'captcha');
    const cfg = readDocument(home, 'config');
    assert.equal(allowance({ config: cfg, limits, records: [], source: 'greenhouse', now: NOW, timeZone: TZ, ignorePacing: true }).ok, false);
    assert.equal(allowance({ config: cfg, limits, records: [], source: 'lever', now: NOW, timeZone: TZ, ignorePacing: true }).ok, true);
  }

  // 3. Lever hard block notice in fillApply pauses only Lever
  {
    const { home, jobId, form } = setupLever(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form, {
      onRead(state) {
        state.form = { found: false, id: '' };
        state.headings = ['Sorry, you have been blocked'];
        state.text = 'Sorry, you have been blocked';
      },
    });
    const stopped = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'restriction');
    assert.equal(stopped.window, 'closed');
    assert.equal(stopped.sitePaused, true);
    const limits = normalizeLimits(readOptionalDocument(home, 'pending').limits);
    assert.equal(limits.sitePauses.lever?.kind, 'restriction');
    assert.equal(limits.sitePauses.greenhouse, undefined);
  }

  // 4. Pre-submit sendApply captcha check closes window (keepWindowKinds: []) and pauses only Ashby
  {
    const { home, jobId } = setupAshbyFill(t);
    let injectPreSubmitCheck = false;
    const harness = createAshbyFillHarness(home, ashbyFillEntries(), {
      onRead(state) {
        if (injectPreSubmitCheck) {
          state.iframes.push({ host: 'challenges.cloudflare.com', path: '/turnstile', width: 320, height: 200, visible: true });
        }
      },
    });
    const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(filled.outcome, 'review');
    injectPreSubmitCheck = true;
    const stopped = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'check');
    assert.equal(stopped.window, 'closed');
    assert.equal(stopped.sitePaused, true);
    const limits = normalizeLimits(readOptionalDocument(home, 'pending').limits);
    assert.equal(limits.sitePauses.ashby?.kind, 'captcha');
  }

  // 5. Post-submit hard block in sendApply and post-submit verification code in resultApply pause only that site
  {
    const { home, jobId, form } = setupGreenhouse(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form, {
      onSubmit(state) {
        state.alerts = ['429 Too Many Requests - application limit reached'];
      },
    });
    const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    const res = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(res.outcome, 'unconfirmed');
    assert.equal(res.kind, 'limit');
    assert.equal(res.sitePaused, true);
    assert.equal(normalizeLimits(readOptionalDocument(home, 'pending').limits).sitePauses.greenhouse?.kind, 'limit');
  }

  {
    const { home, jobId, form } = setupLever(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeBrowserHarness(home, plan, form, {
      leverFinishAt: 2,
      onUpload(state) {
        state.resume.working = true;
      },
    });
    const filled = fillApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(filled.outcome, 'review');
    const sent = sendApply(home, jobId, { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(sent.outcome, 'unconfirmed');

    harness.state.headings = ['Enter the security code sent to your email'];
    const resultRes = resultApply(home, jobId, { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS });
    assert.equal(resultRes.outcome, 'waiting-for-user');
    assert.equal(resultRes.kind, 'code');
    assert.equal(resultRes.sitePaused, true);
    const limits = normalizeLimits(readOptionalDocument(home, 'pending').limits);
    assert.equal(limits.sitePauses.lever?.kind, 'verification');
    assert.equal(limits.sitePauses.greenhouse, undefined);
  }
});

test('LinkedIn slow resume upload waits up to 3 minutes while disabled Uploading, handles endless and unchosen stops, and keeps send approval fresh', (t) => {
  const UPLOAD_BTN_HTML = '<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Upload resume</span></span></button>';
  const UPLOADING_BTN_HTML = '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><svg><title>Loading</title></svg><span><span>Uploading</span></span></button>';
  const EMPTY_SLOT_HTML = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
  const UPLOADED_SLOT_RE = /<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef">[\s\S]*?<\/div><\/div><\/div><\/div><\/div>/;

  const setupOnePagePrepared = ({ now = NOW, timeZone = TZ, html25 = false } = {}) => {
    const setup = setupLinkedIn(t);
    updateDocument(setup.home, 'profiles', (doc) => {
      const p = doc.profiles.find((item) => item.id === 'backend');
      if (p) {
        p.createdAt = now;
        p.updatedAt = now;
      }
    });
    updateDocument(setup.home, 'config', (config) => {
      config.applicant.confirmedAt = now;
      config.browser.signedInAt = now;
      config.apply.sources.linkedin.enabledAt = now;
      config.apply.linkedinApplyRiskAcceptedAt = now;
    });
    updateDocument(setup.home, 'jobs', (doc) => {
      const job = doc.jobs[setup.jobId];
      job.company = 'LARION';
      writeJobDescription(setup.home, job, 'Backend Python PostgreSQL AWS at LARION.', { source: 'detail-page', now });
      const profilesDoc = readDocument(setup.home, 'profiles');
      job.cvDecision = buildCvDecisionRecord(
        setup.home,
        profilesDoc,
        job,
        {
          action: 'use',
          cvId: 'cv-backend-1',
          profileId: 'backend',
          overlapPercent: 85,
          jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
          jobTagSource: 'input',
          matchedTags: ['Backend', 'Python', 'PostgreSQL'],
          matchedSkills: ['Python', 'PostgreSQL'],
          matchedRoles: ['Backend'],
          missingTags: ['AWS'],
          missingSkills: ['AWS'],
        },
        now,
      );
    });
    bindApplicationsAccount(setup.home, { account: { email: LINKEDIN_EMAIL } }, { now });
    saveForm(setup.home, setup.jobId, {
      jobId: setup.jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: now,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: null, unsavable: false, updatedAt: now, completedAt: now },
    });
    prepareApply(setup.home, setup.jobId, { now, timeZone });

    let stateHtml = linkedinOnePageLarionResumeRaw;
    if (html25) {
      const makeSavedRow = (idx) =>
        `<div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Secret_Saved_${idx}.pdf</span></p><p>12/1/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SECRET_${idx}" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_saved_${idx}_" aria-label="Secret_Saved_${idx}.pdf" tabindex="0" type="radio" name="radio-group-_r_16_"${idx === 1 ? ' checked=""' : ''}><label for="_r_saved_${idx}_"></label></div></div></div>`;
      const rows25 = Array.from({ length: 25 }, (_, i) => makeSavedRow(i + 1)).join('');
      stateHtml = linkedinOnePageLarionResumeRaw.replace(
        /<fieldset[\s\S]*?<\/fieldset>/,
        `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div>${EMPTY_SLOT_HTML}${rows25}</div></fieldset>`,
      );
    }
    return { ...setup, stateHtml };
  };

  const setupMultiPagePrepared = () => answeredLinkedIn(t);

  const createSimulatedUploadHarness = ({ flow, stateHtml = linkedinOnePageLarionResumeRaw, uploadingMs, chooseFileAfter = true, showUploadedAtMs = null, onWait = null }) => {
    let simulatedMs = 0;
    let uploadStarted = false;
    let currentStep = null;
    const harness = createFakeLinkedInHarness({
      order: flow === 'one-page' ? ['one-page'] : ['contact', 'resume', 'questions', 'review'],
      ...(flow === 'one-page' ? { states: { 'one-page': stateHtml } } : {}),
      onRead: ({ step }) => {
        currentStep = step;
      },
      isDisabled: ({ entry }) => 'disabled' in entry.attrs,
      transformHtml: ({ step, html, uploaded, checkedState }) => {
        if (!uploaded || (step !== 'one-page' && step !== 'resume')) return html;
        const stillUploading = simulatedMs < uploadingMs;
        const showChosen = showUploadedAtMs !== null ? simulatedMs >= showUploadedAtMs : !stillUploading && chooseFileAfter;
        let next = html;
        if (stillUploading) {
          next = next.replace(UPLOAD_BTN_HTML, UPLOADING_BTN_HTML);
        }
        if (!showChosen) {
          next = next.replace(UPLOADED_SLOT_RE, EMPTY_SLOT_HTML);
          checkedState.set('_r_1a_', true);
          checkedState.set('_r_uploaded_', false);
        }
        return next;
      },
    });
    const factory = (opts) => {
      const api = harness.factory(opts);
      return {
        ...api,
        upload() {
          uploadStarted = true;
          return api.upload();
        },
        wait(ms) {
          if (uploadStarted && (currentStep === 'one-page' || currentStep === 'resume')) {
            simulatedMs += ms;
          }
          if (onWait) onWait({ ms, uploadStarted, simulatedMs });
          return api.wait(ms);
        },
      };
    };
    return {
      harness,
      factory,
      getSimulatedMs: () => simulatedMs,
    };
  };

  const flattenOutline = (tree) => {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      out.push(node);
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(tree);
    return out;
  };

  for (const flow of ['one-page', 'multi-page']) {
    // 1a. Slow upload taking 45s while showing disabled Uploading, then succeeding
    {
      const setup = flow === 'one-page' ? setupOnePagePrepared() : setupMultiPagePrepared();
      const sim = createSimulatedUploadHarness({ flow, stateHtml: setup.stateHtml, uploadingMs: 45000, chooseFileAfter: true });
      const filled = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(filled.outcome, 'review', flow);
      assert.ok(sim.getSimulatedMs() >= 45000, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'press' && e.action === 'upload-button').length, 1, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'upload').length, 1, flow);
      const sent = sendApply(setup.home, setup.jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(sent.outcome, 'sent', flow);
    }

    // 1b. Uploaded row appears at 44s while Uploading button is still disabled until 45s -> waits for Uploading to clear
    {
      const setup = flow === 'one-page' ? setupOnePagePrepared() : setupMultiPagePrepared();
      const sim = createSimulatedUploadHarness({ flow, stateHtml: setup.stateHtml, uploadingMs: 45000, showUploadedAtMs: 44000, chooseFileAfter: true });
      const filled = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(filled.outcome, 'review', `${flow} row-at-44s`);
      assert.equal(sim.getSimulatedMs(), 45000, `${flow} row-at-44s`);
      assert.equal(sim.harness.log.filter((e) => e.op === 'press' && e.action === 'upload-button').length, 1, `${flow} row-at-44s`);
      assert.equal(sim.harness.log.filter((e) => e.op === 'upload').length, 1, `${flow} row-at-44s`);
    }

    // 2. Upload that never ends (disabled Uploading forever) stops at 180s with still-uploading reason and clean outline
    {
      const setup = flow === 'one-page' ? setupOnePagePrepared({ html25: true }) : setupMultiPagePrepared();
      const sim = createSimulatedUploadHarness({ flow, stateHtml: setup.stateHtml, uploadingMs: Infinity, chooseFileAfter: false });
      const stopped = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(stopped.outcome, 'stopped', flow);
      assert.equal(stopped.kind, 'upload', flow);
      assert.equal(sim.getSimulatedMs(), 180000, flow);
      assert.match(stopped.reason, /still uploading/i, flow);
      assert.doesNotMatch(stopped.reason, /did not show the uploaded CV as the chosen resume/i, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'press' && e.action === 'upload-button').length, 1, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'upload').length, 1, flow);
      assert.equal(sim.harness.log.some((e) => e.op === 'submit'), false, flow);

      const outlineDoc = JSON.parse(readFileSync(join(submissionDir(setup.home, setup.jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(outlineDoc.kind, 'upload', flow);
      assert.equal(outlineDoc.summary.resumeUploading, true, flow);
      assert.equal(outlineDoc.summary.hasResumeSection, true, flow);
      assert.equal(outlineDoc.summary.unknownControlCount, 0, flow);
      const flat = flattenOutline(outlineDoc.tree);
      assert.equal(flat.some((n) => Boolean(n.unknownControl)), false, flow);
      if (flow === 'one-page') {
        assert.deepEqual(
          flat.filter((n) => typeof n.collapsedResumeRows === 'number').map((n) => n.collapsedResumeRows),
          [24],
        );
      }
    }

    // 3. Upload shows Uploading for 45s then finishes without choosing uploaded file -> stops after 30s idle (75s total)
    {
      const setup = flow === 'one-page' ? setupOnePagePrepared() : setupMultiPagePrepared();
      const sim = createSimulatedUploadHarness({ flow, stateHtml: setup.stateHtml, uploadingMs: 45000, chooseFileAfter: false });
      const stopped = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(stopped.outcome, 'stopped', flow);
      assert.equal(stopped.kind, 'upload', flow);
      assert.equal(sim.getSimulatedMs(), 75000, flow);
      assert.match(stopped.reason, /did not show the uploaded CV as the chosen resume/i, flow);
      assert.doesNotMatch(stopped.reason, /still uploading/i, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'press' && e.action === 'upload-button').length, 1, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'upload').length, 1, flow);
      assert.equal(sim.harness.log.some((e) => e.op === 'submit'), false, flow);
    }

    // 4. Upload shows Uploading for 170s then finishes without choosing file -> stops at 180s overall cap with not-chosen reason
    {
      const setup = flow === 'one-page' ? setupOnePagePrepared() : setupMultiPagePrepared();
      const sim = createSimulatedUploadHarness({ flow, stateHtml: setup.stateHtml, uploadingMs: 170000, chooseFileAfter: false });
      const stopped = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, now: NOW, timeZone: TZ, random: () => 0 });
      assert.equal(stopped.outcome, 'stopped', flow);
      assert.equal(stopped.kind, 'upload', flow);
      assert.equal(sim.getSimulatedMs(), 180000, flow);
      assert.match(stopped.reason, /did not show the uploaded CV as the chosen resume/i, flow);
      assert.doesNotMatch(stopped.reason, /still uploading/i, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'press' && e.action === 'upload-button').length, 1, flow);
      assert.equal(sim.harness.log.filter((e) => e.op === 'upload').length, 1, flow);
      assert.equal(sim.harness.log.some((e) => e.op === 'submit'), false, flow);
    }
  }

  // 5. Omitting options.now on fillApply refreshes send approval expiresAt against wall-clock time after upload wait finishes
  {
    const realNow = new Date().toISOString();
    const utcHour = new Date(realNow).getUTCHours();
    let offset = 12 - utcHour;
    if (offset > 12) offset -= 24;
    if (offset < -11) offset += 24;
    const liveTz = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
    const setup = setupOnePagePrepared({ now: realNow, timeZone: liveTz });
    const startMs = Date.now();
    let delayedOnce = false;
    let afterWaitMs = 0;
    const sim = createSimulatedUploadHarness({
      flow: 'one-page',
      stateHtml: setup.stateHtml,
      uploadingMs: 2000,
      chooseFileAfter: true,
      onWait: ({ uploadStarted }) => {
        if (uploadStarted && !delayedOnce) {
          delayedOnce = true;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
          afterWaitMs = Date.now();
        }
      },
    });
    const filled = fillApply(setup.home, setup.jobId, { linkedinBrowserFactory: sim.factory, timeZone: liveTz, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.ok(afterWaitMs >= startMs + 50);
    const approval = readSendApproval(setup.home, setup.jobId);
    assert.ok(Date.parse(approval.expiresAt) >= afterWaitMs + TOKEN_MS);
    assert.ok(Date.parse(approval.expiresAt) >= Date.now() + TOKEN_MS - 5000);
  }
});

test('LinkedIn multi-page selects confirmed email when in options even if another option is pre-selected', (t) => {
  const { home, jobId } = setupLinkedIn(t, { email: 'alex@example.com' });
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  const discoveryHarness = createFakeLinkedInHarness({ emailOnScreen: 'alex.work@example.com' });
  const disc = fillApply(home, jobId, { linkedinBrowserFactory: discoveryHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(disc.outcome, 'stopped');
  assert.equal(disc.kind, 'unplanned');
  assert.equal(discoveryHarness.log.some((e) => e.op === 'select'), false);

  const form = loadForm(home, jobId);
  assert.equal(form.linkedinOwnEmail, undefined);
  for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
    answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
  }
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').origin, 'applicant');
  assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex@example.com');

  const fillHarness = createFakeLinkedInHarness({ emailOnScreen: 'alex.work@example.com' });
  const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled.outcome, 'review');
  assert.equal(fillHarness.log.some((e) => e.op === 'select' && e.label === 'alex@example.com'), true);
  assert.equal(readReviewContent(home, jobId, { now: NOW }).fields.find((r) => r.fieldKey === 'linkedin-email').onScreen, 'alex@example.com');

  const sent = sendApply(home, jobId, { account: LINKEDIN_ACCOUNT, linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent.outcome, 'sent');
});

test('shared LinkedIn email rule: resolveLinkedInEmailField, placeholders, invalid selections, and reviewPageHasPlannedLinkedInEmail', () => {
  assert.equal(isValidLinkedInEmail('alex.linkedin@example.com'), true);
  assert.equal(isValidLinkedInEmail('Select an option'), false);
  assert.equal(isValidLinkedInEmail(''), false);
  assert.equal(isValidLinkedInEmail('not-an-email'), false);

  assert.equal(reviewPageHasPlannedLinkedInEmail('Email alex.linkedin@example.com', 'alex.linkedin@example.com'), true);
  assert.equal(reviewPageHasPlannedLinkedInEmail('Email alex.linkedin@example.com', ''), false);
  assert.equal(reviewPageHasPlannedLinkedInEmail('Email alex.linkedin@example.com', 'not-an-email'), false);

  // Confirmed email in options -> selects it when another or placeholder is shown
  assert.deepEqual(
    resolveLinkedInEmailField({
      emailField: { label: 'Email', onScreen: 'alex.linkedin@example.com', options: ['alex.new@example.com', 'alex.linkedin@example.com'], selectedPlaceholder: false },
      applicantEmail: 'alex.new@example.com',
      allowOwnEmail: false,
    }),
    { ok: true, mode: 'applicant', value: 'alex.new@example.com', origin: 'applicant', note: null, needsSelect: true, label: 'Email' },
  );
  assert.deepEqual(
    resolveLinkedInEmailField({
      emailField: { label: 'Email', onScreen: 'Select an option', options: ['alex.new@example.com'], selectedPlaceholder: true },
      applicantEmail: 'alex.new@example.com',
      allowOwnEmail: true,
    }),
    { ok: true, mode: 'applicant', value: 'alex.new@example.com', origin: 'applicant', note: null, needsSelect: true, label: 'Email' },
  );

  // Confirmed email absent, setting OFF
  const offRes = resolveLinkedInEmailField({
    emailField: { label: 'Email address', onScreen: 'alex.linkedin@example.com', options: ['alex.linkedin@example.com', 'alex.alt@example.com'], selectedPlaceholder: false },
    applicantEmail: 'alex.new@example.com',
    allowOwnEmail: false,
  });
  assert.equal(offRes.ok, false);
  assert.equal(offRes.kind, 'setting-off');

  // Confirmed email absent, setting ON, invalid selections still stop and never pick from list
  for (const badField of [
    { label: 'Email', onScreen: '', options: ['alex.linkedin@example.com'], selectedPlaceholder: false },
    { label: 'Email', onScreen: 'Select an option', options: ['alex.linkedin@example.com'], selectedPlaceholder: true },
    { label: 'Email', onScreen: 'alex.linkedin@example.com', options: ['alex.linkedin@example.com'], selectedPlaceholder: true },
    { label: 'Email', onScreen: 'not-an-email', options: ['alex.linkedin@example.com'], selectedPlaceholder: false },
    { label: 'Email', onScreen: 'alex.other@example.com', options: ['alex.linkedin@example.com'], selectedPlaceholder: false },
  ]) {
    const res = resolveLinkedInEmailField({ emailField: badField, applicantEmail: 'alex.new@example.com', allowOwnEmail: true });
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'invalid-selected');
    assert.match(res.reason, /never picks an address from the list/);
  }
  const emptyOptsRes = resolveLinkedInEmailField({
    emailField: { label: 'Email', onScreen: 'alex.linkedin@example.com', options: [], selectedPlaceholder: false },
    applicantEmail: 'alex.new@example.com',
    allowOwnEmail: true,
  });
  assert.equal(emptyOptsRes.ok, false);
  assert.equal(emptyOptsRes.kind, 'mismatch');

  // Confirmed email absent, setting ON, valid selection -> own-email without touching select
  assert.deepEqual(
    resolveLinkedInEmailField({
      emailField: { label: 'Email', onScreen: 'alex.linkedin@example.com', options: ['alex.linkedin@example.com', 'alex.alt@example.com'], selectedPlaceholder: false },
      applicantEmail: 'alex.new@example.com',
      allowOwnEmail: true,
    }),
    { ok: true, mode: 'own-email', value: 'alex.linkedin@example.com', origin: LINKEDIN_OWN_EMAIL_ORIGIN, note: LINKEDIN_OWN_EMAIL_NOTE, needsSelect: false, label: 'Email' },
  );
});

test('linkedinOwnEmail ON: one-page Contact-only, one-page Contact+Resume, and multi-page full flows plus typed-email isolation', (t) => {
  const customStates = (baseHtml) => baseHtml
    .replaceAll('alex@example.com', 'alex.linkedin@example.com')
    .replaceAll('alex.work@example.com', 'alex.alt@example.com');

  // 1. One-page Contact-only with setting OFF stops unplanned naming command, then ON keeps alex.linkedin@example.com
  {
    const offSetup = setupLinkedIn(t, { email: 'alex.new@example.com' });
    prepareApply(offSetup.home, offSetup.jobId, { now: NOW, timeZone: TZ });

    const offHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const offRes = fillApply(offSetup.home, offSetup.jobId, { linkedinBrowserFactory: offHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(offRes.outcome, 'stopped');
    assert.equal(offRes.kind, 'unplanned');
    assert.ok(offRes.reason.includes(LINKEDIN_OWN_EMAIL_ENABLE_CMD));
    assert.equal(offRes.reason.includes('alex.new@example.com'), false);
    assert.equal(offRes.reason.includes('alex.linkedin@example.com'), false);
    assert.equal(offHarness.log.some((e) => e.op === 'select'), false);

    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const discHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const disc = fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(disc.outcome, 'stopped');
    assert.equal(disc.kind, 'read');
    assert.equal(disc.progress, 'complete');
    assert.equal(discHarness.log.some((e) => e.op === 'select'), false);
    assert.equal(loadForm(home, jobId).linkedinOwnEmail, 'alex.linkedin@example.com');

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.linkedinOwnEmail, true);
    assert.equal(plan.form.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    const emailPlanField = plan.fields.find((f) => f.fieldKey === 'linkedin-email');
    assert.equal(emailPlanField.value, 'alex.linkedin@example.com');
    assert.equal(emailPlanField.origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(emailPlanField.note, LINKEDIN_OWN_EMAIL_NOTE);

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(filled.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.ok(filled.note.includes(LINKEDIN_OWN_EMAIL_NOTE));
    assert.equal(filled.fields.find((f) => f.fieldKey === 'linkedin-email').note, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(fillHarness.log.some((e) => e.op === 'select'), false);

    const reviewContent = readReviewContent(home, jobId, { now: NOW });
    assert.equal(reviewContent.linkedinOwnEmail, true);
    assert.equal(reviewContent.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    const reviewEmail = reviewContent.fields.find((f) => f.fieldKey === 'linkedin-email');
    assert.equal(reviewEmail.value, 'alex.linkedin@example.com');
    assert.equal(reviewEmail.onScreen, 'alex.linkedin@example.com');
    assert.equal(reviewEmail.origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(reviewEmail.note, LINKEDIN_OWN_EMAIL_NOTE);

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
  }

  // 2. One-page Contact+Resume with setting ON
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const discHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageLarionResumeRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const disc = fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(disc.outcome, 'stopped');
    assert.equal(disc.kind, 'read');
    assert.equal(discHarness.log.some((e) => e.op === 'select'), false);

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.shape, LINKEDIN_ONE_PAGE_RESUME_SHAPE);
    assert.equal(plan.form.linkedinOwnEmail, true);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex.linkedin@example.com');

    const fillHarness = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageLarionResumeRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(fillHarness.log.some((e) => e.op === 'select'), false);

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
  }

  // 3. Multi-page with setting ON (discovery -> plan -> fill -> review -> send)
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const multiStates = {
      contact: customStates(linkedinStates.contact),
      resume: linkedinStates.resume,
      questions: linkedinStates.questions,
      review: customStates(linkedinStates.review),
    };
    const discHarness = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.linkedin@example.com' });
    const disc = fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(disc.outcome, 'stopped');
    assert.equal(disc.kind, 'unplanned');
    assert.equal(discHarness.log.some((e) => e.op === 'select'), false);

    const saved = loadForm(home, jobId);
    assert.equal(saved.linkedinOwnEmail, 'alex.linkedin@example.com');
    for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
      answerQuestion(home, { jobId, questionId: saved.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.linkedinOwnEmail, true);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex.linkedin@example.com');

    const fillHarness = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.linkedin@example.com' });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(filled.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(fillHarness.log.some((e) => e.op === 'select'), false);

    const reviewContent = readReviewContent(home, jobId, { now: NOW });
    assert.equal(reviewContent.fields.find((f) => f.fieldKey === 'linkedin-email').onScreen, 'alex.linkedin@example.com');
    assert.equal(reviewContent.fields.find((f) => f.fieldKey === 'linkedin-email').note, LINKEDIN_OWN_EMAIL_NOTE);

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: fillHarness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
  }

  // 4. Typed email inputs always use confirmed applicant email even with linkedinOwnEmail ON
  {
    const { home, jobId } = setupGreenhouse(t);
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    const ghEmail = plan.fields.find((f) => f.fieldKey === 'email');
    assert.equal(ghEmail.value, 'jane@example.com');
    assert.equal(ghEmail.origin, 'applicant');

    // LinkedIn <input type="email"> on Contact info is never treated as contact.email
    const htmlInputEmail = customStates(linkedinStates.contact).replace(
      /<select id="_r_11_"[\s\S]*?<\/select>/,
      '<input id="_r_11_" type="email" value="alex.linkedin@example.com" required="">',
    );
    const parsed = parseEasyApplyDialog({
      easyApply: htmlInputEmail.replace('<input id="_r_11_"', '<input data-cv-apply-ref="1" id="_r_11_"'),
      state: [
        { ref: '1', tag: 'input', type: 'email', id: '_r_11_', value: 'alex.linkedin@example.com', checked: false, selected: [], selectedPlaceholder: false, disabled: false, visible: true },
      ],
    });
    assert.equal(parsed.contact.email, null);
  }
});

test('linkedinOwnEmail ON: placeholder/invalid stops, legacy form mismatch, mid-flow email drift, submit-time stops, and unattended review', (t) => {
  const customStates = (baseHtml) => baseHtml
    .replaceAll('alex@example.com', 'alex.linkedin@example.com')
    .replaceAll('alex.work@example.com', 'alex.alt@example.com');

  const multiStates = {
    contact: customStates(linkedinStates.contact),
    resume: linkedinStates.resume,
    questions: linkedinStates.questions,
    review: customStates(linkedinStates.review),
  };

  // 1. Placeholder and invalid selections stop on discovery even with setting ON
  for (const scenario of [
    { emailOnScreen: '', selectedPlaceholder: false },
    { emailOnScreen: 'Select an option', selectedPlaceholder: true },
    { emailOnScreen: 'alex.linkedin@example.com', selectedPlaceholder: true },
    { emailOnScreen: 'not-an-email', selectedPlaceholder: false },
  ]) {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const harness = createFakeLinkedInHarness({
      states: multiStates,
      emailOnScreen: scenario.emailOnScreen,
      selectedPlaceholder: scenario.selectedPlaceholder,
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.reason, /no valid email address selected/i);
    assert.equal(harness.log.some((e) => e.op === 'select'), false);
  }

  // 2. Previously saved complete form lacking linkedinOwnEmail stops on fill, records it, and requires re-prepare
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_SHAPE,
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 1, total: 1 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const h1 = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const stopped = fillApply(home, jobId, { linkedinBrowserFactory: h1.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal(stopped.kind, 'mismatch');
    assert.equal(loadForm(home, jobId).linkedinOwnEmail, 'alex.linkedin@example.com');

    const reprepared = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(reprepared.fields.find((f) => f.fieldKey === 'linkedin-email').origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(reprepared.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex.linkedin@example.com');
  }

  // Helper to set up a prepared multi-page own-email job
  const setupPreparedMulti = () => {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const discHarness = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.linkedin@example.com' });
    fillApply(home, jobId, { linkedinBrowserFactory: discHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const saved = loadForm(home, jobId);
    for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
      answerQuestion(home, { jobId, questionId: saved.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    return { home, jobId };
  };

  // 3. Email differs on Contact info during fill -> mismatch
  {
    const { home, jobId } = setupPreparedMulti();
    const h = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.alt@example.com' });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
  }

  // 4. Email differs on Review page (hasEmail shows different email) -> mismatch
  {
    const { home, jobId } = setupPreparedMulti();
    const h = createFakeLinkedInHarness({
      states: {
        ...multiStates,
        review: multiStates.review.replace('alex.linkedin@example.com', 'alex.alt@example.com'),
      },
      emailOnScreen: 'alex.linkedin@example.com',
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
  }

  // 5. Email differs at settled re-read (after screenshots) -> mismatch
  {
    const { home, jobId } = setupPreparedMulti();
    let afterShots = false;
    const h = createFakeLinkedInHarness({
      states: multiStates,
      emailOnScreen: 'alex.linkedin@example.com',
      onReviewShots: () => { afterShots = true; },
      transformHtml: ({ step, html }) => (step === 'review' && afterShots ? html.replace('alex.linkedin@example.com', 'alex.alt@example.com') : html),
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
  }

  // 6. Email differs at submit check (one-page select & multi-page review text) -> mismatch and invalidates approval
  {
    const { home, jobId } = setupLinkedIn(t, { email: 'alex.new@example.com' });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const disc = createFakeLinkedInHarness({ order: ['one-page'], states: { 'one-page': customStates(linkedinOnePageRaw) }, emailOnScreen: 'alex.linkedin@example.com' });
    fillApply(home, jobId, { linkedinBrowserFactory: disc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let tamper = false;
    const fillH = createFakeLinkedInHarness({
      order: ['one-page'],
      states: { 'one-page': customStates(linkedinOnePageRaw) },
      emailOnScreen: 'alex.linkedin@example.com',
      onRead: ({ selectedState }) => {
        if (tamper) selectedState.set('_r_11_', ['alex.alt@example.com']);
      },
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillH.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    tamper = true;
    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: fillH.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.equal(fillH.log.some((e) => e.op === 'submit'), false);
    assert.equal(readSendApproval(home, jobId), null);
  }
  {
    const { home, jobId } = setupPreparedMulti();
    let tamper = false;
    const fillH = createFakeLinkedInHarness({
      states: multiStates,
      emailOnScreen: 'alex.linkedin@example.com',
      transformHtml: ({ step, html }) => (step === 'review' && tamper ? html.replace('alex.linkedin@example.com', 'alex.alt@example.com') : html),
    });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillH.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    tamper = true;
    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: fillH.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'stopped');
    assert.equal(sent.kind, 'mismatch');
    assert.equal(fillH.log.some((e) => e.op === 'submit'), false);
    assert.equal(readSendApproval(home, jobId), null);
  }

  // 7. Turning apply linkedin-own-email off between fill and send -> materials-changed
  {
    const { home, jobId } = setupPreparedMulti();
    const fillH = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.linkedin@example.com' });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: fillH.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    updateDocument(home, 'config', (config) => disableLinkedinOwnEmail(config));
    assert.throws(
      () => sendApply(home, jobId, {
        account: { account: { email: 'alex.new@example.com' } },
        linkedinBrowserFactory: fillH.factory,
        now: NOW,
        timeZone: TZ,
        limits: FAST_LIMITS,
        random: () => 0,
      }),
      (err) => err instanceof UserError && /materials-changed|run apply prepare again/i.test(err.message),
    );
    assert.equal(fillH.log.some((e) => e.op === 'submit'), false);
  }

  // 8. Unattended multi-page flow (mode: 'auto') with setting ON
  {
    const { home, jobId } = setupPreparedMulti();
    turnOnUnattended(home);
    const autoPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(autoPlan.ready, true);
    assert.equal(autoPlan.mode, 'auto');
    assert.equal(autoPlan.fields.find((f) => f.fieldKey === 'linkedin-email').origin, LINKEDIN_OWN_EMAIL_ORIGIN);

    const h = createFakeLinkedInHarness({ states: multiStates, emailOnScreen: 'alex.linkedin@example.com' });
    const filled = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(filled.outcome, 'review');
    assert.equal(filled.mode, 'auto');
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(filled.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.ok(filled.note.includes(LINKEDIN_OWN_EMAIL_ORIGIN));
    assert.ok(filled.note.includes(LINKEDIN_OWN_EMAIL_NOTE));
    assert.ok(filled.note.includes('do not fail the form'));

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      autoReview: {
        verdict: 'passed',
        screenSha256: filled.screenSha256,
        screenshots: filled.screenshots.length,
        notes: 'All fields and LinkedIn own email match.',
      },
      linkedinBrowserFactory: h.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
    assert.equal(h.log.filter((e) => e.op === 'submit').length, 1);
  }
});

test('apply-run loadContext, reviewWithToken, and readReviewContent support unattended ITviec mode and reject mode mismatches', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-itviec-run-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const home = join(tmp, 'home');
  initHome(home);
  const jobId = 'itviec:8801';
  const jobUrl = 'https://itviec.com/it-jobs/backend-dev-8801';
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: 'backend',
        name: 'Backend',
        description: 'Node.js backend roles',
        cvId: 'cv-it-1',
        cvTitle: 'Backend CV',
        tags: ['Node.js', 'PostgreSQL', 'Backend'],
        yearsOfExperience: 5,
        search: {
          keywords: ['Node.js'],
          locations: ['Ho Chi Minh'],
          workTypes: ['hybrid'],
          firmLimits: { salary: false, country: false, seniority: false, workType: false, postedWithin: false },
        },
      },
      NOW,
    );
    writeFileSync(join(home, 'pdfs/backend.pdf'), pdfBytes, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });

  updateDocument(home, 'config', (cfg) => {
    enableSource(cfg, 'itviec', NOW);
    enableItviecUnattended(cfg, true, NOW);
    cfg.autoSubmit.dailyCap = 3;
    cfg.autoSubmit.riskAcceptedAt = NOW;
    setApplicant(
      cfg,
      { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', phone: '+84 900000001', location: 'Ho Chi Minh', cvId: 'cv-it-1' },
      { confirmed: true, now: NOW },
    );
    return cfg;
  });

  bindApplicationsAccount(home, { account: { email: 'jane@example.com' } }, NOW);

  const job = {
    id: jobId,
    source: 'itviec',
    sourceId: '8801',
    title: 'Senior Node.js PostgreSQL Backend Engineer',
    company: 'ITviec Corp',
    location: 'Ho Chi Minh',
    workType: 'hybrid',
    url: jobUrl,
    status: 'potential',
    selectedProfileId: 'backend',
    tags: ['Node.js', 'PostgreSQL'],
    routes: [{ id: jobId, source: 'itviec', url: jobUrl, role: 'primary' }],
    descriptionFile: null,
  };
  writeJobDescription(home, job, 'Senior Node.js PostgreSQL backend engineer', { source: 'detail-page', now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId] = job;
    return doc;
  });
  decideCvForJob(home, {}, { jobId, now: NOW });

  saveForm(home, jobId, {
    jobId,
    source: 'itviec',
    formUrl: jobUrl,
    readFrom: jobUrl,
    fetchedAt: NOW,
    standard: [
      { fieldKey: 'name', label: 'Full Name', kind: 'text', role: 'name', required: true },
      { fieldKey: 'phone', label: 'Phone', kind: 'text', role: 'phone', required: true },
      { fieldKey: 'cv', label: 'CV', kind: 'file', role: 'resume', required: true },
    ],
    fields: [],
    onScreenOnly: [],
  });

  const lock = acquireApplyLock(home, jobId, NOW, { runId: 'run-itviec-auto-1' });
  const autoCtx = createItviecAttendedContext({
    jobId,
    runId: lock.runId,
    lockId: lock.lockId,
    routeId: jobId,
    sourceId: '8801',
    url: jobUrl,
    mode: 'auto',
  });
  const assistedCtx = createItviecAttendedContext({
    jobId,
    runId: lock.runId,
    lockId: lock.lockId,
    routeId: jobId,
    sourceId: '8801',
    url: jobUrl,
    mode: 'assisted',
  });

  const plan = prepareApply(home, jobId, { unattended: true, runId: lock.runId, now: NOW, timeZone: TZ, itviecContext: autoCtx });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));

  assert.throws(
    () => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: true, runId: lock.runId, itviecContext: assistedCtx }),
    UserError,
  );
  const ctx = loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: true, runId: lock.runId, itviecContext: autoCtx });
  assert.equal(ctx.plan.mode, 'auto');

  const reviewOut = reviewWithToken(
    home,
    ctx,
    { rows: [{ fieldKey: 'name', label: 'Full Name', value: 'Jane Doe', onScreen: 'Jane Doe', origin: 'applicant', matched: true }], optional: [] },
    { url: jobUrl },
    'review',
    NOW,
    [],
    'f'.repeat(64),
  );
  assert.equal(reviewOut.mode, 'auto');
  assert.equal(reviewOut.cv.cvId, 'cv-it-1');
  assert.equal(reviewOut.cv.bytes, pdfBytes.length);
  assert.equal(typeof reviewOut.cv.sha256, 'string');
  assert.ok(reviewOut.note.includes('no screenshots'));

  assert.throws(
    () => readReviewContent(home, jobId, { runId: lock.runId, lockId: lock.lockId, itviecContext: assistedCtx, now: NOW }),
    UserError,
  );
  const stored = readReviewContent(home, jobId, { runId: lock.runId, lockId: lock.lockId, itviecContext: autoCtx, now: NOW });
  assert.equal(stored.mode, 'auto');
  assert.equal(stored.cv.bytes, pdfBytes.length);
});

function buildSuggestionListboxHtml(options, listboxId = 'city-suggestions') {
  const rows = options
    .map((text) => `<div role="option" aria-selected="false"><div role="button" tabindex="-1">${text}</div></div>`)
    .join('');
  return `<div role="listbox" id="${listboxId}"><div>${rows}</div></div>`;
}

function setupAnsweredLinkedInLocation(t, {
  location = 'Ho Chi Minh City, Viet Nam',
  cityAnswer = 'Ho Chi Minh City',
  currentCityAnswer = cityAnswer,
  preferredCityAnswer = cityAnswer,
} = {}) {
  const { home, jobId } = setupLinkedIn(t, { location });
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hRead = createFakeLinkedInHarness({ states: linkedinLocationStates });
  fillApply(home, jobId, { linkedinBrowserFactory: hRead.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const form = loadForm(home, jobId);
  for (const [fieldKey, value] of [
    ['li-39074951344', 'Alex'],
    ['li-39074951345', 'Example'],
    ['li-39074951346', cityAnswer],
    ['li-39074951347', currentCityAnswer],
    ['li-39074951348', preferredCityAnswer],
  ]) {
    const qid = form.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  return { home, jobId };
}

function createLocationFillHarness({
  contactOptions = () => [],
  questionsOptions = () => [],
  keepContactOpen = false,
  keepQuestionsOpen = false,
  onModel = null,
} = {}) {
  const openListboxes = new Map();
  return createFakeLinkedInHarness({
    states: linkedinLocationStates,
    transformHtml({ step, html }) {
      if (step === 'contact') {
        const opts = openListboxes.get('contact');
        if (opts && opts.length > 0) {
          return html.replace(
            '<div role="status"></div></div>',
            `<div role="status"></div></div>${buildSuggestionListboxHtml(opts, 'contact-city-listbox')}`,
          );
        }
      }
      if (step === 'questions') {
        const opts = openListboxes.get('questions');
        if (opts && opts.length > 0) {
          return html.replace(
            '<input required="" id="_r_curr_city_"',
            `${buildSuggestionListboxHtml(opts, 'questions-city-listbox')}<input required="" id="_r_curr_city_"`,
          );
        }
      }
      return html;
    },
    onFill({ step, text, entry }) {
      if (step === 'contact' && entry?.id === '_r_city_') {
        const opts = contactOptions(text);
        if (opts.length > 0) openListboxes.set('contact', opts);
        else openListboxes.delete('contact');
      }
      if (step === 'questions' && entry?.id === '_r_curr_city_') {
        const opts = questionsOptions(text);
        if (opts.length > 0) openListboxes.set('questions', opts);
        else openListboxes.delete('questions');
      }
    },
    onSuggestionPress({ step, expected, inputValues }) {
      if (step === 'contact') {
        inputValues.set('_r_city_', expected);
        if (!keepContactOpen) openListboxes.delete('contact');
      }
      if (step === 'questions') {
        inputValues.set('_r_curr_city_', expected);
        if (!keepQuestionsOpen) openListboxes.delete('questions');
      }
    },
    onModel,
  });
}

test('LinkedIn Easy Apply picks matching location suggestion on page 1 and page 3, keeps plain city text, and records picked text in review', (t) => {
  const { home, jobId } = setupAnsweredLinkedInLocation(t, {
    location: 'Ho Chi Minh City, Viet Nam',
    cityAnswer: 'Ho Chi Minh City',
    currentCityAnswer: 'Ho Chi Minh City',
    preferredCityAnswer: 'Ho Chi Minh City',
  });
  const models = [];
  const harness = createLocationFillHarness({
    contactOptions: () => ['Ho Chi Minh City, Vietnam', 'Hanoi, Vietnam'],
    questionsOptions: () => ['Ho Chi Minh City, Vietnam', 'Da Nang, Vietnam'],
    onModel: (m) => models.push(m),
  });

  const out = fillApply(home, jobId, {
    linkedinBrowserFactory: harness.factory,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(out.outcome, 'review');

  const review = readReviewContent(home, jobId, { now: NOW });
  const byKey = new Map(review.fields.map((r) => [r.fieldKey, r]));
  assert.equal(byKey.get('li-39074951346')?.value, 'Ho Chi Minh City, Vietnam');
  assert.equal(byKey.get('li-39074951346')?.onScreen, 'Ho Chi Minh City, Vietnam');
  assert.equal(byKey.get('li-39074951347')?.value, 'Ho Chi Minh City, Vietnam');
  assert.equal(byKey.get('li-39074951347')?.onScreen, 'Ho Chi Minh City, Vietnam');
  assert.equal(byKey.get('li-39074951348')?.value, 'Ho Chi Minh City');
  assert.equal(byKey.get('li-39074951348')?.onScreen, 'Ho Chi Minh City');

  const contactPickIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'suggestion' && e.step === 'contact');
  const contactNextIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'advance' && e.step === 'contact');
  assert.ok(contactPickIdx !== -1 && contactNextIdx > contactPickIdx);
  assert.equal(harness.log[contactPickIdx].expected, 'Ho Chi Minh City, Vietnam');

  const qPickIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'suggestion' && e.step === 'questions');
  const qNextIdx = harness.log.findIndex((e) => e.op === 'press' && e.action === 'advance' && e.step === 'questions');
  assert.ok(qPickIdx !== -1 && qNextIdx > qPickIdx);
  assert.equal(harness.log[qPickIdx].expected, 'Ho Chi Minh City, Vietnam');
  assert.equal(harness.log.filter((e) => e.op === 'press' && e.action === 'suggestion').length, 2);

  for (const m of models) {
    if (!m.model.dialog) continue;
    assert.equal(m.model.dialog.questions.some((q) => /Vietnam/.test(q.label)), false);
  }
});

test('LinkedIn Easy Apply picks the right country when two countries share a city name, and stops on ambiguous same-country or countryless matches', (t) => {
  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'London, England, United Kingdom',
      cityAnswer: 'London',
      currentCityAnswer: 'London',
      preferredCityAnswer: 'London',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => ['London, Ontario, Canada', 'London, England, United Kingdom'],
      questionsOptions: () => ['London, Ontario, Canada', 'London, England, United Kingdom'],
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'review');
    const review = readReviewContent(home, jobId, { now: NOW });
    const byKey = new Map(review.fields.map((r) => [r.fieldKey, r]));
    assert.equal(byKey.get('li-39074951346')?.value, 'London, England, United Kingdom');
    assert.equal(byKey.get('li-39074951346')?.onScreen, 'London, England, United Kingdom');
  }

  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'Springfield, United States',
      cityAnswer: 'Springfield',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => ['Springfield, Illinois, United States', 'Springfield, Missouri, United States'],
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.match(out.reason, /has no single site suggestion for Springfield in United States/);
    assert.equal(out.pageText, 'Springfield, Illinois, United States | Springfield, Missouri, United States');
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'suggestion'), false);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance'), false);
  }

  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'Testland',
      cityAnswer: 'London',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => ['London, Ontario, Canada', 'London, England, United Kingdom'],
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.match(out.reason, /names no country/);
    assert.equal(out.pageText, 'London, Ontario, Canada | London, England, United Kingdom');
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'suggestion'), false);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance'), false);
  }
});

test('LinkedIn Easy Apply stops cleanly when no suggestion matches, when the list never opens, or when the list stays open after picking', (t) => {
  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'Ho Chi Minh City, Vietnam',
      cityAnswer: 'Ho Chi Minh City',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => ['Hanoi, Vietnam', 'Da Nang, Vietnam'],
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.match(out.reason, /has no single site suggestion for Ho Chi Minh City in Vietnam/);
    assert.equal(out.pageText, 'Hanoi, Vietnam | Da Nang, Vietnam');
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'suggestion'), false);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance'), false);
  }

  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'Ho Chi Minh City, Vietnam',
      cityAnswer: 'Ho Chi Minh City',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => [],
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.equal(harness.log.filter((e) => e.op === 'open').length, 1);
    assert.equal(harness.log.filter((e) => e.op === 'fill' && e.text === 'Ho Chi Minh City').length, 1);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'suggestion'), false);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance'), false);
    const fillIdx = harness.log.findIndex((e) => e.op === 'fill' && e.text === 'Ho Chi Minh City');
    assert.ok(fillIdx !== -1);
    const pollWaits = harness.log.slice(fillIdx + 1).filter((e) => e.op === 'wait' && e.ms === FAST_LIMITS.pollMs);
    assert.equal(pollWaits.length, FAST_LIMITS.suggestMs);
  }

  {
    const { home, jobId } = setupAnsweredLinkedInLocation(t, {
      location: 'Ho Chi Minh City, Vietnam',
      cityAnswer: 'Ho Chi Minh City',
    });
    const harness = createLocationFillHarness({
      contactOptions: () => ['Ho Chi Minh City, Vietnam', 'Hanoi, Vietnam'],
      keepContactOpen: true,
    });
    const out = fillApply(home, jobId, {
      linkedinBrowserFactory: harness.factory,
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
    });
    assert.equal(out.outcome, 'stopped');
    assert.equal(out.kind, 'mismatch');
    assert.match(out.reason, /kept its suggestion list open after picking "Ho Chi Minh City, Vietnam"/);
    assert.equal(harness.log.filter((e) => e.op === 'press' && e.action === 'suggestion').length, 1);
    assert.equal(harness.log.some((e) => e.op === 'press' && e.action === 'advance'), false);
  }
});

test('F84: editing an answer on a LinkedIn form keeps optional left-empty and answered fields across prepares and stops on genuine unknown optional/required fields', (t) => {
  const { home, jobId } = setupLinkedIn(t);
  const page3Extra = `
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_888111222">
      <p>Date Available*</p>
      <input required="" id="_r_date_" aria-label="Date Available" placeholder="mm/dd/yyyy" type="text" value="">
      <button type="button" aria-label="Open calendar"></button>
    </div>
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_888111333">
      <p>Referred by (Name)</p>
      <input id="_r_ref_" aria-label="Referred by (Name)" type="text" value="">
    </div>
  `;

  // 1. Discovery stops on page 3 (questions)
  const f84DiscoveryHooks = {
    extraQuestionHtml: page3Extra,
    isDisabled: ({ step, entry, inputValues }) => (
      step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review' && !inputValues.get('_r_date_')
    ),
    canAdvance: ({ step, inputValues }) => !(step === 'questions' && !inputValues.get('_r_date_')),
  };
  prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hDisc = createFakeLinkedInHarness(f84DiscoveryHooks);
  const resDisc = fillApply(home, jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resDisc.outcome, 'stopped');
  assert.equal(resDisc.kind, 'unplanned');
  assert.equal(resDisc.progress, 'partial');

  const form1 = loadForm(home, jobId);
  assert.ok(form1.fields.some((f) => f.label === 'Referred by (Name)' && f.required === false));
  for (const [fieldKey, value] of [
    ['li-32963561428', 'Yes'],
    ['li-32963561420', '6'],
    ['li-32963561412', '1'],
    ['li-888111222', '2027-01-15'],
  ]) {
    answerQuestion(home, { jobId, questionId: form1.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
  }

  // 2. prepareApply includes "Referred by (Name)" as left-empty
  const plan1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan1.ready, true);
  assert.equal(plan1.fields.some((f) => f.label === 'Referred by (Name)' && f.origin === 'left-empty' && f.value === null), true);

  // 3. fillApply stops on page 3 (mismatch on Date Available)
  const hStop = createFakeLinkedInHarness({
    extraQuestionHtml: page3Extra,
    onFill: ({ entry, inputValues }) => {
      if (entry?.id === '_r_date_') inputValues.set('_r_date_', '01/16/2027');
    },
  });
  const resStop = fillApply(home, jobId, { linkedinBrowserFactory: hStop.factory, approvePlan: plan1.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resStop.outcome, 'stopped');
  assert.equal(resStop.kind, 'mismatch');

  // 4. Edit an earlier answer on page 3 -> invalidateDependent fires, yet ALL fields stay preserved
  answerQuestion(home, { jobId, questionId: form1.fields.find((f) => f.fieldKey === 'li-32963561428').questionId, value: 'No', scope: 'never' }, { now: NOW });
  const formAfterEdit = loadForm(home, jobId);
  assert.equal(formAfterEdit.progress.state, 'partial');
  assert.equal(formAfterEdit.fields.some((f) => f.label === 'Referred by (Name)'), true);
  assert.equal(formAfterEdit.fields.some((f) => f.label === 'Date Available'), true);

  // 5. Re-prepare STILL includes "Referred by (Name)" as left-empty and all answered questions
  const plan2 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan2.ready, true);
  assert.equal(plan2.fields.some((f) => f.label === 'Referred by (Name)' && f.origin === 'left-empty' && f.value === null), true);
  assert.equal(plan2.fields.some((f) => f.label === 'Date Available' && f.value === '2027-01-15'), true);

  // 6. Multiple prepares & continuation fill completes cleanly without false unplanned
  const plan3 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hComplete = createFakeLinkedInHarness({ extraQuestionHtml: page3Extra });
  const resComplete = fillApply(home, jobId, { linkedinBrowserFactory: hComplete.factory, approvePlan: plan3.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resComplete.outcome, 'stopped');
  assert.equal(resComplete.kind, 'read');
  assert.equal(resComplete.progress, 'complete');

  const finalPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const hReview = createFakeLinkedInHarness({ extraQuestionHtml: page3Extra });
  const resReview = fillApply(home, jobId, { linkedinBrowserFactory: hReview.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resReview.outcome, 'review');
  abortApply(home, jobId, { now: NOW });

  // 7. Genuinely unknown optional and required questions on screen still stop as unplanned
  const hUnknownOpt = createFakeLinkedInHarness({
    extraQuestionHtml: `${page3Extra}<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_888111444"><p>Optional note</p><input id="_r_opt_" aria-label="Optional note" type="text" value=""></div>`,
  });
  const resUnknownOpt = fillApply(home, jobId, { linkedinBrowserFactory: hUnknownOpt.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resUnknownOpt.outcome, 'stopped');
  assert.equal(resUnknownOpt.kind, 'unplanned');
  assert.equal(resUnknownOpt.questions.some((q) => q.label === 'Optional note'), true);

  const planRetry = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(planRetry.ready, true);
  const hUnknownReq = createFakeLinkedInHarness({
    extraQuestionHtml: `${page3Extra}<div componentkey="easyApplyFieldFocus_ea_validation_p2_0_888111555"><p>Required note*</p><input required="" id="_r_req_" aria-label="Required note" type="text" value=""></div>`,
  });
  const resUnknownReq = fillApply(home, jobId, { linkedinBrowserFactory: hUnknownReq.factory, ...(planRetry.form.progress === 'partial' ? { approvePlan: planRetry.planSha256 } : {}), now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(resUnknownReq.outcome, 'stopped');
  assert.equal(resUnknownReq.kind, 'unplanned');
  assert.equal(resUnknownReq.questions.some((q) => q.label === 'Required note'), true);
});

test('F83: LinkedIn date fields, placeholder order, day>12 guard, calendar closing, startDate setting, review, and scrubbed stop outline', (t) => {
  const dateQuestionHtml = ({ placeholder = 'mm/dd/yyyy', inputType = 'text', label = 'Date Available', id = '_r_date_', key = '888222111', withBtn = true } = {}) => `
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_${key}">
      <p>${label}*</p>
      <input required="" id="${id}" aria-label="${label}" ${placeholder ? `placeholder="${placeholder}"` : ''} type="${inputType}" value="">
      ${withBtn ? '<button type="button" aria-label="Open calendar"></button>' : ''}
    </div>
  `;
  const setupDateForm = (extraHtml, answers = []) => {
    const ctx = setupLinkedIn(t);
    prepareApply(ctx.home, ctx.jobId, { now: NOW, timeZone: TZ });
    const hDisc = createFakeLinkedInHarness({
      extraQuestionHtml: extraHtml,
      isDisabled: ({ step, entry }) => step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review',
      canAdvance: ({ step }) => step !== 'questions',
    });
    fillApply(ctx.home, ctx.jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    const form = loadForm(ctx.home, ctx.jobId);
    for (const [fieldKey, value] of [
      ['li-32963561428', 'Yes'],
      ['li-32963561420', '6'],
      ['li-32963561412', '1'],
      ...answers,
    ]) {
      const qid = form.fields.find((f) => f.fieldKey === fieldKey).questionId;
      answerQuestion(ctx.home, { jobId: ctx.jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
    }
    return { ...ctx, form };
  };

  // 1. Legacy incompatible text answer ('2 weeks notice') blocks prepareApply BEFORE opening browser
  {
    const { home, jobId, form } = setupDateForm(dateQuestionHtml());
    const dateField = form.fields.find((f) => f.fieldKey === 'li-888222111');
    updateDocument(home, 'questions', (doc) => {
      doc.questions.push({
        id: dateField.questionId,
        text: 'Date Available',
        answers: [{ value: '2 weeks notice', kind: 'text', scope: 'never', jobId, savedAt: NOW }],
      });
      return doc;
    });
    const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(prep.ready, false);
    assert.equal(prep.missing.some((m) => m.fieldKey === 'li-888222111' && m.reason === 'date-value-required'), true);
  }

  // 2. Legacy '01/15/2027' accepted, typed as '01/15/2027' under mm/dd/yyyy, matches LinkedIn '1/15/2027', review shows sent date
  {
    const { home, jobId, form } = setupDateForm(dateQuestionHtml());
    const dateField = form.fields.find((f) => f.fieldKey === 'li-888222111');
    updateDocument(home, 'questions', (doc) => {
      doc.questions.push({
        id: dateField.questionId,
        text: 'Date Available',
        answers: [{ value: '01/15/2027', kind: 'text', scope: 'never', jobId, savedAt: NOW }],
      });
      return doc;
    });
    const plan1 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan1.ready, true);
    const hCont = createFakeLinkedInHarness({
      extraQuestionHtml: dateQuestionHtml(),
      onFill: ({ entry, inputValues }) => {
        if (entry?.id === '_r_date_') inputValues.set('_r_date_', '1/15/2027');
      },
    });
    const contRes = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, approvePlan: plan1.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(contRes.outcome, 'stopped');
    assert.equal(contRes.kind, 'read');
    assert.equal(contRes.progress, 'complete');

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRev = createFakeLinkedInHarness({
      extraQuestionHtml: dateQuestionHtml(),
      onFill: ({ entry, inputValues }) => {
        if (entry?.id === '_r_date_') inputValues.set('_r_date_', '1/15/2027');
      },
    });
    const revRes = fillApply(home, jobId, { linkedinBrowserFactory: hRev.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(revRes.outcome, 'review');
    const review = readReviewContent(home, jobId, { now: NOW });
    const row = review.fields.find((f) => f.fieldKey === 'li-888222111');
    assert.equal(row.value, '2027-01-15');
    assert.equal(row.sentDate, '01/15/2027');
    assert.equal(row.onScreen, '1/15/2027');
  }

  // 3. dd/mm/yyyy & yyyy-mm-dd formatting; no-placeholder day>12 passes; no-placeholder day<=12 stops BEFORE typing with scrubbed dialog-outline.json
  {
    for (const [placeholder, expectedTyped] of [['dd/mm/yyyy', '05/01/2027'], ['yyyy-mm-dd', '2027-01-05']]) {
      const { home, jobId } = setupDateForm(dateQuestionHtml({ placeholder }), [['li-888222111', '2027-01-05']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({ extraQuestionHtml: dateQuestionHtml({ placeholder }) });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'read');
      assert.equal(h.log.some((e) => e.op === 'fill' && e.text === expectedTyped), true);
    }

    // No placeholder + day > 12 succeeds
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml({ placeholder: '' }), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({ extraQuestionHtml: dateQuestionHtml({ placeholder: '' }) });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'read');
      assert.equal(h.log.some((e) => e.op === 'fill' && e.text === '01/15/2027'), true);
    }

    // No placeholder + day <= 12 stops BEFORE typing and writes stopField in dialog-outline.json with zero typed values
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml({ placeholder: '' }), [['li-888222111', '2027-01-05']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({ extraQuestionHtml: dateQuestionHtml({ placeholder: '' }) });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'mismatch');
      assert.equal(h.log.some((e) => e.op === 'fill' && e.text.includes('2027')), false);
      const outline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(outline.stopField.fieldKey, 'li-888222111');
      assert.equal(outline.stopField.kind, 'date');
      assert.equal(outline.stopField.placeholder, null);
      assert.equal(outline.stopField.calendarOpen, false);
      assert.equal(outline.stopField.suggestionListOpen, false);
      assert.equal(JSON.stringify(outline).includes('2027-01-05'), false);
    }
  }

  // 4. Wrong readback ('2' or '01/16/2027') stops with exact shown text and scrubs typed date from dialog-outline.json
  {
    for (const badShown of ['2', '01/16/2027']) {
      const { home, jobId } = setupDateForm(dateQuestionHtml(), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({
        extraQuestionHtml: dateQuestionHtml(),
        onFill: ({ entry, inputValues }) => {
          if (entry?.id === '_r_date_') inputValues.set('_r_date_', badShown);
        },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'mismatch');
      assert.ok(res.reason.includes(`"${badShown}"`));
      const outline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(outline.stopField.placeholder, 'mm/dd/yyyy');
      assert.equal(outline.stopField.calendarOpen, false);
      assert.equal(outline.stopField.suggestionListOpen, false);
      const outlineText = JSON.stringify(outline);
      assert.equal(outlineText.includes('01/15/2027'), false);
      assert.equal(outlineText.includes('2027-01-15'), false);
      assert.equal(String(outline.reason ?? '').includes(`"${badShown}"`), false);
      if (badShown.length > 1) assert.equal(outlineText.includes(badShown), false);
    }
  }

  // 5. Calendar popup closes cleanly via blur (or toggle / heading); stuck calendar stops with calendarOpen: true; altered day stops with shown text
  {
    // Closes via blur without picking another day
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml(), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({
        extraQuestionHtml: dateQuestionHtml(),
        calendarOpen: ({ state }) => Boolean(state.popupOpen),
        onFill: ({ entry, state }) => {
          if (entry?.id === '_r_date_') state.popupOpen = true;
        },
        onBlur: ({ state }) => {
          state.popupOpen = false;
        },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'read');
      assert.equal(res.progress, 'complete');
      assert.equal(h.log.some((e) => e.op === 'blur'), true);
      assert.equal(h.log.some((e) => e.op === 'press' && e.action === 'calendar-toggle'), false);
    }

    // Falls back to toggle -> heading click when blur doesn't close it
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml(), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({
        extraQuestionHtml: dateQuestionHtml(),
        calendarOpen: ({ state }) => Boolean(state.popupOpen),
        onFill: ({ entry, state }) => {
          if (entry?.id === '_r_date_') state.popupOpen = true;
        },
        onClickDialogHeading: ({ state }) => {
          state.popupOpen = false;
          return { ok: true };
        },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'read');
      assert.equal(h.log.some((e) => e.op === 'blur'), true);
      assert.equal(h.log.some((e) => e.op === 'press' && e.action === 'calendar-toggle'), true);
      assert.equal(h.log.some((e) => e.op === 'clickDialogHeading'), true);
    }

    // Stuck calendar stops with calendarOpen: true in dialog-outline.json
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml(), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({
        extraQuestionHtml: dateQuestionHtml(),
        calendarOpen: ({ state }) => Boolean(state.popupOpen),
        onFill: ({ entry, state }) => {
          if (entry?.id === '_r_date_') state.popupOpen = true;
        },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'mismatch');
      const outline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
      assert.equal(outline.summary.calendarOpen, true);
      assert.equal(outline.stopField.calendarOpen, true);
    }

    // Closing calendar alters day -> stops with exact shown text
    {
      const { home, jobId } = setupDateForm(dateQuestionHtml(), [['li-888222111', '2027-01-15']]);
      const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
      const h = createFakeLinkedInHarness({
        extraQuestionHtml: dateQuestionHtml(),
        calendarOpen: ({ state }) => Boolean(state.popupOpen),
        onFill: ({ entry, state }) => {
          if (entry?.id === '_r_date_') state.popupOpen = true;
        },
        onBlur: ({ inputValues, state }) => {
          state.popupOpen = false;
          inputValues.set('_r_date_', '01/18/2027');
        },
      });
      const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, approvePlan: plan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
      assert.equal(res.outcome, 'stopped');
      assert.equal(res.kind, 'mismatch');
      assert.ok(res.reason.includes('"01/18/2027"'));
    }
  }

  // 6. Start-date setting: off by default; when on, fills Date Available with computed Monday date; saved job answer wins; Date of birth & Graduation date never filled
  {
    const multiDateHtml = [
      dateQuestionHtml({ label: 'Date Available', id: '_r_avail_', key: '888333111' }),
      dateQuestionHtml({ label: 'Date of birth', id: '_r_dob_', key: '888333222' }),
      `
      <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_888333333">
        <p>Graduation date</p>
        <input id="_r_grad_date_" aria-label="Graduation date" placeholder="mm/dd/yyyy" type="text" value="">
      </div>
      `,
    ].join('');
    const { home, jobId } = setupDateForm(multiDateHtml);

    // Off by default -> Date Available asks
    const offPrep = prepareApply(home, jobId, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' });
    assert.equal(offPrep.ready, false);
    assert.equal(offPrep.missing.some((m) => m.fieldKey === 'li-888333111'), true);

    // Enable startDate setting (14 days, weekendToMonday: true; 2027-01-02 + 14d = Sat 2027-01-16 -> Mon 2027-01-18)
    updateDocument(home, 'config', (cfg) => {
      setStartDateSetting(cfg, { daysAfterApplying: 14, weekendToMonday: true }, '2027-01-02T09:00:00Z');
      return cfg;
    });

    // Date of birth (required) STILL asks; Date Available gets 2027-01-18; Graduation date (optional) stays left-empty
    const onPrep = prepareApply(home, jobId, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' });
    assert.equal(onPrep.ready, false);
    assert.deepEqual(onPrep.missing.map((m) => m.fieldKey), ['li-888333222']);
    assert.equal(onPrep.fields.find((f) => f.fieldKey === 'li-888333111')?.value, '2027-01-18');
    assert.equal(onPrep.fields.find((f) => f.fieldKey === 'li-888333111')?.origin, 'start-date-setting');
    assert.equal(onPrep.fields.find((f) => f.fieldKey === 'li-888333333')?.value, null);
    assert.equal(onPrep.fields.find((f) => f.fieldKey === 'li-888333333')?.origin, 'left-empty');

    // Answer Date of birth and run to review -> Date Available fills 01/18/2027 and appears in review
    const form = loadForm(home, jobId);
    answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === 'li-888333222').questionId, value: '1995-05-20', scope: 'never' }, { now: NOW });
    const contPrep = prepareApply(home, jobId, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' });
    assert.equal(contPrep.ready, true);
    const hCont = createFakeLinkedInHarness({ extraQuestionHtml: multiDateHtml });
    const resCont = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, approvePlan: contPrep.planSha256, now: '2027-01-02T09:00:00Z', timeZone: 'UTC', limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resCont.outcome, 'stopped');
    assert.equal(resCont.kind, 'read');
    assert.equal(resCont.progress, 'complete');

    prepareApply(home, jobId, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' });
    const hRev = createFakeLinkedInHarness({ extraQuestionHtml: multiDateHtml });
    const resRev = fillApply(home, jobId, { linkedinBrowserFactory: hRev.factory, now: '2027-01-02T09:00:00Z', timeZone: 'UTC', limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resRev.outcome, 'review');
    const review = readReviewContent(home, jobId, { now: '2027-01-02T09:00:00Z' });
    const availRow = review.fields.find((f) => f.fieldKey === 'li-888333111');
    assert.equal(availRow.value, '2027-01-18');
    assert.equal(availRow.sentDate, '01/18/2027');
    assert.equal(availRow.origin, 'start-date-setting');
    assert.match(availRow.note, /2027-01-18/);
    abortApply(home, jobId, { now: '2027-01-02T09:00:00Z' });

    // Job-saved date answer wins over startDate setting
    answerQuestion(home, { jobId, questionId: form.fields.find((f) => f.fieldKey === 'li-888333111').questionId, value: '2027-02-15', scope: 'never' }, { now: NOW });
    const overridePrep = prepareApply(home, jobId, { now: '2027-01-02T09:00:00Z', timeZone: 'UTC' });
    assert.equal(overridePrep.fields.find((f) => f.fieldKey === 'li-888333111')?.value, '2027-02-15');
    assert.equal(overridePrep.fields.find((f) => f.fieldKey === 'li-888333111')?.origin, 'question-bank');
  }
});

test('LinkedIn Easy Apply enforces field character limits in preflight & prepare, names all unfit answers together before any interaction, and scrubs dialog-outline.json', (t) => {
  const twoLimitExtraHtml = `
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999111001">
      <p>Short Bio*</p>
      <input required="" id="_r_bio_" aria-label="Short Bio" type="text" maxlength="20" value="">
    </div>
    <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999111002">
      <p>Elevator Pitch*</p>
      <input required="" id="_r_pitch_" aria-label="Elevator Pitch" type="text" aria-describedby="_r_pitch_-info" value="">
      <div data-testid="text-input-helper-text" id="_r_pitch_-info"><p aria-live="polite">0/15</p></div>
    </div>
  `;

  // 1. Two long answers on one page stop before typing into ANY field, name both with lengths & limits, and keep only limits/lengths in dialog-outline.json
  {
    const { home, jobId } = setupLinkedIn(t);
    const bioQid = questionIdFor('Short Bio');
    const pitchQid = questionIdFor('Elevator Pitch');
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [
        { fieldKey: 'li-32963561428', questionId: questionIdFor("Have you completed the following level of education: Bachelor's Degree?"), label: "Have you completed the following level of education: Bachelor's Degree?", description: '', required: true, kind: 'yes-no', multiline: false, options: ['Yes', 'No'], block: null, revealed: true },
        { fieldKey: 'li-32963561420', questionId: questionIdFor('How many years of work experience do you have with React.js?'), label: 'How many years of work experience do you have with React.js?', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-32963561412', questionId: questionIdFor('How many years of work experience do you have with Swift (Programming Language)?'), label: 'How many years of work experience do you have with Swift (Programming Language)?', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-999111001', questionId: bioQid, label: 'Short Bio', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-999111002', questionId: pitchQid, label: 'Elevator Pitch', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
      ],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    for (const [qid, value] of [
      [questionIdFor("Have you completed the following level of education: Bachelor's Degree?"), 'Yes'],
      [questionIdFor('How many years of work experience do you have with React.js?'), '6'],
      [questionIdFor('How many years of work experience do you have with Swift (Programming Language)?'), '1'],
      [bioQid, 'A'.repeat(24)],
      [pitchQid, 'B'.repeat(18)],
    ]) {
      answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
    }
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);

    const h = createFakeLinkedInHarness({ extraQuestionHtml: twoLimitExtraHtml });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.match(res.next, /answer the named field accepts/);
    assert.deepEqual(res.failedChecks, ['field-maxlength-exceeded']);
    assert.equal(h.log.some((e) => e.op === 'fill'), false);
    assert.ok(res.reason.includes('Saved answer for "Short Bio" has 24 characters, exceeding the form maximum length of 20.'));
    assert.ok(res.reason.includes('Saved answer for "Elevator Pitch" has 18 characters, exceeding the form maximum length of 15.'));

    const outline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
    assert.deepEqual(outline.failedChecks, ['field-maxlength-exceeded']);
    assert.equal(outline.stopFields.length, 2);
    assert.equal(outline.stopField.fieldKey, 'li-999111001');
    assert.equal(outline.stopField.maxLength, 20);
    assert.equal(outline.stopField.answerLength, 24);
    assert.equal(outline.stopFields[1].fieldKey, 'li-999111002');
    assert.equal(outline.stopFields[1].maxLength, 15);
    assert.equal(outline.stopFields[1].answerLength, 18);
    const outlineText = JSON.stringify(outline);
    assert.equal(outlineText.includes('AAAA'), false);
    assert.equal(outlineText.includes('BBBB'), false);
  }

  // 2. Mixed visibly-unfit planned answers on one page (plus contact email needing select) are all named together before ANY fill/select/check
  {
    const { home, jobId } = setupLinkedIn(t);
    const mixedFieldsHtml = `
      <div componentkey="easyApplyFieldFocus_ea_validation_p1_0_999222001">
        <p>Headline*</p>
        <input required="" id="_r_head_" aria-label="Headline" type="text" aria-describedby="_r_head_-info" value="">
        <p id="_r_head_-info" aria-live="polite">0/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_ea_validation_p1_0_999222002">
        <p>Work Mode*</p>
        <select required="" id="_r_mode_" aria-label="Work Mode">
          <option value="">Select an option</option>
          <option value="Remote">Remote</option>
          <option value="Hybrid">Hybrid</option>
        </select>
      </div>
      <div componentkey="easyApplyFieldFocus_ea_validation_p1_0_999222003">
        <p>Years Coding*</p>
        <input required="" id="_r_num_" aria-label="Years Coding" type="number" value="">
      </div>
      <div componentkey="easyApplyFieldFocus_ea_validation_p1_0_999222004">
        <p>Start Date*</p>
        <input required="" id="_r_sdate_" aria-label="Start Date" placeholder="mm/dd/yyyy" type="text" value="">
        <button type="button" aria-label="Open calendar"></button>
      </div>
    `;
    const contactWithMixedHtml = linkedinStates.contact.replace(
      '</div></div></div></div><div><div><hr role="presentation"><footer>',
      `${mixedFieldsHtml}</div></div></div></div><div><div><hr role="presentation"><footer>`,
    );

    const hQid = questionIdFor('Headline');
    const mQid = questionIdFor('Work Mode');
    const nQid = questionIdFor('Years Coding');
    const dQid = questionIdFor('Start Date');
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [
        { fieldKey: 'li-999222001', questionId: hQid, label: 'Headline', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-999222002', questionId: mQid, label: 'Work Mode', description: '', required: true, kind: 'single-choice', multiline: false, options: ['Remote', 'Hybrid', 'On-site'], block: null, revealed: true },
        { fieldKey: 'li-999222003', questionId: nQid, label: 'Years Coding', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-999222004', questionId: dQid, label: 'Start Date', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
      ],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 2, total: 2 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    for (const [qid, value] of [
      [hQid, 'Too long headline answer'],
      [mQid, 'On-site'],
      [nQid, 'five years'],
      [dQid, '2 weeks notice'],
    ]) {
      answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
    }
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);

    const h = createFakeLinkedInHarness({
      emailOnScreen: 'alex.work@example.com',
      states: { contact: contactWithMixedHtml },
      order: ['contact', 'review'],
    });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.deepEqual(res.failedChecks, ['field-maxlength-exceeded']);
    assert.equal(h.log.some((e) => e.op === 'fill' || e.op === 'select' || e.op === 'check'), false);
    assert.ok(res.reason.includes('Headline'));
    assert.ok(res.reason.includes('Work Mode'));
    assert.ok(res.reason.includes('Years Coding'));
    assert.ok(res.reason.includes('Start Date'));

    const outline = JSON.parse(readFileSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE), 'utf8'));
    assert.equal(outline.stopFields.length, 4);
    assert.equal(outline.stopFields[0].maxLength, 20);
    assert.equal(outline.stopFields[0].answerLength, 24);
    const outlineText = JSON.stringify(outline);
    for (const secret of ['Too long headline answer', 'On-site', 'five years', '2 weeks notice']) {
      assert.equal(outlineText.includes(secret), false);
    }
  }

  // 3. Limit learned in one run is persisted and blocks the next prepareApply before any browser opens (leaving saved answer untouched)
  {
    const { home, jobId } = setupLinkedIn(t);
    const salaryLabel = 'Desired Salary';
    const salaryQid = questionIdFor(salaryLabel);
    const longValue = 'Twenty three chars long';
    assert.equal(longValue.length, 23);

    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [
        { fieldKey: 'li-32963561428', questionId: questionIdFor("Have you completed the following level of education: Bachelor's Degree?"), label: "Have you completed the following level of education: Bachelor's Degree?", description: '', required: true, kind: 'yes-no', multiline: false, options: ['Yes', 'No'], block: null, revealed: true },
        { fieldKey: 'li-32963561420', questionId: questionIdFor('How many years of work experience do you have with React.js?'), label: 'How many years of work experience do you have with React.js?', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-32963561412', questionId: questionIdFor('How many years of work experience do you have with Swift (Programming Language)?'), label: 'How many years of work experience do you have with Swift (Programming Language)?', description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
        { fieldKey: 'li-999333001', questionId: salaryQid, label: salaryLabel, description: '', required: true, kind: 'text', multiline: false, options: [], block: null, revealed: true },
      ],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    for (const [qid, value] of [
      [questionIdFor("Have you completed the following level of education: Bachelor's Degree?"), 'Yes'],
      [questionIdFor('How many years of work experience do you have with React.js?'), '6'],
      [questionIdFor('How many years of work experience do you have with Swift (Programming Language)?'), '1'],
      [salaryQid, longValue],
    ]) {
      answerQuestion(home, { jobId, questionId: qid, value, scope: 'never' }, { now: NOW });
    }
    const planBefore = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(planBefore.ready, true);

    const salaryExtraHtml = `
      <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999333001">
        <p>Desired Salary*</p>
        <input required="" id="_r_sal_limit_" aria-label="Desired Salary" type="text" aria-describedby="_r_sal_limit_-info" value="">
        <p id="_r_sal_limit_-info" aria-live="polite">0/20</p>
      </div>
    `;
    const h = createFakeLinkedInHarness({ extraQuestionHtml: salaryExtraHtml });
    const res = fillApply(home, jobId, { linkedinBrowserFactory: h.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.kind, 'mismatch');
    assert.deepEqual(res.failedChecks, ['field-maxlength-exceeded']);

    const persistedForm = loadForm(home, jobId);
    assert.equal(persistedForm.progress.state, 'complete');
    assert.equal(persistedForm.fields.find((f) => f.fieldKey === 'li-999333001')?.maxLength, 20);

    const planNext = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(planNext.ready, false);
    const qGate = planNext.gates.find((g) => g.gate === 'questions');
    assert.equal(qGate.ok, false);
    assert.ok(qGate.reason.includes('Saved answer for "Desired Salary" has 23 characters, exceeding the form maximum length of 20.'));
    assert.equal(planNext.missing.some((m) => m.code === 'field-maxlength-exceeded' && m.maxLength === 20 && m.length === 23), true);
    assert.equal(planNext.fields.find((f) => f.fieldKey === 'li-999333001')?.value, longValue);
    const questionsDoc = readDocument(home, 'questions');
    assert.equal(questionsDoc.questions.find((q) => q.id === salaryQid)?.answers?.[0]?.value, longValue);
  }

  // 4. Discovery-to-prepare flow and optional field gating
  {
    const { home, jobId } = setupLinkedIn(t);
    const noticeQid = questionIdFor('Notice period');
    const optQid = questionIdFor('Optional Note');
    const longValue = 'Twenty three chars long';
    const extraHtml = `
      <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999444001">
        <p>Notice period*</p>
        <input required="" id="_r_notice_disc_" aria-label="Notice period" type="text" aria-describedby="_r_notice_disc_-info" value="">
        <p id="_r_notice_disc_-info" aria-live="polite">0/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_999444002">
        <p>Optional Note</p>
        <input id="_r_opt_disc_" aria-label="Optional Note" type="text" maxlength="20" value="">
      </div>
    `;
    setStandardAnswer(home, { topic: 'notice', value: longValue }, { now: NOW });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const hDisc = createFakeLinkedInHarness({
      extraQuestionHtml: extraHtml,
      isDisabled: ({ step, entry }) => step === 'questions' && entry.tag === 'button' && entry.innerText === 'Review',
      canAdvance: ({ step }) => step !== 'questions',
    });
    const resDisc = fillApply(home, jobId, { linkedinBrowserFactory: hDisc.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(resDisc.outcome, 'stopped');
    assert.equal(resDisc.kind, 'unplanned');

    const discoveredForm = loadForm(home, jobId);
    assert.equal(discoveredForm.fields.find((f) => f.fieldKey === 'li-999444001')?.maxLength, 20);
    assert.equal(discoveredForm.fields.find((f) => f.fieldKey === 'li-999444002')?.maxLength, 20);

    for (const [fieldKey, value] of [
      ['li-32963561428', 'Yes'],
      ['li-32963561420', '6'],
      ['li-32963561412', '1'],
    ]) {
      answerQuestion(home, { jobId, questionId: discoveredForm.fields.find((f) => f.fieldKey === fieldKey).questionId, value, scope: 'never' }, { now: NOW });
    }

    const blockedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(blockedPlan.ready, false);
    assert.equal(blockedPlan.missing.some((m) => m.fieldKey === 'li-999444001' && m.code === 'field-maxlength-exceeded'), true);

    // Fix required answer, then put a too-long answer on the OPTIONAL field -> still blocks prepareApply
    answerQuestion(home, { jobId, questionId: noticeQid, value: 'Nineteen chars ok!!', scope: 'never' }, { now: NOW });
    answerQuestion(home, { jobId, questionId: optQid, value: longValue, scope: 'never' }, { now: NOW });
    const optBlockedPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(optBlockedPlan.ready, false);
    assert.equal(optBlockedPlan.missing.some((m) => m.fieldKey === 'li-999444002' && m.required === false && m.code === 'field-maxlength-exceeded'), true);

    // Clear optional answer (left-empty) -> ready: true and fillApply reaches review
    forgetQuestion(home, optQid, { jobId, now: NOW });
    const readyPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(readyPlan.ready, true);

    const hCont = createFakeLinkedInHarness({ extraQuestionHtml: extraHtml });
    const contRes = fillApply(home, jobId, { linkedinBrowserFactory: hCont.factory, approvePlan: readyPlan.planSha256, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(contRes.outcome, 'stopped');
    assert.equal(contRes.kind, 'read');
    assert.equal(contRes.progress, 'complete');

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const hRev = createFakeLinkedInHarness({ extraQuestionHtml: extraHtml });
    const revRes = fillApply(home, jobId, { linkedinBrowserFactory: hRev.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
    assert.equal(revRes.outcome, 'review');
  }
});