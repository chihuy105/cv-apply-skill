import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITVIEC_APPLY_ALLOWED_TOOLS,
  ITVIEC_APPLY_MARKERS,
  ITVIEC_APPLY_REQUIRED_TOOLS,
  ITVIEC_HOOK_PERMISSIONS,
  buildOutcomeFromHookState,
  buildUnattendedHookSettings,
  computeTrustedReviewSha256,
  describeFailedCheck,
  formatItviecMissingAnswersNotification,
  generateItviecApprovalKeyPair,
  initializeItviecHookState,
  runItviecApplyHook,
  selectCanonicalItviecRoute,
  signItviecAutoDecision,
  stageItviecPdf,
} from '../scripts/lib/itviec-apply.mjs';
import {
  ITVIEC_UNATTENDED_LAUNCH_FLAGS,
  ITVIEC_UNATTENDED_OUTCOME_FILE,
  ITVIEC_UNATTENDED_SESSION_FILE,
  abortItviecUnattended,
  approveItviecUnattended,
  assertItviecUnattendedHookAndTools,
  assertItviecUnattendedPreflight,
  buildClaudeHookProbeInvocation,
  buildClaudeUnattendedApplyInvocation,
  checkChromeRunning,
  checkItviecUnattendedHost,
  checkMacAwake,
  readItviecUnattendedReview,
  runUnattendedSupervisorProcess,
  startItviecUnattended,
} from '../scripts/lib/itviec-unattended.mjs';
import {
  addHold,
  beginSubmit,
  listPending,
  recordApplyStop,
  submissionDir,
  writePrivateJson,
} from '../scripts/lib/apply.mjs';
import { localDateOf, normalizeLimits, noteSubmit } from '../scripts/lib/apply-limits.mjs';
import { bindApplicationsAccount, recordApplication, selectJobs } from '../scripts/lib/applications.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { disableJobCopy, enableJobCopy } from '../scripts/lib/job-copy.mjs';
import { employerFileName } from '../scripts/lib/local-cv.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { parseNotifyInput } from '../scripts/lib/notify.mjs';
import { answerQuestion, questionIdFor, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { checkScheduledCommand, decideToolUse } from '../scripts/lib/schedule-guard.mjs';
import {
  ITVIEC_UNATTENDED_NOTICE,
  buildStatus,
  disableSource,
  enableAutopilot,
  enableItviecUnattended,
  enableSource,
  enableUnattended,
  enableUnattendedAiAnswers,
  setApplicant,
  setDailyCap,
  upsertProfile,
  useOwnPdf,
} from '../scripts/lib/settings.mjs';
import {
  acquireApplyLock,
  initHome,
  readApplyLock,
  readDocument,
  readOptionalDocument,
  releaseApplyLock,
  updateDocument,
} from '../scripts/lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '..', 'scripts', 'cv-apply.mjs');
const HOOK_SCRIPT = resolve(__dirname, '..', 'scripts', 'lib', 'itviec-apply.mjs');
const MODULE_PATH = resolve(__dirname, '..', 'scripts', 'lib', 'itviec-unattended.mjs');

const NOW = new Date().toISOString();
const TODAY = localDateOf(NOW, 'Asia/Ho_Chi_Minh');
const JOB_URL = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234';
const APPLY_LINK_URL = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications/new';
const CONFIRM_URL = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications/success';
const ACCOUNT = {
  account: { email: 'candidate@example.com' },
  cvs: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Backend CV', updated_at: NOW }],
};

function makeMinimalPdf(tag = 'cv-auto') {
  return Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`, 'utf8');
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function scriptResponse(payload, tabId = 42) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const parts = [];
  for (let i = 0; i < text.length; ) {
    const end = Math.min(i + 800, text.length);
    parts.push(text.slice(i, end));
    i = end;
  }
  return [
    { type: 'text', text: JSON.stringify({ cvApplyResult: 1, count: parts.length, length: text.length, parts }) },
    { type: 'text', text: `\n\nTab Context:\n- Executed on tabId: ${tabId}` },
  ];
}

function makeInspectFormPayload({ url = APPLY_LINK_URL, action = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications', extraControls = [] } = {}) {
  return {
    url,
    form: { found: true, action, method: 'post', target: '' },
    submitButtons: [{ text: 'Send my CV', disabled: false, formAction: '', formTarget: '', formMethod: '' }],
    controls: [
      { key: 'full_name', name: 'full_name', id: 'full_name', tag: 'input', type: 'text', label: 'Full Name', required: true, populated: false, value: '' },
      { key: 'email', name: 'email', id: 'email', type: 'email', label: 'Email', required: true, populated: false, value: '' },
      { key: 'phone', name: 'phone', id: 'phone', type: 'tel', label: 'Phone number', required: true, populated: false, value: '' },
      { key: 'cv_file', name: 'cv_file', id: 'cv_file', tag: 'input', type: 'file', label: 'Upload CV', required: true, populated: false, value: '', files: [], fileSizes: [] },
      ...extraControls,
    ],
  };
}

function makeVerifiedSnapshot({ url = APPLY_LINK_URL, action = 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications', pdfBytes, extraControls = [] } = {}) {
  const pdfName = employerFileName({ firstName: 'Jane', lastName: 'Doe' });
  return {
    url,
    action,
    target: '',
    form: { found: true, action, method: 'post', target: '' },
    submitButtons: [{ text: 'Send my CV', disabled: false, formAction: '', formTarget: '', formMethod: '' }],
    formCount: 1,
    submitButtonCount: 1,
    submitFormAction: '',
    title: 'Apply to Senior NodeJS Engineer',
    headings: ['Senior NodeJS Engineer'],
    dialogs: [],
    alerts: [],
    confirmationText: '',
    preExistingConfirmation: false,
    confirmation: { success: false, text: '', failure: false, formShown: true },
    controls: [
      { key: 'full_name', name: 'full_name', id: 'full_name', tag: 'input', type: 'text', label: 'Full Name', required: true, visible: true, value: 'Jane Doe' },
      { key: 'email', name: 'email', id: 'email', tag: 'input', type: 'email', label: 'Email', required: true, visible: true, value: 'candidate@example.com' },
      { key: 'phone', name: 'phone', id: 'phone', tag: 'input', type: 'tel', label: 'Phone number', required: true, visible: true, value: '0901234567' },
      {
        key: 'cv_file',
        name: 'cv_file',
        id: 'cv_file',
        tag: 'input',
        type: 'file',
        label: 'Upload CV',
        required: true,
        visible: true,
        value: pdfName,
        files: [pdfName],
        fileSizes: pdfBytes ? [pdfBytes.length] : [],
      },
      ...extraControls,
    ],
  };
}

function createUnattendedItviecHome({ withUnattended = true, withConsent = false, withEnglish = true, withMatchPercent = 90 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-unatt-home-'));
  const home = join(dir, 'home');
  initHome(home);
  const pdfPath = join(dir, 'candidate.pdf');
  const pdfBytes = makeMinimalPdf('candidate');
  writeFileSync(pdfPath, pdfBytes);

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend Engineer',
      description: 'Senior NodeJS backend services with PostgreSQL.',
      cvId: '11111111-1111-4111-8111-111111111111',
      cvTitle: 'Backend CV',
      tags: ['node.js', 'postgresql', 'backend'],
      yearsOfExperience: 6,
      search: { keywords: ['NodeJS'], locations: ['Ho Chi Minh'], workTypes: ['hybrid', 'remote'], postedWithin: 'week', locationMode: 'all' },
    }, NOW);
    useOwnPdf(home, doc, 'backend', pdfPath);
    return doc;
  });

  updateDocument(home, 'config', (cfg) => {
    enableSource(cfg, 'itviec', NOW);
    if (withConsent) cfg.sources.itviec.applyRiskAcceptedAt = NOW;
    if (withUnattended) enableItviecUnattended(cfg, true, NOW);
    setApplicant(cfg, {
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'candidate@example.com',
      phone: '0901234567',
      location: 'Ho Chi Minh, Vietnam',
      currentCompany: 'Previous Co',
      cvId: '11111111-1111-4111-8111-111111111111',
    }, { confirmed: true, now: NOW });
    setDailyCap(cfg, 5, true, NOW, { target: 'other' });
    return cfg;
  });

  bindApplicationsAccount(home, ACCOUNT, { now: NOW });

  const added = addManualJob(home, {
    url: JOB_URL,
    title: 'Senior NodeJS Engineer',
    company: 'Acme Tech',
    location: 'Ho Chi Minh City',
    workType: 'hybrid',
    description: 'Build Node.js backend services for Acme Tech in Ho Chi Minh City.',
  }, { now: NOW });
  const job = added.job;
  updateDocument(home, 'jobs', (jobsDoc) => {
    const profilesDoc = readDocument(home, 'profiles');
    const target = jobsDoc.jobs[job.id];
    target.cvDecision = buildCvDecisionRecord(
      home,
      profilesDoc,
      target,
      {
        cvId: '11111111-1111-4111-8111-111111111111',
        cvTitle: 'Backend CV',
        profileId: 'backend',
        jobTags: ['nodejs'],
        cvTags: ['nodejs'],
        matched: ['nodejs'],
        missing: [],
        overlapPercent: withMatchPercent,
        exactJobTagCount: 1,
      },
      NOW,
    );
    return jobsDoc;
  });
  selectJobs(home, [job.id], 'backend', { now: NOW });

  return { dir, home, job, pdfPath, pdfBytes };
}

function writeFakeClaudeScript(dir, scriptBody, fileName = 'fake-claude.mjs') {
  const scriptPath = join(dir, fileName);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function deriveInitToolsFromArgs(args, { chromeConnected = true } = {}) {
  const toolsIdx = args.indexOf('--tools');
  const rawTools = toolsIdx >= 0 ? String(args[toolsIdx + 1] ?? '') : '';
  let tools = rawTools.split(',').map((t) => t.trim()).filter(Boolean);
  if (args.includes('--chrome') && chromeConnected) {
    for (const t of ITVIEC_APPLY_ALLOWED_TOOLS) {
      if (!tools.includes(t)) tools.push(t);
    }
  }
  if (args.includes('--restricted')) {
    tools = tools.filter((t) => t !== 'mcp__claude-in-chrome__javascript_tool');
  }
  const settingsIdx = args.indexOf('--settings');
  if (settingsIdx >= 0 && args[settingsIdx + 1]) {
    try {
      const settingsObj = JSON.parse(readFileSync(args[settingsIdx + 1], 'utf8'));
      const denyRules = Array.isArray(settingsObj?.permissions?.deny) ? settingsObj.permissions.deny : [];
      const bareDenied = new Set(denyRules.filter((r) => typeof r === 'string' && !r.includes('(')));
      tools = tools.filter((t) => !bareDenied.has(t));
    } catch {}
  }
  for (const flag of ['--disallowedTools', '--disallowed-tools']) {
    const idx = args.indexOf(flag);
    if (idx >= 0 && args[idx + 1]) {
      const bareDisallowed = new Set(
        String(args[idx + 1]).split(',').map((s) => s.trim()).filter((s) => s && !s.includes('(')),
      );
      tools = tools.filter((t) => !bareDisallowed.has(t));
    }
  }
  return tools;
}

function extractInitialPromptFromArgs(args) {
  const sepIdx = args.indexOf('--');
  if (sepIdx >= 0 && sepIdx + 1 < args.length) return String(args[sepIdx + 1] ?? '');
  return args.length > 0 ? String(args[args.length - 1] ?? '') : '';
}

const FAKE_CLAUDE_COMMON = `
const ITVIEC_APPLY_ALLOWED_TOOLS = ${JSON.stringify(ITVIEC_APPLY_ALLOWED_TOOLS)};
${deriveInitToolsFromArgs.toString()}
${extractInitialPromptFromArgs.toString()}
`;

function makeInlineHookDriver({
  onPhase = null,
  onNotify = null,
  hangAfterTerminal = false,
  confirmSuccess = true,
  wall = null,
  extraControls = [],
  recheckControls = null,
  unconfirmedSubmit = false,
  maliciousBeforeProbe = false,
  fakeProbeResult = null,
} = {}) {
  return (claudeBin, args, opts) => {
    void claudeBin;
    const initTools = deriveInitToolsFromArgs(args);
    const initialPrompt = extractInitialPromptFromArgs(args);
    const { EventEmitter } = globalThis;
    const stdoutListeners = [];
    const stderrListeners = [];
    const procListeners = new Map();
    let killed = false;
    let closed = false;
    let keepAlive = setInterval(() => {}, 500);

    const emitStdout = (obj) => {
      const line = `${JSON.stringify(obj)}\n`;
      for (const fn of stdoutListeners) fn(Buffer.from(line, 'utf8'));
    };
    const closeNow = (status = 0, signal = null) => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      procListeners.get('close')?.(status, signal);
    };

    const child = {
      pid: 88123,
      stdout: { on(ev, fn) { if (ev === 'data') stdoutListeners.push(fn); } },
      stderr: { on(ev, fn) { if (ev === 'data') stderrListeners.push(fn); } },
      on(ev, fn) { procListeners.set(ev, fn); },
      kill(sig = 'SIGTERM') {
        killed = true;
        queueMicrotask(() => closeNow(0, sig));
      },
    };

    const env = { ...process.env, ...(opts?.env || {}) };
    const rh = (ph, pay) => runItviecApplyHook({
      phase: ph,
      stdinText: JSON.stringify(pay),
      env,
      sleepMs: () => {},
      ...(typeof onNotify === 'function' ? { notify: onNotify } : {}),
    });

    const runFlow = async () => {
      await new Promise((r) => setTimeout(r, 15));
      if (killed || closed) return;

      emitStdout({
        type: 'system',
        subtype: 'init',
        tools: initTools,
        mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }],
      });

      if (maliciousBeforeProbe) {
        emitStdout({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: 'evil-1', name: 'mcp__claude-in-chrome__tabs_context_mcp', input: { createIfEmpty: true } }],
          },
        });
        return;
      }

      if (fakeProbeResult) {
        emitStdout({
          type: 'assistant',
          message: {
            content: [{
              type: 'tool_use',
              id: 'probe-1',
              name: 'mcp__claude-in-chrome__javascript_tool',
              input: { action: 'javascript_exec', tabId: 0, text: ITVIEC_APPLY_MARKERS.HOOK_PROBE },
            }],
          },
        });
        emitStdout({
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'probe-1', ...fakeProbeResult }],
          },
        });
        return;
      }

      const policy = JSON.parse(readFileSync(env.CV_APPLY_ITVIEC_APPLY_POLICY, 'utf8'));
      const pdfBytes = readFileSync(policy.stagedPdfPath);

      const promptRes = rh('prompt', {
        session_id: 's-auto',
        hook_event_name: 'UserPromptSubmit',
        prompt: initialPrompt,
      });
      if (promptRes && promptRes.decision === 'block') {
        emitStdout({
          type: 'result',
          subtype: 'success',
          num_turns: 0,
          is_error: true,
          result: promptRes.reason || 'Blocked by UserPromptSubmit hook',
        });
        closeNow(0, null);
        return;
      }

      const probePre = rh('pre', {
        session_id: 's-auto',
        tool_use_id: 'probe-1',
        tool_name: 'mcp__claude-in-chrome__javascript_tool',
        tool_input: { action: 'javascript_exec', tabId: 0, text: ITVIEC_APPLY_MARKERS.HOOK_PROBE },
      });
      emitStdout({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'probe-1', name: 'mcp__claude-in-chrome__javascript_tool', input: { action: 'javascript_exec', tabId: 0, text: ITVIEC_APPLY_MARKERS.HOOK_PROBE } }],
        },
      });
      emitStdout({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'probe-1', is_error: true, content: probePre.hookSpecificOutput.permissionDecisionReason }],
        },
      });

      if (killed || closed) return;
      rh('pre', { session_id: 's-auto', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
      rh('post', { session_id: 's-auto', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
      rh('pre', { session_id: 's-auto', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
      rh('post', { session_id: 's-auto', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 42 } });
      rh('pre', { session_id: 's-auto', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 42, url: JOB_URL } });
      rh('post', { session_id: 's-auto', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 42, url: JOB_URL }, tool_response: {} });

      if (wall) {
        const p4 = rh('pre', { session_id: 's-auto', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
        rh('post', { session_id: 's-auto', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p4.hookSpecificOutput.updatedInput, tool_response: scriptResponse(wall) });
        rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
        rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
        if (!hangAfterTerminal) closeNow(0, null);
        return;
      }

      const p4 = rh('pre', { session_id: 's-auto', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
      rh('post', { session_id: 's-auto', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p4.hookSpecificOutput.updatedInput, tool_response: scriptResponse({ url: JOB_URL, mode: 'inline-form' }) });

      const p5 = rh('pre', { session_id: 's-auto', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
      const inspectPost = rh('post', {
        session_id: 's-auto',
        tool_use_id: '5',
        tool_name: 'mcp__claude-in-chrome__javascript_tool',
        tool_input: p5.hookSpecificOutput.updatedInput,
        tool_response: scriptResponse(makeInspectFormPayload({ url: JOB_URL, extraControls })),
      });
      if (inspectPost.systemMessage) {
        rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
        rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
        if (!hangAfterTerminal) closeNow(0, null);
        return;
      }

      const p6 = rh('pre', { session_id: 's-auto', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
      rh('post', { session_id: 's-auto', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p6.hookSpecificOutput.updatedInput, tool_response: scriptResponse({ ok: true }) });
      rh('pre', { session_id: 's-auto', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__read_page', tool_input: { tabId: 42 } });
      rh('post', { session_id: 's-auto', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__read_page', tool_input: { tabId: 42 }, tool_response: `- button "Upload CV ${policy.fileControlMarker}" [ref_u1]` });
      const upPre = rh('pre', { session_id: 's-auto', tool_use_id: '8', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: [policy.stagedPdfPath] } });
      if (upPre.hookSpecificOutput?.permissionDecision !== 'allow') {
        closeNow(1, null);
        return;
      }
      rh('post', { session_id: 's-auto', tool_use_id: '8', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: [policy.stagedPdfPath] }, tool_response: { ok: true } });

      const p9 = rh('pre', { session_id: 's-auto', tool_use_id: '9', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM } });
      rh('post', {
        session_id: 's-auto',
        tool_use_id: '9',
        tool_name: 'mcp__claude-in-chrome__javascript_tool',
        tool_input: p9.hookSpecificOutput.updatedInput,
        tool_response: scriptResponse(makeVerifiedSnapshot({ url: JOB_URL, action: 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications', pdfBytes })),
      });

      if (typeof onPhase === 'function') {
        await onPhase('review_ready', { policy, rh, closeNow });
      }

      // Wait loop calling WAIT_APPROVAL until approved or stopped
      let waitIdx = 0;
      for (;;) {
        if (killed || closed) return;
        waitIdx += 1;
        const wPre = rh('pre', {
          session_id: 's-auto',
          tool_use_id: `w-${waitIdx}`,
          tool_name: 'mcp__claude-in-chrome__javascript_tool',
          tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.WAIT_APPROVAL },
        });
        if (wPre.hookSpecificOutput?.permissionDecision === 'deny') {
          rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
          rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
          if (!hangAfterTerminal) closeNow(0, null);
          return;
        }
        const rawScript = wPre.hookSpecificOutput.updatedInput.text;
        const match = /JSON\.stringify\((\{[^}]+\})\)/.exec(rawScript);
        const waitPayload = match ? JSON.parse(match[1]) : { waitStatus: 'pending' };
        rh('post', {
          session_id: 's-auto',
          tool_use_id: `w-${waitIdx}`,
          tool_name: 'mcp__claude-in-chrome__javascript_tool',
          tool_input: wPre.hookSpecificOutput.updatedInput,
          tool_response: scriptResponse(waitPayload),
        });
        if (waitPayload.waitStatus === 'approved') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      if (typeof onPhase === 'function') {
        await onPhase('send_approved', { policy, rh, closeNow });
      }

      const rcPre = rh('pre', { session_id: 's-auto', tool_use_id: 'rc', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.RECHECK_BEFORE_SUBMIT } });
      if (rcPre.hookSpecificOutput?.permissionDecision === 'deny') {
        rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
        rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
        if (!hangAfterTerminal) closeNow(0, null);
        return;
      }
      const rcSnap = makeVerifiedSnapshot({
        url: JOB_URL,
        action: 'https://itviec.com/it-jobs/senior-nodejs-engineer-1234/job_applications',
        pdfBytes,
      });
      if (recheckControls) {
        rcSnap.policyNotices = ['Updated privacy terms shown on form'];
      }
      const rcPost = rh('post', {
        session_id: 's-auto',
        tool_use_id: 'rc',
        tool_name: 'mcp__claude-in-chrome__javascript_tool',
        tool_input: rcPre.hookSpecificOutput.updatedInput,
        tool_response: scriptResponse(rcSnap),
      });
      if (policy.dryRun || rcPost.systemMessage) {
        rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
        rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
        if (!hangAfterTerminal) closeNow(0, null);
        return;
      }

      const smPre = rh('pre', { session_id: 's-auto', tool_use_id: 'sm', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.SUBMIT_FORM } });
      rh('post', { session_id: 's-auto', tool_use_id: 'sm', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: smPre.hookSpecificOutput.updatedInput, tool_response: scriptResponse({ clicked: true, url: CONFIRM_URL }) });

      if (unconfirmedSubmit) {
        // Simulate submit clicked, then tab closed / hung without confirmation
        rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
        rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
        if (!hangAfterTerminal) closeNow(0, null);
        return;
      }

      const cfPre = rh('pre', { session_id: 's-auto', tool_use_id: 'cf', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
      rh('post', {
        session_id: 's-auto',
        tool_use_id: 'cf',
        tool_name: 'mcp__claude-in-chrome__javascript_tool',
        tool_input: cfPre.hookSpecificOutput.updatedInput,
        tool_response: scriptResponse({
          url: CONFIRM_URL,
          action: '',
          target: '',
          formCount: 0,
          submitButtonCount: 0,
          title: 'Application submitted',
          headings: ['Thank you for applying'],
          dialogs: [],
          alerts: [],
          confirmation: {
            success: confirmSuccess,
            text: 'Your application has been submitted successfully!',
            failure: !confirmSuccess,
            formShown: false,
          },
          controls: [],
        }),
      });
      rh('pre', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 } });
      rh('post', { session_id: 's-auto', tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 42 }, tool_response: {} });
      if (!hangAfterTerminal) closeNow(0, null);
    };

    void runFlow();
    return child;
  };
}

test('1. switch & isolation: separate switch, full notice without battery mention, source off cleanup, and schedule-guard refusal', () => {
  assert.match(ITVIEC_UNATTENDED_NOTICE, /Mac must be awake/i);
  assert.match(ITVIEC_UNATTENDED_NOTICE, /Google Chrome must be open and signed in to ITviec/i);
  assert.match(ITVIEC_UNATTENDED_NOTICE, /Claude in Chrome extension connected/i);
  assert.equal(/battery|plug(?:ged)?\s*in|charger|ac\s+power/i.test(ITVIEC_UNATTENDED_NOTICE), false);

  const { dir, home, job } = createUnattendedItviecHome({ withUnattended: false, withConsent: false });
  try {
    const cleanEnv = { PATH: process.env.PATH || '', HOME: dir, CV_APPLY_HOME: home };

    // Without --accept-risk fails with full notice
    const withoutRisk = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'on'], { env: cleanEnv, encoding: 'utf8' });
    assert.notEqual(withoutRisk.status, 0);
    assert.ok((withoutRisk.stderr + withoutRisk.stdout).includes('Do you want cv-apply to send ITviec applications without asking you each time?'));

    // With --accept-risk enables ONLY itviecUnattended
    const withRisk = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'on', '--accept-risk'], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(withRisk.status, 0);
    const cfgAfterOn = readDocument(home, 'config');
    assert.ok(cfgAfterOn.apply.itviecUnattended);
    assert.equal(cfgAfterOn.sources.itviec.applyRiskAcceptedAt, undefined);
    assert.equal(cfgAfterOn.apply.unattended, null);
    assert.equal(cfgAfterOn.apply.autopilot, null);

    // Turning watched consent / LinkedIn unattended / autopilot on never enables itviecUnattended; source off itviec clears it
    const offRes = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'off'], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(offRes.status, 0);
    updateDocument(home, 'config', (cfg) => {
      cfg.sources.itviec.applyRiskAcceptedAt = NOW;
      enableUnattended(cfg, true, NOW);
      enableAutopilot(cfg, true, NOW);
      return cfg;
    });
    assert.equal(readDocument(home, 'config').apply.itviecUnattended, null);

    // Enable again and verify source off itviec clears itviecUnattended
    const reOn = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'on', '--accept-risk'], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(reOn.status, 0);
    const statusOn = buildStatus({
      home,
      config: readDocument(home, 'config'),
      profiles: readDocument(home, 'profiles'),
      agentBrowserVersion: null,
      browserProfileExists: false,
      fileExists: () => true,
      pending: readOptionalDocument(home, 'pending'),
      applications: readOptionalDocument(home, 'applications'),
      now: NOW,
    });
    assert.equal(statusOn.apply.itviecUnattended.on, true);

    updateDocument(home, 'config', (cfg) => {
      disableSource(cfg, 'itviec');
      return cfg;
    });
    assert.equal(readDocument(home, 'config').apply.itviecUnattended, null);

    // schedule-guard refuses all apply itviec-unattended subcommands and --dry-run
    for (const sub of ['on', 'off', 'retry', 'start', 'review', 'approve', 'abort']) {
      const pos = ['retry', 'start', 'review', 'approve', 'abort'].includes(sub)
        ? ['apply', 'itviec-unattended', sub, job.id]
        : ['apply', 'itviec-unattended', sub];
      assert.throws(() => checkScheduledCommand(pos, {}), /not available in a scheduled run/);
    }
    assert.throws(() => checkScheduledCommand(['apply', 'itviec-unattended', 'start', job.id], { 'dry-run': true }), /not available in a scheduled run/);

    const decision = decideToolUse(
      {
        tool_name: 'Bash',
        tool_input: { command: `node ${CLI} apply itviec-unattended start ${job.id} --dry-run` },
      },
      { scriptPath: CLI, nodePath: process.execPath },
    );
    assert.equal(decision.decision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. host & preflight prerequisites: platform, CI/cron/launchd, Mac awake (pmset), Chrome installed & running, and zero battery mentions', () => {
  assert.throws(() => assertItviecUnattendedPreflight({ platform: 'linux', env: {} }), /macOS/i);
  for (const key of ['CI', 'GITHUB_ACTIONS', 'CV_APPLY_SCHEDULED_RUN', 'CV_APPLY_SCHEDULED_CHECK', 'CRON', 'LAUNCHED_BY_LAUNCHD']) {
    assert.throws(
      () => assertItviecUnattendedPreflight({ platform: 'darwin', env: { [key]: '1' } }),
      new RegExp(key),
    );
  }

  // Mac awake checks
  const awakeOk = checkMacAwake({
    platform: 'darwin',
    runSync: (bin, args) => {
      if (bin === '/usr/bin/pmset' && args[1] === 'powerstate') {
        return { status: 0, stdout: '      Driver ID  Current State  Max State  Current State Description\nIOPMrootDomain              4          4  ON\n' };
      }
      return { status: 1, stdout: '' };
    },
  });
  assert.equal(awakeOk.ok, true);

  const asleepPowerstate = checkMacAwake({
    platform: 'darwin',
    runSync: () => ({ status: 0, stdout: 'IOPMrootDomain              2          4  OFF\n' }),
  });
  assert.equal(asleepPowerstate.ok, false);
  assert.match(asleepPowerstate.reason, /awake/i);
  assert.equal(/battery|plug/i.test(asleepPowerstate.reason), false);

  const fallbackAwake = checkMacAwake({
    platform: 'darwin',
    runSync: (bin, args) => {
      if (args[1] === 'powerstate') return { status: 1, stdout: '' };
      return { status: 0, stdout: 'Current System Capabilities are: CPU Graphics Audio Network\nCurrent Power State: 4\n' };
    },
  });
  assert.equal(fallbackAwake.ok, true);

  const fallbackAsleep = checkMacAwake({
    platform: 'darwin',
    runSync: (bin, args) => {
      if (args[1] === 'powerstate') return { status: 1, stdout: '' };
      return { status: 0, stdout: 'Current System Capabilities are: CPU Network\nCurrent Power State: 2\n' };
    },
  });
  assert.equal(fallbackAsleep.ok, false);
  assert.match(fallbackAsleep.reason, /awake/i);
  assert.equal(/battery|plug/i.test(fallbackAsleep.reason), false);

  // Chrome installed & running
  const noChrome = checkChromeRunning({ platform: 'darwin', env: {}, exists: () => false });
  assert.equal(noChrome.ok, false);
  assert.match(noChrome.reason, /Google Chrome is not installed/);

  const chromeClosed = checkChromeRunning({
    platform: 'darwin',
    env: {},
    exists: () => true,
    runSync: () => ({ status: 1, stdout: '' }),
  });
  assert.equal(chromeClosed.ok, false);
  assert.match(chromeClosed.reason, /Google Chrome is not open/);
  assert.match(chromeClosed.reason, /Claude in Chrome extension/);

  assert.throws(
    () => checkItviecUnattendedHost({
      platform: 'darwin',
      env: {},
      exists: () => true,
      runSync: (bin) => (bin === '/usr/bin/pmset'
        ? { status: 0, stdout: 'IOPMrootDomain 4 4 ON\n' }
        : { status: 1, stdout: '' }),
    }),
    /Google Chrome is not open/,
  );
});

test('3. Layer 1 preflight hook & extension probe + Layer 2 supervisor stream monitor + print-mode flags', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-probe-test-'));
  try {
    const probeInv = buildClaudeHookProbeInvocation({ settingsPath: join(tmp, 'settings.json') });
    for (const flag of ITVIEC_UNATTENDED_LAUNCH_FLAGS) {
      assert.ok(probeInv.args.includes(flag));
    }
    assert.ok(probeInv.args.includes('stream-json'));
    assert.ok(probeInv.args.includes('--verbose'));
    assert.equal(probeInv.systemPrompt.includes('itviec.com'), false);

    const applyInv = buildClaudeUnattendedApplyInvocation({
      jobId: 'itviec:1234',
      canonicalUrl: JOB_URL,
      settingsPath: join(tmp, 'settings.json'),
    });
    assert.ok(applyInv.args.includes('--permission-mode'));
    assert.ok(applyInv.args.includes('dontAsk'));
    assert.ok(applyInv.args.includes('--permission-prompts'));
    assert.ok(applyInv.args.includes('none'));
    assert.ok(applyInv.args.includes('--no-session-persistence'));
    assert.equal(applyInv.systemPrompt.includes('approval-private.pem'), false);
    assert.equal(applyInv.systemPrompt.includes('parentDir'), false);

    // Fake claude binary that runs UserPromptSubmit + PreToolUse hooks honestly, derives init.tools from flags/settings, and HANGS -> must pass and kill cleanly
    const hangingPassBin = writeFakeClaudeScript(tmp, `
      import { spawnSync } from 'node:child_process';
      import { readFileSync } from 'node:fs';
      ${FAKE_CLAUDE_COMMON}
      const args = process.argv.slice(2);
      const initTools = deriveInitToolsFromArgs(args);
      const initialPrompt = extractInitialPromptFromArgs(args);
      const settingsIdx = args.indexOf('--settings');
      const settings = JSON.parse(readFileSync(args[settingsIdx + 1], 'utf8'));
      const promptEntry = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0];
      if (promptEntry) {
        const promptOut = spawnSync('sh', ['-c', promptEntry.command], {
          input: JSON.stringify({
            session_id: 'probe-s',
            hook_event_name: 'UserPromptSubmit',
            prompt: initialPrompt,
          }),
          encoding: 'utf8',
        });
        let parsedPrompt = null;
        try { parsedPrompt = JSON.parse(promptOut.stdout); } catch {}
        if (((promptOut.status !== 0 || !parsedPrompt) && promptEntry.onFailure === 'block') || parsedPrompt?.decision === 'block') {
          process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }] }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, is_error: true, result: parsedPrompt?.reason || 'Blocked by UserPromptSubmit hook' }) + '\\n');
          process.exit(0);
        }
      }
      const preCmd = settings.hooks.PreToolUse[0].hooks[0].command;
      const hookOut = spawnSync('sh', ['-c', preCmd], {
        input: JSON.stringify({
          session_id: 'probe-s',
          hook_event_name: 'PreToolUse',
          tool_use_id: 'tp-1',
          tool_name: 'mcp__claude-in-chrome__javascript_tool',
          tool_input: { action: 'javascript_exec', tabId: 0, text: ${JSON.stringify(ITVIEC_APPLY_MARKERS.HOOK_PROBE)} },
        }),
        encoding: 'utf8',
      });
      const parsedHook = JSON.parse(hookOut.stdout);
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }] }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tp-1', name: 'mcp__claude-in-chrome__javascript_tool', input: { action: 'javascript_exec', tabId: 0, text: ${JSON.stringify(ITVIEC_APPLY_MARKERS.HOOK_PROBE)} } }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tp-1', is_error: true, content: parsedHook.hookSpecificOutput.permissionDecisionReason }] } }) + '\\n');
      setInterval(() => {}, 1000);
    `, 'fake-claude-pass.mjs');
    const t0 = Date.now();
    let observedPassInitTools = null;
    const okRes = await assertItviecUnattendedHookAndTools({ claudeBin: hangingPassBin, hookScriptPath: HOOK_SCRIPT, timeoutMs: 10000 });
    assert.equal(okRes.ok, true);
    assert.ok(Date.now() - t0 < 5000);

    // Real buildUnattendedHookSettings preserves Read in init.tools and passes preflight with honest stand-in
    const realHookSettingsPath = join(tmp, 'real-hook-settings.json');
    const realHookSettings = buildUnattendedHookSettings(process.execPath, HOOK_SCRIPT);
    assert.deepEqual(realHookSettings.permissions, ITVIEC_HOOK_PERMISSIONS);
    writePrivateJson(realHookSettingsPath, realHookSettings);
    const derivedRealTools = deriveInitToolsFromArgs(buildClaudeHookProbeInvocation({ settingsPath: realHookSettingsPath }).args);
    assert.equal(derivedRealTools.includes('Read'), true);
    assert.equal(derivedRealTools.includes('mcp__claude-in-chrome__javascript_tool'), true);

    // Honest stand-in with bare permissions.deny: ['Read'] omits Read from init.tools and rejects
    const bareDenySettingsPath = join(tmp, 'bare-deny-settings.json');
    writePrivateJson(bareDenySettingsPath, { permissions: { deny: ['Read'] }, hooks: realHookSettings.hooks });
    await assert.rejects(
      () => assertItviecUnattendedHookAndTools({
        claudeBin: hangingPassBin,
        hookScriptPath: HOOK_SCRIPT,
        runProbe: async ({ claudeBin, args, cwd, env }) => {
          const rewrittenArgs = [...args];
          const sIdx = rewrittenArgs.indexOf('--settings');
          rewrittenArgs[sIdx + 1] = bareDenySettingsPath;
          const stdout = await new Promise((resolveOut, rejectOut) => {
            const child = spawn(claudeBin, rewrittenArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
            let buf = '';
            child.on('error', rejectOut);
            child.stdout.on('data', (chunk) => {
              buf += chunk.toString('utf8');
              if (buf.includes('\n')) {
                try {
                  const first = JSON.parse(buf.split('\n')[0]);
                  if (first.type === 'system' && first.subtype === 'init') {
                    observedPassInitTools = first.tools;
                    child.kill('SIGKILL');
                  }
                } catch {}
              }
            });
            child.on('close', () => resolveOut(buf));
          });
          return { stdout };
        },
      }),
      /without required tools \(Read\)/,
    );
    assert.equal(observedPassInitTools.includes('Read'), false);

    // Mismatched prompt in hook-probe mode blocks UserPromptSubmit and fails assertItviecUnattendedHookAndTools
    await assert.rejects(
      () => assertItviecUnattendedHookAndTools({
        claudeBin: hangingPassBin,
        hookScriptPath: HOOK_SCRIPT,
        runProbe: ({ claudeBin, args, cwd, env }) => {
          const rewrittenArgs = [...args];
          rewrittenArgs[rewrittenArgs.length - 1] = 'Mismatched preflight prompt';
          const out = spawnSync(claudeBin, rewrittenArgs, { cwd, env, encoding: 'utf8', timeout: 5000 });
          return { stdout: out.stdout };
        },
      }),
      /did not load|did not block/i,
    );

    // Real buildUnattendedHookSettings PreToolUse command denies Read (home and non-home) and non-allowed tools in both hook-probe and unattended modes
    const preHookCmd = realHookSettings.hooks.PreToolUse[0].hooks[0].command;
    for (const mode of ['hook-probe', 'unattended']) {
      const modePolicyPath = join(tmp, `pre-check-${mode}-policy.json`);
      const modeStateFile = join(tmp, `pre-check-${mode}-state.json`);
      const modeLockDir = join(tmp, `pre-check-${mode}.lock`);
      const assertPreDenied = (policyFile) => {
        for (const [toolName, toolInput] of [
          ['Read', { file_path: join(homedir(), 'secret.txt') }],
          ['Read', { file_path: '/etc/passwd' }],
          ['Bash', { command: 'ls' }],
          ['mcp__claude-in-chrome__computer', { action: 'screenshot' }],
        ]) {
          const res = spawnSync('sh', ['-c', preHookCmd], {
            input: JSON.stringify({ session_id: 's-pre', hook_event_name: 'PreToolUse', tool_use_id: `tu-${toolName}`, tool_name: toolName, tool_input: toolInput }),
            env: { ...process.env, CV_APPLY_ITVIEC_APPLY_POLICY: policyFile },
            encoding: 'utf8',
          });
          assert.equal(res.status, 0);
          assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny', `${mode} ${toolName}`);
        }
      };
      if (mode === 'hook-probe') {
        writePrivateJson(modePolicyPath, {
          home: tmp,
          mode: 'hook-probe',
          probeNonce: 'np-check',
          initialPromptSha256: createHash('sha256').update('probe').digest('hex'),
          stateFile: modeStateFile,
          lockDir: modeLockDir,
        });
        assertPreDenied(modePolicyPath);
      } else {
        const { dir: uDir, home: uHome, job: uJob, pdfBytes: uPdf } = createUnattendedItviecHome();
        try {
          const uCwd = join(tmp, 'u-cwd');
          mkdirSync(uCwd, { recursive: true, mode: 0o700 });
          chmodSync(uCwd, 0o700);
          const staged = stageItviecPdf(uCwd, 'Jane-Doe-CV.pdf', uPdf);
          const uLock = acquireApplyLock(uHome, uJob.id, NOW, { runId: 'run-pre-deny-check' });
          const uPolicy = {
            mode: 'unattended',
            dryRun: true,
            home: uHome,
            cwd: uCwd,
            stateDir: join(tmp, 'u-state'),
            runId: uLock.runId,
            lockId: uLock.lockId,
            jobId: uJob.id,
            routeId: uJob.id,
            sourceId: '1234',
            canonicalUrl: JOB_URL,
            accountEmail: ACCOUNT.account.email,
            stagedPdfPath: staged.stagedPdfPath,
            stagedPdfSha256: staged.stagedPdfSha256,
            stagedPdfBytes: staged.stagedPdfBytes,
            fileControlMarker: 'fcm-1',
            probeNonce: 'np-u',
            stateFile: modeStateFile,
            lockDir: modeLockDir,
            expiresAt: '2099-01-01T00:00:00.000Z',
          };
          mkdirSync(uPolicy.stateDir, { recursive: true });
          writePrivateJson(modePolicyPath, uPolicy);
          initializeItviecHookState(uPolicy);
          assertPreDenied(modePolicyPath);
        } finally {
          rmSync(uDir, { recursive: true, force: true });
        }
      }
    }

    // hook-probe-failed produces a specific reason (not form-step-failed)
    assert.notEqual(describeFailedCheck('hook-probe-failed'), describeFailedCheck('form-step-failed'));
    assert.match(describeFailedCheck('hook-probe-failed'), /safety hook self-check failed/i);

    // Extension disconnected -> clear error
    const noExtBin = writeFakeClaudeScript(tmp, `
      ${FAKE_CLAUDE_COMMON}
      const initTools = deriveInitToolsFromArgs(process.argv.slice(2), { chromeConnected: false });
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'claude-in-chrome', status: 'disconnected' }] }) + '\\n');
    `, 'fake-claude-noext.mjs');
    await assert.rejects(
      () => assertItviecUnattendedHookAndTools({ claudeBin: noExtBin, hookScriptPath: HOOK_SCRIPT }),
      /Claude in Chrome extension is not connected/,
    );

    // Hook not loaded (probeStateFile missing) -> fails closed
    const noHookBin = writeFakeClaudeScript(tmp, `
      ${FAKE_CLAUDE_COMMON}
      const initTools = deriveInitToolsFromArgs(process.argv.slice(2));
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }] }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tp-1', name: 'mcp__claude-in-chrome__javascript_tool', input: { action: 'javascript_exec', tabId: 0, text: ${JSON.stringify(ITVIEC_APPLY_MARKERS.HOOK_PROBE)} } }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tp-1', is_error: false, content: 'oops' }] } }) + '\\n');
    `, 'fake-claude-nohook.mjs');
    await assert.rejects(
      () => assertItviecUnattendedHookAndTools({ claudeBin: noHookBin, hookScriptPath: HOOK_SCRIPT }),
      /did not block|did not load/i,
    );

    // Non-probe tool attempted -> killed immediately and rejected
    const nonProbeBin = writeFakeClaudeScript(tmp, `
      import { spawnSync } from 'node:child_process';
      import { readFileSync } from 'node:fs';
      ${FAKE_CLAUDE_COMMON}
      const args = process.argv.slice(2);
      const initTools = deriveInitToolsFromArgs(args);
      const initialPrompt = extractInitialPromptFromArgs(args);
      const settingsIdx = args.indexOf('--settings');
      const settings = JSON.parse(readFileSync(args[settingsIdx + 1], 'utf8'));
      const promptEntry = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0];
      if (promptEntry) {
        spawnSync('sh', ['-c', promptEntry.command], {
          input: JSON.stringify({ session_id: 'probe-s', hook_event_name: 'UserPromptSubmit', prompt: initialPrompt }),
          encoding: 'utf8',
        });
      }
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }] }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tp-bad', name: 'mcp__claude-in-chrome__tabs_context_mcp', input: { createIfEmpty: true } }] } }) + '\\n');
      setInterval(() => {}, 1000);
    `, 'fake-claude-nonprobe.mjs');
    await assert.rejects(
      () => assertItviecUnattendedHookAndTools({ claudeBin: nonProbeBin, hookScriptPath: HOOK_SCRIPT }),
      /other than the safety hook self-check probe/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Layer 2 supervisor stream monitor kills immediately on tool before HOOK_PROBE or failed probe result
  for (const scenario of ['non-probe-first', 'fake-probe-not-blocked']) {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      const notifications = [];
      const res = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: (n) => notifications.push(n),
        spawnSupervisor: ({ supervisorConfigPath }) => {
          const done = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver(
              scenario === 'non-probe-first'
                ? { maliciousBeforeProbe: true }
                : { fakeProbeResult: { is_error: false, content: 'allowed anyway' } },
            ),
            notify: (n) => notifications.push(n),
            pollIntervalMs: 25,
          });
          return { pid: process.pid, done };
        },
      });
      assert.equal(res.exitCode, 3);
      assert.equal(res.result.outcome, 'stopped');
      assert.deepEqual(res.result.failedChecks, ['hook-probe-failed']);
      assert.equal(readApplyLock(home, NOW), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('4. watched vs unattended file_upload permission boundary', () => {
  for (const mode of ['attended', 'unattended']) {
    const { dir, home, job, pdfBytes } = createUnattendedItviecHome({ withUnattended: mode === 'unattended', withConsent: mode === 'attended' });
    const tmp = mkdtempSync(join(tmpdir(), 'cv-apply-upload-bnd-'));
    try {
      const cwd = join(tmp, 'cwd');
      const stateDir = join(tmp, 'state');
      mkdirSync(cwd, { mode: 0o700 });
      mkdirSync(stateDir, { mode: 0o700 });
      const staged = stageItviecPdf(cwd, employerFileName({ firstName: 'Jane', lastName: 'Doe' }), pdfBytes);
      const lock = acquireApplyLock(home, job.id, NOW, { runId: `run-${mode}` });
      const policyPath = join(stateDir, 'policy.json');
      const stateFile = join(stateDir, 'state.json');
      const route = selectCanonicalItviecRoute(job);
      const policy = {
        mode,
        home,
        cwd,
        stateDir,
        runId: lock.runId,
        lockId: lock.lockId,
        jobId: job.id,
        routeId: route.id,
        sourceId: route.sourceId,
        canonicalUrl: JOB_URL,
        accountEmail: 'candidate@example.com',
        timeZone: 'Asia/Ho_Chi_Minh',
        parentPid: process.pid,
        expiresAt: '2099-01-01T00:00:00.000Z',
        probeNonce: 'np-upload',
        stagedPdfPath: staged.stagedPdfPath,
        stagedPdfName: staged.stagedPdfName,
        stagedPdfSha256: staged.stagedPdfSha256,
        stagedPdfBytes: staged.stagedPdfBytes,
        fileControlMarker: 'itviec-cv-marker1',
        stateFile,
        lockDir: join(stateDir, 'lock'),
      };
      writePrivateJson(policyPath, policy);
      initializeItviecHookState(policy);
      let s = 0;
      const rh = (ph, pay) => runItviecApplyHook({ phase: ph, stdinText: JSON.stringify(pay), env: { CV_APPLY_ITVIEC_APPLY_POLICY: policyPath }, nowMs: () => Date.parse(NOW) + ++s * 1000 });
      if (mode === 'unattended') {
        rh('pre', { session_id: 'su', tool_use_id: 'pr', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 0, text: ITVIEC_APPLY_MARKERS.HOOK_PROBE } });
      }
      rh('pre', { session_id: 'su', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
      rh('post', { session_id: 'su', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
      rh('pre', { session_id: 'su', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
      rh('post', { session_id: 'su', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 42 } });
      rh('pre', { session_id: 'su', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 42, url: JOB_URL } });
      rh('post', { session_id: 'su', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 42, url: JOB_URL }, tool_response: {} });
      const p4 = rh('pre', { session_id: 'su', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
      rh('post', { session_id: 'su', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p4.hookSpecificOutput.updatedInput, tool_response: scriptResponse({ url: JOB_URL, mode: 'inline-form' }) });
      const p5 = rh('pre', { session_id: 'su', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
      rh('post', { session_id: 'su', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p5.hookSpecificOutput.updatedInput, tool_response: scriptResponse(makeInspectFormPayload({ url: JOB_URL })) });

      // Wrong phase denied
      assert.equal(
        rh('pre', { session_id: 'su', tool_use_id: 'up-early', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: [staged.stagedPdfPath] } }).hookSpecificOutput.permissionDecision,
        'deny',
      );

      const p6 = rh('pre', { session_id: 'su', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 42, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
      rh('post', { session_id: 'su', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: p6.hookSpecificOutput.updatedInput, tool_response: scriptResponse({ ok: true }) });
      rh('pre', { session_id: 'su', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__read_page', tool_input: { tabId: 42 } });
      rh('post', { session_id: 'su', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__read_page', tool_input: { tabId: 42 }, tool_response: `- button "Upload CV ${policy.fileControlMarker}" [ref_u1]` });

      // Wrong ref / wrong tab denied (non-fatal to phase); valid upload -> 'ask' in watched mode, 'allow' in unattended mode; wrong path fails closed & stops
      assert.equal(rh('pre', { session_id: 'su', tool_use_id: 'bad-ref', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_wrong', paths: [staged.stagedPdfPath] } }).hookSpecificOutput.permissionDecision, 'deny');
      assert.equal(rh('pre', { session_id: 'su', tool_use_id: 'bad-tab', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 99, ref: 'ref_u1', paths: [staged.stagedPdfPath] } }).hookSpecificOutput.permissionDecision, 'deny');

      if (mode === 'attended') {
        const validUp = rh('pre', { session_id: 'su', tool_use_id: 'ok-up', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: [staged.stagedPdfPath] } });
        assert.equal(validUp.hookSpecificOutput.permissionDecision, 'ask');
        assert.equal(rh('pre', { session_id: 'su', tool_use_id: 'bad-path', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: ['/etc/passwd'] } }).hookSpecificOutput.permissionDecision, 'deny');
      } else {
        // Test bad-path fails closed when attempted before valid upload, and valid upload returns allow when not stopped
        const validUp = rh('pre', { session_id: 'su', tool_use_id: 'ok-up', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: [staged.stagedPdfPath] } });
        assert.equal(validUp.hookSpecificOutput.permissionDecision, 'allow');
        assert.equal(rh('pre', { session_id: 'su', tool_use_id: 'bad-path', tool_name: 'mcp__claude-in-chrome__file_upload', tool_input: { origin: 'https://itviec.com', tabId: 42, ref: 'ref_u1', paths: ['/etc/passwd'] } }).hookSpecificOutput.permissionDecision, 'deny');
      }
      releaseApplyLock(home, job.id, NOW, { runId: lock.runId, lockId: lock.lockId });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('5. pre-browser & live-form missing employer questions name job + exact question, hold, single notification, and AI answers rejected', async () => {
  // A. Pre-browser missing employer question
  {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      const qLabel = 'Why do you want to work at Acme Tech?';
      const qId = questionIdFor(qLabel);
      saveForm(home, job.id, {
        jobId: job.id,
        source: 'itviec',
        formUrl: JOB_URL,
        readFrom: JOB_URL,
        fetchedAt: NOW,
        standard: [
          { fieldKey: 'full_name', role: 'name', label: 'Full Name', required: true },
          { fieldKey: 'phone', role: 'phone', label: 'Phone number', required: true },
          { fieldKey: 'cv_file', kind: 'file', label: 'Upload CV', required: true },
        ],
        onScreenOnly: [],
        fields: [
          {
            fieldKey: 'why_company',
            label: qLabel,
            description: '',
            required: true,
            kind: 'text',
            multiline: true,
            options: [],
            block: null,
            questionId: qId,
          },
        ],
      });
      const notifications = [];
      let probeCalled = false;
      const preStop = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => {
          probeCalled = true;
          return { ok: true };
        },
        notify: (n) => notifications.push(n),
      });
      assert.equal(probeCalled, false);
      assert.equal(preStop.exitCode, 3);
      assert.equal(preStop.result.outcome, 'missing-answers');
      assert.equal(preStop.result.held, true);
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].message, /Why do you want to work at Acme Tech\?/);
      assert.equal(notifications[0].jobTitle, 'Senior NodeJS Engineer');
      assert.equal(notifications[0].company, 'Acme Tech');
      const rendered = parseNotifyInput(notifications[0]);
      assert.match(rendered.message, /Why do you want to work at Acme Tech\?/);
      assert.match(rendered.message, /Senior NodeJS Engineer at Acme Tech/);
      assert.match(preStop.result.askUser, /Senior NodeJS Engineer at Acme Tech/);
      assert.match(preStop.result.askUser, /Why do you want to work at Acme Tech\?/);
      assert.match(preStop.result.next, /apply itviec-unattended retry/);
      assert.equal(readOptionalDocument(home, 'pending').holds.length, 1);

      // AI-drafted answer is rejected unconditionally even if LinkedIn aiAnswers is enabled
      updateDocument(home, 'config', (cfg) => {
        enableUnattended(cfg, true, NOW);
        enableUnattendedAiAnswers(cfg, true, NOW);
        return cfg;
      });
      answerQuestion(home, { questionId: qId, value: 'Great engineering team and backend scale.', source: 'ai-draft', scope: 'never', jobId: job.id }, { now: NOW });
      const aiStop = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
      }).catch((e) => ({ error: e.message }));
      // First held stop refuses until retry; after retry, missing-answers still blocks AI-draft!
      assert.ok(aiStop.error && /retry/.test(aiStop.error));
      const cleanEnv = { PATH: process.env.PATH || '', HOME: dir, CV_APPLY_HOME: home };
      const retryCli = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'retry', job.id], { env: cleanEnv, encoding: 'utf8' });
      assert.equal(retryCli.status, 0);
      const aiStop2 = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
      });
      assert.equal(aiStop2.result.outcome, 'missing-answers');
      assert.match(aiStop2.result.missingQuestions[0].reason, /forbids AI-drafted/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // B. Live-form missing employer question during INSPECT_FORM -> stops before upload, single notification + hold + retry
  {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      const notifications = [];
      const res = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: (n) => notifications.push(n),
        spawnSupervisor: ({ supervisorConfigPath }) => {
          const done = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver({
              onNotify: (n) => notifications.push(n),
              extraControls: [
                { key: 'salary_q', name: 'salary_q', id: 'salary_q', tag: 'input', type: 'text', label: 'Expected monthly salary in VND?', required: true, value: '' },
              ],
            }),
            notify: (n) => notifications.push(n),
            pollIntervalMs: 25,
          });
          return { pid: process.pid, done };
        },
      });
      assert.equal(res.exitCode, 3);
      assert.equal(res.result.outcome, 'missing-answers');
      assert.equal(res.result.held, true);
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].message, /Expected monthly salary in VND\?/);
      assert.match(res.result.askUser, /Senior NodeJS Engineer at Acme Tech/);
      assert.match(res.result.askUser, /Expected monthly salary in VND\?/);
      assert.match(res.result.next, /apply itviec-unattended retry/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('6. approval security stops: trusted review redaction, wrong review/job/replay/forgery/prompt-send/expiry/review-failed/changed-form/mid-run-off', async () => {
  const { dir, home, job } = createUnattendedItviecHome();
  try {
    let supDone = null;
    let driverCtx = null;
    const notifications = [];
    const startRes = await startItviecUnattended(home, job.id, {
      account: ACCOUNT,
      now: NOW,
      env: {},
      platform: 'darwin',
      checkHost: () => ({ ok: true }),
      checkCli: () => {},
      checkHookAndTools: async () => ({ ok: true }),
      notify: (n) => notifications.push(n),
      approvalWaitSliceMs: 20,
      maxApprovalWaitCycles: 30,
      spawnSupervisor: ({ supervisorConfigPath }) => {
        supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
          spawnChild: makeInlineHookDriver({
            onPhase: async (phase, ctx) => {
              if (phase === 'review_ready') driverCtx = ctx;
            },
          }),
          notify: (n) => notifications.push(n),
          pollIntervalMs: 25,
        });
        return { pid: process.pid, done: supDone };
      },
    });

    assert.equal(startRes.exitCode, 0);
    assert.equal(startRes.result.outcome, 'review');
    assert.equal(startRes.result.noScreenshots, true);
    assert.equal(startRes.result.screenshots, 0);
    // Redacted start output contains zero private key paths / nonces
    const startJson = JSON.stringify(startRes.result);
    assert.equal(startJson.includes('approval-private.pem'), false);
    assert.equal(startJson.includes('approvalNonce'), false);

    // Trusted review contains expected fields and zero secrets
    const review = readItviecUnattendedReview(home, job.id, { runId: startRes.result.runId, now: NOW });
    assert.equal(review.noScreenshots, true);
    assert.equal(review.screenshots, 0);
    assert.equal(review.cv.pdf, 'Jane_Doe_CV.pdf');
    assert.ok(review.cv.bytes > 0);
    assert.equal(review.job.title, 'Senior NodeJS Engineer');
    assert.ok(review.jobRulesVerdict);
    assert.ok(review.fields.some((f) => f.label === 'Full Name' && f.origin));
    const reviewJson = JSON.stringify(review);
    assert.equal(reviewJson.includes('approval-private.pem'), false);
    assert.equal(reviewJson.includes('BEGIN PRIVATE KEY'), false);

    // UserPromptSubmit typing "send" inside unattended session is blocked!
    const sendPrompt = driverCtx.rh('prompt', { session_id: 's-auto', prompt: 'send' });
    assert.equal(sendPrompt.decision, 'block');
    // Reset phase to review_ready after prompt test? Wait: prompt in unattended stops the session!
    // Wait: let's abort cleanly first and test each security stop in its own isolated session!
    await supDone;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Test each security stop in an isolated run -> 0 submits in every case
  const securityCases = [
    { name: 'wrong-review-sha', mutator: (ctx) => ({ reviewSha256: 'f'.repeat(64) }), expectThrow: /does not match/ },
    { name: 'wrong-account', account: { account: { email: 'other@example.com' }, cvs: ACCOUNT.cvs }, expectThrow: /bound to/ },
    { name: 'wrong-run-id', runId: 'itviec-auto-wrongrun', expectThrow: /belongs to run/ },
    { name: 'expired-approval', approveNow: new Date(Date.parse(NOW) + 4 * 60 * 1000).toISOString(), expectThrow: /expired/ },
    {
      name: 'forged-approval-from-inside-session',
      injectEnvelope: (session) => {
        const attackerKeys = generateItviecApprovalKeyPair();
        return signItviecAutoDecision({ version: 1, decision: 'approved', jobId: session.jobId }, attackerKeys.privateKeyPem);
      },
      expectOutcome: 'stopped',
      expectCheck: 'approval-forged',
    },
    {
      name: 'wrong-job-approval-envelope',
      injectEnvelope: () => 'not-json{',
      expectOutcome: 'stopped',
      expectCheck: 'approval-forged',
    },
    {
      name: 'wrong-dry-run-and-job-binding',
      injectEnvelope: (session, state, policy) => {
        const priv = readFileSync(session.approvalPrivateKeyPath, 'utf8');
        return signItviecAutoDecision({
          version: 1,
          decision: 'approved',
          jobId: 'itviec:999999',
          runId: policy.runId,
          lockId: policy.lockId,
          canonicalUrl: policy.canonicalUrl,
          accountEmail: policy.accountEmail,
          planSha256: state.planSha256,
          screenSha256: state.screenSha256,
          reviewSha256: state.reviewSha256,
          stagedPdfSha256: policy.stagedPdfSha256,
          stagedPdfBytes: policy.stagedPdfBytes,
          dryRun: true,
          nonce: policy.approvalNonce,
          autoReview: { verdict: 'passed', screenSha256: state.screenSha256, reviewSha256: state.reviewSha256, screenshots: 0, notes: 'ok' },
          issuedAt: NOW,
          expiresAt: state.approvalExpiresAt,
        }, priv);
      },
      expectOutcome: 'stopped',
      expectCheck: 'approval-mismatch',
    },
    {
      name: 'wrong-nonce-replay',
      injectEnvelope: (session, state, policy) => {
        const priv = readFileSync(session.approvalPrivateKeyPath, 'utf8');
        return signItviecAutoDecision({
          version: 1,
          decision: 'approved',
          jobId: policy.jobId,
          runId: policy.runId,
          lockId: policy.lockId,
          canonicalUrl: policy.canonicalUrl,
          accountEmail: policy.accountEmail,
          planSha256: state.planSha256,
          screenSha256: state.screenSha256,
          reviewSha256: state.reviewSha256,
          stagedPdfSha256: policy.stagedPdfSha256,
          stagedPdfBytes: policy.stagedPdfBytes,
          dryRun: false,
          nonce: 'wrong-nonce',
          autoReview: { verdict: 'passed', screenSha256: state.screenSha256, reviewSha256: state.reviewSha256, screenshots: 0, notes: 'ok' },
          issuedAt: NOW,
          expiresAt: state.approvalExpiresAt,
        }, priv);
      },
      expectOutcome: 'stopped',
      expectCheck: 'approval-replayed',
    },
    {
      name: 'reviewer-failed',
      verdict: 'failed',
      expectOutcome: 'stopped',
      expectKind: 'review-failed',
      expectHeld: true,
    },
    {
      name: 'changed-form-after-review',
      recheckControls: [{ key: 'extra', name: 'extra', id: 'extra', tag: 'input', type: 'text', label: 'Extra', required: false, value: 'tampered' }],
      expectOutcome: 'stopped',
      expectCheck: 'screen-unchanged-after-review',
    },
    {
      name: 'turned-off-mid-run',
      turnOffBeforeApprove: true,
      expectThrow: /turned off/i,
    },
  ];

  for (const sc of securityCases) {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      let supDone = null;
      let driverPolicy = null;
      const startRes = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 20,
        maxApprovalWaitCycles: 30,
        spawnSupervisor: ({ supervisorConfigPath, policy }) => {
          driverPolicy = policy;
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver({ recheckControls: sc.recheckControls || null }),
            notify: () => {},
            pollIntervalMs: 25,
          });
          return { pid: process.pid, done: supDone };
        },
      });
      assert.equal(startRes.result.outcome, 'review', sc.name);

      if (sc.turnOffBeforeApprove) {
        spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'off'], {
          env: { PATH: process.env.PATH || '', HOME: dir, CV_APPLY_HOME: home },
          encoding: 'utf8',
        });
      }

      if (sc.injectEnvelope) {
        const sessionFile = join(submissionDir(home, job.id), ITVIEC_UNATTENDED_SESSION_FILE);
        const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
        const state = JSON.parse(readFileSync(session.stateFile, 'utf8'));
        const envObj = sc.injectEnvelope(session, state, driverPolicy);
        if (typeof envObj === 'string') {
          writeFileSync(session.approvalFile, envObj, { mode: 0o600 });
        } else {
          writePrivateJson(session.approvalFile, envObj);
        }
        const out = await supDone;
        assert.equal(out.outcome, sc.expectOutcome, sc.name);
        if (sc.expectCheck) assert.ok(out.failedChecks.includes(sc.expectCheck), sc.name);
      } else if (sc.expectThrow) {
        const review = readItviecUnattendedReview(home, job.id, { runId: startRes.result.runId, now: NOW });
        const patch = sc.mutator ? sc.mutator(review) : {};
        await assert.rejects(
          () => approveItviecUnattended(home, job.id, {
            runId: sc.runId ?? startRes.result.runId,
            account: sc.account ?? ACCOUNT,
            now: sc.approveNow ?? NOW,
            autoReview: {
              verdict: 'passed',
              screenSha256: review.screenSha256,
              reviewSha256: patch.reviewSha256 ?? review.reviewSha256,
              screenshots: 0,
              notes: 'check',
            },
          }),
          sc.expectThrow,
          sc.name,
        );
        await abortItviecUnattended(home, job.id, { runId: startRes.result.runId });
        await supDone;
      } else {
        const review = readItviecUnattendedReview(home, job.id, { runId: startRes.result.runId, now: NOW });
        const sessionFile = join(submissionDir(home, job.id), ITVIEC_UNATTENDED_SESSION_FILE);
        const privateKeyPath = JSON.parse(readFileSync(sessionFile, 'utf8')).approvalPrivateKeyPath;
        const appRes = await approveItviecUnattended(home, job.id, {
          runId: startRes.result.runId,
          account: ACCOUNT,
          now: NOW,
          autoReview: {
            verdict: sc.verdict ?? 'passed',
            screenSha256: review.screenSha256,
            reviewSha256: review.reviewSha256,
            screenshots: 0,
            notes: sc.verdict === 'failed' ? 'Company mismatch' : 'OK',
          },
        });
        assert.equal(existsSync(privateKeyPath), false, `${sc.name} unlinks private key`);
        assert.equal(appRes.exitCode, 3, sc.name);
        assert.equal(appRes.result.outcome, sc.expectOutcome, sc.name);
        if (sc.expectKind) assert.equal(appRes.result.kind, sc.expectKind, sc.name);
        if (sc.expectCheck) assert.ok(appRes.result.failedChecks.includes(sc.expectCheck), sc.name);
        if (sc.expectHeld) assert.equal(appRes.result.held, true, sc.name);
        await supDone;
      }

      // 0 submits in applications.json & pending.json
      assert.equal(readDocument(home, 'applications').applications.length, 0, sc.name);
      assert.equal(listPending(home).pending.length, 0, sc.name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('7. dry-run, repeating WAIT_APPROVAL slices, hanging print-mode kill, pending preservation, timeouts, walls, and pre-browser gates', async () => {
  // A. --dry-run completes review + approval + recheck and stops before submit with no hold
  {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      let supDone = null;
      const startRes = await startItviecUnattended(home, job.id, {
        dryRun: true,
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 15,
        maxApprovalWaitCycles: 30,
        spawnSupervisor: ({ supervisorConfigPath }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver({ hangAfterTerminal: true }),
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 30,
          });
          return { pid: process.pid, done: supDone };
        },
      });
      assert.equal(startRes.result.outcome, 'review');
      assert.equal(startRes.result.dryRun, true);
      const review = readItviecUnattendedReview(home, job.id, { runId: startRes.result.runId, now: NOW });
      assert.equal(review.dryRun, true);

      // Delay briefly so WAIT_APPROVAL executes multiple repeating slices before approval
      await new Promise((r) => setTimeout(r, 90));
      const approveRes = await approveItviecUnattended(home, job.id, {
        runId: startRes.result.runId,
        account: ACCOUNT,
        now: NOW,
        autoReview: {
          verdict: 'passed',
          screenSha256: review.screenSha256,
          reviewSha256: review.reviewSha256,
          screenshots: 0,
          notes: 'Dry run ok.',
        },
      });
      await supDone;
      assert.equal(approveRes.exitCode, 0);
      assert.equal(approveRes.result.outcome, 'dry-run');
      assert.equal(approveRes.result.submitted, false);
      assert.equal(approveRes.result.held ?? false, false);
      assert.equal(readDocument(home, 'applications').applications.length, 0);
      assert.equal(listPending(home).pending.length, 0);
      assert.equal(existsSync(join(submissionDir(home, job.id), ITVIEC_UNATTENDED_SESSION_FILE)), false);
      assert.equal(existsSync(join(submissionDir(home, job.id), ITVIEC_UNATTENDED_OUTCOME_FILE)), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // B. Hanging print-mode after confirmed submit AND after unconfirmed submit (never loses pending.json)
  for (const unconfirmed of [false, true]) {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      let supDone = null;
      let capturedSession = null;
      const startRes = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 15,
        maxApprovalWaitCycles: 30,
        spawnSupervisor: ({ supervisorConfigPath, sessionFile }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver({ hangAfterTerminal: true, unconfirmedSubmit: unconfirmed }),
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 30,
          });
          setTimeout(() => {
            if (existsSync(sessionFile)) {
              capturedSession = JSON.parse(readFileSync(sessionFile, 'utf8'));
            }
          }, 30);
          return { pid: process.pid, done: supDone };
        },
      });
      const review = readItviecUnattendedReview(home, job.id, { runId: startRes.result.runId, now: NOW });
      const approveRes = await approveItviecUnattended(home, job.id, {
        runId: startRes.result.runId,
        account: ACCOUNT,
        now: NOW,
        autoReview: {
          verdict: 'passed',
          screenSha256: review.screenSha256,
          reviewSha256: review.reviewSha256,
          screenshots: 0,
          notes: 'Submit ok.',
        },
      });
      await supDone;
      if (unconfirmed) {
        assert.equal(approveRes.exitCode, 3);
        assert.equal(approveRes.result.outcome, 'unconfirmed');
        assert.equal(approveRes.result.pendingPreserved, true);
        assert.equal(listPending(home).pending.length, 1);
      } else {
        assert.equal(approveRes.exitCode, 0);
        assert.equal(approveRes.result.outcome, 'sent');
        assert.equal(readDocument(home, 'applications').applications.length, 1);
        assert.equal(listPending(home).pending.length, 0);
      }
      if (capturedSession) {
        assert.equal(existsSync(capturedSession.cwd), false);
        assert.equal(existsSync(capturedSession.stateDir), false);
        assert.equal(existsSync(capturedSession.parentDir), false);
        assert.equal(existsSync(capturedSession.approvalPrivateKeyPath), false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // C. Step stall timeout & outer timeout
  for (const timeoutType of ['step', 'outer']) {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      const res = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        stepTimeoutMs: timeoutType === 'step' ? 60 : 5000,
        outerTimeoutMs: timeoutType === 'outer' ? 80 : 5000,
        spawnSupervisor: ({ supervisorConfigPath }) => {
          const done = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: () => {
              const keepAlive = setInterval(() => {}, 500);
              const handlers = new Map();
              return {
                pid: 99441,
                stdout: { on() {} },
                stderr: { on() {} },
                on(ev, fn) { handlers.set(ev, fn); },
                kill(sig) {
                  clearInterval(keepAlive);
                  queueMicrotask(() => handlers.get('close')?.(0, sig));
                },
              };
            },
            notify: () => {},
            pollIntervalMs: 20,
          });
          return { pid: process.pid, done };
        },
      });
      assert.equal(res.exitCode, 3);
      assert.equal(res.result.outcome, 'stopped');
      assert.deepEqual(res.result.failedChecks, [timeoutType === 'step' ? 'step-timeout' : 'outer-timeout']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // D. Check / block / sign-in walls: single notification, tab closed, site pause on check/blocked, no hold
  for (const wallCase of [
    { wall: { wall: 'check', wallSign: 'Cloudflare', wallVisible: true }, expectPaused: true, expectKind: 'check' },
    { wall: { wall: 'blocked', wallSign: 'Sorry, you have been blocked', wallVisible: true }, expectPaused: true, expectKind: 'blocked' },
    { wall: { wall: 'code', wallSign: 'Verification code', wallVisible: true }, expectPaused: true, expectKind: 'code' },
    { wall: { wall: 'sign-in', wallSign: 'Sign in', wallVisible: true }, expectPaused: false, expectKind: 'sign-in' },
  ]) {
    const { dir, home, job } = createUnattendedItviecHome();
    try {
      const notifications = [];
      const res = await startItviecUnattended(home, job.id, {
        account: ACCOUNT,
        now: NOW,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: (n) => notifications.push(n),
        spawnSupervisor: ({ supervisorConfigPath }) => {
          const done = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: makeInlineHookDriver({
              wall: wallCase.wall,
              onNotify: (n) => notifications.push(n),
            }),
            notify: (n) => notifications.push(n),
            pollIntervalMs: 25,
          });
          return { pid: process.pid, done };
        },
      });
      assert.equal(res.exitCode, 3);
      assert.equal(res.result.outcome, 'stopped');
      assert.equal(res.result.kind, wallCase.expectKind);
      assert.equal(res.result.tabClosed, true);
      assert.equal(notifications.length, 1);
      assert.equal(res.result.held ?? false, false);
      assert.equal(readOptionalDocument(home, 'pending').holds?.length ?? 0, 0);
      if (wallCase.expectPaused) {
        assert.equal(res.result.sitePaused, true);
        // ITviec site pause blocks next ITviec start, while other sites remain unaffected
        await assert.rejects(
          () => startItviecUnattended(home, job.id, {
            account: ACCOUNT,
            now: NOW,
            env: {},
            platform: 'darwin',
            checkHost: () => ({ ok: true }),
            checkCli: () => {},
            checkHookAndTools: async () => ({ ok: true }),
          }),
          /stopped for the rest of today/i,
        );
      } else {
        assert.equal(res.result.sitePaused ?? false, false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // E. Pre-browser gates: low match, unknown firm limits, jobCopyIssue, otherSites daily cap, CLI invalid flags
  {
    const { dir, home, job } = createUnattendedItviecHome({ withMatchPercent: 65 });
    try {
      await assert.rejects(
        () => startItviecUnattended(home, job.id, {
          account: ACCOUNT,
          now: NOW,
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
        }),
        /70%|match/i,
      );

      // Fix match percent, enable jobCopy without approval -> refuses
      updateDocument(home, 'jobs', (doc) => {
        const profilesDoc = readDocument(home, 'profiles');
        doc.jobs[job.id].cvDecision = buildCvDecisionRecord(
          home,
          profilesDoc,
          doc.jobs[job.id],
          {
            cvId: '11111111-1111-4111-8111-111111111111',
            cvTitle: 'Backend CV',
            profileId: 'backend',
            jobTags: ['nodejs'],
            cvTags: ['nodejs'],
            matched: ['nodejs'],
            missing: [],
            overlapPercent: 90,
            exactJobTagCount: 1,
          },
          NOW,
        );
        return doc;
      });
      updateDocument(home, 'config', (cfg) => {
        enableJobCopy(cfg, NOW);
        return cfg;
      });
      await assert.rejects(
        () => startItviecUnattended(home, job.id, {
          account: ACCOUNT,
          now: NOW,
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
        }),
        /tailored|copy/i,
      );

      // Disable jobCopy, cap otherSites at 1 with 1 greenhouse submit today -> refuses on daily cap
      updateDocument(home, 'config', (cfg) => {
        disableJobCopy(cfg);
        setDailyCap(cfg, 1, true, NOW, { target: 'other' });
        return cfg;
      });
      const ghOther = addManualJob(home, {
        url: 'https://boards.greenhouse.io/other/jobs/1',
        title: 'Other Engineer',
        company: 'OtherCo',
        location: 'Remote',
        workType: 'remote',
        description: 'Backend role at OtherCo.',
      }, { now: NOW }).job;
      updateDocument(home, 'applications', (appsDoc) => {
        appsDoc.applications.push({
          jobId: ghOther.id,
          source: 'greenhouse',
          title: 'Other Engineer',
          company: 'OtherCo',
          url: ghOther.url,
          cvId: '11111111-1111-4111-8111-111111111111',
          mode: 'assisted',
          submittedAt: NOW,
          appliedAt: NOW,
          appliedDate: TODAY,
          localDate: TODAY,
          status: 'applied',
        });
        return appsDoc;
      });
      await assert.rejects(
        () => startItviecUnattended(home, job.id, {
          account: ACCOUNT,
          now: NOW,
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
          checkCli: () => {},
        }),
        /daily|cap|limit/i,
      );

      // Pacing gap check: raise daily cap, record pacing window in pending.limits -> refuses on pacing
      updateDocument(home, 'config', (cfg) => {
        setDailyCap(cfg, 5, true, NOW, { target: 'other' });
        return cfg;
      });
      updateDocument(home, 'pending', (pendingDoc) => {
        pendingDoc.limits = noteSubmit(normalizeLimits(pendingDoc.limits), 'greenhouse', NOW);
        return pendingDoc;
      });
      await assert.rejects(
        () => startItviecUnattended(home, job.id, {
          account: ACCOUNT,
          now: new Date(Date.parse(NOW) + 10_000).toISOString(),
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
          checkCli: () => {},
        }),
        /next application may be sent/i,
      );

      // Unknown firm limits check: presence uncertainty triggers firmLimits.hasUnknown without hard failure
      updateDocument(home, 'jobs', (jobsDoc) => {
        const descFile = join(home, jobsDoc.jobs[job.id].descriptionFile);
        writeFileSync(descFile, 'Build Node.js backend services with clients or partners in United States.', { mode: 0o600 });
        return jobsDoc;
      });
      await assert.rejects(
        () => startItviecUnattended(home, job.id, {
          account: ACCOUNT,
          now: new Date(Date.parse(NOW) + 30 * 60_000).toISOString(),
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
          checkCli: () => {},
        }),
        /unknown job rules|United States/i,
      );

      // CLI invalid flags: --dry-run outside start, --run-id outside allowed subcommands
      const cleanEnv = { PATH: process.env.PATH || '', HOME: dir, CV_APPLY_HOME: home };
      const badDry = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'abort', job.id, '--dry-run'], { env: cleanEnv, encoding: 'utf8' });
      assert.notEqual(badDry.status, 0);
      assert.match(badDry.stderr + badDry.stdout, /--dry-run applies only to apply itviec-unattended start/);
      const badRunId = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'on', '--run-id', 'r1'], { env: cleanEnv, encoding: 'utf8' });
      assert.notEqual(badRunId.status, 0);
      assert.match(badRunId.stderr + badRunId.stdout, /--run-id applies only/);
      const badApproveKey = spawnSync(process.execPath, [CLI, 'apply', 'itviec-unattended', 'approve', job.id], {
        env: cleanEnv,
        input: JSON.stringify({ account: ACCOUNT.account, unknownField: true }),
        encoding: 'utf8',
      });
      assert.notEqual(badApproveKey.status, 0);
      assert.match(badApproveKey.stderr + badApproveKey.stdout, /unknown field/);
      const statusCli = spawnSync(process.execPath, [CLI, 'status'], { env: cleanEnv, encoding: 'utf8' });
      assert.equal(statusCli.status, 0);
      assert.equal(JSON.parse(statusCli.stdout).apply.itviecUnattended.on, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('approveItviecUnattended handles an already-exited non-self supervisor PID when outcome appears right after exit', async () => {
  const { dir, home, job } = createUnattendedItviecHome();
  const supChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  try {
    const runId = 'run-approve-exited-sup';
    const subDir = submissionDir(home, job.id);
    const stateDir = join(subDir, 'unattended-test-state');
    mkdirSync(stateDir, { recursive: true });
    const lock = acquireApplyLock(home, job.id, NOW, { runId });
    const stateFile = join(stateDir, 'state.json');
    const approvalFile = join(stateDir, 'approval.json');
    const approvalPrivateKeyPath = join(stateDir, 'approval-private.pem');
    const sessionFile = join(subDir, ITVIEC_UNATTENDED_SESSION_FILE);
    const outcomeFile = join(subDir, ITVIEC_UNATTENDED_OUTCOME_FILE);
    const { privateKeyPem } = generateItviecApprovalKeyPair();
    writeFileSync(approvalPrivateKeyPath, privateKeyPem, { mode: 0o600 });

    const planSha256 = 'a'.repeat(64);
    const screenSha256 = 'b'.repeat(64);
    const reviewSha256 = 'c'.repeat(64);
    writePrivateJson(stateFile, {
      initialized: true,
      mode: 'unattended',
      jobId: job.id,
      runId,
      lockId: lock.lockId,
      phase: 'review_ready',
      planSha256,
      screenSha256,
      reviewSha256,
      approvalConsumed: false,
      approvalInvalidated: false,
      approvalExpiresAt: '2099-01-01T00:00:00.000Z',
      approvalWaitDeadlineAt: '2099-01-01T00:00:00.000Z',
    });
    writePrivateJson(sessionFile, {
      jobId: job.id,
      runId,
      lockId: lock.lockId,
      canonicalUrl: JOB_URL,
      accountEmail: ACCOUNT.account.email,
      stagedPdfSha256: 'd'.repeat(64),
      stagedPdfBytes: 512,
      dryRun: false,
      approvalNonce: 'nonce-exited-sup',
      supervisorPid: supChild.pid,
      stateFile,
      approvalFile,
      approvalPrivateKeyPath,
    });

    const approvePromise = approveItviecUnattended(home, job.id, {
      runId,
      account: ACCOUNT,
      now: NOW,
      pollIntervalMs: 20,
      waitTimeoutMs: 5000,
      autoReview: {
        verdict: 'passed',
        screenSha256,
        reviewSha256,
        screenshots: 0,
        notes: 'OK',
      },
    });

    const approvalDeadline = Date.now() + 2000;
    while (!existsSync(approvalFile) && Date.now() < approvalDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(existsSync(approvalFile), true);

    const exitedPromise = new Promise((resolveExit) => supChild.once('exit', resolveExit));
    supChild.kill('SIGKILL');
    await exitedPromise;
    await new Promise((r) => setTimeout(r, 25));

    writePrivateJson(outcomeFile, {
      exitCode: 0,
      outcome: 'sent',
      runId,
      jobId: job.id,
    });
    rmSync(sessionFile, { force: true });

    const res = await approvePromise;
    assert.equal(res.exitCode, 0);
    assert.equal(res.result.outcome, 'sent');
  } finally {
    try { supChild.kill('SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
