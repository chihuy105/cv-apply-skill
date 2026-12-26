import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, selectJobs } from '../scripts/lib/applications.mjs';
import { beginSubmit, issueToken, listPending, prepareApply, submissionDir, writePrivateJson } from '../scripts/lib/apply.mjs';
import { fillApply, loadContext, readReviewContent, sendApply } from '../scripts/lib/apply-run.mjs';
import { previewAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { approveJobGaps, removeJobGapApproval, showJobGapApproval } from '../scripts/lib/gap-approval.mjs';
import { verifyInboxApproval, writeInboxDoc } from '../scripts/lib/inbox.mjs';
import { createLinkedInBrowser } from '../scripts/lib/linkedin-browser.mjs';
import { PRIORITIES_FILE, installPriorities } from '../scripts/lib/priorities.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { assertScheduledFill, assertScheduledSend, checkScheduledCommand, decideToolUse } from '../scripts/lib/schedule-guard.mjs';
import {
  enableApply,
  enableAutopilot,
  enableInboxRemoteSend,
  enableUnattended,
  setApplicant,
  setDailyCap,
  upsertProfile,
  useAutoPdf,
} from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, releaseApplyLock, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const fixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-25T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const FAST_LIMITS = { linkedinPageDelayMs: [0, 0], linkedinSubmitDelayMs: [0, 0], pageDelayMs: [0, 0] };

const PRIORITIES_V2_RULES = [
  '# Job priorities v2',
  '',
  '## rules',
  '### hybrid-fulltime-pay',
  '- match-work: hybrid',
  '- require-employment: full-time',
  '- min-pay: > 50M VND/month',
  '- no-pay: hold',
  '',
  '### short-contract-remote',
  '- match-contract: <= 6 months',
  '- require-work: remote',
].join('\n');

const LARION_DESCRIPTION = [
  'Role: AI Engineer (Hybrid in Ho Chi Minh City)',
  'Salary: Negotiable',
  'Requirements:',
  '- Must have Python, LLM, RAG, LangGraph, SQL, Docker, AWS',
].join('\n');

function splitStates(raw) {
  const parts = raw.split(/<!-- state: (\w+) -->/);
  const out = {};
  for (let i = 1; i < parts.length; i += 2) {
    out[parts[i]] = parts[i + 1].trim();
  }
  return out;
}

const states = splitStates(fixtureRaw);

function parseAttrs(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function withRefs(html) {
  let n = 0;
  const refs = [];
  const tagged = html.replace(/<(input|select|textarea|button|a)(\s[^>]*?)?>/gi, (full, tagName, attrPart = '') => {
    if (tagName.toLowerCase() === 'a' && !/\bhref\s*=/.test(attrPart)) return full;
    n += 1;
    const ref = String(n);
    const attrs = parseAttrs(attrPart);
    refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', attrs });
    return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
  });
  return { html: tagged, refs };
}

function stateFor(refs, overrides = {}) {
  const map = new Map();
  for (const item of refs) {
    const type = (item.attrs.type ?? (item.tag === 'input' ? 'text' : item.tag)).toLowerCase();
    const base = {
      ref: item.ref,
      tag: item.tag,
      type,
      id: item.id,
      value: item.tag === 'button' || item.tag === 'a' || type === 'file' ? '' : (item.attrs.value ?? ''),
      checked: 'checked' in item.attrs,
      selected: [],
      disabled: 'disabled' in item.attrs || item.attrs['aria-disabled'] === 'true',
      visible: true,
    };
    const over = item.id && Object.hasOwn(overrides, item.id) ? overrides[item.id] : {};
    map.set(item.ref, { ...base, ...over });
  }
  return map;
}

function runCli(home, args, { input = undefined, env = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, ...env },
    input,
    encoding: 'utf8',
  });
}

function makeFakeLinkedInFactory(pdfName, jobUrl = 'https://www.linkedin.com/jobs/view/4504678668/') {
  function makePayload(step, uploaded, sent = false) {
    if (sent) {
      return {
        url: jobUrl,
        title: 'AI Engineer | LinkedIn',
        easyApply: null,
        otherDialogs: ['<dialog open><h2>Application sent</h2><p>Your application was sent to LARION!</p><button type="button">Done</button></dialog>'],
        state: [],
        applyButton: { count: 0, ref: '' },
        topText: 'Applied 1 second ago',
        alerts: [],
        toasts: [],
        iframes: [],
        sensitiveInputs: 0,
      };
    }
    if (step === 'contact') {
      const tagged = withRefs(states.contact);
      const state = [...stateFor(tagged.refs, {
        _r_11_: { selected: ['alex@example.com'] },
        _r_13_: { selected: ['Vietnam (+84)'] },
      }).values()];
      return {
        url: jobUrl,
        title: 'AI Engineer | LinkedIn',
        easyApply: tagged.html,
        otherDialogs: [],
        state,
        applyButton: { count: 0, ref: '' },
        topText: '',
        alerts: [],
        toasts: [],
        iframes: [],
        sensitiveInputs: 0,
      };
    }
    if (step === 'resume') {
      let html = states.resume.replace('>Next<', '>Review<');
      const overrides = {};
      if (uploaded) {
        const slot = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
        const row = `<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>${pdfName}</span></p><p>12/12/2026</p></div></div><div><div aria-label="${pdfName}"><input id="_r_uploaded_" aria-label="${pdfName}" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div></div>`;
        html = html.replace(slot, row);
        overrides._r_1a_ = { checked: false };
        overrides._r_uploaded_ = { checked: true };
      }
      const tagged = withRefs(html);
      const state = [...stateFor(tagged.refs, overrides).values()];
      return {
        url: jobUrl,
        title: 'AI Engineer | LinkedIn',
        easyApply: tagged.html,
        otherDialogs: [],
        state,
        applyButton: { count: 0, ref: '' },
        topText: '',
        alerts: [],
        toasts: [],
        iframes: [],
        sensitiveInputs: 0,
      };
    }
    const html = states.review.replace('Alex_Example_Resume.pdf', pdfName);
    const tagged = withRefs(html);
    const state = [...stateFor(tagged.refs, { _r_5g_: { checked: false } }).values()];
    return {
      url: jobUrl,
      title: 'AI Engineer | LinkedIn',
      easyApply: tagged.html,
      otherDialogs: [],
      state,
      applyButton: { count: 0, ref: '' },
      topText: '',
      alerts: [],
      toasts: [],
      iframes: [],
      sensitiveInputs: 0,
    };
  }

  let step = 'contact';
  let uploaded = false;
  let sent = false;
  return (opts) => createLinkedInBrowser({
    ...opts,
    spawn: (_bin, args, spawnOpts) => {
      if (args.includes('upload')) {
        uploaded = true;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('click')) {
        if (step === 'contact') step = 'resume';
        else if (step === 'resume' && uploaded) step = 'review';
        else if (step === 'review') sent = true;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('screenshot')) {
        writeFileSync(args[args.indexOf('screenshot') + 1], 'png');
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('get') && args.includes('url')) {
        return { status: 0, stdout: JSON.stringify({ success: true, data: { url: jobUrl } }), stderr: '' };
      }
      if (args.includes('get') && args.includes('title')) {
        return { status: 0, stdout: JSON.stringify({ success: true, data: { title: 'AI Engineer | LinkedIn' } }), stderr: '' };
      }
      if (args.includes('cookies')) {
        return { status: 0, stdout: JSON.stringify({ success: true, data: { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }] } }), stderr: '' };
      }
      if (args.includes('eval')) {
        if (spawnOpts.input.includes('robots.txt')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: true, status: 200, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' }) } }), stderr: '' };
        }
        if (spawnOpts.input.includes('scrollTop')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ found: true, fixed: true, url: jobUrl, scrollTop: 0, view: 0, regionTop: 0, regionBottom: 0, maxScroll: 0 }) } }), stderr: '' };
        }
        if (spawnOpts.input.includes('inEasyApply')) {
          if (spawnOpts.input.includes('const selector = "[data-cv-apply-upload]"')) {
            return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ count: 1, tag: 'input', type: 'file', text: '', ariaLabel: '', label: '', autocomplete: '', inDialog: true, inEasyApply: true, dialogHeading: 'Apply', inFooter: false, dismiss: false, uploadMarked: true, formSubmit: false, visible: true, disabled: false }) } }), stderr: '' };
          }
          const btnText = step === 'contact'
            ? 'Next'
            : (step === 'resume' ? (uploaded ? 'Review' : 'Upload resume') : 'Submit application');
          const inFooter = step === 'contact' || step === 'review' || (step === 'resume' && uploaded);
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ count: 1, tag: 'button', type: 'button', text: btnText, ariaLabel: '', label: '', autocomplete: '', inDialog: true, inEasyApply: true, dialogHeading: 'Apply', inFooter, dismiss: false, uploadMarked: false, formSubmit: false, visible: true, disabled: false }) } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(makePayload(step, uploaded, sent)) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    },
  });
}

function setupLarionHome(t, { withSalaryLimit = false, description = LARION_DESCRIPTION, title = 'AI Engineer', workType = 'hybrid', location = 'Ho Chi Minh City, Vietnam', status = 'new' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-gap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  const profileDir = join(home, 'browser-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, 'Cookies'), 'cookie');
  const pdfName = 'ai-eng.pdf';
  const pdfContent = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n';
  writeFileSync(join(home, 'pdfs', pdfName), pdfContent, { mode: 0o600 });

  updateDocument(home, 'profiles', (doc) => {
    const p = upsertProfile(doc, {
      id: 'ai-eng',
      name: 'AI Engineer',
      description: 'AI & LLM roles',
      cvId: 'cv-ai-1',
      cvTitle: 'AI Engineer CV',
      tags: ['Python', 'LLM', 'RAG', 'Docker', 'AWS', 'PostgreSQL'],
      search: {
        keywords: ['AI Engineer'],
        locations: ['Ho Chi Minh City, Vietnam'],
        workTypes: ['hybrid', 'remote'],
        ...(withSalaryLimit ? { minSalary: { amount: 50000000, currency: 'VND', period: 'month', basis: null }, firmLimits: { salary: true, workType: true } } : { firmLimits: { workType: true } }),
      },
    }, NOW);
    p.pdf = { autoGenerate: false, ownPdf: `pdfs/${pdfName}` };
  });

  updateDocument(home, 'config', (config) => {
    setApplicant(config, {
      firstName: 'Alex',
      lastName: 'Example',
      email: 'alex@example.com',
      phone: '+84 123 456 789',
      location: 'Ho Chi Minh City, Vietnam',
      currentCompany: 'Acme',
      links: [],
      cvId: 'cv-ai-1',
    }, { confirmed: true, now: NOW });
    enableApply(config, 'linkedin', true, NOW);
    setDailyCap(config, 5, true, NOW);
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = NOW;
  });

  installPriorities(home, PRIORITIES_V2_RULES, { now: NOW });

  const jobId = 'linkedin:4504678668';
  updateDocument(home, 'jobs', (doc) => {
    const entry = {
      id: jobId,
      source: 'linkedin',
      sourceId: '4504678668',
      url: 'https://www.linkedin.com/jobs/view/4504678668/',
      title,
      company: 'LARION',
      location,
      easyApply: true,
      status,
      ...(status === 'potential' ? { selectedProfileId: 'ai-eng' } : {}),
      workType,
      descriptionSha256: null,
      alternates: [],
    };
    writeJobDescription(home, entry, description, { source: 'detail-page', now: NOW });
    doc.jobs[jobId] = entry;
  });

  bindApplicationsAccount(home, { account: { email: 'alex@example.com' } }, { now: NOW });
  saveForm(home, jobId, {
    source: 'linkedin',
    formUrl: 'https://www.linkedin.com/jobs/view/4504678668/',
    readFrom: 'https://www.linkedin.com/jobs/view/4504678668/',
    fetchedAt: NOW,
    fields: [],
    standard: [],
    onScreenOnly: [],
    progress: { state: 'complete', complete: true, needs: null, step: { current: 2, total: 2 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
  });

  return { home, jobId, pdfName, pdfContent };
}

test('1. Reproduces all watched LinkedIn stop points without approval (SQL met via PostgreSQL, langgraph missing, 3 unknown rules + salary)', (t) => {
  const { home, jobId } = setupLarionHome(t, { withSalaryLimit: true });

  const decided = decideCvForJob(home, {}, { jobId, now: NOW });
  assert.equal(decided.action, 'hold');
  assert.equal(decided.holdKind, 'missing-must-have');
  assert.deepEqual(decided.missingMustHaves, ['langgraph']);
  assert.equal(decided.missingMustHaves.includes('sql'), false);
  assert.equal(decided.bestCandidate.overlapPercent >= 60, true);

  assert.throws(
    () => selectJobs(home, [jobId], 'ai-eng', { now: NOW }),
    /Missing must-have skills: langgraph/,
  );

  // Force potential to verify prepareApply, fillApply/loadContext, and beginSubmit stop points
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[jobId].status = 'potential';
    doc.jobs[jobId].selectedProfileId = 'ai-eng';
  });
  const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(prep.ready, false);
  assert.equal(prep.gates.find((g) => g.gate === 'cv').ok, false);
  assert.equal(prep.gates.find((g) => g.gate === 'firm-limits').ok, false);
  assert.match(prep.gates.find((g) => g.gate === 'firm-limits').reason, /negotiable/i);

  assert.throws(
    () => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }),
    /not ready/,
  );

  // Even if a plan.json is manually marked ready and locked/tokened, loadContext and beginSubmit still block!
  const planPath = join(submissionDir(home, jobId), 'plan.json');
  const hackedPlan = { ...JSON.parse(readFileSync(planPath, 'utf8')), ready: true };
  const hackedBuf = writePrivateJson(planPath, hackedPlan);
  const hackedPlanSha = createHash('sha256').update(hackedBuf).digest('hex');

  assert.throws(
    () => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }),
    /Missing must-have skills: langgraph|negotiable/i,
  );

  // Acquire lock and issue token directly isn't possible while unready, simulate lock + token check via fill/submit path:
  acquireApplyLock(home, jobId, NOW);
  const screenSha = createHash('sha256').update('screen').digest('hex');
  const tok = issueToken(home, { jobId, planSha256: hackedPlanSha, screenSha256: screenSha, screenshots: 1, now: NOW });
  assert.throws(
    () => beginSubmit(home, { jobId, token: tok.token, planSha256: hackedPlanSha, screenSha256: screenSha, account: { email: 'alex@example.com' }, now: NOW, timeZone: TZ }),
    /Missing must-have skills: langgraph|negotiable/i,
  );
});

test('2. Full watched LinkedIn happy path: job approve -> job select -> apply prepare -> apply fill -> apply review show -> apply send', (t) => {
  const { home, jobId, pdfName } = setupLarionHome(t, { withSalaryLimit: true });

  const approved = approveJobGaps(home, jobId, {
    profileId: 'ai-eng',
    acceptedSkills: ['langgraph'],
    acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'short-contract-remote:matcher', 'salary'],
    confirmed: true,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(approved.approved, true);
  assert.equal(approved.jobId, jobId);
  assert.deepEqual(approved.gapApproval.acceptedSkills, ['langgraph']);
  assert.deepEqual(
    approved.gapApproval.acceptedRules.map((r) => r.key),
    ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher'],
  );

  const shown = showJobGapApproval(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(shown.valid, true);
  assert.equal(shown.reason, null);

  // Saved profile tags and questions remain untouched
  const savedProfile = readDocument(home, 'profiles').profiles.find((p) => p.id === 'ai-eng');
  assert.equal(savedProfile.tags.includes('langgraph'), false);
  assert.deepEqual(readDocument(home, 'questions').questions ?? [], []);

  const selected = selectJobs(home, [jobId], 'ai-eng', { now: NOW, allowGapApproval: true });
  assert.equal(selected.selected.length, 1);
  assert.equal(selected.selected[0].cvCheck.ok, true);
  assert.equal(selected.selected[0].cvCheck.gapApproved, true);
  assert.deepEqual(selected.selected[0].cvMatch.missingMustHaves, ['langgraph']);
  assert.equal(selected.selected[0].cvMatch.overlapPercent < 100, true);

  const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ, allowGapApproval: true });
  assert.equal(prep.ready, true, JSON.stringify(prep.gates));
  assert.equal(prep.cvDecision.overlapPercent, selected.selected[0].cvMatch.overlapPercent);
  assert.deepEqual(prep.cvDecision.missingMustHaves, ['langgraph']);
  assert.equal(prep.gapApproval.approvalSha256, approved.gapApproval.approvalSha256);

  const browserFactory = makeFakeLinkedInFactory(prep.pdf.name);
  const fillRes = fillApply(home, jobId, {
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    sleep: () => {},
    linkedinBrowserFactory: browserFactory,
  });
  assert.equal(fillRes.outcome, 'review', JSON.stringify(fillRes));
  assert.equal(fillRes.mode, 'assisted');
  assert.deepEqual(fillRes.cvMatch.missingMustHaves, ['langgraph']);
  assert.equal(fillRes.gapApproval.approvedAt, NOW);

  const review = readReviewContent(home, jobId, { now: NOW });
  assert.equal(review.mode, 'assisted');
  assert.equal(review.cvMatch.overlapPercent, prep.cvDecision.overlapPercent);
  assert.deepEqual(review.cvMatch.missingMustHaves, ['langgraph']);
  assert.deepEqual(review.gapApproval.acceptedSkills, ['langgraph']);
  assert.equal(review.gapApproval.acceptedRules.length, 4);
  assert.match(review.note, /Type send to submit this application/i);

  const sendRes = sendApply(home, jobId, {
    account: { email: 'alex@example.com' },
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
    browserFactory: () => { throw new Error('unused'); },
    linkedinBrowserFactory: browserFactory,
  });
  assert.equal(sendRes.outcome, 'sent', JSON.stringify(sendRes));
  assert.equal(readDocument(home, 'applications').applications.length, 1);
  assert.equal(readDocument(home, 'jobs').jobs[jobId].status, 'applied');
});

test('2b. CLI job approve supports stdin JSON and job approve show / remove', (t) => {
  const { home, jobId } = setupLarionHome(t, { withSalaryLimit: false });

  const noConfirm = runCli(home, ['job', 'approve', jobId, '--profile', 'ai-eng', '--accept-skill', 'langgraph', '--accept-rule', 'hybrid-fulltime-pay:employment', '--accept-rule', 'hybrid-fulltime-pay:minPay', '--accept-rule', 'short-contract-remote:matcher']);
  assert.notEqual(noConfirm.status, 0);
  assert.match(noConfirm.stderr, /--confirmed/);

  const viaStdin = runCli(home, ['job', 'approve', jobId, '--confirmed'], {
    input: JSON.stringify({
      profileId: 'ai-eng',
      acceptedSkills: ['langgraph'],
      acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'short-contract-remote:matcher'],
    }),
  });
  assert.equal(viaStdin.status, 0, viaStdin.stderr);
  const parsed = JSON.parse(viaStdin.stdout);
  assert.equal(parsed.approved, true);

  const showRes = runCli(home, ['job', 'approve', 'show', jobId]);
  assert.equal(showRes.status, 0, showRes.stderr);
  assert.equal(JSON.parse(showRes.stdout).valid, true);

  const rmRes = runCli(home, ['job', 'approve', 'remove', jobId]);
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.equal(JSON.parse(rmRes.stdout).removed, true);
});

test('3. Narrow scope, drift invalidation (description, skill, rule, CV/PDF, auto-PDF timing), and removal stop every stage', (t) => {
  const { home, jobId, pdfName } = setupLarionHome(t, { withSalaryLimit: true });

  // Missing one skill or missing one rule or extra unknown skill/rule or missing --confirmed all fail
  assert.throws(
    () => approveJobGaps(home, jobId, {
      profileId: 'ai-eng',
      acceptedSkills: ['langgraph'],
      acceptedRules: ['hybrid-fulltime-pay:employment'],
      confirmed: true,
      now: NOW,
      timeZone: TZ,
    }),
    /unaccepted/i,
  );
  assert.throws(
    () => approveJobGaps(home, jobId, {
      profileId: 'ai-eng',
      acceptedSkills: [],
      acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher'],
      confirmed: true,
      now: NOW,
      timeZone: TZ,
    }),
    /langgraph/i,
  );
  assert.throws(
    () => approveJobGaps(home, jobId, {
      profileId: 'ai-eng',
      acceptedSkills: ['langgraph', 'rust'],
      acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher'],
      confirmed: true,
      now: NOW,
      timeZone: TZ,
    }),
    /not in .* current missing must-haves/i,
  );
  assert.throws(
    () => approveJobGaps(home, jobId, {
      profileId: 'ai-eng',
      acceptedSkills: ['langgraph'],
      acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher', 'nonexistent:rule'],
      confirmed: true,
      now: NOW,
      timeZone: TZ,
    }),
    /not acceptable unknown/i,
  );

  // Approve and prepare properly
  const approved = approveJobGaps(home, jobId, {
    profileId: 'ai-eng',
    acceptedSkills: ['langgraph'],
    acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher'],
    confirmed: true,
    now: NOW,
    timeZone: TZ,
  });
  selectJobs(home, [jobId], 'ai-eng', { now: NOW });
  const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
  assert.equal(prep.ready, true);
  const browserFactory = makeFakeLinkedInFactory(prep.pdf.name);
  const fillRes = fillApply(home, jobId, { now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0, sleep: () => {}, linkedinBrowserFactory: browserFactory });
  assert.equal(fillRes.outcome, 'review');

  const checkAllStagesStopped = () => {
    assert.throws(() => selectJobs(home, [jobId], 'ai-eng', { now: NOW }), UserError);
    assert.throws(
      () => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }),
      UserError,
    );
    assert.throws(
      () => beginSubmit(home, { jobId, planSha256: prep.planSha256, screenSha256: fillRes.screenSha256, account: { email: 'alex@example.com' }, now: NOW, timeZone: TZ }),
      UserError,
    );
    releaseApplyLock(home, jobId);
    const prepAfter = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(prepAfter.ready, false);
  };

  // Drift case A: new missing must-have skill in updated description (keep original plan on disk for fill/send test via saving copy)
  const originalPlanPath = join(submissionDir(home, jobId), 'plan.json');
  const originalPlanRaw = readFileSync(originalPlanPath);
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[jobId], `${LARION_DESCRIPTION}\n- Must have Kubernetes`, { source: 'detail-page', now: NOW });
  });
  assert.throws(() => selectJobs(home, [jobId], 'ai-eng', { now: NOW }), UserError);
  assert.throws(() => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }), UserError);

  // Restore original description & plan, then test Drift case B: rule threshold change
  writePrivateJson(originalPlanPath, JSON.parse(originalPlanRaw.toString('utf8')));
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[jobId], LARION_DESCRIPTION, { source: 'detail-page', now: NOW });
  });
  installPriorities(home, PRIORITIES_V2_RULES.replace('50M VND/month', '60M VND/month'), { now: NOW });
  assert.throws(() => selectJobs(home, [jobId], 'ai-eng', { now: NOW }), UserError);
  assert.throws(() => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }), UserError);

  // Restore priorities & plan, then test Drift case C: description change (even without new tags)
  installPriorities(home, PRIORITIES_V2_RULES, { now: NOW });
  writePrivateJson(originalPlanPath, JSON.parse(originalPlanRaw.toString('utf8')));
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[jobId], `${LARION_DESCRIPTION}\nGreat benefits.`, { source: 'detail-page', now: NOW });
  });
  assert.throws(() => selectJobs(home, [jobId], 'ai-eng', { now: NOW }), UserError);
  assert.throws(() => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }), UserError);

  // Restore description & plan, then test Drift case D: CV PDF change
  updateDocument(home, 'jobs', (doc) => {
    writeJobDescription(home, doc.jobs[jobId], LARION_DESCRIPTION, { source: 'detail-page', now: NOW });
  });
  writePrivateJson(originalPlanPath, JSON.parse(originalPlanRaw.toString('utf8')));
  writeFileSync(join(home, 'pdfs', pdfName), '%PDF-1.4\n%modified\n%%EOF\n', { mode: 0o600 });
  assert.throws(() => selectJobs(home, [jobId], 'ai-eng', { now: NOW }), UserError);
  assert.throws(() => loadContext(home, jobId, { now: NOW, timeZone: TZ, requireLock: false }), UserError);

  // Restore PDF & plan, then test removal + beginSubmit burn + prepareApply unready
  writeFileSync(join(home, 'pdfs', pdfName), '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', { mode: 0o600 });
  writePrivateJson(originalPlanPath, JSON.parse(originalPlanRaw.toString('utf8')));
  assert.equal(showJobGapApproval(home, jobId, { now: NOW, timeZone: TZ }).valid, true);
  assert.equal(removeJobGapApproval(home, jobId, { now: NOW }).removed, true);
  checkAllStagesStopped();

  // Auto-PDF null -> <sha256> rule: allowed when <= approvedAt, rejected when newer
  const { home: autoHome, jobId: autoJobId } = setupLarionHome(t, { withSalaryLimit: false });
  updateDocument(autoHome, 'profiles', (doc) => {
    const p = useAutoPdf(doc, 'ai-eng');
    p.cvUpdatedAt = '2026-12-25T09:00:00.000Z';
  });
  approveJobGaps(autoHome, autoJobId, {
    profileId: 'ai-eng',
    acceptedSkills: ['langgraph'],
    acceptedRules: ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'short-contract-remote:matcher'],
    confirmed: true,
    now: NOW,
    timeZone: TZ,
  });
  mkdirSync(join(autoHome, 'pdfs', 'auto'), { recursive: true, mode: 0o700 });
  const autoPdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  const autoPdfSha = createHash('sha256').update(autoPdfBuf).digest('hex');
  writeFileSync(join(autoHome, 'pdfs', 'auto', 'cv-ai-1.pdf'), autoPdfBuf);
  writeFileSync(join(autoHome, 'pdfs', 'auto', 'cv-ai-1.json'), JSON.stringify({
    cvId: 'cv-ai-1',
    cvUpdatedAt: '2026-12-25T09:00:00.000Z',
    generatedAt: '2026-12-25T10:05:00.000Z',
    sha256: autoPdfSha,
    pages: 1,
  }));
  assert.equal(showJobGapApproval(autoHome, autoJobId, { now: NOW, timeZone: TZ }).valid, true);

  // Newer generated pdf timestamp invalidates it
  writeFileSync(join(autoHome, 'pdfs', 'auto', 'cv-ai-1.json'), JSON.stringify({
    cvId: 'cv-ai-1',
    cvUpdatedAt: '2026-12-25T11:00:00.000Z',
    generatedAt: '2026-12-25T11:05:00.000Z',
    sha256: autoPdfSha,
    pages: 1,
  }));
  assert.equal(showJobGapApproval(autoHome, autoJobId, { now: NOW, timeZone: TZ }).valid, false);
});

test('4. Hard blocks can never be accepted or bypassed', (t) => {
  const allRules = ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'short-contract-remote:matcher'];

  // 4a. Definite rule failure (40M < 50M)
  {
    const { home, jobId } = setupLarionHome(t, {
      description: 'Role: AI Engineer\nSalary: 40M VND/month\nRequirements:\n- Must have Python, LLM, RAG, LangGraph, SQL, Docker, AWS',
    });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: ['hybrid-fulltime-pay:employment', 'short-contract-remote:matcher'], confirmed: true, now: NOW, timeZone: TZ }),
      /50,000,000|does not meet/i,
    );
  }

  // 4b. Onsite job even when firmLimits.workType is false
  {
    const { home, jobId } = setupLarionHome(t, { workType: 'onsite' });
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].search.firmLimits.workType = false;
    });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: ['short-contract-remote:matcher'], confirmed: true, now: NOW, timeZone: TZ }),
      /onsite/i,
    );
  }

  // 4c. Work permission / visa sponsorship, citizenship, residency, clearance blocks
  const complianceLines = [
    ['Work authorization required in the United States without sponsorship.', /work permission|citizenship|residency/i],
    ['U.S. citizenship required for this role.', /work permission|citizenship|residency/i],
    ['Candidates must reside in Germany.', /work permission|citizenship|residency/i],
    ['Active security clearance required.', /clearance/i],
  ];
  for (const [line, pattern] of complianceLines) {
    const { home, jobId } = setupLarionHome(t, {
      description: `${LARION_DESCRIPTION}\n- ${line}`,
    });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ }),
      pattern,
    );
  }

  // 4d. Clearance still blocked even when workRightCountries is set, and workRights fail/unknown blocked too; optional clearance NOT blocked
  {
    const { home, jobId } = setupLarionHome(t, {
      description: `${LARION_DESCRIPTION}\n- Active security clearance required.`,
    });
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].search.workRightCountries = ['VN'];
    });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ }),
      /clearance/i,
    );
  }
  {
    const { home, jobId } = setupLarionHome(t, {
      description: `${LARION_DESCRIPTION}\n- Candidates must be based in Singapore.`,
    });
    updateDocument(home, 'profiles', (doc) => {
      doc.profiles[0].search.workRightCountries = ['VN'];
    });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ }),
      /Singapore|based in/i,
    );
  }
  {
    const { home, jobId } = setupLarionHome(t, {
      description: `${LARION_DESCRIPTION}\n- Security clearance is not required.`,
    });
    const ok = approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });
    assert.equal(ok.approved, true);
  }

  // 4e. Closed and applied jobs refused
  for (const badStatus of ['closed', 'applied']) {
    const { home, jobId } = setupLarionHome(t, { status: badStatus });
    assert.throws(
      () => approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ }),
      new RegExp(badStatus, 'i'),
    );
  }

  // 4f. Daily cap and LinkedIn stop still block even with valid gapApproval
  {
    const { home, jobId } = setupLarionHome(t);
    approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });
    selectJobs(home, [jobId], 'ai-eng', { now: NOW });
    updateDocument(home, 'config', (config) => {
      setDailyCap(config, 1, true, NOW);
    });
    updateDocument(home, 'applications', (apps) => {
      apps.applications.push({
        jobId: 'greenhouse:other',
        source: 'greenhouse',
        company: 'OtherCo',
        mode: 'assisted',
        submittedAt: NOW,
        localDate: '2026-12-25',
      });
    });
    const otherSitePrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(otherSitePrep.gates.find((g) => g.gate === 'limits').ok, true);
    updateDocument(home, 'applications', (apps) => {
      apps.applications.push({
        jobId: 'linkedin:other',
        source: 'linkedin',
        company: 'AnotherCo',
        mode: 'assisted',
        submittedAt: NOW,
        localDate: '2026-12-25',
      });
    });
    const capPrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(capPrep.ready, false);
    assert.equal(capPrep.gates.find((g) => g.gate === 'limits').ok, false);
  }
  {
    const { home, jobId } = setupLarionHome(t);
    approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });
    selectJobs(home, [jobId], 'ai-eng', { now: NOW });
    updateDocument(home, 'config', (config) => {
      config.apply.linkedinOff = { reason: 'authwall', at: NOW };
    });
    const liPrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(liPrep.ready, false);
    assert.equal(liPrep.gates.find((g) => g.gate === 'source').ok, false);
  }
});

test('5. Watched runs only: autopilot, daily scheduled run, and remote inbox all refuse explicit approval and ignore stored approval', (t) => {
  const allRules = ['hybrid-fulltime-pay:employment', 'hybrid-fulltime-pay:minPay', 'salary', 'short-contract-remote:matcher'];

  // 5a. Autopilot
  {
    const { home, jobId } = setupLarionHome(t, { withSalaryLimit: true });
    updateDocument(home, 'config', (config) => {
      enableUnattended(config, true, NOW);
      enableAutopilot(config, true, NOW);
    });
    approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });

    assert.throws(
      () => selectJobs(home, [jobId], 'ai-eng', { now: NOW, unattended: true, allowGapApproval: true }),
      /watched runs/i,
    );
    assert.throws(
      () => selectJobs(home, [jobId], 'ai-eng', { now: NOW, unattended: true }),
      /Missing must-have skills: langgraph/,
    );

    const shortlisted = shortlistAutopilot(home, { now: NOW, timeZone: TZ });
    assert.equal(shortlisted.selected.some((item) => item.jobId === jobId), false);
    const previewed = previewAutopilot(home, { now: NOW, timeZone: TZ });
    assert.equal(previewed.wouldAttempt.some((item) => item.jobId === jobId), false);
    assert.equal(previewed.heldForReview.some((item) => item.jobId === jobId), true);

    // Force potential and verify prepareApply(--unattended) ignores stored approval
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].status = 'potential';
      doc.jobs[jobId].selectedProfileId = 'ai-eng';
    });
    assert.throws(
      () => prepareApply(home, jobId, { now: NOW, timeZone: TZ, unattended: true, allowGapApproval: true }),
      /watched runs/i,
    );
    const autoPrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ, unattended: true });
    assert.equal(autoPrep.ready, false);
    assert.equal(autoPrep.gapApproval, undefined);
    assert.equal(autoPrep.gates.find((g) => g.gate === 'cv').ok, false);
    assert.equal(autoPrep.gates.find((g) => g.gate === 'firm-limits').ok, false);
  }

  // 5b. Daily scheduled run (schedule-guard.mjs + CV_APPLY_SCHEDULED_RUN=1)
  {
    const { home, jobId } = setupLarionHome(t, { withSalaryLimit: true });
    approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });
    selectJobs(home, [jobId], 'ai-eng', { now: NOW });

    const paths = { scriptPath: cliPath, nodePath: process.execPath };
    for (const cmd of [
      `node ${cliPath} job approve ${jobId} --profile ai-eng --accept-skill langgraph --confirmed`,
      `node ${cliPath} job select ${jobId} --profile ai-eng --allow-gap-approval`,
      `node ${cliPath} apply prepare ${jobId} --allow-gap-approval`,
    ]) {
      const hookRes = decideToolUse({ tool_name: 'Bash', tool_input: { command: cmd } }, paths);
      assert.equal(hookRes.decision, 'deny', `Expected deny for ${cmd}`);
    }
    assert.throws(() => checkScheduledCommand(['job', 'approve', jobId], { profile: ['ai-eng'], 'accept-skill': ['langgraph'], confirmed: true }), UserError);
    assert.throws(() => checkScheduledCommand(['apply', 'prepare', jobId], { 'allow-gap-approval': true }), UserError);

    const cliScheduledApprove = runCli(home, ['job', 'approve', jobId, '--profile', 'ai-eng', '--accept-skill', 'langgraph', '--confirmed'], { env: { CV_APPLY_SCHEDULED_RUN: '1' } });
    assert.notEqual(cliScheduledApprove.status, 0);

    const cliScheduledPrep = runCli(home, ['apply', 'prepare', jobId], { env: { CV_APPLY_SCHEDULED_RUN: '1' } });
    assert.equal(cliScheduledPrep.status, 0, cliScheduledPrep.stderr);
    const scheduledPlan = JSON.parse(cliScheduledPrep.stdout);
    assert.equal(scheduledPlan.ready, false);
    assert.equal(scheduledPlan.gapApproval, undefined);

    // Prepare a watched gap-approved plan (even with unread LinkedIn form) and confirm scheduled fill & send both refuse it
    const watchedPrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(watchedPrep.ready, true);
    assert.ok(watchedPrep.gapApproval);
    writePrivateJson(join(submissionDir(home, jobId), 'plan.json'), {
      ...JSON.parse(readFileSync(join(submissionDir(home, jobId), 'plan.json'), 'utf8')),
      form: { ...watchedPrep.form, progress: 'unread' },
    });
    assert.throws(() => assertScheduledFill(home, jobId), /gap approval/i);
    assert.throws(() => assertScheduledSend(home, jobId, {}), /gap approval/i);
  }

  // 5c. Remote sending of approved inbox jobs
  {
    const { home, jobId } = setupLarionHome(t, { withSalaryLimit: true });
    updateDocument(home, 'config', (config) => {
      enableInboxRemoteSend(config, true, NOW);
    });
    approveJobGaps(home, jobId, { profileId: 'ai-eng', acceptedSkills: ['langgraph'], acceptedRules: allRules, confirmed: true, now: NOW, timeZone: TZ });
    selectJobs(home, [jobId], 'ai-eng', { now: NOW });

    const listCvs = { account: { email: 'alex@example.com' } };
    const verified = verifyInboxApproval(home, jobId, {
      listCvs,
      detail: {
        account: { email: 'alex@example.com' },
        job: {
          id: 'app-inbox-1',
          externalJobKey: jobId,
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          jobTitle: 'AI Engineer',
          company: 'LARION',
          jobUrl: 'https://www.linkedin.com/jobs/view/4504678668/',
          workType: 'hybrid',
          description: LARION_DESCRIPTION,
          cvId: 'cv-ai-1',
          cvHasData: true,
          cvVersion: 1,
          cvCurrentVersion: 1,
          selectedAnswerIds: [],
          selectedAnswers: [],
        },
      },
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(verified.valid, false);
    assert.equal(verified.driftReasons.includes('cv-gate-failed'), true);

    // Even with a verifiedApproval seeded in inbox.json, prepareApply({ inboxRemote: true }) refuses allowGapApproval and ignores stored gapApproval
    writeInboxDoc(home, {
      schemaVersion: 1,
      entries: {
        [`alex@example.com::${jobId}`]: {
          applicationId: 'app-inbox-1',
          inboxState: 'approved',
          inboxRevision: 'rev-1',
          verifiedApproval: {
            accountEmail: 'alex@example.com',
            applicationId: 'app-inbox-1',
            revision: 'rev-1',
            cvId: 'cv-ai-1',
            jobUrl: 'https://www.linkedin.com/jobs/view/4504678668/',
            materialHash: 'h1',
          },
        },
      },
    });
    assert.throws(
      () => prepareApply(home, jobId, { now: NOW, timeZone: TZ, inboxRemote: true, allowGapApproval: true }),
      /watched runs/i,
    );
    const remotePrep = prepareApply(home, jobId, { now: NOW, timeZone: TZ, inboxRemote: true });
    assert.equal(remotePrep.ready, false);
    assert.equal(remotePrep.gapApproval, undefined);
    assert.equal(remotePrep.gates.find((g) => g.gate === 'cv').ok, false);
    assert.equal(remotePrep.gates.find((g) => g.gate === 'firm-limits').ok, false);
  }
});
