import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canonicalValue,
  fingerprint,
  isDirty,
  isLinked,
  isStandardDirty,
  isStandardRemoteBlocked,
  isStandardRemoteRefused,
  isStandardRemoteUnstoreable,
  localFingerprint,
  recordSync,
  standardFingerprint,
  standardRemoteValue,
  syncAnswers,
  unbindSync,
} from '../scripts/lib/answer-sync.mjs';
import { answerQuestion, extractOnboardingAnswers, forgetQuestion, forgetStandardAnswer, listQuestions, listStandardAnswers, questionIdFor, requireJobId, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { collectJobInboxAnswers } from '../scripts/lib/inbox.mjs';
import { skillYearsQuestionId } from '../scripts/lib/sources.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-10T10:00:00.000Z';
const EMAIL = 'User@Example.com';

const UUID_A = '6ed76ce8-4156-4b60-b120-403538bd66cd';
const UUID_B = '11111111-2222-4333-8444-555555555555';
const UUID_C = '22222222-3333-4444-8555-666666666666';
const UUID_D = '33333333-4444-4555-8666-777777777777';

const JOB_A = `lever:${UUID_A}`;
const JOB_B = `lever:${UUID_B}`;
const JOB_C = `lever:${UUID_C}`;
const JOB_D = `lever:${UUID_D}`;

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-answer-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function addLeverJob(home, uuid, location) {
  const id = `lever:${uuid}`;
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[id] = {
      id,
      source: 'lever',
      sourceId: uuid,
      url: `https://jobs.lever.co/ExampleCorp/${uuid}`,
      title: 'Backend Engineer',
      company: 'Example Corp',
      location,
      status: 'new',
    };
  });
  return id;
}

function saveFields(home, jobId, fields) {
  const normalized = fields.map((field, index) => ({
    questionId: questionIdFor(field.label),
    fieldKey: field.fieldKey ?? `q${index + 1}`,
    label: field.label,
    description: '',
    required: true,
    kind: field.kind,
    multiline: field.multiline ?? false,
    options: field.options ?? [],
    block: field.block ?? null,
  }));
  saveForm(home, jobId, {
    source: 'lever',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    fields: normalized,
    standard: [],
    onScreenOnly: [],
  });
  return normalized.map((field) => field.questionId);
}

function page(email, answers, { total = answers.length, hasMore = false } = {}) {
  return { account: { email }, counts: { total, byCategory: {} }, hasMore, answers };
}

function remote(args, { id, updatedAt }) {
  const reuseKey = args.scope === 'global'
    ? 'global'
    : args.scope === 'region'
      ? `region:${args.scopeKey}`
      : args.scope === 'currency'
        ? `currency:${args.scopeKey}`
        : `job:${args.jobId}`;
  return {
    id,
    questionId: args.questionId,
    label: args.label,
    category: args.category,
    kind: args.kind,
    options: args.options,
    value: args.value,
    scope: args.scope,
    scopeKey: args.scopeKey,
    reuseKey,
    source: args.source,
    jobId: args.jobId,
    jobTitle: args.jobTitle,
    createdAt: updatedAt,
    updatedAt,
  };
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input,
    encoding: 'utf8',
  });
}

test('A: the first sync needs --bind and never plans eeo or background answers', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId, genderId, bgId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'What is your gender?', kind: 'single-choice', options: ['Woman', 'Man', 'Prefer not to say'] },
    { label: 'Have you ever been convicted of a criminal offence?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  answerQuestion(home, { questionId: genderId, jobId: JOB_A, value: 'Woman' }, { now: NOW });
  answerQuestion(home, { questionId: bgId, jobId: JOB_A, value: 'No' }, { now: NOW });

  assert.throws(() => syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW }), (err) => err instanceof UserError && /--bind/.test(err.message));
  assert.equal('sync' in readDocument(home, 'questions'), false);

  const bound = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  assert.equal(bound.bound, true);
  assert.equal(bound.account, 'user@example.com');
  assert.equal(bound.localOnly, 2);
  assert.deepEqual(bound.writes, [
    {
      tool: 'save_application_answer',
      args: {
        questionId: authId,
        label: 'Are you legally authorized to work in Canada?',
        category: 'work-authorisation',
        kind: 'yes-no',
        options: ['Yes', 'No'],
        value: 'Yes',
        scope: 'region',
        scopeKey: 'canada',
        source: 'manual',
        jobId: JOB_A,
        jobTitle: 'Backend Engineer',
      },
    },
  ]);

  const before = readFileSync(join(home, 'questions.json'), 'utf8');
  assert.throws(
    () => syncAnswers(home, { pages: [page('other@example.com', [])] }, { now: NOW }),
    (err) => err instanceof UserError && /syncs with user@example\.com/.test(err.message),
  );
  assert.equal(readFileSync(join(home, 'questions.json'), 'utf8'), before);
});

test('B: record links a save, a quiet second sync, and a site edit wins over a local edit', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  const first = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const args = first.writes[0].args;
  const savedRecord = remote(args, { id: 'r1', updatedAt: '2026-12-10 01:00:00' });

  const rec = recordSync(home, { saved: [{ outcome: 'created', answer: savedRecord }] }, { now: NOW });
  assert.equal(rec.linked, 1);

  const quiet = syncAnswers(home, { pages: [page(EMAIL, [savedRecord])] }, { now: NOW });
  assert.equal(quiet.writes.length, 0);
  assert.equal(quiet.pulled.updated, 0);

  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'No' }, { now: NOW });
  const dirty = syncAnswers(home, { pages: [page(EMAIL, [savedRecord])] }, { now: NOW });
  assert.equal(dirty.writes.length, 1);
  assert.equal(dirty.writes[0].args.value, 'No');

  const editedOnSite = {
    ...savedRecord,
    value: 'Yes',
    scope: 'never',
    scopeKey: null,
    reuseKey: `job:${JOB_A}`,
    updatedAt: '2026-12-10 02:00:00',
  };
  const conflict = syncAnswers(home, { pages: [page(EMAIL, [editedOnSite])] }, { now: NOW });
  assert.equal(conflict.pulled.updated, 1);
  assert.equal(conflict.pulled.siteVersionKept.length, 1);
  assert.equal(conflict.writes.length, 0);

  const stored = readDocument(home, 'questions').questions.find((entry) => entry.id === authId).answers[0];
  assert.equal(stored.value, 'Yes');
  assert.equal(stored.scope, 'never');
  assert.equal(stored.region, null);
  assert.equal(stored.savedAt, '2026-12-10T02:00:00.000Z');
  assert.equal(stored.remote.updatedAt, '2026-12-10 02:00:00');
});

test('C: page deletes, kept local changes and local forgets', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId, linkId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'Please share your GitHub profile URL', kind: 'text' },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  answerQuestion(home, { questionId: linkId, jobId: JOB_A, value: 'https://github.com/user-one' }, { now: NOW });

  const plan1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const r1 = remote(plan1.writes.find((w) => w.args.questionId === authId).args, { id: 'r1', updatedAt: '2026-12-10 01:00:00' });
  const r2 = remote(plan1.writes.find((w) => w.args.questionId === linkId).args, { id: 'r2', updatedAt: '2026-12-10 01:00:00' });
  recordSync(home, { saved: [r1, r2] }, { now: NOW });

  answerQuestion(home, { questionId: linkId, jobId: JOB_A, value: 'https://github.com/user-two' }, { now: NOW });
  const afterMissing = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  assert.equal(afterMissing.pulled.removedBySite.some((item) => item.questionId === authId), true);
  assert.equal(afterMissing.pulled.keptLocal.some((item) => item.questionId === linkId), true);
  assert.equal(readDocument(home, 'questions').questions.some((entry) => entry.id === authId), false);
  assert.equal(afterMissing.writes.length, 1);
  assert.equal(afterMissing.writes[0].args.questionId, linkId);
  assert.equal(afterMissing.writes[0].args.value, 'https://github.com/user-two');
  assert.equal(readDocument(home, 'questions').questions.find((entry) => entry.id === linkId).answers[0].remote, undefined);

  const r3 = remote(afterMissing.writes[0].args, { id: 'r3', updatedAt: '2026-12-10 02:00:00' });
  recordSync(home, { saved: [r3] }, { now: NOW });
  forgetQuestion(home, linkId, { now: NOW });

  const delPlan = syncAnswers(home, { pages: [page(EMAIL, [r3])] }, { now: NOW });
  assert.deepEqual(delPlan.writes[0], {
    tool: 'delete_application_answer',
    args: { answerId: 'r3' },
    label: 'Please share your GitHub profile URL',
  });
  const delRec = recordSync(home, { deleted: ['r3'] }, { now: NOW });
  assert.equal(delRec.deletesRecorded, 1);
  assert.deepEqual(readDocument(home, 'questions').sync.tombstones, []);

  answerQuestion(home, { questionId: linkId, jobId: JOB_A, value: 'https://github.com/user-three' }, { now: NOW });
  const plan4 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  const r4 = remote(plan4.writes[0].args, { id: 'r4', updatedAt: '2026-12-10 03:00:00' });
  recordSync(home, { saved: [r4] }, { now: NOW });
  forgetQuestion(home, linkId, { now: NOW });

  const r4Edited = { ...r4, value: 'https://github.com/user-four', updatedAt: '2026-12-10 04:00:00' };
  const restore = syncAnswers(home, { pages: [page(EMAIL, [r4Edited])] }, { now: NOW });
  assert.equal(restore.writes.length, 0);
  const restoredEntry = readDocument(home, 'questions').questions.find((entry) => entry.id === linkId);
  assert.equal(restoredEntry.answers[0].remote.id, 'r4');
  assert.equal(restoredEntry.answers[0].value, 'https://github.com/user-four');
  assert.deepEqual(readDocument(home, 'questions').sync.tombstones, []);
  assert.equal(restore.pulled.siteVersionKept.length, 1);
});

test('D: site-only answers, draftable flags and listing proof', (t) => {
  const home = makeHome(t);
  syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });

  const q1 = 'Why do you want to join Example Corp?';
  const q2 = 'What else should we know?';
  const q3 = 'What are your salary expectations in USD per year?';
  const remoteAnswers = [
    {
      id: 'site-1',
      questionId: questionIdFor(q1),
      label: q1,
      category: 'other',
      kind: 'text',
      options: [],
      value: 'I admire Example Corp and want to build backend systems there.',
      scope: 'never',
      scopeKey: null,
      reuseKey: `job:${JOB_B}`,
      source: 'ai-draft',
      jobId: JOB_B,
      jobTitle: 'Backend Engineer',
      createdAt: '2026-12-10 01:00:00',
      updatedAt: '2026-12-10 01:00:00',
    },
    {
      id: 'site-2',
      questionId: questionIdFor(q2),
      label: q2,
      category: 'other',
      kind: 'text',
      options: [],
      value: 'Available immediately.',
      scope: 'never',
      scopeKey: null,
      reuseKey: `job:${JOB_B}`,
      source: 'manual',
      jobId: JOB_B,
      jobTitle: 'Backend Engineer',
      createdAt: '2026-12-10 01:00:00',
      updatedAt: '2026-12-10 01:00:00',
    },
    {
      id: 'site-3',
      questionId: questionIdFor(q3),
      label: q3,
      category: 'salary',
      kind: 'text',
      options: [],
      value: '120000',
      scope: 'never',
      scopeKey: null,
      reuseKey: `job:${JOB_B}`,
      source: 'ai-draft',
      jobId: JOB_B,
      jobTitle: 'Backend Engineer',
      createdAt: '2026-12-10 01:00:00',
      updatedAt: '2026-12-10 01:00:00',
    },
  ];
  const pulled = syncAnswers(home, { pages: [page(EMAIL, remoteAnswers)] }, { now: NOW });
  assert.equal(pulled.pulled.added, 3);
  const questions = readDocument(home, 'questions').questions;
  assert.equal(questions.find((entry) => entry.id === questionIdFor(q1)).answers[0].draftable, true);
  assert.equal(questions.find((entry) => entry.id === questionIdFor(q2)).answers[0].draftable, false);
  assert.equal(questions.find((entry) => entry.id === questionIdFor(q3)).answers[0].draftable, false);
  assert.equal(questions[0].answers[0].savedAt, '2026-12-10T01:00:00.000Z');
  assert.equal(listQuestions(home).length, 3);

  assert.throws(
    () => syncAnswers(home, { pages: [page(EMAIL, remoteAnswers.slice(0, 2), { total: 3 })] }, { now: NOW }),
    /list them again/,
  );
  assert.throws(
    () => syncAnswers(home, { pages: [page(EMAIL, remoteAnswers.slice(0, 1), { total: 3, hasMore: false }), page(EMAIL, remoteAnswers.slice(1), { total: 3, hasMore: false })] }, { now: NOW }),
    /before the last/,
  );
  assert.throws(
    () => syncAnswers(home, { pages: [page(EMAIL, [remoteAnswers[0], remoteAnswers[0]], { total: 2 })] }, { now: NOW }),
    /list them again/,
  );

  updateDocument(home, 'questions', (doc) => {
    doc.questions[0].answers[0].remote = { id: 'r-bad', updatedAt: '2026-12-10 01:00:00', base: 'x' };
  });
  const eeoRecord = { ...remoteAnswers[0], id: 'r-bad', category: 'eeo' };
  const badRes = syncAnswers(home, { pages: [page(EMAIL, [eeoRecord])] }, { now: NOW });
  assert.equal(badRes.skipped.some((item) => item.answerId === 'r-bad' && /category/.test(item.reason)), true);
  assert.equal(readDocument(home, 'questions').questions[0].answers[0].remote.id, 'r-bad');
});

test('E: max-writes, unsyncable answers and legacy answers', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId, linkId, noticeId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'LinkedIn Profile', kind: 'text' },
    { label: 'What is your notice period?', kind: 'text' },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  answerQuestion(home, { questionId: linkId, jobId: JOB_A, value: 'https://linkedin.com/in/jane' }, { now: NOW });
  answerQuestion(home, { questionId: noticeId, jobId: JOB_A, value: '2 weeks' }, { now: NOW });

  assert.throws(() => syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, maxWrites: 0, now: NOW }), UserError);
  assert.throws(() => syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, maxWrites: 201, now: NOW }), UserError);
  const capped = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, maxWrites: 2, now: NOW });
  assert.equal(capped.writes.length, 2);
  assert.equal(capped.remaining, 1);

  addLeverJob(home, UUID_B, 'Canada');
  const options101 = Array.from({ length: 101 }, (_, index) => `Option ${index + 1}`);
  const [manyId] = saveFields(home, JOB_B, [
    { label: 'Pick one option', kind: 'single-choice', options: options101 },
  ]);
  answerQuestion(home, { questionId: manyId, jobId: JOB_B, value: 'Option 1' }, { now: NOW });

  addLeverJob(home, UUID_C, 'Canada');
  const [eeoLegacyId] = saveFields(home, JOB_C, [
    { label: 'Anything else you would like to share', kind: 'text', multiline: true, block: 'eeoc' },
  ]);
  answerQuestion(home, { questionId: eeoLegacyId, jobId: JOB_C, value: 'Prefer not to say' }, { now: NOW });

  addLeverJob(home, UUID_D, 'Canada');
  const [goneLegacyId] = saveFields(home, JOB_D, [
    { label: 'Do you require visa sponsorship?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: goneLegacyId, jobId: JOB_D, value: 'No' }, { now: NOW });
  rmSync(join(home, 'forms', `lever_${UUID_D}.json`));

  updateDocument(home, 'questions', (doc) => {
    for (const entry of doc.questions) {
      if (entry.id === eeoLegacyId || entry.id === goneLegacyId || entry.id === noticeId) {
        for (const answer of entry.answers) delete answer.category;
      }
      if (entry.id === eeoLegacyId) entry.category = 'other';
    }
  });

  const result = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  assert.equal(result.skipped.some((item) => item.questionId === manyId && item.reason.includes('more than 100 options')), true);
  assert.equal(result.skipped.some((item) => item.questionId === goneLegacyId && item.reason.includes('saved before answer sync existed')), true);
  assert.equal(result.localOnly, 1);
  assert.equal(result.writes.some((item) => item.args.questionId === eeoLegacyId), false);
  assert.equal(result.writes.some((item) => item.args.questionId === noticeId), true);
  assert.equal(readDocument(home, 'questions').questions.find((entry) => entry.id === noticeId).answers[0].category, 'notice');

  const longLabel = 'Which university did you last attend?';
  const longId = questionIdFor(longLabel);
  const longOptions = Array.from({ length: 600 }, (_, index) => `University ${index + 1}`);
  const longJob = addLeverJob(home, '77777777-8888-4999-8aaa-bbbbbbbbbbbb', 'Canada');
  saveForm(home, longJob, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, fields: [{ questionId: longId, fieldKey: 'q1', label: longLabel, description: '', required: true, kind: 'single-choice', multiline: false, options: longOptions, block: null, search: true }], standard: [], onScreenOnly: [] });
  answerQuestion(home, { questionId: longId, jobId: longJob, value: 'University 450' }, { now: NOW });
  const longResult = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  assert.equal(longResult.skipped.some((item) => item.questionId === longId && item.reason.includes('more than 100 options')), true);
  assert.equal(longResult.writes.some((item) => item.args.questionId === longId), false);
});

test('F: a scope change on the page does not duplicate', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  const plan = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const r1 = remote(plan.writes[0].args, { id: 'r1', updatedAt: '2026-12-10 01:00:00' });
  recordSync(home, { saved: [r1] }, { now: NOW });

  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'No', scope: 'never' }, { now: NOW });
  const changed = { ...r1, scope: 'never', scopeKey: null, reuseKey: `job:${JOB_A}`, value: 'Yes', updatedAt: '2026-12-10 02:00:00' };
  const res = syncAnswers(home, { pages: [page(EMAIL, [changed])] }, { now: NOW });
  assert.equal(res.writes.length, 0);
  assert.equal(res.pulled.siteVersionKept.length > 0, true);
  const entry = readDocument(home, 'questions').questions.find((item) => item.id === authId);
  assert.equal(entry.answers.length, 1);
  assert.equal(entry.answers[0].scope, 'never');
  assert.equal(entry.answers[0].value, 'Yes');
  assert.equal(entry.answers[0].remote.id, 'r1');
});

test('G: unbind clears links and tombstones', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId, linkId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'GitHub URL', kind: 'text' },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  answerQuestion(home, { questionId: linkId, jobId: JOB_A, value: 'https://github.com/jane' }, { now: NOW });
  const plan = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const r1 = remote(plan.writes.find((w) => w.args.questionId === authId).args, { id: 'r1', updatedAt: '2026-12-10 01:00:00' });
  const r2 = remote(plan.writes.find((w) => w.args.questionId === linkId).args, { id: 'r2', updatedAt: '2026-12-10 01:00:00' });
  recordSync(home, { saved: [r1, r2] }, { now: NOW });
  forgetQuestion(home, linkId, { now: NOW });

  const unbound = unbindSync(home);
  assert.equal(unbound.unbound, 'user@example.com');
  assert.equal(unbound.linksCleared >= 1, true);
  assert.equal(unbound.tombstonesCleared, 1);
  const doc = readDocument(home, 'questions');
  assert.deepEqual(doc.sync, { accountEmail: null, boundAt: null, lastSyncAt: null, tombstones: [] });
  assert.equal(doc.questions.every((entry) => entry.answers.every((answer) => !('remote' in answer))), true);

  assert.throws(() => syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW }), /--bind/);
});

test('H: CLI question sync, record and unbind', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [authId] = saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: authId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  const input = JSON.stringify({ pages: [page(EMAIL, [])] });

  const noBind = runCli(home, ['question', 'sync'], input);
  assert.equal(noBind.status, 2);
  assert.match(JSON.parse(noBind.stderr).error, /--bind/);

  const bound = runCli(home, ['question', 'sync', '--bind'], input);
  assert.equal(bound.status, 0, bound.stderr);
  const boundOut = JSON.parse(bound.stdout);
  assert.equal(boundOut.writes.length, 1);

  const badMax = runCli(home, ['question', 'sync', '--max-writes', 'abc'], input);
  assert.equal(badMax.status, 2);

  const saved = remote(boundOut.writes[0].args, { id: 'r1', updatedAt: '2026-12-10 01:00:00' });
  const rec = runCli(home, ['question', 'sync', 'record'], JSON.stringify({ saved: [saved] }));
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(JSON.parse(rec.stdout).linked, 1);

  const unb = runCli(home, ['question', 'sync', 'unbind']);
  assert.equal(unb.status, 0, unb.stderr);
  assert.equal(JSON.parse(unb.stdout).unbound, 'user@example.com');
});

test('I: pulling all 6 standard onboarding answers populates standard, resolves forms, and stays quiet on second sync', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Toronto, Ontario, Canada');
  saveFields(home, JOB_A, [
    { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'Will you now or in the future require sponsorship to work in Canada?', kind: 'yes-no', options: ['Yes', 'No'] },
    { label: 'What is your expected salary in USD per year?', kind: 'text' },
    { label: 'What is your notice period?', kind: 'text' },
    { label: 'How many years of work experience do you have?', kind: 'number' },
    { label: 'Are you willing to relocate?', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);

  const onboardingRecords = [
    remote({
      questionId: 'onboarding-work-authorisation',
      label: 'Work authorisation in this country or region',
      category: 'work-authorisation',
      kind: 'yes-no',
      options: ['Yes', 'No'],
      value: 'Yes',
      scope: 'region',
      scopeKey: 'canada',
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-1', updatedAt: '2026-12-10 01:00:00' }),
    remote({
      questionId: 'onboarding-visa-sponsorship',
      label: 'Visa sponsorship requirement in this country or region',
      category: 'work-authorisation',
      kind: 'yes-no',
      options: ['Yes', 'No'],
      value: 'No',
      scope: 'region',
      scopeKey: 'canada',
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-2', updatedAt: '2026-12-10 01:00:00' }),
    remote({
      questionId: 'onboarding-salary',
      label: 'Expected salary',
      category: 'salary',
      kind: 'number',
      options: [],
      value: 125000,
      scope: 'currency',
      scopeKey: 'USD/year',
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-3', updatedAt: '2026-12-10 01:00:00' }),
    remote({
      questionId: 'onboarding-notice-period',
      label: 'Notice period',
      category: 'notice',
      kind: 'text',
      options: [],
      value: '2 weeks',
      scope: 'global',
      scopeKey: null,
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-4', updatedAt: '2026-12-10 01:00:00' }),
    remote({
      questionId: 'onboarding-years-experience',
      label: 'Years of experience',
      category: 'years',
      kind: 'number',
      options: [],
      value: 7,
      scope: 'global',
      scopeKey: null,
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-5', updatedAt: '2026-12-10 01:00:00' }),
    remote({
      questionId: 'onboarding-relocation',
      label: 'Openness to relocation',
      category: 'relocation',
      kind: 'yes-no',
      options: ['Yes', 'No'],
      value: 'Yes',
      scope: 'global',
      scopeKey: null,
      source: 'manual',
      jobId: null,
      jobTitle: null,
    }, { id: 'std-6', updatedAt: '2026-12-10 01:00:00' }),
  ];

  const first = syncAnswers(home, { pages: [page(EMAIL, onboardingRecords)] }, { bind: true, now: NOW });
  assert.equal(first.pulled.added, 6);
  assert.deepEqual(first.writes, []);
  assert.deepEqual(first.skipped, []);

  const listed = listStandardAnswers(home);
  assert.equal(listed.answers.length, 6);
  const resolved = resolveForm(home, JOB_A);
  assert.equal(resolved.counts.standard, 6);
  assert.equal(resolved.questions.find((q) => q.label.includes('expected salary')).answer.value, '125000');

  const second = syncAnswers(home, { pages: [page(EMAIL, onboardingRecords)] }, { now: NOW });
  assert.equal(second.pulled.added, 0);
  assert.equal(second.pulled.updated, 0);
  assert.deepEqual(second.writes, []);
});

test('J: pushing all 6 local standard answers uses exact onboarding-* schema and numeric vs range salary rules', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'United States' }, { now: NOW });
  setStandardAnswer(home, { topic: 'sponsorship', value: 'No', country: 'United States' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '95000', currency: 'USD/year' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '90,000 - 110,000', currency: 'CAD/year' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: 'negotiable', currency: 'EUR/year' }, { now: NOW });
  setStandardAnswer(home, { topic: 'notice', value: '30 days' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 8 }, { now: NOW });
  setStandardAnswer(home, { topic: 'relocation', value: 'No' }, { now: NOW });

  const plan = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  assert.equal(plan.writes.length, 7);
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].currency, 'EUR/year');
  assert.match(plan.skipped[0].reason, /min-max range/i);

  const salaryWrites = plan.writes.filter((w) => w.args.questionId === 'onboarding-salary').map((w) => w.args);
  assert.equal(salaryWrites.length, 2);
  const byId = new Map(plan.writes.map((w) => [w.args.questionId, w.args]));
  assert.deepEqual(byId.get('onboarding-work-authorisation'), {
    questionId: 'onboarding-work-authorisation',
    label: 'Work authorisation in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'Yes',
    scope: 'region',
    scopeKey: 'united states',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(byId.get('onboarding-visa-sponsorship'), {
    questionId: 'onboarding-visa-sponsorship',
    label: 'Visa sponsorship requirement in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'No',
    scope: 'region',
    scopeKey: 'united states',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(salaryWrites.find((w) => w.scopeKey === 'USD/year'), {
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'number',
    options: [],
    value: 95000,
    scope: 'currency',
    scopeKey: 'USD/year',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(salaryWrites.find((w) => w.scopeKey === 'CAD/year'), {
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'text',
    options: [],
    value: '90000-110000',
    scope: 'currency',
    scopeKey: 'CAD/year',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(byId.get('onboarding-notice-period'), {
    questionId: 'onboarding-notice-period',
    label: 'Notice period',
    category: 'notice',
    kind: 'text',
    options: [],
    value: '30 days',
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(byId.get('onboarding-years-experience'), {
    questionId: 'onboarding-years-experience',
    label: 'Years of experience',
    category: 'years',
    kind: 'number',
    options: [],
    value: 8,
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });
  assert.deepEqual(byId.get('onboarding-relocation'), {
    questionId: 'onboarding-relocation',
    label: 'Openness to relocation',
    category: 'relocation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'No',
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  });

  const savedRecords = plan.writes.map((w, idx) => remote(w.args, { id: `std-${idx + 1}`, updatedAt: '2026-12-10 01:00:00' }));
  const rec = recordSync(home, { saved: savedRecords }, { now: NOW });
  assert.equal(rec.linked, 7);
  assert.deepEqual(rec.unmatched, []);

  const quiet = syncAnswers(home, { pages: [page(EMAIL, savedRecords)] }, { now: NOW });
  assert.deepEqual(quiet.writes, []);
  assert.equal(quiet.skipped.length, 1);
  assert.equal(quiet.skipped[0].currency, 'EUR/year');
  assert.equal(readDocument(home, 'questions').standard.find((item) => item.currency === 'CAD/year').value, '90,000 - 110,000');
  assert.equal(readDocument(home, 'questions').standard.find((item) => item.currency === 'EUR/year').value, 'negotiable');
});

test('K: standard-answer edits, site conflicts, site deletes, forgets, unbind, and account mismatch', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 5 }, { now: NOW });
  setStandardAnswer(home, { topic: 'relocation', value: 'Yes' }, { now: NOW });

  const plan1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const rNotice = remote(plan1.writes.find((w) => w.args.questionId === 'onboarding-notice-period').args, { id: 'rn', updatedAt: '2026-12-10 01:00:00' });
  const rYears = remote(plan1.writes.find((w) => w.args.questionId === 'onboarding-years-experience').args, { id: 'ry', updatedAt: '2026-12-10 01:00:00' });
  const rReloc = remote(plan1.writes.find((w) => w.args.questionId === 'onboarding-relocation').args, { id: 'rr', updatedAt: '2026-12-10 01:00:00' });
  recordSync(home, { saved: [rNotice, rYears, rReloc] }, { now: NOW });

  setStandardAnswer(home, { topic: 'notice', value: '4 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  assert.equal(readDocument(home, 'questions').standard.find((item) => item.topic === 'notice').remote.id, 'rn');

  const rNoticeSiteEdit = { ...rNotice, value: '1 month', updatedAt: '2026-12-10 02:00:00' };
  const conflictAndDelete = syncAnswers(home, { pages: [page(EMAIL, [rNoticeSiteEdit, rReloc])] }, { now: NOW });
  assert.equal(conflictAndDelete.pulled.siteVersionKept.some((item) => item.topic === 'notice' && item.previousLocalValue === '4 weeks' && item.siteValue === '1 month'), true);
  assert.equal(conflictAndDelete.pulled.keptLocal.some((item) => item.topic === 'years'), true);
  assert.equal(conflictAndDelete.writes.length, 1);
  assert.equal(conflictAndDelete.writes[0].args.questionId, 'onboarding-years-experience');
  assert.equal(conflictAndDelete.writes[0].args.value, 6);

  const rYearsNew = remote(conflictAndDelete.writes[0].args, { id: 'ry2', updatedAt: '2026-12-10 03:00:00' });
  recordSync(home, { saved: [rYearsNew] }, { now: NOW });

  const siteCleanDelete = syncAnswers(home, { pages: [page(EMAIL, [rNoticeSiteEdit, rYearsNew])] }, { now: NOW });
  assert.equal(siteCleanDelete.pulled.removedBySite.some((item) => item.topic === 'relocation'), true);
  assert.equal(readDocument(home, 'questions').standard.some((item) => item.topic === 'relocation'), false);

  forgetStandardAnswer(home, 'years', null, { now: NOW });
  const delPlan = syncAnswers(home, { pages: [page(EMAIL, [rNoticeSiteEdit, rYearsNew])] }, { now: NOW });
  assert.deepEqual(delPlan.writes, [{ tool: 'delete_application_answer', args: { answerId: 'ry2' }, label: 'Years of experience' }]);
  const delRec = recordSync(home, { deleted: ['ry2'] }, { now: NOW });
  assert.equal(delRec.deletesRecorded, 1);
  assert.deepEqual(readDocument(home, 'questions').sync.tombstones, []);

  forgetStandardAnswer(home, 'notice', null, { now: NOW });
  const rNoticeUpdatedAgain = { ...rNoticeSiteEdit, value: '6 weeks', updatedAt: '2026-12-10 04:00:00' };
  const restored = syncAnswers(home, { pages: [page(EMAIL, [rNoticeUpdatedAgain])] }, { now: NOW });
  assert.deepEqual(restored.writes, []);
  assert.equal(restored.pulled.siteVersionKept.some((item) => item.topic === 'notice'), true);
  assert.equal(readDocument(home, 'questions').standard.find((item) => item.topic === 'notice').value, '6 weeks');

  const snapshotBeforeWrongAccount = readFileSync(join(home, 'questions.json'), 'utf8');
  assert.equal(readDocument(home, 'applications').applications.length, 0);
  assert.throws(
    () => syncAnswers(home, { pages: [page('other@example.com', [])] }, { now: NOW }),
    (err) => err instanceof UserError && /syncs with user@example\.com/.test(err.message),
  );
  assert.equal(readFileSync(join(home, 'questions.json'), 'utf8'), snapshotBeforeWrongAccount);

  const unbound = unbindSync(home);
  assert.equal(unbound.linksCleared, 1);
  assert.equal(readDocument(home, 'questions').standard.every((item) => !('remote' in item) && !('pushBase' in item)), true);
});

test('L: out-of-scope onboarding IDs are ignored, legacy tombstones retired without deletes, and legacy onboarding mirrors pruned', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'questions', (doc) => {
    doc.sync = {
      accountEmail: 'user@example.com',
      boundAt: NOW,
      lastSyncAt: NOW,
      tombstones: [
        { remoteId: 'wt-1', updatedAt: '2026-12-10 01:00:00', questionId: 'onboarding-work-type', forgottenAt: NOW },
        { remoteId: 'pl-1', updatedAt: '2026-12-10 01:00:00', questionId: 'onboarding-preferred-location', forgottenAt: NOW },
      ],
    };
    doc.questions.push({
      id: 'onboarding-notice-period',
      text: 'Notice period',
      normalizedText: 'notice period',
      category: 'notice',
      sensitive: true,
      answers: [{ value: '2 weeks', kind: 'text', options: [], scope: 'global', jobId: JOB_A, region: null, currency: null, source: 'manual', draftable: false, category: 'notice', savedAt: NOW }],
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  const workTypeRec = {
    id: 'wt-1',
    questionId: 'onboarding-work-type',
    label: 'Work type',
    category: 'work-type',
    kind: 'multi-choice',
    options: ['onsite', 'hybrid', 'remote'],
    value: ['remote', 'hybrid'],
    scope: 'global',
    scopeKey: null,
    reuseKey: 'global',
    source: 'manual',
    jobId: null,
    jobTitle: null,
    createdAt: '2026-12-10 01:00:00',
    updatedAt: '2026-12-10 01:00:00',
  };
  const prefLocRec = {
    id: 'pl-1',
    questionId: 'onboarding-preferred-location',
    label: 'Preferred locations',
    category: 'location',
    kind: 'text',
    options: [],
    value: ['Singapore', 'Tokyo'],
    scope: 'global',
    scopeKey: null,
    reuseKey: 'global',
    source: 'manual',
    jobId: null,
    jobTitle: null,
    createdAt: '2026-12-10 01:00:00',
    updatedAt: '2026-12-10 01:00:00',
  };

  const res = syncAnswers(home, { pages: [page(EMAIL, [workTypeRec, prefLocRec])] }, { now: NOW });
  assert.deepEqual(res.writes, []);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.pulled.added, 0);
  const doc = readDocument(home, 'questions');
  assert.deepEqual(doc.questions, []);
  assert.deepEqual(doc.standard, []);
  assert.deepEqual(doc.sync.tombstones, []);
});

test('M: legal-consent checkboxes and legacy consent answers stay strictly local-only, and remote legal records are skipped', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const [consentId, legacyConsentId] = saveFields(home, JOB_A, [
    { label: 'I acknowledge receipt of the Candidate Privacy Notice', kind: 'checkbox' },
    { label: 'GDPR Data Processing Consent', kind: 'yes-no', options: ['Yes', 'No'] },
  ]);
  answerQuestion(home, { questionId: consentId, jobId: JOB_A, value: true }, { now: NOW });
  answerQuestion(home, { questionId: legacyConsentId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  updateDocument(home, 'questions', (doc) => {
    const legacy = doc.questions.find((entry) => entry.id === legacyConsentId);
    delete legacy.answers[0].category;
    legacy.category = 'other';
  });

  const remoteLegal = remote({
    questionId: questionIdFor('I agree to the terms and conditions'),
    label: 'I agree to the terms and conditions',
    category: 'legal',
    kind: 'checkbox',
    options: [],
    value: true,
    scope: 'never',
    scopeKey: null,
    source: 'manual',
    jobId: JOB_A,
    jobTitle: 'Backend Engineer',
  }, { id: 'leg-1', updatedAt: '2026-12-10 01:00:00' });

  const res = syncAnswers(home, { pages: [page(EMAIL, [remoteLegal])] }, { bind: true, now: NOW });
  assert.equal(res.localOnly, 2);
  assert.deepEqual(res.writes, []);
  assert.equal(res.skipped.some((item) => item.answerId === 'leg-1' && /category/.test(item.reason)), true);
  assert.equal(readDocument(home, 'questions').questions.length, 2);
});

test('N: pre-upgrade local standard conflicts preserve recoverable local copies and surface siteVersionKept', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'notice', value: '3 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 4 }, { now: NOW });
  setStandardAnswer(home, { topic: 'relocation', value: 'No' }, { now: NOW });

  const remoteNotice = remote({
    questionId: 'onboarding-notice-period',
    label: 'Notice period',
    category: 'notice',
    kind: 'text',
    options: [],
    value: '1 month',
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'rn-1', updatedAt: '2026-12-10 01:00:00' });

  const res = syncAnswers(home, { pages: [page(EMAIL, [remoteNotice])] }, { bind: true, now: NOW });
  assert.equal(res.pulled.updated, 1);
  assert.equal(res.pulled.siteVersionKept.length, 1);
  assert.deepEqual(res.pulled.siteVersionKept[0], {
    questionId: 'onboarding-notice-period',
    label: 'Notice period',
    topic: 'notice',
    previousLocalValue: '3 weeks',
    siteValue: '1 month',
  });
  assert.equal(res.writes.length, 2);

  const doc = readDocument(home, 'questions');
  assert.equal(doc.standard.find((item) => item.topic === 'notice').value, '1 month');
  assert.equal(doc.sync.preservedLocalStandard.length, 1);
  assert.deepEqual(doc.sync.preservedLocalStandard[0], {
    topic: 'notice',
    country: null,
    currency: null,
    value: '3 weeks',
    savedAt: NOW,
    replacedAt: NOW,
    remoteId: 'rn-1',
  });
});

test('O: skipped/unsupported remote standard records reserve their slots against local saves and deletes', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'years', value: 5 }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '95000', currency: 'USD/year' }, { now: NOW });

  const badYears = remote({
    questionId: 'onboarding-years-experience',
    label: 'Years of experience',
    category: 'years',
    kind: 'number',
    options: [],
    value: 99,
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'bad-y', updatedAt: '2026-12-10 01:00:00' });
  const badCurr = remote({
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'number',
    options: [],
    value: 50000,
    scope: 'currency',
    scopeKey: 'THB/month',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'bad-c', updatedAt: '2026-12-10 01:00:00' });
  const badRegion = remote({
    questionId: 'onboarding-work-authorisation',
    label: 'Work authorisation in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'Yes',
    scope: 'region',
    scopeKey: 'eu',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'bad-r', updatedAt: '2026-12-10 01:00:00' });
  const badSalaryKind = remote({
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'text',
    options: [],
    value: '90,000 - 110,000',
    scope: 'currency',
    scopeKey: 'USD/year',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'bad-s', updatedAt: '2026-12-10 01:00:00' });

  const res = syncAnswers(home, { pages: [page(EMAIL, [badYears, badCurr, badRegion, badSalaryKind])] }, { bind: true, now: NOW });
  assert.deepEqual(res.writes, []);
  assert.equal(res.skipped.some((item) => item.answerId === 'bad-y'), true);
  assert.equal(res.skipped.some((item) => item.answerId === 'bad-c'), true);
  assert.equal(res.skipped.some((item) => item.answerId === 'bad-r'), true);
  assert.equal(res.skipped.some((item) => item.answerId === 'bad-s'), true);
  assert.equal(res.skipped.some((item) => item.topic === 'years' && /already has an answer/.test(item.reason)), true);
  assert.equal(res.skipped.some((item) => item.topic === 'salary' && /already has an answer/.test(item.reason)), true);
  assert.equal(readDocument(home, 'questions').standard.length, 2);
});

test('P: region aliases pick newest on pull, preserve linked alias and localized labels on push, and switch cleanly on forget', (t) => {
  const home = makeHome(t);
  const rNew = remote({
    questionId: 'onboarding-work-authorisation',
    label: 'Quyền làm việc tại quốc gia hoặc khu vực này',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'Yes',
    scope: 'region',
    scopeKey: 'united states',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'us-new', updatedAt: '2026-12-10 02:00:00' });
  const rOld = remote({
    questionId: 'onboarding-work-authorisation',
    label: 'Work authorisation in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: ['Yes', 'No'],
    value: 'No',
    scope: 'region',
    scopeKey: 'us',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'us-old', updatedAt: '2026-12-10 01:00:00' });

  const freshPull = syncAnswers(home, { pages: [page(EMAIL, [rOld, rNew])] }, { bind: true, now: NOW });
  assert.equal(freshPull.pulled.added, 1);
  assert.deepEqual(freshPull.writes, []);
  assert.equal(freshPull.skipped.length, 1);
  assert.equal(freshPull.skipped[0].answerId, 'us-old');
  const linkedEntry = readDocument(home, 'questions').standard.find((item) => item.country === 'US');
  assert.equal(linkedEntry.value, 'Yes');
  assert.equal(linkedEntry.remote.id, 'us-new');
  assert.equal(linkedEntry.remote.scopeKey, 'united states');

  setStandardAnswer(home, { topic: 'work-authorisation', value: 'No', country: 'US' }, { now: NOW });
  const localizedPush = syncAnswers(home, { pages: [page(EMAIL, [rOld, rNew])] }, { now: NOW });
  assert.equal(localizedPush.writes.length, 1);
  assert.equal(localizedPush.writes[0].args.label, 'Quyền làm việc tại quốc gia hoặc khu vực này');
  assert.equal(localizedPush.writes[0].args.scopeKey, 'united states');

  const home2 = makeHome(t);
  updateDocument(home2, 'questions', (doc) => {
    doc.sync = { accountEmail: 'user@example.com', boundAt: NOW, lastSyncAt: NOW, tombstones: [] };
    doc.standard = [{
      topic: 'work-authorisation',
      value: 'No',
      country: 'US',
      currency: null,
      savedAt: NOW,
      remote: {
        id: 'us-old',
        updatedAt: '2026-12-10 01:00:00',
        base: JSON.stringify(['No', 'region', 'us', 'manual']),
        scopeKey: 'us',
        label: 'Work authorisation in this country or region',
      },
    }];
  });
  setStandardAnswer(home2, { topic: 'work-authorisation', value: 'Yes', country: 'US' }, { now: NOW });
  const aliasUpdate = syncAnswers(home2, { pages: [page(EMAIL, [rNew, rOld])] }, { now: NOW });
  assert.equal(aliasUpdate.writes.length, 1);
  assert.equal(aliasUpdate.writes[0].args.scopeKey, 'us');
  assert.equal(aliasUpdate.skipped.some((item) => item.answerId === 'us-new'), true);
  const rOldUpdated = remote(aliasUpdate.writes[0].args, { id: 'us-old', updatedAt: '2026-12-10 03:00:00' });
  recordSync(home2, { saved: [rOldUpdated] }, { now: NOW });

  forgetStandardAnswer(home2, 'work-authorisation', 'US', { now: NOW });
  const delAndSwitch = syncAnswers(home2, { pages: [page(EMAIL, [rNew, rOldUpdated])] }, { now: NOW });
  assert.deepEqual(delAndSwitch.writes, [{ tool: 'delete_application_answer', args: { answerId: 'us-old' }, label: 'Work authorisation in this country or region' }]);
  recordSync(home2, { deleted: ['us-old'] }, { now: NOW });

  const afterDeleted = syncAnswers(home2, { pages: [page(EMAIL, [rNew])] }, { now: NOW });
  assert.deepEqual(afterDeleted.writes, []);
  const switched = readDocument(home2, 'questions').standard.find((item) => item.country === 'US');
  assert.equal(switched.remote.id, 'us-new');
  assert.equal(switched.remote.scopeKey, 'united states');
});

test('Q: shared fingerprint, canonicalValue, standardRemoteValue and dirty-check helpers', () => {
  assert.equal(canonicalValue('text', ' \u200BHello\uFEFF\nWorld  '), 'Hello\nWorld');
  assert.equal(canonicalValue('yes-no', ' Yes\r\n '), 'Yes');
  assert.equal(canonicalValue('single-choice', ' Option\nA\u200D '), 'Option A');
  assert.deepEqual(canonicalValue('multi-choice', [' One\n1 ', 'Two\u200B', 3]), ['One 1', 'Two', 3]);
  assert.equal(canonicalValue('number', 42), 42);

  assert.equal(
    fingerprint('text', ' \u200BHello  ', 'global', undefined, 'manual'),
    '["Hello","global",null,"manual"]',
  );
  assert.equal(
    fingerprint('yes-no', 'Yes\n', 'region', 'canada', 'ai-draft'),
    '["Yes","region","canada","ai-draft"]',
  );
  assert.equal(
    fingerprint('single-choice', 'Remote\r\nOnly', 'never', null, 'other'),
    '["Remote Only","never",null,"manual"]',
  );
  assert.equal(
    fingerprint('multi-choice', ['A\nB', 'C'], 'never', null, 'manual'),
    '[["A B","C"],"never",null,"manual"]',
  );
  assert.equal(
    fingerprint('number', 120000, 'currency', 'USD/year', 'manual'),
    '[120000,"currency","USD/year","manual"]',
  );

  assert.equal(
    localFingerprint({ kind: 'text', value: ' 2 weeks ', scope: 'global', source: 'manual' }),
    '["2 weeks","global",null,"manual"]',
  );
  assert.equal(
    localFingerprint({ kind: 'yes-no', value: 'Yes', scope: 'region', region: 'canada', source: 'ai-draft' }),
    '["Yes","region","canada","ai-draft"]',
  );
  assert.equal(
    localFingerprint({ kind: 'yes-no', value: 'Yes', scope: 'region', region: null, source: 'manual' }),
    '["Yes","never",null,"manual"]',
  );
  assert.equal(
    localFingerprint({ kind: 'number', value: 120000, scope: 'currency', currency: 'USD/year', source: 'manual' }),
    '[120000,"currency","USD/year","manual"]',
  );
  assert.equal(
    localFingerprint({ kind: 'number', value: 120000, scope: 'currency', currency: null, source: 'manual' }),
    '[120000,"never",null,"manual"]',
  );
  assert.equal(
    localFingerprint({ kind: 'text', value: 'note', scope: 'never', source: 'manual' }),
    '["note","never",null,"manual"]',
  );

  for (const unlinked of [
    null,
    undefined,
    {},
    { remote: null },
    { remote: {} },
    { remote: { id: 123, base: 'x' } },
    { remote: { id: '', base: 'x' } },
  ]) {
    assert.equal(isLinked(unlinked), false);
    assert.equal(isDirty(unlinked), true);
    assert.equal(isStandardDirty(unlinked), true);
  }

  const cleanAnswer = {
    kind: 'text',
    value: '2 weeks',
    scope: 'global',
    source: 'manual',
    remote: { id: 'r1', base: '["2 weeks","global",null,"manual"]' },
  };
  assert.equal(isLinked(cleanAnswer), true);
  assert.equal(isDirty(cleanAnswer), false);
  assert.equal(isDirty({ ...cleanAnswer, value: '1 month' }), true);
  assert.equal(isDirty({ ...cleanAnswer, remote: { id: 'r1', base: 'mismatch' } }), true);

  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: ' 125000 ' }), { ok: true, kind: 'number', value: 125000 });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: 125000 }), { ok: true, kind: 'number', value: 125000 });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '2000-2500' }), { ok: true, kind: 'text', value: '2000-2500' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '2000 - 2500' }), { ok: true, kind: 'text', value: '2000-2500' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '2000–2500' }), { ok: true, kind: 'text', value: '2000-2500' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '2000 to 2500' }), { ok: true, kind: 'text', value: '2000-2500' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '90,000 - 110,000' }), { ok: true, kind: 'text', value: '90000-110000' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '0-2500' }), { ok: true, kind: 'text', value: '0-2500' });
  assert.deepEqual(standardRemoteValue({ topic: 'salary', value: '2000.5-2500.75' }), { ok: true, kind: 'text', value: '2000.5-2500.75' });
  for (const rejected of [
    'negotiable',
    '100k - 120k',
    '$2000-$2500',
    '2500-2000',
    '2000-2000',
    '2000-1000000001',
    '1000000000.0000000000000001',
  ]) {
    assert.equal(standardRemoteValue({ topic: 'salary', value: rejected }).ok, false, `expected ${rejected} to stay local`);
  }
  assert.equal(standardRemoteValue({ topic: 'unknown-topic', value: 'x' }).ok, false);

  assert.equal(
    standardFingerprint({ topic: 'salary', value: ' 125000 ', currency: 'USD/year' }),
    '[125000,"currency","USD/year","manual"]',
  );
  assert.equal(
    standardFingerprint({ topic: 'salary', value: '90,000 - 110,000', currency: 'USD/year' }),
    '["90000-110000","currency","USD/year","manual"]',
  );
  assert.equal(
    standardFingerprint({ topic: 'salary', value: '2000 to 2500', currency: 'USD/month' }),
    '["2000-2500","currency","USD/month","manual"]',
  );
  assert.equal(standardFingerprint({ topic: 'salary', value: '100k - 120k', currency: 'USD/year' }), null);
  assert.equal(standardFingerprint({ topic: 'unknown-topic', value: 'x' }), null);

  assert.equal(
    standardFingerprint({ topic: 'work-authorisation', value: ' Yes\n', country: 'US' }),
    '["Yes","region","united states","manual"]',
  );
  assert.equal(
    standardFingerprint({ topic: 'work-authorisation', value: 'Yes', country: 'US', remote: { id: 'std-1', scopeKey: 'us' } }),
    '["Yes","region","us","manual"]',
  );

  const cleanStandard = {
    topic: 'work-authorisation',
    value: 'Yes',
    country: 'US',
    remote: {
      id: 'std-1',
      scopeKey: 'us',
      base: '["Yes","region","us","manual"]',
    },
  };
  assert.equal(isLinked(cleanStandard), true);
  assert.equal(isStandardDirty(cleanStandard), false);
  assert.equal(isStandardDirty({ ...cleanStandard, value: 'No' }), true);
  assert.equal(isStandardDirty({ ...cleanStandard, remote: { ...cleanStandard.remote, base: 'mismatch' } }), true);
});

test('R: two-way canonical salary range sync, extractOnboardingAnswers, strict rejection, and pending tombstone safety', (t) => {
  const home = makeHome(t);
  const canonicalRemote = remote({
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'text',
    options: [],
    value: '2000-2500',
    scope: 'currency',
    scopeKey: 'USD/month',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'sal-canon', updatedAt: '2026-12-10 01:00:00' });

  const extracted = extractOnboardingAnswers([page(EMAIL, [canonicalRemote])], { accountEmail: EMAIL });
  assert.deepEqual(extracted.standardSuggestions, [{ topic: 'salary', value: '2000-2500', currency: 'USD/month' }]);
  assert.deepEqual(extracted.skipped, []);

  const pulled = syncAnswers(home, { pages: [page(EMAIL, [canonicalRemote])] }, { bind: true, now: NOW });
  assert.equal(pulled.pulled.added, 1);
  assert.deepEqual(pulled.writes, []);
  const savedLocal = readDocument(home, 'questions').standard.find((item) => item.currency === 'USD/month');
  assert.equal(savedLocal.value, '2000-2500');
  assert.equal(savedLocal.remote.id, 'sal-canon');

  const quiet = syncAnswers(home, { pages: [page(EMAIL, [canonicalRemote])] }, { now: NOW });
  assert.deepEqual(quiet.writes, []);

  const home2 = makeHome(t);
  setStandardAnswer(home2, { topic: 'salary', value: '3000', currency: 'USD/month' }, { now: NOW });
  const badRemote = (id, value, { options = [], currency = 'USD/month', updatedAt = '2026-12-10 01:00:00' } = {}) => remote({
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'text',
    options,
    value,
    scope: 'currency',
    scopeKey: currency,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id, updatedAt });

  const badCases = [
    badRemote('bad-pad', ' 2000-2500 ', { currency: 'USD/month' }),
    badRemote('bad-space', '2000 - 2500', { currency: 'CAD/year' }),
    badRemote('bad-comma', '90,000 - 110,000', { currency: 'GBP/year' }),
    badRemote('bad-note', 'negotiable', { currency: 'EUR/year' }),
    badRemote('bad-rev', '2500-2000', { currency: 'AUD/year' }),
    badRemote('bad-eq', '2000-2000', { currency: 'NZD/year' }),
    badRemote('bad-oob', '2000-1000000001', { currency: 'SGD/month' }),
    badRemote('bad-opts', '2000-2500', { options: ['2000-2500'], currency: 'JPY/year' }),
  ];

  const strictPlan = syncAnswers(home2, { pages: [page(EMAIL, badCases)] }, { bind: true, now: NOW });
  assert.deepEqual(strictPlan.writes, []);
  for (const r of badCases) {
    assert.equal(strictPlan.skipped.some((s) => s.answerId === r.id), true, `expected ${r.id} skipped`);
  }
  const usdEntry = readDocument(home2, 'questions').standard.find((item) => item.currency === 'USD/month');
  assert.equal(isStandardRemoteBlocked(usdEntry), true);

  // Linked record with unchanged timestamp that turns invalid remotely, plus pending tombstone for invalid record: neither accepted nor deleted.
  const home3 = makeHome(t);
  setStandardAnswer(home3, { topic: 'salary', value: '2000', currency: 'USD/month' }, { now: NOW });
  setStandardAnswer(home3, { topic: 'salary', value: '3000', currency: 'CAD/year' }, { now: NOW });
  const initialPlan = syncAnswers(home3, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const initialRecords = initialPlan.writes.map((w, idx) => remote(w.args, { id: `init-${idx + 1}`, updatedAt: '2026-12-10 01:00:00' }));
  recordSync(home3, { saved: initialRecords }, { now: NOW });
  forgetStandardAnswer(home3, 'salary', 'CAD/year', { now: NOW });

  const mutatedUnchangedTimestamp = [
    { ...initialRecords[0], kind: 'text', value: ' 2000-2500 ' },
    { ...initialRecords[1], kind: 'text', value: 'negotiable' },
  ];
  const guarded = syncAnswers(home3, { pages: [page(EMAIL, mutatedUnchangedTimestamp)] }, { now: NOW });
  assert.deepEqual(guarded.writes, []);
  assert.equal(guarded.skipped.some((s) => s.answerId === 'init-1'), true);
  assert.equal(guarded.skipped.some((s) => s.answerId === 'init-2'), true);
  assert.equal(readDocument(home3, 'questions').sync.tombstones.some((stone) => stone.remoteId === 'init-2'), true);
});

test('S: switching single <-> range updates the same record without duplicating or touching other currencies', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '2000', currency: 'USD/month' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '50000000', currency: 'VND/month' }, { now: NOW });

  const p1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  const r1 = p1.writes.map((w, idx) => remote(w.args, { id: `s-${idx + 1}`, updatedAt: '2026-12-10 01:00:00' }));
  recordSync(home, { saved: r1 }, { now: NOW });
  const usdId = readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month').remote.id;

  // Local single -> range
  setStandardAnswer(home, { topic: 'salary', value: '2000 - 2500', currency: 'USD/month' }, { now: NOW });
  const p2 = syncAnswers(home, { pages: [page(EMAIL, r1)] }, { now: NOW });
  assert.equal(p2.writes.length, 1);
  assert.equal(p2.writes[0].args.kind, 'text');
  assert.equal(p2.writes[0].args.value, '2000-2500');
  const r2Usd = remote(p2.writes[0].args, { id: usdId, updatedAt: '2026-12-10 02:00:00' });
  const rec2 = recordSync(home, { saved: [r2Usd] }, { now: NOW });
  assert.equal(rec2.linked, 1);
  assert.equal(readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month').remote.id, usdId);

  // Site range -> single
  const r3Usd = { ...r2Usd, kind: 'number', value: 2300, updatedAt: '2026-12-10 03:00:00' };
  const p3 = syncAnswers(home, { pages: [page(EMAIL, [r3Usd, r1[1]])] }, { now: NOW });
  assert.equal(p3.pulled.updated, 1);
  assert.deepEqual(p3.writes, []);
  const afterSite = readDocument(home, 'questions').standard;
  assert.equal(afterSite.length, 2);
  assert.equal(afterSite.find((i) => i.currency === 'USD/month').value, '2300');
  assert.equal(afterSite.find((i) => i.currency === 'USD/month').remote.id, usdId);
  assert.equal(afterSite.find((i) => i.currency === 'VND/month').value, '50000000');
});

test('T: live-site refusal verifies pushBase, notifies once, avoids max-writes starvation, and recovers across currencies', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '2000-2500', currency: 'USD/month' }, { now: NOW });
  setStandardAnswer(home, { topic: 'salary', value: '90000-110000', currency: 'CAD/year' }, { now: NOW });

  const p1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  assert.equal(p1.writes.length, 2);

  // Mismatched refusal value and currency go to unmatched without mutating state
  const badRefusal = recordSync(home, {
    refused: [
      { questionId: 'onboarding-salary', scopeKey: 'USD/month', value: '2100-2600' },
      { questionId: 'onboarding-salary', scopeKey: 'EUR/year', value: '50000-60000' },
    ],
  }, { now: NOW });
  assert.equal(badRefusal.unmatched.length, 2);
  assert.equal(badRefusal.salaryRangeFallback, undefined);

  // Valid refusal for USD/month notifies once, keeps range local, clears pushBase
  const ref1 = recordSync(home, {
    refused: [{ questionId: 'onboarding-salary', scopeKey: 'USD/month', value: '2000-2500' }],
  }, { now: NOW });
  assert.deepEqual(ref1.unmatched, []);
  assert.equal(ref1.salaryRangeFallback.shouldNotify, true);
  assert.deepEqual(ref1.salaryRangeFallback.refused, ['USD/month']);
  assert.match(ref1.salaryRangeFallback.message, /CVBuilderKit does not accept salary ranges yet/i);
  const usdAfterRef1 = readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month');
  assert.equal(usdAfterRef1.value, '2000-2500');
  assert.equal(usdAfterRef1.pushBase, undefined);
  assert.equal(isStandardRemoteRefused(usdAfterRef1), true);

  // Replay without a fresh sync/pushBase goes to unmatched
  const replay = recordSync(home, {
    refused: [{ questionId: 'onboarding-salary', scopeKey: 'USD/month', value: '2000-2500' }],
  }, { now: NOW });
  assert.equal(replay.unmatched.length, 1);

  // Add an ordinary write (notice) and check maxWrites=1 schedules notice BEFORE previously refused USD/month
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  const capped = syncAnswers(home, { pages: [page(EMAIL, [])] }, { maxWrites: 1, now: NOW });
  assert.equal(capped.writes.length, 1);
  assert.equal(capped.writes[0].args.scopeKey, 'CAD/year');
  assert.equal(capped.remaining, 2);

  // Full plan orders notice and CAD/year before previously refused USD/month
  const full = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  assert.equal(full.writes.length, 3);
  assert.equal(full.writes[2].args.scopeKey, 'USD/month');

  // If user edits USD/month locally after sync set pushBase, stale refusal for old value goes to unmatched
  setStandardAnswer(home, { topic: 'salary', value: '2200-2800', currency: 'USD/month' }, { now: NOW });
  const staleAfterEdit = recordSync(home, {
    refused: [{ questionId: 'onboarding-salary', scopeKey: 'USD/month', value: '2000-2500' }],
  }, { now: NOW });
  assert.equal(staleAfterEdit.unmatched.length, 1);

  // Refusing CAD/year while notice is already recorded sets shouldNotify: false
  const ref2 = recordSync(home, {
    refused: [{ questionId: 'onboarding-salary', scopeKey: 'CAD/year', value: '90000-110000' }],
  }, { now: NOW });
  assert.equal(ref2.salaryRangeFallback.shouldNotify, false);
  assert.equal(ref2.salaryRangeFallback.message, null);

  // Push again and refuse USD/month (2200-2800) so both currencies are refused
  syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  const ref3 = recordSync(home, {
    refused: [{ questionId: 'onboarding-salary', scopeKey: 'USD/month', value: '2200-2800' }],
  }, { now: NOW });
  assert.equal(ref3.salaryRangeFallback.shouldNotify, false);

  // Succeeding USD/month clears its remoteRefused, keeps salaryRangeRefusedNoticedAt while CAD/year is still refused
  const pRecover1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  const usdWrite = pRecover1.writes.find((w) => w.args.scopeKey === 'USD/month');
  recordSync(home, { saved: [remote(usdWrite.args, { id: 'usd-ok', updatedAt: '2026-12-10 04:00:00' })] }, { now: NOW });
  assert.equal(isStandardRemoteRefused(readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month')), false);
  assert.notEqual(readDocument(home, 'questions').sync.salaryRangeRefusedNoticedAt, null);

  // Succeeding CAD/year clears salaryRangeRefusedNoticedAt too
  const cadWrite = pRecover1.writes.find((w) => w.args.scopeKey === 'CAD/year');
  recordSync(home, { saved: [remote(cadWrite.args, { id: 'cad-ok', updatedAt: '2026-12-10 04:00:00' })] }, { now: NOW });
  assert.equal(readDocument(home, 'questions').sync.salaryRangeRefusedNoticedAt, null);

  // unbindSync clears remoteRefused and remoteBlocked
  setStandardAnswer(home, { topic: 'salary', value: '3000-3500', currency: 'GBP/year' }, { now: NOW });
  syncAnswers(home, { pages: [page(EMAIL, [remote(usdWrite.args, { id: 'usd-ok', updatedAt: '2026-12-10 04:00:00' }), remote(cadWrite.args, { id: 'cad-ok', updatedAt: '2026-12-10 04:00:00' })])] }, { now: NOW });
  recordSync(home, { refused: [{ questionId: 'onboarding-salary', scopeKey: 'GBP/year', value: '3000-3500' }] }, { now: NOW });
  assert.equal(isStandardRemoteRefused(readDocument(home, 'questions').standard.find((i) => i.currency === 'GBP/year')), true);
  unbindSync(home);
  const gbpAfterUnbind = readDocument(home, 'questions').standard.find((i) => i.currency === 'GBP/year');
  assert.equal(gbpAfterUnbind.remoteRefused, undefined);
  assert.equal(gbpAfterUnbind.remoteBlocked, undefined);
});

test('U: blocked-slot tracking marks remoteBlocked on reserved custom text and clears when resolved', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'salary', value: '2000-2500', currency: 'USD/month' }, { now: NOW });

  const customSlot = remote({
    questionId: 'onboarding-salary',
    label: 'Expected salary',
    category: 'salary',
    kind: 'text',
    options: [],
    value: 'negotiable',
    scope: 'currency',
    scopeKey: 'USD/month',
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'sal-custom', updatedAt: '2026-12-10 01:00:00' });

  const blockedPlan = syncAnswers(home, { pages: [page(EMAIL, [customSlot])] }, { bind: true, now: NOW });
  assert.deepEqual(blockedPlan.writes, []);
  const entry = readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month');
  assert.equal(isStandardRemoteBlocked(entry), true);
  assert.equal(isStandardRemoteUnstoreable(entry), true);

  // Removing the custom remote record clears remoteBlocked and allows pushing
  const unblockedPlan = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  assert.equal(unblockedPlan.writes.length, 1);
  const clearedEntry = readDocument(home, 'questions').standard.find((i) => i.currency === 'USD/month');
  assert.equal(isStandardRemoteBlocked(clearedEntry), false);
  assert.equal(isStandardRemoteUnstoreable(clearedEntry), false);
});

test('V: two-way skill-years sync, site edits/deletes, local forgets, and unbind', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'skill-years', skill: 'C++', value: 5 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'React Native', value: 3.5 }, { now: NOW });

  const cppQid = skillYearsQuestionId('c++');
  const rnQid = skillYearsQuestionId('react native');
  assert.match(cppQid, /^skill-years-[a-z0-9-]+-[0-9a-f]{8}$/);
  assert.match(rnQid, /^skill-years-[a-z0-9-]+-[0-9a-f]{8}$/);
  assert.notEqual(cppQid, rnQid);

  const p1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  assert.equal(p1.writes.length, 2);
  for (const w of p1.writes) {
    assert.equal(w.tool, 'save_application_answer');
    assert.equal(w.args.category, 'years');
    assert.equal(w.args.kind, 'number');
    assert.equal(w.args.scope, 'global');
    assert.equal(w.args.scopeKey, null);
    assert.deepEqual(w.args.options, []);
    assert.equal(w.args.jobId, null);
    assert.equal(w.args.jobTitle, null);
  }
  assert.equal(p1.writes.find((w) => w.args.questionId === cppQid).args.label, 'Years of experience with C++');
  assert.equal(p1.writes.find((w) => w.args.questionId === cppQid).args.value, 5);
  assert.equal(p1.writes.find((w) => w.args.questionId === rnQid).args.label, 'Years of experience with React Native');
  assert.equal(p1.writes.find((w) => w.args.questionId === rnQid).args.value, 3.5);

  const r1 = p1.writes.map((w, idx) => remote(w.args, { id: `sy-${idx + 1}`, updatedAt: '2026-12-10 01:00:00' }));
  const rec1 = recordSync(home, { saved: r1 }, { now: NOW });
  assert.equal(rec1.linked, 2);
  assert.deepEqual(rec1.unmatched, []);

  // Second sync is quiet
  const p2 = syncAnswers(home, { pages: [page(EMAIL, r1)] }, { now: NOW });
  assert.deepEqual(p2.writes, []);

  // Fresh home pulls both into doc.standard and resolves EN/VI forms
  const freshHome = makeHome(t);
  addLeverJob(freshHome, UUID_A, 'Remote, Canada');
  const pulled = syncAnswers(freshHome, { pages: [page(EMAIL, r1)] }, { bind: true, now: NOW });
  assert.equal(pulled.pulled.added, 2);
  assert.deepEqual(pulled.writes, []);
  const freshStandard = readDocument(freshHome, 'questions').standard;
  assert.equal(freshStandard.find((s) => s.skillKey === 'c++').value, 5);
  assert.equal(freshStandard.find((s) => s.skillKey === 'react native').value, 3.5);

  const cppLabel = 'Bạn có bao nhiêu năm kinh nghiệm với C++?';
  const rnLabel = 'How many years of experience do you have with React Native?';
  saveForm(freshHome, JOB_A, {
    source: 'lever',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    fields: [
      { questionId: questionIdFor(cppLabel), fieldKey: 'k1', label: cppLabel, description: '', required: true, kind: 'text', multiline: false, options: [] },
      { questionId: questionIdFor(rnLabel), fieldKey: 'k2', label: rnLabel, description: '', required: true, kind: 'number', multiline: false, options: [] },
    ],
    standard: [],
    onScreenOnly: [],
  });
  const resolved = resolveForm(freshHome, JOB_A);
  assert.equal(resolved.questions[0].answer.value, 5);
  assert.equal(resolved.questions[0].answer.origin, 'standard-answer');
  assert.equal(resolved.questions[1].answer.value, 3.5);

  // Site edit wins over local edit
  setStandardAnswer(home, { topic: 'skill-years', skill: 'C++', value: 6 }, { now: NOW });
  const r1Edited = r1.map((rec) => (rec.questionId === cppQid ? { ...rec, value: 7, updatedAt: '2026-12-10 02:00:00' } : rec));
  const p3 = syncAnswers(home, { pages: [page(EMAIL, r1Edited)] }, { now: NOW });
  assert.equal(p3.pulled.updated, 1);
  assert.equal(p3.pulled.siteVersionKept.length, 1);
  assert.equal(readDocument(home, 'questions').standard.find((s) => s.skillKey === 'c++').value, 7);

  // Site delete removes clean local entry; local forget tombstones and deletes remote record
  const rnOnly = r1Edited.filter((rec) => rec.questionId === rnQid);
  const p4 = syncAnswers(home, { pages: [page(EMAIL, rnOnly)] }, { now: NOW });
  assert.equal(p4.pulled.removedBySite.length, 1);
  assert.equal(readDocument(home, 'questions').standard.some((s) => s.skillKey === 'c++'), false);

  forgetStandardAnswer(home, 'skill-years', 'React Native', { now: NOW });
  const p5 = syncAnswers(home, { pages: [page(EMAIL, rnOnly)] }, { now: NOW });
  assert.equal(p5.writes.length, 1);
  assert.equal(p5.writes[0].tool, 'delete_application_answer');
  assert.equal(p5.writes[0].args.answerId, rnOnly[0].id);
  recordSync(home, { deleted: [rnOnly[0].id] }, { now: NOW });

  // Re-add and verify unbind clears links
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Go', value: 4 }, { now: NOW });
  const p6 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { now: NOW });
  const goRec = remote(p6.writes[0].args, { id: 'sy-go', updatedAt: '2026-12-10 03:00:00' });
  recordSync(home, { saved: [goRec] }, { now: NOW });
  const unbound = unbindSync(home);
  assert.equal(unbound.linksCleared, 1);
  assert.equal(readDocument(home, 'questions').standard.find((s) => s.skillKey === 'go').remote, undefined);
});

test('W: strict rejection of tampered skill-years records and extractOnboardingAnswers', (t) => {
  const home = makeHome(t);
  const kotlinQid = skillYearsQuestionId('kotlin');
  const goQid = skillYearsQuestionId('go');
  const rustQid = skillYearsQuestionId('rust');
  const dartQid = skillYearsQuestionId('dart');
  const swiftQid = skillYearsQuestionId('swift');

  setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 4 }, { now: NOW });

  const goodRemote = remote({
    questionId: kotlinQid,
    label: 'Years of experience with Kotlin',
    category: 'years',
    kind: 'number',
    options: [],
    value: 4,
    scope: 'global',
    scopeKey: null,
    source: 'manual',
    jobId: null,
    jobTitle: null,
  }, { id: 'sy-good', updatedAt: '2026-12-10 01:00:00' });

  const extracted = extractOnboardingAnswers([page(EMAIL, [goodRemote])], { accountEmail: EMAIL });
  assert.deepEqual(extracted.standardSuggestions, [{ topic: 'skill-years', skill: 'Kotlin', value: 4 }]);
  assert.deepEqual(extracted.skipped, []);

  const tampered = [
    // mismatched label skill
    remote({ questionId: kotlinQid, label: 'Years of experience with Java', category: 'years', kind: 'number', options: [], value: 4, scope: 'global', scopeKey: null, source: 'manual', jobId: null, jobTitle: null }, { id: 'bad-1' }),
    // wrong category
    remote({ questionId: goQid, label: 'Years of experience with Go', category: 'other', kind: 'number', options: [], value: 3, scope: 'global', scopeKey: null, source: 'manual', jobId: null, jobTitle: null }, { id: 'bad-2' }),
    // wrong scope
    remote({ questionId: rustQid, label: 'Years of experience with Rust', category: 'years', kind: 'number', options: [], value: 2, scope: 'region', scopeKey: 'canada', source: 'manual', jobId: null, jobTitle: null }, { id: 'bad-3' }),
    // wrong kind
    remote({ questionId: dartQid, label: 'Years of experience with Dart', category: 'years', kind: 'text', options: [], value: '3', scope: 'global', scopeKey: null, source: 'manual', jobId: null, jobTitle: null }, { id: 'bad-4' }),
    // out of range value
    remote({ questionId: swiftQid, label: 'Years of experience with Swift', category: 'years', kind: 'number', options: [], value: 85, scope: 'global', scopeKey: null, source: 'manual', jobId: null, jobTitle: null }, { id: 'bad-5' }),
  ];

  const plan = syncAnswers(home, { pages: [page(EMAIL, tampered)] }, { bind: true, now: NOW });
  assert.deepEqual(plan.writes, []);
  for (const r of tampered) {
    assert.equal(plan.skipped.some((s) => s.answerId === r.id), true, `expected ${r.id} skipped`);
  }
  const kotlinEntry = readDocument(home, 'questions').standard.find((s) => s.skillKey === 'kotlin');
  assert.equal(kotlinEntry.value, 4);
  assert.equal(isStandardRemoteBlocked(kotlinEntry), true);
});

test('X: skill-years refusal fallback notifies once, preserves order, recovers, and integrates with collectJobInboxAnswers', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Remote, Canada');
  const goQid = skillYearsQuestionId('go');
  const ktQid = skillYearsQuestionId('kotlin');

  setStandardAnswer(home, { topic: 'skill-years', skill: 'Go', value: 3 }, { now: NOW });
  setStandardAnswer(home, { topic: 'skill-years', skill: 'Kotlin', value: 4 }, { now: NOW });

  const p1 = syncAnswers(home, { pages: [page(EMAIL, [])] }, { bind: true, now: NOW });
  assert.equal(p1.writes.length, 2);

  // Refusing Go notifies once, clears pushBase, sets remoteRefused
  const ref1 = recordSync(home, { refused: [{ questionId: goQid, value: 3 }] }, { now: NOW });
  assert.deepEqual(ref1.unmatched, []);
  assert.equal(ref1.skillYearsFallback.shouldNotify, true);
  assert.deepEqual(ref1.skillYearsFallback.refused, ['Go']);
  assert.match(ref1.skillYearsFallback.message, /CVBuilderKit does not accept skill-specific years answers yet/);
  const goAfterRef = readDocument(home, 'questions').standard.find((s) => s.skillKey === 'go');
  assert.equal(goAfterRef.pushBase, undefined);
  assert.equal(isStandardRemoteRefused(goAfterRef), true);
  assert.equal(isStandardRemoteUnstoreable(goAfterRef), true);

  // Link Kotlin cleanly
  const ktWrite = p1.writes.find((w) => w.args.questionId === ktQid);
  const ktRemote = remote(ktWrite.args, { id: 'sy-kt-1', updatedAt: '2026-12-10 01:00:00' });
  recordSync(home, { saved: [ktRemote] }, { now: NOW });

  // Form with both Go (refused) and Kotlin (synced): collectJobInboxAnswers links Kotlin cleanly and marks Go unstoreableForRemote without blocking
  const goLabel = 'How many years of experience do you have with Go?';
  const ktLabel = 'How many years of experience do you have with Kotlin?';
  saveForm(home, JOB_A, {
    source: 'lever',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    fields: [
      { questionId: questionIdFor(goLabel), fieldKey: 'k_go', label: goLabel, description: '', required: true, kind: 'number', multiline: false, options: [] },
      { questionId: questionIdFor(ktLabel), fieldKey: 'k_kt', label: ktLabel, description: '', required: true, kind: 'number', multiline: false, options: [] },
    ],
    standard: [],
    onScreenOnly: [],
  });
  const job = readDocument(home, 'jobs').jobs[JOB_A];
  const inboxCheck = collectJobInboxAnswers(home, job, { id: JOB_A, source: 'lever' }, { accountEmail: EMAIL });
  assert.deepEqual(inboxCheck.unsyncedNonSensitive, []);
  assert.equal(inboxCheck.unstoreableForRemote, true);
  assert.deepEqual(inboxCheck.answerIds, ['sy-kt-1']);
  assert.equal(inboxCheck.answers.length, 1);
  assert.equal(inboxCheck.answers[0].id, 'sy-kt-1');
  assert.equal(inboxCheck.answers[0].questionId, ktQid);
  assert.equal(inboxCheck.answers[0].value, 4);

  // Add notice and check maxWrites=1 puts normal write before refused Go retry
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  const capped = syncAnswers(home, { pages: [page(EMAIL, [ktRemote])] }, { maxWrites: 1, now: NOW });
  assert.equal(capped.writes.length, 1);
  assert.equal(capped.writes[0].args.questionId, 'onboarding-notice-period');
  assert.equal(capped.remaining, 1);

  // Refusing Go again does not re-notify
  const full = syncAnswers(home, { pages: [page(EMAIL, [ktRemote])] }, { now: NOW });
  assert.equal(full.writes.length, 2);
  assert.equal(full.writes[1].args.questionId, goQid);
  const ref2 = recordSync(home, { refused: [{ questionId: goQid, value: 3 }] }, { now: NOW });
  assert.equal(ref2.skillYearsFallback.shouldNotify, false);
  assert.equal(ref2.skillYearsFallback.message, null);

  // Recovering Go clears remoteRefused and skillYearsRefusedNoticedAt
  const pRecover = syncAnswers(home, { pages: [page(EMAIL, [ktRemote])] }, { now: NOW });
  const goWrite = pRecover.writes.find((w) => w.args.questionId === goQid);
  recordSync(home, { saved: [remote(goWrite.args, { id: 'sy-go-ok', updatedAt: '2026-12-10 02:00:00' })] }, { now: NOW });
  assert.equal(isStandardRemoteRefused(readDocument(home, 'questions').standard.find((s) => s.skillKey === 'go')), false);
  assert.equal(readDocument(home, 'questions').sync.skillYearsRefusedNoticedAt, null);
});

test('Y: legacy topdev:<id> single-job answers remain valid in requireJobId and syncAnswers pull/push', (t) => {
  assert.equal(requireJobId('topdev:2149151'), 'topdev:2149151');
  assert.throws(() => requireJobId('bogus:2149151'), UserError);

  const home = makeHome(t);
  const topdevJobId = 'topdev:2149151';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[topdevJobId] = {
      id: topdevJobId,
      source: 'topdev',
      sourceId: '2149151',
      url: 'https://topdev.vn/detail-jobs/senior-software-engineer-2149151',
      title: 'Senior Software Engineer',
      company: 'Example Tech',
      location: 'Ho Chi Minh City',
      status: 'new',
    };
  });

  const remoteQLabel = 'Why do you want to join Example Tech?';
  const remoteQid = questionIdFor(remoteQLabel);
  const remoteTopdev = remote({
    questionId: remoteQid,
    label: remoteQLabel,
    category: 'other',
    kind: 'text',
    options: [],
    value: 'Excited about the platform.',
    scope: 'never',
    scopeKey: null,
    source: 'manual',
    jobId: topdevJobId,
    jobTitle: 'Senior Software Engineer',
  }, { id: 'td-remote-1', updatedAt: '2026-12-10 01:00:00' });

  const pulled = syncAnswers(home, { pages: [page(EMAIL, [remoteTopdev])] }, { bind: true, now: NOW });
  assert.equal(pulled.pulled.added, 1);
  assert.equal(pulled.skipped.length, 0);
  const qDocAfterPull = readDocument(home, 'questions');
  assert.equal(qDocAfterPull.questions.length, 1);
  assert.equal(qDocAfterPull.questions[0].answers.length, 1);
  assert.equal(qDocAfterPull.questions[0].answers[0].jobId, topdevJobId);
  assert.equal(qDocAfterPull.questions[0].answers[0].remote.id, 'td-remote-1');

  const localQLabel = 'What is your expected start date for Example Tech?';
  const localQid = questionIdFor(localQLabel);
  saveForm(home, topdevJobId, {
    source: 'topdev',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    fields: [
      { questionId: localQid, fieldKey: 'k_start', label: localQLabel, description: '', required: true, kind: 'text', multiline: false, options: [] },
    ],
    standard: [],
    onScreenOnly: [],
  });
  answerQuestion(home, { questionId: localQid, jobId: topdevJobId, value: '2 weeks' }, { now: NOW });

  const pushed = syncAnswers(home, { pages: [page(EMAIL, [remoteTopdev])] }, { now: NOW });
  assert.equal(pushed.writes.length, 1);
  assert.equal(pushed.writes[0].args.jobId, topdevJobId);
  assert.equal(pushed.writes[0].args.scope, 'never');
});
