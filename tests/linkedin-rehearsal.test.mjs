import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { bindApplicationsAccount } from '../scripts/lib/applications.mjs';
import { DIALOG_OUTLINE_FILE, SEND_APPROVAL_FILE, prepareApply, readSendApproval, submissionDir } from '../scripts/lib/apply.mjs';
import { fillApply, readReviewContent, sendApply } from '../scripts/lib/apply-run.mjs';
import { buildCvDecisionRecord } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { revealedField } from '../scripts/lib/form-page.mjs';
import {
  LINKEDIN_ONE_PAGE_RESUME_SHAPE,
  LINKEDIN_OWN_EMAIL_ENABLE_CMD,
  LINKEDIN_OWN_EMAIL_NOTE,
  LINKEDIN_OWN_EMAIL_ORIGIN,
} from '../scripts/lib/linkedin-apply.mjs';
import { createLinkedInBrowser } from '../scripts/lib/linkedin-browser.mjs';
import { answerQuestion, loadForm, saveForm } from '../scripts/lib/questions.mjs';
import { enableApply, enableLinkedinOwnEmail, setApplicant, upsertProfile } from '../scripts/lib/settings.mjs';
import { browserSessions, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const probe = spawnSync('agent-browser', ['--version'], { encoding: 'utf8' });
const hasAgentBrowser = !probe.error && probe.status === 0;

const NOW = '2026-12-01T10:00:00.000Z';
const TZ = 'Asia/Ho_Chi_Minh';
const LINKEDIN_ACCOUNT = { account: { email: 'alex@example.com' } };
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n', 'latin1');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REHEARSAL_LIMITS = {
  formReadyMs: 10000,
  resumeMs: { greenhouse: 10000, lever: 10000, ashby: 10000, linkedin: 10000 },
  uploadNoticeMs: 5000,
  pollMs: 250,
  settleMs: 100,
  suggestMs: 5000,
  passes: 3,
  confirmMs: 10000,
  resultMs: 5000,
  strikes: 3,
  linkedinPages: 10,
};

const COMMON_STYLE = `
  body { font-family: system-ui, sans-serif; margin: 24px; color: #191919; }
  dialog[open] {
    width: 560px;
    border: 1px solid #d0d0d0;
    border-radius: 10px;
    padding: 0;
    margin: 16px auto;
    position: relative;
  }
  header { padding: 14px 20px; border-bottom: 1px solid #e5e5e5; }
  [data-testid="dialog-content"] {
    height: 360px;
    overflow-y: auto;
    padding: 16px 20px;
  }
  [data-dialog-dismiss] {
    position: absolute;
    top: 12px;
    right: 12px;
    width: 28px;
    height: 28px;
  }
  footer {
    padding: 12px 0 4px;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .sr-only-control {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
    opacity: 0;
    pointer-events: none;
  }
  .toggle-label {
    display: inline-block;
    width: 22px;
    height: 22px;
    border: 2px solid #0a66c2;
    border-radius: 4px;
    background: #ffffff;
    cursor: pointer;
    vertical-align: middle;
  }
  input:checked + .toggle-label {
    background: #0a66c2;
  }
  .resume-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border: 1px solid #e0e0e0;
    border-radius: 6px;
    padding: 8px 12px;
    margin-bottom: 8px;
  }
  .follow-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 16px 0;
  }
`;

const DEFAULT_ONE_PAGE_EMAIL_OPTIONS = [
  'alex.alt@example.com',
  'alex@example.com',
  'alex.work@example.com',
  'alex.dev@example.com',
  'alex.personal@example.com',
];

function buildLarionOnePageHtml({
  linkInsideFollowLabel = false,
  uploadDelayMs = 1200,
  toastDurationMs = 10000,
  emailOptions = DEFAULT_ONE_PAGE_EMAIL_OPTIONS,
  selectedEmail = 'alex.alt@example.com',
} = {}) {
  const emailOptionsHtml = emailOptions
    .map((opt) => `<option value="${opt}"${opt === selectedEmail ? ' selected=""' : ''}>${opt}</option>`)
    .join('');
  const savedNames = [
    'Alex_Example_CV.pdf',
    'Alex_Example_Old.pdf',
    'Alex_Example_Archive.pdf',
    'Alex_Example_Archive.pdf',
    ...Array.from({ length: 17 }, (_, i) => `Saved_CV_${i + 5}.pdf`),
  ];
  const savedRowsHtml = savedNames
    .map((name, idx) => {
      const checkedAttr = idx === 0 ? ' checked=""' : '';
      return `<div data-display-contents="true"><div class="resume-row"><div><div role="button" tabindex="0" componentkey="saved-btn-${idx}"><div componentkey="saved-btn-${idx}"><div><p>PDF</p></div><div><div><div><p><span>${name}</span></p></div></div><p>12/${(idx % 28) + 1}/2026</p></div></div></div><a tabindex="0" href="https://www.linkedin.com/ambry/?x-li-ambry-ep=SCRUBBED_${idx}" target="_blank" componentkey="saved-link-${idx}"><svg role="img" width="16" height="16"></svg></a></div><div><div aria-label="${name}" style="position:relative"><input id="_r_saved_${idx}_" class="sr-only-control" aria-label="${name}" tabindex="0" type="radio"${checkedAttr} name="radio-group-_r_16_"><label class="toggle-label" for="_r_saved_${idx}_"></label></div></div></div></div>`;
    })
    .join('');

  const followLabelContent = linkInsideFollowLabel
    ? '<a href="https://larion.example/page">LARION</a>'
    : '';
  const followLabelClass = linkInsideFollowLabel ? '' : ' class="toggle-label"';
  const followLabelStyle = linkInsideFollowLabel ? ' style="display:inline-block;padding:4px 8px;border:1px solid #0a66c2"' : '';

  const avatarSvg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#0a66c2"/></svg>');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Senior Backend Engineer - LARION | LinkedIn</title>
  <style>${COMMON_STYLE}</style>
</head>
<body>
  <main>
    <section aria-label="Primary content">
      <h1>Senior Backend Engineer</h1>
      <p>LARION · Ho Chi Minh City, Vietnam (Remote)</p>
      <div id="apply-action">
        <button type="button" id="open-easy-apply" componentkey="00000000-0000-4000-8000-000000000003" aria-label="Easy Apply to this job"><span>Easy Apply</span></button>
      </div>
    </section>
  </main>
  <template id="easy-apply-template">
    <dialog data-testid="dialog" aria-labelledby="dialog-header" open="">
      <button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span>×</span></button>
      <div>
        <header id="dialog-header"><h2>Apply to LARION</h2></header>
        <div data-testid="dialog-content">
          <div data-sdui-screen="com.linkedin.sdui.flagshipnav.jobs.easyapply.EasyApply">
            <div data-display-contents="true">
              <div componentkey="9001691e-e8b4-41d2-afe0-36483d8a9082">
                <div>
                  <div>
                    <div id="471ecec8-f4cb-45d4-92b3-f3103ac97899">100 percent complete</div>
                  </div>
                  <div>
                    <div data-testid="lazy-column" data-component-type="LazyColumn">
                      <div>
                        <p>Contact info</p>
                        <div>
                          <div>
                            <div><figure aria-hidden="true"><svg aria-hidden="true" width="16" height="16"></svg><img alt="Alex" src="${avatarSvg}"></figure></div>
                            <div><div><p><span>Alex Example</span></p></div></div>
                            <div><p><span>Senior Engineer at Example Corp</span></p></div>
                            <p>Testland</p>
                          </div>
                        </div>
                        <div>
                          <label for="_r_11_"><div>Email*</div></label>
                          <div>
                            <select id="_r_11_" required="">
                              <option value="" disabled="" hidden="">Select an option</option>
                              ${emailOptionsHtml}
                            </select>
                          </div>
                        </div>
                        <div>
                          <div>
                            <label for="_r_13_"><div>Phone country code*</div></label>
                            <div>
                              <select id="_r_13_" required="">
                                <option value="" disabled="" hidden="">Select an option</option>
                                <option value="vn" selected="">Vietnam (+84)</option>
                                <option value="us">United States (+1)</option>
                              </select>
                            </div>
                          </div>
                          <div componentkey="easyApplyFieldFocus_ea.q::32963561396::PHONE_MOBILE::phoneNumber.validation">
                            <label for="_r_15_"><div>Phone*</div></label>
                            <div><input required="" id="_r_15_" dir="auto" aria-describedby="_r_15_-info" type="tel" value="0123456789"></div>
                          </div>
                        </div>
                      </div>
                      <div>
                        <div><p>Resume*</p><p>Select or upload a resume in DOC, DOCX, or PDF format that is less than 2MB</p></div>
                        <div>
                          <fieldset aria-describedby="error-message-_r_16_" role="radiogroup">
                            <div>
                              <div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>
                              ${savedRowsHtml}
                            </div>
                          </fieldset>
                          <div><button type="button" id="upload-resume-btn" componentkey="ef218b86-c3e4-4ad1-a8ec-43434a3cbe37"><span><span>Upload resume</span></span></button></div>
                        </div>
                      </div>
                      <div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">
                        <div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">
                          <div class="follow-row">
                            <div style="position:relative">
                              <input id="_r_5g_" class="sr-only-control" tabindex="0" aria-label="Follow LARION to stay up to date with their page" type="checkbox" checked="">
                              <label${followLabelClass}${followLabelStyle} for="_r_5g_">${followLabelContent}</label>
                            </div>
                            <div><p>Follow LARION to stay up to date with their page</p></div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div>
                    <hr role="presentation">
                    <footer><button type="button" id="submit-easy-apply" componentkey="78309afa-b331-46c7-998a-b2b5ad206357"><span><span>Submit application</span></span></button></footer>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <section><h2 data-testid="toasts-title">0 notifications</h2></section>
    </dialog>
  </template>
  <script>
    document.getElementById('open-easy-apply').addEventListener('click', () => {
      if (document.querySelector('dialog[open]')) return;
      const tpl = document.getElementById('easy-apply-template');
      document.body.appendChild(tpl.content.cloneNode(true));
      const dialog = document.querySelector('dialog[open]');

      const uploadBtn = dialog.querySelector('#upload-resume-btn');
      uploadBtn.addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.pdf';
        input.addEventListener('change', () => {
          const file = input.files && input.files[0];
          if (!file) return;
          setTimeout(() => {
            for (const radio of dialog.querySelectorAll('input[name="radio-group-_r_16_"]')) {
              radio.checked = false;
            }
            const slot = dialog.querySelector('#easyApplyUploadedResumeRef');
            slot.innerHTML = '';
            const outer = document.createElement('div');
            outer.setAttribute('data-display-contents', 'true');
            const row = document.createElement('div');
            row.className = 'resume-row';
            const left = document.createElement('div');
            const roleBtn = document.createElement('div');
            roleBtn.setAttribute('role', 'button');
            roleBtn.tabIndex = 0;
            const pPdf = document.createElement('p');
            pPdf.textContent = 'PDF';
            const pName = document.createElement('p');
            const spanName = document.createElement('span');
            spanName.textContent = file.name;
            pName.appendChild(spanName);
            const pDate = document.createElement('p');
            pDate.textContent = '12/12/2026';
            roleBtn.append(pPdf, pName, pDate);
            left.appendChild(roleBtn);
            const right = document.createElement('div');
            const labelWrap = document.createElement('div');
            labelWrap.setAttribute('aria-label', file.name);
            labelWrap.style.position = 'relative';
            const radio = document.createElement('input');
            radio.id = '_r_uploaded_';
            radio.className = 'sr-only-control';
            radio.setAttribute('aria-label', file.name);
            radio.tabIndex = 0;
            radio.type = 'radio';
            radio.checked = true;
            radio.name = 'radio-group-_r_16_';
            const lbl = document.createElement('label');
            lbl.className = 'toggle-label';
            lbl.setAttribute('for', '_r_uploaded_');
            labelWrap.append(radio, lbl);
            right.appendChild(labelWrap);
            row.append(left, right);
            outer.appendChild(row);
            slot.appendChild(outer);

            const toastSection = dialog.querySelector('section');
            toastSection.innerHTML = '<h2 data-testid="toasts-title">1 notification</h2><div role="alert"><p>Resume uploaded successfully</p><button type="button" aria-label="Dismiss notification">×</button></div>';
            setTimeout(() => {
              if (toastSection.isConnected) {
                toastSection.innerHTML = '<h2 data-testid="toasts-title">0 notifications</h2>';
              }
            }, ${toastDurationMs});
          }, ${uploadDelayMs});
        });
        input.click();
      });

      const submitBtn = dialog.querySelector('#submit-easy-apply');
      submitBtn.addEventListener('click', () => {
        const emailEl = dialog.querySelector('#_r_11_');
        const phoneEl = dialog.querySelector('#_r_15_');
        const checkedRadio = dialog.querySelector('input[name="radio-group-_r_16_"]:checked');
        const slot = dialog.querySelector('#easyApplyUploadedResumeRef');
        const followEl = dialog.querySelector('#_r_5g_');
        const submitted = {
          email: emailEl ? emailEl.value : '',
          phone: phoneEl ? phoneEl.value : '',
          selectedResumeId: checkedRadio ? checkedRadio.id : '',
          selectedResumeName: checkedRadio ? (checkedRadio.getAttribute('aria-label') || '') : '',
          inUploadSlot: Boolean(checkedRadio && slot && slot.contains(checkedRadio)),
          followChecked: Boolean(followEl && followEl.checked),
        };
        window.__submittedState = submitted;
        fetch('/__submitted', {
          method: 'POST',
          keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(submitted),
        });
        dialog.remove();
        document.getElementById('apply-action').innerHTML = '<p>Applied 1 second ago</p>';
        const sentDialog = document.createElement('dialog');
        sentDialog.open = true;
        sentDialog.innerHTML = '<h2>Application sent</h2><p>Your application was sent to LARION!</p><button type="button">Done</button>';
        document.body.appendChild(sentDialog);
      });
    });
  </script>
</body>
</html>`;
}

function buildMultiPageHiddenQuestionsHtml({
  emailOptions = ['alex@example.com'],
  selectedEmail = 'alex@example.com',
} = {}) {
  const emailOptionsHtml = emailOptions
    .map((opt) => `<option value="${opt}"${opt === selectedEmail ? ' selected=""' : ''}>${opt}</option>`)
    .join('');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Staff Platform Engineer - Example Labs | LinkedIn</title>
  <style>${COMMON_STYLE}</style>
</head>
<body>
  <main>
    <section aria-label="Primary content">
      <h1>Staff Platform Engineer</h1>
      <p>Example Labs · Remote</p>
      <div id="apply-action">
        <button type="button" id="open-easy-apply" aria-label="Easy Apply to this job"><span>Easy Apply</span></button>
      </div>
    </section>
  </main>
  <script>
    const state = {
      email: ${JSON.stringify(selectedEmail)},
      phoneCountry: 'Vietnam (+84)',
      phone: '0123456789',
      resumeName: 'Old_Resume.pdf',
      q1: 'No',
      q2: ['Python', 'Java'],
      follow: true,
    };
    let currentStep = null;

    function renderDialog() {
      const existing = document.querySelector('dialog[open]');
      if (existing) existing.remove();
      const dialog = document.createElement('dialog');
      dialog.setAttribute('data-testid', 'dialog');
      dialog.setAttribute('aria-labelledby', 'dialog-header');
      dialog.open = true;

      let bodyHtml = '';
      let footerHtml = '';
      if (currentStep === 'contact') {
        bodyHtml = \`
          <div id="prog">25 percent complete</div>
          <p componentkey="sduiA11y_screenStart">1/4 pages</p>
          <div data-testid="lazy-column" data-component-type="LazyColumn">
            <div>
              <p>Contact info</p>
              <div><label for="_r_11_"><div>Email*</div></label><select id="_r_11_" required="">${emailOptionsHtml}</select></div>
              <div><label for="_r_13_"><div>Phone country code*</div></label><select id="_r_13_" required=""><option value="vn" selected="">Vietnam (+84)</option></select></div>
              <div componentkey="easyApplyFieldFocus_ea.q::32963561396::PHONE_MOBILE::phoneNumber.validation"><label for="_r_15_"><div>Phone*</div></label><input required="" id="_r_15_" type="tel" value="\${state.phone}"></div>
            </div>
          </div>\`;
        footerHtml = '<button type="button" id="next-btn"><span><span>Next</span></span></button>';
      } else if (currentStep === 'resume') {
        bodyHtml = \`
          <div id="prog">50 percent complete</div>
          <p componentkey="sduiA11y_screenStart">2/4 pages</p>
          <div data-testid="lazy-column" data-component-type="LazyColumn">
            <div>
              <div><p>Resume*</p><p>Select or upload a resume in DOC, DOCX, or PDF format that is less than 2MB</p></div>
              <div>
                <fieldset aria-describedby="error-message-_r_16_" role="radiogroup">
                  <div>
                    <div id="easyApplyUploadedResumeRef" componentkey="easyApplyUploadedResumeRef"></div>
                    <div data-display-contents="true"><div class="resume-row"><div><div role="button" tabindex="0"><p>PDF</p><p><span>Old_Resume.pdf</span></p><p>12/1/2026</p></div></div><div><div aria-label="Old_Resume.pdf" style="position:relative"><input id="_r_1a_" class="sr-only-control" aria-label="Old_Resume.pdf" type="radio" checked="" name="radio-group-_r_16_"><label class="toggle-label" for="_r_1a_"></label></div></div></div></div>
                  </div>
                </fieldset>
                <div><button type="button" id="upload-resume-btn"><span><span>Upload resume</span></span></button></div>
              </div>
            </div>
          </div>\`;
        footerHtml = '<button type="button" id="next-resume-btn"><span><span>Next</span></span></button>';
      } else if (currentStep === 'questions') {
        const q1Yes = state.q1 === 'Yes' ? 'checked=""' : '';
        const q1No = state.q1 === 'No' ? 'checked=""' : '';
        const pyChecked = state.q2.includes('Python') ? 'checked=""' : '';
        const javaChecked = state.q2.includes('Java') ? 'checked=""' : '';
        const pgChecked = state.q2.includes('PostgreSQL') ? 'checked=""' : '';
        bodyHtml = \`
          <div id="prog">75 percent complete</div>
          <p componentkey="sduiA11y_screenStart">3/4 pages</p>
          <div data-testid="lazy-column" data-component-type="LazyColumn">
            <div>
              <p>Additional Questions</p>
              <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_92000001">
                <p>Are you legally authorized to work remotely?*</p>
                <fieldset role="radiogroup">
                  <div><div><div style="position:relative"><input id="_r_q1_yes_" class="sr-only-control" aria-label="Are you legally authorized to work remotely?" type="radio" name="rg_q1" \${q1Yes}><label class="toggle-label" for="_r_q1_yes_"></label></div><div><p>Yes</p></div></div></div>
                  <div><div><div style="position:relative"><input id="_r_q1_no_" class="sr-only-control" aria-label="Are you legally authorized to work remotely?" type="radio" name="rg_q1" \${q1No}><label class="toggle-label" for="_r_q1_no_"></label></div><div><p>No</p></div></div></div>
                </fieldset>
              </div>
              <div componentkey="easyApplyFieldFocus_ea_validation_p2_0_92000002">
                <p>Which stacks do you use daily?*</p>
                <fieldset>
                  <div><div><div style="position:relative"><input id="_r_q2_py_" class="sr-only-control" aria-label="Which stacks do you use daily?" type="checkbox" \${pyChecked}><label class="toggle-label" for="_r_q2_py_"></label></div><div><p>Python</p></div></div></div>
                  <div><div><div style="position:relative"><input id="_r_q2_java_" class="sr-only-control" aria-label="Which stacks do you use daily?" type="checkbox" \${javaChecked}><label class="toggle-label" for="_r_q2_java_"></label></div><div><p>Java</p></div></div></div>
                  <div><div><div style="position:relative"><input id="_r_q2_pg_" class="sr-only-control" aria-label="Which stacks do you use daily?" type="checkbox" \${pgChecked}><label class="toggle-label" for="_r_q2_pg_"></label></div><div><p>PostgreSQL</p></div></div></div>
                </fieldset>
              </div>
            </div>
          </div>\`;
        footerHtml = '<button type="button" id="review-btn"><span><span>Review</span></span></button>';
      } else if (currentStep === 'review') {
        const followChecked = state.follow ? 'checked=""' : '';
        bodyHtml = \`
          <div id="prog">100 percent complete</div>
          <p componentkey="sduiA11y_screenStart">4/4 pages</p>
          <div data-testid="lazy-column" data-component-type="LazyColumn">
            <div>
              <div><h3>Review your application</h3></div>
              <div><p>Email</p><p>\${state.email}</p><p>Phone</p><p>\${state.phone}</p><p>CV</p><p>\${state.resumeName}</p></div>
              <div><p>Are you legally authorized to work remotely?</p><p>\${state.q1}</p></div>
              <div><p>Which stacks do you use daily?</p><p>\${state.q2.join(', ')}</p></div>
              <div componentkey="68a4dbd3-abd5-4470-b8ea-fc8b04648c03">
                <div class="follow-row">
                  <div style="position:relative">
                    <input id="_r_5g_" class="sr-only-control" tabindex="0" aria-label="Follow Example Labs to stay up to date with their page" type="checkbox" \${followChecked}>
                    <label class="toggle-label" for="_r_5g_"></label>
                  </div>
                  <div><p>Follow Example Labs to stay up to date with their page</p></div>
                </div>
              </div>
            </div>
          </div>\`;
        footerHtml = '<button type="button" id="submit-btn"><span><span>Submit application</span></span></button>';
      }

      dialog.innerHTML = \`
        <button type="button" data-dialog-dismiss="" aria-label="Dismiss"><span>×</span></button>
        <div>
          <header id="dialog-header"><h2>Apply to Example Labs</h2></header>
          <div data-testid="dialog-content">
            <div data-sdui-screen="com.linkedin.sdui.flagshipnav.jobs.easyapply.EasyApply">
              <div>\${bodyHtml}<div><hr role="presentation"><footer>\${footerHtml}</footer></div></div>
            </div>
          </div>
        </div>
        <section><h2 data-testid="toasts-title">0 notifications</h2></section>\`;
      document.body.appendChild(dialog);

      const nextBtn = dialog.querySelector('#next-btn');
      if (nextBtn) {
        nextBtn.addEventListener('click', () => {
          currentStep = 'resume';
          renderDialog();
        });
      }
      const uploadBtn = dialog.querySelector('#upload-resume-btn');
      if (uploadBtn) {
        uploadBtn.addEventListener('click', () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.pdf';
          input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            if (!file) return;
            state.resumeName = file.name;
            for (const radio of dialog.querySelectorAll('input[name="radio-group-_r_16_"]')) radio.checked = false;
            const slot = dialog.querySelector('#easyApplyUploadedResumeRef');
            slot.innerHTML = '';
            const outer = document.createElement('div');
            outer.setAttribute('data-display-contents', 'true');
            const row = document.createElement('div');
            row.className = 'resume-row';
            const roleBtn = document.createElement('div');
            roleBtn.setAttribute('role', 'button');
            roleBtn.tabIndex = 0;
            const pPdf = document.createElement('p');
            pPdf.textContent = 'PDF';
            const pName = document.createElement('p');
            const spanName = document.createElement('span');
            spanName.textContent = file.name;
            pName.appendChild(spanName);
            const pDate = document.createElement('p');
            pDate.textContent = '12/12/2026';
            roleBtn.append(pPdf, pName, pDate);
            const wrap = document.createElement('div');
            wrap.setAttribute('aria-label', file.name);
            wrap.style.position = 'relative';
            const r = document.createElement('input');
            r.id = '_r_uploaded_';
            r.className = 'sr-only-control';
            r.setAttribute('aria-label', file.name);
            r.tabIndex = 0;
            r.type = 'radio';
            r.checked = true;
            r.name = 'radio-group-_r_16_';
            const lbl = document.createElement('label');
            lbl.className = 'toggle-label';
            lbl.setAttribute('for', '_r_uploaded_');
            wrap.append(r, lbl);
            row.append(roleBtn, wrap);
            outer.appendChild(row);
            slot.appendChild(outer);
          });
          input.click();
        });
      }
      const nextResumeBtn = dialog.querySelector('#next-resume-btn');
      if (nextResumeBtn) {
        nextResumeBtn.addEventListener('click', () => {
          currentStep = 'questions';
          renderDialog();
        });
      }
      const reviewBtn = dialog.querySelector('#review-btn');
      if (reviewBtn) {
        reviewBtn.addEventListener('click', () => {
          state.q1 = dialog.querySelector('#_r_q1_yes_').checked ? 'Yes' : 'No';
          const picks = [];
          if (dialog.querySelector('#_r_q2_py_').checked) picks.push('Python');
          if (dialog.querySelector('#_r_q2_java_').checked) picks.push('Java');
          if (dialog.querySelector('#_r_q2_pg_').checked) picks.push('PostgreSQL');
          state.q2 = picks;
          currentStep = 'review';
          renderDialog();
        });
      }
      const followEl = dialog.querySelector('#_r_5g_');
      if (followEl) {
        followEl.addEventListener('change', () => {
          state.follow = followEl.checked;
        });
      }
      const submitBtn = dialog.querySelector('#submit-btn');
      if (submitBtn) {
        submitBtn.addEventListener('click', () => {
          const submitted = {
            email: state.email,
            phone: state.phone,
            selectedResumeName: state.resumeName,
            followChecked: Boolean(state.follow),
          };
          fetch('/__submitted', {
            method: 'POST',
            keepalive: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(submitted),
          });
          dialog.remove();
          document.getElementById('apply-action').innerHTML = '<p>Applied 1 second ago</p>';
          const sentDialog = document.createElement('dialog');
          sentDialog.open = true;
          sentDialog.innerHTML = '<h2>Application sent</h2><p>Your application was sent to Example Labs!</p><button type="button">Done</button>';
          document.body.appendChild(sentDialog);
        });
      }
    }

    document.getElementById('open-easy-apply').addEventListener('click', () => {
      currentStep = 'contact';
      renderDialog();
    });
  </script>
</body>
</html>`;
}

async function startLocalLinkedInServer(t, routes) {
  const workerScript = `
    import { createServer } from 'node:http';
    import { parentPort, workerData } from 'node:worker_threads';

    const { routes } = workerData;
    const submitted = [];
    const requests = [];

    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith('/__')) {
        requests.push({ method: req.method, pathname: url.pathname });
      }
      if (url.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(req.method === 'HEAD' ? '' : 'User-agent: *\\nDisallow:\\n');
        return;
      }
      if (url.pathname === '/__submitted' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            submitted.push(JSON.parse(body));
          } catch {
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
        return;
      }
      if (url.pathname === '/__submitted' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify(submitted));
        return;
      }
      if (url.pathname === '/__requests' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify(requests));
        return;
      }
      const html = routes[url.pathname];
      if (html) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'li_at=rehearsal-token; Path=/',
        });
        res.end(html);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    });

    server.listen(0, '127.0.0.1', () => {
      parentPort.postMessage({ type: 'listening', port: server.address().port });
    });
  `;
  const worker = new Worker(workerScript, { eval: true, workerData: { routes } });
  const port = await new Promise((resolve, reject) => {
    worker.once('message', (msg) => {
      if (msg?.type === 'listening') resolve(msg.port);
    });
    worker.once('error', reject);
  });
  t.after(() => worker.terminate());
  return {
    port,
    async getSubmitted() {
      const res = await fetch(`http://127.0.0.1:${port}/__submitted`, { headers: { connection: 'close' } });
      return res.json();
    },
    async getRequests() {
      const res = await fetch(`http://127.0.0.1:${port}/__requests`, { headers: { connection: 'close' } });
      return res.json();
    },
  };
}

function rewriteCookiesToLinkedIn(value) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && item.domain === '127.0.0.1') {
        item.domain = '.linkedin.com';
      }
      rewriteCookiesToLinkedIn(item);
    }
    return;
  }
  for (const nested of Object.values(value)) {
    rewriteCookiesToLinkedIn(nested);
  }
}

function createLocalLinkedInSpawn(port) {
  const localOrigin = `http://127.0.0.1:${port}`;
  const liOrigin = 'https://www.linkedin.com';
  return (bin, args, opts) => {
    const mappedArgs = args.map((arg) => (typeof arg === 'string' ? arg.replaceAll(liOrigin, localOrigin) : arg));
    const mappedOpts = opts && typeof opts.input === 'string'
      ? { ...opts, input: opts.input.replaceAll(liOrigin, localOrigin) }
      : opts;
    const res = spawnSync(bin, mappedArgs, mappedOpts);
    if (typeof res.stdout === 'string' && res.stdout.trim()) {
      try {
        const envelope = JSON.parse(res.stdout);
        if (envelope && typeof envelope === 'object' && envelope.data && typeof envelope.data === 'object') {
          if (typeof envelope.data.url === 'string') {
            envelope.data.url = envelope.data.url.replaceAll(localOrigin, liOrigin);
          }
          if (typeof envelope.data.result === 'string') {
            envelope.data.result = envelope.data.result.replaceAll(localOrigin, liOrigin);
          }
          if (mappedArgs.includes('cookies')) {
            rewriteCookiesToLinkedIn(envelope.data);
          }
          res.stdout = `${JSON.stringify(envelope)}\n`;
        }
      } catch {
      }
    }
    return res;
  };
}

function setupRehearsalHome(t, { sourceId, company, title, email = 'alex@example.com' }) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-li-rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = join(dir, 'home');
  initHome(home);
  const profileDir = join(home, 'browser-profile');
  const session = browserSessions(home).linkedin;
  t.after(() => {
    spawnSync('agent-browser', ['--session', session, '--profile', profileDir, 'close'], { encoding: 'utf8', timeout: 15000 });
  });

  const jobId = `linkedin:${sourceId}`;
  const profileId = 'backend';
  const cvId = 'cv-backend-1';

  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(
      doc,
      {
        id: profileId,
        name: 'Backend',
        description: 'Backend Python roles',
        cvId,
        cvTitle: 'Backend CV',
        tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
        search: { keywords: ['Python'], locations: ['Testland'], workTypes: ['remote'], seniority: ['mid-senior'], postedWithin: 'week' },
      },
      NOW,
    );
    writeFileSync(join(home, `pdfs/${profileId}.pdf`), PDF_BYTES, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: `pdfs/${profileId}.pdf` };
  });

  updateDocument(home, 'config', (config) => {
    setApplicant(
      config,
      {
        firstName: 'Alex',
        lastName: 'Example',
        email,
        phone: '+84 123 456 789',
        location: 'Testland',
        currentCompany: 'Example Corp',
        links: [],
        cvId,
      },
      { confirmed: true, now: NOW },
    );
    enableApply(config, 'linkedin', true, NOW);
    config.autoSubmit.dailyCap = 3;
    config.browser.profileDir = 'browser-profile';
    config.browser.signedInAt = NOW;
  });

  updateDocument(home, 'jobs', (doc) => {
    const profilesDoc = readDocument(home, 'profiles');
    const entry = {
      id: jobId,
      source: 'linkedin',
      sourceId,
      url: `https://www.linkedin.com/jobs/view/${sourceId}/`,
      title,
      company,
      location: 'Testland',
      easyApply: true,
      status: 'potential',
      selectedProfileId: profileId,
      workType: 'remote',
      descriptionSha256: null,
      alternates: [],
    };
    writeJobDescription(home, entry, `Backend Python PostgreSQL AWS at ${company}.`, { source: 'detail-page', now: NOW });
    entry.cvDecision = buildCvDecisionRecord(
      home,
      profilesDoc,
      entry,
      {
        action: 'use',
        cvId,
        profileId,
        overlapPercent: 85,
        jobTags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
        jobTagSource: 'input',
        matchedTags: ['Backend', 'Python', 'PostgreSQL'],
        matchedSkills: ['Python', 'PostgreSQL'],
        matchedRoles: ['Backend'],
        missingTags: ['AWS'],
        missingSkills: ['AWS'],
      },
      NOW,
    );
    doc.jobs[jobId] = entry;
  });
  bindApplicationsAccount(home, { account: { email } }, { now: NOW });

  return { home, jobId, profileDir, session };
}

function evalInSession(session, profileDir, script) {
  const res = spawnSync(
    'agent-browser',
    ['--session', session, '--json', '--profile', profileDir, '--no-webmcp', 'eval', '--stdin'],
    { encoding: 'utf8', input: script, timeout: 15000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout)?.data?.result ?? null;
  } catch {
    return null;
  }
}

test('real local Chromium rehearsal: full LARION one-page watched flow across 10s upload notice fade, refusal outline, and hidden question controls', { skip: hasAgentBrowser ? false : 'agent-browser is not installed' }, async (t) => {
  const server = await startLocalLinkedInServer(t, {
    '/jobs/view/4504678668/': buildLarionOnePageHtml(),
    '/jobs/view/4504678669/': buildLarionOnePageHtml({ linkInsideFollowLabel: true }),
    '/jobs/view/4504678670/': buildMultiPageHiddenQuestionsHtml(),
    '/jobs/view/4504678671/': buildLarionOnePageHtml({
      uploadDelayMs: 50,
      toastDurationMs: 200,
      emailOptions: ['alex.linkedin@example.com', 'alex.alt@example.com'],
      selectedEmail: 'alex.linkedin@example.com',
    }),
    '/jobs/view/4504678672/': buildMultiPageHiddenQuestionsHtml({
      emailOptions: ['alex.linkedin@example.com', 'alex.alt@example.com'],
      selectedEmail: 'alex.linkedin@example.com',
    }),
  });
  const localSpawn = createLocalLinkedInSpawn(server.port);
  const browserFactory = (opts) => createLinkedInBrowser({ ...opts, headed: false, spawn: localSpawn });

  // 1. Full LARION one-page watched flow (discovery -> prepare -> fill -> 10s notice fade -> send)
  {
    const { home, jobId, profileDir, session } = setupRehearsalHome(t, {
      sourceId: '4504678668',
      company: 'LARION',
      title: 'Senior Backend Engineer',
    });

    prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    const discovery = fillApply(home, jobId, {
      linkedinBrowserFactory: browserFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(existsSync(join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE)), false);

    const savedForm = loadForm(home, jobId);
    assert.equal(savedForm.shape, LINKEDIN_ONE_PAGE_RESUME_SHAPE);

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.onePageWithResume, true);

    const filled = fillApply(home, jobId, {
      linkedinBrowserFactory: browserFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(filled.outcome, 'review');
    assert.ok(filled.screenshots.length >= 2, `expected >= 2 review shots, got ${filled.screenshots.length}`);
    for (const rel of filled.screenshots) {
      const shotName = rel.split('/').pop();
      const buf = readFileSync(join(submissionDir(home, jobId), shotName));
      assert.equal(buf.subarray(0, 8).equals(PNG_MAGIC), true, `${shotName} must be valid PNG`);
    }
    const approval = readSendApproval(home, jobId);
    assert.match(approval.screenSha256, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(join(submissionDir(home, jobId), SEND_APPROVAL_FILE)), true);

    // Wait for the 10-second upload notice to auto-dismiss on the live page
    let toastText = evalInSession(session, profileDir, "document.querySelector('[data-testid=\"toasts-title\"]')?.innerText || ''");
    assert.equal(toastText, '1 notification');
    const deadline = Date.now() + 15000;
    while (toastText !== '0 notifications' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      toastText = evalInSession(session, profileDir, "document.querySelector('[data-testid=\"toasts-title\"]')?.innerText || ''");
    }
    assert.equal(toastText, '0 notifications');

    const sent = sendApply(home, jobId, {
      account: LINKEDIN_ACCOUNT,
      linkedinBrowserFactory: browserFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
    assert.match(sent.confirmation, /application was sent/i);
    const confShot = join(submissionDir(home, jobId), 'confirmation.png');
    assert.equal(existsSync(confShot), true);
    assert.equal(readFileSync(confShot).subarray(0, 8).equals(PNG_MAGIC), true);

    const apps = readDocument(home, 'applications').applications;
    assert.equal(apps.length, 1);
    assert.equal(apps[0].jobId, jobId);
    assert.equal(apps[0].evidence.files.includes('confirmation.png'), true);
    assert.equal(apps[0].evidence.files.includes(DIALOG_OUTLINE_FILE), false);

    const submitted = await server.getSubmitted();
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0], {
      email: 'alex@example.com',
      phone: '0123456789',
      selectedResumeId: '_r_uploaded_',
      selectedResumeName: plan.pdf.name,
      inUploadSlot: true,
      followChecked: false,
    });
  }

  // 2. Real-browser refusal + sanitized outline when Follow label contains a link
  {
    const { home, jobId } = setupRehearsalHome(t, {
      sourceId: '4504678669',
      company: 'LARION',
      title: 'Senior Backend Engineer',
    });
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      shape: LINKEDIN_ONE_PAGE_RESUME_SHAPE,
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4504678669/',
      readFrom: 'https://www.linkedin.com/jobs/view/4504678669/',
      fetchedAt: NOW,
      fields: [],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: null, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const beforeSubmitted = (await server.getSubmitted()).length;
    const beforeRequests = (await server.getRequests()).length;
    const refused = fillApply(home, jobId, {
      linkedinBrowserFactory: browserFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(refused.outcome, 'stopped');
    assert.equal(refused.kind, 'refused');
    assert.equal(refused.dialogOutlineFile, `submissions/${jobId.replace(':', '_')}/${DIALOG_OUTLINE_FILE}`);
    assert.equal((await server.getSubmitted()).length, beforeSubmitted);
    const reqsAfterRefused = (await server.getRequests()).slice(beforeRequests);
    assert.deepEqual(
      reqsAfterRefused.filter((r) => r.pathname !== '/jobs/view/4504678669/' && r.pathname !== '/favicon.ico'),
      [],
    );

    const outlinePath = join(submissionDir(home, jobId), DIALOG_OUTLINE_FILE);
    assert.equal(existsSync(outlinePath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(outlinePath).mode & 0o777, 0o600);
    }
    const rawOutline = readFileSync(outlinePath, 'utf8');
    for (const forbidden of ['alex@example.com', '0123456789', 'Alex Example', 'https://']) {
      assert.equal(rawOutline.includes(forbidden), false, `outline leaked "${forbidden}"`);
    }
    const outline = JSON.parse(rawOutline);
    assert.equal(outline.kind, 'refused');
    assert.match(outline.reason, /refused to uncheck: the target is hidden/i);
    assert.equal(JSON.stringify(outline.tree).includes('"followCheckbox":true'), true);
  }

  // 3. Real-browser multi-page hidden radio + multi-choice checkbox questions + hidden Follow
  {
    const { home, jobId } = setupRehearsalHome(t, {
      sourceId: '4504678670',
      company: 'Example Labs',
      title: 'Staff Platform Engineer',
    });
    const q1Field = revealedField({
      key: 'li-92000001',
      label: 'Are you legally authorized to work remotely?',
      kind: 'yes-no',
      options: ['Yes', 'No'],
      required: true,
      multiline: false,
    });
    const q2Field = revealedField({
      key: 'li-92000002',
      label: 'Which stacks do you use daily?',
      kind: 'multi-choice',
      options: ['Python', 'Java', 'PostgreSQL'],
      required: true,
      multiline: false,
    });
    saveForm(home, jobId, {
      jobId,
      source: 'linkedin',
      contactLabels: { email: 'Email', phoneCountry: 'Phone country code', phone: 'Phone' },
      formUrl: 'https://www.linkedin.com/jobs/view/4504678670/',
      readFrom: 'https://www.linkedin.com/jobs/view/4504678670/',
      fetchedAt: NOW,
      fields: [q1Field, q2Field],
      standard: [],
      onScreenOnly: [],
      progress: { state: 'complete', complete: true, needs: null, step: { current: 4, total: 4 }, unsavable: false, updatedAt: NOW, completedAt: NOW },
    });
    answerQuestion(home, { jobId, questionId: q1Field.questionId, value: 'Yes', scope: 'never' }, { now: NOW });
    answerQuestion(home, { jobId, questionId: q2Field.questionId, value: ['Python', 'PostgreSQL'], scope: 'never' }, { now: NOW });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true, JSON.stringify(plan.gates));

    const toggledOps = [];
    const trackedFactory = (opts) => {
      const api = browserFactory(opts);
      return {
        ...api,
        check(ref) {
          toggledOps.push({ op: 'check', ref });
          return api.check(ref);
        },
        uncheck(ref) {
          toggledOps.push({ op: 'uncheck', ref });
          return api.uncheck(ref);
        },
      };
    };

    const filled = fillApply(home, jobId, {
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(filled.outcome, 'review', filled.reason);
    // Radio 'Yes' (check) + Java (uncheck) + PostgreSQL (check) + Review Follow (uncheck); Python (already checked) is skipped
    assert.equal(toggledOps.filter((o) => o.op === 'check').length, 2);
    assert.equal(toggledOps.filter((o) => o.op === 'uncheck').length, 2);
  }

  // 4. Real-browser one-page flow when confirmed email is absent from LinkedIn's dropdown
  {
    const offSetup = setupRehearsalHome(t, {
      sourceId: '4504678671',
      company: 'LARION',
      title: 'Senior Backend Engineer',
      email: 'alex.new@example.com',
    });
    prepareApply(offSetup.home, offSetup.jobId, { now: NOW, timeZone: TZ });
    const offSelects = [];
    const offFactory = (opts) => {
      const api = browserFactory(opts);
      return {
        ...api,
        select(ref, label) {
          offSelects.push({ ref, label });
          return api.select(ref, label);
        },
      };
    };
    const beforeSubOff = (await server.getSubmitted()).length;
    const offStopped = fillApply(offSetup.home, offSetup.jobId, {
      linkedinBrowserFactory: offFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(offStopped.outcome, 'stopped');
    assert.equal(offStopped.kind, 'unplanned');
    assert.ok(offStopped.reason.includes(LINKEDIN_OWN_EMAIL_ENABLE_CMD));
    assert.equal(offSelects.length, 0);
    assert.equal((await server.getSubmitted()).length, beforeSubOff);

    const { home, jobId } = setupRehearsalHome(t, {
      sourceId: '4504678671',
      company: 'LARION',
      title: 'Senior Backend Engineer',
      email: 'alex.new@example.com',
    });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const selectCalls = [];
    const trackedFactory = (opts) => {
      const api = browserFactory(opts);
      return {
        ...api,
        select(ref, label) {
          selectCalls.push({ ref, label });
          return api.select(ref, label);
        },
      };
    };

    const discovery = fillApply(home, jobId, {
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(discovery.outcome, 'stopped');
    assert.equal(discovery.kind, 'read');
    assert.equal(selectCalls.length, 0);
    assert.equal(loadForm(home, jobId).linkedinOwnEmail, 'alex.linkedin@example.com');

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true);
    assert.equal(plan.form.linkedinOwnEmail, true);
    const planEmail = plan.fields.find((f) => f.fieldKey === 'linkedin-email');
    assert.equal(planEmail.origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(planEmail.note, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(planEmail.value, 'alex.linkedin@example.com');

    const filled = fillApply(home, jobId, {
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(filled.outcome, 'review', filled.reason);
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(filled.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(selectCalls.length, 0);
    const review = readReviewContent(home, jobId, { now: NOW });
    assert.equal(review.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(review.fields.find((f) => f.fieldKey === 'linkedin-email').onScreen, 'alex.linkedin@example.com');

    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
    const submitted = await server.getSubmitted();
    assert.equal(submitted.length, beforeSubOff + 1);
    assert.equal(submitted[submitted.length - 1].email, 'alex.linkedin@example.com');
  }

  // 5. Real-browser multi-page flow when confirmed email is absent and setting is ON
  {
    const { home, jobId } = setupRehearsalHome(t, {
      sourceId: '4504678672',
      company: 'Example Labs',
      title: 'Staff Platform Engineer',
      email: 'alex.new@example.com',
    });
    updateDocument(home, 'config', (config) => enableLinkedinOwnEmail(config, true, NOW));
    prepareApply(home, jobId, { now: NOW, timeZone: TZ });

    const selectCalls = [];
    const trackedFactory = (opts) => {
      const api = browserFactory(opts);
      return {
        ...api,
        select(ref, label) {
          selectCalls.push({ ref, label });
          return api.select(ref, label);
        },
      };
    };

    const disc = fillApply(home, jobId, {
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(disc.outcome, 'stopped');
    assert.equal(disc.kind, 'unplanned');
    assert.equal(selectCalls.length, 0);

    const saved = loadForm(home, jobId);
    assert.equal(saved.linkedinOwnEmail, 'alex.linkedin@example.com');
    const q1 = saved.fields.find((f) => f.label.includes('legally authorized'));
    const q2 = saved.fields.find((f) => f.label.includes('Which stacks'));
    answerQuestion(home, { jobId, questionId: q1.questionId, value: 'Yes', scope: 'never' }, { now: NOW });
    answerQuestion(home, { jobId, questionId: q2.questionId, value: ['Python', 'PostgreSQL'], scope: 'never' }, { now: NOW });

    const plan = prepareApply(home, jobId, { now: NOW, timeZone: TZ });
    assert.equal(plan.ready, true, JSON.stringify(plan.gates));
    assert.equal(plan.form.linkedinOwnEmail, true);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').origin, LINKEDIN_OWN_EMAIL_ORIGIN);
    assert.equal(plan.fields.find((f) => f.fieldKey === 'linkedin-email').value, 'alex.linkedin@example.com');

    const filled = fillApply(home, jobId, {
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(filled.outcome, 'review', filled.reason);
    assert.equal(filled.linkedinOwnEmail, true);
    assert.equal(filled.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(selectCalls.length, 0);

    const review = readReviewContent(home, jobId, { now: NOW });
    assert.equal(review.linkedinOwnEmailNote, LINKEDIN_OWN_EMAIL_NOTE);
    assert.equal(review.fields.find((f) => f.fieldKey === 'linkedin-email').onScreen, 'alex.linkedin@example.com');

    const beforeSub = (await server.getSubmitted()).length;
    const sent = sendApply(home, jobId, {
      account: { account: { email: 'alex.new@example.com' } },
      linkedinBrowserFactory: trackedFactory,
      now: NOW,
      timeZone: TZ,
      limits: REHEARSAL_LIMITS,
      random: () => 0,
    });
    assert.equal(sent.outcome, 'sent');
    const submitted = await server.getSubmitted();
    assert.equal(submitted.length, beforeSub + 1);
    assert.equal(submitted[submitted.length - 1].email, 'alex.linkedin@example.com');
  }
});
