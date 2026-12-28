import { createHash } from 'node:crypto';
import { hasDateHintText, parseDateFormat } from './dates.mjs';
import { FormStop, NUMBER_FILL_REFUSAL, SENSITIVE_TEXT, fieldTextLength, normalizeMaxLengthMode } from './form-page.mjs';
import { cleanText, decodeEntities } from './jobs.mjs';
import {
  MAX_OUTLINE_DEPTH,
  MAX_OUTLINE_NODES,
  OUTLINE_CONTROL_TAGS,
  OUTLINE_SPEC,
  OUTLINE_STRUCTURAL_TAGS,
  SAFE_ARIA_ROLES,
  SAFE_INPUT_TYPES,
  buildOutlineTree,
  sanitizeInputType,
  sanitizeRole,
  sanitizeTag,
} from './page-outline.mjs';
import { questionIdFor, salaryValueFitsField } from './questions.mjs';
import { UserError } from './store.mjs';

export const LINKEDIN_HOST = 'www.linkedin.com';
export const MAX_DIALOG_HTML = 400000;
export const MAX_OTHER_DIALOG_HTML = 50000;
export const LINKEDIN_MAX_PDF_BYTES = 2 * 1024 * 1024;
export const LINKEDIN_ONE_PAGE_NO_CV_NOTICE = 'This form sends your LinkedIn profile and contact details, not your CV';
export const LINKEDIN_ONE_PAGE_SHAPE = 'one-page-contact';
export const LINKEDIN_ONE_PAGE_RESUME_SHAPE = 'one-page-contact-resume';

export function isOnePageLinkedInShape(shape) {
  return shape === LINKEDIN_ONE_PAGE_SHAPE || shape === LINKEDIN_ONE_PAGE_RESUME_SHAPE;
}
export const ADVANCE_TEXTS = ['Next', 'Review', 'Continue'];
export const SUBMIT_TEXT = 'Submit application';
export const UPLOAD_BUTTON_TEXT = 'Upload resume';
export const UPLOADING_BUTTON_TEXT = 'Uploading';
export const RESUME_UPLOADED_NOTICE_TEXT = 'Resume uploaded successfully';

const isUploadingButtonText = (text) =>
  text === UPLOADING_BUTTON_TEXT || text === `${UPLOADING_BUTTON_TEXT}...` || text === `${UPLOADING_BUTTON_TEXT}…`;
export const EASY_APPLY_LABEL = 'Easy Apply to this job';
export const DISCARD_HEADING = 'Save this application?';
export const LINKEDIN_NO_REVIEW = 'cv-apply does not read a filled LinkedIn application again; run apply abort <jobId>, then apply fill <jobId> for a new review.';
export const LINKEDIN_NO_RESULT = 'cv-apply does not read LinkedIn again after the Submit application click; ask the user whether LinkedIn shows the job as applied or sent a confirmation email, then run apply abort <jobId> and apply pending confirm <jobId> or apply pending remove <jobId>.';
export const CONFIRM_TEXT = /\byour application was sent\b|\bapplication (?:sent|submitted)\b/i;
export const NOT_SENT_TEXT = /\b(?:not|n['’]t|unable to|failed to|could not)\b[^.]{0,40}\b(?:sen[dt]|submit(?:ted)?)\b/i;

export function refSelector(ref) {
  return `[data-cv-apply-ref="${String(ref).replace(/[^0-9]/g, '')}"]`;
}

export const UPLOAD_SELECTOR = '[data-cv-apply-upload]';
export const TOGGLE_LABEL_SELECTOR = '[data-cv-apply-toggle-label="1"]';
export const CLEAR_TOGGLE_LABEL_SCRIPT = String.raw`(() => {
  for (const old of document.querySelectorAll('[data-cv-apply-toggle-label]')) old.removeAttribute('data-cv-apply-toggle-label');
  return JSON.stringify({ cleared: true });
})()`;

export function linkedinPage(job) {
  if (!job || job.source !== 'linkedin' || !/^\d{6,20}$/.test(String(job.sourceId ?? ''))) {
    throw new UserError('This LinkedIn job has no valid job number in jobs.json.');
  }
  const id = String(job.sourceId);
  const url = `https://${LINKEDIN_HOST}/jobs/view/${id}/`;
  return {
    source: 'linkedin',
    jobNumber: id,
    url,
    check(rawUrl) {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return "The window left the job's LinkedIn page (now on an unknown address).";
      }
      const path = parsed.pathname.replace(/\/+$/, '');
      const own = path === `/jobs/view/${id}` || path.startsWith(`/jobs/view/${id}/`);
      if (parsed.protocol !== 'https:' || parsed.hostname !== LINKEDIN_HOST || parsed.port !== '' || parsed.username !== '' || parsed.password !== '' || !own) {
        return `The window left the job's LinkedIn page (now on ${parsed.protocol}//${parsed.host}${parsed.pathname}).`;
      }
      return null;
    },
  };
}

export const LINKEDIN_CONTACT_LABELS = Object.freeze({
  email: Object.freeze(['Email address', 'Email']),
  phoneCountry: Object.freeze(['Phone country code']),
  phone: Object.freeze(['Mobile phone number', 'Phone']),
});

export function cleanLinkedInLabel(rawLabel) {
  return cleanText(String(rawLabel ?? '')).replace(/\*$/, '').trim();
}

export function linkedInContactFieldKind(rawLabel) {
  const cleaned = cleanLinkedInLabel(rawLabel);
  if (!cleaned) return null;
  if (LINKEDIN_CONTACT_LABELS.email.includes(cleaned)) return 'email';
  if (LINKEDIN_CONTACT_LABELS.phoneCountry.includes(cleaned)) return 'phoneCountry';
  if (LINKEDIN_CONTACT_LABELS.phone.includes(cleaned)) return 'phone';
  return null;
}

export function linkedInContactLabel(field, fallback) {
  const label = cleanLinkedInLabel(field?.label ?? '');
  return label || fallback;
}

export function phoneMatches(applicantPhone, countryText, localNumber) {
  const digits = (value) => String(value ?? '').replace(/\D/g, '');
  const local = digits(localNumber).replace(/^0+/, '');
  const wanted = String(applicantPhone ?? '').trim();
  if (!wanted) return local === '';
  if (!local) return false;
  if (wanted.startsWith('+')) {
    const code = /\(\+(\d{1,4})\)/.exec(String(countryText ?? ''));
    return Boolean(code) && digits(wanted) === `${code[1]}${local}`;
  }
  return digits(wanted).replace(/^0+/, '') === local;
}

export function savedPhoneMatchesApplicant(applicantPhone, countryText, savedValue) {
  const wanted = String(applicantPhone ?? '').trim();
  const saved = String(savedValue ?? '').trim();
  if (!wanted) return saved === '';
  if (!saved) return false;
  if (phoneMatches(wanted, countryText, saved)) return true;
  if (wanted.startsWith('+') && saved.startsWith('+')) {
    const digits = (value) => String(value ?? '').replace(/\D/g, '');
    return digits(wanted) !== '' && digits(wanted) === digits(saved);
  }
  if (saved.startsWith('+') && !wanted.startsWith('+') && phoneMatches(saved, countryText, wanted)) {
    return true;
  }
  return false;
}

export const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const LINKEDIN_OWN_EMAIL_ORIGIN = 'linkedin-own-email';
export const LINKEDIN_OWN_EMAIL_NOTE = "LinkedIn's own selected email";
export const LINKEDIN_OWN_EMAIL_ENABLE_CMD = 'apply linkedin-own-email on --accept-risk';

export function isValidLinkedInEmail(value) {
  const text = cleanText(value ?? '');
  return Boolean(text) && !/^select an option$/i.test(text) && EMAIL_ADDRESS_RE.test(text);
}

function isEmailAddressSelect(options, onScreen) {
  if (options.length > 0) return options.every((opt) => EMAIL_ADDRESS_RE.test(opt));
  return isValidLinkedInEmail(onScreen);
}

export function resolveLinkedInEmailField({ emailField, applicantEmail, allowOwnEmail = false, plannedField = null }) {
  const label = linkedInContactLabel(emailField, LINKEDIN_CONTACT_LABELS.email[0]);
  const options = Array.isArray(emailField?.options) ? emailField.options : [];
  const shown = cleanText(emailField?.onScreen ?? '');
  const matchOption = (target) => {
    const needle = cleanText(target ?? '').toLowerCase();
    if (!needle) return null;
    return options.find((opt) => cleanText(opt).toLowerCase() === needle) ?? null;
  };
  const applicantClean = cleanText(applicantEmail ?? '');
  const matchedApplicant = options.length > 0
    ? matchOption(applicantClean)
    : (applicantClean && emailField?.selectedPlaceholder !== true && isValidLinkedInEmail(shown) && shown.toLowerCase() === applicantClean.toLowerCase() ? shown : null);
  if (matchedApplicant) {
    return {
      ok: true,
      mode: 'applicant',
      value: matchedApplicant,
      origin: 'applicant',
      note: null,
      needsSelect: options.length > 0 && (emailField?.selectedPlaceholder === true || shown.toLowerCase() !== matchedApplicant.toLowerCase()),
      label,
    };
  }
  if ((plannedField?.section === 'question' || plannedField?.origin === 'question' || plannedField?.origin === 'question-bank') && plannedField.value) {
    const plannedClean = cleanText(plannedField.value);
    const matchedPlanned = options.length > 0
      ? matchOption(plannedClean)
      : (plannedClean && emailField?.selectedPlaceholder !== true && isValidLinkedInEmail(shown) && shown.toLowerCase() === plannedClean.toLowerCase() ? shown : null);
    if (!matchedPlanned) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: `"${label}" on LinkedIn has no option matching the planned email.`,
        label,
      };
    }
    return {
      ok: true,
      mode: 'question',
      value: matchedPlanned,
      origin: plannedField.origin ?? 'question',
      note: null,
      needsSelect: options.length > 0 && (emailField?.selectedPlaceholder === true || shown.toLowerCase() !== matchedPlanned.toLowerCase()),
      label,
    };
  }
  if (options.length === 0) {
    return {
      ok: false,
      kind: 'mismatch',
      reason: `"${label}" on LinkedIn has no option matching the confirmed email.`,
      label,
    };
  }
  if (allowOwnEmail !== true) {
    return {
      ok: false,
      kind: 'setting-off',
      label,
      options,
    };
  }
  const matchedShown = matchOption(shown);
  if (emailField?.selectedPlaceholder === true || !isValidLinkedInEmail(shown) || !matchedShown) {
    return {
      ok: false,
      kind: 'invalid-selected',
      reason: `"${label}" on LinkedIn has no valid email address selected; cv-apply never picks an address from the list.`,
      label,
    };
  }
  return {
    ok: true,
    mode: 'own-email',
    value: matchedShown,
    origin: LINKEDIN_OWN_EMAIL_ORIGIN,
    note: LINKEDIN_OWN_EMAIL_NOTE,
    needsSelect: false,
    label,
  };
}

export function expectedLinkedInPlanEmail(plan) {
  const fields = Array.isArray(plan?.fields) ? plan.fields : [];
  const field = fields.find((item) => item?.fieldKey === 'linkedin-email') ?? null;
  const value = cleanText(field?.value ?? plan?.applicant?.email ?? '');
  const origin = field?.origin ?? 'applicant';
  const isOwnEmail = origin === LINKEDIN_OWN_EMAIL_ORIGIN;
  const note = field?.note ?? (isOwnEmail ? LINKEDIN_OWN_EMAIL_NOTE : null);
  return { field, value, origin, isOwnEmail, note };
}

export function reviewPageHasPlannedLinkedInEmail(dialogText, expectedEmail) {
  if (!isValidLinkedInEmail(expectedEmail)) return false;
  return String(dialogText ?? '').toLowerCase().includes(cleanText(expectedEmail).toLowerCase());
}

const NOTICE_PATTERNS = [
  ['verification', /\bsecurity (?:check|verification)\b|\bverification code\b|\bverify your identity\b|\bidentity verification\b|\bconfirm (?:that )?it(?:'|’)?s (?:really )?you\b/i],
  ['captcha', /\bcaptcha\b|\bare you a robot\b|\bverify (?:that )?you(?:'|’)?re (?:a )?human\b/i],
  ['restriction', /\b(?:account|profile)\b[^.]{0,60}\b(?:restricted|suspended)\b|\btemporarily (?:restricted|limited|suspended)\b|\brestricted your account\b/i],
  ['automation-warning', /\bautomat(?:ed|ion)\s+(?:tools?|software|activity|behaviou?r|scripts?)\b|\bbots?\b|\bbrowser extensions?\b|\bscraping\b|\bthird[- ]party (?:software|tools?)\b/i],
  ['limit', /\b(?:reached|hit|exceeded)\b[^.]{0,60}\blimit\b|\blimit\b[^.]{0,40}\b(?:applications?|easy apply)\b|\b(?:applications?|easy apply)\b[^.]{0,40}\blimit\b/i],
  ['speed', /\btoo (?:fast|quickly|many)\b|\bslow down\b/i],
  ['unusual-activity', /\b(?:unusual|suspicious)\b[^.]{0,40}\bactivity\b/i],
];

export function classifyNotice(text) {
  const value = cleanText(String(text ?? ''));
  if (!value) return null;
  for (const [kind, pattern] of NOTICE_PATTERNS) {
    if (pattern.test(value)) return kind;
  }
  return null;
}

const JOB_LABELS = [
  ['closed', /^No longer accepting applications$/i],
  ['applied', /^Applied \d{1,3} (?:second|minute|hour|day|week|month|year)s? ago$/i],
];

export function jobLabel(text) {
  const value = cleanText(String(text ?? ''));
  return JOB_LABELS.find(([, pattern]) => pattern.test(value))?.[0] ?? null;
}

const CHALLENGE_HOSTS = ['arkoselabs.com', 'funcaptcha.com', 'hcaptcha.com', 'recaptcha.net', 'challenges.cloudflare.com'];

export function challengeFrame(frames) {
  return (Array.isArray(frames) ? frames : []).some((frame) => {
    if (!frame || frame.visible !== true || Number(frame.width) * Number(frame.height) < 10000) return false;
    const host = String(frame.host ?? '').toLowerCase();
    if (CHALLENGE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))) return true;
    const google = ['google.com', 'gstatic.com'].some((domain) => host === domain || host.endsWith(`.${domain}`));
    return google && String(frame.path ?? '').includes('/recaptcha/');
  });
}

const FILL_TYPES = new Set(['', 'text', 'tel', 'number', 'email', 'url', 'search', 'date']);
const BUTTON_ACTIONS = new Set(['open', 'advance', 'upload-button', 'dismiss', 'discard']);

export function canToggleHiddenInputViaLabel(info, action) {
  if (!info || info.count !== 1) return false;
  if (action !== 'check' && action !== 'uncheck') return false;
  if (info.visible === true || info.inEasyApply !== true || info.disabled === true || info.formSubmit === true || info.tag !== 'input') {
    return false;
  }
  if (action === 'uncheck') {
    if (info.type !== 'checkbox' || info.checked !== true) return false;
  } else if ((info.type !== 'checkbox' && info.type !== 'radio') || info.checked !== false) {
    return false;
  }
  const lbl = info.toggleLabel;
  if (!lbl || typeof lbl !== 'object') return false;
  if (
    lbl.visibleCount !== 1 ||
    lbl.pointsToTarget !== true ||
    lbl.hasControlOrLink === true ||
    lbl.inInteractiveAncestor === true ||
    lbl.inFooter === true ||
    lbl.disabled === true
  ) {
    return false;
  }
  if (SENSITIVE_TEXT.test([info.ariaLabel, info.label, info.text, lbl.ariaLabel, lbl.text].join(' '))) {
    return false;
  }
  return true;
}

export function linkedinGuardVerdict(info, action, expected = '') {
  if (!info || info.count !== 1) return `cv-apply refused to ${action}: the target matches ${info?.count ?? 0} elements, not exactly one.`;
  const text = cleanText(String(info.text ?? ''));
  const aria = cleanText(String(info.ariaLabel ?? ''));
  if (
    info.type === 'password' ||
    /one-time-code|current-password|new-password/.test(String(info.autocomplete ?? '')) ||
    SENSITIVE_TEXT.test([info.ariaLabel, info.label, info.text, info.toggleLabel?.ariaLabel, info.toggleLabel?.text].join(' '))
  ) {
    return 'cv-apply never types into or clicks a sign-in, password or verification field.';
  }
  if (info.formSubmit === true) return `cv-apply refused to ${action}: the target is a submit control.`;
  if (info.disabled === true) return `cv-apply refused to ${action}: the target is disabled.`;
  const allowHiddenToggle = (action === 'check' || action === 'uncheck') && canToggleHiddenInputViaLabel(info, action);
  if (action !== 'upload' && !allowHiddenToggle && info.visible !== true) return `cv-apply refused to ${action}: the target is hidden.`;
  if (action === 'submit') {
    return info.tag === 'button' && info.inEasyApply === true && info.inFooter === true && text === SUBMIT_TEXT && text === cleanText(String(expected)) ? null : "cv-apply clicks only the Easy Apply dialog's own Submit application button.";
  }
  if (BUTTON_ACTIONS.has(action)) {
    if (info.tag !== 'button' || /submit/i.test(`${text} ${aria}`)) return `cv-apply refused to ${action}: the target is not the expected button.`;
    if (action === 'open') return info.inDialog !== true && aria === EASY_APPLY_LABEL ? null : "cv-apply opens only the job page's own Easy Apply button.";
    if (action === 'advance') return info.inEasyApply === true && info.inFooter === true && ADVANCE_TEXTS.includes(text) && text === cleanText(String(expected)) ? null : "cv-apply moves on only with the Easy Apply dialog's Next, Review or Continue button.";
    if (action === 'upload-button') return info.inEasyApply === true && info.inFooter !== true && text === UPLOAD_BUTTON_TEXT ? null : "cv-apply clicks only the Easy Apply dialog's Upload resume button.";
    if (action === 'dismiss') return info.inEasyApply === true && info.dismiss === true && aria === 'Dismiss' ? null : 'cv-apply closes only the Easy Apply dialog, with its Dismiss button.';
    return info.inDialog === true && info.inEasyApply !== true && cleanText(String(info.dialogHeading ?? '')) === DISCARD_HEADING && text === 'Discard' ? null : 'cv-apply answers the Save this application prompt only with Discard.';
  }
  if (action === 'upload') {
    return info.tag === 'input' && info.type === 'file' && (info.uploadMarked === true || info.inEasyApply === true) ? null : 'cv-apply refused to upload: the target is not the file input the Upload resume button opened.';
  }
  if (info.inEasyApply !== true) return `cv-apply refused to ${action}: the target is not inside the Easy Apply dialog.`;
  if (action === 'blur') {
    return info.inEasyApply === true && info.tag === 'input' && FILL_TYPES.has(String(info.type ?? '').toLowerCase())
      ? null
      : 'cv-apply blurs only an input inside the Easy Apply dialog.';
  }
  if (action === 'calendar-toggle') {
    const allowedBtn =
      (info.tag === 'button' && info.type === 'button')
      || (info.role === 'button' && info.tag !== 'a');
    if (
      info.inEasyApply === true
      && info.inFooter !== true
      && info.dismiss !== true
      && info.inLink !== true
      && info.hasUnsafeChild !== true
      && info.inCalendarPopup !== true
      && allowedBtn
      && !/submit|apply|send|next|review|continue|discard|delete|remove/i.test(`${text} ${aria}`)
    ) {
      return null;
    }
    return 'cv-apply toggles only the date field calendar button inside the Easy Apply dialog.';
  }
  if (action === 'suggestion') {
    const expectedText = cleanText(String(expected));
    const allowedRoleOrButton =
      info.role === 'option'
      || (info.role === 'button' && info.tag !== 'a')
      || (info.tag === 'button' && info.type === 'button');
    if (
      info.inFooter !== true
      && info.dismiss !== true
      && info.inListbox === true
      && info.inOption === true
      && info.inLink !== true
      && info.hasUnsafeChild !== true
      && allowedRoleOrButton
      && !/submit/i.test(`${text} ${aria}`)
      && Boolean(expectedText)
      && text === expectedText
    ) {
      return null;
    }
    return 'cv-apply clicks only the matching suggestion inside the Easy Apply dialog.';
  }
  if (action === 'fill') {
    const type = String(info.type ?? '').toLowerCase();
    const allowed = info.tag === 'textarea' || (info.tag === 'input' && FILL_TYPES.has(type));
    if (!allowed) return 'cv-apply refused to fill: the target is not a text input or textarea.';
    if (/[\r\n]/.test(String(expected)) && info.tag !== 'textarea') return 'cv-apply refused to fill a multi-line value into a single-line input.';
    const rawExpected = String(expected ?? '');
    if (info.tag === 'input' && type === 'number' && rawExpected !== '' && (!/^\d+(?:\.\d+)?$/.test(rawExpected) || !salaryValueFitsField(rawExpected, { label: '' }, { kind: 'number' }))) {
      return NUMBER_FILL_REFUSAL;
    }
    return null;
  }
  if (action === 'select') return info.tag === 'select' ? null : 'cv-apply refused to select: the target is not a select element.';
  if (action === 'check' || action === 'uncheck') return info.tag === 'input' && (info.type === 'checkbox' || info.type === 'radio') ? null : `cv-apply refused to ${action}: the target is not a checkbox or radio button.`;
  return `cv-apply refused to ${action}: unsupported action.`;
}

export const LINKEDIN_READ_SCRIPT = String.raw`(() => {
  const clip = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const shown = (element) => {
    if (!element || !element.isConnected) return false;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const box = element.getBoundingClientRect();
    return box.width > 2 && box.height > 2;
  };
  for (const old of document.querySelectorAll('[data-cv-apply-ref]')) old.removeAttribute('data-cv-apply-ref');
  let next = 0;
  const mark = (element) => {
    next += 1;
    element.setAttribute('data-cv-apply-ref', String(next));
    return String(next);
  };
  const candidates = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')).filter(shown);
  const dialogs = candidates.filter((element) => !candidates.some((other) => other !== element && other.contains(element))).slice(0, 5);
  const easy = dialogs.find((element) => Boolean(element.querySelector('[data-sdui-screen*="easyapply" i]'))) || null;
  const state = [];
  for (const dialog of dialogs) {
    for (const element of Array.from(dialog.querySelectorAll('input, select, textarea, button, a[href]')).slice(0, 600)) {
      const ref = mark(element);
      const tag = element.tagName.toLowerCase();
      const type = clip(element.getAttribute('type') || (tag === 'input' ? 'text' : tag), 40).toLowerCase();
      state.push({
        ref,
        tag,
        type,
        id: clip(element.id, 300),
        value: tag === 'button' || tag === 'a' || type === 'file' ? '' : clip(element.value, 4000),
        checked: element.checked === true,
        selected: tag === 'select' ? Array.from(element.selectedOptions).map((option) => clip(option.text, 200)).filter(Boolean) : [],
        selectedPlaceholder: tag === 'select' && element.selectedOptions.length > 0 && Array.from(element.selectedOptions).every((option) => option.disabled || (option.getAttribute('value') ?? '') === '' || /^select an option$/i.test(clip(option.text, 200))),
        disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
        visible: shown(element),
      });
    }
  }
  if (easy && state.length < 600) {
    for (const element of easy.querySelectorAll('[role]:not([role="presentation"]):not([role="none"]), [contenteditable], fieldset, iframe, progress')) {
      if (state.length >= 600) break;
      if (element.hasAttribute('data-cv-apply-ref')) continue;
      const ref = mark(element);
      const tag = element.tagName.toLowerCase();
      state.push({
        ref,
        tag,
        type: tag,
        id: '',
        value: '',
        checked: false,
        selected: [],
        disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
        visible: shown(element),
      });
    }
  }
  const inDialog = (element) => dialogs.some((dialog) => dialog.contains(element));
  const applyButtons = Array.from(document.querySelectorAll('button[aria-label="Easy Apply to this job"]')).filter((element) => !inDialog(element) && shown(element));
  const applyButton = { count: applyButtons.length, ref: applyButtons.length === 1 ? mark(applyButtons[0]) : '' };
  const top = document.querySelector('section[aria-label="Primary content"]');
  const alerts = Array.from(document.querySelectorAll('[role="alert"], [aria-live="assertive"]')).filter((element) => shown(element) && !(easy && easy.contains(element))).map((element) => clip(element.innerText, 500)).filter(Boolean).slice(0, 20);
  const toasts = Array.from(document.querySelectorAll('[data-testid="toasts-title"]')).map((title) => (title.parentElement ? clip(title.parentElement.innerText.replace(title.innerText, ''), 500) : '')).filter(Boolean).slice(0, 20);
  const iframes = Array.from(document.querySelectorAll('iframe')).slice(0, 50).map((frame) => {
    const box = frame.getBoundingClientRect();
    let host = '';
    let path = '';
    try {
      const parsed = new URL(frame.getAttribute('src') || '', location.href);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch (error) {}
    return { host: clip(host, 300), path: clip(path, 300), visible: shown(frame), width: Math.round(box.width), height: Math.round(box.height) };
  });
  const sensitiveInputs = Array.from(document.querySelectorAll('input')).filter((element) => shown(element) && (element.type === 'password' || /one-time-code|current-password|new-password/.test(element.getAttribute('autocomplete') || ''))).length;
  const calendarOpen = Array.from(document.querySelectorAll('[role="grid"], [class*="datepicker" i], [class*="date-picker" i], [class*="daypicker" i], [aria-label*="calendar" i], [aria-label*="date picker" i]')).some((element) => {
    if (!shown(element)) return false;
    if (easy && easy.contains(element)) return false;
    if (inDialog(element)) return false;
    const cells = Array.from(element.querySelectorAll('[role="gridcell"], button, td')).filter(shown);
    return cells.length >= 7;
  });
  return JSON.stringify({
    url: location.href,
    title: clip(document.title, 300),
    easyApply: easy ? easy.outerHTML.slice(0, ${MAX_DIALOG_HTML}) : null,
    otherDialogs: dialogs.filter((dialog) => dialog !== easy).map((dialog) => dialog.outerHTML.slice(0, ${MAX_OTHER_DIALOG_HTML})),
    state,
    applyButton,
    topText: clip(top ? top.innerText : '', 2000),
    alerts,
    toasts,
    iframes,
    sensitiveInputs,
    calendarOpen,
  });
})()`;

const TOGGLE_LABEL_DOM_HELPERS = String.raw`
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'menuitem', 'tab', 'option', 'radiogroup', 'searchbox']);
  const UNSAFE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'iframe', 'form', 'details', 'summary', 'object', 'embed']);
  const isEditable = (node) => node.hasAttribute('contenteditable') && String(node.getAttribute('contenteditable') || '').trim().toLowerCase() !== 'false';
  const labelHasControlOrLink = (lbl, element) => {
    const lblRole = clip(lbl.getAttribute('role'), 40).toLowerCase();
    if (INTERACTIVE_ROLES.has(lblRole) || isEditable(lbl)) return true;
    for (const d of lbl.querySelectorAll('*')) {
      if (d === element) continue;
      if (UNSAFE_TAGS.has(d.tagName.toLowerCase()) || isEditable(d)) return true;
      const dRole = clip(d.getAttribute('role'), 40).toLowerCase();
      if (INTERACTIVE_ROLES.has(dRole)) return true;
      const rawTab = d.getAttribute('tabindex');
      if (rawTab !== null) {
        const trimmedTab = rawTab.trim();
        if (/^[+-]?\d+$/.test(trimmedTab) && Number.parseInt(trimmedTab, 10) >= 0) return true;
      }
    }
    return false;
  };
  const findVisibleToggleLabels = (element, dialog) => {
    const id = element.id;
    return Array.from(dialog.querySelectorAll('label[for]'))
      .filter((lbl) => lbl.getAttribute('for') === id && shown(lbl));
  };
`;

export function linkedinGuardScript(selector) {
  return String.raw`(() => {
  const selector = ${JSON.stringify(String(selector))};
  const clip = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const shown = (element) => {
    if (!element || !element.isConnected) return false;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const box = element.getBoundingClientRect();
    return box.width > 2 && box.height > 2;
  };
  ${TOGGLE_LABEL_DOM_HELPERS}
  const inspectToggleLabel = (element, dialog, easy) => {
    if (!easy || !dialog || !element.id) return null;
    const visibleLabels = findVisibleToggleLabels(element, dialog);
    if (visibleLabels.length !== 1) {
      return {
        visibleCount: visibleLabels.length,
        pointsToTarget: false,
        hasControlOrLink: false,
        inInteractiveAncestor: false,
        inFooter: false,
        disabled: false,
        ariaLabel: '',
        text: '',
      };
    }
    const lbl = visibleLabels[0];
    return {
      visibleCount: 1,
      pointsToTarget: lbl.control === element,
      hasControlOrLink: labelHasControlOrLink(lbl, element),
      inInteractiveAncestor: Boolean(lbl.closest('a, button, summary, [role="button"], [role="link"]')),
      inFooter: Boolean(lbl.closest('footer')),
      disabled: lbl.getAttribute('aria-disabled') === 'true',
      ariaLabel: clip(lbl.getAttribute('aria-label'), 300),
      text: clip(lbl.innerText, 200),
    };
  };
  let nodes;
  try {
    nodes = Array.from(document.querySelectorAll(selector));
  } catch (error) {
    return JSON.stringify({ count: -1 });
  }
  if (nodes.length !== 1) return JSON.stringify({ count: nodes.length });
  const element = nodes[0];
  const dialog = element.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  const easy = Boolean(dialog && dialog.querySelector('[data-sdui-screen*="easyapply" i]'));
  const heading = dialog ? dialog.querySelector('h1, h2, h3') : null;
  const labels = [];
  if (element.id) {
    for (const label of document.querySelectorAll('label[for="' + CSS.escape(element.id) + '"]')) labels.push(label.innerText);
  }
  const tag = element.tagName.toLowerCase();
  const type = clip(element.getAttribute('type') || (tag === 'input' ? 'text' : ''), 40).toLowerCase();
  const calendarSelector = '[role="grid"], [class*="datepicker" i], [class*="date-picker" i], [class*="daypicker" i], [aria-label*="calendar" i], [aria-label*="date picker" i]';
  let inCalendarPopup = false;
  for (let cur = element.parentElement; cur && cur !== dialog && cur !== document.body; cur = cur.parentElement) {
    if (!cur.matches || !cur.matches(calendarSelector)) continue;
    const hasGridOrCells = Boolean(cur.querySelector('[role="grid"], table')) || cur.querySelectorAll('[role="gridcell"], button, td').length >= 7;
    const hasNonHiddenInput = Boolean(cur.querySelector('input:not([type="hidden"])'));
    if (hasGridOrCells && !hasNonHiddenInput) {
      inCalendarPopup = true;
      break;
    }
  }
  return JSON.stringify({
    count: 1,
    tag,
    type,
    checked: element.checked === true,
    text: tag === 'select' ? '' : clip(element.innerText || element.value, 200),
    ariaLabel: clip(element.getAttribute('aria-label'), 300),
    label: clip(labels.join(' '), 600),
    autocomplete: clip(element.getAttribute('autocomplete'), 60).toLowerCase(),
    inDialog: Boolean(dialog),
    inEasyApply: easy,
    dialogHeading: clip(heading ? heading.innerText : '', 300),
    inFooter: Boolean(element.closest('footer')),
    dismiss: element.hasAttribute('data-dialog-dismiss'),
    uploadMarked: element.hasAttribute('data-cv-apply-upload'),
    formSubmit: tag === 'button' ? (element.getAttribute('type') || 'submit').toLowerCase() === 'submit' && Boolean(element.form) : tag === 'input' && /^(submit|image)$/i.test(element.type),
    visible: shown(element),
    disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
    role: clip(element.getAttribute('role'), 40).toLowerCase(),
    inListbox: Boolean(element.closest('[role="listbox"]')),
    inOption: Boolean(element.closest('[role="option"]')),
    inCalendarPopup,
    inLink: Boolean(element.closest('a[href]')),
    hasUnsafeChild: Boolean(element.querySelector('a[href], input, select, textarea, iframe, form, [type="submit"]')),
    toggleLabel: tag === 'input' && (type === 'checkbox' || type === 'radio') ? inspectToggleLabel(element, dialog, easy) : null,
  });
})()`;
}

export function markLinkedInToggleLabelScript(selector, action) {
  return String.raw`(() => {
  const selector = ${JSON.stringify(String(selector))};
  const action = ${JSON.stringify(String(action))};
  const fail = () => JSON.stringify({ ok: false, reason: 'cv-apply refused to ' + action + ': the target is hidden.' });
  for (const old of document.querySelectorAll('[data-cv-apply-toggle-label]')) old.removeAttribute('data-cv-apply-toggle-label');
  if (action !== 'check' && action !== 'uncheck') return fail();
  const clip = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const shown = (element) => {
    if (!element || !element.isConnected) return false;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const box = element.getBoundingClientRect();
    return box.width > 2 && box.height > 2;
  };
  ${TOGGLE_LABEL_DOM_HELPERS}
  let nodes;
  try {
    nodes = Array.from(document.querySelectorAll(selector));
  } catch (error) {
    return fail();
  }
  if (nodes.length !== 1) return fail();
  const element = nodes[0];
  const dialog = element.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  const easy = Boolean(dialog && dialog.querySelector('[data-sdui-screen*="easyapply" i]'));
  const tag = element.tagName.toLowerCase();
  const type = clip(element.getAttribute('type') || (tag === 'input' ? 'text' : ''), 40).toLowerCase();
  const formSubmit = tag === 'button' ? (element.getAttribute('type') || 'submit').toLowerCase() === 'submit' && Boolean(element.form) : tag === 'input' && /^(submit|image)$/i.test(element.type);
  const disabled = element.disabled === true || element.getAttribute('aria-disabled') === 'true';
  if (!easy || !dialog || !element.id || tag !== 'input' || disabled || formSubmit || shown(element)) return fail();
  if (action === 'uncheck') {
    if (type !== 'checkbox' || element.checked !== true) return fail();
  } else {
    if ((type !== 'checkbox' && type !== 'radio') || element.checked !== false) return fail();
  }
  const visibleLabels = findVisibleToggleLabels(element, dialog);
  if (visibleLabels.length !== 1) return fail();
  const lbl = visibleLabels[0];
  if (
    lbl.control !== element
    || labelHasControlOrLink(lbl, element)
    || Boolean(lbl.closest('a, button, summary, [role="button"], [role="link"]'))
    || Boolean(lbl.closest('footer'))
    || lbl.getAttribute('aria-disabled') === 'true'
  ) {
    return fail();
  }
  if (typeof lbl.scrollIntoView === 'function') {
    lbl.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  lbl.setAttribute('data-cv-apply-toggle-label', '1');
  return JSON.stringify({ ok: true });
})()`;
}

export const UPLOAD_HOOK_SCRIPT = String.raw`(() => {
  for (const old of document.querySelectorAll('[data-cv-apply-upload]')) old.removeAttribute('data-cv-apply-upload');
  if (!window.__cvApplyUploadHook) {
    window.__cvApplyUploadHook = true;
    const isFile = (node) => node instanceof HTMLInputElement && String(node.type).toLowerCase() === 'file';
    const keep = (input) => {
      if (!input.isConnected) {
        input.style.display = 'none';
        document.body.appendChild(input);
      }
      input.setAttribute('data-cv-apply-upload', '1');
    };
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (isFile(this)) {
        keep(this);
        return undefined;
      }
      return click.call(this);
    };
    if (typeof HTMLInputElement.prototype.showPicker === 'function') {
      const showPicker = HTMLInputElement.prototype.showPicker;
      HTMLInputElement.prototype.showPicker = function () {
        if (isFile(this)) {
          keep(this);
          return undefined;
        }
        return showPicker.call(this);
      };
    }
    if (typeof window.showOpenFilePicker === 'function') {
      window.showOpenFilePicker = () => Promise.reject(new DOMException('cv-apply attaches the CV itself.', 'AbortError'));
    }
    document.addEventListener('click', (event) => {
      if (isFile(event.target)) {
        event.preventDefault();
        keep(event.target);
      }
    }, true);
  }
  return JSON.stringify({ installed: true });
})()`;

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const SKIP_TEXT_INPUTS = new Set(['hidden', 'file', 'submit', 'button', 'image', 'reset']);

export function parseHtml(html) {
  const source = String(html ?? '');
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  const len = source.length;
  let i = 0;

  const pushText = (raw) => {
    if (!raw) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ tag: '#text', text: decodeEntities(raw), parent });
  };

  while (i < len) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      pushText(source.slice(i));
      break;
    }
    if (lt > i) pushText(source.slice(i, lt));

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const end = source.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    if (source[lt + 1] === '/') {
      const endMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/.exec(source.slice(lt));
      if (endMatch) {
        const closeTag = endMatch[1].toLowerCase();
        for (let k = stack.length - 1; k >= 1; k -= 1) {
          if (stack[k].tag === closeTag) {
            stack.length = k;
            break;
          }
        }
        i = lt + endMatch[0].length;
        continue;
      }
      const gt = source.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(source.slice(lt));
    if (!nameMatch) {
      pushText('<');
      i = lt + 1;
      continue;
    }

    const tag = nameMatch[1].toLowerCase();
    let cursor = lt + nameMatch[0].length;
    const attrs = {};
    let selfClosing = false;

    while (cursor < len) {
      while (cursor < len && /\s/.test(source[cursor])) cursor += 1;
      if (cursor >= len) break;
      if (source[cursor] === '>') {
        cursor += 1;
        break;
      }
      if (source[cursor] === '/' && source[cursor + 1] === '>') {
        selfClosing = true;
        cursor += 2;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && !/[\s=/>]/.test(source[cursor])) cursor += 1;
      if (cursor === attrStart) {
        cursor += 1;
        continue;
      }
      const attrName = source.slice(attrStart, cursor).toLowerCase();
      while (cursor < len && /\s/.test(source[cursor])) cursor += 1;
      let attrValue = '';
      if (source[cursor] === '=') {
        cursor += 1;
        while (cursor < len && /\s/.test(source[cursor])) cursor += 1;
        const quote = source[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const closeQuote = source.indexOf(quote, cursor);
          if (closeQuote === -1) {
            attrValue = decodeEntities(source.slice(cursor));
            cursor = len;
          } else {
            attrValue = decodeEntities(source.slice(cursor, closeQuote));
            cursor = closeQuote + 1;
          }
        } else {
          const valStart = cursor;
          while (cursor < len && !/[\s>]/.test(source[cursor])) cursor += 1;
          attrValue = decodeEntities(source.slice(valStart, cursor));
        }
      }
      if (!(attrName in attrs)) attrs[attrName] = attrValue;
    }

    const parent = stack[stack.length - 1];
    const node = { tag, attrs, children: [], parent };
    parent.children.push(node);

    if (tag === 'script' || tag === 'style') {
      if (!selfClosing) {
        const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
        const closeMatch = closeRe.exec(source.slice(cursor));
        i = closeMatch ? cursor + closeMatch.index + closeMatch[0].length : len;
      } else {
        i = cursor;
      }
      continue;
    }

    if (!VOID_ELEMENTS.has(tag) && !selfClosing) {
      stack.push(node);
    }
    i = cursor;
  }

  return root;
}

export function textOf(node, skip = null) {
  if (!node) return '';
  const parts = [];
  const walk = (cur) => {
    if (cur.tag === '#text') {
      if (cur.text) parts.push(cur.text);
      return;
    }
    if (skip && cur.tag !== '#root' && skip(cur)) return;
    for (const child of cur.children) walk(child);
  };
  walk(node);
  return cleanText(parts.join(' '));
}

export function findAll(node, predicate) {
  const results = [];
  const walk = (cur) => {
    if (!cur) return;
    if (cur.tag !== '#root' && cur.tag !== '#text') {
      if (predicate(cur)) results.push(cur);
    }
    if (Array.isArray(cur.children)) {
      for (const child of cur.children) walk(child);
    }
  };
  walk(node);
  return results;
}

export function closest(node, predicate) {
  for (let cur = node; cur && cur.tag !== '#root'; cur = cur.parent) {
    if (cur.tag !== '#text' && predicate(cur)) return cur;
  }
  return null;
}

export function validateLinkedInRead(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.url !== 'string') {
    throw new FormStop('error', 'cv-apply could not read the LinkedIn page.');
  }
  const state = (Array.isArray(raw.state) ? raw.state : [])
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .slice(0, 600)
    .map((item) => ({
      ref: String(item.ref ?? '').replace(/[^0-9]/g, ''),
      tag: cleanText(item.tag ?? '').toLowerCase().slice(0, 40),
      type: cleanText(item.type ?? '').toLowerCase().slice(0, 40),
      id: String(item.id ?? '').slice(0, 300),
      value: cleanText(item.value ?? '').slice(0, 4000),
      checked: item.checked === true,
      selected: (Array.isArray(item.selected) ? item.selected : [])
        .filter((s) => typeof s === 'string')
        .map((s) => cleanText(s).slice(0, 200))
        .filter(Boolean)
        .slice(0, 100),
      selectedPlaceholder: item.selectedPlaceholder === true,
      disabled: item.disabled === true,
      visible: item.visible === true,
    }))
    .filter((item) => item.ref !== '');
  return {
    url: String(raw.url).slice(0, 4000),
    title: cleanText(raw.title ?? '').slice(0, 300),
    easyApply: typeof raw.easyApply === 'string' ? raw.easyApply.slice(0, MAX_DIALOG_HTML) : null,
    otherDialogs: (Array.isArray(raw.otherDialogs) ? raw.otherDialogs : [])
      .filter((item) => typeof item === 'string')
      .slice(0, 5)
      .map((item) => item.slice(0, MAX_OTHER_DIALOG_HTML)),
    state,
    applyButton: {
      count: Number.isFinite(raw.applyButton?.count) ? Math.max(0, Math.trunc(raw.applyButton.count)) : 0,
      ref: String(raw.applyButton?.ref ?? '').replace(/[^0-9]/g, ''),
    },
    topText: cleanText(raw.topText ?? '').slice(0, 2000),
    alerts: (Array.isArray(raw.alerts) ? raw.alerts : [])
      .filter((item) => typeof item === 'string')
      .map((item) => cleanText(item).slice(0, 500))
      .filter(Boolean)
      .slice(0, 20),
    toasts: (Array.isArray(raw.toasts) ? raw.toasts : [])
      .filter((item) => typeof item === 'string')
      .map((item) => cleanText(item).slice(0, 500))
      .filter(Boolean)
      .slice(0, 20),
    iframes: (Array.isArray(raw.iframes) ? raw.iframes : [])
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .slice(0, 50)
      .map((item) => ({
        host: cleanText(item.host ?? '').slice(0, 300),
        path: cleanText(item.path ?? '').slice(0, 300),
        visible: item.visible === true,
        width: Number.isFinite(item.width) ? Math.round(item.width) : 0,
        height: Number.isFinite(item.height) ? Math.round(item.height) : 0,
      })),
    sensitiveInputs: Number.isFinite(raw.sensitiveInputs) ? Math.max(0, Math.trunc(raw.sensitiveInputs)) : 0,
    calendarOpen: raw.calendarOpen === true,
  };
}

function labelForMap(root) {
  const map = new Map();
  for (const label of findAll(root, (n) => n.tag === 'label' && Boolean(n.attrs.for))) {
    const id = label.attrs.for;
    const raw = textOf(label);
    if (!raw) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(raw);
  }
  return map;
}

function parseResumeSection(root, stateByRef, claimedRefs) {
  const fieldsets = findAll(
    root,
    (n) => n.tag === 'fieldset' && n.attrs.role === 'radiogroup' && findAll(n, (c) => c.attrs.id === 'easyApplyUploadedResumeRef').length > 0,
  );
  if (fieldsets.length === 0) return null;
  const fieldset = fieldsets[0];
  const slot = findAll(fieldset, (c) => c.attrs.id === 'easyApplyUploadedResumeRef')[0];
  const uploadSlotEmpty = !slot.children.some((c) => c.tag !== '#text');
  const allowedNodes = new Set([fieldset]);
  const savedRowItems = new Set();
  const rows = [];
  for (const radio of findAll(fieldset, (n) => n.tag === 'input' && (n.attrs.type ?? '').toLowerCase() === 'radio' && Boolean(n.attrs['data-cv-apply-ref']))) {
    const ref = radio.attrs['data-cv-apply-ref'];
    claimedRefs.add(ref);
    allowedNodes.add(radio);
    const st = stateByRef.get(ref);
    const rowEl = closest(
      radio,
      (n) =>
        n !== fieldset &&
        ('data-display-contents' in n.attrs ||
          (findAll(n, (c) => c.tag === 'input' && (c.attrs.type ?? '').toLowerCase() === 'radio').length === 1 &&
            findAll(n, (c) => c.attrs.role === 'button').length === 1)),
    );
    let date = '';
    if (rowEl) {
      if (findAll(rowEl, (c) => c.tag === 'input' && (c.attrs.type ?? '').toLowerCase() === 'radio').length === 1) {
        const rowButtons = findAll(rowEl, (c) => c.tag === 'div' && cleanText(c.attrs.role ?? '').toLowerCase() === 'button');
        if (rowButtons.length === 1) allowedNodes.add(rowButtons[0]);
        const rowLinks = findAll(
          rowEl,
          (c) => c.tag === 'a' && Boolean(c.attrs.href) && (!c.attrs.role || cleanText(c.attrs.role).toLowerCase() === 'link'),
        );
        if (rowLinks.length === 1) allowedNodes.add(rowLinks[0]);
      }
      for (const p of findAll(rowEl, (c) => c.tag === 'p')) {
        const text = textOf(p);
        if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text)) {
          date = text;
          break;
        }
      }
    }
    const inUploadSlot = Boolean(closest(radio, (n) => n === slot));
    if (!inUploadSlot && rowEl) {
      let rowItem = rowEl;
      while (
        rowItem.parent &&
        rowItem.parent !== fieldset &&
        rowItem.parent !== slot &&
        rowItem.parent.tag === 'div' &&
        rowItem.parent.children.filter((c) => c.tag !== '#text').length === 1
      ) {
        rowItem = rowItem.parent;
      }
      savedRowItems.add(rowItem);
    }
    rows.push({
      ref,
      id: radio.attrs.id ?? '',
      name: cleanText(radio.attrs['aria-label'] ?? ''),
      date,
      checked: st?.checked === true,
      inUploadSlot,
    });
  }
  return { rows, uploadSlotEmpty, fieldset, fieldsetCount: fieldsets.length, allowedNodes, savedRowItems };
}

function optionTextFor(ctrl, groupEl, labelsByFor) {
  const inputType = (ctrl.attrs.type ?? '').toLowerCase();
  const aria = cleanText(ctrl.attrs['aria-label'] ?? '');
  for (let cur = ctrl.parent; cur && cur !== groupEl; cur = cur.parent) {
    const count = findAll(cur, (n) => n.tag === 'input' && (n.attrs.type ?? '').toLowerCase() === inputType).length;
    if (count !== 1) break;
    const text = textOf(cur);
    if (text && text !== aria) return text;
  }
  const forLabels = ctrl.attrs.id ? labelsByFor.get(ctrl.attrs.id) : null;
  if (forLabels && forLabels.length > 0) {
    const joined = cleanText(forLabels.join(' '));
    if (joined && joined !== aria) return joined;
  }
  return '';
}

function promptParagraphNodeFor(controls, groupEl) {
  const focusEl = closest(controls[0], (n) => (n.attrs.componentkey ?? '').startsWith('easyApplyFieldFocus_'));
  if (focusEl) {
    for (const child of focusEl.children) {
      if (child.tag === 'p') {
        const t = textOf(child);
        if (t) return child;
      }
    }
  }
  const start = focusEl || groupEl;
  const parentLimit = start?.parent || null;
  for (let cur = start; cur && cur !== parentLimit?.parent; cur = cur.parent) {
    const p = cur.parent;
    if (!p) break;
    const idx = p.children.indexOf(cur);
    for (let j = idx - 1; j >= 0; j -= 1) {
      const sib = p.children[j];
      if (sib.tag === 'p') {
        const t = textOf(sib);
        if (t) return sib;
      }
    }
    if (p === parentLimit) break;
  }
  return null;
}

function promptParagraphFor(controls, groupEl) {
  const node = promptParagraphNodeFor(controls, groupEl);
  return node ? textOf(node) : '';
}

function parseCounterText(raw) {
  const text = cleanText(String(raw ?? ''));
  if (!text) return null;
  const slashMatch = /^(\d{1,6})\s*\/\s*(\d{1,6})(?:\s*(?:characters?|chars?))?$/i.exec(text);
  const ofMatch = slashMatch ? null : /^(\d{1,6})\s+of\s+(\d{1,6})\s+(?:characters?|chars?)$/i.exec(text);
  const match = slashMatch || ofMatch;
  if (!match) return null;
  const current = Number.parseInt(match[1], 10);
  const max = Number.parseInt(match[2], 10);
  if (!Number.isInteger(current) || current < 0 || !Number.isInteger(max) || max <= 0 || max > 100000) {
    return null;
  }
  return { current, max };
}

function collectCounterMatchesFromSubtree(container, { skipNode = null } = {}) {
  const matches = [];
  const walk = (node) => {
    if (!node || node.tag === '#text' || node.tag === 'script' || node.tag === 'style') return;
    if (skipNode && skipNode(node)) return;
    const text = textOf(node, skipNode);
    if (!text) return;
    const direct = parseCounterText(text);
    if (direct) {
      matches.push(direct);
      return;
    }
    for (const child of node.children ?? []) {
      if (child.tag !== '#text') walk(child);
    }
  };
  walk(container);
  return matches;
}

function extractCountersFromSubtree(container, { skipNode = null, onConflict = null } = {}) {
  const matches = collectCounterMatchesFromSubtree(container, { skipNode });
  if (matches.length === 0) return null;
  const maxValues = new Set(matches.map((m) => m.max));
  if (maxValues.size !== 1) {
    if (onConflict) onConflict();
    return null;
  }
  const currentValues = new Set(matches.map((m) => m.current));
  return {
    max: matches[0].max,
    current: currentValues.size === 1 ? matches[0].current : null,
  };
}

function inferCounterMode(onScreen, observedCurrent) {
  if (typeof onScreen !== 'string' || onScreen.length === 0 || !Number.isInteger(observedCurrent) || observedCurrent <= 0) {
    return null;
  }
  const u16 = fieldTextLength(onScreen, 'utf16');
  const u16Crlf = fieldTextLength(onScreen, 'utf16-crlf');
  const cp = fieldTextLength(onScreen, 'code-points');
  const cpCrlf = fieldTextLength(onScreen, 'code-points-crlf');
  const gr = fieldTextLength(onScreen, 'graphemes');

  if (gr < cp && observedCurrent === gr) return 'graphemes';
  if (cp < u16) {
    if (u16Crlf > u16 && observedCurrent === cpCrlf && cpCrlf !== u16Crlf && cpCrlf !== cp) {
      return 'code-points-crlf';
    }
    if (observedCurrent === cp) return 'code-points';
    if (u16Crlf > u16 && observedCurrent === u16Crlf) return 'utf16-crlf';
    if (observedCurrent === u16) return 'utf16';
  }
  if (u16Crlf > u16) {
    if (observedCurrent === u16Crlf) return 'utf16-crlf';
    if (observedCurrent === u16) return 'utf16';
  }
  return null;
}

const NOTE_SKIP_TAGS = new Set(['input', 'textarea', 'select', 'option']);

function isPoliteNode(node) {
  return (node.attrs['aria-live'] ?? '').toLowerCase() === 'polite';
}

function isNoteSkipped(node) {
  return NOTE_SKIP_TAGS.has(node.tag) || isPoliteNode(node);
}

function describedByIds(node) {
  if (!node?.attrs) return [];
  const raw = `${node.attrs['aria-describedby'] ?? ''} ${node.attrs['aria-errormessage'] ?? ''}`;
  return raw.trim().split(/\s+/).filter(Boolean);
}

function fieldDescribedByIds(controls, groupEl) {
  const sources = new Set();
  if (groupEl) sources.add(groupEl);
  for (const ctrl of controls) {
    sources.add(ctrl);
    for (let cur = ctrl.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
      if (cur.tag === 'fieldset' || cur.attrs.role === 'radiogroup') {
        sources.add(cur);
      }
    }
  }
  if (groupEl) {
    for (const el of findAll(groupEl, (n) => n.tag === 'fieldset' || n.attrs.role === 'radiogroup')) {
      sources.add(el);
    }
  }
  const ids = [];
  const seen = new Set();
  for (const src of sources) {
    for (const id of describedByIds(src)) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function collectNotes(groupEl, descIds, byId) {
  const notes = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || notes.length >= 20) return;
    if (node.tag === '#text' || isNoteSkipped(node)) return;
    const direct = cleanText(
      node.children
        .filter((c) => c.tag === '#text')
        .map((c) => c.text)
        .join(' '),
    ).slice(0, 300);
    if (direct && !seen.has(direct)) {
      seen.add(direct);
      notes.push(direct);
      if (notes.length >= 20) return;
    }
    for (const child of node.children) {
      if (child.tag !== '#text') {
        walk(child);
        if (notes.length >= 20) return;
      }
    }
  };
  if (groupEl && !closest(groupEl, isNoteSkipped)) {
    walk(groupEl);
  }
  for (const id of descIds) {
    if (notes.length >= 20) break;
    const target = byId.get(id);
    if (target && !closest(target, isNoteSkipped)) {
      walk(target);
    }
  }
  return notes;
}

function followRowText(ctrl) {
  const aria = cleanText(ctrl.attrs['aria-label'] ?? '');
  const parts = [aria];
  for (let cur = ctrl.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
    if (cur.tag === 'dialog' || cur.tag === 'form' || 'data-sdui-screen' in cur.attrs || cur.attrs['data-testid'] === 'lazy-column') break;
    const controlCount = findAll(
      cur,
      (n) => (n.tag === 'input' && (n.attrs.type ?? '').toLowerCase() !== 'hidden') || n.tag === 'select' || n.tag === 'textarea',
    ).length;
    if (controlCount > 1) break;
    if (findAll(cur, (n) => n.tag === 'h1' || n.tag === 'h2' || n.tag === 'h3' || n.tag === 'h4' || n.tag === 'hr').length > 0) break;
    const text = textOf(cur);
    if (text) {
      parts.push(text);
      break;
    }
  }
  return parts.join(' ');
}

const CONSENT_CONTROL_RE = /\b(?:privacy|policy|terms|conditions|consent|agree|accept|acknowledge|gdpr|data\s+protection|personal\s+data|confidential|nda)\b/i;

const SAFE_QUESTION_KINDS = new Set(['text', 'number', 'date', 'single-choice', 'multi-choice', 'yes-no', 'checkbox']);

function describeExtraQuestions(questions) {
  if (!questions || questions.length === 0) return null;
  const kinds = [];
  for (const q of questions) {
    const kind = SAFE_QUESTION_KINDS.has(q?.kind) ? q.kind : 'other';
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  const noun = questions.length === 1 ? '1 extra question field' : `${questions.length} extra question fields`;
  return `${noun} (${kinds.join(', ')})`;
}

function describeUnknownControl(detail) {
  let noun;
  if (detail.tag === 'input') {
    if (detail.type === 'file') noun = 'file upload input';
    else if (detail.type === 'checkbox') noun = 'checkbox';
    else if (detail.type === 'radio') noun = 'radio button';
    else if (detail.type === 'submit') noun = 'submit input';
    else if (detail.type === 'button') noun = 'button input';
    else if (detail.type === 'other') noun = 'input';
    else noun = `${detail.type || 'text'} input`;
  } else if (detail.tag === 'select') {
    noun = 'dropdown';
  } else if (detail.tag === 'textarea') {
    noun = 'text area';
  } else if (detail.tag === 'fieldset') {
    noun = 'field group';
  } else if (detail.tag === 'iframe') {
    noun = 'embedded frame';
  } else if (detail.tag === 'button') {
    noun = detail.code === 'button:no-ref' ? 'untracked footer button' : 'button';
  } else if (detail.code === 'contenteditable') {
    noun = 'editable text area';
  } else if (detail.code.startsWith('role:')) {
    const roleMap = {
      link: 'link',
      button: 'button',
      checkbox: 'checkbox',
      radio: 'radio button',
      radiogroup: 'radio group',
      switch: 'switch',
      textbox: 'text box',
      searchbox: 'search box',
      combobox: 'combobox',
      listbox: 'listbox',
      slider: 'slider',
      spinbutton: 'spinbutton',
      tab: 'tab',
      menuitem: 'menu item',
      option: 'option',
    };
    noun = roleMap[detail.role] ?? 'interactive control';
  } else {
    noun = 'control';
  }
  const adj = detail.visible === false ? 'hidden ' : detail.disabled === true ? 'disabled ' : '';
  const lead = `${adj}${noun}`;
  const article = /^[aeiou]/i.test(lead) ? 'an' : 'a';
  return `${article} ${lead} in the ${detail.region}`;
}

function describeUnknownControls(details) {
  if (!details || details.length === 0) return null;
  const unique = [];
  const seen = new Set();
  for (const detail of details) {
    const phrase = describeUnknownControl(detail);
    if (!seen.has(phrase)) {
      seen.add(phrase);
      unique.push(phrase);
    }
  }
  if (unique.length === 0) return null;
  if (unique.length === 1) return `an unexpected control: ${unique[0]}`;
  if (unique.length <= 5) return `unexpected controls: ${unique.join(', ')}`;
  return `unexpected controls: ${unique.slice(0, 5).join(', ')}, and ${unique.length - 5} more`;
}

function buildDialogOutline({
  root,
  lazy,
  profileCardRoots,
  contactKindByNode,
  unknownSafeByNode,
  maxLengthByNode,
  dismissBtn,
  uploadBtn,
  matchedFollowCtrl,
  savedRowItems,
  stateByRef,
  regionOf,
  summary,
}) {
  const collapsibleResumeRows = new Set();
  for (const rowItem of savedRowItems ?? []) {
    const hasSpecial = findAll(
      rowItem,
      (d) =>
        unknownSafeByNode.has(d) ||
        contactKindByNode.has(d) ||
        d === dismissBtn ||
        d === uploadBtn ||
        (matchedFollowCtrl && d === matchedFollowCtrl) ||
        d.tag === 'footer',
    ).length > 0;
    if (!hasSpecial) collapsibleResumeRows.add(rowItem);
  }
  const metaCache = new WeakMap();
  const metaOf = (node) => {
    if (metaCache.has(node)) return metaCache.get(node);
    const easyApplyScreen = /easyapply/i.test(node.attrs['data-sdui-screen'] ?? '');
    const lazyColumn = node === lazy;
    const profileCard = profileCardRoots.has(node);
    const dismissButton = node === dismissBtn;
    const hasDismissAttr = 'data-dialog-dismiss' in node.attrs;
    const footerBtnText = node.tag === 'button' ? textOf(node) : '';
    const submitButton = node.tag === 'button' && Boolean(closest(node, (p) => p.tag === 'footer')) && footerBtnText === SUBMIT_TEXT;
    const advanceOrBackButton = node.tag === 'button' && (ADVANCE_TEXTS.includes(footerBtnText) || footerBtnText === 'Back');
    const uploadButton = node === uploadBtn;
    const followCheckbox = Boolean(matchedFollowCtrl && node === matchedFollowCtrl);
    const contentEditable = 'contenteditable' in node.attrs && cleanText(node.attrs.contenteditable).toLowerCase() !== 'false';
    const hasHref = node.tag === 'a' && Boolean(node.attrs.href);
    const hiddenAttr = 'hidden' in node.attrs;
    const ariaHidden = cleanText(node.attrs['aria-hidden'] ?? '').toLowerCase() === 'true';
    const required = 'required' in node.attrs || cleanText(node.attrs['aria-required'] ?? '').toLowerCase() === 'true';
    const ref = node.attrs['data-cv-apply-ref'] ?? '';
    const hasRef = Boolean(ref);
    const contactField = contactKindByNode.get(node) ?? null;
    const unknownControl = unknownSafeByNode.get(node) ?? null;
    const maxLength = maxLengthByNode?.get(node) ?? null;
    const collapsedResumeRows = Number.isSafeInteger(node.__collapsedResumeRows) && node.__collapsedResumeRows > 0
      ? node.__collapsedResumeRows
      : 0;
    const hasFlag =
      easyApplyScreen ||
      lazyColumn ||
      profileCard ||
      dismissButton ||
      hasDismissAttr ||
      submitButton ||
      advanceOrBackButton ||
      uploadButton ||
      followCheckbox ||
      contentEditable ||
      hasHref ||
      hiddenAttr ||
      ariaHidden ||
      required ||
      hasRef ||
      Boolean(contactField) ||
      Boolean(unknownControl) ||
      (Number.isInteger(maxLength) && maxLength > 0) ||
      collapsedResumeRows > 0;
    const m = {
      easyApplyScreen,
      lazyColumn,
      profileCard,
      dismissButton,
      hasDismissAttr,
      submitButton,
      advanceOrBackButton,
      uploadButton,
      followCheckbox,
      contentEditable,
      hasHref,
      hiddenAttr,
      ariaHidden,
      required,
      ref,
      hasRef,
      contactField,
      unknownControl,
      maxLength,
      collapsedResumeRows,
      hasFlag,
    };
    metaCache.set(node, m);
    return m;
  };

  const adapter = {
    skip: (node) => !node || node.tag === '#text' || node.tag === 'script' || node.tag === 'style' || node.tag === 'option',
    getTag: (node) => node.tag,
    getRole: (node) => node.attrs.role ?? '',
    getType: (node) => node.attrs.type ?? '',
    getChildren: (node) => {
      if (node.tag === 'svg' || !Array.isArray(node.children)) return [];
      const children = node.children;
      const collapsibleCount = children.reduce((acc, c) => acc + (collapsibleResumeRows.has(c) ? 1 : 0), 0);
      if (collapsibleCount < 3) return children;
      const out = [];
      let keptExemplar = false;
      let run = [];
      const flushRun = () => {
        if (run.length === 0) return;
        if (run.length >= 2) {
          out.push({ tag: 'div', attrs: {}, children: [], __collapsedResumeRows: run.length });
        } else {
          out.push(run[0]);
        }
        run = [];
      };
      for (const child of children) {
        if (child.tag === '#text' && !cleanText(child.text ?? '')) continue;
        if (collapsibleResumeRows.has(child)) {
          if (!keptExemplar) {
            keptExemplar = true;
            out.push(child);
          } else {
            run.push(child);
          }
        } else {
          flushRun();
          out.push(child);
        }
      }
      flushRun();
      return out;
    },
    getState: (node, rawTag, role, isControl) => {
      const m = metaOf(node);
      const st = m.hasRef ? stateByRef.get(m.ref) ?? null : null;
      if (st) {
        return {
          hasVisible: true,
          visible: st.visible === true,
          hasDisabled: true,
          disabled: st.disabled === true,
        };
      }
      if (m.hasRef || isControl) {
        const hasDisabled = ['input', 'select', 'textarea', 'button'].includes(rawTag) || role !== '';
        return {
          hasVisible: true,
          visible: null,
          hasDisabled,
          disabled: hasDisabled
            ? ('disabled' in node.attrs || cleanText(node.attrs['aria-disabled'] ?? '').toLowerCase() === 'true')
            : undefined,
        };
      }
      return null;
    },
    getExtra: (node, rawTag, role) => {
      const m = metaOf(node);
      const isControl = OUTLINE_CONTROL_TAGS.has(rawTag) || role !== '' || m.contentEditable;
      const extra = {};
      if (m.contactField) extra.contactField = m.contactField;
      if (m.unknownControl) extra.unknownControl = m.unknownControl;
      if (m.collapsedResumeRows > 0) extra.collapsedResumeRows = m.collapsedResumeRows;
      if (isControl || m.unknownControl || m.contactField) {
        extra.region = regionOf(node);
      }
      if (m.easyApplyScreen) extra.easyApplyScreen = true;
      if (m.lazyColumn) extra.lazyColumn = true;
      if (m.profileCard) extra.profileCard = true;
      if (m.dismissButton) extra.dismissButton = true;
      if (m.hasDismissAttr) extra.hasDismissAttr = true;
      if (m.submitButton) extra.submitButton = true;
      if (m.advanceOrBackButton) extra.advanceOrBackButton = true;
      if (m.uploadButton) extra.uploadButton = true;
      if (m.followCheckbox) extra.followCheckbox = true;
      if (m.contentEditable) extra.contentEditable = true;
      if (m.hasHref) extra.hasHref = true;
      if (m.hiddenAttr) extra.hiddenAttr = true;
      if (m.ariaHidden) extra.ariaHidden = true;
      if (m.required) extra.required = true;
      if (m.hasRef) extra.hasRef = true;
      if (Number.isInteger(m.maxLength) && m.maxLength > 0) extra.maxLength = m.maxLength;
      if (rawTag === 'select') {
        extra.optionCount = findAll(node, (n) => n.tag === 'option').length;
      }
      return extra;
    },
    hasKeepFlag: (node) => metaOf(node).hasFlag,
    isPriority: (node) => Boolean(node.followCheckbox),
  };

  return buildOutlineTree(root.children ?? [], adapter, { ...OUTLINE_SPEC, summary });
}

export function formatNonReviewStop(dialog, { pageIndex = null, expectReviewHeading = false, expectedShape = null } = {}) {
  if (!dialog) {
    return {
      reason: "LinkedIn's last Easy Apply page is not its Review your application page (no Easy Apply dialog is open); nothing was sent.",
      failedChecks: ['no-dialog'],
      failedCheckReasons: ['no Easy Apply dialog is open'],
    };
  }
  if (expectReviewHeading && dialog.final !== true) {
    return {
      reason: "LinkedIn's last Easy Apply page is not its Review your application page (footer has no Submit application button); nothing was sent.",
      failedChecks: ['has-submit-button'],
      failedCheckReasons: ['footer has no Submit application button'],
    };
  }
  const failed = (dialog.onePageChecks ?? [])
    .filter((entry) => !entry.ok)
    .map((entry) => ({ name: entry.name, detail: entry.detail }));
  if (Number.isInteger(pageIndex) && pageIndex > 0) {
    failed.push({ name: 'first-page', detail: 'not the first page of the Easy Apply dialog' });
  }
  if (expectedShape === LINKEDIN_ONE_PAGE_SHAPE && dialog.onePageWithResume === true) {
    failed.push({ name: 'no-resume-section', detail: 'page has a Resume section' });
    failed.push({ name: 'no-upload-button', detail: 'page has an Upload resume button' });
  } else if (expectedShape === LINKEDIN_ONE_PAGE_RESUME_SHAPE && dialog.onePageContactOnly === true) {
    failed.push({ name: 'resume-section-present', detail: 'page has no Resume section' });
    failed.push({ name: 'upload-button-present', detail: 'page has no Upload resume button' });
  }
  if (failed.length === 0) {
    failed.push({ name: 'not-review-page', detail: 'page has no Review your application heading' });
  }
  const failedChecks = failed.map((entry) => entry.name);
  const failedCheckReasons = failed.map((entry) => entry.detail).filter(Boolean);
  return {
    reason: `LinkedIn's last Easy Apply page is not its Review your application page (${failedCheckReasons.join('; ')}); nothing was sent.`,
    failedChecks,
    failedCheckReasons,
  };
}

export function parseEasyApplyDialog(html, stateByRef = new Map()) {
  const root = parseHtml(html);
  const byId = new Map();
  for (const el of findAll(root, (n) => Boolean(n.attrs.id))) {
    if (!byId.has(el.attrs.id)) byId.set(el.attrs.id, el);
  }
  const headingEl = findAll(root, (n) => n.tag === 'h2' && Boolean(closest(n, (p) => p.tag === 'header')))[0];
  const heading = headingEl ? textOf(headingEl) : '';

  let progress = null;
  for (const el of findAll(root, (n) => !n.children.some((c) => c.tag === 'div' || c.tag === 'p'))) {
    const match = /^(\d{1,3})\s+percent complete$/i.exec(textOf(el));
    if (match) {
      progress = Number.parseInt(match[1], 10);
      break;
    }
  }

  let pages = null;
  for (const el of findAll(root, (n) => n.tag === 'p' || !n.children.some((c) => c.tag === 'div' || c.tag === 'p'))) {
    const match = /^(\d+)\/(\d+)\s+pages$/i.exec(textOf(el));
    if (match) {
      pages = { current: Number.parseInt(match[1], 10), total: Number.parseInt(match[2], 10) };
      break;
    }
  }

  const lazy = findAll(root, (n) => n.attrs['data-testid'] === 'lazy-column')[0] || null;
  let stepTitle = '';
  let titleNode = null;
  if (lazy) {
    const firstH3 = findAll(lazy, (n) => n.tag === 'h3')[0];
    const firstP = findAll(lazy, (n) => n.tag === 'p')[0];
    titleNode = firstH3 || firstP || null;
    if (titleNode) stepTitle = textOf(titleNode).replace(/\*$/, '').trim();
  }

  const review = findAll(root, (n) => n.tag === 'h3' && textOf(n) === 'Review your application').length > 0;

  const dismissBtn = findAll(
    root,
    (n) => n.tag === 'button' && 'data-dialog-dismiss' in n.attrs && cleanText(n.attrs['aria-label'] ?? '') === 'Dismiss' && Boolean(n.attrs['data-cv-apply-ref']),
  )[0];
  const dismissRef = dismissBtn ? dismissBtn.attrs['data-cv-apply-ref'] : null;

  const footerButtons = findAll(root, (n) => n.tag === 'button' && Boolean(n.attrs['data-cv-apply-ref']) && Boolean(closest(n, (p) => p.tag === 'footer')));
  const isRefVisible = (ref) => (stateByRef.size === 0 ? true : stateByRef.get(ref)?.visible === true);
  const isNodeVisible = (node) => {
    const ref = node.attrs['data-cv-apply-ref'] ?? '';
    if (ref && stateByRef.has(ref)) return stateByRef.get(ref)?.visible === true;
    return !('hidden' in node.attrs) && cleanText(node.attrs['aria-hidden'] ?? '').toLowerCase() !== 'true';
  };
  const isRefDisabled = (ref) => stateByRef.get(ref)?.disabled === true;
  const isNodeDisabled = (node) => {
    const ref = node.attrs['data-cv-apply-ref'] ?? '';
    if (ref && stateByRef.has(ref)) return stateByRef.get(ref)?.disabled === true;
    return 'disabled' in node.attrs || cleanText(node.attrs['aria-disabled'] ?? '').toLowerCase() === 'true';
  };
  const selectOptions = (ctrl) =>
    findAll(ctrl, (n) => n.tag === 'option' && (n.attrs.value ?? '') !== '' && !('disabled' in n.attrs))
      .map((opt) => textOf(opt))
      .filter((t) => Boolean(t) && !/^select an option$/i.test(t));

  const footer = footerButtons.map((btn) => {
    const ref = btn.attrs['data-cv-apply-ref'];
    return { ref, text: textOf(btn), disabled: isRefDisabled(ref), visible: isRefVisible(ref) };
  });

  const uploadBtns = findAll(
    root,
    (n) => n.tag === 'button' && Boolean(n.attrs['data-cv-apply-ref']) && !closest(n, (p) => p.tag === 'footer') && textOf(n) === UPLOAD_BUTTON_TEXT,
  );
  const uploadingBtns = findAll(
    root,
    (n) =>
      n.tag === 'button' &&
      Boolean(n.attrs['data-cv-apply-ref']) &&
      !closest(n, (p) => p.tag === 'footer') &&
      isNodeDisabled(n) &&
      isRefVisible(n.attrs['data-cv-apply-ref']) &&
      isUploadingButtonText(textOf(n, (c) => c.tag === 'svg')),
  );
  const uploadBtn = uploadBtns[0] ?? null;
  const uploadRef = uploadBtn ? uploadBtn.attrs['data-cv-apply-ref'] : null;
  const activeUploadBtn =
    uploadBtns.length === 1 && uploadingBtns.length === 0
      ? uploadBtns[0]
      : uploadBtns.length === 0 && uploadingBtns.length === 1
        ? uploadingBtns[0]
        : null;

  const labelsByFor = labelForMap(root);
  const claimedRefs = new Set();
  const allowedOnePageNodes = new Set();
  if (dismissBtn) allowedOnePageNodes.add(dismissBtn);
  for (const btn of footerButtons) allowedOnePageNodes.add(btn);

  const isContactPage = /^contact info$/i.test(stepTitle);
  const contact = { email: null, phoneCountry: null, phone: null };
  const contactFields = [];
  const contactKindByNode = new Map();
  const duplicateContactsByKind = new Map();
  const recordDuplicateContact = (kind, firstLabel, nextLabel) => {
    let entry = duplicateContactsByKind.get(kind);
    if (!entry) {
      entry = { kind, labels: [firstLabel] };
      duplicateContactsByKind.set(kind, entry);
    }
    entry.labels.push(nextLabel);
  };
  if (isContactPage) {
    for (const ctrl of findAll(root, (n) => (n.tag === 'select' || n.tag === 'input') && Boolean(n.attrs['data-cv-apply-ref']))) {
      const id = ctrl.attrs.id;
      if (!id || !labelsByFor.has(id)) continue;
      const rawLabel = cleanText(labelsByFor.get(id).join(' '));
      const cleanLabel = cleanLinkedInLabel(rawLabel);
      const contactKind = linkedInContactFieldKind(cleanLabel);
      if (!contactKind) continue;
      const required = 'required' in ctrl.attrs || ctrl.attrs['aria-required'] === 'true' || rawLabel.endsWith('*');
      const ref = ctrl.attrs['data-cv-apply-ref'];
      const st = stateByRef.get(ref);
      if (contactKind === 'email' && ctrl.tag === 'select') {
        const options = selectOptions(ctrl);
        const onScreen = st?.selected?.[0] ?? '';
        if (!isEmailAddressSelect(options, onScreen)) continue;
        if (!contact.email) {
          contact.email = {
            ref,
            label: cleanLabel,
            required,
            onScreen,
            selectedPlaceholder: st?.selectedPlaceholder === true,
            options,
            visible: isRefVisible(ref),
            disabled: isRefDisabled(ref),
          };
          contactFields.push({ key: 'linkedin-email', label: cleanLabel, ctrl });
          contactKindByNode.set(ctrl, 'email');
          claimedRefs.add(ref);
          allowedOnePageNodes.add(ctrl);
          for (const opt of findAll(ctrl, (n) => n.tag === 'option')) allowedOnePageNodes.add(opt);
        } else {
          recordDuplicateContact('email', contact.email.label, cleanLabel);
        }
      } else if (contactKind === 'phoneCountry' && ctrl.tag === 'select') {
        if (!contact.phoneCountry) {
          contact.phoneCountry = {
            ref,
            label: cleanLabel,
            required,
            onScreen: st?.selected?.[0] ?? '',
            options: selectOptions(ctrl),
            visible: isRefVisible(ref),
            disabled: isRefDisabled(ref),
          };
          contactFields.push({ key: 'linkedin-phone-country', label: cleanLabel, ctrl });
          contactKindByNode.set(ctrl, 'phoneCountry');
          claimedRefs.add(ref);
          allowedOnePageNodes.add(ctrl);
          for (const opt of findAll(ctrl, (n) => n.tag === 'option')) allowedOnePageNodes.add(opt);
        } else {
          recordDuplicateContact('phoneCountry', contact.phoneCountry.label, cleanLabel);
        }
      } else if (contactKind === 'phone' && ctrl.tag === 'input') {
        const phoneType = cleanText(ctrl.attrs.type ?? 'tel').toLowerCase();
        if (phoneType === '' || phoneType === 'tel' || phoneType === 'text') {
          if (!contact.phone) {
            contact.phone = {
              ref,
              label: cleanLabel,
              required,
              onScreen: st?.value ?? '',
              visible: isRefVisible(ref),
              disabled: isRefDisabled(ref),
            };
            contactFields.push({ key: 'linkedin-phone', label: cleanLabel, ctrl });
            contactKindByNode.set(ctrl, 'phone');
            claimedRefs.add(ref);
            allowedOnePageNodes.add(ctrl);
          } else {
            recordDuplicateContact('phone', contact.phone.label, cleanLabel);
          }
        }
      }
    }
  }
  const duplicateContacts = [...duplicateContactsByKind.values()];

  const profileCardRoots = new Set();
  if (isContactPage && lazy && titleNode) {
    const contactIds = new Set([...contactKindByNode.keys()].map((n) => n.attrs.id).filter(Boolean));
    const contactLabelNodes = new Set(findAll(root, (n) => n.tag === 'label' && Boolean(n.attrs.for) && contactIds.has(n.attrs.for)));
    let container = null;
    if (contactKindByNode.size > 0) {
      for (let cur = titleNode.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
        if (cur !== lazy && !closest(cur, (p) => p === lazy)) break;
        if (findAll(cur, (n) => contactKindByNode.has(n)).length > 0) {
          container = cur;
          break;
        }
        if (cur === lazy) break;
      }
    }
    if (!container) container = titleNode.parent;
    if (container && (container === lazy || closest(container, (p) => p === lazy))) {
      const elementChildren = container.children.filter((c) => c.tag !== '#text');
      const titleIdx = elementChildren.findIndex((c) => c === titleNode || Boolean(closest(titleNode, (p) => p === c)));
      if (titleIdx !== -1) {
        let candidates;
        if (contactKindByNode.size > 0) {
          const contactIdx = elementChildren.findIndex(
            (c, idx) => idx > titleIdx && findAll(c, (n) => contactKindByNode.has(n) || contactLabelNodes.has(n)).length > 0,
          );
          candidates = contactIdx > titleIdx + 1 ? elementChildren.slice(titleIdx + 1, contactIdx) : [];
        } else {
          candidates = elementChildren.slice(titleIdx + 1, titleIdx + 2);
        }
        for (const sib of candidates) {
          if (findAll(sib, (n) => n.tag === 'input' || n.tag === 'select' || n.tag === 'textarea' || n.tag === 'fieldset').length === 0) {
            profileCardRoots.add(sib);
          }
        }
      }
    }
  }

  const regionOf = (node) => {
    if (closest(node, (p) => p.tag === 'header')) return 'header';
    if (closest(node, (p) => p.tag === 'footer')) return 'footer';
    if (closest(node, (p) => profileCardRoots.has(p))) return 'profile card';
    if (closest(node, (p) => p === lazy || p.attrs['data-testid'] === 'dialog-content' || 'data-sdui-screen' in p.attrs)) {
      return 'dialog body';
    }
    return 'dialog';
  };

  const resumeSection = parseResumeSection(root, stateByRef, claimedRefs);
  const resume = resumeSection ? { rows: resumeSection.rows, uploadSlotEmpty: resumeSection.uploadSlotEmpty } : null;
  const hasRecognisedResumeSection = Boolean(resumeSection && resumeSection.fieldsetCount === 1 && activeUploadBtn);
  const resumeUploading = Boolean(hasRecognisedResumeSection && uploadingBtns.length === 1 && activeUploadBtn === uploadingBtns[0]);
  if (hasRecognisedResumeSection) {
    for (const node of resumeSection.allowedNodes) allowedOnePageNodes.add(node);
    allowedOnePageNodes.add(activeUploadBtn);
    const isSafeResumeContainer = (node) => {
      if (!node || node === root || node.tag === '#root' || node === lazy) return false;
      if (node.tag === 'dialog' || node.attrs['data-testid'] === 'dialog' || node.attrs['data-testid'] === 'dialog-content') return false;
      const nodeRole = cleanText(node.attrs.role ?? '').toLowerCase();
      if (nodeRole === 'dialog' || nodeRole === 'alertdialog') return false;
      if ('data-sdui-screen' in node.attrs) return false;
      if (findAll(node, (c) => c.tag === 'footer').length > 0) return false;
      if (findAll(node, (c) => contactKindByNode.has(c)).length > 0) return false;
      return true;
    };
    let resumeSectionContainer = null;
    for (let cur = resumeSection.fieldset.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
      if (!closest(activeUploadBtn, (p) => p === cur)) continue;
      if (isSafeResumeContainer(cur)) resumeSectionContainer = cur;
      break;
    }
    const uploadContainer = isSafeResumeContainer(activeUploadBtn.parent) ? activeUploadBtn.parent : null;
    const candidateFileInputs = findAll(
      root,
      (n) =>
        n.tag === 'input' &&
        cleanText(n.attrs.type ?? '').toLowerCase() === 'file' &&
        ('data-cv-apply-upload' in n.attrs ||
          (resumeSectionContainer && Boolean(closest(n, (p) => p === resumeSectionContainer))) ||
          (uploadContainer && Boolean(closest(n, (p) => p === uploadContainer)))),
    );
    if (candidateFileInputs.length === 1) {
      const fileInput = candidateFileInputs[0];
      const aria = cleanText(fileInput.attrs['aria-label'] ?? '');
      const forLabels = fileInput.attrs.id && labelsByFor.has(fileInput.attrs.id) ? labelsByFor.get(fileInput.attrs.id) : [];
      const fileLabel = cleanText([aria, ...forLabels].filter(Boolean).join(' '));
      if (!fileLabel || (/\b(?:resume|cv|upload)\b/i.test(fileLabel) && !/\bcover\s*letter\b/i.test(fileLabel))) {
        allowedOnePageNodes.add(fileInput);
      }
    }
  }

  let follow = null;
  const followCtrl = findAll(
    root,
    (n) =>
      n.tag === 'input' &&
      (n.attrs.type ?? '').toLowerCase() === 'checkbox' &&
      Boolean(n.attrs['data-cv-apply-ref']) &&
      cleanText(n.attrs['aria-label'] ?? '').startsWith('Follow '),
  )[0];
  if (followCtrl && !CONSENT_CONTROL_RE.test(followRowText(followCtrl))) {
    const ref = followCtrl.attrs['data-cv-apply-ref'];
    claimedRefs.add(ref);
    allowedOnePageNodes.add(followCtrl);
    follow = {
      ref,
      label: cleanText(followCtrl.attrs['aria-label'] ?? ''),
      checked: stateByRef.get(ref)?.checked === true,
    };
  }

  const isToastsTitle = (node) =>
    Boolean(node && node.attrs && node.attrs['data-testid'] === 'toasts-title' && /^\d+\s+notifications?$/i.test(textOf(node)));
  const resumeUploadNotice = hasRecognisedResumeSection
    ? findResumeUploadNotice(root, {
        lazy,
        dismissBtn,
        allowedOnePageNodes,
        resumeFieldset: resumeSection.fieldset,
        isToastsTitle,
      })
    : { noticeEl: null, button: null };
  if (resumeUploadNotice.button) {
    allowedOnePageNodes.add(resumeUploadNotice.button);
  }

  const isSubmitButtonNode = (n) => {
    if (n.tag !== 'button' && cleanText(n.attrs.role ?? '').toLowerCase() !== 'button') return false;
    if (cleanText(n.attrs.type ?? '').toLowerCase() === 'submit') return true;
    return /submit/i.test(`${textOf(n)} ${cleanText(n.attrs['aria-label'] ?? '')}`);
  };
  const CALENDAR_CONTAINER_RE = /\b(?:date-?picker|day-?picker|calendar)\b/i;
  const CALENDAR_BUTTON_RE = /\b(?:calendar|date-?picker|choose\s+date|select\s+date|open\s+calendar|pick(?:er)?\s+date)\b/i;
  const NON_CALENDAR_BUTTON_RE = /\b(?:clear|reset|remove|delete|close|dismiss|search|show|hide|password|info|help|tooltip|dropdown|menu|submit|next|back|upload|add|edit)\b/i;
  const calendarPopups = new Set();
  for (const node of findAll(
    root,
    (n) => n !== root && !closest(n, (p) => p.tag === 'header' || p.tag === 'footer'),
  )) {
    if (!isNodeVisible(node)) continue;
    const role = cleanText(node.attrs.role ?? '').toLowerCase();
    const attrText = `${node.attrs.class ?? ''} ${node.attrs.id ?? ''} ${node.attrs['data-testid'] ?? ''} ${node.attrs.componentkey ?? ''} ${node.attrs['aria-label'] ?? ''}`;
    const hasGridOrTable = findAll(
      node,
      (d) => d.tag === 'table' || ['grid', 'gridcell'].includes(cleanText(d.attrs.role ?? '').toLowerCase()),
    ).length > 0;
    const dayCellNodes = findAll(
      node,
      (d) => d.tag === 'button' || d.tag === 'td' || cleanText(d.attrs.role ?? '').toLowerCase() === 'gridcell',
    );
    const dayNumberCount = dayCellNodes.filter((d) => /^(?:[1-9]|[12]\d|3[01])$/.test(textOf(d))).length;
    const hasGrid =
      role === 'grid'
      && (dayNumberCount >= 7 || dayCellNodes.length >= 7 || CALENDAR_CONTAINER_RE.test(attrText));
    const hasNestedDialog =
      role === 'dialog'
      && (CALENDAR_CONTAINER_RE.test(attrText) || (hasGridOrTable && dayNumberCount >= 7));
    const hasNonHiddenTextInput =
      findAll(
        node,
        (d) => d.tag === 'input' && ['', 'text', 'date'].includes(cleanText(d.attrs.type ?? 'text').toLowerCase()),
      ).length > 0;
    const hasPickerContainer =
      CALENDAR_CONTAINER_RE.test(attrText)
      && (hasGridOrTable || dayNumberCount >= 7)
      && !hasNonHiddenTextInput;
    if (hasGrid || hasNestedDialog || hasPickerContainer) {
      calendarPopups.add(node);
    }
  }
  let calendarOpen = calendarPopups.size > 0;

  const groups = new Map();
  for (const ctrl of findAll(
    root,
    (n) => (n.tag === 'input' || n.tag === 'select' || n.tag === 'textarea') && Boolean(n.attrs['data-cv-apply-ref']),
  )) {
    const ref = ctrl.attrs['data-cv-apply-ref'];
    if (claimedRefs.has(ref)) continue;
    if (closest(ctrl, (n) => cleanText(n.attrs.role ?? '').toLowerCase() === 'listbox' || calendarPopups.has(n))) continue;
    const type = ctrl.tag === 'input' ? cleanText(ctrl.attrs.type ?? 'text').toLowerCase() || 'text' : ctrl.tag;
    if (ctrl.tag === 'input' && SKIP_TEXT_INPUTS.has(type)) continue;

    const focusEl = closest(ctrl, (n) => (n.attrs.componentkey ?? '').startsWith('easyApplyFieldFocus_'));
    let groupKey;
    let groupEl;
    if (focusEl) {
      groupKey = `fk:${focusEl.attrs.componentkey}`;
      groupEl = focusEl;
    } else if (type === 'radio' && ctrl.attrs.name) {
      groupKey = `rg:${ctrl.attrs.name}`;
      groupEl = closest(ctrl, (n) => n.tag === 'fieldset' || n.attrs.role === 'radiogroup') || ctrl.parent;
    } else {
      groupKey = `ref:${ref}`;
      groupEl = ctrl;
    }
    if (!groups.has(groupKey)) {
      groups.set(groupKey, { groupEl, focusKey: focusEl ? focusEl.attrs.componentkey : '', controls: [] });
    }
    groups.get(groupKey).controls.push(ctrl);
  }

  const isNonHiddenFormControl = (n) =>
    (n.tag === 'input' && cleanText(n.attrs.type ?? 'text').toLowerCase() !== 'hidden')
    || n.tag === 'select'
    || n.tag === 'textarea';
  const descIdCounts = new Map();
  const descIdOwner = new Map();
  const registerDescIds = (ownerKey, ids) => {
    for (const id of ids) {
      const next = (descIdCounts.get(id) ?? 0) + 1;
      descIdCounts.set(id, next);
      if (next === 1) descIdOwner.set(id, ownerKey);
      else descIdOwner.delete(id);
    }
  };
  const groupDescIds = new Map();
  for (const [groupKey, group] of groups.entries()) {
    const ids = fieldDescribedByIds(group.controls, group.groupEl);
    groupDescIds.set(groupKey, ids);
    registerDescIds(groupKey, ids);
  }
  for (const cf of contactFields) {
    const focusEl = closest(cf.ctrl, (n) => (n.attrs.componentkey ?? '').startsWith('easyApplyFieldFocus_'));
    registerDescIds(`contact:${cf.key}`, fieldDescribedByIds([cf.ctrl], focusEl || cf.ctrl));
  }

  const questions = [];
  const questionFields = [];
  const maxLengthByNode = new Map();
  for (const [groupKey, group] of groups.entries()) {
    const { groupEl, focusKey, controls } = group;
    const first = controls[0];
    const ariaLabel = cleanText(first.attrs['aria-label'] ?? '');
    const forRaw = first.attrs.id && labelsByFor.has(first.attrs.id) ? cleanText(labelsByFor.get(first.attrs.id).join(' ')) : '';
    const promptNode = promptParagraphNodeFor(controls, groupEl);
    const promptRaw = promptNode ? textOf(promptNode) : '';
    const rawLabel = ariaLabel || forRaw || promptRaw;
    const label = cleanText(rawLabel).replace(/\*$/, '').trim();
    const required =
      controls.some((c) => 'required' in c.attrs || c.attrs['aria-required'] === 'true') ||
      rawLabel.endsWith('*') ||
      promptRaw.endsWith('*');

    const digitMatches = focusKey ? [...focusKey.matchAll(/\d{6,}/g)] : [];
    const key = digitMatches.length > 0 ? `li-${digitMatches[digitMatches.length - 1][0]}` : `li-${questionIdFor(label).slice(2)}`;

    const firstTag = first.tag;
    const firstType = firstTag === 'input' ? cleanText(first.attrs.type ?? 'text').toLowerCase() || 'text' : firstTag;

    let kind;
    let multiline = false;
    let options = [];
    const mappedControls = [];
    let onScreen;

    if (firstTag === 'textarea') {
      kind = 'text';
      multiline = true;
      const ref = first.attrs['data-cv-apply-ref'];
      mappedControls.push({ ref, tag: firstTag, type: 'textarea', option: '' });
      onScreen = stateByRef.get(ref)?.value ?? '';
    } else if (firstTag === 'select') {
      kind = 'single-choice';
      options = findAll(first, (n) => n.tag === 'option' && (n.attrs.value ?? '') !== '').map((opt) => textOf(opt)).filter(Boolean);
      const ref = first.attrs['data-cv-apply-ref'];
      mappedControls.push({ ref, tag: firstTag, type: 'select', option: '' });
      onScreen = stateByRef.get(ref)?.selected?.[0] ?? '';
    } else if (firstType === 'radio') {
      for (const ctrl of controls) {
        const ref = ctrl.attrs['data-cv-apply-ref'];
        const option = optionTextFor(ctrl, groupEl, labelsByFor);
        if (option) options.push(option);
        mappedControls.push({ ref, tag: ctrl.tag, type: 'radio', option, checked: stateByRef.get(ref)?.checked === true });
      }
      kind = options.length === 2 && [...options].sort().join('|') === 'No|Yes' ? 'yes-no' : 'single-choice';
      const checked = mappedControls.find((c) => stateByRef.get(c.ref)?.checked === true);
      onScreen = checked ? checked.option : '';
    } else if (firstType === 'checkbox') {
      for (const ctrl of controls) {
        const ref = ctrl.attrs['data-cv-apply-ref'];
        const option = optionTextFor(ctrl, groupEl, labelsByFor);
        if (option) options.push(option);
        mappedControls.push({ ref, tag: ctrl.tag, type: 'checkbox', option, checked: stateByRef.get(ref)?.checked === true });
      }
      if (controls.length >= 2) {
        kind = 'multi-choice';
        onScreen = mappedControls.filter((c) => stateByRef.get(c.ref)?.checked === true).map((c) => c.option);
      } else {
        kind = 'checkbox';
        onScreen = stateByRef.get(mappedControls[0].ref)?.checked === true;
      }
    } else {
      kind = firstType === 'number' ? 'number' : 'text';
      const ref = first.attrs['data-cv-apply-ref'];
      mappedControls.push({ ref, tag: firstTag, type: firstType, option: '' });
      onScreen = stateByRef.get(ref)?.value ?? '';
    }

    const firstRole = cleanText(first.attrs.role ?? '').toLowerCase();
    const autoComplete = cleanText(first.attrs['aria-autocomplete'] ?? '').toLowerCase();
    const hasPopup = cleanText(first.attrs['aria-haspopup'] ?? '').toLowerCase();
    const hasControlsOrOwns = Boolean(cleanText(first.attrs['aria-controls'] ?? '') || cleanText(first.attrs['aria-owns'] ?? ''));
    const hasTypeaheadHint = /typeahead/i.test(`${first.attrs.id ?? ''} ${first.attrs.name ?? ''} ${focusKey} ${first.attrs.componentkey ?? ''}`);
    const hasStatusSibling = Boolean(
      first.parent && first.parent.children.some((sib) => sib !== first && cleanText(sib.attrs?.role ?? '').toLowerCase() === 'status'),
    );
    let suggestionList =
      kind === 'text'
      && !multiline
      && (
        firstRole === 'combobox'
        || autoComplete === 'list'
        || autoComplete === 'both'
        || hasPopup === 'listbox'
        || 'aria-expanded' in first.attrs
        || hasControlsOrOwns
        || hasTypeaheadHint
        || hasStatusSibling
      );

    const descIds = groupDescIds.get(groupKey) ?? fieldDescribedByIds(controls, groupEl);
    const notes = collectNotes(groupEl, descIds, byId);
    const placeholder = firstTag === 'input' ? cleanText(first.attrs.placeholder ?? '').slice(0, 80) : '';
    const ariaDesc = cleanText(first.attrs['aria-description'] ?? '').slice(0, 120);
    const dateHint = notes.find((n) => parseDateFormat(n) !== null) ?? (parseDateFormat(ariaDesc) ? ariaDesc : '');

    let calendarButton = null;
    if (kind === 'text' && !multiline) {
      const searchRoot = groupEl !== first
        ? groupEl
        : (first.parent && findAll(first.parent, (n) => n.tag === 'input' || n.tag === 'select' || n.tag === 'textarea').length === 1
            ? first.parent
            : null);
      if (searchRoot) {
        const singleInputInRoot = findAll(searchRoot, (n) => n.tag === 'input' || n.tag === 'select' || n.tag === 'textarea').length === 1;
        const btnCandidates = findAll(
          searchRoot,
          (n) =>
            (n.tag === 'button' || cleanText(n.attrs.role ?? '').toLowerCase() === 'button')
            && n !== dismissBtn
            && !closest(n, (p) => p.tag === 'footer' || cleanText(p.attrs.role ?? '').toLowerCase() === 'listbox' || calendarPopups.has(p))
            && !isSubmitButtonNode(n),
        );
        for (const btn of btnCandidates) {
          const svgMeta = findAll(btn, (d) => d.tag === 'svg' || d.tag === 'use')
            .map((d) => `${d.attrs['data-test-icon'] ?? ''} ${d.attrs['aria-label'] ?? ''} ${d.attrs.class ?? ''} ${d.attrs.id ?? ''} ${d.attrs.href ?? ''} ${d.attrs['xlink:href'] ?? ''}`)
            .join(' ');
          const btnMeta = `${btn.attrs['aria-label'] ?? ''} ${btn.attrs.title ?? ''} ${btn.attrs.id ?? ''} ${btn.attrs.name ?? ''} ${btn.attrs['data-testid'] ?? ''} ${btn.attrs.class ?? ''} ${btn.attrs.componentkey ?? ''}`;
          const btnHasPopup = cleanText(btn.attrs['aria-haspopup'] ?? '').toLowerCase();
          const hasExplicitCalendarSignal = CALENDAR_BUTTON_RE.test(`${btnMeta} ${svgMeta}`);
          const hasDialogPopupSignal = !suggestionList && (btnHasPopup === 'dialog' || btnHasPopup === 'grid' || btnHasPopup === 'true');
          const hasIconPairSignal =
            !suggestionList
            && singleInputInRoot
            && textOf(btn) === ''
            && !NON_CALENDAR_BUTTON_RE.test(btnMeta);
          if (hasExplicitCalendarSignal || hasDialogPopupSignal || hasIconPairSignal) {
            calendarButton = btn;
            break;
          }
        }
      }
    }

    let dateInputType;
    let calendarButtonRef;
    if (kind === 'text' && !multiline) {
      const hasDateSignal =
        firstType === 'date'
        || parseDateFormat(placeholder) !== null
        || hasDateHintText(placeholder)
        || notes.some(hasDateHintText)
        || hasDateHintText(ariaDesc)
        || /date-?picker|artdeco-datepicker|calendar/i.test(`${first.attrs.id ?? ''} ${first.attrs.name ?? ''} ${first.attrs.class ?? ''} ${focusKey} ${first.attrs.componentkey ?? ''}`)
        || Boolean(calendarButton);
      if (hasDateSignal) {
        kind = 'date';
        suggestionList = false;
        dateInputType = firstType === 'date' ? 'date' : 'text';
        calendarButtonRef = calendarButton?.attrs['data-cv-apply-ref'] ?? null;
      }
    }

    let maxLength = null;
    let maxLengthMode = null;
    if (kind === 'text') {
      const rawMaxAttr = cleanText(first.attrs.maxlength ?? '');
      const attrMaxLength = /^\d+$/.test(rawMaxAttr) ? Number.parseInt(rawMaxAttr, 10) : null;
      const validAttrMax = Number.isInteger(attrMaxLength) && attrMaxLength > 0 ? attrMaxLength : null;

      const controlSet = new Set(controls);
      const skipCounterNode = (n) => {
        if (!n || n.tag === '#text') return false;
        if (n === promptNode) return true;
        if (n.tag === 'label' || n.tag === 'input' || n.tag === 'textarea' || n.tag === 'select' || n.tag === 'option' || n.tag === 'button') {
          return true;
        }
        const nid = n.attrs.id;
        if (nid) {
          const count = descIdCounts.get(nid) ?? 0;
          if (count > 1) return true;
          if (count === 1 && descIdOwner.get(nid) !== groupKey) return true;
        }
        return false;
      };

      const counterMatches = [];
      let counterConflict = false;
      const seenCounterRoots = new Set();
      const collectFromRoot = (counterRoot) => {
        if (!counterRoot || seenCounterRoots.has(counterRoot)) return;
        seenCounterRoots.add(counterRoot);
        const extracted = extractCountersFromSubtree(counterRoot, {
          skipNode: skipCounterNode,
          onConflict: () => {
            counterConflict = true;
          },
        });
        if (extracted) {
          counterMatches.push(extracted);
        }
      };

      for (const id of descIds) {
        if (descIdCounts.get(id) !== 1) continue;
        const target = byId.get(id);
        if (!target) continue;
        const otherControls = findAll(target, (n) => isNonHiddenFormControl(n) && !controlSet.has(n));
        if (otherControls.length === 0) {
          collectFromRoot(target);
        }
      }

      const containerRoot = groupEl !== first ? groupEl : first.parent;
      const isAllowedContainer =
        containerRoot &&
        containerRoot !== root &&
        containerRoot.tag !== '#root' &&
        containerRoot !== lazy &&
        containerRoot.tag !== 'dialog' &&
        containerRoot.tag !== 'form' &&
        !('data-sdui-screen' in containerRoot.attrs) &&
        containerRoot.attrs['data-testid'] !== 'dialog-content' &&
        containerRoot.attrs['data-testid'] !== 'lazy-column';
      if (isAllowedContainer) {
        const containerControls = findAll(containerRoot, isNonHiddenFormControl);
        if (containerControls.length === 1 && containerControls[0] === first) {
          collectFromRoot(containerRoot);
        }
      }

      let counter = null;
      if (!counterConflict && counterMatches.length > 0) {
        const distinctMax = new Set(counterMatches.map((m) => m.max));
        if (distinctMax.size === 1) {
          const distinctCurrent = new Set(counterMatches.map((m) => m.current));
          counter = {
            max: counterMatches[0].max,
            current: distinctCurrent.size === 1 ? counterMatches[0].current : null,
          };
        }
      }

      if (validAttrMax !== null && counter !== null) {
        maxLength = Math.min(validAttrMax, counter.max);
      } else {
        maxLength = validAttrMax ?? counter?.max ?? null;
      }

      if (maxLength && counter !== null && (validAttrMax === null || counter.max < validAttrMax)) {
        maxLengthMode = normalizeMaxLengthMode(inferCounterMode(onScreen, counter.current));
      }

      if (Number.isInteger(maxLength) && maxLength > 0) {
        maxLengthByNode.set(first, maxLength);
      }
    }

    questionFields.push({ key, label, controls, descIds });

    questions.push({
      key,
      label,
      required,
      kind,
      multiline,
      suggestionList,
      placeholder,
      ...(dateHint ? { dateHint } : {}),
      ...(Number.isInteger(maxLength) && maxLength > 0 ? { maxLength } : {}),
      ...(maxLength && maxLengthMode ? { maxLengthMode } : {}),
      ...(kind === 'date' ? { dateInputType, calendarButtonRef } : {}),
      options,
      controls: mappedControls,
      onScreen,
      notes,
    });
  }

  const hasTextQuestion = questions.some((q) => q.kind === 'text');
  const suggestions = [];
  let suggestionListOpen = false;
  const suggestionListboxes = new Set();
  const isRecognisedSuggestionListbox = (listbox) => {
    if (!hasTextQuestion) return false;
    for (const d of findAll(listbox, (node) => node !== listbox)) {
      if (d.tag === 'input' || d.tag === 'select' || d.tag === 'textarea' || d.tag === 'fieldset' || d.tag === 'iframe' || d.tag === 'form') {
        return false;
      }
      if (d.tag === 'a' && 'href' in d.attrs) return false;
      if ('contenteditable' in d.attrs && cleanText(d.attrs.contenteditable).toLowerCase() !== 'false') return false;
      if (isSubmitButtonNode(d)) return false;
      const dRole = cleanText(d.attrs.role ?? '').toLowerCase();
      const isInteractive = d.tag === 'button' || Boolean(dRole && (INTERACTIVE_ROLES.has(dRole) || dRole === 'radiogroup' || dRole === 'searchbox'));
      if (!isInteractive) continue;
      if (dRole === 'option') continue;
      if ((d.tag === 'button' || dRole === 'button') && closest(d.parent, (p) => p !== listbox && cleanText(p.attrs.role ?? '').toLowerCase() === 'option')) {
        continue;
      }
      return false;
    }
    return true;
  };
  for (const listbox of findAll(
    root,
    (n) =>
      cleanText(n.attrs.role ?? '').toLowerCase() === 'listbox'
      && !closest(n.parent, (p) => cleanText(p.attrs.role ?? '').toLowerCase() === 'listbox' || p.tag === 'footer' || p.tag === 'header'),
  )) {
    if (!isRecognisedSuggestionListbox(listbox)) continue;
    suggestionListboxes.add(listbox);
    allowedOnePageNodes.add(listbox);
    const optionNodes = findAll(listbox, (d) => d !== listbox && cleanText(d.attrs.role ?? '').toLowerCase() === 'option');
    for (const optNode of optionNodes) {
      allowedOnePageNodes.add(optNode);
      for (const btnNode of findAll(
        optNode,
        (d) => d !== optNode && (d.tag === 'button' || cleanText(d.attrs.role ?? '').toLowerCase() === 'button') && !isSubmitButtonNode(d),
      )) {
        allowedOnePageNodes.add(btnNode);
      }
    }
    if (!isNodeVisible(listbox)) continue;
    suggestionListOpen = true;
    for (const optNode of optionNodes) {
      if (!isNodeVisible(optNode)) continue;
      const btnCandidates = findAll(
        optNode,
        (d) =>
          d !== optNode
          && (d.tag === 'button' || cleanText(d.attrs.role ?? '').toLowerCase() === 'button')
          && !isSubmitButtonNode(d)
          && Boolean(d.attrs['data-cv-apply-ref'])
          && isNodeVisible(d),
      );
      const clickNode = btnCandidates.length === 1 ? btnCandidates[0] : optNode;
      const clickRef = clickNode.attrs['data-cv-apply-ref'] ?? '';
      const optionText = textOf(optNode);
      const disabled = isNodeDisabled(optNode) || (clickNode !== optNode && isNodeDisabled(clickNode));
      if (optionText && clickRef && !disabled) {
        suggestions.push({
          ref: clickRef,
          optionRef: optNode.attrs['data-cv-apply-ref'] ?? '',
          text: optionText,
          selected: cleanText(optNode.attrs['aria-selected'] ?? '').toLowerCase() === 'true',
          listboxId: listbox.attrs.id ?? '',
        });
      }
    }
  }

  const allFields = [
    ...questionFields,
    ...contactFields.map(({ key, label, ctrl }) => {
      const focusEl = closest(ctrl, (n) => (n.attrs.componentkey ?? '').startsWith('easyApplyFieldFocus_'));
      return {
        key,
        label,
        controls: [ctrl],
        descIds: fieldDescribedByIds([ctrl], focusEl || ctrl),
      };
    }),
  ].map((f) => {
    const descSet = new Set(f.descIds);
    const errMsgIds = new Set();
    for (const ctrl of f.controls) {
      if (ctrl.attrs.id) errMsgIds.add(`error-message-${ctrl.attrs.id}`);
      const name = ctrl.attrs.name ?? '';
      if (name.startsWith('radio-group-') && name.length > 'radio-group-'.length) {
        errMsgIds.add(`error-message-${name.slice('radio-group-'.length)}`);
      }
    }
    return { ...f, descSet, errMsgIds };
  });

  const fieldsByContainer = new Map();
  for (const f of allFields) {
    for (const ctrl of f.controls) {
      for (let cur = ctrl.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
        if (!fieldsByContainer.has(cur)) fieldsByContainer.set(cur, new Set());
        fieldsByContainer.get(cur).add(f);
      }
    }
  }

  const errorEls = [];
  const seenErrorEls = new Set();
  for (const el of findAll(root, (n) => (n.attrs.id ?? '').startsWith('error-message-') || n.attrs.role === 'alert')) {
    seenErrorEls.add(el);
    errorEls.push({ el, fromInvalid: false });
  }
  for (const invalidCtrl of findAll(root, (n) => n.attrs['aria-invalid'] === 'true')) {
    for (const id of describedByIds(invalidCtrl)) {
      const target = byId.get(id);
      if (target && !seenErrorEls.has(target) && !closest(target, isPoliteNode)) {
        seenErrorEls.add(target);
        errorEls.push({ el: target, fromInvalid: true });
      }
    }
  }

  const errors = [];
  const fieldErrors = [];
  for (const { el, fromInvalid } of errorEls) {
    const t = fromInvalid ? textOf(el, isPoliteNode) : textOf(el);
    if (!t) continue;
    const elId = el.attrs.id ?? '';
    const isMatchedUploadNotice =
      !fromInvalid &&
      !elId.startsWith('error-message-') &&
      (t === RESUME_UPLOADED_NOTICE_TEXT ||
        (Boolean(resumeUploadNotice.noticeEl) &&
          (el === resumeUploadNotice.noticeEl || Boolean(closest(resumeUploadNotice.noticeEl, (p) => p === el))) &&
          textOf(el, (n) => n === resumeUploadNotice.button || isToastsTitle(n)) === RESUME_UPLOADED_NOTICE_TEXT &&
          findAll(
            el,
            (d) =>
              (d.attrs.id ?? '').startsWith('error-message-') ||
              (d !== resumeUploadNotice.button &&
                (d.tag === 'button' || cleanText(d.attrs.role ?? '').toLowerCase() === 'button')),
          ).length === 0));
    if (isMatchedUploadNotice) continue;
    if (!fromInvalid) errors.push(t);

    let matched = null;
    if (elId) {
      const byDesc = allFields.filter((f) => f.descSet.has(elId));
      if (byDesc.length === 1) {
        matched = byDesc[0];
      } else if (byDesc.length === 0) {
        const byIdSuffix = allFields.filter((f) => f.errMsgIds.has(elId));
        if (byIdSuffix.length === 1) {
          matched = byIdSuffix[0];
        } else if (byIdSuffix.length > 1) {
          continue;
        }
      } else {
        continue;
      }
    }
    if (!matched) {
      for (let cur = el.parent; cur && cur.tag !== '#root'; cur = cur.parent) {
        const held = fieldsByContainer.get(cur);
        if (held && held.size > 0) {
          if (held.size === 1) matched = [...held][0];
          break;
        }
      }
    }
    if (matched) {
      fieldErrors.push({ key: matched.key, label: matched.label, text: t });
    }
  }

  const alertsInside = [];
  for (const el of findAll(root, (n) => n.attrs.role === 'alert' || n.attrs['aria-live'] === 'assertive')) {
    const t = textOf(el);
    if (t) alertsInside.push(t);
  }

  const unknownControls = [];
  const unknownControlDetails = [];
  const unknownSafeByNode = new Map();
  const addUnknownControl = (node, code, safeCode, { role = '', type = '' } = {}) => {
    unknownControls.push(code);
    if (!unknownSafeByNode.has(node)) unknownSafeByNode.set(node, safeCode);
    const ref = node.attrs['data-cv-apply-ref'] ?? '';
    const st = ref ? stateByRef.get(ref) ?? null : null;
    const visible = st ? st.visible === true : (('hidden' in node.attrs || cleanText(node.attrs['aria-hidden'] ?? '').toLowerCase() === 'true') ? false : null);
    const disabled = st ? st.disabled === true : ('disabled' in node.attrs || cleanText(node.attrs['aria-disabled'] ?? '').toLowerCase() === 'true');
    unknownControlDetails.push({
      code: safeCode,
      tag: sanitizeTag(node.tag),
      role: sanitizeRole(role),
      type: sanitizeInputType(type),
      visible,
      disabled,
      region: regionOf(node),
    });
  };
  for (const node of findAll(root, () => true)) {
    if (node.tag === 'input') {
      const type = cleanText(node.attrs.type ?? 'text').toLowerCase() || 'text';
      if (type !== 'hidden' && !allowedOnePageNodes.has(node)) {
        const safeType = sanitizeInputType(type, 'text');
        addUnknownControl(node, `input:${type}`, `input:${safeType}`, { type: safeType });
      }
      continue;
    }
    if (node.tag === 'select') {
      if (!allowedOnePageNodes.has(node)) addUnknownControl(node, 'select', 'select');
      continue;
    }
    if (node.tag === 'textarea' || node.tag === 'iframe') {
      addUnknownControl(node, node.tag, node.tag);
      continue;
    }
    if (node.tag === 'fieldset') {
      if (!allowedOnePageNodes.has(node)) addUnknownControl(node, node.tag, node.tag);
      continue;
    }
    if (node.tag === 'button') {
      if (node !== dismissBtn && !closest(node, (p) => p.tag === 'footer')) {
        if (!allowedOnePageNodes.has(node)) addUnknownControl(node, 'button', 'button');
      } else if (closest(node, (p) => p.tag === 'footer') && !allowedOnePageNodes.has(node)) {
        addUnknownControl(node, 'button:no-ref', 'button:no-ref');
      }
      continue;
    }
    const role = cleanText(node.attrs.role ?? '').toLowerCase();
    const isNativeLinkRole = role === 'link' && (
      (node.tag === 'a' && Boolean(node.attrs.href)) ||
      (node.tag === 'span' && Boolean(closest(node.parent, (p) => p.tag === 'a' && Boolean(p.attrs.href))))
    );
    if (role && !isNativeLinkRole && (INTERACTIVE_ROLES.has(role) || role === 'radiogroup' || role === 'searchbox') && !allowedOnePageNodes.has(node)) {
      const safeRole = sanitizeRole(role);
      addUnknownControl(node, `role:${role}`, `role:${safeRole}`, { role: safeRole });
    }
    if ('contenteditable' in node.attrs && cleanText(node.attrs.contenteditable).toLowerCase() !== 'false') {
      addUnknownControl(node, 'contenteditable', 'contenteditable');
    }
  }

  const hasAdvanceOrBackButton = findAll(root, (n) => n.tag === 'button').some((btn) => {
    const t = textOf(btn);
    return ADVANCE_TEXTS.includes(t) || t === 'Back';
  });

  const screen = findAll(root, (n) => /easyapply/i.test(n.attrs['data-sdui-screen'] ?? ''))[0] ?? null;
  const isStandaloneButtonlessUploadNotice = (node) => {
    if (!hasRecognisedResumeSection || !node || node === screen) return false;
    if ((node.attrs.id ?? '').startsWith('error-message-')) return false;
    if (textOf(node) !== RESUME_UPLOADED_NOTICE_TEXT) return false;
    return (
      findAll(node, (d) => {
        if (NOTICE_FORBIDDEN_TAGS.has(d.tag) || d.tag === 'button') return true;
        if ((d.attrs.id ?? '').startsWith('error-message-')) return true;
        if ('contenteditable' in d.attrs && cleanText(d.attrs.contenteditable).toLowerCase() !== 'false') return true;
        const dRole = cleanText(d.attrs.role ?? '').toLowerCase();
        return Boolean(dRole && (INTERACTIVE_ROLES.has(dRole) || dRole === 'radiogroup' || dRole === 'searchbox'));
      }).length === 0
    );
  };
  const screenText = screen
    ? textOf(
        screen,
        (n) =>
          suggestionListboxes.has(n) ||
          n.attrs.role === 'status' ||
          'aria-live' in n.attrs ||
          isToastsTitle(n) ||
          Boolean(resumeUploadNotice.noticeEl && n === resumeUploadNotice.noticeEl) ||
          (n.attrs.role === 'alert' && !(n.attrs.id ?? '').startsWith('error-message-') && textOf(n) === RESUME_UPLOADED_NOTICE_TEXT) ||
          isStandaloneButtonlessUploadNotice(n),
      ).slice(0, 20000)
    : '';
  const text = textOf(root).slice(0, 20000);
  const final = footer.some((btn) => btn.text === SUBMIT_TEXT);
  const submitBtn = footer.find((btn) => btn.text === SUBMIT_TEXT) ?? null;

  const makeCheck = (name, ok, detail) => ({ name, ok: Boolean(ok), detail: ok ? null : detail });
  const sharedOnePageChecks = [
    makeCheck('not-review-page', review !== true, 'page has a Review your application heading'),
    makeCheck('has-submit-button', final === true, 'footer has no Submit application button'),
    makeCheck(
      'single-page-indicator',
      pages === null || (pages.current === 1 && pages.total === 1),
      pages ? `page counter shows ${pages.current}/${pages.total} pages instead of 1/1` : null,
    ),
    makeCheck('contact-info-step', isContactPage, 'step heading is not Contact info'),
    makeCheck('no-duplicate-contacts', duplicateContacts.length === 0, 'more than one contact field of the same kind'),
    makeCheck(
      'single-footer-button',
      footer.length === 1,
      footer.length === 0 ? 'footer has no buttons' : `footer has ${footer.length} buttons instead of 1`,
    ),
    makeCheck('submit-button-visible', !submitBtn || submitBtn.visible === true, 'Submit application button is not visible'),
    makeCheck('submit-button-enabled', !submitBtn || submitBtn.disabled !== true, 'Submit application button is disabled'),
    makeCheck('no-advance-or-back-button', !hasAdvanceOrBackButton, 'page has a Next, Review, Continue or Back button'),
    makeCheck('email-contact-present', contact.email !== null, 'no recognised Email contact dropdown'),
    makeCheck('email-contact-visible', !contact.email || contact.email.visible === true, 'Email contact field is not visible'),
    makeCheck('email-contact-enabled', !contact.email || contact.email.disabled !== true, 'Email contact field is disabled'),
    makeCheck('phone-country-visible', !contact.phoneCountry || contact.phoneCountry.visible === true, 'Phone country code field is not visible'),
    makeCheck('phone-country-enabled', !contact.phoneCountry || contact.phoneCountry.disabled !== true, 'Phone country code field is disabled'),
    makeCheck('phone-contact-visible', !contact.phone || contact.phone.visible === true, 'Phone contact field is not visible'),
    makeCheck('phone-contact-enabled', !contact.phone || contact.phone.disabled !== true, 'Phone contact field is disabled'),
  ];
  const activeUploadRef = activeUploadBtn ? activeUploadBtn.attrs['data-cv-apply-ref'] : null;
  const resumeChecks = hasRecognisedResumeSection
    ? [
        makeCheck('upload-button-visible', isRefVisible(activeUploadRef) === true, 'Upload resume button is not visible'),
        makeCheck(
          'upload-button-enabled',
          !resumeUploading && isRefDisabled(activeUploadRef) !== true,
          resumeUploading ? 'Upload resume button is still uploading' : 'Upload resume button is disabled',
        ),
      ]
    : [
        makeCheck('no-resume-section', resume === null, 'page has a Resume section'),
        makeCheck('no-upload-button', uploadRef === null && uploadingBtns.length === 0, 'page has an Upload resume button'),
      ];
  const onePageChecks = [
    ...sharedOnePageChecks,
    ...resumeChecks,
    makeCheck('no-extra-questions', questions.length === 0, describeExtraQuestions(questions)),
    makeCheck('no-unknown-controls', unknownControls.length === 0, describeUnknownControls(unknownControlDetails)),
  ];

  const onePageFailedChecks = onePageChecks.filter((c) => !c.ok).map((c) => c.name);
  const onePageFailureReasons = onePageChecks.filter((c) => !c.ok).map((c) => c.detail).filter(Boolean);
  const onePageContactOnly = !hasRecognisedResumeSection && onePageFailedChecks.length === 0;
  const onePageWithResume = hasRecognisedResumeSection && onePageFailedChecks.length === 0;
  const onePageShape = onePageContactOnly ? LINKEDIN_ONE_PAGE_SHAPE : onePageWithResume ? LINKEDIN_ONE_PAGE_RESUME_SHAPE : null;

  const outline = buildDialogOutline({
    root,
    lazy,
    profileCardRoots,
    contactKindByNode,
    unknownSafeByNode,
    maxLengthByNode,
    dismissBtn,
    uploadBtn: activeUploadBtn,
    matchedFollowCtrl: follow ? followCtrl : null,
    savedRowItems: resumeSection?.savedRowItems ?? null,
    stateByRef,
    regionOf,
    summary: {
      review,
      final,
      isContactPage,
      pages: pages ? { current: pages.current, total: pages.total } : null,
      footerButtonCount: footer.length,
      hasDismissButton: Boolean(dismissBtn),
      hasResumeSection: resume !== null,
      hasUploadButton: activeUploadBtn !== null,
      resumeUploading,
      hasFollowCheckbox: follow !== null,
      duplicateContactCount: duplicateContacts.length,
      questionCount: questions.length,
      unknownControlCount: unknownControls.length,
      calendarOpen,
      suggestionListOpen,
      matchedContacts: ['email', 'phoneCountry', 'phone'].filter((k) => Boolean(contact[k])),
    },
  });

  const contactLabels = [contact.email, contact.phoneCountry, contact.phone].filter(Boolean).map((item) => item.label).sort();
  const pageKey = JSON.stringify([progress, pages, stepTitle, contactLabels, resume ? 'resume' : '', questions.map((q) => q.key).sort()]);

  return {
    heading,
    progress,
    pages,
    stepTitle,
    review,
    dismissRef,
    footer,
    uploadRef,
    resumeUploading,
    contact,
    duplicateContacts,
    resume,
    follow,
    questions,
    suggestions,
    suggestionListOpen,
    calendarOpen,
    unknownControls,
    unknownControlDetails,
    onePageChecks,
    onePageFailedChecks,
    onePageFailureReasons,
    onePageContactOnly,
    onePageWithResume,
    onePageShape,
    outline,
    errors,
    fieldErrors,
    alertsInside,
    text,
    screenText,
    final,
    pageKey,
  };
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'textbox',
  'combobox', 'listbox', 'slider', 'spinbutton', 'menuitem', 'tab', 'option',
]);

const NOTICE_FORBIDDEN_TAGS = new Set(['input', 'select', 'textarea', 'fieldset', 'iframe', 'a', 'form', 'progress']);
const NOTICE_FORBIDDEN_BUTTON_ATTRS = ['form', 'formaction', 'formmethod', 'formtarget', 'formenctype', 'formnovalidate'];
const NOTICE_BUTTON_TEXT_RE = /^(?:×|✕|✖|x|close|dismiss(?:\s+(?:notification|toast|alert|message|notice))?|close\s+(?:notification|toast|alert|message|notice))$/i;
const NOTICE_BUTTON_UNSAFE_ARIA_RE = /\b(?:submit|apply|send|next|review|continue|agree|accept|consent|confirm|upload|delete|remove|discard|save)\b/i;

function findResumeUploadNotice(root, { lazy, dismissBtn, allowedOnePageNodes, resumeFieldset, isToastsTitle }) {
  const matches = [];
  const candidates = findAll(
    root,
    (n) => n.tag === 'button' || cleanText(n.attrs.role ?? '').toLowerCase() === 'button',
  );
  for (const node of candidates) {
    if (node === dismissBtn || allowedOnePageNodes.has(node)) continue;
    if (closest(node, (p) => p.tag === 'footer' || p.tag === 'header')) continue;
    if (resumeFieldset && closest(node, (p) => p === resumeFieldset)) continue;
    if ('data-dialog-dismiss' in node.attrs) continue;
    if (closest(node, (p) => p.tag === 'form')) continue;
    if (NOTICE_FORBIDDEN_BUTTON_ATTRS.some((attr) => attr in node.attrs)) continue;
    if (node.tag === 'button') {
      const rawType = cleanText(node.attrs.type ?? '').toLowerCase();
      if (rawType !== '' && rawType !== 'button') continue;
    }
    const btnText = textOf(node);
    if (btnText !== '' && !NOTICE_BUTTON_TEXT_RE.test(btnText)) continue;
    const btnAria = cleanText(node.attrs['aria-label'] ?? '');
    if (NOTICE_BUTTON_UNSAFE_ARIA_RE.test(btnAria)) continue;
    const hasNestedUnsafe = findAll(node, (d) => {
      if (d === node) return false;
      if (NOTICE_FORBIDDEN_TAGS.has(d.tag) || d.tag === 'button') return true;
      if ('contenteditable' in d.attrs && cleanText(d.attrs.contenteditable).toLowerCase() !== 'false') return true;
      const dRole = cleanText(d.attrs.role ?? '').toLowerCase();
      return Boolean(dRole && (INTERACTIVE_ROLES.has(dRole) || dRole === 'radiogroup' || dRole === 'searchbox'));
    }).length > 0;
    if (hasNestedUnsafe) continue;

    let cur = node.parent;
    for (let step = 0; step < 6 && cur && cur.tag !== '#root'; step += 1, cur = cur.parent) {
      const curRole = cleanText(cur.attrs.role ?? '').toLowerCase();
      const curTestId = cur.attrs['data-testid'] ?? '';
      if (
        cur.tag === 'dialog' ||
        cur.tag === 'form' ||
        cur.tag === 'header' ||
        cur.tag === 'footer' ||
        cur === lazy ||
        'data-sdui-screen' in cur.attrs ||
        curTestId === 'dialog' ||
        curTestId === 'dialog-content' ||
        curTestId === 'lazy-column' ||
        curRole === 'dialog' ||
        curRole === 'alertdialog' ||
        (cur.attrs.id ?? '').startsWith('error-message-')
      ) {
        break;
      }
      const descendants = findAll(cur, () => true);
      if (descendants.length > 25) break;
      const hasForbiddenDescendant = descendants.some((d) => {
        if (NOTICE_FORBIDDEN_TAGS.has(d.tag)) return true;
        if (d.tag === 'button' && d !== node) return true;
        if ('data-dialog-dismiss' in d.attrs) return true;
        if ((d.attrs.id ?? '').startsWith('error-message-')) return true;
        if ('contenteditable' in d.attrs && cleanText(d.attrs.contenteditable).toLowerCase() !== 'false') return true;
        const dRole = cleanText(d.attrs.role ?? '').toLowerCase();
        if (d !== node && dRole && (INTERACTIVE_ROLES.has(dRole) || dRole === 'radiogroup' || dRole === 'searchbox')) {
          return true;
        }
        if (/^h[1-6]$/.test(d.tag) && !isToastsTitle(d)) return true;
        return false;
      });
      if (hasForbiddenDescendant) break;

      const noticeText = textOf(cur, (n) => n === node || isToastsTitle(n));
      if (noticeText === '') continue;
      if (noticeText === RESUME_UPLOADED_NOTICE_TEXT) {
        matches.push({ noticeEl: cur, button: node });
      }
      break;
    }
  }
  return matches.length === 1 ? matches[0] : { noticeEl: null, button: null };
}

function isStandardDismissButton(node) {
  if (node.tag !== 'button') return false;
  if (!('data-dialog-dismiss' in node.attrs)) return false;
  if (cleanText(node.attrs['aria-label'] ?? '') !== 'Dismiss') return false;
  const type = (node.attrs.type ?? 'button').toLowerCase();
  return type === 'button' && textOf(node) === '';
}

function isLoadingEasyApplyDialog(root, heading, fullText) {
  if (!/^Apply to \S/.test(heading)) return false;
  const hasAlertRole = findAll(root, (n) => {
    const role = (n.attrs.role ?? '').toLowerCase();
    const live = (n.attrs['aria-live'] ?? '').toLowerCase();
    return role === 'alertdialog' || role === 'alert' || live === 'assertive';
  }).length > 0;
  if (hasAlertRole) return false;
  if (findAll(root, (n) => 'data-sdui-screen' in n.attrs).length > 0) return false;
  let dismissCount = 0;
  const hasUnexpectedControl = findAll(root, (n) => {
    if (n.tag === 'input' || n.tag === 'select' || n.tag === 'textarea' || n.tag === 'a' || n.tag === 'form' || n.tag === 'iframe') {
      return true;
    }
    if (n.tag === 'button') {
      if (!isStandardDismissButton(n)) return true;
      dismissCount += 1;
      return dismissCount > 1;
    }
    return INTERACTIVE_ROLES.has((n.attrs.role ?? '').toLowerCase());
  }).length > 0;
  if (hasUnexpectedControl) return false;
  const hasToastZero = findAll(root, (n) => n.attrs['data-testid'] === 'toasts-title' && textOf(n) === '0 notifications').length > 0;
  const textMatches = fullText === heading || (hasToastZero && fullText === `${heading} 0 notifications`);
  if (!textMatches) return false;
  const hasDialogContent = findAll(root, (n) => n.attrs['data-testid'] === 'dialog-content').length > 0;
  const hasSpinner = findAll(root, (n) => (
    n.tag === 'progress' ||
    (n.attrs.role ?? '').toLowerCase() === 'progressbar' ||
    n.attrs['aria-busy'] === 'true' ||
    /\b(?:spinner|loader|loading)\b/i.test(`${n.attrs.class ?? ''} ${n.attrs['data-testid'] ?? ''}`)
  )).length > 0;
  return hasDialogContent || hasSpinner || hasToastZero;
}

export function parseOtherDialog(html, stateByRef = new Map()) {
  const root = parseHtml(html);
  const headingEl = findAll(root, (n) => n.tag === 'h1' || n.tag === 'h2' || n.tag === 'h3')[0];
  const heading = headingEl ? textOf(headingEl) : '';
  const fullText = textOf(root);
  const text = fullText.slice(0, 2000);
  const isDiscardPrompt = heading === DISCARD_HEADING;
  const isLoadingEasyApply = isLoadingEasyApplyDialog(root, heading, fullText);
  let discardRef = null;
  let saveRef = null;
  for (const btn of findAll(root, (n) => n.tag === 'button' && Boolean(n.attrs['data-cv-apply-ref']))) {
    const ref = btn.attrs['data-cv-apply-ref'];
    const label = textOf(btn);
    if (label === 'Discard' && !discardRef && stateByRef.get(ref)?.disabled !== true) discardRef = ref;
    if (label === 'Save' && !saveRef && stateByRef.get(ref)?.disabled !== true) saveRef = ref;
  }
  const hasPasswordOrControlStop = findAll(
    root,
    (n) =>
      (n.tag === 'input' && (n.attrs.type ?? '').toLowerCase() === 'password')
      || (n.tag === 'button' && ((n.attrs.type ?? '').toLowerCase() === 'submit' || /\b(?:submit|discard|save|apply|sign\s*in|log\s*in|verify|continue)\b/i.test(textOf(n)))),
  ).length > 0;
  const hasCalendarAttr = findAll(
    root,
    (n) => /\b(?:date-?picker|day-?picker|calendar)\b/i.test(`${n.attrs.class ?? ''} ${n.attrs.id ?? ''} ${n.attrs['data-testid'] ?? ''} ${n.attrs['aria-label'] ?? ''}`),
  ).length > 0;
  const dayButtonCount = findAll(
    root,
    (d) => (d.tag === 'button' || d.tag === 'td' || cleanText(d.attrs.role ?? '').toLowerCase() === 'gridcell') && /^(?:[1-9]|[12]\d|3[01])$/.test(textOf(d)),
  ).length;
  const hasGrid = findAll(root, (n) => cleanText(n.attrs.role ?? '').toLowerCase() === 'grid').length > 0;
  const hasCalendarTable = findAll(root, (n) => n.tag === 'table').some(
    (tbl) => findAll(tbl, (d) => (d.tag === 'button' || d.tag === 'td' || cleanText(d.attrs.role ?? '').toLowerCase() === 'gridcell') && /^(?:[1-9]|[12]\d|3[01])$/.test(textOf(d))).length >= 7,
  );
  const isCalendarPopup =
    !isDiscardPrompt
    && !isLoadingEasyApply
    && !classifyNotice(`${heading} ${fullText}`)
    && !hasPasswordOrControlStop
    && (hasGrid || hasCalendarTable || (hasCalendarAttr && dayButtonCount >= 7));
  return { heading, text, discardRef, saveRef, isDiscardPrompt, isLoadingEasyApply, isCalendarPopup };
}

export function parseLinkedInRead(raw) {
  const data = validateLinkedInRead(raw);
  const stateByRef = new Map(data.state.map((entry) => [entry.ref, entry]));
  const dialog = data.easyApply ? parseEasyApplyDialog(data.easyApply, stateByRef) : null;
  const otherDialogs = data.otherDialogs.map((html) => parseOtherDialog(html, stateByRef));
  if (dialog && (data.calendarOpen === true || otherDialogs.some((other) => other.isCalendarPopup === true))) {
    dialog.calendarOpen = true;
    if (dialog.outline?.summary) {
      dialog.outline.summary.calendarOpen = true;
    }
  }
  return {
    url: data.url,
    title: data.title,
    dialog,
    otherDialogs,
    applyButton: data.applyButton,
    topText: data.topText,
    applied: /\bApplied\b[^.]{0,40}\bago\b|\bApplication (?:submitted|sent)\b/i.test(data.topText),
    closed: /\bNo longer accepting applications\b/i.test(data.topText),
    alerts: data.alerts,
    toasts: data.toasts,
    challenge: challengeFrame(data.iframes),
    sensitiveInputs: data.sensitiveInputs,
  };
}

export function pageNotice(model, { allowDiscardPrompt = false, allowLoadingEasyApply = false } = {}) {
  if (!model) return null;
  if (model.sensitiveInputs > 0) {
    return {
      kind: 'verification',
      record: 'verification',
      reason: 'LinkedIn showed a password or verification code field; cv-apply stopped and never gets past a LinkedIn check.',
      pageText: null,
    };
  }
  if (model.challenge) {
    return {
      kind: 'captcha',
      record: 'captcha',
      reason: 'LinkedIn showed a captcha or challenge frame; cv-apply stopped and never gets past a LinkedIn check.',
      pageText: null,
    };
  }
  for (const other of model.otherDialogs ?? []) {
    if (allowDiscardPrompt && other.isDiscardPrompt) continue;
    const text = cleanText(other.text || other.heading || '').slice(0, 300);
    const kind = classifyNotice(`${other.heading ?? ''} ${other.text ?? ''}`);
    if (kind) {
      return {
        kind,
        record: kind,
        reason: `LinkedIn showed a notice cv-apply treats as ${kind}; cv-apply stopped and never gets past a LinkedIn check.`,
        pageText: text || null,
      };
    }
    if (allowLoadingEasyApply && !model.dialog && other.isLoadingEasyApply) continue;
    if (model.dialog && other.isCalendarPopup === true) continue;
    return {
      kind: 'notice',
      record: 'unusual-activity',
      reason: 'LinkedIn showed an unexpected dialog; cv-apply stopped and paused LinkedIn applying for today.',
      pageText: text || null,
    };
  }
  for (const alert of model.alerts ?? []) {
    const text = cleanText(alert).slice(0, 300);
    if (!text) continue;
    const kind = classifyNotice(text);
    if (kind) {
      return {
        kind,
        record: kind,
        reason: `LinkedIn showed a notice cv-apply treats as ${kind}; cv-apply stopped and never gets past a LinkedIn check.`,
        pageText: text,
      };
    }
    if (jobLabel(alert)) continue;
    return {
      kind: 'notice',
      record: 'unusual-activity',
      reason: 'LinkedIn showed an unexpected alert; cv-apply stopped and paused LinkedIn applying for today.',
      pageText: text,
    };
  }
  for (const toast of model.toasts ?? []) {
    const text = cleanText(toast).slice(0, 300);
    if (!text) continue;
    const kind = classifyNotice(text);
    if (kind) {
      return {
        kind,
        record: kind,
        reason: `LinkedIn showed a notice cv-apply treats as ${kind}; cv-apply stopped and never gets past a LinkedIn check.`,
        pageText: text,
      };
    }
  }
  for (const alert of model.dialog?.alertsInside ?? []) {
    const text = cleanText(alert).slice(0, 300);
    if (!text) continue;
    const kind = classifyNotice(text);
    if (kind) {
      return {
        kind,
        record: kind,
        reason: `LinkedIn showed a notice cv-apply treats as ${kind}; cv-apply stopped and never gets past a LinkedIn check.`,
        pageText: text,
      };
    }
  }
  return null;
}

export function linkedinScreenSha(url, dialog) {
  let page = '';
  try {
    const parsed = new URL(url);
    page = `${parsed.origin}${parsed.pathname}`;
  } catch {
    page = '';
  }
  const payload = {
    page,
    pageKey: dialog?.pageKey ?? '',
    text: dialog?.screenText ?? '',
    footer: (dialog?.footer ?? []).map((btn) => ({
      text: btn.text,
      visible: btn.visible !== false,
      disabled: btn.disabled === true,
    })),
    follow: dialog?.follow ? dialog.follow.checked === true : null,
    contact: {
      email: dialog?.contact?.email ? dialog.contact.email.onScreen : null,
      phoneCountry: dialog?.contact?.phoneCountry ? dialog.contact.phoneCountry.onScreen : null,
      phone: dialog?.contact?.phone ? dialog.contact.phone.onScreen : null,
    },
  };
  if (dialog?.resume) {
    payload.resume = {
      uploadSlotEmpty: dialog.resume.uploadSlotEmpty === true,
      rows: (dialog.resume.rows ?? []).map((row) => ({
        id: row.id ?? '',
        name: row.name ?? '',
        checked: row.checked === true,
        inUploadSlot: row.inUploadSlot === true,
      })),
    };
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

const TERMS_APPLY_ACTION_RE = /(?:^|[^\p{L}\p{N}])(?:apply(?:ing)?|submit(?:ting)?|submission|application|sending\s+your\s+application|clicking\s+(?:apply|submit)|ứng\s+tuyển|ung\s+tuyen|nộp\s+đơn|nop\s+don|nộp\s+hồ\s+sơ|nop\s+ho\s+so)(?=$|[^\p{L}\p{N}])/iu;
const TERMS_ACCEPT_RE = /(?:^|[^\p{L}\p{N}])(?:accept(?:s|ed|ing)?|agree(?:s|d|ing)?|consent(?:s|ed|ing)?|acknowledge(?:s|d|ing)?|confirm(?:s|ed|ing)?|deemed\s+to\s+have\s+(?:read|accepted|agreed)|constitutes\s+(?:acceptance|agreement|consent)|bound\s+by|subject\s+to|đồng\s+ý|dong\s+y|chấp\s+nhận|chap\s+nhan|chấp\s+thuận|chap\s+thuan|xác\s+nhận|xac\s+nhan)(?=$|[^\p{L}\p{N}])/iu;
const TERMS_PRIVACY_RE = /(?:^|[^\p{L}\p{N}])(?:privacy\s+(?:policy|notice|statement|terms)|terms\s+of\s+(?:use|service|application|employment)|terms\s+(?:and|&)\s+conditions|(?:our|the|company(?:'|’)?s?|employer(?:'|’)?s?|application|recruitment|candidate|legal)\s+terms|candidate\s+privacy|recruitment\s+privacy|data\s+(?:privacy|protection)|personal\s+data\s+(?:processing|protection|policy|notice)|chính\s+sách\s+bảo\s+mật|chinh\s+sach\s+bao\s+mat|điều\s+khoản|dieu\s+khoan|bảo\s+vệ\s+dữ\s+liệu|bao\s+ve\s+du\s+lieu|xử\s+lý\s+dữ\s+liệu\s+cá\s+nhân|xu\s+ly\s+du\s+lieu\s+ca\s+nhan)(?=$|[^\p{L}\p{N}])/iu;

export function extractJobApplyTermsNotices(descriptionText) {
  if (typeof descriptionText !== 'string' || !descriptionText.trim()) return [];
  const results = [];
  const seen = new Set();
  for (const line of descriptionText.split(/\r?\n+/)) {
    for (const raw of line.split(/(?<![0-9]\.)(?<=[.!?])\s+/)) {
      const sentence = cleanText(raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).slice(0, 500).trim();
      if (!sentence) continue;
      if (!TERMS_APPLY_ACTION_RE.test(sentence) || !TERMS_ACCEPT_RE.test(sentence) || !TERMS_PRIVACY_RE.test(sentence)) {
        continue;
      }
      const key = sentence.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(sentence);
      if (results.length >= 10) return results;
    }
  }
  return results;
}

export function submitEvidence(model) {
  if (!model) return '';
  const lines = [
    `url: ${model.url ?? ''}`,
    `title: ${model.title ?? ''}`,
    `top: ${model.topText ?? ''}`,
    `dialog: ${model.dialog ? `${model.dialog.heading} | ${model.dialog.text}` : ''}`,
    `errors: ${(model.dialog?.errors ?? []).join(' | ')}`,
    ...(model.otherDialogs ?? []).map((other) => `other: ${other.heading ?? ''} | ${other.text ?? ''}`),
    ...(model.alerts ?? []).map((alert) => `alert: ${alert}`),
    ...(model.toasts ?? []).map((toast) => `toast: ${toast}`),
  ];
  return lines.map((line) => cleanText(line).slice(0, 1500)).join('\n').slice(0, 4000);
}

export function linkedinSubmitOutcome(model) {
  if (!model) return { kind: 'waiting', reason: 'LinkedIn did not confirm the application in time.', text: '' };
  const evidence = submitEvidence(model);
  if (model.sensitiveInputs > 0 || model.challenge) {
    const check = pageNotice(model);
    return { kind: check.kind, record: check.record, reason: check.reason, text: evidence };
  }
  const notice = pageNotice(model, { allowDiscardPrompt: false });
  if (notice && notice.kind !== 'notice') {
    return { kind: notice.kind, record: notice.record, reason: notice.reason, text: evidence };
  }
  const dialog = model.dialog;
  const reviewOpen = Boolean(dialog && (dialog.final || dialog.review));
  const errors = dialog?.errors?.length ?? 0;
  const texts = [
    dialog ? `${dialog.heading} ${dialog.text}` : '',
    ...(model.otherDialogs ?? []).map((other) => `${other.heading ?? ''} ${other.text ?? ''}`),
    ...(model.toasts ?? []),
  ].map((item) => cleanText(item));
  const failed = [...texts, ...(model.alerts ?? [])].some((item) => NOT_SENT_TEXT.test(item));
  if (!reviewOpen && errors === 0 && !failed) {
    const hit = texts.find((item) => CONFIRM_TEXT.test(item));
    if (hit) return { kind: 'confirmed', reason: null, text: hit.slice(0, 500) };
    if (model.applied) return { kind: 'confirmed', reason: null, text: cleanText(model.topText ?? '').slice(0, 500) || 'LinkedIn shows the job as applied.' };
  }
  if (errors > 0 || notice || failed) {
    return { kind: 'unclear', reason: 'LinkedIn showed a message cv-apply does not recognise after the Submit application click.', text: evidence };
  }
  return { kind: 'waiting', reason: 'LinkedIn did not confirm the application in time.', text: evidence };
}
