const WALL_PATHS = [/^\/login\b/, /^\/uas\/login\b/, /^\/authwall\b/, /^\/signup\b/, /^\/reg\b/, /^\/start\/join\b/];
const CHECKPOINT_PATH = /^\/checkpoint(\/|$)/;
const CAPTCHA_TEXT = /captcha|security verification|security check|verify you(?:'|’)?re (?:a )?human|are you a robot/i;
const SIGNIN_TITLE = /^(?:linkedin login|sign in|sign up|log in|join linkedin)\b/i;

function findCookieArray(value, depth) {
  if (depth > 4 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => item && typeof item === 'object' && typeof item.name === 'string')) return value;
    for (const item of value) {
      const found = findCookieArray(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const item of Object.values(value)) {
    const found = findCookieArray(item, depth + 1);
    if (found) return found;
  }
  return null;
}

function isLinkedInDomain(domain) {
  if (domain === undefined || domain === null) return true;
  if (typeof domain !== 'string') return false;
  const host = domain.replace(/^\./, '').toLowerCase();
  return host === 'linkedin.com' || host.endsWith('.linkedin.com');
}

export function hasSessionCookie(cookiesJson) {
  const cookies = findCookieArray(cookiesJson, 0);
  if (!cookies) return false;
  return cookies.some((cookie) => cookie.name === 'li_at' && typeof cookie.value === 'string' && cookie.value.length > 0 && isLinkedInDomain(cookie.domain));
}

export function classifyLinkedInPage({ url, title = '', sessionCookie = null }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { state: 'unknown', reason: 'The page URL could not be read.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || !(host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    return { state: 'off-site', reason: `The browser is on ${host || url}, not LinkedIn.` };
  }
  const path = parsed.pathname.toLowerCase();
  const pageTitle = String(title ?? '').trim();
  if (CHECKPOINT_PATH.test(path)) {
    return { state: 'checkpoint', reason: 'LinkedIn is showing a security checkpoint, verification code or 2FA step.' };
  }
  if (CAPTCHA_TEXT.test(`${path} ${pageTitle}`)) {
    return { state: 'captcha', reason: 'LinkedIn is showing a captcha or security verification.' };
  }
  if (WALL_PATHS.some((pattern) => pattern.test(path)) || SIGNIN_TITLE.test(pageTitle)) {
    return { state: 'signed-out', reason: 'LinkedIn is showing a sign-in or sign-up wall.' };
  }
  if (sessionCookie !== true) {
    return { state: 'unknown', reason: 'No LinkedIn session cookie was found in the dedicated profile, so the session cannot be confirmed.' };
  }
  return { state: 'ok', reason: 'Signed in to LinkedIn in the dedicated profile.' };
}
