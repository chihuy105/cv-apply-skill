import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { placeParts } from './countries.mjs';
import { BrowserError, DEFAULT_TIMEOUTS, readString } from './discover.mjs';
import { stagePdf } from './form-browser.mjs';
import { employerFileName, isSafePdfName, readLocalCv } from './local-cv.mjs';
import { generatedPdfPaths, readGeneratedPdf, readOwnPdf } from './pdf.mjs';
import { standardOf } from './questions.mjs';
import { MAX_REVIEW_SHOTS, REVIEW_SCROLL_TOLERANCE, clearReviewShots, reviewScrollScript, reviewShotTops } from './review-shots.mjs';
import { MIN_AGENT_BROWSER, applicantOf, assertPdf, compareVersions, isLocalCvId } from './settings.mjs';
import { FILES, UserError, assertNoApplyLock, readOptionalDocument } from './store.mjs';

export const PRACTICE_PATH = '/practice';
export const PRACTICE_PDF_NAME = 'Practice_CV.pdf';

export const PRACTICE_FORM_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>cv-apply Practice Application</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f5f7fa; color: #1a202c; margin: 0; padding: 24px; }
    .container { max-width: 680px; margin: 0 auto; background: #ffffff; border: 1px solid #d9e2ec; border-radius: 10px; padding: 24px; }
    .banner { background: #ebf8ff; border: 1px solid #90cdf4; color: #1a365d; border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; font-size: 15px; line-height: 1.45; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    .field { margin-bottom: 16px; }
    label { display: block; font-weight: 600; margin-bottom: 6px; font-size: 14px; }
    input, select, textarea { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #cbd5e0; border-radius: 6px; font-size: 14px; background: #ffffff; }
    textarea { min-height: 84px; resize: vertical; }
    .status { margin-top: 6px; font-size: 13px; color: #2f855a; min-height: 18px; }
    button[disabled] { background: #cbd5e0; color: #4a5568; border: none; border-radius: 6px; padding: 12px 18px; font-size: 15px; font-weight: 600; cursor: not-allowed; width: 100%; }
  </style>
</head>
<body>
  <main class="container">
    <div class="banner" role="status">
      <strong>Practice application — nothing is sent.</strong> This is a safe practice form on your own computer. It is not connected to any job site and cannot submit or record an application.
    </div>
    <h1>Practice Job Application</h1>
    <form id="application-form" action="javascript:void(0)" onsubmit="event.preventDefault(); return false;">
      <div class="field">
        <label for="first_name">First name</label>
        <input id="first_name" name="first_name" type="text" required>
      </div>
      <div class="field">
        <label for="last_name">Last name</label>
        <input id="last_name" name="last_name" type="text" required>
      </div>
      <div class="field">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required>
      </div>
      <div class="field">
        <label for="phone">Phone</label>
        <input id="phone" name="phone" type="tel">
      </div>
      <div class="field">
        <label for="location">Location</label>
        <input id="location" name="location" type="text">
      </div>
      <div class="field">
        <label for="resume">CV / Resume (PDF)</label>
        <input id="resume" name="resume" type="file" accept=".pdf">
        <div class="status" data-testid="resume-status"></div>
      </div>
      <div class="field">
        <label for="work_authorisation">Are you legally authorised to work in this location?</label>
        <select id="work_authorisation" name="work_authorisation">
          <option value="">Choose...</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </div>
      <div class="field">
        <label for="years_experience">Overall years of experience</label>
        <input id="years_experience" name="years_experience" type="number" min="0" max="80">
      </div>
      <div class="field">
        <label for="interest_note">Why are you interested in this role?</label>
        <textarea id="interest_note" name="interest_note"></textarea>
      </div>
      <button id="practice-submit" type="submit" disabled aria-disabled="true">Practice only — submit disabled</button>
    </form>
  </main>
  <script>
    (function () {
      var resume = document.getElementById('resume');
      var status = document.querySelector('[data-testid="resume-status"]');
      if (resume && status) {
        resume.addEventListener('change', function () {
          var names = resume.files ? Array.from(resume.files).map(function (f) { return f.name; }) : [];
          status.textContent = names.length ? 'Attached: ' + names.join(', ') : '';
        });
      }
    })();
  </script>
</body>
</html>
`;

export function buildPracticePdfBytes() {
  const stream = 'BT\n/F1 14 Tf\n72 740 Td\n(Practice CV - cv-apply) Tj\nET\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function assertPdfContained(home, targetPath) {
  const pdfRoot = join(home, 'pdfs');
  let base;
  let real;
  try {
    base = realpathSync(pdfRoot);
    real = realpathSync(targetPath);
  } catch {
    throw new UserError(`Configured CV PDF at ${targetPath} is missing or escapes ${pdfRoot}.`);
  }
  if (!real.startsWith(base + sep)) {
    throw new UserError(`Configured CV PDF at ${targetPath} must stay inside ${pdfRoot}.`);
  }
  assertPdf(real);
  return real;
}

function resolveProfilePdf(home, profile, applicant) {
  if (!profile || typeof profile !== 'object') return null;
  const displayName = applicant ? employerFileName(applicant) : null;
  if (isLocalCvId(profile.cvId)) {
    const metaPath = join(home, 'pdfs', 'local', profile.cvId, 'meta.json');
    if (existsSync(metaPath)) {
      let meta;
      try {
        meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      } catch {
        throw new UserError(`Local CV metadata for ${profile.cvId} cannot be read.`);
      }
      if (!meta || typeof meta !== 'object' || !isSafePdfName(meta.fileName)) {
        throw new UserError(`Local CV ${profile.cvId} has an invalid PDF filename.`);
      }
      const target = join(home, 'pdfs', 'local', profile.cvId, meta.fileName);
      if (existsSync(target) || (() => { try { lstatSync(target); return true; } catch { return false; } })()) {
        const real = assertPdfContained(home, target);
        const bytes = readFileSync(real);
        if (typeof meta.sha256 === 'string' && sha256Hex(bytes) !== meta.sha256) {
          throw new UserError(`Local CV ${profile.cvId} failed its PDF hash check.`);
        }
        return {
          pdfName: displayName ?? meta.fileName,
          pdfBytes: bytes,
        };
      }
    }
    const local = readLocalCv(home, profile.cvId);
    if (!local) return null;
    const real = assertPdfContained(home, join(home, local.file));
    return { pdfName: displayName ?? local.name, pdfBytes: readFileSync(real) };
  }

  if (profile.pdf?.autoGenerate === true) {
    const paths = generatedPdfPaths(home, profile.cvId);
    if (!paths) return null;
    if (existsSync(paths.pdf)) {
      const real = assertPdfContained(home, paths.pdf);
      const bytes = readFileSync(real);
      if (existsSync(paths.meta)) {
        let meta;
        try {
          meta = JSON.parse(readFileSync(paths.meta, 'utf8'));
        } catch {
          throw new UserError(`Generated CV metadata for ${profile.cvId} cannot be read.`);
        }
        if (typeof meta?.sha256 === 'string' && sha256Hex(bytes) !== meta.sha256) {
          throw new UserError(`Generated CV PDF for ${profile.cvId} failed its hash check.`);
        }
      }
      const generated = readGeneratedPdf(home, profile.cvId);
      return {
        pdfName: displayName ?? generated?.name ?? `${profile.cvId}.pdf`,
        pdfBytes: bytes,
      };
    }
    return null;
  }

  if (typeof profile.pdf?.ownPdf === 'string' && profile.pdf.ownPdf.trim()) {
    const rawOwn = profile.pdf.ownPdf.trim();
    const logicalRoot = resolve(home, 'pdfs');
    const logicalTarget = resolve(home, rawOwn);
    if (!logicalTarget.startsWith(logicalRoot + sep)) {
      throw new UserError(`Profile ${profile.id} PDF path must stay inside ${logicalRoot}.`);
    }
    let linkPresent = false;
    try {
      lstatSync(logicalTarget);
      linkPresent = true;
    } catch {
      linkPresent = false;
    }
    if (linkPresent) {
      const real = assertPdfContained(home, logicalTarget);
      const own = readOwnPdf(home, profile);
      return {
        pdfName: displayName ?? (isSafePdfName(`${profile.id}.pdf`) ? `${profile.id}.pdf` : PRACTICE_PDF_NAME),
        pdfBytes: own.ok ? own.buffer : readFileSync(real),
      };
    }
  }
  return null;
}

export function practiceValues(home) {
  const config = readOptionalDocument(home, 'config');
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const questionsDoc = readOptionalDocument(home, 'questions');
  const applicant = applicantOf(config);
  const standard = standardOf(questionsDoc);

  const location = applicant?.location || 'Ho Chi Minh City, Vietnam';
  const applicantCountry = placeParts(location).country;
  const workAuthEntry =
    (applicantCountry && standard.find((item) => item.topic === 'work-authorisation' && item.country === applicantCountry)) ||
    standard.find((item) => item.topic === 'work-authorisation') ||
    null;
  const yearsEntry = standard.find((item) => item.topic === 'years') || null;

  const profiles = Array.isArray(profilesDoc.profiles) ? profilesDoc.profiles : [];
  const orderedProfiles = applicant?.cvId
    ? [...profiles.filter((p) => p?.cvId === applicant.cvId), ...profiles.filter((p) => p?.cvId !== applicant.cvId)]
    : profiles;

  let chosenPdf = null;
  for (const profile of orderedProfiles) {
    chosenPdf = resolveProfilePdf(home, profile, applicant);
    if (chosenPdf) break;
  }

  return {
    usedApplicantDetails: Boolean(applicant),
    usedProfilePdf: Boolean(chosenPdf),
    pdfName: chosenPdf ? chosenPdf.pdfName : PRACTICE_PDF_NAME,
    pdfBytes: chosenPdf ? chosenPdf.pdfBytes : buildPracticePdfBytes(),
    fields: {
      firstName: applicant?.firstName || 'Alex',
      lastName: applicant?.lastName || 'Example',
      email: applicant?.email || 'alex.example@practice.local',
      phone: applicant?.phone || '+84 900 000 000',
      location,
      workAuthorisation: workAuthEntry ? String(workAuthEntry.value) : 'Yes',
      yearsExperience: yearsEntry ? String(yearsEntry.value) : '5',
      interestNote: 'Practice run only — checking how cv-apply fills an application form without sending anything.',
    },
  };
}

function defaultExecFileAsync(bin, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          rejectPromise(err);
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });
}

function lastLine(text) {
  const lines = String(text ?? '').trim().split('\n');
  return lines[lines.length - 1].trim();
}

function createAsyncPracticeBrowser({ bin, session, profileDir, headed, timeouts, execFileAsync }) {
  const limits = { ...DEFAULT_TIMEOUTS, ...(timeouts ?? {}) };
  const launch = ['--profile', profileDir, ...(headed ? ['--headed'] : []), '--no-webmcp'];

  async function call(name, args, { input, timeout = limits.other } = {}) {
    let result;
    try {
      result = await execFileAsync(bin, ['--session', session, '--json', ...launch, ...args], {
        encoding: 'utf8',
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024 * 1024,
        input,
      });
    } catch (err) {
      if (err && typeof err.stdout === 'string') {
        let parsed = null;
        try {
          parsed = JSON.parse(err.stdout);
        } catch {
          parsed = null;
        }
        const detail = parsed && typeof parsed.error === 'string' ? parsed.error : lastLine(err.stderr) || lastLine(err.stdout) || err.message;
        throw new BrowserError(`agent-browser ${name} failed: ${detail}`);
      }
      const reason = err?.code === 'ETIMEDOUT' ? `timed out after ${timeout} ms` : err?.message ?? String(err);
      throw new BrowserError(`agent-browser ${name} failed: ${reason}`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(result?.stdout ?? '');
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.success === false) {
      const detail = parsed && typeof parsed.error === 'string' ? parsed.error : lastLine(result?.stderr) || lastLine(result?.stdout);
      throw new BrowserError(`agent-browser ${name} failed${detail ? `: ${detail}` : ''}`);
    }
    return parsed.data;
  }

  return {
    async open(url) {
      await call('open', ['open', url], { timeout: limits.open });
    },
    async url() {
      return readString(await call('get url', ['get', 'url']), 'url');
    },
    async fill(selector, value) {
      await call('fill', ['fill', selector, value]);
    },
    async select(selector, value) {
      await call('select', ['select', selector, value]);
    },
    async upload(selector, filePath) {
      await call('upload', ['upload', selector, filePath]);
    },
    async evaluate(script) {
      return readString(await call('eval', ['eval', '--stdin'], { input: script, timeout: limits.eval }), 'result');
    },
    async screenshot(filePath) {
      await call('screenshot', ['screenshot', filePath]);
      if (existsSync(filePath)) chmodSync(filePath, 0o600);
    },
    async close() {
      try {
        await call('close', ['close'], { timeout: limits.close });
      } catch {
      }
    },
  };
}

function isExactPracticeUrl(actualUrl, expectedOrigin) {
  try {
    const parsed = new URL(String(actualUrl ?? ''));
    return parsed.origin === expectedOrigin && parsed.pathname === PRACTICE_PATH;
  } catch {
    return false;
  }
}

const READBACK_SCRIPT = String.raw`(() => {
  const val = (selector) => {
    const node = document.querySelector(selector);
    return node ? String(node.value ?? '') : null;
  };
  const resume = document.querySelector('#resume');
  const status = document.querySelector('[data-testid="resume-status"]');
  const submit = document.querySelector('#practice-submit');
  return JSON.stringify({
    url: location.href,
    firstName: val('#first_name'),
    lastName: val('#last_name'),
    email: val('#email'),
    phone: val('#phone'),
    location: val('#location'),
    workAuthorisation: val('#work_authorisation'),
    yearsExperience: val('#years_experience'),
    interestNote: val('#interest_note'),
    resumeFiles: resume && resume.files ? Array.from(resume.files).map((file) => file.name) : [],
    resumeStatus: status ? String(status.textContent ?? '').trim() : '',
    submitButton: submit
      ? {
          present: true,
          disabled: submit.disabled === true || submit.getAttribute('aria-disabled') === 'true',
          text: String(submit.textContent ?? '').trim(),
        }
      : { present: false, disabled: false, text: '' },
  });
})()`;

async function capturePracticeShots({ browser, assertOnPracticePage, shotsDir }) {
  clearReviewShots(shotsDir);
  await assertOnPracticePage();
  const first = JSON.parse(await browser.evaluate(reviewScrollScript({ region: 'form#application-form', modal: null }, null)));
  if (!first || first.found !== true) {
    throw new UserError('cv-apply could not find the practice form to capture review screenshots.');
  }
  await assertOnPracticePage(first.url);
  const tops = reviewShotTops(first);
  if (tops === null) {
    throw new UserError(`cv-apply could not capture the practice form in at most ${MAX_REVIEW_SHOTS} screenshots.`);
  }
  const savedPaths = [];
  const shootAt = async (index) => {
    await assertOnPracticePage();
    const outPath = join(shotsDir, `review-${index}.png`);
    await browser.screenshot(outPath);
    savedPaths.push(outPath);
  };
  if (tops.length === 0) {
    await shootAt(1);
    return savedPaths;
  }
  for (let i = 0; i < tops.length; i += 1) {
    const top = tops[i];
    await assertOnPracticePage();
    const moved = JSON.parse(await browser.evaluate(reviewScrollScript({ region: 'form#application-form', modal: null }, top)));
    if (!moved || moved.found !== true || Math.abs(moved.scrollTop - top) > REVIEW_SCROLL_TOLERANCE) {
      throw new UserError('cv-apply could not scroll the practice form to capture review screenshots.');
    }
    await assertOnPracticePage(moved.url);
    await shootAt(i + 1);
  }
  return savedPaths;
}

function startPracticeServer() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname !== PRACTICE_PATH) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(PRACTICE_FORM_HTML);
    });
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectPromise);
      resolvePromise(server);
    });
  });
}

export async function runPractice(
  home,
  {
    headed = true,
    bin = process.env.CV_APPLY_AGENT_BROWSER || 'agent-browser',
    agentBrowserVersion = null,
    execFileAsync = defaultExecFileAsync,
    timeouts = {},
  } = {},
) {
  if (!agentBrowserVersion || compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) < 0) {
    throw new UserError(
      agentBrowserVersion
        ? `agent-browser ${agentBrowserVersion} is older than ${MIN_AGENT_BROWSER}; ask the user before running agent-browser upgrade.`
        : `agent-browser ${MIN_AGENT_BROWSER} or newer is required for the practice application; ask the user before installing agent-browser.`,
    );
  }

  const initialized = existsSync(join(home, FILES.config));
  if (initialized || existsSync(home)) {
    assertNoApplyLock(home);
  }

  const values = practiceValues(home);
  const server = await startPracticeServer();
  const address = server.address();
  const expectedOrigin = `http://127.0.0.1:${address.port}`;
  const expectedUrl = `${expectedOrigin}${PRACTICE_PATH}`;

  const workDir = mkdtempSync(join(tmpdir(), 'cv-apply-practice-run-'));
  chmodSync(workDir, 0o700);
  const profileDir = join(workDir, 'profile');
  mkdirSync(profileDir, { mode: 0o700 });
  const uploadDir = join(workDir, 'upload');
  const stagedPdf = stagePdf(uploadDir, values.pdfName, values.pdfBytes);

  const shotsDir = initialized ? join(home, 'practice') : mkdtempSync(join(tmpdir(), 'cv-apply-practice-shots-'));
  if (!existsSync(shotsDir)) mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
  chmodSync(shotsDir, 0o700);

  const sessionHash = createHash('sha256').update(resolve(home)).digest('hex').slice(0, 12);
  const session = `cv-apply-practice-${sessionHash}`;
  const browser = createAsyncPracticeBrowser({ bin, session, profileDir, headed, timeouts, execFileAsync });

  const assertOnPracticePage = async (candidateUrl = null) => {
    const active = candidateUrl ?? (await browser.url());
    if (!isExactPracticeUrl(active, expectedOrigin)) {
      throw new UserError(`Practice stopped because the browser navigated away from ${expectedUrl} (got ${active}).`);
    }
  };

  try {
    await browser.open(expectedUrl);

    const fillPairs = [
      ['#first_name', values.fields.firstName],
      ['#last_name', values.fields.lastName],
      ['#email', values.fields.email],
      ['#phone', values.fields.phone],
      ['#location', values.fields.location],
    ];
    for (const [selector, text] of fillPairs) {
      await assertOnPracticePage();
      await browser.fill(selector, text);
    }

    await assertOnPracticePage();
    await browser.select('#work_authorisation', values.fields.workAuthorisation);

    await assertOnPracticePage();
    await browser.fill('#years_experience', values.fields.yearsExperience);

    await assertOnPracticePage();
    await browser.fill('#interest_note', values.fields.interestNote);

    await assertOnPracticePage();
    await browser.upload('#resume', stagedPdf);

    await assertOnPracticePage();
    const readback = JSON.parse(await browser.evaluate(READBACK_SCRIPT));
    await assertOnPracticePage(readback?.url);

    if (!readback?.submitButton?.present || readback.submitButton.disabled !== true) {
      throw new UserError('Practice form submit button must remain present and disabled.');
    }

    const screenshots = await capturePracticeShots({ browser, assertOnPracticePage, shotsDir });

    return {
      practice: true,
      sent: false,
      recorded: false,
      canSend: false,
      url: expectedUrl,
      usedApplicantDetails: values.usedApplicantDetails,
      usedProfilePdf: values.usedProfilePdf,
      pdfName: values.pdfName,
      fields: {
        firstName: readback.firstName,
        lastName: readback.lastName,
        email: readback.email,
        phone: readback.phone,
        location: readback.location,
        workAuthorisation: readback.workAuthorisation,
        yearsExperience: readback.yearsExperience,
        interestNote: readback.interestNote,
        resumeFiles: readback.resumeFiles,
        resumeStatus: readback.resumeStatus,
      },
      submitButton: {
        present: true,
        disabled: true,
        clicked: false,
        text: readback.submitButton.text,
      },
      screenshots,
      note: 'Practice run only — nothing was sent or recorded, and no cv-apply settings, profiles, jobs or applications were changed.',
    };
  } finally {
    await browser.close();
    rmSync(workDir, { recursive: true, force: true });
    server.closeAllConnections?.();
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
  }
}
