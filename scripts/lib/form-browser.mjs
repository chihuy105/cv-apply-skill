import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { BrowserError, createAgentBrowserCall, readString } from './discover.mjs';
import { FormStop, NUMBER_FILL_REFUSAL, guardVerdict, validateSnapshot } from './form-page.mjs';
import { REVIEW_REGIONS, captureReviewShots, captureStopShot, reviewScrollScript } from './review-shots.mjs';
import { cleanText } from './jobs.mjs';
import { isSafePdfName } from './local-cv.mjs';
import { UserError, assertSafeDirectory, assertSafeFile, assertSafeFormStorage, browserSessions } from './store.mjs';

export const FORM_PROFILE_DIR = 'form-profile';
export const FORM_UPLOAD_DIR = 'form-upload';

export const READ_SCRIPT = String.raw`(() => {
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
  const labelOf = (element) => {
    const parts = [];
    if (element.id) {
      for (const label of document.querySelectorAll('label[for="' + CSS.escape(element.id) + '"]')) parts.push(label.innerText);
    }
    const wrapping = element.closest('label');
    if (!parts.length && wrapping) parts.push(wrapping.innerText);
    const labelledBy = element.getAttribute('aria-labelledby');
    if (!parts.length && labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const node = document.getElementById(id);
        if (node) parts.push(node.innerText);
      }
    }
    if (!parts.length && element.getAttribute('aria-label')) parts.push(element.getAttribute('aria-label'));
    return clip(parts.join(' '), 2000);
  };
  const groupLabelOf = (element) => {
    const fieldset = element.closest('fieldset');
    const legend = fieldset ? Array.from(fieldset.children).find((child) => child.tagName === 'LEGEND') : null;
    return legend ? clip(legend.innerText, 2000) : '';
  };
  const isCombo = (element) => element.tagName === 'INPUT' && (element.getAttribute('role') === 'combobox' || /(^|\s)select__input(\s|$)/.test(element.className || ''));
  const anchor = document.querySelector('#first_name') || document.querySelector('input[name="email"]');
  const ashbyEmail = document.getElementById('_systemfield_email');
  const ashbyBox = ashbyEmail ? ashbyEmail.closest('.ashby-application-form-container') : null;
  const ashbyScope = ashbyEmail ? ashbyEmail.closest('form, [role="tabpanel"]') || (ashbyBox ? ashbyBox.parentElement : null) : null;
  const form = document.querySelector('form#application-form') || (anchor ? anchor.closest('form') : null) || ashbyScope;
  const controls = [];
  if (form) {
    for (const element of Array.from(form.querySelectorAll('input, select, textarea')).slice(0, 400)) {
      const type = (element.getAttribute('type') || (element.tagName === 'INPUT' ? 'text' : element.tagName.toLowerCase())).toLowerCase();
      const combobox = isCombo(element);
      let selected = [];
      let options = [];
      if (combobox) {
        const box = element.closest('[class*="select__control"]') || element.closest('[class*="select__container"]') || element.parentElement;
        const multi = box ? Array.from(box.querySelectorAll('[class*="multi-value__label"]')).map((node) => clip(node.innerText, 200)) : [];
        const single = box ? box.querySelector('[class*="single-value"]') : null;
        selected = multi.length ? multi : single ? [clip(single.innerText, 200)] : [];
      } else if (element.tagName === 'SELECT') {
        const real = Array.from(element.options).filter((option) => !option.disabled && option.value.trim() !== '');
        options = real.slice(0, 500).map((option) => clip(option.text, 200));
        selected = real.filter((option) => option.selected).map((option) => clip(option.text, 200)).filter(Boolean);
      }
      controls.push({
        tag: element.tagName.toLowerCase(),
        type,
        id: clip(element.id, 300),
        name: clip(element.getAttribute('name'), 300),
        label: labelOf(element),
        groupLabel: groupLabelOf(element),
        autocomplete: clip(element.getAttribute('autocomplete'), 60),
        required: element.required === true || element.getAttribute('aria-required') === 'true',
        visible: shown(element),
        disabled: element.disabled === true,
        ariaHidden: element.getAttribute('aria-hidden') === 'true',
        combobox,
        value: type === 'file' || combobox ? '' : clip(element.value, 4000),
        checked: element.checked === true,
        files: type === 'file' && element.files ? Array.from(element.files).slice(0, 10).map((file) => clip(file.name, 300)) : [],
        options,
        selected,
      });
    }
  }
  const hasClass = (node, name) => Boolean(node && (node.matches('.' + name) || node.querySelector('.' + name)));
  const fieldEntries = [];
  let fieldEntriesTruncated = false;
  if (form) {
    const pathNodes = Array.from(form.querySelectorAll('[data-field-path]')).filter((node) => !(node.parentElement && node.parentElement.closest('[data-field-path]')));
    fieldEntriesTruncated = pathNodes.length > 200;
    for (const node of pathNodes.slice(0, 200)) {
      const entry = node.matches('.ashby-application-form-field-entry') ? node : node.querySelector('.ashby-application-form-field-entry') || node;
      const title = entry.querySelector('.ashby-application-form-question-title');
      const description = entry.querySelector('.ashby-application-form-question-description');
      let widget = 'unknown';
      if (hasClass(entry, 'ashby-application-form-input-yesno')) widget = 'yesno';
      else if (hasClass(entry, 'ashby-application-form-input-radio-group')) widget = 'radio-group';
      else if (hasClass(entry, 'ashby-application-form-input-checkbox-group')) widget = 'checkbox-group';
      else if (hasClass(entry, 'ashby-application-form-input-file')) widget = 'file';
      else if (hasClass(entry, 'ashby-application-form-input-autocomplete')) widget = 'autocomplete';
      else if (hasClass(entry, 'ashby-application-form-input-dropdown')) widget = 'dropdown';
      else if (hasClass(entry, 'ashby-application-form-input-date')) widget = 'date';
      else if (hasClass(entry, 'ashby-application-form-input-education-entry') || hasClass(entry, 'ashby-application-form-input-education-add')) widget = 'education';
      else if (entry.querySelector('textarea')) widget = 'textarea';
      else if (entry.querySelector('input')) widget = 'text';
      const valueNode = widget === 'textarea' ? entry.querySelector('textarea') : widget === 'text' || widget === 'autocomplete' ? entry.querySelector('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="file"])') : null;
      const input = widget === 'text' ? (valueNode || entry.querySelector('input')) : null;
      let optionNodes = [];
      if (widget === 'yesno') optionNodes = Array.from(entry.querySelectorAll('.ashby-application-form-input-yesno-option'));
      else if (widget === 'radio-group') optionNodes = Array.from(entry.querySelectorAll('.ashby-application-form-input-radio-group-option-label'));
      else if (widget === 'checkbox-group') optionNodes = Array.from(entry.querySelectorAll('.ashby-application-form-input-checkbox-group-option-label'));
      const survey = node.closest('.ashby-survey-form-container');
      const sectionTitle = survey ? survey.querySelector('.ashby-application-form-section-header-title') : null;
      const fileNode = widget === 'file' ? entry.querySelector('input[type="file"]') : null;
      const choiceGroup = widget === 'radio-group' || widget === 'checkbox-group';
      const chosen = widget === 'yesno' ? optionNodes.filter((option) => option.getAttribute('aria-pressed') === 'true') : choiceGroup ? optionNodes.filter((option) => Boolean(option.control && option.control.checked)) : [];
      fieldEntries.push({
        path: clip(node.getAttribute('data-field-path'), 301),
        title: clip(title ? title.innerText : '', 2001),
        hasTitle: Boolean(title),
        titleRequired: Boolean(title && /(^|\s)_required_/.test(String(title.className || ''))),
        controlRequired: Boolean(entry.querySelector('input[required], textarea[required], select[required]')),
        description: clip(description ? description.innerText : '', 1000),
        widget,
        inputType: input ? clip((input.getAttribute('type') || 'text').toLowerCase(), 40) : '',
        options: optionNodes.slice(0, 501).map((option) => clip(option.innerText, 201)),
        optionFor: choiceGroup ? optionNodes.slice(0, 501).map((option) => clip(option.htmlFor, 300)) : [],
        selected: chosen.slice(0, 501).map((option) => clip(option.innerText, 201)),
        value: valueNode ? clip(valueNode.value, 4000) : '',
        inputId: valueNode ? clip(valueNode.id, 300) : '',
        files: fileNode && fileNode.files ? Array.from(fileNode.files).slice(0, 10).map((file) => clip(file.name, 300)) : [],
        text: widget === 'file' ? clip(entry.innerText, 1000) : '',
        busy: Array.from(entry.querySelectorAll('[role="progressbar"], [aria-busy="true"]')).some(shown),
        visible: shown(entry),
        survey: Boolean(survey),
        section: clip(sectionTitle ? sectionTitle.innerText : '', 300),
      });
    }
  }
  const menuOptions = Array.from(document.querySelectorAll('[role="option"], .dropdown-results > .dropdown-location')).filter(shown).slice(0, 500).map((node) => ({ id: clip(node.id, 300), text: clip(node.innerText, 200), selected: node.getAttribute('aria-selected') === 'true' }));
  const iframes = Array.from(document.querySelectorAll('iframe')).slice(0, 50).map((frame) => {
    const box = frame.getBoundingClientRect();
    let host = '';
    let path = '';
    let badge = Boolean(frame.closest('.grecaptcha-badge'));
    try {
      const parsed = new URL(frame.getAttribute('src') || '', location.href);
      host = parsed.hostname;
      path = parsed.pathname + parsed.hash;
      if (parsed.searchParams.get('size') === 'invisible') badge = true;
    } catch (error) {}
    return { host: clip(host, 300), path: clip(path, 300), width: Math.round(box.width), height: Math.round(box.height), visible: shown(frame), badge };
  });
  const scope = form || document.body;
  const alerts = Array.from(scope.querySelectorAll('[role="alert"], [aria-live="assertive"], .error, .error-message, .application-error, [id$="-error"]')).filter((node) => shown(node) && clip(node.innerText, 300)).slice(0, 20).map((node) => clip(node.innerText, 300));
  const sensitiveInputs = Array.from(document.querySelectorAll('input')).filter((node) => shown(node) && (node.type === 'password' || /one-time-code|current-password|new-password/.test(node.getAttribute('autocomplete') || ''))).length;
  const button = form ? form.querySelector('#btn-submit, .template-btn-submit') || form.querySelector('button[type="submit"], input[type="submit"]') : null;
  const state = (selector) => shown(document.querySelector(selector));
  const resumeGroup = document.querySelector('[aria-labelledby="upload-label-resume"]');
  const presigned = performance.getEntriesByType('resource').find((entry) => entry.name.includes('/uncacheable_attributes/presigned_fields') && entry.responseEnd > 0);
  const headings = Array.from(document.querySelectorAll('h1, h2, h3')).filter(shown).slice(0, 10).map((node) => clip(node.innerText, 300)).filter(Boolean);
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(shown).slice(0, 5).map((node) => clip(node.innerText, 1000)).filter(Boolean);
  const codeField = /security[\s_-]?code|verification[\s_-]?code|one[\s_-]?time|\botp\b|security-input|passcode/i;
  const codeInputs = Array.from(document.querySelectorAll('input')).filter((node) => shown(node) && node.type !== 'hidden' && codeField.test([node.id, node.getAttribute('name'), node.getAttribute('aria-label'), node.getAttribute('placeholder'), labelOf(node)].join(' '))).length;
  const firstShown = (selector) => Array.from(document.querySelectorAll(selector)).find((node) => shown(node) && clip(node.innerText, 300)) || null;
  const successNode = firstShown('[data-qa="msg-submit-success"], .ashby-application-form-success-container');
  const failureNode = firstShown('.ashby-application-form-failure-container, .ashby-application-form-blocked-application-container');
  const ashbyFormShown = shown(ashbyEmail) || shown(document.querySelector('button.ashby-application-form-submit-button'));
  return JSON.stringify({
    url: location.href,
    title: clip(document.title, 300),
    text: clip(document.body ? document.body.innerText : '', 20000),
    form: { found: Boolean(form), id: form ? clip(form.id, 300) : '' },
    controls,
    menuOptions,
    iframes,
    alerts,
    sensitiveInputs,
    submit: { present: Boolean(button), visible: shown(button), disabled: Boolean(button && (button.disabled || button.getAttribute('aria-disabled') === 'true')), text: button ? clip(button.innerText || button.value, 200) : '' },
    resume: { working: state('.resume-upload-working'), success: state('.resume-upload-success'), failure: state('.resume-upload-failure'), group: Boolean(resumeGroup), fieldText: clip(resumeGroup ? resumeGroup.innerText : '', 1000), uploaderReady: Boolean(presigned) && performance.now() - presigned.responseEnd >= 250 },
    headings,
    dialogs,
    codeInputs,
    confirmation: { success: Boolean(successNode), text: successNode ? clip(successNode.innerText, 300) : '', failure: Boolean(failureNode), failureText: failureNode ? clip(failureNode.innerText, 300) : '', formShown: ashbyFormShown },
    fieldEntries,
    fieldEntriesTruncated,
  });
})()`;

export function guardScript(selector, { reveal = false } = {}) {
  return String.raw`(() => {
  const selector = ${JSON.stringify(selector)};
  const reveal = ${reveal ? 'true' : 'false'};
  let nodes;
  try {
    nodes = Array.from(document.querySelectorAll(selector));
  } catch (error) {
    return JSON.stringify({ count: -1 });
  }
  if (nodes.length !== 1) return JSON.stringify({ count: nodes.length });
  const element = nodes[0];
  const clip = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const shown = (node) => {
    if (!node || !node.isConnected) return false;
    for (let current = node; current && current.nodeType === 1; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const box = node.getBoundingClientRect();
    return box.width > 2 && box.height > 2;
  };
  let moved = false;
  if (reveal && shown(element) && element.disabled !== true) {
    const up = (node) => node.parentNode || node.host || null;
    const related = (hit) => {
      for (let node = hit; node; node = up(node)) if (node === element) return true;
      for (let node = element; node; node = up(node)) if (node === hit) return true;
      const hitLabel = hit.closest ? hit.closest('label') : null;
      if (hitLabel && (hitLabel.control === element || hitLabel.contains(element))) return true;
      const ownLabel = element.closest('label');
      return Boolean(ownLabel && ownLabel.contains(hit));
    };
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const inView = x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
    const hit = inView ? document.elementFromPoint(x, y) : null;
    if (!inView || (hit && !related(hit))) {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      moved = true;
    }
  }
  const labels = [];
  if (element.id) {
    for (const label of document.querySelectorAll('label[for="' + CSS.escape(element.id) + '"]')) labels.push(label.innerText);
  }
  const wrapping = element.closest('label');
  if (wrapping) labels.push(wrapping.innerText);
  const clickable = element.closest('button, input[type="submit"], input[type="image"], [role="button"], a[href]');
  const submitLike = Boolean(element.closest('#btn-submit, .template-btn-submit, .ashby-application-form-submit-button, button[type="submit"], input[type="submit"], input[type="image"], button[form]')) || Boolean(clickable && clickable.tagName === 'BUTTON' && (clickable.getAttribute('type') || 'submit').toLowerCase() === 'submit') || Boolean(clickable && clickable.tagName === 'A');
  const reactSelectPart = element.getAttribute('role') === 'option' || element.getAttribute('role') === 'combobox' || /(^|\s)select__input(\s|$)/.test(element.className || '') || Boolean(element.closest('[class*="select__control"]'));
  const locationField = element.closest('.application-field');
  const locationOption = element.matches('.dropdown-results > .dropdown-location') && Boolean(locationField && locationField.querySelector('input.location-input'));
  const pathOf = (start) => {
    let found = null;
    for (let current = start ? start.closest('[data-field-path]') : null; current; current = current.parentElement ? current.parentElement.closest('[data-field-path]') : null) found = current;
    return found ? clip(found.getAttribute('data-field-path'), 300) : '';
  };
  const control = element.tagName === 'LABEL' ? element.control : null;
  return JSON.stringify({
    count: 1,
    tag: element.tagName.toLowerCase(),
    type: clip(element.getAttribute('type'), 40).toLowerCase(),
    id: clip(element.id, 300),
    name: clip(element.getAttribute('name'), 300),
    autocomplete: clip(element.getAttribute('autocomplete'), 60).toLowerCase(),
    ariaLabel: clip(element.getAttribute('aria-label'), 300),
    label: clip(labels.join(' '), 600),
    text: element.tagName === 'SELECT' ? '' : clip(element.innerText || element.value, 200),
    role: clip(element.getAttribute('role'), 40),
    multiline: element.tagName === 'TEXTAREA',
    submitLike,
    reactSelectPart,
    locationOption,
    typeAttr: element.hasAttribute('type') ? clip(element.getAttribute('type'), 40).toLowerCase() : null,
    yesnoOption: element.matches('.ashby-application-form-input-yesno-option'),
    inYesno: Boolean(element.closest('.ashby-application-form-input-yesno')),
    dataOption: clip(element.getAttribute('data-option'), 40).toLowerCase(),
    formOwner: Boolean(element.form),
    formAttr: element.hasAttribute('form'),
    inSubmitArea: Boolean(element.closest('a[href], #btn-submit, .template-btn-submit, .ashby-application-form-submit-button, input[type="submit"], input[type="image"]')),
    fieldPath: pathOf(element),
    optionLabel: element.matches('.ashby-application-form-input-radio-group-option-label, .ashby-application-form-input-checkbox-group-option-label'),
    controlType: control ? clip(control.getAttribute('type'), 40).toLowerCase() : '',
    controlFieldPath: control ? pathOf(control) : '',
    controlDisabled: Boolean(control && control.disabled),
    interactiveChild: Boolean(element.querySelector('a[href], button, input[type="submit"], input[type="image"], [role="button"]')),
    visible: shown(element),
    disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
    moved,
  });
})()`;
}

export function checkedPdfBytes(home, pdf) {
  if (!pdf || typeof pdf.file !== 'string' || typeof pdf.sha256 !== 'string' || !isSafePdfName(pdf.name)) {
    throw new FormStop('upload', 'The CV PDF changed since the apply plan was prepared; run apply prepare again.');
  }
  let base;
  let path;
  try {
    base = realpathSync(join(home, 'pdfs'));
    path = realpathSync(join(home, pdf.file));
  } catch {
    throw new FormStop('upload', 'The CV PDF changed since the apply plan was prepared; run apply prepare again.');
  }
  if (!path.startsWith(base + sep)) {
    throw new FormStop('upload', 'The CV PDF changed since the apply plan was prepared; run apply prepare again.');
  }
  const bytes = readFileSync(path);
  if (createHash('sha256').update(bytes).digest('hex') !== pdf.sha256) {
    throw new FormStop('upload', 'The CV PDF changed since the apply plan was prepared; run apply prepare again.');
  }
  return bytes;
}

export function stagePdf(dir, name, bytes, options = {}) {
  if (!isSafePdfName(name)) {
    throw new UserError('Refusing unsafe staged CV PDF filename.');
  }
  const resolvedDir = resolve(dir);
  const { realPath: parentReal } = assertSafeDirectory(dirname(resolvedDir), {
    label: 'upload staging parent directory',
    expectedUid: options.expectedUid,
  });
  let dirExists = false;
  try {
    lstatSync(resolvedDir, { bigint: true });
    dirExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not inspect upload staging directory ${resolvedDir}: ${err.message}`);
    }
  }
  if (dirExists) {
    assertSafeDirectory(resolvedDir, {
      label: 'upload staging directory',
      parentRealPath: parentReal,
      expectedUid: options.expectedUid,
    });
  }
  rmSync(resolvedDir, { recursive: true, force: true });
  mkdirSync(resolvedDir, { mode: 0o700 });
  chmodSync(resolvedDir, 0o700);
  const { realPath: dirReal } = assertSafeDirectory(resolvedDir, {
    label: 'upload staging directory',
    parentRealPath: parentReal,
    expectedUid: options.expectedUid,
  });
  const staged = join(dir, name);
  writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
  assertSafeFile(staged, {
    label: 'staged PDF file',
    parentRealPath: dirReal,
    expectedUid: options.expectedUid,
  });
  return staged;
}

const COVERED = / is covered by (<[^>]*>)/;

export const MAX_TRACE_CALLS = 2000;
const TARGET_CALLS = new Set(['fill', 'click', 'check', 'uncheck', 'select', 'focus', 'upload']);

function pageOf(value) {
  try {
    const parsed = new URL(String(value));
    return `${parsed.origin}${parsed.pathname}`.slice(0, 300);
  } catch {
    return '';
  }
}

export function scrubBrowserText(message, secrets = [], { maxLen = 600 } = {}) {
  let text = String(message ?? '');
  const ordered = [...new Set(secrets.filter((secret) => typeof secret === 'string' && secret.length > 0))].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    text = text.split(secret).join('<redacted>');
  }
  return text.replace(/(https?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/g, '$1').slice(0, maxLen);
}

export function fillScript(selector, value) {
  return String.raw`(() => {
  const selector = ${JSON.stringify(selector)};
  const value = ${JSON.stringify(String(value ?? ''))};
  let els;
  try {
    els = Array.from(document.querySelectorAll(selector));
  } catch {
    return JSON.stringify({ ok: false, reason: 'missing', count: -1 });
  }
  if (els.length !== 1) return JSON.stringify({ ok: false, reason: 'missing', count: els.length });
  const el = els[0];
  const tag = (el.tagName || '').toLowerCase();
  const editable = el.isContentEditable === true;
  if (tag !== 'input' && tag !== 'textarea' && !editable) {
    return JSON.stringify({ ok: false, reason: 'not-fillable' });
  }
  if (el.disabled === true || el.readOnly === true || el.getAttribute('aria-disabled') === 'true') {
    return JSON.stringify({ ok: false, reason: 'disabled' });
  }
  el.focus();
  if (editable && tag !== 'input' && tag !== 'textarea') {
    el.textContent = value;
  } else {
    const prev = el.value;
    if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
      el._valueTracker.setValue(prev);
    }
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }
  let inputEvent;
  try {
    inputEvent = new InputEvent('input', { bubbles: true, cancelable: true, data: value, inputType: 'insertText' });
  } catch {
    inputEvent = new Event('input', { bubbles: true });
  }
  el.dispatchEvent(inputEvent);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return JSON.stringify({ ok: true });
})()`;
}

export function selectScript(selector, label) {
  return String.raw`(() => {
  const selector = ${JSON.stringify(selector)};
  const label = ${JSON.stringify(String(label ?? ''))};
  let els;
  try {
    els = Array.from(document.querySelectorAll(selector));
  } catch {
    return JSON.stringify({ ok: false, reason: 'missing', count: -1 });
  }
  if (els.length !== 1) return JSON.stringify({ ok: false, reason: 'missing', count: els.length });
  const el = els[0];
  if ((el.tagName || '').toLowerCase() !== 'select') {
    return JSON.stringify({ ok: false, reason: 'not-select' });
  }
  if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
    return JSON.stringify({ ok: false, reason: 'disabled' });
  }
  const opts = Array.from(el.options);
  const trimmed = label.trim();
  const norm = (s) => String(s ?? '').trim();
  let matched = opts.find((o) => norm(o.textContent) === trimmed || norm(o.label) === trimmed);
  if (!matched) {
    const lower = trimmed.toLowerCase();
    matched = opts.find((o) => norm(o.textContent).toLowerCase() === lower || norm(o.label).toLowerCase() === lower);
  }
  if (!matched) {
    matched = opts.find((o) => o.value === label);
  }
  if (!matched || matched.disabled === true) {
    return JSON.stringify({ ok: false, reason: 'no-option' });
  }
  el.focus();
  const prev = el.value;
  if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
    el._valueTracker.setValue(prev);
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(el, matched.value);
  else el.value = matched.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return JSON.stringify({ ok: true });
})()`;
}

function scrub(message, secrets) {
  return scrubBrowserText(message, secrets, { maxLen: 300 });
}

function traceEntryOf(name, args) {
  if (TARGET_CALLS.has(name)) return { call: name, target: String(args[1] ?? '').slice(0, 300) };
  if (name === 'press') return { call: name, key: String(args[1] ?? '').slice(0, 40) };
  if (name === 'wait') return { call: name, waitMs: Number(args[1]) };
  if (name === 'open') return { call: name, url: pageOf(args[1]) };
  return { call: name };
}

function coveredStop(err) {
  if (!(err instanceof BrowserError)) return null;
  const coveredBy = typeof err.coveredBy === 'string' && err.coveredBy
    ? err.coveredBy
    : COVERED.exec(err.message)?.[1] ?? null;
  if (!coveredBy) return null;
  return new FormStop('covered', "Something on the job's page covers a part of the form cv-apply needs to use, even after cv-apply moved it to the middle of the window.", { pageText: cleanText(coveredBy).slice(0, 120) });
}

export function createFormBrowser({ bin = 'agent-browser', home, page, pdf = null, timeouts = {}, spawn, afterSubmit = false, session = browserSessions(home).form, headed = true, clock = Date.now, expectedUid }) {
  const profileDir = join(home, FORM_PROFILE_DIR);
  const uploadDir = join(home, FORM_UPLOAD_DIR);
  function verifyStorage() {
    return assertSafeFormStorage(home, { expectedUid });
  }
  verifyStorage();
  const { call: rawCall, limits } = createAgentBrowserCall({
    bin,
    session,
    profileDir,
    headed,
    timeouts,
    ...(spawn ? { spawn } : {}),
  });

  const started = clock();
  const calls = [];
  let dropped = 0;
  let last = null;

  function call(name, args, options) {
    verifyStorage();
    const at = clock();
    const traceName = options?.traceCall ?? name;
    const traceArgs = options?.traceTarget !== undefined ? [args[0], options.traceTarget] : args;
    const entry = { at: at - started, ...traceEntryOf(traceName, traceArgs) };
    calls.push(entry);
    if (calls.length > MAX_TRACE_CALLS) {
      calls.shift();
      dropped += 1;
    }
    last = entry;
    try {
      const data = rawCall(name, args, options);
      entry.ms = clock() - at;
      return data;
    } catch (err) {
      entry.ms = clock() - at;
      const secrets = [...(options?.secrets ?? []), ...args.slice(2), ...(name === 'screenshot' ? [args[1]] : []), home];
      entry.error = scrub(err?.message ?? err, secrets);
      if (err instanceof BrowserError) {
        const wrapped = new BrowserError(scrubBrowserText(err.message, secrets), { cause: err });
        if (typeof err.coveredBy === 'string' && err.coveredBy) {
          Object.defineProperty(wrapped, 'coveredBy', { value: scrubBrowserText(err.coveredBy, secrets), enumerable: false });
        }
        throw wrapped;
      }
      throw err;
    }
  }

  let submitted = afterSubmit === true;
  let clicked = false;

  function assertWritable(action) {
    if (submitted) {
      throw new FormStop('refused', `cv-apply refused to ${action}: the application was already submitted, so cv-apply changes nothing on the page.`);
    }
  }

  function checkHost() {
    const hostReason = submitted ? page.checkSubmitted(api.url()) : page.check(api.url());
    if (hostReason !== null) throw new FormStop('host', hostReason);
  }

  function guard(selector, action, { text = '', reveal = false } = {}) {
    checkHost();
    let info;
    try {
      info = JSON.parse(readString(call('eval', ['eval', '--stdin'], { input: guardScript(selector, { reveal }), timeout: limits.eval }), 'result'));
    } catch {
      if (last) last.call = 'guard';
      throw new FormStop('error', 'cv-apply could not inspect the target element.');
    }
    const entry = last;
    const count = Number.isInteger(info?.count) ? info.count : null;
    entry.call = 'guard';
    entry.guard = {
      action,
      target: String(selector).slice(0, 300),
      count,
      tag: typeof info?.tag === 'string' ? info.tag.slice(0, 40) : '',
      role: typeof info?.role === 'string' ? info.role.slice(0, 40) : '',
      visible: info?.visible === true,
      moved: info?.moved === true,
    };
    const verdict = guardVerdict(info, action, { text });
    if (verdict !== null) {
      entry.refused = verdict.slice(0, 300);
      throw new FormStop('refused', verdict, { targetCount: count, ...(verdict === NUMBER_FILL_REFUSAL ? { numberInput: true } : {}) });
    }
  }

  function act(name, args) {
    try {
      call(name, args);
    } catch (err) {
      throw coveredStop(err) ?? err;
    }
  }

  function runEvalAction(traceCall, selector, script, secrets, { checkCovered = true } = {}) {
    let raw;
    try {
      raw = call('eval', ['eval', '--stdin'], {
        input: script,
        timeout: limits.eval,
        traceCall,
        traceTarget: selector,
        secrets,
      });
    } catch (err) {
      if (checkCovered) throw coveredStop(err) ?? err;
      throw err;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(readString(raw, 'result'));
    } catch {
      const msg = scrubBrowserText(`agent-browser ${traceCall} returned invalid result`, [...secrets, home]);
      if (last) last.error = scrub(msg, [...secrets, home]);
      throw new BrowserError(msg);
    }
    if (!parsed || parsed.ok !== true) {
      const reason = typeof parsed?.reason === 'string' ? parsed.reason : 'failed';
      const msg = scrubBrowserText(`agent-browser ${traceCall} failed: ${reason}`, [...secrets, home]);
      if (last) last.error = scrub(msg, [...secrets, home]);
      throw new BrowserError(msg);
    }
  }

  const api = {
    resetProfile() {
      const { homeReal } = verifyStorage();
      api.close();
      verifyStorage();
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(uploadDir, { recursive: true, force: true });
      mkdirSync(profileDir, { mode: 0o700 });
      chmodSync(profileDir, 0o700);
      assertSafeDirectory(profileDir, {
        label: 'form browser profile directory',
        parentRealPath: homeReal,
        expectedUid,
      });
    },
    close() {
      try {
        call('close', ['close'], { timeout: limits.close });
      } catch (err) {
        if (err instanceof UserError) throw err;
      }
    },
    removeProfile() {
      verifyStorage();
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(uploadDir, { recursive: true, force: true });
    },
    open() {
      assertWritable('open');
      call('open', ['open', page.url], { timeout: limits.open });
    },
    url() {
      const url = readString(call('get url', ['get', 'url']), 'url');
      if (last) last.url = pageOf(url);
      return url;
    },
    read() {
      let parsed;
      try {
        parsed = JSON.parse(readString(call('eval', ['eval', '--stdin'], { input: READ_SCRIPT, timeout: limits.eval }), 'result'));
      } catch {
        if (last) last.call = 'read';
        throw new FormStop('error', 'cv-apply could not read the form page.');
      }
      const entry = last;
      const snapshot = validateSnapshot(parsed);
      entry.call = 'read';
      entry.read = {
        url: pageOf(snapshot.url),
        controls: snapshot.controls.length,
        fieldEntries: snapshot.fieldEntries.length,
        alerts: snapshot.alerts.length,
        menuOptionCount: snapshot.menuOptions.length,
        menuOptions: snapshot.menuOptions.slice(0, 20).map((option) => option.id),
      };
      return snapshot;
    },
    fill(selector, text) {
      assertWritable('fill');
      guard(selector, 'fill', { text, reveal: true });
      runEvalAction('fill', selector, fillScript(selector, text), [String(text ?? '')]);
    },
    search(selector, text) {
      assertWritable('fill');
      guard(selector, 'fill', { text, reveal: true });
      runEvalAction('fill', selector, fillScript(selector, text), [String(text ?? '')]);
      act('focus', ['focus', selector]);
      act('press', ['press', 'End']);
    },
    check(selector) {
      assertWritable('check');
      guard(selector, 'check', { reveal: true });
      act('check', ['check', selector]);
    },
    uncheck(selector) {
      assertWritable('uncheck');
      guard(selector, 'uncheck', { reveal: true });
      act('uncheck', ['uncheck', selector]);
    },
    select(selector, label) {
      assertWritable('select');
      guard(selector, 'select');
      runEvalAction('select', selector, selectScript(selector, label), [String(label ?? '')], { checkCovered: false });
    },
    click(selector) {
      assertWritable('click');
      guard(selector, 'click', { reveal: true });
      act('click', ['click', selector]);
    },
    press(selector, label) {
      assertWritable('press');
      guard(selector, 'press', { text: label, reveal: true });
      act('click', ['click', selector]);
    },
    pick(selector, label) {
      assertWritable('pick');
      guard(selector, 'pick', { text: label, reveal: true });
      act('click', ['click', selector]);
    },
    upload(selector) {
      assertWritable('upload');
      if (selector !== page.resumeSelector) {
        throw new FormStop('upload', "cv-apply uploads the CV only into the form's resume field.");
      }
      const bytes = checkedPdfBytes(home, pdf);
      guard(selector, 'upload');
      call('upload', ['upload', selector, stagePdf(uploadDir, pdf.name, bytes, { expectedUid })]);
    },
    checkSubmit() {
      assertWritable('submit');
      guard(page.submitSelector, 'submit');
    },
    submit() {
      assertWritable('submit');
      guard(page.submitSelector, 'submit', { reveal: true });
      submitted = true;
      clicked = true;
      try {
        call('click', ['click', page.submitSelector]);
      } catch (err) {
        const stop = coveredStop(err);
        if (stop === null) throw err;
        submitted = false;
        clicked = false;
        throw stop;
      }
    },
    wasClicked() {
      return clicked;
    },
    trace() {
      return { truncated: dropped > 0, dropped, calls: structuredClone(calls) };
    },
    screenshot(path) {
      checkHost();
      call('screenshot', ['screenshot', path]);
      if (existsSync(path)) chmodSync(path, 0o600);
    },
    reviewShots(dir) {
      checkHost();
      return captureReviewShots({
        measure(top) {
          try {
            return JSON.parse(readString(call('eval', ['eval', '--stdin'], { input: reviewScrollScript(REVIEW_REGIONS[page.source], top), timeout: limits.eval }), 'result'));
          } catch {
            return null;
          }
        },
        shoot(path) {
          call('screenshot', ['screenshot', path]);
        },
        checkUrl(url) {
          const reason = page.check(String(url ?? ''));
          if (reason !== null) throw new FormStop('host', reason);
        },
      }, dir);
    },
    stopShot(dir) {
      return captureStopShot({
        shoot(path) {
          checkHost();
          call('screenshot', ['screenshot', path]);
        },
      }, dir);
    },
    wait(ms) {
      call('wait', ['wait', String(ms)], { timeout: ms + limits.other });
    },
  };

  return api;
}
