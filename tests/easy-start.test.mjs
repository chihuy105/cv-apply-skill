import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { autopilotReadiness, preflightAutopilot } from '../scripts/lib/autopilot.mjs';
import {
  MIN_NODE_VERSION,
  MIN_PDF_AUTO_NODE_VERSION,
  chromeCandidates,
  detectChrome,
  detectGit,
  parseGitVersion,
  parseNodeVersion,
  platformKind,
  probeEnvironment,
} from '../scripts/lib/environment.mjs';
import { buildPracticePdfBytes, practiceValues, runPractice } from '../scripts/lib/practice.mjs';
import {
  ONBOARDING_QUESTION_IDS,
  extractOnboardingAnswers,
  listStandardAnswers,
  matchStandard,
  classifyField,
  questionIdFor,
  saveForm,
  setStandardAnswer,
} from '../scripts/lib/questions.mjs';
import {
  enableApply,
  enableAutopilot,
  enableUnattendedAiAnswers,
  setApplicant,
  setDailyCap,
  upsertProfile,
} from '../scripts/lib/settings.mjs';
import { FILES, UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-18T10:00:00.000Z';
const PDF_BYTES = buildPracticePdfBytes();

const abProbe = spawnSync(process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser', ['--version'], { encoding: 'utf8', timeout: 5000 });
const hasAgentBrowser = !abProbe.error && abProbe.status === 0;

function makeTmp(t, prefix = 'cv-apply-easy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHome(t, { init = true, folderName = 'home' } = {}) {
  const dir = makeTmp(t);
  const home = join(dir, folderName);
  if (init) initHome(home);
  return home;
}

function runCli(home, args, input, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      CV_APPLY_HOME: home,
      CV_APPLY_AGENT_BROWSER: extraEnv.CV_APPLY_AGENT_BROWSER ?? '/nonexistent/agent-browser',
      TZ: 'UTC',
      ...extraEnv,
    },
  });
}

function snapshotJsonFiles(home) {
  const snap = {};
  for (const name of Object.values(FILES)) {
    const p = join(home, name);
    snap[name] = existsSync(p) ? readFileSync(p, 'utf8') : null;
  }
  return snap;
}

function makeStubBrowser(t, dir, version = '0.40.0') {
  const bin = join(dir, 'stub-agent-browser.mjs');
  writeFileSync(
    bin,
    `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('agent-browser ${version}'); process.exit(0); }\nprocess.exit(1);\n`,
    { mode: 0o755 },
  );
  return bin;
}

test('probeEnvironment detects Mac, Windows and Linux prerequisites with ask-before-install guidance', () => {
  assert.equal(platformKind('darwin'), 'mac');
  assert.equal(platformKind('win32'), 'windows');
  assert.equal(platformKind('linux'), 'linux');
  assert.equal(parseNodeVersion('v22.11.0'), '22.11.0');
  assert.equal(parseNodeVersion('20.5'), '20.5.0');
  assert.equal(parseGitVersion('git version 2.47.1.windows.1'), '2.47.1');

  const macEnv = { HOME: '/Users/alex' };
  const macCandidates = chromeCandidates({ platform: 'darwin', env: macEnv });
  assert.deepEqual(macCandidates, [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Users/alex/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]);

  const winEnv = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LocalAppData: 'C:\\Users\\alex\\AppData\\Local',
  };
  const winCandidates = chromeCandidates({ platform: 'win32', env: winEnv });
  assert.equal(winCandidates.length, 3);
  assert.ok(winCandidates[0].endsWith('Google\\Chrome\\Application\\chrome.exe'));

  const macProbe = probeEnvironment({
    platform: 'darwin',
    env: macEnv,
    nodeVersion: 'v20.18.0',
    hasWebSocket: false,
    agentBrowserVersion: null,
    exists: (p) => p === macCandidates[0],
    runSync: () => ({ status: 0, stdout: 'git version 2.39.5 (Apple Git-154)\n', stderr: '' }),
  });
  assert.equal(macProbe.platform, 'mac');
  assert.equal(macProbe.node.minimum, MIN_NODE_VERSION);
  assert.equal(macProbe.node.pdfAutoMinimum, MIN_PDF_AUTO_NODE_VERSION);
  assert.equal(macProbe.node.supported, true);
  assert.equal(macProbe.node.pdfAutoSupported, false);
  assert.equal(macProbe.git.installed, true);
  assert.equal(macProbe.chrome.installed, true);
  assert.equal(macProbe.allRequiredOk, true);
  const pdfAutoCheck = macProbe.checks.find((c) => c.id === 'pdf-auto-node');
  assert.equal(pdfAutoCheck.ok, false);
  assert.match(pdfAutoCheck.fix, /Ask the user first/i);
  assert.match(pdfAutoCheck.fix, /upload your own PDF/i);

  const winMissingProbe = probeEnvironment({
    platform: 'win32',
    env: winEnv,
    nodeVersion: 'v18.20.0',
    hasWebSocket: false,
    agentBrowserVersion: '0.35.0',
    exists: () => false,
    runSync: () => ({ status: 1, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }),
  });
  assert.equal(winMissingProbe.platform, 'windows');
  assert.equal(winMissingProbe.node.supported, false);
  assert.equal(winMissingProbe.git.installed, false);
  assert.equal(winMissingProbe.chrome.installed, false);
  assert.equal(winMissingProbe.agentBrowser.installed, true);
  assert.equal(winMissingProbe.agentBrowser.supported, false);
  assert.equal(winMissingProbe.allRequiredOk, false);
  assert.match(winMissingProbe.checks.find((c) => c.id === 'node').fix, /winget install OpenJS\.NodeJS\.LTS/);
  assert.match(winMissingProbe.checks.find((c) => c.id === 'git').fix, /winget install Git\.Git/);
  assert.match(winMissingProbe.checks.find((c) => c.id === 'chrome').fix, /winget install Google\.Chrome/);
  assert.match(winMissingProbe.checks.find((c) => c.id === 'agent-browser').fix, /agent-browser upgrade/);

  const linuxChrome = detectChrome({
    platform: 'linux',
    env: {},
    runSync: (_cmd, args) => (args[0] === 'chromium' ? { status: 0, stdout: '/usr/bin/chromium\n' } : { status: 1, stdout: '' }),
  });
  assert.deepEqual(linuxChrome, { installed: true, path: '/usr/bin/chromium' });

  const overrideChrome = detectChrome({
    platform: 'darwin',
    env: { CV_APPLY_CHROME: '/custom/chrome' },
    exists: (p) => p === '/custom/chrome',
  });
  assert.deepEqual(overrideChrome, { installed: true, path: '/custom/chrome' });

  const stubGitFail = detectGit({
    env: {},
    runSync: () => ({ status: 1, stdout: '', stderr: 'xcode-select: note: No developer tools were found' }),
  });
  assert.deepEqual(stubGitFail, { installed: false, version: null });
});

test('CLI status includes environment on both uninitialized and initialized homes', (t) => {
  const uninitHome = makeHome(t, { init: false });
  const uninitRes = runCli(uninitHome, ['status']);
  assert.equal(uninitRes.status, 0, uninitRes.stderr);
  const uninitOut = JSON.parse(uninitRes.stdout);
  assert.equal(uninitOut.initialized, false);
  assert.ok(uninitOut.environment);
  assert.equal(typeof uninitOut.environment.allRequiredOk, 'boolean');
  assert.ok(Array.isArray(uninitOut.environment.checks));

  const initH = makeHome(t, { init: true });
  const initRes = runCli(initH, ['status', '--browser', 'chrome']);
  assert.equal(initRes.status, 0, initRes.stderr);
  const initOut = JSON.parse(initRes.stdout);
  assert.equal(initOut.initialized, true);
  assert.ok(initOut.environment);
  assert.equal(typeof initOut.readiness.machineReady, 'boolean');
  assert.ok(Array.isArray(initOut.readiness.machineBlockers));
  assert.ok(Array.isArray(initOut.readiness.consentBlockers));
});

test('runPractice (stub browser) uses loopback only, stages PDFs safely, checks disabled submit, aborts on navigation and leaves home JSON untouched', async (t) => {
  const home = makeHome(t, { init: true });
  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      { firstName: 'Lan', lastName: 'Pham', email: 'lan@example.com', phone: '+84 912 345 678', location: 'Ho Chi Minh City, Vietnam', cvId: 'cv-1' },
      { confirmed: true, now: NOW },
    );
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-1',
      cvTitle: 'Backend CV',
      tags: ['node', 'go'],
      search: { keywords: ['Backend'], locations: ['Vietnam'], workTypes: ['remote'] },
    }, NOW);
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  writeFileSync(join(home, 'pdfs', 'backend.pdf'), PDF_BYTES, { mode: 0o600 });
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Vietnam' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 7 }, { now: NOW });

  const beforeSnap = snapshotJsonFiles(home);
  const calls = [];
  let serverUrlObserved = null;
  let nonGetStatus = null;
  let badPathStatus = null;
  let stagedPdfSeen = null;
  let workDirSeen = null;

  const execStub = async (_bin, args, options) => {
    const profileIdx = args.indexOf('--profile');
    if (profileIdx >= 0) workDirSeen = join(args[profileIdx + 1], '..');
    const jsonArgs = args.slice(args.indexOf('--no-webmcp') + 1);
    const cmd = jsonArgs[0];
    calls.push([cmd, ...jsonArgs.slice(1)]);

    if (cmd === 'open') {
      serverUrlObserved = jsonArgs[1];
      const getRes = await fetch(serverUrlObserved);
      assert.equal(getRes.status, 200);
      const html = await getRes.text();
      assert.match(html, /Practice application — nothing is sent/);
      assert.doesNotMatch(html, /https?:\/\//);
      const postRes = await fetch(serverUrlObserved, { method: 'POST' });
      nonGetStatus = postRes.status;
      const badRes = await fetch(new URL('/other', serverUrlObserved));
      badPathStatus = badRes.status;
      return { stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    }
    if (cmd === 'get' && jsonArgs[1] === 'url') {
      return { stdout: JSON.stringify({ success: true, data: { url: serverUrlObserved } }), stderr: '' };
    }
    if (cmd === 'upload') {
      stagedPdfSeen = jsonArgs[2];
      assert.ok(existsSync(stagedPdfSeen));
      assert.equal(statSync(stagedPdfSeen).mode & 0o777, 0o600);
      return { stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    }
    if (cmd === 'eval') {
      if (options.input.includes('practice-submit')) {
        return {
          stdout: JSON.stringify({
            success: true,
            data: {
              result: JSON.stringify({
                url: serverUrlObserved,
                firstName: 'Lan',
                lastName: 'Pham',
                email: 'lan@example.com',
                phone: '+84 912 345 678',
                location: 'Ho Chi Minh City, Vietnam',
                workAuthorisation: 'Yes',
                yearsExperience: '7',
                interestNote: 'Practice run only — checking how cv-apply fills an application form without sending anything.',
                resumeFiles: ['Lan_Pham_CV.pdf'],
                resumeStatus: 'Attached: Lan_Pham_CV.pdf',
                submitButton: { present: true, disabled: true, text: 'Practice only — submit disabled' },
              }),
            },
          }),
          stderr: '',
        };
      }
      if (options.input.includes('TOP = null')) {
        return {
          stdout: JSON.stringify({
            success: true,
            data: { result: JSON.stringify({ found: true, fixed: false, url: serverUrlObserved, scrollTop: 0, view: 800, regionTop: 100, regionBottom: 600, maxScroll: 200, coverTop: 0, coverBottom: 0 }) },
          }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({
          success: true,
          data: { result: JSON.stringify({ found: true, fixed: false, url: serverUrlObserved, scrollTop: 76, view: 800, regionTop: 100, regionBottom: 600, maxScroll: 200, coverTop: 0, coverBottom: 0 }) },
        }),
        stderr: '',
      };
    }
    if (cmd === 'screenshot') {
      writeFileSync(jsonArgs[1], Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return { stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    }
    return { stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
  };

  const result = await runPractice(home, { headed: false, agentBrowserVersion: '0.40.0', execFileAsync: execStub });
  assert.equal(nonGetStatus, 405);
  assert.equal(badPathStatus, 404);
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/practice$/);
  assert.equal(result.practice, true);
  assert.equal(result.sent, false);
  assert.equal(result.recorded, false);
  assert.equal(result.canSend, false);
  assert.equal(result.usedApplicantDetails, true);
  assert.equal(result.usedProfilePdf, true);
  assert.equal(result.pdfName, 'Lan_Pham_CV.pdf');
  assert.equal(result.submitButton.disabled, true);
  assert.equal(result.submitButton.clicked, false);
  assert.equal(result.screenshots.length, 1);
  assert.ok(existsSync(result.screenshots[0]));
  assert.equal(calls.some((c) => c[0] === 'click'), false);
  assert.equal(existsSync(workDirSeen), false);
  assert.equal(existsSync(stagedPdfSeen), false);
  assert.deepEqual(snapshotJsonFiles(home), beforeSnap);
  await assert.rejects(() => fetch(serverUrlObserved));

  const uninitHome = makeHome(t, { init: false });
  const uninitPractice = await runPractice(uninitHome, { headed: false, agentBrowserVersion: '0.40.0', execFileAsync: execStub });
  assert.equal(uninitPractice.usedApplicantDetails, false);
  assert.equal(uninitPractice.usedProfilePdf, false);
  assert.equal(uninitPractice.pdfName, 'Practice_CV.pdf');
  assert.equal(existsSync(uninitHome), false);
  if (uninitPractice.screenshots[0]) rmSync(join(uninitPractice.screenshots[0], '..'), { recursive: true, force: true });

  let evilWorkDir = null;
  const evilNavExec = async (_bin, args) => {
    const profileIdx = args.indexOf('--profile');
    if (profileIdx >= 0) evilWorkDir = join(args[profileIdx + 1], '..');
    const jsonArgs = args.slice(args.indexOf('--no-webmcp') + 1);
    const cmd = jsonArgs[0];
    if (cmd === 'get' && jsonArgs[1] === 'url') {
      return { stdout: JSON.stringify({ success: true, data: { url: 'https://evil.example.com/phish' } }), stderr: '' };
    }
    if (cmd === 'fill' || cmd === 'upload' || cmd === 'select') {
      throw new Error(`Should never reach ${cmd} off loopback`);
    }
    return { stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
  };
  await assert.rejects(
    () => runPractice(home, { headed: false, agentBrowserVersion: '0.40.0', execFileAsync: evilNavExec }),
    (err) => err instanceof UserError && /navigated away/i.test(err.message),
  );
  assert.equal(existsSync(evilWorkDir), false);

  const escapeHome = makeHome(t, { init: true });
  const outsideFile = join(escapeHome, '..', 'outside.pdf');
  writeFileSync(outsideFile, PDF_BYTES);
  updateDocument(escapeHome, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-1',
      cvTitle: 'Backend CV',
      tags: ['node'],
      search: { keywords: ['Backend'], locations: ['Vietnam'], workTypes: ['remote'] },
    }, NOW);
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/symlink.pdf' };
  });
  symlinkSync(outsideFile, join(escapeHome, 'pdfs', 'symlink.pdf'));
  assert.throws(() => practiceValues(escapeHome), (err) => err instanceof UserError && /stay inside/i.test(err.message));
});

test('runPractice and CLI practice --headless with real agent-browser fill form, attach PDF, capture PNG and mutate zero home JSON', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const home = makeHome(t, { init: true });
  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      { firstName: 'Ngọc Ánh', lastName: 'Trần', email: 'anh@example.com', phone: '+84 901 234 567', location: 'Ho Chi Minh City, Vietnam', cvId: 'cv-1' },
      { confirmed: true, now: NOW },
    );
  });
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Vietnam' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  const beforeSnap = snapshotJsonFiles(home);

  const res = runCli(home, ['practice', '--headless'], undefined, {
    CV_APPLY_AGENT_BROWSER: process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser',
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.practice, true);
  assert.equal(out.sent, false);
  assert.equal(out.recorded, false);
  assert.equal(out.canSend, false);
  assert.equal(out.fields.firstName, 'Ngọc Ánh');
  assert.equal(out.fields.lastName, 'Trần');
  assert.equal(out.fields.email, 'anh@example.com');
  assert.equal(out.fields.workAuthorisation, 'Yes');
  assert.equal(out.fields.yearsExperience, '6');
  assert.deepEqual(out.fields.resumeFiles, ['Practice_CV.pdf']);
  assert.equal(out.fields.resumeStatus, 'Attached: Practice_CV.pdf');
  assert.equal(out.submitButton.present, true);
  assert.equal(out.submitButton.disabled, true);
  assert.equal(out.submitButton.clicked, false);
  assert.ok(out.screenshots.length >= 1);
  for (const shot of out.screenshots) {
    assert.ok(existsSync(shot));
    const header = readFileSync(shot).subarray(0, 4);
    assert.deepEqual([...header], [0x89, 0x50, 0x4e, 0x47]);
  }
  assert.deepEqual(snapshotJsonFiles(home), beforeSnap);
});

test('Audit Gap 10: preflight splits machine checks from consent activation, supports selective sites, company-only on both browsers, and returning-user opt-out', (t) => {
  const dir = makeTmp(t);
  const stubAb = makeStubBrowser(t, dir);
  const home = join(dir, 'home');
  initHome(home);

  const zeroPre = JSON.parse(runCli(home, ['autopilot', 'preflight', '--before-consent', '--site', 'linkedin'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  assert.equal(zeroPre.phase, 'before-consent');
  assert.deepEqual(zeroPre.requestedSites, ['linkedin']);
  assert.equal(zeroPre.machineReady, false);
  assert.equal(zeroPre.setupComplete, false);
  assert.equal(zeroPre.ready, false);
  assert.ok(zeroPre.machineBlockers.some((b) => b.id === 'connector'));
  assert.ok(zeroPre.machineBlockers.some((b) => b.id === 'profiles'));
  assert.ok(zeroPre.machineBlockers.some((b) => b.id === 'applicant'));
  assert.ok(zeroPre.machineBlockers.some((b) => b.id === 'linkedin-sign-in'));
  assert.ok(zeroPre.consentBlockers.some((b) => b.id === 'cap'));
  assert.ok(zeroPre.consentBlockers.some((b) => b.id === 'apply-source'));
  assert.ok(zeroPre.consentBlockers.some((b) => b.id === 'linkedin-consent'));
  assert.deepEqual(zeroPre.blockers, zeroPre.machineBlockers);
  assert.ok(zeroPre.info.some((item) => item.id === 'reviewer-check'));

  const defaultZeroPre = JSON.parse(runCli(home, ['autopilot', 'preflight'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  assert.equal(defaultZeroPre.info.some((item) => item.id === 'reviewer-check'), false);

  mkdirSync(join(home, 'browser-profile'), { recursive: true });
  writeFileSync(join(home, 'browser-profile', 'Cookies'), 'x');
  writeFileSync(join(home, 'pdfs', 'backend.pdf'), PDF_BYTES);
  updateDocument(home, 'profiles', (doc) => {
    const p = upsertProfile(doc, {
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['go', 'node'],
      search: { keywords: ['Backend'], locations: ['Vietnam'], workTypes: ['remote'] },
    }, NOW);
    p.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  updateDocument(home, 'config', (config) => {
    config.connector = { verifiedAt: NOW, cvCount: 1 };
    config.browser.signedInAt = NOW;
    setApplicant(config, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', cvId: 'cv-backend' }, { confirmed: true, now: NOW });
  });

  const beforeConsentReady = JSON.parse(runCli(home, ['autopilot', 'preflight', '--before-consent', '--site', 'linkedin'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  assert.equal(beforeConsentReady.machineReady, true);
  assert.deepEqual(beforeConsentReady.machineBlockers, []);
  assert.deepEqual(beforeConsentReady.blockers, []);
  assert.ok(beforeConsentReady.consentBlockers.length >= 3);
  assert.equal(beforeConsentReady.setupComplete, false);
  assert.equal(beforeConsentReady.ready, false);

  assert.equal(runCli(home, ['autopilot', 'on', '--accept-risk'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 2);
  let cfg = readDocument(home, 'config');
  assert.equal(cfg.apply.autopilot, null);
  assert.equal(cfg.autoSubmit.dailyCap, 0);

  updateDocument(home, 'config', (config) => {
    setDailyCap(config, 2, true, NOW);
    enableApply(config, 'linkedin', true, NOW);
  });
  const onRes = runCli(home, ['autopilot', 'on', '--accept-risk'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb });
  assert.equal(onRes.status, 0, onRes.stderr);
  cfg = readDocument(home, 'config');
  assert.equal(cfg.apply.sources.linkedin?.on ?? Boolean(cfg.apply.sources.linkedin?.enabledAt), true);
  assert.equal(cfg.apply.sources.greenhouse, undefined);
  assert.equal(cfg.apply.sources.lever, undefined);

  const companyHome = join(dir, 'company-only');
  initHome(companyHome);
  writeFileSync(join(companyHome, 'pdfs', 'backend.pdf'), PDF_BYTES);
  updateDocument(companyHome, 'profiles', (doc) => {
    const p = upsertProfile(doc, {
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['go'],
      search: { keywords: ['Backend'], locations: ['Singapore'], workTypes: ['remote'] },
    }, NOW);
    p.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  updateDocument(companyHome, 'config', (config) => {
    config.connector = { verifiedAt: NOW, cvCount: 1 };
    setApplicant(config, { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', cvId: 'cv-backend' }, { confirmed: true, now: NOW });
    setDailyCap(config, 3, true, NOW);
    enableApply(config, 'greenhouse', true, NOW);
  });

  const companyChromePre = JSON.parse(runCli(companyHome, ['autopilot', 'preflight', '--browser', 'chrome'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  assert.equal(companyChromePre.setupComplete, true);
  assert.equal(companyChromePre.machineReady, true);
  assert.equal(companyChromePre.ready, true);

  const companyAbPre = JSON.parse(runCli(companyHome, ['autopilot', 'preflight', '--browser', 'agent-browser'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  assert.equal(companyAbPre.setupComplete, true);
  assert.equal(companyAbPre.machineReady, true);
  assert.equal(companyAbPre.ready, true);
  assert.equal(runCli(companyHome, ['autopilot', 'on', '--accept-risk', '--browser', 'agent-browser'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 0);

  updateDocument(companyHome, 'config', (config) => {
    config.browser.signedInAt = NOW;
    enableApply(config, 'linkedin', true, NOW);
    enableAutopilot(config, true, NOW);
    enableUnattendedAiAnswers(config, true, NOW);
  });
  assert.equal(runCli(companyHome, ['apply', 'off', 'greenhouse'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 0);
  assert.equal(runCli(companyHome, ['apply', 'off', 'linkedin'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 0);
  assert.equal(runCli(companyHome, ['apply', 'unattended', 'ai-answers', 'off'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 0);
  assert.equal(runCli(companyHome, ['apply', 'on', 'lever'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).status, 0);
  const afterSwitch = JSON.parse(runCli(companyHome, ['status', '--browser', 'chrome'], undefined, { CV_APPLY_AGENT_BROWSER: stubAb }).stdout);
  const enabledSources = afterSwitch.apply.sources.filter((s) => s.on).map((s) => s.source);
  assert.deepEqual(enabledSources, ['lever']);
  assert.equal(afterSwitch.apply.unattended.aiAnswers.on, false);
});

test('Audit Gap 12: listStandardAnswers computes destination-aware coverage across profiles, shortlisted jobs, and verified-route forms', (t) => {
  const home = makeHome(t, { init: true });
  rmSync(join(home, FILES.profiles), { force: true });
  rmSync(join(home, FILES.jobs), { force: true });
  const partialList = listStandardAnswers(home);
  assert.deepEqual(partialList.coverage.countries, []);
  assert.equal(partialList.coverage.complete, false);

  initHome(home);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      name: 'APAC Backend',
      description: 'Backend',
      cvId: 'cv-1',
      cvTitle: 'Backend CV',
      tags: ['go'],
      search: {
        keywords: ['Backend'],
        locations: ['Vietnam', 'Singapore', 'Ho Chi Minh City'],
        workTypes: ['remote'],
        minSalary: { amount: 3000, currency: 'USD', period: 'month' },
      },
    }, NOW);
    upsertProfile(doc, {
      name: 'Thailand Backend',
      description: 'Backend TH',
      cvId: 'cv-2',
      cvTitle: 'TH CV',
      tags: ['go'],
      search: {
        keywords: ['Backend'],
        locations: ['Remote'],
        workTypes: ['remote'],
        minSalary: { amount: 90000, currency: 'THB', period: 'month' },
      },
    }, NOW);
  });

  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'Vietnam' }, { now: NOW });
  setStandardAnswer(home, { topic: 'sponsorship', value: 'No', country: 'Vietnam' }, { now: NOW });
  setStandardAnswer(home, { topic: 'notice', value: '2 weeks' }, { now: NOW });
  setStandardAnswer(home, { topic: 'years', value: 6 }, { now: NOW });
  setStandardAnswer(home, { topic: 'relocation', value: 'Yes' }, { now: NOW });

  const afterProfile = listStandardAnswers(home);
  assert.deepEqual(afterProfile.coverage.countries.map((c) => c.code), ['VN', 'SG']);
  assert.deepEqual(afterProfile.coverage.unresolvedLocations, ['Ho Chi Minh City']);
  assert.deepEqual(afterProfile.coverage.currencies, ['USD/month']);
  assert.deepEqual(afterProfile.coverage.unsupportedCurrencies, ['THB/month']);
  assert.deepEqual(afterProfile.coverage.workAuthorisation.missing.map((c) => c.code), ['SG']);
  assert.deepEqual(afterProfile.coverage.sponsorship.missing.map((c) => c.code), ['SG']);
  assert.deepEqual(afterProfile.coverage.salary.missing, ['USD/month']);
  assert.deepEqual(afterProfile.coverage.salary.unsupported, ['THB/month']);
  assert.deepEqual(afterProfile.coverage.general.missing, []);
  assert.deepEqual(
    afterProfile.coverage.missingItems.map((i) => i.label),
    ['work authorisation for Singapore', 'visa sponsorship for Singapore', 'expected salary in USD/month'],
  );
  assert.ok(afterProfile.missing.includes('work-authorisation'));
  assert.ok(afterProfile.missing.includes('sponsorship'));
  assert.ok(afterProfile.missing.includes('salary'));
  assert.equal(afterProfile.coverage.complete, false);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4200000001'] = {
      id: 'linkedin:4200000001',
      source: 'linkedin',
      sourceId: '4200000001',
      url: 'https://www.linkedin.com/jobs/view/4200000001/',
      title: 'Engineer',
      company: 'Acme',
      location: 'Remote',
      status: 'potential',
      alternates: [
        {
          id: 'greenhouse:9001',
          source: 'greenhouse',
          sourceId: '9001',
          url: 'https://job-boards.greenhouse.io/acme/jobs/9001',
          verifiedAt: NOW,
        },
      ],
    };
  });
  saveForm(home, 'linkedin:4200000001', {
    source: 'linkedin',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    standard: [],
    onScreenOnly: [],
    fields: [
      { questionId: questionIdFor('Are you legally authorized to work in Australia?'), fieldKey: 'q_au', label: 'Are you legally authorized to work in Australia?', description: '', required: true, kind: 'yes-no', multiline: false, options: ['Yes', 'No'] },
    ],
  });
  saveForm(home, 'greenhouse:9001', {
    source: 'greenhouse',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    standard: [],
    onScreenOnly: [],
    fields: [
      { questionId: questionIdFor('What is your expected monthly salary in SGD?'), fieldKey: 'q_sgd', label: 'What is your expected monthly salary in SGD?', description: '', required: true, kind: 'text', multiline: false, options: [] },
      { questionId: questionIdFor('What is your current annual salary in EUR?'), fieldKey: 'q_eur', label: 'What is your current annual salary in EUR?', description: '', required: false, kind: 'text', multiline: false, options: [] },
    ],
  });

  const withJobForms = listStandardAnswers(home);
  assert.deepEqual(withJobForms.coverage.countries.map((c) => c.code), ['VN', 'SG', 'AU']);
  assert.deepEqual(withJobForms.coverage.currencies, ['USD/month', 'SGD/month']);

  const preflight = preflightAutopilot({
    status: {
      missing: [],
      agentBrowser: { installed: true, version: '0.40.0', minimum: '0.38.1', supported: true },
      connector: { verifiedAt: NOW, cvCount: 1 },
      browser: { signedInAt: NOW },
      apply: {
        sources: [{ source: 'greenhouse', on: true }],
        cap: { effectiveCap: 3, usedToday: 0, remainingToday: 3 },
        applicant: { confirmedAt: NOW, cvId: 'cv-1' },
      },
      profiles: [{ id: 'apac-backend' }],
    },
    standard: withJobForms,
  });
  const stdWarn = preflight.warnings.find((w) => w.id === 'standard-answers');
  assert.ok(stdWarn);
  assert.match(stdWarn.reason, /Singapore/);
  assert.match(stdWarn.reason, /Australia/);
  assert.match(stdWarn.reason, /SGD\/month/);
  assert.match(stdWarn.reason, /Ho Chi Minh City/);

  const unrelatedAuth = { label: 'Are you legally authorized to work in Canada?', kind: 'yes-no', multiline: false, description: '' };
  assert.equal(
    matchStandard({
      standard: readDocument(home, 'questions').standard,
      field: unrelatedAuth,
      classified: classifyField(unrelatedAuth),
      job: { location: 'Toronto, Canada' },
    }),
    null,
  );
  const skillYears = { label: 'How many years of experience do you have with React?', kind: 'number', multiline: false, description: '' };
  assert.equal(
    matchStandard({
      standard: readDocument(home, 'questions').standard,
      field: skillYears,
      classified: classifyField(skillYears),
      job: { location: 'Vietnam' },
    }),
    null,
  );
});

test('extractOnboardingAnswers reads CVBuilderKit onboarding answers safely and refuses wrong accounts', () => {
  const populated = [
    {
      account: { email: 'user@example.com' },
      answers: [
        { questionId: ONBOARDING_QUESTION_IDS.workType, value: ['Remote', 'Hybrid'], scope: 'global', scopeKey: null },
        { questionId: ONBOARDING_QUESTION_IDS.preferredLocation, value: 'Singapore', scope: 'global', scopeKey: null },
        { questionId: ONBOARDING_QUESTION_IDS.workAuthorisation, value: 'Yes', scope: 'region', scopeKey: 'Vietnam' },
        { questionId: ONBOARDING_QUESTION_IDS.visaSponsorship, value: 'No', scope: 'region', scopeKey: 'VN' },
        { questionId: ONBOARDING_QUESTION_IDS.salary, value: 4500, scope: 'currency', scopeKey: 'USD/month' },
        { questionId: ONBOARDING_QUESTION_IDS.noticePeriod, value: '30 days', scope: 'global', scopeKey: null },
        { questionId: ONBOARDING_QUESTION_IDS.yearsExperience, value: '6', scope: 'global', scopeKey: null },
        { questionId: ONBOARDING_QUESTION_IDS.relocation, value: 'yes', scope: 'global', scopeKey: null },
      ],
    },
  ];
  const parsed = extractOnboardingAnswers(populated, { accountEmail: 'USER@example.com' });
  assert.deepEqual(parsed.workTypes, ['remote', 'hybrid']);
  assert.equal(parsed.preferredLocation, 'Singapore');
  assert.deepEqual(parsed.skipped, []);
  assert.deepEqual(parsed.standardSuggestions, [
    { topic: 'work-authorisation', value: 'Yes', country: 'VN', countryName: 'Vietnam' },
    { topic: 'sponsorship', value: 'No', country: 'VN', countryName: 'Vietnam' },
    { topic: 'salary', value: '4500', currency: 'USD/month' },
    { topic: 'notice', value: '30 days' },
    { topic: 'years', value: 6 },
    { topic: 'relocation', value: 'Yes' },
  ]);

  const partial = extractOnboardingAnswers(
    [
      {
        account: { email: 'user@example.com' },
        answers: [
          { questionId: ONBOARDING_QUESTION_IDS.preferredLocation, value: 'Tokyo, Japan', scope: 'global', scopeKey: null },
          { questionId: ONBOARDING_QUESTION_IDS.salary, value: 50000, scope: 'currency', scopeKey: 'THB/month' },
          { questionId: 'unrelated-question', value: 'ignored', scope: 'global', scopeKey: null },
        ],
      },
    ],
    { accountEmail: 'user@example.com' },
  );
  assert.equal(partial.preferredLocation, 'Tokyo, Japan');
  assert.deepEqual(partial.standardSuggestions, []);
  assert.equal(partial.skipped.length, 1);
  assert.equal(partial.skipped[0].currency, 'THB/month');

  assert.throws(
    () => extractOnboardingAnswers(populated, { accountEmail: 'other@example.com' }),
    (err) => err instanceof UserError && /does not match|not the confirmed/i.test(err.message),
  );

  const aliasConflict = extractOnboardingAnswers(
    [
      {
        account: { email: 'user@example.com' },
        answers: [
          {
            id: 'auth-new',
            questionId: ONBOARDING_QUESTION_IDS.workAuthorisation,
            value: 'Yes',
            scope: 'region',
            scopeKey: 'united states',
            updatedAt: '2026-12-18 10:00:00',
          },
          {
            id: 'auth-old',
            questionId: ONBOARDING_QUESTION_IDS.workAuthorisation,
            value: 'No',
            scope: 'region',
            scopeKey: 'us',
            updatedAt: '2026-12-18 09:00:00',
          },
        ],
      },
    ],
    { accountEmail: 'user@example.com' },
  );
  assert.deepEqual(aliasConflict.standardSuggestions, [
    { topic: 'work-authorisation', value: 'Yes', country: 'US', countryName: 'United States' },
  ]);
});

test('CLI handles Vietnamese UTF-8 stdin and spaces in CV_APPLY_HOME path cleanly', (t) => {
  const spacedHome = makeHome(t, { init: true, folderName: 'My CV Apply Home' });
  const profilePayload = JSON.stringify({
    name: 'Lập trình viên',
    description: 'Lập trình viên Backend tại Hồ Chí Minh',
    cvId: 'cv-vn-1',
    cvTitle: 'CV Tiếng Việt',
    tags: ['nodejs', 'postgresql'],
    search: { keywords: ['Backend'], locations: ['Ho Chi Minh City, Vietnam'], workTypes: ['hybrid'] },
  });
  const profRes = runCli(spacedHome, ['profile', 'upsert'], profilePayload);
  assert.equal(profRes.status, 0, profRes.stderr);
  const profOut = JSON.parse(profRes.stdout);
  assert.equal(profOut.name, 'Lập trình viên');
  assert.equal(profOut.id, 'lap-trinh-vien');

  const stdPayload = JSON.stringify({ topic: 'notice', value: '1 tháng (Hồ Chí Minh)' });
  const stdRes = runCli(spacedHome, ['question', 'standard', 'set'], stdPayload);
  assert.equal(stdRes.status, 0, stdRes.stderr);
  const stdOut = JSON.parse(stdRes.stdout);
  assert.equal(stdOut.saved.value, '1 tháng (Hồ Chí Minh)');
  assert.equal(readdirSync(spacedHome).includes('config.json'), true);
});
