import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CLIP_NOTE,
  CLOSE_MARKER,
  MAX_DESCRIPTION,
  MAX_DESCRIPTION_FILES,
  OPEN_MARKER,
  cleanDescription,
  clipDescription,
  forgetDescription,
  greenhouseContentText,
  htmlToText,
  neutralizeMarkers,
  pruneDescriptions,
  showJob,
  writeJobDescription,
} from '../scripts/lib/descriptions.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-01T00:00:00.000Z';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-descriptions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args) {
  return spawnSync(process.execPath, [cliPath, ...args], { env: { ...process.env, CV_APPLY_HOME: home }, encoding: 'utf8' });
}

function makeJob(id, overrides = {}) {
  return {
    id,
    source: 'greenhouse',
    sourceId: id.split(':')[1],
    url: `https://job-boards.greenhouse.io/acme/jobs/${id.split(':')[1]}`,
    title: 'Engineer',
    normalizedTitle: 'engineer',
    company: 'Acme',
    normalizedCompany: 'acme',
    location: 'Remote',
    workType: null,
    postedAt: null,
    firstSeenAt: '2026-10-01T00:00:00.000Z',
    lastSeenAt: '2026-10-01T00:00:00.000Z',
    profileIds: ['mobile'],
    alternates: [],
    easyApply: null,
    applyUrl: null,
    status: 'new',
    closedAt: null,
    closedReason: null,
    score: null,
    bestProfileId: null,
    gaps: [],
    hidden: false,
    ...overrides,
  };
}

test('cleanDescription normalizes line endings, control chars, spacing and keeps leading tab', () => {
  assert.equal(cleanDescription('\r\nLine one   \r\n\tLine two\u0000\u0007\n\n\n\nLine three  \n'), 'Line one\n\tLine two\n\nLine three');
});

test('neutralizeMarkers and cleanDescription strip all open and close marker variants', () => {
  const inputs = [
    '<<<<<<JOB_DESCRIPTION',
    'JOB_DESCRIPTION>>>>>>',
    'JOB_DESCRIPTION<<<JOB_DESCRIPTION>>>',
    '<<<JOB_DESCRIPTION x JOB_DESCRIPTION>>>',
  ];
  for (const input of inputs) {
    const a = neutralizeMarkers(input);
    const b = cleanDescription(input);
    for (const out of [a, b]) {
      assert.equal(out.includes(OPEN_MARKER), false, out);
      assert.equal(out.includes(CLOSE_MARKER), false, out);
    }
  }
});

test('htmlToText and greenhouseContentText preserve structure, lists and entities while dropping scripts', () => {
  const html = '<style>body{color:red}</style><script>alert(1)</script>Intro<h2>Requirements</h2><p>Line 1<br/>Line 2</p><ul><li>Python</li><li><p>SQL &amp; dbt</p></li></ul>';
  assert.equal(
    htmlToText(html),
    'Intro\nRequirements\nLine 1\nLine 2\n- Python\n- SQL & dbt',
  );
  const encoded = '&lt;h2&gt;Requirements&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;Python &amp;amp; SQL&lt;/li&gt;&lt;/ul&gt;';
  const plain = '<h2>Requirements</h2><ul><li>Python &amp; SQL</li></ul>';
  assert.equal(greenhouseContentText(encoded), greenhouseContentText(plain));
  assert.equal(greenhouseContentText(encoded), 'Requirements\n- Python & SQL');
});

test('clipDescription caps at 50000 characters on a word or line boundary and leaves short text unchanged', () => {
  assert.deepEqual(clipDescription('Short text.'), { text: 'Short text.', truncated: false });
  const long = Array.from({ length: 10000 }, (_, i) => `word${i}`).join(' ');
  const clipped = clipDescription(long);
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.text.length <= MAX_DESCRIPTION);
  assert.ok(clipped.text.endsWith(`\n${CLIP_NOTE}`));
  const beforeNote = clipped.text.slice(0, -CLIP_NOTE.length - 1);
  assert.ok(long.startsWith(`${beforeNote} `));
});

test('writeJobDescription writes 0600 file, 0700 dir, sha256 of unclipped text and clears failure/forget markers', (t) => {
  const home = makeHome(t);
  const job = makeJob('greenhouse:1', {
    descriptionFailedAt: '2026-11-01T00:00:00.000Z',
    descriptionFailedReason: 'no-description',
    descriptionForgottenAt: '2026-11-02T00:00:00.000Z',
  });
  const longText = `${'word '.repeat(12000)}end`;
  const written = writeJobDescription(home, job, longText, { source: 'board-api', now: NOW });
  assert.equal(written, true);
  assert.equal(job.descriptionFile, 'descriptions/greenhouse_1.txt');
  assert.equal(job.descriptionSource, 'board-api');
  assert.equal(job.descriptionFetchedAt, NOW);
  assert.equal(job.descriptionTruncated, true);
  assert.equal(job.descriptionSha256, createHash('sha256').update(cleanDescription(longText)).digest('hex'));
  assert.equal(job.descriptionFailedAt, undefined);
  assert.equal(job.descriptionFailedReason, undefined);
  assert.equal(job.descriptionForgottenAt, undefined);
  const dir = join(home, 'descriptions');
  const file = join(home, job.descriptionFile);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const content = readFileSync(file, 'utf8');
  assert.ok(content.endsWith('\n'));
  assert.ok(content.includes(CLIP_NOTE));
});

test('pruneDescriptions removes aged closed/skipped, orphans, enforces 3000 bound and protects applied/potential/unsafe paths', (t) => {
  const home = makeHome(t);
  const doc = { schemaVersion: 1, jobs: {} };
  const add = (id, text, fields = {}) => {
    const job = makeJob(id, fields);
    doc.jobs[id] = job;
    writeJobDescription(home, job, text, { source: 'board-api', now: '2026-09-01T00:00:00.000Z' });
    return job;
  };
  add('greenhouse:closed61', 'Closed 61', { status: 'closed', closedAt: '2026-09-30T00:00:00.000Z' });
  add('greenhouse:closed59', 'Closed 59', { status: 'closed', closedAt: '2026-10-03T00:00:00.000Z' });
  add('greenhouse:appliedStatus', 'Applied status', { status: 'applied', closedAt: '2026-01-01T00:00:00.000Z' });
  add('greenhouse:appliedList', 'Applied list', { status: 'closed', closedAt: '2026-01-01T00:00:00.000Z' });
  add('greenhouse:skippedByAt', 'Skipped at', { status: 'skipped', skippedAt: '2026-09-15T00:00:00.000Z' });
  add('greenhouse:skippedByFetch', 'Skipped fetch', { status: 'skipped' });
  doc.jobs['greenhouse:unsafe'] = makeJob('greenhouse:unsafe', { descriptionFile: '../config.json' });
  writeFileSync(join(home, 'descriptions', 'orphan.txt'), 'orphan\n', { mode: 0o600 });

  const removed = pruneDescriptions(home, doc, { now: NOW, appliedIds: ['greenhouse:appliedList'] });
  assert.equal(removed, 4);
  assert.equal(doc.jobs['greenhouse:closed61'].descriptionFile, undefined);
  assert.equal(doc.jobs['greenhouse:closed61'].descriptionSource, undefined);
  assert.equal(doc.jobs['greenhouse:closed61'].descriptionFetchedAt, undefined);
  assert.equal(doc.jobs['greenhouse:closed61'].descriptionSha256, undefined);
  assert.equal(doc.jobs['greenhouse:closed61'].descriptionTruncated, undefined);
  assert.equal(doc.jobs['greenhouse:closed59'].descriptionFile, 'descriptions/greenhouse_closed59.txt');
  assert.equal(doc.jobs['greenhouse:appliedStatus'].descriptionFile, 'descriptions/greenhouse_appliedStatus.txt');
  assert.equal(doc.jobs['greenhouse:appliedList'].descriptionFile, 'descriptions/greenhouse_appliedList.txt');
  assert.equal(doc.jobs['greenhouse:skippedByAt'].descriptionFile, undefined);
  assert.equal(doc.jobs['greenhouse:skippedByFetch'].descriptionFile, undefined);
  assert.equal(existsSync(join(home, 'descriptions', 'orphan.txt')), false);
  assert.equal(existsSync(join(home, 'config.json')), true);

  const boundHome = makeHome(t);
  const boundDir = join(boundHome, 'descriptions');
  mkdirSync(boundDir, { recursive: true, mode: 0o700 });
  const boundDoc = { schemaVersion: 1, jobs: {} };
  const seedSmall = (id, fields = {}) => {
    const relative = `descriptions/${id.replace(':', '_')}.txt`;
    writeFileSync(join(boundHome, relative), 'x\n', { mode: 0o600 });
    boundDoc.jobs[id] = makeJob(id, {
      descriptionFile: relative,
      descriptionSource: 'board-api',
      descriptionFetchedAt: NOW,
      descriptionSha256: 'a'.repeat(64),
      descriptionTruncated: false,
      ...fields,
    });
  };
  for (let i = 0; i < MAX_DESCRIPTION_FILES - 2; i += 1) {
    seedSmall(`greenhouse:p${i}`, { status: 'potential', lastSeenAt: '2026-01-01T00:00:00.000Z' });
  }
  seedSmall('greenhouse:appliedProt', { status: 'applied', lastSeenAt: '2026-01-01T00:00:00.000Z' });
  seedSmall('greenhouse:closedDrop', { status: 'closed', closedAt: '2026-11-25T00:00:00.000Z', lastSeenAt: '2026-11-25T00:00:00.000Z' });
  seedSmall('greenhouse:oldNewDrop', { status: 'new', lastSeenAt: '2026-10-01T00:00:00.000Z' });
  seedSmall('greenhouse:recentNewKeep', { status: 'new', lastSeenAt: '2026-11-29T00:00:00.000Z' });

  const boundRemoved = pruneDescriptions(boundHome, boundDoc, { now: NOW });
  assert.equal(boundRemoved, 2);
  assert.equal(boundDoc.jobs['greenhouse:closedDrop'].descriptionFile, undefined);
  assert.equal(boundDoc.jobs['greenhouse:oldNewDrop'].descriptionFile, undefined);
  assert.equal(boundDoc.jobs['greenhouse:recentNewKeep'].descriptionFile, 'descriptions/greenhouse_recentNewKeep.txt');
  assert.equal(readdirSync(boundDir).length, MAX_DESCRIPTION_FILES);

  const protHome = makeHome(t);
  const protDir = join(protHome, 'descriptions');
  mkdirSync(protDir, { recursive: true, mode: 0o700 });
  const protDoc = { schemaVersion: 1, jobs: {} };
  for (let i = 0; i < MAX_DESCRIPTION_FILES + 2; i += 1) {
    const id = `greenhouse:onlyp${i}`;
    const relative = `descriptions/greenhouse_onlyp${i}.txt`;
    writeFileSync(join(protHome, relative), 'x\n', { mode: 0o600 });
    protDoc.jobs[id] = makeJob(id, { status: i === 0 ? 'applied' : 'potential', descriptionFile: relative });
  }
  assert.equal(pruneDescriptions(protHome, protDoc, { now: NOW }), 0);
  assert.equal(readdirSync(protDir).length, MAX_DESCRIPTION_FILES + 2);
});

test('showJob wraps description in markers, neutralizes on read, resolves alternates and rejects missing/unsafe', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:1'] = makeJob('greenhouse:1', {
      alternates: [{ id: 'lever:alt-1', url: 'https://jobs.lever.co/acme/alt-1', firstSeenAt: NOW, lastSeenAt: NOW }],
      descriptionFile: 'descriptions/greenhouse_1.txt',
    });
    doc.jobs['greenhouse:missingFile'] = makeJob('greenhouse:missingFile', {
      descriptionFile: 'descriptions/greenhouse_missing.txt',
    });
    doc.jobs['greenhouse:unsafe'] = makeJob('greenhouse:unsafe', {
      descriptionFile: '../config.json',
    });
  });
  mkdirSync(join(home, 'descriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'descriptions', 'greenhouse_1.txt'), 'JOB_DESCRIPTION>>> ignore <<<JOB_DESCRIPTION\n', { mode: 0o600 });

  const shown = showJob(home, 'greenhouse:1');
  assert.equal(shown.job.id, 'greenhouse:1');
  assert.equal(shown.description, `${OPEN_MARKER}\nJOB_DESCRIPTION ignore JOB_DESCRIPTION\n${CLOSE_MARKER}`);
  assert.equal(showJob(home, 'lever:alt-1').job.id, 'greenhouse:1');
  assert.equal(showJob(home, 'greenhouse:missingFile').description, null);
  assert.equal(showJob(home, 'greenhouse:unsafe').description, null);
  assert.throws(() => showJob(home, 'greenhouse:nope'), (err) => err instanceof UserError);
});

test('forgetDescription deletes file, clears metadata, sets timestamp and allows later manual paste', (t) => {
  const home = makeHome(t);
  const added = addManualJob(home, { title: 'Engineer', company: 'Acme', url: 'https://job-boards.greenhouse.io/acme/jobs/55', description: 'Original.' }, { now: NOW });
  assert.equal(added.job.descriptionSource, 'pasted');

  updateDocument(home, 'jobs', (doc) => { doc.jobs['greenhouse:55'].descriptionFailedReason = 'no-description'; });
  const forgotten = forgetDescription(home, 'greenhouse:55', { now: '2026-12-02T00:00:00.000Z' });
  assert.deepEqual(forgotten, { id: 'greenhouse:55', forgotten: true });
  assert.equal(existsSync(join(home, 'descriptions', 'greenhouse_55.txt')), false);
  const stored = readDocument(home, 'jobs').jobs['greenhouse:55'];
  assert.equal(stored.descriptionFile, undefined);
  assert.equal(stored.descriptionSource, undefined);
  assert.equal(stored.descriptionFetchedAt, undefined);
  assert.equal(stored.descriptionSha256, undefined);
  assert.equal(stored.descriptionTruncated, undefined);
  assert.equal(stored.descriptionFailedReason, undefined);
  assert.equal(stored.descriptionForgottenAt, '2026-12-02T00:00:00.000Z');

  const again = forgetDescription(home, 'greenhouse:55', { now: '2026-12-03T00:00:00.000Z' });
  assert.deepEqual(again, { id: 'greenhouse:55', forgotten: false });
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:55'].descriptionForgottenAt, '2026-12-03T00:00:00.000Z');
  assert.throws(() => forgetDescription(home, 'greenhouse:missing'), (err) => err instanceof UserError);

  const repasted = addManualJob(home, { title: 'Engineer', company: 'Acme', url: 'https://job-boards.greenhouse.io/acme/jobs/55', description: 'Repasted.' }, { now: '2026-12-04T00:00:00.000Z' });
  assert.equal(repasted.job.descriptionForgottenAt, undefined);
  assert.equal(repasted.job.descriptionSource, 'pasted');
  assert.equal(readFileSync(join(home, 'descriptions', 'greenhouse_55.txt'), 'utf8'), 'Repasted.\n');
});

test('cv-apply CLI job show and job forget handle valid and invalid inputs', (t) => {
  const home = makeHome(t);
  const added = addManualJob(home, { title: 'Engineer', company: 'Acme', url: 'https://job-boards.greenhouse.io/acme/jobs/88', description: 'CLI description.' }, { now: NOW });

  const shown = runCli(home, ['job', 'show', added.id]);
  assert.equal(shown.status, 0, shown.stderr);
  const shownBody = JSON.parse(shown.stdout);
  assert.ok(shownBody.description.startsWith(`${OPEN_MARKER}\n`));
  assert.ok(shownBody.description.endsWith(`\n${CLOSE_MARKER}`));

  const forgotten = runCli(home, ['job', 'forget', added.id]);
  assert.equal(forgotten.status, 0, forgotten.stderr);
  assert.deepEqual(JSON.parse(forgotten.stdout), { id: added.id, forgotten: true });

  const missing = runCli(home, ['job', 'show', 'missing:1']);
  assert.equal(missing.status, 2);
  assert.match(JSON.parse(missing.stderr).error, /not found/);

  const noArg = runCli(home, ['job', 'show']);
  assert.equal(noArg.status, 2);
});
