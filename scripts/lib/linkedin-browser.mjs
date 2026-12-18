import { chmodSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserError, createAgentBrowserCall, readString } from './discover.mjs';
import { checkedPdfBytes, stagePdf } from './form-browser.mjs';
import { FormStop, NUMBER_FILL_REFUSAL } from './form-page.mjs';
import { LINKEDIN_HOST, LINKEDIN_READ_SCRIPT, SUBMIT_TEXT, UPLOAD_HOOK_SCRIPT, UPLOAD_SELECTOR, linkedinGuardScript, linkedinGuardVerdict, parseLinkedInRead, refSelector } from './linkedin-apply.mjs';
import { REVIEW_REGIONS, captureReviewShots, captureStopShot, reviewScrollScript } from './review-shots.mjs';
import { classifyLinkedInPage, hasSessionCookie } from './linkedin-guard.mjs';

export const LINKEDIN_UPLOAD_DIR = 'linkedin-upload';

export function createLinkedInBrowser({ bin = 'agent-browser', home, page, pdf = null, session, profileDir, timeouts = {}, spawn }) {
  if (typeof session !== 'string' || !session || typeof profileDir !== 'string' || !profileDir) {
    throw new FormStop('sign-in', "cv-apply's LinkedIn browser profile is not set up; do setup step 5 first.");
  }
  const uploadDir = join(home, LINKEDIN_UPLOAD_DIR);
  const { call, limits } = createAgentBrowserCall({ bin, session, profileDir, headed: true, timeouts, ...(spawn ? { spawn } : {}) });
  let clicked = false;

  function assertWritable(action) {
    if (clicked) throw new FormStop('refused', `cv-apply refused to ${action}: Submit application was already clicked.`);
  }

  function evaluate(script) {
    return readString(call('eval', ['eval', '--stdin'], { input: script, timeout: limits.eval }), 'result');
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
      call('fill', ['fill', selector, text]);
    },
    select(ref, label) {
      assertWritable('select');
      const selector = refSelector(ref);
      guard(selector, 'select');
      call('select', ['select', selector, label]);
    },
    check(ref) {
      assertWritable('check');
      const selector = refSelector(ref);
      guard(selector, 'check');
      call('check', ['check', selector]);
    },
    uncheck(ref) {
      assertWritable('uncheck');
      const selector = refSelector(ref);
      guard(selector, 'uncheck');
      call('uncheck', ['uncheck', selector]);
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
