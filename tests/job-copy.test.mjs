import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, buildMcpPayload, recordApplication, switchApplicationsAccount } from '../scripts/lib/applications.mjs';
import { beginSubmit, completeSubmit, issueToken, prepareApply } from '../scripts/lib/apply.mjs';
import { shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { ingestInboxList, verifyInboxApproval } from '../scripts/lib/inbox.mjs';
import {
  JOB_COPY_TAG,
  disableJobCopy,
  enableJobCopy,
  jobCopyStatus,
} from '../scripts/lib/job-copy.mjs';
import {
  checkJobCopy,
  listJobCopies,
  planJobCopy,
  recordJobCopy,
  recordJobCopySetting,
  redoJobCopy,
  setJobCopySource,
  skipJobCopy,
  syncJobCopySetting,
} from '../scripts/lib/job-copy-flow.mjs';
import { addLocalCv } from '../scripts/lib/local-cv.mjs';
import { generatePdf } from '../scripts/lib/pdf.mjs';
import { answerQuestion, saveForm } from '../scripts/lib/questions.mjs';
import {
  enableApply,
  enableAutopilot,
  enableUnattended,
  setApplicant,
  upsertProfile,
  useAutoPdf,
  useOwnPdf,
} from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, updateDocument, withLock } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const NOW = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const SCREEN_SHA = 'a'.repeat(64);
const ACCOUNT_EMAIL = 'jane@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Jane Doe Backend Engineer Python PostgreSQL Docker AWS CI/CD Redis 6 years']);

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-job-copy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, TZ: 'UTC' },
    input,
    encoding: 'utf8',
  });
}

function writeAutoPdf(home, cvId, updatedAt = NOW, buf = CLEAN_PDF) {
  mkdirSync(join(home, 'pdfs/auto'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, `pdfs/auto/${cvId}.pdf`), buf, { mode: 0o600 });
  writeFileSync(
    join(home, `pdfs/auto/${cvId}.json`),
    `${JSON.stringify({ cvId, cvUpdatedAt: updatedAt, generatedAt: NOW, sha256: sha256(buf), bytes: buf.length, pages: 1 }, null, 2)}\n`,
    { mode: 0o600 },
  );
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
      overlapPercent: 80,
      jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS', 'Kubernetes', 'Redis'],
      jobTagSource: 'input',
      matchedTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
      matchedSkills: ['Python', 'PostgreSQL', 'AWS'],
      matchedRoles: ['Backend'],
      missingTags: ['Kubernetes', 'Redis'],
      missingSkills: ['Kubernetes', 'Redis'],
      missingMustHaves: ['Kubernetes'],
      ...overrides,
    },
    NOW,
  );
}

function makeSourceCv({ summaryText = 'Backend engineer with six years building Python services.', id = 'cv-backend-1' } = {}) {
  return {
    id,
    title: 'Backend CV',
    parseStatus: 'ready',
    templateId: 'tpl-classic',
    updatedAt: NOW,
    data: {
      header: {
        name: 'Jane Doe',
        headline: 'Backend Engineer',
        contacts: [{ id: 'c1', icon: 'mail', label: 'jane@example.com' }],
      },
      sections: [
        {
          id: 's-sum',
          type: 'summary',
          title: 'Summary',
          items: [{ id: 'sum-1', kind: 'text', text: summaryText }],
        },
        {
          id: 's-exp',
          type: 'experience',
          title: 'Experience',
          items: [
            {
              id: 'exp-1',
              kind: 'entry',
              title: 'Senior Backend Engineer',
              subtitle: 'Acme',
              bullets: ['Built Python APIs with Redis caching and reduced latency.'],
            },
          ],
        },
        {
          id: 's-skills',
          type: 'skills',
          title: 'Skills',
          items: [
            { id: 'sk-1', label: 'Python' },
            { id: 'sk-2', label: 'PostgreSQL' },
          ],
        },
        {
          id: 's-matrix',
          type: 'skillMatrix',
          title: 'Platforms',
          items: [{ id: 'mx-1', label: 'Cloud & CI', value: 'Docker, AWS • CI/CD' }],
        },
        {
          id: 's-groups',
          type: 'skillGroups',
          title: 'Tools',
          items: [
            {
              id: 'gr-1',
              label: 'Data & APIs',
              entries: [{ id: 'e-1', name: 'REST API / SQL', description: 'Linux' }],
            },
          ],
        },
        {
          id: 's-rated',
          type: 'ratedItems',
          title: 'Languages',
          items: [{ id: 'rt-1', label: 'English' }],
        },
      ],
    },
  };
}

function makeListCvs(extra = [], sourceUpdatedAt = NOW) {
  return {
    account: { email: ACCOUNT_EMAIL },
    cvs: [
      {
        id: 'cv-backend-1',
        title: 'Backend CV',
        updatedAt: sourceUpdatedAt,
        parseStatus: 'ready',
        templateId: 'tpl-classic',
        tags: ['backend', 'python', 'postgresql', 'aws'],
      },
      ...extra,
    ],
  };
}

function seedFormAndAnswers(home, jobId) {
  const form = parseGreenhouseForm(readyGreenhouseFixture());
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: `https://job-boards.greenhouse.io/examplecorp/jobs/${jobId.split(':')[1]}`,
    readFrom: `https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/${jobId.split(':')[1]}?questions=true`,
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
}

function setupReadyHome(t, { withPdf = true, withDescription = true, withForm = true } = {}) {
  const home = makeHome(t);
  const jobId = 'greenhouse:4012345';
  const profileId = 'backend';
  const cvId = 'cv-backend-1';

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend Python roles',
        cvId,
        cvTitle: 'Backend CV',
        yearsOfExperience: 6,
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
    useAutoPdf(doc, profileId);
  });
  if (withPdf) writeAutoPdf(home, cvId);

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Jane',
        lastName: 'Doe',
        email: ACCOUNT_EMAIL,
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
    config.connector = { verifiedAt: NOW, cvCount: 1 };
    config.browser = { profileDir: 'browser-profile', signedInAt: NOW, agentBrowserVersion: '0.38.1' };
  });

  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: jobId,
      source: 'greenhouse',
      sourceId: '4012345',
      board: 'examplecorp',
      url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
      title: 'Backend Engineer (Python)',
      company: 'Example Corp',
      location: 'Remote, Canada',
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    if (withDescription) {
      writeJobDescription(
        home,
        entry,
        'Looking for Backend Engineer with Python, PostgreSQL, AWS, Docker, Redis, CI/CD, and Kubernetes.',
        { source: 'board-api', now: NOW },
      );
    }
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs[jobId] = entry;
  });

  if (withForm) seedFormAndAnswers(home, jobId);
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });

  return { home, jobId, profileId, cvId };
}

function makeDraftFromPlan(plan, overrides = {}) {
  return {
    sourceCvId: plan.source.cvId,
    templateId: plan.source.templateId,
    targetCategory: plan.targetCategory,
    title: plan.title,
    tags: plan.tags,
    headline: 'Backend Engineer',
    summary: 'Backend engineer with 6 years building Python and Redis services.',
    skillSections: [
      {
        type: 'skills',
        title: 'Core Skills',
        items: [{ label: 'Python' }, { label: 'Redis' }, { label: 'PostgreSQL' }],
      },
      {
        type: 'skillMatrix',
        title: 'Cloud & CI',
        items: [{ label: 'Platforms', value: 'Docker • CI/CD | AWS' }],
      },
      {
        type: 'skillGroups',
        title: 'Backend Tools',
        items: [{ label: 'APIs', entries: [{ name: 'REST API / SQL', description: 'Linux' }] }],
      },
    ],
    ...overrides,
  };
}

function createAndRecordCopy(home, jobId, copyCvId, { verdict = 'passed', note = 'Looks accurate.', listCvs = makeListCvs(), draftOverrides = {} } = {}) {
  const plan = planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ });
  assert.equal(plan.action, 'create');
  const source = makeSourceCv({ id: plan.source.cvId });
  const draft = makeDraftFromPlan(plan, draftOverrides);
  const check = checkJobCopy(home, jobId, { source, draft, review: { verdict, note } }, { now: NOW });
  assert.equal(check.ok, true);
  const recorded = recordJobCopy(home, jobId, {
    cvId: copyCvId,
    title: plan.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: plan.source.cvId },
    data: { sections: draft.skillSections },
  }, { now: NOW });
  assert.equal(recorded.recorded, true);
  writeAutoPdf(home, copyCvId);
  return { plan, draft, check, recorded };
}

test('1. switch off leaves prepareApply output unchanged even with job.jobCopy present and status shows on false', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const statusRes = runCli(home, ['status']);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.equal(JSON.parse(statusRes.stdout).jobCopy.on, false);

  const baseline = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].jobCopy = {
      planned: { profileId: 'backend', sourceCvId: 'cv-backend-1', title: 'Old' },
      current: {
        cvId: 'cv-copy-old',
        title: 'Old Copy',
        profileId: 'backend',
        sourceCvId: 'cv-backend-1',
        sourceTitle: 'Backend CV',
        sourceUpdatedAt: NOW,
        descriptionSha256: doc.jobs[jobId].descriptionSha256,
        review: { verdict: 'passed', note: 'ok', protectedFieldsMatch: true, reviewedAt: NOW },
        changes: {},
        missing: [],
        createdAt: NOW,
        staleReason: null,
      },
    };
  });
  const withJobCopy = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.deepEqual(withJobCopy, baseline);
});

test('2. switch on without copy fails only pdf gate naming cv job-copy plan and keeps shortlistAutopilot identical', (t) => {
  const offSetup = setupReadyHome(t, { withForm: false });
  const onSetup = setupReadyHome(t, { withForm: false });

  for (const { home, jobId } of [offSetup, onSetup]) {
    updateDocument(home, 'config', (config) => {
      enableUnattended(config, true, NOW);
      enableAutopilot(config, true, NOW);
    });
    updateDocument(home, 'jobs', (doc) => {
      const base = doc.jobs[jobId];
      doc.jobs['greenhouse:4012399'] = {
        ...base,
        id: 'greenhouse:4012399',
        sourceId: '4012399',
        url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012399',
        company: 'Second Corp',
        status: 'new',
        selectedProfileId: null,
      };
      delete doc.jobs[jobId];
    });
  }
  updateDocument(onSetup.home, 'config', (config) => enableJobCopy(config, NOW));

  const offShortlist = shortlistAutopilot(offSetup.home, { now: NOW, timeZone: TZ });
  const onShortlist = shortlistAutopilot(onSetup.home, { now: NOW, timeZone: TZ });
  assert.deepEqual(onShortlist.selected, offShortlist.selected);
  assert.deepEqual(onShortlist.skipped, offShortlist.skipped);

  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, false);
  const failing = plan.gates.filter((g) => !g.ok);
  assert.deepEqual(failing.map((g) => g.gate), ['pdf']);
  assert.match(failing[0].reason, /cv job-copy plan/);
});

test('3. plan covers every action, refuses wrong account, and works unattended while pacing blocks send', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const listCvs = makeListCvs();

  assert.equal(planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ }).action, 'off');

  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  assert.throws(
    () => planJobCopy(home, jobId, { account: { email: 'other@example.com' }, cvs: listCvs.cvs }, { now: NOW, timeZone: TZ }),
    /bound to jane@example\.com/,
  );

  // approved
  ingestInboxList(home, {
    account: { email: ACCOUNT_EMAIL },
    pages: [{
      account: { email: ACCOUNT_EMAIL },
      hasMore: false,
      jobs: [{
        id: 'app-1',
        externalJobKey: jobId,
        inboxState: 'approved',
        inboxRevision: 'rev-1',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        jobUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
        selectedAnswerIds: [],
        materialHash: 'h1',
      }],
    }],
  }, { now: NOW });
  assert.equal(planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ }).action, 'approved');
  ingestInboxList(home, {
    account: { email: ACCOUNT_EMAIL },
    pages: [{
      account: { email: ACCOUNT_EMAIL },
      hasMore: false,
      jobs: [{
        id: 'app-1',
        externalJobKey: jobId,
        inboxState: 'rejected',
        inboxRevision: 'rev-2',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        jobUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
        selectedAnswerIds: [],
        materialHash: 'h1',
      }],
    }],
  }, { now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].status = 'potential';
    doc.jobs[jobId].selectedProfileId = 'backend';
  });

  // skipped
  skipJobCopy(home, jobId, { now: NOW });
  assert.equal(planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ }).action, 'skipped');
  redoJobCopy(home, jobId);

  // not-eligible for failed firm limit
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'onsite';
  });
  const notEligible = planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ });
  assert.equal(notEligible.action, 'not-eligible');
  assert.equal(notEligible.blockers[0].gate, 'worktype');
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'remote';
  });

  // no-description
  const noDescJobId = 'greenhouse:4012346';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[noDescJobId] = {
      ...doc.jobs[jobId],
      id: noDescJobId,
      sourceId: '4012346',
      url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012346',
      descriptionFile: null,
      descriptionSha256: null,
      jobCopy: undefined,
    };
    doc.jobs[noDescJobId].cvDecision = makeFreshDecision(home, doc.jobs[noDescJobId]);
  });
  assert.equal(planJobCopy(home, noDescJobId, listCvs, { now: NOW, timeZone: TZ }).action, 'no-description');

  // non-PDF-only profile whose CV is missing or not ready in list_cvs returns not-eligible with cv blocker
  const missingCv = planJobCopy(home, jobId, { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-other', title: 'Other Ready', updatedAt: NOW, parseStatus: 'ready' }] }, { now: NOW, timeZone: TZ });
  assert.equal(missingCv.action, 'not-eligible');
  assert.equal(missingCv.blockers.length, 1);
  assert.equal(missingCv.blockers[0].gate, 'cv');
  assert.match(missingCv.blockers[0].reason, /not in the signed-in CVBuilderKit account/);

  const parsingCv = planJobCopy(home, jobId, { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-backend-1', title: 'Backend CV', updatedAt: NOW, parseStatus: 'parsing' }] }, { now: NOW, timeZone: TZ });
  assert.equal(parsingCv.action, 'not-eligible');
  assert.equal(parsingCv.blockers.length, 1);
  assert.equal(parsingCv.blockers[0].gate, 'cv');
  assert.match(parsingCv.blockers[0].reason, /still being read/);

  // PDF-only profile whose source is missing or not set returns choose-source
  const pdfOnlyHome = setupReadyHome(t, { withPdf: false });
  writeFileSync(join(pdfOnlyHome.home, 'pdfs/backend.pdf'), CLEAN_PDF, { mode: 0o600 });
  updateDocument(pdfOnlyHome.home, 'profiles', (doc) => useOwnPdf(pdfOnlyHome.home, doc, 'backend', join(pdfOnlyHome.home, 'pdfs/backend.pdf')));
  updateDocument(pdfOnlyHome.home, 'config', (config) => enableJobCopy(config, NOW));
  const choose = planJobCopy(pdfOnlyHome.home, pdfOnlyHome.jobId, { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-other', title: 'Other Ready', updatedAt: NOW, parseStatus: 'ready' }] }, { now: NOW, timeZone: TZ });
  assert.equal(choose.action, 'choose-source');
  assert.equal(choose.options.length, 1);

  // unattended plan works while pacing would block a send
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], {
      missingMustHaves: [],
      missingSkills: ['Kubernetes'],
      missingTags: ['Kubernetes'],
      needsReview: false,
    });
  });
  updateDocument(home, 'config', (config) => enableUnattended(config, true, NOW));
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { pacing: { lastSubmitAt: NOW, nextAt: { any: LATER, greenhouse: LATER } } };
  });
  const created = planJobCopy(home, jobId, listCvs, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(created.action, 'create');
  assert.equal(created.tags[0], JOB_COPY_TAG);

  // waiting when fresh flagged draft exists in unattended mode
  const flaggedCheck = checkJobCopy(home, jobId, {
    source: makeSourceCv(),
    draft: makeDraftFromPlan(created),
    review: { verdict: 'flagged', note: 'Needs human eye.' },
  }, { now: NOW });
  assert.equal(flaggedCheck.ok, true);
  assert.equal(planJobCopy(home, jobId, listCvs, { unattended: true, now: NOW, timeZone: TZ }).action, 'waiting');

  // reuse when recorded, waiting in unattended when flagged
  recordJobCopy(home, jobId, {
    cvId: 'cv-copy-1',
    title: created.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: 'cv-backend-1' },
  }, { now: NOW });
  const listWithCopy = makeListCvs([{ id: 'cv-copy-1', title: created.title, updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] }]);
  assert.equal(planJobCopy(home, jobId, listWithCopy, { now: NOW, timeZone: TZ }).action, 'reuse');
  assert.equal(planJobCopy(home, jobId, listWithCopy, { unattended: true, now: NOW, timeZone: TZ }).action, 'waiting');
});

test('4. check enforces honesty rules and accepts supported reorder, aliases, CI/CD, experience skills and yearsOfExperience', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  const plan = planJobCopy(home, jobId, makeListCvs(), { now: NOW, timeZone: TZ });
  assert.equal(plan.action, 'create');
  const source = makeSourceCv();

  // refuses added skill, summary tech, group label tech, new number, ratedItems, replaceRatedSectionIds
  const bad = checkJobCopy(home, jobId, {
    source,
    draft: makeDraftFromPlan(plan, {
      headline: 'Backend Engineer 99',
      summary: 'Built GraphQL services for 12 years.',
      replaceRatedSectionIds: ['s-rated'],
      skillSections: [
        { type: 'skills', title: 'Skills', items: [{ label: 'Kubernetes' }] },
        { type: 'skillGroups', title: 'Systems', items: [{ label: 'Rust Systems', entries: [{ name: 'Python', description: '' }] }] },
        { type: 'ratedItems', title: 'Languages', items: [{ label: 'English' }] },
      ],
    }),
    review: { verdict: 'passed', note: 'bad' },
  }, { now: NOW });
  assert.equal(bad.ok, false);
  assert.equal(bad.action, 'fix-draft');
  const badFields = bad.problems.map((p) => `${p.field}:${p.value}`);
  assert.ok(badFields.some((entry) => entry.includes('Kubernetes')));
  assert.ok(badFields.some((entry) => entry.includes('summary:graphql')));
  assert.ok(badFields.some((entry) => entry.includes('summary:12')));
  assert.ok(badFields.some((entry) => entry.includes('headline:99')));
  assert.ok(badFields.some((entry) => entry.includes('label:rust')));
  assert.ok(bad.problems.some((p) => p.field === 'replaceRatedSectionIds'));
  assert.ok(bad.problems.some((p) => p.value === 'ratedItems'));

  // accepts reorder, alias (Postgres), CI/CD, Redis from experience bullet, and yearsOfExperience (6)
  const goodDraft = makeDraftFromPlan(plan, {
    headline: 'Senior Backend Engineer (6 years)',
    summary: 'Backend engineer with 6 years building Python and Redis services.',
    skillSections: [
      {
        type: 'skills',
        title: 'Skills',
        items: [{ label: 'Redis' }, { label: 'Postgres' }, { label: 'Python' }],
      },
      {
        type: 'skillMatrix',
        title: 'Delivery',
        items: [{ label: 'Cloud', value: 'CI/CD, Docker, AWS' }],
      },
    ],
  });
  const good = checkJobCopy(home, jobId, {
    source,
    draft: goodDraft,
    review: { verdict: 'passed', note: 'All facts match.' },
  }, { now: NOW });
  assert.equal(good.ok, true);
  assert.equal(good.verdict, 'passed');
  assert.equal(good.changes.headline.from, 'Backend Engineer');
  assert.equal(good.changes.headline.to, 'Senior Backend Engineer (6 years)');
  assert.equal(good.changes.summary.from, 'Backend engineer with six years building Python services.');
  assert.deepEqual(good.changes.skills.to, ['Redis', 'Postgres', 'Python', 'CI/CD', 'Docker', 'AWS']);
  assert.ok(good.changes.skills.removed.includes('Linux'));
  assert.deepEqual(good.missing, ['Kubernetes']);
});

test('5. record validates protectedFieldsMatch, basedOn, title, skills, uniqueness, and is idempotent for same cvId', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));

  const otherJobId = 'greenhouse:4012350';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[otherJobId] = {
      ...doc.jobs[jobId],
      id: otherJobId,
      sourceId: '4012350',
      jobCopy: { current: { cvId: 'cv-other-job', title: 'Other', profileId: 'backend', sourceCvId: 'cv-backend-1', sourceTitle: 'Backend CV' } },
    };
  });

  const plan = planJobCopy(home, jobId, makeListCvs(), { now: NOW, timeZone: TZ });
  const draft = makeDraftFromPlan(plan);
  checkJobCopy(home, jobId, { source: makeSourceCv(), draft, review: { verdict: 'passed', note: 'ok' } }, { now: NOW });

  const baseResult = {
    cvId: 'cv-copy-valid',
    title: plan.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: 'cv-backend-1' },
    data: { sections: draft.skillSections },
  };

  assert.throws(() => recordJobCopy(home, jobId, { ...baseResult, protectedFieldsMatch: false }), /not used for this job/);
  assert.throws(() => recordJobCopy(home, jobId, { ...baseResult, basedOn: { cvId: 'cv-wrong' } }), /not used for this job/);
  assert.throws(() => recordJobCopy(home, jobId, { ...baseResult, title: 'Wrong Title' }), /not used for this job/);
  assert.throws(
    () => recordJobCopy(home, jobId, { ...baseResult, data: { sections: [{ type: 'skills', items: [{ label: 'Python' }] }] } }),
    /not used for this job/,
  );
  assert.throws(() => recordJobCopy(home, jobId, { ...baseResult, cvId: 'cv-backend-1' }), /not used for this job/);
  assert.throws(() => recordJobCopy(home, jobId, { ...baseResult, cvId: 'cv-other-job' }), /not used for this job/);

  const first = recordJobCopy(home, jobId, baseResult, { now: NOW });
  assert.equal(first.recorded, true);
  const second = recordJobCopy(home, jobId, baseResult, { now: NOW });
  assert.equal(second.recorded, false);
  assert.equal(second.alreadyRecorded, true);
});

test('6. recorded copy flows through prepareApply, beginSubmit, completeSubmit, buildMcpPayload, handoff and recordApplication', async (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  const copyCvId = 'cv-copy-6';
  const { plan: copyPlan } = createAndRecordCopy(home, jobId, copyCvId);

  const handoff = await prepareHandoff(home, jobId, { open: false, now: NOW, timeZone: TZ });
  assert.equal(handoff.ready, true);
  assert.equal(handoff.cv.cvId, copyCvId);
  assert.equal(handoff.cv.basedOnCvId, 'cv-backend-1');
  assert.equal(handoff.cv.jobCopy.sourceTitle, 'Backend CV');

  const prepared = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(prepared.ready, true);
  assert.equal(prepared.profile.cvId, copyCvId);
  assert.equal(prepared.profile.basedOnCvId, 'cv-backend-1');
  assert.equal(prepared.profile.jobCopy.sourceTitle, 'Backend CV');

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const { token } = issueToken(home, { jobId, planSha256: prepared.planSha256, screenSha256: SCREEN_SHA, screenshots: 1, now: NOW });
  const pendingRec = beginSubmit(home, {
    jobId,
    token,
    planSha256: prepared.planSha256,
    screenSha256: SCREEN_SHA,
    account: LIVE_ACCOUNT,
    now: NOW,
    timeZone: TZ,
    random: () => 0,
  });
  assert.equal(pendingRec.cvId, copyCvId);
  assert.equal(pendingRec.basedOnCvId, 'cv-backend-1');
  assert.equal(pendingRec.basedOnCvTitle, 'Backend CV');

  const completed = completeSubmit(home, { jobId, confirmationText: 'Submitted', now: NOW, timeZone: TZ });
  assert.equal(completed.application.cvId, copyCvId);
  assert.equal(completed.application.basedOnCvId, 'cv-backend-1');
  assert.equal(completed.application.basedOnCvTitle, 'Backend CV');

  const payload = buildMcpPayload(completed.application);
  assert.equal(payload.cvId, copyCvId);
  const expectedNote = `CV used: ${copyPlan.title}, made for this job from Backend CV.`;
  assert.ok(payload.notes.includes(expectedNote));
  const payloadTwice = buildMcpPayload({ ...completed.application, notes: payload.notes });
  assert.equal(payloadTwice.notes.split(expectedNote).length - 1, 1);

  // Manual recordApplication with handoff staging copy vs source CV
  const manualHomeA = setupReadyHome(t);
  updateDocument(manualHomeA.home, 'config', (config) => enableJobCopy(config, NOW));
  createAndRecordCopy(manualHomeA.home, manualHomeA.jobId, 'cv-copy-handoff-a');
  await prepareHandoff(manualHomeA.home, manualHomeA.jobId, { open: true, opener: async () => ({ opened: true }), now: NOW, timeZone: TZ });
  const recCopy = recordApplication(manualHomeA.home, { jobId: manualHomeA.jobId }, { now: NOW, timeZone: TZ });
  assert.equal(recCopy.application.cvId, 'cv-copy-handoff-a');
  assert.equal(recCopy.application.basedOnCvId, 'cv-backend-1');

  const manualHomeB = setupReadyHome(t);
  await prepareHandoff(manualHomeB.home, manualHomeB.jobId, { open: true, opener: async () => ({ opened: true }), now: NOW, timeZone: TZ });
  updateDocument(manualHomeB.home, 'config', (config) => enableJobCopy(config, NOW));
  createAndRecordCopy(manualHomeB.home, manualHomeB.jobId, 'cv-copy-later-b');
  const recSource = recordApplication(manualHomeB.home, { jobId: manualHomeB.jobId }, { now: NOW, timeZone: TZ });
  assert.equal(recSource.application.cvId, 'cv-backend-1');
  assert.equal(recSource.application.basedOnCvId, undefined);
});

test('7. flagged copy is ready assisted and fails unattended gate', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], {
      missingMustHaves: [],
      missingSkills: [],
      missingTags: [],
      needsReview: false,
    });
  });
  updateDocument(home, 'config', (config) => {
    enableJobCopy(config, NOW);
    enableUnattended(config, true, NOW);
  });
  createAndRecordCopy(home, jobId, 'cv-copy-flagged', { verdict: 'flagged', note: 'Check headline.' });

  const assisted = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(assisted.ready, true);

  const auto = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(auto.ready, false);
  const unattendedGate = auto.gates.find((g) => g.gate === 'unattended');
  assert.equal(unattendedGate.ok, false);
  assert.match(unattendedGate.reason, /flagged/);
});

test('8. job approved in the job inbox keeps the approved CV', (t) => {
  const { home, jobId } = setupReadyHome(t, { withForm: false });
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
    fetchedAt: NOW,
    page: { url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345', region: 'us' },
    standard: [
      { fieldKey: 'resume', label: 'Resume', kind: 'file', required: true },
      { fieldKey: 'first_name', label: 'First Name', kind: 'text', required: true },
      { fieldKey: 'last_name', label: 'Last Name', kind: 'text', required: true },
      { fieldKey: 'email', label: 'Email', kind: 'text', required: true },
    ],
    fields: [],
    onScreenOnly: [],
  });
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));

  ingestInboxList(home, {
    account: { email: ACCOUNT_EMAIL },
    pages: [{
      account: { email: ACCOUNT_EMAIL },
      hasMore: false,
      jobs: [{
        id: 'app-approved',
        externalJobKey: jobId,
        inboxState: 'approved',
        inboxRevision: 'rev-1',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        jobUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
        selectedAnswerIds: [],
        materialHash: 'h1',
      }],
    }],
  }, { now: NOW });
  const verified = verifyInboxApproval(home, jobId, {
    listCvs: {
      account: { email: ACCOUNT_EMAIL },
      cvs: [{ id: 'cv-backend-1', title: 'Backend CV', version: 1, updatedAt: NOW }],
    },
    detail: {
      account: { email: ACCOUNT_EMAIL },
      job: {
        id: 'app-approved',
        externalJobKey: jobId,
        inboxState: 'approved',
        inboxRevision: 'rev-1',
        jobTitle: 'Backend Engineer (Python)',
        company: 'Example Corp',
        jobUrl: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345',
        workType: 'remote',
        description: 'Looking for Backend Engineer with Python, PostgreSQL, AWS, Docker, Redis, CI/CD, and Kubernetes.',
        cvId: 'cv-backend-1',
        cvVersion: 1,
        cvCurrentVersion: 1,
        cvHasData: true,
        selectedAnswerIds: [],
      },
    },
  }, { now: NOW });
  assert.equal(verified.valid, true, JSON.stringify(verified));

  const plan = prepareApply(home, jobId, { inboxApproved: true, now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true, JSON.stringify(plan.gates));
  assert.equal(plan.profile.cvId, 'cv-backend-1');
  assert.equal(plan.profile.jobCopy, undefined);
});

test('9. refresh detects description-changed and source-changed and moves old copy to older', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  const { plan: v1Plan } = createAndRecordCopy(home, jobId, 'cv-copy-v1');

  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[jobId], 'Updated Python PostgreSQL AWS Docker role.', { source: 'board-api', now: LATER });
  });
  const listWithV1 = makeListCvs([{ id: 'cv-copy-v1', title: v1Plan.title, updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] }]);
  const planDesc = planJobCopy(home, jobId, listWithV1, { now: LATER, timeZone: TZ });
  assert.equal(planDesc.action, 'create');
  assert.equal(planDesc.refreshReason, 'description-changed');
  assert.equal(planDesc.replaces.cvId, 'cv-copy-v1');

  const draftDesc = makeDraftFromPlan(planDesc);
  checkJobCopy(home, jobId, { source: makeSourceCv(), draft: draftDesc, review: { verdict: 'passed', note: 'ok' } }, { now: LATER });
  recordJobCopy(home, jobId, {
    cvId: 'cv-copy-v2',
    title: planDesc.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: 'cv-backend-1' },
  }, { now: LATER });

  const jobAfterV2 = readDocument(home, 'jobs').jobs[jobId];
  assert.equal(jobAfterV2.jobCopy.current.cvId, 'cv-copy-v2');
  assert.deepEqual(jobAfterV2.jobCopy.older.map((item) => item.cvId), ['cv-copy-v1']);

  const listUpdated = makeListCvs([{ id: 'cv-copy-v2', title: planDesc.title, updatedAt: LATER, parseStatus: 'ready', tags: [JOB_COPY_TAG] }], LATER);
  const planSrc = planJobCopy(home, jobId, listUpdated, { now: LATER, timeZone: TZ });
  assert.equal(planSrc.action, 'create');
  assert.equal(planSrc.refreshReason, 'source-changed');
  assert.equal(planSrc.replaces.cvId, 'cv-copy-v2');

  const listed = listJobCopies(home, makeListCvs([
    { id: 'cv-copy-v1', title: 'Old', updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] },
    { id: 'cv-copy-v2', title: planDesc.title, updatedAt: LATER, parseStatus: 'ready', tags: [JOB_COPY_TAG] },
  ], LATER));
  assert.equal(listed.copies.find((c) => c.cvId === 'cv-copy-v2').inUse, true);
  assert.equal(listed.copies.find((c) => c.cvId === 'cv-copy-v1').inUse, false);
});

test('10. other job still uses source CV, decideCvForJob excludes copies, and profile upsert CLI refuses copy', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  createAndRecordCopy(home, jobId, 'cv-copy-10');

  const secondJobId = 'greenhouse:4012355';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[secondJobId] = {
      ...doc.jobs[jobId],
      id: secondJobId,
      sourceId: '4012355',
      url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012355',
      company: 'Beta Corp',
      jobCopy: undefined,
    };
  });
  seedFormAndAnswers(home, secondJobId);
  skipJobCopy(home, secondJobId, { now: NOW });
  const planSecond = prepareApply(home, secondJobId, { now: NOW, timeZone: TZ });
  assert.equal(planSecond.ready, true);
  assert.equal(planSecond.profile.cvId, 'cv-backend-1');

  const candidates = [
    { cvId: 'cv-copy-10', cvTitle: 'Recorded Copy', tags: ['python', 'postgresql', 'aws', 'docker', 'redis'], tagSource: 'cv-tags' },
    { cvId: 'cv-tagged-only', cvTitle: 'Tagged Copy', tags: ['python', 'postgresql', 'aws', JOB_COPY_TAG], tagSource: 'cv-tags' },
    { cvId: 'cv-backend-1', cvTitle: 'Backend CV', tags: ['python'], tagSource: 'cv-tags' },
  ];
  const withoutJob = decideCvForJob(home, { jobTags: ['python', 'postgresql', 'aws'], candidates }, { now: NOW });
  assert.equal(withoutJob.candidates.some((c) => c.cvId === 'cv-copy-10' || c.cvId === 'cv-tagged-only'), false);
  const withJob = decideCvForJob(home, { candidates }, { jobId: secondJobId, now: NOW });
  assert.equal(withJob.candidates.some((c) => c.cvId === 'cv-copy-10' || c.cvId === 'cv-tagged-only'), false);

  const upsertRes = runCli(home, ['profile', 'upsert'], JSON.stringify({
    id: 'copy-prof',
    name: 'Copy Prof',
    description: 'Should fail',
    cvId: 'cv-copy-10',
    cvTitle: 'Copy',
    search: { keywords: ['Python'], locations: ['Remote, Canada'] },
  }));
  assert.equal(upsertRes.status, 2);
  assert.match(JSON.parse(upsertRes.stderr).error, /copy made for one job/);
});

test('11. PDF-only profile prompts choose-source once and remembers source for the next job', (t) => {
  const { home, jobId } = setupReadyHome(t, { withPdf: false });
  const localPath = join(home, 'local-source.pdf');
  writeFileSync(localPath, CLEAN_PDF, { mode: 0o600 });
  const addedLocal = addLocalCv(home, localPath, { now: NOW });
  updateDocument(home, 'profiles', (doc) => {
    const p = doc.profiles.find((item) => item.id === 'backend');
    p.cvId = addedLocal.cvId;
    p.cvTitle = addedLocal.cvTitle;
    p.pdf = { autoGenerate: false, ownPdf: addedLocal.file };
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId], { cvId: addedLocal.cvId });
  });
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));

  const listCvs = makeListCvs();
  const firstPlan = planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ });
  assert.equal(firstPlan.action, 'choose-source');
  assert.equal(firstPlan.isPdfOnly, true);

  setJobCopySource(home, 'backend', 'cv-backend-1', listCvs, { now: NOW });
  const retryFirst = planJobCopy(home, jobId, listCvs, { now: NOW, timeZone: TZ });
  assert.equal(retryFirst.action, 'create');

  const secondJobId = 'greenhouse:4012356';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[secondJobId] = {
      ...doc.jobs[jobId],
      id: secondJobId,
      sourceId: '4012356',
      company: 'Gamma Corp',
      jobCopy: undefined,
    };
  });
  const secondPlan = planJobCopy(home, secondJobId, listCvs, { now: NOW, timeZone: TZ });
  assert.equal(secondPlan.action, 'create');

  // ownPdf profile also counts as PDF-only
  const ownHome = setupReadyHome(t, { withPdf: false });
  writeFileSync(join(ownHome.home, 'pdfs/backend.pdf'), CLEAN_PDF, { mode: 0o600 });
  updateDocument(ownHome.home, 'profiles', (doc) => useOwnPdf(ownHome.home, doc, 'backend', join(ownHome.home, 'pdfs/backend.pdf')));
  updateDocument(ownHome.home, 'config', (config) => enableJobCopy(config, NOW));
  assert.equal(planJobCopy(ownHome.home, ownHome.jobId, listCvs, { now: NOW, timeZone: TZ }).action, 'choose-source');
});

test('12. generatePdf with jobId refuses without a copy and returns cached PDF for recorded copy', async (t) => {
  const { home, jobId, profileId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));

  await assert.rejects(
    () => generatePdf({ home, profileId, jobId, input: { cvUpdatedAt: NOW }, agentBrowserVersion: '0.38.1' }),
    UserError,
  );

  const copyCvId = 'cv-copy-12';
  createAndRecordCopy(home, jobId, copyCvId);
  const res = await generatePdf({ home, profileId, jobId, input: { cvUpdatedAt: NOW }, agentBrowserVersion: '0.38.1' });
  assert.equal(res.cached, true);
  assert.equal(res.jobId, jobId);
  assert.equal(res.cvId, copyCvId);
});

test('13. unread LinkedIn Easy Apply job does not need a copy before its form is read', (t) => {
  const { home } = setupReadyHome(t);
  const liJobId = 'linkedin:9001001';
  updateDocument(home, 'config', (config) => {
    enableJobCopy(config, NOW);
    enableApply(config, 'linkedin', true, NOW);
  });
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: liJobId,
      source: 'linkedin',
      sourceId: '9001001',
      url: 'https://www.linkedin.com/jobs/view/9001001/',
      title: 'Backend Engineer',
      company: 'LinkedIn Corp',
      location: 'Remote, Canada',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    writeJobDescription(home, entry, 'Python PostgreSQL AWS backend engineer.', { source: 'detail-page', now: NOW });
    entry.cvDecision = makeFreshDecision(home, entry);
    doc.jobs[liJobId] = entry;
  });

  const unreadPlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(unreadPlan.ready, true);
  assert.equal(unreadPlan.form.unread, true);
  assert.equal(unreadPlan.profile.cvId, 'cv-backend-1');

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/9001001/',
    readFrom: 'https://www.linkedin.com/jobs/view/9001001/',
    fetchedAt: NOW,
    progress: { state: 'complete', complete: true },
    fields: [],
    standard: [],
    onScreenOnly: [],
  });
  const readPlan = prepareApply(home, liJobId, { now: NOW, timeZone: TZ });
  assert.equal(readPlan.ready, false);
  assert.deepEqual(readPlan.gates.filter((g) => !g.ok).map((g) => g.gate), ['pdf']);
});

test('14. send is refused when switch is turned off between prepare and send', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  createAndRecordCopy(home, jobId, 'cv-copy-14');

  const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, true);

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  const { token } = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 1, now: NOW });

  updateDocument(home, 'config', (config) => disableJobCopy(config));
  assert.throws(
    () => beginSubmit(home, {
      jobId,
      token,
      planSha256: plan.planSha256,
      screenSha256: SCREEN_SHA,
      account: LIVE_ACCOUNT,
      now: NOW,
      timeZone: TZ,
      random: () => 0,
    }),
    /CV chosen for this job changed/,
  );
});

test('15. CLI cv job-copy subcommands and static invariants work end to end', (t) => {
  for (const path of ['../scripts/lib/job-copy.mjs', '../scripts/lib/job-copy-flow.mjs']) {
    const src = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.equal(src.includes('child_process'), false);
    assert.equal(src.includes('fetch('), false);
  }

  const { home, jobId } = setupReadyHome(t);
  const listCvs = makeListCvs();

  const onRes = runCli(home, ['cv', 'job-copy', 'on']);
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.equal(JSON.parse(onRes.stdout).on, true);

  const planRes = runCli(home, ['cv', 'job-copy', 'plan', jobId], JSON.stringify(listCvs));
  assert.equal(planRes.status, 0, planRes.stderr);
  const plan = JSON.parse(planRes.stdout);
  assert.equal(plan.action, 'create');

  const source = makeSourceCv();
  const draft = makeDraftFromPlan(plan);
  const checkRes = runCli(home, ['cv', 'job-copy', 'check', jobId], JSON.stringify({
    source,
    draft,
    review: { verdict: 'passed', note: 'CLI check ok.' },
  }));
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(JSON.parse(checkRes.stdout).ok, true);

  const recordRes = runCli(home, ['cv', 'job-copy', 'record', jobId], JSON.stringify({
    cvId: 'cv-copy-cli',
    title: plan.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: 'cv-backend-1' },
    data: { sections: draft.skillSections },
  }));
  assert.equal(recordRes.status, 0, recordRes.stderr);
  assert.equal(JSON.parse(recordRes.stdout).recorded, true);

  const listRes = runCli(home, ['cv', 'job-copy', 'list'], JSON.stringify(makeListCvs([
    { id: 'cv-copy-cli', title: plan.title, updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] },
  ])));
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.equal(JSON.parse(listRes.stdout).copies.length, 1);

  const skipRes = runCli(home, ['cv', 'job-copy', 'skip', jobId]);
  assert.equal(skipRes.status, 0, skipRes.stderr);
  assert.equal(JSON.parse(skipRes.stdout).skipped, true);

  const redoRes = runCli(home, ['cv', 'job-copy', 'redo', jobId]);
  assert.equal(redoRes.status, 0, redoRes.stderr);
  assert.equal(JSON.parse(redoRes.stdout).redo, true);

  const offRes = runCli(home, ['cv', 'job-copy', 'off']);
  assert.equal(offRes.status, 0, offRes.stderr);
  assert.equal(JSON.parse(offRes.stdout).on, false);
});

test('16. jobs failing workTypeCountries or excludedLevels get not-eligible from planJobCopy and use source CV on allowFirmLimits handoff', async (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(
      doc,
      {
        id: 'backend',
        name: 'Backend',
        description: 'Backend Python roles',
        cvId: 'cv-backend-1',
        cvTitle: 'Backend CV',
        yearsOfExperience: 6,
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
        search: {
          keywords: ['Python'],
          locations: ['Vietnam', 'Singapore'],
          workTypes: ['remote', 'hybrid'],
          workTypeCountries: { hybrid: ['Vietnam'] },
          excludedLevels: ['internship', 'fresher'],
          seniority: ['mid-senior'],
          postedWithin: 'week',
        },
      },
      NOW,
    );
    useAutoPdf(doc, 'backend');
  });

  // Record a fresh copy first while the job passes, then make it fail workTypeCountries and excludedLevels
  createAndRecordCopy(home, jobId, 'cv-copy-rules');

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'hybrid';
    doc.jobs[jobId].location = 'Singapore';
  });
  const countryBlocked = planJobCopy(home, jobId, makeListCvs([{ id: 'cv-copy-rules', title: 'Copy', updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] }]), { now: NOW, timeZone: TZ });
  assert.equal(countryBlocked.action, 'not-eligible');
  assert.equal(countryBlocked.blockers.some((b) => b.gate === 'worktype'), true);

  const countryHandoff = await prepareHandoff(home, jobId, { allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(countryHandoff.ready, true, JSON.stringify(countryHandoff.gates));
  assert.equal(countryHandoff.cv.cvId, 'cv-backend-1');
  assert.equal(countryHandoff.cv.jobCopy, undefined);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].workType = 'remote';
    doc.jobs[jobId].location = 'Vietnam';
    doc.jobs[jobId].title = 'Fresher Backend Engineer (Python)';
    doc.jobs[jobId].cvDecision = makeFreshDecision(home, doc.jobs[jobId]);
  });
  const levelBlocked = planJobCopy(home, jobId, makeListCvs([{ id: 'cv-copy-rules', title: 'Copy', updatedAt: NOW, parseStatus: 'ready', tags: [JOB_COPY_TAG] }]), { now: NOW, timeZone: TZ });
  assert.equal(levelBlocked.action, 'not-eligible');
  assert.equal(levelBlocked.blockers.some((b) => b.gate === 'firm-limits'), true);

  const levelHandoff = await prepareHandoff(home, jobId, { allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(levelHandoff.ready, true, JSON.stringify(levelHandoff.gates));
  assert.equal(levelHandoff.cv.cvId, 'cv-backend-1');
  assert.equal(levelHandoff.cv.jobCopy, undefined);
});

test('17. hidden characters are stripped from plan, draft/server comparisons, and honesty checks', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].company = 'Example\u200B Corp';
    doc.jobs[jobId].title = 'Senior\u00AD Backend Engineer';
  });

  const plan = planJobCopy(home, jobId, makeListCvs(), { now: NOW, timeZone: TZ });
  assert.equal(plan.action, 'create');
  assert.equal(plan.title.includes('\u200B'), false);
  assert.equal(plan.title.includes('\u00AD'), false);
  assert.equal(plan.title, 'Backend CV - Example Corp: Senior Backend Engineer');
  assert.equal(plan.targetCategory.includes('\u00AD'), false);
  assert.equal(plan.targetCategory, 'Senior Backend Engineer');

  const source = makeSourceCv();
  source.data.sections.find((s) => s.id === 's-matrix').items[0].value = 'Dock\u200Ber, AWS • CI/CD';
  source.data.sections.find((s) => s.id === 's-exp').items[0].bullets.push('Maintained Red\u00ADis clusters for 1\u200B0k req/s.');
  const hiddenEvadeDraft = makeDraftFromPlan(plan, {
    skillSections: [
      { type: 'skills', title: 'Core Skills', items: [{ label: 'Python' }, { label: 'Kuber\u200Bnetes' }] },
    ],
  });
  const blocked = checkJobCopy(home, jobId, {
    source,
    draft: hiddenEvadeDraft,
    review: { verdict: 'passed', note: 'Attempted.' },
  }, { now: NOW });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.action, 'fix-draft');
  assert.equal(blocked.problems.some((item) => item.value === 'Kubernetes'), true);

  const hiddenValidDraft = makeDraftFromPlan(plan, {
    title: 'Backend CV - Example\u200B Corp: Senior\u00AD Backend Engineer',
    summary: 'Backend engineer with 6 years handling 10k req/s on Redis and Python.',
    skillSections: [
      { type: 'skills', title: 'Core Skills', items: [{ label: 'Py\u200Bthon' }, { label: 'PostgreSQL' }] },
      { type: 'skillMatrix', title: 'Platforms', items: [{ label: 'Cloud', value: 'Docker, AWS\u00AD • CI/CD' }] },
    ],
  });
  const checked = checkJobCopy(home, jobId, {
    source,
    draft: hiddenValidDraft,
    review: { verdict: 'passed', note: 'Valid draft.' },
  }, { now: NOW });
  assert.equal(checked.ok, true);

  assert.throws(
    () => recordJobCopy(home, jobId, {
      cvId: 'cv-copy-bad-title',
      title: 'Different Title',
      protectedFieldsMatch: true,
      basedOn: { cvId: 'cv-backend-1' },
      data: {
        sections: [
          { type: 'skills', title: 'Core Skills', items: [{ label: 'Python' }, { label: 'PostgreSQL' }] },
          { type: 'skillMatrix', title: 'Platforms', items: [{ label: 'Cloud', value: 'Docker, AWS • CI/CD' }] },
        ],
      },
    }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('title does not match'),
  );

  assert.throws(
    () => recordJobCopy(home, jobId, {
      cvId: 'cv-copy-bad-skill',
      title: plan.title,
      protectedFieldsMatch: true,
      basedOn: { cvId: 'cv-backend-1' },
      data: {
        sections: [
          { type: 'skills', title: 'Core Skills', items: [{ label: 'Python' }, { label: 'Rust' }] },
          { type: 'skillMatrix', title: 'Platforms', items: [{ label: 'Cloud', value: 'Docker, AWS • CI/CD' }] },
        ],
      },
    }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('skills on the created CV copy do not match'),
  );

  const recorded = recordJobCopy(home, jobId, {
    cvId: 'cv-copy-hidden-clean',
    title: plan.title,
    protectedFieldsMatch: true,
    basedOn: { cvId: 'cv-backend-1' },
    data: {
      sections: [
        { type: 'skills', title: 'Core Skills', items: [{ label: 'Python' }, { label: 'PostgreSQL' }] },
        { type: 'skillMatrix', title: 'Platforms', items: [{ label: 'Cloud', value: 'Docker, AWS • CI/CD' }] },
      ],
    },
  }, { now: NOW });
  assert.equal(recorded.recorded, true);
  assert.equal(recorded.copy.title, plan.title);
});

test('18. older website compatibility preserves sources, emits updateCall, and keeps prepareApply/planJobCopy identical', (t) => {
  const { home, jobId } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => {
    config.jobCopy = {
      enabledAt: null,
      sources: { 'local-1234': { cvId: 'cv-backend-1', title: 'Backend CV', confirmedAt: NOW } },
    };
  });

  const enabled = updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  assert.equal(enabled.on, true);
  assert.deepEqual(enabled.updateCall, { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } });

  const cfgAfterOn = readDocument(home, 'config');
  assert.equal(cfgAfterOn.jobCopy.sources['local-1234'].cvId, 'cv-backend-1');
  assert.equal(cfgAfterOn.jobCopy.sync, undefined);
  assert.equal(jobCopyStatus(cfgAfterOn).siteSync, null);

  const plan = planJobCopy(home, jobId, makeListCvs(), { now: NOW, timeZone: TZ });
  assert.equal(plan.action, 'create');

  const disabled = updateDocument(home, 'config', (config) => disableJobCopy(config));
  assert.equal(disabled.on, false);
  assert.equal(disabled.wasOn, true);
  assert.deepEqual(disabled.updateCall, { tool: 'update_job_copy_setting', args: { on: false, cvApplyOn: false } });

  const cfgAfterOff = readDocument(home, 'config');
  assert.equal(cfgAfterOff.jobCopy.enabledAt, null);
  assert.equal(cfgAfterOff.jobCopy.sources['local-1234'].cvId, 'cv-backend-1');
  assert.equal(cfgAfterOff.jobCopy.sync, undefined);

  const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(prep.ready, true);
  assert.equal(prep.profile.jobCopy, undefined);
});

test('19. newer website switch sync happy paths update local state, preserve existing copies, and leave jobs/apps untouched', (t) => {
  const { home, jobId } = setupReadyHome(t);
  const appsBefore = readDocument(home, 'applications');
  const pendingBefore = readDocument(home, 'pending');
  const inboxPath = join(home, 'inbox.json');
  const inboxBefore = existsSync(inboxPath) ? readFileSync(inboxPath, 'utf8') : null;

  const first = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: true, cvApplyOn: null },
    settingsUrl: 'https://cvbuilderkit.com/settings',
  }, { now: NOW });
  assert.equal(first.action, 'report');
  assert.equal(first.changed, true);
  assert.equal(first.localOn, true);
  assert.equal(first.remoteOn, true);
  assert.equal(first.remoteCvApplyOn, null);
  assert.equal(first.settingsUrl, 'https://cvbuilderkit.com/settings');
  assert.deepEqual(first.updateCall, { tool: 'update_job_copy_setting', args: { cvApplyOn: true } });
  assert.equal(Object.hasOwn(first.updateCall.args, 'on'), false);

  assert.deepEqual(readDocument(home, 'applications'), appsBefore);
  assert.deepEqual(readDocument(home, 'pending'), pendingBefore);
  assert.equal(existsSync(inboxPath) ? readFileSync(inboxPath, 'utf8') : null, inboxBefore);

  const recorded = recordJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    result: { jobCopy: { on: true, cvApplyOn: true }, changed: true },
  }, { now: NOW });
  assert.equal(recorded.recorded, true);
  assert.equal(recorded.localOn, true);
  assert.equal(recorded.reportedOn, true);

  const statusAfter = JSON.parse(runCli(home, ['status']).stdout);
  assert.equal(statusAfter.jobCopy.on, true);
  assert.deepEqual(statusAfter.jobCopy.siteSync, {
    accountEmail: ACCOUNT_EMAIL,
    syncedAt: NOW,
    remoteOn: true,
    reportedOn: true,
    reportedAt: NOW,
  });

  const second = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: true, cvApplyOn: true },
  }, { now: LATER });
  assert.equal(second.action, 'in-sync');
  assert.equal(second.changed, false);
  assert.equal(second.localOn, true);
  assert.equal(second.updateCall, null);

  createAndRecordCopy(home, jobId, 'cv-copy-keep');
  const jobCopyBeforeOff = readDocument(home, 'jobs').jobs[jobId].jobCopy;

  const turnedOff = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: true },
  }, { now: LATER });
  assert.equal(turnedOff.action, 'report');
  assert.equal(turnedOff.changed, true);
  assert.equal(turnedOff.localOn, false);
  assert.deepEqual(turnedOff.updateCall, { tool: 'update_job_copy_setting', args: { cvApplyOn: false } });
  assert.deepEqual(readDocument(home, 'jobs').jobs[jobId].jobCopy, jobCopyBeforeOff);
  assert.equal(readDocument(home, 'config').jobCopy.enabledAt, null);

  const agrees = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: true, cvApplyOn: null },
  }, { now: LATER });
  assert.equal(agrees.action, 'report');
  assert.equal(agrees.changed, true);

  const localAlreadyOn = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: true, cvApplyOn: null },
  }, { now: LATER });
  assert.equal(localAlreadyOn.action, 'report');
  assert.equal(localAlreadyOn.changed, false);
  assert.deepEqual(localAlreadyOn.updateCall, { tool: 'update_job_copy_setting', args: { cvApplyOn: true } });
});

test('20. legacy local-on protection asks before changing and refuses confirmLocalOn after deliberate off', (t) => {
  const { home } = setupReadyHome(t);
  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));

  const prompt = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }, { now: NOW });
  assert.equal(prompt.action, 'ask-keep-local-on');
  assert.equal(prompt.updateCall, null);
  assert.equal(prompt.localOn, true);
  assert.equal(readDocument(home, 'config').jobCopy.enabledAt, NOW);
  assert.equal(readDocument(home, 'config').jobCopy.sync, undefined);

  const confirmed = syncJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }, { confirmLocalOn: true, now: LATER });
  assert.equal(confirmed.action, 'report');
  assert.equal(confirmed.localOn, true);
  assert.deepEqual(confirmed.updateCall, { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } });

  const rec = recordJobCopySetting(home, {
    account: { email: ACCOUNT_EMAIL },
    result: { jobCopy: { on: true, cvApplyOn: true }, changed: true },
  }, { now: LATER });
  assert.equal(rec.recorded, true);

  assert.throws(
    () => syncJobCopySetting(home, {
      account: { email: ACCOUNT_EMAIL },
      jobCopy: { on: false, cvApplyOn: true },
    }, { confirmLocalOn: true, now: LATER }),
    (err) => err instanceof UserError && err.message.includes('--confirm-local-on'),
  );

  const followHome = setupReadyHome(t).home;
  updateDocument(followHome, 'config', (config) => enableJobCopy(config, NOW));
  const followed = syncJobCopySetting(followHome, {
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }, { followSite: true, now: LATER });
  assert.equal(followed.action, 'report');
  assert.equal(followed.changed, true);
  assert.equal(followed.localOn, false);
  assert.deepEqual(followed.updateCall, { tool: 'update_job_copy_setting', args: { cvApplyOn: false } });
  assert.equal(readDocument(followHome, 'config').jobCopy.enabledAt, null);
});

test('21. account email security, account switching, and apply-lock guards block sync and record', (t) => {
  const unboundHome = makeHome(t);
  const unboundCfgBefore = readDocument(unboundHome, 'config');
  assert.throws(
    () => syncJobCopySetting(unboundHome, { account: { email: ACCOUNT_EMAIL }, jobCopy: { on: true, cvApplyOn: null } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('not bound'),
  );
  assert.throws(
    () => recordJobCopySetting(unboundHome, { account: { email: ACCOUNT_EMAIL }, result: { jobCopy: { on: true, cvApplyOn: true } } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('not bound'),
  );
  assert.deepEqual(readDocument(unboundHome, 'config'), unboundCfgBefore);

  const { home, jobId } = setupReadyHome(t);
  const cfgBefore = readDocument(home, 'config');
  assert.throws(
    () => syncJobCopySetting(home, { account: { email: 'other@example.com' }, jobCopy: { on: true, cvApplyOn: null } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('other@example.com'),
  );
  assert.throws(
    () => syncJobCopySetting(home, {
      account: { email: ACCOUNT_EMAIL },
      jobCopy: { on: true, cvApplyOn: null },
      listCvs: { account: { email: 'other@example.com' } },
    }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('other@example.com'),
  );
  assert.throws(
    () => recordJobCopySetting(home, { account: { email: 'other@example.com' }, result: { jobCopy: { on: true, cvApplyOn: true } } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('other@example.com'),
  );
  assert.deepEqual(readDocument(home, 'config'), cfgBefore);

  updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  syncJobCopySetting(home, { account: { email: ACCOUNT_EMAIL }, jobCopy: { on: true, cvApplyOn: true } }, { now: NOW });
  switchApplicationsAccount(home, {
    account: { email: 'second@example.com' },
    from: ACCOUNT_EMAIL,
    to: 'second@example.com',
  }, { confirmed: true, now: LATER });

  const switchedPrompt = syncJobCopySetting(home, {
    account: { email: 'second@example.com' },
    jobCopy: { on: false, cvApplyOn: null },
  }, { now: LATER });
  assert.equal(switchedPrompt.action, 'ask-keep-local-on');
  assert.equal(readDocument(home, 'config').jobCopy.enabledAt, NOW);

  withLock(home, () => acquireApplyLock(home, jobId, NOW));
  assert.throws(
    () => syncJobCopySetting(home, { account: { email: 'second@example.com' }, jobCopy: { on: true, cvApplyOn: true } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes(jobId),
  );
  assert.throws(
    () => recordJobCopySetting(home, { account: { email: 'second@example.com' }, result: { jobCopy: { on: true, cvApplyOn: true } } }, { now: NOW }),
    (err) => err instanceof UserError && err.message.includes(jobId),
  );
});

test('22. failed remote update_job_copy_setting leaves local state intact and never falsely records reportedOn', (t) => {
  const { home } = setupReadyHome(t);
  const onRes = updateDocument(home, 'config', (config) => enableJobCopy(config, NOW));
  assert.equal(onRes.on, true);
  assert.deepEqual(onRes.updateCall, { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } });

  const cfg = readDocument(home, 'config');
  assert.equal(cfg.jobCopy.enabledAt, NOW);
  assert.equal(jobCopyStatus(cfg).siteSync, null);

  syncJobCopySetting(home, { account: { email: ACCOUNT_EMAIL }, jobCopy: { on: true, cvApplyOn: null } }, { now: LATER });
  const cfgAfterSync = readDocument(home, 'config');
  assert.equal(cfgAfterSync.jobCopy.sync.reportedOn, null);
  assert.equal(cfgAfterSync.jobCopy.sync.reportedAt, null);
});

test('23. CLI cv job-copy sync subcommands, flag validation, and static invariants work end to end', (t) => {
  for (const path of ['../scripts/lib/job-copy.mjs', '../scripts/lib/job-copy-flow.mjs']) {
    const src = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.equal(src.includes('child_process'), false);
    assert.equal(src.includes('fetch('), false);
  }

  const { home } = setupReadyHome(t);
  const badFlag = runCli(home, ['cv', 'job-copy', 'on', '--confirm-local-on']);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /--confirm-local-on/);

  const bothFlags = runCli(home, ['cv', 'job-copy', 'sync', '--confirm-local-on', '--follow-site'], JSON.stringify({
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }));
  assert.equal(bothFlags.status, 2);

  const onRes = runCli(home, ['cv', 'job-copy', 'on']);
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.deepEqual(JSON.parse(onRes.stdout).updateCall, { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } });

  const askRes = runCli(home, ['cv', 'job-copy', 'sync'], JSON.stringify({
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }));
  assert.equal(askRes.status, 0, askRes.stderr);
  assert.equal(JSON.parse(askRes.stdout).action, 'ask-keep-local-on');

  const confirmRes = runCli(home, ['cv', 'job-copy', 'sync', '--confirm-local-on'], JSON.stringify({
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }));
  assert.equal(confirmRes.status, 0, confirmRes.stderr);
  const confirmBody = JSON.parse(confirmRes.stdout);
  assert.equal(confirmBody.action, 'report');
  assert.deepEqual(confirmBody.updateCall, { tool: 'update_job_copy_setting', args: { on: true, cvApplyOn: true } });

  const recordRes = runCli(home, ['cv', 'job-copy', 'sync', 'record'], JSON.stringify({
    account: { email: ACCOUNT_EMAIL },
    result: { jobCopy: { on: true, cvApplyOn: true }, changed: true },
  }));
  assert.equal(recordRes.status, 0, recordRes.stderr);
  assert.equal(JSON.parse(recordRes.stdout).reportedOn, true);

  const followHome = setupReadyHome(t).home;
  runCli(followHome, ['cv', 'job-copy', 'on']);
  const followRes = runCli(followHome, ['cv', 'job-copy', 'sync', '--follow-site'], JSON.stringify({
    account: { email: ACCOUNT_EMAIL },
    jobCopy: { on: false, cvApplyOn: null },
  }));
  assert.equal(followRes.status, 0, followRes.stderr);
  const followBody = JSON.parse(followRes.stdout);
  assert.equal(followBody.localOn, false);
  assert.deepEqual(followBody.updateCall, { tool: 'update_job_copy_setting', args: { cvApplyOn: false } });
});
