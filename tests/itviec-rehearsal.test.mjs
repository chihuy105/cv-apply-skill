import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { bindApplicationsAccount, selectJobs } from '../scripts/lib/applications.mjs';
import {
  DIALOG_OUTLINE_FILE,
  listPending,
  submissionDir,
  writePrivateJson,
} from '../scripts/lib/apply.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import {
  applyItviecAttended,
  checkPendingItviecAttended,
  generateItviecApprovalKeyPair,
  ITVIEC_APPLY_MARKERS,
  ITVIEC_APPLY_REQUIRED_TOOLS,
  runItviecApplyHook,
  runItviecPendingCheckHook,
  runSupervisorProcess,
  signItviecAutoDecision,
} from '../scripts/lib/itviec-apply.mjs';
import {
  ITVIEC_UNATTENDED_OUTCOME_FILE,
  ITVIEC_UNATTENDED_SESSION_FILE,
  abortItviecUnattended,
  approveItviecUnattended,
  readItviecUnattendedReview,
  runUnattendedSupervisorProcess,
  startItviecUnattended,
} from '../scripts/lib/itviec-unattended.mjs';
import { addManualJob } from '../scripts/lib/manual.mjs';
import { answerQuestion, questionIdFor, saveForm } from '../scripts/lib/questions.mjs';
import {
  enableItviecUnattended,
  enableSource,
  setApplicant,
  setDailyCap,
  upsertProfile,
  useOwnPdf,
} from '../scripts/lib/settings.mjs';
import { initHome, readDocument, readOptionalDocument, updateDocument } from '../scripts/lib/store.mjs';

const AGENT_BROWSER_TIMEOUT_MS = 20000;
const SLUG = 'backend-developer-geointegrate-1234';
const JOB_PATH = `/it-jobs/${SLUG}`;
const APPLY_PATH = `/job/${SLUG}/job_applications/new`;
const SUBMIT_PATH = `/job/${SLUG}/job_applications`;
const SUCCESS_PATH = `/job/${SLUG}/job_applications/success`;
const UNCLEAR_PATH = `/job/${SLUG}/job_applications/confirmation`;
const UNKNOWN_AFTER_SUBMIT_PATH = '/job-apply/thanks/987654?token=secret';
const THANKYOU_SAME_JOB_PATH = `/thankyou/${SLUG}`;
const THANKYOU_OTHER_JOB_PATH = '/thankyou/other-role-9999';

const LONG_EMPLOYER_QUESTION =
  'Please describe your hands-on experience designing distributed microservices, PostgreSQL performance tuning, event-driven message brokers, automated regression testing, CI/CD release pipelines, and production observability dashboards across high-throughput backend systems in enterprise environments.';
const POLICY_NOTICE_SENTENCE =
  'By clicking Send my CV, you confirm that your application details will be shared with GeoIntegrate under the ITviec Terms & Conditions and Privacy Policy.';

const WORK_LOCATIONS = [
  'Ho Chi Minh',
  'Ha Noi',
  'Da Nang',
  'Can Tho',
  'Hai Phong',
  'Binh Duong',
  'Dong Nai',
  ...Array.from({ length: 57 }, (_, i) => `Province ${i + 8}`),
];

const JOB_EXPERTISES = [
  'Backend Developer',
  'Frontend Developer',
  'Fullstack Developer',
  'DevOps Engineer',
  'Data Engineer',
  ...Array.from({ length: 92 }, (_, i) => `Expertise Role ${i + 6}`),
];

const FOREIGN_LANGUAGES = [
  'English',
  'Japanese',
  'Korean',
  'Chinese',
  'French',
  'German',
  'Spanish',
  'Thai',
  'Vietnamese',
];

const LANGUAGE_LEVELS = ['Basic', 'Intermediate', 'Advanced', 'Fluent'];

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseMultipartFormData(contentType, bodyBuffer) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ''));
  if (!match) return { fields: {}, files: [] };
  const boundary = match[1] || match[2];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const crlfCrlf = Buffer.from('\r\n\r\n');
  const fields = {};
  const files = [];

  let cursor = bodyBuffer.indexOf(boundaryBuf);
  while (cursor !== -1) {
    const partStart = cursor + boundaryBuf.length;
    if (bodyBuffer.slice(partStart, partStart + 2).equals(Buffer.from('--'))) break;
    const headerStart =
      bodyBuffer.slice(partStart, partStart + 2).equals(Buffer.from('\r\n'))
        ? partStart + 2
        : partStart;
    const headerEnd = bodyBuffer.indexOf(crlfCrlf, headerStart);
    if (headerEnd === -1) break;
    const nextBoundary = bodyBuffer.indexOf(boundaryBuf, headerEnd + 4);
    if (nextBoundary === -1) break;

    let valueEnd = nextBoundary;
    if (bodyBuffer.slice(valueEnd - 2, valueEnd).equals(Buffer.from('\r\n'))) {
      valueEnd -= 2;
    }

    const headerStr = bodyBuffer.slice(headerStart, headerEnd).toString('utf8');
    const bodySlice = bodyBuffer.slice(headerEnd + 4, valueEnd);
    const nameMatch = /\bname="([^"]+)"/i.exec(headerStr);
    const fileMatch = /\bfilename="([^"]*)"/i.exec(headerStr);
    if (nameMatch) {
      const name = nameMatch[1];
      if (fileMatch) {
        files.push({
          fieldName: name,
          fileName: fileMatch[1],
          bytes: Buffer.from(bodySlice),
        });
      } else {
        const val = bodySlice.toString('utf8');
        if (Object.prototype.hasOwnProperty.call(fields, name)) {
          if (Array.isArray(fields[name])) fields[name].push(val);
          else fields[name] = [fields[name], val];
        } else {
          fields[name] = val;
        }
      }
    }
    cursor = nextBoundary;
  }
  return { fields, files };
}

function buildJobPageHtml(jobPageState = 'default') {
  if (jobPageState === 'wall-signin') {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Sign in | ITviec</title>
</head>
<body>
  <main>
    <h1>Sign in</h1>
    <form><input type="password" name="password"></form>
  </main>
</body>
</html>`;
  }
  const badgeDate = jobPageState === 'confirmed-today' || jobPageState === 'confirmed-today-with-apply'
    ? '27/12/2026'
    : jobPageState === 'old-date'
      ? '26/12/2026'
      : null;
  const headerBadge = badgeDate
    ? `<div class="bg-light-success-color ip-2 d-flex align-items-center border-radius-normal"><div class="text-it-black">\n<span>Applied</span>\n<span>${badgeDate}</span>\n</div></div>`
    : '';
  const applyLink = jobPageState === 'default' || jobPageState === 'confirmed-today-with-apply'
    ? `<a id="apply-now-link" href="${APPLY_PATH}">Apply Now</a>`
    : '';
  const similarJobs = jobPageState === 'similar-job-mark'
    ? `<section class="similar-jobs"><h2>Similar Jobs</h2><div class="job-card"><a href="/it-jobs/other-role-9999">Other Role</a><span>Applied 27/12/2026</span></div></section>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Backend Developer (NodeJS, PostgreSQL) - GeoIntegrate | ITviec</title>
</head>
<body>
  <header><nav><a href="/">ITviec</a></nav></header>
  <main>
    <section>
      <div class="imt-8 ipb-3 ipx-5 bg-it-white text-rich-grey w-100 position-sticky job-show-header">
        <div class="job-header-info">
          <h1 class="ipt-xl-6 text-it-black">Backend Developer (NodeJS, PostgreSQL)</h1>
          <p>GeoIntegrate · Ho Chi Minh</p>
        </div>
        <div class="job-actions">
          ${headerBadge}
          ${applyLink}
        </div>
      </div>
      <div class="job-description">
        <h2>Job Description</h2>
        <p>Build reliable APIs and distributed services.</p>
      </div>
      ${similarJobs}
    </section>
  </main>
</body>
</html>`;
}

function buildApplyFormHtml(scenario = 'happy') {
  const presetPhone = scenario === 'phone-mismatch' ? '0911111111' : '0900000001';
  const desyncMode = scenario === 'combobox-desync';
  const includeConsentCheckbox = scenario === 'consent-checkbox';
  const includeExtraVisibleFileForm = scenario === 'extra-visible-form';
  const unclearConfirmation = scenario === 'unclear-confirmation';

  const locationOptionsHtml = WORK_LOCATIONS.map(
    (loc) =>
      `<option value="${escapeHtml(loc)}"${loc === 'Ho Chi Minh' ? ' selected' : ''}>${escapeHtml(loc)}</option>`,
  ).join('');
  const expertiseOptionsHtml = [
    '<option value="">Select job expertise</option>',
    ...JOB_EXPERTISES.map(
      (exp) =>
        `<option value="${escapeHtml(exp)}"${exp === 'Backend Developer' ? ' selected' : ''}>${escapeHtml(exp)}</option>`,
    ),
  ].join('');
  const langOptionsHtml = [
    '<option value="">Search language</option>',
    ...FOREIGN_LANGUAGES.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`),
  ].join('');
  const levelOptionsHtml = [
    '<option value="">Select level</option>',
    ...LANGUAGE_LEVELS.map((lvl) => `<option value="${escapeHtml(lvl)}">${escapeHtml(lvl)}</option>`),
  ].join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Apply for Backend Developer (NodeJS, PostgreSQL) | ITviec</title>
  <style>
    body { font-family: sans-serif; max-width: 780px; margin: 24px auto; padding: 0 16px; }
    .d-none { display: none; }
    .hidden-feedback { display: none; }
    .sr-radio { position: absolute; opacity: 0; width: 1px; height: 1px; }
    .cv-choice-card { display: block; border: 1px solid #d0d7de; padding: 12px; margin-bottom: 10px; border-radius: 6px; cursor: pointer; }
    .ts-hidden-select { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
    .ts-wrapper { position: relative; border: 1px solid #d0d7de; border-radius: 6px; padding: 6px 8px; margin-top: 4px; background: #fff; }
    .ts-control { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-height: 28px; }
    .ts-control .item { display: inline-flex; align-items: center; gap: 4px; background: #eef2ff; padding: 2px 8px; border-radius: 4px; font-size: 13px; }
    .ts-control .item .remove { cursor: pointer; text-decoration: none; color: #555; }
    .ts-control input[role="combobox"] { border: 0; outline: none; flex: 1; min-width: 140px; font-size: 14px; }
    .ts-dropdown { display: none; border: 1px solid #d0d7de; margin-top: 4px; max-height: 180px; overflow-y: auto; background: #fff; }
    .ts-dropdown.open { display: block; }
    .ts-dropdown .option { padding: 6px 10px; cursor: pointer; }
    .ts-dropdown .option:hover { background: #f3f4f6; }
    .field-block { margin-bottom: 16px; }
  </style>
</head>
<body>
  <header><nav><a href="/">ITviec</a></nav></header>
  <main>
    <div id="feedback-container" class="hidden-feedback">
      <form id="feedbacks-form" action="/feedbacks" method="post" enctype="multipart/form-data">
        <input type="file" name="feedback[screenshot_1]">
        <input type="file" name="feedback[screenshot_2]">
      </form>
    </div>

    ${
      includeExtraVisibleFileForm
        ? `<form id="extra-visible-upload-form" action="/profile/portfolio" method="post" enctype="multipart/form-data">
             <label for="extra-portfolio-file">Extra attachment</label>
             <input id="extra-portfolio-file" type="file" name="portfolio_file">
           </form>`
        : ''
    }

    <h1>Backend Developer (NodeJS, PostgreSQL) at GeoIntegrate</h1>
    <div id="form-error-banner" role="alert" style="display:none; color:#b91c1c;"></div>

    <form id="job-application-form" method="post" action="${SUBMIT_PATH}" enctype="multipart/form-data" novalidate>
      <input type="hidden" name="authenticity_token" value="csrf-rehearsal-token">
      <input type="hidden" name="last_cv" value="Existing_Stored_CV.pdf">
      <input type="hidden" name="job_application[cv_id]" value="987654">

      <fieldset class="field-block">
        <legend>CV upload option*</legend>
        <label class="cv-choice-card" for="select_cv_current">
          <input class="sr-radio" type="radio" id="select_cv_current" name="selectCVRadio" value="on" checked>
          <span>Use your current CV</span>
          (<a id="cv-trap-link" href="/profile/cv-preview">Existing_Stored_CV.pdf</a>)
        </label>

        <label class="cv-choice-card" for="select_cv_upload_new">
          <input class="sr-radio" type="radio" id="select_cv_upload_new" name="selectCVRadio" value="on">
          <span>Upload a new CV</span>
          <label for="job_application_cv_local">Choose file</label>
          <div id="cv-filename-display">No file chosen</div>
          <input class="d-none ignore" type="file" id="job_application_cv_local" name="job_application[cv_local]" accept=".pdf" required>
        </label>
      </fieldset>

      <div class="field-block">
        <label for="job_application_fullname">Full name *</label>
        <input type="text" id="job_application_fullname" name="job_application[fullname]" value="Đặng Minh Tuấn" required>
      </div>

      <div class="field-block">
        <label for="phone_number">Phone number *</label>
        <input type="tel" id="phone_number" name="phone_number" value="${escapeHtml(presetPhone)}" data-rule-number="true" required>
      </div>

      <div class="field-block" id="locations-field-wrap">
        <select id="preferred_work_locations" name="preferred_work_locations[]" multiple required class="ts-hidden-select" data-rule-required="true">
          ${locationOptionsHtml}
        </select>
        <div class="ts-wrapper" data-for-select="preferred_work_locations">
          <div class="ts-control">
            <div class="item" data-value="Ho Chi Minh">Ho Chi Minh <a href="javascript:void(0)" class="remove" tabindex="-1">×</a></div>
            <input role="combobox" aria-autocomplete="list" aria-expanded="false" placeholder="Preferred work location" autocomplete="off">
          </div>
          <div class="ts-dropdown" role="listbox">
            ${WORK_LOCATIONS.map((loc) => `<div class="option" role="option" data-value="${escapeHtml(loc)}">${escapeHtml(loc)}</div>`).join('')}
          </div>
        </div>
      </div>

      <div class="field-block" id="expertise-field-wrap">
        <select id="job_expertise_id" name="job_expertise_id" required class="ts-hidden-select" data-rule-required="true">
          ${expertiseOptionsHtml}
        </select>
        <div class="ts-wrapper" data-for-select="job_expertise_id">
          <div class="ts-control">
            <div class="item" data-value="Backend Developer">Backend Developer</div>
            <input role="combobox" aria-autocomplete="list" aria-expanded="false" placeholder="Job expertise" autocomplete="off">
          </div>
          <div class="ts-dropdown" role="listbox">
            ${JOB_EXPERTISES.map((exp) => `<div class="option" role="option" data-value="${escapeHtml(exp)}">${escapeHtml(exp)}</div>`).join('')}
          </div>
        </div>
      </div>

      <div class="field-block">
        <label>
          <input type="checkbox" id="no_foreign_language" name="no_foreign_language" value="1">
          No foreign languages
        </label>
      </div>

      <div class="field-block" id="language-row-0">
        <div class="lang-pair">
          <select id="languages_0_language" name="languages[0][language]" required class="ts-hidden-select" data-rule-required="true">
            ${langOptionsHtml}
          </select>
          <div class="ts-wrapper" data-for-select="languages_0_language">
            <div class="ts-control">
              <input role="combobox" aria-autocomplete="list" aria-expanded="false" placeholder="Search language" autocomplete="off">
            </div>
            <div class="ts-dropdown" role="listbox">
              ${FOREIGN_LANGUAGES.map((l) => `<div class="option" role="option" data-value="${escapeHtml(l)}">${escapeHtml(l)}</div>`).join('')}
            </div>
          </div>

          <select id="languages_0_level" name="languages[0][level]" required class="ts-hidden-select" data-rule-required="true">
            ${levelOptionsHtml}
          </select>
          <div class="ts-wrapper" data-for-select="languages_0_level">
            <div class="ts-control">
              ${desyncMode ? '<div class="item" data-value="Fluent">Fluent</div>' : ''}
              <input role="combobox" aria-autocomplete="list" aria-expanded="false" placeholder="Select level" autocomplete="off">
            </div>
            <div class="ts-dropdown" role="listbox">
              ${LANGUAGE_LEVELS.map((lvl) => `<div class="option" role="option" data-value="${escapeHtml(lvl)}">${escapeHtml(lvl)}</div>`).join('')}
            </div>
          </div>
          <button type="button" class="remove-language-btn">Remove language</button>
        </div>
      </div>

      <div class="field-block">
        <label for="job_application_advantages">${escapeHtml(LONG_EMPLOYER_QUESTION)}</label>
        <textarea id="job_application_advantages" name="job_application[advantages]" data-rule-maxlength="500" rows="4"></textarea>
      </div>

      ${
        includeConsentCheckbox
          ? `<div class="field-block">
               <label for="consent_marketing_terms">
                 <input type="checkbox" id="consent_marketing_terms" name="consent_marketing_terms" value="1">
                 I agree to the ITviec terms and consent to employer data processing
               </label>
             </div>`
          : ''
      }

      <p id="apply-policy-notice">${escapeHtml(POLICY_NOTICE_SENTENCE)}</p>
      <button type="submit" id="send-my-cv-btn" data-disable-with="Sending...">Send my CV</button>
    </form>
  </main>

  <script>
    (function () {
      window.__cvLabelLinkClicked = false;
      const trapLink = document.getElementById('cv-trap-link');
      trapLink.addEventListener('click', function (ev) {
        ev.preventDefault();
        window.__cvLabelLinkClicked = true;
      });

      const radioCurrent = document.getElementById('select_cv_current');
      const radioUploadNew = document.getElementById('select_cv_upload_new');
      const cvInput = document.getElementById('job_application_cv_local');
      const cvFilenameDisplay = document.getElementById('cv-filename-display');

      function syncCvChoice() {
        if (radioUploadNew.checked) {
          cvInput.classList.remove('ignore');
        } else {
          cvInput.classList.add('ignore');
        }
      }
      radioCurrent.addEventListener('change', syncCvChoice);
      radioUploadNew.addEventListener('change', syncCvChoice);
      radioUploadNew.addEventListener('click', syncCvChoice);

      cvInput.addEventListener('change', function () {
        const f = cvInput.files && cvInput.files[0];
        cvInput.classList.remove('ignore');
        cvFilenameDisplay.textContent = f ? f.name : 'No file chosen';
      });

      function syncWrapperFromSelect(selectEl, wrapper) {
        const ctrl = wrapper.querySelector('.ts-control');
        const input = ctrl.querySelector('input[role="combobox"]');
        for (const oldItem of Array.from(ctrl.querySelectorAll('.item'))) oldItem.remove();
        const selectedOpts = Array.from(selectEl.options).filter((o) => o.selected && o.value);
        for (const opt of selectedOpts) {
          const chip = document.createElement('div');
          chip.className = 'item';
          chip.setAttribute('data-value', opt.value);
          chip.textContent = opt.textContent.trim();
          ctrl.insertBefore(chip, input);
        }
      }

      for (const wrapper of document.querySelectorAll('.ts-wrapper')) {
        const selectId = wrapper.getAttribute('data-for-select');
        const selectEl = document.getElementById(selectId);
        const dropdown = wrapper.querySelector('.ts-dropdown');
        const combo = wrapper.querySelector('input[role="combobox"]');
        const ctrl = wrapper.querySelector('.ts-control');

        ctrl.addEventListener('click', function () {
          dropdown.classList.add('open');
          combo.setAttribute('aria-expanded', 'true');
        });

        for (const optNode of dropdown.querySelectorAll('.option')) {
          optNode.addEventListener('click', function () {
            const val = optNode.getAttribute('data-value') || '';
            if (!selectEl.multiple) {
              for (const o of selectEl.options) o.selected = o.value === val;
            } else {
              for (const o of selectEl.options) {
                if (o.value === val) o.selected = true;
              }
            }
            syncWrapperFromSelect(selectEl, wrapper);
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            dropdown.classList.remove('open');
            combo.setAttribute('aria-expanded', 'false');
          });
        }

        if (!${JSON.stringify(desyncMode)}) {
          selectEl.addEventListener('change', function () {
            syncWrapperFromSelect(selectEl, wrapper);
          });
        }
      }

      const form = document.getElementById('job-application-form');
      const errorBanner = document.getElementById('form-error-banner');
      const submitBtn = document.getElementById('send-my-cv-btn');
      form.addEventListener('submit', function (ev) {
        const missing = [];
        if (!radioUploadNew.checked) missing.push('Upload a new CV');
        if (!cvInput.files || cvInput.files.length === 0) missing.push('CV PDF');
        for (const selId of ['preferred_work_locations', 'job_expertise_id', 'languages_0_language', 'languages_0_level']) {
          const sel = document.getElementById(selId);
          const wrap = document.querySelector('.ts-wrapper[data-for-select="' + selId + '"]');
          const selVals = Array.from(sel.options).filter((o) => o.selected && o.value).map((o) => o.value);
          const uiVals = Array.from(wrap.querySelectorAll('.ts-control .item')).map((el) => el.getAttribute('data-value') || el.textContent.trim());
          if (selVals.length === 0 || uiVals.length === 0 || selVals.join('|') !== uiVals.join('|')) {
            missing.push(selId);
          }
        }
        if (missing.length > 0) {
          ev.preventDefault();
          errorBanner.textContent = 'Invalid or missing fields: ' + missing.join(', ');
          errorBanner.style.display = 'block';
          return;
        }
        ev.preventDefault();
        submitBtn.disabled = true;
        submitBtn.textContent = submitBtn.getAttribute('data-disable-with') || 'Sending...';
        fetch(form.getAttribute('action'), { method: 'POST', body: new FormData(form) })
          .then((res) => { window.location.assign(res.url); });
      });
    })();
  </script>
</body>
</html>`;
}

function buildSuccessHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Application sent | ITviec</title></head>
<body>
  <main>
    <div class="thank-you" role="status">
      <h1>Thank you! Your application has been sent to GeoIntegrate.</h1>
      <p>Your CV was submitted successfully.</p>
    </div>
  </main>
</body>
</html>`;
}

function buildUnclearHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>ITviec</title></head>
<body>
  <main>
    <section>
      <h2>Step processed</h2>
      <p>Please check your dashboard for updates.</p>
    </section>
  </main>
</body>
</html>`;
}

function buildThankYouNoConfirmTextHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Application status | ITviec</title></head>
<body>
  <main>
    <section>
      <h1>Application status</h1>
      <p>Please check your dashboard for updates.</p>
    </section>
  </main>
</body>
</html>`;
}

if (!isMainThread) {
  let latestSubmission = null;
  let postCount = 0;
  let postDelayMs = 450;
  let currentScenario = 'happy';
  let currentJobPageState = 'default';
  let nextPostJobPageState = null;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === JOB_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildJobPageHtml(currentJobPageState));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === APPLY_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildApplyFormHtml(currentScenario));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === SUBMIT_PATH) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        const parsed = parseMultipartFormData(req.headers['content-type'], rawBuf);
        postCount += 1;
        latestSubmission = {
          fields: parsed.fields,
          files: parsed.files.map((f) => ({
            fieldName: f.fieldName,
            fileName: f.fileName,
            byteLength: f.bytes.length,
            bytesBase64: f.bytes.toString('base64'),
          })),
        };
        if (nextPostJobPageState) {
          currentJobPageState = nextPostJobPageState;
        }
        const redirectTarget = currentScenario === 'unclear-confirmation'
          ? UNCLEAR_PATH
          : currentScenario === 'unknown-after-submit'
            ? UNKNOWN_AFTER_SUBMIT_PATH
            : currentScenario === 'thankyou-same-job-confirmed' || currentScenario === 'thankyou-same-job-no-text'
              ? THANKYOU_SAME_JOB_PATH
              : currentScenario === 'thankyou-other-job'
                ? THANKYOU_OTHER_JOB_PATH
                : SUCCESS_PATH;
        setTimeout(() => {
          res.writeHead(303, { location: redirectTarget });
          res.end();
        }, postDelayMs);
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === SUCCESS_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildSuccessHtml());
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === THANKYOU_SAME_JOB_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(currentScenario === 'thankyou-same-job-no-text' ? buildThankYouNoConfirmTextHtml() : buildSuccessHtml());
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === THANKYOU_OTHER_JOB_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildSuccessHtml());
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === UNCLEAR_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildUnclearHtml());
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/job-apply/thanks/987654') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Application Received</title></head><body><main><h1>Thanks!</h1></main></body></html>');
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/__submission') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(latestSubmission));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/__stats') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ postCount }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/__reset') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        latestSubmission = null;
        postCount = 0;
        currentJobPageState = 'default';
        nextPostJobPageState = null;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (Number.isInteger(body.postDelayMs)) postDelayMs = body.postDelayMs;
          if (typeof body.scenario === 'string' && body.scenario) currentScenario = body.scenario;
          if (typeof body.jobPageState === 'string' && body.jobPageState) currentJobPageState = body.jobPageState;
          if (typeof body.postJobPageState === 'string' && body.postJobPageState) nextPostJobPageState = body.postJobPageState;
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    parentPort.postMessage({ type: 'ready', port: addr.port });
  });
  parentPort.on('message', (msg) => {
    if (msg === 'close') server.close(() => process.exit(0));
  });
}

if (isMainThread) {
  function runAb(session, profileDir, args, { input = null } = {}) {
    const out = execFileSync(
      'agent-browser',
      ['--session', session, '--json', '--profile', profileDir, '--no-webmcp', ...args],
      {
        encoding: 'utf8',
        input: input === null ? undefined : input,
        timeout: AGENT_BROWSER_TIMEOUT_MS,
      },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.success, true, `agent-browser failed: ${out}`);
    return parsed.data;
  }

  function rewriteScriptToLocal(scriptText, localOrigin) {
    const localPort = new URL(localOrigin).port;
    return scriptText
      .replaceAll('https://itviec.com', localOrigin)
      .replaceAll("!== 'https:'", "!== 'http:'")
      .replaceAll("=== 'https:'", "=== 'http:'")
      .replaceAll("parsed.port !== ''", `(parsed.port !== '' && parsed.port !== '${localPort}')`)
      .replaceAll("parsedApply.port === ''", `(parsedApply.port === '' || parsedApply.port === '${localPort}')`);
  }

  function rewriteToItviec(value, localOrigin) {
    if (typeof value === 'string') return value.replaceAll(localOrigin, 'https://itviec.com');
    if (Array.isArray(value)) return value.map((item) => rewriteToItviec(item, localOrigin));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = rewriteToItviec(v, localOrigin);
      if (out.cvApplyResult === 1 && Array.isArray(out.parts)) {
        out.length = out.parts.join('').length;
      }
      return out;
    }
    return value;
  }

  function chromeResponse(envelope, tabId = 101) {
    return [
      { type: 'text', text: JSON.stringify(envelope, null, 2) },
      { type: 'text', text: `\n\nTab Context:\n- Executed on tabId: ${tabId}` },
    ];
  }

  function scriptResponse(payload, tabId = 101) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const parts = [];
    for (let i = 0; i < text.length; ) {
      const end = Math.min(i + 800, text.length);
      parts.push(text.slice(i, end));
      i = end;
    }
    return chromeResponse({ cvApplyResult: 1, count: parts.length, length: text.length, parts }, tabId);
  }

  function makeDummyPdfBuffer(label = 'rehearsal-cv') {
    return Buffer.from(
      `%PDF-1.4\n% ${label}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
      'utf8',
    );
  }

  function startWorkerServer() {
    return new Promise((resolvePromise, rejectPromise) => {
      const worker = new Worker(fileURLToPath(import.meta.url));
      worker.once('message', (msg) => {
        if (msg?.type === 'ready') resolvePromise({ worker, port: msg.port });
      });
      worker.once('error', rejectPromise);
    });
  }

  async function stopWorkerServer(worker) {
    worker.postMessage('close');
    await new Promise((res) => worker.once('exit', () => res()));
  }

  function seedHome(rootDir, { now = '2026-12-26T10:00:00.000Z' } = {}) {
    const home = join(rootDir, 'home');
    initHome(home);
    const pdfSrc = join(rootDir, 'source-cv.pdf');
    const pdfBuf = makeDummyPdfBuffer('jane-doe-itviec');
    writeFileSync(pdfSrc, pdfBuf);

    updateDocument(home, 'config', (config) => {
      enableSource(config, 'itviec', now);
      setDailyCap(config, 10, true, now);
      setApplicant(
        config,
        {
          firstName: 'Minh Tuan',
          lastName: 'Dang',
          email: 'jane@example.com',
          phone: '+84 900000001',
          cvId: 'cv-backend',
        },
        { confirmed: true, now },
      );
    });

    updateDocument(home, 'profiles', (profiles) => {
      upsertProfile(
        profiles,
        {
          id: 'backend',
          name: 'Backend',
          description: 'Backend NodeJS PostgreSQL',
          cvId: 'cv-backend',
          cvTitle: 'Jane Doe Backend CV',
          tags: ['NodeJS', 'PostgreSQL', 'Backend'],
          search: { keywords: ['Backend Developer'], locations: ['Ho Chi Minh'] },
        },
        now,
      );
      useOwnPdf(home, profiles, 'backend', pdfSrc);
    });

    bindApplicationsAccount(home, { account: { email: 'jane@example.com' } }, { now });

    const added = addManualJob(
      home,
      {
        source: 'itviec',
        url: `https://itviec.com${JOB_PATH}`,
        title: 'Backend Developer (NodeJS, PostgreSQL)',
        company: 'GeoIntegrate',
        location: 'Ho Chi Minh',
        workType: 'onsite',
        description: 'Build reliable APIs and distributed services using NodeJS and PostgreSQL.',
      },
      { now },
    );
    const jobId = added.job.id;

    updateDocument(home, 'jobs', (jobsDoc) => {
      const profilesDoc = readDocument(home, 'profiles');
      const liveJob = jobsDoc.jobs[jobId];
      liveJob.cvDecision = buildCvDecisionRecord(home, profilesDoc, liveJob, {}, now);
    });
    selectJobs(home, [jobId], 'backend', { now });

    const liJob = addManualJob(
      home,
      {
        url: 'https://www.linkedin.com/jobs/view/99112233/',
        title: 'Backend Engineer',
        company: 'OtherCo',
        location: 'Ho Chi Minh City',
        workType: 'remote',
        description: 'NodeJS APIs',
      },
      { now },
    );
    const engLabel = 'What is your level of proficiency in English?';
    saveForm(home, liJob.job.id, {
      jobId: liJob.job.id,
      source: 'linkedin',
      formUrl: liJob.job.url,
      readFrom: liJob.job.url,
      fetchedAt: now,
      standard: [],
      onScreenOnly: [],
      fields: [
        {
          fieldKey: 'li-eng',
          label: engLabel,
          kind: 'single-choice',
          required: true,
          questionId: questionIdFor(engLabel),
          options: ['Elementary', 'Limited working', 'Professional', 'Native or bilingual'],
        },
      ],
    });
    answerQuestion(
      home,
      {
        jobId: liJob.job.id,
        questionId: questionIdFor(engLabel),
        value: 'Professional',
        scope: 'never',
      },
      { now },
    );

    return { home, jobId, pdfBuf };
  }

  function makeRh(policyPath, baseIso = '2026-12-26T10:00:00.000Z') {
    let step = 0;
    return (phase, payload) =>
      runItviecApplyHook({
        phase,
        stdinText: JSON.stringify(payload),
        env: { CV_APPLY_ITVIEC_APPLY_POLICY: policyPath },
        nowMs: () => Date.parse(baseIso) + ++step * 10,
      });
  }

  function inspectHiddenCvInputInBrowser(session, profileDir) {
    const res = runAb(session, profileDir, ['eval', '--stdin'], {
      input: `(() => {
        const el = document.getElementById('job_application_cv_local');
        if (!el) return { error: 'missing' };
        const cs = getComputedStyle(el);
        const hiddenAncestors = [];
        for (let p = el.parentElement; p; p = p.parentElement) {
          const pcs = getComputedStyle(p);
          if (pcs.display === 'none' || pcs.visibility === 'hidden') {
            hiddenAncestors.push(p.tagName + (p.id ? '#' + p.id : ''));
          }
        }
        return {
          display: cs.display,
          hiddenAncestors,
          ariaLabel: el.getAttribute('aria-label') || '',
          hasIgnore: el.classList.contains('ignore'),
          filenameText: document.getElementById('cv-filename-display')?.textContent || '',
        };
      })()`,
    });
    return res.result;
  }

  function uploadHiddenCvViaUnfilteredReadPage(rh, session, profileDir, policy, { sessionId, tabId, expectedDecision = 'ask' }) {
    const rpPre = rh('pre', { session_id: sessionId, tool_use_id: '8', tool_name: 'mcp__claude-in-chrome__read_page', tool_input: { tabId } });
    assert.equal(rpPre.hookSpecificOutput.permissionDecision, 'allow');

    const preState = inspectHiddenCvInputInBrowser(session, profileDir);
    assert.equal(preState.display, 'none');
    assert.deepEqual(preState.hiddenAncestors, []);
    assert.ok(preState.ariaLabel.includes(policy.fileControlMarker), `Expected marker ${policy.fileControlMarker} in aria-label: ${preState.ariaLabel}`);

    const unfilteredReadPage = [
      '    label "Choose file" [ref_102]',
      '    generic "No file chosen" [ref_104]',
      `    button "${preState.ariaLabel}" [ref_105] type="file" label="Choose file"`,
      '    button "Select image" [ref_292] type="file"',
    ].join('\n');

    const rpPost = rh('post', {
      session_id: sessionId,
      tool_use_id: '8',
      tool_name: 'mcp__claude-in-chrome__read_page',
      tool_input: { tabId },
      tool_response: unfilteredReadPage,
    });
    assert.equal(rpPost?.systemMessage, undefined, `read_page post rejected: ${JSON.stringify(rpPost)}`);

    const fuPre = rh('pre', {
      session_id: sessionId,
      tool_use_id: '9',
      tool_name: 'mcp__claude-in-chrome__file_upload',
      tool_input: { origin: 'https://itviec.com', tabId, ref: 'ref_105', paths: [policy.stagedPdfPath] },
    });
    assert.equal(fuPre.hookSpecificOutput.permissionDecision, expectedDecision);
    runAb(session, profileDir, ['upload', '#job_application_cv_local', policy.stagedPdfPath]);
    rh('post', {
      session_id: sessionId,
      tool_use_id: '9',
      tool_name: 'mcp__claude-in-chrome__file_upload',
      tool_input: { origin: 'https://itviec.com', tabId, ref: 'ref_105', paths: [policy.stagedPdfPath] },
      tool_response: { ok: true },
    });

    const postState = inspectHiddenCvInputInBrowser(session, profileDir);
    assert.equal(postState.display, 'none');
    assert.equal(postState.hasIgnore, false);
    assert.ok(postState.filenameText.includes(policy.stagedPdfName), `Expected filename ${policy.stagedPdfName} in #cv-filename-display: ${postState.filenameText}`);
  }

  function evalHookScript(session, profileDir, localOrigin, preHookRes, label = 'hook') {
    const scriptText = preHookRes?.hookSpecificOutput?.updatedInput?.text;
    assert.equal(typeof scriptText, 'string', `${label} did not allow/rewrite script: ${JSON.stringify(preHookRes)}`);
    const rewritten = rewriteScriptToLocal(scriptText, localOrigin);
    const res = runAb(session, profileDir, ['eval', '--stdin'], { input: rewritten });
    return rewriteToItviec(res.result, localOrigin);
  }

  function createFakeChildDriver(runFn) {
    const child = new EventEmitter();
    let exited = false;
    let driverError = null;
    child.pid = 99999;
    child.kill = () => {
      if (!exited) {
        exited = true;
        queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
      }
    };
    Promise.resolve()
      .then(() => runFn())
      .catch((err) => {
        driverError = err;
      })
      .finally(() => {
        if (!exited) {
          exited = true;
          child.emit('close', driverError ? 1 : 0, null);
        }
      });
    return { child, getError: () => driverError };
  }

  async function waitForUrlMatch(session, profileDir, substr, maxWaitMs = 5000) {
    const started = Date.now();
    while (Date.now() - started < maxWaitMs) {
      const info = runAb(session, profileDir, ['get', 'url']);
      const cur = typeof info?.url === 'string' ? info.url : String(info || '');
      if (cur.includes(substr)) return cur;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for URL containing ${substr}`);
  }

  async function fetchServerSubmission(localOrigin) {
    const res = await fetch(`${localOrigin}/__submission`, { headers: { connection: 'close' } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function fetchServerStats(localOrigin) {
    const res = await fetch(`${localOrigin}/__stats`, { headers: { connection: 'close' } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function resetServerSubmission(localOrigin, { postDelayMs = 450, scenario = 'happy', jobPageState = 'default', postJobPageState = null } = {}) {
    const res = await fetch(`${localOrigin}/__reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ postDelayMs, scenario, jobPageState, postJobPageState }),
    });
    assert.equal(res.status, 200);
  }

  test('ITviec real-form local Chromium rehearsal: happy path & negative stop cases', async (t) => {
    const { worker, port } = await startWorkerServer();
    const localOrigin = `http://127.0.0.1:${port}`;
    const workspace = mkdtempSync(join(tmpdir(), 'itviec-rehearsal-'));
    const profileDir = join(workspace, 'ab-profile');
    mkdirSync(profileDir, { recursive: true });
    const session = `itviec-reh-${Date.now()}`;

    t.after(async () => {
      try {
        spawnSync(
          'agent-browser',
          ['--session', session, '--profile', profileDir, 'close'],
          { stdio: 'ignore', timeout: 5000 },
        );
      } catch {}
      await stopWorkerServer(worker);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    await t.test('happy path: real Chromium full ITviec form, file upload, policy notice, delayed confirmation', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 2500, scenario: 'happy' });
      const caseRoot = join(workspace, 'happy');
      mkdirSync(caseRoot, { recursive: true });
      const { home, jobId, pdfBuf } = seedHome(caseRoot);
      const subDir = submissionDir(home, jobId);

      let reviewCaptured = null;
      let driver = null;
      const outcome = await applyItviecAttended(home, jobId, {
        live: true,
        acceptRisk: true,
        account: { account: { email: 'jane@example.com' } },
        now: '2026-12-26T10:00:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
        hostCheck: () => ({ ok: true }),
        launchTerminal: async ({ policyPath, policy }) => {
          const rh = makeRh(policyPath, '2026-12-26T10:00:00.000Z');
          return runSupervisorProcess(policyPath, {
            requireTty: false,
            timeoutMs: 25000,
            closeGraceMs: 40,
            pollMs: 15,
            execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
            listTools: () => ITVIEC_APPLY_REQUIRED_TOOLS,
            spawnChild: () => {
              driver = createFakeChildDriver(async () => {
                rh('pre', { session_id: 's-happy', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
                rh('post', { session_id: 's-happy', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
                rh('pre', { session_id: 's-happy', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
                rh('post', { session_id: 's-happy', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 101 } });

                rh('pre', { session_id: 's-happy', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 101, url: `https://itviec.com${JOB_PATH}` } });
                runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
                rh('post', { session_id: 's-happy', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 101, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

                const ijPre = rh('pre', { session_id: 's-happy', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
                const ijEnv = evalHookScript(session, profileDir, localOrigin, ijPre, 'INSPECT_JOB');
                const ijPost = rh('post', { session_id: 's-happy', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ijPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ijEnv, 101) });
                assert.equal(ijPost?.decision, undefined, `INSPECT_JOB post blocked: ${JSON.stringify({ ijEnv, ijPost })}`);

                const nav2Pre = rh('pre', { session_id: 's-happy', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 101, url: `https://itviec.com${APPLY_PATH}` } });
                assert.equal(nav2Pre?.hookSpecificOutput?.permissionDecision, 'allow', `nav2Pre denied: ${JSON.stringify({ ijEnv, ijPost, nav2Pre })}`);
                runAb(session, profileDir, ['open', `${localOrigin}${APPLY_PATH}`]);
                const nav2Post = rh('post', { session_id: 's-happy', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 101, url: `https://itviec.com${APPLY_PATH}` }, tool_response: {} });
                assert.equal(nav2Post?.decision, undefined, `nav2Post blocked: ${JSON.stringify({ ijEnv, nav2Post })}`);

                const ifPre = rh('pre', { session_id: 's-happy', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
                const ifEnv = evalHookScript(session, profileDir, localOrigin, ifPre, 'INSPECT_FORM');
                rh('post', { session_id: 's-happy', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ifPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ifEnv, 101) });

                const ffPre = rh('pre', { session_id: 's-happy', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
                const ffEnv = evalHookScript(session, profileDir, localOrigin, ffPre, 'FILL_FORM');
                const ffPayload = JSON.parse(ffEnv.parts.join(''));
                assert.equal(ffPayload.ok, true, `FILL_FORM failed: ${JSON.stringify(ffPayload)}`);
                rh('post', { session_id: 's-happy', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ffPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ffEnv, 101) });

                uploadHiddenCvViaUnfilteredReadPage(rh, session, profileDir, policy, { sessionId: 's-happy', tabId: 101 });

                const vfPre = rh('pre', { session_id: 's-happy', tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM } });
                const vfEnv = evalHookScript(session, profileDir, localOrigin, vfPre, 'VERIFY_FORM');
                const vfPost = rh('post', { session_id: 's-happy', tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: vfPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(vfEnv, 101) });
                reviewCaptured = vfPost.systemMessage;

                const trapState = runAb(session, profileDir, ['eval', '--stdin'], { input: 'window.__cvLabelLinkClicked' });
                assert.equal(trapState.result, false, 'CV label trap link must never be clicked');

                assert.deepEqual(rh('prompt', { session_id: 's-happy', prompt: 'send' }), {});

                const rcPre = rh('pre', { session_id: 's-happy', tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.RECHECK_BEFORE_SUBMIT } });
                const rcEnv = evalHookScript(session, profileDir, localOrigin, rcPre, 'RECHECK_BEFORE_SUBMIT');
                rh('post', { session_id: 's-happy', tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: rcPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(rcEnv, 101) });

                const smPre = rh('pre', { session_id: 's-happy', tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.SUBMIT_FORM } });
                const smEnv = evalHookScript(session, profileDir, localOrigin, smPre, 'SUBMIT_FORM');
                rh('post', { session_id: 's-happy', tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: smPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(smEnv, 101) });

                const c1Pre = rh('pre', { session_id: 's-happy', tool_use_id: '13', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
                const c1Env = evalHookScript(session, profileDir, localOrigin, c1Pre, 'READ_CONFIRMATION_1');
                const c1Payload = JSON.parse(c1Env.parts.join(''));
                assert.equal(c1Payload.form?.found, true, `first confirmation read must see disabled form while request in flight: ${JSON.stringify(c1Payload)}`);
                assert.equal(c1Payload.submit?.disabled, true);
                assert.equal(c1Payload.submit?.text, 'Sending...');
                rh('post', { session_id: 's-happy', tool_use_id: '13', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: c1Pre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(c1Env, 101) });

                await waitForUrlMatch(session, profileDir, SUCCESS_PATH);

                const c2Pre = rh('pre', { session_id: 's-happy', tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 101, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
                const c2Env = evalHookScript(session, profileDir, localOrigin, c2Pre, 'READ_CONFIRMATION_2');
                rh('post', { session_id: 's-happy', tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: c2Pre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(c2Env, 101) });

                rh('pre', { session_id: 's-happy', tool_use_id: '15', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 101 } });
                rh('post', { session_id: 's-happy', tool_use_id: '15', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 101 }, tool_response: {} });
              });
              return driver.child;
            },
          });
        },
      });
      if (driver?.getError()) throw driver.getError();

      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.result.outcome, 'sent');
      assert.equal(existsSync(join(subDir, DIALOG_OUTLINE_FILE)), false);
      assert.equal(listPending(home).pending.length, 0);

      const appsDoc = readDocument(home, 'applications');
      const appRec = appsDoc.applications.find((a) => a.jobId === jobId);
      assert.equal(appRec?.status, 'applied');

      assert.match(reviewCaptured, /Full name(?:\s*\*)?:\s*"Đặng Minh Tuấn"/);
      assert.match(reviewCaptured, /Preferred work location:\s*\["Ho Chi Minh"\]\s*\(from your ITviec profile\)|Preferred work location:\s*Ho Chi Minh.*from your ITviec profile/);
      assert.match(reviewCaptured, /Job expertise:\s*"Backend Developer"\s*\(from your ITviec profile\)/);
      assert.match(reviewCaptured, /Foreign language:\s*"English"/);
      assert.match(reviewCaptured, /Foreign language level:\s*"Fluent"/);
      assert.ok(reviewCaptured.includes(LONG_EMPLOYER_QUESTION), 'full employer question must be visible in review');
      assert.ok(reviewCaptured.includes(POLICY_NOTICE_SENTENCE), 'verbatim policy notice must appear in review');
      assert.ok(
        reviewCaptured.indexOf(POLICY_NOTICE_SENTENCE) < reviewCaptured.indexOf('Type send'),
        'policy notice must appear before Type send',
      );

      const submitted = await fetchServerSubmission(localOrigin);
      assert.ok(submitted, 'multipart POST must reach server');
      assert.equal(submitted.fields['job_application[fullname]'], 'Đặng Minh Tuấn');
      assert.equal(submitted.fields['phone_number'], '0900000001');
      assert.equal(submitted.fields['preferred_work_locations[]'], 'Ho Chi Minh');
      assert.equal(submitted.fields['job_expertise_id'], 'Backend Developer');
      assert.equal(submitted.fields['languages[0][language]'], 'English');
      assert.equal(submitted.fields['languages[0][level]'], 'Fluent');
      assert.equal(submitted.fields['no_foreign_language'], undefined);
      assert.equal(submitted.fields['job_application[advantages]'], '');
      assert.equal(submitted.files.length, 1);
      assert.equal(submitted.files[0].fieldName, 'job_application[cv_local]');
      assert.equal(submitted.files[0].byteLength, pdfBuf.length);
      assert.equal(submitted.files[0].bytesBase64, pdfBuf.toString('base64'));
    });

    async function runNegativeInspectScenario(name, scenarioQuery, expectedCheck, extraCheck) {
      await t.test(`negative stop (${name}): stops cleanly with ${expectedCheck}, 0 submissions, sanitized 0600 outline`, async () => {
        await resetServerSubmission(localOrigin, { postDelayMs: 50, scenario: scenarioQuery });
        const caseRoot = join(workspace, name);
        mkdirSync(caseRoot, { recursive: true });
        const { home, jobId } = seedHome(caseRoot);
        const subDir = submissionDir(home, jobId);

        let driver = null;
        const outcome = await applyItviecAttended(home, jobId, {
          live: true,
          acceptRisk: true,
          account: { account: { email: 'jane@example.com' } },
          now: '2026-12-26T10:10:00.000Z',
          timeZone: 'Asia/Ho_Chi_Minh',
          env: {},
          platform: 'darwin',
          execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
          hostCheck: () => ({ ok: true }),
          launchTerminal: async ({ policyPath }) => {
            const rh = makeRh(policyPath, '2026-12-26T10:10:00.000Z');
            return runSupervisorProcess(policyPath, {
              requireTty: false,
              timeoutMs: 18000,
              closeGraceMs: 40,
              pollMs: 15,
              execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
              listTools: () => ITVIEC_APPLY_REQUIRED_TOOLS,
              spawnChild: () => {
                driver = createFakeChildDriver(async () => {
                  rh('pre', { session_id: `s-${name}`, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
                  rh('post', { session_id: `s-${name}`, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
                  rh('pre', { session_id: `s-${name}`, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
                  rh('post', { session_id: `s-${name}`, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 201 } });

                  rh('pre', { session_id: `s-${name}`, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 201, url: `https://itviec.com${JOB_PATH}` } });
                  runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
                  rh('post', { session_id: `s-${name}`, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 201, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

                  const ijPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 201, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
                  const ijEnv = evalHookScript(session, profileDir, localOrigin, ijPre, 'INSPECT_JOB');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ijPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ijEnv, 201) });

                  rh('pre', { session_id: `s-${name}`, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 201, url: `https://itviec.com${APPLY_PATH}` } });
                  runAb(session, profileDir, ['open', `${localOrigin}${APPLY_PATH}`]);
                  rh('post', { session_id: `s-${name}`, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 201, url: `https://itviec.com${APPLY_PATH}` }, tool_response: {} });

                  const ifPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 201, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
                  const ifEnv = evalHookScript(session, profileDir, localOrigin, ifPre, 'INSPECT_FORM');
                  rh('post', { session_id: 's-' + name, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ifPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ifEnv, 201) });

                  rh('pre', { session_id: `s-${name}`, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 201 } });
                  rh('post', { session_id: `s-${name}`, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 201 }, tool_response: {} });
                });
                return driver.child;
              },
            });
          },
        });
        if (driver?.getError()) throw driver.getError();

        assert.equal(outcome.result.outcome, 'stopped');
        assert.ok(outcome.result.failedChecks.includes(expectedCheck), `expected ${expectedCheck} in ${JSON.stringify(outcome.result.failedChecks)}`);
        if (extraCheck) extraCheck(outcome.result);

        const submitted = await fetchServerSubmission(localOrigin);
        assert.equal(submitted, null);

        const outlinePath = join(subDir, DIALOG_OUTLINE_FILE);
        assert.equal(existsSync(outlinePath), true);
        assert.equal(lstatSync(outlinePath).mode & 0o777, 0o600);
        const outlineRaw = readFileSync(outlinePath, 'utf8');
        assert.equal(outlineRaw.includes('Đặng Minh Tuấn'), false);
        assert.equal(outlineRaw.includes('Minh Tuan Dang'), false);
        assert.equal(outlineRaw.includes('0900000001'), false);
        assert.equal(outlineRaw.includes('0911111111'), false);
      });
    }

    await runNegativeInspectScenario('phone-mismatch', 'phone-mismatch', 'trusted-prefill', (res) => {
      assert.match(res.reason, /Phone number/);
    });
    await runNegativeInspectScenario('combobox-desync', 'combobox-desync', 'combobox-select-mismatch');
    await runNegativeInspectScenario('consent-checkbox', 'consent-checkbox', 'consent-checkbox');
    await runNegativeInspectScenario('extra-visible-form', 'extra-visible-form', 'single-application-form');

    await t.test('negative stop (unclear-confirmation): preserves pending with confirmation-waiting and saves outline', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 120, scenario: 'unclear-confirmation' });
      const caseRoot = join(workspace, 'unclear-confirmation');
      mkdirSync(caseRoot, { recursive: true });
      const { home, jobId } = seedHome(caseRoot);
      const subDir = submissionDir(home, jobId);

      let driver = null;
      const outcome = await applyItviecAttended(home, jobId, {
        live: true,
        acceptRisk: true,
        account: { account: { email: 'jane@example.com' } },
        now: '2026-12-26T10:20:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
        hostCheck: () => ({ ok: true }),
        launchTerminal: async ({ policyPath, policy }) => {
          const rh = makeRh(policyPath, '2026-12-26T10:20:00.000Z');
          return runSupervisorProcess(policyPath, {
            requireTty: false,
            timeoutMs: 25000,
            closeGraceMs: 40,
            pollMs: 15,
            execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
            listTools: () => ITVIEC_APPLY_REQUIRED_TOOLS,
            spawnChild: () => {
              driver = createFakeChildDriver(async () => {
                rh('pre', { session_id: 's-unclear', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
                rh('post', { session_id: 's-unclear', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
                rh('pre', { session_id: 's-unclear', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
                rh('post', { session_id: 's-unclear', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 301 } });

                rh('pre', { session_id: 's-unclear', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 301, url: `https://itviec.com${JOB_PATH}` } });
                runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
                rh('post', { session_id: 's-unclear', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 301, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

                const ijPre = rh('pre', { session_id: 's-unclear', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
                const ijEnv = evalHookScript(session, profileDir, localOrigin, ijPre, 'INSPECT_JOB');
                rh('post', { session_id: 's-unclear', tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ijPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ijEnv, 301) });

                rh('pre', { session_id: 's-unclear', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 301, url: `https://itviec.com${APPLY_PATH}` } });
                runAb(session, profileDir, ['open', `${localOrigin}${APPLY_PATH}`]);
                rh('post', { session_id: 's-unclear', tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 301, url: `https://itviec.com${APPLY_PATH}` }, tool_response: {} });

                const ifPre = rh('pre', { session_id: 's-unclear', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
                const ifEnv = evalHookScript(session, profileDir, localOrigin, ifPre, 'INSPECT_FORM');
                rh('post', { session_id: 's-unclear', tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ifPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ifEnv, 301) });

                const ffPre = rh('pre', { session_id: 's-unclear', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
                const ffEnv = evalHookScript(session, profileDir, localOrigin, ffPre, 'FILL_FORM');
                const ffPayload = JSON.parse(ffEnv.parts.join(''));
                assert.equal(ffPayload.ok, true, `FILL_FORM failed: ${JSON.stringify(ffPayload)}`);
                rh('post', { session_id: 's-unclear', tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ffPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ffEnv, 301) });

                uploadHiddenCvViaUnfilteredReadPage(rh, session, profileDir, policy, { sessionId: 's-unclear', tabId: 301 });

                const vfPre = rh('pre', { session_id: 's-unclear', tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM } });
                const vfEnv = evalHookScript(session, profileDir, localOrigin, vfPre, 'VERIFY_FORM');
                rh('post', { session_id: 's-unclear', tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: vfPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(vfEnv, 301) });

                assert.deepEqual(rh('prompt', { session_id: 's-unclear', prompt: 'send' }), {});

                const rcPre = rh('pre', { session_id: 's-unclear', tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.RECHECK_BEFORE_SUBMIT } });
                const rcEnv = evalHookScript(session, profileDir, localOrigin, rcPre, 'RECHECK_BEFORE_SUBMIT');
                rh('post', { session_id: 's-unclear', tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: rcPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(rcEnv, 301) });

                const smPre = rh('pre', { session_id: 's-unclear', tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.SUBMIT_FORM } });
                const smEnv = evalHookScript(session, profileDir, localOrigin, smPre, 'SUBMIT_FORM');
                rh('post', { session_id: 's-unclear', tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: smPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(smEnv, 301) });

                await waitForUrlMatch(session, profileDir, UNCLEAR_PATH);

                for (let n = 1; n <= 6; n += 1) {
                  const id = String(12 + n);
                  const cPre = rh('pre', { session_id: 's-unclear', tool_use_id: id, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 301, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
                  const cEnv = evalHookScript(session, profileDir, localOrigin, cPre, `READ_CONFIRMATION_${n}`);
                  rh('post', { session_id: 's-unclear', tool_use_id: id, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: cPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(cEnv, 301) });
                }

                rh('pre', { session_id: 's-unclear', tool_use_id: '19', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 301 } });
                rh('post', { session_id: 's-unclear', tool_use_id: '19', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 301 }, tool_response: {} });
              });
              return driver.child;
            },
          });
        },
      });
      if (driver?.getError()) throw driver.getError();

      assert.equal(outcome.result.outcome, 'unconfirmed');
      assert.ok(outcome.result.failedChecks.includes('confirmation-waiting'));
      const pending = listPending(home).pending;
      assert.equal(pending.length, 1);
      assert.equal(pending[0].jobId, jobId);
      const outlinePath = join(subDir, DIALOG_OUTLINE_FILE);
      assert.equal(existsSync(outlinePath), true);
      assert.equal(lstatSync(outlinePath).mode & 0o777, 0o600);
    });

    async function runUnknownAfterSubmitScenario({
      name,
      scenario = 'unknown-after-submit',
      postJobPageState = 'default',
      afterSubmitWaitPath = '/job-apply/thanks/987654',
      confirmReads = 1,
      expectFallback = true,
      expectOutcome,
      expectConfirmationSource = 'job-page',
      expectAfterSubmitAddress = 'https://itviec.com/job-apply/thanks/<id>',
      expectCheck = null,
    }) {
      await t.test(`after-submit confirmation (${name}): real Chromium rehearsal`, async () => {
        await resetServerSubmission(localOrigin, {
          postDelayMs: 120,
          scenario,
          postJobPageState,
        });
        const caseRoot = join(workspace, name);
        mkdirSync(caseRoot, { recursive: true });
        const nowIso = '2026-12-27T00:00:00.000Z';
        const { home, jobId } = seedHome(caseRoot, { now: nowIso });
        const subDir = submissionDir(home, jobId);

        let driver = null;
        const outcome = await applyItviecAttended(home, jobId, {
          live: true,
          acceptRisk: true,
          account: { account: { email: 'jane@example.com' } },
          now: nowIso,
          timeZone: 'Asia/Ho_Chi_Minh',
          jobPageConfirmWaitMs: 0,
          env: {},
          platform: 'darwin',
          execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
          hostCheck: () => ({ ok: true }),
          launchTerminal: async ({ policyPath, policy }) => {
            const rh = makeRh(policyPath, nowIso);
            return runSupervisorProcess(policyPath, {
              requireTty: false,
              timeoutMs: 25000,
              closeGraceMs: 40,
              pollMs: 15,
              execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
              listTools: () => ITVIEC_APPLY_REQUIRED_TOOLS,
              spawnChild: () => {
                driver = createFakeChildDriver(async () => {
                  rh('pre', { session_id: `s-${name}`, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
                  rh('post', { session_id: `s-${name}`, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
                  rh('pre', { session_id: `s-${name}`, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
                  rh('post', { session_id: `s-${name}`, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 401 } });

                  rh('pre', { session_id: `s-${name}`, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${JOB_PATH}` } });
                  runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
                  rh('post', { session_id: `s-${name}`, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

                  const ijPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
                  const ijEnv = evalHookScript(session, profileDir, localOrigin, ijPre, 'INSPECT_JOB');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ijPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ijEnv, 401) });

                  rh('pre', { session_id: `s-${name}`, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${APPLY_PATH}` } });
                  runAb(session, profileDir, ['open', `${localOrigin}${APPLY_PATH}`]);
                  rh('post', { session_id: `s-${name}`, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${APPLY_PATH}` }, tool_response: {} });

                  const ifPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
                  const ifEnv = evalHookScript(session, profileDir, localOrigin, ifPre, 'INSPECT_FORM');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ifPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ifEnv, 401) });

                  const ffPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
                  const ffEnv = evalHookScript(session, profileDir, localOrigin, ffPre, 'FILL_FORM');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ffPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ffEnv, 401) });

                  uploadHiddenCvViaUnfilteredReadPage(rh, session, profileDir, policy, { sessionId: `s-${name}`, tabId: 401 });

                  const vfPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM } });
                  const vfEnv = evalHookScript(session, profileDir, localOrigin, vfPre, 'VERIFY_FORM');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: vfPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(vfEnv, 401) });

                  assert.deepEqual(rh('prompt', { session_id: `s-${name}`, prompt: 'send' }), {});

                  const rcPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.RECHECK_BEFORE_SUBMIT } });
                  const rcEnv = evalHookScript(session, profileDir, localOrigin, rcPre, 'RECHECK_BEFORE_SUBMIT');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: rcPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(rcEnv, 401) });

                  const smPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.SUBMIT_FORM } });
                  const smEnv = evalHookScript(session, profileDir, localOrigin, smPre, 'SUBMIT_FORM');
                  rh('post', { session_id: `s-${name}`, tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: smPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(smEnv, 401) });

                  await waitForUrlMatch(session, profileDir, afterSubmitWaitPath);

                  for (let n = 1; n <= confirmReads; n += 1) {
                    const cPre = rh('pre', { session_id: `s-${name}`, tool_use_id: `13-${n}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
                    const cEnv = evalHookScript(session, profileDir, localOrigin, cPre, `READ_CONFIRMATION_${n}`);
                    rh('post', { session_id: `s-${name}`, tool_use_id: `13-${n}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: cPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(cEnv, 401) });
                  }

                  if (expectFallback) {
                    const navFbPre = rh('pre', { session_id: `s-${name}`, tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${JOB_PATH}` } });
                    assert.equal(navFbPre.hookSpecificOutput.permissionDecision, 'allow');
                    runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
                    rh('post', { session_id: `s-${name}`, tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 401, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

                    const reads = ['similar-job-mark', 'no-mark', 'confirmed-today-with-apply'].includes(postJobPageState) ? 4 : 1;
                    for (let r = 1; r <= reads; r += 1) {
                      const jpPre = rh('pre', { session_id: `s-${name}`, tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 401, text: ITVIEC_APPLY_MARKERS.READ_JOB_PAGE_CONFIRMATION } });
                      const jpEnv = evalHookScript(session, profileDir, localOrigin, jpPre, `READ_JOB_PAGE_${r}`);
                      rh('post', { session_id: `s-${name}`, tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: jpPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(jpEnv, 401) });
                    }
                  }

                  rh('pre', { session_id: `s-${name}`, tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 401 } });
                  rh('post', { session_id: `s-${name}`, tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 401 }, tool_response: {} });
                });
                return driver.child;
              },
            });
          },
        });
        if (driver?.getError()) throw driver.getError();

        const stats = await fetchServerStats(localOrigin);
        assert.equal(stats.postCount, 1);
        if (expectAfterSubmitAddress !== null) {
          assert.equal(outcome.result.afterSubmitAddress, expectAfterSubmitAddress);
        }
        assert.equal(outcome.result.outcome, expectOutcome);
        if (expectOutcome === 'sent') {
          assert.equal(outcome.exitCode, 0);
          if (expectConfirmationSource !== null) {
            assert.equal(outcome.result.confirmationSource, expectConfirmationSource);
          }
          assert.equal(listPending(home).pending.length, 0);
          assert.equal(existsSync(join(subDir, DIALOG_OUTLINE_FILE)), false);
          const appsDoc = readDocument(home, 'applications');
          const appRec = appsDoc.applications.find((a) => a.jobId === jobId);
          if (expectConfirmationSource !== null) {
            assert.equal(appRec?.confirmationSource, expectConfirmationSource);
          } else {
            assert.equal(appRec?.confirmationSource, undefined);
          }
        } else {
          assert.equal(outcome.exitCode, 3);
          assert.equal(listPending(home).pending.length, 1);
          assert.equal(existsSync(join(subDir, DIALOG_OUTLINE_FILE)), true);
          if (expectCheck) {
            const expectedChecks = Array.isArray(expectCheck) ? expectCheck : [expectCheck];
            for (const chk of expectedChecks) {
              assert.ok(outcome.result.failedChecks.includes(chk), `expected ${chk} in ${JSON.stringify(outcome.result.failedChecks)}`);
            }
          }
        }
        return { home, jobId };
      });
    }

    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-confirmed-today',
      postJobPageState: 'confirmed-today',
      expectOutcome: 'sent',
    });
    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-old-date',
      postJobPageState: 'old-date',
      expectOutcome: 'unconfirmed',
      expectCheck: 'job-page-applied-date-mismatch',
    });
    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-similar-job-mark',
      postJobPageState: 'similar-job-mark',
      expectOutcome: 'unconfirmed',
      expectCheck: 'job-page-unconfirmed',
    });
    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-confirmed-today-with-apply',
      postJobPageState: 'confirmed-today-with-apply',
      expectOutcome: 'unconfirmed',
      expectCheck: 'job-page-unconfirmed',
    });
    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-no-mark',
      postJobPageState: 'no-mark',
      expectOutcome: 'unconfirmed',
      expectCheck: 'job-page-unconfirmed',
    });
    await runUnknownAfterSubmitScenario({
      name: 'unknown-after-submit-wall',
      postJobPageState: 'wall-signin',
      expectOutcome: 'unconfirmed',
      expectCheck: 'page-wall-sign-in',
    });
    await runUnknownAfterSubmitScenario({
      name: 'thankyou-other-job',
      scenario: 'thankyou-other-job',
      afterSubmitWaitPath: THANKYOU_OTHER_JOB_PATH,
      postJobPageState: 'no-mark',
      expectOutcome: 'unconfirmed',
      expectAfterSubmitAddress: 'https://itviec.com/thankyou/<slug>-<id>',
      expectCheck: ['same-job-url', 'job-page-unconfirmed'],
    });
    await runUnknownAfterSubmitScenario({
      name: 'thankyou-same-job-confirmed',
      scenario: 'thankyou-same-job-confirmed',
      afterSubmitWaitPath: THANKYOU_SAME_JOB_PATH,
      expectFallback: false,
      expectOutcome: 'sent',
      expectConfirmationSource: null,
      expectAfterSubmitAddress: null,
    });
    await runUnknownAfterSubmitScenario({
      name: 'thankyou-same-job-no-text-fallback',
      scenario: 'thankyou-same-job-no-text',
      afterSubmitWaitPath: THANKYOU_SAME_JOB_PATH,
      confirmReads: 6,
      postJobPageState: 'confirmed-today',
      expectOutcome: 'sent',
      expectConfirmationSource: 'job-page',
      expectAfterSubmitAddress: null,
    });

    await t.test('pending check Chromium rehearsal: miss leaves pending untouched, hit settles as sent', async () => {
      const caseRoot = join(workspace, 'pending-check-rehearsal');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId } = seedHome(caseRoot, { now: nowIso });
      updateDocument(home, 'config', (cfg) => {
        cfg.sources.itviec.readRiskAcceptedAt = nowIso;
      });
      updateDocument(home, 'pending', (doc) => {
        doc.pending = [
          {
            jobId,
            accountEmail: 'jane@example.com',
            source: 'itviec',
            title: 'Backend Developer (NodeJS, PostgreSQL)',
            company: 'GeoIntegrate',
            url: `https://itviec.com${JOB_PATH}`,
            localDate: '2026-12-27',
            submittedAt: nowIso,
            mode: 'assisted',
            identityKeys: [jobId],
            evidence: { folder: `submissions/${jobId}`, files: [] },
          },
        ];
      });

      const runRealCheck = (pageState) => checkPendingItviecAttended(home, jobId, {
        live: true,
        now: '2026-12-27T08:00:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        execVersion: () => ({ status: 0, stdout: '2.1.358 (Claude Code)' }),
        hostCheck: () => ({ ok: true }),
        jobPageConfirmWaitMs: 0,
        runClaude: async ({ env }) => {
          await resetServerSubmission(localOrigin, { jobPageState: pageState });
          const policyPath = env.CV_APPLY_ITVIEC_PENDING_POLICY;
          const rh = (ph, pay) => runItviecPendingCheckHook({ phase: ph, stdinText: JSON.stringify(pay), env: { CV_APPLY_ITVIEC_PENDING_POLICY: policyPath } });
          rh('pre', { session_id: 's-pcr', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
          rh('post', { session_id: 's-pcr', tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
          rh('pre', { session_id: 's-pcr', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
          rh('post', { session_id: 's-pcr', tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId: 501 } });
          rh('pre', { session_id: 's-pcr', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 501, url: `https://itviec.com${JOB_PATH}` } });
          runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
          rh('post', { session_id: 's-pcr', tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId: 501, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });
          const reads = pageState === 'no-mark' ? 4 : 1;
          for (let r = 1; r <= reads; r += 1) {
            const jpPre = rh('pre', { session_id: 's-pcr', tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId: 501, text: ITVIEC_APPLY_MARKERS.READ_JOB_PAGE_CONFIRMATION } });
            const jpEnv = evalHookScript(session, profileDir, localOrigin, jpPre, `PENDING_CHECK_${r}`);
            rh('post', { session_id: 's-pcr', tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: jpPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(jpEnv, 501) });
          }
          rh('pre', { session_id: 's-pcr', tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 501 } });
          rh('post', { session_id: 's-pcr', tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId: 501 }, tool_response: {} });
          return { status: 0, signal: null, timedOut: false, outputOverflow: false, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }), stderr: '' };
        },
      });

      const missOut = await runRealCheck('no-mark');
      assert.equal(missOut.exitCode, 3);
      assert.equal(missOut.result.settled, false);
      assert.equal(listPending(home).pending.length, 1);

      const hitOut = await runRealCheck('confirmed-today');
      assert.equal(hitOut.exitCode, 0);
      assert.equal(hitOut.result.settled, true);
      assert.equal(hitOut.result.confirmationSource, 'job-page');
      assert.equal(listPending(home).pending.length, 0);
      assert.equal(readDocument(home, 'applications').applications.find((a) => a.jobId === jobId)?.confirmationSource, 'job-page');
    });

    function seedUnattendedHome(rootDir, { now = '2026-12-27T00:00:00.000Z' } = {}) {
      const seeded = seedHome(rootDir, { now });
      updateDocument(seeded.home, 'config', (cfg) => {
        enableItviecUnattended(cfg, true, now);
      });
      const cfgAfter = readDocument(seeded.home, 'config');
      assert.equal(cfgAfter.sources.itviec.applyRiskAcceptedAt, undefined);
      assert.ok(cfgAfter.apply.itviecUnattended);
      return seeded;
    }

    function createUnattendedChromiumSpawnChild({
      sessionId,
      tabId = 601,
      nowIso = '2026-12-27T00:00:00.000Z',
      afterSubmitWaitPath = THANKYOU_SAME_JOB_PATH,
      confirmReads = 1,
      expectFallback = false,
      postJobPageState = 'default',
      delayedConfirm = false,
      hangAfterTerminal = false,
      onDriverError = null,
    }) {
      let killed = false;
      let killSignal = null;
      let closed = false;
      let driverError = null;

      const spawnChild = (claudeBin, args, opts) => {
        void claudeBin;
        void args;
        const stdoutListeners = [];
        const stderrListeners = [];
        const procListeners = new Map();
        const keepAlive = setInterval(() => {}, 500);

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
          pid: 88201,
          stdout: { on(ev, fn) { if (ev === 'data') stdoutListeners.push(fn); } },
          stderr: { on(ev, fn) { if (ev === 'data') stderrListeners.push(fn); } },
          on(ev, fn) { procListeners.set(ev, fn); },
          kill(sig = 'SIGTERM') {
            killed = true;
            killSignal = sig;
            queueMicrotask(() => closeNow(0, sig));
          },
        };

        const env = { ...process.env, ...(opts?.env || {}) };
        let step = 0;
        const rh = (ph, pay) => runItviecApplyHook({
          phase: ph,
          stdinText: JSON.stringify(pay),
          env,
          nowMs: () => Date.parse(nowIso) + ++step * 10,
          sleepMs: () => {},
        });

        const runFlow = async () => {
          try {
            await new Promise((r) => setTimeout(r, 15));
            if (killed || closed) return;

            const policy = JSON.parse(readFileSync(env.CV_APPLY_ITVIEC_APPLY_POLICY, 'utf8'));

            emitStdout({
              type: 'system',
              subtype: 'init',
              tools: ITVIEC_APPLY_REQUIRED_TOOLS,
              mcp_servers: [{ name: 'claude-in-chrome', status: 'connected' }],
            });

            const probePre = rh('pre', {
              session_id: sessionId,
              tool_use_id: 'probe-1',
              tool_name: 'mcp__claude-in-chrome__javascript_tool',
              tool_input: { action: 'javascript_exec', tabId: 0, text: ITVIEC_APPLY_MARKERS.HOOK_PROBE },
            });
            assert.equal(probePre.hookSpecificOutput.permissionDecision, 'deny');
            assert.ok(probePre.hookSpecificOutput.permissionDecisionReason.includes(`CV_APPLY_HOOK_PROBE_BLOCKED:${policy.probeNonce}`));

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
                content: [{
                  type: 'tool_result',
                  tool_use_id: 'probe-1',
                  is_error: true,
                  content: probePre.hookSpecificOutput.permissionDecisionReason,
                }],
              },
            });

            if (killed || closed) return;

            rh('pre', { session_id: sessionId, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true } });
            rh('post', { session_id: sessionId, tool_use_id: '1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: { createIfEmpty: true }, tool_response: {} });
            rh('pre', { session_id: sessionId, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {} });
            rh('post', { session_id: sessionId, tool_use_id: '2', tool_name: 'mcp__claude-in-chrome__tabs_create_mcp', tool_input: {}, tool_response: { tabId } });

            rh('pre', { session_id: sessionId, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${JOB_PATH}` } });
            runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
            rh('post', { session_id: sessionId, tool_use_id: '3', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

            const ijPre = rh('pre', { session_id: sessionId, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.INSPECT_JOB } });
            const ijEnv = evalHookScript(session, profileDir, localOrigin, ijPre, 'INSPECT_JOB');
            rh('post', { session_id: sessionId, tool_use_id: '4', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ijPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ijEnv, tabId) });

            rh('pre', { session_id: sessionId, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${APPLY_PATH}` } });
            runAb(session, profileDir, ['open', `${localOrigin}${APPLY_PATH}`]);
            rh('post', { session_id: sessionId, tool_use_id: '5', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${APPLY_PATH}` }, tool_response: {} });

            const ifPre = rh('pre', { session_id: sessionId, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.INSPECT_FORM } });
            const ifEnv = evalHookScript(session, profileDir, localOrigin, ifPre, 'INSPECT_FORM');
            rh('post', { session_id: sessionId, tool_use_id: '6', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ifPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ifEnv, tabId) });

            const ffPre = rh('pre', { session_id: sessionId, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.FILL_FORM } });
            const ffEnv = evalHookScript(session, profileDir, localOrigin, ffPre, 'FILL_FORM');
            const ffPayload = JSON.parse(ffEnv.parts.join(''));
            assert.equal(ffPayload.ok, true, `FILL_FORM failed: ${JSON.stringify(ffPayload)}`);
            rh('post', { session_id: sessionId, tool_use_id: '7', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: ffPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(ffEnv, tabId) });

            uploadHiddenCvViaUnfilteredReadPage(rh, session, profileDir, policy, {
              sessionId,
              tabId,
              expectedDecision: 'allow',
            });

            const vfPre = rh('pre', { session_id: sessionId, tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.VERIFY_FORM } });
            const vfEnv = evalHookScript(session, profileDir, localOrigin, vfPre, 'VERIFY_FORM');
            const vfPost = rh('post', { session_id: sessionId, tool_use_id: '10', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: vfPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(vfEnv, tabId) });
            assert.ok(vfPost.hookSpecificOutput.additionalContext.includes(ITVIEC_APPLY_MARKERS.WAIT_APPROVAL));

            let waitIdx = 0;
            for (;;) {
              if (killed || closed) return;
              waitIdx += 1;
              const wPre = rh('pre', {
                session_id: sessionId,
                tool_use_id: `w-${waitIdx}`,
                tool_name: 'mcp__claude-in-chrome__javascript_tool',
                tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.WAIT_APPROVAL },
              });
              if (wPre.hookSpecificOutput?.permissionDecision === 'deny') {
                rh('pre', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId } });
                rh('post', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId }, tool_response: {} });
                if (!hangAfterTerminal) closeNow(0, null);
                return;
              }
              const rawScript = wPre.hookSpecificOutput.updatedInput.text;
              const match = /JSON\.stringify\((\{[^}]+\})\)/.exec(rawScript);
              const waitPayload = match ? JSON.parse(match[1]) : { waitStatus: 'pending' };
              rh('post', {
                session_id: sessionId,
                tool_use_id: `w-${waitIdx}`,
                tool_name: 'mcp__claude-in-chrome__javascript_tool',
                tool_input: wPre.hookSpecificOutput.updatedInput,
                tool_response: scriptResponse(waitPayload, tabId),
              });
              if (waitPayload.waitStatus === 'approved') break;
              await new Promise((r) => setTimeout(r, 25));
            }

            if (killed || closed) return;

            const rcPre = rh('pre', { session_id: sessionId, tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.RECHECK_BEFORE_SUBMIT } });
            if (rcPre.hookSpecificOutput?.permissionDecision === 'deny') {
              rh('pre', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId } });
              rh('post', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId }, tool_response: {} });
              if (!hangAfterTerminal) closeNow(0, null);
              return;
            }
            const rcEnv = evalHookScript(session, profileDir, localOrigin, rcPre, 'RECHECK_BEFORE_SUBMIT');
            const rcPost = rh('post', { session_id: sessionId, tool_use_id: '11', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: rcPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(rcEnv, tabId) });

            if (policy.dryRun || rcPost.systemMessage) {
              rh('pre', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId } });
              rh('post', { session_id: sessionId, tool_use_id: 'cl', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId }, tool_response: {} });
              if (!hangAfterTerminal) closeNow(0, null);
              return;
            }

            const smPre = rh('pre', { session_id: sessionId, tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.SUBMIT_FORM } });
            const smEnv = evalHookScript(session, profileDir, localOrigin, smPre, 'SUBMIT_FORM');
            rh('post', { session_id: sessionId, tool_use_id: '12', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: smPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(smEnv, tabId) });

            if (delayedConfirm) {
              const c1Pre = rh('pre', { session_id: sessionId, tool_use_id: '13-0', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
              const c1Env = evalHookScript(session, profileDir, localOrigin, c1Pre, 'READ_CONFIRMATION_IN_FLIGHT');
              const c1Payload = JSON.parse(c1Env.parts.join(''));
              assert.equal(c1Payload.form?.found, true);
              assert.equal(c1Payload.submit?.disabled, true);
              rh('post', { session_id: sessionId, tool_use_id: '13-0', tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: c1Pre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(c1Env, tabId) });
            }

            await waitForUrlMatch(session, profileDir, afterSubmitWaitPath);

            for (let n = 1; n <= confirmReads; n += 1) {
              const cPre = rh('pre', { session_id: sessionId, tool_use_id: `13-${n}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.READ_CONFIRMATION } });
              const cEnv = evalHookScript(session, profileDir, localOrigin, cPre, `READ_CONFIRMATION_${n}`);
              rh('post', { session_id: sessionId, tool_use_id: `13-${n}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: cPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(cEnv, tabId) });
            }

            if (expectFallback) {
              const navFbPre = rh('pre', { session_id: sessionId, tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${JOB_PATH}` } });
              assert.equal(navFbPre.hookSpecificOutput.permissionDecision, 'allow');
              runAb(session, profileDir, ['open', `${localOrigin}${JOB_PATH}`]);
              rh('post', { session_id: sessionId, tool_use_id: '14', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { tabId, url: `https://itviec.com${JOB_PATH}` }, tool_response: {} });

              const reads = ['similar-job-mark', 'no-mark', 'confirmed-today-with-apply'].includes(postJobPageState) ? 4 : 1;
              for (let r = 1; r <= reads; r += 1) {
                const jpPre = rh('pre', { session_id: sessionId, tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { action: 'javascript_exec', tabId, text: ITVIEC_APPLY_MARKERS.READ_JOB_PAGE_CONFIRMATION } });
                const jpEnv = evalHookScript(session, profileDir, localOrigin, jpPre, `READ_JOB_PAGE_${r}`);
                rh('post', { session_id: sessionId, tool_use_id: `jp-${r}`, tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: jpPre.hookSpecificOutput.updatedInput, tool_response: chromeResponse(jpEnv, tabId) });
              }
            }

            rh('pre', { session_id: sessionId, tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId } });
            rh('post', { session_id: sessionId, tool_use_id: 'close', tool_name: 'mcp__claude-in-chrome__tabs_close_mcp', tool_input: { tabId }, tool_response: {} });

            if (!hangAfterTerminal) closeNow(0, null);
          } catch (err) {
            driverError = err;
            if (typeof onDriverError === 'function') onDriverError(err);
            closeNow(1, null);
          }
        };

        void runFlow();
        return child;
      };

      return {
        spawnChild,
        getError: () => driverError,
        wasKilled: () => killed,
        getKillSignal: () => killSignal,
      };
    }

    await t.test('unattended print-mode Chromium rehearsal: happy path (/thankyou/<job-slug> + hanging child kill)', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 1800, scenario: 'thankyou-same-job-confirmed' });
      const caseRoot = join(workspace, 'unattended-happy');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId, pdfBuf } = seedUnattendedHome(caseRoot, { now: nowIso });

      let supDone = null;
      let capturedSession = null;
      const driver = createUnattendedChromiumSpawnChild({
        sessionId: 's-unatt-happy',
        tabId: 601,
        nowIso,
        afterSubmitWaitPath: THANKYOU_SAME_JOB_PATH,
        delayedConfirm: true,
        hangAfterTerminal: true,
      });

      const startRes = await startItviecUnattended(home, jobId, {
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 25,
        maxApprovalWaitCycles: 80,
        pollIntervalMs: 25,
        spawnSupervisor: ({ supervisorConfigPath, sessionFile }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: driver.spawnChild,
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 40,
          });
          const captureSession = setInterval(() => {
            if (existsSync(sessionFile)) {
              try {
                capturedSession = JSON.parse(readFileSync(sessionFile, 'utf8'));
                clearInterval(captureSession);
              } catch {}
            }
          }, 15);
          captureSession.unref();
          return { pid: process.pid, done: supDone };
        },
      });
      if (driver.getError()) throw driver.getError();

      assert.equal(startRes.exitCode, 0, JSON.stringify(startRes.result));
      assert.equal(startRes.result.outcome, 'review', JSON.stringify(startRes.result));
      assert.equal(startRes.result.noScreenshots, true);
      assert.equal(startRes.result.screenshots, 0);
      const startJson = JSON.stringify(startRes.result);
      assert.equal(startJson.includes('approval-private.pem'), false);
      assert.equal(startJson.includes('approvalNonce'), false);
      assert.equal(startJson.includes('BEGIN PRIVATE KEY'), false);

      const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
      assert.equal(review.noScreenshots, true);
      assert.equal(review.screenshots, 0);
      assert.equal(review.job.title, 'Backend Developer (NodeJS, PostgreSQL)');
      assert.equal(review.job.company, 'GeoIntegrate');
      assert.equal(review.cv.pdf, 'Minh_Tuan_Dang_CV.pdf');
      assert.equal(review.cv.bytes, pdfBuf.length);
      assert.ok(review.jobRulesVerdict);
      assert.equal(review.jobRulesVerdict.firmLimits.passed, true);
      const fieldValues = review.fields.map((f) => String(f.onScreen ?? f.value ?? ''));
      for (const expectedText of ['Đặng Minh Tuấn', '0900000001', 'Ho Chi Minh', 'Backend Developer', 'English', 'Fluent']) {
        assert.ok(fieldValues.some((v) => v.includes(expectedText)), `expected ${expectedText} in review fields ${JSON.stringify(review.fields)}`);
      }
      assert.ok(review.fields.every((f) => typeof f.origin === 'string' && typeof f.source === 'string'));
      const reviewJson = JSON.stringify(review);
      assert.equal(reviewJson.includes('approval-private.pem'), false);
      assert.equal(reviewJson.includes('approvalNonce'), false);
      assert.equal(reviewJson.includes('BEGIN PRIVATE KEY'), false);

      const approveRes = await approveItviecUnattended(home, jobId, {
        runId: startRes.result.runId,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        pollIntervalMs: 25,
        autoReview: {
          verdict: 'passed',
          reviewSha256: review.reviewSha256,
          screenSha256: review.screenSha256,
          screenshots: 0,
          notes: 'All fields and CV match.',
        },
      });
      await supDone;
      if (driver.getError()) throw driver.getError();

      assert.equal(driver.wasKilled(), true);
      assert.equal(approveRes.exitCode, 0);
      assert.equal(approveRes.result.outcome, 'sent');

      const stats = await fetchServerStats(localOrigin);
      assert.equal(stats.postCount, 1);
      const submitted = await fetchServerSubmission(localOrigin);
      assert.equal(submitted.fields['job_application[fullname]'], 'Đặng Minh Tuấn');
      assert.equal(submitted.fields['phone_number'], '0900000001');
      assert.equal(submitted.fields['preferred_work_locations[]'], 'Ho Chi Minh');
      assert.equal(submitted.fields['job_expertise_id'], 'Backend Developer');
      assert.equal(submitted.fields['languages[0][language]'], 'English');
      assert.equal(submitted.fields['languages[0][level]'], 'Fluent');
      assert.equal(submitted.files.length, 1);
      assert.equal(submitted.files[0].byteLength, pdfBuf.length);
      assert.equal(submitted.files[0].bytesBase64, pdfBuf.toString('base64'));

      assert.equal(listPending(home).pending.length, 0);
      const appsDoc = readDocument(home, 'applications');
      const appRec = appsDoc.applications.find((a) => a.jobId === jobId);
      assert.equal(appRec?.status, 'applied');
      assert.equal(appRec?.mode, 'auto');

      assert.equal(existsSync(join(submissionDir(home, jobId), ITVIEC_UNATTENDED_SESSION_FILE)), false);
      assert.equal(existsSync(join(submissionDir(home, jobId), ITVIEC_UNATTENDED_OUTCOME_FILE)), true);
      if (capturedSession) {
        assert.equal(existsSync(capturedSession.cwd), false);
        assert.equal(existsSync(capturedSession.stateDir), false);
        assert.equal(existsSync(capturedSession.parentDir), false);
        assert.equal(existsSync(capturedSession.approvalPrivateKeyPath), false);
      }
    });

    await t.test('unattended print-mode Chromium rehearsal: --dry-run stops before submit with no hold', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 50, scenario: 'happy' });
      const caseRoot = join(workspace, 'unattended-dry-run');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId } = seedUnattendedHome(caseRoot, { now: nowIso });

      let supDone = null;
      const driver = createUnattendedChromiumSpawnChild({
        sessionId: 's-unatt-dry',
        tabId: 602,
        nowIso,
      });

      const startRes = await startItviecUnattended(home, jobId, {
        dryRun: true,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 25,
        maxApprovalWaitCycles: 80,
        pollIntervalMs: 25,
        spawnSupervisor: ({ supervisorConfigPath }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: driver.spawnChild,
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 40,
          });
          return { pid: process.pid, done: supDone };
        },
      });
      if (driver.getError()) throw driver.getError();

      assert.equal(startRes.result.outcome, 'review');
      assert.equal(startRes.result.dryRun, true);
      const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
      assert.equal(review.dryRun, true);

      const approveRes = await approveItviecUnattended(home, jobId, {
        runId: startRes.result.runId,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        pollIntervalMs: 25,
        autoReview: {
          verdict: 'passed',
          reviewSha256: review.reviewSha256,
          screenSha256: review.screenSha256,
          screenshots: 0,
          notes: 'Dry run check ok.',
        },
      });
      await supDone;
      if (driver.getError()) throw driver.getError();

      assert.equal(approveRes.exitCode, 0);
      assert.equal(approveRes.result.outcome, 'dry-run');
      assert.equal(approveRes.result.dryRun, true);
      assert.equal(approveRes.result.submitted, false);
      assert.equal(approveRes.result.held ?? false, false);
      assert.equal((await fetchServerStats(localOrigin)).postCount, 0);
      assert.equal(listPending(home).pending.length, 0);
      assert.equal(readOptionalDocument(home, 'pending').holds?.length ?? 0, 0);
    });

    await t.test('unattended print-mode Chromium rehearsal: changed form after review catches screen-unchanged-after-review', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 50, scenario: 'happy' });
      const caseRoot = join(workspace, 'unattended-changed-form');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId } = seedUnattendedHome(caseRoot, { now: nowIso });

      let supDone = null;
      const driver = createUnattendedChromiumSpawnChild({
        sessionId: 's-unatt-changed',
        tabId: 603,
        nowIso,
      });

      const startRes = await startItviecUnattended(home, jobId, {
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 25,
        maxApprovalWaitCycles: 80,
        pollIntervalMs: 25,
        spawnSupervisor: ({ supervisorConfigPath }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: driver.spawnChild,
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 40,
          });
          return { pid: process.pid, done: supDone };
        },
      });
      if (driver.getError()) throw driver.getError();

      const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
      runAb(session, profileDir, ['eval', '--stdin'], {
        input: "(() => { const el = document.getElementById('apply-policy-notice'); el.textContent = 'By clicking Send my CV, you agree to the updated ITviec Terms & Conditions and Privacy Policy for GeoIntegrate.'; })()",
      });

      const approveRes = await approveItviecUnattended(home, jobId, {
        runId: startRes.result.runId,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        pollIntervalMs: 25,
        autoReview: {
          verdict: 'passed',
          reviewSha256: review.reviewSha256,
          screenSha256: review.screenSha256,
          screenshots: 0,
          notes: 'Reviewed before mutation.',
        },
      });
      await supDone;
      if (driver.getError()) throw driver.getError();

      assert.equal(approveRes.exitCode, 3);
      assert.equal(approveRes.result.outcome, 'stopped');
      assert.ok(approveRes.result.failedChecks.includes('screen-unchanged-after-review'));
      assert.equal(approveRes.result.held, true);
      assert.equal(approveRes.result.tabClosed, true);
      assert.equal((await fetchServerStats(localOrigin)).postCount, 0);
      assert.equal(listPending(home).pending.length, 0);
    });

    await t.test('unattended print-mode Chromium rehearsal: forged, wrong-review, failed-review, and replayed approval stops', async () => {
      const nowIso = '2026-12-27T00:00:00.000Z';

      for (const stopCase of ['forged', 'wrong-review-then-failed', 'replayed']) {
        await resetServerSubmission(localOrigin, { postDelayMs: 50, scenario: 'happy' });
        const caseRoot = join(workspace, `unattended-stop-${stopCase}`);
        mkdirSync(caseRoot, { recursive: true });
        const { home, jobId } = seedUnattendedHome(caseRoot, { now: nowIso });

        let supDone = null;
        let driverPolicy = null;
        const driver = createUnattendedChromiumSpawnChild({
          sessionId: `s-unatt-${stopCase}`,
          tabId: 604,
          nowIso,
        });

        const startRes = await startItviecUnattended(home, jobId, {
          account: { account: { email: 'jane@example.com' } },
          now: nowIso,
          timeZone: 'Asia/Ho_Chi_Minh',
          env: {},
          platform: 'darwin',
          checkHost: () => ({ ok: true }),
          checkCli: () => {},
          checkHookAndTools: async () => ({ ok: true }),
          notify: () => {},
          approvalWaitSliceMs: 25,
          maxApprovalWaitCycles: 80,
          pollIntervalMs: 25,
          spawnSupervisor: ({ supervisorConfigPath, policy }) => {
            driverPolicy = policy;
            supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
              spawnChild: driver.spawnChild,
              notify: () => {},
              pollIntervalMs: 25,
              closeGraceMs: 40,
            });
            return { pid: process.pid, done: supDone };
          },
        });
        if (driver.getError()) throw driver.getError();

        const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
        const sessionFile = join(submissionDir(home, jobId), ITVIEC_UNATTENDED_SESSION_FILE);
        const sess = JSON.parse(readFileSync(sessionFile, 'utf8'));

        if (stopCase === 'forged') {
          const attackerKeys = generateItviecApprovalKeyPair();
          writePrivateJson(
            sess.approvalFile,
            signItviecAutoDecision({ version: 1, decision: 'approved', jobId: sess.jobId }, attackerKeys.privateKeyPem),
          );
          const out = await supDone;
          assert.equal(out.outcome, 'stopped');
          assert.ok(out.failedChecks.includes('approval-forged'));
        } else if (stopCase === 'replayed') {
          const state = JSON.parse(readFileSync(sess.stateFile, 'utf8'));
          const privPem = readFileSync(sess.approvalPrivateKeyPath, 'utf8');
          writePrivateJson(
            sess.approvalFile,
            signItviecAutoDecision({
              version: 1,
              decision: 'approved',
              jobId: driverPolicy.jobId,
              runId: driverPolicy.runId,
              lockId: driverPolicy.lockId,
              canonicalUrl: driverPolicy.canonicalUrl,
              accountEmail: driverPolicy.accountEmail,
              planSha256: state.planSha256,
              screenSha256: state.screenSha256,
              reviewSha256: state.reviewSha256,
              stagedPdfSha256: driverPolicy.stagedPdfSha256,
              stagedPdfBytes: driverPolicy.stagedPdfBytes,
              dryRun: false,
              nonce: 'replayed-wrong-nonce',
              autoReview: {
                verdict: 'passed',
                screenSha256: state.screenSha256,
                reviewSha256: state.reviewSha256,
                screenshots: 0,
                notes: 'Replayed',
              },
              issuedAt: nowIso,
              expiresAt: state.approvalExpiresAt,
            }, privPem),
          );
          const out = await supDone;
          assert.equal(out.outcome, 'stopped');
          assert.ok(out.failedChecks.includes('approval-replayed'));
        } else {
          await assert.rejects(
            () => approveItviecUnattended(home, jobId, {
              runId: startRes.result.runId,
              account: { account: { email: 'jane@example.com' } },
              now: nowIso,
              autoReview: {
                verdict: 'passed',
                reviewSha256: 'f'.repeat(64),
                screenSha256: review.screenSha256,
                screenshots: 0,
                notes: 'Wrong review hash.',
              },
            }),
            /does not match/,
          );

          const failRes = await approveItviecUnattended(home, jobId, {
            runId: startRes.result.runId,
            account: { account: { email: 'jane@example.com' } },
            now: nowIso,
            pollIntervalMs: 25,
            autoReview: {
              verdict: 'failed',
              reviewSha256: review.reviewSha256,
              screenSha256: review.screenSha256,
              screenshots: 0,
              notes: 'Reviewer flagged mismatch.',
            },
          });
          await supDone;
          assert.equal(failRes.exitCode, 3);
          assert.equal(failRes.result.outcome, 'stopped');
          assert.equal(failRes.result.kind, 'review-failed');
          assert.equal(failRes.result.held, true);
          assert.equal(failRes.result.tabClosed, true);
        }

        if (driver.getError()) throw driver.getError();
        assert.equal((await fetchServerStats(localOrigin)).postCount, 0);
        assert.equal(listPending(home).pending.length, 0);
      }
    });

    await t.test('unattended print-mode Chromium rehearsal: hanging child after unconfirmed submit preserves pending.json', async () => {
      await resetServerSubmission(localOrigin, { postDelayMs: 120, scenario: 'unclear-confirmation' });
      const caseRoot = join(workspace, 'unattended-unconfirmed-hang');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId } = seedUnattendedHome(caseRoot, { now: nowIso });

      let supDone = null;
      let capturedSession = null;
      const driver = createUnattendedChromiumSpawnChild({
        sessionId: 's-unatt-unconfirmed',
        tabId: 605,
        nowIso,
        afterSubmitWaitPath: UNCLEAR_PATH,
        confirmReads: 6,
        hangAfterTerminal: true,
      });

      const startRes = await startItviecUnattended(home, jobId, {
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        timeZone: 'Asia/Ho_Chi_Minh',
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 25,
        maxApprovalWaitCycles: 80,
        pollIntervalMs: 25,
        spawnSupervisor: ({ supervisorConfigPath, sessionFile }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: driver.spawnChild,
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 40,
          });
          const captureSession = setInterval(() => {
            if (existsSync(sessionFile)) {
              try {
                capturedSession = JSON.parse(readFileSync(sessionFile, 'utf8'));
                clearInterval(captureSession);
              } catch {}
            }
          }, 15);
          captureSession.unref();
          return { pid: process.pid, done: supDone };
        },
      });
      if (driver.getError()) throw driver.getError();

      const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
      const approveRes = await approveItviecUnattended(home, jobId, {
        runId: startRes.result.runId,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        pollIntervalMs: 25,
        autoReview: {
          verdict: 'passed',
          reviewSha256: review.reviewSha256,
          screenSha256: review.screenSha256,
          screenshots: 0,
          notes: 'Submit allowed.',
        },
      });
      await supDone;
      if (driver.getError()) throw driver.getError();

      assert.equal(driver.wasKilled(), true);
      assert.equal(approveRes.exitCode, 3);
      assert.equal(approveRes.result.outcome, 'unconfirmed');
      assert.equal(approveRes.result.pendingPreserved, true);
      assert.equal((await fetchServerStats(localOrigin)).postCount, 1);
      const pending = listPending(home).pending;
      assert.equal(pending.length, 1);
      assert.equal(pending[0].jobId, jobId);
      if (capturedSession) {
        assert.equal(existsSync(capturedSession.cwd), false);
        assert.equal(existsSync(capturedSession.stateDir), false);
        assert.equal(existsSync(capturedSession.parentDir), false);
        assert.equal(existsSync(capturedSession.approvalPrivateKeyPath), false);
      }
    });

    await t.test('unattended print-mode Chromium rehearsal: PR 172+173 job-page confirmation fallback settles as sent', async () => {
      await resetServerSubmission(localOrigin, {
        postDelayMs: 120,
        scenario: 'unknown-after-submit',
        postJobPageState: 'confirmed-today',
      });
      const caseRoot = join(workspace, 'unattended-job-page-fallback');
      mkdirSync(caseRoot, { recursive: true });
      const nowIso = '2026-12-27T00:00:00.000Z';
      const { home, jobId } = seedUnattendedHome(caseRoot, { now: nowIso });

      let supDone = null;
      const driver = createUnattendedChromiumSpawnChild({
        sessionId: 's-unatt-fallback',
        tabId: 606,
        nowIso,
        afterSubmitWaitPath: '/job-apply/thanks/987654',
        confirmReads: 1,
        expectFallback: true,
        postJobPageState: 'confirmed-today',
      });

      const startRes = await startItviecUnattended(home, jobId, {
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        timeZone: 'Asia/Ho_Chi_Minh',
        jobPageConfirmWaitMs: 0,
        env: {},
        platform: 'darwin',
        checkHost: () => ({ ok: true }),
        checkCli: () => {},
        checkHookAndTools: async () => ({ ok: true }),
        notify: () => {},
        approvalWaitSliceMs: 25,
        maxApprovalWaitCycles: 80,
        pollIntervalMs: 25,
        spawnSupervisor: ({ supervisorConfigPath }) => {
          supDone = runUnattendedSupervisorProcess(supervisorConfigPath, {
            spawnChild: driver.spawnChild,
            notify: () => {},
            pollIntervalMs: 25,
            closeGraceMs: 40,
          });
          return { pid: process.pid, done: supDone };
        },
      });
      if (driver.getError()) throw driver.getError();

      const review = readItviecUnattendedReview(home, jobId, { runId: startRes.result.runId, now: nowIso });
      const approveRes = await approveItviecUnattended(home, jobId, {
        runId: startRes.result.runId,
        account: { account: { email: 'jane@example.com' } },
        now: nowIso,
        pollIntervalMs: 25,
        autoReview: {
          verdict: 'passed',
          reviewSha256: review.reviewSha256,
          screenSha256: review.screenSha256,
          screenshots: 0,
          notes: 'Fallback confirm check.',
        },
      });
      await supDone;
      if (driver.getError()) throw driver.getError();

      assert.equal(approveRes.exitCode, 0);
      assert.equal(approveRes.result.outcome, 'sent');
      assert.equal(approveRes.result.confirmationSource, 'job-page');
      assert.equal((await fetchServerStats(localOrigin)).postCount, 1);
      assert.equal(listPending(home).pending.length, 0);
      const appRec = readDocument(home, 'applications').applications.find((a) => a.jobId === jobId);
      assert.equal(appRec?.confirmationSource, 'job-page');
      assert.equal(appRec?.mode, 'auto');
    });
  });
}
