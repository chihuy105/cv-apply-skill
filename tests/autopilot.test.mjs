import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectJobs } from '../scripts/lib/applications.mjs';
import { UNATTENDED_MATCH_PERCENT, addHold, prepareApply, readyApply, recordApplyStop } from '../scripts/lib/apply.mjs';
import { autopilotReadiness, checkReachable, formatAutopilotPreview, preflightAutopilot, previewAutopilot, reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { installPriorities } from '../scripts/lib/priorities.mjs';
import { answerQuestion, saveForm } from '../scripts/lib/questions.mjs';
import { rejectJob } from '../scripts/lib/rejection-learning.mjs';
import { AUTOPILOT_NOTICE, buildStatus, enableApply, enableAutopilot, setApplicant, setDailyCap, upsertProfile, useOwnPdf } from '../scripts/lib/settings.mjs';
import { DISCOVER_LOCK_DIR, UserError, acquireApplyLock, defaultDocument, initHome, readDocument, readOptionalDocument, releaseApplyLock, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const DESCRIPTION = 'Requirements\n- Build and maintain backend services with Go and PostgreSQL\n- Kubernetes';
const BACKEND_TAGS = ['backend', 'go', 'postgresql', 'kubernetes'];

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-autopilot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', TZ: 'UTC' },
  });
}

function profileInput(overrides = {}) {
  return {
    id: 'backend',
    name: 'Backend',
    description: 'Backend roles',
    cvId: 'cv-backend',
    cvTitle: 'Backend CV',
    tags: BACKEND_TAGS,
    search: { keywords: ['Backend'], locations: ['Remote'], workTypes: ['remote'] },
    ...overrides,
  };
}

function setupConfig(home, { cap = 3, sources = ['greenhouse', 'lever', 'linkedin'], autopilot = true } = {}) {
  updateDocument(home, 'config', (config) => {
    for (const source of sources) enableApply(config, source, true, NOW);
    config.browser.signedInAt = NOW;
    config.autoSubmit = { dailyCap: cap, riskAcceptedAt: NOW };
    if (autopilot) enableAutopilot(config, true, NOW);
  });
}

function setupProfiles(home, inputs = [profileInput()]) {
  updateDocument(home, 'profiles', (doc) => {
    for (const input of inputs) upsertProfile(doc, input, NOW);
  });
}

function job(id, overrides = {}) {
  const [source, sourceId] = id.split(':');
  const urls = {
    greenhouse: `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`,
    lever: `https://jobs.lever.co/acme/${sourceId}`,
    ashby: `https://jobs.ashbyhq.com/acme/${sourceId}`,
    linkedin: `https://www.linkedin.com/jobs/view/${sourceId}/`,
  };
  return {
    id,
    source,
    sourceId,
    url: urls[source],
    title: 'Backend Engineer',
    company: `Company ${sourceId}`,
    location: 'Remote',
    workType: 'remote',
    status: 'new',
    firstSeenAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-09T00:00:00.000Z',
    alternates: [],
    profileIds: [],
    easyApply: source === 'linkedin' ? true : null,
    ...overrides,
  };
}

function addJobs(home, jobs, { description = DESCRIPTION, decision = { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 100 } } = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  updateDocument(home, 'jobs', (doc) => {
    for (const item of jobs) {
      doc.jobs[item.id] = item;
      if (description !== null && !item.noDescription) writeJobDescription(home, item, description, { source: 'board-api', now: NOW });
      delete item.noDescription;
      if (decision !== null && !item.noDecision) {
        item.cvDecision = buildCvDecisionRecord(
          home,
          profilesDoc,
          item,
          { jobTags: BACKEND_TAGS, jobTagSource: 'job-description', ...decision },
          NOW,
        );
      }
      delete item.noDecision;
    }
  });
}

function shortlist(home, options = {}) {
  return shortlistAutopilot(home, { now: NOW, timeZone: TZ, ...options });
}

function jobsOf(home) {
  return readDocument(home, 'jobs').jobs;
}

function world(t, options = {}) {
  const home = makeHome(t);
  setupConfig(home, options);
  setupProfiles(home);
  return home;
}

function okStatus(overrides = {}) {
  return {
    missing: [],
    agentBrowser: { installed: true, version: '0.40.0', minimum: '0.38.1', supported: true },
    connector: { verifiedAt: NOW, cvCount: 2 },
    browser: { signedInAt: NOW },
    apply: {
      sources: [{ source: 'greenhouse', on: true }, { source: 'lever', on: false }, { source: 'ashby', on: false }, { source: 'linkedin', on: false }],
      linkedinApplyRiskAcceptedAt: null,
      linkedinOff: null,
      cap: { effectiveCap: 3, usedToday: 1, remainingToday: 2 },
      applicant: { confirmedAt: NOW, cvId: 'cv-backend' },
      held: 0,
      pending: 0,
      unattended: { on: true, aiAnswers: { on: true } },
    },
    profiles: [{ id: 'backend' }],
    ...overrides,
  };
}

function withApply(overrides) {
  const status = okStatus();
  status.apply = { ...status.apply, ...overrides };
  return status;
}

const STANDARD_OK = { missing: [] };
const ids = (list) => list.map((item) => item.id);

test('preflight is ready when nothing blocks, and lists info', () => {
  const result = preflightAutopilot({ status: okStatus(), standard: STANDARD_OK, profiles: { profiles: [{ id: 'backend', search: { workTypes: ['remote'] } }] } });
  assert.equal(result.ready, true);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(ids(result.info), ['cap-remaining']);
  assert.match(result.info[0].reason, /2 of 3/);
});

test('preflight blockers each carry id, reason and fix', () => {
  const cases = [
    ['setup', okStatus({ missing: ['pdf:backend'] })],
    ['agent-browser', okStatus({ agentBrowser: { installed: false, version: null, minimum: '0.38.1', supported: false } })],
    ['applicant', withApply({ applicant: null })],
    ['cap', withApply({ cap: { effectiveCap: 0, usedToday: 0, remainingToday: 0 } })],
    ['apply-source', withApply({ sources: [{ source: 'greenhouse', on: false }] })],
    ['profiles', okStatus({ profiles: [] })],
  ];
  for (const [id, status] of cases) {
    const result = preflightAutopilot({ status, standard: STANDARD_OK });
    assert.equal(result.ready, false, id);
    const blocker = result.blockers.find((item) => item.id === id);
    assert.ok(blocker, `${id} blocker`);
    assert.ok(blocker.reason && blocker.fix, `${id} reason and fix`);
  }
  const setup = preflightAutopilot({ status: okStatus({ missing: ['pdf:backend', 'connector'] }), standard: STANDARD_OK }).blockers.find((item) => item.id === 'setup');
  assert.match(setup.reason, /pdf:backend/);
  assert.doesNotMatch(setup.reason, /connector/);
});

test('preflight blocks on an unverified connector with its own blocker, not as setup', () => {
  const result = preflightAutopilot({ status: okStatus({ missing: ['connector'], connector: { verifiedAt: null, cvCount: null } }), standard: STANDARD_OK });
  assert.equal(result.ready, false);
  assert.deepEqual(ids(result.blockers), ['connector']);
  assert.match(result.blockers[0].reason, /never by using a browser/);
  assert.deepEqual(ids(result.warnings), []);
  const profiles = preflightAutopilot({ status: okStatus({ missing: ['search-profiles'], profiles: [] }), standard: STANDARD_OK });
  assert.deepEqual(ids(profiles.blockers), ['profiles']);
});

test('preflight treats an Ashby-only apply source as no usable source', () => {
  const result = preflightAutopilot({ status: withApply({ sources: [{ source: 'ashby', on: true }] }), standard: STANDARD_OK });
  assert.equal(result.ready, false);
  assert.match(result.blockers.find((item) => item.id === 'apply-source').reason, /Ashby/);
});

test('preflight LinkedIn blocker covers sign-in, risk acceptance and a LinkedIn stop', () => {
  const linkedinOn = [{ source: 'linkedin', on: true }];
  const base = { sources: linkedinOn, linkedinApplyRiskAcceptedAt: NOW };
  assert.equal(preflightAutopilot({ status: withApply(base), standard: STANDARD_OK }).ready, true);
  const unsigned = preflightAutopilot({ status: { ...withApply(base), browser: { signedInAt: null } }, standard: STANDARD_OK });
  assert.match(unsigned.blockers.find((item) => item.id === 'linkedin').reason, /not signed in/);
  const noRisk = preflightAutopilot({ status: withApply({ ...base, linkedinApplyRiskAcceptedAt: null }), standard: STANDARD_OK });
  assert.match(noRisk.blockers.find((item) => item.id === 'linkedin').reason, /not accepted/);
  const off = preflightAutopilot({ status: withApply({ ...base, linkedinOff: { reason: 'captcha', at: NOW } }), standard: STANDARD_OK });
  assert.match(off.blockers.find((item) => item.id === 'linkedin').reason, /captcha/);
  const offSource = preflightAutopilot({ status: { ...okStatus(), browser: { signedInAt: null } }, standard: STANDARD_OK });
  assert.equal(offSource.blockers.some((item) => item.id === 'linkedin'), false);
});

test('preflight warnings never block: standard answers, work types and LinkedIn network', () => {
  const result = preflightAutopilot({
    status: okStatus(),
    standard: { missing: ['salary', 'notice'] },
    profiles: { profiles: [{ id: 'backend', search: { workTypes: [] } }, { id: 'ops', search: { workTypes: ['remote'] } }, { id: 'data', search: {} }] },
    network: { linkedin: { host: 'www.linkedin.com', reachable: false, ms: 8000, reason: 'timed out after 8s' } },
  });
  assert.equal(result.ready, true);
  assert.deepEqual(ids(result.warnings), ['standard-answers', 'worktype', 'worktype', 'linkedin-network']);
  assert.match(result.warnings.find((item) => item.id === 'standard-answers').reason, /salary, notice/);
  const worktypes = result.warnings.filter((item) => item.id === 'worktype');
  assert.match(worktypes[0].reason, /backend/);
  assert.match(worktypes[0].reason, /searches any work type/);
  assert.match(worktypes[1].reason, /data/);
  const network = result.warnings.find((item) => item.id === 'linkedin-network');
  assert.match(network.reason, /timed out after 8s/);
  assert.match(network.fix, /Greenhouse and Lever jobs are unaffected/);
  const reachable = preflightAutopilot({ status: okStatus(), standard: STANDARD_OK, network: { linkedin: { reachable: true, reason: null } } });
  assert.deepEqual(reachable.warnings, []);
});

test('preflight info reports AI answers off, held and pending counts', () => {
  const status = withApply({ held: 2, pending: 1, unattended: { on: true, aiAnswers: { on: false } } });
  const result = preflightAutopilot({ status, standard: STANDARD_OK });
  assert.deepEqual(ids(result.info), ['ai-answers', 'held', 'pending', 'cap-remaining']);
  assert.match(result.info[0].reason, /wait for you/);
  assert.match(result.info[1].reason, /^2 jobs/);
  assert.match(result.info[2].reason, /^1 submit is/);
});

test('preflight works on a real buildStatus on the Claude in Chrome path', () => {
  const config = defaultDocument('config');
  const profiles = defaultDocument('profiles');
  const status = buildStatus({ home: '/tmp/cv-apply-autopilot', config, profiles, agentBrowserVersion: '0.40.0', browserProfileExists: false, fileExists: () => true, browser: 'chrome', now: NOW, timeZone: TZ });
  const result = preflightAutopilot({ status, standard: { missing: [] }, profiles });
  assert.deepEqual(ids(result.blockers), ['applicant', 'cap', 'apply-source', 'profiles', 'connector']);
  assert.deepEqual(ids(result.warnings), []);
});

function fakeConnect(behaviour) {
  const calls = [];
  const connect = (options) => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    calls.push({ options, socket });
    queueMicrotask(() => behaviour(socket));
    return socket;
  };
  return { connect, calls };
}

test('checkReachable reports a completed TLS handshake and destroys the socket', async () => {
  const { connect, calls } = fakeConnect((socket) => socket.emit('secureConnect'));
  const result = await checkReachable('www.linkedin.com', { connect });
  assert.equal(result.host, 'www.linkedin.com');
  assert.equal(result.reachable, true);
  assert.equal(result.reason, null);
  assert.equal(typeof result.ms, 'number');
  assert.deepEqual(calls[0].options, { host: 'www.linkedin.com', port: 443, servername: 'www.linkedin.com' });
  assert.equal(calls[0].socket.destroyed, true);
});

test('checkReachable times out without throwing and destroys the socket', async () => {
  const { connect, calls } = fakeConnect(() => {});
  const result = await checkReachable('example.test', { connect, timeoutMs: 20, port: 8443 });
  assert.equal(result.reachable, false);
  assert.equal(result.reason, 'timed out after 0.02s');
  assert.equal(calls[0].options.port, 8443);
  assert.equal(calls[0].socket.destroyed, true);
  const slow = await checkReachable('example.test', { connect, timeoutMs: 1000 });
  assert.equal(slow.reason, 'timed out after 1s');
});

test('checkReachable reports an error code, a message, a close and a synchronous throw', async () => {
  const coded = await checkReachable('example.test', { connect: fakeConnect((socket) => socket.emit('error', Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }))).connect });
  assert.deepEqual({ reachable: coded.reachable, reason: coded.reason }, { reachable: false, reason: 'ECONNREFUSED' });
  const plain = await checkReachable('example.test', { connect: fakeConnect((socket) => socket.emit('error', new Error('something   went wrong'))).connect });
  assert.equal(plain.reason, 'something went wrong');
  const closed = await checkReachable('example.test', { connect: fakeConnect((socket) => socket.emit('close')).connect });
  assert.equal(closed.reason, 'connection closed');
  const thrown = await checkReachable('example.test', {
    connect: () => {
      throw Object.assign(new Error('bad'), { code: 'ERR_INVALID_ARG_VALUE' });
    },
  });
  assert.deepEqual({ reachable: thrown.reachable, reason: thrown.reason }, { reachable: false, reason: 'ERR_INVALID_ARG_VALUE' });
});

test('shortlist refuses unless both autopilot and unattended sending are on', (t) => {
  const off = world(t, { autopilot: false });
  assert.throws(() => shortlist(off), (err) => err instanceof UserError && /Autopilot is off/.test(err.message));
  const half = world(t, { autopilot: false });
  updateDocument(half, 'config', (config) => {
    config.apply.autopilot = { enabledAt: NOW, riskAcceptedAt: NOW };
  });
  assert.throws(() => shortlist(half), (err) => err instanceof UserError && /Autopilot is off/.test(err.message));
});

test('shortlist refuses while an application is in progress', (t) => {
  const home = world(t);
  acquireApplyLock(home, 'greenhouse:1', NOW);
  assert.throws(() => shortlist(home), (err) => err instanceof UserError && /in progress/.test(err.message));
});

test('shortlist selects an eligible job of each unattended source with the profile that holds its CV', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:101'), job('lever:aaaa0000-0000-4000-8000-000000000001'), job('linkedin:4200000001')]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.source).sort(), ['greenhouse', 'lever', 'linkedin']);
  for (const item of result.selected) {
    assert.equal(item.profileId, 'backend');
    assert.equal(item.overlapPercent, 100);
    assert.ok(item.fitSummary);
    assert.equal(item.fitSummary.metCount > 0, true);
    assert.equal(jobsOf(home)[item.jobId].status, 'potential');
    assert.equal(jobsOf(home)[item.jobId].selectedProfileId, 'backend');
  }
  assert.equal(result.queueBefore, 0);
  assert.equal(result.decided, 0);
  assert.deepEqual(result.skipped, {});
  assert.match(result.note, /Nothing was opened or sent/);
});

test('shortlist never selects Ashby, EU Greenhouse, a non-Easy-Apply LinkedIn job or a manual job', (t) => {
  const home = world(t);
  addJobs(home, [
    job('ashby:7e5a2b1c-0000-4000-8000-000000000001'),
    job('greenhouse:102', { url: 'https://job-boards.eu.greenhouse.io/acme/jobs/102' }),
    job('greenhouse:eu-103'),
    job('linkedin:4200000002', { easyApply: false }),
    job('linkedin:4200000003', { easyApply: null }),
    job('manual:abc'),
    job('greenhouse:104'),
  ]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:104']);
  assert.equal(result.skipped['not-unattended-source'], 6);
  for (const id of ['ashby:7e5a2b1c-0000-4000-8000-000000000001', 'greenhouse:102', 'greenhouse:eu-103', 'linkedin:4200000002', 'linkedin:4200000003', 'manual:abc']) {
    assert.equal(jobsOf(home)[id].status, 'new', id);
  }
});

test('shortlist skips low matches, needs-variant jobs and jobs outside the match, and keeps the 75 percent line', (t) => {
  const home = world(t);
  assert.equal(UNATTENDED_MATCH_PERCENT, 75);
  addJobs(home, [job('greenhouse:201')], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 75 } });
  addJobs(home, [job('greenhouse:202')], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 74.99 } });
  addJobs(home, [job('greenhouse:203')], { decision: { action: 'needs-variant', cvId: null, profileId: null, overlapPercent: 40 } });
  addJobs(home, [job('greenhouse:204')], { decision: { action: 'needs-variant-confirm', cvId: null, profileId: null, overlapPercent: 5 } });
  addJobs(home, [job('greenhouse:205')], { decision: { cvId: 'cv-other', profileId: 'other', overlapPercent: 90 } });
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:201']);
  assert.equal(result.skipped['low-match'], 1);
  assert.equal(result.skipped['needs-variant'], 2);
  assert.equal(result.skipped.profile, 1);
  assert.deepEqual(result.needsVariant.sort(), ['greenhouse:203', 'greenhouse:204']);
});

test('shortlist applies the work type, blocklist, duplicate, company and source checks', (t) => {
  const home = world(t, { sources: ['greenhouse'] });
  updateDocument(home, 'config', (config) => {
    config.companyBlocklist = ['Blocked Co'];
  });
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push({ jobId: 'greenhouse:301', source: 'greenhouse', company: 'Already Applied', status: 'applied', appliedDate: '2026-11-01', submittedAt: '2026-11-01T10:00:00.000Z', mode: 'auto' });
    doc.applications.push({ jobId: 'greenhouse:999', source: 'greenhouse', company: 'Recent Co', status: 'applied', appliedDate: '2026-12-05', submittedAt: '2026-12-05T10:00:00.000Z', mode: 'auto' });
  });
  addJobs(home, [
    job('greenhouse:300', { workType: 'onsite' }),
    job('greenhouse:301'),
    job('greenhouse:302', { company: 'Blocked Co' }),
    job('greenhouse:303', { company: 'Recent Co' }),
    job('lever:11111111-1111-4111-8111-111111111111'),
    job('greenhouse:304'),
  ]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:304']);
  assert.equal(result.skipped.worktype, 1);
  assert.equal(result.skipped.duplicate, 1);
  assert.equal(result.skipped.blocklist, 1);
  assert.equal(result.skipped.company, 1);
  assert.equal(result.skipped.source, 1);
});

test('shortlist skips a job whose description is missing, lists it and never decides it', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:401', { noDescription: true, noDecision: true })]);
  addJobs(home, [job('greenhouse:402')]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:402']);
  assert.deepEqual(result.noDescription, ['greenhouse:401']);
  assert.equal(result.skipped['no-description'], 1);
  assert.equal(result.decided, 0);
  assert.equal(jobsOf(home)['greenhouse:401'].cvDecision, undefined);
});

test('shortlist decides jobs that have a description but no current decision', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:501', { noDecision: true }), job('greenhouse:502', { noDecision: true })]);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:502'].cvDecision = { action: 'use', cvId: 'cv-backend', profileId: 'backend', overlapPercent: 100, jobTitle: 'An older title', descriptionSha256: doc.jobs['greenhouse:502'].descriptionSha256, decidedAt: NOW };
  });
  addJobs(home, [job('greenhouse:503', { company: 'Other Co' })], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 100 } });
  const result = shortlist(home);
  assert.equal(result.decided, 2);
  assert.equal(result.selected.length, 3);
  assert.equal(jobsOf(home)['greenhouse:501'].cvDecision.action, 'use');
  assert.equal(jobsOf(home)['greenhouse:501'].cvDecision.decidedAt, NOW);
  assert.equal(jobsOf(home)['greenhouse:502'].cvDecision.jobTitle, 'Backend Engineer');
});

test('shortlist saves a needs-variant decision for a poor match and does not select it', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:511', { title: 'Frontend Engineer', noDecision: true })], { description: 'Requirements\n- React and TypeScript' });
  const result = shortlist(home);
  assert.equal(result.decided, 1);
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.needsVariant, ['greenhouse:511']);
  assert.match(jobsOf(home)['greenhouse:511'].cvDecision.action, /^needs-variant/);
});

test('shortlist takes at most one job per company, ranks by match then recency, and skips companies already queued', (t) => {
  const home = world(t);
  addJobs(home, [
    job('greenhouse:601', { company: 'Twin Co', lastSeenAt: '2026-12-01T00:00:00.000Z' }),
    job('greenhouse:602', { company: 'Twin Co, Inc.', lastSeenAt: '2026-12-09T00:00:00.000Z' }),
    job('greenhouse:603', { company: 'Queued Co' }),
    job('greenhouse:604', { company: 'Solo Co' }),
  ]);
  addJobs(home, [job('greenhouse:605', { company: 'Queued Co', status: 'potential', selectedProfileId: 'backend' })]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId).sort(), ['greenhouse:602', 'greenhouse:604']);
  assert.equal(result.skipped['company-queued'], 2);
  assert.equal(result.queueBefore, 1);
  assert.equal(jobsOf(home)['greenhouse:601'].status, 'new');

  const ranked = world(t);
  addJobs(ranked, [job('greenhouse:611', { lastSeenAt: '2026-12-02T00:00:00.000Z' }), job('greenhouse:612', { lastSeenAt: '2026-12-08T00:00:00.000Z' })]);
  addJobs(ranked, [job('greenhouse:613', { lastSeenAt: '2026-12-01T00:00:00.000Z' })], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 100 } });
  updateDocument(ranked, 'jobs', (doc) => {
    doc.jobs['greenhouse:611'].cvDecision.overlapPercent = 80;
    doc.jobs['greenhouse:612'].cvDecision.overlapPercent = 80;
  });
  assert.deepEqual(shortlist(ranked).selected.map((item) => item.jobId), ['greenhouse:613', 'greenhouse:612', 'greenhouse:611']);
});

test('shortlist fills the queue up to the target: twice the cap, between 3 and 20, or --max', (t) => {
  const many = (home, count) => addJobs(home, Array.from({ length: count }, (_, index) => job(`greenhouse:${700 + index}`)));

  const capThree = world(t, { cap: 3 });
  many(capThree, 10);
  const first = shortlist(capThree);
  assert.equal(first.target, 6);
  assert.equal(first.selected.length, 6);
  assert.equal(first.skipped['queue-full'], 4);
  const again = shortlist(capThree);
  assert.equal(again.queueBefore, 6);
  assert.equal(again.selected.length, 0);
  assert.equal(again.skipped['queue-full'], 4);

  const capOne = world(t, { cap: 1 });
  many(capOne, 10);
  assert.equal(shortlist(capOne).target, 3);

  const capTen = world(t, { cap: 10 });
  many(capTen, 25);
  const big = shortlist(capTen);
  assert.equal(big.target, 20);
  assert.equal(big.selected.length, 20);

  const capped = world(t, { cap: 3 });
  many(capped, 10);
  const max = shortlist(capped, { max: 2 });
  assert.equal(max.target, 2);
  assert.equal(max.selected.length, 2);
  assert.equal(shortlist(capped, { max: '4' }).selected.length, 2);
  assert.throws(() => shortlist(capped, { max: '-1' }), (err) => err instanceof UserError && /--max/.test(err.message));
  assert.throws(() => shortlist(capped, { max: 'many' }), (err) => err instanceof UserError && /--max/.test(err.message));
});

test('shortlist can be limited to chosen profiles and refuses an unknown one', (t) => {
  const home = makeHome(t);
  setupConfig(home);
  setupProfiles(home, [
    profileInput(),
    profileInput({ id: 'data', name: 'Data', cvId: 'cv-data', cvTitle: 'Data CV', search: { keywords: ['Data'], locations: ['Remote'], workTypes: ['remote'] } }),
  ]);
  addJobs(home, [job('greenhouse:801')], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 100 } });
  addJobs(home, [job('greenhouse:802')], { decision: { cvId: 'cv-data', profileId: 'data', overlapPercent: 100 } });
  const only = shortlist(home, { profileIds: ['data'] });
  assert.deepEqual(only.selected.map((item) => [item.jobId, item.profileId]), [['greenhouse:802', 'data']]);
  assert.equal(only.skipped.profile, 1);
  const rest = shortlist(home);
  assert.deepEqual(rest.selected.map((item) => [item.jobId, item.profileId]), [['greenhouse:801', 'backend']]);
  assert.throws(() => shortlist(home, { profileIds: ['nope'] }), (err) => err instanceof UserError && /No search profile/.test(err.message));
});

test('shortlist leaves jobs that are not new alone', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:901', { status: 'skipped' }), job('greenhouse:902', { status: 'applied' }), job('greenhouse:903', { status: 'closed' }), job('greenhouse:904', { hidden: true }), job('greenhouse:905')]);
  const result = shortlist(home);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:905']);
  assert.deepEqual(result.skipped, {});
});

function reportWorld(t) {
  const home = world(t);
  addJobs(home, [
    job('greenhouse:1001', { company: 'Held Co', status: 'potential', selectedProfileId: 'backend' }),
    job('greenhouse:1002', { company: 'Blocked Co', status: 'potential', selectedProfileId: 'backend' }),
    job('greenhouse:1003', { company: 'Sent Co', status: 'applied' }),
    job('greenhouse:1004', { company: 'Old Co', status: 'applied' }),
    job('greenhouse:1005', { company: 'Pending Co', status: 'applied' }),
  ]);
  updateDocument(home, 'applications', (doc) => {
    doc.applications.push(
      { jobId: 'greenhouse:1003', source: 'greenhouse', title: 'Backend Engineer', company: 'Sent Co', status: 'applied', appliedDate: '2026-12-10', localDate: '2026-12-10', submittedAt: '2026-12-10T08:00:00.000Z', mode: 'auto', remoteId: '6f9619ff-8b86-4011-b42d-00c04fc964ff' },
      { jobId: 'greenhouse:1004', source: 'greenhouse', title: 'Backend Engineer', company: 'Old Co', status: 'applied', appliedDate: '2026-12-01', localDate: '2026-12-01', submittedAt: '2026-12-01T08:00:00.000Z', mode: 'assisted' },
      { jobId: 'lever:newer', source: 'lever', title: 'Platform Engineer', company: 'Newer Co', status: 'applied', appliedDate: '2026-12-10', localDate: '2026-12-10', submittedAt: '2026-12-10T09:00:00.000Z', mode: 'auto' },
    );
  });
  updateDocument(home, 'pending', (doc) => {
    doc.pending.push({ jobId: 'greenhouse:1005', source: 'greenhouse', title: 'Backend Engineer', company: 'Pending Co', mode: 'auto', submittedAt: '2026-12-10T09:30:00.000Z', localDate: '2026-12-10' });
  });
  addHold(home, { jobId: 'greenhouse:1001', kind: 'check', reason: 'A human check is on screen.', now: '2026-12-10T09:45:00.000Z' });
  return home;
}

test('report lists what was sent, what waits for the user and today\'s cap', (t) => {
  const home = reportWorld(t);
  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(report.generatedAt, NOW);
  assert.deepEqual(report.autopilot, { on: true, enabledAt: NOW });
  assert.equal(report.since, '2026-12-09T10:00:00.000Z');
  assert.equal(report.dashboardUrl, 'https://cvbuilderkit.com/applications');
  assert.deepEqual(report.sent.map((item) => [item.jobId, item.synced]), [['lever:newer', false], ['greenhouse:1003', true]]);
  assert.deepEqual(Object.keys(report.sent[0]).sort(), ['company', 'jobId', 'mode', 'source', 'submittedAt', 'synced', 'title']);
  assert.equal(report.sent[0].company, 'Newer Co');
  assert.equal(report.today.sent, 3);
  assert.equal(report.today.capRemaining, 0);
  assert.equal(report.today.pausedToday, false);
  assert.equal(report.today.linkedinOff, null);
  assert.equal(typeof report.today.linkedinRemaining, 'number');
  assert.deepEqual(report.needsYou.held, [{ jobId: 'greenhouse:1001', title: 'Backend Engineer', company: 'Held Co', kind: 'check', reason: 'A human check is on screen.', at: '2026-12-10T09:45:00.000Z' }]);
  assert.equal(report.needsYou.pending.length, 1);
  assert.equal(report.needsYou.pending[0].jobId, 'greenhouse:1005');
  assert.equal(report.needsYou.pending[0].company, 'Pending Co');
  assert.deepEqual(report.needsYou.blocked.map((item) => item.jobId), ['greenhouse:1002']);
  const blocked = report.needsYou.blocked[0];
  assert.equal(blocked.company, 'Blocked Co');
  assert.ok(blocked.blockers.length > 0);
  assert.ok(blocked.blockers.every((entry) => typeof entry.gate === 'string' && entry.gate !== 'limits'));
  assert.deepEqual(blocked.questions, []);
  assert.deepEqual(report.needsYou.unsynced.jobIds.sort(), ['greenhouse:1004', 'lever:newer']);
  assert.equal(report.needsYou.unsynced.count, 2);
  assert.match(report.needsYou.unsynced.action, /apply mark-synced/);
  assert.equal(report.queue.shortlisted, 2);
  assert.equal(report.queue.ready, 0);
  assert.match(report.note, /text from the job site/);
});

test('report honours since and rejects a bad timestamp', (t) => {
  const home = reportWorld(t);
  const wide = reportAutopilot(home, { since: '2026-11-30T00:00:00Z', now: NOW, timeZone: TZ });
  assert.equal(wide.since, '2026-11-30T00:00:00.000Z');
  assert.equal(wide.sent.length, 3);
  const narrow = reportAutopilot(home, { since: '2026-12-10T08:30:00Z', now: NOW, timeZone: TZ });
  assert.deepEqual(narrow.sent.map((item) => item.jobId), ['lever:newer']);
  assert.throws(() => reportAutopilot(home, { since: 'yesterday', now: NOW, timeZone: TZ }), (err) => err instanceof UserError && /--since/.test(err.message));
});

test('report is read-only and works with autopilot off', (t) => {
  const home = world(t, { autopilot: false });
  const before = JSON.stringify([readDocument(home, 'config'), readDocument(home, 'jobs'), readDocument(home, 'applications')]);
  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(report.autopilot, { on: false, enabledAt: null });
  assert.deepEqual(report.sent, []);
  assert.deepEqual(report.needsYou.held, []);
  assert.equal(JSON.stringify([readDocument(home, 'config'), readDocument(home, 'jobs'), readDocument(home, 'applications')]), before);
});

test('CLI autopilot on needs --accept-risk, then the preflight, then turns autopilot and unattended on', (t) => {
  const home = makeHome(t);
  const noRisk = runCli(home, ['autopilot', 'on']);
  assert.equal(noRisk.status, 2);
  assert.ok(JSON.parse(noRisk.stderr).error.includes(AUTOPILOT_NOTICE));
  assert.match(JSON.parse(noRisk.stderr).error, /--accept-risk/);

  const blocked = runCli(home, ['autopilot', 'on', '--accept-risk']);
  assert.equal(blocked.status, 2);
  assert.match(JSON.parse(blocked.stderr).error, /Autopilot cannot start yet/);
  assert.equal(readDocument(home, 'config').apply.autopilot ?? null, null);
  assert.equal(readDocument(home, 'config').apply.unattended ?? null, null);
});

test('CLI autopilot preflight, on, status, off, shortlist and report end to end', (t) => {
  const home = makeHome(t);
  setupConfig(home, { autopilot: false });
  setupProfiles(home);
  updateDocument(home, 'config', (config) => {
    setApplicant(config, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', cvId: 'cv-backend' }, { confirmed: true, now: NOW });
    config.connector = { verifiedAt: NOW, cvCount: 1 };
  });
  const pre = runCli(home, ['autopilot', 'preflight']);
  assert.equal(pre.status, 0, pre.stderr);
  const preflight = JSON.parse(pre.stdout);
  assert.equal(preflight.ready, false);
  assert.ok(ids(preflight.blockers).includes('agent-browser'));
  assert.ok(Array.isArray(preflight.warnings) && Array.isArray(preflight.info));

  const shortlistOff = runCli(home, ['autopilot', 'shortlist']);
  assert.equal(shortlistOff.status, 2);
  assert.match(JSON.parse(shortlistOff.stderr).error, /Autopilot is off/);

  updateDocument(home, 'config', (config) => enableAutopilot(config, true, NOW));
  const status = JSON.parse(runCli(home, ['status', '--browser', 'chrome']).stdout);
  assert.deepEqual(status.apply.autopilot, { on: true, enabledAt: NOW, riskAcceptedAt: NOW });
  assert.equal(status.apply.unattended.on, true);

  addJobs(home, [job('greenhouse:1101')]);
  const listed = runCli(home, ['autopilot', 'shortlist', '--max', '1', '--profile', 'backend']);
  assert.equal(listed.status, 0, listed.stderr);
  const result = JSON.parse(listed.stdout);
  assert.deepEqual(result.selected.map((item) => item.jobId), ['greenhouse:1101']);
  assert.equal(result.target, 1);
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:1101'].status, 'potential');

  const reported = runCli(home, ['autopilot', 'report', '--since', '2026-12-01T00:00:00Z']);
  assert.equal(reported.status, 0, reported.stderr);
  const report = JSON.parse(reported.stdout);
  assert.equal(report.autopilot.on, true);
  assert.equal(report.since, '2026-12-01T00:00:00.000Z');
  assert.equal(report.queue.shortlisted, 1);
  assert.equal(runCli(home, ['autopilot', 'report', '--since', 'soon']).status, 2);

  const off = runCli(home, ['autopilot', 'off']);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(off.stdout), { autopilot: false, wasOn: true, unattendedWasOn: true });
  const config = readDocument(home, 'config');
  assert.equal(config.apply.autopilot, null);
  assert.equal(config.apply.unattended, null);
  assert.equal(runCli(home, ['autopilot', 'bogus']).status, 2);
  assert.equal(runCli(home, ['autopilot', 'preflight', '--browser', 'firefox']).status, 2);
});

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');

function fullReadyHome(t, { sources = ['greenhouse', 'linkedin'], cap = 5, autopilot = true } = {}) {
  const home = world(t, { cap, sources, autopilot });
  mkdirSync(join(home, 'pdfs'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'pdfs/backend.pdf'), PDF_BYTES, { mode: 0o600 });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  updateDocument(home, 'config', (config) => {
    setApplicant(config, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', cvId: 'cv-backend' }, { confirmed: true, now: NOW });
    config.connector = { verifiedAt: NOW, cvCount: 1 };
    if (sources.includes('linkedin')) {
      config.browser.signedInAt = NOW;
    }
  });
  return home;
}

function seedKnownForm(home, jobId, { complete = true, fields = [] } = {}) {
  const source = jobId.split(':')[0];
  saveForm(home, jobId, {
    source,
    formUrl: 'https://example.com',
    fetchedAt: NOW,
    readFrom: 'api',
    page: { region: 'us', url: 'https://job-boards.greenhouse.io/acme/jobs/1' },
    standard: [],
    fields,
    onScreenOnly: [],
    ...(source === 'linkedin' && complete
      ? { progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW } }
      : {}),
  });
}

test('readiness separates setupComplete, runtime route availability, eligible queue, and canSendNow', (t) => {
  const home = fullReadyHome(t, { sources: ['linkedin'], cap: 3, autopilot: false });
  const stubBrowser = join(home, '..', 'agent-browser');
  writeFileSync(stubBrowser, '#!/bin/sh\necho "agent-browser 0.40.0"\n', { mode: 0o755 });
  chmodSync(stubBrowser, 0o755);
  const runWithBrowser = (args, input) =>
    spawnSync(process.execPath, [cliPath, ...args], {
      encoding: 'utf8',
      input,
      env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: stubBrowser, TZ: 'UTC' },
    });

  const outsideReadiness = autopilotReadiness(home, {
    now: '2026-12-10T22:00:00.000Z',
    timeZone: 'UTC',
    agentBrowserVersion: '0.40.0',
    browserProfileExists: true,
  });
  const outsidePreflight = preflightAutopilot({
    status: outsideReadiness.status,
    standard: STANDARD_OK,
    profiles: readDocument(home, 'profiles'),
    readiness: outsideReadiness,
  });
  assert.equal(outsidePreflight.setupComplete, true);
  assert.equal(outsidePreflight.ready, false);
  assert.equal(outsidePreflight.canSendNow, false);
  assert.match(outsidePreflight.info.find((item) => item.id === 'cap-remaining').reason, /raw/i);

  const pacedHome = fullReadyHome(t, { sources: ['greenhouse'], cap: 3, autopilot: true });
  updateDocument(pacedHome, 'pending', (doc) => {
    doc.limits = { pacing: { nextAt: { greenhouse: '2026-12-10T12:05:00.000Z' } } };
  });
  const pacedReal = autopilotReadiness(pacedHome, {
    now: '2026-12-10T12:00:00.000Z',
    timeZone: 'UTC',
    agentBrowserVersion: '0.40.0',
    browserProfileExists: true,
  });
  const pacedPreflight = preflightAutopilot({
    status: { ...pacedReal.status, readiness: pacedReal },
    standard: STANDARD_OK,
    profiles: readDocument(pacedHome, 'profiles'),
  });
  assert.equal(pacedPreflight.ready, false);
  assert.equal(pacedPreflight.nextRestart.at, '2026-12-10T12:05:00.000Z');
  const minimalPaused = preflightAutopilot({ status: withApply({ pausedToday: true }), standard: STANDARD_OK });
  assert.equal(minimalPaused.ready, false);
  assert.equal(minimalPaused.nextRestart, null);

  const todayUtc = new Date().toISOString().slice(0, 10);
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { linkedin: { pausedUtcDate: todayUtc } };
  });
  const onRes = runWithBrowser(['autopilot', 'on', '--accept-risk']);
  assert.equal(onRes.status, 0, onRes.stderr);
  const onOut = JSON.parse(onRes.stdout);
  assert.equal(onOut.autopilot, true);
  assert.equal(Object.hasOwn(onOut, 'canSendNow'), false);
  assert.equal(Object.hasOwn(onOut, 'routes'), false);

  const snapshotBefore = ['config.json', 'pending.json', 'jobs.json', 'applications.json'].map((f) => readFileSync(join(home, f), 'utf8'));
  const preRes = runWithBrowser(['autopilot', 'preflight', '--browser', 'chrome']);
  assert.equal(preRes.status, 0, preRes.stderr);
  const pre = JSON.parse(preRes.stdout);
  assert.equal(pre.setupComplete, true);
  assert.equal(pre.ready, false);
  assert.equal(pre.canSendNow, false);
  assert.equal(pre.pausedToday, false);
  assert.equal(pre.linkedinPausedToday, true);
  assert.equal(pre.effectivePaused, true);
  assert.equal(pre.routes.linkedin.available, false);
  assert.equal(pre.routes.linkedin.effectiveRemaining, 0);
  assert.ok(pre.routes.linkedin.rawRemaining > 0);
  assert.ok(pre.nextRestart && pre.nextRestart.at && pre.nextRestart.local && pre.nextRestart.timeZone);
  assert.equal(pre.nextRestart.subjectToRecheck, true);
  assert.doesNotMatch(JSON.stringify(pre.blockers), /toggle|turn off pause|clear pause/i);

  const statusRes = runWithBrowser(['status', '--browser', 'chrome']);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const st = JSON.parse(statusRes.stdout);
  assert.equal(st.setupComplete, true);
  assert.equal(st.readiness.ready, false);
  assert.equal(st.readiness.effectivePaused, true);
  assert.equal(st.readiness.cap.effectiveRemaining, 0);
  assert.ok(st.readiness.cap.rawRemaining > 0);
  assert.equal(st.readiness.routes.linkedin.effectiveRemaining, 0);

  const cliReportRes = runWithBrowser(['autopilot', 'report']);
  assert.equal(cliReportRes.status, 0, cliReportRes.stderr);
  const cliReport = JSON.parse(cliReportRes.stdout);
  assert.equal(cliReport.setupComplete, true);
  assert.equal(cliReport.ready, false);
  assert.equal(cliReport.today.effectivePaused, true);
  assert.equal(cliReport.today.capRemaining, 0);
  assert.ok(cliReport.today.capRawRemaining > 0);
  const snapshotAfter = ['config.json', 'pending.json', 'jobs.json', 'applications.json'].map((f) => readFileSync(join(home, f), 'utf8'));
  assert.deepEqual(snapshotAfter, snapshotBefore);
});

test('readiness handles mixed routes, source-only setup failures, eligible shortlist exclusions, unattended off, locks, pacing, DST and ramp', (t) => {
  const mixedSetupHome = fullReadyHome(t, { sources: ['greenhouse', 'linkedin'], cap: 5, autopilot: true });
  addJobs(mixedSetupHome, [job('greenhouse:1001', { status: 'potential', selectedProfileId: 'backend' })]);
  seedKnownForm(mixedSetupHome, 'greenhouse:1001');
  updateDocument(mixedSetupHome, 'config', (config) => {
    config.browser.signedInAt = null;
  });
  const mixedSetup = autopilotReadiness(mixedSetupHome, { now: NOW, timeZone: TZ });
  assert.equal(mixedSetup.setupComplete, false);
  assert.equal(mixedSetup.ready, false);
  assert.equal(mixedSetup.canSendNow, false);
  assert.equal(mixedSetup.queue.canSendNow, false);
  assert.equal(mixedSetup.queue.ready, 0);
  assert.equal(mixedSetup.queue.eligible, 1);
  assert.equal(mixedSetup.routes.greenhouse.setupOk, true);
  assert.equal(mixedSetup.routes.greenhouse.available, true);
  assert.equal(mixedSetup.routes.greenhouse.eligibleJobs, 1);
  assert.equal(mixedSetup.routes.linkedin.setupOk, false);
  assert.equal(mixedSetup.routes.linkedin.available, false);
  assert.ok(mixedSetup.setupBlockers.some((item) => item.id === 'linkedin'));
  assert.ok(mixedSetup.reasons.some((reason) => /not signed in/i.test(reason)));
  const mixedSetupPreflight = preflightAutopilot({ status: mixedSetup.status, standard: STANDARD_OK, readiness: mixedSetup });
  assert.equal(mixedSetupPreflight.setupComplete, false);
  assert.equal(mixedSetupPreflight.ready, false);
  assert.equal(mixedSetupPreflight.canSendNow, false);
  const mixedSetupReport = reportAutopilot(mixedSetupHome, { now: NOW, timeZone: TZ });
  assert.equal(mixedSetupReport.setupComplete, false);
  assert.equal(mixedSetupReport.ready, false);
  assert.equal(mixedSetupReport.canSendNow, false);
  assert.equal(mixedSetupReport.queue.eligible, 1);
  assert.equal(mixedSetupReport.queue.ready, 0);
  assert.ok(mixedSetupReport.setupBlockers.some((item) => item.id === 'linkedin'));
  assert.ok(mixedSetupReport.reasons.some((reason) => /not signed in/i.test(reason)));

  const home = fullReadyHome(t, { sources: ['greenhouse', 'linkedin'], cap: 5, autopilot: true });
  addJobs(home, [
    job('linkedin:4200000001', { status: 'potential', selectedProfileId: 'backend', easyApply: true }),
    job('ashby:7e5a2b1c-0000-4000-8000-000000000001', { status: 'potential', selectedProfileId: 'backend' }),
    job('greenhouse:1002', { url: 'https://job-boards.eu.greenhouse.io/acme/jobs/1002', status: 'potential', selectedProfileId: 'backend' }),
    job('greenhouse:1003', { status: 'potential', selectedProfileId: 'backend' }),
    job('greenhouse:1004', { status: 'potential', selectedProfileId: 'backend' }),
  ]);
  addJobs(home, [job('greenhouse:1005', { status: 'potential', selectedProfileId: 'backend' })], { decision: { cvId: 'cv-backend', profileId: 'backend', overlapPercent: 60 } });
  seedKnownForm(home, 'linkedin:4200000001');
  seedKnownForm(home, 'greenhouse:1004');
  seedKnownForm(home, 'greenhouse:1005');
  addHold(home, { jobId: 'greenhouse:1004', kind: 'check', reason: 'Captcha', now: NOW });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = { linkedin: { pausedUtcDate: '2026-12-10' } };
  });

  const mixedReport = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(mixedReport.setupComplete, true);
  assert.equal(mixedReport.ready, true);
  assert.equal(mixedReport.today.pausedToday, false);
  assert.equal(mixedReport.today.linkedinPausedToday, true);
  assert.equal(mixedReport.today.effectivePaused, false);
  assert.equal(mixedReport.today.linkedinRemaining, 0);
  assert.ok(mixedReport.today.linkedinRawRemaining > 0);
  assert.equal(mixedReport.queue.eligible, 1);
  assert.equal(mixedReport.queue.ready, 0);
  assert.equal(mixedReport.canSendNow, false);
  assert.equal(mixedReport.routes.greenhouse.available, true);
  assert.equal(mixedReport.routes.linkedin.available, false);

  addJobs(home, [job('greenhouse:1006', { status: 'potential', selectedProfileId: 'backend' })]);
  seedKnownForm(home, 'greenhouse:1006');
  const activeReport = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(activeReport.queue.eligible, 2);
  assert.equal(activeReport.queue.ready, 1);
  assert.equal(activeReport.canSendNow, true);

  updateDocument(home, 'config', (config) => {
    config.apply.autopilot = null;
    config.apply.unattended = null;
  });
  const assistedReport = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(assistedReport.queue.eligible, 0);
  assert.equal(assistedReport.queue.ready, 0);
  assert.equal(assistedReport.queue.unattendedEnabled, false);
  assert.equal(assistedReport.canSendNow, false);

  updateDocument(home, 'config', (config) => enableAutopilot(config, true, NOW));
  acquireApplyLock(home, 'greenhouse:1006', NOW);
  const beforeConfig = JSON.stringify(readDocument(home, 'config'));
  const beforeJobs = JSON.stringify(readDocument(home, 'jobs'));
  const lockReport = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(lockReport.ready, false);
  assert.equal(lockReport.canSendNow, false);
  assert.ok(lockReport.today.lock);
  assert.equal(lockReport.nextRestart.at, lockReport.today.lock.expiresAt);
  assert.equal(JSON.stringify(readDocument(home, 'config')), beforeConfig);
  assert.equal(JSON.stringify(readDocument(home, 'jobs')), beforeJobs);
  releaseApplyLock(home, 'greenhouse:1006', NOW);

  const emptyHome = fullReadyHome(t, { sources: ['greenhouse'], cap: 5, autopilot: true });
  const emptyReport = reportAutopilot(emptyHome, { now: NOW, timeZone: TZ });
  assert.equal(emptyReport.setupComplete, true);
  assert.equal(emptyReport.ready, true);
  assert.equal(emptyReport.canSendNow, false);
  assert.equal(emptyReport.queue.eligible, 0);

  updateDocument(emptyHome, 'pending', (doc) => {
    doc.limits = { pausedLocalDate: '2026-12-10' };
  });
  const localPaused = reportAutopilot(emptyHome, { now: NOW, timeZone: 'Asia/Ho_Chi_Minh' });
  assert.equal(localPaused.ready, false);
  assert.equal(localPaused.today.pausedToday, true);
  assert.equal(localPaused.today.effectivePaused, true);
  assert.equal(localPaused.today.capRemaining, 0);
  assert.equal(localPaused.today.capRawRemaining, 5);
  assert.equal(localPaused.nextRestart.timeZone, 'Asia/Ho_Chi_Minh');
  assert.equal(localPaused.nextRestart.local, '2026-12-11 00:00');
  updateDocument(emptyHome, 'pending', (doc) => {
    doc.limits = {};
  });

  mkdirSync(join(emptyHome, DISCOVER_LOCK_DIR), { recursive: true });
  writeFileSync(join(emptyHome, DISCOVER_LOCK_DIR, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: NOW }));
  const discLock = reportAutopilot(emptyHome, { now: NOW, timeZone: TZ });
  assert.equal(discLock.ready, false);
  assert.equal(discLock.today.discoverLock, true);
  assert.equal(discLock.nextRestart, null);
  rmSync(join(emptyHome, DISCOVER_LOCK_DIR), { recursive: true, force: true });

  updateDocument(emptyHome, 'pending', (doc) => {
    doc.browserApplies = [{ jobId: 'greenhouse:1006', route: 'chrome', startedAt: NOW }];
  });
  const extApply = reportAutopilot(emptyHome, { now: NOW, timeZone: TZ });
  assert.equal(extApply.ready, false);
  assert.ok(extApply.today.browserApply);
  assert.equal(extApply.nextRestart, null);
  updateDocument(emptyHome, 'pending', (doc) => {
    doc.browserApplies = [];
  });

  const offLiHome = fullReadyHome(t, { sources: ['linkedin'], cap: 3, autopilot: true });
  updateDocument(offLiHome, 'config', (config) => {
    config.apply.linkedinOff = { reason: 'captcha', at: NOW };
  });
  const offLi = reportAutopilot(offLiHome, { now: NOW, timeZone: TZ });
  assert.equal(offLi.setupComplete, false);
  assert.equal(offLi.ready, false);
  assert.equal(offLi.nextRestart, null);
});

test('readiness computes local vs UTC restart with DST, pacing, week-1 4-day ramp, halvedUntil, and partial home safety', (t) => {
  const partialHome = makeHome(t);
  rmSync(join(partialHome, 'jobs.json'), { force: true });
  rmSync(join(partialHome, 'applications.json'), { force: true });
  const partialStatus = runCli(partialHome, ['status', '--browser', 'chrome']);
  assert.equal(partialStatus.status, 0, partialStatus.stderr);
  const partialPreflight = runCli(partialHome, ['autopilot', 'preflight', '--browser', 'chrome']);
  assert.equal(partialPreflight.status, 0, partialPreflight.stderr);

  const home = fullReadyHome(t, { sources: ['linkedin'], cap: 5, autopilot: true });
  updateDocument(home, 'pending', (doc) => {
    doc.limits = {
      linkedin: {
        rampStartedAt: '2026-03-04T15:00:00.000Z',
        week1Days: ['2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07'],
      },
    };
  });
  const rampReport = reportAutopilot(home, { now: '2026-03-08T15:00:00.000Z', timeZone: 'America/New_York' });
  assert.equal(rampReport.ready, false);
  assert.equal(rampReport.nextRestart.timeZone, 'America/New_York');
  assert.equal(rampReport.nextRestart.local, '2026-03-11 09:00');
  assert.equal(rampReport.nextRestart.at, '2026-03-11T13:00:00.000Z');

  updateDocument(home, 'pending', (doc) => {
    doc.limits = {
      pacing: { nextAt: { linkedin: '2026-12-10T19:05:00.000Z' } },
    };
  });
  const paceReport = reportAutopilot(home, { now: '2026-12-10T18:55:00.000Z', timeZone: 'UTC' });
  assert.equal(paceReport.ready, false);
  assert.equal(paceReport.nextRestart.at, '2026-12-11T09:00:00.000Z');

  updateDocument(home, 'pending', (doc) => {
    doc.limits = {
      linkedin: {
        rampStartedAt: '2026-11-01T10:00:00.000Z',
        limitNoticeAt: '2026-12-03T14:30:00.000Z',
      },
    };
    doc.pending = [
      { jobId: 'linkedin:1', source: 'linkedin', mode: 'auto', submittedAt: '2026-12-10T10:00:00.000Z', localDate: '2026-12-10' },
      { jobId: 'linkedin:2', source: 'linkedin', mode: 'auto', submittedAt: '2026-12-10T11:00:00.000Z', localDate: '2026-12-10' },
    ];
  });
  const halveReport = reportAutopilot(home, { now: '2026-12-10T12:00:00.000Z', timeZone: 'UTC' });
  assert.equal(halveReport.ready, false);
  assert.equal(halveReport.nextRestart.at, '2026-12-10T14:30:00.000Z');
});

test('readiness counts canonical LinkedIn job routed to verified Greenhouse against Greenhouse when LinkedIn is paused', (t) => {
  const routeHome = fullReadyHome(t, { sources: ['greenhouse', 'linkedin'], cap: 5, autopilot: true });
  addJobs(routeHome, [
    job('linkedin:4200000777', {
      status: 'potential',
      selectedProfileId: 'backend',
      easyApply: false,
      applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/777',
      alternates: [{ id: 'greenhouse:777', url: 'https://job-boards.greenhouse.io/acme/jobs/777', board: 'acme', firstSeenAt: NOW, lastSeenAt: NOW }],
    }),
  ]);
  seedKnownForm(routeHome, 'greenhouse:777');
  updateDocument(routeHome, 'pending', (doc) => {
    doc.limits = { linkedin: { pausedUtcDate: '2026-12-10' } };
  });
  const routed = reportAutopilot(routeHome, { now: NOW, timeZone: TZ });
  assert.equal(routed.routes.greenhouse.available, true);
  assert.equal(routed.routes.linkedin.available, false);
  assert.equal(routed.routes.greenhouse.eligibleJobs, 1);
  assert.equal(routed.routes.linkedin.eligibleJobs, 0);
  assert.equal(routed.queue.eligible, 1);
  assert.equal(routed.queue.ready, 1);
  assert.equal(routed.canSendNow, true);
  assert.deepEqual(routed.queue.bySource, { greenhouse: { shortlisted: 1, eligible: 1 } });
});

test('shortlist recomputes stale profile tags and changed CV PDF revision before shortlisting', (t) => {
  const home = world(t);
  mkdirSync(join(home, 'pdfs'), { recursive: true });
  writeFileSync(join(home, 'pdfs', 'backend.pdf'), '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n(v1)\n%%EOF\n');
  updateDocument(home, 'profiles', (doc) => {
    useOwnPdf(home, doc, 'backend', join(home, 'pdfs', 'backend.pdf'));
  });
  addJobs(home, [job('greenhouse:1201')]);
  const initialDecision = jobsOf(home)['greenhouse:1201'].cvDecision;
  assert.equal(initialDecision.action, 'use');

  // Change CV PDF bytes without changing profile tags -> stale fingerprint -> recomputed
  writeFileSync(join(home, 'pdfs', 'backend.pdf'), '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n(v2)\n%%EOF\n');
  const firstRun = shortlist(home);
  assert.equal(firstRun.decided, 1);
  assert.equal(firstRun.selected.length, 1);
  assert.deepEqual(firstRun.selected[0].matchedSkills, ['go', 'postgresql', 'kubernetes']);
  assert.notEqual(jobsOf(home)['greenhouse:1201'].cvDecision.fingerprint, initialDecision.fingerprint);

  // Now edit profile tags to ['rust'] on a new job with previously saved 100% decision -> recomputed & refused
  addJobs(home, [job('greenhouse:1202', { company: 'Rustless Co' })]);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['rust'];
  });
  const secondRun = shortlist(home);
  assert.equal(secondRun.decided, 1);
  assert.deepEqual(secondRun.selected, []);
  assert.equal(jobsOf(home)['greenhouse:1202'].status, 'new');
  assert.equal(jobsOf(home)['greenhouse:1202'].cvDecision.action, 'needs-variant-confirm');
});

test('shortlist recomputes prior needs-variant when a better matching profile is added', (t) => {
  const home = makeHome(t);
  setupConfig(home);
  setupProfiles(home, [profileInput({ id: 'mobile', name: 'Mobile', cvId: 'cv-mobile', cvTitle: 'Mobile CV', tags: ['flutter', 'dart'], search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] } })]);
  addJobs(home, [job('greenhouse:1210', { noDecision: true })]);
  const first = shortlist(home);
  assert.equal(first.decided, 1);
  assert.equal(jobsOf(home)['greenhouse:1210'].cvDecision.action, 'needs-variant-confirm');

  setupProfiles(home, [profileInput()]);
  const second = shortlist(home);
  assert.equal(second.decided, 1);
  assert.deepEqual(second.selected.map((s) => s.jobId), ['greenhouse:1210']);
});

test('shortlist preserves explicit input jobTags/mustHaveTags across profile change and skips changed-job external candidate decisions', (t) => {
  const home = world(t);
  addJobs(home, [
    job('greenhouse:1220', { company: 'Input Tags Co', noDecision: true }),
    job('greenhouse:1221', { company: 'Changed Job Co', noDecision: true }),
  ]);
  decideCvForJob(home, {
    jobTags: ['Go', 'PostgreSQL', 'Kubernetes'],
    mustHaveTags: ['Rust'],
    candidates: [{ cvId: 'cv-backend', profileId: 'backend', tags: ['Go', 'PostgreSQL', 'Kubernetes'] }],
  }, { jobId: 'greenhouse:1220', now: NOW });

  decideCvForJob(home, {
    jobTags: ['Go', 'PostgreSQL'],
    candidates: [{ cvId: 'cv-backend', profileId: 'backend', tags: ['Go', 'PostgreSQL'] }],
  }, { jobId: 'greenhouse:1221', now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:1221'].title = 'Changed Backend Title';
  });

  // Update backend profile to also have Rust -> greenhouse:1220 recomputes keeping input jobTags & mustHaveTags and passes!
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['backend', 'go', 'postgresql', 'kubernetes', 'rust'];
  });
  const res = shortlist(home);
  assert.deepEqual(res.selected.map((s) => s.jobId), ['greenhouse:1220']);
  assert.deepEqual(jobsOf(home)['greenhouse:1220'].cvDecision.mustHaveTags, ['Rust']);
  assert.equal(jobsOf(home)['greenhouse:1221'].status, 'new');
  assert.equal(jobsOf(home)['greenhouse:1221'].cvDecision.jobTitle, 'Backend Engineer');
  assert.equal(res.skipped['stale-decision'], 1);
});

test('shortlist routes generic-only and unverified must-have jobs to needsReview and reportAutopilot exposes them read-only', (t) => {
  const home = makeHome(t);
  setupConfig(home);
  setupProfiles(home, [
    profileInput({ id: 'mobile', name: 'Mobile', cvId: 'cv-mobile', cvTitle: 'Mobile CV', tags: ['mobile', 'flutter', 'dart'], search: { keywords: ['Mobile'], locations: ['Remote'], workTypes: ['remote'] } }),
    profileInput(),
  ]);
  addJobs(home, [
    job('greenhouse:1230', { title: 'Mobile Application Developer', company: 'Generic Mobile Co', noDecision: true }),
  ], { description: 'Requirements\n- Strong communication and collaboration skills' });
  addJobs(home, [
    job('greenhouse:1231', { title: 'Backend Engineer', company: 'Clearance Co', noDecision: true }),
  ], { description: 'Requirements\n- Go\n- PostgreSQL\n- Kubernetes\n- Active US security clearance required' });

  const beforeShortlistReportSnapshot = JSON.stringify([readDocument(home, 'jobs'), readDocument(home, 'profiles')]);
  const initialReport = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(initialReport.needsYou.review, []);
  assert.equal(JSON.stringify([readDocument(home, 'jobs'), readDocument(home, 'profiles')]), beforeShortlistReportSnapshot);

  const res = shortlist(home);
  assert.deepEqual(res.selected, []);
  assert.equal(res.skipped['needs-review'], 2);
  assert.deepEqual(res.needsReview.map((item) => item.jobId).sort(), ['greenhouse:1230', 'greenhouse:1231']);
  const mobileReview = res.needsReview.find((item) => item.jobId === 'greenhouse:1230');
  assert.deepEqual(mobileReview.matchedSkills, []);
  assert.match(mobileReview.reviewReasons[0], /generic role tags/i);
  assert.ok(mobileReview.fitSummary);

  const afterSnapshot = JSON.stringify([readDocument(home, 'jobs'), readDocument(home, 'profiles')]);
  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(report.needsYou.review.map((item) => item.jobId).sort(), ['greenhouse:1230', 'greenhouse:1231']);
  assert.ok(report.needsYou.review[0].fitSummary);
  assert.equal(JSON.stringify([readDocument(home, 'jobs'), readDocument(home, 'profiles')]), afterSnapshot);
});

test('shortlist routes unclear mandatory experience requirement (yearsOfExperience: null) to needsReview', (t) => {
  const home = world(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].yearsOfExperience = null;
  });
  addJobs(home, [
    job('greenhouse:1235', { title: 'Backend Engineer', company: 'Experience Co', noDecision: true }),
  ], { description: 'Requirements\n- 4+ years of software engineering experience\n- Go\n- PostgreSQL\n- Kubernetes' });

  const res = shortlist(home);
  assert.deepEqual(res.selected, []);
  assert.equal(res.skipped['needs-review'], 1);
  assert.equal(res.needsReview.length, 1);
  assert.equal(res.needsReview[0].jobId, 'greenhouse:1235');
  assert.equal(res.needsReview[0].fitSummary.unclearCount, 1);
  assert.match(res.needsReview[0].reviewReasons[0], /yearsOfExperience/);

  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(report.needsYou.review.length, 1);
  assert.equal(report.needsYou.review[0].fitSummary.unclearCount, 1);
});

test('selectJobs with unattended: true enforces lock-time threshold and review recheck', (t) => {
  const home = world(t);
  addJobs(home, [job('greenhouse:1240', { title: 'Software Engineer', noDecision: true })], { description: 'Build and maintain services.\nRequirements\n- Go\n- PostgreSQL\n- Kubernetes' });
  decideCvForJob(home, {}, { jobId: 'greenhouse:1240', now: NOW });
  assert.equal(jobsOf(home)['greenhouse:1240'].cvDecision.overlapPercent, 100);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['go', 'postgresql'];
  });
  assert.throws(
    () => selectJobs(home, ['greenhouse:1240'], 'backend', { now: NOW, unattended: true }),
    (err) => err instanceof UserError && /75%/.test(err.message),
  );
  assert.equal(jobsOf(home)['greenhouse:1240'].status, 'new');
  assert.equal(jobsOf(home)['greenhouse:1240'].cvDecision.overlapPercent, 66.67);
});

test('autopilot and unattended never treat partial or legacy LinkedIn forms as eligible even when all partial answers are saved', (t) => {
  const home = fullReadyHome(t, { sources: ['linkedin'], cap: 5, autopilot: true });
  const liJobId = 'linkedin:4200000099';
  addJobs(home, [job(liJobId, { status: 'potential', selectedProfileId: 'backend', easyApply: true })]);

  const checkBlocked = () => {
    const ready = readyApply(home, { now: NOW, timeZone: TZ });
    assert.equal(ready.ready, 0);
    assert.equal(ready.jobs[0].ready, false);
    assert.ok(ready.jobs[0].blockers.some((b) => b.gate === 'unattended'));
    const autoPlan = prepareApply(home, liJobId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(autoPlan.ready, false);
    assert.equal(autoPlan.form.known, false);
    const readiness = autopilotReadiness(home, { now: NOW, timeZone: TZ });
    assert.equal(readiness.queue.eligible, 0);
    assert.equal(readiness.queue.ready, 0);
    assert.equal(readiness.canSendNow, false);
    const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
    assert.equal(report.queue.eligible, 0);
    assert.equal(report.canSendNow, false);
    return autoPlan;
  };

  const fields = [
    {
      fieldKey: 'li-9001',
      label: 'How many years of Go experience do you have?',
      description: '',
      required: true,
      kind: 'text',
      multiline: false,
      options: [],
      block: null,
      questionId: 'q-go-years',
      revealed: true,
    },
  ];

  const unreadAuto = checkBlocked();
  assert.equal(unreadAuto.form.progress, 'unread');

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4200000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4200000099/',
    fetchedAt: NOW,
    fields: [],
    standard: [],
    onScreenOnly: [],
    progress: { state: 'partial', complete: false, needs: 'needs-cv', step: { current: 2, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
  });
  const partialZero = checkBlocked();
  assert.equal(partialZero.form.progress, 'partial');
  assert.match(partialZero.gates.find((g) => g.gate === 'unattended').reason, /--approve-plan/);

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4200000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4200000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'partial', complete: false, needs: 'continue', step: { current: 3, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
  });
  answerQuestion(home, { jobId: liJobId, questionId: 'q-go-years', value: '5', scope: 'never' }, { now: NOW });
  const partialAnswered = checkBlocked();
  assert.equal(partialAnswered.form.progress, 'partial');

  seedKnownForm(home, liJobId, { complete: false, fields });
  const legacyPlan = checkBlocked();
  assert.equal(legacyPlan.form.progress, 'partial');
  assert.equal(legacyPlan.form.legacy, true);

  seedKnownForm(home, liJobId, { complete: true, fields });
  const readyPlan = prepareApply(home, liJobId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(readyPlan.ready, true);
  assert.equal(readyPlan.form.known, true);
  assert.equal(readyPlan.form.progress, 'complete');
  const readiness = autopilotReadiness(home, { now: NOW, timeZone: TZ });
  assert.equal(readiness.queue.eligible, 1);
  assert.equal(readiness.queue.ready, 1);
  assert.equal(readiness.canSendNow, true);

  saveForm(home, liJobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4200000099/',
    readFrom: 'https://www.linkedin.com/jobs/view/4200000099/',
    fetchedAt: NOW,
    fields,
    standard: [],
    onScreenOnly: [],
    progress: { state: 'partial', complete: false, needs: 'needs-answer', step: { current: 3, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: null },
  });
  checkBlocked();
});

function snapshotHomeTree(rootDir) {
  const entries = [];
  const walk = (dir, relBase) => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const full = join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        entries.push({ path: rel, type: 'dir' });
        walk(full, rel);
      } else {
        entries.push({ path: rel, type: 'file', bytes: readFileSync(full) });
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

function setupRichPreviewHome(t, { autopilot = true, cap = 5 } = {}) {
  const home = fullReadyHome(t, { sources: ['greenhouse', 'lever', 'linkedin'], cap, autopilot });
  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', location: 'Ho Chi Minh City, Vietnam', cvId: 'cv-backend' },
      { confirmed: true, now: NOW },
    );
  });
  installPriorities(home, [
    '# Job priorities v1',
    '',
    '- fallback: next',
    '',
    '## gh-first',
    '- site: greenhouse',
    '- titles: Backend',
    '- work: remote',
    '- target: 2',
    '',
    '## li-next',
    '- site: linkedin',
    '- titles: Backend',
    '- work: remote',
  ].join('\n'));

  addJobs(home, [
    job('greenhouse:5001', { company: 'AlphaCorp', title: 'Backend Engineer', noDecision: true }),
    job('greenhouse:5002', {
      company: 'BetaCorp',
      title: 'Backend Engineer',
      cvDecision: {
        rulesVersion: 1,
        action: 'use',
        cvId: 'cv-backend',
        profileId: 'backend',
        overlapPercent: 100,
        fingerprint: '0'.repeat(64),
        profilesFingerprint: '0'.repeat(64),
        candidateSource: 'profiles',
        jobTitle: 'Backend Engineer',
        descriptionSha256: null,
        profileIds: [],
        selectedProfileId: null,
        decidedAt: NOW,
      },
      noDecision: true,
    }),
    job('linkedin:5003', { company: 'GammaCorp', title: 'Backend Engineer', easyApply: true }),
    job('greenhouse:5004', { company: 'DeltaUK', title: 'Backend Engineer', noDecision: true }),
    job('greenhouse:5005', { company: 'EpsilonQueued', title: 'Backend Engineer', status: 'potential', selectedProfileId: 'backend', selectedBy: 'autopilot' }),
    job('greenhouse:5006', { company: 'ZetaHeld', title: 'Backend Engineer', status: 'potential', selectedProfileId: 'backend', selectedBy: 'autopilot' }),
    job('greenhouse:5007', { company: 'EtaSkipped', title: 'Backend Engineer' }),
  ]);

  writeJobDescription(
    home,
    jobsOf(home)['greenhouse:5004'],
    'Requirements\n- Go and PostgreSQL\n- Kubernetes\nCandidates must be based in the United Kingdom.',
    { source: 'board-api', now: NOW },
  );
  addHold(home, { jobId: 'greenhouse:5006', kind: 'captcha', reason: 'Stopped on security check.', now: NOW });
  rejectJob(home, 'greenhouse:5007', { reason: 'location', note: 'Wrong time zone', now: NOW });
  return home;
}

test('autopilot preview makes zero byte-for-byte disk writes across JSON files and directories', (t) => {
  const home = setupRichPreviewHome(t, { autopilot: true, cap: 5 });
  const before = snapshotHomeTree(home);

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(preview.preview, true);
  assert.ok(preview.decided >= 2);
  assert.ok(preview.wouldAttemptCount >= 2);
  assert.ok(preview.heldForReview.some((item) => item.jobId === 'greenhouse:5004'));
  assert.ok(preview.heldForReview.some((item) => item.jobId === 'greenhouse:5006'));
  assert.ok(preview.skippedJobs.some((item) => item.jobId === 'greenhouse:5007'));

  assert.deepEqual(snapshotHomeTree(home), before);

  const cliJson = runCli(home, ['autopilot', 'preview']);
  assert.equal(cliJson.status, 0, cliJson.stderr);
  assert.deepEqual(snapshotHomeTree(home), before);

  const cliPlain = runCli(home, ['autopilot', 'preview', '--plain']);
  assert.equal(cliPlain.status, 0, cliPlain.stderr);
  assert.deepEqual(snapshotHomeTree(home), before);
});

test('autopilot preview matches shortlistAutopilot picker decisions, scores, needsReview, and exclusions', (t) => {
  const setupParityHome = () => {
    const home = fullReadyHome(t, { sources: ['greenhouse', 'lever', 'linkedin'], cap: 5, autopilot: true });
    updateDocument(home, 'config', (config) => {
      setApplicant(
        config,
        { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', location: 'Ho Chi Minh City, Vietnam', cvId: 'cv-backend' },
        { confirmed: true, now: NOW },
      );
    });
    installPriorities(home, [
      '# Job priorities v1',
      '',
      '- fallback: next',
      '',
      '## gh',
      '- site: greenhouse',
      '- titles: Backend',
      '- work: remote',
      '- target: 2',
      '',
      '## li',
      '- site: linkedin',
      '- titles: Backend',
      '- work: remote',
    ].join('\n'));
    addJobs(home, [
      job('greenhouse:6001', { company: 'ParityGood1', noDecision: true }),
      job('linkedin:6002', { company: 'ParityGood2', easyApply: true }),
      job('greenhouse:6003', { company: 'ParityPresence', noDecision: true }),
      job('greenhouse:6004', { company: 'ParityLow', noDecision: true }),
      job('greenhouse:6005', { company: 'ParityOnsite', workType: 'onsite' }),
      job('greenhouse:6006', {
        company: 'ParityStale',
        cvDecision: {
          rulesVersion: 1,
          action: 'use',
          cvId: 'cv-backend',
          profileId: 'backend',
          overlapPercent: 100,
          fingerprint: '1'.repeat(64),
          profilesFingerprint: '1'.repeat(64),
          candidateSource: 'profiles',
          jobTitle: 'Backend Engineer',
          descriptionSha256: null,
          profileIds: [],
          selectedProfileId: null,
          decidedAt: NOW,
        },
        noDecision: true,
      }),
    ]);
    writeJobDescription(
      home,
      jobsOf(home)['greenhouse:6003'],
      'Requirements\n- Go and PostgreSQL\n- Kubernetes\nCandidates must be based in the United Kingdom.',
      { source: 'board-api', now: NOW },
    );
    writeJobDescription(
      home,
      jobsOf(home)['greenhouse:6004'],
      'Requirements\n- Rust and Elixir and Haskell and Erlang',
      { source: 'board-api', now: NOW },
    );
    return home;
  };

  const homePreview = setupParityHome();
  const homeReal = setupParityHome();

  const preview = previewAutopilot(homePreview, { now: NOW, timeZone: TZ });
  const real = shortlistAutopilot(homeReal, { now: NOW, timeZone: TZ });

  const previewPicked = [...preview.wouldAttempt, ...preview.deferredByLimit]
    .filter((item) => item.queueState === 'would-shortlist')
    .map((item) => ({ jobId: item.jobId, overlapPercent: item.overlapPercent, profileId: item.profileId }));
  const realPicked = real.selected
    .map((item) => ({ jobId: item.jobId, overlapPercent: item.overlapPercent, profileId: item.profileId }));

  assert.deepEqual(
    previewPicked.sort((a, b) => a.jobId.localeCompare(b.jobId)),
    realPicked.sort((a, b) => a.jobId.localeCompare(b.jobId)),
  );
  assert.deepEqual(
    preview.heldForReview.filter((item) => item.kind === 'needs-review').map((item) => ({ jobId: item.jobId, reasons: item.reasons })),
    real.needsReview.map((item) => ({ jobId: item.jobId, reasons: item.reviewReasons })),
  );
  assert.deepEqual(preview.excluded, real.excluded);
  assert.deepEqual(preview.skipped, real.skipped);
  assert.equal(preview.decided, real.decided);
});

test('autopilot preview enforces daily cap, LinkedIn week-1 ramp, already sent today, pauses, cap 0, outside hours, and pacing', (t) => {
  const buildQuotaHome = ({ cap = 4, sentTodayLinkedin = 0, pausedLocalDate = null, nextAtLinkedin = null } = {}) => {
    const home = fullReadyHome(t, { sources: ['greenhouse', 'linkedin'], cap, autopilot: true });
    addJobs(home, [
      job('linkedin:7001', { company: 'LiCo1', easyApply: true, lastSeenAt: '2026-12-09T12:00:00.000Z' }),
      job('linkedin:7002', { company: 'LiCo2', easyApply: true, lastSeenAt: '2026-12-09T11:00:00.000Z' }),
      job('linkedin:7003', { company: 'LiCo3', easyApply: true, lastSeenAt: '2026-12-09T10:00:00.000Z' }),
      job('greenhouse:7004', { company: 'GhCo1', lastSeenAt: '2026-12-09T09:00:00.000Z' }),
      job('greenhouse:7005', { company: 'GhCo2', lastSeenAt: '2026-12-09T08:00:00.000Z' }),
    ]);
    if (sentTodayLinkedin > 0) {
      updateDocument(home, 'applications', (doc) => {
        for (let i = 0; i < sentTodayLinkedin; i += 1) {
          doc.applications.push({
            jobId: `linkedin:790${i}`,
            source: 'linkedin',
            mode: 'auto',
            submittedAt: '2026-12-10T09:15:00.000Z',
            localDate: '2026-12-10',
          });
        }
      });
    }
    if (pausedLocalDate || nextAtLinkedin) {
      updateDocument(home, 'pending', (doc) => {
        doc.limits = {
          ...(pausedLocalDate ? { pausedLocalDate } : {}),
          ...(nextAtLinkedin ? { pacing: { lastSubmitAt: NOW, nextAt: { linkedin: nextAtLinkedin } } } : {}),
        };
      });
    }
    return home;
  };

  // Daily cap 4 + week-1 LinkedIn ceiling 2 + 0 sent today -> 2 LinkedIn + 2 Greenhouse in wouldAttempt, 3rd LinkedIn deferred
  const home0 = buildQuotaHome({ cap: 4, sentTodayLinkedin: 0 });
  const p0 = previewAutopilot(home0, { now: NOW, timeZone: TZ });
  assert.equal(p0.wouldAttempt.length, 4);
  assert.equal(p0.wouldAttempt.filter((x) => x.source === 'linkedin').length, 2);
  assert.equal(p0.wouldAttempt.filter((x) => x.source === 'greenhouse').length, 2);
  const liDeferred0 = p0.deferredByLimit.find((x) => x.jobId === 'linkedin:7003');
  assert.ok(liDeferred0);
  assert.match(liDeferred0.deferReason, /week-1 ramp limit of 2\/day/);

  // 1 LinkedIn already sent today -> 1 LinkedIn + 2 Greenhouse (total 3 = 4 - 1)
  const home1 = buildQuotaHome({ cap: 4, sentTodayLinkedin: 1 });
  const p1 = previewAutopilot(home1, { now: NOW, timeZone: TZ });
  assert.equal(p1.wouldAttempt.length, 3);
  assert.equal(p1.wouldAttempt.filter((x) => x.source === 'linkedin').length, 1);
  assert.equal(p1.wouldAttempt.filter((x) => x.source === 'greenhouse').length, 2);

  // 2 LinkedIn already sent today -> 0 LinkedIn + 2 Greenhouse
  const home2 = buildQuotaHome({ cap: 4, sentTodayLinkedin: 2 });
  const p2 = previewAutopilot(home2, { now: NOW, timeZone: TZ });
  assert.equal(p2.wouldAttempt.length, 2);
  assert.equal(p2.wouldAttempt.filter((x) => x.source === 'linkedin').length, 0);
  assert.equal(p2.wouldAttempt.filter((x) => x.source === 'greenhouse').length, 2);

  // Daily cap = 0 -> empty wouldAttempt, passing jobs in deferredByLimit
  const homeCap0 = buildQuotaHome({ cap: 0 });
  const pCap0 = previewAutopilot(homeCap0, { now: NOW, timeZone: TZ });
  assert.equal(pCap0.wouldAttempt.length, 0);
  assert.ok(pCap0.deferredByLimit.length >= 3);
  assert.match(pCap0.deferredByLimit[0].deferReason, /daily cap is 0/i);

  // pausedLocalDate = today -> empty wouldAttempt, passing jobs in deferredByLimit
  const homePaused = buildQuotaHome({ cap: 4, pausedLocalDate: '2026-12-10' });
  const pPaused = previewAutopilot(homePaused, { now: NOW, timeZone: TZ });
  assert.equal(pPaused.wouldAttempt.length, 0);
  assert.equal(pPaused.limits.pausedToday, true);
  assert.match(pPaused.deferredByLimit[0].deferReason, /paused for the rest of today/i);

  // Outside LinkedIn 09:00-19:00 local hours -> still computes daily quota + reports outsideSendHours & nextWindowAt
  const outsideNow = '2026-12-10T21:00:00.000Z';
  const pOutside = previewAutopilot(home0, { now: outsideNow, timeZone: TZ });
  assert.equal(pOutside.wouldAttempt.filter((x) => x.source === 'linkedin').length, 2);
  assert.equal(pOutside.limits.linkedin.outsideSendHours, true);
  assert.equal(pOutside.limits.linkedin.nextWindowAt, '2026-12-11T09:00:00.000Z');
  assert.match(pOutside.plainText, /outside send hours/i);

  // Same-day pacing delay -> stays in wouldAttempt with waiting=true, blocksToday=false, and plain-words note
  const sameDayPace = buildQuotaHome({ cap: 4, nextAtLinkedin: '2026-12-10T10:05:00.000Z' });
  const pSamePace = previewAutopilot(sameDayPace, { now: NOW, timeZone: TZ });
  assert.equal(pSamePace.wouldAttempt.filter((x) => x.source === 'linkedin').length, 2);
  assert.equal(pSamePace.limits.sites.linkedin.pacing.waiting, true);
  assert.equal(pSamePace.limits.sites.linkedin.pacing.blocksToday, false);
  assert.match(pSamePace.plainText, /LinkedIn pacing: next send allowed at 2026-12-10 10:05/);

  // Next-day pacing delay -> LinkedIn jobs move to deferredByLimit with blocksToday=true
  const nextDayPace = buildQuotaHome({ cap: 4, nextAtLinkedin: '2026-12-11T09:05:00.000Z' });
  const pNextPace = previewAutopilot(nextDayPace, { now: NOW, timeZone: TZ });
  assert.equal(pNextPace.wouldAttempt.filter((x) => x.source === 'linkedin').length, 0);
  assert.equal(pNextPace.wouldAttempt.filter((x) => x.source === 'greenhouse').length, 2);
  assert.equal(pNextPace.limits.sites.linkedin.pacing.waiting, true);
  assert.equal(pNextPace.limits.sites.linkedin.pacing.blocksToday, true);
  const liPaceDef = pNextPace.deferredByLimit.find((x) => x.source === 'linkedin');
  assert.ok(liPaceDef);
  assert.match(liPaceDef.deferReason, /after today/i);
});

test('autopilot preview uses honest wording, surfaces PR 129 presence & holds in heldForReview, and names skipped jobs as skipped', (t) => {
  const home = setupRichPreviewHome(t, { autopilot: true, cap: 5 });
  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });

  assert.match(preview.plainText, /would be attempted/i);
  assert.doesNotMatch(preview.plainText, /will be sent/i);
  assert.match(preview.plainText, /unread/i);
  assert.match(preview.plainText, /nothing was changed, queued, opened, or sent/i);

  for (const item of preview.wouldAttempt) {
    assert.ok(typeof item.overlapPercent === 'number');
    assert.ok(typeof item.reason === 'string' && item.reason.length > 0);
    assert.ok(preview.plainText.includes(`${item.overlapPercent}% match`));
  }

  const presenceHeld = preview.heldForReview.find((item) => item.jobId === 'greenhouse:5004');
  assert.ok(presenceHeld);
  assert.equal(presenceHeld.kind, 'needs-review');
  assert.match(presenceHeld.reasons.join(' '), /United Kingdom/i);
  assert.match(preview.plainText, /Held for review/i);

  const stoppedHeld = preview.heldForReview.find((item) => item.jobId === 'greenhouse:5006');
  assert.ok(stoppedHeld);
  assert.equal(stoppedHeld.kind, 'stopped-hold');
  assert.match(stoppedHeld.reasons[0], /security check/);

  const skippedItem = preview.skippedJobs.find((item) => item.jobId === 'greenhouse:5007');
  assert.ok(skippedItem);
  assert.equal(skippedItem.status, 'skipped');
  assert.match(preview.plainText, /\[skipped\].*greenhouse:5007/);

  const customText = formatAutopilotPreview(preview);
  assert.equal(customText, preview.plainText);
});

test('autopilot preview works when autopilot is off and while an apply lock is active', (t) => {
  const home = setupRichPreviewHome(t, { autopilot: false, cap: 4 });
  acquireApplyLock(home, 'greenhouse:5005', NOW);

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(preview.switches.autopilotOn, false);
  assert.equal(preview.switches.unattendedOn, false);
  assert.equal(preview.lock?.jobId, 'greenhouse:5005');
  assert.ok(preview.wouldAttempt.some((x) => x.queueState === 'already-shortlisted'));
  assert.ok(preview.wouldAttempt.some((x) => x.queueState === 'would-shortlist'));
  assert.match(preview.plainText, /Autopilot is currently OFF/i);
  assert.match(preview.plainText, /application is currently in progress \(greenhouse:5005/i);
  releaseApplyLock(home);
});

test('CLI autopilot preview supports JSON, --plain, --max, --profile, and rejects --plain on other subcommands', (t) => {
  const home = setupRichPreviewHome(t, { autopilot: false, cap: 5 });

  const jsonRes = runCli(home, ['autopilot', 'preview']);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.preview, true);
  assert.ok(Array.isArray(parsed.wouldAttempt));
  assert.ok(Array.isArray(parsed.heldForReview));
  assert.ok(Array.isArray(parsed.skippedJobs));
  assert.equal(typeof parsed.plainText, 'string');

  const plainRes = runCli(home, ['autopilot', 'preview', '--plain']);
  assert.equal(plainRes.status, 0, plainRes.stderr);
  assert.throws(() => JSON.parse(plainRes.stdout));
  assert.match(plainRes.stdout, /would be attempted/i);
  assert.match(plainRes.stdout, /100% match/);
  assert.match(plainRes.stdout, /United Kingdom/i);
  assert.match(plainRes.stdout, /\[skipped\]/);
  assert.match(plainRes.stdout, /nothing was changed, queued, opened, or sent/i);

  const limitedRes = runCli(home, ['autopilot', 'preview', '--max', '1', '--profile', 'backend']);
  assert.equal(limitedRes.status, 0, limitedRes.stderr);
  const limited = JSON.parse(limitedRes.stdout);
  assert.equal(limited.target, 1);

  const badPlain = runCli(home, ['autopilot', 'report', '--plain']);
  assert.equal(badPlain.status, 2);
  assert.match(badPlain.stderr, /--plain/);
});

test('autopilot shortlist, preview, and report hold training/rating/task-writing gigs, unclear text, and rejected reposts while keeping real builders', (t) => {
  const home = fullReadyHome(t, { sources: ['greenhouse', 'lever', 'linkedin'], cap: 6, autopilot: true });
  updateDocument(home, 'profiles', (doc) => {
    const mob = upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Flutter mobile',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['mobile', 'flutter', 'dart', 'rest api', 'firebase'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    mob.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
    const fs = upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full Stack',
      description: 'Full stack web & AI native',
      cvId: 'cv-fullstack',
      cvTitle: 'Full Stack CV',
      tags: ['full stack', 'typescript', 'react', 'node.js', 'postgresql', 'llm'],
      search: { keywords: ['Full Stack', 'AI'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    fs.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });

  const taskForgeBoilerplate = [
    'About TaskForge Labs',
    'TaskForge Labs builds developer platforms and ships enterprise cloud software globally.',
    'Benefits',
    'Remote work, health coverage, flexible hours.',
  ].join('\n');
  const taskWritingDesc1 = [
    taskForgeBoilerplate,
    'Responsibilities',
    '- Write Flutter coding tasks, prompts, and reference solutions for AI training datasets.',
    '- Create sample code to test LLM prompt outputs; not building production software.',
    'Requirements',
    '- Experience building Flutter and Dart mobile apps.',
    '- REST APIs and Firebase.',
  ].join('\n');
  const taskWritingDesc2 = [
    '### About TaskForge Labs',
    '• TaskForge Labs builds developer platforms and ships enterprise cloud software globally.',
    '### Benefits',
    '• Remote work, health coverage, flexible hours.',
    '### Responsibilities:',
    '• Write Flutter coding tasks, prompts & reference solutions for AI training datasets!',
    '• Create sample code to test LLM prompt outputs; not building production software!',
    '### Requirements',
    '• Experience building Flutter and Dart mobile apps.',
    '• REST APIs and Firebase.',
  ].join('\n');

  const ratingGigDesc = [
    'What you will do',
    '- Rate, rank, and label AI model answers and full-stack TypeScript/React tool outputs in our paid evaluation tool.',
    '- Perform side-by-side comparisons of generated code responses.',
    'Requirements',
    '- TypeScript, React, Node.js, PostgreSQL, LLM.',
  ].join('\n');
  const backendRatingGigDesc = [
    'What you will do',
    '- Rate, rank, and label AI model answers and Go/Kubernetes backend outputs in our paid evaluation tool.',
    '- Perform side-by-side comparisons of generated code responses.',
    'Requirements',
    '- Go, PostgreSQL, Kubernetes.',
  ].join('\n');

  const trainingGigDesc = [
    'What you will do',
    '- Train AI models to improve their coding accuracy instead of building production software.',
    '- Coach foundation models on Go, PostgreSQL, and Kubernetes best practices.',
    'Requirements',
    '- Go, PostgreSQL, Kubernetes.',
  ].join('\n');

  const tagOnlyDesc = 'Requirements\n- Flutter\n- Dart\n- REST APIs\n- Firebase';

  const mixedDutiesDesc = [
    'What you will do',
    '- Build internal React dashboards.',
    '- Write coding prompts and rate AI model answers for benchmark datasets.',
    'Requirements',
    '- TypeScript, React, Node.js, PostgreSQL.',
  ].join('\n');

  const realFlutterDesc = [
    'What you will do',
    '- Build, ship, and maintain cross-platform mobile applications with Flutter and Dart.',
    'Must-haves:',
    '- Flutter',
    '- Dart',
    '- REST APIs',
    'Strong candidates may also have:',
    '- Native iOS or Android experience',
  ].join('\n');

  const realAiNativeDesc = [
    'What you will do',
    '- Build and ship AI-native developer workflows, coding agents, and full-stack web apps with TypeScript, React, Node.js, PostgreSQL, and LLMs.',
    'Requirements',
    '- TypeScript, React, Node.js, PostgreSQL, LLM.',
  ].join('\n');

  const realTwinDesc1 = [
    taskForgeBoilerplate,
    'What you will do',
    '- Build and maintain our customer-facing Flutter mobile app for iOS and Android.',
    'Requirements',
    '- Flutter, Dart, REST APIs, Firebase.',
  ].join('\n');
  const realTwinDesc2 = [
    '### About TaskForge Labs',
    'TaskForge Labs builds developer platforms and ships enterprise cloud software globally.',
    '### Benefits',
    'Remote work, health coverage, flexible hours.',
    '### What you will do',
    '• Build and maintain our customer-facing Flutter mobile app for iOS and Android!',
    '### Requirements',
    '- Flutter, Dart, REST APIs, Firebase.',
  ].join('\n');
  const distinctEmployerBuilderDesc = [
    taskForgeBoilerplate,
    'What you will do',
    '- Develop and ship full-stack TypeScript, React, Node.js, and PostgreSQL web applications.',
    'Requirements',
    '- TypeScript, React, Node.js, PostgreSQL.',
  ].join('\n');

  addJobs(home, [
    job('greenhouse:9101', { title: 'Mobile Developer (Flutter)', company: 'TaskForge Labs', noDecision: true }),
    job('lever:00000000-0000-4000-8000-000000009102', { title: 'Mobile Developer (Flutter)', company: 'TaskForge Labs, Inc.', noDecision: true }),
    job('greenhouse:9103', { title: 'Full Stack Tool Specialist', company: 'EvalGrid', noDecision: true }),
    job('greenhouse:9104', { title: 'Backend Code Specialist', company: 'ModelTutor', noDecision: true }),
    job('greenhouse:9105', { title: 'Flutter Engineer', company: 'TagOnlyCo', noDecision: true }),
    job('greenhouse:9106', { title: 'Full Stack Engineer', company: 'MixedDutyCo', noDecision: true }),
    job('greenhouse:9107', { title: 'Senior Flutter Engineer', company: 'ElitezApp', noDecision: true }),
    job('greenhouse:9108', { title: 'AI-Native Full Stack Builder', company: 'FactoryBuilderCo', noDecision: true }),
    job('greenhouse:9109', {
      title: 'Backend Trainer',
      company: 'QueuedGigCo',
      status: 'potential',
      selectedProfileId: 'backend',
      selectedBy: 'autopilot',
    }),
    job('ashby:9110', {
      title: 'Flutter Manual',
      company: 'ManualQueuedCo',
      status: 'potential',
      selectedProfileId: 'mobile',
      selectedBy: 'manual',
    }),
    job('greenhouse:9111', {
      title: 'Backend Held',
      company: 'HeldQueuedCo',
      status: 'potential',
      selectedProfileId: 'backend',
      selectedBy: 'autopilot',
    }),
  ], { description: null, decision: null });

  const descMap = {
    'greenhouse:9101': taskWritingDesc1,
    'lever:00000000-0000-4000-8000-000000009102': taskWritingDesc2,
    'greenhouse:9103': ratingGigDesc,
    'greenhouse:9104': trainingGigDesc,
    'greenhouse:9105': tagOnlyDesc,
    'greenhouse:9106': mixedDutiesDesc,
    'greenhouse:9107': realFlutterDesc,
    'greenhouse:9108': realAiNativeDesc,
    'greenhouse:9109': backendRatingGigDesc,
    'ashby:9110': tagOnlyDesc,
    'greenhouse:9111': tagOnlyDesc,
  };
  updateDocument(home, 'jobs', (doc) => {
    for (const [jid, text] of Object.entries(descMap)) {
      writeJobDescription(home, doc.jobs[jid], text, { source: 'board-api', now: NOW });
    }
    doc.jobs['greenhouse:9109'].cvDecision = buildCvDecisionRecord(
      home,
      readDocument(home, 'profiles'),
      doc.jobs['greenhouse:9109'],
      { profileId: 'backend', cvId: 'cv-backend', overlapPercent: 100, jobTags: BACKEND_TAGS, jobTagSource: 'job-description' },
      NOW,
    );
    doc.jobs['ashby:9110'].cvDecision = buildCvDecisionRecord(
      home,
      readDocument(home, 'profiles'),
      doc.jobs['ashby:9110'],
      { profileId: 'mobile', cvId: 'cv-mobile', overlapPercent: 100, jobTags: ['mobile', 'flutter', 'dart', 'rest api', 'firebase'], jobTagSource: 'job-description' },
      NOW,
    );
    doc.jobs['greenhouse:9111'].cvDecision = buildCvDecisionRecord(
      home,
      readDocument(home, 'profiles'),
      doc.jobs['greenhouse:9111'],
      { profileId: 'backend', cvId: 'cv-backend', overlapPercent: 100, jobTags: BACKEND_TAGS, jobTagSource: 'job-description' },
      NOW,
    );
  });
  seedKnownForm(home, 'greenhouse:9109');
  addHold(home, { jobId: 'greenhouse:9111', kind: 'check', reason: 'Captcha hold.', now: NOW });

  const treeBefore = snapshotHomeTree(home);
  const previewA = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(snapshotHomeTree(home), treeBefore);

  assert.deepEqual(
    previewA.wouldAttempt.map((x) => x.jobId).sort(),
    ['greenhouse:9107', 'greenhouse:9108'],
  );
  for (const heldId of ['greenhouse:9101', 'lever:00000000-0000-4000-8000-000000009102', 'greenhouse:9103', 'greenhouse:9104', 'greenhouse:9105', 'greenhouse:9106', 'greenhouse:9109']) {
    assert.ok(previewA.heldForReview.some((x) => x.jobId === heldId), `${heldId} should be in preview heldForReview`);
  }
  assert.match(previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9101').reasons.join(' '), /coding tasks|prompts/i);
  assert.match(previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9103').reasons.join(' '), /rate|rating|label|labeling/i);
  assert.match(previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9104').reasons.join(' '), /train(?:ing)?.*models/i);
  const unclear9105Text = previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9105').reasons.join(' ');
  assert.match(unclear9105Text, /software-building|unclear|does not clearly/i);
  assert.equal(/tag-only/i.test(unclear9105Text), false);
  const mixed9106Text = previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9106').reasons.join(' ');
  assert.match(mixed9106Text, /mix|coding tasks|prompts|rating/i);
  assert.equal(/focuses on/i.test(mixed9106Text), false);
  const queuedBlocked = previewA.heldForReview.find((x) => x.jobId === 'greenhouse:9109');
  assert.equal(queuedBlocked.kind, 'queued-blocked');
  assert.match(queuedBlocked.reasons.join(' '), /rate|rating|label|labeling/i);
  assert.equal(previewA.queueBreakdown.manual, 1);
  assert.equal(previewA.queueBreakdown.held, 1);
  assert.equal(previewA.queueBreakdown.blocked, 1);
  assert.equal(previewA.queueBreakdown.ready, 0);

  const reportA = reportAutopilot(home, { now: NOW, timeZone: TZ });
  const repBlocked9109 = reportA.needsYou.blocked.find((x) => x.jobId === 'greenhouse:9109');
  assert.ok(repBlocked9109);
  assert.match(repBlocked9109.blockers.map((b) => b.reason).join(' '), /rate|rating|label|labeling/i);
  assert.equal(reportA.needsYou.blocked.filter((x) => x.jobId === 'greenhouse:9109').length, 1);
  assert.equal(reportA.queue.manual, 1);
  assert.equal(reportA.queue.held, 1);
  assert.equal(reportA.queue.blocked, 1);

  rejectJob(home, 'greenhouse:9101', { reason: 'other', note: 'Task writing gig', now: NOW });
  const previewB = previewAutopilot(home, { now: NOW, timeZone: TZ });
  const held9102 = previewB.heldForReview.find((x) => x.jobId === 'lever:00000000-0000-4000-8000-000000009102');
  assert.ok(held9102);
  assert.match(held9102.reasons.join(' '), /coding tasks|prompts/i);
  assert.match(held9102.reasons.join(' '), /repost|rejected/i);

  addJobs(home, [
    job('greenhouse:9112', { title: 'Customer Flutter Engineer', company: 'TaskForge Labs', noDecision: true }),
    job('lever:00000000-0000-4000-8000-000000009113', { title: 'Customer Flutter Engineer', company: 'TaskForge Labs, Inc.', noDecision: true }),
    job('greenhouse:9114', { title: 'Full Stack Product Builder', company: 'TaskForge Labs', noDecision: true }),
    job('greenhouse:9115', { title: 'Flutter Mobile Engineer', company: 'SaigonBuilderCo', noDecision: true }),
    job('greenhouse:9116', { title: 'Software Engineer', company: 'NounOnlyCo', noDecision: true }),
    job('greenhouse:9117', { title: 'Software Engineer', company: 'DegreeOnlyCo', noDecision: true }),
    job('greenhouse:9118', { title: 'Tool User Specialist', company: 'WriteTasksToolCo', noDecision: true }),
    job('greenhouse:9119', { title: 'Data Rater', company: 'RateDataToolCo', noDecision: true }),
    job('greenhouse:9120', { title: 'Mobile App Engineer', company: 'AboutRoleCo', noDecision: true }),
    job('greenhouse:9121', { title: 'API Engineer', company: 'InlineDutyCo', noDecision: true }),
  ], { description: null, decision: null });
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs['greenhouse:9112'], realTwinDesc1, { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['lever:00000000-0000-4000-8000-000000009113'], realTwinDesc2, { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9114'], distinctEmployerBuilderDesc, { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9115'], 'Mô tả công việc\n- Phát triển và bảo trì ứng dụng di động Flutter và Dart.\nYêu cầu\n- Flutter, Dart, REST APIs, Firebase.', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9116'], 'Requirements\n- Software engineering\n- Go, PostgreSQL, Kubernetes', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9117'], 'Degree in software engineering\nRequirements\n- Go, PostgreSQL, Kubernetes', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9118'], 'Write tasks and label data using software tools\nRequirements\n- Go, PostgreSQL, Kubernetes', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9119'], 'Rate data using our developer tools\nRequirements\n- Go, PostgreSQL, Kubernetes', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9120'], 'About the role\nBuild and ship mobile apps.\nRequirements\n- Flutter, Dart, REST APIs', { source: 'board-api', now: NOW });
    writeJobDescription(home, doc.jobs['greenhouse:9121'], 'About us\nWe build software.\nResponsibilities: Maintain production APIs.\nRequirements\n- Go, PostgreSQL, Kubernetes', { source: 'board-api', now: NOW });
  });
  rejectJob(home, 'greenhouse:9112', { reason: 'other', note: 'Already applied elsewhere', now: NOW });

  const previewC = previewAutopilot(home, { now: NOW, timeZone: TZ });
  const realC = shortlistAutopilot(home, { now: NOW, timeZone: TZ });

  const held9113Preview = previewC.heldForReview.find((x) => x.jobId === 'lever:00000000-0000-4000-8000-000000009113');
  const held9113Shortlist = realC.needsReview.find((x) => x.jobId === 'lever:00000000-0000-4000-8000-000000009113');
  assert.ok(held9113Preview);
  assert.ok(held9113Shortlist);
  assert.match(held9113Preview.reasons.join(' '), /repost|rejected/i);
  assert.deepEqual(held9113Preview.reasons, held9113Shortlist.reviewReasons);

  for (const heldNonBuilder of ['greenhouse:9116', 'greenhouse:9117', 'greenhouse:9118', 'greenhouse:9119']) {
    assert.ok(previewC.heldForReview.some((x) => x.jobId === heldNonBuilder), `${heldNonBuilder} must be held in preview`);
    assert.ok(realC.needsReview.some((x) => x.jobId === heldNonBuilder), `${heldNonBuilder} must be held in shortlist`);
  }
  assert.match(previewC.heldForReview.find((x) => x.jobId === 'greenhouse:9118').reasons.join(' '), /tasks|rating|labeling/i);
  assert.match(previewC.heldForReview.find((x) => x.jobId === 'greenhouse:9119').reasons.join(' '), /rate|rating|labeling/i);

  assert.deepEqual(
    previewC.wouldAttempt.map((x) => x.jobId).sort(),
    ['greenhouse:9107', 'greenhouse:9108', 'greenhouse:9114', 'greenhouse:9115', 'greenhouse:9120', 'greenhouse:9121'],
  );
  assert.deepEqual(
    realC.selected.map((x) => x.jobId).sort(),
    ['greenhouse:9107', 'greenhouse:9108', 'greenhouse:9114', 'greenhouse:9115', 'greenhouse:9120', 'greenhouse:9121'],
  );

  const reportC = reportAutopilot(home, { now: NOW, timeZone: TZ });
  for (const revId of ['lever:00000000-0000-4000-8000-000000009102', 'greenhouse:9103', 'greenhouse:9104', 'greenhouse:9105', 'greenhouse:9106', 'lever:00000000-0000-4000-8000-000000009113']) {
    assert.ok(reportC.needsYou.review.some((x) => x.jobId === revId), `${revId} should be in report needsYou.review`);
  }
});

test('F38 and F39: autopilot shortlist, preview, and report hold missing-must-have (>=60%) and tagless jobs in needsReview', (t) => {
  const home = world(t);
  addJobs(home, [
    job('greenhouse:9201', { title: 'Backend Engineer', company: 'Python Co', noDecision: true }),
  ], {
    description: 'Requirements\n- Thành thạo Python\n- Go\n- PostgreSQL\n- Kubernetes',
  });
  addJobs(home, [
    job('greenhouse:9202', { title: 'Office Coordinator', company: 'Admin Co', noDecision: true }),
  ], {
    description: 'Manage office supplies, welcome guests, and coordinate travel schedules.',
  });

  const preview = previewAutopilot(home, { now: NOW, timeZone: TZ });
  assert.deepEqual(preview.wouldAttempt, []);
  assert.deepEqual(preview.needsVariant, []);
  assert.equal(preview.heldForReview.length, 2);

  const heldMustHave = preview.heldForReview.find((item) => item.jobId === 'greenhouse:9201');
  assert.ok(heldMustHave);
  assert.match(heldMustHave.reasons.join(' '), /python/i);

  const heldTagless = preview.heldForReview.find((item) => item.jobId === 'greenhouse:9202');
  assert.ok(heldTagless);
  assert.equal(heldTagless.overlapPercent, null);
  assert.match(heldTagless.reasons.join(' '), /no recognizable job tags/i);
  assert.match(preview.plainText, /Office Coordinator.*score n\/a/);
  assert.equal(/\b0% match/.test(preview.plainText), false);

  const res = shortlist(home);
  assert.deepEqual(res.selected, []);
  assert.deepEqual(res.needsVariant, []);
  assert.equal(res.skipped['needs-review'], 2);
  assert.equal(res.needsReview.length, 2);
  const revMustHave = res.needsReview.find((item) => item.jobId === 'greenhouse:9201');
  assert.ok(revMustHave);
  assert.match(revMustHave.reviewReasons.join(' '), /python/i);
  const revTagless = res.needsReview.find((item) => item.jobId === 'greenhouse:9202');
  assert.ok(revTagless);
  assert.equal(revTagless.overlapPercent, null);
  assert.match(revTagless.reviewReasons.join(' '), /no recognizable job tags/i);

  const report = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(report.needsYou.review.length, 2);
  assert.deepEqual(report.needsYou.review.map((item) => item.jobId), ['greenhouse:9201', 'greenhouse:9202']);
  assert.match(report.needsYou.review[0].reviewReasons.join(' '), /python/i);
  assert.equal(report.needsYou.review[1].overlapPercent, null);
});

test('split caps and per-site block pauses isolate LinkedIn and non-LinkedIn across preflight, readiness, preview, and report', (t) => {
  // 1. LinkedIn 0 + otherSites 4 with Greenhouse on -> no cap blocker, readiness.cap.effectiveCap = 4, and cap-used when 4 non-LinkedIn sent
  const home = fullReadyHome(t, { sources: ['greenhouse', 'lever'], cap: 0, autopilot: true });
  updateDocument(home, 'config', (config) => {
    setDailyCap(config, '4', true, NOW, { target: 'other' });
  });
  const status = buildStatus({
    home,
    config: readDocument(home, 'config'),
    profiles: readDocument(home, 'profiles'),
    agentBrowserVersion: '0.38.1',
    browserProfileExists: true,
    fileExists: () => true,
    applications: readOptionalDocument(home, 'applications'),
    pending: readOptionalDocument(home, 'pending'),
    now: NOW,
    timeZone: TZ,
  });
  const pre = preflightAutopilot({ status, standard: STANDARD_OK, network: { linkedin: { reachable: true } } });
  assert.equal(pre.setupComplete, true);
  assert.equal(pre.blockers.some((b) => b.id === 'cap'), false);
  assert.match(pre.info.find((i) => i.id === 'cap-remaining').reason, /LinkedIn 0 of 0, other sites 4 of 4/);

  const rep = reportAutopilot(home, { now: NOW, timeZone: TZ });
  assert.equal(rep.today.linkedinCap.effectiveCap, 0);
  assert.equal(rep.today.otherSitesCap.effectiveCap, 4);

  // Fill otherSites cap with 4 Greenhouse sends -> readiness.cap.effectiveCap = 4 and rawRemaining = 0 (schedule-run cap-used compatible)
  updateDocument(home, 'applications', (doc) => {
    for (let i = 0; i < 4; i += 1) {
      doc.applications.push({
        jobId: `greenhouse:980${i}`,
        source: 'greenhouse',
        mode: 'auto',
        submittedAt: '2026-12-10T09:00:00.000Z',
        localDate: '2026-12-10',
      });
    }
  });
  const exhaustedReadiness = autopilotReadiness(home, { now: NOW, timeZone: TZ, network: { linkedin: { reachable: true } } });
  assert.equal(exhaustedReadiness.ready, false);
  assert.equal(exhaustedReadiness.cap.effectiveCap, 4);
  assert.equal(exhaustedReadiness.cap.rawRemaining, 0);
  assert.equal(exhaustedReadiness.runtimeBlockers.some((b) => b.id === 'cap-used'), true);

  // 2. Preview allocates LinkedIn and Greenhouse/Lever from independent limits
  const previewHome = fullReadyHome(t, { sources: ['greenhouse', 'lever', 'linkedin'], cap: 2, autopilot: true });
  updateDocument(previewHome, 'config', (config) => {
    setDailyCap(config, '6', true, NOW, { target: 'other' });
  });
  addJobs(previewHome, [
    job('linkedin:9901', { company: 'LiSplit1', easyApply: true, lastSeenAt: '2026-12-09T12:00:00.000Z' }),
    job('linkedin:9902', { company: 'LiSplit2', easyApply: true, lastSeenAt: '2026-12-09T11:00:00.000Z' }),
    job('greenhouse:9903', { company: 'GhSplit1', lastSeenAt: '2026-12-09T10:00:00.000Z' }),
    job('greenhouse:9904', { company: 'GhSplit2', lastSeenAt: '2026-12-09T09:00:00.000Z' }),
    job('lever:00000000-0000-4000-8000-000000009905', { company: 'LvSplit1', lastSeenAt: '2026-12-09T08:00:00.000Z' }),
    job('lever:00000000-0000-4000-8000-000000009906', { company: 'LvSplit2', lastSeenAt: '2026-12-09T07:00:00.000Z' }),
  ]);
  const splitPreview = previewAutopilot(previewHome, { now: NOW, timeZone: TZ });
  assert.equal(splitPreview.wouldAttempt.filter((x) => x.source === 'linkedin').length, 2);
  assert.equal(splitPreview.wouldAttempt.filter((x) => x.source !== 'linkedin').length, 4);
  assert.match(splitPreview.plainText, /LinkedIn 0 of 2 used today \(2 remaining\); other job sites 0 of 6 used today \(6 remaining\)/);

  // 3. Greenhouse block pauses only Greenhouse while Lever and LinkedIn remain available
  recordApplyStop(previewHome, { jobId: 'greenhouse:9903', kind: 'limit', source: 'greenhouse', now: NOW, timeZone: TZ });
  const pausedPreview = previewAutopilot(previewHome, { now: NOW, timeZone: TZ });
  assert.equal(pausedPreview.wouldAttempt.some((x) => x.source === 'greenhouse'), false);
  assert.equal(pausedPreview.wouldAttempt.some((x) => x.source === 'lever'), true);
  assert.equal(pausedPreview.wouldAttempt.some((x) => x.source === 'linkedin'), true);
  assert.match(pausedPreview.plainText, /Greenhouse applying is stopped for the rest of today/);
  assert.ok(pausedPreview.deferredByLimit.some((x) => x.source === 'greenhouse' && /Greenhouse applying is stopped/.test(x.deferReason)));

  const pausedReadiness = autopilotReadiness(previewHome, { now: NOW, timeZone: TZ, network: { linkedin: { reachable: true } } });
  assert.equal(pausedReadiness.ready, true);
  assert.equal(pausedReadiness.routes.greenhouse.available, false);
  assert.equal(pausedReadiness.routes.greenhouse.paused, true);
  assert.equal(pausedReadiness.routes.greenhouse.pauseScope, 'site-local-day');
  assert.equal(pausedReadiness.routes.lever.available, true);
  assert.equal(pausedReadiness.routes.linkedin.available, true);

  const pausedReport = reportAutopilot(previewHome, { now: NOW, timeZone: TZ });
  assert.equal(pausedReport.today.sitePauses.greenhouse.kind, 'limit');
});
