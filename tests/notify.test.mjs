import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_NOTIFY_TITLE,
  MACOS_APPLESCRIPT_LINES,
  MAX_NOTIFY_DETAIL,
  MAX_NOTIFY_MESSAGE,
  MAX_NOTIFY_STDIN_BYTES,
  MAX_NOTIFY_TITLE,
  WINDOWS_TOAST_SCRIPT,
  notifierFor,
  parseNotifyInput,
  sanitizeNotifyText,
  sendNotification,
} from '../scripts/lib/notify.mjs';
import { createItviecAttendedContext, prepareApply, writePrivateJson } from '../scripts/lib/apply.mjs';
import { bindApplicationsAccount, selectJobs } from '../scripts/lib/applications.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import {
  ITVIEC_APPLY_MARKERS,
  initializeItviecHookState,
  runItviecApplyHook,
  stageItviecPdf,
} from '../scripts/lib/itviec-apply.mjs';
import { employerFileName } from '../scripts/lib/local-cv.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { decideToolUse } from '../scripts/lib/schedule-guard.mjs';
import { enableSource, setApplicant, setDailyCap, upsertProfile, useOwnPdf } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const posixOnly = { skip: process.platform === 'win32' };

function makeTempDir(t, prefix = 'cv-apply-notify-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeRunSync(results = []) {
  const calls = [];
  const runSync = (command, args, options) => {
    calls.push({ command, args, options });
    const next = results[calls.length - 1] ?? { status: 0 };
    if (next instanceof Error) throw next;
    return next;
  };
  return { runSync, calls };
}

function runCli(dir, args, input, extraEnv = {}) {
  const env = {
    ...process.env,
    CV_APPLY_HOME: join(dir, 'home'),
    SSH_TTY: '/dev/ttys001',
    ...extraEnv,
  };
  return spawnSync(process.execPath, [cliPath, ...args], {
    env,
    input,
    encoding: 'utf8',
  });
}

function writeNotifyRecorder(dir, name = 'notify-recorder', exitCode = 0) {
  const path = join(dir, `${name}.sh`);
  const file = join(dir, `${name}.json`);
  writeFileSync(
    path,
    `#!/bin/sh\nnode -e "const fs = require('fs'); fs.writeFileSync(process.argv[1], JSON.stringify([process.argv[2], process.argv[3]]));" "${file}" "$1" "$2"\nexit ${exitCode}\n`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    file,
    recorded() {
      return JSON.parse(readFileSync(file, 'utf8'));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. notify.mjs unit tests
// ---------------------------------------------------------------------------

test('sendNotification passes macOS text strictly as argv data after -- and never interpolates into AppleScript', () => {
  const runner = fakeRunSync([{ status: 0 }]);
  const advTitle = '-e "bad" \'quote\' `id` $(whoami) $HOME \x1b[31mPhạm\x1b[0m';
  const advMessage = 'Check "this" & \'that\'\\path\nline2\t$(uname) `ls` \u202eđồng ý';
  const advCompany = 'Acme "$(touch /tmp/pwn)" & Co';
  const advJobTitle = 'Senior `rm -rf` Engineer';

  const res = sendNotification(
    { title: advTitle, message: advMessage, company: advCompany, jobTitle: advJobTitle },
    { platform: 'darwin', env: {}, runSync: runner.runSync },
  );

  assert.equal(res.sent, true);
  assert.equal(res.supported, true);
  assert.equal(res.platform, 'darwin');
  assert.equal(runner.calls.length, 1);

  const call = runner.calls[0];
  assert.equal(call.command, '/usr/bin/osascript');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.stdio, 'ignore');

  const expectedPrefix = MACOS_APPLESCRIPT_LINES.flatMap((line) => ['-e', line]);
  assert.deepEqual(call.args.slice(0, expectedPrefix.length), expectedPrefix);
  assert.equal(call.args[expectedPrefix.length], '--');
  assert.equal(call.args.length, expectedPrefix.length + 3);

  const scriptText = expectedPrefix.join('\n');
  assert.ok(scriptText.includes('on run argv'));
  assert.ok(scriptText.includes('item 1 of argv'));
  assert.ok(scriptText.includes('item 2 of argv'));
  assert.ok(scriptText.includes('sound name "default"'));
  for (const snippet of ['whoami', 'uname', 'Phạm', 'đồng ý', 'Acme', 'Senior']) {
    assert.equal(scriptText.includes(snippet), false);
  }

  const [passedTitle, passedMessage] = call.args.slice(-2);
  assert.equal(passedTitle, res.title);
  assert.equal(passedMessage, res.message);
  assert.ok(passedTitle.includes('Phạm'));
  assert.ok(passedMessage.includes('đồng ý'));
  assert.equal(/[\x1b\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(passedTitle + passedMessage), false);
});

test('sendNotification passes Windows toast text strictly via env vars into static XML DOM script', () => {
  const runner = fakeRunSync([{ status: 0 }]);
  const advTitle = '</text><audio/></toast> $(calc) "a" \'b\' `c`; $env:PATH';
  const advMessage = 'Review ready </text><script/> $(dir) & Co; "hi"';

  const res = sendNotification(
    { title: advTitle, message: advMessage },
    { platform: 'win32', env: { PATH: 'C:\\Windows\\System32' }, runSync: runner.runSync },
  );

  assert.equal(res.sent, true);
  assert.equal(res.supported, true);
  assert.equal(res.platform, 'win32');
  assert.equal(runner.calls.length, 1);

  const call = runner.calls[0];
  assert.equal(call.command, 'powershell.exe');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.args, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_TOAST_SCRIPT]);

  assert.ok(WINDOWS_TOAST_SCRIPT.includes('CreateTextNode'));
  assert.ok(WINDOWS_TOAST_SCRIPT.includes('ms-winsoundevent:Notification.Default'));
  for (const snippet of ['calc', 'Review ready', '</text><audio/>', '<script/>']) {
    assert.equal(WINDOWS_TOAST_SCRIPT.includes(snippet), false);
  }

  assert.equal(call.options.env.CV_APPLY_NOTIFY_TITLE, res.title);
  assert.equal(call.options.env.CV_APPLY_NOTIFY_MESSAGE, res.message);
  assert.ok(res.message.includes('</text><script/>'));
});

test('sanitizeNotifyText and parseNotifyInput enforce code-point length limits without splitting surrogate pairs', () => {
  const emojiTitle = '🚀'.repeat(80);
  const emojiMessage = '⏳'.repeat(200);
  const longCompany = '🏢'.repeat(70);
  const longJobTitle = '💼'.repeat(70);

  const parsed = parseNotifyInput({
    title: emojiTitle,
    message: emojiMessage,
    company: longCompany,
    jobTitle: longJobTitle,
  });

  const titlePoints = Array.from(parsed.title);
  const msgPoints = Array.from(parsed.message);
  assert.ok(titlePoints.length <= MAX_NOTIFY_TITLE);
  assert.ok(msgPoints.length <= MAX_NOTIFY_MESSAGE);
  assert.ok(parsed.title.endsWith('...'));
  assert.ok(parsed.message.endsWith('...'));
  assert.equal(parsed.title.includes('\uFFFD'), false);
  assert.equal(parsed.message.includes('\uFFFD'), false);
  for (const ch of titlePoints) {
    assert.equal(ch.length <= 2 && !/[\uD800-\uDFFF]/.test(ch[0]) || ch.codePointAt(0) > 0xFFFF, true);
  }

  const detailParsed = parseNotifyInput({
    message: 'Waiting',
    company: 'C'.repeat(80),
    jobTitle: 'J'.repeat(80),
  });
  assert.ok(detailParsed.message.startsWith('Waiting ('));
  assert.ok(detailParsed.message.includes(`${'J'.repeat(MAX_NOTIFY_DETAIL - 3)}... at ${'C'.repeat(MAX_NOTIFY_DETAIL - 3)}...`));
  assert.ok(Array.from(detailParsed.message).length <= MAX_NOTIFY_MESSAGE);

  assert.equal(sanitizeNotifyText('abcde', 3), 'abc');
  assert.equal(parseNotifyInput({ message: 'Hi', title: '\x1b[31m   \u202e' }).title, DEFAULT_NOTIFY_TITLE);
});

test('sanitizeNotifyText redacts emails, JWTs, API keys, and auth URLs', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature123456';
  const apiKey = 'cvk_live_secret_1234567890abcdef';
  const authUrl = 'https://api.cvbuilderkit.com/authorize?code=secretcode123';
  const email = 'jane.doe+jobs@example.com';

  const parsed = parseNotifyInput({
    title: `Alert ${email}`,
    message: `Token ${jwt} key ${apiKey} url ${authUrl}`,
    company: `Corp (${email})`,
    jobTitle: `Dev ${apiKey}`,
  });

  const combined = `${parsed.title} ${parsed.message}`;
  for (const secret of [jwt, apiKey, 'api.cvbuilderkit.com/authorize', 'secretcode123', email]) {
    assert.equal(combined.includes(secret), false, `leaked: ${secret}`);
  }
  assert.ok(parsed.title.includes('[redacted]'));
  assert.ok(parsed.message.includes('[redacted]'));
});

test('sendNotification no-ops on Linux, other OSes, and SSH sessions without calling runSync', () => {
  for (const [platform, env] of [
    ['linux', {}],
    ['freebsd', {}],
    ['darwin', { SSH_TTY: '/dev/ttys001' }],
    ['darwin', { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' }],
    ['win32', { SSH_CLIENT: '1.2.3.4 22 22' }],
  ]) {
    const runner = fakeRunSync();
    const res = sendNotification({ message: 'Waiting for your answer' }, { platform, env, runSync: runner.runSync });
    assert.equal(res.sent, false);
    assert.equal(res.supported, false);
    assert.equal(res.platform, platform);
    assert.equal(typeof res.reason, 'string');
    assert.ok(res.reason.length > 0);
    assert.equal(runner.calls.length, 0);
  }
  assert.equal(notifierFor({ platform: 'darwin', env: { CV_APPLY_NOTIFIER: ' /tmp/n ', SSH_TTY: '/dev/ttys001' } }).kind, 'override');
});

test('sendNotification swallows execution errors and never throws', () => {
  const cases = [
    { status: 1 },
    { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null },
    { signal: 'SIGTERM', status: null },
    new Error('spawn exploded'),
  ];
  for (const outcome of cases) {
    const runner = fakeRunSync([outcome]);
    const res = sendNotification({ message: 'Review ready' }, { platform: 'darwin', env: {}, runSync: runner.runSync });
    assert.equal(res.sent, false);
    assert.equal(res.supported, true);
    assert.equal(res.platform, 'darwin');
    assert.equal(typeof res.reason, 'string');
    assert.equal(runner.calls.length, 1);
  }
});

test('parseNotifyInput rejects malformed JSON, arrays, missing/empty message, and non-string fields', () => {
  for (const bad of [
    '{bad json',
    'null',
    '[]',
    '"hello"',
    {},
    { message: '' },
    { message: '   \x1b[31m\u202e   ' },
    { message: 123 },
    { message: 'ok', title: 42 },
    { message: 'ok', company: ['Acme'] },
    { message: 'ok', jobTitle: { a: 1 } },
  ]) {
    assert.throws(() => parseNotifyInput(bad), UserError, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// 2. CLI end-to-end tests (`scripts/cv-apply.mjs notify`)
// ---------------------------------------------------------------------------

test('cv-apply notify works before init using CV_APPLY_NOTIFIER recorder and exits 0', posixOnly, (t) => {
  const dir = makeTempDir(t);
  const recorder = writeNotifyRecorder(dir);
  const res = runCli(
    dir,
    ['notify'],
    JSON.stringify({ title: 'cv-apply', message: 'Waiting for user@example.com', company: 'Acme' }),
    { CV_APPLY_NOTIFIER: recorder.path },
  );

  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out, {
    sent: true,
    supported: true,
    platform: process.platform,
    title: 'cv-apply',
    message: 'Waiting for [redacted] (Acme)',
  });
  assert.deepEqual(recorder.recorded(), ['cv-apply', 'Waiting for [redacted] (Acme)']);
  assert.equal(existsSync(join(dir, 'home', 'config.json')), false);
});

test('cv-apply notify still exits 0 when CV_APPLY_NOTIFIER fails or is missing, and no-ops over SSH', posixOnly, (t) => {
  const dir = makeTempDir(t);
  const missing = runCli(dir, ['notify'], JSON.stringify({ message: 'Waiting' }), {
    CV_APPLY_NOTIFIER: join(dir, 'does-not-exist'),
  });
  assert.equal(missing.status, 0, missing.stderr);
  const missingOut = JSON.parse(missing.stdout);
  assert.equal(missingOut.sent, false);
  assert.equal(missingOut.supported, true);
  assert.equal(typeof missingOut.reason, 'string');

  const failingRecorder = writeNotifyRecorder(dir, 'fail-notify', 1);
  const failed = runCli(dir, ['notify'], JSON.stringify({ message: 'Waiting' }), {
    CV_APPLY_NOTIFIER: failingRecorder.path,
  });
  assert.equal(failed.status, 0, failed.stderr);
  assert.equal(JSON.parse(failed.stdout).sent, false);

  const sshRes = runCli(dir, ['notify'], JSON.stringify({ message: 'Waiting' }), {
    CV_APPLY_NOTIFIER: '',
    SSH_TTY: '/dev/ttys001',
  });
  assert.equal(sshRes.status, 0, sshRes.stderr);
  const sshOut = JSON.parse(sshRes.stdout);
  assert.equal(sshOut.sent, false);
  assert.equal(sshOut.supported, false);
});

test('cv-apply notify rejects flags, positional args, invalid stdin, and oversized stdin, while --help prints usage', (t) => {
  const dir = makeTempDir(t);

  const help = runCli(dir, ['notify', '--help'], '');
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('notify'));

  for (const [args, input] of [
    [['notify', '--title', 'hi'], JSON.stringify({ message: 'Waiting' })],
    [['notify', '--unknown'], JSON.stringify({ message: 'Waiting' })],
    [['notify', 'extra'], JSON.stringify({ message: 'Waiting' })],
    [['notify'], '{bad-json'],
    [['notify'], JSON.stringify({ message: '' })],
    [['notify'], JSON.stringify({ message: 'a'.repeat(MAX_NOTIFY_STDIN_BYTES + 100) })],
  ]) {
    const res = runCli(dir, args, input, { CV_APPLY_NOTIFIER: join(dir, 'nope') });
    assert.equal(res.status, 2, `args=${JSON.stringify(args)} status=${res.status} stderr=${res.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 3. Scheduled guard tests for `notify`
// ---------------------------------------------------------------------------

test('schedule-guard allows notify with quoted heredoc in scheduled mode and refuses check mode, flags, extra args, or missing heredoc', () => {
  const scriptPath = '/opt/cv-apply/scripts/cv-apply.mjs';
  const nodePath = '/usr/local/bin/node';
  const paths = { scriptPath, nodePath };
  const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

  const valid = `node "${scriptPath}" notify <<'JSON'\n{"message":"2 items wait"}\nJSON\n`;
  assert.equal(decideToolUse(bash(valid), paths).decision, 'allow');
  assert.equal(decideToolUse(bash(valid), paths, { check: true }).decision, 'deny');

  for (const bad of [
    `node "${scriptPath}" notify`,
    `node "${scriptPath}" notify extra <<'JSON'\n{"message":"2 items wait"}\nJSON\n`,
    `node "${scriptPath}" notify --title hi <<'JSON'\n{"message":"2 items wait"}\nJSON\n`,
  ]) {
    assert.equal(decideToolUse(bash(bad), paths).decision, 'deny', bad);
  }
});

// ---------------------------------------------------------------------------
// 4. ITviec wait-notification hook tests
// ---------------------------------------------------------------------------

function makeItviecHookFixture(t) {
  const dir = makeTempDir(t, 'cv-apply-itviec-notify-');
  const home = join(dir, 'home');
  initHome(home);
  const now = '2026-06-15T10:00:00.000Z';
  const pdfBytes = Buffer.from('%PDF-1.4\n% test\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
  const srcPdf = join(dir, 'source.pdf');
  writeFileSync(srcPdf, pdfBytes);

  const account = {
    account: { email: 'candidate@example.com' },
    cvs: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Backend CV', updated_at: now }],
  };

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend Engineer',
      description: 'Senior NodeJS backend services.',
      cvId: account.cvs[0].id,
      cvTitle: account.cvs[0].title,
      tags: ['node.js', 'postgresql', 'backend'],
      yearsOfExperience: 6,
      search: { keywords: ['Node.js Backend'], locations: ['Ho Chi Minh City'], workTypes: ['hybrid'], postedWithin: 'week', locationMode: 'all' },
    }, now);
    useOwnPdf(home, doc, 'backend', srcPdf);
  });

  updateDocument(home, 'config', (doc) => {
    setApplicant(doc, {
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'candidate@example.com',
      phone: '+84 900000001',
      location: 'Ho Chi Minh City',
      currentCompany: 'Previous Co',
      links: [],
      cvId: account.cvs[0].id,
    }, { confirmed: true, now });
    setDailyCap(doc, 4, true, now);
    enableSource(doc, 'itviec', now);
    doc.sources.itviec.applyRiskAcceptedAt = now;
  });

  bindApplicationsAccount(home, account, { now });

  const jobUrl = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234';
  const applyUrl = `${jobUrl}/job_applications/new`;
  const actionUrl = `${jobUrl}/job_applications`;
  const { job } = addManualJob(home, {
    url: jobUrl,
    title: 'Senior NodeJS Engineer',
    company: 'Acme Tech',
    location: 'Ho Chi Minh City',
    workType: 'hybrid',
    description: 'Build Node.js backend services with PostgreSQL.',
  }, { now });

  updateDocument(home, 'jobs', (jobsDoc) => {
    const profilesDoc = readDocument(home, 'profiles');
    const liveJob = jobsDoc.jobs[job.id];
    liveJob.cvDecision = buildCvDecisionRecord(home, profilesDoc, liveJob, {}, now);
  });
  selectJobs(home, [job.id], 'backend', { now });

  const cwd = join(dir, 'cwd');
  const stateDir = join(dir, 'state');
  mkdirSync(cwd, { mode: 0o700, recursive: true });
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const lock = acquireApplyLock(home, job.id, now, { runId: 'itviec-notify-test' });
  const cfg = readDocument(home, 'config');
  const pdfName = employerFileName(cfg.applicant);
  const staged = stageItviecPdf(cwd, pdfName, pdfBytes);

  const policyPath = join(stateDir, 'policy.json');
  const stateFile = join(stateDir, 'apply-state.json');
  const policy = {
    home,
    cwd: realpathSync.native(cwd),
    stateDir: realpathSync.native(stateDir),
    runId: lock.runId,
    lockId: lock.lockId,
    jobId: job.id,
    jobTitle: job.title,
    company: job.company,
    routeId: job.id,
    sourceId: job.sourceId,
    canonicalUrl: jobUrl,
    accountEmail: 'candidate@example.com',
    timeZone: 'Asia/Ho_Chi_Minh',
    parentPid: process.pid,
    expiresAt: '2026-06-15T10:10:00.000Z',
    stagedPdfPath: staged.stagedPdfPath,
    stagedPdfName: staged.stagedPdfName,
    stagedPdfBytes: staged.stagedPdfBytes,
    stagedPdfSha256: staged.stagedPdfSha256,
    fileControlMarker: 'itviec-cv-testmarker',
    stateFile,
    lockDir: join(stateDir, 'hook.lock'),
    settingsPath: join(stateDir, 'settings.json'),
    outcomeFile: join(stateDir, 'outcome.json'),
    supervisorFile: join(stateDir, 'supervisor.json'),
  };
  writePrivateJson(policyPath, policy);
  initializeItviecHookState(policy);

  saveForm(home, job.id, {
    jobId: job.id,
    source: 'itviec',
    formUrl: jobUrl,
    readFrom: applyUrl,
    fetchedAt: now,
    standard: [
      { fieldKey: 'full_name', name: 'full_name', kind: 'text', role: 'name', label: 'Full Name', required: true },
      { fieldKey: 'email', name: 'email', kind: 'text', role: 'email', label: 'Email', required: true },
      { fieldKey: 'phone', name: 'phone', kind: 'text', role: 'phone', label: 'Phone number', required: true },
      { fieldKey: 'cv_file', name: 'cv_file', kind: 'file', role: 'resume', label: 'Upload CV', required: true },
    ],
    fields: [],
    onScreenOnly: [],
  });

  const plan = prepareApply(home, job.id, {
    runId: lock.runId,
    now,
    timeZone: 'Asia/Ho_Chi_Minh',
    itviecContext: createItviecAttendedContext({
      jobId: job.id,
      runId: lock.runId,
      lockId: lock.lockId,
      routeId: job.id,
      sourceId: job.sourceId,
      url: jobUrl,
    }),
  });
  assert.equal(plan.ready, true, JSON.stringify(plan));

  return { dir, home, job, policy, policyPath, stateFile, staged, pdfName, pdfBytes, applyUrl, actionUrl, now, planSha256: plan.planSha256 };
}

function envelopeResponse(payload, tabId = 42) {
  return [
    { type: 'text', text: JSON.stringify({ cvApplyResult: 1, count: 1, length: JSON.stringify(payload).length, parts: [JSON.stringify(payload)] }) },
    { type: 'text', text: `\n\nTab Context:\n- Executed on tabId: ${tabId}` },
  ];
}

test('runItviecApplyHook notifies on CV upload approval, first human-check wait only, and review_ready without affecting send or throwing', (t) => {
  const ctx = makeItviecHookFixture(t);
  const notifications = [];
  const callHook = (phase, payload, notifyFn = (p) => notifications.push(p)) => runItviecApplyHook({
    phase,
    stdinText: JSON.stringify(payload),
    env: { CV_APPLY_ITVIEC_APPLY_POLICY: ctx.policyPath },
    nowMs: () => Date.parse(ctx.now) + 1000,
    notify: notifyFn,
  });

  // 1. PreToolUse file_upload -> notifies and returns ask even when notify throws
  writePrivateJson(ctx.stateFile, {
    ...JSON.parse(readFileSync(ctx.stateFile, 'utf8')),
    phase: 'filled',
    tabId: 42,
    planSha256: ctx.planSha256,
    applyFormUrl: ctx.applyUrl,
    verifiedFileInputRef: 'ref_cv_1',
    inspectSnapshot: {
      formAction: ctx.actionUrl,
      formMethod: 'post',
      controls: [
        { key: 'full_name', name: 'full_name', type: 'text', label: 'Full Name', required: true },
        { key: 'email', name: 'email', type: 'email', label: 'Email', required: true },
        { key: 'phone', name: 'phone', type: 'tel', label: 'Phone number', required: true },
        { key: 'cv_file', name: 'cv_file', type: 'file', label: 'Upload CV', required: true },
      ],
    },
  });

  const throwThenRecord = (p) => {
    notifications.push(p);
    throw new Error('notify boom');
  };
  const uploadDecision = callHook('pre', {
    session_id: 's1',
    tool_use_id: 'tu-up',
    tool_name: 'mcp__claude-in-chrome__file_upload',
    tool_input: {
      origin: 'https://itviec.com',
      tabId: 42,
      ref: 'ref_cv_1',
      paths: [ctx.staged.stagedPdfPath],
    },
  }, throwThenRecord);
  assert.equal(uploadDecision.hookSpecificOutput.permissionDecision, 'ask', JSON.stringify(uploadDecision));
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0], {
    title: 'cv-apply',
    message: 'Allow CV upload in Chrome',
    company: 'Acme Tech',
    jobTitle: 'Senior NodeJS Engineer',
  });

  // 2. PostToolUse human-check wait: attempts === 1 notifies once, attempts === 2 stays silent
  const curAfterUpload = JSON.parse(readFileSync(ctx.stateFile, 'utf8'));
  writePrivateJson(ctx.stateFile, {
    ...curAfterUpload,
    phase: 'uploaded',
    uploadAttempted: true,
    inFlight: { tool: 'mcp__claude-in-chrome__javascript_tool', toolUseId: 'tu-v1', marker: ITVIEC_APPLY_MARKERS.VERIFY_FORM },
  });
  const checkPayload = {
    session_id: 's1',
    tool_use_id: 'tu-v1',
    tool_name: 'mcp__claude-in-chrome__javascript_tool',
    tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM },
    tool_response: envelopeResponse({ wall: 'check', wallSign: '#challenge-form', wallVisible: true, url: ctx.applyUrl }),
  };
  callHook('post', checkPayload);
  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications[1], {
    title: 'cv-apply',
    message: 'Human check waiting in Chrome',
    company: 'Acme Tech',
    jobTitle: 'Senior NodeJS Engineer',
  });

  const curAfterCheck1 = JSON.parse(readFileSync(ctx.stateFile, 'utf8'));
  writePrivateJson(ctx.stateFile, {
    ...curAfterCheck1,
    inFlight: { tool: 'mcp__claude-in-chrome__javascript_tool', toolUseId: 'tu-v2', marker: ITVIEC_APPLY_MARKERS.VERIFY_FORM },
  });
  callHook('post', { ...checkPayload, tool_use_id: 'tu-v2' });
  assert.equal(notifications.length, 2);

  // 3. PostToolUse review_ready -> notifies once; UserPromptSubmit ('send') does not notify
  const curBeforeVerify = JSON.parse(readFileSync(ctx.stateFile, 'utf8'));
  writePrivateJson(ctx.stateFile, {
    ...curBeforeVerify,
    checkWait: null,
    inFlight: { tool: 'mcp__claude-in-chrome__javascript_tool', toolUseId: 'tu-v3', marker: ITVIEC_APPLY_MARKERS.VERIFY_FORM },
  });
  const verifiedPayload = {
    ok: true,
    url: ctx.applyUrl,
    action: ctx.actionUrl,
    method: 'post',
    target: '',
    form: { found: true, action: ctx.actionUrl, method: 'post', target: '' },
    submitButtons: [{ text: 'Send my CV', disabled: false, formAction: '', formTarget: '', formMethod: '' }],
    formCount: 1,
    submitButtonCount: 1,
    submitFormAction: '',
    title: 'Apply - Senior NodeJS Engineer',
    headings: ['Senior NodeJS Engineer'],
    alerts: [],
    confirmationText: '',
    controls: [
      { tag: 'input', key: 'full_name', name: 'full_name', id: 'full_name', type: 'text', label: 'Full Name', required: true, visible: true, value: 'Jane Doe' },
      { tag: 'input', key: 'email', name: 'email', id: 'email', type: 'email', label: 'Email', required: true, visible: true, value: 'candidate@example.com' },
      { tag: 'input', key: 'phone', name: 'phone', id: 'phone', type: 'tel', label: 'Phone number', required: true, visible: true, value: '+84 900000001' },
      {
        tag: 'input',
        key: 'cv_file',
        name: 'cv_file',
        id: 'cv_file',
        type: 'file',
        label: 'Upload CV',
        required: true,
        visible: true,
        value: ctx.pdfName,
        files: [ctx.pdfName],
        fileSizes: [ctx.pdfBytes.length],
      },
    ],
  };
  const verifyRes = callHook('post', {
    session_id: 's1',
    tool_use_id: 'tu-v3',
    tool_name: 'mcp__claude-in-chrome__javascript_tool',
    tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM },
    tool_response: envelopeResponse(verifiedPayload),
  });
  assert.ok(verifyRes.systemMessage?.includes('Senior NodeJS Engineer'), JSON.stringify(verifyRes));
  assert.equal(notifications.length, 3);
  assert.deepEqual(notifications[2], {
    title: 'cv-apply',
    message: 'Review ready — type send to submit',
    company: 'Acme Tech',
    jobTitle: 'Senior NodeJS Engineer',
  });

  // UserPromptSubmit 'send' works as before and never emits a notification
  const promptRes = callHook('prompt', { session_id: 's1', prompt: 'send' });
  assert.deepEqual(promptRes, {});
  assert.equal(notifications.length, 3);

  // 4. Default notify omitted runs cleanly with zero notifications
  writePrivateJson(ctx.stateFile, {
    ...JSON.parse(readFileSync(ctx.stateFile, 'utf8')),
    phase: 'filled',
    uploadAttempted: false,
    inFlight: null,
  });
  const silentRes = runItviecApplyHook({
    phase: 'pre',
    stdinText: JSON.stringify({
      session_id: 's1',
      tool_use_id: 'tu-up-2',
      tool_name: 'mcp__claude-in-chrome__file_upload',
      tool_input: {
        origin: 'https://itviec.com',
        tabId: 42,
        ref: 'ref_cv_1',
        paths: [ctx.staged.stagedPdfPath],
      },
    }),
    env: { CV_APPLY_ITVIEC_APPLY_POLICY: ctx.policyPath },
    nowMs: () => Date.parse(ctx.now) + 2000,
  });
  assert.equal(silentRes.hookSpecificOutput.permissionDecision, 'ask');
});

// ---------------------------------------------------------------------------
// 5. Skill & reference text rule tests
// ---------------------------------------------------------------------------

test('SKILL.md defines ## Asking the user and notify CLI, and references point to it without contradictions', () => {
  const skillMd = readFileSync(join(rootDir, 'SKILL.md'), 'utf8');

  assert.ok(skillMd.includes('## Asking the user'));
  assert.ok(skillMd.includes('AskUserQuestion'));
  assert.ok(skillMd.includes('request_user_input'));
  assert.ok(skillMd.includes('default_mode_request_user_input = true'));
  assert.ok(skillMd.includes('codex exec'));
  assert.match(skillMd, /numbered/i);
  assert.match(skillMd, /four/i);
  assert.ok(skillMd.includes('"Not now"'));
  assert.match(skillMd, /unanswered, dismissed, or closed dialog is never a yes/i);
  assert.match(skillMd, /full notice AND include the notice's substance in the dialog/i);
  assert.match(skillMd, /Never preselect or recommend the "yes" choice on a consent/i);
  assert.match(skillMd, /Never recommend an answer about the user's own facts/i);
  assert.ok(skillMd.includes('<cv-apply> notify'));
  assert.match(skillMd, /no personal data, no answers, no email address, no secrets/i);
  assert.match(skillMd, /Never open a question dialog when running with nobody watching/i);
  assert.match(skillMd, /at most one.*notify/i);
  assert.match(skillMd, /dialog choice \*\*never\*\* counts as `send`/i);
  assert.ok(skillMd.includes('| `notify` |'));

  const refs = [
    'references/setup.md',
    'references/applying.md',
    'references/applications.md',
    'references/cv-variants.md',
    'references/discovery.md',
    'references/autopilot.md',
  ];
  for (const rel of refs) {
    const content = readFileSync(join(rootDir, rel), 'utf8');
    assert.ok(content.includes('"Asking the user" in SKILL.md'), `${rel} must point to "Asking the user" in SKILL.md`);
    assert.equal(/ask one thing at a time/i.test(content), false, `${rel} still asks one thing at a time`);
    assert.equal(/keep one question per turn/i.test(content), false, `${rel} still keeps one question per turn`);
    assert.equal(/ask them one at a time/i.test(content), false, `${rel} still asks them one at a time`);
  }

  const autopilotMd = readFileSync(join(rootDir, 'references/autopilot.md'), 'utf8');
  assert.equal(/recommended for full autonomy/i.test(autopilotMd), false);
  assert.equal(/recommend 2\b/i.test(autopilotMd), false);
  assert.match(autopilotMd, /without opening a question dialog/i);
  assert.match(autopilotMd, /at most one `<cv-apply> notify`/i);
});
