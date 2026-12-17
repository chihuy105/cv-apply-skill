import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listJobs, recordApplication, selectJobs } from '../scripts/lib/applications.mjs';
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
import { FORM_PROFILE_DIR } from '../scripts/lib/form-browser.mjs';
import { validateSnapshot } from '../scripts/lib/form-page.mjs';
import { parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { forgetDescription } from '../scripts/lib/descriptions.mjs';
import { newRunSummary, runDiscovery } from '../scripts/lib/discover.mjs';
import { parseLinkedInRead } from '../scripts/lib/linkedin-apply.mjs';
import { addManualJob, addManualJobFromInput } from '../scripts/lib/manual.mjs';
import { answerQuestion, forgetQuestion, loadForm, resolveForm, saveForm } from '../scripts/lib/questions.mjs';
import { clearReviewShots } from '../scripts/lib/review-shots.mjs';
import { addBoard, disableApply, enableApply, enableUnattended, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';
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
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };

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

  const sent = sendApply(home, 'linkedin:4000000001', { browserFactory: harness.factory, token: filled.sendToken, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent.outcome, 'sent');
  const apps = readDocument(home, 'applications').applications;
  assert.equal(apps.length, 1);
  assert.equal(apps[0].jobId, 'linkedin:4000000001');
  assert.equal(apps[0].routeJobId, 'greenhouse:4012345');
  assert.equal(apps[0].source, 'greenhouse');
  assert.deepEqual(apps[0].identityKeys, ['linkedin:4000000001', 'greenhouse:4012345']);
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
    () => beginSubmit(home, { jobId: 'linkedin:4000000070', token: filled.sendToken, planSha256: filled.planSha256, screenSha256: filled.screenSha256, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /Applying on Greenhouse is off/.test(err.message),
  );

  // Pre-submit recordApplyStop and closeApplyWindow still target Greenhouse (not LinkedIn)
  const stopRes = recordApplyStop(home, { jobId: 'linkedin:4000000070', kind: 'verification', now: NOW, timeZone: TZ });
  assert.equal(stopRes.effects.includes('linkedin-switched-off'), false);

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

  // Re-enable Greenhouse, re-fill, submit unconfirmed, then disable Greenhouse and confirm resultApply still routes to Greenhouse
  updateDocument(home, 'config', (config) => enableApply(config, 'greenhouse', false, NOW));
  abortApply(home, 'linkedin:4000000070', { now: NOW });
  const filled2 = fillApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const sent2 = sendApply(home, 'linkedin:4000000070', { browserFactory: harness.factory, token: filled2.sendToken, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(sent2.outcome, 'unconfirmed');

  updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
  const confirmHarness = buildGreenhouseBrowserHarness(home, plan, loadForm(home, 'greenhouse:660011'), { confirmOnSubmit: true });
  // Simulate submit already occurred in confirmHarness
  const confirmFactory = (opts) => {
    const b = confirmHarness.factory(opts);
    b.submit();
    return b;
  };
  const resultRes = resultApply(home, 'greenhouse:660011', { browserFactory: confirmFactory, now: NOW, limits: FAST_LIMITS });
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
