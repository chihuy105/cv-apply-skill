import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordSync, syncAnswers, unbindSync } from '../scripts/lib/answer-sync.mjs';
import { answerQuestion, forgetQuestion, listQuestions, questionIdFor, saveForm } from '../scripts/lib/questions.mjs';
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
