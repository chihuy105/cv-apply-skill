import { chmodSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserError, createAgentBrowserCall, readString } from './discover.mjs';
import { checkedPdfBytes, fillScript, scrubBrowserText, selectScript, stagePdf } from './form-browser.mjs';
import { FormStop, NUMBER_FILL_REFUSAL } from './form-page.mjs';
import {
  CLEAR_TOGGLE_LABEL_SCRIPT,
  LINKEDIN_HOST,
  LINKEDIN_READ_SCRIPT,
  SUBMIT_TEXT,
  TOGGLE_LABEL_SELECTOR,
  UPLOAD_HOOK_SCRIPT,
  UPLOAD_SELECTOR,
  canToggleHiddenInputViaLabel,
  linkedinGuardScript,
  linkedinGuardVerdict,
  markLinkedInToggleLabelScript,
  parseLinkedInRead,
  refSelector,
} from './linkedin-apply.mjs';
import { REVIEW_REGIONS, captureReviewShots, captureStopShot, reviewScrollScript } from './review-shots.mjs';
import { CASE_REFUSED, REFUSED_NEXT_TEXT, classifyLinkedInIssue, classifyLinkedInPage, hasSessionCookie } from './linkedin-guard.mjs';

export const LINKEDIN_UPLOAD_DIR = 'linkedin-upload';
const CONNECTION_PROBE_TIMEOUT_MS = 10000;
const CONNECTION_PROBE_SUBPROCESS_TIMEOUT_MS = 15000;
const LINKEDIN_CONNECTION_SCRIPT = String.raw`(async () => {
  if (location.origin !== 'https://www.linkedin.com') {
    return JSON.stringify({ ok: false, kind: 'off-site', origin: String(location.origin || '') });
  }
  const target = 'https://www.linkedin.com/robots.txt';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ${CONNECTION_PROBE_TIMEOUT_MS});
  try {
    const res = await fetch(target, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'manual',
      mode: 'same-origin',
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    return JSON.stringify({
      ok: true,
      status: res.status,
      type: res.type,
      redirected: Boolean(res.redirected),
      url: res.url,
    });
  } catch (err) {
    return JSON.stringify({
      ok: false,
      kind: err && err.name === 'AbortError' ? 'timeout' : 'network',
      error: String(err && err.message ? err.message : err),
    });
  } finally {
    clearTimeout(timer);
  }
})()`;

export function createLinkedInBrowser({ bin = 'agent-browser', home, page, pdf = null, session, profileDir, timeouts = {}, headed = true, spawn }) {
  if (typeof session !== 'string' || !session || typeof profileDir !== 'string' || !profileDir) {
    throw new FormStop('sign-in', "cv-apply's LinkedIn browser profile is not set up; do setup step 5 first.");
  }
  const uploadDir = join(home, LINKEDIN_UPLOAD_DIR);
  const { call: rawCall, limits } = createAgentBrowserCall({ bin, session, profileDir, headed, timeouts, ...(spawn ? { spawn } : {}) });
  let clicked = false;

  function call(name, args, options) {
    try {
      return rawCall(name, args, options);
    } catch (err) {
      if (err instanceof BrowserError) {
        const secrets = [...(options?.secrets ?? []), ...(name === 'screenshot' ? [args[1]] : []), home];
        throw new BrowserError(scrubBrowserText(err.message, secrets), { cause: err });
      }
      throw err;
    }
  }

  function runEvalAction(action, script, secrets) {
    const raw = readString(call('eval', ['eval', '--stdin'], { input: script, timeout: limits.eval, secrets }), 'result');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BrowserError(scrubBrowserText(`agent-browser ${action} returned invalid result`, [...secrets, home]));
    }
    if (!parsed || parsed.ok !== true) {
      const reason = typeof parsed?.reason === 'string' ? parsed.reason : 'failed';
      throw new BrowserError(scrubBrowserText(`agent-browser ${action} failed: ${reason}`, [...secrets, home]));
    }
  }

  function assertWritable(action) {
    if (clicked) throw new FormStop('refused', `cv-apply refused to ${action}: Submit application was already clicked.`);
  }

  function evaluate(script, timeout = limits.eval) {
    return readString(call('eval', ['eval', '--stdin'], { input: script, timeout }), 'result');
  }

  function guard(selector, action, expected = '') {
    let info;
    try {
      info = JSON.parse(evaluate(linkedinGuardScript(selector)));
    } catch (err) {
      if (err instanceof BrowserError) throw err;
      throw new FormStop('error', 'cv-apply could not inspect the target element on LinkedIn.');
    }
    const verdict = linkedinGuardVerdict(info, action, expected);
    if (verdict !== null) throw new FormStop('refused', verdict, verdict === NUMBER_FILL_REFUSAL ? { numberInput: true } : {});
    return info;
  }

  function toggleInput(ref, action) {
    assertWritable(action);
    const selector = refSelector(ref);
    const info = guard(selector, action);
    if (info.visible === true) {
      call(action, [action, selector]);
      return;
    }
    if (!canToggleHiddenInputViaLabel(info, action)) {
      throw new FormStop('refused', `cv-apply refused to ${action}: the target is hidden.`);
    }
    let prepared;
    try {
      prepared = JSON.parse(evaluate(markLinkedInToggleLabelScript(selector, action)));
    } catch (err) {
      if (err instanceof BrowserError) throw err;
      throw new FormStop('error', 'cv-apply could not inspect the target element on LinkedIn.');
    }
    if (prepared?.ok !== true) {
      throw new FormStop('refused', prepared?.reason || `cv-apply refused to ${action}: the target is hidden.`);
    }
    try {
      call('click', ['click', TOGGLE_LABEL_SELECTOR]);
    } finally {
      try {
        evaluate(CLEAR_TOGGLE_LABEL_SCRIPT);
      } catch {
      }
    }
  }

  const api = {
    resetProfile() {
      api.close();
    },
    removeProfile() {
      rmSync(uploadDir, { recursive: true, force: true });
    },
    close() {
      try {
        call('close', ['close'], { timeout: limits.close });
      } catch {
      }
      rmSync(uploadDir, { recursive: true, force: true });
    },
    open() {
      call('open', ['open', page.url], { timeout: limits.open });
    },
    pageState() {
      const url = readString(call('get url', ['get', 'url']), 'url');
      const title = readString(call('get title', ['get', 'title']), 'title');
      const sessionCookie = hasSessionCookie(call('cookies', ['cookies'], { quiet: true }));
      return { ...classifyLinkedInPage({ url, title, sessionCookie }), url };
    },
    checkConnection() {
      const subprocessTimeout = Number.isFinite(timeouts.probe) && timeouts.probe > 0
        ? Math.min(limits.eval, Math.trunc(timeouts.probe))
        : Math.min(limits.eval, CONNECTION_PROBE_SUBPROCESS_TIMEOUT_MS);
      const raw = evaluate(LINKEDIN_CONNECTION_SCRIPT, subprocessTimeout);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new FormStop('error', 'cv-apply received a malformed LinkedIn connection check response.');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.ok !== 'boolean') {
        throw new FormStop('error', 'cv-apply received a malformed LinkedIn connection check response.');
      }
      if (!parsed.ok) {
        if (parsed.kind === 'off-site') {
          throw new FormStop('host', 'The LinkedIn window left https://www.linkedin.com.');
        }
        const reason = parsed.kind === 'timeout'
          ? 'connection check timed out'
          : (typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : 'connection failed');
        const issue = classifyLinkedInIssue({ reachable: false, reason });
        throw new FormStop('error', issue.reason, { issue });
      }
      if (!Number.isInteger(parsed.status) || typeof parsed.type !== 'string' || typeof parsed.redirected !== 'boolean' || typeof parsed.url !== 'string') {
        throw new FormStop('error', 'cv-apply received a malformed LinkedIn connection check response.');
      }
      if (
        parsed.type === 'opaqueredirect'
        || parsed.redirected === true
        || (parsed.status >= 300 && parsed.status < 400)
      ) {
        throw new FormStop('error', 'The LinkedIn connection check received an unexpected redirect.');
      }
      if (parsed.type !== 'basic' || parsed.url !== 'https://www.linkedin.com/robots.txt') {
        throw new FormStop('error', 'cv-apply received a malformed LinkedIn connection check response.');
      }
      if ((parsed.status >= 200 && parsed.status < 300) || parsed.status === 404 || parsed.status === 405) {
        return { ok: true, status: parsed.status };
      }
      if (parsed.status === 429 || parsed.status === 999) {
        const issue = classifyLinkedInIssue({ httpStatus: parsed.status, url: 'https://www.linkedin.com/robots.txt' });
        throw new FormStop('limit', issue.reason, { record: 'limit', issue });
      }
      if (parsed.status === 401) {
        const issue = classifyLinkedInIssue({ httpStatus: 401, url: 'https://www.linkedin.com/robots.txt' });
        throw new FormStop('sign-in', issue.reason, { issue });
      }
      if (parsed.status === 403) {
        const issue = classifyLinkedInIssue({ httpStatus: 403, url: 'https://www.linkedin.com/robots.txt' });
        throw new FormStop('refused', issue.reason, { issue });
      }
      if (parsed.status >= 400 && parsed.status < 500) {
        const issue = {
          case: CASE_REFUSED,
          state: 'refused',
          detail: `http-${parsed.status}`,
          retryable: false,
          rawDetail: `HTTP ${parsed.status}`,
          reason: `LinkedIn answered with HTTP ${parsed.status} and asked cv-apply to stop.`,
          next: REFUSED_NEXT_TEXT,
        };
        throw new FormStop('refused', issue.reason, { issue });
      }
      if (parsed.status >= 500) {
        throw new FormStop('error', `LinkedIn connection check failed with HTTP ${parsed.status}.`);
      }
      throw new FormStop('error', 'cv-apply received a malformed LinkedIn connection check response.');
    },
    read() {
      let raw;
      try {
        raw = JSON.parse(evaluate(LINKEDIN_READ_SCRIPT));
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        throw new FormStop('error', 'cv-apply could not read the LinkedIn page.');
      }
      return parseLinkedInRead(raw);
    },
    press(ref, action, expected = '') {
      assertWritable(action);
      const selector = refSelector(ref);
      guard(selector, action, expected);
      call('click', ['click', selector]);
    },
    fill(ref, text) {
      assertWritable('fill');
      const selector = refSelector(ref);
      guard(selector, 'fill', text);
      runEvalAction('fill', fillScript(selector, text), [String(text ?? '')]);
    },
    blur(ref) {
      assertWritable('blur');
      const selector = refSelector(ref);
      guard(selector, 'blur');
      const script = String.raw`(() => {
  const nodes = Array.from(document.querySelectorAll(${JSON.stringify(String(selector))}));
  if (nodes.length !== 1) return JSON.stringify({ ok: false, reason: 'target count ' + nodes.length });
  const el = nodes[0];
  el.blur();
  el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  el.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
  return JSON.stringify({ ok: true });
})()`;
      runEvalAction('blur', script, []);
    },
    clickDialogHeading() {
      assertWritable('clickDialogHeading');
      const script = String.raw`(() => {
  const dialogs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
  const easy = dialogs.find((d) => Boolean(d.querySelector('[data-sdui-screen*="easyapply" i]')));
  if (!easy) return JSON.stringify({ ok: false });
  const heading = easy.querySelector('header h2');
  if (!heading) return JSON.stringify({ ok: false });
  const interactiveSelector = 'a, button, input, select, textarea, [role="button"], [role="link"]';
  if (heading.closest(interactiveSelector) || heading.querySelector(interactiveSelector)) {
    return JSON.stringify({ ok: false });
  }
  heading.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  heading.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
  heading.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  const hadTabIndex = heading.hasAttribute('tabindex');
  if (!hadTabIndex) heading.setAttribute('tabindex', '-1');
  try {
    heading.focus({ preventScroll: true });
    heading.blur();
  } catch {
  }
  if (!hadTabIndex) heading.removeAttribute('tabindex');
  return JSON.stringify({ ok: true });
})()`;
      try {
        const parsed = JSON.parse(evaluate(script));
        return { ok: parsed?.ok === true };
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        return { ok: false };
      }
    },
    select(ref, label) {
      assertWritable('select');
      const selector = refSelector(ref);
      guard(selector, 'select');
      runEvalAction('select', selectScript(selector, label), [String(label ?? '')]);
    },
    check(ref) {
      toggleInput(ref, 'check');
    },
    uncheck(ref) {
      toggleInput(ref, 'uncheck');
    },
    installUploadHook() {
      assertWritable('installUploadHook');
      evaluate(UPLOAD_HOOK_SCRIPT);
    },
    uploadTargets() {
      try {
        return JSON.parse(evaluate(linkedinGuardScript(UPLOAD_SELECTOR))).count;
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        return 0;
      }
    },
    upload() {
      assertWritable('upload');
      const bytes = checkedPdfBytes(home, pdf);
      guard(UPLOAD_SELECTOR, 'upload');
      call('upload', ['upload', UPLOAD_SELECTOR, stagePdf(uploadDir, pdf.name, bytes)]);
    },
    submit(ref) {
      assertWritable('submit');
      const selector = refSelector(ref);
      guard(selector, 'submit', SUBMIT_TEXT);
      clicked = true;
      call('click', ['click', selector]);
    },
    wasClicked() {
      return clicked;
    },
    screenshot(path) {
      call('screenshot', ['screenshot', path]);
      if (existsSync(path)) chmodSync(path, 0o600);
    },
    reviewShots(dir) {
      return captureReviewShots({
        measure(top) {
          try {
            return JSON.parse(evaluate(reviewScrollScript(REVIEW_REGIONS.linkedin, top)));
          } catch (err) {
            if (err instanceof BrowserError) throw err;
            return null;
          }
        },
        shoot(path) {
          call('screenshot', ['screenshot', path]);
        },
        checkUrl(url) {
          let host = '';
          try {
            host = new URL(String(url ?? '')).hostname;
          } catch {
          }
          if (host !== LINKEDIN_HOST) throw new FormStop('host', 'The LinkedIn window left LinkedIn while cv-apply took the review screenshots.');
        },
      }, dir);
    },
    stopShot(dir) {
      return captureStopShot({
        shoot(path) {
          call('screenshot', ['screenshot', path]);
        },
      }, dir);
    },
    wait(ms) {
      call('wait', ['wait', String(ms)], { timeout: ms + limits.other });
    },
    discardAndClose() {
      try {
        if (clicked) return;
        let model = api.read();
        if (model.dialog && model.dialog.dismissRef) {
          api.press(model.dialog.dismissRef, 'dismiss');
          api.wait(1000);
          model = api.read();
        }
        const prompt = model.otherDialogs.find((item) => item.isDiscardPrompt && item.discardRef);
        if (prompt) {
          api.press(prompt.discardRef, 'discard');
          api.wait(1000);
        }
      } catch {
      } finally {
        api.close();
      }
    },
  };
  return api;
}
