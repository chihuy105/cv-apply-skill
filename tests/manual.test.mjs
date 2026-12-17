import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeUnseenJobs } from '../scripts/lib/dedupe.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { MAX_DESCRIPTION, addManualJob, parseManualJob } from '../scripts/lib/manual.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-01T00:00:00.000Z';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-manual-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  updateDocument(home, 'config', (config) => {
    config.companyBlocklist = ['Contoso Ltd'];
  });
  return home;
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

function runCli(home, input) {
  return spawnSync(process.execPath, [cliPath, 'job', 'add'], { env: { ...process.env, CV_APPLY_HOME: home }, input, encoding: 'utf8' });
}

test('parseManualJob validates and cleans input', () => {
  const bad = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ company: 'Acme', url: 'https://example.com/j/1' }, /title is required/],
    [{ title: 'Engineer', url: 'https://example.com/j/1' }, /company is required/],
    [{ title: '   ', company: 'Acme', url: 'https://example.com/j/1' }, /title is required/],
    [{ title: 'Engineer', company: 'Acme' }, /link \(url\) or paste its description/],
    [{ title: 'Engineer', company: 'Acme', description: '  \n ' }, /link \(url\) or paste its description/],
    [{ title: 'x'.repeat(301), company: 'Acme', url: 'https://example.com/j/1' }, /title must be at most 300/],
    [{ title: 'Engineer', company: 'Acme', url: 'https://example.com/j/1', workType: 'office' }, /workType must be one of/],
    [{ title: 'Engineer', company: 'Acme', url: 'ftp://example.com/j/1' }, /http/],
    [{ title: 'Engineer', company: 'Acme', description: 'd'.repeat(MAX_DESCRIPTION + 1) }, /description must be at most/],
    [{ title: 42, company: 'Acme', url: 'https://example.com/j/1' }, /title must be text/],
  ];
  for (const [input, message] of bad) {
    assert.throws(() => parseManualJob(input), (err) => err instanceof UserError && message.test(err.message), String(message));
  }

  const { card, description } = parseManualJob({
    title: ' Senior\u0007  Engineer ',
    company: 'Acme\n',
    location: '',
    workType: 'remote',
    url: 'https://www.linkedin.com/jobs/view/4012345678/?trk=x',
    description: '\r\nLine one\r\n\tLine two\u0000\n',
    extra: 'ignored',
  });
  assert.deepEqual(card, {
    id: '4012345678',
    source: 'linkedin',
    url: 'https://www.linkedin.com/jobs/view/4012345678/',
    title: 'Senior Engineer',
    company: 'Acme',
    location: null,
    workType: 'remote',
    postedAt: null,
    easyApply: null,
    origin: 'manual',
  });
  assert.equal(description, 'Line one\n\tLine two');

  const pastedA = parseManualJob({ title: 'Engineer', company: 'Acme', description: 'Build things.' });
  const pastedB = parseManualJob({ title: 'Engineer', company: 'Acme', description: 'Build   things!' });
  const pastedC = parseManualJob({ title: 'Engineer', company: 'Acme', description: 'Lead a team.' });
  assert.equal(pastedA.card.source, 'manual');
  assert.equal(pastedA.card.url, null);
  assert.match(pastedA.card.id, /^[0-9a-f]{20}$/);
  assert.equal(pastedA.card.id, pastedB.card.id);
  assert.notEqual(pastedA.card.id, pastedC.card.id);
});

test('addManualJob stores a new job with its description file and reports seen-again on a repeat', (t) => {
  const home = makeHome(t);
  const input = { title: 'Platform Engineer', company: 'Fabrikam', location: 'Remote', url: 'https://careers.fabrikam.example/jobs/77', description: 'Own the platform.' };
  const first = addManualJob(home, input, { now: NOW });
  assert.equal(first.outcome, 'new');
  assert.equal(first.duplicateOf, null);
  assert.match(first.id, /^manual:[0-9a-f]{20}$/);
  const stored = readDocument(home, 'jobs').jobs[first.id];
  assert.deepEqual(first.job, stored);
  assert.equal(stored.source, 'manual');
  assert.equal(stored.url, 'https://careers.fabrikam.example/jobs/77');
  assert.deepEqual(stored.profileIds, []);
  assert.equal(stored.origin, 'manual');
  assert.equal(stored.descriptionFile, `descriptions/${first.id.replace(':', '_')}.txt`);
  const file = join(home, stored.descriptionFile);
  assert.equal(readFileSync(file, 'utf8'), 'Own the platform.\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, 'descriptions')).mode & 0o777, 0o700);

  const later = '2026-12-02T00:00:00.000Z';
  const second = addManualJob(home, { ...input, description: 'Changed text.' }, { now: later });
  assert.equal(second.outcome, 'seen-again');
  assert.equal(second.id, first.id);
  assert.equal(second.job.lastSeenAt, later);
  assert.equal(readFileSync(file, 'utf8'), 'Own the platform.\n');
});

test('addManualJob records a pasted copy of a known LinkedIn job as a duplicate and stores no blocklisted job', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard() }], { now: NOW });
  });
  const pasted = addManualJob(
    home,
    { title: 'Senior Flutter Engineer', company: 'northwind labs', location: 'Ho Chi Minh City, Vietnam', description: 'Flutter work.' },
    { now: '2026-12-05T00:00:00.000Z' },
  );
  assert.equal(pasted.outcome, 'duplicate');
  assert.equal(pasted.duplicateOf, 'linkedin:4012345678');
  assert.match(pasted.id, /^manual:[0-9a-f]{20}$/);
  assert.equal(pasted.job.id, 'linkedin:4012345678');
  const jobs = readDocument(home, 'jobs').jobs;
  assert.equal(jobs[pasted.id], undefined);
  assert.deepEqual(jobs['linkedin:4012345678'].alternates.map(({ id, url }) => ({ id, url })), [{ id: pasted.id, url: null }]);
  assert.deepEqual(jobs['linkedin:4012345678'].profileIds, ['mobile']);
  assert.equal(jobs['linkedin:4012345678'].descriptionFile, 'descriptions/linkedin_4012345678.txt');
  assert.equal(readFileSync(join(home, 'descriptions', 'linkedin_4012345678.txt'), 'utf8'), 'Flutter work.\n');

  const blocked = addManualJob(home, { title: 'Engineer', company: '  CONTOSO ltd ', url: 'https://contoso.example/jobs/1' }, { now: NOW });
  assert.deepEqual(blocked, { id: blocked.id, outcome: 'blocked', duplicateOf: null, job: null });
  assert.equal(readDocument(home, 'jobs').jobs[blocked.id], undefined);
});

test('discovery replaces hand-entered details of a LinkedIn job it finds and never closes jobs added by hand', () => {
  const doc = { schemaVersion: 1, jobs: {} };
  const linked = parseManualJob({ title: 'Flutter Dev', company: 'Northwind', url: 'https://www.linkedin.com/jobs/view/4012345678/' });
  const pasted = parseManualJob({ title: 'Data Engineer', company: 'Tailspin', description: 'Pipelines.' });
  mergeJobs(doc, [{ profileId: null, card: linked.card }, { profileId: null, card: pasted.card }], { now: NOW });
  const manualKey = `manual:${pasted.card.id}`;
  assert.equal(doc.jobs['linkedin:4012345678'].origin, 'manual');
  assert.deepEqual(doc.jobs[manualKey].profileIds, []);

  const result = mergeJobs(doc, [{ profileId: 'mobile', card: linkedInCard() }], { now: '2026-12-03T00:00:00.000Z' });
  assert.deepEqual(result.outcomes, [{ profileId: 'mobile', source: 'linkedin', id: 'linkedin:4012345678', outcome: 'seen-again' }]);
  const job = doc.jobs['linkedin:4012345678'];
  assert.equal(job.title, 'Senior Flutter Engineer');
  assert.equal(job.normalizedTitle, 'senior flutter engineer');
  assert.equal(job.company, 'Northwind Labs');
  assert.equal(job.normalizedCompany, 'northwind labs');
  assert.equal(job.location, 'Ho Chi Minh City, Vietnam');
  assert.equal(job.easyApply, true);
  assert.equal(job.origin, undefined);
  assert.deepEqual(job.profileIds, ['mobile']);

  const closed = closeUnseenJobs(doc.jobs, { now: '2027-02-01T00:00:00.000Z', source: 'linkedin', profileIds: ['mobile'], appliedIds: [] });
  assert.deepEqual(closed, ['linkedin:4012345678']);
  assert.equal(doc.jobs[manualKey].status, 'new');
});

test('cv-apply CLI job add prints the result and exits 2 on bad input', (t) => {
  const home = makeHome(t);
  const ok = runCli(home, JSON.stringify({ title: 'Engineer', company: 'Acme', url: 'https://www.linkedin.com/jobs/view/4012345678/' }));
  assert.equal(ok.status, 0, ok.stderr);
  const printed = JSON.parse(ok.stdout);
  assert.equal(printed.outcome, 'new');
  assert.equal(printed.id, 'linkedin:4012345678');
  assert.equal(readDocument(home, 'jobs').jobs['linkedin:4012345678'].origin, 'manual');

  const missing = runCli(home, JSON.stringify({ title: 'Engineer', company: 'Acme' }));
  assert.equal(missing.status, 2);
  assert.match(JSON.parse(missing.stderr).error, /link \(url\) or paste its description/);

  const notJson = runCli(home, 'not json');
  assert.equal(notJson.status, 2);
  assert.match(JSON.parse(notJson.stderr).error, /The job input is not valid JSON/);

  const uninit = runCli(join(home, 'missing'), JSON.stringify({ title: 'Engineer', company: 'Acme', url: 'https://example.com/j/1' }));
  assert.equal(uninit.status, 2);
  assert.match(JSON.parse(uninit.stderr).error, /run init first/);
});

test('addManualJob keys ATS job links by provider id and fills the board when a later link names it', (t) => {
  const home = makeHome(t);
  const viaCompanySite = addManualJob(home, { title: 'Platform Engineer', company: 'Fabrikam', url: 'https://careers.fabrikam.example/jobs?gh_jid=8172510' }, { now: NOW });
  assert.equal(viaCompanySite.outcome, 'new');
  assert.equal(viaCompanySite.id, 'greenhouse:8172510');
  assert.equal(viaCompanySite.job.source, 'greenhouse');
  assert.equal(viaCompanySite.job.sourceId, '8172510');
  assert.equal(viaCompanySite.job.board, null);
  assert.equal(viaCompanySite.job.url, 'https://careers.fabrikam.example/jobs?gh_jid=8172510');
  assert.equal(viaCompanySite.job.origin, 'manual');
  assert.deepEqual(viaCompanySite.job.profileIds, []);

  const viaBoard = addManualJob(home, { title: 'Platform Engineer', company: 'Fabrikam', url: 'https://job-boards.greenhouse.io/fabrikam/jobs/8172510' }, { now: '2026-12-02T00:00:00.000Z' });
  assert.equal(viaBoard.outcome, 'seen-again');
  assert.equal(viaBoard.id, 'greenhouse:8172510');
  const stored = readDocument(home, 'jobs').jobs['greenhouse:8172510'];
  assert.equal(stored.board, 'fabrikam');
  assert.equal(stored.url, 'https://job-boards.greenhouse.io/fabrikam/jobs/8172510');

  const lever = addManualJob(home, { title: 'iOS Engineer', company: 'Tailspin', url: 'https://jobs.lever.co/tailspin/AD208490-4052-4F91-A57E-433F2D1E484B/apply' }, { now: NOW });
  assert.equal(lever.outcome, 'new');
  assert.equal(lever.id, 'lever:ad208490-4052-4f91-a57e-433f2d1e484b');
  assert.equal(lever.job.board, 'tailspin');
  assert.equal(lever.job.url, 'https://jobs.lever.co/tailspin/ad208490-4052-4f91-a57e-433f2d1e484b');

  const linkedIn = addManualJob(home, { title: 'Flutter Dev', company: 'Northwind', url: 'https://www.linkedin.com/jobs/view/4012345678/' }, { now: NOW });
  assert.equal('board' in linkedIn.job, false);
  const pasted = addManualJob(home, { title: 'Data Engineer', company: 'Woodgrove', description: 'Pipelines.' }, { now: NOW });
  assert.equal('board' in pasted.job, false);
});

test('cv-apply CLI job add refuses an ATS link that is not one job', (t) => {
  const home = makeHome(t);
  const result = runCli(home, JSON.stringify({ title: 'Engineer', company: 'Acme', url: 'https://jobs.lever.co/acme' }));
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stderr).error, /This Lever link is not a job link/);
});
