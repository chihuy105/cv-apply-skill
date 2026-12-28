import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  LOCAL_ONLY_CATEGORIES,
  REMOTE_CATEGORIES,
  answerSyncDataScope,
  isLocalOnlyAnswer,
  syncAnswers,
} from '../scripts/lib/answer-sync.mjs';
import {
  bindApplicationsAccount,
  buildMcpPayload,
  recordApplication,
  syncApplication,
  updateApplication,
} from '../scripts/lib/applications.mjs';
import {
  REVIEW_SHOT_RETENTION_DAYS,
  abortApply,
  beginSubmit,
  completeSubmit,
  issueToken,
  prepareApply,
  pruneSubmissions,
  removePending,
  submissionDir,
} from '../scripts/lib/apply.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { sanitizeOutboundUrl, scrubSecretsFromText } from '../scripts/lib/data-privacy.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { newRunSummary, runDiscovery } from '../scripts/lib/discover.mjs';
import {
  collectJobInboxAnswers,
  failedInboxAction,
  ingestInboxList,
  planInboxPush,
  recordInboxPush,
  verifyInboxApproval,
} from '../scripts/lib/inbox.mjs';
import { answerQuestion, categoryOfText, questionIdFor, saveForm } from '../scripts/lib/questions.mjs';
import {
  INBOX_REMOTE_SEND_NOTICE,
  INBOX_UPLOAD_NOTICE,
  enableApply,
  enableUnattended,
  setApplicant,
  setInboxUploadConsent,
  upsertProfile,
  useAutoPdf,
} from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, updateDocument, withLock } from '../scripts/lib/store.mjs';
import {
  FALLBACK_EVIDENCE_RETENTION_DAYS,
  applyFallback,
  planFallback,
  pruneFallbackEvidence,
} from '../scripts/lib/vn-boards.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const ACCOUNT_EMAIL = 'user@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Jane Doe Senior Backend Engineer Python PostgreSQL AWS 6 years experience']);
const SCREEN_SHA = 'b'.repeat(64);
const GREENHOUSE_FIXTURE = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-privacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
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

function setupApplyHome(t) {
  const home = makeHome(t);
  const jobId = 'greenhouse:4012345';
  const profileId = 'backend';
  const cvId = 'cv-backend-1';
  updateDocument(home, 'config', (config) => {
    setApplicant(config, {
      firstName: 'Jane',
      lastName: 'Doe',
      email: ACCOUNT_EMAIL,
      phone: '+84901234567',
      location: 'Ho Chi Minh City, Vietnam',
      currentCompany: 'Current Co',
      links: [{ label: 'LinkedIn', url: 'https://www.linkedin.com/in/janedoe' }],
      cvId,
    }, { confirmed: true, now: NOW });
    enableApply(config, 'greenhouse', false, NOW);
    config.autoSubmit.dailyCap = 3;
    config.autoSubmit.riskAcceptedAt = NOW;
    enableUnattended(config, true, NOW);
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: profileId,
      name: 'Backend',
      description: 'Backend roles',
      cvId,
      cvTitle: 'Backend CV',
      search: {
        keywords: ['Backend'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['remote'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
    useAutoPdf(doc, profileId);
  });
  writeAutoPdf(home, cvId, NOW);
  const job = {
    id: jobId,
    source: 'greenhouse',
    sourceId: '4012345',
    board: 'acme',
    url: 'https://job-boards.greenhouse.io/acme/jobs/4012345',
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'remote',
    status: 'potential',
    selectedProfileId: profileId,
  };
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, job, 'Senior Backend Engineer using Python, PostgreSQL, and AWS.', { source: 'board-api', now: NOW });
    doc.jobs[jobId] = job;
  });
  const profilesDoc = readDocument(home, 'profiles');
  const decision = buildCvDecisionRecord(home, profilesDoc, job, {
    action: 'use',
    cvId,
    profileId,
    overlapPercent: 80,
    jobTags: ['Backend', 'Python', 'PostgreSQL'],
    jobTagSource: 'input',
    matchedTags: ['Backend', 'Python', 'PostgreSQL'],
    matchedSkills: ['Python', 'PostgreSQL'],
    matchedRoles: ['Backend'],
    missingTags: [],
    missingSkills: [],
  }, NOW);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].cvDecision = decision;
  });
  const parsed = JSON.parse(GREENHOUSE_FIXTURE);
  parsed.compliance = [];
  parsed.questions = [
    {
      label: 'Are you legally authorized to work?',
      required: true,
      fields: [{ name: 'q1', type: 'input_text', values: [] }],
    },
  ];
  saveForm(home, jobId, {
    source: 'greenhouse',
    formUrl: job.url,
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/4012345?questions=true',
    fetchedAt: NOW,
    page: { url: job.url, region: 'us' },
    fields: parsed.questions.map((q) => ({
      questionId: questionIdFor(q.label),
      fieldKey: q.fields[0].name,
      label: q.label,
      description: '',
      required: true,
      kind: 'text',
      multiline: false,
      options: [],
      block: null,
    })),
    standard: [],
    onScreenOnly: [],
  });
  answerQuestion(home, {
    questionId: questionIdFor('Are you legally authorized to work?'),
    jobId,
    fieldKey: 'q1',
    value: 'Yes',
    scope: 'never',
  }, { now: NOW });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  return { home, jobId, profileId, cvId };
}

test('Pillar 1: outbound disclosures cover answer categories, single-job answers, and review images', (t) => {
  const home = makeHome(t);
  const emptyPages = { pages: [{ account: { email: ACCOUNT_EMAIL }, counts: { total: 0, byCategory: {} }, hasMore: false, answers: [] }] };

  assert.throws(
    () => syncAnswers(home, emptyPages, { now: NOW }),
    (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /--bind/);
      assert.match(err.message, new RegExp(ACCOUNT_EMAIL));
      for (const cat of REMOTE_CATEGORIES) {
        assert.match(err.message, new RegExp(cat));
      }
      assert.match(err.message, /single-job answers/i);
      for (const cat of LOCAL_ONLY_CATEGORIES) {
        assert.match(err.message, new RegExp(cat));
      }
      return true;
    },
  );

  const synced = syncAnswers(home, emptyPages, { bind: true, now: NOW });
  assert.deepEqual(synced.dataScope, answerSyncDataScope());
  assert.deepEqual(synced.dataScope.syncedCategories, REMOTE_CATEGORIES);
  assert.deepEqual(synced.dataScope.localOnlyCategories, LOCAL_ONLY_CATEGORIES);
  assert.equal(synced.dataScope.includesSingleJobAnswers, true);
  assert.match(synced.dataScope.reviewImagesNote, /screenshots/i);
  assert.match(synced.note, /employer, relocation, work-authorisation, salary, notice, years, link, other/);
  assert.match(synced.note, /single-job answers/i);
  assert.match(synced.note, /screenshots/i);

  assert.match(INBOX_UPLOAD_NOTICE, /one-job answers/i);
  assert.match(INBOX_UPLOAD_NOTICE, /work permission/i);
  assert.match(INBOX_REMOTE_SEND_NOTICE, /screenshots of the filled form and the filled answers/i);
  assert.match(INBOX_REMOTE_SEND_NOTICE, /may leave this computer/i);

  const forbidden = ['inbox upload', 'remote-send', '--accept', 'EEO', 'pacing', 'handoff', 'blocklist', 'read-only'];
  for (const notice of [INBOX_UPLOAD_NOTICE, INBOX_REMOTE_SEND_NOTICE]) {
    for (const term of forbidden) {
      assert.equal(notice.includes(term), false, `forbidden term: ${term}`);
    }
    assert.ok(notice.includes('just ask me to turn it off'));
  }

  const skillMd = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.ok(skillMd.includes(INBOX_UPLOAD_NOTICE));
  assert.ok(skillMd.includes(INBOX_REMOTE_SEND_NOTICE));
  assert.equal(/topdev/i.test(INBOX_REMOTE_SEND_NOTICE), false);
});

test('Pillar 2: sanitizeOutboundUrl and scrubSecretsFromText strip secrets while preserving safe URLs and prose', (t) => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

  assert.equal(sanitizeOutboundUrl('https://user:pass@jobs.example.com/1?access_token=abc&ref=123#id_token=xyz'), 'https://jobs.example.com/1?ref=123');
  assert.equal(sanitizeOutboundUrl('https://app.cvbuilderkit.com/cv-apply/authorize?token=secret123'), null);
  assert.equal(sanitizeOutboundUrl('https://app.cvbuilderkit.com/api/cv-apply/print?ticket=secret123'), null);
  assert.equal(sanitizeOutboundUrl('https://cvbuilderkit.com/authorize?code=123'), null);
  assert.equal(sanitizeOutboundUrl(`https://jobs.example.com/callback/${jwt}`), null);
  assert.equal(sanitizeOutboundUrl('https://jobs.example.com/callback/ghp_1234567890abcdef1234'), null);
  assert.equal(sanitizeOutboundUrl('https://jobs.example.com/jobs/1?auth=Bearer%20secretTokenValue&gh_jid=999'), 'https://jobs.example.com/jobs/1?gh_jid=999');

  assert.equal(sanitizeOutboundUrl('https://boards.greenhouse.io/embed/job_app?token=8172510'), 'https://boards.greenhouse.io/embed/job_app?token=8172510');
  assert.equal(sanitizeOutboundUrl('https://careers.acme.example/jobs/search?gh_jid=8172510'), 'https://careers.acme.example/jobs/search?gh_jid=8172510');
  assert.equal(sanitizeOutboundUrl('https://example.com/careers#/jobs/123'), 'https://example.com/careers#/jobs/123');
  assert.equal(sanitizeOutboundUrl('https://itviec.com/it-jobs/senior-engineer-example-1234'), 'https://itviec.com/it-jobs/senior-engineer-example-1234');

  const dirtyText = [
    'Authorization: Bearer supersecret12345',
    'Cookie: li_at=AQEDAT_secret_cookie; cf_clearance=cf_secret_val',
    'X-API-Key: cvk_secretkey_123456',
    'Bearer standaloneBearerToken123',
    'apply send greenhouse:1 --token mySendToken99 --send-token otherSendToken88',
    'sendToken="tok_secret_value"',
    `token=${jwt}`,
    'ghp_1234567890abcdefghijklmnop sk-proj-1234567890abcdefghijklmnop',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----',
    'Visit https://app.cvbuilderkit.com/cv-apply/authorize?token=leak and https://user:pass@jobs.example.com/1?ref=ok&secret=bad.',
  ].join('\n');

  const scrubbed = scrubSecretsFromText(dirtyText);
  for (const secret of [
    'supersecret12345',
    'AQEDAT_secret_cookie',
    'cf_secret_val',
    'cvk_secretkey_123456',
    'standaloneBearerToken123',
    'mySendToken99',
    'otherSendToken88',
    'tok_secret_value',
    jwt,
    'ghp_1234567890abcdefghijklmnop',
    'sk-proj-1234567890abcdefghijklmnop',
    'MIIEvQIBADANBgkqhkiG9w0B',
    'user:pass',
    'secret=bad',
    '/cv-apply/authorize',
  ]) {
    assert.equal(scrubbed.includes(secret), false, `leaked secret: ${secret}`);
  }
  assert.ok(scrubbed.includes('https://jobs.example.com/1?ref=ok.'));
  assert.ok(scrubbed.includes('[redacted-url]'));

  for (const prose of [
    'Applied via company portal; token of appreciation',
    "CV used: Mobile CV (the user's own PDF CV, kept on their computer).",
    'Submitted by cv-apply on 2026-12-01 in unattended mode, confirmed on screen.',
  ]) {
    assert.equal(scrubSecretsFromText(prose), prose);
  }

  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
  });
  bindApplicationsAccount(home, { account: { email: ACCOUNT_EMAIL } }, { now: NOW });

  const secretUrl = 'https://jobs.example.com/jobs/1?access_token=topsecret&gh_jid=8172510#id_token=fragsecret';
  const rec = recordApplication(home, {
    url: secretUrl,
    title: 'Backend Engineer',
    company: 'Acme Corp',
    notes: 'Sent with Authorization: Bearer secretTokenXYZ and ghp_1234567890abcdefghijklmnop; token of appreciation',
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(rec.application.url, 'https://jobs.example.com/jobs/1?gh_jid=8172510');
  assert.equal(rec.application.notes.includes('secretTokenXYZ'), false);
  assert.equal(rec.application.notes.includes('ghp_1234567890abcdefghijklmnop'), false);
  assert.match(rec.application.notes, /token of appreciation/);

  const updated = updateApplication(home, {
    jobId: rec.jobId,
    notes: 'Updated with Cookie: li_at=secretCookieValue and cvk_secretkey_123456',
  }, { now: NOW });
  assert.equal(updated.notes.includes('secretCookieValue'), false);
  assert.equal(updated.notes.includes('cvk_secretkey_123456'), false);

  const syncedPayload = syncApplication(home, rec.jobId, { account: LIVE_ACCOUNT }).mcpPayload;
  assert.equal(syncedPayload.jobUrl, 'https://jobs.example.com/jobs/1?gh_jid=8172510');
  assert.equal(syncedPayload.notes.includes('secretCookieValue'), false);

  const legacyPayload = buildMcpPayload({
    jobId: 'greenhouse:999',
    title: 'Staff Engineer',
    company: 'Legacy Co',
    url: 'https://app.cvbuilderkit.com/cv-apply/authorize?token=leak123',
    appliedDate: '2026-12-10',
    notes: 'Legacy Bearer legacyBearerSecret99',
  });
  assert.equal('jobUrl' in legacyPayload, false);
  assert.equal(legacyPayload.notes.includes('legacyBearerSecret99'), false);

  const failed = failedInboxAction(
    { applicationId: 'app-1', attemptId: 'att-1' },
    'Failed with --token cliSecretToken123 and sk-proj-1234567890abcdefghijklmnop',
  );
  assert.equal(failed.failureReason.includes('cliSecretToken123'), false);
  assert.equal(failed.failureReason.includes('sk-proj-1234567890abcdefghijklmnop'), false);

  const { home: inboxHome, jobId: ghJobId, profileId, cvId } = setupApplyHome(t);
  updateDocument(inboxHome, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
    config.inbox = { ...config.inbox, accountEmail: ACCOUNT_EMAIL };
  });
  bindApplicationsAccount(inboxHome, { account: { email: ACCOUNT_EMAIL } }, { now: NOW });
  syncAnswers(inboxHome, { pages: [{ account: { email: ACCOUNT_EMAIL }, counts: { total: 0, byCategory: {} }, hasMore: false, answers: [] }] }, { bind: true, now: NOW });
  updateDocument(inboxHome, 'questions', (doc) => {
    doc.questions[0].answers[0].remote = {
      id: 'rem-ans-1',
      updatedAt: NOW,
      base: JSON.stringify(['Yes', 'never', null, 'manual']),
    };
  });
  const customJobId = 'itviec:senior-backend-4012345';
  updateDocument(inboxHome, 'jobs', (doc) => {
    const baseJob = doc.jobs[ghJobId];
    const customJob = {
      ...baseJob,
      id: customJobId,
      source: 'itviec',
      sourceId: 'senior-backend-4012345',
      board: undefined,
      url: 'https://itviec.com/it-jobs/senior-backend-4012345?access_token=badsecret&ref=123#token=badfrag',
      cvDecision: {
        ...baseJob.cvDecision,
        summary: 'Fits well; Bearer fitSecret999999',
      },
    };
    writeJobDescription(inboxHome, customJob, 'Senior Backend Engineer using Python, PostgreSQL, and AWS.', { source: 'board-api', now: NOW });
    doc.jobs[customJobId] = customJob;
  });

  const plan = planInboxPush(inboxHome, {
    account: { email: ACCOUNT_EMAIL },
    cvs: [{ id: cvId, updatedAt: NOW, version: 1, title: 'Backend CV' }],
    jobIds: [customJobId],
    prepare: true,
    now: NOW,
  });
  assert.equal(plan.calls.length, 1);
  assert.equal(plan.calls[0].args.jobUrl, 'https://itviec.com/it-jobs/senior-backend-4012345');
  assert.equal(plan.calls[0].args.fitSummary.includes('fitSecret999999'), false);

  const pushedRemoteJob = {
    id: 'inbox-app-1',
    externalJobKey: customJobId,
    jobTitle: 'Senior Backend Engineer',
    company: 'Acme Corp',
    jobUrl: plan.calls[0].args.jobUrl,
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'remote',
    description: 'Senior Backend Engineer using Python, PostgreSQL, and AWS.',
    fitSummary: plan.calls[0].args.fitSummary,
    cvId,
    cvVersion: 1,
    cvCurrentVersion: 1,
    cvHasData: true,
    cvDeleted: false,
    selectedAnswerIds: [],
    selectedAnswers: [],
    inboxState: 'approved',
    inboxRevision: 'rev-1',
  };
  recordInboxPush(inboxHome, customJobId, {
    account: { email: ACCOUNT_EMAIL },
    result: { account: { email: ACCOUNT_EMAIL }, job: pushedRemoteJob },
    materialHash: plan.calls[0].materialHash,
    now: NOW,
  });
  ingestInboxList(inboxHome, {
    account: { email: ACCOUNT_EMAIL },
    pages: [{ account: { email: ACCOUNT_EMAIL }, hasMore: false, jobs: [pushedRemoteJob] }],
    now: NOW,
  });

  const verifiedOk = verifyInboxApproval(inboxHome, customJobId, {
    listCvs: { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: cvId, updatedAt: NOW, version: 1 }] },
    detail: { account: { email: ACCOUNT_EMAIL }, job: pushedRemoteJob },
    now: NOW,
  });
  assert.equal(verifiedOk.valid, true, `unexpected drift: ${JSON.stringify(verifiedOk.driftReasons)}`);

  const verifiedUnsanitized = verifyInboxApproval(inboxHome, customJobId, {
    listCvs: { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: cvId, updatedAt: NOW, version: 1 }] },
    detail: {
      account: { email: ACCOUNT_EMAIL },
      job: {
        ...pushedRemoteJob,
        jobUrl: 'https://itviec.com/it-jobs/senior-backend-4012345?access_token=badsecret&ref=123',
      },
    },
    now: NOW,
  });
  assert.equal(verifiedUnsanitized.valid, false);
  assert.ok(verifiedUnsanitized.driftReasons.includes('url-changed'));
});

test('Pillar 3: local-only English and Vietnamese answers stay off ITviec sync and inbox fields', (t) => {
  assert.equal(categoryOfText('Giới tính của bạn là gì?'), 'eeo');
  assert.equal(categoryOfText('Gioi tinh'), 'eeo');
  assert.equal(categoryOfText('Bạn có tiền án hay cần lý lịch tư pháp không?'), 'background');
  assert.equal(categoryOfText('Kiem tra ly lich tu phap'), 'background');
  assert.equal(categoryOfText('Bạn có chấp thuận chính sách bảo mật và bảo vệ dữ liệu không?'), 'legal');
  assert.equal(categoryOfText('Thoa thuan bao mat va dieu khoan'), 'legal');
  assert.equal(categoryOfText('Bạn có đồng ý làm việc tại văn phòng không?'), 'other');

  const home = makeHome(t);
  const itviecJobId = 'itviec:senior-backend-1234';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[itviecJobId] = {
      id: itviecJobId,
      source: 'itviec',
      sourceId: 'senior-backend-1234',
      url: 'https://itviec.com/it-jobs/senior-backend-1234',
      title: 'Senior Backend Engineer',
      company: 'VN Tech',
      location: 'Ho Chi Minh',
      status: 'new',
    };
  });

  const qGenderEn = 'What is your gender?';
  const qGenderVi = 'Giới tính của bạn là gì?';
  const qBgEn = 'Have you ever been convicted of a criminal offence?';
  const qBgVi = 'Bạn có tiền án hay cần lý lịch tư pháp không?';
  const qLegalEn = 'Do you agree to the privacy policy?';
  const qLegalVi = 'Bạn có chấp thuận chính sách bảo mật và bảo vệ dữ liệu không?';
  const qSalary = 'What is your expected salary?';
  const qEeocDisguised = 'Self identify detail';
  const qLegacyUnknown = 'Legacy custom field from old form';

  const allLocalLabels = [qGenderEn, qGenderVi, qBgEn, qBgVi, qLegalEn, qLegalVi];
  saveForm(home, itviecJobId, {
    source: 'itviec',
    formUrl: 'https://itviec.com/it-jobs/senior-backend-1234',
    readFrom: 'dom',
    fetchedAt: NOW,
    fields: [
      ...[...allLocalLabels, qSalary].map((label) => ({
        questionId: questionIdFor(label),
        fieldKey: questionIdFor(label),
        label,
        description: '',
        required: false,
        kind: 'text',
        multiline: false,
        options: [],
        block: null,
      })),
      {
        questionId: questionIdFor(qEeocDisguised),
        fieldKey: 'eeoc_disguised',
        label: qEeocDisguised,
        description: '',
        required: false,
        kind: 'text',
        multiline: false,
        options: [],
        block: 'eeoc',
      },
    ],
    standard: [],
    onScreenOnly: [],
  });

  for (const label of [...allLocalLabels, qSalary]) {
    answerQuestion(home, {
      questionId: questionIdFor(label),
      jobId: itviecJobId,
      fieldKey: questionIdFor(label),
      value: label === qSalary ? '3000 USD' : 'Yes',
      scope: 'never',
    }, { now: NOW });
  }

  answerQuestion(home, {
    questionId: questionIdFor(qEeocDisguised),
    jobId: itviecJobId,
    fieldKey: 'eeoc_disguised',
    value: 'Prefer not to say',
    scope: 'never',
  }, { now: NOW });

  updateDocument(home, 'questions', (doc) => {
    const disguisedEntry = doc.questions.find((q) => q.id === questionIdFor(qEeocDisguised));
    disguisedEntry.category = 'other';
    disguisedEntry.answers[0].category = 'other';

    doc.questions.push({
      id: questionIdFor(qLegacyUnknown),
      text: qLegacyUnknown,
      normalizedText: 'legacy custom field from old form',
      category: undefined,
      sensitive: false,
      answers: [
        {
          jobId: itviecJobId,
          fieldKey: 'legacy_1',
          kind: 'text',
          options: [],
          value: 'Legacy val',
          scope: 'never',
          region: null,
          currency: null,
          source: 'manual',
          savedAt: NOW,
        },
      ],
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  const syncPlan = syncAnswers(
    home,
    { pages: [{ account: { email: ACCOUNT_EMAIL }, counts: { total: 0, byCategory: {} }, hasMore: false, answers: [] }] },
    { bind: true, now: NOW },
  );
  assert.equal(syncPlan.localOnly, 7);
  assert.equal(syncPlan.writes.length, 1);
  assert.equal(syncPlan.writes[0].args.questionId, questionIdFor(qSalary));
  assert.equal(syncPlan.skipped.some((s) => s.questionId === questionIdFor(qLegacyUnknown)), true);

  const remoteBadEn = {
    id: 'rem-bad-en',
    questionId: questionIdFor(qGenderEn),
    label: qGenderEn,
    category: 'other',
    kind: 'text',
    options: [],
    value: 'Female',
    scope: 'never',
    scopeKey: null,
    source: 'manual',
    jobId: itviecJobId,
    reuseKey: `job:${itviecJobId}`,
    updatedAt: NOW,
  };
  const remoteBadVi = {
    id: 'rem-bad-vi',
    questionId: questionIdFor(qBgVi),
    label: qBgVi,
    category: 'other',
    kind: 'text',
    options: [],
    value: 'Không',
    scope: 'never',
    scopeKey: null,
    source: 'manual',
    jobId: itviecJobId,
    reuseKey: `job:${itviecJobId}`,
    updatedAt: NOW,
  };
  const pullBad = syncAnswers(
    home,
    { pages: [{ account: { email: ACCOUNT_EMAIL }, counts: { total: 2, byCategory: {} }, hasMore: false, answers: [remoteBadEn, remoteBadVi] }] },
    { now: NOW },
  );
  assert.equal(pullBad.pulled.added, 0);
  assert.equal(pullBad.skipped.filter((s) => s.answerId === 'rem-bad-en' || s.answerId === 'rem-bad-vi').length, 2);

  updateDocument(home, 'questions', (doc) => {
    const sal = doc.questions.find((q) => q.id === questionIdFor(qSalary));
    sal.answers[0].remote = {
      id: 'rem-salary-1',
      updatedAt: NOW,
      base: JSON.stringify(['3000 USD', 'never', null, 'manual']),
    };
    const disguisedEntry = doc.questions.find((q) => q.id === questionIdFor(qEeocDisguised));
    disguisedEntry.answers[0].remote = {
      id: 'bad-remote-eeoc',
      updatedAt: NOW,
      base: JSON.stringify(['Prefer not to say', 'never', null, 'manual']),
    };
    for (const label of allLocalLabels) {
      const entry = doc.questions.find((q) => q.id === questionIdFor(label));
      entry.answers[0].remote = {
        id: `bad-remote-${entry.id}`,
        updatedAt: NOW,
        base: JSON.stringify(['Yes', 'never', null, 'manual']),
      };
    }
    const legacyEntry = doc.questions.find((q) => q.id === questionIdFor(qLegacyUnknown));
    legacyEntry.answers[0].remote = {
      id: 'bad-remote-legacy',
      updatedAt: NOW,
      base: JSON.stringify(['Legacy val', 'never', null, 'manual']),
    };
  });

  const job = readDocument(home, 'jobs').jobs[itviecJobId];
  const bundle = collectJobInboxAnswers(home, job, null, { accountEmail: ACCOUNT_EMAIL });
  assert.deepEqual(bundle.answerIds, ['rem-salary-1']);
  assert.equal(isLocalOnlyAnswer({ label: qGenderVi }), true);

  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
    config.inbox = { ...config.inbox, accountEmail: ACCOUNT_EMAIL };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'vn',
      name: 'VN Backend',
      description: 'Backend',
      cvId: 'cv-vn-1',
      cvTitle: 'VN CV',
      search: {
        keywords: ['Backend'],
        locations: ['Ho Chi Minh'],
        workTypes: ['onsite'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[itviecJobId], 'Senior Backend Engineer at VN Tech.', { source: 'board-api', now: NOW });
  });
  const profDoc = readDocument(home, 'profiles');
  const decision = buildCvDecisionRecord(home, profDoc, readDocument(home, 'jobs').jobs[itviecJobId], {
    action: 'use',
    cvId: 'cv-vn-1',
    profileId: 'vn',
    overlapPercent: 80,
    jobTags: ['Backend'],
    jobTagSource: 'input',
    matchedTags: ['Backend'],
    matchedSkills: [],
    matchedRoles: ['Backend'],
    missingTags: [],
    missingSkills: [],
  }, NOW);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[itviecJobId].selectedProfileId = 'vn';
    doc.jobs[itviecJobId].cvDecision = decision;
  });

  const itviecPlan = planInboxPush(home, {
    account: { email: ACCOUNT_EMAIL },
    cvs: [{ id: 'cv-vn-1', updatedAt: NOW, version: 1 }],
    jobIds: [itviecJobId],
    prepare: true,
    now: NOW,
  });
  assert.equal(itviecPlan.calls.length, 1);
  assert.deepEqual(itviecPlan.calls[0].args.answerIds, ['rem-salary-1']);

  const verifyLocalCat = verifyInboxApproval(home, itviecJobId, {
    listCvs: { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-vn-1', updatedAt: NOW, version: 1 }] },
    detail: {
      account: { email: ACCOUNT_EMAIL },
      job: {
        id: 'app-vn-1',
        externalJobKey: itviecJobId,
        jobTitle: 'Senior Backend Engineer',
        company: 'VN Tech',
        jobUrl: 'https://itviec.com/it-jobs/senior-backend-1234',
        description: 'Senior Backend Engineer at VN Tech.',
        fitSummary: itviecPlan.calls[0].args.fitSummary,
        cvId: 'cv-vn-1',
        cvVersion: 1,
        cvCurrentVersion: 1,
        cvHasData: true,
        cvDeleted: false,
        selectedAnswerIds: ['rem-salary-1', 'bad-remote-eeoc'],
        selectedAnswers: [
          {
            id: 'rem-salary-1',
            questionId: questionIdFor(qSalary),
            label: qSalary,
            category: 'salary',
            kind: 'text',
            value: '3000 USD',
            scope: 'never',
            jobId: itviecJobId,
          },
          {
            id: 'bad-remote-eeoc',
            questionId: questionIdFor(qGenderVi),
            label: qGenderVi,
            category: 'other',
            kind: 'text',
            value: 'Yes',
            scope: 'never',
            jobId: itviecJobId,
          },
        ],
        inboxState: 'approved',
        inboxRevision: 'rev-1',
      },
    },
    now: NOW,
  });
  assert.equal(verifyLocalCat.valid, false);
  assert.ok(verifyLocalCat.driftReasons.includes('answers-sensitive-category'));

  const verifyExplicitLocalCat = verifyInboxApproval(home, itviecJobId, {
    listCvs: { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-vn-1', updatedAt: NOW, version: 1 }] },
    detail: {
      account: { email: ACCOUNT_EMAIL },
      job: {
        id: 'app-vn-2',
        externalJobKey: itviecJobId,
        jobTitle: 'Senior Backend Engineer',
        company: 'VN Tech',
        jobUrl: 'https://itviec.com/it-jobs/senior-backend-1234',
        description: 'Senior Backend Engineer at VN Tech.',
        fitSummary: itviecPlan.calls[0].args.fitSummary,
        cvId: 'cv-vn-1',
        cvVersion: 1,
        cvCurrentVersion: 1,
        cvHasData: true,
        cvDeleted: false,
        selectedAnswerIds: ['bad-eeo-cat'],
        selectedAnswers: [
          {
            id: 'bad-eeo-cat',
            questionId: 'q-eeo',
            label: 'Neutral label',
            category: 'eeo',
            kind: 'text',
            value: 'Prefer not to say',
            scope: 'never',
            jobId: itviecJobId,
          },
        ],
        inboxState: 'approved',
        inboxRevision: 'rev-1',
      },
    },
    now: NOW,
  });
  assert.equal(verifyExplicitLocalCat.valid, false);
  assert.ok(verifyExplicitLocalCat.driftReasons.includes('answers-sensitive-category'));
});

test('Pillar 4a: review image retention clears confirmed/reconciled shots and expires unsubmitted shots after 1 day', (t) => {
  assert.equal(REVIEW_SHOT_RETENTION_DAYS, 1);

  // completeSubmit normal branch deletes review shots immediately
  {
    const { home, jobId } = setupApplyHome(t);
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const tok = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW }).token;
    beginSubmit(home, {
      jobId,
      token: tok,
      planSha256: plan.planSha256,
      screenSha256: SCREEN_SHA,
      account: LIVE_ACCOUNT,
      autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 2 },
      now: NOW,
      timeZone: TZ,
      random: () => 0,
    });
    const subDir = submissionDir(home, jobId);
    writeFileSync(join(subDir, 'review-1.png'), 'PNG1', { mode: 0o600 });
    writeFileSync(join(subDir, 'review-2.png'), 'PNG2', { mode: 0o600 });
    writeFileSync(join(subDir, 'review.png'), 'LEGACY', { mode: 0o600 });

    const done = completeSubmit(home, { jobId, confirmationText: 'Applied!', confirmedBy: 'screen', now: NOW, timeZone: TZ });
    assert.deepEqual(done.application.evidence.files, ['plan.json', 'confirmation.txt', 'auto-review.json']);
    assert.equal(existsSync(join(subDir, 'review-1.png')), false);
    assert.equal(existsSync(join(subDir, 'review-2.png')), false);
    assert.equal(existsSync(join(subDir, 'review.png')), false);
    assert.equal(existsSync(join(subDir, 'plan.json')), true);
    assert.equal(existsSync(join(subDir, 'confirmation.txt')), true);
    assert.equal(existsSync(join(subDir, 'auto-review.json')), true);
  }

  // completeSubmit already-recorded branch + removePending clear review shots
  {
    const { home, jobId } = setupApplyHome(t);
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const tok = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 1, now: NOW }).token;
    beginSubmit(home, {
      jobId,
      token: tok,
      planSha256: plan.planSha256,
      screenSha256: SCREEN_SHA,
      account: LIVE_ACCOUNT,
      autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1 },
      now: NOW,
      timeZone: TZ,
      random: () => 0,
    });
    const subDir = submissionDir(home, jobId);
    writeFileSync(join(subDir, 'review-1.png'), 'PNG1', { mode: 0o600 });

    // Simulate already-recorded app
    updateDocument(home, 'applications', (doc) => {
      doc.applications.push({ jobId, accountEmail: ACCOUNT_EMAIL, title: 'Senior Backend Engineer', company: 'Acme Corp' });
    });
    const res = completeSubmit(home, { jobId, confirmedBy: 'user', now: NOW, timeZone: TZ });
    assert.equal(res.outcome, 'already-recorded');
    assert.equal(existsSync(join(subDir, 'review-1.png')), false);
  }

  // removePending clears review shots
  {
    const { home, jobId } = setupApplyHome(t);
    const plan = prepareApply(home, jobId, { unattended: true, now: NOW, timeZone: TZ });
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const tok = issueToken(home, { jobId, planSha256: plan.planSha256, screenSha256: SCREEN_SHA, screenshots: 1, now: NOW }).token;
    beginSubmit(home, {
      jobId,
      token: tok,
      planSha256: plan.planSha256,
      screenSha256: SCREEN_SHA,
      account: LIVE_ACCOUNT,
      autoReview: { verdict: 'passed', screenSha256: SCREEN_SHA, screenshots: 1 },
      now: NOW,
      timeZone: TZ,
      random: () => 0,
    });
    const subDir = submissionDir(home, jobId);
    writeFileSync(join(subDir, 'review-1.png'), 'PNG1', { mode: 0o600 });

    const rem = removePending(home, jobId, { now: NOW });
    assert.equal(rem.removed, true);
    assert.equal(existsSync(join(subDir, 'review-1.png')), false);
  }

  // abortApply clearShots behavior
  {
    const { home, jobId } = setupApplyHome(t);
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    withLock(home, () => acquireApplyLock(home, jobId, NOW));
    const subDir = submissionDir(home, jobId);
    writeFileSync(join(subDir, 'review-1.png'), 'STOP', { mode: 0o600 });

    // Default leaves stop-shots intact
    abortApply(home, jobId, { now: NOW });
    assert.equal(existsSync(join(subDir, 'review-1.png')), true);

    // Backed by open pending -> clearShots keeps shots
    updateDocument(home, 'pending', (doc) => {
      doc.pending.push({ jobId, source: 'greenhouse', title: 'T', company: 'C', mode: 'manual', submittedAt: NOW, localDate: '2026-12-10' });
    });
    abortApply(home, jobId, { now: NOW, clearShots: true });
    assert.equal(existsSync(join(subDir, 'review-1.png')), true);

    // No open pending -> clearShots deletes shots
    updateDocument(home, 'pending', (doc) => {
      doc.pending = [];
    });
    abortApply(home, jobId, { now: NOW, clearShots: true });
    assert.equal(existsSync(join(subDir, 'review-1.png')), false);
  }

  // pruneSubmissions retention rules
  {
    const home = makeHome(t);
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;
    const freshDate = new Date(nowMs - 12 * 60 * 60 * 1000);
    const staleDate = new Date(nowMs - 25 * 60 * 60 * 1000);

    const mkSub = (folder, files, mtime) => {
      const dir = join(home, 'submissions', folder);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'plan.json'), '{}\n', { mode: 0o600 });
      for (const f of files) {
        const p = join(dir, f);
        writeFileSync(p, 'IMG', { mode: 0o600 });
        if (mtime) utimesSync(p, mtime, mtime);
      }
      if (mtime) utimesSync(join(dir, 'plan.json'), mtime, mtime);
      return dir;
    };

    const lockedDir = mkSub('greenhouse_1', ['review-1.png'], staleDate);
    const pendingDir = mkSub('greenhouse_2', ['review-1.png'], staleDate);
    const settledDir = mkSub('greenhouse_3', ['review.png', 'review-1.png', 'confirmation.txt'], freshDate);
    const freshUnsubDir = mkSub('greenhouse_4', ['review-1.png'], freshDate);
    const staleUnsubDir = mkSub('greenhouse_5', ['review-1.png', 'review.png'], staleDate);

    withLock(home, () => acquireApplyLock(home, 'greenhouse:1', NOW));
    const appsDoc = {
      applications: [
        {
          jobId: 'greenhouse:3',
          submittedAt: new Date(nowMs - 2 * dayMs).toISOString(),
          statusUpdatedAt: new Date(nowMs - 2 * dayMs).toISOString(),
          evidence: { folder: 'submissions/greenhouse_3', files: ['plan.json', 'review.png', 'confirmation.txt', 'review-1.png'] },
        },
      ],
    };
    const pendingDoc = { pending: [{ jobId: 'greenhouse:2' }] };

    const res = pruneSubmissions({ home, appsDoc, pendingDoc, now: NOW });
    assert.equal(existsSync(join(lockedDir, 'review-1.png')), true);
    assert.equal(existsSync(join(pendingDir, 'review-1.png')), true);
    assert.equal(existsSync(join(settledDir, 'review.png')), false);
    assert.equal(existsSync(join(settledDir, 'review-1.png')), false);
    assert.equal(existsSync(join(settledDir, 'confirmation.txt')), true);
    assert.deepEqual(appsDoc.applications[0].evidence.files, ['plan.json', 'confirmation.txt']);
    assert.equal(res.appsChanged, true);
    assert.equal(existsSync(join(freshUnsubDir, 'review-1.png')), true);
    assert.equal(existsSync(join(staleUnsubDir, 'review-1.png')), false);
    assert.equal(existsSync(join(staleUnsubDir, 'review.png')), false);
    assert.equal(res.reviewShotsRemoved.includes('greenhouse:5'), true);
  }
});

test('Pillar 4b: fallback evidence is deleted on consume, new discovery run, and after 1 day', async (t) => {
  assert.equal(FALLBACK_EVIDENCE_RETENTION_DAYS, 1);

  // applyFallback deletes consumed evidence file, clears entry.evidenceFile, and sweeps orphans
  {
    const home = makeHome(t);
    const runId = '20261204T120000Z';
    const evidenceFile = `runs/fallback/${runId}-itviec-0.json`;
    const orphanFile = 'runs/fallback/20261201T120000Z-itviec-0.json';
    mkdirSync(join(home, 'runs', 'fallback'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, evidenceFile), JSON.stringify({
      source: 'itviec',
      keyword: 'Java',
      url: 'https://itviec.com/it-jobs/java',
      title: 'Java Jobs',
      links: [{
        href: 'https://itviec.com/it-jobs/senior-java-dev-acme-1234',
        text: 'Senior Java Dev',
        context: 'Senior Java Dev Acme Corp Ho Chi Minh',
      }],
    }), { mode: 0o600 });
    writeFileSync(join(home, orphanFile), '{}', { mode: 0o600 });
    writeFileSync(join(home, 'runs', `${runId}.json`), JSON.stringify({
      kind: 'discover',
      id: runId,
      startedAt: '2026-12-04T12:00:00.000Z',
      finishedAt: '2026-12-04T12:01:00.000Z',
      searches: [{
        source: 'itviec',
        keyword: 'Java',
        status: 'unrecognised',
        evidenceFile,
        fallback: null,
        profileIds: ['java'],
      }],
    }), { mode: 0o600 });

    const profiles = [{ id: 'java', search: { keywords: ['Java'] } }];
    const plan = planFallback({
      home,
      input: {
        run: runId,
        search: 0,
        jobs: [{ url: 'https://itviec.com/it-jobs/senior-java-dev-acme-1234', title: 'Senior Java Dev', company: 'Acme Corp', location: 'Ho Chi Minh' }],
      },
      profiles,
    });
    applyFallback({ home, ...plan, blocklist: [], now: '2026-12-04T12:30:00.000Z' });
    assert.equal(existsSync(join(home, evidenceFile)), false);
    assert.equal(existsSync(join(home, orphanFile)), false);
    const updatedRun = JSON.parse(readFileSync(join(home, 'runs', `${runId}.json`), 'utf8'));
    assert.equal(updatedRun.searches[0].evidenceFile, null);
  }

  // pruneFallbackEvidence & pruneSubmissions expire >1 day unread files while keeping fresh unread files
  {
    const home = makeHome(t);
    const oldRunId = '20261202T100000Z';
    const newRunId = '20261210T090000Z';
    const oldFile = `runs/fallback/${oldRunId}-itviec-0.json`;
    const freshFile = `runs/fallback/${newRunId}-itviec-0.json`;
    const staleUnreadFile = `runs/fallback/${newRunId}-itviec-1.json`;
    mkdirSync(join(home, 'runs', 'fallback'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, oldFile), '{}', { mode: 0o600 });
    writeFileSync(join(home, freshFile), '{}', { mode: 0o600 });
    writeFileSync(join(home, staleUnreadFile), '{}', { mode: 0o600 });
    writeFileSync(join(home, 'runs', `${oldRunId}.json`), JSON.stringify({
      kind: 'discover',
      id: oldRunId,
      startedAt: '2026-12-02T10:00:00.000Z',
      finishedAt: '2026-12-02T10:01:00.000Z',
      searches: [{ source: 'itviec', keyword: 'Java', status: 'unrecognised', evidenceFile: oldFile, fallback: null }],
    }), { mode: 0o600 });
    writeFileSync(join(home, 'runs', `${newRunId}.json`), JSON.stringify({
      kind: 'discover',
      id: newRunId,
      startedAt: '2026-12-10T09:00:00.000Z',
      finishedAt: '2026-12-10T09:01:00.000Z',
      searches: [{ source: 'itviec', keyword: 'Java', status: 'unrecognised', evidenceFile: freshFile, fallback: null }],
    }), { mode: 0o600 });

    const pruneRes = pruneSubmissions({ home, appsDoc: { applications: [] }, pendingDoc: { pending: [] }, now: '2026-12-10T12:00:00.000Z' });
    assert.equal(existsSync(join(home, oldFile)), false);
    assert.equal(existsSync(join(home, staleUnreadFile)), false);
    assert.equal(existsSync(join(home, freshFile)), true);
    assert.equal(pruneRes.fallbackRemoved.includes(`${oldRunId}-itviec-0.json`), true);

    // After > 1 day, even the newest run's unread fallback evidence expires
    const expiredRes = pruneFallbackEvidence(home, { now: '2026-12-11T10:00:00.000Z' });
    assert.equal(existsSync(join(home, freshFile)), false);
    assert.deepEqual(expiredRes.removed, [`${newRunId}-itviec-0.json`]);
  }

  // finalizeRun (via runDiscovery) prunes superseded fallback evidence from earlier runs
  {
    const home = makeHome(t);
    updateDocument(home, 'config', (config) => {
      config.browser.signedInAt = '2026-12-09T00:00:00.000Z';
      config.linkedinDetail = { perRun: 0 };
    });
    const oldRunId = '20261209T100000Z';
    const oldEvidence = `runs/fallback/${oldRunId}-itviec-0.json`;
    mkdirSync(join(home, 'runs', 'fallback'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, oldEvidence), '{}', { mode: 0o600 });
    writeFileSync(join(home, 'runs', `${oldRunId}.json`), JSON.stringify({
      kind: 'discover',
      id: oldRunId,
      startedAt: '2026-12-09T10:00:00.000Z',
      finishedAt: '2026-12-09T10:01:00.000Z',
      searches: [{ source: 'itviec', keyword: 'Java', status: 'unrecognised', evidenceFile: oldEvidence, fallback: null }],
    }), { mode: 0o600 });

    const summary = newRunSummary({ startedAt: NOW, pages: 1, headed: false, profileIds: ['mobile'], browser: 'agent-browser' });
    await runDiscovery({
      home,
      summary,
      sources: [{ source: 'linkedin', read: async () => ({ status: 'ok', reason: null, complete: true, closeScope: { profileIds: ['mobile'] } }) }],
      blocklist: [],
      clock: () => new Date(NOW),
    });
    assert.equal(existsSync(join(home, oldEvidence)), false);
  }
});
