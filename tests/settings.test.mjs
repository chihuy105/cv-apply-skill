import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUTOPILOT_NOTICE,
  COMPANY_APPLY_NOTICE,
  EXPERIENCE_LEVELS,
  MIN_AGENT_BROWSER,
  SENIORITY_CUT_YEARS,
  UNATTENDED_AI_ANSWERS_NOTICE,
  UNATTENDED_NOTICE,
  addToBlocklist,
  addBoard,
  buildStatus,
  companyKey,
  compareVersions,
  applySettings,
  disableApply,
  disableAutopilot,
  disableSource,
  disableUnattended,
  disableUnattendedAiAnswers,
  enableApply,
  enableAutopilot,
  enableSource,
  enableUnattended,
  enableUnattendedAiAnswers,
  linkedinApplyWarning,
  listApplySources,
  listSources,
  markSignedIn,
  listBoards,
  parseAgentBrowserVersion,
  recordConnector,
  removeFromBlocklist,
  removeBoard,
  removeProfile,
  seniorityFromYears,
  setApplicant,
  setDailyCap,
  slugify,
  upsertProfile,
  useAutoPdf,
  useOwnPdf,
} from '../scripts/lib/settings.mjs';
import { UserError, browserSessions, defaultDocument, initHome, readDocument, siteBrowserProfile, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

function runCli(home, args, input, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', ...extraEnv },
  });
}

function spawnCli(home, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function validProfile(overrides = {}) {
  return {
    name: 'Mobile',
    description: 'Senior Flutter and iOS roles',
    cvId: 'cv_1',
    cvTitle: 'Mobile CV',
    search: {
      keywords: ['Flutter', 'iOS'],
      locations: ['Remote'],
      workTypes: ['remote'],
      seniority: ['mid-senior'],
    },
    ...overrides,
  };
}

test('upsertProfile creates a valid profile with defaults', () => {
  const doc = defaultDocument('profiles');
  const now = '2026-11-30T00:00:00.000Z';
  const profile = upsertProfile(doc, validProfile(), now);
  assert.equal(profile.id, 'mobile');
  assert.equal(profile.search.postedWithin, 'week');
  assert.equal(profile.search.locationMode, 'all');
  assert.deepEqual(profile.search.locations, [{ name: 'Remote', geoId: null }]);
  assert.equal(profile.search.minSalary, null);
  assert.deepEqual(profile.pdf, { autoGenerate: true, ownPdf: null });
  assert.equal(profile.createdAt, now);
  assert.equal(profile.updatedAt, now);
  assert.equal(doc.profiles.length, 1);
});

test('slugify handles Vietnamese diacritics and punctuation', () => {
  assert.equal(slugify('Lập trình viên Đà Nẵng'), 'lap-trinh-vien-da-nang');
  assert.equal(slugify('AI Engineer!'), 'ai-engineer');
});

test('upsertProfile updates an existing profile while preserving createdAt and pdf', () => {
  const doc = defaultDocument('profiles');
  const t1 = '2026-11-30T00:00:00.000Z';
  const t2 = '2026-11-30T01:00:00.000Z';
  const created = upsertProfile(doc, validProfile(), t1);
  created.pdf = { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' };
  const updated = upsertProfile(doc, validProfile({ description: 'Updated description' }), t2);
  assert.equal(updated.createdAt, t1);
  assert.equal(updated.updatedAt, t2);
  assert.deepEqual(updated.pdf, { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' });
  assert.equal(updated.description, 'Updated description');
  assert.equal(doc.profiles.length, 1);
});

test('upsertProfile rejects invalid inputs with UserError', () => {
  const doc = defaultDocument('profiles');
  const baseSearch = validProfile().search;
  const badInputs = [
    validProfile({ name: undefined }),
    validProfile({ name: 'a'.repeat(61) }),
    validProfile({ description: '   ' }),
    validProfile({ cvId: undefined }),
    validProfile({ search: { ...baseSearch, keywords: [] } }),
    validProfile({ search: { ...baseSearch, keywords: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'k10', 'k11'] } }),
    validProfile({ search: { ...baseSearch, workTypes: ['remote', 'moon'] } }),
    validProfile({ search: { ...baseSearch, seniority: ['senior'] } }),
    validProfile({ search: { ...baseSearch, postedWithin: 'year' } }),
    validProfile({ search: { ...baseSearch, minSalary: { amount: -1, currency: 'USD', period: 'year' } } }),
    validProfile({ search: { ...baseSearch, minSalary: { amount: 100, currency: 'usd', period: 'year' } } }),
    validProfile({ search: { ...baseSearch, minSalary: { amount: 100, currency: 'USD', period: 'week' } } }),
    validProfile({ name: '!!!' }),
    [],
  ];
  for (const input of badInputs) {
    assert.throws(() => upsertProfile(doc, input), UserError);
  }
});

test('upsertProfile defaults search.locationMode to all, accepts fallback, and rejects unknown values', () => {
  const doc = defaultDocument('profiles');
  const fallback = upsertProfile(doc, validProfile({ search: { ...validProfile().search, locationMode: 'fallback' } }));
  assert.equal(fallback.search.locationMode, 'fallback');
  assert.throws(
    () => upsertProfile(doc, validProfile({ search: { ...validProfile().search, locationMode: 'first' } })),
    (err) => err instanceof UserError && /search\.locationMode must be one of: all, fallback/.test(err.message),
  );
});

test('upsertProfile rejects duplicate cvId across different profiles', () => {
  const doc = defaultDocument('profiles');
  upsertProfile(doc, validProfile());
  assert.throws(
    () => upsertProfile(doc, validProfile({ name: 'Leader', cvId: 'cv_1' })),
    (err) => err instanceof UserError && err.message.includes('already backs'),
  );
});

test('upsertProfile deduplicates keywords case-insensitively and stores minSalary', () => {
  const doc = defaultDocument('profiles');
  const baseSearch = validProfile().search;
  const profile = upsertProfile(
    doc,
    validProfile({
      search: {
        ...baseSearch,
        keywords: ['Flutter', 'flutter', ' Flutter '],
        minSalary: { amount: 3000, currency: 'USD', period: 'month' },
      },
    }),
  );
  assert.deepEqual(profile.search.keywords, ['Flutter']);
  assert.deepEqual(profile.search.minSalary, { amount: 3000, currency: 'USD', period: 'month' });
});

const VIETNAM_URL = 'https://www.linkedin.com/jobs/search/?keywords=Flutter&geoId=104195383&location=Vietnam';

test('upsertProfile takes a location id from a LinkedIn search URL and deduplicates names case-insensitively', () => {
  const doc = defaultDocument('profiles');
  const profile = upsertProfile(doc, validProfile({
    search: { ...validProfile().search, locations: [{ searchUrl: VIETNAM_URL }, { name: 'vIeTnAm', searchUrl: VIETNAM_URL }] },
  }));
  assert.deepEqual(profile.search.locations, [{ name: 'Vietnam', geoId: '104195383' }]);
});

test('upsertProfile refuses a location id that no LinkedIn search URL gave', () => {
  assert.throws(
    () => upsertProfile(defaultDocument('profiles'), validProfile({ search: { ...validProfile().search, locations: [{ name: 'Worldwide', geoId: '92000000' }] } })),
    (err) => err instanceof UserError && /did not come from LinkedIn/.test(err.message),
  );
});

test('upsertProfile keeps a saved location id on edits and on a new profile that copies it', () => {
  const doc = defaultDocument('profiles');
  const first = upsertProfile(doc, validProfile({ search: { ...validProfile().search, locations: [{ searchUrl: VIETNAM_URL }] } }));
  const edited = upsertProfile(doc, validProfile({ id: first.id, search: { ...validProfile().search, locations: first.search.locations } }));
  assert.deepEqual(edited.search.locations, [{ name: 'Vietnam', geoId: '104195383' }]);
  const copy = upsertProfile(doc, validProfile({ name: 'Backend', cvId: 'cv_2', cvTitle: 'Backend CV', search: { ...validProfile().search, locations: [{ name: 'vietnam', geoId: '104195383' }] } }));
  assert.deepEqual(copy.search.locations, [{ name: 'vietnam', geoId: '104195383' }]);
});

test('upsertProfile refuses a search URL with no location id, a mismatched name or a different geoId', () => {
  const invalid = [
    [{ searchUrl: 'https://www.linkedin.com/jobs/search/?keywords=Flutter&location=Vietnam' }],
    [{ name: 'Worldwide', searchUrl: VIETNAM_URL }],
    [{ searchUrl: VIETNAM_URL, geoId: '92000000' }],
    [{ searchUrl: 'https://www.linkedin.com/jobs/search/?keywords=Flutter&geoId=104195383' }],
    [{ searchUrl: 'https://example.com/jobs/search/?geoId=104195383&location=Vietnam' }],
  ];
  for (const locations of invalid) {
    assert.throws(() => upsertProfile(defaultDocument('profiles'), validProfile({ search: { ...validProfile().search, locations } })), UserError);
  }
  const named = upsertProfile(defaultDocument('profiles'), validProfile({
    search: { ...validProfile().search, locations: [{ name: 'Vietnam', searchUrl: 'https://www.linkedin.com/jobs/search/?keywords=Flutter&geoId=104195383' }] },
  }));
  assert.deepEqual(named.search.locations, [{ name: 'Vietnam', geoId: '104195383' }]);
});

test('upsertProfile rejects invalid location geoIds, missing names and more than 10 places', () => {
  const invalid = [
    [{ name: 'Vietnam', geoId: 'abc' }],
    [{ geoId: '104195383' }],
    Array.from({ length: 11 }, (_, index) => `Place ${index}`),
  ];
  for (const locations of invalid) {
    assert.throws(() => upsertProfile(defaultDocument('profiles'), validProfile({
      search: { ...validProfile().search, locations },
    })), UserError);
  }
});

test('removeProfile removes existing profile and throws on unknown id', () => {
  const doc = defaultDocument('profiles');
  upsertProfile(doc, validProfile());
  const removed = removeProfile(doc, 'mobile');
  assert.equal(removed.id, 'mobile');
  assert.equal(doc.profiles.length, 0);
  assert.throws(() => removeProfile(doc, 'unknown'), UserError);
});

test('setDailyCap enforces non-negative integer, ceiling of 10, and acceptRisk for non-zero cap', () => {
  const config = defaultDocument('config');
  const now = '2026-11-30T00:00:00.000Z';
  assert.deepEqual(setDailyCap(config, '0', false, now), {
    dailyCap: 0,
    riskAcceptedAt: null,
    effectiveCap: 0,
    ceiling: 10,
    ceilingApplied: false,
  });
  assert.throws(() => setDailyCap(config, '3', false, now), UserError);
  assert.deepEqual(setDailyCap(config, '3', true, now), {
    dailyCap: 3,
    riskAcceptedAt: now,
    effectiveCap: 3,
    ceiling: 10,
    ceilingApplied: false,
  });
  for (const bad of ['-1', '2.5', 'abc', '', '11', '1000']) {
    assert.throws(() => setDailyCap(config, bad, true, now), UserError);
  }
  assert.deepEqual(setDailyCap(config, '10', true, now), {
    dailyCap: 10,
    riskAcceptedAt: now,
    effectiveCap: 10,
    ceiling: 10,
    ceilingApplied: false,
  });
});

test('addToBlocklist and removeFromBlocklist normalize company names', () => {
  const config = defaultDocument('config');
  const addResult = addToBlocklist(config, ['Acme Corp', ' acme  corp ', 'Globex']);
  assert.deepEqual(addResult.added, ['Acme Corp', 'Globex']);
  assert.deepEqual(config.companyBlocklist, ['Acme Corp', 'Globex']);
  const removeResult = removeFromBlocklist(config, ['ACME CORP']);
  assert.deepEqual(removeResult.removed, ['Acme Corp']);
  assert.deepEqual(config.companyBlocklist, ['Globex']);
  assert.throws(() => addToBlocklist(config, ['']), UserError);
});

test('useOwnPdf and useAutoPdf validate and copy PDFs', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  const ownPath = join(tmp, 'own.pdf');
  const fakePath = join(tmp, 'fake.pdf');
  writeFileSync(ownPath, '%PDF-1.7\n...');
  writeFileSync(fakePath, 'hello');
  const doc = defaultDocument('profiles');
  upsertProfile(doc, validProfile());
  const updated = useOwnPdf(home, doc, 'mobile', ownPath);
  assert.deepEqual(updated.pdf, { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' });
  const copiedPath = join(home, 'pdfs/mobile.pdf');
  assert.equal(existsSync(copiedPath), true);
  assert.equal(statSync(copiedPath).mode & 0o777, 0o600);
  assert.throws(
    () => useOwnPdf(home, doc, 'mobile', fakePath),
    (err) => err instanceof UserError && err.message.includes('not a PDF'),
  );
  assert.throws(() => useOwnPdf(home, doc, 'mobile', join(tmp, 'missing.pdf')), UserError);
  const autoProfile = useAutoPdf(doc, 'mobile');
  assert.deepEqual(autoProfile.pdf, { autoGenerate: true, ownPdf: 'pdfs/mobile.pdf' });
});

test('recordConnector validates cvCount and stores timestamp', () => {
  const config = defaultDocument('config');
  const now = '2026-11-30T00:00:00.000Z';
  assert.deepEqual(recordConnector(config, '3', now), { verifiedAt: now, cvCount: 3 });
  assert.throws(() => recordConnector(config, undefined, now), UserError);
  assert.throws(() => recordConnector(config, 'x', now), UserError);
});

test('parseAgentBrowserVersion and compareVersions', () => {
  assert.equal(parseAgentBrowserVersion('agent-browser 0.38.1\n'), '0.38.1');
  assert.equal(parseAgentBrowserVersion(''), null);
  assert.equal(compareVersions('0.38.1', '0.38.1'), 0);
  assert.equal(compareVersions('0.40.0', '0.38.1'), 1);
  assert.equal(compareVersions('0.9.9', '0.38.1'), -1);
});

test('buildStatus computes missing checklist items and readiness', () => {
  const home = '/tmp/cv-apply-home';
  const config = defaultDocument('config');
  const profiles = defaultDocument('profiles');
  const initial = buildStatus({
    home,
    config,
    profiles,
    agentBrowserVersion: null,
    browserProfileExists: false,
    fileExists: () => false,
  });
  assert.equal(initial.configured, false);
  assert.deepEqual(initial.missing, ['connector', 'agent-browser', 'linkedin-sign-in', 'search-profiles']);
  assert.deepEqual(initial.verifyEachRun, ['connector', 'linkedin-session']);
  assert.equal(initial.browser.profileDir, join(home, 'browser-profile'));
  assert.equal(initial.browser.session, browserSessions(home).linkedin);

  recordConnector(config, '2', '2026-11-30T00:00:00.000Z');
  markSignedIn(config, '0.30.0', '2026-11-30T00:00:00.000Z');
  const profile = upsertProfile(profiles, validProfile(), '2026-11-30T00:00:00.000Z');
  profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' };

  const partial = buildStatus({
    home,
    config,
    profiles,
    agentBrowserVersion: '0.30.0',
    browserProfileExists: true,
    fileExists: () => false,
  });
  assert.deepEqual(partial.missing, ['agent-browser-upgrade', 'pdf:mobile']);

  const ready = buildStatus({
    home,
    config,
    profiles,
    agentBrowserVersion: '0.38.1',
    browserProfileExists: true,
    fileExists: () => true,
  });
  assert.equal(ready.configured, true);
  assert.deepEqual(ready.missing, []);
  assert.equal(Object.hasOwn(initial, 'scoring'), false);
  assert.equal(Object.hasOwn(ready, 'scoring'), false);

  const legacyStatus = buildStatus({
    home,
    config: {
      ...defaultDocument('config'),
      scoring: { autoSubmitMin: 75, potentialMin: 50 },
    },
    profiles,
    agentBrowserVersion: null,
    browserProfileExists: false,
    fileExists: () => false,
  });
  assert.equal(Object.hasOwn(legacyStatus, 'scoring'), false);
});

test('status keeps an upgraded LinkedIn sign-in and derives the session name instead of the stored one', () => {
  const home = '/tmp/cv-apply-legacy-home';
  const config = defaultDocument('config');
  config.browser = { session: 'cv-apply', profileDir: 'browser-profile', signedInAt: '2026-11-30T00:00:00.000Z', agentBrowserVersion: MIN_AGENT_BROWSER };
  const status = buildStatus({ home, config, profiles: defaultDocument('profiles'), agentBrowserVersion: MIN_AGENT_BROWSER, browserProfileExists: true, fileExists: () => false });
  assert.equal(status.missing.includes('linkedin-sign-in'), false);
  assert.equal(status.browser.session, browserSessions(home).linkedin);
  assert.notEqual(status.browser.session, 'cv-apply');
  assert.equal(status.browser.profileDir, join(home, 'browser-profile'));
  assert.equal(status.browser.signedInAt, '2026-11-30T00:00:00.000Z');
});

test('buildStatus on the Claude in Chrome path needs no agent-browser or dedicated profile', () => {
  const home = '/tmp/cv-apply-home';
  const config = defaultDocument('config');
  const profiles = defaultDocument('profiles');
  const chrome = buildStatus({ home, config, profiles, agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false, browser: 'chrome' });
  assert.deepEqual(chrome.missing, ['connector', 'search-profiles']);
  assert.equal(chrome.browserPath, 'chrome');
  const agent = buildStatus({ home, config, profiles, agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false });
  assert.equal(agent.browserPath, 'agent-browser');
  assert.ok(agent.missing.includes('agent-browser'));
});

test('CLI status on non-existent home returns initialized false', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const res = runCli(home, ['status']);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.initialized, false);
  assert.deepEqual(out.missing, ['init']);
});

test('CLI init and status on fresh home', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const initRes = runCli(home, ['init']);
  assert.equal(initRes.status, 0);
  const statusRes = runCli(home, ['status']);
  assert.equal(statusRes.status, 0);
  const out = JSON.parse(statusRes.stdout);
  assert.equal(out.initialized, true);
  assert.equal(out.configured, false);
  assert.equal(out.agentBrowser.installed, false);
  assert.ok(out.missing.includes('connector'));
});

test('CLI profile upsert and list', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);
  const upsertRes = runCli(home, ['profile', 'upsert'], JSON.stringify(validProfile()));
  assert.equal(upsertRes.status, 0);
  assert.equal(JSON.parse(upsertRes.stdout).id, 'mobile');
  const listRes = runCli(home, ['profile', 'list']);
  assert.equal(listRes.status, 0);
  assert.equal(JSON.parse(listRes.stdout).length, 1);
  const badRes = runCli(home, ['profile', 'upsert'], '{bad');
  assert.equal(badRes.status, 2);
  assert.ok(JSON.parse(badRes.stderr).error.includes('not valid JSON'));
});

test('CLI profile from-url reads a LinkedIn search URL from stdin without writing profile data', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const url = 'https://www.linkedin.com/jobs/search/?keywords=Flutter%20OR%20%22iOS%20developer%22&geoId=104195383&location=Vietnam&f_TPR=r604800&f_WT=2%2C3&f_E=4&sortBy=DD&f_AL=true';
  const res = runCli(home, ['profile', 'from-url'], url);
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {
    keywords: ['Flutter', 'iOS developer'],
    location: { name: 'Vietnam', geoId: '104195383' },
    workTypes: ['remote', 'hybrid'],
    seniority: ['mid-senior'],
    postedWithin: 'week',
    easyApplyOnly: true,
    ignored: [],
  });
  assert.equal(existsSync(home), false);
  const rejected = runCli(home, ['profile', 'from-url'], 'https://www.linkedin.com/feed/');
  assert.equal(rejected.status, 2);
});

test('CLI cap set requires --accept-risk above 0', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);
  const rejected = runCli(home, ['cap', 'set', '2']);
  assert.equal(rejected.status, 2);
  assert.ok(JSON.parse(rejected.stderr).error.includes('--accept-risk'));
  const accepted = runCli(home, ['cap', 'set', '2', '--accept-risk']);
  assert.equal(accepted.status, 0);
  assert.equal(JSON.parse(accepted.stdout).dailyCap, 2);
});

test('CLI guard checks cookies without leaking value and handles checkpoint', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const okRes = runCli(
    home,
    ['guard', '--url', 'https://www.linkedin.com/feed/', '--title', 'Feed | LinkedIn', '--cookies-stdin'],
    JSON.stringify([{ name: 'li_at', value: 'secret-value', domain: '.linkedin.com' }]),
  );
  assert.equal(okRes.status, 0);
  assert.equal(okRes.stdout.includes('secret-value'), false);
  const okOut = JSON.parse(okRes.stdout);
  assert.equal(okOut.state, 'ok');
  assert.equal(okOut.sessionCookie, true);

  const emptyRes = runCli(
    home,
    ['guard', '--url', 'https://www.linkedin.com/feed/', '--title', 'Feed | LinkedIn', '--cookies-stdin'],
    '[]',
  );
  assert.equal(emptyRes.status, 3);
  assert.equal(JSON.parse(emptyRes.stdout).state, 'unknown');

  const checkpointRes = runCli(home, ['guard', '--url', 'https://www.linkedin.com/checkpoint/challenge/x']);
  assert.equal(checkpointRes.status, 3);
  assert.equal(JSON.parse(checkpointRes.stdout).state, 'checkpoint');
});

test('CLI concurrency preserves all blocklist updates and cap changes', async (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);
  const firstBatch = await Promise.all(
    Array.from({ length: 8 }, (_, idx) => spawnCli(home, ['blocklist', 'add', `Company${idx}`])),
  );
  for (const res of firstBatch) {
    assert.equal(res.status, 0);
  }
  const listRes = runCli(home, ['blocklist', 'list']);
  assert.equal(listRes.status, 0);
  assert.equal(JSON.parse(listRes.stdout).length, 8);
  assert.equal(existsSync(join(home, '.lock')), false);

  const setFive = runCli(home, ['cap', 'set', '5', '--accept-risk']);
  assert.equal(setFive.status, 0);

  const secondBatch = await Promise.all([
    spawnCli(home, ['cap', 'set', '0']),
    ...Array.from({ length: 4 }, (_, idx) => spawnCli(home, ['blocklist', 'add', `Company${idx + 8}`])),
  ]);
  for (const res of secondBatch) {
    assert.equal(res.status, 0);
  }
  const finalConfig = readDocument(home, 'config');
  assert.equal(finalConfig.autoSubmit.dailyCap, 0);
  assert.equal(finalConfig.companyBlocklist.length, 12);
});

test('board settings validate, normalize, and remove listed boards', () => {
  const config = defaultDocument('config');
  const now = '2026-12-03T00:00:00.000Z';
  const added = addBoard(config, { source: 'greenhouse', board: 'ExampleCorp', company: 'Example Corp' }, now);
  assert.deepEqual(added.board, { source: 'greenhouse', board: 'examplecorp', company: 'Example Corp', addedAt: now });
  assert.equal(added.updated, false);
  const updated = addBoard(config, { source: 'greenhouse', board: 'ExampleCorp', company: 'Other Name' }, now);
  assert.equal(updated.updated, true);
  assert.equal(config.boards.length, 1);
  assert.equal(updated.board.company, 'Other Name');
  assert.deepEqual(listBoards({}), []);
  assert.throws(() => addBoard(config, { source: 'greenhouse', board: 'acme' }), /--company is required\./);
  assert.throws(() => addBoard(config, { source: 'linkedin', board: 'acme', company: 'Acme' }), /must be one of: greenhouse, lever, ashby/);
  assert.throws(() => addBoard(config, { source: 'manual', board: 'acme', company: 'Acme' }), /must be one of: greenhouse, lever, ashby/);
  assert.throws(() => addBoard(config, { source: 'nope', board: 'acme', company: 'Acme' }), /must be one of: greenhouse, lever, ashby/);
  assert.throws(() => addBoard(config, { source: 'greenhouse', board: 'acme', company: 'Acme', region: 'eu' }), /--region applies only to Lever/);
  assert.throws(() => addBoard(config, { source: 'lever', board: 'acme', company: 'Acme', region: 'apac' }), /--region must be one of: us, eu/);
  assert.throws(() => addBoard(config, { source: 'greenhouse', board: 'bad/name', company: 'Acme' }), /board name/);
  const many = { boards: Array.from({ length: 50 }, (_, index) => ({ source: 'greenhouse', board: `board${index}`, company: 'Company' })) };
  assert.throws(() => addBoard(many, { source: 'greenhouse', board: 'extra', company: 'Extra' }), /at most 50/);
  assert.deepEqual(removeBoard(config, 'greenhouse', 'EXAMPLECORP').boards, []);
  assert.throws(() => removeBoard(config, 'greenhouse', 'missing'), /No greenhouse job board/);
  const status = buildStatus({ home: '/tmp/cv-apply-home', config, profiles: defaultDocument('profiles'), agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false });
  assert.ok(Array.isArray(status.boards));
});

test('source settings enable, preserve timestamps, disable, and list safely', () => {
  const config = defaultDocument('config');
  const now = '2026-12-04T00:00:00.000Z';
  assert.deepEqual(enableSource(config, 'itviec', now), {
    source: 'itviec', on: true,
    sources: [
      { source: 'itviec', label: 'ITviec', on: true, enabledAt: now },
      { source: 'topdev', label: 'TopDev', on: false, enabledAt: null },
    ],
  });
  enableSource(config, 'itviec', '2026-12-05T00:00:00.000Z');
  assert.equal(config.sources.itviec.enabledAt, now);
  assert.equal(disableSource(config, 'itviec').on, false);
  assert.deepEqual(config.sources, {});
  assert.deepEqual(listSources({}), [
    { source: 'itviec', label: 'ITviec', on: false, enabledAt: null },
    { source: 'topdev', label: 'TopDev', on: false, enabledAt: null },
  ]);
  assert.throws(() => enableSource(config, 'unknown'), UserError);
  assert.deepEqual(buildStatus({ home: '/tmp/cv-apply-home', config, profiles: defaultDocument('profiles'), agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false }).sources, listSources(config));
});

test('Lever and Ashby boards keep their case rules and Lever keeps its region', () => {
  const config = defaultDocument('config');
  const now = '2026-12-03T00:00:00.000Z';
  const ashby = addBoard(config, { source: 'ashby', board: 'ExampleCorp', company: 'Example Corp' }, now);
  assert.deepEqual(ashby.board, { source: 'ashby', board: 'examplecorp', company: 'Example Corp', addedAt: now });
  const lever = addBoard(config, { source: 'lever', board: 'ExampleCorp', company: 'Example Corp', region: 'EU' }, now);
  assert.deepEqual(lever.board, { source: 'lever', board: 'ExampleCorp', company: 'Example Corp', addedAt: now, region: 'eu' });
  const renamed = addBoard(config, { source: 'lever', board: 'examplecorp', company: 'Renamed' }, now);
  assert.equal(renamed.updated, true);
  assert.equal(renamed.board.region, 'eu');
  assert.equal(renamed.board.board, 'examplecorp');
  assert.equal(config.boards.filter((item) => item.source === 'lever').length, 1);
  const us = addBoard(config, { source: 'lever', board: 'examplecorp', company: 'Renamed', region: 'us' }, now);
  assert.equal(Object.hasOwn(us.board, 'region'), false);
  assert.equal(removeBoard(config, 'lever', 'EXAMPLECORP').removed.board, 'examplecorp');
  assert.equal(removeBoard(config, 'ashby', 'ExampleCorp').removed.board, 'examplecorp');
  assert.deepEqual(config.boards, []);
});

test('CLI board commands add, list, take a Lever region, and remove', (t) => {
  const home = join(makeTmp(t), 'home');
  runCli(home, ['init']);
  assert.equal(runCli(home, ['board', 'add', 'greenhouse', 'ExampleCorp', '--company', 'Example Corp']).status, 0);
  let listed = JSON.parse(runCli(home, ['board', 'list']).stdout);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].board, 'examplecorp');
  assert.equal(runCli(home, ['board', 'add', 'lever', 'Acme', '--company', 'Acme', '--region', 'eu']).status, 0);
  assert.equal(runCli(home, ['board', 'add', 'greenhouse', 'acme', '--company', 'Acme', '--region', 'eu']).status, 2);
  listed = JSON.parse(runCli(home, ['board', 'list']).stdout);
  assert.deepEqual(listed.map((item) => [item.source, item.board, item.region ?? null]), [['greenhouse', 'examplecorp', null], ['lever', 'Acme', 'eu']]);
  assert.equal(runCli(home, ['board', 'remove', 'lever', 'acme']).status, 0);
  assert.equal(runCli(home, ['board', 'remove', 'greenhouse', 'examplecorp']).status, 0);
  listed = JSON.parse(runCli(home, ['board', 'list']).stdout);
  assert.deepEqual(listed, []);
});

test('CLI source commands show terms and reject source selection on Chrome planning', (t) => {
  const home = join(makeTmp(t), 'home');
  runCli(home, ['init']);
  const enabled = runCli(home, ['source', 'on', 'itviec']);
  assert.equal(enabled.status, 0);
  const listed = runCli(home, ['source', 'list']);
  assert.equal(listed.status, 0);
  const sources = JSON.parse(listed.stdout);
  assert.equal(sources[0].on, true);
  assert.equal(sources[0].termsUrl, 'https://itviec.com/blog/terms-conditions-vn/');
  const rejected = runCli(home, ['discover', 'plan', '--source', 'itviec']);
  assert.equal(rejected.status, 2);
  assert.ok(JSON.parse(rejected.stderr).error.includes('--source applies only to the agent-browser discover command'));
  const unsupportedCheck = runCli(home, ['source', 'check', 'topdev']);
  assert.equal(unsupportedCheck.status, 2);
  assert.match(JSON.parse(unsupportedCheck.stderr).error, /Only ITviec/);
  const unavailableBrowser = runCli(home, ['source', 'check', 'itviec'], undefined, { CV_APPLY_AGENT_BROWSER: '/definitely/missing/agent-browser' });
  assert.equal(unavailableBrowser.status, 2);
  assert.match(JSON.parse(unavailableBrowser.stderr).error, /could not open the ITviec window/);
});

test('CLI source check itviec and --done use isolated ITviec session and profile and block aliases without spawning', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);

  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab-check.log');
  const statePath = join(tmp, 'ab-state.json');
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (process.env.FAKE_CHECK_LOG) {
  appendFileSync(process.env.FAKE_CHECK_LOG, JSON.stringify({ argv }) + '\\n');
}
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : {};
if (argv.includes('close')) {
  process.stdout.write(JSON.stringify({ success: true, data: { closed: true } }) + '\\n');
  process.exit(0);
}
if (argv.includes('open')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: argv[argv.length - 1] } }) + '\\n');
  process.exit(0);
}
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: state.url || 'https://itviec.com/it-jobs' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('title')) {
  process.stdout.write(JSON.stringify({ success: true, data: { title: state.title ?? 'ITviec' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('html')) {
  process.stdout.write(JSON.stringify({ success: true, data: { html: state.html ?? '<div class="headline-total-jobs">1</div>' } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\\n');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  const env = { CV_APPLY_AGENT_BROWSER: binPath, FAKE_CHECK_LOG: logPath };
  const readLog = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).argv) : []);

  const expectedSession = browserSessions(home).itviec;
  const expectedProfile = join(home, 'itviec-profile');
  assert.notEqual(expectedSession, browserSessions(home).linkedin);

  const unsupportedTopdev = runCli(home, ['source', 'check', 'topdev'], undefined, env);
  assert.equal(unsupportedTopdev.status, 2);
  assert.match(JSON.parse(unsupportedTopdev.stderr).error, /Only ITviec/);
  const unsupportedLinkedin = runCli(home, ['source', 'check', 'linkedin', '--done'], undefined, env);
  assert.equal(unsupportedLinkedin.status, 2);
  assert.match(JSON.parse(unsupportedLinkedin.stderr).error, /Only ITviec/);
  assert.deepEqual(readLog(), []);
  assert.equal(existsSync(expectedProfile), false);

  const opened = runCli(home, ['source', 'check', 'itviec'], undefined, env);
  assert.equal(opened.status, 0);
  const openedJson = JSON.parse(opened.stdout);
  assert.equal(openedJson.source, 'itviec');
  assert.equal(openedJson.opened, 'https://itviec.com/it-jobs');
  assert.equal(statSync(expectedProfile).mode & 0o777, 0o700);

  writeFileSync(statePath, JSON.stringify({ url: 'https://itviec.com/it-jobs', title: 'Just a moment...', html: '<div id="challenge-form"></div>' }));
  const stillBlocked = runCli(home, ['source', 'check', 'itviec', '--done'], undefined, env);
  assert.equal(stillBlocked.status, 3);
  assert.equal(JSON.parse(stillBlocked.stdout).cleared, false);

  const itviecSearchHtml = readFileSync(new URL('./fixtures/itviec-search.html', import.meta.url), 'utf8');

  writeFileSync(statePath, JSON.stringify({ url: 'https://itviec.com/it-jobs', title: 'Jobs | ITviec', html: itviecSearchHtml }));
  const cleared = runCli(home, ['source', 'check', 'itviec', '--done'], undefined, env);
  assert.equal(cleared.status, 0);
  assert.equal(JSON.parse(cleared.stdout).cleared, true);

  writeFileSync(statePath, JSON.stringify({ url: 'https://itviec.com/it-jobs', title: 'ITviec', html: '' }));
  const blankDone = runCli(home, ['source', 'check', 'itviec', '--done'], undefined, env);
  assert.equal(blankDone.status, 3);
  assert.equal(JSON.parse(blankDone.stdout).cleared, false);

  const logged = readLog();
  assert.ok(logged.length >= 9);
  for (const argv of logged) {
    assert.equal(argv[argv.indexOf('--session') + 1], expectedSession);
    assert.equal(argv[argv.indexOf('--profile') + 1], expectedProfile);
    assert.equal(argv.includes('--headed'), true);
  }
  const cmds = logged.map((argv) => argv.slice(argv.indexOf('--no-webmcp') + 1));
  assert.deepEqual(cmds.slice(0, 2), [['close'], ['open', 'https://itviec.com/it-jobs']]);
  assert.deepEqual(cmds.slice(2, 6), [['get', 'url'], ['get', 'title'], ['get', 'html', 'body'], ['close']]);
  assert.deepEqual(cmds.slice(6, 10), [['get', 'url'], ['get', 'title'], ['get', 'html', 'body'], ['close']]);
  assert.deepEqual(cmds.slice(10, 14), [['get', 'url'], ['get', 'title'], ['get', 'html', 'body'], ['close']]);

  const aliasHome = join(tmp, 'alias-home');
  runCli(aliasHome, ['init']);
  const aliasLog = join(tmp, 'ab-alias.log');
  updateDocument(aliasHome, 'config', (config) => {
    config.browser.profileDir = 'itviec-profile';
  });
  for (const args of [['source', 'check', 'itviec'], ['source', 'check', 'itviec', '--done']]) {
    const res = runCli(aliasHome, args, undefined, { CV_APPLY_AGENT_BROWSER: binPath, FAKE_CHECK_LOG: aliasLog });
    assert.equal(res.status, 2);
    assert.ok(JSON.parse(res.stderr).error);
  }
  assert.equal(existsSync(aliasLog), false);

  const symHome = join(tmp, 'sym-home');
  runCli(symHome, ['init']);
  symlinkSync(join(symHome, 'browser-profile'), join(symHome, 'itviec-profile'));
  for (const args of [['source', 'check', 'itviec'], ['source', 'check', 'itviec', '--done']]) {
    const res = runCli(symHome, args, undefined, { CV_APPLY_AGENT_BROWSER: binPath, FAKE_CHECK_LOG: aliasLog });
    assert.equal(res.status, 2);
  }
  assert.equal(existsSync(aliasLog), false);
});

test('CLI source discard-profile itviec safely removes only itviec-profile and blocks unsafe or non-ITviec targets', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);
  writeFileSync(join(home, 'browser-profile', 'Cookies'), 'linkedin-cookies', { mode: 0o600 });
  const topdev = siteBrowserProfile(home, 'topdev');
  writeFileSync(join(topdev.profileDir, 'state'), 'topdev-state', { mode: 0o600 });

  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab-discard.log');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (process.env.FAKE_DISCARD_LOG) {
  appendFileSync(process.env.FAKE_DISCARD_LOG, JSON.stringify({ argv }) + '\\n');
}
process.stdout.write(JSON.stringify({ success: true, data: { closed: true } }) + '\\n');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  const env = { CV_APPLY_AGENT_BROWSER: binPath, FAKE_DISCARD_LOG: logPath };
  const readLog = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).argv) : []);

  const absent = runCli(home, ['source', 'discard-profile', 'itviec'], undefined, env);
  assert.equal(absent.status, 0);
  assert.deepEqual(JSON.parse(absent.stdout), {
    site: 'itviec',
    session: browserSessions(home).itviec,
    profileDir: join(home, 'itviec-profile'),
    existed: false,
    discarded: false,
  });
  assert.deepEqual(readLog(), []);

  const itviec = siteBrowserProfile(home, 'itviec');
  writeFileSync(join(itviec.profileDir, 'cookies'), 'itviec-cookies', { mode: 0o600 });
  const discarded = runCli(home, ['source', 'discard-profile', 'itviec'], undefined, env);
  assert.equal(discarded.status, 0);
  assert.deepEqual(JSON.parse(discarded.stdout), {
    site: 'itviec',
    session: browserSessions(home).itviec,
    profileDir: join(home, 'itviec-profile'),
    existed: true,
    discarded: true,
  });
  assert.equal(existsSync(itviec.profileDir), false);
  assert.equal(readFileSync(join(home, 'browser-profile', 'Cookies'), 'utf8'), 'linkedin-cookies');
  assert.equal(readFileSync(join(topdev.profileDir, 'state'), 'utf8'), 'topdev-state');
  assert.equal(existsSync(join(home, 'config.json')), true);
  const logged = readLog();
  assert.equal(logged.length, 1);
  assert.equal(logged[0][logged[0].indexOf('--session') + 1], browserSessions(home).itviec);
  assert.equal(logged[0][logged[0].indexOf('--profile') + 1], itviec.profileDir);
  assert.deepEqual(logged[0].slice(logged[0].indexOf('--no-webmcp') + 1), ['close']);

  const itviecMissingBin = siteBrowserProfile(home, 'itviec');
  writeFileSync(join(itviecMissingBin.profileDir, 'cookies'), 'itviec-cookies-2', { mode: 0o600 });
  const offlineDiscard = runCli(home, ['source', 'discard-profile', 'itviec'], undefined, {
    CV_APPLY_AGENT_BROWSER: join(tmp, 'definitely-missing-agent-browser'),
  });
  assert.equal(offlineDiscard.status, 0);
  assert.equal(JSON.parse(offlineDiscard.stdout).discarded, true);
  assert.equal(existsSync(itviecMissingBin.profileDir), false);

  const countBeforeBad = readLog().length;
  for (const other of ['topdev', 'linkedin', 'form']) {
    const res = runCli(home, ['source', 'discard-profile', other], undefined, env);
    assert.equal(res.status, 2);
    assert.match(JSON.parse(res.stderr).error, /Only the ITviec browser profile/);
  }
  assert.equal(readLog().length, countBeforeBad);

  const permHome = join(tmp, 'perm-discard-home');
  runCli(permHome, ['init']);
  mkdirSync(join(permHome, 'itviec-profile'), { mode: 0o755 });
  chmodSync(join(permHome, 'itviec-profile'), 0o755);
  const permRes = runCli(permHome, ['source', 'discard-profile', 'itviec'], undefined, env);
  assert.equal(permRes.status, 2);
  assert.equal(existsSync(join(permHome, 'itviec-profile')), true);
  assert.equal(readLog().length, countBeforeBad);

  const symHome = join(tmp, 'sym-discard-home');
  runCli(symHome, ['init']);
  writeFileSync(join(symHome, 'browser-profile', 'Cookies'), 'keep-li', { mode: 0o600 });
  symlinkSync(join(symHome, 'browser-profile'), join(symHome, 'itviec-profile'));
  const symRes = runCli(symHome, ['source', 'discard-profile', 'itviec'], undefined, env);
  assert.equal(symRes.status, 2);
  assert.equal(lstatSync(join(symHome, 'itviec-profile')).isSymbolicLink(), true);
  assert.equal(readFileSync(join(symHome, 'browser-profile', 'Cookies'), 'utf8'), 'keep-li');
  assert.equal(readLog().length, countBeforeBad);

  const aliasHome = join(tmp, 'alias-discard-home');
  runCli(aliasHome, ['init']);
  mkdirSync(join(aliasHome, 'itviec-profile'), { mode: 0o700 });
  updateDocument(aliasHome, 'config', (config) => {
    config.browser.profileDir = 'itviec-profile';
  });
  const aliasRes = runCli(aliasHome, ['source', 'discard-profile', 'itviec'], undefined, env);
  assert.equal(aliasRes.status, 2);
  assert.equal(existsSync(join(aliasHome, 'itviec-profile')), true);
  assert.equal(readLog().length, countBeforeBad);
});

test('CLI unknown command exits 2 with usage error', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const res = runCli(home, ['frobnicate']);
  assert.equal(res.status, 2);
  assert.ok(JSON.parse(res.stderr).error.startsWith('Usage: cv-apply'));
});

test('SENIORITY_CUT_YEARS, EXPERIENCE_LEVELS, and seniorityFromYears map boundaries and reject invalid years', () => {
  assert.deepEqual(EXPERIENCE_LEVELS, ['junior', 'mid', 'senior', 'lead']);
  assert.deepEqual(SENIORITY_CUT_YEARS, { mid: 2, senior: 5, lead: 8 });
  assert.equal(seniorityFromYears(0), 'junior');
  assert.equal(seniorityFromYears(1.9), 'junior');
  assert.equal(seniorityFromYears(2), 'mid');
  assert.equal(seniorityFromYears(4.9), 'mid');
  assert.equal(seniorityFromYears(5), 'senior');
  assert.equal(seniorityFromYears(7.9), 'senior');
  assert.equal(seniorityFromYears(8), 'lead');
  assert.equal(seniorityFromYears(20), 'lead');

  for (const bad of [-1, 81, Number.NaN, '5']) {
    assert.throws(() => seniorityFromYears(bad), UserError);
  }
});

test('upsertProfile and buildStatus support basedOnCvId, yearsOfExperience, experienceLevel, and tags', (t) => {
  const doc = defaultDocument('profiles');
  const baseProfile = upsertProfile(doc, validProfile());
  assert.equal(baseProfile.basedOnCvId, null);
  assert.equal(baseProfile.yearsOfExperience, null);
  assert.equal(baseProfile.experienceLevel, null);
  assert.deepEqual(baseProfile.tags, []);

  const derived = upsertProfile(
    doc,
    validProfile({
      name: 'Tailored Mobile',
      cvId: 'cv_2',
      basedOnCvId: '  cv_1  ',
      yearsOfExperience: 6,
      tags: ['Flutter', 'flutter', 'Dart', 'iOS'],
    }),
  );
  assert.equal(derived.basedOnCvId, 'cv_1');
  assert.equal(derived.yearsOfExperience, 6);
  assert.equal(derived.experienceLevel, 'senior');
  assert.deepEqual(derived.tags, ['Flutter', 'Dart', 'iOS']);

  const overridden = upsertProfile(
    doc,
    validProfile({
      name: 'Lead Mobile',
      cvId: 'cv_3',
      yearsOfExperience: 4,
      experienceLevel: 'lead',
    }),
  );
  assert.equal(overridden.yearsOfExperience, 4);
  assert.equal(overridden.experienceLevel, 'lead');

  assert.throws(
    () => upsertProfile(doc, validProfile({ name: 'Bad Self Ref', cvId: 'cv_4', basedOnCvId: 'cv_4' })),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, validProfile({ name: 'Long Base', cvId: 'cv_4', basedOnCvId: 'a'.repeat(101) })),
    UserError,
  );
  assert.throws(
    () => upsertProfile(doc, validProfile({ name: 'Bad Level', cvId: 'cv_4', experienceLevel: 'principal' })),
    UserError,
  );
  assert.throws(
    () => upsertProfile(
      doc,
      validProfile({
        name: 'Too Many Tags',
        cvId: 'cv_4',
        tags: Array.from({ length: 51 }, (_, idx) => `tag-${idx}`),
      }),
    ),
    UserError,
  );

  const status = buildStatus({
    home: '/tmp/cv-apply-home',
    config: defaultDocument('config'),
    profiles: doc,
    agentBrowserVersion: null,
    browserProfileExists: false,
    fileExists: () => false,
  });
  const tailoredSummary = status.profiles.find((p) => p.id === 'tailored-mobile');
  assert.equal(tailoredSummary.basedOnCvId, 'cv_1');
  assert.equal(tailoredSummary.yearsOfExperience, 6);
  assert.equal(tailoredSummary.experienceLevel, 'senior');

  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  runCli(home, ['init']);
  const upsertRes = runCli(
    home,
    ['profile', 'upsert'],
    JSON.stringify(
      validProfile({
        basedOnCvId: 'cv_base',
        yearsOfExperience: 9,
        tags: ['Flutter', 'Dart', 'dart'],
      }),
    ),
  );
  assert.equal(upsertRes.status, 0, upsertRes.stderr);
  const roundTripped = JSON.parse(upsertRes.stdout);
  assert.equal(roundTripped.basedOnCvId, 'cv_base');
  assert.equal(roundTripped.yearsOfExperience, 9);
  assert.equal(roundTripped.experienceLevel, 'lead');
  assert.deepEqual(roundTripped.tags, ['Flutter', 'Dart']);
});

test('companyKey strips legal prefixes and suffixes while preserving single tokens', () => {
  for (const variant of ['Acme', 'Acme Inc.', 'ACME, Inc', 'Acme LLC', 'Acme Co., Ltd.', 'Công ty TNHH Acme', 'Cong ty Co phan Acme JSC']) {
    assert.equal(companyKey(variant), 'acme');
  }
  assert.equal(companyKey('Inc.'), 'inc');
  assert.equal(companyKey(''), '');
});

test('enableApply and disableApply manage switches, notices, LinkedIn risk acceptance, and legacy configs', () => {
  const config = {};
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-01T11:00:00.000Z';

  const firstGh = enableApply(config, 'greenhouse', false, t1);
  assert.equal(firstGh.on, true);
  assert.equal(firstGh.notice, COMPANY_APPLY_NOTICE);
  const secondGh = enableApply(config, 'greenhouse', false, t2);
  assert.equal(secondGh.notice, null);

  assert.throws(
    () => enableApply(config, 'linkedin', false, t1),
    (err) => err instanceof UserError && err.message.includes('User Agreement'),
  );

  config.apply.linkedinOff = { reason: 'verification', at: t1 };
  const li = enableApply(config, 'linkedin', true, t2);
  assert.equal(li.on, true);
  assert.equal(li.notice, null);
  assert.equal(config.apply.linkedinApplyRiskAcceptedAt, t2);
  assert.equal(config.apply.linkedinOff, null);

  const disabled = disableApply(config, 'greenhouse');
  assert.equal(disabled.on, false);
  assert.equal(listApplySources(config).find((s) => s.source === 'greenhouse').on, false);
  assert.throws(() => enableApply(config, 'itviec', true, t1), UserError);
});

test('setApplicant previews diffs until confirmed and validates fields', () => {
  const config = defaultDocument('config');
  const input = {
    firstName: 'An',
    lastName: 'Nguyen',
    email: 'an@example.com',
    phone: '+84 901-234-567',
    location: 'Ho Chi Minh City',
    currentCompany: 'Acme',
    links: [{ label: 'GitHub', url: 'https://github.com/an' }],
    cvId: 'cv_1',
  };
  const preview = setApplicant(config, input, { confirmed: false, now: '2026-12-01T10:00:00.000Z' });
  assert.equal(preview.saved, false);
  assert.equal(config.applicant, null);
  assert.equal(preview.changes.length, 8);

  const saved = setApplicant(config, input, { confirmed: true, now: '2026-12-01T10:05:00.000Z' });
  assert.equal(saved.saved, true);
  assert.equal(config.applicant.confirmedAt, '2026-12-01T10:05:00.000Z');

  const second = setApplicant(config, { ...input, location: 'Hanoi' }, { confirmed: false, now: '2026-12-01T10:10:00.000Z' });
  assert.deepEqual(second.changes, [{ field: 'location', from: 'Ho Chi Minh City', to: 'Hanoi' }]);

  assert.throws(() => setApplicant(config, { ...input, email: 'bad' }), UserError);
  assert.throws(() => setApplicant(config, { ...input, phone: 'abc' }), UserError);
  assert.throws(() => setApplicant(config, { ...input, links: [{ label: 'Site', url: 'http://example.com' }] }), UserError);
  assert.throws(() => setApplicant(config, { ...input, extra: 'nope' }), UserError);
});

test('upsertProfile validates, preserves, and invalidates tailored copy review', () => {
  const doc = defaultDocument('profiles');
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-01T11:00:00.000Z';
  assert.throws(
    () => upsertProfile(doc, validProfile({ review: { verdict: 'passed', protectedFieldsMatch: true } }), t1),
    UserError,
  );

  const created = upsertProfile(
    doc,
    validProfile({
      cvId: 'cv_2',
      basedOnCvId: 'cv_1',
      review: { verdict: 'passed', protectedFieldsMatch: true },
    }),
    t1,
  );
  assert.deepEqual(created.review, { verdict: 'passed', protectedFieldsMatch: true, reviewedAt: t1 });

  const kept = upsertProfile(doc, validProfile({ cvId: 'cv_2', basedOnCvId: 'cv_1', description: 'Updated' }), t2);
  assert.deepEqual(kept.review, { verdict: 'passed', protectedFieldsMatch: true, reviewedAt: t1 });

  const dropped = upsertProfile(doc, validProfile({ cvId: 'cv_2', basedOnCvId: 'cv_other' }), t2);
  assert.equal(dropped.review, null);
});

test('buildStatus treats pdf auto as a made choice and reports apply section with cap ceiling, pending, and lock', () => {
  const config = defaultDocument('config');
  config.autoSubmit.dailyCap = 25;
  recordConnector(config, '2', '2026-12-01T09:00:00.000Z');
  markSignedIn(config, '0.38.1', '2026-12-01T09:00:00.000Z');

  const profiles = defaultDocument('profiles');
  const profile = upsertProfile(profiles, validProfile(), '2026-12-01T09:00:00.000Z');
  profile.pdf = { autoGenerate: true, ownPdf: 'pdfs/mobile.pdf' };

  const pending = {
    schemaVersion: 1,
    pending: [{ jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: '2026-12-01T09:30:00.000Z' }],
    tokens: [],
    limits: {},
  };
  const lock = { jobId: 'greenhouse:1', takenAt: '2026-12-01T09:30:00.000Z', expiresAt: '2026-12-01T11:30:00.000Z' };

  const status = buildStatus({
    home: '/tmp/cv-apply-home',
    config,
    profiles,
    agentBrowserVersion: '0.38.1',
    browserProfileExists: true,
    fileExists: () => true,
    pending,
    applyLock: lock,
    now: '2026-12-01T10:00:00.000Z',
    timeZone: 'UTC',
  });

  assert.equal(status.configured, true);
  assert.equal(status.missing.includes('pdf:mobile'), false);
  assert.equal(status.profiles[0].pdf.ready, true);
  assert.equal(status.profiles[0].pdf.autoAvailable, true);
  assert.equal(status.profiles[0].pdf.generated, null);
  assert.equal(status.apply.cap.dailyCap, 25);
  assert.equal(status.apply.cap.effectiveCap, 10);
  assert.equal(status.apply.cap.ceilingApplied, true);
  assert.equal(status.apply.cap.usedToday, 1);
  assert.equal(status.apply.pending, 1);
  assert.deepEqual(status.apply.lock, lock);
  assert.equal(status.apply.generatedPdfs, true);
});

test('buildStatus on Chrome path reports pdf auto as unavailable without adding agent-browser to missing and exposes generated metadata', () => {
  const config = defaultDocument('config');
  recordConnector(config, '2', '2026-12-01T09:00:00.000Z');

  const profiles = defaultDocument('profiles');
  const profile = upsertProfile(profiles, validProfile(), '2026-12-01T09:00:00.000Z');
  profile.pdf = { autoGenerate: true, ownPdf: null };

  const status = buildStatus({
    home: '/tmp/cv-apply-home',
    config,
    profiles,
    agentBrowserVersion: null,
    browserProfileExists: false,
    fileExists: () => false,
    browser: 'chrome',
    generatedPdf: (cvId) => ({
      file: `pdfs/auto/${cvId}.pdf`,
      pages: 1,
      generated: { cvId, cvUpdatedAt: '2026-12-01T10:00:00.000Z', generatedAt: '2026-12-01T10:05:00.000Z' },
    }),
    now: '2026-12-01T10:00:00.000Z',
    timeZone: 'UTC',
  });

  assert.ok(!status.missing.includes('agent-browser'));
  assert.equal(status.profiles[0].pdf.autoAvailable, false);
  assert.equal(status.profiles[0].pdf.generated.cvUpdatedAt, '2026-12-01T10:00:00.000Z');
});

test('enableUnattended needs accept-risk, survives apply switch writes, and disableUnattended turns it off', () => {
  const config = defaultDocument('config');
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-01T11:00:00.000Z';
  assert.throws(
    () => enableUnattended(config, false, t1),
    (err) => err instanceof UserError && err.message.includes('cannot recall') && err.message.includes('--accept-risk'),
  );
  assert.equal(config.apply.unattended, null);
  const on = enableUnattended(config, true, t1);
  assert.equal(on.unattended, true);
  assert.equal(on.notice, UNATTENDED_NOTICE);
  assert.deepEqual(config.apply.unattended, { enabledAt: t1, riskAcceptedAt: t1, aiAnswers: null });
  enableApply(config, 'greenhouse', false, t2);
  disableApply(config, 'lever');
  assert.deepEqual(config.apply.unattended, { enabledAt: t1, riskAcceptedAt: t1, aiAnswers: null });
  assert.deepEqual(disableUnattended(config), { unattended: false, wasOn: true, aiAnswersWasOn: false });
  assert.equal(config.apply.unattended, null);
  assert.deepEqual(disableUnattended(config), { unattended: false, wasOn: false, aiAnswersWasOn: false });
});

test('buildStatus reports unattended sending and held jobs', () => {
  const config = defaultDocument('config');
  const base = { home: '/tmp/cv-apply-home', profiles: defaultDocument('profiles'), agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false, now: '2026-12-01T10:00:00.000Z', timeZone: 'UTC' };
  const offStatus = buildStatus({ ...base, config });
  assert.deepEqual(offStatus.apply.unattended, { on: false, enabledAt: null, riskAcceptedAt: null, aiAnswers: { on: false, enabledAt: null, riskAcceptedAt: null } });
  assert.equal(offStatus.apply.held, 0);
  enableUnattended(config, true, '2026-12-01T09:00:00.000Z');
  const pending = { schemaVersion: 1, pending: [], tokens: [], limits: {}, holds: [{ jobId: 'greenhouse:1', identityKeys: ['greenhouse:1'], kind: 'check', reason: 'A human check is on screen.', at: '2026-12-01T09:30:00.000Z' }] };
  const onStatus = buildStatus({ ...base, config, pending });
  assert.equal(onStatus.apply.unattended.on, true);
  assert.equal(onStatus.apply.unattended.enabledAt, '2026-12-01T09:00:00.000Z');
  assert.equal(onStatus.apply.held, 1);
  assert.equal(onStatus.apply.unattended.aiAnswers.on, false);
  enableUnattendedAiAnswers(config, true, '2026-12-01T09:10:00.000Z');
  assert.deepEqual(buildStatus({ ...base, config, pending }).apply.unattended.aiAnswers, { on: true, enabledAt: '2026-12-01T09:10:00.000Z', riskAcceptedAt: '2026-12-01T09:10:00.000Z' });
});

test('enableUnattendedAiAnswers needs unattended sending and accept-risk, survives apply switch writes, and turning unattended off turns it off', () => {
  const config = defaultDocument('config');
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-01T11:00:00.000Z';
  const t3 = '2026-12-01T12:00:00.000Z';
  assert.equal(UNATTENDED_NOTICE.includes('AI answers'), false);
  assert.throws(
    () => enableUnattendedAiAnswers(config, true, t1),
    (err) => err instanceof UserError && /turn unattended sending on first/.test(err.message),
  );
  enableUnattended(config, true, t1);
  assert.throws(
    () => enableUnattendedAiAnswers(config, false, t2),
    (err) => err instanceof UserError && err.message.includes('cannot be recalled') && err.message.includes('--accept-risk'),
  );
  assert.equal(config.apply.unattended.aiAnswers, null);
  const aiOn = enableUnattendedAiAnswers(config, true, t2);
  assert.equal(aiOn.aiAnswers, true);
  assert.equal(aiOn.notice, UNATTENDED_AI_ANSWERS_NOTICE);
  enableApply(config, 'greenhouse', false, t2);
  disableApply(config, 'lever');
  assert.deepEqual(config.apply.unattended.aiAnswers, { enabledAt: t2, riskAcceptedAt: t2 });
  const reOn = enableUnattended(config, true, t3);
  assert.equal(reOn.aiAnswers, true);
  assert.deepEqual(config.apply.unattended.aiAnswers, { enabledAt: t2, riskAcceptedAt: t2 });
  assert.deepEqual(disableUnattendedAiAnswers(config), { aiAnswers: false, wasOn: true });
  assert.equal(config.apply.unattended.aiAnswers, null);
  enableUnattendedAiAnswers(config, true, t2);
  assert.equal(disableUnattended(config).aiAnswersWasOn, true);
  enableUnattended(config, true, t3);
  assert.equal(config.apply.unattended.aiAnswers, null);
  assert.deepEqual(disableUnattendedAiAnswers(config), { aiAnswers: false, wasOn: false });
});

test('linkedinApplyWarning names automation risks and limits, and enableApply throws it without --accept-risk', () => {
  const warning = linkedinApplyWarning();
  for (const term of ['bots', 'browser extensions', 'AI agents', 'per UTC day', '4 to 9 minutes']) {
    assert.ok(warning.includes(term), `missing ${term}`);
  }
  const config = defaultDocument('config');
  assert.throws(
    () => enableApply(config, 'linkedin', false),
    (err) => err instanceof UserError && err.message.includes(warning),
  );
});

test('applySettings keeps autopilot, drops a malformed one and fills the default', () => {
  const config = defaultDocument('config');
  assert.equal(applySettings(config).autopilot, null);
  config.apply = { autopilot: { enabledAt: '2026-12-01T10:00:00.000Z' }, unknownKey: true };
  assert.deepEqual(applySettings(config).autopilot, { enabledAt: '2026-12-01T10:00:00.000Z', riskAcceptedAt: '2026-12-01T10:00:00.000Z' });
  assert.equal(Object.hasOwn(config.apply, 'unknownKey'), false);
  config.apply = { autopilot: { enabledAt: '2026-12-01T10:00:00.000Z', riskAcceptedAt: '2026-12-01T09:00:00.000Z' } };
  assert.deepEqual(applySettings(config).autopilot, { enabledAt: '2026-12-01T10:00:00.000Z', riskAcceptedAt: '2026-12-01T09:00:00.000Z' });
  for (const bad of [true, 'on', [], { riskAcceptedAt: '2026-12-01T10:00:00.000Z' }, { enabledAt: 5 }]) {
    config.apply = { autopilot: bad };
    assert.equal(applySettings(config).autopilot, null);
  }
});

test('enableAutopilot needs accept-risk, turns unattended sending on and keeps AI answers', () => {
  const config = defaultDocument('config');
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-01T11:00:00.000Z';
  assert.throws(
    () => enableAutopilot(config, false, t1),
    (err) => err instanceof UserError && err.message.startsWith(AUTOPILOT_NOTICE) && err.message.includes('--accept-risk') && err.message.includes('cannot recall'),
  );
  assert.throws(() => enableAutopilot(config, undefined, t1), UserError);
  assert.equal(config.apply.autopilot, null);
  assert.equal(config.apply.unattended, null);
  config.autoSubmit.dailyCap = 4;
  const on = enableAutopilot(config, true, t1);
  assert.deepEqual(on, { autopilot: true, enabledAt: t1, unattended: true, aiAnswers: false, notice: AUTOPILOT_NOTICE, cap: { dailyCap: 4, effectiveCap: 4, ceiling: 10, ceilingApplied: false } });
  assert.deepEqual(config.apply.autopilot, { enabledAt: t1, riskAcceptedAt: t1 });
  assert.deepEqual(config.apply.unattended, { enabledAt: t1, riskAcceptedAt: t1, aiAnswers: null });
  enableUnattendedAiAnswers(config, true, t1);
  assert.equal(enableAutopilot(config, true, t2).aiAnswers, true);
  assert.deepEqual(config.apply.unattended.aiAnswers, { enabledAt: t1, riskAcceptedAt: t1 });
  enableApply(config, 'greenhouse', false, t2);
  disableApply(config, 'lever');
  assert.deepEqual(config.apply.autopilot, { enabledAt: t2, riskAcceptedAt: t2 });
});

test('disableAutopilot and disableUnattended both clear autopilot and unattended sending', () => {
  const config = defaultDocument('config');
  const t1 = '2026-12-01T10:00:00.000Z';
  assert.deepEqual(disableAutopilot(config), { autopilot: false, wasOn: false, unattendedWasOn: false });
  enableAutopilot(config, true, t1);
  enableUnattendedAiAnswers(config, true, t1);
  assert.deepEqual(disableAutopilot(config), { autopilot: false, wasOn: true, unattendedWasOn: true });
  assert.equal(config.apply.autopilot, null);
  assert.equal(config.apply.unattended, null);

  enableAutopilot(config, true, t1);
  assert.deepEqual(disableUnattended(config), { unattended: false, wasOn: true, aiAnswersWasOn: false });
  assert.equal(config.apply.autopilot, null);
  assert.equal(config.apply.unattended, null);

  enableUnattended(config, true, t1);
  assert.equal(config.apply.autopilot, null);
  disableAutopilot(config);
  assert.equal(config.apply.unattended, null);
});

test('buildStatus reports autopilot next to unattended sending, and only while both are on', () => {
  const config = defaultDocument('config');
  const base = { home: '/tmp/cv-apply-home', profiles: defaultDocument('profiles'), agentBrowserVersion: null, browserProfileExists: false, fileExists: () => false, now: '2026-12-01T10:00:00.000Z', timeZone: 'UTC' };
  assert.deepEqual(buildStatus({ ...base, config }).apply.autopilot, { on: false, enabledAt: null, riskAcceptedAt: null });
  enableAutopilot(config, true, '2026-12-01T09:00:00.000Z');
  const on = buildStatus({ ...base, config }).apply;
  assert.deepEqual(on.autopilot, { on: true, enabledAt: '2026-12-01T09:00:00.000Z', riskAcceptedAt: '2026-12-01T09:00:00.000Z' });
  assert.equal(on.unattended.on, true);
  config.apply.unattended = null;
  assert.equal(buildStatus({ ...base, config }).apply.autopilot.on, false);
});
