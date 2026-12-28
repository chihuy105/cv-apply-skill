import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, buildMcpPayload, listApplications, listJobs, recordApplication, selectJobs, switchApplicationsAccount, syncApplication } from '../scripts/lib/applications.mjs';
import { fillApply } from '../scripts/lib/apply-run.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { addLocalCv, readLocalCv } from '../scripts/lib/local-cv.mjs';
import {
  SEND_APPROVAL_FILE,
  abortApply,
  addHold,
  beginSubmit,
  completeSubmit,
  createItviecAttendedContext,
  evaluateGates,
  forgetSubmission,
  heldEntry,
  invalidateSendApproval,
  isItviecUnattendedContext,
  issueToken,
  listPending,
  parseAutoReview,
  prepareApply,
  readSendApproval,
  readyApply,
  pruneSubmissions,
  recordApplyStop,
  releaseHold,
  removePending,
  submissionDir,
  unattendedMatchIssue,
} from '../scripts/lib/apply.mjs';
import { abortBrowserApply, startBrowserApply } from '../scripts/lib/browser-apply.mjs';
import { allowance, normalizeLimits, submittedRecords } from '../scripts/lib/apply-limits.mjs';
import { withRunLock } from '../scripts/lib/discover.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { answerQuestion, loadForm, mentionsSensitive, questionIdFor, requireJobId, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { disableApply, disableUnattended, disableUnattendedAiAnswers, enableApply, enableItviecUnattended, enableSource, enableUnattended, enableUnattendedAiAnswers, setApplicant, upsertProfile, useAutoPdf } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readApplyLock, readDocument, readOptionalDocument, updateDocument, withLock } from '../scripts/lib/store.mjs';
import { SAMPLE_CV_TEXT, buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const NOW = '2026-12-01T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const SCREEN_SHA = 'a'.repeat(64);
const OTHER_SCREEN_SHA = 'b'.repeat(64);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const TAINTED_PDF = buildPdf([`Jane Doe ${SAMPLE_CV_TEXT}`]);
const ACCOUNT_EMAIL = 'jane@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-m2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined, envExtra = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, TZ: 'UTC', ...envExtra },
    input,
    encoding: 'utf8',
  });
}

function readyGreenhouseFixture(rawJson = null) {
  const parsed = JSON.parse(greenhouseRaw);
  if (!rawJson) {
    parsed.compliance = parsed.compliance.filter((block) => block.type === 'eeoc');
  }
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

function setupReadyHome(t, { complianceRequired = false } = {}) {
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

  const form = parseGreenhouseForm(readyGreenhouseFixture(complianceRequired));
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

function gateOf(plan, name) {
  return plan.gates.find((g) => g.gate === name);
}

test('prepareApply produces a ready plan with 0700/0600 permissions, exact sha256, and origins', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  assert.equal(plan.ready, true);
  assert.equal(plan.mode, 'assisted');
  assert.equal(plan.allowSameCompany, false);
  for (const g of plan.gates) assert.equal(g.ok, true, `${g.gate}: ${g.reason}`);

  const dirPath = join(home, 'submissions/greenhouse_4012345');
  const planPath = join(home, plan.planFile);
  assert.equal(existsSync(planPath), true);
  assert.equal(statSync(dirPath).mode & 0o777, 0o700);
  assert.equal(statSync(planPath).mode & 0o777, 0o600);
  assert.equal(plan.planSha256, sha256(readFileSync(planPath)));
  assert.equal(plan.pdf.pages, 1);
  assert.equal(plan.pdf.file, 'pdfs/backend.pdf');

  const resumeField = plan.fields.find((f) => f.fieldKey === 'resume,resume_text');
  assert.equal(resumeField.origin, 'cv-pdf');
  assert.equal(resumeField.value, 'Jane_Doe_CV.pdf');

  const firstName = plan.fields.find((f) => f.fieldKey === 'first_name');
  assert.equal(firstName.origin, 'applicant');
  assert.equal(firstName.value, 'Jane');

  const linkedinQ = plan.fields.find((f) => f.fieldKey === 'question_1001');
  assert.equal(linkedinQ.origin, 'applicant');
  assert.equal(linkedinQ.value, 'https://www.linkedin.com/in/janedoe');

  const yearsQ = plan.fields.find((f) => f.fieldKey === 'question_1007');
  assert.equal(yearsQ.origin, 'question-bank');
  assert.equal(yearsQ.value, 5);
});

test('prepareApply refuses a Greenhouse form saved with the location listed more than once', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
    standard: [
      ...form.standard,
      { fieldKey: 'location', label: 'Longitude', required: true, kind: 'text' },
      { fieldKey: 'location', label: 'Latitude', required: true, kind: 'text' },
      { fieldKey: 'location', label: 'Location', required: true, kind: 'text' },
    ],
  });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, false);
  assert.equal(gateOf(plan, 'form').ok, false);
  assert.match(gateOf(plan, 'form').reason, new RegExp(`apply questions ${jobId}`));
});

const greenhouseDemographicRaw = readFileSync(new URL('./fixtures/greenhouse-demographic.json', import.meta.url), 'utf8');
const greenhouseGdprRaw = readFileSync(new URL('./fixtures/greenhouse-gdpr.json', import.meta.url), 'utf8');

function saveWithFields(home, jobId, form, fields, extra = {}) {
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    ...form,
    fields: [...form.fields, ...fields],
    ...extra,
  });
}

function eeoField(fieldKey, label, options, { block = 'eeoc', kind = 'single-choice' } = {}) {
  return { fieldKey, label, description: '', required: true, kind, multiline: false, options, block, questionId: questionIdFor(label) };
}

test('prepareApply refuses a Greenhouse form saved before cv-apply read its demographic questions', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  saveWithFields(home, jobId, form, [], { onScreenOnly: [...form.onScreenOnly, { fieldKey: null, label: 'Voluntary Self Identification', required: false, reason: 'demographic questions are known only on screen' }] });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, false);
  assert.equal(gateOf(plan, 'form').ok, false);
  assert.match(gateOf(plan, 'form').reason, new RegExp(`apply questions ${jobId}`));
});

test('prepareApply declines required demographic questions with no saved answer, keeps saved ones, and needs the user for the consent', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  const discord = parseGreenhouseForm(greenhouseDemographicRaw);
  const extra = discord.fields.filter((f) => f.block === 'eeoc' || f.fieldKey === 'gdpr_demographic_data_consent_given');
  saveWithFields(home, jobId, form, extra);

  const waiting = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(waiting.ready, false);
  assert.deepEqual(waiting.missing.map((m) => m.fieldKey), ['gdpr_demographic_data_consent_given']);
  const before = new Map(waiting.fields.map((f) => [f.fieldKey, f]));
  for (const key of ['4033064002', '4033065002', '4033066002', '4033067002']) {
    assert.equal(before.get(key).value, "I don't wish to answer");
    assert.equal(before.get(key).origin, 'eeo-decline');
  }
  for (const key of ['4033068002', '4033069002', '4033070002']) {
    assert.equal(before.get(key).value, null);
    assert.equal(before.get(key).origin, 'left-empty');
  }

  const consent = extra.find((f) => f.fieldKey === 'gdpr_demographic_data_consent_given');
  const gender = extra.find((f) => f.fieldKey === '4033064002');
  answerQuestion(home, { jobId, questionId: consent.questionId, value: true }, { now: NOW });
  answerQuestion(home, { jobId, questionId: gender.questionId, value: 'Female' }, { now: NOW });
  const ready = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(ready.ready, true, JSON.stringify(ready.gates));
  const after = new Map(ready.fields.map((f) => [f.fieldKey, f]));
  assert.equal(after.get('4033064002').value, 'Female');
  assert.equal(after.get('4033064002').origin, 'question-bank');
  assert.equal(after.get('gdpr_demographic_data_consent_given').value, true);
  assert.equal(after.get('4033065002').origin, 'eeo-decline');
  const bank = readDocument(home, 'questions').questions;
  assert.equal(bank.some((entry) => entry.answers.some((answer) => answer.value === "I don't wish to answer")), false);

  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(auto, 'unattended').ok, false);
  assert.match(gateOf(auto, 'unattended').reason, /3 required diversity \(EEO\) questions/);
});

test('prepareApply keeps required Greenhouse privacy consent unready unless true and leaves optional retention unticked', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  const consents = parseGreenhouseForm(greenhouseGdprRaw).fields.filter((f) => f.fieldKey.startsWith('gdpr_'));
  saveWithFields(home, jobId, form, consents);

  const unanswered = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(unanswered.ready, false);
  assert.deepEqual(unanswered.missing.map((m) => m.fieldKey), ['gdpr_processing_consent_given']);
  const retentionInitial = unanswered.fields.find((f) => f.fieldKey === 'gdpr_retention_consent_given');
  assert.equal(retentionInitial.value, null);
  assert.equal(retentionInitial.origin, 'left-empty');

  const processing = consents.find((f) => f.fieldKey === 'gdpr_processing_consent_given');
  answerQuestion(home, { jobId, questionId: processing.questionId, value: false }, { now: NOW });
  const answeredNo = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(answeredNo.ready, false);
  const processingMissing = answeredNo.missing.find((m) => m.fieldKey === 'gdpr_processing_consent_given');
  assert.ok(processingMissing);
  assert.match(processingMissing.reason, /only ticked/);

  answerQuestion(home, { jobId, questionId: processing.questionId, value: true }, { now: NOW });
  const ready = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(ready.ready, true, JSON.stringify(ready.gates));
  assert.equal(ready.fields.find((f) => f.fieldKey === 'gdpr_processing_consent_given').value, true);
  const retentionReady = ready.fields.find((f) => f.fieldKey === 'gdpr_retention_consent_given');
  assert.equal(retentionReady.value, null);
  assert.equal(retentionReady.origin, 'left-empty');

  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  const retentionAuto = auto.fields.find((f) => f.fieldKey === 'gdpr_retention_consent_given');
  assert.equal(retentionAuto.value, null);
  assert.equal(retentionAuto.origin, 'left-empty');
});

test('prepareApply declines only an EEO-block question whose options hold exactly one decline wording', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  saveWithFields(home, jobId, form, [
    eeoField('eeo_a', 'Disability status', ['Yes, I have a disability', 'No, I do not have a disability', 'I do not want to answer']),
    eeoField('eeo_b', 'Gender', ['Male', 'Female']),
    eeoField('eeo_c', 'Race', ['Asian', 'Decline To Self Identify', 'I prefer not to say']),
    eeoField('eeo_d', 'Are you 18 years of age or older?', ['Yes', 'No', 'Prefer not to say'], { block: null }),
    eeoField('eeo_e', 'Veteran status', ['I am not a protected veteran', 'Decline To Self Identify'], { kind: 'multi-choice' }),
  ]);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const byKey = new Map(plan.fields.map((f) => [f.fieldKey, f]));
  assert.equal(byKey.get('eeo_a').value, 'I do not want to answer');
  assert.equal(byKey.get('eeo_a').origin, 'eeo-decline');
  assert.deepEqual(byKey.get('eeo_e').value, ['Decline To Self Identify']);
  assert.deepEqual(plan.missing.map((m) => m.fieldKey).sort(), ['eeo_b', 'eeo_c', 'eeo_d']);
});

test('prepareApply uploads a local PDF CV under the applicant name and its id never goes to CVBuilderKit', (t) => {
  const { home, jobId, profileId } = setupReadyHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-local-src-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'Jane Doe Resume.pdf');
  writeFileSync(source, PDF_BYTES);
  const cv = addLocalCv(home, source, { now: NOW });
  updateDocument(home, 'profiles', (doc) => upsertProfile(
    doc,
    { id: profileId, name: 'Backend', description: 'Backend Python roles', cvId: cv.cvId, cvTitle: cv.cvTitle, tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'], search: { keywords: ['Python'], locations: ['Remote, Canada'] } },
    NOW,
    { localCv: (id) => readLocalCv(home, id) },
  ));
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], { cvId: cv.cvId, profileId, overlapPercent: 100 });
  });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates.filter((g) => !g.ok)));
  assert.equal(plan.pdf.file, `pdfs/local/${cv.cvId}/Jane_Doe_Resume.pdf`);
  assert.equal(plan.pdf.name, 'Jane_Doe_CV.pdf');
  assert.equal(plan.pdf.sha256, sha256(PDF_BYTES));
  assert.equal(plan.pdf.pages, 1);
  assert.equal(plan.fields.find((f) => f.fieldKey === 'resume,resume_text').value, 'Jane_Doe_CV.pdf');
  assert.equal(buildMcpPayload({ jobId, status: 'applied', appliedDate: '2026-12-01', cvId: cv.cvId }).cvId, undefined);
  assert.equal(buildMcpPayload({ jobId, status: 'applied', appliedDate: '2026-12-01', cvId: 'LOCAL-typo' }).cvId, undefined);
  assert.equal(buildMcpPayload({ jobId, status: 'applied', appliedDate: '2026-12-01', cvId: 'cv-backend-1' }).cvId, 'cv-backend-1');
});

test('prepareApply evaluates each gate failing on its own', (t) => {
  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].status = 'new';
      doc.jobs[jobId].selectedProfileId = null;
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.equal(gateOf(plan, 'job').ok, false);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['source']);
  }

  {
    const { home, profileId, cvId } = setupReadyHome(t);
    const liJobId = 'linkedin:9012345';
    updateDocument(home, 'config', (config) => {
      config.apply.sources.linkedin = { enabledAt: NOW };
      config.apply.linkedinApplyRiskAcceptedAt = null;
    });
    updateDocument(home, 'jobs', (doc) => {
      const entry = {
        id: liJobId,
        source: 'linkedin',
        sourceId: '9012345',
        url: 'https://www.linkedin.com/jobs/view/9012345/',
        title: 'Backend Engineer',
        company: 'LinkedIn Co',
        location: 'Remote',
        easyApply: true,
        status: 'potential',
        selectedProfileId: profileId,
        workType: 'remote',
        descriptionSha256: null,
        alternates: [],
      };
      entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 75 });
      doc.jobs[liJobId] = entry;
    });
    const plan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['source']);
    assert.equal(plan.form.onScreen, true);
    assert.equal(gateOf(plan, 'form').ok, true);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].title = 'Staff Python Engineer';
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['cv']);
  }

  {
    const { home, jobId, profileId } = setupReadyHome(t);
    updateDocument(home, 'profiles', (doc) => {
      const profile = doc.profiles.find((p) => p.id === profileId);
      profile.basedOnCvId = 'cv-base-1';
      profile.review = null;
    });
    let plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['cv']);

    updateDocument(home, 'profiles', (doc) => {
      const profile = doc.profiles.find((p) => p.id === profileId);
      profile.review = { verdict: 'passed', protectedFieldsMatch: false, reviewedAt: NOW };
    });
    plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['cv']);

    updateDocument(home, 'profiles', (doc) => {
      const profile = doc.profiles.find((p) => p.id === profileId);
      profile.review = { verdict: 'flagged', protectedFieldsMatch: true, reviewedAt: NOW };
    });
    plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(gateOf(plan, 'cv').ok, true);
  }

  {
    const { home, jobId, profileId, cvId } = setupReadyHome(t);
    updateDocument(home, 'profiles', (doc) => useAutoPdf(doc, profileId));
    let plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
    assert.match(gateOf(plan, 'pdf').reason, /pdf generate backend/);

    const fixtureBuf = readFileSync(new URL('./fixtures/chrome-print.pdf', import.meta.url));
    mkdirSync(join(home, 'pdfs/auto'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, `pdfs/auto/${cvId}.pdf`), fixtureBuf, { mode: 0o600 });
    writeFileSync(
      join(home, `pdfs/auto/${cvId}.json`),
      `${JSON.stringify({ cvId, cvUpdatedAt: '2026-12-01T10:00:00.000Z', generatedAt: NOW, sha256: sha256(fixtureBuf), bytes: fixtureBuf.length, pages: 1 }, null, 2)}\n`,
      { mode: 0o600 },
    );
    plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(gateOf(plan, 'pdf').ok, true);
    assert.equal(plan.pdf.file, `pdfs/auto/${cvId}.pdf`);
    assert.equal(plan.pdf.name, 'Jane_Doe_CV.pdf');
    assert.equal(plan.pdf.generated.cvUpdatedAt, '2026-12-01T10:00:00.000Z');
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => {
      config.applicant = null;
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['applicant']);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => {
      config.companyBlocklist = ['Acme Inc.'];
    });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].company = 'ACME';
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['blocklist']);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].company = '   ';
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.equal(gateOf(plan, 'blocklist').ok, false);
    assert.equal(gateOf(plan, 'company').ok, false);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].company = 'Other Corp';
    });
    updateDocument(home, 'applications', (doc) => {
      doc.applications.push({
        jobId,
        company: 'Example Corp',
        appliedDate: '2026-10-01',
        submittedAt: '2026-10-01T00:00:00.000Z',
        mode: 'manual',
      });
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['duplicate']);
  }

  {
    const { home, jobId, profileId, cvId } = setupReadyHome(t);
    const liJobId = 'linkedin:8888888';
    updateDocument(home, 'jobs', (doc) => {
      const entry = {
        id: liJobId,
        source: 'linkedin',
        sourceId: '8888888',
        url: 'https://www.linkedin.com/jobs/view/8888888/',
        applyUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
        title: 'Backend Engineer (Python)',
        company: 'Different Name Corp',
        location: 'Remote, Canada',
        easyApply: true,
        status: 'potential',
        selectedProfileId: profileId,
        workType: 'remote',
        descriptionSha256: null,
        alternates: [],
      };
      entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 75 });
      doc.jobs[liJobId] = entry;
    });
    updateDocument(home, 'applications', (doc) => {
      doc.applications.push({
        jobId: liJobId,
        company: 'Different Name Corp',
        appliedDate: '2026-10-01',
        submittedAt: '2026-10-01T00:00:00.000Z',
        mode: 'manual',
      });
    });
    const ghPlan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(ghPlan.gates.filter((g) => !g.ok).map((g) => g.gate), ['duplicate']);

    updateDocument(home, 'applications', (doc) => {
      doc.applications = [];
    });
    updateDocument(home, 'config', (config) => {
      enableApply(config, 'linkedin', true, NOW);
      config.browser.signedInAt = NOW;
    });
    updateDocument(home, 'pending', (doc) => {
      doc.pending.push({
        jobId,
        source: 'greenhouse',
        title: 'Backend Engineer (Python)',
        company: 'Example Corp',
        mode: 'assisted',
        submittedAt: '2026-10-01T00:00:00.000Z',
        localDate: '2026-10-01',
        identityKeys: [jobId],
      });
    });
    const liPlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(liPlan.gates.filter((g) => !g.ok).map((g) => g.gate), ['duplicate']);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'applications', (doc) => {
      doc.applications.push({
        jobId: 'greenhouse:999',
        company: 'Example Corp LLC',
        appliedDate: '2026-11-02',
        submittedAt: '2026-11-02T00:00:00.000Z',
        mode: 'manual',
      });
    });
    const plan29 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan29.gates.filter((g) => !g.ok).map((g) => g.gate), ['company']);
    assert.match(gateOf(plan29, 'company').reason, /--allow-same-company/);

    const planOverride = prepareApply(home, jobId, { allowSameCompany: true, now: NOW, timeZone: TZ });
    assert.equal(planOverride.ready, true);
    assert.equal(planOverride.allowSameCompany, true);

    const plan30 = prepareApply(home, jobId, { now: '2026-12-02T10:00:00.000Z', timeZone: TZ });
    assert.equal(plan30.ready, true);
  }

  {
    const { home, jobId, form } = setupReadyHome(t);
    const qId = form.fields.find((f) => f.fieldKey === 'question_1007').questionId;
    updateDocument(home, 'questions', (doc) => {
      doc.questions = doc.questions.filter((q) => q.id !== qId);
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['questions']);
    assert.equal(plan.missing.length, 1);
    assert.equal(plan.missing[0].questionId, qId);
  }

  {
    const { home, jobId } = setupReadyHome(t, { complianceRequired: true });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['questions']);
    assert.match(plan.missing[0].reason, /^on-screen-only:/);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    rmSync(join(home, 'forms/greenhouse_4012345.json'));
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['form']);
    assert.equal(plan.form.known, false);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => {
      config.autoSubmit.dailyCap = 1;
    });
    updateDocument(home, 'pending', (doc) => {
      doc.pending.push({
        jobId: 'greenhouse:777',
        source: 'greenhouse',
        title: 'Other Role',
        company: 'Other Co',
        mode: 'assisted',
        submittedAt: NOW,
        localDate: '2026-12-01',
        identityKeys: ['greenhouse:777'],
      });
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['limits']);
  }
});

test('allowance ignorePacing ignores future nextAt while still returning nextAllowedAt', () => {
  const limits = normalizeLimits({
    pacing: {
      lastSubmitAt: '2026-12-01T09:59:00.000Z',
      nextAt: { any: '2026-12-01T10:01:00.000Z', greenhouse: '2026-12-01T10:05:00.000Z' },
    },
  });
  const config = { autoSubmit: { dailyCap: 3 }, apply: { sources: { greenhouse: { enabledAt: NOW } } } };

  const blocked = allowance({ config, limits, records: [], source: 'greenhouse', now: NOW, timeZone: TZ });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.nextAllowedAt, '2026-12-01T10:05:00.000Z');

  const ignored = allowance({ config, limits, records: [], source: 'greenhouse', now: NOW, timeZone: TZ, ignorePacing: true });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.nextAllowedAt, '2026-12-01T10:05:00.000Z');
});

test('apply lock blocks discover, prepare, record, questions, and abortApply enforces holder', async (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const liveNow = new Date().toISOString();

  withLock(home, () => acquireApplyLock(home, jobId, liveNow));
  await assert.rejects(() => withRunLock(home, async () => {}), UserError);
  assert.throws(() => prepareApply(home, jobId, { now: liveNow, timeZone: TZ }), UserError);
  assert.throws(() => recordApplication(home, { jobId }, { now: liveNow, timeZone: TZ }), UserError);

  const cliQ = runCli(home, ['apply', 'questions', jobId]);
  assert.equal(cliQ.status, 2);
  assert.match(JSON.parse(cliQ.stderr).error, /is in progress/);

  assert.throws(() => abortApply(home, 'greenhouse:9999999', { now: liveNow }), UserError);

  withLock(home, () => {
    const dir = join(home, '.apply-lock');
    rmSync(dir, { recursive: true, force: true });
    acquireApplyLock(home, jobId, NOW);
  });
  const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  const aborted = abortApply(home, jobId, { now: NOW });
  assert.equal(aborted.released, true);
  assert.equal(aborted.tokensVoided, 1);
  assert.equal(readApplyLock(home, NOW), null);

  let ran = false;
  await withRunLock(home, async () => {
    ran = true;
  });
  assert.equal(ran, true);

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  assert.throws(
    () => beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    UserError,
  );
});

test('issueToken and beginSubmit enforce lock, single-use burn, expiry, screen hash, plan hash, and live gates', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  assert.throws(
    () => issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const issued = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  assert.match(issued.token, /^[0-9a-f]{64}$/);
  const pendingRaw = readFileSync(join(home, 'pending.json'), 'utf8');
  assert.equal(pendingRaw.includes(issued.token), false);
  assert.equal(pendingRaw.includes(sha256(issued.token)), true);

  const pendingRecord = beginSubmit(home, {
    jobId,
    token: issued.token,
    planSha256: plan.planSha256,
    screenSha256: SCREEN_SHA,
    account: LIVE_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    random: () => 0,
  });
  assert.equal(pendingRecord.mode, 'assisted');
  assert.equal(pendingRecord.accountEmail, ACCOUNT_EMAIL);
  assert.equal(pendingRecord.localDate, '2026-12-01');
  assert.deepEqual(pendingRecord.identityKeys, [jobId]);

  assert.throws(
    () => beginSubmit(home, { jobId, token: issued.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    UserError,
  );
  assert.equal(readDocument(home, 'pending').pending.length, 1);

  updateDocument(home, 'pending', (doc) => {
    doc.pending = [];
  });

  const tExpired = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  const after16Min = new Date(Date.parse(NOW) + 16 * 60 * 1000).toISOString();
  assert.throws(
    () => beginSubmit(home, { jobId, token: tExpired.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: after16Min, timeZone: TZ }),
    /expired/,
  );
  assert.ok(readDocument(home, 'pending').tokens.find((x) => x.tokenSha256 === sha256(tExpired.token)).usedAt);

  const tScreen = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  assert.throws(
    () => beginSubmit(home, { jobId, token: tScreen.token, planSha256: plan.planSha256, screenSha256: OTHER_SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    /does not match/,
  );
  assert.ok(readDocument(home, 'pending').tokens.find((x) => x.tokenSha256 === sha256(tScreen.token)).usedAt);

  const tSwitchOff = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  updateDocument(home, 'config', (config) => disableApply(config, 'greenhouse'));
  assert.throws(
    () => beginSubmit(home, { jobId, token: tSwitchOff.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    /is off/,
  );
  assert.ok(readDocument(home, 'pending').tokens.find((x) => x.tokenSha256 === sha256(tSwitchOff.token)).usedAt);

  updateDocument(home, 'config', (config) => enableApply(config, 'greenhouse', false, NOW));
  const tEditedPlan = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  writeFileSync(join(home, 'submissions/greenhouse_4012345/plan.json'), '{"tampered":true}\n', { mode: 0o600 });
  assert.throws(
    () => beginSubmit(home, { jobId, token: tEditedPlan.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    /changed/,
  );

  abortApply(home, jobId, { now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].status = 'new';
  });
  const notReady = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(notReady.ready, false);
  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  assert.throws(
    () => issueToken(home, { jobId, planSha256: notReady.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    /not ready/,
  );
});

test('issueToken and beginSubmit reject absent, partial, and downgraded LinkedIn forms even with identical fields and ready plan', (t) => {
  const { home, profileId, cvId } = setupReadyHome(t);
  const liJobId = 'linkedin:4000000099';
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'linkedin', true, NOW);
    config.browser.signedInAt = NOW;
  });
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: liJobId,
      source: 'linkedin',
      sourceId: '4000000099',
      url: 'https://www.linkedin.com/jobs/view/4000000099/',
      title: 'Backend Engineer',
      company: 'LinkedIn Co',
      location: 'Remote, Canada',
      easyApply: true,
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 85 });
    doc.jobs[liJobId] = entry;
  });

  const unreadPlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(unreadPlan.ready, true);
  assert.equal(unreadPlan.form.known, false);
  assert.equal(unreadPlan.form.progress, 'unread');
  withLock(home, () => acquireApplyLock(home, liJobId, NOW));
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: unreadPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
  abortApply(home, liJobId, { now: NOW });

  const fields = [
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
  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'partial', complete: false, needs: 'continue', step: { current: 2, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
  });
  answerQuestion(home, { jobId: liJobId, questionId: 'q-react-years', value: '6', scope: 'global' }, { now: NOW });

  const partialPlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(partialPlan.ready, true);
  assert.equal(partialPlan.form.known, false);
  assert.equal(partialPlan.form.progress, 'partial');
  withLock(home, () => acquireApplyLock(home, liJobId, NOW));
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: partialPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
  abortApply(home, liJobId, { now: NOW });

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });
  const completePlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(completePlan.ready, true);
  assert.equal(completePlan.form.known, true);
  assert.equal(completePlan.form.progress, 'complete');

  withLock(home, () => acquireApplyLock(home, liJobId, NOW));
  const issuedForDeleted = issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  rmSync(join(home, 'forms/linkedin_4000000099.json'));
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
  assert.throws(
    () => beginSubmit(home, { jobId: liJobId, token: issuedForDeleted.token, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, now: NOW, timeZone: TZ, random: () => 0 }),
    UserError,
  );

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });
  const issuedForDowngrade = issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'partial', complete: false, needs: 'continue', step: { current: 2, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
  });
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
  assert.throws(
    () => beginSubmit(home, { jobId: liJobId, token: issuedForDowngrade.token, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, now: NOW, timeZone: TZ, random: () => 0 }),
    UserError,
  );

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });
  const issuedForLegacy = issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
  });
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
  assert.throws(
    () => beginSubmit(home, { jobId: liJobId, token: issuedForLegacy.token, planSha256: completePlan.planSha256, screenSha256: SCREEN_SHA, now: NOW, timeZone: TZ, random: () => 0 }),
    UserError,
  );

  const tamperedPath = join(home, 'submissions/linkedin_4000000099/plan.json');
  const forged = { ...partialPlan, mode: 'assisted', ready: true };
  delete forged.planSha256;
  delete forged.planFile;
  writeFileSync(tamperedPath, `${JSON.stringify(forged, null, 2)}\n`, { mode: 0o600 });
  const forgedSha = sha256(readFileSync(tamperedPath));
  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });
  assert.throws(
    () => issueToken(home, { jobId: liJobId, planSha256: forgedSha, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    UserError,
  );
});

test('pending lifecycle, completeSubmit, CLI confirm, removePending, and recordApplyStop work end to end', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });

  assert.equal(listApplications(home, { unsynced: true }).total, 0);
  const pendingDoc = readDocument(home, 'pending');
  const capCheck = allowance({
    config: readDocument(home, 'config'),
    limits: normalizeLimits(pendingDoc.limits),
    records: submittedRecords(readDocument(home, 'applications').applications, pendingDoc.pending),
    source: 'greenhouse',
    now: NOW,
    timeZone: TZ,
    ignorePacing: true,
  });
  assert.equal(capCheck.cap.usedToday, 1);

  abortApply(home, jobId, { now: NOW });
  assert.throws(
    () => recordApplication(home, { jobId }, { now: NOW, timeZone: TZ }),
    /pending submit/,
  );

  const stop = recordApplyStop(home, { jobId, kind: 'failed-submit', now: NOW, timeZone: TZ });
  assert.deepEqual(stop.effects, []);
  assert.equal(readDocument(home, 'pending').pending.length, 1);
  assert.equal(readDocument(home, 'pending').limits.streaks.failedSubmits, 1);
  removePending(home, jobId, { now: NOW });
  assert.equal(readDocument(home, 'pending').pending.length, 0);

  const plan2 = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const t2 = issueToken(home, { jobId, planSha256: plan2.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  const pending2 = beginSubmit(home, { jobId, token: t2.token, planSha256: plan2.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: '2026-12-01T10:10:00.000Z', timeZone: TZ, random: () => 0 });

  const confirmCli = runCli(home, ['apply', 'pending', 'confirm', jobId]);
  assert.equal(confirmCli.status, 0, confirmCli.stderr);
  const confirmed = JSON.parse(confirmCli.stdout);
  assert.equal(confirmed.outcome, 'recorded');
  assert.equal(confirmed.application.mode, 'assisted');
  assert.equal(confirmed.application.appliedDate, pending2.localDate);
  assert.equal(confirmed.application.localDate, pending2.localDate);
  assert.equal(confirmed.application.evidence.folder, 'submissions/greenhouse_4012345');
  assert.equal(readDocument(home, 'pending').pending.length, 0);
  assert.equal(readDocument(home, 'pending').limits.streaks.failedSubmits, 0);

  const home2 = setupReadyHome(t);
  const p2 = prepareApply(home2.home, home2.jobId, { now: NOW, timeZone: TZ });
  withLock(home2.home, () => acquireApplyLock(home2.home, home2.jobId, NOW));
  const tok2 = issueToken(home2.home, { jobId: home2.jobId, planSha256: p2.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  beginSubmit(home2.home, { jobId: home2.jobId, token: tok2.token, planSha256: p2.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  const res2 = completeSubmit(home2.home, { jobId: home2.jobId, confirmationText: '  Thank you\tfor applying!\nWe received it.  ', confirmedBy: 'screen', now: NOW, timeZone: TZ });
  const confPath = join(home2.home, 'submissions/greenhouse_4012345/confirmation.txt');
  assert.equal(existsSync(confPath), true);
  assert.equal(statSync(confPath).mode & 0o777, 0o600);
  assert.equal(res2.application.evidence.files.includes('confirmation.txt'), true);

  const home3 = setupReadyHome(t);
  const p3 = prepareApply(home3.home, home3.jobId, { now: NOW, timeZone: TZ });
  withLock(home3.home, () => acquireApplyLock(home3.home, home3.jobId, NOW));
  const tok3 = issueToken(home3.home, { jobId: home3.jobId, planSha256: p3.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  beginSubmit(home3.home, { jobId: home3.jobId, token: tok3.token, planSha256: p3.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  assert.equal(listPending(home3.home).pending.length, 1);
  removePending(home3.home, home3.jobId, { now: NOW });
  assert.equal(listPending(home3.home).pending.length, 0);

  const s1 = recordApplyStop(home3.home, { jobId: home3.jobId, kind: 'unconfirmed-submit', now: NOW, timeZone: TZ });
  assert.deepEqual(s1.effects, []);
  const s2 = recordApplyStop(home3.home, { jobId: home3.jobId, kind: 'unconfirmed-submit', now: NOW, timeZone: TZ });
  assert.equal(s2.effects.includes('all-paused-today'), true);

  updateDocument(home3.home, 'config', (config) => enableApply(config, 'linkedin', true, NOW));
  updateDocument(home3.home, 'jobs', (doc) => {
    doc.jobs['linkedin:5555555'] = { id: 'linkedin:5555555', source: 'linkedin', sourceId: '5555555', title: 'Eng', company: 'Co', status: 'new' };
  });
  const liStop = recordApplyStop(home3.home, { jobId: 'linkedin:5555555', kind: 'verification', now: NOW, timeZone: TZ });
  assert.equal(liStop.effects.includes('linkedin-switched-off'), true);
  const cfg = readDocument(home3.home, 'config');
  assert.equal(cfg.apply.linkedinOff.reason, 'verification');
  assert.equal(Object.hasOwn(cfg.apply.sources, 'linkedin'), false);
});

test('apply pending confirm and remove refuse while an apply lock is held', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  const liveNow = new Date().toISOString();

  withLock(home, () => acquireApplyLock(home, jobId, liveNow));
  const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });

  for (const action of ['confirm', 'remove']) {
    const res = runCli(home, ['apply', 'pending', action, jobId]);
    assert.equal(res.status, 2);
    assert.match(JSON.parse(res.stderr).error, /is in progress/);
    assert.equal(readDocument(home, 'pending').pending.length, 1);
  }

  abortApply(home, jobId, { now: new Date().toISOString() });
  const ok = runCli(home, ['apply', 'pending', 'confirm', jobId]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).outcome, 'recorded');
  assert.equal(readDocument(home, 'pending').pending.length, 0);
});

test('apply record rejects mode or evidence on stdin', (t) => {
  const { home, jobId } = setupReadyHome(t);
  for (const field of ['mode', 'evidence']) {
    const res = runCli(home, ['apply', 'record'], JSON.stringify({ jobId, [field]: 'assisted' }));
    assert.equal(res.status, 2);
    assert.match(JSON.parse(res.stderr).error, /never by apply record/);
  }
});

test('forgetSubmission enforces lock/pending checks, deletes folder, clears evidence, and rejects bad jobIds', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  assert.throws(() => forgetSubmission(home, jobId, { now: NOW }), /in progress/);

  const tok = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  beginSubmit(home, { jobId, token: tok.token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  abortApply(home, jobId, { now: NOW });
  assert.throws(() => forgetSubmission(home, jobId, { now: NOW }), /pending submit/);

  completeSubmit(home, { jobId, confirmedBy: 'user', now: NOW, timeZone: TZ });
  const forgot = forgetSubmission(home, jobId, { now: '2026-12-02T00:00:00.000Z' });
  assert.equal(forgot.removed, true);
  assert.equal(forgot.applicationUpdated, true);
  assert.equal(existsSync(join(home, 'submissions/greenhouse_4012345')), false);
  const app = readDocument(home, 'applications').applications.find((a) => a.jobId === jobId);
  assert.equal(app.evidence, null);
  assert.equal(app.evidenceForgottenAt, '2026-12-02T00:00:00.000Z');

  assert.throws(() => requireJobId('greenhouse:..'), UserError);
  assert.throws(() => requireJobId('../x'), UserError);
});

test('pruneSubmissions removes 181-day-old folders and keeps 179-day-old and pending folders', (t) => {
  const home = makeHome(t);
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;
  const oldAt = new Date(baseMs - 181 * dayMs).toISOString();
  const recentAt = new Date(baseMs - 179 * dayMs).toISOString();

  for (const id of ['greenhouse_1', 'greenhouse_2', 'greenhouse_3']) {
    const dir = join(home, 'submissions', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'plan.json'), '{}\n', { mode: 0o600 });
  }

  const appsDoc = {
    applications: [
      { jobId: 'greenhouse:1', statusUpdatedAt: oldAt, submittedAt: oldAt, evidence: { folder: 'submissions/greenhouse_1', files: ['plan.json'] } },
      { jobId: 'greenhouse:2', statusUpdatedAt: recentAt, submittedAt: oldAt, evidence: { folder: 'submissions/greenhouse_2', files: ['plan.json'] } },
      { jobId: 'greenhouse:3', statusUpdatedAt: oldAt, submittedAt: oldAt, evidence: { folder: 'submissions/greenhouse_3', files: ['plan.json'] } },
    ],
  };
  const pendingDoc = { pending: [{ jobId: 'greenhouse:3' }] };

  const res = pruneSubmissions({ home, appsDoc, pendingDoc, now: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(res.removed, ['greenhouse:1']);
  assert.equal(res.appsChanged, true);
  assert.equal(existsSync(join(home, 'submissions/greenhouse_1')), false);
  assert.equal(existsSync(join(home, 'submissions/greenhouse_2')), true);
  assert.equal(existsSync(join(home, 'submissions/greenhouse_3')), true);
  assert.equal(appsDoc.applications[0].evidence, null);
  assert.equal(appsDoc.applications[0].evidenceForgottenAt, '2026-12-01T00:00:00.000Z');
});

test('no CLI command creates a pending record or token, and applicant/pdf/status CLI commands work', (t) => {
  const { home, jobId, profileId } = setupReadyHome(t);
  const commands = [
    ['applicant', 'show'],
    ['apply', 'prepare', jobId],
    ['apply', 'pending'],
    ['apply', 'abort', jobId],
    ['apply', 'on', 'lever'],
    ['apply', 'off', 'lever'],
    ['status', '--browser', 'chrome'],
  ];
  for (const args of commands) {
    const res = runCli(home, args);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
  }
  const pending = readOptionalDocument(home, 'pending');
  assert.deepEqual(pending.pending, []);
  assert.deepEqual(pending.tokens, []);

  const preview = runCli(
    home,
    ['applicant', 'set'],
    JSON.stringify({ firstName: 'Jane', lastName: 'Updated', email: 'jane@example.com', cvId: 'cv-backend-1' }),
  );
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).saved, false);
  assert.equal(readDocument(home, 'config').applicant.lastName, 'Doe');

  const confirmed = runCli(
    home,
    ['applicant', 'set', '--confirmed'],
    JSON.stringify({ firstName: 'Jane', lastName: 'Updated', email: 'jane@example.com', cvId: 'cv-backend-1' }),
  );
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).saved, true);
  assert.equal(readDocument(home, 'config').applicant.lastName, 'Updated');

  const pdfAuto = runCli(home, ['pdf', 'auto', profileId]);
  assert.equal(pdfAuto.status, 0, pdfAuto.stderr);
  assert.match(JSON.parse(pdfAuto.stdout).note, new RegExp(`pdf generate ${profileId}`));
});

test('static invariants: no child_process/fetch in apply modules, no token/submit calls in CLI', () => {
  const applySrc = readFileSync(new URL('../scripts/lib/apply.mjs', import.meta.url), 'utf8');
  const limitsSrc = readFileSync(new URL('../scripts/lib/apply-limits.mjs', import.meta.url), 'utf8');
  const cliSrc = readFileSync(new URL('../scripts/cv-apply.mjs', import.meta.url), 'utf8');

  for (const src of [applySrc, limitsSrc]) {
    assert.equal(src.includes('child_process'), false);
    assert.equal(src.includes('fetch('), false);
  }
  for (const symbol of ['issueToken', 'beginSubmit', 'recordApplyStop']) {
    assert.equal(cliSrc.includes(symbol), false);
  }
});

test('unattended prepare writes mode auto and its gate refuses off, other sources, same company, a match under 75%, unread on-screen blocks and held jobs', (t) => {
  const { home, jobId, profileId, cvId } = setupReadyHome(t);
  const off = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(off.mode, 'auto');
  assert.equal(off.ready, false);
  assert.deepEqual(off.gates.filter((g) => !g.ok).map((g) => g.gate), ['unattended']);
  assert.match(gateOf(off, 'unattended').reason, /apply unattended on --accept-risk/);

  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const ready = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(ready.ready, true, JSON.stringify(ready.gates));
  assert.equal(gateOf(ready, 'unattended').ok, true);
  assert.equal(gateOf(prepareApply(home, jobId, { now: NOW, timeZone: TZ }), 'unattended'), undefined);

  const same = prepareApply(home, jobId, { unattended: true, allowSameCompany: true, now: NOW, timeZone: TZ });
  assert.match(gateOf(same, 'unattended').reason, /without --unattended/);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision.overlapPercent = 74;
  });
  const low = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(low, 'cv').ok, true);
  assert.match(gateOf(low, 'unattended').reason, /75%/);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision.overlapPercent = 75;
  });

  const saved = loadForm(home, jobId);
  saveForm(home, jobId, { ...saved, onScreenOnly: [...saved.onScreenOnly, { fieldKey: null, label: 'Custom questions', required: false, reason: 'could not be read' }] });
  const blocks = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.match(gateOf(blocks, 'unattended').reason, /only see on screen \(Custom questions\)/);
  assert.equal(gateOf(prepareApply(home, jobId, { now: NOW, timeZone: TZ }), 'questions').ok, true);
  saveForm(home, jobId, saved);

  addHold(home, { jobId, kind: 'check', reason: 'A human check is on screen.', now: NOW });
  const held = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.match(gateOf(held, 'unattended').reason, new RegExp(`apply unattended retry ${jobId}`));
  assert.equal(prepareApply(home, jobId, { now: NOW, timeZone: TZ }).ready, true);
  assert.equal(listPending(home).held.length, 1);
  assert.deepEqual(releaseHold(home, jobId), { jobId, released: true });
  assert.throws(() => releaseHold(home, jobId), UserError);
  assert.equal(prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ }).ready, true);

  for (const [source, sourceId, pattern] of [['linkedin', '5555555', /read its Easy Apply questions/], ['ashby', 'examplecorp-1111', /only after the user types send/]]) {
    const otherId = `${source}:${sourceId}`;
    updateDocument(home, 'config', (config) => enableApply(config, source, true, NOW));
    updateDocument(home, 'jobs', (doc) => {
      const entry = { ...doc.jobs[jobId], id: otherId, source, sourceId, url: null, company: `Other ${source}` };
      entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 80 });
      doc.jobs[otherId] = entry;
    });
    const other = prepareApply(home, otherId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(gateOf(other, 'unattended').ok, false);
    assert.match(gateOf(other, 'unattended').reason, pattern);
  }
});

test('an AI-written draft is planned with origin ai-draft and keeps the job from unattended sending', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  assert.equal(prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ }).ready, true);

  const whyId = form.fields.find((f) => f.fieldKey === 'question_1006').questionId;
  answerQuestion(home, { jobId, questionId: whyId, value: 'Example Corp builds the payments tooling I have worked on for five years, and I want to grow its Python services.', source: 'ai-draft' }, { now: NOW });
  const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, true);
  assert.equal(assisted.fields.find((f) => f.fieldKey === 'question_1006').origin, 'ai-draft');

  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(auto.ready, false);
  assert.deepEqual(auto.gates.filter((g) => !g.ok).map((g) => g.gate), ['unattended']);
  assert.match(gateOf(auto, 'unattended').reason, /AI-written draft \(Why do you want to join Example Corp\?\).*apply unattended ai-answers on --accept-risk/);

  answerQuestion(home, { jobId, questionId: whyId, value: 'I have built payments tooling in Python for five years and want to do that at Example Corp.' }, { now: NOW });
  const mine = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(mine.ready, true, JSON.stringify(mine.gates));
  assert.equal(mine.fields.find((f) => f.fieldKey === 'question_1006').origin, 'question-bank');
});

test('with AI answers on an AI-written answer for this job is sent unattended, and turning AI answers or unattended sending off refuses it again', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableUnattendedAiAnswers(config, true, NOW);
  });
  const whyId = form.fields.find((f) => f.fieldKey === 'question_1006').questionId;
  answerQuestion(home, { jobId, questionId: whyId, value: 'Example Corp builds the payments tooling I have worked on for five years, and I want to grow its Python services.', source: 'ai-draft' }, { now: NOW });

  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  const field = plan.fields.find((f) => f.fieldKey === 'question_1006');
  assert.equal(field.origin, 'ai-draft');
  assert.equal(field.draftable, true);
  assert.equal(typeof field.description, 'string');

  updateDocument(home, 'config', (config) => disableUnattendedAiAnswers(config));
  const aiOff = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(aiOff, 'unattended').ok, false);
  assert.match(gateOf(aiOff, 'unattended').reason, /ai-answers on --accept-risk/);

  updateDocument(home, 'config', (config) => enableUnattendedAiAnswers(config, true, NOW));
  assert.equal(prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ }).ready, true);

  updateDocument(home, 'config', (config) => {
    disableUnattended(config);
    enableUnattended(config, true, NOW);
  });
  const reEnabled = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(reEnabled, 'unattended').ok, false);
});

test('even with AI answers on, the unattended gate refuses an AI-written answer that is not a safe free-text answer for this job', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableUnattendedAiAnswers(config, true, NOW);
  });

  const saved = loadForm(home, jobId);
  const whyId = form.fields.find((f) => f.fieldKey === 'question_1006').questionId;
  saveForm(home, jobId, {
    ...saved,
    fields: saved.fields.map((f) => (f.fieldKey === 'question_1006' ? { ...f, description: 'Share how you use AI. Feel free to include a link to your GitHub or portfolio.' } : f)),
  });
  answerQuestion(home, { jobId, questionId: whyId, value: 'I use AI tools to speed up code reviews and write test fixtures for Python services.', source: 'ai-draft' }, { now: NOW });
  const linkDescPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(linkDescPlan.ready, true, JSON.stringify(linkDescPlan.gates));

  saveForm(home, jobId, {
    ...saved,
    fields: saved.fields.map((f) => (f.fieldKey === 'question_1006' ? { ...f, description: 'Please also state your salary expectations.' } : f)),
  });
  answerQuestion(home, { jobId, questionId: whyId, value: 'Example Corp builds the payments tooling I have worked on for five years.', source: 'ai-draft' }, { now: NOW });
  const sensitivePlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(sensitivePlan, 'unattended').ok, false);
  assert.match(gateOf(sensitivePlan, 'unattended').reason, /not a free-text answer written for this job/);

  saveForm(home, jobId, {
    ...saved,
    fields: saved.fields.map((f) => (f.fieldKey === 'question_1006' ? { ...f, description: 'Have you previously worked at Example Corp? Please also state your salary expectations.' } : f)),
  });
  answerQuestion(home, { jobId, questionId: whyId, value: 'I have shipped backend payment APIs in Python and want to build them with Example Corp.', source: 'ai-draft' }, { now: NOW });
  const mixedPlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(mixedPlan, 'unattended').ok, false);
  assert.match(gateOf(mixedPlan, 'unattended').reason, /not a free-text answer written for this job/);

  saveForm(home, jobId, saved);
  const q5Id = form.fields.find((f) => f.fieldKey === 'question_1005').questionId;
  updateDocument(home, 'questions', (doc) => {
    const entry = doc.questions.find((q) => q.id === q5Id);
    entry.answers.forEach((a) => {
      a.source = 'ai-draft';
    });
  });
  const nonDraftablePlan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(gateOf(nonDraftablePlan, 'unattended').ok, false);
  assert.match(gateOf(nonDraftablePlan, 'unattended').reason, /not a free-text answer written for this job/);

  const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, true);
});

test('mentionsSensitive checks every sensitive rule, not only the first match', () => {
  assert.equal(mentionsSensitive('Have you previously worked at Acme? Please state your salary expectations.'), true);
  assert.equal(mentionsSensitive('Would you relocate? Do you need visa sponsorship?'), true);
  assert.equal(mentionsSensitive('State your gender.'), true);
  assert.equal(mentionsSensitive('Share how you use AI. Feel free to include a link to your GitHub or portfolio.'), false);
  assert.equal(mentionsSensitive('A few sentences are enough.'), false);
  assert.equal(mentionsSensitive(''), false);
});

test('answerQuestion still refuses an AI-written answer on a question that is not draftable while AI answers are on', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableUnattendedAiAnswers(config, true, NOW);
  });
  for (const [fieldKey, value] of [['question_1002', 'No'], ['question_1003', 'No'], ['question_1004', 'No'], ['question_1005', 'Canada'], ['question_1007', 5]]) {
    const questionId = form.fields.find((f) => f.fieldKey === fieldKey).questionId;
    assert.throws(
      () => answerQuestion(home, { jobId, questionId, value, source: 'ai-draft' }, { now: NOW }),
      (err) => err instanceof UserError && /AI-written answer only for a multi-line free-text question/.test(err.message),
    );
  }
});

test('an unattended send with an AI-written answer records the count, and the send is refused once AI answers are turned off', (t) => {
  const { home, jobId, form } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableUnattendedAiAnswers(config, true, NOW);
  });
  const whyId = form.fields.find((f) => f.fieldKey === 'question_1006').questionId;
  answerQuestion(home, { jobId, questionId: whyId, value: 'Example Corp builds the payments tooling I have worked on for five years.', source: 'ai-draft' }, { now: NOW });

  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const issue = () => issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;

  updateDocument(home, 'config', (config) => disableUnattendedAiAnswers(config));
  assert.throws(
    () => beginSubmit(home, { jobId, token: issue(), planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 }, now: NOW, timeZone: TZ, random: () => 0 }),
    (err) => err instanceof UserError && /ai-answers on --accept-risk/.test(err.message),
  );

  updateDocument(home, 'config', (config) => enableUnattendedAiAnswers(config, true, NOW));
  const record = beginSubmit(home, { jobId, token: issue(), planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 }, now: NOW, timeZone: TZ, random: () => 0 });
  assert.equal(record.aiAnswers, 1);

  const result = completeSubmit(home, { jobId, confirmedBy: 'screen', now: NOW, timeZone: TZ });
  assert.match(result.application.notes, /in unattended mode, confirmed on screen, with one AI-written answer\./);
});

test('parseAutoReview accepts only verdict, screenSha256, screenshots and short notes', () => {
  assert.deepEqual(
    parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 3, notes: '  ok\n ' }),
    { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 3, notes: 'ok' },
  );
  assert.throws(() => parseAutoReview(null), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'yes', screenSha256: SCREEN_SHA, screenshots: 1 }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: 'abc', screenshots: 1 }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 0 }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 26 }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1.5 }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: '2' }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1, notes: 'x'.repeat(501) }), UserError);
  assert.throws(() => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1, extra: 1 }), UserError);
});

test('beginSubmit needs a passed auto review bound to the token screen for an unattended plan and keeps it as evidence', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const issue = () => issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;
  const begin = (token, autoReview) => beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, autoReview, now: NOW, timeZone: TZ, random: () => 0 });

  assert.throws(() => begin(issue(), null), (err) => err instanceof UserError && /auto review/.test(err.message));
  assert.throws(() => begin(issue(), { verdict: 'failed', screenSha256: SCREEN_SHA, screenshots: 2 }), (err) => err instanceof UserError && /did not pass/.test(err.message));
  assert.throws(() => begin(issue(), { verdict: 'passed', screenSha256: OTHER_SCREEN_SHA, screenshots: 2 }), (err) => err instanceof UserError && /another screen/.test(err.message));
  assert.throws(() => begin(issue(), { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1 }), (err) => err instanceof UserError && /1 of the 2 review screenshots/.test(err.message));
  const legacyToken = issue();
  updateDocument(home, 'pending', (doc) => {
    delete doc.tokens[doc.tokens.length - 1].screenshots;
  });
  assert.throws(() => begin(legacyToken, { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 }), (err) => err instanceof UserError && /fill the form again/.test(err.message));
  assert.equal(readDocument(home, 'pending').pending.length, 0);

  const record = begin(issue(), { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2, notes: 'Every field matches the plan.' });
  assert.equal(record.mode, 'auto');
  assert.deepEqual(record.autoReview, { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2, notes: 'Every field matches the plan.', reviewedAt: NOW });
  const reviewPath = join(home, 'submissions/greenhouse_4012345/auto-review.json');
  assert.equal(statSync(reviewPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(reviewPath, 'utf8')).verdict, 'passed');

  const subDir = join(home, 'submissions/greenhouse_4012345');
  writeFileSync(join(subDir, 'review-1.png'), 'PNG1', { mode: 0o600 });
  writeFileSync(join(subDir, 'review-2.png'), 'PNG2', { mode: 0o600 });
  writeFileSync(join(subDir, 'review.png'), 'LEGACY', { mode: 0o600 });
  addHold(home, { jobId, kind: 'check', reason: 'An earlier stop.', now: NOW });
  const done = completeSubmit(home, { jobId, confirmationText: 'Thank you for applying', confirmedBy: 'screen', now: NOW, timeZone: TZ });
  assert.equal(done.application.mode, 'auto');
  assert.equal(done.application.accountEmail, ACCOUNT_EMAIL);
  assert.equal('mcpPayload' in done, false);
  assert.match(done.application.notes, /in unattended mode, confirmed on screen/);
  assert.match(syncApplication(home, jobId, { account: LIVE_ACCOUNT }).mcpPayload.notes, /unattended mode/);
  assert.equal(done.application.evidence.files.includes('auto-review.json'), true);
  assert.deepEqual(done.application.evidence.files, ['plan.json', 'confirmation.txt', 'auto-review.json']);
  assert.equal(existsSync(join(subDir, 'review-1.png')), false);
  assert.equal(existsSync(join(subDir, 'review-2.png')), false);
  assert.equal(existsSync(join(subDir, 'review.png')), false);
  assert.deepEqual(listPending(home).held, []);

  const assisted = setupReadyHome(t);
  const aPlan = prepareApply(assisted.home, assisted.jobId, { now: NOW, timeZone: TZ });
  withLock(assisted.home, () => acquireApplyLock(assisted.home, assisted.jobId, NOW));
  const aIssue = () => issueToken(assisted.home, { jobId: assisted.jobId, planSha256: aPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;
  assert.throws(
    () => beginSubmit(assisted.home, { jobId: assisted.jobId, token: aIssue(), planSha256: aPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 }, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /unattended plan/.test(err.message),
  );
  const stale = join(assisted.home, 'submissions/greenhouse_4012345/auto-review.json');
  writeFileSync(stale, '{}', { mode: 0o600 });
  beginSubmit(assisted.home, { jobId: assisted.jobId, token: aIssue(), planSha256: aPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  const aDone = completeSubmit(assisted.home, { jobId: assisted.jobId, confirmedBy: 'user', now: NOW, timeZone: TZ });
  assert.equal(aDone.application.mode, 'assisted');
  assert.equal(existsSync(stale), false);
  assert.equal(aDone.application.evidence.files.includes('auto-review.json'), false);
  assert.doesNotMatch(aDone.application.notes, /unattended/);
});

test('CLI apply unattended on, off and retry, prepare --unattended, and apply send review input', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const aiBeforeUnattended = runCli(home, ['apply', 'unattended', 'ai-answers', 'on', '--accept-risk']);
  assert.equal(aiBeforeUnattended.status, 2);
  assert.match(JSON.parse(aiBeforeUnattended.stderr).error, /turn unattended sending on first/);
  const refused = runCli(home, ['apply', 'unattended', 'on']);
  assert.equal(refused.status, 2);
  assert.match(JSON.parse(refused.stderr).error, /--accept-risk/);
  assert.equal(readDocument(home, 'config').apply?.unattended ?? null, null);
  const wrongCommand = runCli(home, ['source', 'unattended', 'on', '--accept-risk']);
  assert.equal(wrongCommand.status, 2);
  assert.equal(readDocument(home, 'config').apply?.unattended ?? null, null);

  const on = runCli(home, ['apply', 'unattended', 'on', '--accept-risk']);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(JSON.parse(on.stdout).unattended, true);
  const aiRefused = runCli(home, ['apply', 'unattended', 'ai-answers', 'on']);
  assert.equal(aiRefused.status, 2);
  assert.match(JSON.parse(aiRefused.stderr).error, /--accept-risk/);
  assert.equal(readDocument(home, 'config').apply.unattended.aiAnswers, null);
  const aiOn = runCli(home, ['apply', 'unattended', 'ai-answers', 'on', '--accept-risk']);
  assert.equal(aiOn.status, 0, aiOn.stderr);
  assert.equal(JSON.parse(aiOn.stdout).aiAnswers, true);
  const prepared = runCli(home, ['apply', 'prepare', jobId, '--unattended']);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(JSON.parse(prepared.stdout).mode, 'auto');
  const status = runCli(home, ['status', '--browser', 'chrome']);
  assert.equal(status.status, 0, status.stderr);
  const parsedStatus = JSON.parse(status.stdout);
  assert.equal(parsedStatus.apply.unattended.on, true);
  assert.equal(parsedStatus.apply.unattended.aiAnswers.on, true);
  const aiOff = runCli(home, ['apply', 'unattended', 'ai-answers', 'off']);
  assert.equal(aiOff.status, 0, aiOff.stderr);
  assert.deepEqual(JSON.parse(aiOff.stdout), { aiAnswers: false, wasOn: true });
  const noHold = runCli(home, ['apply', 'unattended', 'retry', jobId]);
  assert.equal(noHold.status, 2);
  const off = runCli(home, ['apply', 'unattended', 'off']);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(readDocument(home, 'config').apply.unattended, null);

  const liveNow = new Date().toISOString();
  const assistedPlan = prepareApply(home, jobId, { now: liveNow, timeZone: TZ });
  withLock(home, () => acquireApplyLock(home, jobId, liveNow));
  const { token } = issueToken(home, { jobId, planSha256: assistedPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: liveNow });
  const cliWithToken = runCli(home, ['apply', 'send', jobId, '--token', token], JSON.stringify({ account: LIVE_ACCOUNT.account }));
  assert.equal(cliWithToken.status, 2);
  assert.match(JSON.parse(cliWithToken.stderr).error, /--token/);
  assert.equal(cliWithToken.stdout.includes(token), false);
  assert.equal(cliWithToken.stderr.includes(token), false);
  const bareVerdict = runCli(home, ['apply', 'send', jobId], JSON.stringify({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 }));
  assert.equal(bareVerdict.status, 2);
  assert.match(JSON.parse(bareVerdict.stderr).error, /account\.email/);
  const send = runCli(home, ['apply', 'send', jobId], JSON.stringify({ account: LIVE_ACCOUNT.account, autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 } }));
  assert.equal(send.status, 2);
  assert.match(JSON.parse(send.stderr).error, /unattended plan/);
  const sendStdinToken = runCli(home, ['apply', 'send', jobId], JSON.stringify({ account: LIVE_ACCOUNT.account, sendToken: token, autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 } }));
  assert.equal(sendStdinToken.status, 2);
  assert.match(JSON.parse(sendStdinToken.stderr).error, /unattended plan/);
  assert.equal(readOptionalDocument(home, 'pending').pending.length, 0);
});

test('prepareApply cv gate explains a needs-variant decision and passes after job select re-checks a tailored copy', (t) => {
  const { home, jobId, profileId } = setupReadyHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], {
      action: 'needs-variant',
      cvId: null,
      profileId: null,
      overlapPercent: 50,
      jobTags: ['Python', 'Django'],
      jobTagSource: 'input',
      candidateSource: 'input',
      matchedTags: ['Python'],
      matchedSkills: ['Python'],
      matchedRoles: [],
      missingTags: ['Django'],
      missingSkills: ['Django'],
    });
  });
  let plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['cv']);
  assert.match(gateOf(plan, 'cv').reason, /^No CV matched greenhouse:4012345 at 60% or more \(saved decision needs-variant, best 50%\)/);

  updateDocument(home, 'profiles', (doc) => {
    const profile = doc.profiles.find((p) => p.id === profileId);
    profile.basedOnCvId = 'cv-base-1';
    profile.tags = ['Python', 'Django'];
    profile.review = { verdict: 'passed', protectedFieldsMatch: true, reviewedAt: NOW };
  });
  const selected = selectJobs(home, [jobId], profileId, { now: NOW });
  assert.equal(selected.selected[0].cvCheck.ok, true);
  plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  assert.equal(gateOf(plan, 'cv').ok, true);
});

test('the pdf gate refuses a CV PDF that still holds CVBuilderKit example content', (t) => {
  {
    const { home, jobId } = setupReadyHome(t);
    writeFileSync(join(home, 'pdfs/backend.pdf'), TAINTED_PDF, { mode: 0o600 });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
    const reason = gateOf(plan, 'pdf').reason;
    assert.match(reason, /example content/);
    assert.match(reason, /Experience/);
    assert.match(reason, /pdf own backend/);
  }

  {
    const { home, jobId, profileId, cvId } = setupReadyHome(t);
    updateDocument(home, 'profiles', (doc) => useAutoPdf(doc, profileId));
    mkdirSync(join(home, 'pdfs/auto'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, `pdfs/auto/${cvId}.pdf`), TAINTED_PDF, { mode: 0o600 });
    writeFileSync(
      join(home, `pdfs/auto/${cvId}.json`),
      `${JSON.stringify({ cvId, cvUpdatedAt: '2026-12-01T10:00:00.000Z', generatedAt: NOW, sha256: sha256(TAINTED_PDF), bytes: TAINTED_PDF.length, pages: 1 }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
    assert.match(gateOf(plan, 'pdf').reason, /pdf generate backend again/);
  }

  {
    const { home, jobId, profileId } = setupReadyHome(t);
    const dir = mkdtempSync(join(tmpdir(), 'cv-apply-local-tainted-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, 'Jane Doe Resume.pdf');
    writeFileSync(source, TAINTED_PDF);
    const cv = addLocalCv(home, source, { now: NOW });
    updateDocument(home, 'profiles', (doc) => upsertProfile(
      doc,
      { id: profileId, name: 'Backend', description: 'Backend Python roles', cvId: cv.cvId, cvTitle: cv.cvTitle, tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'], search: { keywords: ['Python'], locations: ['Remote, Canada'] } },
      NOW,
      { localCv: (id) => readLocalCv(home, id) },
    ));
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], { cvId: cv.cvId, profileId, overlapPercent: 100 });
    });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
    assert.match(gateOf(plan, 'pdf').reason, /cv local add/);
  }

  {
    const { home, jobId } = setupReadyHome(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
    writeFileSync(join(home, 'pdfs/backend.pdf'), TAINTED_PDF, { mode: 0o600 });
    assert.throws(
      () => beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 }),
      (err) => err instanceof UserError && /example content/.test(err.message),
    );
  }
});

test('prepareApply plans LinkedIn Easy Apply fields, saved form questions, and LinkedIn-specific gates', (t) => {
  const { home, jobId: ghJobId, profileId, cvId } = setupReadyHome(t);
  const liJobId = 'linkedin:4000000001';
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'linkedin', true, NOW);
    config.browser.signedInAt = NOW;
  });
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: liJobId,
      source: 'linkedin',
      sourceId: '4000000001',
      url: 'https://www.linkedin.com/jobs/view/4000000001/',
      title: 'Backend Engineer (Python)',
      company: 'LinkedIn Easy Co',
      location: 'Remote, Canada',
      easyApply: true,
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    entry.cvDecision = makeFreshDecision(home, entry, { cvId, profileId, overlapPercent: 80 });
    doc.jobs[liJobId] = entry;
  });

  const initial = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(initial.ready, true);
  assert.equal(initial.form.known, false);
  assert.equal(initial.form.progress, 'unread');
  assert.equal(initial.form.onScreen, true);
  assert.deepEqual(
    initial.fields.map((f) => f.fieldKey),
    ['resume', 'linkedin-email', 'linkedin-phone'],
  );

  const liFields = [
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
    {
      fieldKey: 'li-32963561428',
      label: 'Are you legally authorized to work in Canada?',
      description: '',
      required: true,
      kind: 'yes-no',
      multiline: false,
      options: ['Yes', 'No'],
      block: null,
      questionId: 'q-canada-authorized',
      revealed: true,
    },
  ];
  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
    fetchedAt: NOW,
    fields: liFields,
    standard: [],
    onScreenOnly: [],
  });

  const legacyUnanswered = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(legacyUnanswered.ready, false);
  assert.equal(legacyUnanswered.form.known, false);
  assert.equal(legacyUnanswered.form.progress, 'partial');
  assert.equal(legacyUnanswered.form.legacy, true);
  assert.deepEqual(legacyUnanswered.gates.filter((g) => !g.ok).map((g) => g.gate), ['questions']);

  answerQuestion(home, { jobId: liJobId, questionId: 'q-react-years', value: '6', scope: 'global' }, { now: NOW });
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Canada' }, { now: NOW });

  const legacyResolved = resolveForm(home, liJobId);
  assert.equal(legacyResolved.progress.state, 'partial');
  assert.equal(legacyResolved.progress.legacy, true);
  assert.equal(legacyResolved.questions.length, 2);

  const legacyAssisted = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(legacyAssisted.ready, true);
  assert.equal(legacyAssisted.form.known, false);
  assert.equal(legacyAssisted.form.progress, 'partial');
  assert.equal(legacyAssisted.form.legacy, true);
  assert.ok(legacyAssisted.fields.some((f) => f.fieldKey === 'li-32963561420'));

  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  const legacyAuto = prepareApply(home, liJobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(legacyAuto.ready, false);
  assert.deepEqual(legacyAuto.gates.filter((g) => !g.ok).map((g) => g.gate), ['unattended']);
  assert.match(gateOf(legacyAuto, 'unattended').reason, /--approve-plan/);

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
    readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
    fetchedAt: NOW,
    fields: liFields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });

  const resolvedComplete = resolveForm(home, liJobId);
  assert.equal(resolvedComplete.progress.state, 'complete');
  assert.equal(resolvedComplete.progress.complete, true);

  const withForm = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(withForm.ready, true);
  assert.equal(withForm.form.known, true);
  assert.equal(withForm.form.progress, 'complete');
  const reactField = withForm.fields.find((f) => f.fieldKey === 'li-32963561420');
  assert.ok(reactField);
  assert.equal(reactField.origin, 'question-bank');
  assert.equal(reactField.value, 6);
  const authField = withForm.fields.find((f) => f.fieldKey === 'li-32963561428');
  assert.ok(authField);
  assert.equal(authField.origin, 'standard-answer');
  assert.equal(authField.value, 'Yes');
  assert.equal(authField.scope, 'region');
  assert.deepEqual(authField.standard, { topic: 'work-authorisation', country: 'CA', currency: null });

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liJobId].easyApply = false;
  });
  const notEasy = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(notEasy.ready, false);
  assert.deepEqual(notEasy.gates.filter((g) => !g.ok).map((g) => g.gate), ['form']);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liJobId].easyApply = null;
  });
  const unread = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.deepEqual(unread.gates.filter((g) => !g.ok).map((g) => g.gate), ['form']);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liJobId].origin = 'manual';
  });
  const pasted = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(pasted.ready, true, JSON.stringify(pasted.gates));
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liJobId].easyApply = false;
  });
  const pastedNotEasy = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.deepEqual(pastedNotEasy.gates.filter((g) => !g.ok).map((g) => g.gate), ['form']);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liJobId].easyApply = true;
    delete doc.jobs[liJobId].origin;
  });
  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = null;
  });
  const notSignedIn = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(notSignedIn.ready, false);
  assert.deepEqual(notSignedIn.gates.filter((g) => !g.ok).map((g) => g.gate), ['source']);

  updateDocument(home, 'config', (config) => {
    config.browser.signedInAt = NOW;
  });
  const twoMbPdf = Buffer.concat([PDF_BYTES, Buffer.alloc(2 * 1024 * 1024 - PDF_BYTES.length, 0x20)]);
  writeFileSync(join(home, `pdfs/${profileId}.pdf`), twoMbPdf, { mode: 0o600 });

  const tooBigLi = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(tooBigLi.ready, false);
  assert.deepEqual(tooBigLi.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
  assert.match(gateOf(tooBigLi, 'pdf').reason, /under 2 MB/);

  const ghOk = prepareApply(home, ghJobId, { now: NOW, timeZone: TZ });
  assert.equal(gateOf(ghOk, 'pdf').ok, true);
});

test('prepareApply readies a Greenhouse EU job only with a matching saved page and refuses careers sites, old forms and legacy eu- ids', (t) => {
  const euUrl = 'https://job-boards.eu.greenhouse.io/examplecorp/jobs/4012345';
  const resave = (home, jobId, form, page) => {
    saveForm(home, jobId, {
      source: 'greenhouse',
      formUrl: page && page.region === 'eu' ? euUrl : 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
      readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
      fetchedAt: NOW,
      ...form,
      page,
    });
  };

  {
    const { home, jobId, form } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].url = euUrl;
    });
    resave(home, jobId, form, { url: euUrl, region: 'eu' });
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(gateOf(plan, 'form').ok, true, JSON.stringify(plan.gates));
    assert.equal(plan.ready, true, JSON.stringify(plan.gates));

    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, false);
    assert.match(gateOf(auto, 'unattended').reason, /EU job boards only after the user types send/);
  }

  {
    const { home, jobId, form } = setupReadyHome(t);
    resave(home, jobId, form, { url: euUrl, region: 'eu' });
    const mismatch = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(gateOf(mismatch, 'form').ok, false);
    assert.match(gateOf(mismatch, 'form').reason, new RegExp(`another Greenhouse job board.*apply questions ${jobId}`));

    resave(home, jobId, form, { url: 'https://www.example.com/careers?gh_jid=4012345', region: null });
    const careers = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(careers.ready, false);
    assert.match(gateOf(careers, 'form').reason, /careers site \(www\.example\.com\)/);

    resave(home, jobId, form, { url: null, region: null });
    assert.match(gateOf(prepareApply(home, jobId, { now: NOW, timeZone: TZ }), 'form').reason, /did not say where the job page/);

    resave(home, jobId, form, undefined);
    const old = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(gateOf(old, 'form').ok, false);
    assert.match(gateOf(old, 'form').reason, new RegExp(`read before cv-apply checked which Greenhouse job board.*apply questions ${jobId}`));
  }

  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].sourceId = 'eu-4012345';
    });
    const legacy = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(legacy.ready, false);
    assert.match(gateOf(legacy, 'form').reason, /earlier cv-apply/);
  }

  const { home, jobId } = setupReadyHome(t);
  assert.equal(gateOf(prepareApply(home, jobId, { now: NOW, timeZone: TZ }), 'form').ok, true);
});

test('prepareApply refuses a job whose work type is not one the search profile wants', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const gateFor = () => gateOf(prepareApply(home, jobId, { now: NOW, timeZone: TZ }), 'worktype');
  assert.equal(gateFor().ok, true);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'onsite';
  });
  const onsite = gateFor();
  assert.equal(onsite.ok, false);
  assert.match(onsite.reason, /wants remote jobs, but this job is on-site/);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = null;
  });
  const unknown = gateFor();
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /cannot tell this job's work type/);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.workTypes = [];
  });
  assert.equal(gateFor().ok, true);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.workTypes = ['remote', 'hybrid'];
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'hybrid';
  });
  assert.equal(gateFor().ok, true);
});

test('workTypeConflict blocks unrestricted and unattended applying and surfaces only when conflicted in listJobs', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const ordinary = listJobs(home).jobs.find((j) => j.id === jobId);
  assert.equal('workTypeConflict' in ordinary, false);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].search.workTypes = [];
  });
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = null;
    doc.jobs[jobId].workTypeConflict = true;
  });

  const conflictedSummary = listJobs(home).jobs.find((j) => j.id === jobId);
  assert.equal(conflictedSummary.workTypeConflict, true);

  const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, false);
  assert.equal(gateOf(assisted, 'worktype').ok, false);
  assert.match(gateOf(assisted, 'worktype').reason, /workTypeConflict/);

  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(auto.ready, false);
  assert.equal(gateOf(auto, 'worktype').ok, false);
  assert.match(gateOf(auto, 'worktype').reason, /workTypeConflict/);

  const ready = readyApply(home, { now: NOW, timeZone: TZ });
  assert.equal(ready.ready, 0);
  assert.equal(ready.blockedByGate.worktype, 1);
});

test('fillApply, issueToken, and beginSubmit reject stale plans after work type round-trip or unverifiable snapshot', (t) => {
  const { home, jobId, profileId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);
  assert.equal(plan.workType, 'remote');
  assert.equal(plan.workTypeRevision, 0);

  const { home: submitHome, jobId: submitJobId, profileId: submitProfileId, cvId: submitCvId } = setupReadyHome(t);
  const submitPlan = prepareApply(submitHome, submitJobId, { now: NOW, timeZone: TZ });
  withLock(submitHome, () => acquireApplyLock(submitHome, submitJobId, NOW));
  const tokenForSubmit = issueToken(submitHome, { jobId: submitJobId, planSha256: submitPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });

  const baseCard = {
    id: '4012345',
    source: 'greenhouse',
    board: 'examplecorp',
    url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    title: 'Backend Engineer (Python)',
    company: 'Example Corp',
    location: 'Remote, Canada',
    postedAt: null,
    easyApply: null,
  };
  for (const targetHome of [home, submitHome]) {
    updateDocument(targetHome, 'jobs', (doc) => {
      mergeJobs(doc, [{ profileId, card: { ...baseCard, workType: 'onsite' } }], { now: '2026-12-01T10:01:00.000Z' });
    });
    updateDocument(targetHome, 'jobs', (doc) => {
      mergeJobs(doc, [{ profileId, card: { ...baseCard, workType: 'remote' } }], { now: '2026-12-01T10:02:00.000Z' });
    });
    decideCvForJob(targetHome, { jobId, jobTags: ['python'], candidates: [{ cvId: submitCvId, profileId: submitProfileId, cvTitle: 'Backend CV', tags: ['python'] }] }, { now: '2026-12-01T10:03:00.000Z' });
    selectJobs(targetHome, [jobId], profileId, { now: '2026-12-01T10:03:00.000Z' });
  }

  assert.throws(
    () => fillApply(home, jobId, {
      now: '2026-12-01T10:04:00.000Z',
      timeZone: TZ,
      browserFactory: () => { throw new Error('browserFactory should not be called'); },
    }),
    (err) => err instanceof UserError && /run apply prepare .* again/.test(err.message),
  );
  assert.equal(readApplyLock(home, '2026-12-01T10:04:00.000Z'), null);

  withLock(home, () => acquireApplyLock(home, jobId, '2026-12-01T10:04:00.000Z'));
  assert.throws(
    () => issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: '2026-12-01T10:04:00.000Z' }),
    (err) => err instanceof UserError && /run apply prepare .* again/.test(err.message),
  );

  assert.throws(
    () => beginSubmit(submitHome, { jobId: submitJobId, token: tokenForSubmit.token, planSha256: submitPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: '2026-12-01T10:04:00.000Z', timeZone: TZ }),
    (err) => err instanceof UserError && /run apply prepare .* again/.test(err.message),
  );
  assert.ok(readDocument(submitHome, 'pending').tokens.find((x) => x.tokenSha256 === sha256(tokenForSubmit.token)).usedAt);

  abortApply(home, jobId, { now: '2026-12-01T10:04:00.000Z' });
  const { home: legacyHome, jobId: legacyId } = setupReadyHome(t);
  const legacyPlan = prepareApply(legacyHome, legacyId, { now: NOW, timeZone: TZ });
  const planPath = join(legacyHome, legacyPlan.planFile);
  const stripped = JSON.parse(readFileSync(planPath, 'utf8'));
  delete stripped.workType;
  delete stripped.workTypeRevision;
  const rawStripped = `${JSON.stringify(stripped, null, 2)}\n`;
  writeFileSync(planPath, rawStripped, { mode: 0o600 });
  const strippedSha = sha256(Buffer.from(rawStripped));

  assert.throws(
    () => fillApply(legacyHome, legacyId, {
      now: NOW,
      timeZone: TZ,
      browserFactory: () => { throw new Error('browserFactory should not be called'); },
    }),
    (err) => err instanceof UserError && /run apply prepare .* again/.test(err.message),
  );
  withLock(legacyHome, () => acquireApplyLock(legacyHome, legacyId, NOW));
  assert.throws(
    () => issueToken(legacyHome, { jobId: legacyId, planSha256: strippedSha, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }),
    (err) => err instanceof UserError && /run apply prepare .* again/.test(err.message),
  );
});

test('readyApply lists every shortlisted job with its blockers and open questions and writes nothing', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const before = readFileSync(join(home, 'jobs.json'), 'utf8');
  const ready = readyApply(home, { now: NOW, timeZone: TZ });
  assert.equal(ready.shortlisted, 1);
  assert.equal(ready.jobs[0].jobId, jobId);
  assert.equal(ready.jobs[0].workType, 'remote');
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), before);
  assert.equal(ready.unsynced.count, 0);
  assert.equal(ready.unsynced.action, null);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'onsite';
  });
  const blocked = readyApply(home, { now: NOW, timeZone: TZ });
  assert.equal(blocked.ready, ready.ready - (ready.jobs[0].ready ? 1 : 0));
  assert.equal(blocked.jobs[0].ready, false);
  assert.deepEqual(blocked.blockedByGate.worktype, 1);
  assert.ok(blocked.jobs[0].blockers.some((b) => b.gate === 'worktype'));
});

test('readyApply reports applications that are not on CVBuilderKit yet and says how to fix it', (t) => {
  const { home, jobId } = setupReadyHome(t);
  recordApplication(home, { jobId, status: 'applied', appliedDate: '2026-12-01' }, { now: NOW, timeZone: TZ });
  const ready = readyApply(home, { now: NOW, timeZone: TZ });
  assert.equal(ready.unsynced.count, 1);
  assert.deepEqual(ready.unsynced.jobIds, [jobId]);
  assert.equal(ready.unsynced.accountEmail, ACCOUNT_EMAIL);
  assert.equal(ready.unsynced.readyCount, 1);
  assert.equal(ready.unsynced.heldCount, 0);
  assert.match(ready.unsynced.action, /start the CVBuilderKit sign-in yourself/);
  assert.match(ready.unsynced.action, /apply sync/);
  assert.match(ready.unsynced.action, /apply mark-synced/);
});

test('a browser application outside cv-apply blocks every other application until it is recorded or dropped', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const started = startBrowserApply(home, jobId, { route: 'chrome', account: LIVE_ACCOUNT, now: NOW });
  assert.equal(started.jobId, jobId);
  assert.equal(started.route, 'chrome');
  assert.equal(started.accountEmail, ACCOUNT_EMAIL);
  assert.throws(() => prepareApply(home, jobId, { now: NOW, timeZone: TZ }), /not recorded yet/);
  assert.throws(() => startBrowserApply(home, 'greenhouse:other', { account: LIVE_ACCOUNT, now: NOW }), UserError);
  assert.throws(() => withLock(home, () => acquireApplyLock(home, jobId, NOW)), /not recorded yet/);

  const aborted = abortBrowserApply(home, jobId);
  assert.equal(aborted.dropped, true);
  assert.equal(prepareApply(home, jobId, { now: NOW, timeZone: TZ }).jobId, jobId);

  startBrowserApply(home, jobId, { route: 'devtools', account: LIVE_ACCOUNT, now: NOW });
  const recorded = recordApplication(home, { jobId, status: 'applied', appliedDate: '2026-12-01', notes: 'sent in Chrome' }, { now: NOW, timeZone: TZ });
  assert.equal(recorded.outcome, 'recorded');
  assert.equal(recorded.application.accountEmail, ACCOUNT_EMAIL);
  assert.equal(readDocument(home, 'pending').browserApplies.length, 0);
  assert.equal(abortBrowserApply(home, jobId).dropped, false);
});

test('startBrowserApply refuses an unknown or already applied job and a bad route', (t) => {
  const { home, jobId } = setupReadyHome(t);
  assert.throws(() => startBrowserApply(home, 'linkedin:0', { account: LIVE_ACCOUNT, now: NOW }), /not found/);
  assert.throws(() => startBrowserApply(home, jobId, { route: 'vpn', account: LIVE_ACCOUNT, now: NOW }), /--route must be/);
  assert.throws(() => startBrowserApply(home, jobId, { route: 'chrome', now: NOW }), /account\.email/);
  recordApplication(home, { jobId, status: 'applied', appliedDate: '2026-12-01' }, { now: NOW, timeZone: TZ });
  assert.throws(() => startBrowserApply(home, jobId, { account: LIVE_ACCOUNT, now: NOW }), /already marked applied/);
});

test('prepareApply recomputes stale profile tags to 0% and persists the updated cvDecision', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].title = 'Software Engineer';
    writeJobDescription(home, doc.jobs[jobId], 'Requirements\n- Python\n- PostgreSQL\n- Kubernetes', { source: 'board-api', now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['Python', 'PostgreSQL'];
  });
  decideCvForJob(home, {}, { jobId, now: NOW });
  assert.equal(readDocument(home, 'jobs').jobs[jobId].cvDecision.action, 'use');
  assert.equal(readDocument(home, 'jobs').jobs[jobId].cvDecision.overlapPercent, 66.67);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['rust'];
  });
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, false);
  assert.deepEqual(plan.gates.filter((g) => !g.ok).map((g) => g.gate), ['cv']);
  const saved = readDocument(home, 'jobs').jobs[jobId].cvDecision;
  assert.equal(saved.action, 'needs-variant-confirm');
  assert.equal(saved.overlapPercent, 0);
});

test('beginSubmit refuses when profile tags or CV revision change after prepareApply', (t) => {
  {
    const { home, jobId } = setupReadyHome(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.ok(plan.cvDecision.fingerprint);
    assert.deepEqual(plan.cvDecision.matchedSkills, ['Python', 'PostgreSQL']);
    assert.ok(plan.cvDecision.fitSummary);
    assert.equal(plan.cvDecision.fitSummary.metCount, 3);
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].tags = ['Rust'];
    });
    assert.throws(
      () => beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 }),
      (err) => err instanceof UserError && /needs-variant-confirm|CV match changed/.test(err.message),
    );
  }
  {
    const { home, jobId } = setupReadyHome(t);
    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
    const updatedPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n(Updated CV)\n%%EOF\n', 'latin1');
    writeFileSync(join(home, 'pdfs/backend.pdf'), updatedPdf, { mode: 0o600 });
    assert.throws(
      () => beginSubmit(home, { jobId, token, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 }),
      (err) => err instanceof UserError && /CV PDF changed|CV match changed/.test(err.message),
    );
  }
});

test('unattended prepareApply blocks generic-only, missing must-have, unverified requirement, keyword-only, and unverified external candidate while keeping 75% bar', (t) => {
  // Generic-only 100% match
  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].tags = ['mobile', 'flutter', 'dart'];
    });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].title = 'Mobile Application Developer';
      writeJobDescription(home, doc.jobs[jobId], 'Requirements\n- Strong communication and collaboration skills', { source: 'board-api', now: NOW });
    });
    decideCvForJob(home, {}, { jobId, now: NOW });
    const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(assisted.ready, true);
    assert.equal(assisted.cvDecision.genericOnly, true);
    assert.equal(assisted.cvDecision.needsReview, true);

    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, false);
    assert.equal(gateOf(auto, 'unattended').ok, false);
    assert.match(gateOf(auto, 'unattended').reason, /paused for review.*generic role tags/i);
  }

  // 80% match missing a must-have skill holds in both assisted and unattended prepareApply
  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].tags = ['backend', 'python', 'postgresql', 'aws'];
    });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].title = 'Backend Engineer (Go)';
      writeJobDescription(home, doc.jobs[jobId], 'Requirements\n- Python\n- PostgreSQL\n- AWS\n- Active US security clearance required', { source: 'board-api', now: NOW });
    });
    const decided = decideCvForJob(home, {}, { jobId, now: NOW });
    assert.equal(decided.action, 'hold');
    assert.equal(decided.holdKind, 'missing-must-have');
    assert.deepEqual(decided.missingMustHaves, ['go']);

    const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(assisted.ready, false);
    assert.equal(gateOf(assisted, 'cv').ok, false);
    assert.match(gateOf(assisted, 'cv').reason, /Missing must-have skills: go/i);
    assert.deepEqual(assisted.cvDecision.missingMustHaves, ['go']);
    assert.equal(assisted.cvDecision.unverifiedRequirements.length, 1);

    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, false);
    assert.equal(gateOf(auto, 'cv').ok, false);
    assert.match(gateOf(auto, 'cv').reason, /Missing must-have skills: go/i);
  }

  // Neighbour with must-have Go present and no unverified requirement passes both assisted and unattended prepareApply
  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].tags = ['backend', 'go', 'python', 'postgresql', 'aws'];
    });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].title = 'Backend Engineer (Go)';
      writeJobDescription(home, doc.jobs[jobId], 'Requirements\n- Python\n- PostgreSQL\n- AWS', { source: 'board-api', now: NOW });
    });
    const decided = decideCvForJob(home, {}, { jobId, now: NOW });
    assert.equal(decided.action, 'use');
    const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(assisted.ready, true);
    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, true);
  }

  // Keyword-only skills
  {
    const { home, jobId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    updateDocument(home, 'profiles', (doc) => {
      delete doc.profiles[0].tags;
      doc.profiles[0].search.keywords = ['Backend', 'Python', 'PostgreSQL', 'AWS'];
    });
    updateDocument(home, 'jobs', (doc) => {
      writeJobDescription(home, doc.jobs[jobId], 'Requirements\n- Python\n- PostgreSQL\n- AWS', { source: 'board-api', now: NOW });
    });
    decideCvForJob(home, {}, { jobId, now: NOW });
    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, false);
    assert.match(gateOf(auto, 'unattended').reason, /search keywords/i);
  }

  // Unverified external candidate
  {
    const { home, jobId, profileId, cvId } = setupReadyHome(t);
    updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
    decideCvForJob(home, {
      jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
      candidates: [{ cvId, profileId, tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'], cvUpdatedAt: '2026-12-09T00:00:00Z' }],
    }, { jobId, now: NOW });
    const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(assisted.ready, true);
    const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(auto.ready, false);
    assert.match(gateOf(auto, 'unattended').reason, /external candidate/i);
  }
});

test('prepareApply pdf gate rejects unexpected ownPdf path, missing file, and oversized PDF via readOwnPdf', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].pdf = { autoGenerate: false, ownPdf: 'pdfs/other.pdf' };
  });
  let plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.match(gateOf(plan, 'pdf').reason, /no CV PDF of its own/);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  rmSync(join(home, 'pdfs/backend.pdf'));
  plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.match(gateOf(plan, 'pdf').reason, /is missing/);

  writeFileSync(join(home, 'pdfs/backend.pdf'), Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(10 * 1024 * 1024 + 5, 'a')]));
  plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.match(gateOf(plan, 'pdf').reason, /larger than 10 MB/);
});

test('beginSubmit enforces account binding and completeSubmit preserves pending provenance across switch and legacy missing owner', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.accountEmail, ACCOUNT_EMAIL);

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const tok1 = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;
  assert.throws(
    () => beginSubmit(home, { jobId, token: tok1, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: { account: { email: 'other@example.com' } }, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /jane@example\.com/.test(err.message),
  );
  assert.equal(readDocument(home, 'pending').pending.length, 0);
  assert.equal(readDocument(home, 'pending').tokens.find((x) => x.tokenSha256 === sha256(tok1)).usedAt, null);

  const pendingRec = beginSubmit(home, { jobId, token: tok1, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  assert.equal(pendingRec.accountEmail, ACCOUNT_EMAIL);
  abortApply(home, jobId, { now: NOW });

  switchApplicationsAccount(
    home,
    { account: { email: 'bob@example.com' }, from: ACCOUNT_EMAIL, to: 'bob@example.com' },
    { confirmed: true, now: '2026-12-01T11:00:00.000Z' },
  );
  const delayed = completeSubmit(home, { jobId, confirmedBy: 'user', now: '2026-12-01T11:05:00.000Z', timeZone: TZ });
  assert.equal(delayed.outcome, 'recorded');
  assert.equal(delayed.application.accountEmail, ACCOUNT_EMAIL);

  const legacy = setupReadyHome(t);
  const legacyPlan = prepareApply(legacy.home, legacy.jobId, { now: NOW, timeZone: TZ });
  withLock(legacy.home, () => acquireApplyLock(legacy.home, legacy.jobId, NOW));
  const legacyTok = issueToken(legacy.home, { jobId: legacy.jobId, planSha256: legacyPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;
  beginSubmit(legacy.home, { jobId: legacy.jobId, token: legacyTok, planSha256: legacyPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ, random: () => 0 });
  updateDocument(legacy.home, 'pending', (doc) => {
    delete doc.pending[0].accountEmail;
  });
  const legacyDone = completeSubmit(legacy.home, { jobId: legacy.jobId, confirmedBy: 'user', now: NOW, timeZone: TZ });
  assert.equal(legacyDone.outcome, 'recorded');
  assert.equal(legacyDone.application.accountEmail, null);
});

test('prepareApply includes fitSummary and blocks unattended when mandatory skill-duration or experience is unclear', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].yearsOfExperience = 6;
  });
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(
      home,
      doc.jobs[jobId],
      'Requirements\n- 5+ years of Python\n- PostgreSQL\n- AWS',
      { source: 'board-api', now: NOW },
    );
  });
  decideCvForJob(home, {}, { jobId, now: NOW });

  const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, true);
  assert.ok(assisted.cvDecision.fitSummary);
  assert.equal(assisted.cvDecision.fitSummary.unclearCount, 1);

  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(auto.ready, false);
  assert.equal(gateOf(auto, 'unattended').ok, false);
  assert.match(gateOf(auto, 'unattended').reason, /skill-specific duration/i);
});

test('send-approval.json enforces 0600/0700 non-symlink permissions and unlinks on consume, expiry, mismatch, invalidate, and abort', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ, runId: 'run-alpha' });
  const lock = withLock(home, () => acquireApplyLock(home, jobId, NOW, { runId: 'run-alpha' }));
  const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });

  const subDir = submissionDir(home, jobId);
  const approvalPath = join(subDir, SEND_APPROVAL_FILE);
  assert.equal(existsSync(approvalPath), true);
  assert.equal(statSync(subDir).mode & 0o777, 0o700);
  assert.equal(statSync(approvalPath).mode & 0o777, 0o600);

  const approval = readSendApproval(home, jobId, { runId: 'run-alpha' });
  assert.equal(approval.token, token);
  assert.equal(approval.screenSha256, SCREEN_SHA);

  // Wrong runId does not read or unlink
  assert.throws(() => readSendApproval(home, jobId, { runId: 'run-other' }), UserError);
  assert.equal(invalidateSendApproval(home, jobId, { runId: 'run-other', now: NOW }).invalidated, false);
  assert.equal(invalidateSendApproval(home, jobId, { runId: 'run-alpha', lockId: 'wrong-lock', now: NOW }).invalidated, false);
  assert.equal(existsSync(approvalPath), true);

  // Permissive file mode refused
  chmodSync(approvalPath, 0o644);
  assert.throws(() => readSendApproval(home, jobId, { runId: 'run-alpha' }), /permissive/);
  chmodSync(approvalPath, 0o600);

  // Permissive dir mode refused
  chmodSync(subDir, 0o755);
  assert.throws(() => readSendApproval(home, jobId, { runId: 'run-alpha' }), /permissive/);
  chmodSync(subDir, 0o700);

  // Symlinked file refused
  const decoy = join(home, 'decoy.json');
  writeFileSync(decoy, readFileSync(approvalPath), { mode: 0o600 });
  rmSync(approvalPath);
  symlinkSync(decoy, approvalPath);
  assert.equal(lstatSync(approvalPath).isSymbolicLink(), true);
  assert.throws(() => readSendApproval(home, jobId, { runId: 'run-alpha' }), /regular file/);
  rmSync(approvalPath);

  // Re-issue and consume via omitted token in beginSubmit
  const issued2 = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });
  assert.equal(existsSync(approvalPath), true);
  beginSubmit(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, runId: 'run-alpha', now: NOW, timeZone: TZ, random: () => 0 });
  assert.equal(existsSync(approvalPath), false);
  abortApply(home, jobId, { now: NOW, runId: 'run-alpha' });
  removePending(home, jobId, { now: NOW });

  // Expiry in beginSubmit unlinks send-approval.json
  withLock(home, () => acquireApplyLock(home, jobId, NOW, { runId: 'run-alpha' }));
  issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });
  assert.equal(existsSync(approvalPath), true);
  const expiredNow = new Date(Date.parse(NOW) + 16 * 60 * 1000).toISOString();
  assert.throws(
    () => beginSubmit(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, runId: 'run-alpha', now: expiredNow, timeZone: TZ }),
    (err) => err instanceof UserError && /expired/.test(err.message),
  );
  assert.equal(existsSync(approvalPath), false);
  abortApply(home, jobId, { now: NOW, runId: 'run-alpha' });

  // Mismatch in beginSubmit unlinks send-approval.json
  withLock(home, () => acquireApplyLock(home, jobId, NOW, { runId: 'run-alpha' }));
  issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });
  assert.throws(
    () => beginSubmit(home, { jobId, planSha256: plan.planSha256, screenSha256: OTHER_SCREEN_SHA, account: LIVE_ACCOUNT, runId: 'run-alpha', now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /match/.test(err.message),
  );
  assert.equal(existsSync(approvalPath), false);
  abortApply(home, jobId, { now: NOW, runId: 'run-alpha' });

  // invalidateSendApproval with matching runId/lockId voids and unlinks
  const lock2 = withLock(home, () => acquireApplyLock(home, jobId, NOW, { runId: 'run-alpha' }));
  const issued3 = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });
  assert.equal(invalidateSendApproval(home, jobId, { token: issued3.token, runId: 'run-alpha', lockId: lock2.lockId, now: NOW }).invalidated, true);
  assert.equal(existsSync(approvalPath), false);
  const voidedEntry = readOptionalDocument(home, 'pending').tokens.find((item) => item.tokenSha256 === sha256(issued3.token));
  assert.ok(voidedEntry?.voidedAt);

  // abortApply unlinks send-approval.json and review.json
  issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, runId: 'run-alpha', now: NOW });
  assert.equal(existsSync(approvalPath), true);
  abortApply(home, jobId, { now: NOW, runId: 'run-alpha' });
  assert.equal(existsSync(approvalPath), false);
  assert.equal(lock.runId, 'run-alpha');
});

test('parseAutoReview supports allowZeroScreenshots and requireReviewSha256 without changing defaults', () => {
  const reviewSha = 'c'.repeat(64);
  assert.throws(
    () => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 0, notes: 'ok' }),
    UserError,
  );
  assert.throws(
    () => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, reviewSha256: reviewSha, screenshots: 1, notes: 'ok' }),
    UserError,
  );

  const parsed = parseAutoReview(
    { verdict: 'passed', screenSha256: SCREEN_SHA, reviewSha256: reviewSha, screenshots: 0, notes: 'readback ok' },
    { allowZeroScreenshots: true, requireReviewSha256: true },
  );
  assert.deepEqual(parsed, {
    verdict: 'passed',
    screenSha256: SCREEN_SHA,
    reviewSha256: reviewSha,
    screenshots: 0,
    notes: 'readback ok',
  });

  assert.throws(
    () => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, reviewSha256: reviewSha, screenshots: 1, notes: 'bad' }, { allowZeroScreenshots: true, requireReviewSha256: true }),
    UserError,
  );
  assert.throws(
    () => parseAutoReview({ verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 0, notes: 'missing hash' }, { allowZeroScreenshots: true, requireReviewSha256: true }),
    UserError,
  );
});

test('unattended ITviec gates, prepareApply, issueToken, and beginSubmit enforce itviecUnattended, zero shots, and reviewSha256', (t) => {
  const home = makeHome(t);
  initHome(home, NOW);
  const jobId = 'itviec:9901';
  const jobUrl = 'https://itviec.com/it-jobs/senior-node-9901';
  const reviewSha = 'd'.repeat(64);
  const wrongReviewSha = 'e'.repeat(64);

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: 'node-profile',
        name: 'Node Backend',
        description: 'Senior Node.js backend services',
        cvId: 'cv-1',
        cvTitle: 'Node CV',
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
    writeFileSync(join(home, 'pdfs/node-profile.pdf'), PDF_BYTES, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/node-profile.pdf' };
  });

  updateDocument(home, 'config', (cfg) => {
    enableSource(cfg, 'itviec', NOW);
    cfg.autoSubmit.dailyCap = 3;
    cfg.autoSubmit.riskAcceptedAt = NOW;
    setApplicant(
      cfg,
      {
        firstName: 'Jane',
        lastName: 'Doe',
        email: ACCOUNT_EMAIL,
        phone: '+84 900000000',
        location: 'Ho Chi Minh',
        cvId: 'cv-1',
      },
      { confirmed: true, now: NOW },
    );
    return cfg;
  });

  bindApplicationsAccount(home, LIVE_ACCOUNT, NOW);

  const job = {
    id: jobId,
    source: 'itviec',
    sourceId: '9901',
    title: 'Senior NodeJS Engineer',
    company: 'Acme Tech',
    location: 'Ho Chi Minh',
    workType: 'hybrid',
    url: jobUrl,
    status: 'potential',
    selectedProfileId: 'node-profile',
    tags: ['Node.js', 'PostgreSQL', 'Backend'],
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
    fields: [
      { fieldKey: 'cover', label: 'Cover Letter', kind: 'textarea', required: false },
    ],
    onScreenOnly: [],
  });

  const lock = withLock(home, () => acquireApplyLock(home, jobId, NOW, { runId: 'run-auto-1' }));
  const autoCtx = createItviecAttendedContext({
    jobId,
    runId: lock.runId,
    lockId: lock.lockId,
    routeId: jobId,
    sourceId: '9901',
    url: jobUrl,
    mode: 'auto',
  });
  assert.equal(isItviecUnattendedContext(autoCtx), true);

  // Refuses when apply.itviecUnattended is off even if apply.unattended is on
  updateDocument(home, 'config', (cfg) => {
    enableUnattended(cfg, true, NOW);
    return cfg;
  });
  const offPlan = prepareApply(home, jobId, { unattended: true, runId: lock.runId, now: NOW, timeZone: TZ, itviecContext: autoCtx });
  assert.equal(offPlan.ready, false);
  assert.ok(offPlan.gates.some((g) => g.gate === 'source' && !g.ok));
  assert.ok(offPlan.gates.some((g) => g.gate === 'unattended' && !g.ok));

  // Turn on itviecUnattended (without watched applyRiskAcceptedAt or apply.unattended)
  updateDocument(home, 'config', (cfg) => {
    disableUnattended(cfg);
    enableItviecUnattended(cfg, true, NOW);
    return cfg;
  });

  // Forbids watched / invalid flags on auto ITviec context
  assert.throws(
    () => prepareApply(home, jobId, { unattended: false, runId: lock.runId, now: NOW, timeZone: TZ, itviecContext: autoCtx }),
    UserError,
  );
  assert.throws(
    () => prepareApply(home, jobId, { unattended: true, allowSameCompany: true, runId: lock.runId, now: NOW, timeZone: TZ, itviecContext: autoCtx }),
    UserError,
  );

  // Ready when all gates pass
  const plan = prepareApply(home, jobId, { unattended: true, runId: lock.runId, now: NOW, timeZone: TZ, itviecContext: autoCtx });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  assert.equal(plan.mode, 'auto');
  assert.equal(plan.source, 'itviec');

  // issueToken enforces screenshots === 0 and mode === 'auto'
  assert.throws(
    () => issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 1, runId: lock.runId, now: NOW, itviecContext: autoCtx }),
    UserError,
  );
  const { token } = issueToken(home, {
    jobId,
    planSha256: plan.planSha256,
    screenSha256: SCREEN_SHA,
    screenshots: 0,
    runId: lock.runId,
    now: NOW,
    itviecContext: autoCtx,
  });

  // beginSubmit rejects mismatched expectedReviewSha256
  assert.throws(
    () => beginSubmit(home, {
      jobId,
      token,
      planSha256: plan.planSha256,
      screenSha256: SCREEN_SHA,
      account: LIVE_ACCOUNT,
      autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, reviewSha256: reviewSha, screenshots: 0, notes: 'ok' },
      expectedReviewSha256: wrongReviewSha,
      runId: lock.runId,
      now: NOW,
      timeZone: TZ,
      itviecContext: autoCtx,
    }),
    UserError,
  );

  // Re-issue and succeed with matching expectedReviewSha256
  const issued2 = issueToken(home, {
    jobId,
    planSha256: plan.planSha256,
    screenSha256: SCREEN_SHA,
    screenshots: 0,
    runId: lock.runId,
    now: NOW,
    itviecContext: autoCtx,
  });
  const submitRes = beginSubmit(home, {
    jobId,
    token: issued2.token,
    planSha256: plan.planSha256,
    screenSha256: SCREEN_SHA,
    account: LIVE_ACCOUNT,
    autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, reviewSha256: reviewSha, screenshots: 0, notes: 'ok' },
    expectedReviewSha256: reviewSha,
    runId: lock.runId,
    now: NOW,
    timeZone: TZ,
    random: () => 0,
    itviecContext: autoCtx,
  });
  assert.equal(submitRes.jobId, jobId);
  assert.equal(typeof heldEntry, 'function');
  assert.equal(typeof unattendedMatchIssue, 'function');
});
