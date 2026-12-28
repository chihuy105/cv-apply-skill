import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FormStop, NUMBER_FILL_REFUSAL, fieldTextLength } from '../scripts/lib/form-page.mjs';
import {
  CLEAR_TOGGLE_LABEL_SCRIPT,
  LINKEDIN_ONE_PAGE_RESUME_SHAPE,
  LINKEDIN_ONE_PAGE_SHAPE,
  LINKEDIN_READ_SCRIPT,
  TOGGLE_LABEL_SELECTOR,
  UPLOADING_BUTTON_TEXT,
  UPLOAD_HOOK_SCRIPT,
  canToggleHiddenInputViaLabel,
  classifyNotice,
  extractJobApplyTermsNotices,
  formatNonReviewStop,
  isOnePageLinkedInShape,
  jobLabel,
  linkedinGuardScript,
  linkedinGuardVerdict,
  linkedinPage,
  linkedinScreenSha,
  linkedinSubmitOutcome,
  markLinkedInToggleLabelScript,
  pageNotice,
  parseEasyApplyDialog,
  parseHtml,
  parseLinkedInRead,
  parseOtherDialog,
  phoneMatches,
  savedPhoneMatchesApplicant,
  submitEvidence,
} from '../scripts/lib/linkedin-apply.mjs';
import { LINKEDIN_UPLOAD_DIR, createLinkedInBrowser } from '../scripts/lib/linkedin-browser.mjs';
import { bindApplicationsAccount } from '../scripts/lib/applications.mjs';
import { listPending, prepareApply } from '../scripts/lib/apply.mjs';
import { fillApply, sendApply } from '../scripts/lib/apply-run.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { BrowserError } from '../scripts/lib/discover.mjs';
import { CASE_NETWORK, CASE_REFUSED, INITIAL_NETWORK_RETRY_DELAYS_MS, readLinkedInAccess } from '../scripts/lib/linkedin-guard.mjs';
import { saveForm } from '../scripts/lib/questions.mjs';
import { enableApply, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const fixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply.html', import.meta.url), 'utf8');
const locationFixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-location.html', import.meta.url), 'utf8');
const onePageFixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page.html', import.meta.url), 'utf8').trim();
const larionOnePageFixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page-larion.html', import.meta.url), 'utf8').trim();
const larionOnePageResumeFixtureRaw = readFileSync(new URL('./fixtures/linkedin-easy-apply-one-page-larion-resume.html', import.meta.url), 'utf8').trim();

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

test('parseEasyApplyDialog filters standalone resume success alert, retains real/validation errors and alertsInside, and marks inUploadSlot', () => {
  const slot = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>';
  const uploadedRow = '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Uploaded_CV.pdf</span></p><p>12/12/2026</p></div></div><div><div aria-label="Uploaded_CV.pdf"><input id="_r_uploaded_" aria-label="Uploaded_CV.pdf" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div></div>';
  const alertsHtml = [
    '<div role="alert">  Resume   uploaded\n  successfully  </div>',
    '<div id="error-message-upload" role="alert">Resume uploaded successfully</div>',
    '<p id="error-message-_r_16_">Please select a valid file</p>',
    '<div role="alert">File size exceeds 2MB</div>',
    '<div role="alert">Resume uploaded successfully File corrupted</div>',
  ].join('');
  const rawHtml = states.resume
    .replace(slot, uploadedRow)
    .replace('<footer>', `${alertsHtml}<footer>`);
  const { html, refs } = withRefs(rawHtml);
  const state = stateFor(refs, { _r_1a_: { checked: false }, _r_uploaded_: { checked: true } });
  const dialog = parseEasyApplyDialog(html, state);

  assert.equal(dialog.resume.uploadSlotEmpty, false);
  assert.deepEqual(
    dialog.resume.rows.map((r) => ({ id: r.id, name: r.name, checked: r.checked, inUploadSlot: r.inUploadSlot })),
    [
      { id: '_r_uploaded_', name: 'Uploaded_CV.pdf', checked: true, inUploadSlot: true },
      { id: '_r_1a_', name: 'Alex_Example_Resume.pdf', checked: false, inUploadSlot: false },
      { id: '_r_1e_', name: 'Alex_Example_Old.pdf', checked: false, inUploadSlot: false },
    ],
  );
  assert.deepEqual(dialog.errors, [
    'Resume uploaded successfully',
    'Please select a valid file',
    'File size exceeds 2MB',
    'Resume uploaded successfully File corrupted',
  ]);
  assert.deepEqual(dialog.alertsInside, [
    'Resume uploaded successfully',
    'Resume uploaded successfully',
    'File size exceeds 2MB',
    'Resume uploaded successfully File corrupted',
  ]);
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

  const suggestionBase = {
    ...base,
    tag: 'div',
    type: '',
    role: 'button',
    text: 'Ho Chi Minh City, Vietnam',
    inFooter: false,
    inListbox: true,
    inOption: true,
    inLink: false,
    hasUnsafeChild: false,
  };
  assert.equal(linkedinGuardVerdict(suggestionBase, 'suggestion', 'Ho Chi Minh City, Vietnam'), null);
  assert.equal(linkedinGuardVerdict({ ...suggestionBase, role: 'option' }, 'suggestion', 'Ho Chi Minh City, Vietnam'), null);
  assert.equal(linkedinGuardVerdict({ ...suggestionBase, tag: 'button', type: 'button', role: '' }, 'suggestion', 'Ho Chi Minh City, Vietnam'), null);
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, inEasyApply: false }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, inListbox: false }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, inOption: false }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, inFooter: true }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, inLink: true }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, hasUnsafeChild: true }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict(suggestionBase, 'suggestion', 'Hanoi, Vietnam'));
  assert.ok(linkedinGuardVerdict(suggestionBase, 'suggestion', ''));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, text: 'Submit application' }, 'suggestion', 'Submit application'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, visible: false }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
  assert.ok(linkedinGuardVerdict({ ...suggestionBase, disabled: true }, 'suggestion', 'Ho Chi Minh City, Vietnam'));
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

test('createLinkedInBrowser checkConnection enforces static HEAD probe, accepts 2xx/404/405, rejects redirects/malformed/timeouts, and maps refusals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-conn-'));
  try {
    const home = join(dir, 'home');
    initHome(home);
    const profileDir = join(home, 'browser-profile');
    mkdirSync(profileDir, { recursive: true });
    const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });

    const seenOpts = [];
    let nextReply = null;
    const spawn = (_bin, args, opts) => {
      seenOpts.push({ args, opts });
      if (typeof nextReply === 'function') return nextReply(args, opts);
      return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(nextReply) } }), stderr: '' };
    };
    const browser = createLinkedInBrowser({ home, page, session: 'cv-apply-li', profileDir, spawn });

    for (const status of [200, 204, 404, 405]) {
      nextReply = { ok: true, status, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' };
      const res = browser.checkConnection();
      assert.deepEqual(res, { ok: true, status });
    }

    const probeCall = seenOpts[0];
    assert.ok(probeCall.args.includes('eval'));
    assert.ok(probeCall.args.includes('--stdin'));
    assert.ok(Number.isFinite(probeCall.opts.timeout) && probeCall.opts.timeout > 0 && probeCall.opts.timeout <= 15000);
    assert.match(probeCall.opts.input, /location\.origin !== 'https:\/\/www\.linkedin\.com'/);
    assert.match(probeCall.opts.input, /https:\/\/www\.linkedin\.com\/robots\.txt/);
    assert.match(probeCall.opts.input, /method:\s*'HEAD'/);
    assert.match(probeCall.opts.input, /cache:\s*'no-store'/);
    assert.match(probeCall.opts.input, /redirect:\s*'manual'/);
    assert.match(probeCall.opts.input, /mode:\s*'same-origin'/);
    assert.match(probeCall.opts.input, /credentials:\s*'same-origin'/);
    assert.match(probeCall.opts.input, /referrerPolicy:\s*'no-referrer'/);
    assert.match(probeCall.opts.input, /AbortController/);

    for (const bad of [
      { ok: true, status: 0, type: 'opaqueredirect', redirected: false, url: '' },
      { ok: true, status: 302, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'basic', redirected: true, url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'basic', url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'basic', redirected: 'false', url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'cors', redirected: false, url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'default', redirected: false, url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'weird', url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: 200, type: 'basic', redirected: false, url: 'https://www.linkedin.com/login' },
      { ok: true, status: 0, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' },
      { ok: true, status: '200', type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' },
      'not-json-object',
    ]) {
      nextReply = bad;
      assert.throws(() => browser.checkConnection(), (err) => err instanceof FormStop && err.kind === 'error', JSON.stringify(bad));
    }

    nextReply = () => ({ status: 0, stdout: JSON.stringify({ success: true, data: { result: 'not json' } }), stderr: '' });
    assert.throws(() => browser.checkConnection(), (err) => err instanceof FormStop && err.kind === 'error');

    nextReply = { ok: false, kind: 'off-site', origin: 'https://example.com' };
    assert.throws(() => browser.checkConnection(), (err) => err instanceof FormStop && err.kind === 'host');

    for (const net of [
      { ok: false, kind: 'timeout', error: 'AbortError' },
      { ok: false, kind: 'network', error: 'TypeError: Failed to fetch' },
    ]) {
      nextReply = net;
      assert.throws(
        () => browser.checkConnection(),
        (err) => err instanceof FormStop && err.kind === 'error' && err.details?.issue?.case === CASE_NETWORK,
      );
    }

    nextReply = () => ({ status: null, error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' });
    assert.throws(() => browser.checkConnection(), (err) => err instanceof BrowserError && /timed out/.test(err.message));

    nextReply = { ok: true, status: 401, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' };
    assert.throws(
      () => browser.checkConnection(),
      (err) => err instanceof FormStop && err.kind === 'sign-in' && err.details?.issue?.case === CASE_REFUSED,
    );

    nextReply = { ok: true, status: 403, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' };
    assert.throws(
      () => browser.checkConnection(),
      (err) => err instanceof FormStop && err.kind === 'refused' && err.details?.issue?.case === CASE_REFUSED,
    );

    for (const code of [429, 999]) {
      nextReply = { ok: true, status: code, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' };
      assert.throws(
        () => browser.checkConnection(),
        (err) => err instanceof FormStop && err.kind === 'limit' && err.details?.record === 'limit' && err.details?.issue?.case === CASE_REFUSED,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createLinkedInBrowser with fillApply and sendApply handles dropped opens, exhaustion, mid-form drop, failed probe, and once-only submit', (t) => {
  const NOW = '2026-12-10T03:00:00.000Z';
  const TZ = 'Asia/Ho_Chi_Minh';
  const FAST_LIMITS = { formReadyMs: 50, resumeMs: { greenhouse: 50, lever: 50, ashby: 50, linkedin: 50 }, pollMs: 1, settleMs: 1, suggestMs: 5, passes: 3, confirmMs: 5, resultMs: 5, strikes: 3, linkedinPages: 10 };

  function setupHome(pdfName = 'backend.pdf') {
    const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-adapter-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, 'home');
    initHome(home);
    const profileDir = join(home, 'browser-profile');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(profileDir, 'Cookies'), 'cookie');
    updateDocument(home, 'profiles', (doc) => {
      const p = upsertProfile(doc, {
        id: 'backend',
        name: 'Backend',
        description: 'Backend roles',
        cvId: 'cv-backend-1',
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python'],
        search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
      }, NOW);
      writeFileSync(join(home, 'pdfs', pdfName), '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', { mode: 0o600 });
      p.pdf = { autoGenerate: false, ownPdf: `pdfs/${pdfName}` };
    });
    updateDocument(home, 'config', (config) => {
      setApplicant(config, { firstName: 'Alex', lastName: 'Example', email: 'alex@example.com', phone: '+84 123 456 789', location: 'Remote', currentCompany: 'Acme', links: [], cvId: 'cv-backend-1' }, { confirmed: true, now: NOW });
      enableApply(config, 'linkedin', true, NOW);
      config.autoSubmit.dailyCap = 5;
      config.browser.profileDir = 'browser-profile';
      config.browser.signedInAt = NOW;
    });
    const profilesDoc = readDocument(home, 'profiles');
    const jobId = 'linkedin:4000000001';
    updateDocument(home, 'jobs', (doc) => {
      const entry = {
        id: jobId,
        source: 'linkedin',
        sourceId: '4000000001',
        url: 'https://www.linkedin.com/jobs/view/4000000001/',
        title: 'Backend Engineer',
        company: 'Acme',
        location: 'Remote',
        easyApply: true,
        status: 'potential',
        selectedProfileId: 'backend',
        workType: 'remote',
        descriptionSha256: null,
        alternates: [],
      };
      writeJobDescription(home, entry, 'Backend Python engineer.', { source: 'detail-page', now: NOW });
      entry.cvDecision = buildCvDecisionRecord(home, profilesDoc, entry, {
        action: 'use', cvId: 'cv-backend-1', profileId: 'backend', overlapPercent: 100,
        jobTags: ['Backend', 'Python'], jobTagSource: 'input', matchedTags: ['Backend', 'Python'],
        matchedSkills: ['Python'], matchedRoles: ['Backend'], missingTags: [], missingSkills: [],
      }, NOW);
      doc.jobs[jobId] = entry;
    });
    bindApplicationsAccount(home, { account: { email: 'alex@example.com' } }, { now: NOW });
    saveForm(home, jobId, {
      source: 'linkedin',
      formUrl: 'https://www.linkedin.com/jobs/view/4000000001/',
      readFrom: 'https://www.linkedin.com/jobs/view/4000000001/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 2, total: 2 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    return { home, jobId, profileDir };
  }

  function makeAdapterFactory(home, reviewPdfName, handlers) {
    return (opts) => createLinkedInBrowser({
      ...opts,
      spawn: (_bin, args, spawnOpts) => handlers(args, spawnOpts),
    });
  }

  function makePayload(step, pdfName, uploaded) {
    if (step === 'contact') {
      const tagged = withRefs(states.contact);
      const state = [...stateFor(tagged.refs, {
        _r_11_: { selected: ['alex@example.com'] },
        _r_13_: { selected: ['Vietnam (+84)'] },
      }).values()];
      return {
        url: 'https://www.linkedin.com/jobs/view/4000000001/',
        title: 'Backend Engineer | LinkedIn',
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
        url: 'https://www.linkedin.com/jobs/view/4000000001/',
        title: 'Backend Engineer | LinkedIn',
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
      url: 'https://www.linkedin.com/jobs/view/4000000001/',
      title: 'Backend Engineer | LinkedIn',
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

  function makeFillHandlers(pdfName, { onOpen, onClose } = {}) {
    let step = 'contact';
    let uploaded = false;
    return (args, spawnOpts) => {
      if (args.includes('close')) {
        onClose?.();
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('open')) {
        const override = onOpen?.();
        if (override) return override;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('wait')) return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      if (args.includes('upload')) {
        uploaded = true;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('click')) {
        if (step === 'contact') step = 'resume';
        else if (step === 'resume' && uploaded) step = 'review';
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('screenshot')) {
        writeFileSync(args[args.indexOf('screenshot') + 1], 'png');
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('get') && args.includes('url')) return { status: 0, stdout: JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/view/4000000001/' } }), stderr: '' };
      if (args.includes('get') && args.includes('title')) return { status: 0, stdout: JSON.stringify({ success: true, data: { title: 'Backend Engineer | LinkedIn' } }), stderr: '' };
      if (args.includes('cookies')) return { status: 0, stdout: JSON.stringify({ success: true, data: { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }] } }), stderr: '' };
      if (args.includes('eval')) {
        if (spawnOpts.input.includes('scrollTop')) return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ found: true, fixed: true, url: 'https://www.linkedin.com/jobs/view/4000000001/', scrollTop: 0, view: 0, regionTop: 0, regionBottom: 0, maxScroll: 0 }) } }), stderr: '' };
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
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(makePayload(step, pdfName, uploaded)) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    };
  }

  {
    const { home, jobId } = setupHome();
    const prep = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let openCount = 0;
    let closeCount = 0;
    const sleeps = [];
    const fillFactory = makeAdapterFactory(home, prep.pdf.name, makeFillHandlers(prep.pdf.name, {
      onOpen() {
        openCount += 1;
        if (openCount === 1) return { status: 1, stdout: JSON.stringify({ success: false, error: 'net::ERR_DNS_NO_MATCHING_SUPPORTED_ALPN' }), stderr: '' };
        if (openCount === 2) return { status: 1, stdout: JSON.stringify({ success: false, error: 'net::ERR_CONNECTION_RESET' }), stderr: '' };
        return null;
      },
      onClose() {
        closeCount += 1;
      },
    }));

    const fillRes = fillApply(home, jobId, {
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: fillFactory,
    });
    assert.equal(fillRes.outcome, 'review', JSON.stringify(fillRes));
    assert.equal(openCount, 3);
    assert.equal(closeCount, 1);
    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(readLinkedInAccess(home, { now: NOW, timeZone: TZ }).pageLoads.used, 1);

    let sendClicks = 0;
    const failedProbeFactory = makeAdapterFactory(home, prep.pdf.name, (args, spawnOpts) => {
      if (args.includes('click')) {
        sendClicks += 1;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('get') && args.includes('url')) return { status: 0, stdout: JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/view/4000000001/' } }), stderr: '' };
      if (args.includes('get') && args.includes('title')) return { status: 0, stdout: JSON.stringify({ success: true, data: { title: 'Backend Engineer | LinkedIn' } }), stderr: '' };
      if (args.includes('cookies')) return { status: 0, stdout: JSON.stringify({ success: true, data: { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }] } }), stderr: '' };
      if (args.includes('eval')) {
        if (spawnOpts.input.includes('robots.txt')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: false, kind: 'network', error: 'TypeError: Failed to fetch' }) } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(makePayload('review', prep.pdf.name, true)) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    });

    const stoppedSend = sendApply(home, jobId, {
      token: fillRes.sendToken,
      account: { email: 'alex@example.com' },
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: failedProbeFactory,
    });
    assert.equal(stoppedSend.outcome, 'stopped');
    assert.equal(stoppedSend.case, CASE_NETWORK);
    assert.equal(sendClicks, 0);
    assert.deepEqual(listPending(home).pending, []);

    const { home: postHome, jobId: postJobId } = setupHome();
    const prep2 = prepareApply(postHome, postJobId, { now: NOW, timeZone: TZ });
    assert.equal(prep2.ready, true, JSON.stringify(prep2.gates));
    const fill2 = fillApply(postHome, postJobId, { now: NOW, timeZone: TZ, limits: FAST_LIMITS, random: () => 0, sleep: () => {}, linkedinBrowserFactory: makeAdapterFactory(postHome, prep2.pdf.name, makeFillHandlers(prep2.pdf.name)) });
    assert.equal(fill2.outcome, 'review');

    let postClicks = 0;
    const postDropFactory = makeAdapterFactory(postHome, prep2.pdf.name, (args, spawnOpts) => {
      if (args.includes('click')) {
        postClicks += 1;
        return { status: 1, stdout: JSON.stringify({ success: false, error: 'net::ERR_CONNECTION_CLOSED' }), stderr: '' };
      }
      if (args.includes('get') && args.includes('url')) return { status: 0, stdout: JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/view/4000000001/' } }), stderr: '' };
      if (args.includes('get') && args.includes('title')) return { status: 0, stdout: JSON.stringify({ success: true, data: { title: 'Backend Engineer | LinkedIn' } }), stderr: '' };
      if (args.includes('cookies')) return { status: 0, stdout: JSON.stringify({ success: true, data: { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }] } }), stderr: '' };
      if (args.includes('eval')) {
        if (spawnOpts.input.includes('robots.txt')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: true, status: 200, type: 'basic', redirected: false, url: 'https://www.linkedin.com/robots.txt' }) } }), stderr: '' };
        }
        if (spawnOpts.input.includes('inEasyApply')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ count: 1, tag: 'button', type: 'button', text: 'Submit application', ariaLabel: '', label: '', autocomplete: '', inDialog: true, inEasyApply: true, dialogHeading: 'Apply', inFooter: true, dismiss: false, uploadMarked: false, formSubmit: false, visible: true, disabled: false }) } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(makePayload('review', prep2.pdf.name, true)) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    });
    const unconfirmed = sendApply(postHome, postJobId, {
      token: fill2.sendToken,
      account: { email: 'alex@example.com' },
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      browserFactory: () => { throw new Error('unused'); },
      linkedinBrowserFactory: postDropFactory,
    });
    assert.equal(unconfirmed.outcome, 'unconfirmed');
    assert.equal(unconfirmed.case, CASE_NETWORK);
    assert.equal(postClicks, 1);
    assert.equal(listPending(postHome).pending.length, 1);
  }

  {
    const { home, jobId } = setupHome();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let opens = 0;
    const sleeps = [];
    const exhaustedFactory = makeAdapterFactory(home, 'backend.pdf', (args) => {
      if (args.includes('open')) {
        opens += 1;
        return { status: 1, stdout: JSON.stringify({ success: false, error: 'net::ERR_CONNECTION_CLOSED' }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    });
    const res = fillApply(home, jobId, {
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: exhaustedFactory,
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.case, CASE_NETWORK);
    assert.equal(opens, 5);
    assert.deepEqual(sleeps, INITIAL_NETWORK_RETRY_DELAYS_MS);
    assert.equal(readLinkedInAccess(home, { now: NOW, timeZone: TZ }).pageLoads.used, 0);
  }

  {
    const { home, jobId } = setupHome();
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    let opens = 0;
    const sleeps = [];
    const jobPagePayload = {
      url: 'https://www.linkedin.com/jobs/view/4000000001/',
      title: 'Backend Engineer | LinkedIn',
      easyApply: null,
      otherDialogs: [],
      state: [],
      applyButton: { count: 1, ref: '100' },
      topText: '',
      alerts: [],
      toasts: [],
      iframes: [],
      sensitiveInputs: 0,
    };
    const midDropFactory = makeAdapterFactory(home, 'backend.pdf', (args, spawnOpts) => {
      if (args.includes('open')) {
        opens += 1;
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      }
      if (args.includes('click')) {
        return { status: 1, stdout: JSON.stringify({ success: false, error: 'net::ERR_CONNECTION_CLOSED' }), stderr: '' };
      }
      if (args.includes('get') && args.includes('url')) return { status: 0, stdout: JSON.stringify({ success: true, data: { url: 'https://www.linkedin.com/jobs/view/4000000001/' } }), stderr: '' };
      if (args.includes('get') && args.includes('title')) return { status: 0, stdout: JSON.stringify({ success: true, data: { title: 'Backend Engineer | LinkedIn' } }), stderr: '' };
      if (args.includes('cookies')) return { status: 0, stdout: JSON.stringify({ success: true, data: { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }] } }), stderr: '' };
      if (args.includes('eval')) {
        if (spawnOpts.input.includes('inEasyApply')) {
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ count: 1, tag: 'button', type: 'button', text: 'Easy Apply', ariaLabel: 'Easy Apply to this job', label: '', autocomplete: '', inDialog: false, inEasyApply: false, dialogHeading: '', inFooter: false, dismiss: false, uploadMarked: false, formSubmit: false, visible: true, disabled: false }) } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(jobPagePayload) } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
    });
    const res = fillApply(home, jobId, {
      now: NOW,
      timeZone: TZ,
      limits: FAST_LIMITS,
      random: () => 0,
      sleep: (ms) => sleeps.push(ms),
      linkedinBrowserFactory: midDropFactory,
    });
    assert.equal(res.outcome, 'stopped');
    assert.equal(res.case, CASE_NETWORK);
    assert.equal(opens, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(readLinkedInAccess(home, { now: NOW, timeZone: TZ }).pageLoads.used, 1);
  }
});

test('createLinkedInBrowser fill and select deliver values via eval --stdin without argv exposure and scrub BrowserError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-stdin-'));
  try {
    const home = join(dir, 'secret-li-home');
    initHome(home);
    const profileDir = join(home, 'browser-profile');
    mkdirSync(profileDir, { recursive: true });
    const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });

    const calls = [];
    let failMode = null;
    const browser = createLinkedInBrowser({
      home,
      page,
      session: 'cv-apply-li',
      profileDir,
      spawn: (_bin, args, opts) => {
        calls.push({ args, input: opts?.input ?? '' });
        const input = String(opts?.input ?? '');
        if (args.includes('eval')) {
          const isAction = input.includes('HTMLInputElement.prototype') || input.includes('HTMLSelectElement.prototype');
          if (isAction && failMode === 'secret') {
            return {
              status: 1,
              stdout: JSON.stringify({
                success: false,
                error: `eval failed at ${home} with LiSecretFill99 and LiSecretOption77 on https://www.linkedin.com/jobs/view/4000000001/?trk=leak#hash`,
              }),
              stderr: '',
            };
          }
          if (isAction && failMode === 'eval-reason') {
            return {
              status: 0,
              stdout: JSON.stringify({
                success: true,
                data: {
                  result: JSON.stringify({
                    ok: false,
                    reason: `eval failed at ${home} with LiSecretFill99 and LiSecretOption77 on https://www.linkedin.com/jobs/view/4000000001/?trk=leak#hash`,
                  }),
                },
              }),
              stderr: '',
            };
          }
          if (isAction) {
            return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ ok: true }) } }), stderr: '' };
          }
          return {
            status: 0,
            stdout: JSON.stringify({
              success: true,
              data: {
                result: JSON.stringify({
                  count: 1,
                  tag: input.includes('data-cv-apply-ref=\\"13\\"') || input.includes('data-cv-apply-ref="13"') ? 'select' : 'input',
                  type: 'text',
                  text: '',
                  ariaLabel: 'Question',
                  label: 'Question',
                  autocomplete: '',
                  inDialog: true,
                  inEasyApply: true,
                  dialogHeading: 'Apply',
                  inFooter: false,
                  dismiss: false,
                  uploadMarked: false,
                  formSubmit: false,
                  visible: true,
                  disabled: false,
                }),
              },
            }),
            stderr: '',
          };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      },
    });

    browser.fill('12', 'LiSecretFill99');
    browser.select('13', 'LiSecretOption77');

    for (const c of calls) {
      const joined = c.args.join(' ');
      assert.equal(joined.includes('LiSecretFill99'), false);
      assert.equal(joined.includes('LiSecretOption77'), false);
    }
    assert.ok(calls.some((c) => c.args.includes('eval') && c.args.includes('--stdin') && c.input.includes('LiSecretFill99')));
    assert.ok(calls.some((c) => c.args.includes('eval') && c.args.includes('--stdin') && c.input.includes('LiSecretOption77')));

    failMode = 'secret';
    assert.throws(
      () => browser.fill('12', 'LiSecretFill99'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message, 'agent-browser eval failed (exit 1)');
        assert.equal(err.message.includes('LiSecretFill99'), false);
        assert.equal(err.message.includes('LiSecretOption77'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('trk=leak'), false);
        assert.equal(err.message.includes('#hash'), false);
        return true;
      },
    );
    assert.throws(
      () => browser.select('13', 'LiSecretOption77'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message, 'agent-browser eval failed (exit 1)');
        assert.equal(err.message.includes('LiSecretFill99'), false);
        assert.equal(err.message.includes('LiSecretOption77'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('trk=leak'), false);
        assert.equal(err.message.includes('#hash'), false);
        return true;
      },
    );

    failMode = 'eval-reason';
    assert.throws(
      () => browser.fill('12', 'LiSecretFill99'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message.includes('LiSecretFill99'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('trk=leak'), false);
        assert.equal(err.message.includes('#hash'), false);
        assert.ok(err.message.includes('<redacted>'));
        assert.ok(err.message.includes('https://www.linkedin.com/jobs/view/4000000001/'));
        return true;
      },
    );
    assert.throws(
      () => browser.select('13', 'LiSecretOption77'),
      (err) => {
        assert.equal(err instanceof BrowserError, true);
        assert.equal(err.message.includes('LiSecretOption77'), false);
        assert.equal(err.message.includes(home), false);
        assert.equal(err.message.includes('trk=leak'), false);
        assert.equal(err.message.includes('#hash'), false);
        assert.ok(err.message.includes('<redacted>'));
        assert.ok(err.message.includes('https://www.linkedin.com/jobs/view/4000000001/'));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseEasyApplyDialog collects per-question notes without polite counters, ties fieldErrors by describedby, id suffix, container, fieldset and contact phone, and preserves errors, pageKey and screenText', () => {
  const baseTagged = withRefs(states.questions);
  const baseDialog = parseEasyApplyDialog(baseTagged.html, stateFor(baseTagged.refs));
  assert.deepEqual(baseDialog.errors, []);
  assert.deepEqual(baseDialog.fieldErrors, []);
  for (const q of baseDialog.questions) {
    assert.ok(Array.isArray(q.notes));
    for (const note of q.notes) {
      assert.equal(note.includes('1/20'), false);
      assert.equal(note.includes('1 of 20 characters'), false);
    }
  }
  assert.deepEqual(baseDialog.questions[1].notes, []);

  const describedHtml = states.questions
    .replace(
      'id="_r_5c_" dir="auto" aria-describedby="_r_5c_-info"',
      'id="_r_5c_" dir="auto" aria-invalid="true" aria-describedby="_r_5c_-info custom-react-err"',
    )
    .replace(
      '<footer>',
      '<div id="custom-react-err"><p aria-live="polite">1/20</p><p>Enter a whole number</p></div><footer>',
    );
  const describedTagged = withRefs(describedHtml);
  const describedDialog = parseEasyApplyDialog(describedTagged.html, stateFor(describedTagged.refs));
  assert.deepEqual(describedDialog.fieldErrors, [
    {
      key: 'li-32963561420',
      label: 'How many years of work experience do you have with React.js?',
      text: 'Enter a whole number',
    },
  ]);
  assert.ok(describedDialog.questions[1].notes.includes('Enter a whole number'));
  assert.equal(describedDialog.questions[1].notes.some((n) => n.includes('1/20')), false);
  assert.deepEqual(describedDialog.errors, []);
  assert.equal(describedDialog.pageKey, baseDialog.pageKey);
  assert.equal(describedDialog.screenText, baseDialog.screenText.replace(' Back Review', ' Enter a whole number Back Review'));

  const suffixHtml = states.questions.replace(
    '<footer>',
    '<p id="error-message-_r_5c_">Must be numeric</p><footer>',
  );
  const suffixTagged = withRefs(suffixHtml);
  const suffixDialog = parseEasyApplyDialog(suffixTagged.html, stateFor(suffixTagged.refs));
  assert.deepEqual(suffixDialog.fieldErrors, [
    {
      key: 'li-32963561420',
      label: 'How many years of work experience do you have with React.js?',
      text: 'Must be numeric',
    },
  ]);
  assert.deepEqual(suffixDialog.errors, ['Must be numeric']);
  assert.equal(suffixDialog.pageKey, baseDialog.pageKey);

  const containerHtml = states.questions.replace(
    '<div data-testid="text-input-helper-text" id="_r_5c_-info">',
    '<p role="alert">Invalid input</p><div data-testid="text-input-helper-text" id="_r_5c_-info">',
  );
  const containerTagged = withRefs(containerHtml);
  const containerDialog = parseEasyApplyDialog(containerTagged.html, stateFor(containerTagged.refs));
  assert.deepEqual(containerDialog.fieldErrors, [
    {
      key: 'li-32963561420',
      label: 'How many years of work experience do you have with React.js?',
      text: 'Invalid input',
    },
  ]);
  assert.deepEqual(containerDialog.errors, ['Invalid input']);

  const radioHtml = states.questions.replace(
    '</fieldset>',
    '</fieldset><p id="error-message-_r_57_">Please select an option</p>',
  );
  const radioTagged = withRefs(radioHtml);
  const radioDialog = parseEasyApplyDialog(radioTagged.html, stateFor(radioTagged.refs));
  assert.deepEqual(radioDialog.fieldErrors, [
    {
      key: 'li-32963561428',
      label: "Have you completed the following level of education: Bachelor's Degree?",
      text: 'Please select an option',
    },
  ]);

  const phoneHtml = states.contact.replace(
    'aria-describedby="_r_15_-info" type="tel" value="0123456789"></div>',
    'aria-describedby="_r_15_-info" type="tel" value="0123456789"></div><p id="error-message-_r_15_">Enter a valid phone number</p>',
  );
  const phoneTagged = withRefs(phoneHtml);
  const phoneState = stateFor(phoneTagged.refs, {
    _r_11_: { selected: ['alex@example.com'] },
    _r_13_: { selected: ['Vietnam (+84)'] },
  });
  const phoneDialog = parseEasyApplyDialog(phoneTagged.html, phoneState);
  assert.deepEqual(phoneDialog.fieldErrors, [
    {
      key: 'linkedin-phone',
      label: 'Mobile phone number',
      text: 'Enter a valid phone number',
    },
  ]);

  const betweenHtml = states.questions.replace(
    '<div><p>How many years of work experience do you have with React.js?*</p>',
    '<p role="alert">Please check your answers</p><div><p>How many years of work experience do you have with React.js?*</p>',
  );
  const betweenTagged = withRefs(betweenHtml);
  const betweenDialog = parseEasyApplyDialog(betweenTagged.html, stateFor(betweenTagged.refs));
  assert.deepEqual(betweenDialog.errors, ['Please check your answers']);
  assert.deepEqual(betweenDialog.fieldErrors, []);

  const invalidOnlyCounterHtml = states.questions.replace(
    'id="_r_5c_" dir="auto"',
    'id="_r_5c_" aria-invalid="true" dir="auto"',
  );
  const invalidCounterTagged = withRefs(invalidOnlyCounterHtml);
  const invalidCounterDialog = parseEasyApplyDialog(invalidCounterTagged.html, stateFor(invalidCounterTagged.refs));
  assert.deepEqual(invalidCounterDialog.fieldErrors, []);
  assert.deepEqual(invalidCounterDialog.errors, []);
  assert.equal(invalidCounterDialog.pageKey, baseDialog.pageKey);
  assert.equal(invalidCounterDialog.screenText, baseDialog.screenText);
});

test('parseEasyApplyDialog accepts LARION one-page Contact-only fixture and rejects near misses', () => {
  const parseOnePage = (html, stateOverrides = {}) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      ...stateOverrides,
    });
    return parseEasyApplyDialog(tagged, state);
  };

  const ok = parseOnePage(onePageFixtureRaw);
  assert.equal(ok.heading, 'Apply to LARION');
  assert.equal(ok.stepTitle, 'Contact info');
  assert.equal(ok.review, false);
  assert.equal(ok.final, true);
  assert.equal(ok.onePageContactOnly, true);
  assert.deepEqual(ok.unknownControls, []);
  assert.deepEqual(ok.contact.email.options, ['alex@example.com', 'alex.work@example.com']);
  assert.deepEqual(ok.contact.phoneCountry.options, ['Andorra (+376)', 'Canada (+1)', 'Vietnam (+84)', 'United States (+1)']);
  assert.equal(ok.footer.length, 1);
  assert.equal(ok.footer[0].text, 'Submit application');
  assert.equal(ok.footer[0].visible, true);

  const noPagesText = parseOnePage(onePageFixtureRaw.replace('<p componentkey="sduiA11y_screenStart">1/1 pages</p>', ''));
  assert.equal(noPagesText.onePageContactOnly, true);

  const withFollow = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<div><input id="_r_follow_" aria-label="Follow LARION to stay up to date with their page" type="checkbox"><label for="_r_follow_"></label><p>Follow LARION to stay up to date with their page</p></div><footer>',
    ),
  );
  assert.equal(withFollow.onePageContactOnly, true);
  assert.ok(withFollow.follow);

  const extraQuestion = parseOnePage(
    onePageFixtureRaw.replace('<footer>', '<div><label for="_r_extra_">City*</label><input id="_r_extra_" type="text" value="HCMC"></div><footer>'),
  );
  assert.equal(extraQuestion.onePageContactOnly, false);

  const extraSelect = parseOnePage(
    onePageFixtureRaw.replace('<footer>', '<div><select id="_r_extra_sel_"><option value="a">A</option></select></div><footer>'),
  );
  assert.equal(extraSelect.onePageContactOnly, false);

  const extraTextarea = parseOnePage(
    onePageFixtureRaw.replace('<footer>', '<div><textarea id="_r_ta_"></textarea></div><footer>'),
  );
  assert.equal(extraTextarea.onePageContactOnly, false);

  const consentCheckbox = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<div><input id="_r_consent_" type="checkbox"><label for="_r_consent_">I agree to the Privacy Policy</label></div><footer>',
    ),
  );
  assert.equal(consentCheckbox.onePageContactOnly, false);

  const ariaConsentCheckbox = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<div role="checkbox" aria-checked="false" tabindex="0">I accept the recruitment terms</div><footer>',
    ),
  );
  assert.equal(ariaConsentCheckbox.onePageContactOnly, false);
  assert.ok(ariaConsentCheckbox.unknownControls.includes('role:checkbox'));

  const followWithConsent = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<div><input id="_r_follow_c_" aria-label="Follow LARION" type="checkbox"><label for="_r_follow_c_"></label><p>Follow LARION and agree to our Privacy Policy</p></div><footer>',
    ),
  );
  assert.equal(followWithConsent.onePageContactOnly, false);
  assert.equal(followWithConsent.follow, null);

  const nextAndSubmit = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<footer><button type="button"><span>Next</span></button>',
    ),
  );
  assert.equal(nextAndSubmit.onePageContactOnly, false);

  const reviewAndSubmit = parseOnePage(
    onePageFixtureRaw.replace(
      '<footer>',
      '<footer><button type="button"><span>Review</span></button>',
    ),
  );
  assert.equal(reviewAndSubmit.onePageContactOnly, false);

  const hiddenSubmit = parseOnePage(onePageFixtureRaw.replace('<span><span>Submit application</span></span></button>', '<span><span>Submit application</span></span></button>'), {
    '': undefined,
  });
  assert.equal(hiddenSubmit.onePageContactOnly, true);
  const { html: hiddenTagged, refs: hiddenRefs } = withRefs(onePageFixtureRaw);
  const hiddenSubmitRef = hiddenRefs.find((r) => r.innerText === 'Submit application' || r.tag === 'button' && !('data-dialog-dismiss' in r.attrs));
  const hiddenState = stateFor(hiddenRefs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
  hiddenState.get(hiddenSubmitRef.ref).visible = false;
  assert.equal(parseEasyApplyDialog(hiddenTagged, hiddenState).onePageContactOnly, false);

  const disabledSubmitState = stateFor(hiddenRefs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
  disabledSubmitState.get(hiddenSubmitRef.ref).disabled = true;
  assert.equal(parseEasyApplyDialog(hiddenTagged, disabledSubmitState).onePageContactOnly, false);

  const extraButton = parseOnePage(onePageFixtureRaw.replace('<footer>', '<button type="button">Edit</button><footer>'));
  assert.equal(extraButton.onePageContactOnly, false);

  const fileInput = parseOnePage(onePageFixtureRaw.replace('<footer>', '<input type="file"><footer>'));
  assert.equal(fileInput.onePageContactOnly, false);

  const iframe = parseOnePage(onePageFixtureRaw.replace('<footer>', '<iframe src="https://example.com"></iframe><footer>'));
  assert.equal(iframe.onePageContactOnly, false);

  const contentEditable = parseOnePage(onePageFixtureRaw.replace('<footer>', '<div contenteditable="true">note</div><footer>'));
  assert.equal(contentEditable.onePageContactOnly, false);

  const twoOfTwo = parseOnePage(onePageFixtureRaw.replace('1/1 pages', '2/2 pages'));
  assert.equal(twoOfTwo.onePageContactOnly, false);
});

test('linkedinScreenSha changes on live contact values and footer visibility/disabled state', () => {
  const url = 'https://www.linkedin.com/jobs/view/4000000001/';
  const build = ({ email = 'alex@example.com', country = 'Vietnam (+84)', phone = '0123456789', visible = true, disabled = false } = {}) => {
    const { html, refs } = withRefs(onePageFixtureRaw);
    const state = stateFor(refs, {
      _r_11_: { selected: [email] },
      _r_13_: { selected: [country] },
      _r_15_: { value: phone },
    });
    const submitRef = refs.find((r) => r.tag === 'button' && !('data-dialog-dismiss' in r.attrs));
    state.get(submitRef.ref).visible = visible;
    state.get(submitRef.ref).disabled = disabled;
    return parseEasyApplyDialog(html, state);
  };

  const base = linkedinScreenSha(url, build());
  assert.notEqual(linkedinScreenSha(url, build({ email: 'alex.work@example.com' })), base);
  assert.notEqual(linkedinScreenSha(url, build({ country: 'United States (+1)' })), base);
  assert.notEqual(linkedinScreenSha(url, build({ phone: '0987654321' })), base);
  assert.notEqual(linkedinScreenSha(url, build({ visible: false })), base);
  assert.notEqual(linkedinScreenSha(url, build({ disabled: true })), base);
});

test('extractJobApplyTermsNotices extracts English and Vietnamese apply-terms sentences and skips unrelated mentions', () => {
  const description = [
    'About the role: You will protect customer data privacy and work under flexible employment terms.',
    '1. By applying, you agree to LARION Privacy Policy (https://larion.com/privacy.html) and recruitment terms.',
    'Please apply for this role if you love TypeScript. We agree to review your application promptly.',
    'Khi ứng tuyển, bạn đồng ý với chính sách bảo mật dữ liệu cá nhân của công ty!',
    '1. by applying, you agree to larion privacy policy (https://larion.com/privacy.html) and recruitment terms.',
  ].join('\n');

  assert.deepEqual(extractJobApplyTermsNotices(description), [
    '1. By applying, you agree to LARION Privacy Policy (https://larion.com/privacy.html) and recruitment terms.',
    'Khi ứng tuyển, bạn đồng ý với chính sách bảo mật dữ liệu cá nhân của công ty!',
  ]);
  assert.deepEqual(extractJobApplyTermsNotices(''), []);
  assert.deepEqual(extractJobApplyTermsNotices(null), []);
});

test('parseEasyApplyDialog supports short Email/Phone labels on LARION fixture with strict page, type, exact-label, and duplicate guards', () => {
  const parseLarion = (html, stateOverrides = {}) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      ...stateOverrides,
    });
    return parseEasyApplyDialog(tagged, state);
  };

  const ok = parseLarion(larionOnePageFixtureRaw);
  assert.equal(ok.onePageContactOnly, true);
  assert.equal(ok.contact.email.label, 'Email');
  assert.equal(ok.contact.phoneCountry.label, 'Phone country code');
  assert.equal(ok.contact.phone.label, 'Phone');
  assert.deepEqual(ok.duplicateContacts, []);
  assert.deepEqual(ok.questions, []);
  assert.deepEqual(ok.unknownControls, []);

  const withoutStars = parseLarion(
    larionOnePageFixtureRaw
      .replace('<div>Email*</div>', '<div>Email</div>')
      .replace('<div>Phone country code*</div>', '<div>Phone country code</div>')
      .replace('<div>Phone*</div>', '<div>Phone</div>'),
  );
  assert.equal(withoutStars.onePageContactOnly, true);
  assert.equal(withoutStars.contact.email.label, 'Email');
  assert.equal(withoutStars.contact.phoneCountry.label, 'Phone country code');
  assert.equal(withoutStars.contact.phone.label, 'Phone');

  const emailAsEmailInput = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<select id="_r_11_" required=""><option value="" disabled="" hidden="">Select an option</option><option value="alex@example.com">alex@example.com</option><option value="alex.work@example.com">alex.work@example.com</option></select>',
      '<input id="_r_11_" type="email" value="alex@example.com" required="">',
    ),
    { _r_11_: { value: 'alex@example.com' } },
  );
  assert.equal(emailAsEmailInput.onePageContactOnly, false);
  assert.equal(emailAsEmailInput.contact.email, null);
  assert.ok(emailAsEmailInput.questions.some((q) => q.label === 'Email'));

  const emailAsTextInput = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<select id="_r_11_" required=""><option value="" disabled="" hidden="">Select an option</option><option value="alex@example.com">alex@example.com</option><option value="alex.work@example.com">alex.work@example.com</option></select>',
      '<input id="_r_11_" type="text" value="alex@example.com" required="">',
    ),
    { _r_11_: { value: 'alex@example.com' } },
  );
  assert.equal(emailAsTextInput.onePageContactOnly, false);
  assert.equal(emailAsTextInput.contact.email, null);
  assert.ok(emailAsTextInput.questions.some((q) => q.label === 'Email'));

  const emailNonEmailOptions = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<select id="_r_11_" required=""><option value="" disabled="" hidden="">Select an option</option><option value="alex@example.com">alex@example.com</option><option value="alex.work@example.com">alex.work@example.com</option></select>',
      '<select id="_r_11_" required=""><option value="Yes">Yes</option><option value="No">No</option></select>',
    ),
    { _r_11_: { selected: ['Yes'] } },
  );
  assert.equal(emailNonEmailOptions.onePageContactOnly, false);
  assert.equal(emailNonEmailOptions.contact.email, null);
  assert.ok(emailNonEmailOptions.questions.some((q) => q.label === 'Email'));

  const phoneAsSelect = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<input required="" id="_r_15_" dir="auto" aria-describedby="_r_15_-info" type="tel" value="0123456789">',
      '<select id="_r_15_" required=""><option value="iPhone">iPhone</option></select>',
    ),
    { _r_15_: { selected: ['iPhone'] } },
  );
  assert.equal(phoneAsSelect.onePageContactOnly, false);
  assert.equal(phoneAsSelect.contact.phone, null);
  assert.ok(phoneAsSelect.questions.some((q) => q.label === 'Phone'));

  const phoneAsCheckbox = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<input required="" id="_r_15_" dir="auto" aria-describedby="_r_15_-info" type="tel" value="0123456789">',
      '<input id="_r_15_" type="checkbox">',
    ),
    { _r_15_: { checked: false } },
  );
  assert.equal(phoneAsCheckbox.onePageContactOnly, false);
  assert.equal(phoneAsCheckbox.contact.phone, null);
  assert.ok(phoneAsCheckbox.questions.some((q) => q.label === 'Phone'));

  const nearLabelEmail = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_ref_email_">Email of your reference*</label><select id="_r_ref_email_"><option value="ref@example.com">ref@example.com</option></select></div><footer>'),
    { _r_ref_email_: { selected: ['ref@example.com'] } },
  );
  assert.equal(nearLabelEmail.onePageContactOnly, false);
  assert.equal(nearLabelEmail.duplicateContacts.length, 0);
  assert.ok(nearLabelEmail.questions.some((q) => q.label === 'Email of your reference'));

  const nearLabelPhone = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_phone_model_">Phone model you develop for*</label><input id="_r_phone_model_" type="text" value="Pixel"></div><footer>'),
  );
  assert.equal(nearLabelPhone.onePageContactOnly, false);
  assert.equal(nearLabelPhone.duplicateContacts.length, 0);
  assert.ok(nearLabelPhone.questions.some((q) => q.label === 'Phone model you develop for'));

  const nonContactPage = parseLarion(
    larionOnePageFixtureRaw.replace('<p>Contact info</p>', '<p>Additional Questions</p>'),
  );
  assert.equal(nonContactPage.onePageContactOnly, false);
  assert.equal(nonContactPage.contact.email, null);
  assert.equal(nonContactPage.contact.phoneCountry, null);
  assert.equal(nonContactPage.contact.phone, null);
  assert.equal(nonContactPage.questions.length, 3);
  assert.deepEqual(nonContactPage.questions.map((q) => q.label), ['Email', 'Phone country code', 'Phone']);

  const dupCases = [
    {
      name: 'Email address + Email',
      html: onePageFixtureRaw.replace('<footer>', '<div><label for="_r_dup_e_">Email*</label><select id="_r_dup_e_"><option value="other@example.com">other@example.com</option></select></div><footer>'),
      kind: 'email',
      labels: ['Email address', 'Email'],
    },
    {
      name: 'two Email fields',
      html: larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_dup_e2_">Email*</label><select id="_r_dup_e2_"><option value="other@example.com">other@example.com</option></select></div><footer>'),
      kind: 'email',
      labels: ['Email', 'Email'],
    },
    {
      name: 'Mobile phone number + Phone',
      html: onePageFixtureRaw.replace('<footer>', '<div><label for="_r_dup_p_">Phone*</label><input id="_r_dup_p_" type="tel" value="0999"></div><footer>'),
      kind: 'phone',
      labels: ['Mobile phone number', 'Phone'],
    },
    {
      name: 'two Phone fields',
      html: larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_dup_p2_">Phone*</label><input id="_r_dup_p2_" type="tel" value="0999"></div><footer>'),
      kind: 'phone',
      labels: ['Phone', 'Phone'],
    },
    {
      name: 'two Phone country code fields',
      html: larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_dup_c_">Phone country code*</label><select id="_r_dup_c_"><option value="us">United States (+1)</option></select></div><footer>'),
      kind: 'phoneCountry',
      labels: ['Phone country code', 'Phone country code'],
    },
  ];
  for (const dc of dupCases) {
    const parsed = parseLarion(dc.html);
    assert.equal(parsed.onePageContactOnly, false, dc.name);
    assert.deepEqual(parsed.duplicateContacts, [{ kind: dc.kind, labels: dc.labels }], dc.name);
  }

  const withPhoneError = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<div><input required="" id="_r_15_" dir="auto" aria-describedby="_r_15_-info" type="tel" value="0123456789"></div>',
      '<div><input required="" id="_r_15_" dir="auto" aria-describedby="_r_15_-info error-message-_r_15_" aria-invalid="true" type="tel" value=""><span id="error-message-_r_15_" role="alert">Enter a valid phone number</span></div>',
    ),
    { _r_15_: { value: '' } },
  );
  assert.deepEqual(withPhoneError.fieldErrors, [{ key: 'linkedin-phone', label: 'Phone', text: 'Enter a valid phone number' }]);
});

test('savedPhoneMatchesApplicant matches local and international equivalents and rejects differing numbers', () => {
  assert.equal(savedPhoneMatchesApplicant('+84 123 456 789', 'Vietnam (+84)', '0123456789'), true);
  assert.equal(savedPhoneMatchesApplicant('+84 123 456 789', 'Vietnam (+84)', '+84 123 456 789'), true);
  assert.equal(savedPhoneMatchesApplicant('0123456789', 'Vietnam (+84)', '+84 123 456 789'), true);
  assert.equal(savedPhoneMatchesApplicant('0123456789', 'Vietnam (+84)', '0123456789'), true);
  assert.equal(savedPhoneMatchesApplicant('+84 123 456 789', 'Vietnam (+84)', '0999888777'), false);
  assert.equal(savedPhoneMatchesApplicant('+84 123 456 789', 'Vietnam (+84)', '+84 999 888 777'), false);
  assert.equal(savedPhoneMatchesApplicant('', 'Vietnam (+84)', '0123456789'), false);
  assert.equal(savedPhoneMatchesApplicant('', 'Vietnam (+84)', ''), true);
});

test('parseEasyApplyDialog returns named onePageChecks, plain-word failure reasons, and formatNonReviewStop', () => {
  const parseLarion = (html, stateOverrides = {}, extraMutator = null) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      ...stateOverrides,
    });
    if (extraMutator) extraMutator(refs, state);
    return parseEasyApplyDialog(tagged, state);
  };

  const passing = parseLarion(larionOnePageFixtureRaw);
  assert.equal(passing.onePageContactOnly, true);
  assert.equal(passing.onePageChecks.length, 20);
  assert.ok(passing.onePageChecks.every((c) => c.ok === true && c.detail === null));
  assert.deepEqual(passing.onePageFailedChecks, []);
  assert.deepEqual(passing.onePageFailureReasons, []);

  const profileCardLink = parseLarion(
    larionOnePageFixtureRaw.replace('<span>Alex Example</span>', '<span role="link" tabindex="0">Alex Example</span>'),
  );
  assert.equal(profileCardLink.onePageContactOnly, false);
  assert.deepEqual(profileCardLink.onePageFailedChecks, ['no-unknown-controls']);
  assert.deepEqual(profileCardLink.onePageFailureReasons, ['an unexpected control: a link in the profile card']);

  const hiddenSubmit = parseLarion(larionOnePageFixtureRaw, {}, (refs, state) => {
    const btn = refs.find((r) => r.tag === 'button' && !('data-dialog-dismiss' in r.attrs));
    state.get(btn.ref).visible = false;
  });
  assert.deepEqual(hiddenSubmit.onePageFailedChecks, ['submit-button-visible']);
  assert.deepEqual(hiddenSubmit.onePageFailureReasons, ['Submit application button is not visible']);

  const disabledSubmit = parseLarion(larionOnePageFixtureRaw, {}, (refs, state) => {
    const btn = refs.find((r) => r.tag === 'button' && !('data-dialog-dismiss' in r.attrs));
    state.get(btn.ref).disabled = true;
  });
  assert.deepEqual(disabledSubmit.onePageFailedChecks, ['submit-button-enabled']);
  assert.deepEqual(disabledSubmit.onePageFailureReasons, ['Submit application button is disabled']);

  const hiddenEmail = parseLarion(larionOnePageFixtureRaw, { _r_11_: { selected: ['alex@example.com'], visible: false } });
  assert.deepEqual(hiddenEmail.onePageFailedChecks, ['email-contact-visible']);

  const disabledPhone = parseLarion(larionOnePageFixtureRaw, { _r_15_: { value: '0123456789', disabled: true } });
  assert.deepEqual(disabledPhone.onePageFailedChecks, ['phone-contact-enabled']);

  const hiddenCountry = parseLarion(larionOnePageFixtureRaw, { _r_13_: { selected: ['Vietnam (+84)'], visible: false } });
  assert.deepEqual(hiddenCountry.onePageFailedChecks, ['phone-country-visible']);

  const nextAndSubmit = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<footer><button type="button"><span>Next</span></button>'),
  );
  assert.deepEqual(nextAndSubmit.onePageFailedChecks, ['single-footer-button', 'no-advance-or-back-button']);

  const twoOfTwo = parseLarion(larionOnePageFixtureRaw.replace('1/1 pages', '2/2 pages'));
  assert.deepEqual(twoOfTwo.onePageFailedChecks, ['single-page-indicator']);
  assert.deepEqual(twoOfTwo.onePageFailureReasons, ['page counter shows 2/2 pages instead of 1/1']);

  const extraTextQ = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<div><label for="_r_city_">City*</label><input id="_r_city_" type="text" value="HCMC"></div><footer>'),
  );
  assert.deepEqual(extraTextQ.onePageFailedChecks, ['no-extra-questions', 'no-unknown-controls']);
  assert.deepEqual(extraTextQ.onePageFailureReasons, [
    '1 extra question field (text)',
    'an unexpected control: a text input in the dialog body',
  ]);

  const consentCheckbox = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<div><input id="_r_c_" type="checkbox"><label for="_r_c_">I agree</label></div><footer>'),
  );
  assert.deepEqual(consentCheckbox.onePageFailedChecks, ['no-extra-questions', 'no-unknown-controls']);

  const fileInput = parseLarion(larionOnePageFixtureRaw.replace('<footer>', '<input type="file"><footer>'));
  assert.deepEqual(fileInput.onePageFailedChecks, ['no-unknown-controls']);
  assert.deepEqual(fileInput.onePageFailureReasons, ['an unexpected control: a file upload input in the dialog body']);

  const iframe = parseLarion(larionOnePageFixtureRaw.replace('<footer>', '<iframe src="https://example.com"></iframe><footer>'));
  assert.deepEqual(iframe.onePageFailedChecks, ['no-unknown-controls']);

  const contentEditable = parseLarion(larionOnePageFixtureRaw.replace('<footer>', '<div contenteditable="true">note</div><footer>'));
  assert.deepEqual(contentEditable.onePageFailedChecks, ['no-unknown-controls']);

  const missingEmail = parseLarion(
    larionOnePageFixtureRaw.replace('<label for="_r_11_"><div>Email*</div></label>', '<label for="_r_11_"><div>Account</div></label>'),
  );
  assert.ok(missingEmail.onePageFailedChecks.includes('email-contact-present'));

  const resumeSection = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<footer>',
      '<fieldset role="radiogroup"><div id="easyApplyUploadedResumeRef"></div><input id="_r_res_" type="radio" aria-label="Alex.pdf"><label for="_r_res_"></label></fieldset><footer>',
    ),
  );
  assert.ok(resumeSection.onePageFailedChecks.includes('no-resume-section'));

  const uploadBtn = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<button type="button">Upload resume</button><footer>'),
  );
  assert.ok(uploadBtn.onePageFailedChecks.includes('no-upload-button'));

  const hiddenExtraBtn = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<button id="_r_extra_btn_" type="button">Edit</button><footer>'),
    { _r_extra_btn_: { visible: false } },
  );
  assert.deepEqual(hiddenExtraBtn.onePageFailedChecks, ['no-unknown-controls']);
  assert.deepEqual(hiddenExtraBtn.onePageFailureReasons, ['an unexpected control: a hidden button in the dialog body']);

  const noDialogStop = formatNonReviewStop(null);
  assert.deepEqual(noDialogStop, {
    reason: "LinkedIn's last Easy Apply page is not its Review your application page (no Easy Apply dialog is open); nothing was sent.",
    failedChecks: ['no-dialog'],
    failedCheckReasons: ['no Easy Apply dialog is open'],
  });

  const page1Stop = formatNonReviewStop(passing, { pageIndex: 1 });
  assert.deepEqual(page1Stop, {
    reason: "LinkedIn's last Easy Apply page is not its Review your application page (not the first page of the Easy Apply dialog); nothing was sent.",
    failedChecks: ['first-page'],
    failedCheckReasons: ['not the first page of the Easy Apply dialog'],
  });

  const reviewHeadingStop = formatNonReviewStop(passing, { expectReviewHeading: true });
  assert.deepEqual(reviewHeadingStop, {
    reason: "LinkedIn's last Easy Apply page is not its Review your application page (page has no Review your application heading); nothing was sent.",
    failedChecks: ['not-review-page'],
    failedCheckReasons: ['page has no Review your application heading'],
  });

  const noSubmitReviewStop = formatNonReviewStop(
    parseLarion(larionOnePageFixtureRaw.replace('<span><span>Submit application</span></span>', '<span><span>Next</span></span>')),
    { expectReviewHeading: true },
  );
  assert.deepEqual(noSubmitReviewStop, {
    reason: "LinkedIn's last Easy Apply page is not its Review your application page (footer has no Submit application button); nothing was sent.",
    failedChecks: ['has-submit-button'],
    failedCheckReasons: ['footer has no Submit application button'],
  });
});

test('parseEasyApplyDialog accepts fixture-backed <a href><span role="link"> and progressbar while rejecting unsafe variants', () => {
  const parseLarion = (html, stateOverrides = {}, extraMutator = null) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      ...stateOverrides,
    });
    if (extraMutator) extraMutator(refs, state);
    return parseEasyApplyDialog(tagged, state);
  };

  const sduiCardOk = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<p><span>Alex Example</span></p>',
      '<a href="https://www.linkedin.com/in/example/"><div><figure><svg aria-hidden="true"></svg><img alt="Alex" src="https://example.com/a.png"></figure><p><span role="link" tabindex="0">Alex Example</span></p></div></a>',
    ),
  );
  assert.equal(sduiCardOk.onePageContactOnly, true);

  const nativeAnchorRoleLinkOk = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<footer>',
      '<p><a href="https://www.linkedin.com/help/linkedin/answer/a507694/" role="link">Learn more</a></p><footer>',
    ),
  );
  assert.equal(nativeAnchorRoleLinkOk.onePageContactOnly, true);

  const progressOk = parseLarion(
    larionOnePageFixtureRaw.replace(
      '<footer>',
      '<progress value="100" max="100"></progress><div role="progressbar" aria-valuenow="100"></div><footer>',
    ),
  );
  assert.equal(progressOk.onePageContactOnly, true);

  const rejectedCases = [
    [
      'standalone span role=link outside a[href]',
      larionOnePageFixtureRaw.replace('<footer>', '<p><span role="link" tabindex="0">Terms</span></p><footer>'),
    ],
    [
      'span role=link inside <a> without href',
      larionOnePageFixtureRaw.replace('<p><span>Alex Example</span></p>', '<a tabindex="0"><p><span role="link">Alex Example</span></p></a>'),
    ],
    [
      'div role=link inside a[href]',
      larionOnePageFixtureRaw.replace('<p><span>Alex Example</span></p>', '<a href="https://www.linkedin.com/in/example/"><div role="link">Alex Example</div></a>'),
    ],
    [
      'span role=button inside a[href]',
      larionOnePageFixtureRaw.replace('<footer>', '<a href="https://www.linkedin.com/"><span role="button">Click</span></a><footer>'),
    ],
    [
      'checkbox inside a[href]',
      larionOnePageFixtureRaw.replace('<footer>', '<a href="https://www.linkedin.com/"><input type="checkbox"></a><footer>'),
    ],
    [
      'close button without data-dialog-dismiss',
      larionOnePageFixtureRaw.replace('data-dialog-dismiss=""', ''),
    ],
    [
      'submit button outside footer',
      larionOnePageFixtureRaw.replace('<footer><button type="button" componentkey="78309afa-b331-46c7-998a-b2b5ad206357"><span><span>Submit application</span></span></button></footer>', '<button type="button"><span><span>Submit application</span></span></button><footer></footer>'),
    ],
  ];
  for (const [name, html] of rejectedCases) {
    assert.equal(parseLarion(html).onePageContactOnly, false, name);
  }

  const hiddenExtraButton = parseLarion(
    larionOnePageFixtureRaw.replace('<footer>', '<button id="_r_hid_" type="button">Hidden</button><footer>'),
    { _r_hid_: { visible: false } },
  );
  assert.equal(hiddenExtraButton.onePageContactOnly, false);
});

test('parseEasyApplyDialog builds sanitized outline with zero PII, tokens, or URLs and respects depth/node caps', () => {
  const { html, refs } = withRefs(
    larionOnePageFixtureRaw
      .replace('Apply to LARION', 'Apply to Secret Corp')
      .replace('Alex Example', 'Jane Secret Applicant')
      .replace('Senior Engineer at Example Corp', '123 Secret Street, Apt 99')
      .replace('0123456789', '+1-555-867-5309')
      .replace(
        '<footer>',
        '<div id="secret-id-999" class="secret-class" componentkey="secret-ck" aria-label="Secret Name" role="secret-token-value">'
        + '<a href="https://evil.example.com/path?token=cvk_secret12345678" role="link">Secret Link</a>'
        + '<input id="_r_sec_" type="secret-type-value" value="secret-field-val">'
        + '</div><footer>',
      ),
  );
  const state = stateFor(refs, {
    _r_11_: { selected: ['jane.secret@example.com'] },
    _r_13_: { selected: ['Vietnam (+84)'] },
    _r_15_: { value: '+1-555-867-5309' },
    _r_sec_: { value: 'secret-field-val' },
  });
  const parsed = parseEasyApplyDialog(html, state);
  const serialized = JSON.stringify(parsed.outline);

  for (const forbidden of [
    'Secret Corp',
    'Jane Secret Applicant',
    '123 Secret Street',
    '555-867-5309',
    'jane.secret@example.com',
    'alex@example.com',
    'evil.example.com',
    'cvk_secret12345678',
    'secret-id-999',
    'secret-class',
    'secret-ck',
    'Secret Name',
    'Secret Link',
    'secret-token-value',
    'secret-type-value',
    'secret-field-val',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `outline must not leak "${forbidden}"`);
  }

  assert.equal(parsed.outline.summary.isContactPage, true);
  assert.deepEqual(parsed.outline.summary.matchedContacts, ['email', 'phoneCountry', 'phone']);
  assert.equal(parsed.outline.truncated, false);

  const flatNodes = [];
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    flatNodes.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(parsed.outline.tree);

  const emailNode = flatNodes.find((n) => n.contactField === 'email');
  assert.equal(emailNode.tag, 'select');
  assert.equal(emailNode.optionCount, 3);
  assert.equal(emailNode.visible, true);
  assert.equal(emailNode.disabled, false);
  assert.equal(emailNode.region, 'dialog body');

  const otherRoleNode = flatNodes.find((n) => n.role === 'other');
  assert.ok(otherRoleNode);
  const otherTypeInput = flatNodes.find((n) => n.unknownControl === 'input:other');
  assert.ok(otherTypeInput);
  assert.equal(otherTypeInput.type, 'other');

  const wideHtml = `<dialog open><div>${'<label>L</label>'.repeat(230)}</div></dialog>`;
  const wideParsed = parseEasyApplyDialog(wideHtml, new Map());
  assert.equal(wideParsed.outline.truncated, true);

  const wideWithUnknownHtml = `<dialog open><div>${'<label>L</label>'.repeat(230)}<button type="button">Extra</button></div></dialog>`;
  const wideWithUnknown = parseEasyApplyDialog(wideWithUnknownHtml, new Map());
  assert.equal(wideWithUnknown.outline.truncated, true);
  const wideUnknownNodes = [];
  const walkWide = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkWide(item);
      return;
    }
    wideUnknownNodes.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkWide(child);
    }
  };
  walkWide(wideWithUnknown.outline.tree);
  assert.equal(wideUnknownNodes.some((n) => n.tag === 'button' && n.unknownControl === 'button'), true);
  assert.equal(wideUnknownNodes.some((n) => n.tag === 'label'), true);

  const allUnknownHtml = `<dialog open><div>${'<button type="button">B</button>'.repeat(230)}</div></dialog>`;
  const allUnknown = parseEasyApplyDialog(allUnknownHtml, new Map());
  const allUnknownNodes = [];
  const walkAllUnknown = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkAllUnknown(item);
      return;
    }
    allUnknownNodes.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkAllUnknown(child);
    }
  };
  walkAllUnknown(allUnknown.outline.tree);
  assert.equal(allUnknownNodes.filter((n) => n.unknownControl === 'button').length, 230);

  const deepHtml = `<dialog open>${'<section>'.repeat(30)}<p>Deep</p>${'</section>'.repeat(30)}</dialog>`;
  const deepParsed = parseEasyApplyDialog(deepHtml, new Map());
  assert.equal(deepParsed.outline.truncated, true);
});

test('LINKEDIN_READ_SCRIPT records visibility for non-input Easy Apply elements without shifting primary refs', () => {
  assert.doesNotThrow(() => new Function(LINKEDIN_READ_SCRIPT));

  const makeEl = (tag, attrs = {}, opts = {}) => {
    const attrMap = { ...attrs };
    return {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      isConnected: true,
      id: attrMap.id ?? '',
      value: opts.value ?? '',
      checked: opts.checked === true,
      disabled: opts.disabled === true,
      selectedOptions: opts.selectedOptions ?? [],
      innerText: opts.innerText ?? '',
      outerHTML: opts.outerHTML ?? `<${tag}></${tag}>`,
      parentElement: opts.parentElement ?? null,
      children: [],
      getAttribute(k) { return Object.hasOwn(attrMap, k) ? attrMap[k] : null; },
      setAttribute(k, v) { attrMap[k] = String(v); },
      removeAttribute(k) { delete attrMap[k]; },
      hasAttribute(k) { return Object.hasOwn(attrMap, k); },
      getBoundingClientRect() { return opts.rect ?? { width: 100, height: 24 }; },
      contains(other) { return other === this || this.children.includes(other); },
      querySelectorAll(sel) {
        if (sel === 'input, select, textarea, button, a[href]') return opts.primary ?? [];
        if (sel.includes('[role]:not')) return opts.extra ?? [];
        return [];
      },
      querySelector(sel) {
        if (sel.includes('data-sdui-screen')) return opts.hasSdui ? {} : null;
        return null;
      },
    };
  };

  const primaryInput = makeEl('input', { type: 'tel', id: 'p1' });
  const roleLink = makeEl('span', { role: 'link' }, { rect: { width: 80, height: 18 } });
  const hiddenRoleBtn = makeEl('div', { role: 'button' }, { rect: { width: 0, height: 0 } });
  const easyDialog = makeEl('dialog', { open: '' }, {
    hasSdui: true,
    primary: [primaryInput],
    extra: [primaryInput, roleLink, hiddenRoleBtn],
    outerHTML: '<dialog open><div data-sdui-screen="easyapply"></div></dialog>',
  });

  const globals = {
    location: { href: 'https://www.linkedin.com/jobs/view/4000000001/' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    document: {
      title: 'Test Job',
      querySelectorAll(sel) {
        if (sel === '[data-cv-apply-ref]') return [];
        if (sel.startsWith('dialog[open]')) return [easyDialog];
        return [];
      },
      querySelector() { return null; },
    },
  };
  const fn = new Function(...Object.keys(globals), `return ${LINKEDIN_READ_SCRIPT};`);
  const parsed = JSON.parse(fn(...Object.values(globals)));
  assert.equal(parsed.state.length, 3);
  assert.deepEqual(
    parsed.state.map((s) => ({ ref: s.ref, tag: s.tag, visible: s.visible })),
    [
      { ref: '1', tag: 'input', visible: true },
      { ref: '2', tag: 'span', visible: true },
      { ref: '3', tag: 'div', visible: false },
    ],
  );
});

test('parseEasyApplyDialog recognises one-page-contact-resume, allows strict resume controls, rejects unsafe variants, and hashes resume state', () => {
  const parseLarionResume = (html, stateOverrides = {}, extraMutator = null) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      _r_1a_: { visible: false, checked: true },
      _r_1e_: { visible: false, checked: false },
      _r_1g_: { visible: false, checked: false },
      ...stateOverrides,
    });
    if (extraMutator) extraMutator(refs, state);
    return parseEasyApplyDialog(tagged, state);
  };

  assert.equal(isOnePageLinkedInShape(LINKEDIN_ONE_PAGE_SHAPE), true);
  assert.equal(isOnePageLinkedInShape(LINKEDIN_ONE_PAGE_RESUME_SHAPE), true);
  assert.equal(isOnePageLinkedInShape('multi-page'), false);

  const valid = parseLarionResume(larionOnePageResumeFixtureRaw);
  assert.equal(valid.onePageWithResume, true);
  assert.equal(valid.onePageContactOnly, false);
  assert.equal(valid.onePageShape, LINKEDIN_ONE_PAGE_RESUME_SHAPE);
  assert.deepEqual(valid.unknownControls, []);
  assert.deepEqual(valid.onePageFailedChecks, []);
  assert.equal(valid.resume?.uploadSlotEmpty, true);
  assert.equal(valid.resume?.rows.length, 3);
  assert.equal(valid.follow?.checked, true);

  const withoutFollow = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03"><div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03"><div><div><div><input id="_r_5g_" tabindex="0" aria-label="Follow LARION to stay up to date with their page" type="checkbox" checked=""><label for="_r_5g_"></label></div></div><div><p>Follow LARION to stay up to date with their page</p></div></div></div></div>',
      '',
    ),
  );
  assert.equal(withoutFollow.onePageWithResume, true);
  assert.equal(withoutFollow.follow, null);
  assert.deepEqual(withoutFollow.unknownControls, []);

  const scopedFileInUploadContainer = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<span><span>Upload resume</span></span></button>',
      '<span><span>Upload resume</span></span></button><input id="_r_up_" type="file" aria-label="Upload resume">',
    ),
  );
  assert.equal(scopedFileInUploadContainer.onePageWithResume, true);
  assert.deepEqual(scopedFileInUploadContainer.unknownControls, []);

  const markedFileInput = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<footer>',
      '<input id="_r_up_" type="file" data-cv-apply-upload="" aria-label="CV PDF"><footer>',
    ),
  );
  assert.equal(markedFileInput.onePageWithResume, true);
  assert.deepEqual(markedFileInput.unknownControls, []);

  const uploadedSlotHtml = larionOnePageResumeFixtureRaw.replace(
    '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>',
    '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Alex_Custom.pdf</span></p><p>12/26/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_uploaded_" aria-label="Alex_Custom.pdf" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div>',
  );
  const postUpload = parseLarionResume(uploadedSlotHtml, {
    _r_1a_: { visible: false, checked: false },
    _r_uploaded_: { visible: false, checked: true },
  });
  assert.equal(postUpload.onePageWithResume, true);
  assert.deepEqual(postUpload.unknownControls, []);
  assert.equal(postUpload.resume?.uploadSlotEmpty, false);
  assert.equal(postUpload.resume?.rows.some((r) => r.inUploadSlot && r.checked && r.name === 'Alex_Custom.pdf'), true);

  const extraText = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace('<footer>', '<div><label for="_r_q_">City*</label><input id="_r_q_" type="text" value="HCMC"></div><footer>'),
  );
  assert.equal(extraText.onePageWithResume, false);
  assert.deepEqual(extraText.onePageFailedChecks, ['no-extra-questions', 'no-unknown-controls']);

  const consentCheck = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace('<footer>', '<div><input id="_r_c_" type="checkbox"><label for="_r_c_">I agree</label></div><footer>'),
  );
  assert.equal(consentCheck.onePageWithResume, false);
  assert.deepEqual(consentCheck.onePageFailedChecks, ['no-extra-questions', 'no-unknown-controls']);

  const consentRole = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace('<footer>', '<div role="checkbox" aria-checked="false">I consent</div><footer>'),
  );
  assert.equal(consentRole.onePageWithResume, false);
  assert.deepEqual(consentRole.onePageFailedChecks, ['no-unknown-controls']);

  const consentFollow = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      'Follow LARION to stay up to date with their page</p>',
      'Follow LARION and agree to terms</p>',
    ),
  );
  assert.equal(consentFollow.follow, null);
  assert.equal(consentFollow.onePageWithResume, false);
  assert.deepEqual(consentFollow.onePageFailedChecks, ['no-extra-questions', 'no-unknown-controls']);

  const extraBtnInRow = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank" componentkey="2483a5e3-b79a-4bb1-adbe-cae68af79fdb">',
      '<button type="button">Delete</button><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank" componentkey="2483a5e3-b79a-4bb1-adbe-cae68af79fdb">',
    ),
  );
  assert.equal(extraBtnInRow.onePageWithResume, false);
  assert.deepEqual(extraBtnInRow.onePageFailedChecks, ['no-unknown-controls']);

  const extraBtnOutside = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace('<footer>', '<button type="button">Extra</button><footer>'),
  );
  assert.equal(extraBtnOutside.onePageWithResume, false);
  assert.deepEqual(extraBtnOutside.onePageFailedChecks, ['no-unknown-controls']);

  const secondRoleBtnInRow = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank" componentkey="2483a5e3-b79a-4bb1-adbe-cae68af79fdb">',
      '<div role="button" tabindex="0">Second</div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank" componentkey="2483a5e3-b79a-4bb1-adbe-cae68af79fdb">',
    ),
  );
  assert.equal(secondRoleBtnInRow.onePageWithResume, false);
  assert.deepEqual(secondRoleBtnInRow.onePageFailedChecks, ['no-unknown-controls']);

  const outsideCoverLetterFile = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace('<footer>', '<input id="_r_cl_" type="file" aria-label="Cover letter"><footer>'),
  );
  assert.equal(outsideCoverLetterFile.onePageWithResume, false);
  assert.deepEqual(outsideCoverLetterFile.onePageFailedChecks, ['no-unknown-controls']);

  const insideCoverLetterFile = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<span><span>Upload resume</span></span></button>',
      '<span><span>Upload resume</span></span></button><input id="_r_cl2_" type="file" aria-label="Cover letter">',
    ),
  );
  assert.equal(insideCoverLetterFile.onePageWithResume, false);
  assert.deepEqual(insideCoverLetterFile.onePageFailedChecks, ['no-unknown-controls']);

  const twoFileInputs = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<span><span>Upload resume</span></span></button>',
      '<span><span>Upload resume</span></span></button><input id="_r_f1_" type="file"><input id="_r_f2_" type="file">',
    ),
  );
  assert.equal(twoFileInputs.onePageWithResume, false);
  assert.deepEqual(twoFileInputs.onePageFailedChecks, ['no-unknown-controls']);

  const hiddenUpload = parseLarionResume(larionOnePageResumeFixtureRaw, {}, (refs, state) => {
    const uploadRef = refs.find((r) => r.tag === 'button' && r.attrs.componentkey === 'ef218b86-c3e4-4ad1-a8ec-43434a3cbe37').ref;
    state.get(uploadRef).visible = false;
  });
  assert.equal(hiddenUpload.onePageWithResume, false);
  assert.deepEqual(hiddenUpload.onePageFailedChecks, ['upload-button-visible']);

  const disabledUpload = parseLarionResume(larionOnePageResumeFixtureRaw, {}, (refs, state) => {
    const uploadRef = refs.find((r) => r.tag === 'button' && r.attrs.componentkey === 'ef218b86-c3e4-4ad1-a8ec-43434a3cbe37').ref;
    state.get(uploadRef).disabled = true;
  });
  assert.equal(disabledUpload.onePageWithResume, false);
  assert.deepEqual(disabledUpload.onePageFailedChecks, ['upload-button-enabled']);

  const fieldsetNoUpload = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<div><button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Upload resume</span></span></button></div>',
      '',
    ),
  );
  assert.equal(fieldsetNoUpload.onePageWithResume, false);
  assert.equal(fieldsetNoUpload.onePageContactOnly, false);
  assert.ok(fieldsetNoUpload.onePageFailedChecks.includes('no-resume-section'));

  const uploadNoFieldset = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(/<fieldset[\s\S]*?<\/fieldset>/, ''),
  );
  assert.equal(uploadNoFieldset.onePageWithResume, false);
  assert.equal(uploadNoFieldset.onePageContactOnly, false);
  assert.ok(uploadNoFieldset.onePageFailedChecks.includes('no-upload-button'));

  const contactOnlyDialog = parseLarionResume(larionOnePageFixtureRaw);
  assert.deepEqual(
    formatNonReviewStop(valid, { expectedShape: LINKEDIN_ONE_PAGE_SHAPE }).failedChecks,
    ['no-resume-section', 'no-upload-button'],
  );
  assert.deepEqual(
    formatNonReviewStop(contactOnlyDialog, { expectedShape: LINKEDIN_ONE_PAGE_RESUME_SHAPE }).failedChecks,
    ['resume-section-present', 'upload-button-present'],
  );

  // linkedinScreenSha sensitivity on one-page-contact-resume
  const url = 'https://www.linkedin.com/jobs/view/4000000001/';
  const sameNameSlotHtml = larionOnePageResumeFixtureRaw
    .replace('Alex_Example_Resume.pdf', 'Alex_CV.pdf')
    .replace('Alex_Example_Resume.pdf', 'Alex_CV.pdf')
    .replace('Alex_Example_Resume.pdf', 'Alex_CV.pdf')
    .replace(
      '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>',
      '<div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"><div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Alex_CV.pdf</span></p><p>12/26/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_uploaded_" aria-label="Alex_CV.pdf" tabindex="0" type="radio" checked="" name="radio-group-_r_16_"><label for="_r_uploaded_"></label></div></div></div></div>',
    );
  const shaUploadedChecked = linkedinScreenSha(
    url,
    parseLarionResume(sameNameSlotHtml, { _r_1a_: { visible: false, checked: false }, _r_uploaded_: { visible: false, checked: true } }),
  );
  const shaOldSameNameChecked = linkedinScreenSha(
    url,
    parseLarionResume(sameNameSlotHtml, { _r_1a_: { visible: false, checked: true }, _r_uploaded_: { visible: false, checked: false } }),
  );
  assert.notEqual(shaUploadedChecked, shaOldSameNameChecked);

  const shaSlotEmpty = linkedinScreenSha(url, valid);
  const shaSlotFilled = linkedinScreenSha(url, postUpload);
  assert.notEqual(shaSlotEmpty, shaSlotFilled);

  const shaFollowUnchecked = linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_5g_: { checked: false } }));
  assert.notEqual(shaFollowUnchecked, shaSlotEmpty);

  const shaEmailChanged = linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_11_: { selected: ['alex.work@example.com'] } }));
  assert.notEqual(shaEmailChanged, shaSlotEmpty);

  const shaPhoneChanged = linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_15_: { value: '0999888777' } }));
  assert.notEqual(shaPhoneChanged, shaSlotEmpty);

  const withSuccessAlert = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
      '<div role="alert">Resume uploaded successfully</div><div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
    ),
  );
  assert.equal(linkedinScreenSha(url, withSuccessAlert), shaSlotEmpty);
});

test('parseEasyApplyDialog accepts strict single-button Resume uploaded successfully notice, keeps screenSha stable, rejects unsafe variants, and collapses 25 resume rows while preserving unknown controls', () => {
  const parseLarionResume = (html, stateOverrides = {}) => {
    const { html: tagged, refs } = withRefs(html);
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      _r_1a_: { visible: false, checked: true },
      _r_1e_: { visible: false, checked: false },
      _r_1g_: { visible: false, checked: false },
      ...stateOverrides,
    });
    return parseEasyApplyDialog(tagged, state);
  };

  const url = 'https://www.linkedin.com/jobs/view/4000000001/';
  const baseDialog = parseLarionResume(larionOnePageResumeFixtureRaw);
  const baseSha = linkedinScreenSha(url, baseDialog);

  const toastSectionVariants = [
    '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert"><p>Resume uploaded successfully</p><button type="button" aria-label="Dismiss notification"><svg role="img"></svg></button></div></section>',
    '<section><h2 data-testid="toasts-title">1 notification</h2><div role="status"><span>Resume uploaded successfully</span><button type="button">×</button></div></section>',
    '<section><h2 data-testid="toasts-title">1 notification</h2><div><p>Resume uploaded successfully</p><button type="button">Dismiss</button></div></section>',
    '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert"><p>Resume uploaded successfully</p><div role="button" tabindex="0" aria-label="Close notification">×</div></div></section>',
  ];
  for (const variant of toastSectionVariants) {
    const html = larionOnePageResumeFixtureRaw.replace('<section><h2 data-testid="toasts-title">0 notifications</h2></section>', variant);
    const parsed = parseLarionResume(html);
    assert.equal(parsed.onePageWithResume, true, variant);
    assert.deepEqual(parsed.errors, [], variant);
    assert.deepEqual(parsed.unknownControls, [], variant);
    assert.deepEqual(parsed.unknownControlDetails, [], variant);
    assert.equal(linkedinScreenSha(url, parsed), baseSha, variant);
  }

  const directChildNotice = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '</dialog>',
      '<div role="alert">Resume uploaded successfully<button type="button" aria-label="Close">×</button></div></dialog>',
    ),
  );
  assert.equal(directChildNotice.onePageWithResume, true);
  assert.deepEqual(directChildNotice.errors, []);
  assert.deepEqual(directChildNotice.unknownControls, []);
  assert.equal(linkedinScreenSha(url, directChildNotice), baseSha);

  for (const inlineNotice of [
    '<div role="alert">Resume uploaded successfully<button type="button" aria-label="Dismiss">×</button></div>',
    '<div role="status">Resume uploaded successfully<button type="button">Dismiss</button></div>',
    '<div><p>Resume uploaded successfully</p><button type="button" aria-label="Close notification"></button></div>',
    '<div><p>Resume uploaded successfully</p></div>',
  ]) {
    const parsed = parseLarionResume(
      larionOnePageResumeFixtureRaw.replace(
        '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
        `${inlineNotice}<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">`,
      ),
    );
    assert.equal(parsed.onePageWithResume, true, inlineNotice);
    assert.deepEqual(parsed.errors, [], inlineNotice);
    assert.deepEqual(parsed.unknownControls, [], inlineNotice);
    assert.equal(linkedinScreenSha(url, parsed), baseSha, inlineNotice);
  }

  const inlineRealChange = parseLarionResume(
    larionOnePageResumeFixtureRaw.replace(
      '<div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
      '<div>Extra unexpected notice</div><div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">',
    ),
  );
  assert.notEqual(linkedinScreenSha(url, inlineRealChange), baseSha);
  assert.notEqual(
    linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_11_: { selected: ['alex.work@example.com'] } })),
    baseSha,
  );
  assert.notEqual(
    linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_5g_: { checked: false } })),
    baseSha,
  );
  assert.notEqual(
    linkedinScreenSha(url, parseLarionResume(larionOnePageResumeFixtureRaw, { _r_1a_: { visible: false, checked: false }, _r_1e_: { visible: false, checked: true } })),
    baseSha,
  );

  const unsafeVariants = [
    {
      name: 'second button inside same notice',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert"><p>Resume uploaded successfully</p><button type="button">×</button><button type="button">Dismiss</button></div></section>',
      ),
    },
    {
      name: 'second Resume uploaded successfully notice with button',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">2 notifications</h2><div role="alert">Resume uploaded successfully<button type="button">×</button></div><div role="alert">Resume uploaded successfully<button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'second unknown button elsewhere alongside valid notice',
      html: larionOnePageResumeFixtureRaw
        .replace(
          '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
          '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully<button type="button">×</button></div></section>',
        )
        .replace('<footer>', '<button type="button">Extra</button><footer>'),
    },
    {
      name: 'button outside separate notice in dialog',
      html: larionOnePageResumeFixtureRaw.replace(
        '</dialog>',
        '<div role="alert">Resume uploaded successfully</div><button type="button">×</button></dialog>',
      ),
    },
    {
      name: 'notice with extra terms text',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully. By applying you agree<button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'notice with Profile updated text',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Profile updated<button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'notice containing link',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<a href="https://example.com">View</a><button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'notice containing input',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<input type="text"><button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'notice containing interactive role',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<span role="checkbox"></span><button type="button">×</button></div></section>',
      ),
    },
    {
      name: 'notice button type=submit',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="submit">×</button></div></section>',
      ),
    },
    {
      name: 'notice button type=reset',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="reset">×</button></div></section>',
      ),
    },
    {
      name: 'notice button formaction',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="button" formaction="/apply">×</button></div></section>',
      ),
    },
    {
      name: 'notice button form attr',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="button" form="f">×</button></div></section>',
      ),
    },
    {
      name: 'notice inside form',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><form><div>Resume uploaded successfully<button type="button">×</button></div></form></section>',
      ),
    },
    {
      name: 'notice button text Submit',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="button">Submit</button></div></section>',
      ),
    },
    {
      name: 'notice button aria-label Submit application',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div>Resume uploaded successfully<button type="button" aria-label="Submit application">×</button></div></section>',
      ),
    },
    {
      name: 'notice with id=error-message-upload',
      html: larionOnePageResumeFixtureRaw.replace(
        '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div id="error-message-upload" role="alert">Resume uploaded successfully<button type="button">×</button></div></section>',
      ),
      expectError: true,
    },
    {
      name: 'notice on Contact-only page without resume section',
      html: larionOnePageFixtureRaw.replace(
        '</dialog>',
        '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert">Resume uploaded successfully<button type="button">×</button></div></section></dialog>',
      ),
      contactOnly: true,
    },
  ];

  for (const variant of unsafeVariants) {
    const parsed = parseLarionResume(variant.html);
    assert.equal(parsed.onePageWithResume, false, variant.name);
    if (variant.contactOnly) {
      assert.equal(parsed.onePageContactOnly, false, variant.name);
    }
    assert.ok(parsed.onePageFailedChecks.includes('no-unknown-controls'), variant.name);
    assert.ok(parsed.unknownControls.length >= 1, variant.name);
    if (variant.expectError) {
      assert.ok(parsed.errors.length >= 1, variant.name);
    }
  }

  // 25 saved resume rows collapse in dialog outline and preserve trailing unknown control + ancestors + siblings
  const makeSavedRow = (idx, extraInside = '') =>
    `<div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Secret_Resume_${idx}.pdf</span></p><p>12/1/2026</p></div>${extraInside}<a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SECRET_${idx}" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_row_${idx}_" aria-label="Secret_Resume_${idx}.pdf" tabindex="0" type="radio" name="radio-group-_r_16_"${idx === 1 ? ' checked=""' : ''}><label for="_r_row_${idx}_"></label></div></div></div>`;
  const rows25Html = Array.from({ length: 25 }, (_, i) => makeSavedRow(i + 1)).join('');
  const fieldsetReplacement = `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div><div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>${rows25Html}</div></fieldset>`;
  const html25WithTrailingUnknown = larionOnePageResumeFixtureRaw
    .replace(/<fieldset[\s\S]*?<\/fieldset>/, fieldsetReplacement)
    .replace(
      '<section><h2 data-testid="toasts-title">0 notifications</h2></section>',
      '<section><h2 data-testid="toasts-title">1 notification</h2><div role="alert"><button type="button">Unexpected</button></div></section>',
    );
  const parsed25 = parseLarionResume(html25WithTrailingUnknown, { _r_row_1_: { visible: false, checked: true } });
  assert.equal(parsed25.outline.truncated, false);
  const serialized25 = JSON.stringify(parsed25.outline);
  assert.equal(serialized25.includes('Secret_Resume_'), false);
  assert.equal(serialized25.includes('SECRET_'), false);
  assert.equal(serialized25.includes('Unexpected'), false);

  const flat25 = [];
  const walk25 = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk25(item);
      return;
    }
    flat25.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk25(child);
    }
  };
  walk25(parsed25.outline.tree);

  const collapsedPlaceholders25 = flat25.filter((n) => typeof n.collapsedResumeRows === 'number');
  assert.deepEqual(collapsedPlaceholders25.map((n) => n.collapsedResumeRows), [24]);
  assert.equal(flat25.some((n) => n.tag === 'button' && n.unknownControl === 'button'), true);
  assert.equal(flat25.some((n) => n.tag === 'section' && Array.isArray(n.children) && n.children.some((c) => c.tag === 'h2') && n.children.some((c) => c.role === 'alert')), true);

  // 25 saved resume rows where row #10 contains an unknown button
  const rows25WithRow10UnknownHtml = Array.from({ length: 25 }, (_, i) =>
    makeSavedRow(i + 1, i + 1 === 10 ? '<button type="button">Row10Btn</button>' : ''),
  ).join('');
  const html25Row10 = larionOnePageResumeFixtureRaw.replace(
    /<fieldset[\s\S]*?<\/fieldset>/,
    `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div><div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>${rows25WithRow10UnknownHtml}</div></fieldset>`,
  );
  const parsed25Row10 = parseLarionResume(html25Row10, { _r_row_1_: { visible: false, checked: true } });
  const flatRow10 = [];
  const walkRow10 = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkRow10(item);
      return;
    }
    flatRow10.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkRow10(child);
    }
  };
  walkRow10(parsed25Row10.outline.tree);
  assert.deepEqual(
    flatRow10.filter((n) => typeof n.collapsedResumeRows === 'number').map((n) => n.collapsedResumeRows),
    [8, 15],
  );
  assert.equal(flatRow10.some((n) => n.tag === 'button' && n.unknownControl === 'button'), true);
  assert.equal(flatRow10.filter((n) => n.tag === 'input' && n.type === 'radio').length, 2);
});

test('parseEasyApplyDialog recognises disabled Uploading button state, keeps resume section and outline clean, and rejects unsafe variants', () => {
  assert.equal(UPLOADING_BUTTON_TEXT, 'Uploading');

  const parseLarionResume = (html, stateOverrides = {}, mutateState = null, { emptyState = false } = {}) => {
    const { html: tagged, refs } = withRefs(html);
    if (emptyState) {
      return parseEasyApplyDialog(tagged, new Map());
    }
    const state = stateFor(refs, {
      _r_11_: { selected: ['alex@example.com'] },
      _r_13_: { selected: ['Vietnam (+84)'] },
      _r_1a_: { visible: false, checked: true },
      _r_1e_: { visible: false, checked: false },
      _r_1g_: { visible: false, checked: false },
      ...stateOverrides,
    });
    if (mutateState) mutateState(refs, state);
    return parseEasyApplyDialog(tagged, state);
  };

  const replaceUploadBtn = (html, btnHtml) =>
    html.replace('<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Upload resume</span></span></button>', btnHtml);

  const flattenTree = (tree) => {
    const nodes = [];
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      nodes.push(node);
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(tree);
    return nodes;
  };

  const uploadingVariants = [
    {
      name: 'stateByRef disabled Uploading with svg title spinner and file input',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><svg><title>Loading</title></svg><span><span>Uploading</span></span></button><input type="file" data-cv-apply-upload="">',
      ),
      mutateState: (refs, state) => {
        const ref = refs.find((r) => r.tag === 'button' && r.attrs.componentkey === 'ef218b86-c3e4-4ad1-a8ec-43434a3cbe37').ref;
        state.get(ref).disabled = true;
      },
    },
    {
      name: 'stateByRef disabled Uploading with role=progressbar',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><div role="progressbar"></div><span><span>Uploading</span></span></button>',
      ),
      mutateState: (refs, state) => {
        const ref = refs.find((r) => r.tag === 'button' && r.attrs.componentkey === 'ef218b86-c3e4-4ad1-a8ec-43434a3cbe37').ref;
        state.get(ref).disabled = true;
      },
    },
    {
      name: 'ASCII Uploading... variant',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading...</span></span></button>',
      ),
    },
    {
      name: 'Unicode Uploading… variant',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading\u2026</span></span></button>',
      ),
    },
    {
      name: 'HTML disabled attribute with empty stateByRef',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading</span></span></button>',
      ),
      emptyState: true,
    },
    {
      name: 'HTML aria-disabled=true with empty stateByRef',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" aria-disabled="true" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading</span></span></button>',
      ),
      emptyState: true,
    },
  ];

  for (const variant of uploadingVariants) {
    const dialog = parseLarionResume(variant.html, {}, variant.mutateState ?? null, { emptyState: variant.emptyState === true });
    assert.equal(dialog.resumeUploading, true, variant.name);
    assert.equal(dialog.uploadRef, null, variant.name);
    assert.notEqual(dialog.resume, null, variant.name);
    assert.equal(dialog.onePageWithResume, false, variant.name);
    assert.equal(dialog.onePageShape, null, variant.name);
    assert.deepEqual(dialog.onePageFailedChecks, ['upload-button-enabled'], variant.name);
    assert.deepEqual(dialog.unknownControls, [], variant.name);
    assert.deepEqual(dialog.unknownControlDetails, [], variant.name);
    assert.equal(dialog.outline.summary.hasResumeSection, true, variant.name);
    assert.equal(dialog.outline.summary.hasUploadButton, true, variant.name);
    assert.equal(dialog.outline.summary.resumeUploading, true, variant.name);
    assert.equal(dialog.outline.summary.unknownControlCount, 0, variant.name);
    const flat = flattenTree(dialog.outline.tree);
    assert.equal(flat.some((n) => Boolean(n.unknownControl)), false, variant.name);
    assert.equal(flat.some((n) => n.tag === 'button' && n.uploadButton === true), true, variant.name);
  }

  // 25 saved rows while Uploading collapses cleanly with zero unknownControls
  const makeSavedRow = (idx) =>
    `<div data-display-contents="true"><div><div><div role="button" tabindex="0"><p>PDF</p><p><span>Secret_Uploading_${idx}.pdf</span></p><p>12/1/2026</p></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SECRET_${idx}" target="_blank"><svg role="img"></svg></a></div><div><input id="_r_up_${idx}_" aria-label="Secret_Uploading_${idx}.pdf" tabindex="0" type="radio" name="radio-group-_r_16_"${idx === 1 ? ' checked=""' : ''}><label for="_r_up_${idx}_"></label></div></div></div>`;
  const rows25 = Array.from({ length: 25 }, (_, i) => makeSavedRow(i + 1)).join('');
  const html25Uploading = replaceUploadBtn(
    larionOnePageResumeFixtureRaw.replace(
      /<fieldset[\s\S]*?<\/fieldset>/,
      `<fieldset aria-describedby="error-message-_r_16_" role="radiogroup"><div><div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>${rows25}</div></fieldset>`,
    ),
    '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><svg><title>Loading</title></svg><span><span>Uploading</span></span></button>',
  );
  const parsed25 = parseLarionResume(html25Uploading, { _r_up_1_: { visible: false, checked: true } });
  assert.equal(parsed25.resumeUploading, true);
  assert.equal(parsed25.outline.truncated, false);
  assert.equal(parsed25.outline.summary.hasResumeSection, true);
  assert.equal(parsed25.outline.summary.hasUploadButton, true);
  assert.equal(parsed25.outline.summary.resumeUploading, true);
  assert.equal(parsed25.outline.summary.unknownControlCount, 0);
  const flat25 = flattenTree(parsed25.outline.tree);
  assert.deepEqual(
    flat25.filter((n) => typeof n.collapsedResumeRows === 'number').map((n) => n.collapsedResumeRows),
    [24],
  );
  assert.equal(flat25.some((n) => Boolean(n.unknownControl)), false);

  // Rejection cases where resumeUploading must be false
  const rejectionCases = [
    {
      name: 'enabled Uploading button',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading</span></span></button>',
      ),
    },
    {
      name: 'hidden disabled Uploading button',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" disabled="" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Uploading</span></span></button>',
      ),
      mutateState: (refs, state) => {
        const ref = refs.find((r) => r.tag === 'button' && r.attrs.componentkey === 'ef218b86-c3e4-4ad1-a8ec-43434a3cbe37').ref;
        state.get(ref).visible = false;
      },
    },
    {
      name: 'disabled Uploading button without resume fieldset (Contact-only page)',
      html: larionOnePageFixtureRaw.replace(
        '<footer>',
        '<div><button type="button" disabled=""><span><span>Uploading</span></span></button></div><footer>',
      ),
    },
    {
      name: 'disabled Uploading button inside footer',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '',
      ).replace(
        '<footer>',
        '<footer><button type="button" disabled=""><span><span>Uploading</span></span></button>',
      ),
    },
    {
      name: 'simultaneous Upload resume and disabled Uploading buttons',
      html: replaceUploadBtn(
        larionOnePageResumeFixtureRaw,
        '<button type="button" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Upload resume</span></span></button><button type="button" disabled=""><span><span>Uploading</span></span></button>',
      ),
    },
  ];

  for (const c of rejectionCases) {
    const dialog = parseLarionResume(c.html, {}, c.mutateState ?? null);
    assert.equal(dialog.resumeUploading, false, c.name);
    assert.equal(dialog.outline.summary.resumeUploading, false, c.name);
    assert.equal(dialog.onePageWithResume, false, c.name);
    assert.equal(dialog.onePageContactOnly, false, c.name);
  }
});

test('canToggleHiddenInputViaLabel and linkedinGuardVerdict enforce strict hidden toggle rules and keep other actions strictly hidden-refused', () => {
  const validLabel = {
    visibleCount: 1,
    pointsToTarget: true,
    hasControlOrLink: false,
    inInteractiveAncestor: false,
    inFooter: false,
    disabled: false,
    ariaLabel: '',
    text: '',
  };
  const baseHiddenCheckbox = {
    count: 1,
    tag: 'input',
    type: 'checkbox',
    checked: true,
    text: '',
    ariaLabel: 'Follow LARION to stay up to date with their page',
    label: '',
    autocomplete: '',
    inDialog: true,
    inEasyApply: true,
    dialogHeading: 'Apply to LARION',
    inFooter: false,
    dismiss: false,
    uploadMarked: false,
    formSubmit: false,
    visible: false,
    disabled: false,
    toggleLabel: validLabel,
  };

  assert.equal(canToggleHiddenInputViaLabel(baseHiddenCheckbox, 'uncheck'), true);
  assert.equal(linkedinGuardVerdict(baseHiddenCheckbox, 'uncheck'), null);

  const uncheckedCheckbox = { ...baseHiddenCheckbox, checked: false, ariaLabel: 'Yes' };
  assert.equal(canToggleHiddenInputViaLabel(uncheckedCheckbox, 'check'), true);
  assert.equal(linkedinGuardVerdict(uncheckedCheckbox, 'check'), null);

  const uncheckedRadio = { ...uncheckedCheckbox, type: 'radio', checked: false };
  assert.equal(canToggleHiddenInputViaLabel(uncheckedRadio, 'check'), true);
  assert.equal(linkedinGuardVerdict(uncheckedRadio, 'check'), null);

  assert.equal(canToggleHiddenInputViaLabel({ ...baseHiddenCheckbox, checked: false }, 'uncheck'), false);
  assert.ok(linkedinGuardVerdict({ ...baseHiddenCheckbox, checked: false }, 'uncheck'));
  assert.equal(canToggleHiddenInputViaLabel({ ...baseHiddenCheckbox, type: 'radio', checked: true }, 'uncheck'), false);
  assert.ok(linkedinGuardVerdict({ ...baseHiddenCheckbox, type: 'radio', checked: true }, 'uncheck'));
  assert.equal(canToggleHiddenInputViaLabel(baseHiddenCheckbox, 'check'), false);
  assert.ok(linkedinGuardVerdict(baseHiddenCheckbox, 'check'));
  assert.equal(canToggleHiddenInputViaLabel({ ...uncheckedRadio, checked: true }, 'check'), false);
  assert.ok(linkedinGuardVerdict({ ...uncheckedRadio, checked: true }, 'check'));

  const badToggleCases = [
    ['visibleCount 0', { toggleLabel: { ...validLabel, visibleCount: 0 } }],
    ['visibleCount 2', { toggleLabel: { ...validLabel, visibleCount: 2 } }],
    ['pointsToTarget false', { toggleLabel: { ...validLabel, pointsToTarget: false } }],
    ['hasControlOrLink true', { toggleLabel: { ...validLabel, hasControlOrLink: true } }],
    ['inInteractiveAncestor true', { toggleLabel: { ...validLabel, inInteractiveAncestor: true } }],
    ['inFooter true', { toggleLabel: { ...validLabel, inFooter: true } }],
    ['toggleLabel disabled', { toggleLabel: { ...validLabel, disabled: true } }],
    ['inEasyApply false', { inEasyApply: false }],
    ['info disabled', { disabled: true }],
    ['info formSubmit', { formSubmit: true }],
    ['toggleLabel text sensitive', { toggleLabel: { ...validLabel, text: 'Enter verification code' } }],
    ['toggleLabel ariaLabel sensitive', { toggleLabel: { ...validLabel, ariaLabel: 'Sign in' } }],
    ['missing toggleLabel', { toggleLabel: null }],
  ];
  for (const [name, override] of badToggleCases) {
    const info = { ...baseHiddenCheckbox, ...override };
    assert.equal(canToggleHiddenInputViaLabel(info, 'uncheck'), false, name);
    assert.ok(linkedinGuardVerdict(info, 'uncheck'), name);
  }

  const nonToggleHiddenCases = [
    ['fill', { tag: 'input', type: 'text' }, 'abc'],
    ['select', { tag: 'select', type: '' }, 'abc'],
    ['open', { tag: 'button', type: 'button', inDialog: false, inEasyApply: false, ariaLabel: 'Easy Apply to this job' }, ''],
    ['advance', { tag: 'button', type: 'button', inFooter: true, text: 'Next' }, 'Next'],
    ['upload-button', { tag: 'button', type: 'button', text: 'Upload resume' }, ''],
    ['dismiss', { tag: 'button', type: 'button', dismiss: true, ariaLabel: 'Dismiss' }, ''],
    ['discard', { tag: 'button', type: 'button', inEasyApply: false, dialogHeading: 'Save this application?', text: 'Discard' }, ''],
    ['submit', { tag: 'button', type: 'button', inFooter: true, text: 'Submit application' }, 'Submit application'],
  ];
  for (const [action, override, expected] of nonToggleHiddenCases) {
    const info = { ...baseHiddenCheckbox, ...override, visible: false, toggleLabel: validLabel };
    assert.match(linkedinGuardVerdict(info, action, expected), new RegExp(`refused to ${action}: the target is hidden\\.`));
  }

  assert.doesNotThrow(() => new Function(markLinkedInToggleLabelScript('[data-cv-apply-ref="1"]', 'uncheck')));
  assert.doesNotThrow(() => new Function(CLEAR_TOGGLE_LABEL_SCRIPT));
});

test('createLinkedInBrowser toggles hidden inputs via verified label click, cleans up on error, preserves visible native toggles, and honors headed flag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-toggle-'));
  try {
    const home = join(dir, 'home');
    initHome(home);
    const profileDir = join(home, 'browser-profile');
    mkdirSync(profileDir, { recursive: true });
    const page = linkedinPage({ source: 'linkedin', sourceId: '4000000001' });

    const validLabel = {
      visibleCount: 1,
      pointsToTarget: true,
      hasControlOrLink: false,
      inInteractiveAncestor: false,
      inFooter: false,
      disabled: false,
      ariaLabel: '',
      text: '',
    };

    const runWithStub = ({ guardInfo, markReply = { ok: true }, failClick = false, headed }) => {
      const calls = [];
      const spawn = (_bin, args, opts) => {
        calls.push({ args, input: opts?.input ?? '' });
        if (args.includes('eval')) {
          const script = String(opts?.input ?? '');
          if (script.includes('data-cv-apply-toggle-label') && script.includes('cleared')) {
            return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify({ cleared: true }) } }), stderr: '' };
          }
          if (script.includes('data-cv-apply-toggle-label')) {
            return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(markReply) } }), stderr: '' };
          }
          return { status: 0, stdout: JSON.stringify({ success: true, data: { result: JSON.stringify(guardInfo) } }), stderr: '' };
        }
        if (failClick && args.includes('click')) {
          return { status: 1, stdout: JSON.stringify({ success: false, error: 'click failed' }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ success: true, data: {} }), stderr: '' };
      };
      const browser = createLinkedInBrowser({ home, page, session: 'cv-apply-li-test', profileDir, ...(headed === undefined ? {} : { headed }), spawn });
      return { browser, calls };
    };

    // 1. Hidden checked checkbox uncheck marks label, clicks TOGGLE_LABEL_SELECTOR, and clears marker
    {
      const { browser, calls } = runWithStub({
        guardInfo: {
          count: 1,
          tag: 'input',
          type: 'checkbox',
          checked: true,
          text: '',
          ariaLabel: 'Follow LARION to stay up to date with their page',
          label: '',
          autocomplete: '',
          inDialog: true,
          inEasyApply: true,
          dialogHeading: 'Apply to LARION',
          inFooter: false,
          dismiss: false,
          uploadMarked: false,
          formSubmit: false,
          visible: false,
          disabled: false,
          toggleLabel: validLabel,
        },
      });
      browser.uncheck('7');
      assert.equal(calls.some((c) => c.args.includes('uncheck')), false);
      assert.equal(calls.filter((c) => c.args.includes('click') && c.args.includes(TOGGLE_LABEL_SELECTOR)).length, 1);
      assert.equal(calls.some((c) => c.args.includes('eval') && c.input.includes('data-cv-apply-toggle-label') && !c.input.includes('cleared')), true);
      assert.equal(calls.some((c) => c.args.includes('eval') && c.input.includes('cleared')), true);
      assert.equal(calls.every((c) => c.args.includes('--headed')), true);
    }

    // 2. Hidden checkbox uncheck still clears temporary label marker when click throws
    {
      const { browser, calls } = runWithStub({
        failClick: true,
        headed: false,
        guardInfo: {
          count: 1,
          tag: 'input',
          type: 'checkbox',
          checked: true,
          text: '',
          ariaLabel: 'Follow LARION',
          label: '',
          autocomplete: '',
          inDialog: true,
          inEasyApply: true,
          dialogHeading: 'Apply to LARION',
          inFooter: false,
          dismiss: false,
          uploadMarked: false,
          formSubmit: false,
          visible: false,
          disabled: false,
          toggleLabel: validLabel,
        },
      });
      assert.throws(() => browser.uncheck('7'), BrowserError);
      assert.equal(calls.some((c) => c.args.includes('eval') && c.input.includes('cleared')), true);
      assert.equal(calls.some((c) => c.args.includes('--headed')), false);
    }

    // 3. Hidden unchecked radio and checkbox check use shared label click + cleanup
    for (const type of ['radio', 'checkbox']) {
      const { browser, calls } = runWithStub({
        guardInfo: {
          count: 1,
          tag: 'input',
          type,
          checked: false,
          text: '',
          ariaLabel: 'Yes',
          label: 'Yes',
          autocomplete: '',
          inDialog: true,
          inEasyApply: true,
          dialogHeading: 'Apply to Example',
          inFooter: false,
          dismiss: false,
          uploadMarked: false,
          formSubmit: false,
          visible: false,
          disabled: false,
          toggleLabel: { ...validLabel, text: 'Yes' },
        },
      });
      browser.check('9');
      assert.equal(calls.some((c) => c.args.includes('check')), false);
      assert.equal(calls.filter((c) => c.args.includes('click') && c.args.includes(TOGGLE_LABEL_SELECTOR)).length, 1);
      assert.equal(calls.some((c) => c.args.includes('eval') && c.input.includes('cleared')), true);
    }

    // 4. Visible checkbox/radio uses native check/uncheck without marking or clicking a label
    {
      const { browser, calls } = runWithStub({
        guardInfo: {
          count: 1,
          tag: 'input',
          type: 'checkbox',
          checked: false,
          text: '',
          ariaLabel: 'Agree',
          label: 'Agree',
          autocomplete: '',
          inDialog: true,
          inEasyApply: true,
          dialogHeading: 'Apply to Example',
          inFooter: false,
          dismiss: false,
          uploadMarked: false,
          formSubmit: false,
          visible: true,
          disabled: false,
          toggleLabel: null,
        },
      });
      browser.check('3');
      assert.equal(calls.filter((c) => c.args.includes('check')).length, 1);
      assert.equal(calls.some((c) => c.args.includes('click')), false);
      assert.equal(calls.some((c) => c.input.includes('data-cv-apply-toggle-label')), false);
    }

    // 5. Unsafe hidden checkbox/radio refuses before marking or clicking anything
    {
      const { browser, calls } = runWithStub({
        guardInfo: {
          count: 1,
          tag: 'input',
          type: 'checkbox',
          checked: true,
          text: '',
          ariaLabel: 'Follow LARION',
          label: '',
          autocomplete: '',
          inDialog: true,
          inEasyApply: true,
          dialogHeading: 'Apply to LARION',
          inFooter: false,
          dismiss: false,
          uploadMarked: false,
          formSubmit: false,
          visible: false,
          disabled: false,
          toggleLabel: { ...validLabel, hasControlOrLink: true },
        },
      });
      assert.throws(() => browser.uncheck('7'), (err) => err instanceof FormStop && err.kind === 'refused');
      assert.equal(calls.some((c) => c.args.includes('click')), false);
      assert.equal(calls.some((c) => c.input.includes('data-cv-apply-toggle-label')), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseEasyApplyDialog detects suggestionList, parses safe suggestion listboxes, and excludes suggestion rows from questions and unknownControls', () => {
  const locationStates = splitStates(locationFixtureRaw);
  const tagAllRefs = (html) => {
    const first = withRefs(html);
    let n = first.refs.length;
    const refs = [...first.refs];
    const tagged = first.html.replace(/<([a-z0-9-]+)([^>]*\brole\s*=\s*(?:"(?:listbox|option|button)"|'(?:listbox|option|button)')[^>]*)>/gi, (full, tagName, attrPart) => {
      if (/\bdata-cv-apply-ref\s*=/.test(attrPart)) return full;
      n += 1;
      const ref = String(n);
      const attrs = parseAttrs(attrPart);
      refs.push({ ref, tag: tagName.toLowerCase(), id: attrs.id ?? '', attrs });
      return `<${tagName}${attrPart} data-cv-apply-ref="${ref}">`;
    });
    return { html: tagged, refs };
  };

  {
    const { html, refs } = tagAllRefs(locationStates.contact);
    const state = stateFor(refs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
    const dialog = parseEasyApplyDialog(html, state);
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));
    assert.equal(byLabel.get('First name')?.suggestionList, false);
    assert.equal(byLabel.get('Last name')?.suggestionList, false);
    assert.equal(byLabel.get('Location (city)')?.suggestionList, true);
    assert.equal(dialog.suggestionListOpen, false);
    assert.deepEqual(dialog.suggestions, []);
  }

  {
    const { html, refs } = tagAllRefs(locationStates.questions);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));
    assert.equal(byLabel.get('Current city')?.suggestionList, true);
    assert.equal(byLabel.get('Preferred work city')?.suggestionList, false);
  }

  {
    const { html, refs } = tagAllRefs(locationStates.contact_open);
    const state = stateFor(refs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
    const dialog = parseEasyApplyDialog(html, state);
    assert.equal(dialog.suggestionListOpen, true);
    assert.deepEqual(
      dialog.suggestions.map((s) => s.text),
      ['Ho Chi Minh City, Vietnam', 'Hanoi, Vietnam'],
    );
    const hcmcRef = refs.find((r) => r.attrs.role === 'button' && html.includes(`data-cv-apply-ref="${r.ref}">Ho Chi Minh City, Vietnam`))?.ref;
    assert.equal(dialog.suggestions[0].ref, hcmcRef);
    assert.deepEqual(
      dialog.questions.map((q) => q.label),
      ['First name', 'Last name', 'Location (city)'],
    );
    assert.equal(dialog.unknownControls.some((c) => c === 'role:listbox' || c === 'role:option' || c === 'role:button'), false);
    assert.equal(
      dialog.unknownControlDetails.some((d) => ['listbox', 'option', 'button'].includes(d.role) || d.tag === 'button'),
      false,
    );
    assert.equal(dialog.outline.summary.unknownControlCount, 3);
    assert.equal(dialog.screenText.includes('Hanoi, Vietnam'), false);

    const listboxRef = refs.find((r) => r.attrs.role === 'listbox')?.ref;
    assert.ok(listboxRef);
    state.get(listboxRef).visible = false;
    const hiddenDialog = parseEasyApplyDialog(html, state);
    assert.equal(hiddenDialog.suggestionListOpen, false);
    assert.deepEqual(hiddenDialog.suggestions, []);
    assert.equal(hiddenDialog.unknownControls.some((c) => c === 'role:listbox' || c === 'role:option' || c === 'role:button'), false);
    assert.equal(hiddenDialog.outline.summary.unknownControlCount, 3);
  }

  {
    const rogueHtml = onePageFixtureRaw.replace(
      '</div></div></div></div><div><div><hr role="presentation"><footer>',
      '<div role="listbox"><div role="option"><div role="button">Rogue option</div></div></div></div></div></div></div><div><div><hr role="presentation"><footer>',
    );
    const { html, refs } = tagAllRefs(rogueHtml);
    const state = stateFor(refs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
    const dialog = parseEasyApplyDialog(html, state);
    assert.equal(dialog.suggestionListOpen, false);
    assert.deepEqual(dialog.suggestions, []);
    const unkCheck = dialog.onePageChecks.find((c) => c.name === 'no-unknown-controls');
    assert.equal(unkCheck.ok, false);
  }

  {
    const unsafeHtml = locationStates.contact_open.replace(
      '<div role="option" aria-selected="false"><div role="button" tabindex="-1">Hanoi, Vietnam</div></div>',
      '<div role="option" aria-selected="false"><a href="https://evil.example">Hanoi, Vietnam</a></div>',
    );
    const { html, refs } = tagAllRefs(unsafeHtml);
    const state = stateFor(refs, { _r_11_: { selected: ['alex@example.com'] }, _r_13_: { selected: ['Vietnam (+84)'] } });
    const dialog = parseEasyApplyDialog(html, state);
    assert.equal(dialog.suggestionListOpen, false);
    assert.deepEqual(dialog.suggestions, []);
    assert.ok(dialog.unknownControls.includes('role:listbox'));
  }
});

test('parseEasyApplyDialog recognises date fields strictly from DOM signals, detects inline & portal calendars, guards blur/toggle, and reports outline booleans without PII', () => {
  const buildQuestionsHtml = (bodyHtml) => `
    <dialog open>
      <div data-sdui-screen="easyapply-questions">
        <header><h2>Apply to Example Labs</h2><button type="button" data-dialog-dismiss aria-label="Dismiss"></button></header>
        <div data-testid="lazy-column">
          <h3>Additional Questions</h3>
          ${bodyHtml}
        </div>
        <footer><button type="button">Next</button></footer>
      </div>
    </dialog>
  `;

  // 1. Positive DOM signals for date fields: native type="date", labeled calendar button, unlabeled icon button, placeholder, aria-describedby note
  {
    const raw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_100001">
        <p>Native date</p>
        <input id="f1" type="date" aria-label="Native date" value="2027-01-15">
      </div>
      <div componentkey="easyApplyFieldFocus_100002">
        <p>Labeled calendar button</p>
        <input id="f2" type="text" aria-label="Labeled calendar button" value="01/15/2027">
        <button type="button" aria-label="Open calendar"></button>
      </div>
      <div componentkey="easyApplyFieldFocus_100003">
        <p>Icon-only calendar button</p>
        <input id="f3" type="text" aria-label="Icon-only calendar button">
        <button type="button"></button>
      </div>
      <div componentkey="easyApplyFieldFocus_100004">
        <p>Placeholder date</p>
        <input id="f4" type="text" aria-label="Placeholder date" placeholder="mm/dd/yyyy">
      </div>
      <div componentkey="easyApplyFieldFocus_100005">
        <p>Hint note date</p>
        <input id="f5" type="text" aria-label="Hint note date" aria-describedby="hint-f5">
        <p id="hint-f5">Enter a date in dd/mm/yyyy format</p>
      </div>
      <div componentkey="easyApplyFieldFocus_100006">
        <p>Date Available</p>
        <input id="f6" type="text" aria-label="Date Available">
      </div>
      <div componentkey="easyApplyFieldFocus_100007">
        <p>Clearable text</p>
        <input id="f7" type="text" aria-label="Clearable text">
        <button type="button" aria-label="Clear"></button>
      </div>
      <div componentkey="easyApplyFieldFocus_100008">
        <p>Info text</p>
        <input id="f8" type="text" aria-label="Info text">
        <button type="button" aria-label="More info"></button>
      </div>
    `);
    const { html, refs } = withRefs(raw);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));
    assert.equal(byLabel.get('Native date')?.kind, 'date');
    assert.equal(byLabel.get('Native date')?.dateInputType, 'date');
    assert.equal(byLabel.get('Labeled calendar button')?.kind, 'date');
    assert.equal(byLabel.get('Labeled calendar button')?.dateInputType, 'text');
    assert.ok(byLabel.get('Labeled calendar button')?.calendarButtonRef);
    assert.equal(byLabel.get('Icon-only calendar button')?.kind, 'date');
    assert.ok(byLabel.get('Icon-only calendar button')?.calendarButtonRef);
    assert.equal(byLabel.get('Placeholder date')?.kind, 'date');
    assert.equal(byLabel.get('Placeholder date')?.placeholder, 'mm/dd/yyyy');
    assert.equal(byLabel.get('Hint note date')?.kind, 'date');
    assert.equal(byLabel.get('Hint note date')?.dateHint, 'Enter a date in dd/mm/yyyy format');

    // Negative: human label alone or Clear/Info button stays 'text'
    assert.equal(byLabel.get('Date Available')?.kind, 'text');
    assert.equal(byLabel.get('Clearable text')?.kind, 'text');
    assert.equal(byLabel.get('Info text')?.kind, 'text');

    // Outline summary booleans and zero PII/typed values
    assert.equal(dialog.calendarOpen, false);
    assert.equal(dialog.suggestionListOpen, false);
    assert.equal(dialog.outline.summary.calendarOpen, false);
    assert.equal(dialog.outline.summary.suggestionListOpen, false);
    const outlineJson = JSON.stringify(dialog.outline);
    assert.equal(outlineJson.includes('2027-01-15'), false);
    assert.equal(outlineJson.includes('01/15/2027'), false);
  }

  // 2. Inline [role="grid"] calendar popup inside Easy Apply dialog
  {
    const dayCells = Array.from({ length: 14 }, (_, idx) => `<button type="button" role="gridcell">${idx + 1}</button>`).join('');
    const raw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_100010">
        <p>Date Available</p>
        <input id="fd" type="text" aria-label="Date Available" placeholder="mm/dd/yyyy">
        <div role="grid" aria-label="Choose a date">${dayCells}<input type="text" value="ignored"></div>
      </div>
    `);
    const { html, refs } = withRefs(raw);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    assert.equal(dialog.calendarOpen, true);
    assert.equal(dialog.outline.summary.calendarOpen, true);
    assert.equal(dialog.questions.length, 1);
    assert.equal(dialog.questions[0].label, 'Date Available');
  }

  // 3. Portal calendar dialog in otherDialogs sets dialog.calendarOpen and does NOT trigger unusual-activity
  {
    const easyRaw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_100011">
        <p>Date Available</p>
        <input id="fp" type="text" aria-label="Date Available" placeholder="mm/dd/yyyy">
      </div>
    `);
    const dayBtns = Array.from({ length: 10 }, (_, idx) => `<button type="button">${idx + 1}</button>`).join('');
    const portalRaw = `<div role="dialog" class="artdeco-datepicker"><div role="grid">${dayBtns}</div></div>`;
    const unexpectedRaw = `<div role="dialog"><h2>Unexpected Security Notice</h2><p>Something happened</p></div>`;

    const modelPortal = parseLinkedInRead({
      url: 'https://www.linkedin.com/jobs/view/1234567/',
      title: 'Job',
      easyApply: easyRaw,
      otherDialogs: [portalRaw],
      state: [],
      applyButton: { count: 0, ref: '' },
      topText: '',
      alerts: [],
      toasts: [],
      iframes: [],
      sensitiveInputs: 0,
      calendarOpen: false,
    });
    assert.equal(modelPortal.dialog.calendarOpen, true);
    assert.equal(modelPortal.dialog.outline.summary.calendarOpen, true);
    assert.equal(pageNotice(modelPortal), null);

    const modelUnexpected = parseLinkedInRead({
      url: 'https://www.linkedin.com/jobs/view/1234567/',
      title: 'Job',
      easyApply: easyRaw,
      otherDialogs: [unexpectedRaw],
      state: [],
      applyButton: { count: 0, ref: '' },
      topText: '',
      alerts: [],
      toasts: [],
      iframes: [],
      sensitiveInputs: 0,
      calendarOpen: false,
    });
    assert.equal(pageNotice(modelUnexpected)?.record, 'unusual-activity');
  }

  // 4. Guard verdicts for blur, calendar-toggle, and type="date" fill
  {
    const baseInfo = { count: 1, visible: true, disabled: false, inEasyApply: true, inFooter: false, dismiss: false, inLink: false, hasUnsafeChild: false, inCalendarPopup: false };
    assert.equal(linkedinGuardVerdict({ ...baseInfo, tag: 'input', type: 'date' }, 'fill', '2027-01-15'), null);
    assert.equal(linkedinGuardVerdict({ ...baseInfo, tag: 'input', type: 'text' }, 'blur'), null);
    assert.ok(linkedinGuardVerdict({ ...baseInfo, tag: 'button', type: 'button' }, 'blur'));
    assert.equal(linkedinGuardVerdict({ ...baseInfo, tag: 'button', type: 'button', text: '', ariaLabel: 'Open calendar' }, 'calendar-toggle'), null);
    assert.ok(linkedinGuardVerdict({ ...baseInfo, tag: 'button', type: 'button', inFooter: true, text: 'Next' }, 'calendar-toggle'));
    assert.ok(linkedinGuardVerdict({ ...baseInfo, tag: 'button', type: 'button', inCalendarPopup: true, text: '15' }, 'calendar-toggle'));
    assert.ok(linkedinGuardVerdict({ ...baseInfo, tag: 'button', type: 'button', text: 'Submit application' }, 'calendar-toggle'));
    assert.ok(linkedinGuardVerdict({ ...baseInfo, tag: 'a', role: 'button', inLink: true, text: 'Calendar' }, 'calendar-toggle'));
  }
});

test('parseEasyApplyDialog extracts maxlength attrs and field-owned counters, rejects neighbour/shared counters, infers counting modes, and keeps outline/notes clean', () => {
  const buildQuestionsHtml = (bodyHtml) => `
    <dialog open>
      <div data-sdui-screen="easyapply-questions">
        <header><h2>Apply to Example Labs</h2><button type="button" data-dialog-dismiss aria-label="Dismiss"></button></header>
        <div data-testid="lazy-column">
          <h3>Additional Questions</h3>
          ${bodyHtml}
        </div>
        <footer><button type="button">Next</button></footer>
      </div>
    </dialog>
  `;

  // 1. Real states.questions fixture returns maxLength: 20 on React and Swift fields without polite counter leaking into notes
  {
    const { html, refs } = withRefs(states.questions);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    const reactQ = dialog.questions.find((q) => q.label.includes('React.js'));
    const swiftQ = dialog.questions.find((q) => q.label.includes('Swift'));
    assert.equal(reactQ?.maxLength, 20);
    assert.equal(swiftQ?.maxLength, 20);
    assert.equal(reactQ?.notes.some((n) => /1\/20|20 characters/i.test(n)), false);
  }

  // 2. maxlength attr on input and textarea, counter only (0/20, 23/20, composite), both (min wins), and no limit
  {
    const raw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_200001">
        <p>Short input</p>
        <input id="m1" type="text" aria-label="Short input" maxlength="30" value="hello">
      </div>
      <div componentkey="easyApplyFieldFocus_200002">
        <p>Summary textarea</p>
        <textarea id="m2" aria-label="Summary textarea" maxlength="120"></textarea>
      </div>
      <div componentkey="easyApplyFieldFocus_200003">
        <p>Counter zero</p>
        <input id="m3" type="text" aria-label="Counter zero" aria-describedby="m3-c">
        <p id="m3-c" aria-live="polite">0/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200004">
        <p>Counter over</p>
        <input id="m4" type="text" aria-label="Counter over" aria-describedby="m4-c" value="12345678901234567890123">
        <div data-testid="text-input-helper-text" id="m4-c"><p aria-live="polite"><span aria-hidden="true">23/20</span><span>23 of 20 characters</span></p></div>
      </div>
      <div componentkey="easyApplyFieldFocus_200005">
        <p>Attr and counter</p>
        <input id="m5" type="text" aria-label="Attr and counter" maxlength="50" aria-describedby="m5-c">
        <p id="m5-c" aria-live="polite">0/25</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200006">
        <p>Counter larger than attr</p>
        <input id="m6" type="text" aria-label="Counter larger than attr" maxlength="15" aria-describedby="m6-c">
        <p id="m6-c" aria-live="polite">0/40</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200007">
        <p>No limit</p>
        <input id="m7" type="text" aria-label="No limit" value="free text">
      </div>
    `);
    const { html, refs } = withRefs(raw);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));
    assert.equal(byLabel.get('Short input')?.maxLength, 30);
    assert.equal(byLabel.get('Summary textarea')?.maxLength, 120);
    assert.equal(byLabel.get('Counter zero')?.maxLength, 20);
    assert.equal(byLabel.get('Counter over')?.maxLength, 20);
    assert.equal(byLabel.get('Attr and counter')?.maxLength, 25);
    assert.equal(byLabel.get('Counter larger than attr')?.maxLength, 15);
    assert.equal('maxLength' in (byLabel.get('No limit') ?? {}), false);
    assert.equal(byLabel.get('Counter over')?.notes.some((n) => /23\/20|20 characters/i.test(n)), false);
    assert.equal(dialog.fieldErrors.some((fe) => /23\/20|20 characters/i.test(fe.text)), false);

    // Outline preserves structural maxLength without typed values
    const outlineJson = JSON.stringify(dialog.outline);
    assert.equal(outlineJson.includes('"maxLength":30'), true);
    assert.equal(outlineJson.includes('"maxLength":120'), true);
    assert.equal(outlineJson.includes('"maxLength":25'), true);
    assert.equal(outlineJson.includes('12345678901234567890123'), false);
    assert.equal(outlineJson.includes('free text'), false);
  }

  // 3. Neighbouring, shared-parent, shared aria-describedby, and contradictory counters are ignored
  {
    const raw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_200010">
        <p>Neighbour with counter</p>
        <input id="n1" type="text" aria-label="Neighbour with counter" aria-describedby="n1-c">
        <p id="n1-c" aria-live="polite">0/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200011">
        <p>Adjacent without counter</p>
        <input id="n2" type="text" aria-label="Adjacent without counter">
      </div>
      <div class="shared-row">
        <input id="n3" type="text" aria-label="Shared parent A">
        <input id="n4" type="text" aria-label="Shared parent B">
        <p aria-live="polite">0/10</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200012">
        <p>Shared desc A</p>
        <input id="n5" type="text" aria-label="Shared desc A" aria-describedby="shared-c">
        <p id="shared-c" aria-live="polite">0/12</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200013">
        <p>Shared desc B</p>
        <input id="n6" type="text" aria-label="Shared desc B" aria-describedby="shared-c">
      </div>
      <div componentkey="easyApplyFieldFocus_200014">
        <p>Contradictory counters</p>
        <input id="n7" type="text" aria-label="Contradictory counters">
        <p aria-live="polite">0/15</p>
        <p aria-live="polite">0/25</p>
      </div>
    `);
    const { html, refs } = withRefs(raw);
    const dialog = parseEasyApplyDialog(html, stateFor(refs));
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));
    assert.equal(byLabel.get('Neighbour with counter')?.maxLength, 20);
    assert.equal(byLabel.get('Adjacent without counter')?.maxLength, undefined);
    assert.equal(byLabel.get('Shared parent A')?.maxLength, undefined);
    assert.equal(byLabel.get('Shared parent B')?.maxLength, undefined);
    assert.equal(byLabel.get('Shared desc A')?.maxLength, undefined);
    assert.equal(byLabel.get('Shared desc B')?.maxLength, undefined);
    assert.equal(byLabel.get('Contradictory counters')?.maxLength, undefined);
  }

  // 4. Counting mode inference & conservative default
  {
    const emoji19Plus = `${'a'.repeat(19)}😀`;
    const raw = buildQuestionsHtml(`
      <div componentkey="easyApplyFieldFocus_200020">
        <p>Code points counter</p>
        <input id="c1" type="text" aria-label="Code points counter" aria-describedby="c1-c">
        <p id="c1-c" aria-live="polite">1/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200021">
        <p>UTF-16 counter</p>
        <input id="c2" type="text" aria-label="UTF-16 counter" aria-describedby="c2-c">
        <p id="c2-c" aria-live="polite">2/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200022">
        <p>Empty counter</p>
        <input id="c3" type="text" aria-label="Empty counter" aria-describedby="c3-c">
        <p id="c3-c" aria-live="polite">0/20</p>
      </div>
      <div componentkey="easyApplyFieldFocus_200023">
        <p>Native attr plus counter</p>
        <input id="c4" type="text" aria-label="Native attr plus counter" maxlength="20" aria-describedby="c4-c">
        <p id="c4-c" aria-live="polite">1/20</p>
      </div>
    `);
    const { html, refs } = withRefs(raw);
    const state = stateFor(refs, {
      c1: { value: '😀' },
      c2: { value: '😀' },
      c3: { value: '' },
      c4: { value: '😀' },
    });
    const dialog = parseEasyApplyDialog(html, state);
    const byLabel = new Map(dialog.questions.map((q) => [q.label, q]));

    const cpQ = byLabel.get('Code points counter');
    assert.equal(cpQ.maxLength, 20);
    assert.equal(cpQ.maxLengthMode, 'code-points');
    assert.equal(fieldTextLength(emoji19Plus, cpQ.maxLengthMode), 20);

    const u16Q = byLabel.get('UTF-16 counter');
    assert.equal(u16Q.maxLength, 20);
    assert.equal(u16Q.maxLengthMode, 'utf16');
    assert.equal(fieldTextLength(emoji19Plus, u16Q.maxLengthMode), 21);

    const emptyQ = byLabel.get('Empty counter');
    assert.equal(emptyQ.maxLength, 20);
    assert.equal(emptyQ.maxLengthMode, undefined);
    assert.equal(fieldTextLength(emoji19Plus, emptyQ.maxLengthMode), 21);
    assert.equal(fieldTextLength('a\nb', emptyQ.maxLengthMode), 4);

    const nativeQ = byLabel.get('Native attr plus counter');
    assert.equal(nativeQ.maxLength, 20);
    assert.equal(nativeQ.maxLengthMode, undefined);
    assert.equal(fieldTextLength(emoji19Plus, nativeQ.maxLengthMode), 21);
  }
});
