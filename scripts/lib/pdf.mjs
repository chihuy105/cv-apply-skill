import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { inflateSync } from 'node:zlib';
import { jobCopyState } from './job-copy.mjs';
import { MIN_AGENT_BROWSER, applicantOf, compareVersions, isLocalCvId } from './settings.mjs';
import { findCanonicalJob } from './sources.mjs';
import { UserError, assertNoApplyLock, readDocument, withLock } from './store.mjs';
import { foldForMatch } from './text-fold.mjs';
export { foldForMatch };
import { findSampleContentInText, sampleContentReason } from './sample-content.mjs';

export const AUTO_PDF_DIR = 'pdfs/auto';
export const PRINT_HOST = 'cvbuilderkit.com';
export const MAX_GENERATED_PDF_BYTES = 10 * 1024 * 1024;
export const MAX_GENERATED_PAGES = 3;
export const A4_WIDTH_PT = 595.28;
export const WIDTH_TOLERANCE_PT = 3;
export const MIN_FIRST_PAGE_CHARS = 100;
export const MIN_OTHER_PAGE_CHARS = 20;
export const READY_TIMEOUT_MS = 45000;
export const POLL_MS = 500;
export const POLL_EVAL_TIMEOUT_MS = 5000;
export const PRINT_TIMEOUT_MS = 60000;
const CV_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TOKEN = /^[A-Za-z0-9._~-]{16,4096}$/;
const INPUT_KEYS = ['cvUpdatedAt', 'url'];
const ZONELESS_TIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 8;
const MAX_TREE_DEPTH = 20;
const MAX_CMAP_ENTRIES = 65536;
const SPACE_GAP_EM = 0.2;
const BACKWARD_GAP_EM = 1;
const MAX_STATE_DEPTH = 64;
const NO_FONT = { decode: () => '', measure: () => null };
const PRINT_STATE_SCRIPT = "String(document.documentElement.getAttribute('data-print-state') || '')";
const UNREADABLE_PDF_MSG = 'The generated file is not a PDF cv-apply can read; nothing was saved.';

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function countPdfPages(buffer) {
  const matches = buffer.toString('latin1').match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return matches && matches.length > 0 ? matches.length : null;
}

export function generatedPdfPaths(home, cvId) {
  if (typeof cvId !== 'string' || !CV_ID.test(cvId) || isLocalCvId(cvId)) return null;
  const dir = resolve(home, AUTO_PDF_DIR);
  const pdf = resolve(dir, `${cvId}.pdf`);
  const meta = resolve(dir, `${cvId}.json`);
  if (!pdf.startsWith(dir + sep) || !meta.startsWith(dir + sep)) return null;
  return { dir, pdf, meta, file: `${AUTO_PDF_DIR}/${cvId}.pdf` };
}

export function readGeneratedPdf(home, cvId) {
  const paths = generatedPdfPaths(home, cvId);
  if (!paths) return null;
  try {
    const meta = JSON.parse(readFileSync(paths.meta, 'utf8'));
    if (!meta || typeof meta !== 'object' || meta.cvId !== cvId || typeof meta.cvUpdatedAt !== 'string' || typeof meta.generatedAt !== 'string' || typeof meta.sha256 !== 'string' || !Number.isInteger(meta.pages)) return null;
    const stat = statSync(paths.pdf);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GENERATED_PDF_BYTES) return null;
    const buffer = readFileSync(paths.pdf);
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
    const digest = sha256(buffer);
    if (digest !== meta.sha256) return null;
    return {
      file: paths.file,
      name: `${cvId}.pdf`,
      bytes: buffer.length,
      pages: meta.pages,
      sha256: digest,
      generated: { cvId, cvUpdatedAt: meta.cvUpdatedAt, generatedAt: meta.generatedAt },
    };
  } catch {
    return null;
  }
}

export function readOwnPdf(home, profile, { maxBytes = MAX_GENERATED_PDF_BYTES } = {}) {
  const id = profile && typeof profile.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile.id) ? profile.id : null;
  if (!id) {
    return {
      ok: false,
      code: 'unexpected-path',
      reason: `This search profile has no CV PDF of its own; set it with pdf own ${profile?.id ?? ''} <path>.`,
    };
  }
  const expected = `pdfs/${id}.pdf`;
  if (profile.pdf?.ownPdf !== expected) {
    return {
      ok: false,
      code: 'unexpected-path',
      reason: `This search profile has no CV PDF of its own; set it with pdf own ${id} <path>.`,
    };
  }
  const dir = resolve(home, 'pdfs');
  const path = resolve(home, expected);
  if (!path.startsWith(dir + sep)) {
    return {
      ok: false,
      code: 'unexpected-path',
      reason: `This search profile has no CV PDF of its own; set it with pdf own ${id} <path>.`,
    };
  }
  if (!existsSync(path)) {
    return {
      ok: false,
      code: 'missing',
      reason: `The CV PDF at ${expected} is missing; set it again with pdf own ${id} <path>.`,
    };
  }
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return {
      ok: false,
      code: 'invalid-pdf',
      reason: `${expected} is not a valid PDF file.`,
    };
  }
  if (stat.size === 0) {
    return {
      ok: false,
      code: 'empty',
      reason: `The CV PDF at ${expected} is empty; set it again with pdf own ${id} <path>.`,
    };
  }
  if (stat.size > maxBytes) {
    return {
      ok: false,
      code: 'oversized',
      reason: `The CV PDF at ${expected} is larger than 10 MB; use a smaller PDF.`,
    };
  }
  const buffer = readFileSync(path);
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return {
      ok: false,
      code: 'invalid-pdf',
      reason: `${expected} is not a valid PDF file.`,
    };
  }
  return {
    ok: true,
    file: expected,
    bytes: buffer.length,
    pages: countPdfPages(buffer),
    sha256: sha256(buffer),
    buffer,
  };
}

function printTokenCv(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && typeof payload.cv === 'string' ? payload.cv : null;
  } catch {
    return null;
  }
}

export function checkPrintLink(raw, cvId) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new UserError('The print link is not a valid link; pass the url that get_cv_print_link returned.');
  }
  if (url.protocol !== 'https:' || url.hostname !== PRINT_HOST || url.port !== '' || url.username !== '' || url.password !== '' || url.search !== '' || url.pathname !== '/print') {
    throw new UserError(`The print link must be a https://${PRINT_HOST}/print link returned by get_cv_print_link.`);
  }
  const params = new URLSearchParams(url.hash.slice(1));
  const token = params.get('t');
  if (!token || [...params.keys()].length !== 1 || !TOKEN.test(token)) {
    throw new UserError('The print link has no print token; pass the url that get_cv_print_link returned, unchanged.');
  }
  const claimed = printTokenCv(token);
  if (claimed !== null && claimed !== cvId) {
    throw new UserError(`The print link is for another CV; call get_cv_print_link with cvId ${cvId}.`);
  }
  return url.href;
}

export function normalizeCvUpdatedAt(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const zoned = ZONELESS_TIME.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
  const ms = raw && raw.length <= 40 ? Date.parse(zoned) : Number.NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function parseInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('pdf generate needs a JSON object on stdin with cvUpdatedAt and, when asked for, url.');
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.includes(key)) throw new UserError(`${key} is not accepted. Accepted keys: ${INPUT_KEYS.join(', ')}.`);
  }
  const cvUpdatedAt = normalizeCvUpdatedAt(input.cvUpdatedAt);
  if (!cvUpdatedAt) throw new UserError("cvUpdatedAt must be the CV's updatedAt time from list_cvs.");
  if (input.url !== undefined && (typeof input.url !== 'string' || !input.url.trim())) throw new UserError('url must be the link get_cv_print_link returned.');
  return { cvUpdatedAt, url: input.url === undefined ? null : input.url };
}

function secretPieces(secrets) {
  const pieces = [];
  for (const s of secrets) {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) {
      pieces.push(s);
      continue;
    }
    try {
      const parsed = new URL(s);
      for (const raw of [parsed.search.slice(1), parsed.hash.slice(1)]) {
        if (!raw) continue;
        const params = new URLSearchParams(raw);
        let hadParams = false;
        for (const value of params.values()) {
          if (value) {
            pieces.push(value);
            hadParams = true;
          }
        }
        if (!hadParams || !raw.includes('=')) pieces.push(raw);
      }
      for (const seg of parsed.pathname.split('/')) {
        if (seg.length >= 8 && !/^[a-z]+$/.test(seg)) {
          pieces.push(seg);
        }
      }
    } catch {
      pieces.push(s);
    }
  }
  return pieces;
}

export function printFailureCause(err, secrets = []) {
  const raw = typeof err === 'string' ? err : String(err?.message ?? err ?? '');
  if (err?.code === 'ENOENT' || /\bspawn(?:Sync)?\b.*\bENOENT\b/i.test(raw)) {
    return 'agent-browser was not found on this computer';
  }
  if (/Socket path would be|AGENT_BROWSER_SOCKET_DIR|session name\b.*\btoo long/i.test(raw)) {
    return 'the folder agent-browser uses for its connection has a path that is too long; set AGENT_BROWSER_SOCKET_DIR to a short folder such as /tmp/ab-sock';
  }
  if (/already open in another agent-browser window|SingletonLock|ProcessSingleton/i.test(raw)) {
    return 'its browser window is already open in another place';
  }
  if (err?.code === 'ENOSPC' || /No space left|\bENOSPC\b/i.test(raw)) {
    return 'the disk is full';
  }
  if (err?.code === 'EACCES' || err?.code === 'EPERM' || /Failed to create socket directory|Permission denied|Read-only file system|\bEACCES\b|\bEPERM\b/i.test(raw)) {
    return 'agent-browser is not allowed to write to its own folder';
  }
  if (/Failed to launch Chrome|Chrome\b.*\b(?:not found|not installed)|(?:not found|not installed)\b.*\bChrome/i.test(raw)) {
    return 'the browser could not be started; run agent-browser install, then try again';
  }
  if (/Chrome exited/i.test(raw)) {
    return 'the browser closed as soon as it started';
  }
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|net::ERR_/i.test(raw)) {
    return 'the page could not be reached; check the internet connection';
  }
  if (/timed out|took longer than/i.test(raw)) {
    return 'the browser took too long to answer';
  }
  if (/browser connection failed|browser connection closed/i.test(raw)) {
    return 'the connection to the browser window was lost';
  }
  let text = raw.replace(/^agent-browser\s+.+?\s+failed(?:\s+\(exit\s+\d+\))?(?::\s*|$)/i, '');
  const sortedSecrets = (Array.isArray(secrets) ? secrets : [])
    .filter((s) => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    text = text.split(secret).join(' ');
  }
  const pieces = secretPieces(sortedSecrets);
  const pieceGrams = new Set();
  for (const piece of pieces) {
    for (let i = 0; i <= piece.length - 8; i += 1) {
      pieceGrams.add(piece.slice(i, i + 8));
    }
  }
  text = text
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g, ' ')
    .replace(/\bt=[^\s&#,;'")>]+/g, ' ')
    .replace(/(?=[A-Za-z0-9._~%+/=-]*\d)[A-Za-z0-9._~%+/=-]{16,}/g, ' ')
    .replace(/[A-Za-z0-9._~%+/=-]{8,}/g, (run) => {
      if (pieceGrams.size === 0) return run;
      if (pieces.some((p) => p.includes(run))) return ' ';
      const keep = new Array(run.length).fill(true);
      let matched = false;
      for (let i = 0; i <= run.length - 8; i += 1) {
        if (pieceGrams.has(run.slice(i, i + 8))) {
          matched = true;
          for (let j = i; j < i + 8; j += 1) keep[j] = false;
        }
      }
      if (!matched) return run;
      let out = '';
      for (let i = 0; i < run.length; i += 1) {
        out += keep[i] ? run[i] : ' ';
      }
      return out;
    })
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ')
    .trim();
  if (text.length > 160) {
    text = text.slice(0, 160).trimEnd();
  }
  text = text.replace(/\.+$/, '').trim();
  return text || 'the browser tool gave no reason';
}

function waitForPrintReady(browser, { clock, sleep }) {
  const deadline = clock() + READY_TIMEOUT_MS;
  while (clock() < deadline) {
    let state = '';
    try {
      state = browser.evaluate(PRINT_STATE_SCRIPT, { timeout: POLL_EVAL_TIMEOUT_MS });
    } catch {
      state = '';
    }
    if (state === 'ready') return;
    if (state === 'error') throw new UserError('CVBuilderKit refused the print link: it is invalid, expired (links last 5 minutes) or the CV is gone. Nothing was saved; a new link uses one more CVBuilderKit download.');
    sleep(POLL_MS);
  }
  throw new UserError('The CV print page did not finish loading within 45 seconds. Nothing was saved; a new link uses one more CVBuilderKit download.');
}

function pageHost(browser) {
  try {
    return new URL(browser.url()).hostname;
  } catch {
    return null;
  }
}

function hostOf(raw) {
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

export async function printPage({ cdpUrl, host, WebSocketImpl, timeoutMs = PRINT_TIMEOUT_MS }) {
  const ws = new WebSocketImpl(cdpUrl);
  const pending = new Map();
  let nextId = 0;
  let timer = null;
  const failAll = (error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const opened = new Promise((resolveOpen, rejectOpen) => {
    ws.onopen = () => resolveOpen();
    ws.onerror = () => {
      const error = new Error('the browser connection failed');
      rejectOpen(error);
      failAll(error);
    };
    ws.onclose = () => failAll(new Error('the browser connection closed'));
  });
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    } catch {
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(`${entry.method} failed`));
    else entry.resolve(message.result ?? {});
  };
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolveSend, rejectSend) => {
    nextId += 1;
    pending.set(nextId, { resolve: resolveSend, reject: rejectSend, method });
    ws.send(JSON.stringify({ id: nextId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const deadline = new Promise((_, rejectDeadline) => {
    timer = setTimeout(() => rejectDeadline(new Error(`printing took longer than ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
  });
  try {
    return await Promise.race([
      deadline,
      (async () => {
        await opened;
        const { targetInfos = [] } = await send('Target.getTargets');
        const pages = targetInfos.filter((target) => target && target.type === 'page' && hostOf(target.url) === host);
        if (pages.length !== 1) throw new UserError(`cv-apply expected one ${host} print page in its own browser window and found ${pages.length}; nothing was saved.`);
        const { sessionId } = await send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
        const { data } = await send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 }, sessionId);
        if (typeof data !== 'string' || !data) throw new Error('Page.printToPDF returned no data');
        return Buffer.from(data, 'base64');
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    try {
      ws.close();
    } catch {}
  }
}

function pdfTarget(home, profileId, jobId, approval = null) {
  const profile = readDocument(home, 'profiles').profiles.find((item) => item.id === profileId) ?? null;
  if (!jobId) return profile;
  if (!profile) return null;
  const jobsDoc = readDocument(home, 'jobs');
  const jobs = jobsDoc.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : null;
  if (!jobs) throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  const job = findCanonicalJob(jobs, jobId);
  if (!job) throw new UserError(`Job "${jobId}" was not found in jobs.json.`);
  if (job.selectedProfileId !== profileId) {
    throw new UserError(`Job ${job.id} is not shortlisted for search profile ${profileId}; run cv job-copy plan ${job.id} first.`);
  }
  const config = readDocument(home, 'config');
  let state = approval ? jobCopyState({ config, job, profile, approval }) : null;
  if (!state?.profile?.jobCopy) {
    state = jobCopyState({ config, job, profile });
  }
  if (!state.profile?.jobCopy) {
    throw new UserError(`Job ${job.id} has no CV copy of its own ready; run cv job-copy plan ${job.id} first.`);
  }
  return state.profile;
}

export async function generatePdf({ home, profileId, jobId = null, approval = null, input, agentBrowserVersion, browserFactory, now = () => new Date().toISOString(), clock = Date.now, sleep = sleepSync, WebSocketImpl = globalThis.WebSocket }) {
  assertNoApplyLock(home);
  const cleanJobId = typeof jobId === 'string' && jobId.trim() ? jobId.trim() : null;
  const jobSuffix = cleanJobId ? ` --job ${cleanJobId}` : '';
  const profile = pdfTarget(home, profileId, cleanJobId, approval);
  if (profile && isLocalCvId(profile.cvId)) {
    throw new UserError(`Search profile ${profileId} uses a local PDF CV, which is already its CV file; cv-apply generates PDFs only from CVBuilderKit CVs.`);
  }
  const { cvUpdatedAt, url } = parseInput(input);
  if (!profile) throw new UserError(`No search profile "${profileId}"; run profile list to see them.`);
  if (profile.pdf?.autoGenerate !== true) throw new UserError(`Search profile ${profileId} uses its own PDF; run pdf auto ${profileId} first to let cv-apply generate it.`);
  const paths = generatedPdfPaths(home, profile.cvId);
  if (!paths) throw new UserError(`The CV id of search profile ${profileId} cannot be used as a file name, so cv-apply cannot generate its PDF; use pdf own ${profileId} <path>.`);
  const cached = readGeneratedPdf(home, profile.cvId);
  if (cached && normalizeCvUpdatedAt(cached.generated.cvUpdatedAt) === cvUpdatedAt) {
    const sample = findSampleContentInPdf(readFileSync(paths.pdf));
    if (sample.length > 0) {
      throw new UserError(sampleContentReason(sample, `run pdf generate ${profileId}${jobSuffix} again with the CV's new updatedAt from list_cvs`));
    }
    return { profileId, ...(cleanJobId ? { jobId: cleanJobId } : {}), cvId: profile.cvId, cached: true, needsPrintLink: false, printLinkUnused: url !== null, pdf: cached };
  }
  const applicant = applicantOf(readDocument(home, 'config'));
  if (!applicant) throw new UserError('Save the applicant details first with applicant set --confirmed; cv-apply checks that name on the generated PDF.');
  if (!agentBrowserVersion || compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) < 0) {
    throw new UserError(`pdf generate needs agent-browser ${MIN_AGENT_BROWSER} or newer${agentBrowserVersion ? ` (found ${agentBrowserVersion})` : ''}; install or update it first.`);
  }
  if (typeof WebSocketImpl !== 'function') throw new UserError('pdf generate needs Node.js 22 or newer; update Node.js first.');
  if (url === null) {
    return {
      profileId,
      ...(cleanJobId ? { jobId: cleanJobId } : {}),
      cvId: profile.cvId,
      cached: false,
      needsPrintLink: true,
      stale: cached ? { cvUpdatedAt: cached.generated.cvUpdatedAt } : null,
      note: `Call get_cv_print_link with cvId ${profile.cvId}, then run pdf generate ${profileId}${jobSuffix} again within 5 minutes with cvUpdatedAt and its url on stdin. Each print link uses one CVBuilderKit download.`,
    };
  }
  const href = checkPrintLink(url, profile.cvId);
  const printToken = new URLSearchParams(new URL(href).hash.slice(1)).get('t') ?? '';
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  chmodSync(paths.dir, 0o700);
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmpPdf = join(paths.dir, `.${profile.cvId}.${suffix}.pdf.tmp`);
  const tmpMeta = join(paths.dir, `.${profile.cvId}.${suffix}.json.tmp`);
  const profileDir = mkdtempSync(join(tmpdir(), 'cv-apply-pdf-'));
  chmodSync(profileDir, 0o700);
  const session = `cv-apply-pdf-${randomBytes(4).toString('hex')}`;
  try {
    const browser = browserFactory({ session, profileDir });
    let cdpUrl = null;
    try {
      browser.open('about:blank');
      browser.evaluate(`setTimeout(() => location.assign(${JSON.stringify(href)}), 0); 'navigating'`);
      waitForPrintReady(browser, { clock, sleep });
      if (pageHost(browser) !== PRINT_HOST) throw new UserError('The print page left cvbuilderkit.com before it was printed; nothing was saved.');
      cdpUrl = browser.cdpUrl();
      const printed = await printPage({ cdpUrl, host: PRINT_HOST, WebSocketImpl });
      if (printed.length > MAX_GENERATED_PDF_BYTES) throw new UserError('The generated PDF is larger than 10 MB; nothing was saved.');
      writeFileSync(tmpPdf, printed, { mode: 0o600 });
    } catch (err) {
      if (err instanceof UserError) throw err;
      const cause = printFailureCause(err, [href, printToken, printToken ? encodeURIComponent(printToken) : '', cdpUrl].filter(Boolean));
      throw new UserError(`cv-apply could not print the CV page in its own browser window: ${cause}. Nothing was saved; a new link uses one more CVBuilderKit download.`);
    } finally {
      try {
        browser.close();
      } catch {}
    }
    chmodSync(tmpPdf, 0o600);
    const stat = statSync(tmpPdf);
    if (stat.size > MAX_GENERATED_PDF_BYTES) throw new UserError('The generated PDF is larger than 10 MB; nothing was saved.');
    const buffer = readFileSync(tmpPdf);
    const result = checkGeneratedPdf(buffer, applicant);
    withLock(home, () => {
      assertNoApplyLock(home);
      const fresh = pdfTarget(home, profileId, cleanJobId, approval);
      if (!fresh || fresh.pdf?.autoGenerate !== true || fresh.cvId !== profile.cvId) throw new UserError('The search profile changed while its PDF was being generated; nothing was saved.');
      const meta = { cvId: profile.cvId, cvUpdatedAt, generatedAt: now(), sha256: sha256(buffer), bytes: buffer.length, pages: result.pages };
      writeFileSync(tmpMeta, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmpPdf, paths.pdf);
      renameSync(tmpMeta, paths.meta);
    });
  } finally {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {}
    rmSync(tmpPdf, { force: true });
    rmSync(tmpMeta, { force: true });
  }
  const saved = readGeneratedPdf(home, profile.cvId);
  if (!saved) throw new UserError('The generated PDF could not be read back; nothing usable was saved.');
  return { profileId, ...(cleanJobId ? { jobId: cleanJobId } : {}), cvId: profile.cvId, cached: false, needsPrintLink: false, pdf: saved };
}

class PdfName {
  constructor(name) {
    this.name = name;
  }
}

class PdfRef {
  constructor(num, gen) {
    this.num = num;
    this.gen = gen;
  }
}

class PdfBytes {
  constructor(bytes) {
    this.bytes = bytes;
  }
}

class PdfOp {
  constructor(op) {
    this.op = op;
  }
}

function isPdfSpace(ch) {
  return ch === '\x00' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r' || ch === ' ';
}

function isPdfDelimiter(ch) {
  return ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === '/' || ch === '%';
}

function skipWsAndComments(text, pos) {
  const len = text.length;
  while (pos < len) {
    const ch = text[pos];
    if (isPdfSpace(ch)) {
      pos += 1;
    } else if (ch === '%') {
      while (pos < len && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function readLiteralString(text, start) {
  let pos = start + 1;
  let depth = 1;
  const out = [];
  while (pos < text.length && depth > 0) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 1;
      if (pos >= text.length) break;
      const esc = text[pos];
      if (esc === 'n') {
        out.push(0x0a);
        pos += 1;
      } else if (esc === 'r') {
        out.push(0x0d);
        pos += 1;
      } else if (esc === 't') {
        out.push(0x09);
        pos += 1;
      } else if (esc === 'b') {
        out.push(0x08);
        pos += 1;
      } else if (esc === 'f') {
        out.push(0x0c);
        pos += 1;
      } else if (esc === '\r') {
        pos += text[pos + 1] === '\n' ? 2 : 1;
      } else if (esc === '\n') {
        pos += 1;
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        if (pos + 1 < text.length && text[pos + 1] >= '0' && text[pos + 1] <= '7') {
          oct += text[pos + 1];
          if (pos + 2 < text.length && text[pos + 2] >= '0' && text[pos + 2] <= '7') oct += text[pos + 2];
        }
        out.push(parseInt(oct, 8) & 0xff);
        pos += oct.length;
      } else {
        out.push(esc.charCodeAt(0) & 0xff);
        pos += 1;
      }
    } else if (ch === '(') {
      depth += 1;
      out.push(0x28);
      pos += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth > 0) out.push(0x29);
      pos += 1;
    } else if (ch === '\r') {
      out.push(0x0a);
      pos += text[pos + 1] === '\n' ? 2 : 1;
    } else {
      out.push(ch.charCodeAt(0) & 0xff);
      pos += 1;
    }
  }
  return { value: new PdfBytes(Buffer.from(out)), next: pos };
}

function readHexString(text, start) {
  let pos = start + 1;
  let hex = '';
  while (pos < text.length && text[pos] !== '>') {
    const ch = text[pos];
    if (!isPdfSpace(ch)) hex += ch;
    pos += 1;
  }
  if (pos < text.length && text[pos] === '>') pos += 1;
  if (hex.length % 2 === 1) hex += '0';
  const bytes = /^[0-9A-Fa-f]*$/.test(hex) ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
  return { value: new PdfBytes(bytes), next: pos };
}

function readName(text, start) {
  let pos = start + 1;
  let name = '';
  while (pos < text.length && !isPdfSpace(text[pos]) && !isPdfDelimiter(text[pos])) {
    if (text[pos] === '#' && /^[0-9A-Fa-f]{2}$/.test(text.slice(pos + 1, pos + 3))) {
      name += String.fromCharCode(parseInt(text.slice(pos + 1, pos + 3), 16));
      pos += 3;
    } else {
      name += text[pos];
      pos += 1;
    }
  }
  return { value: new PdfName(name), next: pos };
}

function readWord(text, start) {
  let pos = start;
  while (pos < text.length && !isPdfSpace(text[pos]) && !isPdfDelimiter(text[pos])) pos += 1;
  return { word: text.slice(start, pos), next: pos };
}

function parseValue(text, start, { allowOps = false, depth = 0 } = {}) {
  if (depth > 64) return { value: null, next: start };
  const pos = skipWsAndComments(text, start);
  if (pos >= text.length) return { value: undefined, next: pos };
  const ch = text[pos];
  if (ch === '<' && text[pos + 1] === '<') {
    let cur = pos + 2;
    const dict = Object.create(null);
    while (cur < text.length) {
      cur = skipWsAndComments(text, cur);
      if (text[cur] === '>' && text[cur + 1] === '>') {
        cur += 2;
        break;
      }
      if (text[cur] !== '/') {
        cur += 1;
        continue;
      }
      const key = readName(text, cur);
      cur = key.next;
      const val = parseValue(text, cur, { allowOps, depth: depth + 1 });
      if (val.value === undefined) break;
      dict[key.value.name] = val.value;
      cur = val.next;
    }
    return { value: dict, next: cur };
  }
  if (ch === '<') return readHexString(text, pos);
  if (ch === '(') return readLiteralString(text, pos);
  if (ch === '[') {
    let cur = pos + 1;
    const arr = [];
    while (cur < text.length) {
      cur = skipWsAndComments(text, cur);
      if (text[cur] === ']') {
        cur += 1;
        break;
      }
      const item = parseValue(text, cur, { allowOps, depth: depth + 1 });
      if (item.value === undefined || item.next === cur) break;
      arr.push(item.value);
      cur = item.next;
    }
    return { value: arr, next: cur };
  }
  if (ch === '/') return readName(text, pos);
  if (ch === '>' || ch === ']' || ch === ')') return { value: undefined, next: pos };
  if (allowOps && (ch === "'" || ch === '"')) return { value: new PdfOp(ch), next: pos + 1 };
  const { word, next } = readWord(text, pos);
  if (!word) return { value: undefined, next: pos + 1 };
  if (word === 'true') return { value: true, next };
  if (word === 'false') return { value: false, next };
  if (word === 'null') return { value: null, next };
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
    const num = Number(word);
    if (!allowOps && /^\d+$/.test(word)) {
      const p2 = skipWsAndComments(text, next);
      const w2 = readWord(text, p2);
      if (/^\d+$/.test(w2.word)) {
        const p3 = skipWsAndComments(text, w2.next);
        const w3 = readWord(text, p3);
        if (w3.word === 'R') return { value: new PdfRef(Number(word), Number(w2.word)), next: w3.next };
      }
    }
    return { value: num, next };
  }
  return { value: allowOps ? new PdfOp(word) : new PdfOp(word), next };
}

function scanPdfObjects(buffer) {
  const text = buffer.toString('latin1');
  const objects = new Map();
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = objRe.exec(text)) !== null) {
    const num = Number(match[1]);
    let pos = skipWsAndComments(text, objRe.lastIndex);
    const parsed = parseValue(text, pos);
    pos = skipWsAndComments(text, parsed.next);
    let streamRaw = null;
    if (text.startsWith('stream', pos) && (text[pos + 6] === '\n' || (text[pos + 6] === '\r' && text[pos + 7] === '\n'))) {
      const dataStart = pos + 6 + (text[pos + 6] === '\r' ? 2 : 1);
      let dataEnd = -1;
      let afterStream = dataStart;
      const len = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value.Length : null;
      if (typeof len === 'number' && Number.isInteger(len) && len >= 0 && dataStart + len <= buffer.length) {
        const candidateEnd = dataStart + len;
        const tailMatch = /^[ \t\r\n]*endstream\b/.exec(text.slice(candidateEnd, candidateEnd + 64));
        if (tailMatch) {
          dataEnd = candidateEnd;
          afterStream = candidateEnd + tailMatch[0].length;
        }
      }
      if (dataEnd === -1) {
        const idx = text.indexOf('endstream', dataStart);
        if (idx === -1) break;
        dataEnd = idx;
        if (dataEnd >= dataStart + 2 && text[dataEnd - 2] === '\r' && text[dataEnd - 1] === '\n') dataEnd -= 2;
        else if (dataEnd >= dataStart + 1 && (text[dataEnd - 1] === '\n' || text[dataEnd - 1] === '\r')) dataEnd -= 1;
        afterStream = idx + 9;
      }
      streamRaw = buffer.subarray(dataStart, dataEnd);
      pos = afterStream;
    }
    const endObjRe = /\bendobj\b/g;
    endObjRe.lastIndex = pos;
    const endMatch = endObjRe.exec(text);
    objects.set(num, { value: parsed.value, streamRaw });
    objRe.lastIndex = endMatch ? endObjRe.lastIndex : pos;
  }
  return objects;
}

function createPdfContext(objects) {
  let remaining = MAX_DECODED_BYTES;

  function resolveValue(val, seen = new Set()) {
    let cur = val;
    while (cur instanceof PdfRef) {
      if (seen.has(cur.num)) return undefined;
      seen.add(cur.num);
      const entry = objects.get(cur.num);
      cur = entry ? entry.value : undefined;
    }
    return cur;
  }

  function resolveEntry(val, seen = new Set()) {
    if (val instanceof PdfRef) {
      if (seen.has(val.num)) return null;
      seen.add(val.num);
      const entry = objects.get(val.num);
      if (!entry) return null;
      if (entry.value instanceof PdfRef) return resolveEntry(entry.value, seen);
      return entry;
    }
    return val ? { value: val, streamRaw: null } : null;
  }

  function decodeStream(entry) {
    if (!entry || !entry.streamRaw) return null;
    const dict = entry.value && typeof entry.value === 'object' ? entry.value : {};
    const filter = resolveValue(dict.Filter);
    const isFlate = (filter instanceof PdfName && filter.name === 'FlateDecode')
      || (Array.isArray(filter) && filter.length === 1 && filter[0] instanceof PdfName && filter[0].name === 'FlateDecode');
    if (filter === undefined || (Array.isArray(filter) && filter.length === 0)) {
      if (entry.streamRaw.length > remaining) throw new UserError(UNREADABLE_PDF_MSG);
      remaining -= entry.streamRaw.length;
      return entry.streamRaw;
    }
    if (!isFlate) return null;
    try {
      const out = inflateSync(entry.streamRaw, { maxOutputLength: remaining });
      remaining -= out.length;
      return out;
    } catch {
      throw new UserError(UNREADABLE_PDF_MSG);
    }
  }

  return { objects, resolveValue, resolveEntry, decodeStream };
}

function decodeUtf16BeHex(hex) {
  if (!hex || hex.length % 2 === 1) return '';
  const buf = Buffer.from(hex, 'hex');
  if (buf.length % 2 === 1) return new TextDecoder('utf-8').decode(buf);
  return new TextDecoder('utf-16be').decode(buf);
}

function incrementUtf16BeBuffer(buf) {
  if (buf.length === 0) return;
  if (buf.length === 1) {
    buf[0] = (buf[0] + 1) & 0xff;
    return;
  }
  const last = buf.readUInt16BE(buf.length - 2) + 1;
  buf.writeUInt16BE(last & 0xffff, buf.length - 2);
}

function parseCMap(buffer, defaultWidth) {
  const text = buffer.toString('latin1');
  let pos = 0;
  const tokens = [];
  while (pos < text.length) {
    pos = skipWsAndComments(text, pos);
    if (pos >= text.length) break;
    const parsed = parseValue(text, pos, { allowOps: true });
    if (parsed.value === undefined || parsed.next === pos) break;
    tokens.push(parsed.value);
    pos = parsed.next;
  }
  let width = defaultWidth;
  const map = new Map();
  let count = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!(tok instanceof PdfOp)) continue;
    if (tok.op === 'begincodespacerange') {
      for (let j = i + 1; j + 1 < tokens.length; j += 2) {
        if (tokens[j] instanceof PdfOp && tokens[j].op === 'endcodespacerange') break;
        if (tokens[j] instanceof PdfBytes) {
          width = Math.max(1, tokens[j].bytes.length || defaultWidth);
          break;
        }
      }
    } else if (tok.op === 'beginbfchar') {
      for (let j = i + 1; j + 1 < tokens.length; j += 2) {
        if (tokens[j] instanceof PdfOp && tokens[j].op === 'endbfchar') break;
        if (tokens[j] instanceof PdfBytes && tokens[j + 1] instanceof PdfBytes) {
          if (count >= MAX_CMAP_ENTRIES) break;
          const src = tokens[j].bytes.toString('hex').toUpperCase();
          const dst = decodeUtf16BeHex(tokens[j + 1].bytes.toString('hex'));
          map.set(parseInt(src || '0', 16), dst);
          count += 1;
        }
      }
    } else if (tok.op === 'beginbfrange') {
      let j = i + 1;
      while (j + 2 < tokens.length) {
        if (tokens[j] instanceof PdfOp && tokens[j].op === 'endbfrange') break;
        const loTok = tokens[j];
        const hiTok = tokens[j + 1];
        const dstTok = tokens[j + 2];
        j += 3;
        if (!(loTok instanceof PdfBytes) || !(hiTok instanceof PdfBytes)) continue;
        const lo = parseInt(loTok.bytes.toString('hex') || '0', 16);
        const hi = parseInt(hiTok.bytes.toString('hex') || '0', 16);
        if (hi < lo) continue;
        if (dstTok instanceof PdfBytes) {
          const dstBuf = Buffer.from(dstTok.bytes);
          for (let code = lo; code <= hi && count < MAX_CMAP_ENTRIES; code += 1) {
            const val = dstBuf.length % 2 === 1 ? new TextDecoder('utf-8').decode(dstBuf) : new TextDecoder('utf-16be').decode(dstBuf);
            map.set(code, val);
            count += 1;
            incrementUtf16BeBuffer(dstBuf);
          }
        } else if (Array.isArray(dstTok)) {
          for (let offset = 0; offset <= hi - lo && offset < dstTok.length && count < MAX_CMAP_ENTRIES; offset += 1) {
            const item = dstTok[offset];
            if (item instanceof PdfBytes) {
              map.set(lo + offset, decodeUtf16BeHex(item.bytes.toString('hex')));
              count += 1;
            }
          }
        }
      }
    }
  }
  return { width, map };
}

function finiteNumber(ctx, value) {
  const num = ctx.resolveValue(value);
  return typeof num === 'number' && Number.isFinite(num) ? num : null;
}

function simpleFontMetrics(ctx, dict, subtype) {
  const widths = ctx.resolveValue(dict.Widths);
  const firstChar = finiteNumber(ctx, dict.FirstChar);
  if (!Array.isArray(widths) || firstChar === null) return null;
  let scale = 0.001;
  if (subtype === 'Type3') {
    const matrix = ctx.resolveValue(dict.FontMatrix);
    const a = Array.isArray(matrix) ? finiteNumber(ctx, matrix[0]) : null;
    if (a === null || a === 0) return null;
    scale = a;
  }
  const descriptor = ctx.resolveValue(dict.FontDescriptor);
  const missing = descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor) ? finiteNumber(ctx, descriptor.MissingWidth) ?? 0 : 0;
  const list = widths.slice(0, MAX_CMAP_ENTRIES).map((item) => finiteNumber(ctx, item));
  return {
    bytesPerCode: 1,
    widthOf: (code) => (list[code - firstChar] ?? missing) * scale,
  };
}

function cidFontMetrics(ctx, dict) {
  const encoding = ctx.resolveValue(dict.Encoding);
  if (!(encoding instanceof PdfName) || encoding.name !== 'Identity-H') return null;
  const descendants = ctx.resolveValue(dict.DescendantFonts);
  const cidFont = Array.isArray(descendants) ? ctx.resolveValue(descendants[0]) : null;
  if (!cidFont || typeof cidFont !== 'object' || Array.isArray(cidFont)) return null;
  const defaultWidth = finiteNumber(ctx, cidFont.DW) ?? 1000;
  const single = new Map();
  const ranges = [];
  const w = ctx.resolveValue(cidFont.W);
  const items = Array.isArray(w) ? w : [];
  let budget = MAX_CMAP_ENTRIES;
  let i = 0;
  while (i < items.length && budget > 0) {
    const first = finiteNumber(ctx, items[i]);
    if (first === null) break;
    const next = ctx.resolveValue(items[i + 1]);
    if (Array.isArray(next)) {
      for (let offset = 0; offset < next.length && budget > 0; offset += 1) {
        const width = finiteNumber(ctx, next[offset]);
        if (width !== null) single.set(first + offset, width);
        budget -= 1;
      }
      i += 2;
    } else {
      const last = finiteNumber(ctx, next);
      const width = finiteNumber(ctx, items[i + 2]);
      if (last === null || width === null) break;
      if (last >= first) ranges.push({ first, last, width });
      budget -= 1;
      i += 3;
    }
  }
  ranges.sort((a, b) => a.first - b.first);
  const rangeWidth = (code) => {
    let lo = 0;
    let hi = ranges.length - 1;
    let found = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[mid].first <= code) {
        found = ranges[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found && code <= found.last ? found.width : null;
  };
  return {
    bytesPerCode: 2,
    widthOf: (code) => (single.get(code) ?? rangeWidth(code) ?? defaultWidth) / 1000,
  };
}

function measureRun(metrics, bytes) {
  if (!metrics) return null;
  const step = metrics.bytesPerCode;
  let em = 0;
  let glyphs = 0;
  let spaces = 0;
  for (let i = 0; i + step <= bytes.length; i += step) {
    let code = 0;
    for (let k = 0; k < step; k += 1) code = (code << 8) | bytes[i + k];
    em += metrics.widthOf(code);
    glyphs += 1;
    if (step === 1 && code === 32) spaces += 1;
  }
  return { em, glyphs, spaces };
}

function buildFont(ctx, fontObj, cache) {
  const dict = ctx.resolveValue(fontObj);
  if (!dict || typeof dict !== 'object') return NO_FONT;
  const refNum = fontObj instanceof PdfRef ? fontObj.num : null;
  if (refNum !== null && cache.has(refNum)) return cache.get(refNum);
  const subtype = ctx.resolveValue(dict.Subtype);
  const subtypeName = subtype instanceof PdfName ? subtype.name : '';
  const isType0 = subtypeName === 'Type0';
  let decode;
  if (dict.ToUnicode) {
    const entry = ctx.resolveEntry(dict.ToUnicode);
    const cmapBytes = ctx.decodeStream(entry);
    if (!cmapBytes) {
      decode = () => '';
    } else {
      const cmap = parseCMap(cmapBytes, isType0 ? 2 : 1);
      decode = (bytes) => {
        let out = '';
        for (let i = 0; i + cmap.width <= bytes.length; i += cmap.width) {
          let code = 0;
          for (let k = 0; k < cmap.width; k += 1) code = (code << 8) | bytes[i + k];
          const ch = cmap.map.get(code);
          if (ch !== undefined) out += ch;
        }
        return out;
      };
    }
  } else if (isType0) {
    decode = () => '';
  } else {
    decode = (bytes) => bytes.toString('latin1');
  }
  const metrics = isType0 ? cidFontMetrics(ctx, dict) : simpleFontMetrics(ctx, dict, subtypeName);
  const font = { decode, measure: (bytes) => measureRun(metrics, bytes) };
  if (refNum !== null) cache.set(refNum, font);
  return font;
}

function skipInlineImage(text, pos) {
  let cur = pos;
  while (cur < text.length) {
    if (text[cur] === 'I' && text[cur + 1] === 'D' && (cur === 0 || isPdfSpace(text[cur - 1]) || isPdfDelimiter(text[cur - 1])) && isPdfSpace(text[cur + 2] ?? '')) {
      cur += 3;
      break;
    }
    cur += 1;
  }
  while (cur < text.length) {
    if (text[cur] === 'E' && text[cur + 1] === 'I' && isPdfSpace(text[cur - 1] ?? '') && (cur + 2 >= text.length || isPdfSpace(text[cur + 2]) || isPdfDelimiter(text[cur + 2]))) {
      return cur + 2;
    }
    cur += 1;
  }
  return text.length;
}

function interpretContent(ctx, buffer, resources, fontCache, depth = 0, seenForms = new Set()) {
  if (depth > MAX_DEPTH) return '';
  const text = buffer.toString('latin1');
  const resDict = ctx.resolveValue(resources) || {};
  const fontMap = ctx.resolveValue(resDict.Font) || {};
  const xobjMap = ctx.resolveValue(resDict.XObject) || {};
  const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  let state = { font: NO_FONT, size: 0, charSpace: 0, wordSpace: 0, scale: 1 };
  const saved = [];
  let lineAdvance = 0;
  let lineMeasured = true;
  let out = '';
  const operands = [];
  let pos = 0;
  const pushSpace = () => {
    if (out.length > 0 && !/\s$/.test(out)) out += ' ';
  };
  const startLine = () => {
    lineAdvance = 0;
    lineMeasured = true;
  };
  const show = (bytes) => {
    out += state.font.decode(bytes);
    const run = state.font.measure(bytes);
    if (!run) {
      lineMeasured = false;
      return;
    }
    lineAdvance += (run.em * state.size + run.glyphs * state.charSpace + run.spaces * state.wordSpace) * state.scale;
  };
  const moveOnLine = (tx, ty) => {
    const em = Math.abs(state.size * state.scale);
    if (!lineMeasured || em === 0 || typeof tx !== 'number' || !Number.isFinite(tx) || typeof ty !== 'number' || !Number.isFinite(ty) || Math.abs(ty) > 0.001) {
      pushSpace();
      return;
    }
    const gap = tx - lineAdvance;
    if (gap > SPACE_GAP_EM * em || gap < -BACKWARD_GAP_EM * em) pushSpace();
  };
  while (pos < text.length) {
    pos = skipWsAndComments(text, pos);
    if (pos >= text.length) break;
    const parsed = parseValue(text, pos, { allowOps: true });
    if (parsed.value === undefined || parsed.next === pos) {
      pos += 1;
      continue;
    }
    pos = parsed.next;
    const val = parsed.value;
    if (!(val instanceof PdfOp)) {
      operands.push(val);
      continue;
    }
    const op = val.op;
    if (op === 'BI') {
      pos = skipInlineImage(text, pos);
      operands.length = 0;
    } else if (op === 'q') {
      saved.push({ ...state });
      if (saved.length > MAX_STATE_DEPTH) saved.shift();
      operands.length = 0;
    } else if (op === 'Q') {
      if (saved.length > 0) state = saved.pop();
      operands.length = 0;
    } else if (op === 'Tf') {
      const fontName = operands[operands.length - 2];
      if (fontName instanceof PdfName && fontMap && typeof fontMap === 'object') {
        const fontRef = fontMap[fontName.name];
        state.font = fontRef ? buildFont(ctx, fontRef, fontCache) : NO_FONT;
      }
      state.size = number(operands[operands.length - 1], 0);
      operands.length = 0;
    } else if (op === 'Tc') {
      state.charSpace = number(operands[operands.length - 1], 0);
      operands.length = 0;
    } else if (op === 'Tw') {
      state.wordSpace = number(operands[operands.length - 1], 0);
      operands.length = 0;
    } else if (op === 'Tz') {
      state.scale = number(operands[operands.length - 1], 100) / 100;
      operands.length = 0;
    } else if (op === 'Tj') {
      const str = operands[operands.length - 1];
      if (str instanceof PdfBytes) show(str.bytes);
      operands.length = 0;
    } else if (op === "'" || op === '"') {
      if (op === '"') {
        state.wordSpace = number(operands[operands.length - 3], state.wordSpace);
        state.charSpace = number(operands[operands.length - 2], state.charSpace);
      }
      pushSpace();
      startLine();
      const str = operands[operands.length - 1];
      if (str instanceof PdfBytes) show(str.bytes);
      operands.length = 0;
    } else if (op === 'TJ') {
      const arr = operands[operands.length - 1];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item instanceof PdfBytes) show(item.bytes);
          else if (typeof item === 'number' && Number.isFinite(item)) lineAdvance -= (item / 1000) * state.size * state.scale;
        }
      }
      operands.length = 0;
    } else if (op === 'Do') {
      const name = operands[operands.length - 1];
      if (name instanceof PdfName && xobjMap && typeof xobjMap === 'object') {
        const target = xobjMap[name.name];
        const refNum = target instanceof PdfRef ? target.num : null;
        if (refNum === null || !seenForms.has(refNum)) {
          const entry = ctx.resolveEntry(target);
          const xDict = entry && entry.value && typeof entry.value === 'object' ? entry.value : null;
          const sub = xDict ? ctx.resolveValue(xDict.Subtype) : null;
          if (sub instanceof PdfName && sub.name === 'Form') {
            const decoded = ctx.decodeStream(entry);
            if (decoded) {
              const nextSeen = new Set(seenForms);
              if (refNum !== null) nextSeen.add(refNum);
              out += interpretContent(ctx, decoded, xDict.Resources ?? resDict, fontCache, depth + 1, nextSeen);
            }
          }
        }
      }
      operands.length = 0;
    } else if (op === 'Td' || op === 'TD') {
      moveOnLine(operands[operands.length - 2], operands[operands.length - 1]);
      startLine();
      operands.length = 0;
    } else if (op === 'BT') {
      startLine();
      operands.length = 0;
    } else if (op === 'T*' || op === 'Tm' || op === 'ET') {
      pushSpace();
      startLine();
      operands.length = 0;
    } else {
      operands.length = 0;
    }
  }
  return out;
}

export function inspectPdf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new UserError(UNREADABLE_PDF_MSG);
  }
  const objects = scanPdfObjects(buffer);
  const ctx = createPdfContext(objects);
  let catalog = null;
  for (const entry of objects.values()) {
    const val = entry.value;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const type = ctx.resolveValue(val.Type);
      if (type instanceof PdfName && type.name === 'Catalog') catalog = val;
    }
  }
  if (!catalog || !catalog.Pages) throw new UserError(UNREADABLE_PDF_MSG);
  const pagesRoot = ctx.resolveValue(catalog.Pages);
  if (!pagesRoot || typeof pagesRoot !== 'object') throw new UserError(UNREADABLE_PDF_MSG);
  const pages = [];
  const visited = new Set();
  const fontCache = new Map();

  function walk(nodeRef, inheritedResources, inheritedMediaBox, depth) {
    if (depth > MAX_TREE_DEPTH) throw new UserError(UNREADABLE_PDF_MSG);
    if (nodeRef instanceof PdfRef) {
      if (visited.has(nodeRef.num)) throw new UserError(UNREADABLE_PDF_MSG);
      visited.add(nodeRef.num);
    }
    const node = ctx.resolveValue(nodeRef);
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const resources = node.Resources ?? inheritedResources;
    const mediaBox = node.MediaBox ?? inheritedMediaBox;
    const type = ctx.resolveValue(node.Type);
    const kids = ctx.resolveValue(node.Kids);
    if (type instanceof PdfName && type.name === 'Pages' && Array.isArray(kids)) {
      for (const kid of kids) walk(kid, resources, mediaBox, depth + 1);
      return;
    }
    if ((type instanceof PdfName && type.name === 'Page') || !Array.isArray(kids)) {
      const mb = ctx.resolveValue(mediaBox);
      if (!Array.isArray(mb) || mb.length !== 4) throw new UserError(UNREADABLE_PDF_MSG);
      const nums = mb.map((item) => ctx.resolveValue(item));
      if (nums.some((item) => typeof item !== 'number' || !Number.isFinite(item))) throw new UserError(UNREADABLE_PDF_MSG);
      const widthPt = nums[2] - nums[0];
      const heightPt = nums[3] - nums[1];
      const contents = ctx.resolveValue(node.Contents);
      const contentRefs = contents === undefined ? [] : Array.isArray(contents) ? contents : [node.Contents];
      const chunks = [];
      for (const ref of contentRefs) {
        const entry = ctx.resolveEntry(ref);
        const decoded = ctx.decodeStream(entry);
        if (decoded) chunks.push(decoded);
      }
      const joined = chunks.length > 0 ? Buffer.concat(chunks.flatMap((buf, idx) => (idx === 0 ? [buf] : [Buffer.from('\n', 'latin1'), buf]))) : Buffer.alloc(0);
      const text = joined.length > 0 ? interpretContent(ctx, joined, resources, fontCache) : '';
      pages.push({ widthPt, heightPt, text });
    } else if (Array.isArray(kids)) {
      for (const kid of kids) walk(kid, resources, mediaBox, depth + 1);
    }
  }

  walk(catalog.Pages, null, null, 0);
  if (pages.length === 0) throw new UserError(UNREADABLE_PDF_MSG);
  return { pages };
}

export function findSampleContentInPdf(buffer) {
  let doc;
  try {
    doc = inspectPdf(buffer);
  } catch {
    return [];
  }
  return findSampleContentInText(doc.pages.map((page) => page.text).join('\n'));
}

export function checkGeneratedPdf(buffer, applicant) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_GENERATED_PDF_BYTES) {
    throw new UserError('The generated PDF failed its check: it is larger than 10 MB.');
  }
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new UserError('The generated PDF failed its check: it is not a PDF file.');
  }
  let doc;
  try {
    doc = inspectPdf(buffer);
  } catch {
    throw new UserError('The generated PDF failed its check: cv-apply cannot read it.');
  }
  if (doc.pages.length < 1 || doc.pages.length > MAX_GENERATED_PAGES) {
    throw new UserError(`The generated PDF failed its check: it has ${doc.pages.length} pages; a CV must have 1 to 3.`);
  }
  for (const page of doc.pages) {
    if (Math.abs(page.widthPt - A4_WIDTH_PT) > WIDTH_TOLERANCE_PT) {
      throw new UserError(`The generated PDF failed its check: its pages are ${page.widthPt.toFixed(1)} pt wide, not A4 width like the site's own download.`);
    }
  }
  const page1Folded = foldForMatch(doc.pages[0].text);
  if (page1Folded.length < MIN_FIRST_PAGE_CHARS) {
    throw new UserError('The generated PDF failed its check: its first page has no readable text.');
  }
  const firstName = foldForMatch(applicant?.firstName);
  const lastName = foldForMatch(applicant?.lastName);
  if (!firstName || !lastName || !page1Folded.includes(firstName) || !page1Folded.includes(lastName)) {
    throw new UserError("The generated PDF failed its check: the applicant's name is not on its first page.");
  }
  for (let i = 1; i < doc.pages.length; i += 1) {
    if (foldForMatch(doc.pages[i].text).length < MIN_OTHER_PAGE_CHARS) {
      throw new UserError(`The generated PDF failed its check: page ${i + 1} is blank.`);
    }
  }
  const sample = findSampleContentInText(doc.pages.map((page) => page.text).join('\n'));
  if (sample.length > 0) {
    throw new UserError(`The generated PDF failed its check: ${sampleContentReason(sample, 'run pdf generate again')} Nothing was saved, and this print used one CVBuilderKit download.`);
  }
  return { pages: doc.pages.length };
}
