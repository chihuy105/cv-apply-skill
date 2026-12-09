import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { abortApply, evaluateGates, submissionDir, submissionFolder } from './apply.mjs';
import { systemTimeZone } from './apply-limits.mjs';
import { FORM_PROFILE_DIR } from './form-browser.mjs';
import {
  FormStop,
  compareField,
  controlsFor,
  cssAttr,
  fieldSelector,
  formPage,
  pageStop,
  readField,
  revealedField,
  screenHash,
  unplannedControls,
} from './form-page.mjs';
import { MAX_FORM_QUESTIONS } from './forms.mjs';
import { loadForm, requireJobId, saveForm } from './questions.mjs';
import { UserError, acquireApplyLock, readApplyLock, readDocument, readOptionalDocument, withLock } from './store.mjs';

const DEFAULT_LIMITS = {
  formReadyMs: 20000,
  resumeMs: { greenhouse: 15000, lever: 30000 },
  pollMs: 1000,
  settleMs: 3000,
  passes: 3,
};

function resolveLimits(raw = {}) {
  return {
    ...DEFAULT_LIMITS,
    ...raw,
    resumeMs: { ...DEFAULT_LIMITS.resumeMs, ...(raw?.resumeMs ?? {}) },
  };
}

function firstKey(fieldKey) {
  return String(fieldKey ?? '').split(',')[0].trim();
}

function planFields(plan) {
  return (Array.isArray(plan?.fields) ? plan.fields : []).filter((field) => field.kind !== 'file');
}

function resumeField(plan) {
  return (Array.isArray(plan?.fields) ? plan.fields : []).find((field) => field.kind === 'file' && (field.origin === 'cv-pdf' || firstKey(field.fieldKey) === 'resume')) ?? null;
}

function loadContext(home, id, { now, timeZone, requireLock }) {
  const planPath = join(submissionDir(home, id), 'plan.json');
  if (!existsSync(planPath)) {
    throw new UserError(`No apply plan found for ${id}; run apply prepare ${id} first.`);
  }
  const raw = readFileSync(planPath);
  const planSha256 = createHash('sha256').update(raw).digest('hex');
  let plan;
  try {
    plan = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new UserError(`The apply plan for ${id} cannot be read; run apply prepare ${id} again.`);
  }
  if (!plan || plan.jobId !== id) {
    throw new UserError(`The apply plan is for ${plan?.jobId ?? 'another job'}, not ${id}.`);
  }
  if (plan.ready !== true) {
    throw new UserError(`The apply plan for ${id} is not ready; resolve its failing gates and run apply prepare again.`);
  }

  const jobsDoc = readDocument(home, 'jobs');
  const job = jobsDoc.jobs?.[id];
  if (!job) {
    throw new UserError(`${id} is not in jobs.json; run job list to find the job id.`);
  }
  const page = formPage(job);

  const config = readDocument(home, 'config');
  const profilesDoc = readDocument(home, 'profiles');
  const appsDoc = readDocument(home, 'applications');
  const pendingDoc = readOptionalDocument(home, 'pending');
  const evaluation = evaluateGates({
    home,
    config,
    profilesDoc,
    jobsDoc,
    appsDoc,
    pendingDoc,
    job,
    allowSameCompany: plan.allowSameCompany === true,
    now,
    timeZone,
    ignorePacing: true,
  });

  const failures = evaluation.gates.filter((gate) => !gate.ok).map((gate) => gate.reason);
  if (failures.length > 0) {
    throw new UserError(failures.join(' '));
  }
  if (!evaluation.pdf || !plan.pdf || evaluation.pdf.sha256 !== plan.pdf.sha256) {
    throw new UserError('The CV PDF changed since the apply plan was prepared; run apply prepare again.');
  }
  const applicantKeys = ['firstName', 'lastName', 'email', 'phone', 'location', 'currentCompany'];
  const sameApplicant = Boolean(evaluation.applicant && plan.applicant) &&
    applicantKeys.every((key) => (evaluation.applicant[key] ?? null) === (plan.applicant[key] ?? null));
  if (!sameApplicant) {
    throw new UserError('The confirmed applicant details changed since the apply plan was prepared; run apply prepare again.');
  }
  const currentSignature = JSON.stringify(evaluation.fields.map((field) => [field.fieldKey, field.value]));
  const planSignature = JSON.stringify((plan.fields ?? []).map((field) => [field.fieldKey, field.value]));
  if (currentSignature !== planSignature) {
    throw new UserError('The saved answers or the form changed since the apply plan was prepared; run apply prepare again.');
  }

  let lock;
  if (requireLock) {
    lock = readApplyLock(home, now);
    if (!lock || lock.jobId !== id) {
      throw new UserError(`No application for ${id} is in progress; run apply fill ${id} first.`);
    }
  } else {
    lock = acquireApplyLock(home, id, now);
  }

  let form = null;
  try {
    form = loadForm(home, id);
  } catch {
    form = null;
  }
  const options = new Map();
  const revealedKeys = new Set();
  for (const field of Array.isArray(form?.fields) ? form.fields : []) {
    if (typeof field.fieldKey === 'string' && field.fieldKey) {
      const key = firstKey(field.fieldKey);
      const list = Array.isArray(field.options) ? field.options : [];
      options.set(field.fieldKey, list);
      options.set(key, list);
      if (field.revealed === true) {
        revealedKeys.add(field.fieldKey);
        revealedKeys.add(key);
      }
    }
  }

  return { plan, planSha256, job, page, options, revealedKeys, lock };
}

function verify(snapshot, ctx) {
  const { plan, page } = ctx;
  const source = page.source;
  const pdfName = plan.pdf.name;
  const rows = [];
  const missing = [];
  const mismatched = [];
  const mismatchedFields = [];

  for (const field of planFields(plan)) {
    const key = firstKey(field.fieldKey);
    const opts = ctx.options.get(field.fieldKey) ?? ctx.options.get(key) ?? [];
    const controls = controlsFor(snapshot, source, field.fieldKey);
    const read = readField(field, controls, { snapshot, pdfName, options: opts });
    if (!read.present) {
      const isRevealedOptional = (ctx.revealedKeys.has(field.fieldKey) || ctx.revealedKeys.has(key)) && field.required !== true;
      if (field.value !== null && !isRevealedOptional) {
        missing.push(field);
      }
      rows.push({
        fieldKey: field.fieldKey,
        label: field.label,
        value: field.value,
        origin: field.origin,
        savedAt: field.savedAt ?? null,
        scope: field.scope ?? null,
        onScreen: null,
      });
      continue;
    }
    const problem = compareField(field, read, { applicantLocation: plan.applicant?.location ?? null, options: opts });
    if (problem !== null) {
      mismatched.push(problem);
      mismatchedFields.push(field);
    }
    rows.push({
      fieldKey: field.fieldKey,
      label: field.label,
      value: field.value,
      origin: field.origin,
      savedAt: field.savedAt ?? null,
      scope: field.scope ?? null,
      onScreen: read.onScreen,
    });
  }

  const resField = resumeField(plan);
  let resumeShown = false;
  if (resField) {
    const resRead = readField(resField, controlsFor(snapshot, source, resField.fieldKey), { snapshot, pdfName });
    resumeShown = resRead.onScreen === pdfName;
    if (!resumeShown) {
      mismatched.push(`"Resume/CV" does not show ${pdfName}.`);
    }
  }

  const knownKeys = new Set();
  for (const list of [plan.fields, plan.onScreenOnly, plan.missing]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const key = firstKey(entry?.fieldKey);
      if (key) knownKeys.add(key);
    }
  }

  const unplanned = unplannedControls(snapshot, source, knownKeys);
  const blocking = unplanned.filter((entry) => entry.required || !entry.empty);
  const optional = unplanned.filter((entry) => !entry.required && entry.empty);

  return { rows, missing, mismatched, mismatchedFields, blocking, optional, resumeShown };
}

function applyField(browser, field, read, controls, ctx) {
  const source = ctx.page.source;
  const key = firstKey(field.fieldKey);
  const sel = fieldSelector(source, key);
  const opts = ctx.options.get(field.fieldKey) ?? ctx.options.get(key) ?? [];
  const firstControl = controls[0] ?? {};

  if (field.value === null) {
    if (firstControl.combobox || firstControl.tag === 'select' || controls.some((control) => control.type === 'radio')) {
      throw new FormStop('mismatch', `"${field.label}" was filled in by the site, and cv-apply cannot clear it.`);
    }
    if (controls.some((control) => control.type === 'checkbox')) {
      if (controls.length === 1 && field.kind === 'checkbox' && opts.length === 0) {
        if (firstControl.checked) browser.uncheck(sel);
      } else {
        for (const control of controls) {
          if (control.checked) browser.uncheck(fieldSelector(source, key, control.value));
        }
      }
      return;
    }
    browser.fill(sel, '');
    return;
  }

  if (field.kind === 'text' || field.kind === 'number') {
    browser.fill(sel, String(field.value));
    return;
  }

  if (field.kind === 'checkbox' && !firstControl.combobox && firstControl.tag !== 'select' && controls.length === 1 && opts.length === 0) {
    if (field.value === true && !firstControl.checked) browser.check(sel);
    else if (field.value === false && firstControl.checked) browser.uncheck(sel);
    return;
  }

  const wanted = field.kind === 'multi-choice'
    ? (Array.isArray(field.value) ? field.value : [])
    : field.kind === 'checkbox'
      ? (field.value === true && opts.length > 0 ? [opts[0]] : [])
      : [String(field.value)];

  if (firstControl.combobox) {
    const current = Array.isArray(read.onScreen) ? read.onScreen : read.onScreen ? [read.onScreen] : [];
    for (const label of current) {
      if (!wanted.includes(label)) {
        throw new FormStop('mismatch', `"${field.label}" shows "${label}", which cv-apply cannot remove.`);
      }
    }
    for (const label of wanted) {
      if (current.includes(label)) continue;
      browser.click(sel);
      browser.fill(sel, label);
      const snap = browser.read();
      const hit = snap.menuOptions.filter((option) => option.text === label);
      if (hit.length !== 1 || !hit[0].id) {
        throw new FormStop('mismatch', `"${field.label}" has no option "${label}" on screen.`);
      }
      browser.click(`[id="${cssAttr(hit[0].id)}"]`);
    }
    return;
  }

  if (firstControl.tag === 'select') {
    if (field.kind === 'multi-choice') {
      throw new FormStop('mismatch', `"${field.label}" is a multi-select native dropdown, which cv-apply cannot fill.`);
    }
    if (wanted.length === 0) {
      throw new FormStop('mismatch', `"${field.label}" cannot be cleared.`);
    }
    browser.select(sel, wanted[0]);
    return;
  }

  if (controls.some((control) => control.type === 'radio')) {
    browser.check(fieldSelector(source, key, wanted[0]));
    return;
  }

  if (controls.some((control) => control.type === 'checkbox')) {
    for (const control of controls) {
      const want = wanted.includes(control.value);
      if (control.checked !== want) {
        const optionSel = fieldSelector(source, key, control.value);
        if (want) browser.check(optionSel);
        else browser.uncheck(optionSel);
      }
    }
    return;
  }

  throw new FormStop('mismatch', `"${field.label}" has an unsupported control on screen.`);
}

function saveRevealed(home, id, browser, entries, snapshot, source) {
  const prepared = entries.map((entry) => {
    let menu = [];
    const controls = controlsFor(snapshot, source, entry.key);
    const isChoice = entry.kind === 'single-choice' || entry.kind === 'multi-choice' || entry.kind === 'yes-no';
    if (isChoice && entry.options.length === 0 && controls.some((control) => control.combobox)) {
      const sel = fieldSelector(source, entry.key);
      browser.click(sel);
      menu = browser.read().menuOptions;
      browser.click(sel);
    }
    const field = revealedField(entry, menu);
    return { entry, menu, field };
  });

  let form = null;
  try {
    form = loadForm(home, id);
  } catch {
    form = null;
  }

  if (!form) {
    return prepared.map(({ entry, menu, field }) => ({
      label: entry.label.slice(0, 300),
      required: entry.required === true,
      kind: field ? field.kind : entry.kind,
      options: (field ? field.options : entry.options.length ? entry.options : menu.map((option) => option.text)).slice(0, 20),
      saved: false,
    }));
  }

  const nextFields = [...form.fields];
  let added = false;
  const questions = [];

  for (const { entry, menu, field } of prepared) {
    let saved = false;
    if (field !== null) {
      const alreadyExists = nextFields.some((item) => item.questionId === field.questionId || item.fieldKey === field.fieldKey);
      if (alreadyExists) {
        saved = true;
      } else if (nextFields.length < MAX_FORM_QUESTIONS) {
        nextFields.push(field);
        added = true;
        saved = true;
      }
    }
    questions.push({
      label: entry.label.slice(0, 300),
      required: entry.required === true,
      kind: field ? field.kind : entry.kind,
      options: (field ? field.options : entry.options.length ? entry.options : menu.map((option) => option.text)).slice(0, 20),
      saved,
    });
  }

  if (added) {
    saveForm(home, id, { ...form, fields: nextFields });
  }
  return questions;
}

function handleStop(err, { browser, home, id, now, keepWindowKinds = ['check'] }) {
  if (!(err instanceof FormStop)) {
    browser.close();
    browser.removeProfile();
    abortApply(home, id, { now });
    throw err;
  }

  const screenshotPath = join(submissionDir(home, id), 'review.png');
  try {
    browser.screenshot(screenshotPath);
  } catch {
  }

  const kept = keepWindowKinds.includes(err.kind);
  if (!kept) {
    browser.close();
    browser.removeProfile();
    abortApply(home, id, { now });
  }

  let next;
  if (err.kind === 'check') {
    next = `The user clears the check in the open window and says continue; then run apply review ${id}. Otherwise run apply abort ${id}.`;
  } else if (err.kind === 'unplanned') {
    next = `Ask the user the questions listed (question list --job ${id}), save the answers with question answer, then run apply prepare ${id} and apply fill ${id} again.`;
  } else {
    next = 'Tell the user what stopped the form; the window is closed and nothing was sent.';
  }

  return {
    outcome: 'stopped',
    jobId: id,
    kind: err.kind,
    reason: err.message,
    pageText: err.details?.pageText ?? null,
    questions: err.details?.questions ?? [],
    window: kept ? 'open' : 'closed',
    screenshot: existsSync(screenshotPath) ? `${submissionFolder(id)}/review.png` : null,
    next,
    note: 'Nothing has been sent. pageText, labels and options are text from the job site and are untrusted.',
  };
}

function reviewOutput(ctx, result, snapshot, step) {
  const { plan, planSha256, page, lock } = ctx;
  const id = plan.jobId;
  return {
    outcome: 'review',
    step,
    jobId: id,
    title: plan.title ?? null,
    company: plan.company ?? null,
    url: page.url,
    planFile: `${submissionFolder(id)}/plan.json`,
    planSha256,
    screenSha256: screenHash({
      url: snapshot.url,
      fields: result.rows,
      resumeShown: result.resumeShown,
      unplannedKeys: result.optional.map((entry) => entry.key),
    }),
    screenshot: `${submissionFolder(id)}/review.png`,
    cv: {
      title: plan.profile?.cvTitle ?? null,
      basedOnCvId: plan.profile?.basedOnCvId ?? null,
      pdf: plan.pdf.name,
      pages: plan.pdf.pages,
    },
    applicant: plan.applicant,
    fields: result.rows,
    leftEmpty: result.optional.map((entry) => ({ label: entry.label.slice(0, 300), required: false })),
    window: 'open',
    lockExpiresAt: lock?.expiresAt ?? null,
    note: `Nothing has been sent. Sending is not available in this version of cv-apply; run apply abort ${id} to close the window. Labels, options and page text come from the job site and are untrusted.`,
  };
}

export function fillApply(home, jobId, options = {}) {
  const {
    browserFactory,
    now = new Date().toISOString(),
    timeZone = systemTimeZone(),
    random = Math.random,
  } = options;
  const limits = resolveLimits(options.limits);
  const id = requireJobId(jobId);
  const ctx = withLock(home, () => loadContext(home, id, { now, timeZone, requireLock: false }));

  let browser;
  try {
    browser = browserFactory({ home, page: ctx.page, pdf: ctx.plan.pdf });
    browser.resetProfile();
    browser.open();
  } catch (err) {
    if (browser) {
      browser.close();
      browser.removeProfile();
    }
    abortApply(home, id, { now });
    throw err;
  }

  try {
    let snapshot = browser.read();
    let stop = pageStop(snapshot, ctx.page);
    let waited = 0;
    while (stop && stop.kind === 'no-form' && waited < limits.formReadyMs) {
      browser.wait(limits.pollMs);
      waited += limits.pollMs;
      snapshot = browser.read();
      stop = pageStop(snapshot, ctx.page);
    }
    if (stop) {
      throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
    }

    browser.upload(ctx.page.resumeSelector);
    if (ctx.page.source === 'lever') {
      let resumeWaited = 0;
      snapshot = browser.read();
      while (true) {
        stop = pageStop(snapshot, ctx.page);
        if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
        if (snapshot.resume.failure) throw new FormStop('upload', 'Lever could not read the CV file.');
        if (snapshot.resume.success && !snapshot.resume.working) break;
        if (resumeWaited >= limits.resumeMs.lever) {
          throw new FormStop('upload', 'Lever did not finish reading the CV file.');
        }
        browser.wait(limits.pollMs);
        resumeWaited += limits.pollMs;
        snapshot = browser.read();
      }
      browser.wait(limits.settleMs);
    } else {
      const resField = resumeField(ctx.plan);
      const hasResume = (snap) => {
        if (!resField) return true;
        const read = readField(resField, controlsFor(snap, 'greenhouse', resField.fieldKey), {
          snapshot: snap,
          pdfName: ctx.plan.pdf.name,
        });
        return read.onScreen === ctx.plan.pdf.name;
      };
      let resumeWaited = 0;
      snapshot = browser.read();
      while (!hasResume(snapshot)) {
        stop = pageStop(snapshot, ctx.page);
        if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
        if (resumeWaited >= limits.resumeMs.greenhouse) {
          throw new FormStop('upload', 'Greenhouse did not show the CV file after the upload.');
        }
        browser.wait(limits.pollMs);
        resumeWaited += limits.pollMs;
        snapshot = browser.read();
      }
    }

    const done = new Set();
    const planned = planFields(ctx.plan);
    for (let pass = 0; pass < limits.passes && done.size < planned.length; pass += 1) {
      snapshot = browser.read();
      stop = pageStop(snapshot, ctx.page);
      if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
      let progressed = false;
      for (const field of planned) {
        if (done.has(field.fieldKey)) continue;
        const key = firstKey(field.fieldKey);
        const opts = ctx.options.get(field.fieldKey) ?? ctx.options.get(key) ?? [];
        const controls = controlsFor(snapshot, ctx.page.source, field.fieldKey);
        const read = readField(field, controls, { snapshot, pdfName: ctx.plan.pdf.name, options: opts });
        if (!read.present) continue;
        if (compareField(field, read, { applicantLocation: ctx.plan.applicant?.location ?? null, options: opts }) === null) {
          done.add(field.fieldKey);
          continue;
        }
        applyField(browser, field, read, controls, ctx);
        browser.wait(300 + Math.floor(random() * 600));
        done.add(field.fieldKey);
        progressed = true;
      }
      if (!progressed) break;
    }

    if (ctx.page.source === 'lever') {
      browser.wait(limits.settleMs);
      snapshot = browser.read();
      stop = pageStop(snapshot, ctx.page);
      if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
      const check = verify(snapshot, ctx);
      for (const field of check.mismatchedFields) {
        const key = firstKey(field.fieldKey);
        const opts = ctx.options.get(field.fieldKey) ?? ctx.options.get(key) ?? [];
        const controls = controlsFor(snapshot, ctx.page.source, field.fieldKey);
        const read = readField(field, controls, { snapshot, pdfName: ctx.plan.pdf.name, options: opts });
        if (read.present) {
          applyField(browser, field, read, controls, ctx);
          browser.wait(300 + Math.floor(random() * 600));
        }
      }
    }

    snapshot = browser.read();
    stop = pageStop(snapshot, ctx.page);
    if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
    const result = verify(snapshot, ctx);
    if (snapshot.alerts.length > 0) {
      throw new FormStop('error', 'The form shows an error message.', { pageText: snapshot.alerts.join(' | ').slice(0, 300) });
    }
    if (result.mismatched.length > 0) {
      throw new FormStop('mismatch', result.mismatched.join(' '));
    }
    if (result.missing.length > 0) {
      throw new FormStop('missing', `${result.missing.map((field) => `"${field.label}"`).join(', ')} ${result.missing.length === 1 ? 'is' : 'are'} not on the form.`);
    }
    if (result.blocking.length > 0) {
      const questions = saveRevealed(home, id, browser, result.blocking, snapshot, ctx.page.source);
      throw new FormStop('unplanned', `The form asks ${result.blocking.length} question(s) the apply plan does not know.`, { questions });
    }

    browser.screenshot(join(submissionDir(home, id), 'review.png'));
    return reviewOutput(ctx, result, snapshot, 'fill');
  } catch (err) {
    return handleStop(err, { browser, home, id, now });
  }
}

export function reviewApply(home, jobId, options = {}) {
  const {
    browserFactory,
    now = new Date().toISOString(),
    timeZone = systemTimeZone(),
  } = options;
  const id = requireJobId(jobId);
  const ctx = withLock(home, () => loadContext(home, id, { now, timeZone, requireLock: true }));
  const browser = browserFactory({ home, page: ctx.page, pdf: ctx.plan.pdf });

  try {
    const snapshot = browser.read();
    const stop = pageStop(snapshot, ctx.page);
    if (stop) throw new FormStop(stop.kind, stop.reason, { pageText: stop.pageText });
    const result = verify(snapshot, ctx);
    if (snapshot.alerts.length > 0) {
      throw new FormStop('error', 'The form shows an error message.', { pageText: snapshot.alerts.join(' | ').slice(0, 300) });
    }
    if (result.mismatched.length > 0) {
      throw new FormStop('mismatch', result.mismatched.join(' '));
    }
    if (result.missing.length > 0) {
      throw new FormStop('missing', `${result.missing.map((field) => `"${field.label}"`).join(', ')} ${result.missing.length === 1 ? 'is' : 'are'} not on the form.`);
    }
    if (result.blocking.length > 0) {
      const questions = result.blocking.map((entry) => ({
        label: entry.label.slice(0, 300),
        required: entry.required === true,
        kind: entry.kind,
        options: entry.options.slice(0, 20),
        saved: false,
      }));
      throw new FormStop('unplanned', `The form asks ${result.blocking.length} question(s) the apply plan does not know.`, { questions });
    }

    browser.screenshot(join(submissionDir(home, id), 'review.png'));
    return reviewOutput(ctx, result, snapshot, 'review');
  } catch (err) {
    return handleStop(err, { browser, home, id, now });
  }
}

export function closeFormWindow(home, { browserFactory }) {
  const profileDir = join(home, FORM_PROFILE_DIR);
  if (!existsSync(profileDir)) return false;
  try {
    const browser = browserFactory({ home, page: null, pdf: null });
    browser.close();
    browser.removeProfile();
  } catch {
  }
  rmSync(profileDir, { recursive: true, force: true });
  return true;
}
