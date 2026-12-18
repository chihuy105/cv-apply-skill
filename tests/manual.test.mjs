import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  bindApplicationsAccount,
  listApplications,
  listJobs,
  recordApplication,
  selectJobs,
  syncApplication,
} from '../scripts/lib/applications.mjs';
import { decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { closeUnseenJobs } from '../scripts/lib/dedupe.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { addLocalCv, readLocalCv } from '../scripts/lib/local-cv.mjs';
import { MAX_DESCRIPTION, addManualJob, addManualJobFromInput, parseManualJob } from '../scripts/lib/manual.mjs';
import { setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { detectManualSite, jobSiteOf } from '../scripts/lib/sources.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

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

test('detectManualSite and jobSiteOf recognise VN portals by exact host and reject lookalikes', () => {
  const cases = [
    ['https://topcv.vn/viec-lam/backend-123.html', { site: 'topcv', siteLabel: 'TopCV' }],
    ['https://www.topcv.vn/viec-lam/backend-123.html', { site: 'topcv', siteLabel: 'TopCV' }],
    ['https://vietnamworks.com/backend-engineer-123-jv', { site: 'vietnamworks', siteLabel: 'VietnamWorks' }],
    ['https://www.vietnamworks.com/backend-engineer-123-jv', { site: 'vietnamworks', siteLabel: 'VietnamWorks' }],
    ['https://careerviet.vn/vi/tim-viec-lam/backend.123.html', { site: 'careerviet', siteLabel: 'CareerViet' }],
    ['https://www.careerviet.vn/vi/tim-viec-lam/backend.123.html', { site: 'careerviet', siteLabel: 'CareerViet' }],
    ['https://vieclamit.careerviet.vn/vi/tim-viec-lam/backend.123.html', { site: 'careerviet', siteLabel: 'CareerViet' }],
    ['https://glints.com/vn/opportunities/jobs/backend/123', { site: 'glints', siteLabel: 'Glints' }],
    ['https://www.glints.com/vn/opportunities/jobs/backend/123', { site: 'glints', siteLabel: 'Glints' }],
    ['https://cake.me/companies/acme/jobs/backend', { site: 'cake', siteLabel: 'Cake' }],
    ['https://www.cake.me/companies/acme/jobs/backend', { site: 'cake', siteLabel: 'Cake' }],
    ['https://cakeresume.com/companies/acme/jobs/backend', { site: 'cake', siteLabel: 'Cake' }],
    ['https://www.cakeresume.com/companies/acme/jobs/backend', { site: 'cake', siteLabel: 'Cake' }],
    ['https://vieclam24h.vn/it-phan-mem/backend-c1p1.html', { site: 'vieclam24h', siteLabel: 'ViecLam24h' }],
    ['https://www.vieclam24h.vn/it-phan-mem/backend-c1p1.html', { site: 'vieclam24h', siteLabel: 'ViecLam24h' }],
    ['https://jobsgo.vn/viec-lam/backend-123.html', { site: 'jobsgo', siteLabel: 'JobsGO' }],
    ['https://www.jobsgo.vn/viec-lam/backend-123.html', { site: 'jobsgo', siteLabel: 'JobsGO' }],
    ['https://nodeflair.com/jobs/123', { site: 'nodeflair', siteLabel: 'NodeFlair' }],
    ['https://www.nodeflair.com/jobs/123', { site: 'nodeflair', siteLabel: 'NodeFlair' }],
  ];
  for (const [url, expected] of cases) {
    assert.deepEqual(detectManualSite(url), expected, url);
    assert.deepEqual(jobSiteOf({ source: 'manual', url }), expected, url);
  }
  for (const bad of [
    'https://evil-topcv.vn/viec-lam/123',
    'https://topcv.vn.evil.example/viec-lam/123',
    'https://user:pass@topcv.vn/viec-lam/123',
    'ftp://topcv.vn/viec-lam/123',
    'https://careers.example.com/jobs/123',
    'not a url',
  ]) {
    assert.equal(detectManualSite(bad), null, bad);
  }
  assert.deepEqual(jobSiteOf({ source: 'itviec', url: 'https://itviec.com/it-jobs/a-1' }), { site: 'itviec', siteLabel: 'ITviec' });
  assert.deepEqual(jobSiteOf({ source: 'manual', url: 'https://careers.example.com/jobs/1' }), { site: 'manual', siteLabel: 'Added by hand' });
});

test('pasted VN portal links flow smoothly through job add, job list, cv decide, apply handoff, apply record, apply list, and apply sync', async (t) => {
  const home = makeHome(t);
  bindApplicationsAccount(home, { account: { email: 'user@example.com' } }, { now: NOW });
  const tmpPdf = join(home, 'tmp-backend-cv.pdf');
  writeFileSync(tmpPdf, buildPdf(['Nguyen Van B Senior Backend Engineer Go PostgreSQL Docker Redis']), { mode: 0o600 });
  const localCv = addLocalCv(home, tmpPdf, { now: NOW });
  rmSync(tmpPdf, { force: true });
  updateDocument(home, 'config', (config) => {
    setApplicant(config, {
      firstName: 'Nguyen',
      lastName: 'Van B',
      email: 'user@example.com',
      phone: '+84901234567',
      location: 'Ho Chi Minh City',
      cvId: localCv.cvId,
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Go and PostgreSQL backend roles',
      cvId: localCv.cvId,
      cvTitle: 'Backend Local CV',
      tags: ['Go', 'PostgreSQL', 'Docker', 'Redis'],
      search: { keywords: ['Backend'], locations: ['Ho Chi Minh'], workTypes: ['onsite', 'hybrid', 'remote'], postedWithin: 'week' },
    }, NOW, { localCv: (id) => readLocalCv(home, id) });
  });

  const portals = [
    {
      site: 'topcv',
      siteLabel: 'TopCV',
      url: 'https://www.topcv.vn/viec-lam/backend-developer/123456.html',
      title: 'Backend Engineer',
      company: 'TopCV Tech',
      description: 'Yêu cầu công việc\n- Bắt buộc: Go hoặc Rust\n- Thành thạo PostgreSQL, Docker và Redis\nQuyền lợi\n- Thưởng tháng 13',
    },
    {
      site: 'vietnamworks',
      siteLabel: 'VietnamWorks',
      url: 'https://www.vietnamworks.com/senior-backend-engineer-789012-jv',
      title: 'Senior Backend Engineer',
      company: 'VNW Corp',
      description: 'Requirements\n- Experience with Go, PostgreSQL and Docker',
    },
    {
      site: 'careerviet',
      siteLabel: 'CareerViet',
      url: 'https://vieclamit.careerviet.vn/vi/tim-viec-lam/go-engineer.35ABC.html',
      title: 'Go Engineer',
      company: 'CV Labs',
      description: 'Yêu cầu công việc\n- Kinh nghiệm Go, PostgreSQL, Redis và Docker',
    },
  ];

  const addedIds = [];
  for (const item of portals) {
    const added = await addManualJobFromInput(
      home,
      { url: item.url, title: item.title, company: item.company, location: 'Ho Chi Minh', description: item.description },
      { now: NOW, fetchImpl: async () => { throw new Error('must not fetch VN portal'); } },
    );
    assert.equal(added.outcome, 'new');
    assert.equal(added.site, item.site);
    assert.equal(added.siteLabel, item.siteLabel);
    assert.equal(added.hasDescription, true);
    assert.equal(added.job.source, 'manual');
    assert.equal(added.job.site, item.site);
    assert.equal(added.job.siteLabel, item.siteLabel);
    addedIds.push({ ...item, id: added.id });
  }

  const listedJobs = listJobs(home);
  assert.equal(listedJobs.total, 3);
  for (const item of addedIds) {
    const entry = listedJobs.jobs.find((j) => j.id === item.id);
    assert.equal(entry.site, item.site);
    assert.equal(entry.siteLabel, item.siteLabel);

    const decided = decideCvForJob(home, { jobId: item.id }, { now: NOW });
    assert.equal(decided.action, 'use');
    assert.ok(decided.overlapPercent >= 60);

    selectJobs(home, [item.id], 'backend', { now: NOW });
    const handoff = await prepareHandoff(home, item.id, { now: NOW });
    assert.equal(handoff.ready, true);
    assert.equal(handoff.job.site, item.site);
    assert.equal(handoff.job.siteLabel, item.siteLabel);
    assert.equal(handoff.job.hasDescription, true);

    const recorded = recordApplication(home, { jobId: item.id, appliedDate: '2026-12-01' }, { now: NOW });
    assert.equal(recorded.outcome, 'recorded');
    assert.equal(recorded.application.source, 'manual');
    assert.equal(recorded.application.site, item.site);
    assert.equal(recorded.application.siteLabel, item.siteLabel);

    const synced = syncApplication(home, item.id, { account: { account: { email: 'user@example.com' } } });
    assert.equal(synced.mcpPayload.source, 'other');
    assert.equal(synced.mcpPayload.jobUrl, item.url);
  }

  const apps = listApplications(home).applications;
  assert.equal(apps.length, 3);
  for (const item of addedIds) {
    const app = apps.find((a) => a.jobId === item.id);
    assert.equal(app.site, item.site);
    assert.equal(app.siteLabel, item.siteLabel);
  }
});
