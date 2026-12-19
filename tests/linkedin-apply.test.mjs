import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FormStop, NUMBER_FILL_REFUSAL } from '../scripts/lib/form-page.mjs';
import {
  LINKEDIN_READ_SCRIPT,
  UPLOAD_HOOK_SCRIPT,
  classifyNotice,
  jobLabel,
  linkedinGuardScript,
  linkedinGuardVerdict,
  linkedinPage,
  linkedinScreenSha,
  linkedinSubmitOutcome,
  pageNotice,
  parseEasyApplyDialog,
  parseHtml,
  parseLinkedInRead,
  parseOtherDialog,
  phoneMatches,
  submitEvidence,
} from '../scripts/lib/linkedin-apply.mjs';
import { LINKEDIN_UPLOAD_DIR, createLinkedInBrowser } from '../scripts/lib/linkedin-browser.mjs';
import { initHome } from '../scripts/lib/store.mjs';

const fixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');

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

test('parses LinkedIn Easy Apply contact state from fixture', () => {
  const { html, refs } = withRefs(states.contact);
  const state = stateFor(refs, {
    _r_11_: { selected: ['alex@example.com'] },
    _r_13_: { selected: ['Vietnam (+84)'] },
  });
  const dialog = parseEasyApplyDialog(html, state);
  assert.equal(dialog.heading, 'Apply to Example Labs');
  assert.equal(dialog.progress, 25);
  assert.deepEqual(dialog.pages, { current: 1, total: 4 });
  assert.equal(dialog.stepTitle, 'Contact info');
  assert.equal(dialog.contact.email.onScreen, 'alex@example.com');
  assert.equal(dialog.contact.phoneCountry.onScreen, 'Vietnam (+84)');
  assert.equal(dialog.contact.phone.onScreen, '0123456789');
  assert.deepEqual(dialog.footer.map((b) => b.text), ['Next']);
  assert.equal(dialog.final, false);
  assert.deepEqual(dialog.questions, []);
  assert.equal(dialog.resume, null);
});

test('parses LinkedIn Easy Apply resume state from fixture', () => {
  const { html, refs } = withRefs(states.resume);
  const state = stateFor(refs);
  const dialog = parseEasyApplyDialog(html, state);
  assert.equal(dialog.progress, 50);
  assert.deepEqual(dialog.pages, { current: 2, total: 4 });
  assert.equal(dialog.stepTitle, 'Resume');
  assert.ok(dialog.resume);
  assert.equal(dialog.resume.uploadSlotEmpty, true);
  assert.ok(dialog.uploadRef);
  assert.deepEqual(
    dialog.resume.rows.map((r) => ({ name: r.name, date: r.date, checked: r.checked })),
    [
      { name: 'Alex_Example_Resume.pdf', date: '12/1/2026', checked: true },
      { name: 'Alex_Example_Old.pdf', date: '11/2/2026', checked: false },
    ],
  );
  assert.deepEqual(dialog.footer.map((b) => b.text), ['Back', 'Next']);
  assert.equal(dialog.final, false);
});

test('parses LinkedIn Easy Apply questions state from fixture', () => {
  const { html, refs } = withRefs(states.questions);
  const state = stateFor(refs);
  const dialog = parseEasyApplyDialog(html, state);
  assert.equal(dialog.progress, 75);
  assert.deepEqual(dialog.pages, { current: 3, total: 4 });
  assert.equal(dialog.stepTitle, 'Additional Questions');
  assert.equal(dialog.questions.length, 3);
  assert.deepEqual(
    dialog.questions.map((q) => ({ key: q.key, kind: q.kind, label: q.label, options: q.options, required: q.required, onScreen: q.onScreen })),
    [
      {
        key: 'li-32963561428',
        kind: 'yes-no',
        label: "Have you completed the following level of education: Bachelor's Degree?",
        options: ['Yes', 'No'],
        required: true,
        onScreen: 'Yes',
      },
      {
        key: 'li-32963561420',
        kind: 'text',
        label: 'How many years of work experience do you have with React.js?',
        options: [],
        required: true,
        onScreen: '6',
      },
      {
        key: 'li-32963561412',
        kind: 'text',
        label: 'How many years of work experience do you have with Swift (Programming Language)?',
        options: [],
        required: true,
        onScreen: '1',
      },
    ],
  );
  assert.deepEqual(dialog.footer.map((b) => b.text), ['Back', 'Review']);
  assert.equal(dialog.final, false);
});

test('parses LinkedIn Easy Apply review state from fixture', () => {
  const { html, refs } = withRefs(states.review);
  const state = stateFor(refs);
  const dialog = parseEasyApplyDialog(html, state);
  assert.equal(dialog.review, true);
  assert.equal(dialog.final, true);
  assert.ok(dialog.follow);
  assert.equal(dialog.follow.checked, true);
  assert.equal(dialog.follow.label, 'Follow Example Labs to stay up to date with their page');
  assert.ok(dialog.text.includes('alex@example.com'));
  assert.ok(dialog.text.includes('Alex_Example_Resume.pdf'));
  assert.deepEqual(dialog.questions, []);
});

test('parses LinkedIn discard prompt with parseOtherDialog', () => {
  const { html, refs } = withRefs(states.discard);
  const state = stateFor(refs);
  const other = parseOtherDialog(html, state);
  assert.equal(other.heading, 'Save this application?');
  assert.equal(other.isDiscardPrompt, true);
  assert.ok(other.discardRef);
  assert.ok(other.saveRef);
});

test('pageKey differs between every two fixture dialog states', () => {
  const keys = ['contact', 'resume', 'questions', 'review'].map((name) => {
    const { html, refs } = withRefs(states[name]);
    return parseEasyApplyDialog(html, stateFor(refs)).pageKey;
  });
  assert.equal(new Set(keys).size, 4);
});

test('classifyNotice detects LinkedIn stop notices and ignores benign text', () => {
  assert.equal(classifyNotice("You've reached the Easy Apply application limit for today"), 'limit');
  assert.equal(classifyNotice("You're applying too fast"), 'speed');
  assert.equal(classifyNotice('We noticed unusual activity on your account'), 'unusual-activity');
  assert.equal(classifyNotice('Your account has been temporarily restricted'), 'restriction');
  assert.equal(classifyNotice('We detected automated activity from a browser extension'), 'automation-warning');
  assert.equal(classifyNotice('Please complete this security check'), 'verification');
  assert.equal(classifyNotice('Are you a robot?'), 'captcha');

  assert.equal(classifyNotice('Application powered by LinkedIn. Learn more about AI-Assisted features'), null);
  assert.equal(classifyNotice('Resume uploaded'), null);
  assert.equal(classifyNotice('Senior Chatbot Engineer'), null);
  assert.equal(classifyNotice('Verified recruiter'), null);
  assert.equal(classifyNotice('0 notifications'), null);
});

test('pageNotice handles dialogs, alerts, toasts, sensitive inputs and challenge frames', () => {
  const baseRaw = {
    url: 'https://www.linkedin.com/jobs/view/4000000001/',
    title: 'Job',
    easyApply: null,
    otherDialogs: [],
    state: [],
    applyButton: { count: 1, ref: '1' },
    topText: '',
    alerts: [],
    toasts: [],
    iframes: [],
    sensitiveInputs: 0,
  };

  const unknownDialog = pageNotice(parseLinkedInRead({ ...baseRaw, otherDialogs: ['<dialog open><h2>Something unexpected</h2><p>Please pause</p></dialog>'] }));
  assert.equal(unknownDialog.kind, 'notice');
  assert.equal(unknownDialog.record, 'unusual-activity');

  const restrictedAlert = pageNotice(parseLinkedInRead({ ...baseRaw, alerts: ['Your account has been temporarily restricted'] }));
  assert.equal(restrictedAlert.kind, 'restriction');
  assert.equal(restrictedAlert.record, 'restriction');

  assert.equal(pageNotice(parseLinkedInRead({ ...baseRaw, toasts: ['Resume uploaded'] })), null);

  const discardTagged = withRefs(states.discard);
  const discardRead = parseLinkedInRead({
    ...baseRaw,
    otherDialogs: [discardTagged.html],
    state: [...stateFor(discardTagged.refs).values()],
  });
  assert.equal(pageNotice(discardRead, { allowDiscardPrompt: true }), null);

  const sensitive = pageNotice(parseLinkedInRead({ ...baseRaw, sensitiveInputs: 1 }));
  assert.equal(sensitive.kind, 'verification');

  const captcha = pageNotice(
    parseLinkedInRead({
      ...baseRaw,
      iframes: [{ host: 'client-api.arkoselabs.com', path: '/fc/api/', visible: true, width: 300, height: 300 }],
    }),
  );
  assert.equal(captcha.kind, 'captcha');
});

test('pageNotice allows only an empty loading Easy Apply shell when allowLoadingEasyApply is enabled', () => {
  const baseRaw = {
    url: 'https://www.linkedin.com/jobs/view/4000000001/',
    title: 'Job',
    easyApply: null,
    otherDialogs: [],
    state: [],
    applyButton: { count: 1, ref: '1' },
    topText: '',
    alerts: [],
    toasts: [],
    iframes: [],
    sensitiveInputs: 0,
  };

  const loadingShell = '<dialog data-testid="dialog" aria-labelledby="dialog-header" open=""><button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span></span></button><div><header id="dialog-header"><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><div class="mystery-ring"></div></div></div><section><h2 data-testid="toasts-title">0 notifications</h2></section></dialog>';
  const bareSpinnerShell = '<dialog data-testid="dialog" aria-labelledby="dialog-header" open=""><button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span></span></button><div><header id="dialog-header"><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><div role="progressbar"></div></div></div></dialog>';

  const loadingRead = parseLinkedInRead({ ...baseRaw, otherDialogs: [loadingShell] });
  const bareRead = parseLinkedInRead({ ...baseRaw, otherDialogs: [bareSpinnerShell] });

  assert.equal(pageNotice(loadingRead).kind, 'notice');
  assert.equal(pageNotice(loadingRead).record, 'unusual-activity');
  assert.equal(pageNotice(bareRead).kind, 'notice');
  assert.equal(pageNotice(bareRead).record, 'unusual-activity');

  assert.equal(pageNotice(loadingRead, { allowLoadingEasyApply: true }), null);
  assert.equal(pageNotice(bareRead, { allowLoadingEasyApply: true }), null);

  const contactTagged = withRefs(states.contact);
  const loadedWithExtra = parseLinkedInRead({
    ...baseRaw,
    easyApply: contactTagged.html,
    otherDialogs: [loadingShell],
    state: [...stateFor(contactTagged.refs).values()],
  });
  const loadedExtraNotice = pageNotice(loadedWithExtra, { allowLoadingEasyApply: true });
  assert.equal(loadedExtraNotice.kind, 'notice');
  assert.equal(loadedExtraNotice.record, 'unusual-activity');

  for (const html of [
    '<dialog open><h2>Something unexpected</h2><p>Please pause</p></dialog>',
    '<dialog open><h2>Apply to Crossing Hurdles</h2></dialog>',
    '<dialog open role="alertdialog"><header><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><div role="progressbar"></div></div></dialog>',
    '<dialog open><header><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><p>Unexpected text</p></div><section><h2 data-testid="toasts-title">0 notifications</h2></section></dialog>',
    '<dialog open><button type="button" data-dialog-dismiss="" aria-label="Dismiss"></button><header><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><button type="button"></button></div></dialog>',
    '<dialog open><header><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><input type="text"></div></dialog>',
    '<dialog open><header><h2>Apply to Crossing Hurdles</h2></header><div data-testid="dialog-content"><a href="https://example.com"></a></div></dialog>',
  ]) {
    const notice = pageNotice(parseLinkedInRead({ ...baseRaw, otherDialogs: [html] }), { allowLoadingEasyApply: true });
    assert.equal(notice.kind, 'notice', html);
    assert.equal(notice.record, 'unusual-activity', html);
  }

  const recognizedNotice = pageNotice(
    parseLinkedInRead({
      ...baseRaw,
      otherDialogs: ['<dialog open><header><h2>Apply to Security check</h2></header><div data-testid="dialog-content"></div></dialog>'],
    }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(recognizedNotice.kind, 'verification');

  const concurrentDialog = pageNotice(
    parseLinkedInRead({
      ...baseRaw,
      otherDialogs: [loadingShell, '<dialog open><h2>Notice</h2><p>Please pause</p></dialog>'],
    }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(concurrentDialog.kind, 'notice');
  assert.equal(concurrentDialog.record, 'unusual-activity');

  const alertWins = pageNotice(
    parseLinkedInRead({ ...baseRaw, otherDialogs: [loadingShell], alerts: ['Your account has been temporarily restricted'] }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(alertWins.kind, 'restriction');

  const toastWins = pageNotice(
    parseLinkedInRead({ ...baseRaw, otherDialogs: [loadingShell], toasts: ["You're applying too fast"] }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(toastWins.kind, 'speed');

  const sensitiveWins = pageNotice(
    parseLinkedInRead({ ...baseRaw, otherDialogs: [loadingShell], sensitiveInputs: 1 }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(sensitiveWins.kind, 'verification');

  const captchaWins = pageNotice(
    parseLinkedInRead({
      ...baseRaw,
      otherDialogs: [loadingShell],
      iframes: [{ host: 'client-api.arkoselabs.com', path: '/fc/api/', visible: true, width: 300, height: 300 }],
    }),
    { allowLoadingEasyApply: true },
  );
  assert.equal(captchaWins.kind, 'captcha');
});

test('linkedinGuardVerdict enforces strict click, fill, upload and submit rules', () => {
  const base = {
    count: 1,
    tag: 'button',
    type: 'button',
    text: 'Next',
    ariaLabel: '',
    label: '',
    autocomplete: '',
    inDialog: true,
    inEasyApply: true,
    dialogHeading: 'Apply to Example Labs',
    inFooter: true,
    dismiss: false,
    uploadMarked: false,
    formSubmit: false,
    visible: true,
    disabled: false,
  };

  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application' }, 'advance', 'Submit application'));
  assert.equal(linkedinGuardVerdict({ ...base, text: 'Submit application' }, 'submit', 'Submit application'), null);
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application', inFooter: false }, 'submit', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application', inEasyApply: false }, 'submit', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application', visible: false }, 'submit', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application', disabled: true }, 'submit', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Next' }, 'submit', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...base, text: 'Submit application' }, 'submit', 'Next'));
  assert.equal(linkedinGuardVerdict(base, 'advance', 'Next'), null);
  assert.ok(linkedinGuardVerdict({ ...base, inEasyApply: false, dialogHeading: 'Save this application?', text: 'Save', inFooter: false }, 'discard'));
  assert.equal(linkedinGuardVerdict({ ...base, inEasyApply: false, inDialog: false, inFooter: false, text: 'Easy Apply', ariaLabel: 'Easy Apply to this job' }, 'open'), null);
  assert.ok(linkedinGuardVerdict({ ...base, inEasyApply: true, inDialog: true, inFooter: false, text: 'Easy Apply', ariaLabel: 'Easy Apply to this job' }, 'open'));
  assert.equal(linkedinGuardVerdict({ ...base, tag: 'input', type: 'file', text: '', inFooter: false, uploadMarked: true, visible: false }, 'upload'), null);
  assert.equal(linkedinGuardVerdict({ ...base, tag: 'input', type: 'radio', text: '', ariaLabel: 'Are you willing to submit to a background check?', inFooter: false }, 'check'), null);
  assert.ok(linkedinGuardVerdict({ ...base, tag: 'input', type: 'password', text: '', inFooter: false }, 'fill', 'secret'));
  assert.ok(linkedinGuardVerdict({ count: 2 }, 'advance', 'Next'));
  assert.ok(linkedinGuardVerdict({ ...base, formSubmit: true }, 'advance', 'Next'));
});

test('phoneMatches validates local and international phone formats', () => {
  assert.equal(phoneMatches('+84 123 456 789', 'Vietnam (+84)', '0123456789'), true);
  assert.equal(phoneMatches('+1 555 0100', 'Vietnam (+84)', '5550100'), false);
  assert.equal(phoneMatches('0123456789', '', '123456789'), true);
  assert.equal(phoneMatches(null, '', ''), true);
  assert.equal(phoneMatches(null, '', '0123'), false);
});

test('linkedinPage checks allowed LinkedIn job URLs and rejects others', () => {
  const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });
  assert.equal(page.check('https://www.linkedin.com/jobs/view/4000000001/?trackingId=x'), null);
  assert.equal(page.check('https://www.linkedin.com/jobs/view/4000000001/apply/'), null);
  assert.ok(page.check('https://www.linkedin.com/feed/'));
  assert.ok(page.check('http://www.linkedin.com/jobs/view/4000000001/'));
  assert.ok(page.check('https://evil.example/jobs/view/4000000001/'));
});

test('in-page browser scripts compile cleanly', () => {
  assert.doesNotThrow(() => new Function(LINKEDIN_READ_SCRIPT));
  assert.doesNotThrow(() => new Function(UPLOAD_HOOK_SCRIPT));
  assert.doesNotThrow(() => new Function(linkedinGuardScript('[data-cv-apply-ref="1"]')));
  assert.ok(parseHtml('<p>ok</p>'));
});

test('createLinkedInBrowser passes session/profile flags, preserves profile dir, guards submit, and allows at most one submit click', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-browser-'));
  try {
    const home = join(dir, 'home');
    initHome(home);
    const profileDir = join(home, 'browser-profile');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'Cookies'), 'cookie-data');
    mkdirSync(join(home, LINKEDIN_UPLOAD_DIR), { recursive: true });
    writeFileSync(join(home, LINKEDIN_UPLOAD_DIR, 'temp.pdf'), 'pdf');

    const calls = [];
    let guardReply = null;
    const spawn = (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('eval')) {
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(guardReply) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    };

    const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });
    const browser = createLinkedInBrowser({ home, page, session: 'cv-apply-li', profileDir, spawn });

    guardReply = {
      count: 1,
      tag: 'button',
      type: 'button',
      text: 'Submit application',
      ariaLabel: '',
      label: '',
      autocomplete: '',
      inDialog: true,
      inEasyApply: true,
      dialogHeading: 'Apply to Example Labs',
      inFooter: true,
      dismiss: false,
      uploadMarked: false,
      formSubmit: false,
      visible: true,
      disabled: false,
    };

    assert.throws(
      () => browser.press('1', 'advance', 'Next'),
      (err) => err instanceof FormStop && err.kind === 'refused',
    );
    assert.equal(calls.some((c) => c.args.includes('click')), false);
    assert.equal(calls.some((c) => c.args.includes('eval')), true);
    assert.equal(browser.wasClicked(), false);

    browser.submit('1');
    assert.equal(browser.wasClicked(), true);
    assert.equal(calls.filter((c) => c.args.includes('click')).length, 1);

    for (const fn of [
      () => browser.press('1', 'advance', 'Next'),
      () => browser.fill('2', 'hello'),
      () => browser.check('3'),
      () => browser.submit('1'),
    ]) {
      assert.throws(fn, (err) => err instanceof FormStop && err.kind === 'refused');
    }
    assert.equal(calls.filter((c) => c.args.includes('click')).length, 1);

    const browser2 = createLinkedInBrowser({ home, page, session: 'cv-apply-li', profileDir, spawn });
    const callsBeforeRefused = calls.length;
    guardReply = { ...guardReply, inFooter: false };
    assert.throws(
      () => browser2.submit('1'),
      (err) => err instanceof FormStop && err.kind === 'refused',
    );
    assert.equal(browser2.wasClicked(), false);
    assert.equal(calls.slice(callsBeforeRefused).some((c) => c.args.includes('click')), false);

    browser.close();
    browser.removeProfile();

    for (const call of calls) {
      const idxSession = call.args.indexOf('--session');
      assert.ok(idxSession >= 0 && call.args[idxSession + 1] === 'cv-apply-li');
      assert.ok(call.args.includes('--json'));
      const idxProfile = call.args.indexOf('--profile');
      assert.ok(idxProfile >= 0 && call.args[idxProfile + 1] === profileDir);
      assert.ok(call.args.includes('--headed'));
      assert.ok(call.args.includes('--no-webmcp'));
    }

    assert.equal(existsSync(join(profileDir, 'Cookies')), true);
    assert.equal(existsSync(join(home, LINKEDIN_UPLOAD_DIR)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linkedinScreenSha hashes the Easy Apply screen subtree, ignores notification counts, and changes on Follow or path', () => {
  const url = 'https://www.linkedin.com/jobs/view/4000000001/';
  const parseReview = (html, followChecked) => {
    const tagged = withRefs(html);
    const state = stateFor(tagged.refs, { _r_5g_: { checked: followChecked } });
    return parseEasyApplyDialog(tagged.html, state);
  };

  const d1 = parseReview(states.review, true);
  const d2 = parseReview(states.review, true);
  assert.equal(linkedinScreenSha(url, d1), linkedinScreenSha(url, d2));
  assert.equal(d1.screenText.includes('notifications'), false);
  assert.equal(d1.screenText.includes('alex@example.com'), true);

  const dNotif = parseReview(states.review.replace('0 notifications', '1 notification'), true);
  assert.equal(linkedinScreenSha(url, dNotif), linkedinScreenSha(url, d1));

  const dUnchecked = parseReview(states.review, false);
  assert.notEqual(linkedinScreenSha(url, dUnchecked), linkedinScreenSha(url, d1));

  assert.notEqual(linkedinScreenSha('https://www.linkedin.com/jobs/view/4000000002/', d1), linkedinScreenSha(url, d1));
});

test('linkedinSubmitOutcome classifies invented post-submit outcomes and submitEvidence captures alerts', () => {
  const baseRaw = {
    url: 'https://www.linkedin.com/jobs/view/4000000001/',
    title: 'Senior Engineer | LinkedIn',
    easyApply: null,
    otherDialogs: [],
    state: [],
    applyButton: { count: 0, ref: '' },
    topText: '',
    alerts: [],
    toasts: [],
    iframes: [],
    sensitiveInputs: 0,
  };

  const reviewTagged = withRefs(states.review);
  const reviewModel = parseLinkedInRead({
    ...baseRaw,
    easyApply: reviewTagged.html,
    state: [...stateFor(reviewTagged.refs).values()],
  });
  assert.equal(linkedinSubmitOutcome(reviewModel).kind, 'waiting');

  const sentDialogModel = parseLinkedInRead({
    ...baseRaw,
    otherDialogs: ['<dialog open><h2>Application sent</h2><p>Your application was sent to Example Labs!</p><button type="button">Done</button></dialog>'],
  });
  assert.equal(linkedinSubmitOutcome(sentDialogModel).kind, 'confirmed');

  const reviewWithSuccessHtml = states.review.replace('Review your application</h3>', 'Review your application</h3><p>Your application was sent to Example Labs!</p>');
  const reviewWithSuccessTagged = withRefs(reviewWithSuccessHtml);
  const stillOpenModel = parseLinkedInRead({
    ...baseRaw,
    easyApply: reviewWithSuccessTagged.html,
    state: [...stateFor(reviewWithSuccessTagged.refs).values()],
  });
  assert.notEqual(linkedinSubmitOutcome(stillOpenModel).kind, 'confirmed');

  const appliedTopModel = parseLinkedInRead({
    ...baseRaw,
    topText: 'Applied 1 second ago',
  });
  assert.equal(linkedinSubmitOutcome(appliedTopModel).kind, 'confirmed');

  const limitModel = parseLinkedInRead({
    ...baseRaw,
    alerts: ["You've reached the Easy Apply application limit for today"],
  });
  const limitOutcome = linkedinSubmitOutcome(limitModel);
  assert.equal(limitOutcome.kind, 'limit');
  assert.equal(limitOutcome.record, 'limit');
  assert.ok(submitEvidence(limitModel).includes('alert:'));

  const captchaModel = parseLinkedInRead({
    ...baseRaw,
    iframes: [{ host: 'client-api.arkoselabs.com', path: '/fc/api/', visible: true, width: 400, height: 400 }],
  });
  assert.equal(linkedinSubmitOutcome(captchaModel).kind, 'captcha');

  const verificationModel = parseLinkedInRead({
    ...baseRaw,
    sensitiveInputs: 1,
  });
  assert.equal(linkedinSubmitOutcome(verificationModel).kind, 'verification');

  const failedDialogModel = parseLinkedInRead({
    ...baseRaw,
    otherDialogs: ['<dialog open><h2>Something went wrong</h2><p>Your application could not be sent.</p></dialog>'],
  });
  assert.equal(linkedinSubmitOutcome(failedDialogModel).kind, 'unclear');

  const unknownDialogModel = parseLinkedInRead({
    ...baseRaw,
    otherDialogs: ['<dialog open><h2>Add your skills</h2><p>Stand out to recruiters.</p></dialog>'],
  });
  assert.equal(linkedinSubmitOutcome(unknownDialogModel).kind, 'unclear');
});

test('parseEasyApplyDialog, linkedinGuardVerdict, and createLinkedInBrowser handle number-only inputs', (t) => {
  const numHtml = `
    <div data-sdui-screen="easyapply">
      <h2>Apply to Example Labs</h2>
      <div role="progressbar" aria-valuenow="75"></div>
      <span>Page 3 of 4</span>
      <h3>Additional Questions</h3>
      <form>
        <div class="fb-dash-form-element" data-test-form-element>
          <label for="sal_num">Expected salary (USD/year)*</label>
          <input id="sal_num" type="number" required />
        </div>
        <div class="fb-dash-form-element" data-test-form-element>
          <label for="yrs_num">How many years of work experience do you have?*</label>
          <input id="yrs_num" type="number" required />
        </div>
        <div class="fb-dash-form-element" data-test-form-element>
          <label for="not_num">Notice period</label>
          <input id="not_num" type="number" />
        </div>
      </form>
      <footer><button type="button">Next</button></footer>
    </div>
  `;
  const { html, refs } = withRefs(numHtml);
  const state = stateFor(refs);
  const dialog = parseEasyApplyDialog(html, state);
  assert.equal(dialog.questions.length, 3);
  assert.deepEqual(
    dialog.questions.map((q) => ({ label: q.label, kind: q.kind })),
    [
      { label: 'Expected salary (USD/year)', kind: 'number' },
      { label: 'How many years of work experience do you have?', kind: 'number' },
      { label: 'Notice period', kind: 'number' },
    ],
  );

  const guardBase = {
    count: 1,
    tag: 'input',
    type: 'number',
    text: '',
    ariaLabel: '',
    label: 'Expected salary (USD/year)',
    autocomplete: '',
    inDialog: true,
    inEasyApply: true,
    dialogHeading: 'Apply to Example Labs',
    inFooter: false,
    dismiss: false,
    uploadMarked: false,
    formSubmit: false,
    visible: true,
    disabled: false,
  };
  assert.equal(linkedinGuardVerdict(guardBase, 'fill', ''), null);
  assert.equal(linkedinGuardVerdict(guardBase, 'fill', '2500'), null);
  assert.equal(linkedinGuardVerdict(guardBase, 'fill', '2500.5'), null);
  for (const bad of ['2000-2500', '90,000', '2 weeks', ' 2500 ', '999999999.99999999', '0.0000001']) {
    assert.equal(linkedinGuardVerdict(guardBase, 'fill', bad), NUMBER_FILL_REFUSAL, bad);
  }

  const root = mkdtempSync(join(tmpdir(), 'cv-apply-li-num-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  initHome(home);
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir, { recursive: true });
  const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });
  const browser = createLinkedInBrowser({
    home,
    page,
    session: 'cv-apply-li',
    profileDir,
    spawn: (_bin, args) => {
      if (args.includes('eval')) {
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(guardBase) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    },
  });
  assert.throws(
    () => browser.fill('1', '2000-2500'),
    (err) => err instanceof FormStop && err.kind === 'refused' && err.details?.numberInput === true && err.message === NUMBER_FILL_REFUSAL,
  );
});

test('jobLabel and pageNotice ignore only exact closed and applied labels and still stop on notices', () => {
  const baseRaw = {
    url: 'https://www.linkedin.com/jobs/view/4000000001/',
    title: 'Senior Engineer | LinkedIn',
    easyApply: null,
    otherDialogs: [],
    state: [],
    applyButton: { count: 1, ref: '1' },
    topText: '',
    alerts: [],
    toasts: [],
    iframes: [],
    sensitiveInputs: 0,
  };

  assert.equal(jobLabel('No longer accepting applications'), 'closed');
  assert.equal(jobLabel('  No   longer\naccepting applications  '), 'closed');
  assert.equal(jobLabel('Applied 1 second ago'), 'applied');
  assert.equal(jobLabel('Applied 2 weeks ago'), 'applied');
  assert.equal(jobLabel('Applied 3 months ago'), 'applied');
  assert.equal(jobLabel('  Applied   2   weeks\tago  '), 'applied');

  for (const alerts of [
    ['No longer accepting applications'],
    ['Applied 1 second ago'],
    ['Applied 2 weeks ago'],
    ['Applied 3 months ago'],
    ['  No   longer\naccepting applications  '],
    ['  Applied   2   weeks\tago  '],
    ['No longer accepting applications', 'Applied 2 weeks ago'],
  ]) {
    assert.equal(pageNotice(parseLinkedInRead({ ...baseRaw, alerts })), null);
  }

  const stoppingCases = [
    { patch: { alerts: ['Please confirm your details'] }, kind: 'notice', record: 'unusual-activity' },
    { patch: { alerts: ['Your account has been temporarily restricted'] }, kind: 'restriction', record: 'restriction' },
    { patch: { alerts: ["You've reached the Easy Apply application limit for today"] }, kind: 'limit', record: 'limit' },
    { patch: { alerts: ['We noticed unusual activity on your account'] }, kind: 'unusual-activity', record: 'unusual-activity' },
    { patch: { otherDialogs: ['<dialog open><h2>Something unexpected</h2><p>Please pause</p></dialog>'] }, kind: 'notice', record: 'unusual-activity' },
    { patch: { iframes: [{ host: 'client-api.arkoselabs.com', path: '/fc/api/', visible: true, width: 300, height: 300 }] }, kind: 'captcha', record: 'captcha' },
    { patch: { sensitiveInputs: 1 }, kind: 'verification', record: 'verification' },
    { patch: { toasts: ["You're applying too fast"] }, kind: 'speed', record: 'speed' },
  ];

  for (const { patch, kind, record } of stoppingCases) {
    for (const prefix of [[], ['No longer accepting applications']]) {
      const alerts = [...prefix, ...(patch.alerts ?? [])];
      const notice = pageNotice(parseLinkedInRead({ ...baseRaw, ...patch, alerts }));
      assert.ok(notice);
      assert.equal(notice.kind, kind);
      assert.equal(notice.record, record);
    }
  }

  for (const nearMiss of [
    'No longer accepting applications. Please try again later',
    'LinkedIn is no longer accepting applications from you',
    'Applied filters were reset a moment ago',
    'Applied 2 weeks ago. Confirm to continue',
  ]) {
    assert.equal(jobLabel(nearMiss), null);
    const notice = pageNotice(parseLinkedInRead({ ...baseRaw, alerts: [nearMiss] }));
    assert.equal(notice.kind, 'notice');
    assert.equal(notice.record, 'unusual-activity');
  }

  const afterRaw = { ...baseRaw, applyButton: { count: 0, ref: '' } };
  assert.equal(
    linkedinSubmitOutcome(parseLinkedInRead({ ...afterRaw, topText: 'Applied 1 second ago', alerts: ['Applied 1 second ago'] })).kind,
    'confirmed',
  );
  assert.notEqual(
    linkedinSubmitOutcome(parseLinkedInRead({ ...afterRaw, topText: '', alerts: ['Applied 1 second ago'] })).kind,
    'confirmed',
  );
});
