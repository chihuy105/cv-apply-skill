import { createHash } from 'node:crypto';
import { cleanText } from './jobs.mjs';
import { foldForMatch } from './text-fold.mjs';
import { countryName, placeParts, sameRegion } from './countries.mjs';
import { MAX_LABEL, MAX_OPTION_LABEL, MAX_OPTIONS, ASHBY_HOSTS, LEGACY_EU_GREENHOUSE, formTarget } from './forms.mjs';
import { questionIdFor, salaryValueFitsField } from './questions.mjs';
import { BOARD_NAME, GREENHOUSE_PAGE_HOSTS, ITVIEC_JOB_SLUG, greenhouseRegionOfUrl } from './sources.mjs';
import { validateCanonicalItviecJobUrl } from './itviec-reader.mjs';
import { UserError } from './store.mjs';

export const NUMBER_FILL_REFUSAL = 'cv-apply refused to fill a non-numeric value into a number-only input.';
export const FIELD_MAXLENGTH_CHECK = 'field-maxlength-exceeded';
export const FIELD_MAXLENGTH_CHECK_REASON = 'Saved answer exceeds the form field maximum character length';
export const VALID_MAXLENGTH_MODES = new Set(['utf16', 'utf16-crlf', 'code-points', 'code-points-crlf', 'graphemes']);

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('en', { granularity: 'grapheme' })
  : null;

export function normalizeMaxLengthMode(mode) {
  return typeof mode === 'string' && VALID_MAXLENGTH_MODES.has(mode) ? mode : null;
}

export function fieldTextLength(value, mode = null) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const normalized = normalizeMaxLengthMode(mode);
  if (normalized === 'graphemes') {
    if (GRAPHEME_SEGMENTER) {
      let count = 0;
      for (const _ of GRAPHEME_SEGMENTER.segment(text)) count += 1;
      return count;
    }
    return [...text].length;
  }
  if (normalized === 'code-points') {
    return [...text].length;
  }
  if (normalized === 'code-points-crlf') {
    return [...text.replace(/\r\n|\r|\n/g, '\r\n')].length;
  }
  if (normalized === 'utf16') {
    return text.length;
  }
  return text.replace(/\r\n|\r|\n/g, '\r\n').length;
}

export function formatFieldMaxLengthMessage(label, length, maxLength) {
  const cleanLabel = cleanText(String(label ?? '')).slice(0, 200);
  return `Saved answer for "${cleanLabel}" has ${length} characters, exceeding the form maximum length of ${maxLength}.`;
}

export function findOverMaxLengthFields(fields) {
  if (!Array.isArray(fields)) return [];
  const over = [];
  for (const field of fields) {
    if (!field || typeof field.value !== 'string' || !Number.isInteger(field.maxLength) || field.maxLength <= 0) {
      continue;
    }
    const length = fieldTextLength(field.value, field.maxLengthMode);
    if (length > field.maxLength) {
      over.push({
        field,
        length,
        maxLength: field.maxLength,
        message: formatFieldMaxLengthMessage(field.label, length, field.maxLength),
      });
    }
  }
  return over;
}

export class FormStop extends UserError {
  constructor(kind, message, details = {}) {
    super(message);
    this.kind = kind;
    this.details = details;
  }
}

export const FORM_HOSTS = {
  lever: ['jobs.lever.co', 'jobs.eu.lever.co'],
  ashby: ASHBY_HOSTS,
};

export const SENSITIVE_TEXT = /\bpass(?:word|code)s?\b|\bone[\s-]?time (?:code|password|passcode|pin)\b|\botp\b|\bverification code\b|\bsecurity code\b|\bsign[\s-]?(?:in|on)\b|\blog[\s-]?(?:in|on)\b|\bcreate (?:an )?account\b/i;

export const IGNORED_KEYS = {
  greenhouse: ['country', 'resume_text', 'cover_letter', 'cover_letter_text', 'g-recaptcha-response', 'h-captcha-response', 'cf-turnstile-response'],
  lever: ['h-captcha-response', 'g-recaptcha-response', 'cf-turnstile-response'],
};

const NUMERIC_ID = /^\d{1,20}$/;
const FILL_TYPES = new Set(['', 'text', 'email', 'tel', 'url', 'number', 'search']);
const SKIP_UNPLANNED_TYPES = new Set(['hidden', 'submit', 'button', 'image', 'file', 'reset']);
export const AUTH_PATH = /\/(?:login|signin|sign_in|sign-in|auth|sso|dang-nhap)(?:\/|$)/i;
const ITVIEC_FORBIDDEN_PATH = /\/(?:users|customer|account|profile|settings|admin|billing|payment|checkout|logout|sign_out|sign-out|dang-xuat|auth|oauth|password|login|signin|sign_in|sign-in|dang-nhap)(?:\/|$)/i;
const ITVIEC_DISALLOWED_QUERY = /^(?:redirect|return|return_to|next|url|goto|callback|token|code|auth)$/i;
const ITVIEC_ENCODED_ESCAPE = /%(?:2f|5c|2e|0[0-9a-f]|7f)/i;
const ITVIEC_WHITESPACE_CTRL = /[\s\u0000-\u001f\u007f-\u009f]/;
const ITVIEC_ORIGIN = 'https://itviec.com';
const APPLIED_TEXT = /you(?:'|’)?ve already applied|you have already applied|already submitted an application|bạn đã ứng tuyển/i;
const CLOSED_TEXT = /no longer accepting applications|job (?:posting )?(?:is )?(?:no longer available|closed)|position has been filled|this job is closed|hết hạn nộp|ngừng nhận hồ sơ/i;

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function hostLabel(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return 'an unknown address';
  }
}

export function urlVerdict(rawUrl, hosts, allowedPaths, leftText) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `${leftText} (now on an unknown address).`;
  }
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '' || !hosts.includes(parsed.hostname) || !allowedPaths.includes(pathname)) {
    return `${leftText} (now on ${hostLabel(rawUrl)}).`;
  }
  return null;
}

export function parseItviecCanonicalJobUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const text = rawUrl.trim();
  if (!text || ITVIEC_ENCODED_ESCAPE.test(text)) {
    return null;
  }
  let parsedCanonical;
  try {
    parsedCanonical = validateCanonicalItviecJobUrl(text, 'ITviec job url');
  } catch {
    return null;
  }
  const numericMatch = /-(\d{1,10})$/.exec(parsedCanonical.slug);
  if (!numericMatch) return null;
  return {
    url: parsedCanonical.url,
    slug: parsedCanonical.slug,
    numericId: numericMatch[1],
    sourceId: parsedCanonical.sourceId,
  };
}

export function itviecSameJobUrlCheck(rawUrl, canonicalSlug, canonicalNumericId, allowConfirmation = false) {
  if (typeof rawUrl !== 'string' || typeof canonicalSlug !== 'string' || typeof canonicalNumericId !== 'string') {
    return null;
  }
  const slug = canonicalSlug.trim().toLowerCase();
  const numericId = canonicalNumericId.trim();
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*-\d{1,10}$/.test(slug)
    || !/^\d{1,10}$/.test(numericId)
    || !slug.endsWith(`-${numericId}`)
  ) {
    return null;
  }
  const text = rawUrl.trim();
  if (
    !text
    || text.length > 2000
    || /[\s\u0000-\u001f\u007f-\u009f]/.test(text)
    || /%(?:2f|5c|2e|0[0-9a-f]|7f)/i.test(text)
    || text.includes('\\')
  ) {
    return null;
  }
  const origin = 'https://itviec.com';
  if (!text.startsWith(`${origin}/`) && text !== origin) {
    return null;
  }
  const rawAfterOrigin = text.slice(origin.length);
  const rawPathSegment = rawAfterOrigin.split(/[?#]/)[0];
  if (!rawPathSegment || rawAfterOrigin.includes('@') || /(?:^|\/)\.\.?(?:\/|$)|\/\//.test(rawPathSegment)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.origin !== origin
    || parsed.hash !== ''
  ) {
    return null;
  }
  const rawPathname = parsed.pathname.toLowerCase();
  const pathname = rawPathname.replace(/\/+$/, '') || '/';
  if (/\/(?:users|customer|account|profile|settings|admin|billing|payment|checkout|logout|sign_out|sign-out|dang-xuat|auth|sso|oauth|password|login|signin|sign_in|sign-in|dang-nhap)(?:\/|$)/i.test(pathname)) {
    return null;
  }
  const seenParams = new Set();
  for (const [key, val] of parsed.searchParams.entries()) {
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey || seenParams.has(cleanKey)) {
      return null;
    }
    seenParams.add(cleanKey);
    if (
      /^(?:redirect|return|return_to|next|url|goto|callback|token|code|auth)$/i.test(cleanKey)
      || /(?:https?:|\/\/)/i.test(val)
      || val.length > 200
    ) {
      return null;
    }
  }
  const jobBases = [`/it-jobs/${slug}`, `/job/${slug}`];
  const applyAllowed = new Set([
    ...jobBases.flatMap((base) => [
      base,
      `${base}/apply`,
      `${base}/job_applications`,
      `${base}/job_applications/new`,
      `${base}/job-applications`,
      `${base}/job-applications/new`,
    ]),
    `/apply/${slug}`,
    `/apply/${numericId}`,
    `/job_applications/${slug}`,
    `/job_applications/${numericId}`,
  ]);
  const confirmAllowed = new Set([
    ...applyAllowed,
    ...jobBases.flatMap((base) => [
      `${base}/applied`,
      `${base}/confirmation`,
      `${base}/success`,
      `${base}/apply/confirmation`,
      `${base}/apply/success`,
      `${base}/job_applications/confirmation`,
      `${base}/job_applications/success`,
      `${base}/job-applications/confirmation`,
      `${base}/job-applications/success`,
    ]),
    `/thankyou/${slug}`,
    `/job_applications/${slug}/confirmation`,
    `/job_applications/${slug}/success`,
    `/job_applications/${numericId}/confirmation`,
    `/job_applications/${numericId}/success`,
  ]);
  const paramKeys = [...parsed.searchParams.keys()].map((k) => k.trim().toLowerCase());
  const activeAllowed = allowConfirmation ? confirmAllowed : applyAllowed;
  let queryOk = false;
  if (activeAllowed.has(pathname)) {
    if (paramKeys.length === 0) {
      queryOk = true;
    } else if (allowConfirmation) {
      queryOk = paramKeys.every((k) => (k === 'applied' || k === 'submitted' || k === 'status'));
    }
  } else if (pathname === '/job_applications/new' || pathname === '/job-applications/new' || (allowConfirmation && (pathname === '/job_applications' || pathname === '/job-applications'))) {
    const jobIdParam = parsed.searchParams.get('job_id');
    const jobSlugParam = parsed.searchParams.get('job_slug');
    const slugParam = parsed.searchParams.get('slug');
    const mismatchSlug = jobSlugParam !== null && slugParam !== null && jobSlugParam !== slugParam;
    const effectiveSlug = jobSlugParam ?? slugParam;
    if (
      !mismatchSlug
      && (jobIdParam !== null || effectiveSlug !== null)
      && (jobIdParam === null || jobIdParam === numericId)
      && (effectiveSlug === null || effectiveSlug === slug)
      && paramKeys.every((k) => k === 'job_id' || k === 'job_slug' || k === 'slug' || (allowConfirmation && (k === 'applied' || k === 'submitted' || k === 'status')))
    ) {
      queryOk = true;
    }
  }
  if (!queryOk) {
    return null;
  }
  return `${parsed.origin}${pathname}${parsed.search}`;
}

export function validateItviecSameJobUrl(rawUrl, canonicalUrl, { allowConfirmation = false } = {}) {
  const canonical = parseItviecCanonicalJobUrl(canonicalUrl);
  if (!canonical) return null;
  return itviecSameJobUrlCheck(rawUrl, canonical.slug, canonical.numericId, Boolean(allowConfirmation));
}

export function itviecFormPage({ canonicalUrl, applyUrl = null } = {}) {
  const canonical = parseItviecCanonicalJobUrl(canonicalUrl);
  if (!canonical) {
    throw new UserError('ITviec form page requires a canonical https://itviec.com/it-jobs/<slug>-<number> URL.');
  }
  let normalizedApplyUrl = null;
  if (applyUrl !== null && applyUrl !== undefined) {
    normalizedApplyUrl = validateItviecSameJobUrl(applyUrl, canonical.url, { allowConfirmation: false });
    if (!normalizedApplyUrl) {
      throw new UserError('ITviec apply link did not match a safe same-job ITviec application URL.');
    }
  }
  const allowedFormUrls = new Set([canonical.url, ...(normalizedApplyUrl ? [normalizedApplyUrl] : [])]);
  return {
    source: 'itviec',
    url: canonical.url,
    applyUrl: normalizedApplyUrl,
    slug: canonical.slug,
    numericId: canonical.numericId,
    formPath: `/it-jobs/${canonical.slug}`,
    confirmationPath: `/it-jobs/${canonical.slug}`,
    check(rawUrl) {
      const checked = validateItviecSameJobUrl(rawUrl, canonical.url, { allowConfirmation: false });
      if (!checked || !allowedFormUrls.has(checked)) {
        return `The tab left the selected ITviec job page (${hostLabel(rawUrl)}).`;
      }
      return null;
    },
    checkSubmitted(rawUrl) {
      const checked = validateItviecSameJobUrl(rawUrl, canonical.url, { allowConfirmation: true });
      if (!checked) {
        return `After the submit the tab left the selected ITviec job's pages (${hostLabel(rawUrl)}).`;
      }
      return null;
    },
  };
}

export function formPage(job) {
  if (!job || typeof job !== 'object') {
    throw new UserError('cv-apply fills only Greenhouse, Lever and Ashby forms.');
  }
  let url;
  let resumeSelector;
  let expectedPath;
  let submitSelector;
  let confirmationPath;
  let hosts;
  const source = job.source;
  if (source === 'greenhouse') {
    if (typeof job.sourceId === 'string' && job.sourceId.startsWith('eu-')) {
      throw new UserError(LEGACY_EU_GREENHOUSE);
    }
    if (typeof job.sourceId !== 'string' || !NUMERIC_ID.test(job.sourceId)) {
      throw new UserError('This Greenhouse job has no valid job number in jobs.json.');
    }
    if (typeof job.board !== 'string' || !BOARD_NAME.test(job.board)) {
      throw new UserError("cv-apply does not know this job's Greenhouse board name, so it cannot read its questions; add the job again with its job-boards.greenhouse.io link.");
    }
    const board = job.board.toLowerCase();
    hosts = GREENHOUSE_PAGE_HOSTS[greenhouseRegionOfUrl(job.url) ?? 'us'];
    expectedPath = `/${board}/jobs/${job.sourceId}`;
    url = `https://${hosts[0]}${expectedPath}`;
    resumeSelector = '[id="resume"]';
    submitSelector = 'form#application-form button[type="submit"]';
    confirmationPath = `${expectedPath}/confirmation`;
  } else if (source === 'lever') {
    hosts = FORM_HOSTS.lever;
    const target = formTarget(job);
    url = target.url;
    resumeSelector = '[name="resume"]';
    expectedPath = new URL(url).pathname.toLowerCase().replace(/\/+$/, '');
    submitSelector = 'form#application-form #btn-submit, form#application-form .template-btn-submit';
    confirmationPath = expectedPath.replace(/\/apply$/, '/thanks');
  } else if (source === 'ashby') {
    hosts = FORM_HOSTS.ashby;
    const target = formTarget(job);
    url = target.url;
    resumeSelector = '[id="_systemfield_resume"]';
    expectedPath = new URL(url).pathname.toLowerCase().replace(/\/+$/, '');
    submitSelector = 'button.ashby-application-form-submit-button';
    confirmationPath = expectedPath;
  } else {
    throw new UserError('cv-apply fills only Greenhouse, Lever and Ashby forms.');
  }

  const verdict = (rawUrl, allowedPaths, leftText) => urlVerdict(rawUrl, hosts, allowedPaths, leftText);

  return {
    source,
    url,
    resumeSelector,
    submitSelector,
    formPath: expectedPath,
    confirmationPath,
    check(rawUrl) {
      return verdict(rawUrl, [expectedPath], "The window left the job's form page");
    },
    checkSubmitted(rawUrl) {
      return verdict(rawUrl, [expectedPath, confirmationPath], "After the submit the window left the job's own pages");
    },
  };
}

const SUBMIT_TEXT = /\b(?:submit|apply|send)\b/i;

export function guardVerdict(info, action, { text = '' } = {}) {
  if (!info || info.count !== 1) {
    return `cv-apply refused to ${action}: the target matches ${info?.count ?? 0} elements, not exactly one.`;
  }
  const autocomplete = typeof info.autocomplete === 'string' ? info.autocomplete : '';
  const textFields = [info.id, info.name, info.ariaLabel, info.label, info.text].join(' ');
  if (info.type === 'password' || /one-time-code|current-password|new-password/.test(autocomplete) || SENSITIVE_TEXT.test(textFields)) {
    return 'cv-apply never types into or clicks a sign-in, password or verification field.';
  }
  if (action === 'submit') {
    const isButton = info.tag === 'button' || (info.tag === 'input' && (info.type === 'submit' || info.type === 'button'));
    if (!isButton || info.submitLike !== true) return "cv-apply refused to submit: the target is not the form's submit button.";
    if (info.visible !== true || info.disabled === true) return 'cv-apply refused to submit: the submit button is hidden or disabled.';
    if (!SUBMIT_TEXT.test(String(info.text ?? ''))) return 'cv-apply refused to submit: the button does not say submit, apply or send.';
    return null;
  }
  if (action === 'press') {
    const expected = cleanText(String(text ?? ''));
    const allowed = expected !== '' && !SUBMIT_TEXT.test(expected) && info.tag === 'button' && info.yesnoOption === true && info.inYesno === true && (info.dataOption === 'yes' || info.dataOption === 'no') && (info.typeAttr === null || info.typeAttr === 'button') && info.formOwner !== true && info.formAttr !== true && info.inSubmitArea !== true && typeof info.fieldPath === 'string' && info.fieldPath !== '' && cleanText(String(info.text ?? '')) === expected;
    if (!allowed) return 'cv-apply presses only a Yes or No answer button of a form question, never a submit button or link.';
    if (info.visible !== true || info.disabled === true) return 'cv-apply refused to press: the answer button is hidden or disabled.';
    return null;
  }
  if (action === 'pick') {
    const expected = cleanText(String(text ?? ''));
    const allowed = expected !== '' && info.tag === 'label' && info.optionLabel === true && (info.controlType === 'radio' || info.controlType === 'checkbox') && typeof info.fieldPath === 'string' && info.fieldPath !== '' && info.controlFieldPath === info.fieldPath && info.submitLike !== true && info.interactiveChild !== true && cleanText(String(info.text ?? '')) === expected;
    if (!allowed) return "cv-apply clicks only an answer option's own label in a form question.";
    if (info.visible !== true || info.controlDisabled === true) return 'cv-apply refused to pick: the answer option is hidden or disabled.';
    return null;
  }
  if (action === 'click') {
    if ((info.reactSelectPart === true || info.locationOption === true) && info.submitLike !== true) return null;
    return 'cv-apply clicks only parts of a dropdown, never a button or link.';
  }
  if (action === 'fill') {
    const type = typeof info.type === 'string' ? info.type.toLowerCase() : '';
    const allowedTarget = info.tag === 'textarea' || (info.tag === 'input' && FILL_TYPES.has(type));
    if (!allowedTarget) return 'cv-apply refused to fill: the target is not a text input or textarea.';
    if (/[\r\n]/.test(String(text)) && info.multiline !== true) {
      return 'cv-apply refused to fill a multi-line value into a single-line input.';
    }
    const rawText = String(text ?? '');
    if (info.tag === 'input' && type === 'number' && rawText !== '' && (!/^\d+(?:\.\d+)?$/.test(rawText) || !salaryValueFitsField(rawText, { label: '' }, { kind: 'number' }))) {
      return NUMBER_FILL_REFUSAL;
    }
    return null;
  }
  if (action === 'check' || action === 'uncheck') {
    if (info.tag === 'input' && (info.type === 'checkbox' || info.type === 'radio') && info.submitLike !== true) {
      return info.disabled === true ? `cv-apply refused to ${action}: the checkbox or radio button is disabled.` : null;
    }
    return `cv-apply refused to ${action}: the target is not a checkbox or radio button.`;
  }
  if (action === 'select') {
    if (info.tag === 'select') return null;
    return 'cv-apply refused to select: the target is not a select element.';
  }
  if (action === 'upload') {
    if (info.tag === 'input' && info.type === 'file') return null;
    return 'cv-apply refused to upload: the target is not a file input.';
  }
  return `cv-apply refused to ${action}: unsupported action.`;
}

function clip(value, max) {
  if (typeof value === 'string') return cleanText(value).slice(0, max);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, max);
  return '';
}

function objOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function stringList(value, maxItems, maxChars) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).map((item) => clip(item, maxChars)).filter(Boolean);
}

function optionPairs(item) {
  const rawOptions = Array.isArray(item.options) ? item.options.slice(0, MAX_OPTIONS + 1) : [];
  const rawFor = Array.isArray(item.optionFor) ? item.optionFor : [];
  const pairs = rawOptions.map((option, index) => [clip(option, MAX_OPTION_LABEL + 1), clip(rawFor[index], 300)]).filter(([option]) => option);
  return { options: pairs.map(([option]) => option), optionFor: rawFor.length > 0 ? pairs.map(([, target]) => target) : [] };
}

export function validateSnapshot(raw) {
  const doc = objOf(raw);
  const form = objOf(doc.form);
  const submit = objOf(doc.submit);
  const resume = objOf(doc.resume);
  const confirmation = objOf(doc.confirmation);
  const rawControls = Array.isArray(doc.controls) ? doc.controls.slice(0, 400) : [];
  const rawMenu = Array.isArray(doc.menuOptions) ? doc.menuOptions.slice(0, 500) : [];
  const rawIframes = Array.isArray(doc.iframes) ? doc.iframes.slice(0, 50) : [];
  const rawEntries = Array.isArray(doc.fieldEntries) ? doc.fieldEntries.slice(0, 200) : [];

  return {
    url: clip(doc.url, 2000),
    title: clip(doc.title, 300),
    text: clip(doc.text, 20000),
    form: {
      found: form.found === true,
      id: clip(form.id, 300),
    },
    controls: rawControls.map((rawControl) => {
      const item = objOf(rawControl);
      return {
        tag: clip(item.tag, 300),
        type: clip(item.type, 300),
        id: clip(item.id, 300),
        name: clip(item.name, 300),
        label: clip(item.label, 2000),
        groupLabel: clip(item.groupLabel, 2000),
        autocomplete: clip(item.autocomplete, 300),
        required: item.required === true,
        visible: item.visible === true,
        disabled: item.disabled === true,
        ariaHidden: item.ariaHidden === true,
        combobox: item.combobox === true,
        hasCombobox: item.hasCombobox === true,
        comboboxSynced: typeof item.comboboxSynced === 'boolean' ? item.comboboxSynced : null,
        uiSelected: stringList(item.uiSelected, 50, 300),
        cvChoiceRole: clip(item.cvChoiceRole, 40),
        maxLength: Number.isInteger(item.maxLength) && item.maxLength > 0 ? item.maxLength : null,
        value: clip(item.value, 4000),
        checked: item.checked === true,
        files: stringList(item.files, 10, 300),
        options: stringList(item.options, 500, 300),
        selected: stringList(item.selected, 50, 300),
      };
    }),
    menuOptions: rawMenu.map((rawOption) => {
      const item = objOf(rawOption);
      return {
        id: clip(item.id, 300),
        text: clip(item.text, 300),
        selected: item.selected === true,
      };
    }),
    iframes: rawIframes.map((rawFrame) => {
      const item = objOf(rawFrame);
      return {
        host: clip(item.host, 300),
        path: clip(item.path, 300),
        width: Number.isFinite(item.width) ? item.width : 0,
        height: Number.isFinite(item.height) ? item.height : 0,
        visible: item.visible === true,
        badge: item.badge === true,
      };
    }),
    alerts: stringList(doc.alerts, 20, 300),
    sensitiveInputs: Number.isFinite(doc.sensitiveInputs) ? doc.sensitiveInputs : 0,
    submit: {
      present: submit.present === true,
      visible: submit.visible === true,
      disabled: submit.disabled === true,
      text: clip(submit.text, 300),
    },
    resume: {
      working: resume.working === true,
      success: resume.success === true,
      failure: resume.failure === true,
      group: resume.group === true,
      fieldText: clip(resume.fieldText, 1000),
      uploaderReady: resume.uploaderReady === true,
    },
    headings: stringList(doc.headings, 10, 300),
    dialogs: stringList(doc.dialogs, 5, 1000),
    policyNotices: stringList(doc.policyNotices, 10, 1000),
    codeInputs: Number.isSafeInteger(doc.codeInputs) && doc.codeInputs > 0 ? doc.codeInputs : 0,
    confirmation: {
      success: confirmation.success === true,
      text: clip(confirmation.text, 300),
      failure: confirmation.failure === true,
      failureText: clip(confirmation.failureText, 300),
      formShown: confirmation.formShown === true,
    },
    fieldEntries: rawEntries.map((rawEntry) => {
      const item = objOf(rawEntry);
      const pairs = optionPairs(item);
      return {
        path: clip(item.path, 301),
        title: clip(item.title, MAX_LABEL + 1),
        hasTitle: item.hasTitle === true,
        titleRequired: item.titleRequired === true,
        controlRequired: item.controlRequired === true,
        description: clip(item.description, 1000),
        widget: clip(item.widget, 40),
        inputType: clip(item.inputType, 40),
        options: pairs.options,
        optionFor: pairs.optionFor,
        selected: stringList(item.selected, MAX_OPTIONS + 1, MAX_OPTION_LABEL + 1),
        value: clip(item.value, 4000),
        inputId: clip(item.inputId, 300),
        files: stringList(item.files, 10, 300),
        text: clip(item.text, 1000),
        busy: item.busy === true,
        visible: item.visible === true,
        survey: item.survey === true,
        section: clip(item.section, 300),
      };
    }),
    fieldEntriesTruncated: doc.fieldEntriesTruncated === true || (Array.isArray(doc.fieldEntries) && doc.fieldEntries.length > 200),
  };
}

function matchRegion(text, match) {
  if (!match) return '';
  const start = Math.max(0, match.index - 60);
  const end = Math.min(text.length, match.index + match[0].length + 140);
  return cleanText(text.slice(start, end)).slice(0, 300);
}

function visibleChallenge(snapshot, { anchor = false } = {}) {
  return snapshot.iframes.some((frame) => {
    if (!frame.visible || frame.width * frame.height < 10000) return false;
    if (hostMatches(frame.host, 'hcaptcha.com') || frame.host === 'challenges.cloudflare.com') return true;
    const isGoogleRecaptchaHost = hostMatches(frame.host, 'google.com') || hostMatches(frame.host, 'recaptcha.net') || hostMatches(frame.host, 'gstatic.com');
    if (!isGoogleRecaptchaHost || !frame.path.includes('/recaptcha/')) return false;
    return frame.path.includes('bframe') || (anchor && !frame.badge && frame.path.includes('anchor'));
  });
}

export const SITE_BLOCK_RULES = Object.freeze([
  {
    kind: 'restriction',
    re: /\bsorry,\s*you have been blocked\b|\byou have been blocked\b|\baccess denied\b|\b403\s+forbidden\b|\b(?:account|ip)\b[^.]{0,40}\b(?:restricted|blocked|suspended)\b|\btemporarily (?:restricted|blocked|suspended)\b/i,
  },
  {
    kind: 'automation-warning',
    re: /\bautomat(?:ed|ion)\s+(?:tools?|software|activity|behaviou?r|scripts?|traffic|requests?)\b|\bbot\s+detected\b|\bsuspicious\s+bot\b|\bdetected\s+automated\b/i,
  },
  {
    kind: 'limit',
    re: /\b429\b[^.]{0,30}\btoo many\b|\btoo many requests\b|\brate[\s-]?limit(?:ed|s)?\b|\b(?:reached|hit|exceeded)\b[^.]{0,50}\b(?:daily |application )?limit\b|\bapplication limit\b/i,
  },
  {
    kind: 'speed',
    re: /\btoo (?:fast|quickly)\b|\bslow down\b|\bplease wait before (?:trying|applying|submitting) again\b/i,
  },
  {
    kind: 'unusual-activity',
    re: /\b(?:unusual|suspicious)\b[^.]{0,40}\bactivity\b/i,
  },
  {
    kind: 'verification',
    re: /\bsecurity (?:check|verification)\b|\bverify your identity\b|\bidentity verification\b/i,
  },
  {
    kind: 'captcha',
    re: /\bverify (?:that )?you(?:'|’)?(?:re| are) (?:a )?human\b|\bare you a robot\b|\bcomplete (?:the )?captcha\b|\bhuman verification\b|\bjust a moment\b|\bchecking (?:if the site connection is secure|your browser)\b|\battention required\b/i,
  },
]);

export function classifySiteBlock(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const rule of SITE_BLOCK_RULES) {
    if (rule.re.test(text)) return rule.kind;
  }
  return null;
}

function siteBlockReason(kind, { afterSubmit = false } = {}) {
  let msg;
  switch (kind) {
    case 'limit':
      msg = 'The site says too many requests or applications were made.';
      break;
    case 'speed':
      msg = 'The site asked to slow down before applying again.';
      break;
    case 'restriction':
      msg = 'The site blocked or restricted access.';
      break;
    case 'automation-warning':
      msg = 'The site warned about automated activity.';
      break;
    case 'unusual-activity':
      msg = 'The site reported unusual activity.';
      break;
    case 'verification':
      msg = 'The site asked for a security verification check.';
      break;
    case 'captcha':
      msg = 'The site shows a human check or captcha.';
      break;
    default:
      msg = 'The site blocked the application.';
      break;
  }
  return afterSubmit ? `After the submit, ${msg.charAt(0).toLowerCase()}${msg.slice(1)}` : msg;
}

function findSiteBlock(texts, options = {}) {
  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const kind = classifySiteBlock(raw);
    if (kind) {
      return { kind, record: kind, reason: siteBlockReason(kind, options), text: cleanText(raw).slice(0, 300) };
    }
  }
  return null;
}

export function pageStop(snapshot, page) {
  const hostReason = page.check(snapshot.url);
  if (hostReason !== null) {
    return { kind: 'host', reason: hostReason, pageText: '' };
  }
  let pathname = '';
  try {
    pathname = new URL(snapshot.url).pathname;
  } catch {
    pathname = '';
  }
  if (snapshot.sensitiveInputs > 0 || AUTH_PATH.test(pathname)) {
    return {
      kind: 'sign-in',
      reason: 'The page asks for a sign-in, password or verification code; cv-apply never types into those.',
      pageText: '',
    };
  }
  const challenge = visibleChallenge(snapshot);
  if (challenge) {
    return {
      kind: 'check',
      reason: 'The page shows a human check; the user must clear it in the open window. cv-apply never tries to get past it.',
      pageText: '',
    };
  }
  const appliedMatch = APPLIED_TEXT.exec(snapshot.text);
  if (appliedMatch) {
    return {
      kind: 'applied',
      reason: 'The page says you have already applied for this job.',
      pageText: matchRegion(snapshot.text, appliedMatch),
    };
  }
  const closedMatch = CLOSED_TEXT.exec(snapshot.text);
  if (closedMatch) {
    return {
      kind: 'closed',
      reason: 'The page says this job is closed or no longer accepting applications.',
      pageText: matchRegion(snapshot.text, closedMatch),
    };
  }
  const blockCandidates = [
    ...(Array.isArray(snapshot.alerts) ? snapshot.alerts : []),
    ...(Array.isArray(snapshot.dialogs) ? snapshot.dialogs : []),
    ...(Array.isArray(snapshot.headings) ? snapshot.headings : []),
    ...(snapshot.form?.found !== true ? [snapshot.text ?? ''] : []),
  ];
  const block = findSiteBlock(blockCandidates);
  if (block) {
    return {
      kind: block.kind,
      record: block.record,
      reason: block.reason,
      pageText: block.text,
    };
  }
  if (snapshot.form.found !== true) {
    return {
      kind: 'no-form',
      reason: 'cv-apply found no application form on the page.',
      pageText: '',
    };
  }
  return null;
}

export const CODE_TEXT = /\bsecurity code\b|\bverification code\b|\bone[\s-]?time (?:code|password|passcode)\b|\bcode (?:has been |was )?sent to\b|\benter the (?:\d+[\s-]character )?code\b|mã xác (?:minh|thực)|mã otp/i;
export const CONFIRMED_TEXT = {
  greenhouse: /\bthank you for applying\b|\bapplication (?:has been |was )?(?:received|submitted)\b/i,
  lever: /\bapplication submitted\b/i,
};
export const ITVIEC_CONFIRMED_TEXT = /(?<![\p{L}\p{N}])(?:thank you for applying|thanks for applying|your application (?:has been |was )?(?:submitted|sent|received)|application (?:has been |was )?(?:submitted|sent|received)(?: successfully)?|successfully applied|we(?:'ve| have) received your (?:cv|application)|(?:your )?cv (?:has been |was )?sent(?: successfully)?|cảm ơn bạn đã ứng tuyển|ứng tuyển thành công|đã gửi (?:hồ sơ|cv|đơn ứng tuyển)(?: của bạn)? thành công|gửi (?:cv|hồ sơ)(?: của bạn)? thành công|hồ sơ(?: ứng tuyển)?(?: của bạn)? đã được gửi|chúng tôi đã nhận được (?:hồ sơ|cv|đơn ứng tuyển)(?: của bạn)?)(?![\p{L}\p{N}])/iu;
export const ITVIEC_DISALLOWED_CONFIRM_TEXT = /(?<![\p{L}\p{N}])(?:already applied|you(?:'ve| have) already applied|already submitted|uploaded successfully|file uploaded|cv uploaded|saved successfully|profile updated|not (?:yet )?(?:submitted|sent|applied|received)|not successfully applied|unsuccessful|could not (?:submit|send)|failed to (?:submit|send)|unable to (?:submit|send)|submission failed|application failed|error submitting|đã ứng tuyển trước đó|(?<!cảm ơn\s)bạn đã ứng tuyển|tải (?:lên|cv) thành công|lưu thành công|chưa (?:được )?(?:gửi|nộp|ứng tuyển)|không thành công|không thể (?:gửi|nộp)|thất bại)(?![\p{L}\p{N}])/iu;

export function submitOutcome(snapshot, page) {
  const left = page.checkSubmitted(snapshot.url);
  if (left !== null) {
    return { kind: 'left', reason: left, text: '' };
  }
  let pathname = '';
  try {
    pathname = new URL(snapshot.url).pathname.toLowerCase().replace(/\/+$/, '');
  } catch {
    pathname = '';
  }
  if (page.source === 'itviec') {
    if (visibleChallenge(snapshot, { anchor: true }) || snapshot.challenge === true) {
      return {
        kind: 'check',
        reason: 'After the submit ITviec shows a human check; the user must handle it in Chrome. cv-apply never tries to get past it.',
        text: '',
      };
    }
    if (snapshot.signIn === true || AUTH_PATH.test(pathname)) {
      return {
        kind: 'sign-in',
        reason: 'ITviec showed a sign-in page; cv-apply never signs in.',
        text: '',
      };
    }
    const codeField = snapshot.codeInputs > 0 || snapshot.sensitiveInputs > 0;
    const codeText = [...snapshot.headings, ...snapshot.alerts, ...snapshot.dialogs].some((text) => CODE_TEXT.test(text));
    if (codeField || codeText) {
      return {
        kind: 'code',
        reason: 'After the submit ITviec asks for a verification code; the user must enter it themselves. cv-apply never types it.',
        text: '',
      };
    }
    const itviecBlock = findSiteBlock([
      snapshot.confirmation?.failureText ?? '',
      ...(Array.isArray(snapshot.alerts) ? snapshot.alerts : []),
      ...(Array.isArray(snapshot.dialogs) ? snapshot.dialogs : []),
      ...(Array.isArray(snapshot.headings) ? snapshot.headings : []),
    ], { afterSubmit: true });
    if (itviecBlock) {
      return itviecBlock;
    }
    if (snapshot.confirmation?.failure === true || snapshot.alerts.length > 0) {
      const errText = snapshot.confirmation?.failureText || snapshot.alerts.join(' | ');
      return { kind: 'error', reason: 'ITviec shows an error message after the submit.', text: cleanText(errText).slice(0, 300) };
    }
    if (snapshot.confirmation?.formShown === true || snapshot.form?.found === true || snapshot.submit?.visible === true) {
      return { kind: 'waiting', reason: 'The application form is still visible; ITviec has not confirmed submission yet.', text: '' };
    }
    const marker = cleanText(snapshot.confirmation?.text ?? '');
    if (
      snapshot.confirmation?.success === true
      && snapshot.confirmation?.inDescription !== true
      && snapshot.confirmation?.preExisting !== true
      && marker !== ''
      && !ITVIEC_DISALLOWED_CONFIRM_TEXT.test(marker)
      && ITVIEC_CONFIRMED_TEXT.test(marker)
    ) {
      return { kind: 'confirmed', reason: 'ITviec shows its application confirmation.', text: marker.slice(0, 300) };
    }
    return { kind: 'waiting', reason: 'ITviec has not confirmed the application yet.', text: '' };
  }
  if (pathname === page.confirmationPath) {
    const { confirmation } = snapshot;
    let marker = '';
    if (page.source === 'greenhouse') {
      marker = snapshot.headings.find((heading) => CONFIRMED_TEXT.greenhouse.test(heading)) ?? '';
    } else if (page.source === 'lever') {
      marker = confirmation.success && CONFIRMED_TEXT.lever.test(confirmation.text) ? confirmation.text : '';
    } else if (page.source === 'ashby') {
      marker = confirmation.success && !confirmation.failure && !confirmation.formShown ? confirmation.text : '';
    }
    if (marker) {
      return { kind: 'confirmed', reason: 'The site shows its application confirmation.', text: marker };
    }
  }
  if (visibleChallenge(snapshot, { anchor: true })) {
    return {
      kind: 'check',
      reason: 'After the submit the site shows a human check; the user must clear it in the open window. cv-apply never tries to get past it.',
      text: '',
    };
  }
  const codeField = snapshot.codeInputs > 0 || snapshot.sensitiveInputs > 0;
  const codeText = [...snapshot.headings, ...snapshot.alerts, ...snapshot.dialogs].some((text) => CODE_TEXT.test(text));
  if (codeField || codeText) {
    return {
      kind: 'code',
      reason: 'After the submit the site asks for a code, for example one sent by email; the user must enter it in the open window. cv-apply never types it.',
      text: '',
    };
  }
  const siteBlock = findSiteBlock([
    ...(Array.isArray(snapshot.alerts) ? snapshot.alerts : []),
    ...(Array.isArray(snapshot.dialogs) ? snapshot.dialogs : []),
    ...(Array.isArray(snapshot.headings) ? snapshot.headings : []),
    snapshot.confirmation?.failureText ?? '',
  ], { afterSubmit: true });
  if (siteBlock) {
    return siteBlock;
  }
  if (page.source === 'ashby' && snapshot.confirmation.failure) {
    return { kind: 'error', reason: 'Ashby says it could not submit the application.', text: snapshot.confirmation.failureText };
  }
  if (pathname === page.formPath && snapshot.alerts.length > 0) {
    return { kind: 'error', reason: 'The form shows an error message after the submit.', text: snapshot.alerts.join(' | ').slice(0, 300) };
  }
  return { kind: 'waiting', reason: 'The site has not confirmed the application yet.', text: '' };
}

export function cssAttr(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

export function fieldSelector(source, fieldKey, optionValue = null) {
  const key = String(fieldKey ?? '').split(',')[0].trim();
  const base = source === 'greenhouse' ? `[id="${cssAttr(key)}"]` : `[name="${cssAttr(key)}"]`;
  if (optionValue !== null && optionValue !== undefined) {
    return `${base}[value="${cssAttr(optionValue)}"]`;
  }
  return base;
}

export function optionText(source, control) {
  return source === 'greenhouse' ? cleanText(control.label) : control.value;
}

export function optionSelector(source, fieldKey, control) {
  return source === 'greenhouse' ? `[id="${cssAttr(control.id)}"]` : fieldSelector(source, fieldKey, control.value);
}

const GREENHOUSE_SCREEN_IDS = new Map([['location', ['location', 'candidate-location']]]);

function screenKeys(source, key) {
  return source === 'greenhouse' ? GREENHOUSE_SCREEN_IDS.get(key) ?? [key] : [key];
}

export function controlsFor(snapshot, source, fieldKey) {
  const key = String(fieldKey ?? '').split(',')[0].trim();
  if (!key || !snapshot || !Array.isArray(snapshot.controls)) return [];
  if (source !== 'greenhouse') return snapshot.controls.filter((control) => control.name === key);
  const ids = screenKeys(source, key);
  return snapshot.controls.filter((control) => ids.includes(control.id) || (control.type === 'checkbox' && control.name === key));
}

function regionsWithin(country, inner, outer) {
  return inner.every((region) => outer.some((other) => sameRegion(country, region, other)));
}

export function choosePlace(options, wanted) {
  const target = cleanText(String(wanted ?? ''));
  const list = Array.isArray(options) ? options : [];
  const exact = list.filter((option) => cleanText(String(option?.text ?? '')) === target);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : null;
  const place = placeParts(target);
  if (!place.country) return null;
  const rows = list
    .map((option) => ({ option, parts: placeParts(option?.text) }))
    .filter((row) => row.parts.country === place.country);
  if (!place.city) return rows.find((row) => !row.parts.city)?.option ?? null;
  const city = foldForMatch(place.city);
  const same = rows.filter((row) => row.parts.city && foldForMatch(row.parts.city) === city);
  const fitting = place.regions.length === 0
    ? same
    : same.filter((row) => row.parts.regions.length === 0 || place.regions.some((region) => row.parts.regions.some((other) => sameRegion(place.country, region, other))));
  if (fitting.length === 0) return null;
  const clash = fitting.some((a) => fitting.some((b) => a !== b
    && a.parts.regions.length > 0
    && b.parts.regions.length > 0
    && !regionsWithin(place.country, a.parts.regions, b.parts.regions)
    && !regionsWithin(place.country, b.parts.regions, a.parts.regions)));
  return clash ? null : fitting[0].option;
}

export function placeSearches(wanted) {
  const place = placeParts(wanted);
  const first = place.query || cleanText(String(wanted ?? ''));
  const searches = first ? [first] : [];
  if (place.city && foldForMatch(place.city) !== foldForMatch(first)) searches.push(place.city);
  return searches;
}

export function placeQuestion(label, wanted) {
  const place = placeParts(wanted);
  const next = 'save it as the applicant location, and run apply prepare and apply fill again.';
  if (!place.country) return `"${label}" needs a real place from the site's suggestions, and "${cleanText(String(wanted ?? ''))}" names no country; ask the user for the city and country they live in, ${next}`;
  const country = countryName(place.country);
  if (!place.city) return `"${label}" has no site suggestion for ${country} on its own; ask the user which city in ${country} they live in, ${next}`;
  return `"${label}" has no single site suggestion for ${place.city} in ${country}; ask the user which of the suggestions the site shows is where they live, or for their city and country, ${next}`;
}

export function resolvePlaceTarget(wanted, applicantLocation) {
  const rawValue = cleanText(String(wanted ?? ''));
  const applicantRaw = cleanText(String(applicantLocation ?? ''));
  const valuePlace = placeParts(rawValue);
  const applicantPlace = placeParts(applicantRaw);
  if (valuePlace.country) {
    if (
      applicantPlace.country === valuePlace.country
      && valuePlace.city
      && applicantPlace.city
      && foldForMatch(valuePlace.city) === foldForMatch(applicantPlace.city)
      && valuePlace.regions.length === 0
      && applicantPlace.regions.length > 0
    ) {
      return applicantRaw;
    }
    return rawValue;
  }
  if (!applicantPlace.country) return rawValue;
  if (applicantPlace.city && foldForMatch(rawValue) === foldForMatch(applicantPlace.city)) return applicantRaw;
  if (!applicantPlace.city && rawValue) return `${rawValue}, ${countryName(applicantPlace.country)}`;
  return rawValue;
}

export function isLeverPlace(source, field) {
  return source === 'lever' && field?.origin === 'applicant' && String(field?.fieldKey ?? '').split(',')[0].trim() === 'location';
}

function leverPickedName(snapshot) {
  const hidden = (Array.isArray(snapshot?.controls) ? snapshot.controls : []).find((control) => control.name === 'selectedLocation');
  try {
    const picked = JSON.parse(String(hidden?.value ?? ''));
    return picked && typeof picked.name === 'string' ? cleanText(picked.name) : '';
  } catch {
    return '';
  }
}

export function readField(field, controls, { snapshot, pdfName = null, options = [], source = null } = {}) {
  const list = Array.isArray(controls) ? controls : [];
  if (field.kind === 'file') {
    const resumeKey = String(field.fieldKey ?? '').split(',')[0].trim() === 'resume';
    if (source === 'greenhouse' && snapshot?.resume?.group === true && (field.origin === 'cv-pdf' || resumeKey)) {
      const shown = Boolean(pdfName) && String(snapshot.resume.fieldText ?? '').includes(pdfName);
      return { present: true, onScreen: shown ? pdfName : null };
    }
    const present = list.length > 0;
    const foundInFiles = Boolean(pdfName) && list.some((control) => Array.isArray(control.files) && control.files.includes(pdfName));
    const foundInText = Boolean(pdfName) && typeof snapshot?.text === 'string' && snapshot.text.includes(pdfName);
    return { present, onScreen: foundInFiles || foundInText ? pdfName : null };
  }
  const present = list.length > 0 && list.some((control) => control.visible === true);
  if (list.length === 0) {
    return { present: false, onScreen: '' };
  }
  if (isLeverPlace(source, field)) {
    const text = String(list[0].value ?? '').trim();
    return { present, onScreen: text, picked: text !== '' && leverPickedName(snapshot) === cleanText(text) };
  }
  const combo = list.find((control) => control.combobox === true);
  if (combo) {
    const selected = Array.isArray(combo.selected) ? combo.selected : [];
    const multi = field.kind === 'multi-choice' || field.kind === 'checkbox';
    return { present, onScreen: multi ? selected : selected[0] ?? '' };
  }
  const select = list.find((control) => control.tag === 'select');
  if (select) {
    const multi = field.kind === 'multi-choice' || field.kind === 'checkbox';
    if (select.hasCombobox === true && select.comboboxSynced === false) {
      return { present, onScreen: multi ? [] : '' };
    }
    const selected = Array.isArray(select.selected) ? select.selected : [];
    return { present, onScreen: multi ? selected : selected[0] ?? '' };
  }
  if (list.some((control) => control.type === 'radio')) {
    if (list.some((control) => control.cvChoiceRole === 'upload-new' || control.cvChoiceRole === 'use-current')) {
      const uploadNew = list.find((control) => control.cvChoiceRole === 'upload-new');
      const useCurrent = list.find((control) => control.cvChoiceRole === 'use-current');
      const onScreen = uploadNew?.checked === true && useCurrent?.checked !== true
        ? 'Upload a new CV'
        : useCurrent?.checked === true && uploadNew?.checked !== true
          ? 'Use your current CV'
          : '';
      return { present, onScreen };
    }
    const checked = list.find((control) => control.type === 'radio' && control.checked === true);
    return { present, onScreen: checked ? checked.value : '' };
  }
  if (list.some((control) => control.type === 'checkbox')) {
    if (list.length === 1 && field.kind === 'checkbox' && options.length === 0) {
      return { present, onScreen: list[0].checked === true };
    }
    if (list.length === 1 && field.kind === 'checkbox' && options.length > 0) {
      const shown = source === 'greenhouse' ? options[0] : list[0].value || options[0];
      return { present, onScreen: list[0].checked === true ? [shown] : [] };
    }
    return {
      present,
      onScreen: list.filter((control) => control.type === 'checkbox' && control.checked === true).map((control) => optionText(source, control)),
    };
  }
  return { present, onScreen: String(list[0].value ?? '').trim() };
}

function formatShown(value) {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'boolean' || value === null) return String(value);
  return `"${value}"`;
}

export function compareField(field, read, { applicantLocation = null, options = [] } = {}) {
  const onScreen = read?.onScreen;
  const value = field.value;

  if (value === null) {
    const empty = onScreen === null || onScreen === '' || onScreen === false || (Array.isArray(onScreen) && onScreen.length === 0);
    if (empty) return null;
    return `"${field.label}" shows ${formatShown(onScreen)} but the plan leaves it empty.`;
  }

  if (field.kind === 'file') {
    if (onScreen === value) return null;
    return `"${field.label}" shows ${formatShown(onScreen)} but the plan says "${value}".`;
  }

  if (field.kind === 'text' || field.kind === 'number') {
    const actual = cleanText(String(onScreen ?? ''));
    const expected = cleanText(String(value));
    if (typeof read?.picked === 'boolean') {
      if (!read.picked) return `"${field.label}" shows "${actual}" but no place was picked from the site's suggestions for "${expected}".`;
      if (actual !== '' && choosePlace([{ id: 'shown', text: actual }], expected)) return null;
      return `"${field.label}" shows "${actual}" but the plan says "${expected}".`;
    }
    if (actual === expected) return null;
    const firstKey = String(field.fieldKey ?? '').split(',')[0].trim();
    const locValue = applicantLocation ? cleanText(applicantLocation) : expected;
    if (firstKey === 'location' && field.origin === 'applicant' && expected && (actual.startsWith(`${expected},`) || (locValue && actual.startsWith(`${locValue},`)))) {
      return null;
    }
    return `"${field.label}" shows "${actual}" but the plan says "${expected}".`;
  }

  if (field.kind === 'yes-no' || field.kind === 'single-choice') {
    const actual = cleanText(String(onScreen ?? ''));
    const expected = cleanText(String(value));
    if (actual === expected) return null;
    return `"${field.label}" shows "${actual}" but the plan says "${expected}".`;
  }

  if (field.kind === 'multi-choice') {
    const actualList = Array.isArray(onScreen) ? onScreen.map((item) => cleanText(String(item))).filter(Boolean) : [];
    const expectedList = Array.isArray(value) ? value.map((item) => cleanText(String(item))).filter(Boolean) : [];
    const actualSet = new Set(actualList);
    const expectedSet = new Set(expectedList);
    if (actualSet.size === expectedSet.size && [...expectedSet].every((item) => actualSet.has(item))) return null;
    return `"${field.label}" shows ${JSON.stringify(actualList)} but the plan says ${JSON.stringify(expectedList)}.`;
  }

  if (field.kind === 'checkbox') {
    if (typeof onScreen === 'boolean') {
      if (onScreen === value) return null;
      return `"${field.label}" shows ${onScreen} but the plan says ${value}.`;
    }
    if (Array.isArray(onScreen)) {
      const actualList = onScreen.map((item) => cleanText(String(item))).filter(Boolean);
      const optList = options.length > 0 ? options : Array.isArray(field.options) ? field.options : [];
      const expectedOpt = optList.length > 0 ? cleanText(String(optList[0])) : '';
      if (value === true) {
        if (actualList.length === 1 && expectedOpt && actualList[0] === expectedOpt) return null;
        return `"${field.label}" shows ${JSON.stringify(actualList)} but the plan says "${expectedOpt}".`;
      }
      if (value === false) {
        if (actualList.length === 0) return null;
        return `"${field.label}" shows ${JSON.stringify(actualList)} but the plan leaves it unchecked.`;
      }
    }
    return `"${field.label}" shows ${formatShown(onScreen)} but the plan says ${formatShown(value)}.`;
  }

  return `"${field.label}" has unsupported field kind "${field.kind}".`;
}

export function unplannedControls(snapshot, source, knownKeys) {
  const known = new Set([...knownKeys].flatMap((key) => screenKeys(source, key)));
  const ignored = new Set(IGNORED_KEYS[source] ?? []);
  const groups = new Map();

  for (const control of Array.isArray(snapshot?.controls) ? snapshot.controls : []) {
    if (control.visible !== true || control.ariaHidden === true) continue;
    if (SKIP_UNPLANNED_TYPES.has(control.type)) continue;
    const byName = source === 'greenhouse' && control.type === 'checkbox' && Boolean(control.name);
    const key = source === 'greenhouse' && !byName ? control.id : control.name;
    if (!key || known.has(key) || ignored.has(key)) continue;
    if (byName && (known.has(control.id) || ignored.has(control.id))) continue;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(control);
  }

  const results = [];
  for (const [key, group] of groups.entries()) {
    const first = group[0];
    const listByName = source === 'greenhouse' && first.type === 'checkbox' && first.name === key && group.length > 1;
    const label = cleanText((listByName ? group.map((control) => control.groupLabel).find(Boolean) : null) ?? group.map((control) => control.label).find(Boolean) ?? '');
    const required = group.some((control) => control.required === true) || label.endsWith('*');
    let kind = 'text';
    let options = [];
    let empty = true;

    if (first.combobox === true) {
      kind = 'single-choice';
      options = [];
      empty = !group.some((control) => Array.isArray(control.selected) && control.selected.length > 0);
    } else if (first.tag === 'select') {
      kind = 'single-choice';
      options = Array.isArray(first.options) ? first.options.map((option) => cleanText(option)).filter(Boolean) : [];
      empty = !Array.isArray(first.selected) || first.selected.length === 0;
    } else if (group.some((control) => control.type === 'radio')) {
      kind = 'single-choice';
      options = group.map((control) => cleanText(control.value)).filter(Boolean);
      empty = !group.some((control) => control.checked === true);
    } else if (group.some((control) => control.type === 'checkbox')) {
      kind = group.length > 1 ? 'multi-choice' : 'checkbox';
      options = source === 'greenhouse' && kind === 'checkbox' ? [] : group.map((control) => cleanText(optionText(source, control))).filter(Boolean);
      empty = !group.some((control) => control.checked === true);
    } else {
      if (group.some((control) => control.tag !== 'textarea' && String(control.type ?? '').toLowerCase() === 'number')) {
        kind = 'number';
      }
      empty = !group.some((control) => cleanText(control.value) !== '');
    }

    results.push({ key, label, required, kind, options, empty });
  }
  return results;
}

const ASHBY_KINDS = { text: 'text', textarea: 'text', yesno: 'yes-no', 'radio-group': 'single-choice', 'checkbox-group': 'multi-choice' };

export function ashbyEntry(snapshot, fieldKey) {
  const key = String(fieldKey ?? '').split(',')[0].trim();
  if (!key || !snapshot || !Array.isArray(snapshot.fieldEntries)) return null;
  return snapshot.fieldEntries.find((entry) => entry.path === key) ?? null;
}

export function readAshbyField(field, entry, { pdfName = null } = {}) {
  if (!entry) return { present: false, onScreen: field.kind === 'file' ? null : '' };
  if (field.kind === 'file') {
    const shown = Boolean(pdfName) && entry.busy !== true && typeof entry.text === 'string' && entry.text.includes(pdfName);
    return { present: true, onScreen: shown ? pdfName : null };
  }
  const present = entry.visible === true;
  const selected = Array.isArray(entry.selected) ? entry.selected : [];
  if (field.kind === 'multi-choice' || field.kind === 'checkbox') return { present, onScreen: selected };
  if (field.kind === 'yes-no' || field.kind === 'single-choice') return { present, onScreen: selected[0] ?? '' };
  return { present, onScreen: String(entry.value ?? '').trim() };
}

export function unplannedAshbyEntries(snapshot, knownKeys) {
  const known = knownKeys instanceof Set ? knownKeys : new Set(knownKeys);
  const results = [];
  for (const entry of Array.isArray(snapshot?.fieldEntries) ? snapshot.fieldEntries : []) {
    if (entry.visible !== true || !entry.path || known.has(entry.path)) continue;
    const options = Array.isArray(entry.options) ? entry.options : [];
    const selected = Array.isArray(entry.selected) ? entry.selected : [];
    const files = Array.isArray(entry.files) ? entry.files : [];
    let kind = ASHBY_KINDS[entry.widget] ?? 'on-screen-only';
    if (entry.widget === 'text' && String(entry.inputType ?? '').toLowerCase() === 'number') kind = 'number';
    if (kind === 'multi-choice' && options.length === 1) kind = 'checkbox';
    results.push({
      key: entry.path,
      label: cleanText(entry.title).replace(/\s*\*$/, ''),
      required: entry.hasTitle !== true || entry.titleRequired === true || entry.controlRequired === true,
      kind,
      multiline: entry.widget === 'textarea',
      options: kind === 'text' || kind === 'number' || kind === 'on-screen-only' ? [] : options,
      empty: cleanText(entry.value) === '' && selected.length === 0 && files.length === 0,
    });
  }
  return results;
}

const REVEALED_KINDS = new Set(['text', 'number', 'date', 'single-choice', 'multi-choice', 'yes-no', 'checkbox']);

export function revealedField(entry, menuOptions = []) {
  if (!entry || typeof entry !== 'object') return null;
  const label = cleanText(entry.label).replace(/\*$/, '').trim();
  if (!label || label.length > MAX_LABEL) return null;
  if (!REVEALED_KINDS.has(entry.kind)) return null;

  const rawOptions = Array.isArray(entry.options) && entry.options.length > 0
    ? entry.options
    : Array.isArray(menuOptions)
      ? menuOptions.map((option) => (typeof option === 'string' ? option : option?.text))
      : [];

  let kind = entry.kind;
  let options = [];
  if (kind === 'single-choice' || kind === 'multi-choice' || kind === 'yes-no') {
    options = rawOptions.map((option) => cleanText(option)).filter(Boolean);
    if (options.length === 0 || options.length > MAX_OPTIONS) return null;
    if (options.some((option) => option.length > MAX_OPTION_LABEL)) return null;
    if (new Set(options).size !== options.length) return null;
    if (kind === 'single-choice' && options.length === 2) {
      const sorted = [...options].sort();
      if (sorted[0] === 'No' && sorted[1] === 'Yes') kind = 'yes-no';
    }
  } else if (kind === 'checkbox') {
    options = rawOptions.map((option) => cleanText(option)).filter(Boolean);
    if (options.length > MAX_OPTIONS) return null;
    if (options.some((option) => option.length > MAX_OPTION_LABEL)) return null;
    if (new Set(options).size !== options.length) return null;
  }

  const placeholder = typeof entry.placeholder === 'string' ? cleanText(entry.placeholder).slice(0, 80) : '';
  const dateHint = typeof entry.dateHint === 'string' ? cleanText(entry.dateHint).slice(0, 80) : '';
  const maxLength = kind === 'text' && Number.isInteger(entry.maxLength) && entry.maxLength > 0 ? entry.maxLength : null;
  const maxLengthMode = maxLength ? normalizeMaxLengthMode(entry.maxLengthMode) : null;

  return {
    fieldKey: entry.key,
    label,
    description: '',
    required: entry.required === true,
    kind,
    multiline: kind === 'text' && entry.multiline === true,
    ...(placeholder ? { placeholder } : {}),
    ...(dateHint ? { dateHint } : {}),
    ...(maxLength ? { maxLength } : {}),
    ...(maxLengthMode ? { maxLengthMode } : {}),
    options,
    block: null,
    questionId: questionIdFor(label),
    revealed: true,
  };
}

export function screenHash({ url, fields, resumeShown, unplannedKeys, policyNotices }) {
  let page = '';
  try {
    const parsed = new URL(url);
    page = `${parsed.origin}${parsed.pathname}`;
  } catch {
    page = '';
  }
  const payload = {
    page,
    fields: (Array.isArray(fields) ? fields : []).map((item) => (
      item.controlKind !== undefined ? [item.fieldKey, item.onScreen, item.controlKind] : [item.fieldKey, item.onScreen]
    )),
    resumeShown: resumeShown === true,
    unplanned: [...(unplannedKeys ?? [])].sort(),
    ...(Array.isArray(policyNotices) && policyNotices.length > 0 ? { policyNotices } : {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
