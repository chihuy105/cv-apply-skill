import { FetchError, MAX_ROBOTS_BYTES, ROBOTS_TIMEOUT_MS, fetchCapped, parseRobots, robotsAllows, robotsUnavailable } from './ats.mjs';
import { cleanText, decodeEntities, toText } from './jobs.mjs';
import { questionIdFor, requireJobId, resolveForm, saveForm } from './questions.mjs';
import { BOARD_NAME, GREENHOUSE_PAGE_HOSTS, SOURCES, findCanonicalJob, greenhouseRegionOfUrl, identifyJobUrl, selectFormRoute } from './sources.mjs';
import { UserError, readDocument, withLock, writeDocument } from './store.mjs';

export const APPLY_HOSTS = ['boards-api.greenhouse.io', ...GREENHOUSE_PAGE_HOSTS.us, ...GREENHOUSE_PAGE_HOSTS.eu, 'jobs.lever.co', 'jobs.eu.lever.co', 'api.lever.co', 'api.eu.lever.co', 'jobs.ashbyhq.com', 'api.ashbyhq.com', 'www.linkedin.com'];
export const LEGACY_EU_GREENHOUSE = "This job was saved by an earlier cv-apply from a link on Greenhouse's EU job boards, so cv-apply does not read or fill its form; apply to this job on its own page.";
const MAX_PAGE_URL = 2000;
export const FORM_SOURCES = {
  greenhouse: { label: 'Greenhouse', hosts: ['boards-api.greenhouse.io', 'job-boards.greenhouse.io', 'boards.greenhouse.io'], maxBytes: 2 * 1024 * 1024, timeoutMs: 20000, accept: 'application/json' },
  lever: { label: 'Lever', hosts: ['jobs.lever.co', 'jobs.eu.lever.co'], maxBytes: 4 * 1024 * 1024, timeoutMs: 30000, accept: 'text/html,application/xhtml+xml;q=0.9' },
};
export const MAX_REDIRECTS = 3;
export const ASHBY_HOSTS = ['jobs.ashbyhq.com'];
export const MAX_FORM_QUESTIONS = 100;
export const MAX_OPTIONS = 500;
export const MAX_SEARCH_OPTIONS = 10000;
export const MAX_LABEL = 2000;
export const MAX_OPTION_LABEL = 200;
const MAX_LISTED = 100;
const MAX_DESCRIPTION = 1000;
const MAX_SHORT_LABEL = 300;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID = /^\d{1,20}$/;
const GREENHOUSE_STANDARD = new Set(['first_name', 'last_name', 'preferred_name', 'email', 'phone', 'location', 'resume', 'resume_text', 'cover_letter', 'cover_letter_text']);
const GREENHOUSE_DEMOGRAPHIC_CONSENT = 'gdpr_demographic_data_consent_given';
const GREENHOUSE_PROCESSING_CONSENT = 'gdpr_processing_consent_given';
const GREENHOUSE_RETENTION_CONSENT = 'gdpr_retention_consent_given';
export const GREENHOUSE_API_CONSENTS = new Set([GREENHOUSE_PROCESSING_CONSENT, GREENHOUSE_RETENTION_CONSENT]);
export const GREENHOUSE_LEGACY_CONSENT = 'gdpr_consent_given';
const LEVER_STANDARD = [
  ['resume', 'Resume/CV', 'file'],
  ['name', 'Full name', 'text'],
  ['email', 'Email', 'text'],
  ['phone', 'Phone', 'text'],
  ['location', 'Current location', 'text'],
  ['org', 'Current company', 'text'],
  ['comments', 'Additional information', 'text'],
];
const LEVER_INTERNAL = ['selectedLocation', 'accountId', 'linkedInData', 'origin', 'referer', 'timezone', 'socialReferralKey', 'socialSource', 'resumeStorageId', 'h-captcha-response', 'g-recaptcha-response', 'source'];
const CONTROL_TAG = /<(input|select|textarea)\b([^>]*)>/gi;
const ATTRIBUTE = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const CARD_TEMPLATE = /^cards\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\[baseTemplate\]$/i;
const URL_FIELD = /^urls\[([^\]]{1,60})\]$/;
const ASHBY_EEO_SECTION = /\b(?:diversity|eeoc?|equal (?:employment )?opportunity|demographic|self[\s-]?identif)/i;
const ASHBY_PHONE = /\b(?:phone|mobile|telephone)\b/i;
const ASHBY_NOT_OWN_PHONE = /\b(?:reference|referee|emergency|referr)/i;
const ASHBY_UNSUPPORTED = {
  autocomplete: 'is a search-as-you-type question cv-apply does not read',
  dropdown: 'is a dropdown cv-apply does not read yet',
  date: 'is a date question cv-apply does not read',
  education: 'is an education history question cv-apply does not read',
  unknown: 'is a question type cv-apply does not read',
};

export function allowedApplyUrl(raw, hosts = APPLY_HOSTS) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || !hosts.includes(url.hostname)) return null;
  return url;
}

export function formTarget(job) {
  if (job.source === 'greenhouse') {
    if (typeof job.sourceId === 'string' && job.sourceId.startsWith('eu-')) throw new UserError(LEGACY_EU_GREENHOUSE);
    if (typeof job.sourceId !== 'string' || !NUMERIC_ID.test(job.sourceId)) throw new UserError('This Greenhouse job has no valid job number in jobs.json.');
    if (typeof job.board !== 'string' || !BOARD_NAME.test(job.board)) throw new UserError("cv-apply does not know this job's Greenhouse board name, so it cannot read its questions; add the job again with its job-boards.greenhouse.io link.");
    return { source: 'greenhouse', url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(job.board.toLowerCase())}/jobs/${job.sourceId}?questions=true`, pageUrl: job.url ?? null };
  }
  if (job.source === 'lever') {
    const url = allowedApplyUrl(typeof job.url === 'string' ? job.url : '', FORM_SOURCES.lever.hosts);
    const parts = url ? url.pathname.split('/').filter(Boolean) : [];
    if (url === null || parts.length !== 2 || !BOARD_NAME.test(parts[0]) || !UUID.test(parts[1])) throw new UserError("This Lever job's saved link is not a jobs.lever.co job link, so cv-apply cannot read its questions.");
    const page = `https://${url.hostname}/${parts[0]}/${parts[1].toLowerCase()}`;
    return { source: 'lever', url: `${page}/apply`, pageUrl: page };
  }
  if (job.source === 'ashby') {
    const url = allowedApplyUrl(typeof job.url === 'string' ? job.url : '', ASHBY_HOSTS);
    const parts = url ? url.pathname.split('/').filter(Boolean) : [];
    if (url === null || parts.length !== 2 || !BOARD_NAME.test(parts[0]) || !UUID.test(parts[1])) throw new UserError("This Ashby job's saved link is not a jobs.ashbyhq.com job link, so cv-apply cannot read its questions.");
    const page = `https://jobs.ashbyhq.com/${parts[0]}/${parts[1].toLowerCase()}`;
    return { source: 'ashby', url: `${page}/application`, pageUrl: page };
  }
  const label = SOURCES[job.source]?.label ?? 'this site';
  throw new UserError(`cv-apply can list application questions only for Greenhouse and Lever jobs and, read on screen, Ashby jobs; the questions of ${label} jobs are known only on screen.`);
}

function hostLabel(raw) {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'an address it cannot read';
  }
}

async function fetchAllowed(fetchImpl, startUrl, { hosts, maxBytes, timeoutMs, accept, beforeRequest = null }) {
  let current = startUrl;
  for (let hop = 0; ; hop += 1) {
    const url = allowedApplyUrl(current, hosts);
    if (url === null) throw new UserError(`cv-apply stopped: ${hostLabel(current)} is not one of the job sites it may read for this form.`);
    if (beforeRequest !== null) await beforeRequest(url);
    const result = await fetchCapped(fetchImpl, url.toString(), { maxBytes, timeoutMs, accept, redirect: 'manual' });
    if (result.text !== null || !REDIRECT_STATUSES.has(result.status)) return { status: result.status, text: result.text, url: url.toString() };
    if (hop >= MAX_REDIRECTS) throw new UserError(`cv-apply stopped: ${url.hostname} redirected more than ${MAX_REDIRECTS} times.`);
    if (!result.location) throw new UserError(`cv-apply stopped: ${url.hostname} sent a redirect without an address.`);
    try {
      current = new URL(result.location, url).toString();
    } catch {
      throw new UserError(`cv-apply stopped: ${url.hostname} sent a redirect it cannot follow.`);
    }
  }
}

export function robotsGate(fetchImpl, hosts) {
  const byHost = new Map();
  return async (url) => {
    if (!byHost.has(url.hostname)) {
      const robotsUrl = `https://${url.hostname}/robots.txt`;
      const result = await fetchAllowed(fetchImpl, robotsUrl, { hosts, maxBytes: MAX_ROBOTS_BYTES, timeoutMs: ROBOTS_TIMEOUT_MS, accept: 'text/plain' });
      if (result.text !== null) byHost.set(url.hostname, parseRobots(result.text));
      else if (robotsUnavailable(result.status)) byHost.set(url.hostname, { rules: [], crawlDelayMs: 0 });
      else throw new UserError(`${robotsUrl} could not be read (HTTP ${result.status}), so cv-apply did not read the form.`);
    }
    if (!robotsAllows(byHost.get(url.hostname), `${url.pathname}${url.search}`)) {
      throw new UserError(`https://${url.hostname}/robots.txt does not allow reading ${url.pathname}, so cv-apply did not read the form.`);
    }
  };
}

export async function fetchForm(target, { fetchImpl = fetch } = {}) {
  const terms = FORM_SOURCES[target.source];
  let result;
  try {
    result = await fetchAllowed(fetchImpl, target.url, { hosts: terms.hosts, maxBytes: terms.maxBytes, timeoutMs: terms.timeoutMs, accept: terms.accept, beforeRequest: robotsGate(fetchImpl, terms.hosts) });
  } catch (err) {
    if (err instanceof FetchError) throw new UserError(`${terms.label} could not be read: ${err.message}.`);
    throw err;
  }
  if (result.text !== null) return result;
  if (result.status === 404 || result.status === 410) throw new UserError(`${terms.label} has no application form for this job any more (HTTP ${result.status}); the job may be closed.`);
  if (result.status === 429) throw new UserError(`${terms.label} answered that it is being asked too often (HTTP 429); try again later.`);
  throw new UserError(`${terms.label} answered HTTP ${result.status}; try again later.`);
}

function objectOf(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function textOf(value) {
  return typeof value === 'string' ? cleanText(value) : '';
}

function clipped(text, max) {
  return text.length > max ? text.slice(0, max) : text;
}

function emptyForm() {
  return { fields: [], standard: [], onScreenOnly: [] };
}

function skip(form, fieldKey, label, required, reason) {
  form.onScreenOnly.push({ fieldKey, label: clipped(label, MAX_SHORT_LABEL), required, reason });
}

function standardField(form, fieldKey, label, required, kind, role = null) {
  form.standard.push({ fieldKey, label: clipped(label, MAX_SHORT_LABEL), required, kind, ...(role ? { role } : {}) });
}

function optionList(labels, { searchable = false } = {}) {
  const options = labels.map(textOf).filter(Boolean);
  if (options.length === 0) return { reason: 'has no options cv-apply can read' };
  if (!searchable && options.length > MAX_OPTIONS) return { reason: `has ${options.length} options, more than the ${MAX_OPTIONS} cv-apply lists` };
  if (options.length > MAX_SEARCH_OPTIONS) return { reason: `has ${options.length} options, more than the ${MAX_SEARCH_OPTIONS} cv-apply searches` };
  if (options.some((option) => option.length > MAX_OPTION_LABEL)) return { reason: `has an option longer than ${MAX_OPTION_LABEL} characters` };
  if (new Set(options).size !== options.length) return { reason: 'lists the same option twice' };
  return { options, search: options.length > MAX_OPTIONS };
}

function choiceKind(options, multiple) {
  if (multiple) return options.length === 1 ? 'checkbox' : 'multi-choice';
  const sorted = [...options].sort();
  return sorted.length === 2 && sorted[0] === 'No' && sorted[1] === 'Yes' ? 'yes-no' : 'single-choice';
}

function addField(form, field) {
  if (!field.label) return skip(form, field.fieldKey, '', field.required, 'has no question text');
  if (field.label.length > MAX_LABEL) return skip(form, field.fieldKey, field.label, field.required, `has question text longer than ${MAX_LABEL} characters`);
  form.fields.push(field);
  return undefined;
}

function finishForm(form) {
  const counts = new Map();
  for (const field of form.fields) {
    field.questionId = questionIdFor(field.label);
    counts.set(field.questionId, (counts.get(field.questionId) ?? 0) + 1);
  }
  const fields = [];
  for (const field of form.fields) {
    if (counts.get(field.questionId) > 1) skip(form, field.fieldKey, field.label, field.required, 'has the same wording as another question on this form');
    else if (fields.length >= MAX_FORM_QUESTIONS) skip(form, field.fieldKey, field.label, field.required, `comes after the first ${MAX_FORM_QUESTIONS} questions cv-apply lists`);
    else fields.push(field);
  }
  return { fields, standard: form.standard.slice(0, MAX_LISTED), onScreenOnly: form.onScreenOnly.slice(0, MAX_LISTED) };
}

function readGreenhouseQuestion(form, raw, block) {
  const question = objectOf(raw);
  const label = textOf(question.label);
  const required = question.required === true;
  const fields = Array.isArray(question.fields) ? question.fields.map(objectOf) : [];
  const names = fields.map((field) => (typeof field.name === 'string' ? field.name : ''));
  const fieldKey = names.filter(Boolean).join(',') || null;
  if (fields.length > 0 && names.every((name) => GREENHOUSE_STANDARD.has(name))) {
    return standardField(form, fieldKey, label, required, fields.some((field) => field.type === 'input_file') ? 'file' : 'text');
  }
  if (fields.some((field) => field.type === 'input_file')) return standardField(form, fieldKey, label, required, 'file');
  if (fields.length !== 1) return skip(form, fieldKey, label, required, fields.length === 0 ? 'has no input cv-apply can read' : 'has several inputs');
  const [field] = fields;
  if (field.type === 'input_hidden') return undefined;
  if (!names[0]) return skip(form, null, label, required, 'has no field name');
  const description = clipped(toText(decodeEntities(typeof question.description === 'string' ? question.description : '')), MAX_DESCRIPTION);
  if (field.type === 'input_text' || field.type === 'textarea') {
    return addField(form, { fieldKey: names[0], label, description, required, kind: 'text', multiline: field.type === 'textarea', options: [], block });
  }
  if (field.type === 'multi_value_single_select' || field.type === 'multi_value_multi_select') {
    const list = optionList((Array.isArray(field.values) ? field.values : []).map((value) => objectOf(value).label), { searchable: field.type === 'multi_value_single_select' });
    if (list.reason) return skip(form, names[0], label, required, list.reason);
    return addField(form, { fieldKey: names[0], label, description, required, kind: choiceKind(list.options, field.type === 'multi_value_multi_select'), multiline: false, options: list.options, block, ...(list.search ? { search: true } : {}) });
  }
  return skip(form, names[0], label, required, 'has an input type cv-apply does not read');
}

function readGreenhouseDemographic(form, raw) {
  const question = objectOf(raw);
  const label = textOf(question.label);
  const required = question.required === true;
  const id = typeof question.id === 'number' || typeof question.id === 'string' ? String(question.id) : '';
  if (!NUMERIC_ID.test(id)) return skip(form, null, label, required, 'has no question id');
  if (question.type !== 'multi_value_single_select' && question.type !== 'multi_value_multi_select') return skip(form, id, label, required, 'has an input type cv-apply does not read');
  const list = optionList((Array.isArray(question.answer_options) ? question.answer_options : []).map((option) => objectOf(option).label));
  if (list.reason) return skip(form, id, label, required, list.reason);
  return addField(form, { fieldKey: id, label, description: '', required, kind: choiceKind(list.options, question.type === 'multi_value_multi_select'), multiline: false, options: list.options, block: 'eeoc' });
}

function greenhousePage(raw) {
  const url = typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_PAGE_URL ? raw : null;
  return { url, region: url === null ? null : greenhouseRegionOfUrl(url) };
}

export function parseGreenhouseForm(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UserError('Greenhouse did not send valid JSON for this job.');
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.questions)) throw new UserError('Greenhouse sent no application questions for this job.');
  const form = emptyForm();
  for (const raw of doc.questions) readGreenhouseQuestion(form, raw, null);
  for (const raw of Array.isArray(doc.location_questions) ? doc.location_questions : []) readGreenhouseQuestion(form, raw, null);
  for (const rawBlock of Array.isArray(doc.compliance) ? doc.compliance : []) {
    const block = objectOf(rawBlock);
    for (const raw of Array.isArray(block.questions) ? block.questions : []) {
      if (block.type === 'eeoc') readGreenhouseQuestion(form, raw, 'eeoc');
      else skip(form, null, textOf(objectOf(raw).label), objectOf(raw).required === true, 'is in a compliance section cv-apply does not read');
    }
  }
  const compliance = (Array.isArray(doc.data_compliance) ? doc.data_compliance : []).map(objectOf);
  const company = textOf(doc.company_name) || 'the employer';
  const demographic = objectOf(doc.demographic_questions);
  const demographicQuestions = Array.isArray(demographic.questions) ? demographic.questions : [];
  for (const raw of demographicQuestions) readGreenhouseDemographic(form, raw);
  if (demographicQuestions.length > 0 && compliance.some((entry) => entry.demographic_data_consent_applies === true)) {
    addField(form, {
      fieldKey: GREENHOUSE_DEMOGRAPHIC_CONSENT,
      label: `By checking this box, I consent to ${company} collecting, storing, and processing my responses to the demographic data surveys above.`,
      description: '',
      required: true,
      kind: 'checkbox',
      multiline: false,
      options: [],
      block: null,
    });
  }
  if (compliance.some((entry) => entry.requires_processing_consent === true)) {
    addField(form, {
      fieldKey: GREENHOUSE_PROCESSING_CONSENT,
      label: `By checking this box, I agree to allow ${company} to store and process my data for the purpose of considering my eligibility regarding my current application for employment.`,
      description: '',
      required: true,
      kind: 'checkbox',
      multiline: false,
      options: [],
      block: null,
    });
  }
  if (compliance.some((entry) => entry.requires_retention_consent === true)) {
    const days = compliance.map((entry) => entry.retention_period).find((value) => Number.isInteger(value) && value > 0);
    addField(form, {
      fieldKey: GREENHOUSE_RETENTION_CONSENT,
      label: `By checking this box, I agree to allow ${company} to retain my data for future opportunities for employment${days ? ` for up to ${days} days` : ''} after the conclusion of consideration of my current application for employment.`,
      description: '',
      required: false,
      kind: 'checkbox',
      multiline: false,
      options: [],
      block: null,
    });
  }
  return { ...finishForm(form), page: greenhousePage(doc.absolute_url) };
}

function attributesOf(raw) {
  const attributes = new Map();
  for (const match of raw.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase();
    if (!attributes.has(name)) attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return attributes;
}

function readLeverField(form, field, fieldKey, fieldControls = []) {
  const label = textOf(field.text);
  const required = field.required === true;
  const description = clipped(toText(typeof field.description === 'string' ? field.description : ''), MAX_DESCRIPTION);
  const type = typeof field.type === 'string' ? field.type : '';
  const htmlNumber = fieldControls.some((attrs) => (attrs.get('type') ?? '').toLowerCase() === 'number');
  if (type === 'text' || type === 'textarea' || type === 'number') {
    const kind = type === 'number' || (type === 'text' && htmlNumber) ? 'number' : 'text';
    return addField(form, { fieldKey, label, description, required, kind, multiline: type === 'textarea', options: [], block: null });
  }
  if (type === 'multiple-choice' || type === 'dropdown' || type === 'multiple-select') {
    const list = optionList((Array.isArray(field.options) ? field.options : []).map((option) => objectOf(option).text), { searchable: type === 'dropdown' });
    if (list.reason) return skip(form, fieldKey, label, required, list.reason);
    return addField(form, { fieldKey, label, description, required, kind: choiceKind(list.options, type === 'multiple-select'), multiline: false, options: list.options, block: null, ...(list.search ? { search: true } : {}) });
  }
  return skip(form, fieldKey, label, required, `is a ${clipped(cleanText(type), 40) || 'custom'} question cv-apply does not read`);
}

export function parseLeverForm(html) {
  const page = String(html ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  const controls = [...page.matchAll(CONTROL_TAG)].map((match) => attributesOf(match[2]));
  const named = (name) => controls.filter((attributes) => attributes.get('name') === name);
  if (named('name').length === 0 || named('email').length === 0) throw new UserError('The Lever page has no application form; the job may be closed or no longer take applications.');
  const isRequired = (name) => named(name).some((attributes) => attributes.has('required'));
  const form = emptyForm();
  const claimed = new Set(LEVER_INTERNAL);
  for (const [name, label, kind] of LEVER_STANDARD) {
    if (named(name).length === 0) continue;
    standardField(form, name, label, isRequired(name), kind);
    claimed.add(name);
  }
  for (const attributes of controls) {
    const name = attributes.get('name') ?? '';
    const urlMatch = URL_FIELD.exec(name);
    if (urlMatch && !claimed.has(name)) {
      claimed.add(name);
      addField(form, { fieldKey: name, label: `${cleanText(urlMatch[1])} URL`, description: '', required: isRequired(name), kind: 'text', multiline: false, options: [], block: null });
      continue;
    }
    const cardMatch = CARD_TEMPLATE.exec(name);
    if (!cardMatch || claimed.has(name)) continue;
    claimed.add(name);
    const cardId = cardMatch[1].toLowerCase();
    let template;
    try {
      template = objectOf(JSON.parse(attributes.get('value') ?? ''));
    } catch {
      skip(form, name, 'Custom questions', false, 'could not be read');
      continue;
    }
    (Array.isArray(template.fields) ? template.fields : []).forEach((rawField, index) => {
      const fieldKey = `cards[${cardId}][field${index}]`;
      claimed.add(fieldKey);
      readLeverField(form, objectOf(rawField), fieldKey, named(fieldKey));
    });
  }
  for (const attributes of controls) {
    const name = attributes.get('name');
    const type = (attributes.get('type') ?? '').toLowerCase();
    if (!name || claimed.has(name) || type === 'hidden' || type === 'submit' || type === 'button') continue;
    claimed.add(name);
    skip(form, name, name, isRequired(name), 'is a form control cv-apply does not read');
  }
  return finishForm(form);
}

export function parseAshbyForm(snapshot) {
  const doc = objectOf(snapshot);
  if (doc.fieldEntriesTruncated === true) throw new UserError('The Ashby form has more questions than cv-apply reads, so cv-apply saved nothing.');
  const entries = (Array.isArray(doc.fieldEntries) ? doc.fieldEntries : []).map(objectOf).filter((entry) => entry.visible === true);
  if (entries.length === 0) throw new UserError('cv-apply found no questions on the Ashby form, so it saved nothing.');
  if (entries.some((entry) => entry.controlRequired === true) && !entries.some((entry) => entry.titleRequired === true)) {
    throw new UserError('cv-apply could not tell which Ashby questions are required, because the page no longer marks them the way cv-apply expects, so it saved nothing.');
  }
  const form = emptyForm();
  let phoneTaken = false;
  for (const entry of entries) {
    const key = typeof entry.path === 'string' ? entry.path : '';
    const label = textOf(entry.title).replace(/\s*\*$/, '');
    const required = entry.hasTitle !== true || entry.titleRequired === true || entry.controlRequired === true;
    const widget = typeof entry.widget === 'string' && entry.widget ? entry.widget : 'unknown';
    if (!key) {
      skip(form, null, label, required, 'has no field name');
      continue;
    }
    if (key === '_systemfield_name' && widget === 'text') {
      standardField(form, key, label || 'Name', required, 'text', 'name');
      continue;
    }
    if (key === '_systemfield_email' && widget === 'text') {
      standardField(form, key, label || 'Email', required, 'text', 'email');
      continue;
    }
    if (key === '_systemfield_resume' && widget === 'file') {
      standardField(form, key, label || 'Resume', required, 'file', 'resume');
      continue;
    }
    if (key === '_systemfield_location' && widget === 'autocomplete') {
      standardField(form, key, label || 'Location', required, 'text', 'location');
      continue;
    }
    if (widget === 'file') {
      if (/\bcover letter\b/i.test(label)) standardField(form, key, label, required, 'file', 'cover_letter');
      else skip(form, key, label, required, 'asks for a file cv-apply does not upload');
      continue;
    }
    if (widget === 'text' && entry.inputType === 'tel' && !phoneTaken && ASHBY_PHONE.test(label) && !ASHBY_NOT_OWN_PHONE.test(label)) {
      phoneTaken = true;
      standardField(form, key, label, required, 'text', 'phone');
      continue;
    }
    const block = entry.survey === true && ASHBY_EEO_SECTION.test(textOf(entry.section)) ? 'eeoc' : null;
    const description = clipped(textOf(entry.description), MAX_DESCRIPTION);
    if (widget === 'text' || widget === 'textarea') {
      const kind = widget === 'text' && String(entry.inputType ?? '').toLowerCase() === 'number' ? 'number' : 'text';
      addField(form, { fieldKey: key, label, description, required, kind, multiline: widget === 'textarea', options: [], block });
      continue;
    }
    if (widget === 'yesno' || widget === 'radio-group' || widget === 'checkbox-group') {
      const list = optionList(Array.isArray(entry.options) ? entry.options : []);
      if (list.reason) {
        skip(form, key, label, required, list.reason);
        continue;
      }
      addField(form, { fieldKey: key, label, description, required, kind: choiceKind(list.options, widget === 'checkbox-group'), multiline: false, options: list.options, block });
      continue;
    }
    skip(form, key, label, required, ASHBY_UNSUPPORTED[widget] ?? ASHBY_UNSUPPORTED.unknown);
  }
  if (!form.standard.some((entry) => entry.role === 'email')) throw new UserError('The Ashby page has no email field cv-apply recognises, so it saved nothing.');
  return finishForm(form);
}

function settleGreenhouseUrl(home, canonicalId, routeId, region) {
  return withLock(home, () => {
    const doc = readDocument(home, 'jobs');
    const job = doc.jobs?.[canonicalId];
    if (routeId === canonicalId) {
      if (!job || job.source !== 'greenhouse' || typeof job.board !== 'string' || !BOARD_NAME.test(job.board)) {
        throw new UserError(`${canonicalId} changed in jobs.json while cv-apply read its form; run apply questions ${canonicalId} again.`);
      }
      const url = `https://${GREENHOUSE_PAGE_HOSTS[region][0]}/${job.board.toLowerCase()}/jobs/${job.sourceId}`;
      if (job.url !== url) {
        job.url = url;
        writeDocument(home, 'jobs', doc);
      }
      return url;
    }
    const alt = Array.isArray(job?.alternates) ? job.alternates.find((entry) => entry && entry.id === routeId) : null;
    const sourceId = typeof alt?.id === 'string' && alt.id.startsWith('greenhouse:') ? alt.id.slice('greenhouse:'.length) : '';
    let board = typeof alt?.board === 'string' && alt.board ? alt.board : null;
    if (!board && typeof alt?.url === 'string') {
      try {
        const found = identifyJobUrl(alt.url);
        if (found.source === 'greenhouse' && found.sourceId === sourceId && typeof found.board === 'string' && found.board) board = found.board;
      } catch {}
    }
    if (!alt || !NUMERIC_ID.test(sourceId) || typeof board !== 'string' || !BOARD_NAME.test(board)) {
      throw new UserError(`${canonicalId} changed in jobs.json while cv-apply read its form; run apply questions ${canonicalId} again.`);
    }
    const url = `https://${GREENHOUSE_PAGE_HOSTS[region][0]}/${board.toLowerCase()}/jobs/${sourceId}`;
    if (alt.url !== url || alt.region !== region || alt.board !== board) {
      alt.url = url;
      alt.region = region;
      alt.board = board;
      writeDocument(home, 'jobs', doc);
    }
    return url;
  });
}

export async function applyQuestions(home, jobId, { fetchImpl = fetch, now = new Date().toISOString(), route = null } = {}) {
  const id = requireJobId(jobId);
  const job = findCanonicalJob(readDocument(home, 'jobs').jobs ?? {}, id);
  if (!job) throw new UserError(`${id} is not in jobs.json; run job list to find the job id.`);
  const selected = selectFormRoute(job, id, { route });
  const target = formTarget(selected);
  const fetched = await fetchForm(target, { fetchImpl });
  const meta = {
    jobId: job.id,
    ...(selected.id !== job.id ? { routeJobId: selected.id } : {}),
    board: selected.board ?? null,
    region: selected.region ?? null,
  };
  if (target.source === 'greenhouse') {
    const form = parseGreenhouseForm(fetched.text);
    const formUrl = form.page.region === null ? target.pageUrl : settleGreenhouseUrl(home, job.id, selected.id, form.page.region);
    meta.region = form.page.region ?? selected.region ?? null;
    saveForm(home, selected.id, { ...meta, source: target.source, formUrl, readFrom: fetched.url, fetchedAt: now, ...form });
  } else {
    saveForm(home, selected.id, { ...meta, source: target.source, formUrl: target.pageUrl, readFrom: fetched.url, fetchedAt: now, ...parseLeverForm(fetched.text) });
  }
  return resolveForm(home, job.id, { routeId: selected.id });
}
