import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, listJobs, recordApplication, selectJobs, syncApplication } from '../scripts/lib/applications.mjs';
import {
  abortApply,
  beginSubmit,
  completeSubmit,
  issueToken,
  prepareApply,
  readyApply,
  recordApplyStop,
  submissionDir,
} from '../scripts/lib/apply.mjs';
import { closeApplyWindow, fillApply, questionsApply, resultApply, reviewApply, sendApply } from '../scripts/lib/apply-run.mjs';
import { reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { abortBrowserApply, closeBrowserApply, openBrowserApplies, startBrowserApply } from '../scripts/lib/browser-apply.mjs';
import { FORM_PROFILE_DIR } from '../scripts/lib/form-browser.mjs';
import { validateSnapshot } from '../scripts/lib/form-page.mjs';
import { parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { MAX_DESCRIPTION_FILES, forgetDescription, pruneDescriptions, writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { newRunSummary, runDiscovery } from '../scripts/lib/discover.mjs';
import { parseLinkedInRead } from '../scripts/lib/linkedin-apply.mjs';
import { addManualJob, addManualJobFromInput } from '../scripts/lib/manual.mjs';
import { answerQuestion, forgetQuestion, listQuestions, loadForm, resolveForm, saveForm, searchOptions } from '../scripts/lib/questions.mjs';
import { clearReviewShots } from '../scripts/lib/review-shots.mjs';
import { addBoard, disableApply, enableApply, enableAutopilot, enableUnattended, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';
import {
  findCanonicalJob,
  hasVerifiedEmployerUrl,
  jobIdentityKeys,
  jobRoutes,
  leverRegionOfUrl,
  selectApplyRoute,
  selectFormRoute,
  unattendedApplyRoute,
  verifiedJobIds,
} from '../scripts/lib/sources.mjs';

const NOW = '2026-12-01T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };
const ACCOUNT_EMAIL = 'alex@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };

function runCli(home, args, { input = undefined, env = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, TZ, ...env },
    input,
    encoding: 'utf8',
  });
}

const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const leverHtml = readFileSync(new URL('./fixtures/lever-apply.html', import.meta.url), 'utf8');
const linkedinEasyApplyRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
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
      overlapPercent: 85,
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

function setupProfileAndApplicant(home, { linkedin = true, greenhouse = false, lever = false, ashby = false } = {}) {
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: 'backend',
        name: 'Backend',
        description: 'Backend roles',
        cvId: 'cv-backend-1',
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
        search: {
          keywords: ['Backend', 'Engineer', 'Python', 'Platform'],
          locations: ['Remote, Canada', 'Remote'],
          workTypes: ['remote'],
          seniority: ['mid-senior'],
          postedWithin: 'week',
        },
      },
      NOW,
    );
    writeFileSync(join(home, 'pdfs/backend.pdf'), PDF_BYTES, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });

  const profileDir = join(home, 'browser-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, 'Cookies'), 'li-cookie');

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Alex',
        lastName: 'Example',
        email: 'alex@example.com',
        phone: '+84 123 456 789',
        location: 'Remote, Canada',
        currentCompany: 'Current Co',
        links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/alexexample' }],
        cvId: 'cv-backend-1',
      },
      { confirmed: true, now: NOW },
    );
    if (linkedin) enableApply(config, 'linkedin', true, NOW);
    if (greenhouse) enableApply(config, 'greenhouse', false, NOW);
    if (lever) enableApply(config, 'lever', false, NOW);
    if (ashby) enableApply(config, 'ashby', false, NOW);
    config.autoSubmit.dailyCap = 5;
    config.autoSubmit.riskAcceptedAt = NOW;
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = NOW;
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
}

function minimalGreenhousePayload(id = 4012345, { host = 'job-boards.greenhouse.io', board = 'examplecorp', extraQuestionLabel = 'Why Example Corp?' } = {}) {
  const parsed = JSON.parse(greenhouseRaw);
  parsed.id = id;
  parsed.absolute_url = `https://${host}/${board}/jobs/${id}`;
  parsed.questions = parsed.questions.filter((q) => ['First Name', 'Last Name', 'Email', 'Phone', 'Resume/CV'].includes(q.label));
  parsed.questions.push({
    label: extraQuestionLabel,
    required: true,
    description: null,
    fields: [{ name: 'question_9001', type: 'textarea', values: [] }],
  });
  parsed.compliance = [];
  parsed.location_questions = [];
  return JSON.stringify(parsed);
}

function fakeFetchFor(handlers) {
  return async (url) => {
    const key = String(url);
    for (const [pattern, handler] of handlers) {
      if (typeof pattern === 'string' ? key === pattern : pattern.test(key)) {
        const res = typeof handler === 'function' ? await handler(key) : handler;
        return new Response(res.text ?? null, {
          status: res.status ?? 200,
          headers: { 'content-type': res.contentType ?? 'application/json' },
        });
      }
    }
    return new Response('Not found', { status: 404 });
  };
}

function buildGreenhouseBrowserHarness(home, plan, savedForm, { confirmOnSubmit = true } = {}) {
  const controls = [];
  for (const field of plan.fields) {
    const key = field.fieldKey.split(',')[0];
    if (field.kind === 'file') {
      controls.push({ tag: 'input', type: 'file', id: key, name: key, label: field.label, required: field.required === true, visible: false, files: [] });
    } else {
      controls.push({ tag: key.startsWith('question_') ? 'textarea' : 'input', type: key.startsWith('question_') ? 'textarea' : 'text', id: key, name: key, label: field.label, required: field.required === true, visible: true, value: '' });
    }
  }
  const state = {
    url: plan.form.formUrl,
    title: plan.title ?? 'Application',
    text: 'Application form',
    form: { found: true, id: 'application-form' },
    controls,
    menuOptions: [],
    iframes: [],
    alerts: [],
    sensitiveInputs: 0,
    submit: { present: true, visible: true, disabled: false, text: 'Submit application' },
    resume: { working: false, success: false, failure: false, group: true, fieldText: 'Resume/CV* Attach Enter manually', uploaderReady: true },
  };
  let clicked = false;
  let submitted = false;
  const openedUrls = [];

  const factory = ({ page, pdf }) => {
    const profileDir = join(home, FORM_PROFILE_DIR);
    return {
      resetProfile() {
        mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      },
      close() {},
      removeProfile() {
        rmSync(profileDir, { recursive: true, force: true });
      },
      open() {
        openedUrls.push(page.url);
      },
      url() {
        return state.url;
      },
      read() {
        if (submitted && confirmOnSubmit) {
          return validateSnapshot({
            ...structuredClone(state),
            url: `${plan.form.formUrl}/confirmation`,
            headings: ['Thank you for applying!'],
            text: 'Thank you for applying. Your application has been received.',
            form: { found: false, id: '' },
            submit: { present: false, visible: false, disabled: false, text: '' },
          });
        }
        return validateSnapshot(structuredClone(state));
      },
      fill(selector, text) {
        for (const c of state.controls) {
          if (selector.includes(`[id="${c.id}"]`) || selector.includes(`[name="${c.name}"]`)) c.value = text;
        }
      },
      check() {},
      uncheck() {},
      select() {},
      click() {},
      upload() {
        const resume = state.controls.find((c) => c.type === 'file');
        if (resume && pdf) {
          resume.files = [pdf.name];
          state.resume.fieldText = `Resume/CV* ${pdf.name}`;
        }
        state.resume.success = true;
      },
      checkSubmit() {},
      submit() {
        clicked = true;
        submitted = true;
      },
      wasClicked() {
        return clicked;
      },
      screenshot(path) {
        writeFileSync(path, 'png');
      },
      reviewShots(dir) {
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'png', { mode: 0o600 });
        return ['review-1.png'];
      },
      wait() {},
    };
  };
  return { factory, openedUrls };
}

function splitLinkedInStates(raw) {
  const parts = raw.split(/<!-- state: (\w+) -->/);
  const out = {};
  for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1].trim();
  return out;
}

const linkedinStates = splitLinkedInStates(linkedinEasyApplyRaw);

function tagLinkedInRefs(html) {
  let n = 0;
  const refs = [];
  const tagged = html.replace(/<(input|select|textarea|button|a)(\s[^>]*?)?>/gi, (full, tagName, attrPart = '') => {
    if (tagName.toLowerCase() === 'a' && !/\bhref\s*=/.test(attrPart)) return full;
    n += 1;
    const ref = String(n);
    const attrs = {};
    for (const m of attrPart.matchAll(/([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    const textMatch = new RegExp(`^<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i').exec(html.slice(html.indexOf(full)));
    const innerText = textMatch ? textMatch[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', name: attrs.name ?? '', attrs, innerText });
    return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
  });
  return { html: tagged, refs };
}

function createFakeLinkedInHarness() {
  const log = [];
  let step = 'job-page';
  let uploaded = false;
  let uploadHookInstalled = false;
  let targets = 0;
  let currentRefs = [];
  const inputValues = new Map();
  const checkedState = new Map([['_r_1a_', true], ['_r_1e_', false], ['_r_59_', true], ['_r_5b_', false], ['_r_5g_', true]]);
  const selectedState = new Map([['_r_11_', ['alex@example.com']], ['_r_13_', ['Vietnam (+84)']]]);
  const order = ['contact', 'resume', 'questions', 'review'];

  function buildDialogHtml(pdfName) {
    if (step === 'job-page' || step === 'discard' || step === 'sent') return null;
    let html = linkedinStates[step];
    if (step === 'resume' && uploaded && pdfName) {
      const slot = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
      const row = `<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>${pdfName}</span></p><p>12/12/2026</p></div></div><div><div aria-label="${pdfName}"><input id="_r_uploaded_" aria-label="${pdfName}" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div></div>`;
      html = html.replace(slot, row);
      checkedState.set('_r_1a_', false);
      checkedState.set('_r_uploaded_', true);
    }
    if (step === 'review' && uploaded && pdfName) html = html.replace('Alex_Example_Resume.pdf', pdfName);
    return html;
  }

  function factory({ page, pdf }) {
    let clicked = false;
    return {
      resetProfile() {},
      removeProfile() {},
      close() { log.push({ op: 'close', url: page.url }); },
      open() { log.push({ op: 'open', url: page.url }); },
      pageState() { return { state: 'ok', reason: 'Signed in.', url: page.url }; },
      read() {
        const dialogHtml = buildDialogHtml(pdf?.name ?? null);
        const taggedDialog = dialogHtml ? tagLinkedInRefs(dialogHtml) : { html: null, refs: [] };
        const otherHtmls = step === 'sent' ? ['<dialog open><h2>Application sent</h2><p>Sent!</p><button type="button">Done</button></dialog>'] : [];
        const taggedOthers = otherHtmls.map((h) => tagLinkedInRefs(h));
        currentRefs = [...taggedDialog.refs, ...taggedOthers.flatMap((o) => o.refs)];
        const state = currentRefs.map((r) => {
          const type = (r.attrs.type ?? (r.tag === 'input' ? 'text' : r.tag)).toLowerCase();
          return {
            ref: r.ref, tag: r.tag, type, id: r.id,
            value: inputValues.has(r.id) ? inputValues.get(r.id) : (r.tag === 'button' || r.tag === 'a' || type === 'file' ? '' : (r.attrs.value ?? '')),
            checked: checkedState.has(r.id) ? checkedState.get(r.id) : 'checked' in r.attrs,
            selected: selectedState.has(r.id) ? selectedState.get(r.id) : [],
            disabled: false, visible: true,
          };
        });
        return parseLinkedInRead({
          url: page.url, title: 'Backend Engineer | LinkedIn',
          easyApply: taggedDialog.html, otherDialogs: taggedOthers.map((o) => o.html),
          state, applyButton: step === 'job-page' ? { count: 1, ref: '100' } : { count: 0, ref: '' },
          topText: step === 'sent' ? 'Applied 1 second ago' : '', alerts: [], toasts: [], iframes: [], sensitiveInputs: 0,
        });
      },
      press(ref, action) {
        if (action === 'open') step = 'contact';
        else if (action === 'advance') {
          const idx = order.indexOf(step);
          if (idx >= 0 && idx < order.length - 1) step = order[idx + 1];
        } else if (action === 'upload-button') targets = uploadHookInstalled ? 1 : 0;
        else if (action === 'discard') step = 'job-page';
      },
      fill(ref, text) {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) inputValues.set(entry.id, text);
      },
      select(ref, label) {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) selectedState.set(entry.id, [label]);
      },
      check(ref) {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) {
          if (entry.name) for (const o of currentRefs) if (o.name === entry.name && o.id) checkedState.set(o.id, false);
          checkedState.set(entry.id, true);
        }
      },
      uncheck(ref) {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) checkedState.set(entry.id, false);
      },
      installUploadHook() { uploadHookInstalled = true; },
      uploadTargets() { return targets; },
      upload() { uploaded = true; },
      submit() { clicked = true; step = 'sent'; },
      wasClicked() { return clicked; },
      screenshot(path) { writeFileSync(path, 'png'); },
      reviewShots(dir) {
        clearReviewShots(dir);
        writeFileSync(join(dir, 'review-1.png'), 'png', { mode: 0o600 });
        return ['review-1.png'];
      },
      discardAndClose() { log.push({ op: 'discardAndClose', url: page.url }); },
      wait() {},
    };
  }
  return { factory, log };
}

test('1. Gap 4 end-to-end: LinkedIn non-Easy-Apply then Greenhouse US discovers description, exposes applyRoute, questions/answers via either id, enforces consent, submits once', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: false });

  let linkedinDetailCalls = 0;
  let greenhouseDescribeCalls = 0;
  const sources = [
    {
      source: 'linkedin',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: '4000000001',
            source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/4000000001/',
            title: 'Backend Engineer (Python)',
            company: 'Example Corp',
            location: 'Remote, Canada',
            workType: 'remote',
            postedAt: null,
            easyApply: false,
          },
        });
        return { status: 'ok', reason: null, complete: true };
      },
      describe: async (candidates) => {
        linkedinDetailCalls += candidates.length;
        return { descriptionSource: 'detail-page', opened: candidates.length, failed: [], deferred: 0 };
      },
    },
    {
      source: 'greenhouse',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: '4012345',
            source: 'greenhouse',
            board: 'examplecorp',
            url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
            title: 'Backend Engineer (Python)',
            company: 'Example Corp',
            location: 'Remote, Canada',
            workType: 'remote',
            postedAt: null,
            easyApply: null,
          },
        });
        return { status: 'ok', reason: null, complete: true };
      },
      describe: async (candidates) => {
        greenhouseDescribeCalls += candidates.length;
        assert.deepEqual(candidates, [{ id: 'greenhouse:4012345', board: 'examplecorp', sourceId: '4012345' }]);
        return { texts: new Map([['greenhouse:4012345', 'Greenhouse full role description.']]), fetched: 1, failed: [], deferred: 0, reason: null };
      },
    },
  ];

  const summary = newRunSummary({ startedAt: NOW, pages: 1, headed: false, profileIds: ['backend'], browser: 'agent-browser' });
  const { exitCode, summary: runSum } = await runDiscovery({ home, summary, sources, blocklist: [], clock: () => new Date(NOW) });
  assert.equal(exitCode, 0);
  assert.equal(greenhouseDescribeCalls, 1);
  assert.equal(linkedinDetailCalls, 0);
  assert.equal(runSum.descriptions.readOneByOne, 1);

  const jobs = readDocument(home, 'jobs').jobs;
  assert.deepEqual(Object.keys(jobs), ['linkedin:4000000001']);
  const canonical = jobs['linkedin:4000000001'];
  assert.equal(canonical.alternates.length, 1);
  assert.deepEqual(canonical.alternates[0], {
    id: 'greenhouse:4012345',
    url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    board: 'examplecorp',
    region: 'us',
  });
  assert.ok(canonical.descriptionFile);
  assert.equal(readFileSync(join(home, canonical.descriptionFile), 'utf8'), 'Greenhouse full role description.\n');

  const listed = listJobs(home);
  assert.equal(listed.jobs[0].applyRoute.id, 'greenhouse:4012345');
  assert.equal(listed.jobs[0].applyRoute.source, 'greenhouse');
  assert.equal(listed.jobs[0].applyRoute.board, 'examplecorp');
  assert.equal(listed.jobs[0].applyRoute.region, 'us');

  updateDocument(home, 'jobs', (doc) => {
    const job = doc.jobs['linkedin:4000000001'];
    job.cvDecision = makeFreshDecision(home, job);
  });
  const selected = selectJobs(home, ['greenhouse:4012345'], 'backend', { now: NOW });
  assert.equal(selected.selected[0].id, 'linkedin:4000000001');

  const fetchImpl = fakeFetchFor([
    ['https://boards-api.greenhouse.io/robots.txt', { status: 404 }],
    ['https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true', { text: minimalGreenhousePayload(4012345, { host: 'boards.greenhouse.io' }) }],
  ]);
  const qRes = await questionsApply(home, 'linkedin:4000000001', { fetchImpl, now: NOW });
  assert.equal(qRes.jobId, 'linkedin:4000000001');
  assert.equal(qRes.routeJobId, 'greenhouse:4012345');
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4000000001'].alternates[0].url, 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345');

  const qId = qRes.questions[0].questionId;
  answerQuestion(home, { jobId: 'greenhouse:4012345', questionId: qId, value: 'Great engineering team.', scope: 'never' }, { now: NOW });
  assert.equal(resolveForm(home, 'linkedin:4000000001').counts.toAsk, 0);

  const blockedPlan = prepareApply(home, 'linkedin:4000000001', { now: NOW, timeZone: TZ });
  assert.equal(blockedPlan.ready, false);
  assert.equal(blockedPlan.source, 'greenhouse');
  assert.equal(blockedPlan.gates.find((g) => g.gate === 'source')?.ok, false);
  assert.match(blockedPlan.gates.find((g) => g.gate === 'source')?.reason, /Greenhouse/);

  updateDocument(home, 'config', (config) => enableApply(config, 'greenhouse', false, NOW));
  const readyPlan = prepareApply(home, 'greenhouse:4012345', { now: NOW, timeZone: TZ });
  assert.equal(readyPlan.ready, true);
  assert.equal(readyPlan.jobId, 'linkedin:4000000001');
  assert.equal(readyPlan.source, 'greenhouse');
  assert.equal(readyPlan.route.id, 'greenhouse:4012345');

  const harness = buildGreenhouseBrowserHarness(home, readyPlan, loadForm(home, 'greenhouse:4012345'));
  const filled = fillApply(home, 'greenhouse:4012345', { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled.outcome, 'review');
  assert.equal(harness.openedUrls[0], 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345');

  const sent = sendApply(home, 'linkedin:4000000001', { browserFactory: harness.factory, token: filled.sendToken, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent.outcome, 'sent');
  assert.equal('mcpPayload' in sent, false);
  const apps = readDocument(home, 'applications').applications;
  assert.equal(apps.length, 1);
  assert.equal(apps[0].jobId, 'linkedin:4000000001');
  assert.equal(apps[0].routeJobId, 'greenhouse:4012345');
  assert.equal(apps[0].source, 'greenhouse');
  assert.equal(apps[0].accountEmail, ACCOUNT_EMAIL);
  assert.deepEqual(apps[0].identityKeys, ['linkedin:4000000001', 'greenhouse:4012345']);
  assert.equal(syncApplication(home, 'linkedin:4000000001', { account: LIVE_ACCOUNT }).mcpPayload.externalJobKey, 'linkedin:4000000001');
});

test('2. Reverse discovery order, Lever/Ashby board-list descriptions, and Lever/Greenhouse EU upgrades on primary and alternate records', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, lever: true, ashby: true });

  const leverId = '0a1b2c3d-0000-4000-8000-000000000001';
  const ashbyId = '1b2c3d4e-0000-4000-8000-000000000001';

  const sources1 = [
    {
      source: 'lever',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: leverId, source: 'lever', board: 'examplecorp',
            url: `https://jobs.lever.co/examplecorp/${leverId}`,
            title: 'Senior Flutter Engineer', company: 'Example Corp', location: 'Remote', workType: 'remote', postedAt: null, easyApply: null,
          },
          description: 'Lever board list description.',
        });
        return { status: 'ok', reason: null, complete: true };
      },
    },
    {
      source: 'linkedin',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: '4000000010', source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/4000000010/',
            title: 'Senior Flutter Engineer', company: 'Example Corp', location: 'Remote', workType: 'remote', postedAt: null, easyApply: true,
          },
        });
        found.push({
          profileId: 'backend',
          card: {
            id: '4000000011', source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/4000000011/',
            title: 'Staff Ashby Engineer', company: 'Ashby Co', location: 'Remote', workType: 'remote', postedAt: null, easyApply: false,
          },
        });
        return { status: 'ok', reason: null, complete: true };
      },
    },
    {
      source: 'ashby',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: ashbyId, source: 'ashby', board: 'ashbyco',
            url: `https://jobs.ashbyhq.com/ashbyco/${ashbyId}`,
            title: 'Staff Ashby Engineer', company: 'Ashby Co', location: 'Remote', workType: 'remote', postedAt: null, easyApply: null,
          },
          description: 'Ashby board list description.',
        });
        return { status: 'ok', reason: null, complete: true };
      },
    },
  ];

  const summary = newRunSummary({ startedAt: NOW, pages: 1, headed: false, profileIds: ['backend'], browser: 'agent-browser' });
  await runDiscovery({ home, summary, sources: sources1, blocklist: [], clock: () => new Date(NOW) });

  const jobsAfter = readDocument(home, 'jobs').jobs;
  const leverPrimary = jobsAfter[`lever:${leverId}`];
  assert.ok(leverPrimary);
  assert.equal(readFileSync(join(home, leverPrimary.descriptionFile), 'utf8'), 'Lever board list description.\n');
  assert.equal(leverPrimary.alternates[0].id, 'linkedin:4000000010');
  assert.equal(selectApplyRoute(leverPrimary, { config: readDocument(home, 'config'), mode: 'assisted' }).id, `lever:${leverId}`);

  const ashbyAlt = jobsAfter['linkedin:4000000011'];
  assert.ok(ashbyAlt);
  assert.equal(readFileSync(join(home, ashbyAlt.descriptionFile), 'utf8'), 'Ashby board list description.\n');
  assert.equal(ashbyAlt.alternates[0].id, `ashby:${ashbyId}`);

  // Re-adding a Lever EU link upgrades URL and region on primary Lever job
  addManualJob(home, { title: 'Senior Flutter Engineer', company: 'Example Corp', location: 'Remote', url: `https://jobs.eu.lever.co/examplecorp/${leverId}` }, { now: '2026-12-02T00:00:00.000Z' });
  const upgradedPrimary = readDocument(home, 'jobs').jobs[`lever:${leverId}`];
  assert.equal(upgradedPrimary.url, `https://jobs.eu.lever.co/examplecorp/${leverId}`);
  assert.equal(leverRegionOfUrl(upgradedPrimary.url), 'eu');
  assert.equal(jobRoutes(upgradedPrimary)[0].region, 'eu');

  // Re-adding a Greenhouse EU link upgrades URL and region on an alternate record
  addManualJob(home, { title: 'Staff Ashby Engineer', company: 'Ashby Co', location: 'Remote', url: 'https://job-boards.greenhouse.io/ashbyco/jobs/991122' }, { now: NOW });
  addManualJob(home, { title: 'Staff Ashby Engineer', company: 'Ashby Co', location: 'Remote', url: 'https://job-boards.eu.greenhouse.io/ashbyco/jobs/991122' }, { now: '2026-12-02T00:00:00.000Z' });
  const upgradedAlt = readDocument(home, 'jobs').jobs['linkedin:4000000011'].alternates.find((a) => a.id === 'greenhouse:991122');
  assert.equal(upgradedAlt.url, 'https://job-boards.eu.greenhouse.io/ashbyco/jobs/991122');
  assert.equal(upgradedAlt.region, 'eu');
});

test('3. Greenhouse EU vs US region enforcement on alternate route and cached form invalidation on board/region change', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: false, greenhouse: true });
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: 'linkedin:4000000020',
      source: 'linkedin',
      sourceId: '4000000020',
      url: 'https://www.linkedin.com/jobs/view/4000000020/',
      title: 'EU Engineer',
      company: 'EuroCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:770011', url: 'https://job-boards.greenhouse.io/euroco/jobs/770011', board: 'euroco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs['linkedin:4000000020'] = entry;
  });

  const fetchEu = fakeFetchFor([
    ['https://boards-api.greenhouse.io/robots.txt', { status: 404 }],
    ['https://boards-api.greenhouse.io/v1/boards/euroco/jobs/770011?questions=true', { text: minimalGreenhousePayload(770011, { host: 'job-boards.eu.greenhouse.io', board: 'euroco' }) }],
  ]);
  const res = await questionsApply(home, 'linkedin:4000000020', { fetchImpl: fetchEu, now: NOW });
  assert.equal(res.routeJobId, 'greenhouse:770011');
  assert.equal(res.region, 'eu');
  const altAfter = readDocument(home, 'jobs').jobs['linkedin:4000000020'].alternates[0];
  assert.equal(altAfter.url, 'https://job-boards.eu.greenhouse.io/euroco/jobs/770011');
  assert.equal(altAfter.region, 'eu');

  answerQuestion(home, { jobId: 'linkedin:4000000020', questionId: res.questions[0].questionId, value: 'Excited about EuroCo.', scope: 'never' }, { now: NOW });

  const assistedPlan = prepareApply(home, 'linkedin:4000000020', { now: NOW, timeZone: TZ });
  assert.equal(assistedPlan.ready, true);

  const autoPlan = prepareApply(home, 'linkedin:4000000020', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlan.ready, false);
  assert.match(autoPlan.gates.find((g) => g.gate === 'unattended')?.reason, /EU job boards/);

  // Changing board or region invalidates the cached form until apply questions re-reads it
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000020'].alternates[0].url = 'https://job-boards.greenhouse.io/euroco/jobs/770011';
    doc.jobs['linkedin:4000000020'].alternates[0].region = 'us';
  });
  const staleRegionPlan = prepareApply(home, 'linkedin:4000000020', { now: NOW, timeZone: TZ });
  assert.equal(staleRegionPlan.ready, false);
  assert.equal(staleRegionPlan.gates.find((g) => g.gate === 'form')?.ok, false);
  assert.match(staleRegionPlan.gates.find((g) => g.gate === 'form')?.reason, /another Greenhouse job board/);
});

test('4. Deferred or failed Greenhouse alternate description keeps LinkedIn detail fallback eligible', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  const liOpened = [];
  const sources = [
    {
      source: 'linkedin',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: '4000000030', source: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4000000030/',
            title: 'Backend Deferred Role', company: 'DefCo', location: 'Remote', workType: 'remote', postedAt: null, easyApply: false,
          },
        });
        return { status: 'ok', reason: null, complete: true };
      },
      describe: async (candidates) => {
        liOpened.push(...candidates.map((c) => c.id));
        return { descriptionSource: 'detail-page', opened: candidates.length, failed: [], deferred: 0 };
      },
    },
    {
      source: 'greenhouse',
      read: async (found) => {
        found.push({
          profileId: 'backend',
          card: {
            id: '880011', source: 'greenhouse', board: 'defco',
            url: 'https://job-boards.greenhouse.io/defco/jobs/880011',
            title: 'Backend Deferred Role', company: 'DefCo', location: 'Remote', workType: 'remote', postedAt: null, easyApply: null,
          },
        });
        return { status: 'ok', reason: null, complete: true };
      },
      describe: async () => ({ texts: new Map(), fetched: 0, failed: [], deferred: 1, reason: 'deferred batch' }),
    },
  ];

  const summary = newRunSummary({ startedAt: NOW, pages: 1, headed: false, profileIds: ['backend'], browser: 'agent-browser' });
  await runDiscovery({ home, summary, sources, blocklist: [], clock: () => new Date(NOW) });
  assert.deepEqual(liOpened, ['linkedin:4000000030']);
});

test('5. Manual link re-add upgrades gh_jid and skips redundant board API fetch when canonical job already has or forgot a description', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });
  updateDocument(home, 'config', (config) => {
    addBoard(config, { source: 'greenhouse', board: 'fabrikam', company: 'Fabrikam' }, NOW);
  });

  const li = addManualJob(home, {
    title: 'Platform Engineer',
    company: 'Fabrikam',
    location: 'Remote',
    url: 'https://www.linkedin.com/jobs/view/4000000040/',
    description: 'Already pasted description.',
  }, { now: NOW });
  assert.equal(li.outcome, 'new');

  let fetchCalls = 0;
  const countingFetch = async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  };

  // Re-add gh_jid careers link — skipped fetch because canonical LinkedIn job already has description
  const ghJidRes = await addManualJobFromInput(home, {
    title: 'Platform Engineer',
    company: 'Fabrikam',
    location: 'Remote',
    url: 'https://careers.fabrikam.example/jobs?gh_jid=8172510',
  }, { now: '2026-12-02T00:00:00.000Z', fetchImpl: countingFetch });
  assert.equal(ghJidRes.outcome, 'duplicate');
  assert.equal(fetchCalls, 0);

  // Forget description on canonical job and re-add verified Greenhouse board URL — still skips fetch, upgrades URL & region
  forgetDescription(home, 'linkedin:4000000040', { now: '2026-12-02T12:00:00.000Z' });
  await addManualJobFromInput(home, {
    title: 'Platform Engineer',
    company: 'Fabrikam',
    location: 'Remote',
    url: 'https://job-boards.eu.greenhouse.io/fabrikam/jobs/8172510',
  }, { now: '2026-12-03T00:00:00.000Z', fetchImpl: countingFetch });
  assert.equal(fetchCalls, 0);

  const alt = readDocument(home, 'jobs').jobs['linkedin:4000000040'].alternates[0];
  assert.equal(alt.url, 'https://job-boards.eu.greenhouse.io/fabrikam/jobs/8172510');
  assert.equal(alt.board, 'fabrikam');
  assert.equal(alt.region, 'eu');
  assert.equal(hasVerifiedEmployerUrl('greenhouse', alt.url), true);
});

test('6. Confirmed unsupported Greenhouse careers site falls back to another verified enabled route when present and refuses otherwise', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  const makeJob = (withEasyApply) => {
    const entry = {
      id: 'linkedin:4000000050',
      source: 'linkedin',
      sourceId: '4000000050',
      url: 'https://www.linkedin.com/jobs/view/4000000050/',
      title: 'Careers Site Role',
      company: 'CustomCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: withEasyApply,
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:550011', url: 'https://job-boards.greenhouse.io/customco/jobs/550011', board: 'customco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    return entry;
  };

  saveForm(home, 'greenhouse:550011', {
    jobId: 'linkedin:4000000050',
    routeJobId: 'greenhouse:550011',
    source: 'greenhouse',
    board: 'customco',
    region: null,
    formUrl: 'https://job-boards.greenhouse.io/customco/jobs/550011',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/customco/jobs/550011?questions=true',
    fetchedAt: NOW,
    page: { region: null, url: 'https://careers.customco.example/apply' },
    fields: [],
    standard: [],
    onScreenOnly: [],
  });

  // With Easy Apply enabled, falls back to LinkedIn Easy Apply
  updateDocument(home, 'jobs', (doc) => { doc.jobs['linkedin:4000000050'] = makeJob(true); });
  const fallbackPlan = prepareApply(home, 'linkedin:4000000050', { now: NOW, timeZone: TZ });
  assert.equal(fallbackPlan.ready, true);
  assert.equal(fallbackPlan.source, 'linkedin');
  assert.equal(fallbackPlan.route.id, 'linkedin:4000000050');

  // Without Easy Apply, refuses with the careers-site reason
  updateDocument(home, 'jobs', (doc) => { doc.jobs['linkedin:4000000050'] = makeJob(false); });
  const refusedPlan = prepareApply(home, 'linkedin:4000000050', { now: NOW, timeZone: TZ });
  assert.equal(refusedPlan.ready, false);
  assert.equal(refusedPlan.source, 'greenhouse');
  assert.match(refusedPlan.gates.find((g) => g.gate === 'form')?.reason, /own careers site \(careers\.customco\.example\)/);
});

test('7. Mixed enabled routes: route="linkedin" pins assisted first-read through fillApply, then unattended mode uses Easy Apply', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, ashby: true });
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));

  const ashbyId = '2b3c4d5e-0000-4000-8000-000000000001';
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: `ashby:${ashbyId}`,
      source: 'ashby',
      sourceId: ashbyId,
      board: 'mixco',
      url: `https://jobs.ashbyhq.com/mixco/${ashbyId}`,
      title: 'Mixed Route Role',
      company: 'MixCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: null,
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'linkedin:4000000060', url: 'https://www.linkedin.com/jobs/view/4000000060/', firstSeenAt: NOW, lastSeenAt: NOW, easyApply: true },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs[`ashby:${ashbyId}`] = entry;
  });

  // Assisted default picks Ashby, so explicit route:'linkedin' pins LinkedIn first-read
  const defaultAssisted = prepareApply(home, `ashby:${ashbyId}`, { now: NOW, timeZone: TZ });
  assert.equal(defaultAssisted.source, 'ashby');

  const pinnedPlan = prepareApply(home, `ashby:${ashbyId}`, { route: 'linkedin', now: NOW, timeZone: TZ });
  assert.equal(pinnedPlan.ready, true);
  assert.equal(pinnedPlan.source, 'linkedin');
  assert.equal(pinnedPlan.route.id, 'linkedin:4000000060');
  assert.equal(pinnedPlan.routePinned, true);

  const liHarness = createFakeLinkedInHarness();
  const firstFill = fillApply(home, `ashby:${ashbyId}`, { linkedinBrowserFactory: liHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(firstFill.outcome, 'stopped');
  assert.equal(firstFill.kind, 'unplanned');

  const savedLiForm = loadForm(home, 'linkedin:4000000060');
  assert.equal(savedLiForm.jobId, `ashby:${ashbyId}`);
  assert.equal(savedLiForm.routeJobId, 'linkedin:4000000060');

  const resolvedLi = resolveForm(home, `ashby:${ashbyId}`);
  for (const q of resolvedLi.questions) {
    if (q.answer.state === 'ask') {
      answerQuestion(home, {
        jobId: `ashby:${ashbyId}`,
        questionId: q.questionId,
        value: q.kind === 'number' ? 5 : q.options[0] ?? 'Yes',
        scope: 'never',
      }, { now: NOW });
    }
  }

  // Now unattended prepare picks LinkedIn Easy Apply and is ready
  const autoPlan = prepareApply(home, `ashby:${ashbyId}`, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoPlan.ready, true);
  assert.equal(autoPlan.source, 'linkedin');
  assert.equal(autoPlan.route.id, 'linkedin:4000000060');
});

test('8. Persisted destination routes resultApply, closeApplyWindow, and recordApplyStop while beginSubmit revalidates live consent', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: 'linkedin:4000000070',
      source: 'linkedin',
      sourceId: '4000000070',
      url: 'https://www.linkedin.com/jobs/view/4000000070/',
      title: 'Stop Route Role',
      company: 'StopCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:660011', url: 'https://job-boards.greenhouse.io/stopco/jobs/660011', board: 'stopco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs['linkedin:4000000070'] = entry;
  });

  const fetchImpl = fakeFetchFor([
    ['https://boards-api.greenhouse.io/robots.txt', { status: 404 }],
    ['https://boards-api.greenhouse.io/v1/boards/stopco/jobs/660011?questions=true', { text: minimalGreenhousePayload(660011, { board: 'stopco' }) }],
  ]);
  const qRes = await questionsApply(home, 'linkedin:4000000070', { fetchImpl, now: NOW });
  answerQuestion(home, { jobId: 'linkedin:4000000070', questionId: qRes.questions[0].questionId, value: 'Ready to contribute.', scope: 'never' }, { now: NOW });

  const plan = prepareApply(home, 'linkedin:4000000070', { now: NOW, timeZone: TZ });
  const harness = buildGreenhouseBrowserHarness(home, plan, loadForm(home, 'greenhouse:660011'), { confirmOnSubmit: false });
  const filled = fillApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filled.outcome, 'review');

  // Turning off Greenhouse before send must block beginSubmit
  updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
  assert.throws(
    () => beginSubmit(home, { jobId: 'linkedin:4000000070', token: filled.sendToken, planSha256: filled.planSha256, screenSha256: filled.screenSha256, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /Applying on Greenhouse is off/.test(err.message),
  );

  // Pre-submit recordApplyStop and closeApplyWindow still target Greenhouse (not LinkedIn), and Greenhouse pause resets the next day without affecting LinkedIn
  const stopRes = recordApplyStop(home, { jobId: 'linkedin:4000000070', kind: 'verification', now: NOW, timeZone: TZ });
  assert.equal(stopRes.effects.includes('linkedin-switched-off'), false);
  assert.equal(stopRes.effects.includes('site-paused-today'), true);
  assert.equal(readDocument(home, 'config').apply.linkedinOff, null);

  let formCloseCalled = false;
  let liCloseCalled = false;
  const closeResult = closeApplyWindow(home, 'linkedin:4000000070', {
    lockHeld: true,
    browserFactory: () => ({ close() { formCloseCalled = true; }, removeProfile() {} }),
    linkedinBrowserFactory: () => ({ close() { liCloseCalled = true; }, discardAndClose() { liCloseCalled = true; } }),
  });
  assert.equal(closeResult, true);
  assert.equal(formCloseCalled, true);
  assert.equal(liCloseCalled, false);

  // Re-enable Greenhouse, confirm Greenhouse is paused on NOW while next day resets, re-fill, submit unconfirmed, then disable Greenhouse and confirm resultApply still routes to Greenhouse
  const NEXT_DAY = '2026-12-11T10:00:00.000Z';
  updateDocument(home, 'config', (config) => enableApply(config, 'greenhouse', false, NOW));
  abortApply(home, 'linkedin:4000000070', { now: NOW });
  assert.throws(
    () => fillApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 }),
    (err) => err instanceof UserError && /Greenhouse applying is stopped for the rest of today/.test(err.message),
  );
  const filled2 = fillApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, now: NEXT_DAY, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const sent2 = sendApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, token: filled2.sendToken, account: LIVE_ACCOUNT, now: NEXT_DAY, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent2.outcome, 'unconfirmed');

  updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
  const confirmHarness = buildGreenhouseBrowserHarness(home, plan, loadForm(home, 'greenhouse:660011'), { confirmOnSubmit: true });
  // Simulate submit already occurred in confirmHarness
  const confirmFactory = (opts) => {
    const b = confirmHarness.factory(opts);
    b.submit();
    return b;
  };
  const resultRes = resultApply(home, 'greenhouse:660011', { browserFactory: confirmFactory, now: NEXT_DAY, limits: FAST_LIMITS });
  assert.equal(resultRes.outcome, 'sent');
  assert.equal(confirmHarness.openedUrls.length, 0);
});

test('9. Verified-alias answer isolation: canonical/alternate reuse, replacement, forget, while untrusted applyUrl never authorizes reuse', async (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000080'] = {
      id: 'linkedin:4000000080',
      source: 'linkedin',
      sourceId: '4000000080',
      url: 'https://www.linkedin.com/jobs/view/4000000080/',
      title: 'Verified Alias Role',
      company: 'AliasCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      applyUrl: 'https://job-boards.greenhouse.io/otherco/jobs/998877',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:112233', url: 'https://job-boards.greenhouse.io/aliasco/jobs/112233', board: 'aliasco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    doc.jobs['greenhouse:998877'] = {
      id: 'greenhouse:998877',
      source: 'greenhouse',
      sourceId: '998877',
      board: 'otherco',
      url: 'https://job-boards.greenhouse.io/otherco/jobs/998877',
      title: 'Unverified Link Role',
      company: 'OtherCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [],
    };
  });

  const formPayload = minimalGreenhousePayload(112233, { board: 'aliasco', extraQuestionLabel: 'Why join us?' });
  const otherPayload = minimalGreenhousePayload(998877, { board: 'otherco', extraQuestionLabel: 'Why join us?' });
  const fetchImpl = fakeFetchFor([
    ['https://boards-api.greenhouse.io/robots.txt', { status: 404 }],
    ['https://boards-api.greenhouse.io/v1/boards/aliasco/jobs/112233?questions=true', { text: formPayload }],
    ['https://boards-api.greenhouse.io/v1/boards/otherco/jobs/998877?questions=true', { text: otherPayload }],
  ]);

  const resAlias = await questionsApply(home, 'linkedin:4000000080', { fetchImpl, now: NOW });
  const resOther = await questionsApply(home, 'greenhouse:998877', { fetchImpl, now: NOW });
  const qId = resAlias.questions[0].questionId;

  // Answer via alternate id -> stored under canonical id, resolves under both canonical and alternate
  answerQuestion(home, { jobId: 'greenhouse:112233', questionId: qId, value: 'Answer v1', scope: 'never' }, { now: NOW });
  assert.equal(resolveForm(home, 'linkedin:4000000080').questions[0].answer.value, 'Answer v1');
  assert.equal(resolveForm(home, 'greenhouse:112233').questions[0].answer.value, 'Answer v1');

  // Untrusted applyUrl (greenhouse:998877) must NOT see the job-only answer
  assert.equal(resolveForm(home, 'greenhouse:998877').questions[0].answer.state, 'ask');
  assert.deepEqual(verifiedJobIds(readDocument(home, 'jobs').jobs['linkedin:4000000080']), ['linkedin:4000000080', 'greenhouse:112233']);

  // Seed legacy alternate-scoped answer directly and verify replacement cleans it up
  updateDocument(home, 'questions', (doc) => {
    const entry = doc.questions.find((q) => q.id === qId);
    entry.answers.push({ ...entry.answers[0], jobId: 'greenhouse:112233', value: 'Stale alt answer', savedAt: '2026-12-01T11:00:00.000Z' });
  });
  answerQuestion(home, { jobId: 'linkedin:4000000080', questionId: qId, value: 'Answer v2', scope: 'never' }, { now: '2026-12-01T12:00:00.000Z' });
  const bankEntry = readDocument(home, 'questions').questions.find((q) => q.id === qId);
  assert.equal(bankEntry.answers.length, 1);
  assert.equal(bankEntry.answers[0].value, 'Answer v2');
  assert.equal(bankEntry.answers[0].jobId, 'linkedin:4000000080');

  // forgetQuestion via alternate id forgets canonical answer too
  const forgot = forgetQuestion(home, qId, { jobId: 'greenhouse:112233', now: NOW });
  assert.equal(forgot.answersRemoved, 1);
  assert.equal(forgot.questionRemoved, true);
});

test('10. Unified duplicate and pending protection across canonical, alternate, legacy manual, and untrusted applyUrl in both directions', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true, lever: true });

  const leverId = '3c4d5e6f-0000-4000-8000-000000000001';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000090'] = {
      id: 'linkedin:4000000090',
      source: 'linkedin',
      sourceId: '4000000090',
      url: 'https://www.linkedin.com/jobs/view/4000000090/',
      title: 'Dup Linked Role',
      company: 'DupCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      applyUrl: 'https://job-boards.greenhouse.io/dupco/jobs/445566',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: `lever:${leverId}`, url: `https://jobs.lever.co/dupco/${leverId}`, board: 'dupco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    doc.jobs['greenhouse:445566'] = {
      id: 'greenhouse:445566',
      source: 'greenhouse',
      sourceId: '445566',
      board: 'dupco',
      url: 'https://job-boards.greenhouse.io/dupco/jobs/445566',
      title: 'Dup Linked Role GH',
      company: 'DupCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [],
    };
  });

  // Case A: legacy manual application recorded under alternate lever id (no identityKeys) blocks canonical and applyUrl-linked greenhouse job
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({
      jobId: `lever:${leverId}`,
      title: 'Dup Linked Role',
      company: 'DupCo',
      source: 'lever',
      mode: 'manual',
      appliedDate: '2026-12-01',
      status: 'applied',
    });
  });

  const planCanonical = prepareApply(home, 'linkedin:4000000090', { now: NOW, timeZone: TZ });
  assert.equal(planCanonical.gates.find((g) => g.gate === 'duplicate')?.ok, false);

  const planApplyUrl = prepareApply(home, 'greenhouse:445566', { now: NOW, timeZone: TZ });
  assert.equal(planApplyUrl.gates.find((g) => g.gate === 'duplicate')?.ok, false);

  const recCanonical = recordApplication(home, { jobId: 'linkedin:4000000090', appliedDate: '2026-12-01' }, { now: NOW });
  assert.equal(recCanonical.outcome, 'already-recorded');

  const recAdHocGh = recordApplication(home, { title: 'Dup Linked Role', company: 'DupCo', url: 'https://job-boards.greenhouse.io/dupco/jobs/445566', appliedDate: '2026-12-01' }, { now: NOW });
  assert.equal(recAdHocGh.outcome, 'already-recorded');

  // Case B: pending submit on canonical job blocks recordApplication via ad-hoc Lever or Greenhouse URL
  updateDocument(home, 'applications', (doc) => { doc.applications = []; });
  updateDocument(home, 'pending', (doc) => {
    doc.pending = [{
      jobId: 'linkedin:4000000090',
      routeJobId: `lever:${leverId}`,
      source: 'lever',
      title: 'Dup Linked Role',
      company: 'DupCo',
      localDate: '2026-12-01',
      submittedAt: NOW,
    }];
  });
  assert.throws(
    () => recordApplication(home, { title: 'Dup Linked Role', company: 'DupCo', url: 'https://job-boards.greenhouse.io/dupco/jobs/445566', appliedDate: '2026-12-01' }, { now: NOW }),
    (err) => err instanceof UserError && /pending submit for linkedin:4000000090/.test(err.message),
  );
  assert.throws(
    () => recordApplication(home, { title: 'Dup Linked Role', company: 'DupCo', url: `https://jobs.lever.co/dupco/${leverId}`, appliedDate: '2026-12-01' }, { now: NOW }),
    (err) => err instanceof UserError && /pending submit for linkedin:4000000090/.test(err.message),
  );

  // Confirm helper exports check
  assert.ok(findCanonicalJob(readDocument(home, 'jobs').jobs, `lever:${leverId}`));
  assert.deepEqual(jobIdentityKeys(readDocument(home, 'jobs').jobs['linkedin:4000000090']), ['linkedin:4000000090', `lever:${leverId}`, 'greenhouse:445566']);
  assert.equal(unattendedApplyRoute(readDocument(home, 'jobs').jobs['linkedin:4000000090'], readDocument(home, 'config')).id, `lever:${leverId}`);
  assert.equal(selectFormRoute(readDocument(home, 'jobs').jobs['linkedin:4000000090']).id, `lever:${leverId}`);
});

test('11. Autopilot route wiring & mixed-route workflows', async (t) => {
  // Part A: Non-Easy-Apply LinkedIn with US Greenhouse alternate is shortlisted without failing form gate, and review jobs surface in reportAutopilot
  const homeA = makeHome(t);
  setupProfileAndApplicant(homeA, { linkedin: true, greenhouse: true });
  updateDocument(homeA, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
  });

  updateDocument(homeA, 'jobs', (doc) => {
    const shortlistJob = {
      id: 'linkedin:4100000001',
      source: 'linkedin',
      sourceId: '4100000001',
      url: 'https://www.linkedin.com/jobs/view/4100000001/',
      title: 'Backend Engineer',
      company: 'AutoCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      status: 'new',
      selectedProfileId: null,
      lastSeenAt: NOW,
      alternates: [
        { id: 'greenhouse:101010', url: 'https://job-boards.greenhouse.io/autoco/jobs/101010', board: 'autoco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    writeJobDescription(homeA, shortlistJob, 'Build and maintain Python PostgreSQL backend services.', { source: 'board-api', now: NOW });
    shortlistJob.cvDecision = makeFreshDecision(homeA, shortlistJob);
    doc.jobs[shortlistJob.id] = shortlistJob;

    const reviewJob = {
      id: 'linkedin:4100000002',
      source: 'linkedin',
      sourceId: '4100000002',
      url: 'https://www.linkedin.com/jobs/view/4100000002/',
      title: 'Backend Engineer Review',
      company: 'ReviewCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      status: 'new',
      selectedProfileId: null,
      lastSeenAt: NOW,
      alternates: [
        { id: 'greenhouse:202020', url: 'https://job-boards.greenhouse.io/reviewco/jobs/202020', board: 'reviewco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    writeJobDescription(homeA, reviewJob, 'Backend Python PostgreSQL role needing review.', { source: 'board-api', now: NOW });
    reviewJob.cvDecision = makeFreshDecision(homeA, reviewJob, {
      needsReview: true,
      reviewReasons: ['Only generic tags matched.'],
    });
    doc.jobs[reviewJob.id] = reviewJob;
  });

  const slA = shortlistAutopilot(homeA, { now: NOW, timeZone: TZ });
  assert.equal(slA.selected.length, 1);
  assert.equal(slA.selected[0].jobId, 'linkedin:4100000001');
  assert.equal(slA.selected[0].source, 'greenhouse');
  assert.equal(slA.selected[0].route.id, 'greenhouse:101010');
  assert.equal(slA.needsReview.length, 1);
  assert.equal(slA.needsReview[0].jobId, 'linkedin:4100000002');

  const repA = reportAutopilot(homeA, { now: NOW, timeZone: TZ });
  assert.equal(repA.needsYou.review.length, 1);
  assert.equal(repA.needsYou.review[0].jobId, 'linkedin:4100000002');

  // Part B: EU Greenhouse primary + LinkedIn Easy Apply alternate -> selects LinkedIn, pins recovery --route, fills and saves Easy Apply form
  const homeB = makeHome(t);
  setupProfileAndApplicant(homeB, { linkedin: true, greenhouse: true });
  updateDocument(homeB, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
  });

  updateDocument(homeB, 'jobs', (doc) => {
    const euMixed = {
      id: 'greenhouse:303030',
      source: 'greenhouse',
      sourceId: '303030',
      board: 'euco',
      region: 'eu',
      url: 'https://job-boards.eu.greenhouse.io/euco/jobs/303030',
      title: 'EU Mixed Engineer',
      company: 'EuCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'new',
      selectedProfileId: null,
      lastSeenAt: NOW,
      alternates: [
        { id: 'linkedin:4100000003', url: 'https://www.linkedin.com/jobs/view/4100000003/', easyApply: true, firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    writeJobDescription(homeB, euMixed, 'EU Mixed role building Python PostgreSQL backend services.', { source: 'board-api', now: NOW });
    euMixed.cvDecision = makeFreshDecision(homeB, euMixed);
    doc.jobs[euMixed.id] = euMixed;
  });

  const slB = shortlistAutopilot(homeB, { now: NOW, timeZone: TZ });
  assert.equal(slB.selected.length, 1);
  assert.equal(slB.selected[0].jobId, 'greenhouse:303030');
  assert.equal(slB.selected[0].source, 'linkedin');
  assert.equal(slB.selected[0].route.id, 'linkedin:4100000003');

  const readyB = readyApply(homeB, { now: NOW, timeZone: TZ });
  assert.equal(readyB.jobs[0].route.id, 'linkedin:4100000003');

  const unreadyAutoB = prepareApply(homeB, 'greenhouse:303030', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(unreadyAutoB.ready, false);
  assert.match(
    unreadyAutoB.gates.find((g) => g.gate === 'unattended')?.reason ?? '',
    /apply prepare greenhouse:303030 --route linkedin:4100000003/,
  );

  const pinnedB = prepareApply(homeB, 'greenhouse:303030', { route: 'linkedin:4100000003', now: NOW, timeZone: TZ });
  assert.equal(pinnedB.ready, true);
  assert.equal(pinnedB.routePinned, true);

  const liHarnessB = createFakeLinkedInHarness();
  const fillB = fillApply(homeB, 'greenhouse:303030', { linkedinBrowserFactory: liHarnessB.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(fillB.outcome, 'stopped');
  assert.equal(fillB.kind, 'unplanned');
  assert.match(fillB.next, /question list --job greenhouse:303030 --route linkedin:4100000003/);
  assert.match(fillB.next, /question answer --route linkedin:4100000003/);
  assert.match(fillB.next, /apply prepare greenhouse:303030 --route linkedin:4100000003/);

  const resolvedB = resolveForm(homeB, 'greenhouse:303030', { route: 'linkedin:4100000003' });
  for (const q of resolvedB.questions) {
    if (q.answer.state === 'ask') {
      answerQuestion(homeB, {
        jobId: 'greenhouse:303030',
        questionId: q.questionId,
        value: q.kind === 'number' ? 5 : q.options[0] ?? 'Yes',
        scope: 'never',
      }, { now: NOW, route: 'linkedin:4100000003' });
    }
  }
  const readyAutoB = prepareApply(homeB, 'greenhouse:303030', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(readyAutoB.ready, true);
  assert.equal(readyAutoB.route.id, 'linkedin:4100000003');

  // Part C: Careers-site rejected primary Greenhouse + Lever US alternate -> selects Lever, recovery cites --route lever:..., questionsApply reads Lever
  const homeC = makeHome(t);
  setupProfileAndApplicant(homeC, { linkedin: false, greenhouse: true, lever: true });
  updateDocument(homeC, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
  });

  const leverAltId = '4d5e6f7a-0000-4000-8000-000000000001';
  saveForm(homeC, 'greenhouse:404040', {
    jobId: 'greenhouse:404040',
    source: 'greenhouse',
    board: 'rejectco',
    region: null,
    formUrl: 'https://job-boards.greenhouse.io/rejectco/jobs/404040',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/rejectco/jobs/404040?questions=true',
    fetchedAt: NOW,
    page: { region: null, url: 'https://careers.rejectco.example/apply' },
    fields: [],
    standard: [],
    onScreenOnly: [],
  });

  updateDocument(homeC, 'jobs', (doc) => {
    const ghWithLever = {
      id: 'greenhouse:404040',
      source: 'greenhouse',
      sourceId: '404040',
      board: 'rejectco',
      region: 'us',
      url: 'https://job-boards.greenhouse.io/rejectco/jobs/404040',
      title: 'Lever Fallback Engineer',
      company: 'RejectCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'new',
      selectedProfileId: null,
      lastSeenAt: NOW,
      alternates: [
        { id: `lever:${leverAltId}`, url: `https://jobs.lever.co/rejectco/${leverAltId}`, board: 'rejectco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    writeJobDescription(homeC, ghWithLever, 'Lever fallback role building Python backend services.', { source: 'board-api', now: NOW });
    ghWithLever.cvDecision = makeFreshDecision(homeC, ghWithLever);
    doc.jobs[ghWithLever.id] = ghWithLever;
  });

  const slC = shortlistAutopilot(homeC, { now: NOW, timeZone: TZ });
  assert.equal(slC.selected.length, 1);
  assert.equal(slC.selected[0].source, 'lever');
  assert.equal(slC.selected[0].route.id, `lever:${leverAltId}`);

  const prepMissingLever = prepareApply(homeC, 'greenhouse:404040', { now: NOW, timeZone: TZ });
  assert.equal(prepMissingLever.ready, false);
  assert.match(
    prepMissingLever.gates.find((g) => g.gate === 'form')?.reason ?? '',
    new RegExp(`apply questions greenhouse:404040 --route lever:${leverAltId}`),
  );

  const leverFetch = fakeFetchFor([
    ['https://jobs.lever.co/robots.txt', { status: 404 }],
    [`https://jobs.lever.co/rejectco/${leverAltId}/apply`, { text: leverHtml, contentType: 'text/html' }],
  ]);
  const leverQ = await questionsApply(homeC, 'greenhouse:404040', { route: `lever:${leverAltId}`, fetchImpl: leverFetch, now: NOW });
  assert.equal(leverQ.source, 'lever');
  assert.equal(leverQ.routeJobId, `lever:${leverAltId}`);

  // Part D: Confirmed careers-site Greenhouse + non-Easy-Apply LinkedIn -> skipped as not-unattended-source
  const homeD = makeHome(t);
  setupProfileAndApplicant(homeD, { linkedin: true, greenhouse: true });
  updateDocument(homeD, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
  });
  saveForm(homeD, 'greenhouse:505050', {
    jobId: 'linkedin:4100000004',
    routeJobId: 'greenhouse:505050',
    source: 'greenhouse',
    board: 'deadendco',
    region: null,
    formUrl: 'https://job-boards.greenhouse.io/deadendco/jobs/505050',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/deadendco/jobs/505050?questions=true',
    fetchedAt: NOW,
    page: { region: null, url: 'https://careers.deadendco.example/apply' },
    fields: [],
    standard: [],
    onScreenOnly: [],
  });
  updateDocument(homeD, 'jobs', (doc) => {
    const deadEnd = {
      id: 'linkedin:4100000004',
      source: 'linkedin',
      sourceId: '4100000004',
      url: 'https://www.linkedin.com/jobs/view/4100000004/',
      title: 'Dead End Role',
      company: 'DeadEndCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      status: 'new',
      selectedProfileId: null,
      lastSeenAt: NOW,
      alternates: [
        { id: 'greenhouse:505050', url: 'https://job-boards.greenhouse.io/deadendco/jobs/505050', board: 'deadendco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    writeJobDescription(homeD, deadEnd, 'DeadEnd role description.', { source: 'board-api', now: NOW });
    deadEnd.cvDecision = makeFreshDecision(homeD, deadEnd);
    doc.jobs[deadEnd.id] = deadEnd;
  });

  const slD = shortlistAutopilot(homeD, { now: NOW, timeZone: TZ });
  assert.equal(slD.selected.length, 0);
  assert.equal(slD.skipped['not-unattended-source'], 1);
});

test('12. browser-apply.mjs canonicalization, unified duplicate/pending guard, and verified-only close/abort', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000001'] = {
      id: 'linkedin:4200000001',
      source: 'linkedin',
      sourceId: '4200000001',
      url: 'https://www.linkedin.com/jobs/view/4200000001/',
      title: 'Browser Apply Canonical Role',
      company: 'BrowserCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: false,
      applyUrl: 'https://job-boards.greenhouse.io/browserco/jobs/710002',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:710001', url: 'https://job-boards.greenhouse.io/browserco/jobs/710001', board: 'browserco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    doc.jobs['greenhouse:710002'] = {
      id: 'greenhouse:710002',
      source: 'greenhouse',
      sourceId: '710002',
      board: 'browserco',
      url: 'https://job-boards.greenhouse.io/browserco/jobs/710002',
      title: 'Separate ApplyUrl Job',
      company: 'BrowserCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [],
    };
  });

  // Starting via alternate ID canonicalizes jobId, records routeJobId and identityKeys, and refreshing updates the same marker without relabeling
  assert.throws(
    () => startBrowserApply(home, 'greenhouse:710001', { route: 'chrome', account: { account: { email: 'other@example.com' } }, now: NOW }),
    (err) => err instanceof UserError && /alex@example\.com/.test(err.message),
  );
  const startedAlt = startBrowserApply(home, 'greenhouse:710001', { route: 'chrome', account: LIVE_ACCOUNT, now: NOW });
  assert.equal(startedAlt.jobId, 'linkedin:4200000001');
  assert.equal(startedAlt.routeJobId, 'greenhouse:710001');
  assert.equal(startedAlt.accountEmail, ACCOUNT_EMAIL);
  assert.deepEqual(startedAlt.identityKeys, ['linkedin:4200000001', 'greenhouse:710001', 'greenhouse:710002']);

  const refreshed = startBrowserApply(home, 'linkedin:4200000001', { route: 'devtools', account: LIVE_ACCOUNT, now: '2026-12-01T10:05:00.000Z' });
  assert.equal(refreshed.jobId, 'linkedin:4200000001');
  assert.equal(refreshed.routeJobId, undefined);
  assert.equal(refreshed.accountEmail, ACCOUNT_EMAIL);
  assert.equal(openBrowserApplies(home).length, 1);

  // Untrusted applyUrl-linked separate job must NOT drop or abort the open marker
  assert.equal(closeBrowserApply(home, 'greenhouse:710002'), 0);
  const wrongAbort = abortBrowserApply(home, 'greenhouse:710002');
  assert.equal(wrongAbort.jobId, 'greenhouse:710002');
  assert.equal(wrongAbort.dropped, false);
  assert.equal(openBrowserApplies(home).length, 1);

  // Verified alternate ID DOES abort the open marker and returns canonical jobId
  const rightAbort = abortBrowserApply(home, 'greenhouse:710001');
  assert.equal(rightAbort.jobId, 'linkedin:4200000001');
  assert.equal(rightAbort.dropped, true);
  assert.equal(openBrowserApplies(home).length, 0);

  // Refreshing an open legacy browser apply (no accountEmail) must never relabel it
  updateDocument(home, 'pending', (doc) => {
    doc.browserApplies = [{ jobId: 'linkedin:4200000001', route: 'chrome', identityKeys: ['linkedin:4200000001', 'greenhouse:710001', 'greenhouse:710002'], startedAt: NOW }];
  });
  const refreshedLegacy = startBrowserApply(home, 'greenhouse:710001', { route: 'devtools', account: LIVE_ACCOUNT, now: '2026-12-01T10:06:00.000Z' });
  assert.equal(refreshedLegacy.accountEmail, null);
  abortBrowserApply(home, 'linkedin:4200000001');

  // Unified duplicate guard in applications.json (canonical, alternate, and applyUrl-linked in both directions)
  for (const appJobId of ['linkedin:4200000001', 'greenhouse:710001', 'greenhouse:710002']) {
    updateDocument(home, 'applications', (doc) => {
      doc.applications = [{ jobId: appJobId, title: 'Role', company: 'BrowserCo', source: 'greenhouse', mode: 'manual', appliedDate: '2026-12-01', status: 'applied' }];
    });
    assert.throws(
      () => startBrowserApply(home, 'linkedin:4200000001', { account: LIVE_ACCOUNT, now: NOW }),
      (err) => err instanceof UserError && /already marked applied/.test(err.message),
    );
    assert.throws(
      () => startBrowserApply(home, 'greenhouse:710002', { account: LIVE_ACCOUNT, now: NOW }),
      (err) => err instanceof UserError && /already marked applied/.test(err.message),
    );
  }
  updateDocument(home, 'applications', (doc) => { doc.applications = []; });

  // Unified pending guard in pending.json
  updateDocument(home, 'pending', (doc) => {
    doc.pending = [{ jobId: 'greenhouse:710001', source: 'greenhouse', title: 'Role', company: 'BrowserCo', localDate: '2026-12-01', submittedAt: NOW }];
  });
  assert.throws(
    () => startBrowserApply(home, 'linkedin:4200000001', { account: LIVE_ACCOUNT, now: NOW }),
    (err) => err instanceof UserError && /pending submit/.test(err.message),
  );
  assert.throws(
    () => startBrowserApply(home, 'greenhouse:710002', { account: LIVE_ACCOUNT, now: NOW }),
    (err) => err instanceof UserError && /pending submit/.test(err.message),
  );
  updateDocument(home, 'pending', (doc) => { doc.pending = []; });

  // Refuses missing or malformed applications.json
  writeFileSync(join(home, 'applications.json'), JSON.stringify({ schemaVersion: 1, applications: {} }), { mode: 0o600 });
  assert.throws(
    () => startBrowserApply(home, 'linkedin:4200000001', { account: LIVE_ACCOUNT, now: NOW }),
    (err) => err instanceof UserError && /invalid applications list/.test(err.message),
  );
  rmSync(join(home, 'applications.json'));
  assert.throws(
    () => startBrowserApply(home, 'linkedin:4200000001', { account: LIVE_ACCOUNT, now: NOW }),
    (err) => err instanceof UserError && /applications\.json is missing/.test(err.message),
  );
});

test('13. pruneDescriptions applied-key expansion across both inputs and both pruning paths', (t) => {
  const mkDescJob = (home, doc, id, fields = {}) => {
    const relative = `descriptions/${id.replace(':', '_')}.txt`;
    mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, relative), `${id} desc\n`, { mode: 0o600 });
    doc.jobs[id] = {
      id,
      source: id.split(':')[0],
      sourceId: id.split(':')[1],
      title: id,
      company: 'PruneCo',
      location: 'Remote',
      status: 'closed',
      closedAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
      descriptionFile: relative,
      descriptionSource: 'board-api',
      descriptionFetchedAt: '2026-01-01T00:00:00.000Z',
      descriptionSha256: 'a'.repeat(64),
      descriptionTruncated: false,
      alternates: [],
      ...fields,
    };
    return doc.jobs[id];
  };

  // Path 1: 60-day age pruning with appliedIds alone (non-applied job status)
  const ageHome1 = makeHome(t);
  const ageDoc1 = { schemaVersion: 1, jobs: {} };
  mkDescJob(ageHome1, ageDoc1, 'linkedin:4300000001', {
    applyUrl: 'https://job-boards.greenhouse.io/pruneco/jobs/810002',
    alternates: [{ id: 'greenhouse:810001', url: 'https://job-boards.greenhouse.io/pruneco/jobs/810001', firstSeenAt: NOW, lastSeenAt: NOW }],
  });
  mkDescJob(ageHome1, ageDoc1, 'greenhouse:810002');
  mkDescJob(ageHome1, ageDoc1, 'greenhouse:810999');

  const ageRemoved1 = pruneDescriptions(ageHome1, ageDoc1, { now: NOW, appliedIds: ['greenhouse:810001'] });
  assert.equal(ageRemoved1, 1);
  assert.ok(ageDoc1.jobs['linkedin:4300000001'].descriptionFile);
  assert.ok(ageDoc1.jobs['greenhouse:810002'].descriptionFile);
  assert.equal(ageDoc1.jobs['greenhouse:810999'].descriptionFile, undefined);

  // Path 1b: 60-day age pruning with status === 'applied' alone (appliedIds: [])
  const ageHome2 = makeHome(t);
  const ageDoc2 = { schemaVersion: 1, jobs: {} };
  mkDescJob(ageHome2, ageDoc2, 'linkedin:4300000002', {
    status: 'applied',
    applyUrl: 'https://job-boards.greenhouse.io/pruneco/jobs/820002',
  });
  mkDescJob(ageHome2, ageDoc2, 'greenhouse:820002');
  mkDescJob(ageHome2, ageDoc2, 'greenhouse:820999');

  const ageRemoved2 = pruneDescriptions(ageHome2, ageDoc2, { now: NOW, appliedIds: [] });
  assert.equal(ageRemoved2, 1);
  assert.ok(ageDoc2.jobs['linkedin:4300000002'].descriptionFile);
  assert.ok(ageDoc2.jobs['greenhouse:820002'].descriptionFile);
  assert.equal(ageDoc2.jobs['greenhouse:820999'].descriptionFile, undefined);

  // Path 2: 3,000-file cap pruning with appliedIds alone AND status === 'applied' alone
  const capHome1 = makeHome(t);
  const capDoc1 = { schemaVersion: 1, jobs: {} };
  for (let i = 0; i < MAX_DESCRIPTION_FILES - 2; i += 1) {
    mkDescJob(capHome1, capDoc1, `greenhouse:p${i}`, { status: 'potential', closedAt: undefined });
  }
  mkDescJob(capHome1, capDoc1, 'linkedin:4300000003', {
    closedAt: NOW,
    applyUrl: 'https://job-boards.greenhouse.io/pruneco/jobs/830002',
    alternates: [{ id: 'greenhouse:830001', url: 'https://job-boards.greenhouse.io/pruneco/jobs/830001', firstSeenAt: NOW, lastSeenAt: NOW }],
  });
  mkDescJob(capHome1, capDoc1, 'greenhouse:830002', { closedAt: NOW });
  mkDescJob(capHome1, capDoc1, 'greenhouse:830999', { closedAt: NOW });

  const capRemoved1 = pruneDescriptions(capHome1, capDoc1, { now: NOW, appliedIds: ['greenhouse:830001'] });
  assert.equal(capRemoved1, 1);
  assert.ok(capDoc1.jobs['linkedin:4300000003'].descriptionFile);
  assert.ok(capDoc1.jobs['greenhouse:830002'].descriptionFile);
  assert.equal(capDoc1.jobs['greenhouse:830999'].descriptionFile, undefined);
  assert.equal(readdirSync(join(capHome1, 'descriptions')).length, MAX_DESCRIPTION_FILES);

  const capHome2 = makeHome(t);
  const capDoc2 = { schemaVersion: 1, jobs: {} };
  for (let i = 0; i < MAX_DESCRIPTION_FILES - 2; i += 1) {
    mkDescJob(capHome2, capDoc2, `greenhouse:q${i}`, { status: 'potential', closedAt: undefined });
  }
  mkDescJob(capHome2, capDoc2, 'linkedin:4300000004', {
    status: 'applied',
    closedAt: NOW,
    applyUrl: 'https://job-boards.greenhouse.io/pruneco/jobs/840002',
  });
  mkDescJob(capHome2, capDoc2, 'greenhouse:840002', { closedAt: NOW });
  mkDescJob(capHome2, capDoc2, 'greenhouse:840999', { closedAt: NOW });

  const capRemoved2 = pruneDescriptions(capHome2, capDoc2, { now: NOW, appliedIds: [] });
  assert.equal(capRemoved2, 1);
  assert.ok(capDoc2.jobs['linkedin:4300000004'].descriptionFile);
  assert.ok(capDoc2.jobs['greenhouse:840002'].descriptionFile);
  assert.equal(capDoc2.jobs['greenhouse:840999'].descriptionFile, undefined);
  assert.equal(readdirSync(join(capHome2, 'descriptions')).length, MAX_DESCRIPTION_FILES);
});

test('14. questions.mjs and CLI --route across apply questions, apply prepare, question list --job, question answer, question options', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true, lever: true });

  const leverAltId = '5e6f7a8b-0000-4000-8000-000000000001';
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: 'greenhouse:606060',
      source: 'greenhouse',
      sourceId: '606060',
      board: 'dualco',
      region: 'us',
      url: 'https://job-boards.greenhouse.io/dualco/jobs/606060',
      title: 'Dual Form Engineer',
      company: 'DualCo',
      location: 'Remote, Canada',
      workType: 'remote',
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: `lever:${leverAltId}`, url: `https://jobs.lever.co/dualco/${leverAltId}`, board: 'dualco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs[entry.id] = entry;
  });

  saveForm(home, 'greenhouse:606060', {
    jobId: 'greenhouse:606060',
    source: 'greenhouse',
    board: 'dualco',
    region: 'us',
    formUrl: 'https://job-boards.greenhouse.io/dualco/jobs/606060',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/dualco/jobs/606060?questions=true',
    fetchedAt: NOW,
    page: { region: 'us', url: 'https://job-boards.greenhouse.io/dualco/jobs/606060' },
    fields: [
      { questionId: 'q-aaaaaaaaaaaa', fieldKey: 'question_1', label: 'Greenhouse question', required: true, kind: 'text', multiline: false, options: [], block: null },
    ],
    standard: [],
    onScreenOnly: [],
  });

  const manyUniversities = Array.from({ length: 505 }, (_, i) => `University ${i}`);
  manyUniversities[42] = 'Waterloo Institute of Technology';
  saveForm(home, `lever:${leverAltId}`, {
    jobId: 'greenhouse:606060',
    routeJobId: `lever:${leverAltId}`,
    source: 'lever',
    board: 'dualco',
    region: 'us',
    formUrl: `https://jobs.lever.co/dualco/${leverAltId}/apply`,
    readFrom: `https://jobs.lever.co/dualco/${leverAltId}/apply`,
    fetchedAt: NOW,
    fields: [
      { questionId: 'q-bbbbbbbbbbbb', fieldKey: 'cards[c1][field0]', label: 'Lever school', required: true, kind: 'single-choice', multiline: false, search: true, options: manyUniversities, block: null },
    ],
    standard: [],
    onScreenOnly: [],
  });

  // CLI apply prepare --route pins chosen route; empty/invalid --route exits 2
  const prepLever = runCli(home, ['apply', 'prepare', 'greenhouse:606060', '--route', 'lever']);
  assert.equal(prepLever.status, 0, prepLever.stderr);
  const prepLeverJson = JSON.parse(prepLever.stdout);
  assert.equal(prepLeverJson.route.id, `lever:${leverAltId}`);
  assert.equal(prepLeverJson.routePinned, true);

  assert.equal(runCli(home, ['apply', 'prepare', 'greenhouse:606060', '--route', '']).status, 2);
  assert.equal(runCli(home, ['apply', 'prepare', 'greenhouse:606060', '--route', 'ashby']).status, 2);
  assert.equal(runCli(home, ['apply', 'questions', 'greenhouse:606060', '--route', '']).status, 2);
  assert.equal(runCli(home, ['apply', 'questions', 'greenhouse:606060', '--route', 'ashby']).status, 2);

  // CLI question list --job --route operates on chosen form; --route without --job exits 2
  assert.equal(runCli(home, ['question', 'list', '--route', 'lever']).status, 2);

  const listGh = runCli(home, ['question', 'list', '--job', 'greenhouse:606060', '--route', 'greenhouse']);
  assert.equal(listGh.status, 0, listGh.stderr);
  assert.equal(JSON.parse(listGh.stdout).questions[0].questionId, 'q-aaaaaaaaaaaa');

  const listLever = runCli(home, ['question', 'list', '--job', 'greenhouse:606060', '--route', `lever:${leverAltId}`]);
  assert.equal(listLever.status, 0, listLever.stderr);
  assert.equal(JSON.parse(listLever.stdout).questions[0].questionId, 'q-bbbbbbbbbbbb');

  // CLI question options --route searches selected form
  const optLever = runCli(home, ['question', 'options', 'greenhouse:606060', 'q-bbbbbbbbbbbb', '--search', 'Waterloo', '--route', 'lever']);
  assert.equal(optLever.status, 0, optLever.stderr);
  assert.deepEqual(JSON.parse(optLever.stdout).matches, ['Waterloo Institute of Technology']);

  // CLI question answer --route saves answer against selected form even when another form was pinned
  const ansGh = runCli(home, ['question', 'answer', '--route', 'greenhouse'], {
    input: JSON.stringify({ jobId: 'greenhouse:606060', questionId: 'q-aaaaaaaaaaaa', value: 'GH answer' }),
  });
  assert.equal(ansGh.status, 0, ansGh.stderr);
  assert.equal(JSON.parse(ansGh.stdout).saved.value, 'GH answer');

  const ansLever = runCli(home, ['question', 'answer', '--route', 'lever'], {
    input: JSON.stringify({ jobId: 'greenhouse:606060', questionId: 'q-bbbbbbbbbbbb', value: 'Waterloo Institute of Technology' }),
  });
  assert.equal(ansLever.status, 0, ansLever.stderr);
  assert.equal(JSON.parse(ansLever.stdout).saved.value, 'Waterloo Institute of Technology');

  // Cached form with NO matching job in jobs.json: unqualified succeeds, explicit route throws UserError
  saveForm(home, 'greenhouse:909090', {
    jobId: 'greenhouse:909090',
    source: 'greenhouse',
    board: 'ghostco',
    region: 'us',
    formUrl: 'https://job-boards.greenhouse.io/ghostco/jobs/909090',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/ghostco/jobs/909090?questions=true',
    fetchedAt: NOW,
    fields: [
      { questionId: 'q-cccccccccccc', fieldKey: 'question_2', label: 'Ghost choice', required: true, kind: 'single-choice', multiline: false, options: ['Alpha', 'Beta'], block: null },
    ],
    standard: [],
    onScreenOnly: [],
  });
  const orphanList = listQuestions(home, { jobId: 'greenhouse:909090' });
  assert.equal(orphanList.questions[0].questionId, 'q-cccccccccccc');
  const orphanSearch = searchOptions(home, { jobId: 'greenhouse:909090', questionId: 'q-cccccccccccc', search: 'Alpha' });
  assert.deepEqual(orphanSearch.matches, ['Alpha']);

  assert.throws(
    () => listQuestions(home, { jobId: 'greenhouse:909090', route: 'greenhouse' }),
    (err) => err instanceof UserError && /is not in jobs\.json/.test(err.message),
  );
  assert.throws(
    () => searchOptions(home, { jobId: 'greenhouse:909090', questionId: 'q-cccccccccccc', search: 'Alpha', route: 'greenhouse' }),
    (err) => err instanceof UserError && /is not in jobs\.json/.test(err.message),
  );
});

test('15. CLI apply abort <alternateId> canonical lock & LinkedIn window close', (t) => {
  const home = makeHome(t);
  setupProfileAndApplicant(home, { linkedin: true, greenhouse: true });

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: 'linkedin:4400000001',
      source: 'linkedin',
      sourceId: '4400000001',
      url: 'https://www.linkedin.com/jobs/view/4400000001/',
      title: 'Abort Alt Role',
      company: 'AbortCo',
      location: 'Remote, Canada',
      workType: 'remote',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      alternates: [
        { id: 'greenhouse:777888', url: 'https://job-boards.greenhouse.io/abortco/jobs/777888', board: 'abortco', region: 'us', firstSeenAt: NOW, lastSeenAt: NOW },
      ],
    };
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs[entry.id] = entry;
  });

  // Pin LinkedIn route in plan and acquire apply lock on canonical linkedin:4400000001
  const prep = prepareApply(home, 'linkedin:4400000001', { route: 'linkedin', now: NOW, timeZone: TZ });
  assert.equal(prep.ready, true);
  acquireApplyLock(home, 'linkedin:4400000001', { now: NOW });

  const binDir = mkdtempSync(join(tmpdir(), 'cv-apply-fake-ab-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const logPath = join(binDir, 'calls.log');
  const statePath = join(binDir, 'state.json');
  const binPath = join(binDir, 'agent-browser');
  writeFileSync(statePath, JSON.stringify({ dismissed: false }), 'utf8');

  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = argv.includes('--stdin') ? readFileSync(0, 'utf8') : '';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + '\\n');
const st = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
if (argv.includes('--version')) { process.stdout.write('agent-browser 1.0.0\\n'); process.exit(0); }
if (argv.includes('click')) {
  if (argv.some((a) => a.includes('data-cv-apply-ref="1"'))) {
    writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ dismissed: true }));
  }
  process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  if (stdin.includes('const selector = ')) {
    const isRef1 = stdin.includes('[data-cv-apply-ref=\\\\"1\\\\"]');
    const info = isRef1
      ? { count: 1, tag: 'button', text: 'Dismiss', ariaLabel: 'Dismiss', visible: true, disabled: false, formSubmit: false, inEasyApply: true, dismiss: true }
      : { count: 1, tag: 'button', text: 'Discard', ariaLabel: '', visible: true, disabled: false, formSubmit: false, inDialog: true, inEasyApply: false, dialogHeading: 'Save this application?' };
    process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(info) } }) + '\\n');
    process.exit(0);
  }
  const readModel = !st.dismissed
    ? {
        url: 'https://www.linkedin.com/jobs/view/4400000001/',
        title: 'Abort Alt Role | LinkedIn',
        easyApply: '<div data-test-id="jobs-easy-apply-modal"><button data-dialog-dismiss="" aria-label="Dismiss" data-cv-apply-ref="1">Dismiss</button></div>',
        otherDialogs: [],
        state: [{ ref: '1', tag: 'button', type: 'button', id: '', value: '', checked: false, selected: [], disabled: false, visible: true }],
        applyButton: { count: 0, ref: '' },
        topText: '', alerts: [], toasts: [], iframes: [], sensitiveInputs: 0,
      }
    : {
        url: 'https://www.linkedin.com/jobs/view/4400000001/',
        title: 'Abort Alt Role | LinkedIn',
        easyApply: null,
        otherDialogs: ['<div role="dialog"><h2>Save this application?</h2><button data-cv-apply-ref="2">Discard</button></div>'],
        state: [{ ref: '2', tag: 'button', type: 'button', id: '', value: '', checked: false, selected: [], disabled: false, visible: true }],
        applyButton: { count: 0, ref: '' },
        topText: '', alerts: [], toasts: [], iframes: [], sensitiveInputs: 0,
      };
  process.stdout.write(JSON.stringify({ success: true, data: { result: JSON.stringify(readModel) } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const aborted = runCli(home, ['apply', 'abort', 'greenhouse:777888'], {
    env: { CV_APPLY_AGENT_BROWSER: binPath },
  });
  assert.equal(aborted.status, 0, aborted.stderr);
  const out = JSON.parse(aborted.stdout);
  assert.equal(out.jobId, 'linkedin:4400000001');
  assert.equal(out.released, true);
  assert.equal(out.windowClosed, true);

  const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).argv);
  assert.ok(calls.some((argv) => argv.includes('click') && argv.some((a) => a.includes('data-cv-apply-ref="1"'))));
  assert.ok(calls.some((argv) => argv.includes('click') && argv.some((a) => a.includes('data-cv-apply-ref="2"'))));
  assert.ok(calls.some((argv) => argv.includes('close')));
});
