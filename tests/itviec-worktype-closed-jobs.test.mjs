import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, markJobClosed, selectJobs, setJobWorkType } from '../scripts/lib/applications.mjs';
import { addHold, evaluateGates, evaluateSharedGates, prepareApply, readyApply } from '../scripts/lib/apply.mjs';
import { fillApply, sendApply } from '../scripts/lib/apply-run.mjs';
import { previewAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { showJob } from '../scripts/lib/descriptions.mjs';
import { saveDescriptionReads } from '../scripts/lib/discover.mjs';
import { evaluateFirmLimits } from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { applyItviecAttended } from '../scripts/lib/itviec-apply.mjs';
import { readItviecAttended } from '../scripts/lib/itviec-reader.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { parseLinkedInRead } from '../scripts/lib/linkedin-apply.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { evaluatePresence } from '../scripts/lib/presence.mjs';
import { answerQuestion, loadForm, saveForm } from '../scripts/lib/questions.mjs';
import { decideToolUse } from '../scripts/lib/schedule-guard.mjs';
import { enableApply, enableAutopilot, enableSource, enableUnattended, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { hashId } from '../scripts/lib/sources.mjs';
import { initHome, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';
import { parseItviecJobPage } from '../scripts/lib/vn-boards.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const linkedinEasyApplyRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-15T10:00:00.000Z';
const LATER = '2026-12-15T12:00:00.000Z';
const EVEN_LATER = '2026-12-15T14:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const ACCOUNT_EMAIL = 'alex@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL }, cvs: [{ id: 'cv-backend', title: 'Backend CV' }] };
const CLEAN_PDF = buildPdf(['Minh Tran Backend Node.js TypeScript PostgreSQL AWS 5 years experience']);
const TAGS = ['nodejs', 'typescript', 'postgresql', 'aws'];
const LONG_DESC = 'Build scalable Node.js and TypeScript backend services for distributed fintech payments in Ho Chi Minh City with PostgreSQL and AWS.';
const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-wt-closed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, { input = undefined, envExtra = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', TZ: 'UTC', ...envExtra },
    input,
    encoding: 'utf8',
  });
}

function setupWorld(t, { minSalary = { amount: 50_000_000, currency: 'VND', period: 'month' }, workTypes = ['hybrid', 'remote'] } = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableSource(config, 'itviec', NOW);
    config.sources.itviec.readerRiskAcceptedAt = NOW;
    config.sources.itviec.applyRiskAcceptedAt = NOW;
    enableApply(config, 'linkedin', true, NOW);
    enableApply(config, 'greenhouse', true, NOW);
    config.autoSubmit = { dailyCap: 5, riskAcceptedAt: NOW };
    setApplicant(config, {
      firstName: 'Alex',
      lastName: 'Example',
      email: ACCOUNT_EMAIL,
      phone: '+84 123 456 789',
      location: 'Ho Chi Minh City, Vietnam',
      currentCompany: 'Saigon Labs',
      links: [{ label: 'GitHub', url: 'https://github.com/minhtran' }],
      cvId: 'cv-backend',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend Node.js roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: TAGS,
      search: {
        keywords: ['NodeJS'],
        locations: ['Ho Chi Minh City'],
        workTypes,
        workRightCountries: ['VN'],
        minSalary: minSalary ?? undefined,
        ...(minSalary ? { firmLimits: { salary: true, workType: true } } : {}),
        postedWithin: 'week',
      },
    }, NOW);
    writeFileSync(join(home, 'pdfs/backend.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/backend.pdf' };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  return home;
}

function seedDecision(home, jobId, { profileId = 'backend', cvId = 'cv-backend', status = 'potential' } = {}) {
  updateDocument(home, 'jobs', (doc) => {
    const job = doc.jobs[jobId];
    const profilesDoc = readDocument(home, 'profiles');
    job.cvDecision = buildCvDecisionRecord(
      home,
      profilesDoc,
      job,
      {
        action: 'use',
        cvId,
        profileId,
        overlapPercent: 90,
        jobTags: TAGS,
        jobTagSource: 'input',
        matchedTags: TAGS,
        matchedSkills: TAGS,
        missingTags: [],
        missingSkills: [],
        fitSummary: 'Strong match',
      },
      NOW,
    );
    if (status === 'potential') {
      job.status = 'potential';
      job.selectedProfileId = profileId;
    }
  });
}

function splitLinkedInStates(raw) {
  const parts = raw.split(/<!-- state: (\w+) -->/);
  const out = {};
  for (let i = 1; i < parts.length; i += 2) {
    out[parts[i]] = parts[i + 1].trim();
  }
  return out;
}

const linkedinStates = splitLinkedInStates(linkedinEasyApplyRaw);

function tagLinkedInRefs(html) {
  let n = 0;
  const refs = [];
  const tagged = html.replace(/<(input|select|textarea|button|a)(\s[^>]*?)?>/gi, (full, tagName, attrPart = '') => {
    if (tagName.toLowerCase() === 'a' && !/\bhref\s*=/.test(attrPart)) return full;
    n += 1;
    const ref = String(n);
    const attrs = {};
    for (const m of attrPart.matchAll(/([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    const textMatch = new RegExp(`^<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i').exec(html.slice(html.indexOf(full)));
    const innerText = textMatch ? textMatch[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', name: attrs.name ?? '', attrs, innerText });
    return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
  });
  return { html: tagged, refs };
}

function makeFakeLinkedInBrowser(hooks = {}) {
  const log = [];
  let step = 'job-page';
  let uploaded = false;
  let uploadHookInstalled = false;
  let targets = 0;
  let currentRefs = [];
  const inputValues = new Map();
  const checkedState = new Map([
    ['_r_1a_', true],
    ['_r_1e_', false],
    ['_r_59_', true],
    ['_r_5b_', false],
    ['_r_5g_', true],
  ]);
  const selectedState = new Map([
    ['_r_11_', [ACCOUNT_EMAIL]],
    ['_r_13_', ['Vietnam (+84)']],
  ]);
  const order = ['contact', 'resume', 'questions', 'review'];

  const factory = ({ page, pdf }) => {
    let clicked = false;
    return {
      resetProfile: () => log.push({ op: 'resetProfile' }),
      removeProfile: () => log.push({ op: 'removeProfile' }),
      close: () => log.push({ op: 'close' }),
      open: () => log.push({ op: 'open' }),
      pageState: () => ({ state: 'ok', reason: 'Signed in', url: page.url }),
      checkConnection: () => ({ ok: true, status: 200 }),
      read: () => {
        let dialogHtml = step === 'job-page' || step === 'discard' || step === 'sent' ? null : linkedinStates[step];
        if (step === 'resume' && uploaded && pdf?.name) {
          const slot = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
          const row = `<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>${pdf.name}</span></p><p>12/12/2026</p></div></div><div><div aria-label="${pdf.name}"><input id="_r_uploaded_" aria-label="${pdf.name}" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div></div>`;
          dialogHtml = dialogHtml.replace(slot, row);
          checkedState.set('_r_1a_', false);
          checkedState.set('_r_uploaded_', true);
        }
        if (step === 'review' && uploaded && pdf?.name) {
          dialogHtml = dialogHtml.replace('Alex_Example_Resume.pdf', pdf.name);
        }
        const taggedDialog = dialogHtml ? tagLinkedInRefs(dialogHtml) : { html: null, refs: [] };
        currentRefs = taggedDialog.refs;
        const readState = taggedDialog.refs.map((r) => {
          const type = (r.attrs.type ?? (r.tag === 'input' ? 'text' : r.tag)).toLowerCase();
          return {
            ref: r.ref,
            tag: r.tag,
            type,
            id: r.id,
            value: inputValues.has(r.id) ? inputValues.get(r.id) : (r.tag === 'button' || r.tag === 'a' || type === 'file' ? '' : (r.attrs.value ?? '')),
            checked: checkedState.has(r.id) ? checkedState.get(r.id) : 'checked' in r.attrs,
            selected: selectedState.has(r.id) ? selectedState.get(r.id) : [],
            disabled: false,
            visible: true,
          };
        });
        const alerts = typeof hooks.alerts === 'function' ? hooks.alerts({ step }) : (hooks.alerts ?? []);
        return parseLinkedInRead({
          url: page.url,
          title: 'Senior Engineer | LinkedIn',
          easyApply: taggedDialog.html,
          otherDialogs: [],
          state: readState,
          applyButton: step === 'job-page' ? { count: 1, ref: '100' } : { count: 0, ref: '' },
          topText: hooks.topText ?? '',
          alerts,
          toasts: [],
          iframes: [],
          sensitiveInputs: 0,
        });
      },
      press: (ref, action) => {
        log.push({ op: 'press', ref, action });
        if (action === 'open') step = order[0];
        else if (action === 'advance') {
          const idx = order.indexOf(step);
          if (idx >= 0 && idx < order.length - 1) step = order[idx + 1];
        } else if (action === 'upload-button') targets = uploadHookInstalled ? 1 : 0;
        else if (action === 'dismiss') step = 'discard';
        else if (action === 'discard') step = 'job-page';
      },
      fill: (ref, text) => {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) inputValues.set(entry.id, text);
      },
      select: (ref, label) => {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) selectedState.set(entry.id, [label]);
      },
      check: (ref) => {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) checkedState.set(entry.id, true);
      },
      uncheck: (ref) => {
        const entry = currentRefs.find((r) => r.ref === ref);
        if (entry?.id) checkedState.set(entry.id, false);
      },
      installUploadHook: () => {
        uploadHookInstalled = true;
      },
      uploadTargets: () => targets,
      upload: () => {
        uploaded = true;
      },
      submit: () => {
        clicked = true;
        step = 'sent';
      },
      wasClicked: () => clicked,
      screenshot: (p) => writeFileSync(p, 'png'),
      reviewShots: (dir) => {
        writeFileSync(join(dir, 'review-1.png'), 'png', { mode: 0o600 });
        return ['review-1.png'];
      },
      stopShot: () => {},
      wait: () => {},
      discardAndClose: () => {
        log.push({ op: 'discardAndClose' });
        step = 'job-page';
      },
    };
  };
  return { factory, log };
}

test('F41: ITviec detail page states Hybrid while card omits workType, passes worktype gate, and enforces pay/contract rules', async (t) => {
  // 1a. Same-run search via readItviecAttended: card workType "not-shown", detail workType "hybrid"
  const homeSearch = setupWorld(t);
  const jobUrl = 'https://itviec.com/it-jobs/senior-nodejs-engineer-7001';
  const readSearch = await readItviecAttended(homeSearch, {
    live: true,
    search: 'NodeJS',
    now: NOW,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
      listTitle: 'NodeJS jobs | ITviec',
      jobs: [{
        url: jobUrl,
        title: 'Senior NodeJS Engineer',
        company: 'Saigon Fintech',
        location: 'Ho Chi Minh City',
        workType: 'not-shown',
        salary: '60,000,000 VND/month',
      }],
      details: [{
        url: jobUrl,
        title: 'Senior NodeJS Engineer',
        company: 'Saigon Fintech',
        location: 'Ho Chi Minh City',
        workType: 'hybrid',
        salary: '60,000,000 VND/month',
        pageTitle: 'Senior NodeJS Engineer - Saigon Fintech',
        description: LONG_DESC,
      }],
    }),
  });
  const savedSearchId = readSearch.result.jobIds[0];
  const savedSearch = readDocument(homeSearch, 'jobs').jobs[savedSearchId];
  assert.equal(savedSearch.workType, 'hybrid');
  assert.equal(savedSearch.workTypeOrigin, 'page');
  assert.equal(savedSearch.workTypePageValue, 'hybrid');
  assert.equal(savedSearch.workTypeConflict, undefined);

  seedDecision(homeSearch, savedSearch.id);
  const gatesPass = evaluateSharedGates({
    home: homeSearch,
    config: readDocument(homeSearch, 'config'),
    profilesDoc: readDocument(homeSearch, 'profiles'),
    jobsDoc: readDocument(homeSearch, 'jobs'),
    appsDoc: readDocument(homeSearch, 'applications'),
    pendingDoc: readOptionalDocument(homeSearch, 'pending'),
    job: readDocument(homeSearch, 'jobs').jobs[savedSearch.id],
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(gatesPass.workTypeGate.ok, true);
  assert.equal(gatesPass.firmLimitsGate.ok, true);

  let launched = false;
  await applyItviecAttended(homeSearch, savedSearch.id, {
    live: true,
    acceptRisk: true,
    account: LIVE_ACCOUNT,
    now: NOW,
    env: {},
    platform: 'darwin',
    execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
    hostCheck: () => ({ ok: true }),
    launchTerminal: async () => {
      launched = true;
      return { outcome: 'stopped', stopReason: 'test complete' };
    },
  });
  assert.equal(launched, true);

  // 1b. Follow-up --url read enriches an existing card saved without workType; <= 50M fails on pay (not unknown work type)
  const homeUrl = setupWorld(t);
  const lowPayUrl = 'https://itviec.com/it-jobs/backend-nodejs-7002';
  const addedLowPay = addManualJob(homeUrl, {
    url: lowPayUrl,
    title: 'Backend NodeJS Engineer',
    company: 'Delta Tech',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '35,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  await readItviecAttended(homeUrl, {
    live: true,
    url: lowPayUrl,
    now: LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      job: {
        url: lowPayUrl,
        title: 'Backend NodeJS Engineer',
        company: 'Delta Tech',
        location: 'Ho Chi Minh City',
        workType: 'hybrid',
        salary: '35,000,000 VND/month',
        pageTitle: 'Backend NodeJS Engineer - Delta Tech',
        description: LONG_DESC,
      },
    }),
  });
  const savedLowPay = readDocument(homeUrl, 'jobs').jobs[addedLowPay.id];
  assert.equal(savedLowPay.workType, 'hybrid');
  assert.equal(savedLowPay.workTypeOrigin, 'page');
  assert.equal(savedLowPay.workTypePageValue, 'hybrid');
  seedDecision(homeUrl, savedLowPay.id);
  const gatesLowPay = evaluateSharedGates({
    home: homeUrl,
    config: readDocument(homeUrl, 'config'),
    profilesDoc: readDocument(homeUrl, 'profiles'),
    jobsDoc: readDocument(homeUrl, 'jobs'),
    appsDoc: readDocument(homeUrl, 'applications'),
    pendingDoc: readOptionalDocument(homeUrl, 'pending'),
    job: readDocument(homeUrl, 'jobs').jobs[savedLowPay.id],
    now: LATER,
    timeZone: TZ,
  });
  assert.equal(gatesLowPay.workTypeGate.ok, true);
  assert.equal(gatesLowPay.firmLimitsGate.ok, false);
  assert.match(gatesLowPay.firmLimitsGate.reason, /50,000,000|salary|pay/i);

  // 1c. parseItviecJobPage extracts SVG-wrapped Hybrid badge and saveDescriptionReads marks workTypeOrigin: "page"
  const html = `
    <html><head><title>Senior NodeJS Engineer | ITviec</title></head><body>
      <h1>Senior NodeJS Engineer</h1>
      <div class="job-details__overview">
        <div class="svg-icon">
          <span><svg viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg> Hybrid</span>
        </div>
        <div>Ho Chi Minh</div>
      </div>
      <div class="job-details__paragraph">
        <h2>Job description</h2>
        <p>${LONG_DESC}</p>
      </div>
    </body></html>`;
  const svgSourceId = hashId('svg-hybrid-7003');
  const parsed = parseItviecJobPage(html, { finalUrl: 'https://itviec.com/it-jobs/svg-hybrid-7003', expectedSourceId: svgSourceId });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.workType, 'hybrid');

  const homeDisc = setupWorld(t);
  updateDocument(homeDisc, 'jobs', (doc) => {
    mergeJobs(doc, [{
      profileId: 'backend',
      card: {
        id: svgSourceId,
        source: 'itviec',
        url: 'https://itviec.com/it-jobs/svg-hybrid-7003',
        title: 'Senior NodeJS Engineer',
        company: 'SVG Co',
        location: 'Ho Chi Minh City',
        workType: null,
        postedAt: null,
        easyApply: null,
      },
    }], { now: NOW });
  });
  saveDescriptionReads(homeDisc, {
    textsBySource: new Map([['itviec', new Map([[`itviec:${svgSourceId}`, parsed.description]])]]),
    details: new Map([[`itviec:${svgSourceId}`, { workType: parsed.workType, workTypeOrigin: 'page' }]]),
    failed: new Set(),
    now: LATER,
  });
  const savedSvg = readDocument(homeDisc, 'jobs').jobs[`itviec:${svgSourceId}`];
  assert.equal(savedSvg.workType, 'hybrid');
  assert.equal(savedSvg.workTypeOrigin, 'page');
  assert.equal(savedSvg.workTypePageValue, 'hybrid');
});

test('F41: ITviec detail page overrides card workType without conflict and subsequent cards never overwrite page value', async (t) => {
  const home = setupWorld(t);
  const jobUrl = 'https://itviec.com/it-jobs/platform-engineer-7010';
  const readOverride = await readItviecAttended(home, {
    live: true,
    search: 'NodeJS',
    now: NOW,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
      listTitle: 'NodeJS jobs | ITviec',
      jobs: [{
        url: jobUrl,
        title: 'Platform Engineer',
        company: 'Mekong Systems',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
      }],
      details: [{
        url: jobUrl,
        title: 'Platform Engineer',
        company: 'Mekong Systems',
        location: 'Ho Chi Minh City',
        workType: 'hybrid',
        salary: '65,000,000 VND/month',
        pageTitle: 'Platform Engineer - Mekong Systems',
        description: LONG_DESC,
      }],
    }),
  });
  const overrideJobId = readOverride.result.jobIds[0];
  const afterDetail = readDocument(home, 'jobs').jobs[overrideJobId];
  assert.equal(afterDetail.workType, 'hybrid');
  assert.equal(afterDetail.workTypeOrigin, 'page');
  assert.equal(afterDetail.workTypePageValue, 'hybrid');
  assert.equal(afterDetail.workTypeConflict, undefined);

  // Subsequent list card saying "onsite" must NOT overwrite detail-page "hybrid"
  await readItviecAttended(home, {
    live: true,
    search: 'NodeJS',
    now: LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
      listTitle: 'NodeJS jobs | ITviec',
      jobs: [{
        url: jobUrl,
        title: 'Platform Engineer',
        company: 'Mekong Systems',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
      }],
      details: [],
    }),
  });
  const afterCard = readDocument(home, 'jobs').jobs[overrideJobId];
  assert.equal(afterCard.workType, 'hybrid');
  assert.equal(afterCard.workTypeOrigin, 'page');
  assert.equal(afterCard.workTypeConflict, undefined);
});

test('F41: truly unstated workType remains refused everywhere and names job work-type --confirmed command', async (t) => {
  const home = setupWorld(t);
  const jobUrl = 'https://itviec.com/it-jobs/unstated-worktype-7020';
  const addedUnstated = addManualJob(home, {
    url: jobUrl,
    title: 'Senior NodeJS Engineer',
    company: 'Mystery Co',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '65,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  const jobId = addedUnstated.id;
  seedDecision(home, jobId);

  const gates = evaluateSharedGates({
    home,
    config: readDocument(home, 'config'),
    profilesDoc: readDocument(home, 'profiles'),
    jobsDoc: readDocument(home, 'jobs'),
    appsDoc: readDocument(home, 'applications'),
    pendingDoc: readOptionalDocument(home, 'pending'),
    job: readDocument(home, 'jobs').jobs[jobId],
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(gates.workTypeGate.ok, false);
  assert.match(gates.workTypeGate.reason, new RegExp(`job work-type ${jobId} <onsite\\|hybrid\\|remote> --confirmed`));

  await assert.rejects(
    () => applyItviecAttended(home, jobId, {
      live: true,
      acceptRisk: true,
      account: LIVE_ACCOUNT,
      now: NOW,
      env: {},
      platform: 'darwin',
      execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
      hostCheck: () => ({ ok: true }),
      launchTerminal: async () => {
        throw new Error('should not launch');
      },
    }),
    new RegExp(`job work-type ${jobId} <onsite\\|hybrid\\|remote> --confirmed`),
  );

  const liHome = setupWorld(t);
  updateDocument(liHome, 'jobs', (doc) => {
    doc.jobs['linkedin:4000000099'] = {
      id: 'linkedin:4000000099',
      source: 'linkedin',
      sourceId: '4000000099',
      url: 'https://www.linkedin.com/jobs/view/4000000099/',
      title: 'Senior NodeJS Engineer',
      company: 'Mystery LinkedIn Co',
      location: 'Ho Chi Minh City',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: null,
      alternates: [],
    };
  });
  seedDecision(liHome, 'linkedin:4000000099');
  const plan = prepareApply(liHome, 'linkedin:4000000099', { now: NOW, timeZone: TZ });
  assert.equal(plan.ready, false);
  const wtGate = plan.gates.find((g) => g.gate === 'worktype');
  assert.equal(wtGate.ok, false);
  assert.match(wtGate.reason, /job work-type linkedin:4000000099 <onsite\|hybrid\|remote> --confirmed/);
});

test('F41: job work-type CLI and setJobWorkType enforce --confirmed, status guards, scheduled block, history, and shortlisting', async (t) => {
  const home = setupWorld(t);
  const jobUrl = 'https://itviec.com/it-jobs/hand-confirm-7030';
  const addedConfirm = addManualJob(home, {
    url: jobUrl,
    title: 'Senior NodeJS Engineer',
    company: 'Confirm Co',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '65,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  const jobId = addedConfirm.id;
  seedDecision(home, jobId, { status: 'potential' });

  // Refuses without --confirmed
  const noConfirm = runCli(home, ['job', 'work-type', jobId, 'hybrid']);
  assert.equal(noConfirm.status, 2);
  assert.match(noConfirm.stderr, /--confirmed/);

  // Scheduled run refuses job work-type
  const schedDecision = decideToolUse(
    {
      tool_name: 'Bash',
      tool_input: { command: `node ${cliPath} job work-type ${jobId} hybrid --confirmed` },
    },
    { cliPath },
  );
  assert.equal(schedDecision.decision, 'deny');

  // With --confirmed: unshortlists previously shortlisted job, records user metadata + history
  const okCli = runCli(home, ['job', 'work-type', jobId, 'hybrid', '--confirmed']);
  assert.equal(okCli.status, 0, okCli.stderr);
  const out = JSON.parse(okCli.stdout);
  assert.equal(out.workType, 'hybrid');
  assert.equal(out.workTypeOrigin, 'user');
  assert.equal(out.workTypeConfirmedBy, 'user');
  assert.equal(out.unselected, true);

  const saved = readDocument(home, 'jobs').jobs[jobId];
  assert.equal(saved.workType, 'hybrid');
  assert.equal(saved.workTypeOrigin, 'user');
  assert.equal(saved.workTypeConfirmedBy, 'user');
  assert.ok(saved.workTypeConfirmedAt);
  assert.equal(saved.status, 'new');
  assert.equal(saved.selectedProfileId, null);
  assert.ok(Array.isArray(saved.history) && saved.history.some((h) => h.event === 'work-type-confirmed' && h.workType === 'hybrid' && h.by === 'user'));

  // Re-shortlist and apply: passes worktype gate and proceeds to pay/launch
  seedDecision(home, jobId, { status: 'new' });
  selectJobs(home, [jobId], 'backend', { now: LATER });
  let launched = false;
  await applyItviecAttended(home, jobId, {
    live: true,
    acceptRisk: true,
    account: LIVE_ACCOUNT,
    now: LATER,
    env: {},
    platform: 'darwin',
    execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
    hostCheck: () => ({ ok: true }),
    launchTerminal: async () => {
      launched = true;
      return { outcome: 'stopped', stopReason: 'test ok' };
    },
  });
  assert.equal(launched, true);

  // Refuses on applied, closed, and skipped jobs
  for (const status of ['applied', 'closed', 'skipped']) {
    const id = `itviec:status-${status}-7031`;
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[id] = { id, source: 'itviec', sourceId: `status-${status}-7031`, title: 'Eng', company: 'Co', status, workType: null, alternates: [] };
    });
    assert.throws(() => setJobWorkType(home, id, 'hybrid', { confirmed: true }), new RegExp(status));
  }
});

test('F41: two-way contradiction protection between job page and user hand-confirmation', async (t) => {
  // Direction A: page already stated onsite, user confirms hybrid
  const homeA = setupWorld(t);
  const urlA = 'https://itviec.com/it-jobs/page-onsite-7040';
  const readA = await readItviecAttended(homeA, {
    live: true,
    url: urlA,
    now: NOW,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      job: {
        url: urlA,
        title: 'Backend Engineer',
        company: 'Onsite Co',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
        pageTitle: 'Backend Engineer - Onsite Co',
        description: LONG_DESC,
      },
    }),
  });
  const idA = readA.result.jobIds[0];
  assert.throws(
    () => setJobWorkType(homeA, idA, 'hybrid', { confirmed: true, now: LATER }),
    /--override-page/,
  );

  const overrideRes = setJobWorkType(homeA, idA, 'hybrid', { confirmed: true, overridePage: true, now: LATER });
  assert.equal(overrideRes.overridesPage, true);
  assert.equal(overrideRes.pageWorkType, 'onsite');
  assert.match(overrideRes.warning, /overrides.*onsite/i);

  const jobA = readDocument(homeA, 'jobs').jobs[idA];
  assert.equal(jobA.workType, 'hybrid');
  assert.equal(jobA.workTypePageValue, 'onsite');
  assert.equal(jobA.workTypeOverridesPage, true);

  seedDecision(homeA, idA, { status: 'potential' });
  const profile = readDocument(homeA, 'profiles').profiles[0];
  const flA = evaluateFirmLimits({ job: readDocument(homeA, 'jobs').jobs[idA], profile, description: LONG_DESC, applicantLocation: 'Ho Chi Minh City, Vietnam', now: LATER, timeZone: TZ });
  assert.ok(flA.warnings.some((w) => /Using hand-confirmed hybrid.*overrides the job page's stated on-site/i.test(w)));

  const handoffA = await prepareHandoff(homeA, idA, { now: LATER, timeZone: TZ });
  assert.equal(handoffA.ready, true);
  assert.ok(handoffA.warnings.some((w) => /Using hand-confirmed hybrid.*overrides the job page's stated on-site/i.test(w)));

  const gatesA = evaluateGates({
    home: homeA,
    config: readDocument(homeA, 'config'),
    profilesDoc: readDocument(homeA, 'profiles'),
    jobsDoc: readDocument(homeA, 'jobs'),
    appsDoc: readDocument(homeA, 'applications'),
    pendingDoc: readOptionalDocument(homeA, 'pending'),
    job: readDocument(homeA, 'jobs').jobs[idA],
    now: LATER,
    timeZone: TZ,
  });
  assert.match(gatesA.workTypeWarning ?? '', /Using hand-confirmed hybrid.*overrides the job page's stated on-site/i);
  assert.ok(gatesA.firmLimitWarnings.some((w) => /Using hand-confirmed hybrid.*overrides the job page's stated on-site/i.test(w)));

  // Direction B: user hand-confirmed hybrid first, then later ITviec page states onsite
  const homeB = setupWorld(t);
  const urlB = 'https://itviec.com/it-jobs/user-hybrid-7041';
  const addedB = addManualJob(homeB, {
    url: urlB,
    title: 'Backend Engineer',
    company: 'Contradict Co',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '65,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  const idB = addedB.id;
  setJobWorkType(homeB, idB, 'hybrid', { confirmed: true, now: NOW });
  seedDecision(homeB, idB, { status: 'potential' });

  // Non-page card saying onsite must NOT clobber hand-confirmed hybrid
  await readItviecAttended(homeB, {
    live: true,
    search: 'NodeJS',
    now: LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
      listTitle: 'NodeJS jobs | ITviec',
      jobs: [{
        url: urlB,
        title: 'Backend Engineer',
        company: 'Contradict Co',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
      }],
      details: [],
    }),
  });
  assert.equal(readDocument(homeB, 'jobs').jobs[idB].workType, 'hybrid');
  assert.equal(readDocument(homeB, 'jobs').jobs[idB].workTypeConflict, undefined);

  // Page agreeing (hybrid) or unstated (not-shown) must NOT conflict
  const readUrlAgree = await readItviecAttended(homeB, {
    live: true,
    url: urlB,
    now: LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      job: {
        url: urlB,
        title: 'Backend Engineer',
        company: 'Contradict Co',
        location: 'Ho Chi Minh City',
        workType: 'not-shown',
        salary: '65,000,000 VND/month',
        pageTitle: 'Backend Engineer - Contradict Co',
        description: LONG_DESC,
      },
    }),
  });
  assert.equal(readUrlAgree.result.pageNotes, undefined);
  assert.equal(readDocument(homeB, 'jobs').jobs[idB].workType, 'hybrid');
  assert.equal(readDocument(homeB, 'jobs').jobs[idB].workTypeConflict, undefined);

  // Page stating onsite contradicts hand-confirmed hybrid (via url mode)
  const readUrlConflict = await readItviecAttended(homeB, {
    live: true,
    url: urlB,
    now: EVEN_LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      job: {
        url: urlB,
        title: 'Backend Engineer',
        company: 'Contradict Co',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
        pageTitle: 'Backend Engineer - Contradict Co',
        description: LONG_DESC,
      },
    }),
  });
  assert.ok(Array.isArray(readUrlConflict.result.pageNotes) && readUrlConflict.result.pageNotes.length === 1);
  assert.match(readUrlConflict.result.pageNotes[0].reason, /onsite.*contradicts.*hybrid/i);

  const jobB = readDocument(homeB, 'jobs').jobs[idB];
  assert.equal(jobB.workType, null);
  assert.equal(jobB.workTypeConflict, true);
  assert.equal(jobB.workTypePageValue, 'onsite');
  assert.equal(jobB.workTypeConfirmedBy, 'user');
  assert.equal(jobB.workTypeConfirmedValue, 'hybrid');
  assert.equal(jobB.status, 'new');
  assert.equal(jobB.selectedProfileId, null);

  // Re-shortlist and verify applying is refused even with --allow-firm-limits, naming both onsite and hybrid
  seedDecision(homeB, idB, { status: 'potential' });
  const handoffB = await prepareHandoff(homeB, idB, { allowFirmLimits: true, now: EVEN_LATER, timeZone: TZ });
  assert.equal(handoffB.ready, false);
  const wtGateB = handoffB.gates.find((g) => g.gate === 'worktype');
  assert.equal(wtGateB.ok, false);
  assert.match(wtGateB.reason, /on-site.*onsite.*hybrid|onsite.*hybrid/i);

  await assert.rejects(
    () => applyItviecAttended(homeB, idB, {
      live: true,
      acceptRisk: true,
      account: LIVE_ACCOUNT,
      now: EVEN_LATER,
      env: {},
      platform: 'darwin',
      execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
      hostCheck: () => ({ ok: true }),
      launchTerminal: async () => {
        throw new Error('should not launch');
      },
    }),
    /onsite.*hybrid|workTypeConflict/i,
  );

  // Direction B via search mode details and via discover saveDescriptionReads
  const homeB2 = setupWorld(t);
  const urlB2 = 'https://itviec.com/it-jobs/user-hybrid-search-7042';
  const addedB2 = addManualJob(homeB2, {
    url: urlB2,
    title: 'Backend Engineer',
    company: 'Search Contradict Co',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '65,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  const idB2 = addedB2.id;
  setJobWorkType(homeB2, idB2, 'hybrid', { confirmed: true, now: NOW });
  const searchConflict = await readItviecAttended(homeB2, {
    live: true,
    search: 'NodeJS',
    now: LATER,
    hostCheck: () => ({ ok: true }),
    read: async () => ({
      status: 'ok',
      closedTab: true,
      listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
      listTitle: 'NodeJS jobs | ITviec',
      jobs: [{
        url: urlB2,
        title: 'Backend Engineer',
        company: 'Search Contradict Co',
        location: 'Ho Chi Minh City',
        workType: 'not-shown',
        salary: '65,000,000 VND/month',
      }],
      details: [{
        url: urlB2,
        title: 'Backend Engineer',
        company: 'Search Contradict Co',
        location: 'Ho Chi Minh City',
        workType: 'onsite',
        salary: '65,000,000 VND/month',
        pageTitle: 'Backend Engineer - Search Contradict Co',
        description: LONG_DESC,
      }],
    }),
  });
  assert.ok(searchConflict.result.pageNotes.some((n) => /onsite.*contradicts.*hybrid/i.test(n.reason)));
  assert.equal(readDocument(homeB2, 'jobs').jobs[idB2].workTypeConflict, true);

  const homeB3 = setupWorld(t);
  const urlB3 = 'https://itviec.com/it-jobs/user-hybrid-disc-7043';
  const addedB3 = addManualJob(homeB3, {
    url: urlB3,
    title: 'Backend Engineer',
    company: 'Disc Contradict Co',
    location: 'Ho Chi Minh City',
    workType: null,
    salary: '65,000,000 VND/month',
    description: LONG_DESC,
  }, { now: NOW, workTypeOrigin: 'board' });
  const idB3 = addedB3.id;
  setJobWorkType(homeB3, idB3, 'hybrid', { confirmed: true, now: NOW });
  saveDescriptionReads(homeB3, {
    textsBySource: new Map(),
    details: new Map([[idB3, { workType: 'onsite', workTypeOrigin: 'page' }]]),
    failed: new Set(),
    now: LATER,
  });
  const jobB3 = readDocument(homeB3, 'jobs').jobs[idB3];
  assert.equal(jobB3.workType, null);
  assert.equal(jobB3.workTypeConflict, true);
  assert.equal(jobB3.workTypePageValue, 'onsite');
  assert.equal(jobB3.workTypeConfirmedValue, 'hybrid');
});

test('F29: closed-job stops mark jobs closed with history, clear shortlist and holds, resist reopen, and protect applied jobs', (t) => {
  // 6a. LinkedIn unattended fillApply closed stop clears existing hold and sets held: false
  const home = setupWorld(t, { minSalary: null });
  updateDocument(home, 'config', (config) => {
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = NOW;
  });
  const profileDir = join(home, 'browser-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, 'Cookies'), 'li-cookie');

  const liId = 'linkedin:4000000001';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liId] = {
      id: liId,
      source: 'linkedin',
      sourceId: '4000000001',
      url: 'https://www.linkedin.com/jobs/view/4000000001/',
      title: 'Senior NodeJS Engineer',
      company: 'Closed Labs',
      location: 'Ho Chi Minh City',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      selectedBy: 'autopilot',
      workType: 'hybrid',
      alternates: [],
    };
  });
  seedDecision(home, liId, { status: 'potential' });
  prepareApply(home, liId, { now: NOW, timeZone: TZ });
  const hReadLi = makeFakeLinkedInBrowser();
  fillApply(home, liId, { linkedinBrowserFactory: hReadLi.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const liForm = loadForm(home, liId);
  for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
    const qid = liForm.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId: liId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  const liPlan = prepareApply(home, liId, { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(liPlan.ready, true, JSON.stringify(liPlan.gates));

  const liHarness = makeFakeLinkedInBrowser({ alerts: () => ['No longer accepting applications'] });
  const stopRes = fillApply(home, liId, { linkedinBrowserFactory: liHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(stopRes.outcome, 'stopped');
  assert.equal(stopRes.kind, 'closed');
  assert.equal(stopRes.held, false);
  assert.match(stopRes.next, /marked it closed.*removed it from the shortlist/i);

  const closedLi = readDocument(home, 'jobs').jobs[liId];
  assert.equal(closedLi.status, 'closed');
  assert.equal(closedLi.closedAt, NOW);
  assert.equal(closedLi.closedReason, 'no-longer-accepting-applications');
  assert.equal(closedLi.selectedProfileId, null);
  assert.equal(closedLi.selectedBy, undefined);
  assert.ok(closedLi.history.some((h) => h.event === 'closed' && h.closedReason === 'no-longer-accepting-applications' && h.source === 'linkedin'));
  assert.equal((readOptionalDocument(home, 'pending').holds ?? []).some((h) => h.jobId === liId), false);
  assert.equal(readyApply(home, { now: NOW, timeZone: TZ }).jobs.some((j) => j.id === liId), false);
  assert.equal(previewAutopilot(home, { now: NOW, timeZone: TZ }).heldForReview.some((h) => h.jobId === liId), false);
  assert.ok(showJob(home, liId).job.history.some((h) => h.event === 'closed'));

  // Existing unattended hold is cleared when an assisted stop closes the job
  const liHeldId = 'linkedin:4000000004';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liHeldId] = {
      id: liHeldId,
      source: 'linkedin',
      sourceId: '4000000004',
      url: 'https://www.linkedin.com/jobs/view/4000000004/',
      title: 'Held Closed Engineer',
      company: 'Held Co',
      location: 'Ho Chi Minh City',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'hybrid',
      alternates: [],
    };
  });
  seedDecision(home, liHeldId, { status: 'potential' });
  saveForm(home, liHeldId, { ...liForm, jobId: liHeldId });
  for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
    const qid = liForm.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId: liHeldId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  prepareApply(home, liHeldId, { now: NOW, timeZone: TZ });
  addHold(home, { jobId: liHeldId, kind: 'unplanned', reason: 'previous unattended hold', now: NOW });
  assert.equal(previewAutopilot(home, { now: NOW, timeZone: TZ }).heldForReview.some((h) => h.jobId === liHeldId), true);
  const liHeldStop = fillApply(home, liHeldId, { linkedinBrowserFactory: liHarness.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(liHeldStop.kind, 'closed');
  assert.equal(liHeldStop.held, false);
  assert.equal(readOptionalDocument(home, 'pending').holds.some((h) => h.jobId === liHeldId), false);
  assert.equal(previewAutopilot(home, { now: NOW, timeZone: TZ }).heldForReview.some((h) => h.jobId === liHeldId), false);

  // Re-discovery must NOT reopen a job closed with closedReason "no-longer-accepting-applications"
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{
      profileId: 'backend',
      card: {
        id: '4000000001',
        source: 'linkedin',
        url: 'https://www.linkedin.com/jobs/view/4000000001/',
        title: 'Senior NodeJS Engineer',
        company: 'Closed Labs',
        location: 'Ho Chi Minh City',
        workType: 'hybrid',
        postedAt: null,
        easyApply: true,
      },
    }], { now: LATER });
  });
  assert.equal(readDocument(home, 'jobs').jobs[liId].status, 'closed');

  // 6b. ATS (Greenhouse) fillApply closed stop via handleStop
  const ghId = 'greenhouse:9001';
  const ghUrl = 'https://job-boards.greenhouse.io/acme/jobs/9001';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[ghId] = {
      id: ghId,
      source: 'greenhouse',
      sourceId: '9001',
      board: 'acme',
      url: ghUrl,
      title: 'Senior NodeJS Engineer',
      company: 'Acme',
      location: 'Ho Chi Minh City',
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'hybrid',
      alternates: [],
    };
  });
  seedDecision(home, ghId, { status: 'potential' });
  const rawGh = JSON.parse(greenhouseRaw);
  rawGh.compliance = rawGh.compliance.filter((block) => block.type === 'eeoc');
  const ghForm = parseGreenhouseForm(JSON.stringify(rawGh));
  saveForm(home, ghId, {
    source: 'greenhouse',
    formUrl: ghUrl,
    readFrom: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/9001?questions=true',
    fetchedAt: NOW,
    ...ghForm,
  });
  const loadedGh = loadForm(home, ghId);
  for (const [fieldKey, value] of [
    ['question_1002', 'No'],
    ['question_1003', 'No'],
    ['question_1004', 'No'],
    ['question_1005', 'Canada'],
    ['question_1007', 5],
    ['question_1011', true],
  ]) {
    const qid = loadedGh.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId: ghId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  const ghPlan = prepareApply(home, ghId, { now: NOW, timeZone: TZ });
  assert.equal(ghPlan.ready, true, JSON.stringify(ghPlan.gates));

  const ghBrowser = () => ({
    resetProfile: () => {},
    open: () => {},
    wait: () => {},
    read: () => ({
      url: ghUrl,
      title: 'Job Closed',
      text: 'This job is no longer accepting applications.',
      form: { found: false },
      iframes: [],
      fields: [],
      buttons: [],
    }),
    stopShot: () => {},
    close: () => {},
    removeProfile: () => {},
  });
  const ghRes = fillApply(home, ghId, { browserFactory: ghBrowser, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(ghRes.outcome, 'stopped');
  assert.equal(ghRes.kind, 'closed');
  assert.equal(ghRes.held, false);
  const closedGh = readDocument(home, 'jobs').jobs[ghId];
  assert.equal(closedGh.status, 'closed');
  assert.equal(closedGh.closedReason, 'no-longer-accepting-applications');
  assert.equal(closedGh.selectedProfileId, null);

  // 6c. LinkedIn sendApply closed stop marks job closed
  const liSendId = 'linkedin:4000000003';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[liSendId] = {
      id: liSendId,
      source: 'linkedin',
      sourceId: '4000000003',
      url: 'https://www.linkedin.com/jobs/view/4000000003/',
      title: 'Staff NodeJS Engineer',
      company: 'SendStop Labs',
      location: 'Ho Chi Minh City',
      easyApply: true,
      status: 'potential',
      selectedProfileId: 'backend',
      workType: 'hybrid',
      alternates: [],
    };
  });
  seedDecision(home, liSendId, { status: 'potential' });
  prepareApply(home, liSendId, { now: NOW, timeZone: TZ });
  const hReadSend = makeFakeLinkedInBrowser();
  fillApply(home, liSendId, { linkedinBrowserFactory: hReadSend.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  const sendForm = loadForm(home, liSendId);
  for (const [fieldKey, value] of [['li-32963561428', 'Yes'], ['li-32963561420', '6'], ['li-32963561412', '1']]) {
    const qid = sendForm.fields.find((f) => f.fieldKey === fieldKey).questionId;
    answerQuestion(home, { jobId: liSendId, questionId: qid, value, scope: 'never' }, { now: NOW });
  }
  prepareApply(home, liSendId, { now: NOW, timeZone: TZ });
  const filledSend = fillApply(home, liSendId, { linkedinBrowserFactory: hReadSend.factory, now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0 });
  assert.equal(filledSend.outcome, 'review');
  const sendClosedFactory = (opts) => {
    const b = makeFakeLinkedInBrowser({ alerts: () => ['No longer accepting applications'] }).factory(opts);
    return {
      ...b,
      checkReachable: () => ({ ok: true }),
    };
  };
  const sendRes = sendApply(home, liSendId, {
    linkedinBrowserFactory: sendClosedFactory,
    account: LIVE_ACCOUNT,
    token: filledSend.sendToken,
    now: NOW,
    timeZone: TZ,
    limits: FAST_LIMITS,
    random: () => 0,
  });
  assert.equal(sendRes.outcome, 'stopped');
  assert.equal(sendRes.kind, 'closed');
  assert.equal(readDocument(home, 'jobs').jobs[liSendId].status, 'closed');

  // 6d. Already-applied jobs are never closed by markJobClosed
  const appliedId = 'itviec:already-applied-9002';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[appliedId] = { id: appliedId, source: 'itviec', sourceId: 'already-applied-9002', status: 'applied', title: 'Eng', company: 'Co', alternates: [] };
  });
  const appliedRes = markJobClosed(home, appliedId, { now: NOW });
  assert.equal(appliedRes.closed, false);
  assert.equal(appliedRes.alreadyApplied, true);
  assert.equal(readDocument(home, 'jobs').jobs[appliedId].status, 'applied');
});

test('F42: presence check detects foreign onsite, client-site, travel, and relocation while keeping negations, benefits, and client-only intact', (t) => {
  const home = setupWorld(t);
  const profile = readDocument(home, 'profiles').profiles[0];

  const baseJob = {
    id: 'itviec:presence-test',
    title: 'Senior AI Engineer',
    company: 'Global Partner',
    location: 'Ho Chi Minh City',
    workType: 'hybrid',
  };

  for (const [desc, expectedCountry, expectedName] of [
    ['Hybrid role in Ho Chi Minh City. Willingness to work onsite in the US.', 'US', 'United States'],
    ['You must work from the client site in Germany during delivery.', 'DE', 'Germany'],
    ['Engineers will travel to the client site in Japan quarterly.', 'JP', 'Japan'],
    ['Applicants must relocate to the United States within 3 months.', 'US', 'United States'],
  ]) {
    const res = evaluatePresence({
      job: baseJob,
      description: desc,
      ownCountries: ['VN'],
      applicantLocation: 'Ho Chi Minh City, Vietnam',
    });
    assert.equal(res.status, 'fail', desc);
    assert.equal(res.cause, 'visit', desc);
    assert.deepEqual(res.countries, [expectedCountry], desc);

    const limits = evaluateFirmLimits({
      job: baseJob,
      profile,
      description: desc,
      applicantLocation: 'Ho Chi Minh City, Vietnam',
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(limits.hasFailure, true, desc);
    assert.equal(limits.checks.presence.status, 'fail', desc);
    assert.match(limits.checks.presence.reason, new RegExp(expectedName), desc);
  }

  // Negations, relocation benefits, and local HCMC onsite must pass
  for (const desc of [
    'No relocation required. Build Node.js services in Ho Chi Minh City.',
    'We offer relocation assistance to the US for interested engineers.',
    'Willingness to work onsite in Ho Chi Minh City.',
  ]) {
    const res = evaluatePresence({
      job: baseJob,
      description: desc,
      ownCountries: ['VN'],
      applicantLocation: 'Ho Chi Minh City, Vietnam',
    });
    assert.equal(res.status, 'pass', desc);
  }

  // Client-only mention without onsite/travel/relocation stays cause: "client"
  const clientOnlyDesc = 'Hybrid role in Ho Chi Minh City building AI tools for our US client.';
  const clientRes = evaluatePresence({
    job: baseJob,
    description: clientOnlyDesc,
    ownCountries: ['VN'],
    applicantLocation: 'Ho Chi Minh City, Vietnam',
  });
  assert.equal(clientRes.status, 'unknown');
  assert.equal(clientRes.cause, 'client');
  assert.deepEqual(clientRes.countries, ['US']);
  const clientLimits = evaluateFirmLimits({
    job: baseJob,
    profile,
    description: clientOnlyDesc,
    applicantLocation: 'Ho Chi Minh City, Vietnam',
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(clientLimits.hasFailure, false);
  assert.equal(clientLimits.hasUnknown, true);
  assert.match(clientLimits.checks.presence.reason, /clients or partners in United States/i);
});

test('readItviecAttended marks expired and closed ITviec job pages closed locally in --url and --search without overwriting applied jobs', async (t) => {
  // 1. --url mode: English and Vietnamese expired titles mark existing shortlisted ITviec job closed even with short description
  for (const expiredPageTitle of [
    'Job expired | [Remote] Senior Flutter Developer at Acme | ITviec',
    'Hết hạn nộp hồ sơ | Senior NodeJS Engineer at Acme | ITviec',
  ]) {
    const home = setupWorld(t);
    const jobUrl = 'https://itviec.com/it-jobs/senior-flutter-dev-9101';
    const added = addManualJob(home, {
      url: jobUrl,
      title: 'Senior Flutter Developer',
      company: 'Acme',
      location: 'Ho Chi Minh City',
      workType: 'remote',
      description: LONG_DESC,
    }, { now: NOW });
    const jobId = added.job.id;
    seedDecision(home, jobId);
    addHold(home, { jobId, kind: 'captcha', reason: 'Wait', now: NOW });

    const res = await readItviecAttended(home, {
      live: true,
      url: jobUrl,
      now: LATER,
      hostCheck: () => ({ ok: true }),
      read: async () => ({
        status: 'ok',
        closedTab: true,
        job: {
          url: jobUrl,
          title: 'Senior Flutter Developer',
          company: 'Acme',
          location: 'not-shown',
          workType: 'not-shown',
          salary: 'not-shown',
          pageTitle: expiredPageTitle,
          description: 'Job expired.',
        },
      }),
    });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.result.closedJobIds, [jobId]);
    assert.deepEqual(res.result.closedAddresses, [jobUrl]);
    assert.match(res.result.summary, /expired.*marked closed locally/i);
    assert.equal(res.result.pageNotes.length, 1);
    assert.match(res.result.pageNotes[0].reason, /expired.*marked closed/i);

    const saved = readDocument(home, 'jobs').jobs[jobId];
    assert.equal(saved.status, 'closed');
    assert.equal(saved.closedReason, 'no-longer-accepting-applications');
    assert.equal(saved.selectedProfileId, null);
    assert.equal(saved.history.at(-1).event, 'closed');
    assert.equal(saved.history.at(-1).source, 'itviec');
    assert.equal(readOptionalDocument(home, 'pending')?.holds?.length ?? 0, 0);
  }

  // 2. --search mode: one detail is expired (does not import/reopen as open, marks closed), another job imports normally
  {
    const home = setupWorld(t);
    const expiredUrl = 'https://itviec.com/it-jobs/expired-backend-9102';
    const openUrl = 'https://itviec.com/it-jobs/open-backend-9103';
    const savedExpired = addManualJob(home, {
      url: expiredUrl,
      title: 'Expired Backend',
      company: 'Old Co',
      location: 'Ho Chi Minh City',
      workType: 'remote',
      description: LONG_DESC,
    }, { now: NOW });
    seedDecision(home, savedExpired.job.id);

    const res = await readItviecAttended(home, {
      live: true,
      search: 'NodeJS',
      now: LATER,
      hostCheck: () => ({ ok: true }),
      read: async () => ({
        status: 'ok',
        closedTab: true,
        listUrl: 'https://itviec.com/it-jobs?query=NodeJS',
        listTitle: 'NodeJS jobs | ITviec',
        jobs: [
          {
            url: expiredUrl,
            title: 'Expired Backend',
            company: 'Old Co',
            location: 'Ho Chi Minh City',
            workType: 'remote',
            salary: 'not-shown',
          },
          {
            url: openUrl,
            title: 'Open Backend',
            company: 'Fresh Co',
            location: 'Ho Chi Minh City',
            workType: 'hybrid',
            salary: '60,000,000 VND/month',
          },
        ],
        details: [
          {
            url: expiredUrl,
            title: 'Expired Backend',
            company: 'Old Co',
            location: 'Ho Chi Minh City',
            workType: 'remote',
            salary: 'not-shown',
            pageTitle: 'Job expired | Expired Backend at Old Co | ITviec',
            description: 'Short expired notice.',
          },
          {
            url: openUrl,
            title: 'Open Backend',
            company: 'Fresh Co',
            location: 'Ho Chi Minh City',
            workType: 'hybrid',
            salary: '60,000,000 VND/month',
            pageTitle: 'Open Backend at Fresh Co | ITviec',
            description: LONG_DESC,
          },
        ],
      }),
    });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.result.closedJobIds, [savedExpired.job.id]);
    assert.deepEqual(res.result.closedAddresses, [expiredUrl]);
    assert.equal(res.result.counts.detailsRead, 2);
    assert.equal(res.result.counts.found, 1);
    assert.equal(readDocument(home, 'jobs').jobs[savedExpired.job.id].status, 'closed');
    const openId = res.result.jobIds[0];
    assert.ok(openId);
    assert.notEqual(openId, savedExpired.job.id);
    assert.equal(readDocument(home, 'jobs').jobs[openId].status, 'new');
  }

  // 3. Already-applied ITviec job read with an expired title stays applied
  {
    const home = setupWorld(t);
    const appliedUrl = 'https://itviec.com/it-jobs/already-applied-9104';
    const added = addManualJob(home, {
      url: appliedUrl,
      title: 'Senior NodeJS Engineer',
      company: 'Acme',
      location: 'Ho Chi Minh City',
      workType: 'remote',
      description: LONG_DESC,
    }, { now: NOW });
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[added.job.id].status = 'applied';
    });

    const res = await readItviecAttended(home, {
      live: true,
      url: appliedUrl,
      now: LATER,
      hostCheck: () => ({ ok: true }),
      read: async () => ({
        status: 'ok',
        closedTab: true,
        job: {
          url: appliedUrl,
          title: 'Senior NodeJS Engineer',
          company: 'Acme',
          location: 'not-shown',
          workType: 'not-shown',
          salary: 'not-shown',
          pageTitle: 'Job expired | Senior NodeJS Engineer at Acme | ITviec',
          description: 'Job expired.',
        },
      }),
    });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.result.closedJobIds, []);
    assert.deepEqual(res.result.closedAddresses, [appliedUrl]);
    assert.equal(readDocument(home, 'jobs').jobs[added.job.id].status, 'applied');
  }
});
