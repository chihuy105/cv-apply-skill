import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  closeUnseenJobs,
  companyTitleKey,
  createDuplicateIndex,
  descriptionTextHash,
  duplicateKey,
  findDescriptionDuplicate,
  reopenIfClosedUnseen,
} from '../scripts/lib/dedupe.mjs';
import { readDescriptionText, saveBoardDescriptions, writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

function job(id, fields) {
  return {
    id,
    source: 'linkedin',
    sourceId: id.slice(9),
    url: 'https://www.linkedin.com/jobs/view/' + id.slice(9) + '/',
    title: 'Senior Flutter Engineer',
    company: 'Northwind Labs',
    location: 'Ho Chi Minh City, Vietnam',
    firstSeenAt: '2026-11-20T00:00:00.000Z',
    lastSeenAt: '2026-11-20T00:00:00.000Z',
    profileIds: ['mobile'],
    status: 'new',
    alternates: [],
    closedAt: null,
    closedReason: null,
    ...fields,
  };
}

test('duplicateKey normalizes company, title, and location independently', () => {
  const key = duplicateKey({ company: '  NORTHWIND   Labs ', title: 'Senior Flutter Engineer (Remote)!', location: 'Ho Chi Minh City, Vietnam' });
  assert.equal(key, duplicateKey({ company: 'northwind labs', title: 'senior flutter engineer remote', location: 'ho chi minh city vietnam' }));
  assert.notEqual(key, duplicateKey({ company: 'northwind labs', title: 'senior flutter engineer remote', location: 'Remote' }));
  assert.equal(duplicateKey({ company: null, title: 'Role', location: null }), null);
  assert.equal(duplicateKey({ company: 'Acme', title: '', location: null }), null);
  assert.equal(duplicateKey({ company: 'Acme', title: 'Role', location: null }), duplicateKey({ company: 'Acme', title: 'Role', location: null }));
  assert.notEqual(duplicateKey({ company: 'Acme', title: 'Role', location: null }), duplicateKey({ company: 'Acme', title: 'Role', location: 'Remote' }));
});

test('findRepost includes the exact 30 day boundary and excludes older or invalid dates', () => {
  const stored = job('linkedin:4100000001', { firstSeenAt: '2026-11-01T00:00:00.000Z' });
  const index = createDuplicateIndex({ [stored.id]: stored });
  assert.equal(index.findRepost(stored, '2026-12-01T00:00:00.000Z'), stored);
  assert.equal(index.findRepost(stored, '2026-12-01T00:00:00.001Z'), null);
  stored.firstSeenAt = 'not a date';
  assert.equal(createDuplicateIndex({ [stored.id]: stored }).findRepost(stored, '2026-11-30T00:00:00.000Z'), null);
});

test('findRepost keeps applied matches at any age', () => {
  const applied = job('linkedin:4100000001', { status: 'applied', firstSeenAt: '2025-01-01T00:00:00.000Z' });
  assert.equal(createDuplicateIndex({ [applied.id]: applied }).findRepost(applied, '2026-11-30T00:00:00.000Z'), applied);
  const listed = job('linkedin:4100000002', { firstSeenAt: '2025-01-01T00:00:00.000Z' });
  assert.equal(createDuplicateIndex({ [listed.id]: listed }).findRepost(listed, '2026-11-30T00:00:00.000Z'), null);
  assert.equal(createDuplicateIndex({ [listed.id]: listed }, { appliedIds: [listed.id] }).findRepost(listed, '2026-11-30T00:00:00.000Z'), listed);
});

test('findRepost chooses the newest in-window match unless one is applied', () => {
  const older = job('linkedin:4100000001', { firstSeenAt: '2026-11-10T00:00:00.000Z' });
  const newer = job('linkedin:4100000002', { firstSeenAt: '2026-11-25T00:00:00.000Z' });
  const jobs = { [older.id]: older, [newer.id]: newer };
  assert.equal(createDuplicateIndex(jobs).findRepost(older, '2026-11-30T00:00:00.000Z'), newer);
  older.status = 'applied';
  assert.equal(createDuplicateIndex(jobs).findRepost(older, '2026-11-30T00:00:00.000Z'), older);
});

test('alternateOf finds stored alternate ids and returns null for unknown ids', () => {
  const stored = job('linkedin:4100000001', { alternates: [{ id: 'linkedin:4200000001', url: 'u', firstSeenAt: 'x', lastSeenAt: 'x' }] });
  const index = createDuplicateIndex({ [stored.id]: stored });
  assert.equal(index.alternateOf('linkedin:4200000001'), stored);
  assert.equal(index.alternateOf('linkedin:unknown'), null);
});

test('add re-indexes a job after its location changes', () => {
  const stored = job('linkedin:4100000001', { location: null });
  const index = createDuplicateIndex({ [stored.id]: stored });
  stored.location = 'Berlin, Germany';
  index.add(stored);
  assert.equal(index.findRepost({ ...stored, location: 'Berlin, Germany' }, '2026-11-30T00:00:00.000Z'), stored);
  assert.equal(index.findRepost({ ...stored, location: null }, '2026-11-30T00:00:00.000Z'), null);
});

test('closeUnseenJobs closes only eligible jobs with sightings over 30 days old', () => {
  const now = '2026-11-30T00:00:00.000Z';
  const a = job('linkedin:4100000001', { lastSeenAt: '2026-10-30T00:00:00.000Z' });
  const b = job('linkedin:4100000002', { lastSeenAt: '2026-10-31T00:00:00.000Z' });
  const c = job('linkedin:4100000003', { lastSeenAt: '2026-10-30T00:00:00.000Z', profileIds: ['leader'] });
  const d = job('linkedin:4100000004', { lastSeenAt: '2026-10-30T00:00:00.000Z', status: 'applied' });
  const e = job('linkedin:4100000005', { lastSeenAt: '2026-10-30T00:00:00.000Z' });
  const f = job('linkedin:4100000006', { lastSeenAt: '2026-10-30T00:00:00.000Z', status: 'potential' });
  const g = job('linkedin:4100000007', { lastSeenAt: '2026-10-30T00:00:00.000Z', alternates: [{ id: 'linkedin:4200000007', lastSeenAt: '2026-11-29T00:00:00.000Z' }] });
  const jobs = Object.fromEntries([a, b, c, d, e, f, g].map((item) => [item.id, item]));
  assert.deepEqual(closeUnseenJobs(jobs, { now, source: 'linkedin', profileIds: ['mobile'], appliedIds: [e.id] }), [a.id]);
  assert.deepEqual([a.status, a.closedAt, a.closedReason], ['closed', now, 'unseen']);
  assert.equal(b.status, 'new');
  assert.equal(c.status, 'new');
  assert.equal(d.status, 'applied');
  assert.equal(e.status, 'new');
  assert.equal(f.status, 'potential');
  assert.equal(g.status, 'new');
});

test('reopenIfClosedUnseen reopens only unseen closures', () => {
  const unseen = job('linkedin:4100000001', { status: 'closed', closedAt: '2026-11-01T00:00:00.000Z', closedReason: 'unseen' });
  assert.equal(reopenIfClosedUnseen(unseen), true);
  assert.deepEqual([unseen.status, unseen.closedAt, unseen.closedReason], ['new', null, null]);
  const other = job('linkedin:4100000002', { status: 'closed', closedReason: null });
  assert.equal(reopenIfClosedUnseen(other), false);
  assert.equal(other.status, 'closed');
});

test('closeUnseenJobs closes only jobs of the source it is given', () => {
  const now = '2026-11-30T00:00:00.000Z';
  const linkedin = job('linkedin:4100000001', { lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const board = job('greenhouse:5100000001', { source: 'greenhouse', sourceId: '5100000001', board: 'acme', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const unsourced = job('linkedin:4100000002', { source: undefined, lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const jobs = Object.fromEntries([linkedin, board, unsourced].map((item) => [item.id, item]));
  assert.deepEqual(closeUnseenJobs(jobs, { now, profileIds: ['mobile'] }), []);
  assert.equal(unsourced.status, 'new');
  assert.deepEqual(closeUnseenJobs(jobs, { now, source: 'linkedin', profileIds: ['mobile'] }), [linkedin.id]);
  assert.equal(board.status, 'new');
  assert.equal(unsourced.status, 'new');
  assert.deepEqual(closeUnseenJobs(jobs, { now, source: 'greenhouse', profileIds: ['mobile'] }), [board.id]);
});

test('closeUnseenJobs scopes company board closures to the listed boards', () => {
  const now = '2026-11-30T00:00:00.000Z';
  const matching = job('greenhouse:5100000001', { source: 'greenhouse', board: 'examplecorp', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const other = job('greenhouse:5100000002', { source: 'greenhouse', board: 'other', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const missing = job('greenhouse:5100000003', { source: 'greenhouse', board: null, lastSeenAt: '2026-10-01T00:00:00.000Z' });
  const jobs = Object.fromEntries([matching, other, missing].map((item) => [item.id, item]));
  assert.deepEqual(closeUnseenJobs(jobs, { now, source: 'greenhouse', profileIds: ['mobile'], boards: ['ExampleCorp'] }), [matching.id]);
  assert.deepEqual([matching.status, other.status, missing.status], ['closed', 'new', 'new']);
  const untouched = job('greenhouse:5100000004', { source: 'greenhouse', board: 'examplecorp', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  assert.deepEqual(closeUnseenJobs({ [untouched.id]: untouched }, { now, source: 'greenhouse', profileIds: ['mobile'], boards: [] }), []);
  assert.equal(untouched.status, 'new');
});

test('companyTitleKey, descriptionTextHash, and findDescriptionDuplicate match normalized postings across locations', () => {
  const ctA = companyTitleKey({ company: '  Fuse   Energy  ', title: 'Senior Mobile Engineer (Remote)' });
  const ctB = companyTitleKey({ company: 'fuse energy', title: 'senior mobile engineer remote' });
  assert.equal(ctA, ctB);
  assert.equal(companyTitleKey({ company: '', title: 'Role' }), null);

  const hashA = descriptionTextHash('Build Swift & Kotlin apps.\n\n5+ years experience!');
  const hashB = descriptionTextHash('build swift kotlin apps 5 years experience');
  assert.equal(hashA, hashB);
  assert.equal(descriptionTextHash('   '), null);

  const london = job('linkedin:4458513457', {
    company: 'Fuse Energy',
    title: 'Senior Mobile Engineer',
    location: 'London, England, United Kingdom',
    firstSeenAt: '2026-11-20T00:00:00.000Z',
    descriptionFile: 'descriptions/linkedin_4458513457.txt',
    descriptionTextSha256: hashA,
  });
  const warsaw = job('linkedin:4458502899', {
    company: 'Fuse Energy',
    title: 'Senior Mobile Engineer',
    location: 'Warsaw, Mazowieckie, Poland',
    firstSeenAt: '2026-11-25T00:00:00.000Z',
  });
  assert.equal(findDescriptionDuplicate({ [london.id]: london, [warsaw.id]: warsaw }, warsaw, hashB, { now: '2026-11-30T00:00:00.000Z' }), london);
  assert.equal(findDescriptionDuplicate({ [london.id]: london, [warsaw.id]: warsaw }, warsaw, 'Different description text', { now: '2026-11-30T00:00:00.000Z' }), null);
});

test('saveBoardDescriptions and addManualJob consolidate identical cross-city descriptions into alternates while keeping different descriptions separate', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-dedupe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  const now = '2026-11-30T00:00:00.000Z';
  const fuseDesc = 'You will work in Swift and Kotlin across iOS and Android. 5+ years building mobile applications.';
  const differentDesc = 'Build Python backend microservices with FastAPI and PostgreSQL.';

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4458513457'] = job('linkedin:4458513457', {
      company: 'Fuse Energy',
      title: 'Senior Mobile Engineer',
      location: 'London, England, United Kingdom',
      profileIds: ['mobile'],
    });
    doc.jobs['linkedin:4458502899'] = job('linkedin:4458502899', {
      company: 'Fuse Energy',
      title: 'Senior Mobile Engineer',
      location: 'Warsaw, Mazowieckie, Poland',
      profileIds: ['eu-mobile'],
    });
    doc.jobs['linkedin:4458509999'] = job('linkedin:4458509999', {
      company: 'Fuse Energy',
      title: 'Senior Mobile Engineer',
      location: 'Berlin, Germany',
      profileIds: ['eu-mobile'],
    });
    writeJobDescription(home, doc.jobs['linkedin:4458513457'], fuseDesc, { source: 'detail-page', now });
    const res = saveBoardDescriptions(
      home,
      doc,
      new Map([
        ['linkedin:4458502899', fuseDesc],
        ['linkedin:4458509999', differentDesc],
      ]),
      { now, source: 'detail-page' },
    );
    assert.equal(res.mergedInto.get('linkedin:4458502899'), 'linkedin:4458513457');
    assert.equal(res.mergedInto.has('linkedin:4458509999'), false);
    assert.equal(res.saved, 1);
  });

  const afterBoard = readDocument(home, 'jobs').jobs;
  assert.equal(Object.hasOwn(afterBoard, 'linkedin:4458502899'), false);
  assert.ok(afterBoard['linkedin:4458513457'].alternates.some((a) => a.id === 'linkedin:4458502899'));
  assert.deepEqual(afterBoard['linkedin:4458513457'].profileIds.sort(), ['eu-mobile', 'mobile']);
  assert.ok(afterBoard['linkedin:4458509999']);
  assert.equal(readDescriptionText(home, afterBoard['linkedin:4458509999']), differentDesc);

  const manualDup = addManualJob(home, {
    title: 'Senior Mobile Engineer',
    company: 'Fuse Energy',
    location: 'Paris, France',
    url: 'https://www.linkedin.com/jobs/view/4458507777/',
    description: fuseDesc,
  }, { now });
  assert.equal(manualDup.outcome, 'duplicate');
  assert.equal(manualDup.duplicateOf, 'linkedin:4458513457');
  const afterManual = readDocument(home, 'jobs').jobs;
  assert.equal(Object.hasOwn(afterManual, 'linkedin:4458507777'), false);
  assert.ok(afterManual['linkedin:4458513457'].alternates.some((a) => a.id === 'linkedin:4458507777'));
});
