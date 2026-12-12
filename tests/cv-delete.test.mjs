import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planCvDeletion, recordDeletedCvs } from '../scripts/lib/cv-delete.mjs';
import { UserError, acquireApplyLock, initHome, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const EMAIL = 'user@example.com';
const MAIN = '33333333-3333-4333-8333-333333333333';
const COPY = '44444444-4444-4444-8444-444444444444';
const OLD = '11111111-1111-4111-8111-111111111111';
const EMPTY = '22222222-2222-4222-8222-222222222222';
const PARSING = '55555555-5555-4555-8555-555555555555';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-cv-delete-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function listCvs() {
  return {
    account: { email: 'User@Example.com' },
    cvs: [
      { id: MAIN, title: 'Leader CV', updatedAt: '2026-12-10 08:00:00', parseStatus: 'ready', tags: ['lead'] },
      { id: COPY, title: 'Leader CV - Backend', updatedAt: '2026-12-11 08:00:00', parseStatus: 'ready', tags: [], basedOn: { cvId: MAIN, title: 'Leader CV' }, targetCategory: 'Backend' },
      { id: OLD, title: 'Untitled CV', updatedAt: '2026-11-01 08:00:00', parseStatus: 'ready', tags: [] },
      { id: EMPTY, title: 'Untitled CV', updatedAt: '2026-11-02 08:00:00', parseStatus: 'empty', tags: [] },
      { id: PARSING, title: 'Untitled CV', updatedAt: '2026-12-12 08:00:00', parseStatus: 'parsing', tags: [] },
    ],
  };
}

function page(applications, hasMore = false, email = EMAIL) {
  return { account: { email }, dashboardUrl: 'https://cvbuilderkit.com/applications', counts: {}, hasMore, applications };
}

function addProfile(home, profile) {
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles.push({ name: profile.id, cvTitle: 'CV', basedOnCvId: null, pdf: { autoGenerate: true, ownPdf: null }, ...profile });
  });
}

test('cv delete plan lists every CV with what still uses it and the delete calls for the picked ones', (t) => {
  const home = makeHome(t);
  addProfile(home, { id: 'leader', name: 'Leader', cvId: MAIN, cvTitle: 'Leader CV' });
  addProfile(home, { id: 'backend', name: 'Backend', cvId: COPY, cvTitle: 'Leader CV - Backend', basedOnCvId: MAIN });
  updateDocument(home, 'config', (config) => {
    config.applicant = { firstName: 'A', lastName: 'B', email: EMAIL, phone: null, location: null, currentCompany: null, links: [], cvId: OLD, confirmedAt: '2026-12-01T00:00:00.000Z' };
  });
  const result = planCvDeletion(home, {
    listCvs: listCvs(),
    applicationPages: [
      page([{ id: 'app-1', cvId: OLD, sourceCvId: null }, { id: 'app-2', cvId: COPY, sourceCvId: MAIN }], true),
      page([{ id: 'app-3', cvId: OLD, sourceCvId: OLD }]),
    ],
    remove: [OLD, EMPTY, MAIN, OLD],
  });
  assert.equal(result.account, EMAIL);
  assert.deepEqual(result.cvs.map((cv) => [cv.cvId, cv.title, cv.updatedAt, cv.empty]), [
    [MAIN, 'Leader CV', '2026-12-10 08:00:00', false],
    [COPY, 'Leader CV - Backend', '2026-12-11 08:00:00', false],
    [OLD, 'Untitled CV', '2026-11-01 08:00:00', false],
    [EMPTY, 'Untitled CV', '2026-11-02 08:00:00', true],
    [PARSING, 'Untitled CV', '2026-12-12 08:00:00', false],
  ]);
  const main = result.cvs.find((cv) => cv.cvId === MAIN);
  assert.deepEqual(main.uses.profiles, [{ id: 'leader', name: 'Leader' }]);
  assert.deepEqual(main.uses.copies, [{ cvId: COPY, title: 'Leader CV - Backend' }]);
  assert.equal(main.uses.appliedJobs, 1);
  const old = result.cvs.find((cv) => cv.cvId === OLD);
  assert.equal(old.uses.appliedJobs, 2);
  assert.equal(old.uses.applicantDetails, true);
  assert.deepEqual(old.blockers, []);
  assert.deepEqual(result.remove.map((cv) => cv.cvId), [OLD, EMPTY, MAIN]);
  assert.deepEqual(result.blocked.map((cv) => cv.cvId), [MAIN]);
  assert.match(result.blocked[0].blockers[0], /Search profile leader/);
  assert.deepEqual(result.calls, [
    { tool: 'delete_cv', args: { cvId: OLD, title: 'Untitled CV' } },
    { tool: 'delete_cv', args: { cvId: EMPTY, title: 'Untitled CV' } },
  ]);
});

test('cv delete plan blocks a CV that unsynced applied jobs or pending submits still use and keeps titles verbatim', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'lever:a', cvId: OLD, remoteId: null, syncedAt: null });
    doc.applications.push({ jobId: 'lever:b', cvId: OLD, remoteId: 'x', syncedAt: null });
    doc.applications.push({ jobId: 'lever:c', cvId: EMPTY, remoteId: 'y', syncedAt: '2026-12-01T00:00:00.000Z' });
  });
  updateDocument(home, 'pending', (doc) => {
    doc.pending.push({ jobId: 'greenhouse:1', cvId: EMPTY });
  });
  const cvs = listCvs();
  cvs.cvs[1].title = '  Leader CV - Backend ';
  const result = planCvDeletion(home, { listCvs: cvs, applicationPages: [page([])], remove: [OLD, EMPTY, COPY] });
  assert.deepEqual(result.blocked.map((cv) => cv.cvId), [OLD, EMPTY]);
  assert.match(result.blocked[0].blockers[0], /lever:a, lever:b/);
  assert.match(result.blocked[1].blockers[0], /greenhouse:1/);
  assert.deepEqual(result.calls, [{ tool: 'delete_cv', args: { cvId: COPY, title: '  Leader CV - Backend ' } }]);
});

test('cv delete plan refuses input it cannot trust', (t) => {
  const home = makeHome(t);
  const pages = [page([])];
  const run = (input) => () => planCvDeletion(home, input);
  assert.throws(run({ listCvs: listCvs(), applicationPages: pages, remove: ['local-0123456789abcdef'] }), (err) => err instanceof UserError && /cv local remove/.test(err.message));
  assert.throws(run({ listCvs: listCvs(), applicationPages: pages, remove: ['66666666-6666-4666-8666-666666666666'] }), /not in listCvs/);
  assert.throws(run({ listCvs: listCvs() }), /applicationPages/);
  assert.throws(run({ listCvs: listCvs(), applicationPages: [page([], true)] }), /hasMore is true/);
  assert.throws(run({ listCvs: listCvs(), applicationPages: [page([], false), page([])] }), /before the last/);
  assert.throws(run({ listCvs: listCvs(), applicationPages: [page([], false, 'other@example.com')] }), /another CVBuilderKit account/);
  assert.throws(run({ listCvs: listCvs(), applicationPages: [page([{ id: 'a', cvId: OLD }], true), page([{ id: 'a', cvId: OLD }])] }), /listed twice/);
  const twice = listCvs();
  twice.cvs.push({ ...twice.cvs[0] });
  assert.throws(run({ listCvs: twice, applicationPages: pages }), /twice/);
  const noDate = listCvs();
  delete noDate.cvs[0].updatedAt;
  assert.throws(run({ listCvs: noDate, applicationPages: pages }), /updatedAt/);
  updateDocument(home, 'questions', (doc) => {
    doc.sync = { accountEmail: 'other@example.com', boundAt: '2026-12-01T00:00:00.000Z', lastSyncAt: null, tombstones: [] };
  });
  assert.throws(run({ listCvs: listCvs(), applicationPages: pages }), /belong to other@example.com/);
});

test('cv delete plan works before setup created the data folder', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-cv-delete-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = planCvDeletion(join(dir, 'missing'), { listCvs: listCvs(), applicationPages: [page([])], remove: [OLD] });
  assert.deepEqual(result.calls, [{ tool: 'delete_cv', args: { cvId: OLD, title: 'Untitled CV' } }]);
});

test('cv delete plan and record wait while an application is in progress', (t) => {
  const home = makeHome(t);
  acquireApplyLock(home, 'lever:11111111-1111-1111-1111-111111111111');
  assert.throws(() => planCvDeletion(home, { listCvs: listCvs(), applicationPages: [page([])] }), /in progress/);
  assert.throws(() => recordDeletedCvs(home, { deleted: [OLD] }), /in progress/);
});

test('cv delete record deletes the generated PDFs of deleted CVs and refuses while a profile uses one', (t) => {
  const home = makeHome(t);
  const auto = join(home, 'pdfs', 'auto');
  mkdirSync(auto, { recursive: true });
  for (const id of [OLD, MAIN]) {
    writeFileSync(join(auto, `${id}.pdf`), '%PDF-1.4');
    writeFileSync(join(auto, `${id}.json`), '{}');
  }
  addProfile(home, { id: 'leader', name: 'Leader', cvId: MAIN, cvTitle: 'Leader CV' });
  assert.throws(() => recordDeletedCvs(home, { deleted: [OLD, MAIN] }), /Search profile leader still uses/);
  assert.equal(existsSync(join(auto, `${OLD}.pdf`)), true);
  const result = recordDeletedCvs(home, { deleted: [OLD, EMPTY, OLD] });
  assert.deepEqual(result.recorded, [OLD, EMPTY]);
  assert.deepEqual(result.removedPdfs, [`pdfs/auto/${OLD}.pdf`]);
  assert.equal(existsSync(join(auto, `${OLD}.pdf`)), false);
  assert.equal(existsSync(join(auto, `${OLD}.json`)), false);
  assert.equal(existsSync(join(auto, `${MAIN}.pdf`)), true);
  assert.throws(() => recordDeletedCvs(home, { deleted: [] }), /deleted/);
  assert.throws(() => recordDeletedCvs(home, { deleted: ['../x'] }), /CVBuilderKit CV id/);
});

test('cv delete plan and record run through the CLI', (t) => {
  const home = makeHome(t);
  const cli = (args, input) => spawnSync(process.execPath, [cliPath, ...args], { input, encoding: 'utf8', env: { ...process.env, CV_APPLY_HOME: home } });
  const plan = cli(['cv', 'delete', 'plan'], JSON.stringify({ listCvs: listCvs(), applicationPages: [page([])], remove: [EMPTY] }));
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).calls, [{ tool: 'delete_cv', args: { cvId: EMPTY, title: 'Untitled CV' } }]);
  const record = cli(['cv', 'delete', 'record'], JSON.stringify({ deleted: [EMPTY] }));
  assert.equal(record.status, 0, record.stderr);
  assert.deepEqual(JSON.parse(record.stdout).recorded, [EMPTY]);
  const bad = cli(['cv', 'delete', 'plan'], '{');
  assert.equal(bad.status, 2);
  assert.match(JSON.parse(bad.stderr).error, /not valid JSON/);
});
