import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_NOTES,
  buildMcpPayload,
  listApplications,
  listJobs,
  markApplicationSynced,
  recordApplication,
  selectJobs,
  unselectJobs,
  updateApplication,
} from '../scripts/lib/applications.mjs';
import { decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { closeUnseenJobs, createDuplicateIndex } from '../scripts/lib/dedupe.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { appliedJobIds, mergeJobs } from '../scripts/lib/jobs.mjs';
import { upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-01T10:00:00.000Z';
const UUID_A = 'A1B2C3D4-E5F6-4789-ABCD-0123456789EF';
const UUID_A_LOWER = UUID_A.toLowerCase();
const UUID_B = '11111111-2222-4333-8444-555555555555';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-apps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input,
    encoding: 'utf8',
  });
}

function linkedInCard(overrides = {}) {
  return {
    id: '4012345678',
    source: 'linkedin',
    url: 'https://www.linkedin.com/jobs/view/4012345678/',
    title: 'Senior Flutter Engineer',
    company: 'Northwind Labs',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'hybrid',
    postedAt: '2026-11-28',
    easyApply: true,
    ...overrides,
  };
}

function addMobileProfile(home) {
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile engineering roles',
      cvId: 'cv-mobile-1',
      cvTitle: 'Mobile CV',
      search: {
        keywords: ['Flutter'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });
}

test('listJobs and CLI job list filter, sort, slice, and validate options', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000001', title: 'Older New', company: 'Northwind Labs' }) },
      ],
      { now: '2026-11-20T00:00:00.000Z' },
    );
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000002', title: 'Potential Role', company: 'Northwind Labs' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4000000003', title: 'Other Co Role', company: 'Contoso Ltd' }) },
      ],
      { now: '2026-11-25T00:00:00.000Z' },
    );
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000004', title: 'Newest Applied', company: 'Northwind Labs' }) },
      ],
      { now: '2026-11-30T00:00:00.000Z' },
    );
    doc.jobs['linkedin:4000000002'].status = 'potential';
    doc.jobs['linkedin:4000000004'].status = 'applied';
  });

  const all = listJobs(home);
  assert.equal(all.total, 4);
  assert.deepEqual(
    all.jobs.map((j) => j.id),
    ['linkedin:4000000004', 'linkedin:4000000002', 'linkedin:4000000003', 'linkedin:4000000001'],
  );

  const cliFiltered = runCli(home, [
    'job',
    'list',
    '--status',
    'new',
    '--status',
    'potential',
    '--company',
    'Northwind',
    '--limit',
    '1',
  ]);
  assert.equal(cliFiltered.status, 0, cliFiltered.stderr);
  const parsedFiltered = JSON.parse(cliFiltered.stdout);
  assert.equal(parsedFiltered.total, 2);
  assert.equal(parsedFiltered.jobs.length, 1);
  assert.equal(parsedFiltered.jobs[0].id, 'linkedin:4000000002');
  assert.equal(parsedFiltered.jobs[0].status, 'potential');

  const cliComma = runCli(home, ['job', 'list', '--status', 'new,applied', '--company', 'northwind']);
  assert.equal(cliComma.status, 0, cliComma.stderr);
  const parsedComma = JSON.parse(cliComma.stdout);
  assert.equal(parsedComma.total, 2);
  assert.deepEqual(
    parsedComma.jobs.map((j) => j.id),
    ['linkedin:4000000004', 'linkedin:4000000001'],
  );

  const badStatus = runCli(home, ['job', 'list', '--status', 'unknown']);
  assert.equal(badStatus.status, 2);
  assert.match(JSON.parse(badStatus.stderr).error, /status must be one of/);

  const badLimit = runCli(home, ['job', 'list', '--limit', '0']);
  assert.equal(badLimit.status, 2);
  assert.match(JSON.parse(badLimit.stderr).error, /limit must be between 1 and 500/);
});

test('recordApplication and CLI apply record update existing and alternate jobs, resolve profile cvId, and build mcpPayload', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard() }], { now: '2026-11-01T00:00:00.000Z' });
    const job = doc.jobs['linkedin:4012345678'];
    job.status = 'closed';
    job.closedAt = '2026-11-29T00:00:00.000Z';
    job.closedReason = 'unseen';
    job.alternates.push({
      id: 'greenhouse:8172510',
      url: 'https://job-boards.greenhouse.io/northwind/jobs/8172510',
      firstSeenAt: '2026-11-05T00:00:00.000Z',
      lastSeenAt: '2026-11-05T00:00:00.000Z',
    });

    mergeJobs(
      doc,
      [
        {
          profileId: null,
          card: {
            id: '991122',
            source: 'itviec',
            url: null,
            title: 'Backend Engineer',
            company: 'Saigon Tech',
            location: null,
            workType: null,
            postedAt: null,
            easyApply: null,
          },
        },
      ],
      { now: NOW },
    );
  });

  const cliResult = runCli(
    home,
    ['apply', 'record'],
    JSON.stringify({
      jobId: 'greenhouse:8172510',
      profileId: 'mobile',
      appliedDate: '2026-12-01',
      notes: 'Applied via company portal',
    }),
  );
  assert.equal(cliResult.status, 0, cliResult.stderr);
  const recorded = JSON.parse(cliResult.stdout);
  assert.equal(recorded.outcome, 'recorded');
  assert.equal(recorded.alreadyRecorded, false);
  assert.equal(recorded.jobId, 'linkedin:4012345678');
  assert.equal(recorded.application.cvId, 'cv-mobile-1');
  assert.equal(recorded.application.source, 'linkedin');
  assert.equal(recorded.application.status, 'applied');
  assert.deepEqual(recorded.mcpPayload, {
    jobTitle: 'Senior Flutter Engineer',
    company: 'Northwind Labs',
    source: 'linkedin',
    appliedDate: '2026-12-01',
    status: 'applied',
    notes: 'Applied via company portal',
    externalJobKey: 'linkedin:4012345678',
    jobUrl: 'https://www.linkedin.com/jobs/view/4012345678/',
    location: 'Ho Chi Minh City, Vietnam',
    workType: 'hybrid',
    cvId: 'cv-mobile-1',
  });

  const updatedJob = readDocument(home, 'jobs').jobs['linkedin:4012345678'];
  assert.equal(updatedJob.status, 'applied');
  assert.equal(updatedJob.closedAt, null);
  assert.equal(updatedJob.closedReason, null);

  const explicitNullCv = recordApplication(
    home,
    { jobId: 'itviec:991122', profileId: 'mobile', cvId: null, appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(explicitNullCv.outcome, 'recorded');
  assert.equal(explicitNullCv.application.cvId, null);
  assert.equal(explicitNullCv.mcpPayload.source, 'itviec');
  assert.equal('jobUrl' in explicitNullCv.mcpPayload, false);
  assert.equal('location' in explicitNullCv.mcpPayload, false);
  assert.equal('cvId' in explicitNullCv.mcpPayload, false);
});

test('recordApplication handles ad-hoc URLs, offline referrals, and rejects invalid inputs', (t) => {
  const home = makeHome(t);

  const urlA = recordApplication(
    home,
    {
      title: 'Staff Engineer',
      company: 'Acme Corp',
      url: 'https://careers.acme.example/jobs/101?utm_source=x',
      appliedDate: '2026-12-01',
    },
    { now: NOW },
  );
  const urlB = recordApplication(
    home,
    {
      title: 'Staff Engineer',
      company: 'Acme Corp',
      url: 'https://careers.acme.example/jobs/102',
      appliedDate: '2026-12-01',
    },
    { now: NOW },
  );
  assert.equal(urlA.outcome, 'recorded');
  assert.equal(urlB.outcome, 'recorded');
  assert.notEqual(urlA.jobId, urlB.jobId);
  assert.equal(urlA.application.source, 'manual');
  assert.equal(urlA.mcpPayload.source, 'other');

  const jobsMap = readDocument(home, 'jobs').jobs;
  assert.equal(jobsMap[urlA.jobId].status, 'applied');
  assert.equal(jobsMap[urlA.jobId].origin, 'manual');
  assert.equal(jobsMap[urlB.jobId].status, 'applied');
  assert.equal(jobsMap[urlB.jobId].origin, 'manual');

  const offline = recordApplication(
    home,
    {
      title: 'Principal Engineer',
      company: 'Referral Co',
      appliedDate: '2026-12-01',
    },
    { now: NOW },
  );
  assert.match(offline.jobId, /^manual:[0-9a-f]{20}$/);
  assert.equal(offline.application.source, 'manual');
  assert.equal('jobUrl' in offline.mcpPayload, false);
  assert.equal(offline.mcpPayload.source, 'other');

  const offlineReplay = recordApplication(
    home,
    {
      title: 'Principal Engineer',
      company: 'Referral Co',
      appliedDate: '2026-12-01',
    },
    { now: NOW },
  );
  assert.equal(offlineReplay.outcome, 'already-recorded');
  assert.equal(offlineReplay.jobId, offline.jobId);

  const badCases = [
    [null, /JSON object/],
    [{ company: 'Acme' }, /title is required/],
    [{ title: 'Eng' }, /company is required/],
    [{ title: 'Eng', company: 'Acme', appliedDate: '2026-02-31' }, /not a valid calendar date/],
    [{ title: 'Eng', company: 'Acme', url: 'javascript:alert(1)' }, /http/],
    [{ title: 'Eng', company: 'Acme', url: 'https://user:pass@example.com/job' }, /user name or password/],
    [{ title: 'Eng', company: 'Acme', status: 'submitted' }, /status must be one of/],
    [{ title: 'Eng', company: 'Acme', notes: 'n'.repeat(MAX_NOTES + 1) }, /notes must be at most/],
    [{ jobId: 'linkedin:9999999999' }, /was not found in jobs\.json/],
  ];
  for (const [payload, pattern] of badCases) {
    assert.throws(
      () => recordApplication(home, payload, { now: NOW }),
      (err) => err instanceof UserError && pattern.test(err.message),
      String(pattern),
    );
  }

  const cliBad = runCli(home, ['apply', 'record'], JSON.stringify({ title: 'Eng', company: 'Acme', appliedDate: '2026-02-31' }));
  assert.equal(cliBad.status, 2);
  assert.match(JSON.parse(cliBad.stderr).error, /not a valid calendar date/);
});

test('recordApplication replay preserves updated status, notes, remoteId, and timestamps', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard() }], { now: NOW });
  });

  const initial = recordApplication(home, { jobId: 'linkedin:4012345678', appliedDate: '2026-12-01' }, { now: NOW });
  assert.equal(initial.outcome, 'recorded');

  const updated = updateApplication(
    home,
    { jobId: 'linkedin:4012345678', status: 'interviewing', notes: 'Phone screen passed' },
    { now: '2026-12-03T09:00:00.000Z' },
  );
  const synced = markApplicationSynced(home, 'linkedin:4012345678', UUID_A, { now: '2026-12-03T10:00:00.000Z' });
  assert.equal(synced.remoteId, UUID_A_LOWER);

  const replayed = recordApplication(
    home,
    { jobId: 'linkedin:4012345678', appliedDate: '2026-12-01', status: 'applied', notes: '' },
    { now: '2026-12-05T12:00:00.000Z' },
  );
  assert.equal(replayed.outcome, 'already-recorded');
  assert.equal(replayed.alreadyRecorded, true);
  assert.deepEqual(replayed.application, {
    ...updated,
    remoteId: UUID_A_LOWER,
    syncedAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  });
  assert.equal(replayed.mcpPayload.status, 'interviewing');
  assert.equal(replayed.mcpPayload.notes, 'Phone screen passed');
});

test('markApplicationSynced and CLI apply mark-synced enforce 1-to-1 remoteId integrity', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000011', title: 'Flutter Engineer I' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4000000012', title: 'Flutter Engineer II' }) },
      ],
      { now: NOW },
    );
  });
  recordApplication(home, { jobId: 'linkedin:4000000011', appliedDate: '2026-12-01' }, { now: NOW });
  recordApplication(home, { jobId: 'linkedin:4000000012', appliedDate: '2026-12-01' }, { now: NOW });

  const missingFlag = runCli(home, ['apply', 'mark-synced', 'linkedin:4000000011']);
  assert.equal(missingFlag.status, 2);
  assert.match(JSON.parse(missingFlag.stderr).error, /needs --remote-id/);

  const badUuid = runCli(home, ['apply', 'mark-synced', 'linkedin:4000000011', '--remote-id', 'not-a-uuid']);
  assert.equal(badUuid.status, 2);
  assert.match(JSON.parse(badUuid.stderr).error, /must be a valid UUID/);

  const unknownJob = runCli(home, ['apply', 'mark-synced', 'linkedin:9999999999', '--remote-id', UUID_A]);
  assert.equal(unknownJob.status, 2);
  assert.match(JSON.parse(unknownJob.stderr).error, /was not found/);

  const ok = runCli(home, ['apply', 'mark-synced', 'linkedin:4000000011', '--remote-id', UUID_A]);
  assert.equal(ok.status, 0, ok.stderr);
  const syncedEntry = JSON.parse(ok.stdout);
  assert.equal(syncedEntry.remoteId, UUID_A_LOWER);
  assert.ok(syncedEntry.syncedAt);

  const repeatSame = markApplicationSynced(home, 'linkedin:4000000011', UUID_A_LOWER, { now: '2026-12-04T00:00:00.000Z' });
  assert.equal(repeatSame.remoteId, UUID_A_LOWER);
  assert.equal(repeatSame.syncedAt, syncedEntry.syncedAt);

  const rawBeforeConflict = readFileSync(join(home, 'applications.json'), 'utf8');

  const duplicateRemote = runCli(home, ['apply', 'mark-synced', 'linkedin:4000000012', '--remote-id', UUID_A]);
  assert.equal(duplicateRemote.status, 2);
  assert.match(JSON.parse(duplicateRemote.stderr).error, /already linked to "linkedin:4000000011"/);

  const overwriteRemote = runCli(home, ['apply', 'mark-synced', 'linkedin:4000000011', '--remote-id', UUID_B]);
  assert.equal(overwriteRemote.status, 2);
  assert.match(JSON.parse(overwriteRemote.stderr).error, /already synced with remoteId/);

  assert.equal(readFileSync(join(home, 'applications.json'), 'utf8'), rawBeforeConflict);
});

test('updateApplication and CLI apply update mutate status/notes by jobId or remoteId and reject invalid requests', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000021', title: 'Mobile Dev I' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4000000022', title: 'Mobile Dev II' }) },
      ],
      { now: NOW },
    );
  });
  recordApplication(home, { jobId: 'linkedin:4000000021', appliedDate: '2026-12-01' }, { now: NOW });
  recordApplication(home, { jobId: 'linkedin:4000000022', appliedDate: '2026-12-01' }, { now: NOW });
  markApplicationSynced(home, 'linkedin:4000000021', UUID_A, { now: NOW });
  markApplicationSynced(home, 'linkedin:4000000022', UUID_B, { now: NOW });

  const statusChange = updateApplication(
    home,
    { jobId: 'linkedin:4000000021', status: 'interviewing' },
    { now: '2026-12-02T12:00:00.000Z' },
  );
  assert.equal(statusChange.status, 'interviewing');
  assert.equal(statusChange.statusUpdatedAt, '2026-12-02T12:00:00.000Z');
  assert.equal(statusChange.updatedAt, '2026-12-02T12:00:00.000Z');

  const notesOnly = updateApplication(
    home,
    { remoteId: UUID_A, status: 'interviewing', notes: 'Take-home due Friday' },
    { now: '2026-12-03T12:00:00.000Z' },
  );
  assert.equal(notesOnly.notes, 'Take-home due Friday');
  assert.equal(notesOnly.statusUpdatedAt, '2026-12-02T12:00:00.000Z');
  assert.equal(notesOnly.updatedAt, '2026-12-03T12:00:00.000Z');

  const cliUpdate = runCli(
    home,
    ['apply', 'update'],
    JSON.stringify({ remoteId: UUID_B, status: 'offer', notes: 'Signed offer' }),
  );
  assert.equal(cliUpdate.status, 0, cliUpdate.stderr);
  const cliUpdated = JSON.parse(cliUpdate.stdout);
  assert.equal(cliUpdated.jobId, 'linkedin:4000000022');
  assert.equal(cliUpdated.status, 'offer');

  const rawBeforeInvalid = readFileSync(join(home, 'applications.json'), 'utf8');

  const mismatch = runCli(
    home,
    ['apply', 'update'],
    JSON.stringify({ jobId: 'linkedin:4000000021', remoteId: UUID_B, status: 'rejected' }),
  );
  assert.equal(mismatch.status, 2);
  assert.match(JSON.parse(mismatch.stderr).error, /do not refer to the same application/);

  const missingId = runCli(home, ['apply', 'update'], JSON.stringify({ status: 'rejected' }));
  assert.equal(missingId.status, 2);
  assert.match(JSON.parse(missingId.stderr).error, /Provide jobId or remoteId/);

  const noFields = runCli(home, ['apply', 'update'], JSON.stringify({ jobId: 'linkedin:4000000021' }));
  assert.equal(noFields.status, 2);
  assert.match(JSON.parse(noFields.stderr).error, /Provide at least one field/);

  const badStatus = runCli(home, ['apply', 'update'], JSON.stringify({ jobId: 'linkedin:4000000021', status: 'submitted' }));
  assert.equal(badStatus.status, 2);
  assert.match(JSON.parse(badStatus.stderr).error, /status must be one of/);

  assert.equal(readFileSync(join(home, 'applications.json'), 'utf8'), rawBeforeInvalid);
});

test('listApplications and CLI apply list filter and support legacy submitted entries', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4000000031', title: 'Legacy Job', company: 'Legacy Co' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4000000032', title: 'Synced Job', company: 'Synced Co' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4000000033', title: 'Offer Job', company: 'Offer Co' }) },
      ],
      { now: NOW },
    );
  });

  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({
      jobId: 'linkedin:4000000031',
      profileId: 'mobile',
      cvId: 'cv-legacy',
      submittedAt: '2026-11-15T08:30:00.000Z',
      mode: 'auto',
      ats: 'linkedin',
      status: 'submitted',
      notes: '',
    });
  });

  recordApplication(home, { jobId: 'linkedin:4000000032', appliedDate: '2026-12-01' }, { now: NOW });
  markApplicationSynced(home, 'linkedin:4000000032', UUID_A, { now: NOW });
  recordApplication(home, { jobId: 'linkedin:4000000033', appliedDate: '2026-12-02', status: 'offer' }, { now: '2026-12-02T00:00:00.000Z' });

  const appliedUnsynced = runCli(home, ['apply', 'list', '--status', 'applied', '--unsynced']);
  assert.equal(appliedUnsynced.status, 0, appliedUnsynced.stderr);
  const parsed = JSON.parse(appliedUnsynced.stdout);
  assert.equal(parsed.total, 1);
  assert.equal(parsed.applications[0].jobId, 'linkedin:4000000031');
  assert.equal(parsed.applications[0].status, 'applied');
  assert.equal(parsed.applications[0].title, 'Legacy Job');
  assert.equal(parsed.applications[0].company, 'Legacy Co');
  assert.equal(parsed.applications[0].source, 'linkedin');
  assert.equal(parsed.applications[0].appliedDate, '2026-11-15');

  const allApps = listApplications(home);
  assert.equal(allApps.total, 3);
  assert.deepEqual(
    allApps.applications.map((a) => a.jobId),
    ['linkedin:4000000033', 'linkedin:4000000032', 'linkedin:4000000031'],
  );
});

test('dedupe.mjs preserves applied discovered and ad-hoc jobs across closeUnseenJobs and detects late reposts', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard() }], { now: '2026-11-01T00:00:00.000Z' });
  });

  recordApplication(home, { jobId: 'linkedin:4012345678', appliedDate: '2026-11-02' }, { now: '2026-11-02T00:00:00.000Z' });
  const adhoc = recordApplication(
    home,
    {
      title: 'Principal Mobile Architect',
      company: 'Tailspin Studio',
      location: 'Remote',
      url: 'https://careers.tailspin.example/jobs/55',
      appliedDate: '2026-11-02',
    },
    { now: '2026-11-02T00:00:00.000Z' },
  );

  const jobsDoc = readDocument(home, 'jobs');
  const appsDoc = readDocument(home, 'applications');
  const appliedIds = appliedJobIds(appsDoc);
  const later = '2026-12-17T00:00:00.000Z';

  const closed = closeUnseenJobs(jobsDoc.jobs, {
    now: later,
    source: 'linkedin',
    profileIds: ['mobile'],
    appliedIds,
  });
  assert.deepEqual(closed, []);
  assert.equal(jobsDoc.jobs['linkedin:4012345678'].status, 'applied');
  assert.equal(jobsDoc.jobs[adhoc.jobId].status, 'applied');

  const index = createDuplicateIndex(jobsDoc.jobs, { appliedIds });
  const linkedinRepost = index.findRepost(
    { title: 'Senior Flutter Engineer', company: 'Northwind Labs', location: 'Ho Chi Minh City, Vietnam' },
    later,
  );
  assert.equal(linkedinRepost?.id, 'linkedin:4012345678');

  const adhocRepost = index.findRepost(
    { title: 'Principal Mobile Architect', company: 'Tailspin Studio', location: 'Remote' },
    later,
  );
  assert.equal(adhocRepost?.id, adhoc.jobId);
});

test('selectJobs, unselectJobs, job list, and closeUnseenJobs handle area gate, atomicity, and potential status', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'cross-mobile',
      name: 'Cross Mobile',
      description: 'Flutter & React Native roles',
      cvId: 'cv-cross-1',
      cvTitle: 'Cross Mobile CV',
      search: {
        keywords: ['Flutter', 'React Native'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4100000001', title: 'Platform Lead' }) },
        { profileId: 'cross-mobile', card: linkedInCard({ id: '4100000002', title: 'Backend Go Engineer' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4100000003', title: 'Applied Flutter Engineer' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4100000004', title: 'Closed Flutter Engineer' }) },
      ],
      { now: '2026-11-01T00:00:00.000Z' },
    );
    doc.jobs['linkedin:4100000003'].status = 'applied';
    doc.jobs['linkedin:4100000004'].status = 'closed';
  });

  const manualFitRes = runCli(
    home,
    ['job', 'add'],
    JSON.stringify({
      title: 'Senior Flutter Architect',
      company: 'Manual Co',
      location: 'Remote',
      url: 'https://careers.manual.example/jobs/1',
    }),
  );
  assert.equal(manualFitRes.status, 0, manualFitRes.stderr);
  const manualFitId = JSON.parse(manualFitRes.stdout).id;

  const manualOutRes = runCli(
    home,
    ['job', 'add'],
    JSON.stringify({
      title: 'HR Manager',
      company: 'Manual Co',
      location: 'Remote',
      url: 'https://careers.manual.example/jobs/2',
    }),
  );
  assert.equal(manualOutRes.status, 0, manualOutRes.stderr);
  const manualOutId = JSON.parse(manualOutRes.stdout).id;

  const selProfileMatch = runCli(home, ['job', 'select', 'linkedin:4100000001', '--profile', 'mobile']);
  assert.equal(selProfileMatch.status, 0, selProfileMatch.stderr);
  const selOut = JSON.parse(selProfileMatch.stdout);
  assert.equal(selOut.profileId, 'mobile');
  assert.equal(selOut.cvId, 'cv-mobile-1');
  assert.equal(selOut.selected[0].status, 'potential');
  assert.equal(selOut.selected[0].selectedProfileId, 'mobile');

  const selManualFit = selectJobs(home, [manualFitId], 'mobile');
  assert.equal(selManualFit.selected[0].status, 'potential');
  assert.equal(selManualFit.selected[0].selectedProfileId, 'mobile');

  const reselect = selectJobs(home, [manualFitId], 'cross-mobile');
  assert.equal(reselect.selected[0].status, 'potential');
  assert.equal(reselect.selected[0].selectedProfileId, 'cross-mobile');

  const outAreaCli = runCli(home, ['job', 'select', 'linkedin:4100000002', '--profile', 'mobile']);
  assert.equal(outAreaCli.status, 2);
  assert.equal(JSON.parse(outAreaCli.stderr).error, 'This job is outside the job areas of profile Mobile.');

  const outManualCli = runCli(home, ['job', 'select', manualOutId, '--profile', 'mobile']);
  assert.equal(outManualCli.status, 2);
  assert.equal(JSON.parse(outManualCli.stderr).error, 'This job is outside the job areas of profile Mobile.');

  assert.throws(() => selectJobs(home, ['linkedin:4100000003'], 'mobile'), UserError);
  assert.throws(() => selectJobs(home, ['linkedin:4100000004'], 'mobile'), UserError);

  const beforeMixed = readFileSync(join(home, 'jobs.json'), 'utf8');
  assert.throws(
    () => selectJobs(home, ['linkedin:4100000001', 'linkedin:4100000002'], 'mobile'),
    UserError,
  );
  assert.throws(
    () => selectJobs(home, ['linkedin:4100000001', 'linkedin:4100000004'], 'mobile'),
    UserError,
  );
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), beforeMixed);

  const potentialList = runCli(home, ['job', 'list', '--status', 'potential']);
  assert.equal(potentialList.status, 0, potentialList.stderr);
  const potentialJobs = JSON.parse(potentialList.stdout).jobs;
  assert.equal(potentialJobs.length, 2);
  assert.equal(potentialJobs.find((j) => j.id === 'linkedin:4100000001').selectedProfileId, 'mobile');
  assert.equal(potentialJobs.find((j) => j.id === manualFitId).selectedProfileId, 'cross-mobile');

  const jobsDocForClose = readDocument(home, 'jobs');
  const closed = closeUnseenJobs(jobsDocForClose.jobs, {
    now: '2026-12-20T00:00:00.000Z',
    source: 'linkedin',
    profileIds: ['mobile', 'cross-mobile'],
    appliedIds: [],
  });
  assert.deepEqual(closed, ['linkedin:4100000002']);
  assert.equal(jobsDocForClose.jobs['linkedin:4100000001'].status, 'potential');

  const beforeMixedUnselect = readFileSync(join(home, 'jobs.json'), 'utf8');
  assert.throws(
    () => unselectJobs(home, ['linkedin:4100000001', 'linkedin:4100000003']),
    UserError,
  );
  assert.throws(
    () => unselectJobs(home, ['linkedin:4100000001', 'linkedin:4100000004']),
    UserError,
  );
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), beforeMixedUnselect);

  const unselCli = runCli(home, ['job', 'unselect', 'linkedin:4100000001', 'linkedin:4100000002']);
  assert.equal(unselCli.status, 0, unselCli.stderr);
  const unselOut = JSON.parse(unselCli.stdout);
  assert.equal(unselOut.unselected[0].status, 'new');
  assert.equal(unselOut.unselected[0].selectedProfileId, null);
  assert.equal(unselOut.unselected[1].status, 'new');
  assert.equal(unselOut.unselected[1].selectedProfileId, null);

  const idempotentUnsel = unselectJobs(home, ['linkedin:4100000001']);
  assert.equal(idempotentUnsel.unselected[0].status, 'new');
  assert.equal(idempotentUnsel.unselected[0].selectedProfileId, null);
});

test('recordApplication and CLI apply record handle area checks, CV/profile precedence, and persisted warning replays', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend Go roles',
      cvId: 'cv-backend-1',
      cvTitle: 'Backend CV',
      search: {
        keywords: ['Golang', 'Distributed Systems'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'mobile', card: linkedInCard({ id: '4200000001', title: 'Senior Flutter Engineer' }) },
        { profileId: 'backend', card: linkedInCard({ id: '4200000002', title: 'Senior Golang Engineer' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4200000003', title: 'Senior Flutter Lead' }) },
        { profileId: 'mobile', card: linkedInCard({ id: '4200000004', title: 'Mobile Flutter Specialist' }) },
      ],
      { now: NOW },
    );
  });

  const inArea = recordApplication(
    home,
    { jobId: 'linkedin:4200000001', profileId: 'mobile', appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(inArea.outOfArea, false);
  assert.equal(inArea.warning, null);

  const outAreaCli = runCli(
    home,
    ['apply', 'record'],
    JSON.stringify({ jobId: 'linkedin:4200000002', profileId: 'mobile', appliedDate: '2026-12-01' }),
  );
  assert.equal(outAreaCli.status, 0, outAreaCli.stderr);
  const outArea = JSON.parse(outAreaCli.stdout);
  assert.equal(outArea.outcome, 'recorded');
  assert.equal(outArea.outOfArea, true);
  assert.equal(outArea.warning, "This job is outside Mobile CV's areas.");
  assert.equal(outArea.application.cvId, 'cv-mobile-1');

  updateDocument(home, 'profiles', (doc) => {
    const mobile = doc.profiles.find((p) => p.id === 'mobile');
    mobile.search.keywords = ['Golang'];
  });
  const replayOutArea = recordApplication(
    home,
    { jobId: 'linkedin:4200000002', profileId: 'mobile', appliedDate: '2026-12-01' },
    { now: '2026-12-02T00:00:00.000Z' },
  );
  assert.equal(replayOutArea.outcome, 'already-recorded');
  assert.equal(replayOutArea.outOfArea, true);
  assert.equal(replayOutArea.warning, "This job is outside Mobile CV's areas.");
  assert.equal(listApplications(home).total, 2);

  updateDocument(home, 'profiles', (doc) => {
    const mobile = doc.profiles.find((p) => p.id === 'mobile');
    mobile.search.keywords = ['Flutter'];
  });

  selectJobs(home, ['linkedin:4200000003', 'linkedin:4200000004'], 'mobile');

  const conflictingCv = recordApplication(
    home,
    { jobId: 'linkedin:4200000003', cvId: 'cv-backend-1', appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(conflictingCv.application.profileId, 'backend');
  assert.equal(conflictingCv.application.cvId, 'cv-backend-1');
  assert.equal(conflictingCv.outOfArea, true);
  assert.equal(conflictingCv.warning, "This job is outside Backend CV's areas.");

  const inherited = recordApplication(
    home,
    { jobId: 'linkedin:4200000004', appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(inherited.application.profileId, 'mobile');
  assert.equal(inherited.application.cvId, 'cv-mobile-1');
  assert.equal(inherited.outOfArea, false);
  assert.equal(inherited.warning, null);
});

test('job select and apply record honour a saved cv decide result', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'other',
      name: 'Other',
      description: 'Other roles',
      cvId: 'cv-other',
      cvTitle: 'Other CV',
      search: {
        keywords: ['Rust'],
        locations: ['Remote'],
        workTypes: ['remote'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        { profileId: 'other', card: linkedInCard({ id: '4300000001', url: 'https://www.linkedin.com/jobs/view/4300000001/', company: 'Acme 1', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000002', url: 'https://www.linkedin.com/jobs/view/4300000002/', company: 'Acme 2', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000003', url: 'https://www.linkedin.com/jobs/view/4300000003/', company: 'Acme 3', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000004', url: 'https://www.linkedin.com/jobs/view/4300000004/', company: 'Acme 4', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000005', url: 'https://www.linkedin.com/jobs/view/4300000005/', company: 'Acme 5', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000006', url: 'https://www.linkedin.com/jobs/view/4300000006/', company: 'Acme 6', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000007', url: 'https://www.linkedin.com/jobs/view/4300000007/', company: 'Acme 7', title: 'Backend Go Engineer' }) },
        { profileId: 'other', card: linkedInCard({ id: '4300000008', url: 'https://www.linkedin.com/jobs/view/4300000008/', company: 'Acme 8', title: 'Backend Go Engineer' }) },
      ],
      { now: NOW },
    );
  });

  const expectedErr = (err) =>
    err instanceof UserError && err.message === 'This job is outside the job areas of profile Mobile.';

  assert.throws(() => selectJobs(home, ['linkedin:4300000001'], 'mobile'), expectedErr);

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000001', now: NOW },
  );
  const selected = selectJobs(home, ['linkedin:4300000001'], 'mobile');
  assert.equal(selected.selected[0].status, 'potential');
  assert.equal(selected.selected[0].selectedProfileId, 'mobile');

  const cliDecide = runCli(
    home,
    ['cv', 'decide', 'linkedin:4300000002'],
    JSON.stringify({
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go', 'Kafka'] }],
    }),
  );
  assert.equal(cliDecide.status, 0, cliDecide.stderr);
  const cliSelect = runCli(home, ['job', 'select', 'linkedin:4300000002', '--profile', 'mobile']);
  assert.equal(cliSelect.status, 0, cliSelect.stderr);
  assert.equal(JSON.parse(cliSelect.stdout).selected[0].selectedProfileId, 'mobile');

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-other', profileId: 'other', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000003', now: NOW },
  );
  const otherCvCli = runCli(home, ['job', 'select', 'linkedin:4300000003', '--profile', 'mobile']);
  assert.equal(otherCvCli.status, 2);
  assert.equal(JSON.parse(otherCvCli.stderr).error, 'The saved CV decision chose cv-other, not cv-mobile-1 of profile mobile.');

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka', 'Redis', 'Docker'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go'] }],
    },
    { jobId: 'linkedin:4300000004', now: NOW },
  );
  assert.throws(
    () => selectJobs(home, ['linkedin:4300000004'], 'mobile'),
    (err) => err instanceof UserError && err.message.startsWith('No CV matched linkedin:4300000004 at 60% or more (saved decision needs-variant, best 25%)'),
  );

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000005', now: NOW },
  );
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4300000005'].title = 'Staff Go Engineer';
  });
  assert.throws(() => selectJobs(home, ['linkedin:4300000005'], 'mobile'), expectedErr);

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000006', now: NOW },
  );
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(
      home,
      doc.jobs['linkedin:4300000006'],
      'Updated description\n- Go and Kafka',
      { source: 'board-api', now: NOW },
    );
  });
  assert.throws(() => selectJobs(home, ['linkedin:4300000006'], 'mobile'), expectedErr);

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000007', now: NOW },
  );
  const recordedAccepted = recordApplication(
    home,
    { jobId: 'linkedin:4300000007', profileId: 'mobile', appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(recordedAccepted.outOfArea, false);
  assert.equal(recordedAccepted.warning, null);
  assert.equal(Object.hasOwn(recordedAccepted.application, 'outOfArea'), false);

  decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-other', profileId: 'other', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:4300000008', now: NOW },
  );
  const recordedWarned = recordApplication(
    home,
    { jobId: 'linkedin:4300000008', profileId: 'mobile', appliedDate: '2026-12-01' },
    { now: NOW },
  );
  assert.equal(recordedWarned.outOfArea, true);
  assert.equal(recordedWarned.warning, "This job is outside Mobile CV's areas.");
  assert.equal(recordedWarned.application.outOfArea, true);
});

test('recordApplication sets localDate and default appliedDate from timeZone, and listApplications projects mode', (t) => {
  const home = makeHome(t);
  const recorded = recordApplication(
    home,
    { title: 'Platform Engineer', company: 'Midnight Co' },
    { now: '2026-12-01T20:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
  );
  assert.equal(recorded.application.appliedDate, '2026-12-02');
  assert.equal(recorded.application.localDate, '2026-12-02');
  assert.equal(recorded.application.mode, 'manual');

  const listed = listApplications(home);
  assert.equal(listed.total, 1);
  assert.equal(listed.applications[0].mode, 'manual');
  assert.equal(listed.applications[0].localDate, '2026-12-02');
  assert.equal(listed.applications[0].evidence, null);
});

test('job select refuses a job its saved cv decide result does not support and re-checks a tailored copy', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  const LATER = '2026-12-02T09:00:00.000Z';
  const copy = (id, cvId, tags, review) => ({
    id,
    name: id,
    description: 'Tailored mobile roles',
    cvId,
    cvTitle: `${id} CV`,
    basedOnCvId: 'cv-mobile-1',
    tags,
    ...(review ? { review } : {}),
    search: {
      keywords: ['Flutter'],
      locations: ['Ho Chi Minh City'],
      workTypes: ['hybrid'],
      seniority: ['mid-senior'],
      postedWithin: 'week',
    },
  });
  const passed = { verdict: 'passed', protectedFieldsMatch: true };
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, copy('mobile-go', 'cv-mobile-go', ['Go', 'Kafka', 'Flutter'], passed), NOW);
    upsertProfile(doc, copy('mobile-thin', 'cv-mobile-thin', ['Go'], passed), NOW);
    upsertProfile(doc, copy('mobile-unrev', 'cv-mobile-unrev', ['Go', 'Kafka', 'Flutter'], null), NOW);
  });
  const ids = ['4400000001', '4400000002', '4400000003', '4400000004', '4400000005', '4400000006'];
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      ids.map((id) => ({ profileId: 'mobile', card: linkedInCard({ id, url: `https://www.linkedin.com/jobs/view/${id}/`, company: `Acme ${id}`, title: 'Senior Flutter Go Engineer' }) })),
      { now: NOW },
    );
  });
  const variantDecide = (jobId) => decideCvForJob(
    home,
    { jobTags: ['Go', 'Kafka', 'Redis', 'Flutter'], candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Flutter', 'Go'] }] },
    { jobId, now: NOW },
  );
  const jobOf = (jobId) => readDocument(home, 'jobs').jobs[jobId];

  variantDecide('linkedin:4400000001');
  assert.throws(
    () => selectJobs(home, ['linkedin:4400000001'], 'mobile'),
    (err) => err instanceof UserError && err.message.startsWith('No CV matched linkedin:4400000001 at 60% or more (saved decision needs-variant, best 50%)'),
  );
  assert.equal(jobOf('linkedin:4400000001').status, 'new');

  const copySelected = selectJobs(home, ['linkedin:4400000001'], 'mobile-go', { now: LATER });
  assert.deepEqual(copySelected.selected[0].cvCheck, { ok: true, reason: null });
  const recheck = jobOf('linkedin:4400000001').cvDecision;
  assert.equal(recheck.action, 'use');
  assert.equal(recheck.cvId, 'cv-mobile-go');
  assert.equal(recheck.profileId, 'mobile-go');
  assert.equal(recheck.overlapPercent, 75);
  assert.deepEqual(recheck.jobTags, ['Go', 'Kafka', 'Redis', 'Flutter']);
  assert.equal(recheck.decidedAt, LATER);

  variantDecide('linkedin:4400000002');
  assert.throws(
    () => selectJobs(home, ['linkedin:4400000002'], 'mobile-thin', { now: LATER }),
    (err) => err instanceof UserError && err.message.startsWith('Tailored CV profile mobile-thin does not reach 60% on the saved job tags of linkedin:4400000002'),
  );
  assert.equal(jobOf('linkedin:4400000002').cvDecision.action, 'needs-variant');

  variantDecide('linkedin:4400000003');
  assert.throws(
    () => selectJobs(home, ['linkedin:4400000003'], 'mobile-unrev', { now: LATER }),
    (err) => err instanceof UserError && err.message === 'Tailored CV profile mobile-unrev needs a passed or flagged review with protectedFieldsMatch: true.',
  );
  assert.equal(jobOf('linkedin:4400000003').cvDecision.action, 'needs-variant');

  decideCvForJob(
    home,
    { jobTags: ['Go', 'Kafka'], candidates: [{ cvId: 'cv-mobile-go', profileId: 'mobile-go', tags: ['Go', 'Kafka'] }] },
    { jobId: 'linkedin:4400000004', now: NOW },
  );
  selectJobs(home, ['linkedin:4400000004'], 'mobile-go', { now: LATER });
  assert.equal(jobOf('linkedin:4400000004').cvDecision.overlapPercent, 100);
  assert.equal(jobOf('linkedin:4400000004').cvDecision.decidedAt, NOW);

  const undecided = selectJobs(home, ['linkedin:4400000005'], 'mobile');
  assert.equal(undecided.selected[0].status, 'potential');
  assert.equal(undecided.selected[0].cvCheck.ok, false);
  assert.match(undecided.selected[0].cvCheck.reason, /^Run cv decide linkedin:4400000005 again/);

  variantDecide('linkedin:4400000006');
  const cli = runCli(home, ['job', 'select', 'linkedin:4400000006', '--profile', 'mobile-go']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).selected[0].cvCheck.ok, true);
  const cliDecision = jobOf('linkedin:4400000006').cvDecision;
  assert.equal(cliDecision.action, 'use');
  assert.equal(typeof cliDecision.decidedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(cliDecision.decidedAt)), false);
});

test('job select never promotes a tailored copy that has no tags of its own', (t) => {
  const home = makeHome(t);
  addMobileProfile(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile-notags',
      name: 'mobile-notags',
      description: 'Tailored mobile roles',
      cvId: 'cv-mobile-notags',
      cvTitle: 'mobile-notags CV',
      basedOnCvId: 'cv-mobile-1',
      review: { verdict: 'passed', protectedFieldsMatch: true },
      search: {
        keywords: ['Go', 'Kafka', 'Flutter'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['hybrid'],
        seniority: ['mid-senior'],
        postedWithin: 'week',
      },
    }, NOW);
  });
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard({ id: '4500000001', url: 'https://www.linkedin.com/jobs/view/4500000001/', company: 'Acme 4500000001', title: 'Senior Flutter Go Engineer' }) }], { now: NOW });
  });
  decideCvForJob(
    home,
    { jobTags: ['Go', 'Kafka', 'Redis', 'Flutter'], candidates: [{ cvId: 'cv-mobile-1', profileId: 'mobile', tags: ['Flutter', 'Go'] }] },
    { jobId: 'linkedin:4500000001', now: NOW },
  );
  assert.throws(
    () => selectJobs(home, ['linkedin:4500000001'], 'mobile-notags', { now: '2026-12-02T09:00:00.000Z' }),
    (err) => err instanceof UserError && err.message.startsWith('Tailored CV profile mobile-notags does not reach 60% on the saved job tags of linkedin:4500000001'),
  );
  const decision = readDocument(home, 'jobs').jobs['linkedin:4500000001'].cvDecision;
  assert.equal(decision.action, 'needs-variant');
  assert.equal(decision.decidedAt, NOW);
});

test('buildMcpPayload sends the work type, and names a local PDF CV in the notes because CVBuilderKit cannot link it', () => {
  const entry = { jobId: 'greenhouse:1', title: 'Flutter Engineer', company: 'Acme', source: 'greenhouse', appliedDate: '2026-12-15', status: 'applied', notes: 'Submitted by cv-apply.', location: 'Remote, Singapore', workType: 'remote', cvId: 'local-0123456789abcdef', cvTitle: 'Leader.pdf' };
  const payload = buildMcpPayload(entry);
  assert.equal(payload.workType, 'remote');
  assert.equal('cvId' in payload, false);
  assert.match(payload.notes, /^Submitted by cv-apply\. CV used: Leader\.pdf /);
  assert.equal(buildMcpPayload({ ...entry, notes: payload.notes }).notes, payload.notes);
  const linked = buildMcpPayload({ ...entry, cvId: 'cv-1', workType: 'office' });
  assert.equal(linked.cvId, 'cv-1');
  assert.equal('workType' in linked, false);
  assert.equal(linked.notes, 'Submitted by cv-apply.');
  assert.equal(buildMcpPayload({ ...entry, workType: null }, { workType: 'hybrid' }).workType, 'hybrid');
});
