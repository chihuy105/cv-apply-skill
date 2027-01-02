import { UserError, readOptionalDocument, withLock, writeDocument } from './store.mjs';

export const CASE_NETWORK = 'network-unreachable';
export const CASE_REFUSED = 'linkedin-refused';
export const INITIAL_NETWORK_RETRY_MAX = 4;
export const INITIAL_NETWORK_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
export const NETWORK_RETRY_MAX = 2;
export const NETWORK_RETRY_DELAY_MS = 30 * 1000;
export const NETWORK_REST_BASE_MS = 30 * 60 * 1000;
export const NETWORK_REST_MAX_MS = 24 * 60 * 60 * 1000;
export const REFUSED_REST_BASE_MS = 24 * 60 * 60 * 1000;
export const REFUSED_REST_MAX_MS = 14 * 24 * 60 * 60 * 1000;
export const LINKEDIN_DISCOVERY_GAP_MS = 2 * 60 * 60 * 1000;
export const LINKEDIN_DAILY_PAGE_LIMIT = 30;
export const CAUTIOUS_LIMIT_NOTE = "This limit is cv-apply's own cautious choice because LinkedIn publishes no official number.";

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const WALL_PATHS = [/^\/login\b/, /^\/uas\/login\b/, /^\/authwall\b/, /^\/signup\b/, /^\/reg\b/, /^\/start\/join\b/];
const CHECKPOINT_PATH = /^\/checkpoint(\/|$)/;
const CAPTCHA_TEXT = /captcha|security verification|security check|verify you(?:'|’)?re (?:a )?human|are you a robot/i;
const SIGNIN_TITLE = /^(?:linkedin login|sign in|sign up|log in|join linkedin)\b/i;
const RATE_LIMIT_TEXT = /\b(?:http(?:\s+(?:status|error))?\s*:?\s*)?(?:429|999)\b|\btoo many requests\b|\brequest denied\b/i;
const HTTP_429_TEXT = /\b(?:http(?:\s+(?:status|error))?\s*:?\s*)?429\b|\btoo many requests\b/i;
const HTTP_999_TEXT = /\b(?:http(?:\s+(?:status|error))?\s*:?\s*)?999\b|\brequest denied\b/i;
const PROFILE_IN_USE = /SingletonLock|ProcessSingleton|profile (?:directory )?is (?:already )?in use|is already open in another agent-browser window/i;
const NETWORK_ERROR_PATTERN = /ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_REFUSED|ERR_CONNECTION_ABORTED|ERR_EMPTY_RESPONSE|ERR_SSL_|ERR_TUNNEL_CONNECTION_FAILED|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_SOCKET_NOT_CONNECTED|ERR_DNS_NO_MATCHING_SUPPORTED_ALPN|chrome-error:\/\/|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|socket hang up|tls handshake|client network socket disconnected|connection closed|connection reset|timed out after|navigation timeout|timeout \d+\s*ms exceeded|this site can.?t be reached|unexpectedly closed the connection|took too long to respond/i;

// A read step (eval, wait, snapshot...) that timed out on a page that had already loaded is a stalled page, not proof that the network blocks LinkedIn.
const STALLED_PAGE_STEP = /^agent-browser (?!open\b|goto\b|navigate\b)[\w-]+ failed: timed out after \d+ ms/i;
const STALLED_PAGE_NEXT_TEXT = 'LinkedIn stopped answering inside cv-apply\'s window after the page had opened, so this is probably a slow page rather than a blocked network; cv-apply rests LinkedIn for a while and carries on with your other job sources. If it keeps happening, try mobile data or another Wi-Fi network.';

const NETWORK_UNREACHABLE_REASON = 'The current network is not letting LinkedIn through (chrome-error://), rather than LinkedIn blocking your account.';
const NETWORK_NEXT_TEXT = 'Try switching to mobile data or another Wi-Fi network, and carry on with your other job sources.';
export const REFUSED_NEXT_TEXT = 'Stop all LinkedIn work for now. Open LinkedIn normally in your own browser first before resuming.';
const REFUSED_PAGE_STATES = new Set(['checkpoint', 'captcha', 'signed-out', 'rate-limited']);
const REFUSED_NOTICE_KINDS = new Set(['verification', 'captcha', 'restriction', 'automation-warning', 'limit', 'speed', 'unusual-activity', 'notice']);
const AMBIGUOUS_OPEN_TIMEOUT = /timed out after|navigation timeout|timeout \d+\s*ms exceeded|took too long to respond/i;
const JOB_VIEW_PATH = /^\/jobs\/view\/(?:[^/]*-)?(\d{6,20})$/;

export function isRefusedPageState(pageState) {
  return Boolean(pageState && typeof pageState === 'object' && REFUSED_PAGE_STATES.has(pageState.state));
}

export function probeRefusalOnError(probePage) {
  const candidate = safeProbePage(probePage);
  return isRefusedPageState(candidate) ? candidate : null;
}

function safeProbePage(probePage) {
  if (typeof probePage !== 'function') return null;
  try {
    const candidate = probePage();
    return candidate && typeof candidate === 'object' ? candidate : null;
  } catch {
    return null;
  }
}

function normalizeTargetPath(pathname) {
  return String(pathname || '/').replace(/\/+$/, '') || '/';
}

function urlsEquivalent(a, b) {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.protocol === ub.protocol
      && ua.hostname.toLowerCase() === ub.hostname.toLowerCase()
      && normalizeTargetPath(ua.pathname) === normalizeTargetPath(ub.pathname)
      && ua.search === ub.search;
  } catch {
    return String(a) === String(b);
  }
}

function matchesRequestedTarget(observedUrl, targetUrl) {
  let observed;
  let target;
  try {
    observed = new URL(observedUrl);
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (observed.protocol !== target.protocol || observed.hostname.toLowerCase() !== target.hostname.toLowerCase()) {
    return false;
  }
  const obsPath = normalizeTargetPath(observed.pathname);
  const tgtPath = normalizeTargetPath(target.pathname);
  const tgtJob = JOB_VIEW_PATH.exec(tgtPath);
  if (tgtJob) {
    const obsJob = JOB_VIEW_PATH.exec(obsPath);
    return Boolean(obsJob && obsJob[1] === tgtJob[1]);
  }
  if (obsPath !== tgtPath) return false;
  for (const [key, value] of target.searchParams.entries()) {
    if (!observed.searchParams.getAll(key).includes(value)) return false;
  }
  return true;
}

function isPositiveTargetLoad(probe, { targetUrl, priorUrl }) {
  if (!probe || typeof probe !== 'object' || !probe.state || probe.state === 'network-unreachable') return false;
  if (typeof probe.url !== 'string' || !probe.url) return false;
  if (priorUrl && urlsEquivalent(probe.url, priorUrl)) return false;
  return matchesRequestedTarget(probe.url, targetUrl);
}

function objectOf(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function isoOrNull(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

function dateOrNull(value) {
  return typeof value === 'string' && DATE.test(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function countOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function systemTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function formatAccessTime(iso, timeZone = systemTimeZone()) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid timestamp: ${iso}`);
  const parts = {};
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    at: new Date(ms).toISOString(),
    local: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`,
    timeZone,
  };
}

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

export function classifyLinkedInPage({ url, title = '', sessionCookie = null, httpStatus = null, text = '' }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { state: 'unknown', reason: 'The page URL could not be read.' };
  }
  if (parsed.protocol === 'chrome-error:') {
    return { state: 'network-unreachable', case: CASE_NETWORK, reason: NETWORK_UNREACHABLE_REASON };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || !(host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    return { state: 'off-site', reason: `The browser is on ${host || url}, not LinkedIn.` };
  }
  const path = parsed.pathname.toLowerCase();
  const pageTitle = String(title ?? '').trim();
  const snippet = String(text ?? '').trim();
  if (httpStatus === 429 || httpStatus === 999 || RATE_LIMIT_TEXT.test(pageTitle) || (snippet && RATE_LIMIT_TEXT.test(snippet))) {
    return { state: 'rate-limited', case: CASE_REFUSED, reason: 'LinkedIn answered with a rate limit or request denial (HTTP 429/999) and asked cv-apply to stop.' };
  }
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

export function classifyLinkedInIssue(input = {}) {
  const { error = null, url = null, title = '', text = '', httpStatus = null, pageState = null, notice = null, reachable = null, reason = null } = objectOf(input);
  if (error instanceof UserError || (error && typeof error === 'object' && error.name === 'UserError')) return null;
  const errMsg = error ? (typeof error === 'string' ? error : error.message ?? String(error)) : '';
  const errCode = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  if (PROFILE_IN_USE.test(errMsg)) return null;
  if ((errCode === 'ENOENT' || /\bENOENT\b/i.test(errMsg)) && !NETWORK_ERROR_PATTERN.test(errMsg)) return null;

  if (httpStatus === 429) {
    return {
      case: CASE_REFUSED,
      state: 'rate-limited',
      detail: 'http-429',
      retryable: false,
      rawDetail: 'HTTP 429',
      reason: 'LinkedIn answered with HTTP 429 (too many requests) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }
  if (httpStatus === 999) {
    return {
      case: CASE_REFUSED,
      state: 'rate-limited',
      detail: 'http-999',
      retryable: false,
      rawDetail: 'HTTP 999',
      reason: 'LinkedIn answered with HTTP 999 (request denied) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }
  if (httpStatus === 401) {
    return {
      case: CASE_REFUSED,
      state: 'signed-out',
      detail: 'http-401',
      retryable: false,
      rawDetail: 'HTTP 401',
      reason: 'LinkedIn answered with HTTP 401 (unauthorized) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }
  if (httpStatus === 403) {
    return {
      case: CASE_REFUSED,
      state: 'refused',
      detail: 'http-403',
      retryable: false,
      rawDetail: 'HTTP 403',
      reason: 'LinkedIn answered with HTTP 403 (forbidden) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }

  const combinedText = [errMsg, title, reason, text].filter((value) => typeof value === 'string' && value.trim()).join(' ');
  if (combinedText && HTTP_429_TEXT.test(combinedText)) {
    return {
      case: CASE_REFUSED,
      state: 'rate-limited',
      detail: 'http-429',
      retryable: false,
      rawDetail: 'HTTP 429',
      reason: 'LinkedIn answered with HTTP 429 (too many requests) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }
  if (combinedText && HTTP_999_TEXT.test(combinedText)) {
    return {
      case: CASE_REFUSED,
      state: 'rate-limited',
      detail: 'http-999',
      retryable: false,
      rawDetail: 'HTTP 999',
      reason: 'LinkedIn answered with HTTP 999 (request denied) and asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }

  if (pageState && typeof pageState === 'object' && REFUSED_PAGE_STATES.has(pageState.state)) {
    return {
      case: CASE_REFUSED,
      state: pageState.state,
      detail: pageState.state,
      retryable: false,
      rawDetail: pageState.state,
      reason: pageState.reason || 'LinkedIn asked cv-apply to stop.',
      next: REFUSED_NEXT_TEXT,
    };
  }

  if (notice && typeof notice === 'object') {
    const noticeKind = stringOrNull(notice.kind);
    const noticeRecord = stringOrNull(notice.record);
    if ((noticeKind && REFUSED_NOTICE_KINDS.has(noticeKind)) || (noticeRecord && REFUSED_NOTICE_KINDS.has(noticeRecord))) {
      const state = noticeKind || noticeRecord;
      const detail = noticeRecord || noticeKind;
      return {
        case: CASE_REFUSED,
        state,
        detail,
        retryable: false,
        rawDetail: detail,
        reason: stringOrNull(notice.reason) || 'LinkedIn showed a notice asking cv-apply to stop.',
        next: REFUSED_NEXT_TEXT,
      };
    }
  }

  if (url && !pageState) {
    const checked = classifyLinkedInPage({ url, title, httpStatus, text, sessionCookie: true });
    if (REFUSED_PAGE_STATES.has(checked.state)) {
      return {
        case: CASE_REFUSED,
        state: checked.state,
        detail: checked.state,
        retryable: false,
        rawDetail: checked.state,
        reason: checked.reason,
        next: REFUSED_NEXT_TEXT,
      };
    }
    if (checked.state === 'network-unreachable') {
      return {
        case: CASE_NETWORK,
        state: 'network-unreachable',
        detail: 'chrome-error',
        retryable: true,
        rawDetail: 'chrome-error://',
        reason: checked.reason,
        next: NETWORK_NEXT_TEXT,
      };
    }
  }

  if (pageState && typeof pageState === 'object' && pageState.state === 'network-unreachable') {
    return {
      case: CASE_NETWORK,
      state: 'network-unreachable',
      detail: 'chrome-error',
      retryable: true,
      rawDetail: 'chrome-error://',
      reason: pageState.reason || NETWORK_UNREACHABLE_REASON,
      next: NETWORK_NEXT_TEXT,
    };
  }

  if (reachable === false) {
    const rawDetail = stringOrNull(reason) || 'unreachable';
    return {
      case: CASE_NETWORK,
      state: 'network-unreachable',
      detail: rawDetail,
      retryable: true,
      rawDetail,
      reason: `The current network is not letting LinkedIn through (${rawDetail}), rather than LinkedIn blocking your account.`,
      next: NETWORK_NEXT_TEXT,
    };
  }

  const netCandidate = [errMsg, errCode, reason].filter((value) => typeof value === 'string' && value.trim()).join(' ');
  const match = netCandidate ? NETWORK_ERROR_PATTERN.exec(netCandidate) : null;
  if (match && STALLED_PAGE_STEP.test(errMsg) && !/ERR_|chrome-error:\/\/|ECONN|ENOTFOUND|EAI_AGAIN/i.test(netCandidate.replace(STALLED_PAGE_STEP, ''))) {
    const rawDetail = stringOrNull(errMsg) || match[0];
    return {
      case: CASE_NETWORK,
      state: 'network-unreachable',
      detail: match[0],
      retryable: true,
      rawDetail,
      reason: `LinkedIn's page stopped answering in cv-apply's window (${rawDetail}), which does not show that the network blocks LinkedIn or that LinkedIn blocked your account.`,
      next: STALLED_PAGE_NEXT_TEXT,
    };
  }
  if (match) {
    const rawDetail = stringOrNull(errMsg) || stringOrNull(reason) || stringOrNull(errCode) || match[0];
    return {
      case: CASE_NETWORK,
      state: 'network-unreachable',
      detail: match[0],
      retryable: true,
      rawDetail,
      reason: `The current network is not letting LinkedIn through (${rawDetail}), rather than LinkedIn blocking your account.`,
      next: NETWORK_NEXT_TEXT,
    };
  }

  return null;
}

export function emptyLinkedInAccess() {
  return {
    rest: {
      kind: null,
      state: null,
      detail: null,
      reason: null,
      startedAt: null,
      until: null,
      streak: 0,
      sourceCommand: null,
      resumedAt: null,
      resumedReason: null,
      clearedAt: null,
      clearedReason: null,
    },
    lastDiscoveryAt: null,
    dailyPageLoads: {
      utcDate: null,
      count: 0,
    },
  };
}

export function normalizeLinkedInAccess(rawLinkedin) {
  const source = objectOf(rawLinkedin);
  const restRaw = objectOf(source.rest);
  const dailyRaw = objectOf(source.dailyPageLoads);
  return {
    rest: {
      kind: restRaw.kind === CASE_NETWORK || restRaw.kind === CASE_REFUSED ? restRaw.kind : null,
      state: stringOrNull(restRaw.state),
      detail: stringOrNull(restRaw.detail),
      reason: stringOrNull(restRaw.reason),
      startedAt: isoOrNull(restRaw.startedAt),
      until: isoOrNull(restRaw.until),
      streak: countOf(restRaw.streak),
      sourceCommand: stringOrNull(restRaw.sourceCommand),
      resumedAt: isoOrNull(restRaw.resumedAt),
      resumedReason: stringOrNull(restRaw.resumedReason),
      clearedAt: isoOrNull(restRaw.clearedAt),
      clearedReason: stringOrNull(restRaw.clearedReason),
    },
    lastDiscoveryAt: isoOrNull(source.lastDiscoveryAt),
    dailyPageLoads: {
      utcDate: dateOrNull(dailyRaw.utcDate),
      count: countOf(dailyRaw.count),
    },
  };
}

function ensureLinkedinLimits(limits) {
  const target = objectOf(limits);
  const existing = objectOf(target.linkedin);
  const access = normalizeLinkedInAccess(existing);
  const next = {
    ...existing,
    ...access,
  };
  if (limits && typeof limits === 'object') limits.linkedin = next;
  return next;
}

export function linkedinRestStatus(limits, now = new Date().toISOString(), timeZone = systemTimeZone()) {
  const access = normalizeLinkedInAccess(objectOf(limits).linkedin);
  const rest = access.rest;
  const nowMs = Date.parse(now);
  const untilMs = rest.until ? Date.parse(rest.until) : Number.NaN;
  const active = Number.isFinite(untilMs) && nowMs < untilMs;
  const untilLocal = rest.until ? formatAccessTime(rest.until, timeZone) : null;
  let resumeHint = null;
  if (active) {
    resumeHint = rest.kind === CASE_REFUSED
      ? 'Open LinkedIn normally in your own browser first and confirm with linkedin resume --opened-linkedin, or wait until the rest ends.'
      : 'Try mobile data or another Wi-Fi network and confirm with linkedin resume --network-changed, or carry on with your other job sources.';
  }
  return {
    active,
    kind: rest.kind,
    state: rest.state,
    detail: rest.detail,
    reason: rest.reason,
    startedAt: rest.startedAt,
    until: rest.until,
    untilLocal,
    streak: rest.streak,
    sourceCommand: rest.sourceCommand,
    resumeHint,
  };
}

export function recordLinkedInRest(limits, issue, { now = new Date().toISOString(), sourceCommand = null, timeZone = systemTimeZone() } = {}) {
  const linkedin = ensureLinkedinLimits(limits);
  if (!issue || (issue.case !== CASE_NETWORK && issue.case !== CASE_REFUSED)) {
    return linkedinRestStatus({ linkedin }, now, timeZone);
  }
  const prev = linkedin.rest;
  const nowMs = Date.parse(now);
  const prevUntilMs = prev.until ? Date.parse(prev.until) : Number.NaN;
  if (issue.case === CASE_NETWORK && prev.kind === CASE_REFUSED && Number.isFinite(prevUntilMs) && nowMs < prevUntilMs) {
    return linkedinRestStatus({ linkedin }, now, timeZone);
  }
  const streak = prev.kind === issue.case && prev.streak > 0 ? prev.streak + 1 : 1;
  const baseMs = issue.case === CASE_REFUSED ? REFUSED_REST_BASE_MS : NETWORK_REST_BASE_MS;
  const maxMs = issue.case === CASE_REFUSED ? REFUSED_REST_MAX_MS : NETWORK_REST_MAX_MS;
  const durationMs = Math.min(maxMs, baseMs * (2 ** (streak - 1)));
  const candidateUntilMs = nowMs + durationMs;
  const untilMs = Number.isFinite(prevUntilMs) && prevUntilMs > candidateUntilMs ? prevUntilMs : candidateUntilMs;
  linkedin.rest = {
    kind: issue.case,
    state: issue.state ?? null,
    detail: issue.detail ?? null,
    reason: issue.reason ?? null,
    startedAt: now,
    until: new Date(untilMs).toISOString(),
    streak,
    sourceCommand: sourceCommand ?? prev.sourceCommand ?? null,
    resumedAt: null,
    resumedReason: null,
    clearedAt: null,
    clearedReason: null,
  };
  return linkedinRestStatus({ linkedin }, now, timeZone);
}

export function clearLinkedInRestOnSuccess(limits, now = new Date().toISOString()) {
  const linkedin = ensureLinkedinLimits(limits);
  linkedin.rest = {
    kind: null,
    state: null,
    detail: null,
    reason: null,
    startedAt: null,
    until: null,
    streak: 0,
    sourceCommand: null,
    resumedAt: null,
    resumedReason: null,
    clearedAt: now,
    clearedReason: 'successful-read',
  };
  return linkedin.rest;
}

export function resumeLinkedInRest(limits, { mode, now = new Date().toISOString(), timeZone = systemTimeZone() }) {
  if (mode !== 'network-changed' && mode !== 'opened-linkedin') {
    throw new UserError('linkedin resume requires either --network-changed or --opened-linkedin.');
  }
  const linkedin = ensureLinkedinLimits(limits);
  const rest = linkedinRestStatus({ linkedin }, now, timeZone);
  if (mode === 'network-changed' && rest.active && rest.kind === CASE_REFUSED) {
    throw new UserError(
      `LinkedIn itself asked cv-apply to stop until ${rest.untilLocal.local} (${rest.untilLocal.timeZone}, ${rest.until}), so changing network cannot clear this rest. Open LinkedIn normally in your own browser first and then confirm with linkedin resume --opened-linkedin.`,
    );
  }
  linkedin.rest.until = null;
  linkedin.rest.resumedAt = now;
  linkedin.rest.resumedReason = mode;
  return {
    resumed: true,
    mode,
    previousKind: rest.kind,
    streakPreserved: linkedin.rest.streak,
    rest: linkedinRestStatus({ linkedin }, now, timeZone),
  };
}

export function linkedinDiscoveryGapStatus(limits, now = new Date().toISOString(), timeZone = systemTimeZone()) {
  const access = normalizeLinkedInAccess(objectOf(limits).linkedin);
  const lastDiscoveryAt = access.lastDiscoveryAt;
  const nowMs = Date.parse(now);
  const lastMs = lastDiscoveryAt ? Date.parse(lastDiscoveryAt) : Number.NaN;
  const nextMs = Number.isFinite(lastMs) ? lastMs + LINKEDIN_DISCOVERY_GAP_MS : null;
  const ok = nextMs === null || nowMs >= nextMs;
  const nextAllowedAt = ok ? null : new Date(nextMs).toISOString();
  const nextAllowedLocal = nextAllowedAt ? formatAccessTime(nextAllowedAt, timeZone) : null;
  return {
    ok,
    lastDiscoveryAt,
    minGapMs: LINKEDIN_DISCOVERY_GAP_MS,
    minGapMinutes: 120,
    nextAllowedAt,
    nextAllowedLocal,
    note: CAUTIOUS_LIMIT_NOTE,
  };
}

export function recordLinkedInDiscovery(limits, now = new Date().toISOString()) {
  const linkedin = ensureLinkedinLimits(limits);
  linkedin.lastDiscoveryAt = now;
  return linkedin.lastDiscoveryAt;
}

export function linkedinPageBudgetStatus(limits, now = new Date().toISOString(), timeZone = systemTimeZone()) {
  const access = normalizeLinkedInAccess(objectOf(limits).linkedin);
  const utcDate = new Date(Date.parse(now)).toISOString().slice(0, 10);
  const used = access.dailyPageLoads.utcDate === utcDate ? access.dailyPageLoads.count : 0;
  const remaining = Math.max(0, LINKEDIN_DAILY_PAGE_LIMIT - used);
  const resetsAt = new Date(Date.parse(`${utcDate}T00:00:00.000Z`) + DAY_MS).toISOString();
  const resetsAtLocal = formatAccessTime(resetsAt, timeZone);
  return {
    ok: used < LINKEDIN_DAILY_PAGE_LIMIT,
    utcDate,
    used,
    limit: LINKEDIN_DAILY_PAGE_LIMIT,
    remaining,
    resetsAt,
    resetsAtLocal,
    note: CAUTIOUS_LIMIT_NOTE,
  };
}

export function shouldChargeLinkedInAttempt({ navigated = false, issue = null, pageState = null } = {}) {
  if (navigated === true) return true;
  if (issue?.case === CASE_REFUSED) return true;
  if (pageState && typeof pageState === 'object' && pageState.state && pageState.state !== 'network-unreachable') return true;
  return false;
}

export function createLinkedInAttempt({
  targetUrl,
  priorUrl = null,
  probePage = null,
  classifyIssue = classifyLinkedInIssue,
} = {}) {
  let openCompleted = false;
  let navigated = false;
  let charged = false;
  let chargePending = false;
  let observedUrl = priorUrl;

  const markChargeNeeded = () => {
    if (!charged) chargePending = true;
  };

  return {
    get navigated() {
      return navigated;
    },
    get openCompleted() {
      return openCompleted;
    },
    get observedUrl() {
      return observedUrl;
    },
    markOpenCompleted() {
      openCompleted = true;
    },
    markNavigated() {
      navigated = true;
      markChargeNeeded();
    },
    observePageState(pageState) {
      if (pageState && typeof pageState === 'object' && typeof pageState.url === 'string') {
        observedUrl = pageState.url;
      }
      if (shouldChargeLinkedInAttempt({ navigated, pageState })) {
        navigated = true;
        markChargeNeeded();
      }
      return chargePending && !charged;
    },
    consumeCharge() {
      if (!chargePending || charged) return false;
      charged = true;
      chargePending = false;
      return true;
    },
    inspectError(err) {
      if (navigated) {
        const probe = safeProbePage(probePage);
        if (isRefusedPageState(probe)) {
          observedUrl = probe.url ?? observedUrl;
          markChargeNeeded();
          const issue = classifyIssue({ error: err, pageState: probe, url: probe.url ?? targetUrl });
          return { issue, pageState: probe, navigated: true };
        }
        markChargeNeeded();
        const issue = classifyIssue({ error: err, url: observedUrl ?? targetUrl });
        return { issue, pageState: null, navigated: true };
      }

      const probe = safeProbePage(probePage);
      if (isRefusedPageState(probe)) {
        navigated = true;
        observedUrl = probe.url ?? observedUrl;
        markChargeNeeded();
        const issue = classifyIssue({ error: err, pageState: probe, url: probe.url ?? targetUrl });
        return { issue, pageState: probe, navigated: true };
      }

      if (probe?.state === 'network-unreachable') {
        observedUrl = probe.url ?? observedUrl;
        const issue = classifyIssue({ error: err, pageState: probe, url: probe.url ?? targetUrl });
        return { issue, pageState: probe, navigated: false };
      }

      const errorIssue = classifyIssue({ error: err, url: targetUrl });
      if (errorIssue?.case === CASE_REFUSED) {
        navigated = true;
        markChargeNeeded();
        return { issue: errorIssue, pageState: null, navigated: true };
      }

      if (openCompleted) {
        navigated = true;
        markChargeNeeded();
        if (probe && typeof probe === 'object' && probe.state) {
          if (typeof probe.url === 'string') observedUrl = probe.url;
          if (probe.state === 'unknown' || probe.state === 'off-site') {
            return { issue: null, pageState: probe, navigated: true };
          }
        }
        return { issue: errorIssue, pageState: probe, navigated: true };
      }

      const errMsg = err ? (typeof err === 'string' ? err : err.message ?? String(err)) : '';
      if (AMBIGUOUS_OPEN_TIMEOUT.test(errMsg) && isPositiveTargetLoad(probe, { targetUrl, priorUrl })) {
        navigated = true;
        observedUrl = probe.url;
        markChargeNeeded();
        if (probe.state === 'unknown' || probe.state === 'off-site') {
          return { issue: null, pageState: probe, navigated: true };
        }
        const issue = classifyIssue({ error: err, url: probe.url });
        return { issue, pageState: probe, navigated: true };
      }

      return { issue: errorIssue, pageState: null, navigated: false };
    },
  };
}

export function createLinkedInNetworkPolicy({
  initialMax = INITIAL_NETWORK_RETRY_MAX,
  initialDelaysMs = INITIAL_NETWORK_RETRY_DELAYS_MS,
  slowMax = NETWORK_RETRY_MAX,
  slowDelayMs = NETWORK_RETRY_DELAY_MS,
} = {}) {
  const cleanInitialMax = Number.isInteger(initialMax) && initialMax >= 0 ? initialMax : INITIAL_NETWORK_RETRY_MAX;
  const cleanSlowMax = Number.isInteger(slowMax) && slowMax >= 0 ? Math.min(slowMax, NETWORK_RETRY_MAX) : NETWORK_RETRY_MAX;
  const cleanInitialDelays = Array.isArray(initialDelaysMs) && initialDelaysMs.length > 0
    ? initialDelaysMs.map((ms) => (Number.isFinite(ms) && ms >= 0 ? ms : 0))
    : INITIAL_NETWORK_RETRY_DELAYS_MS;
  const cleanSlowDelay = Number.isFinite(slowDelayMs) && slowDelayMs >= 0 ? slowDelayMs : NETWORK_RETRY_DELAY_MS;
  let connected = false;
  let initialUsed = 0;
  let slowUsed = 0;

  return {
    get connected() {
      return connected;
    },
    get initialUsed() {
      return initialUsed;
    },
    get slowUsed() {
      return slowUsed;
    },
    markConnected() {
      connected = true;
    },
    nextRetry({ issue, navigated = false, canRetry = () => true, canFitDelay = () => true } = {}) {
      if (issue?.case !== CASE_NETWORK) {
        return { retry: false, reason: 'not-network', delayMs: 0, mode: null };
      }
      if (navigated) {
        connected = true;
      }
      const mode = connected ? 'slow' : 'initial';
      const used = mode === 'initial' ? initialUsed : slowUsed;
      const max = mode === 'initial' ? cleanInitialMax : cleanSlowMax;
      if (used >= max) {
        return { retry: false, reason: 'exhausted', delayMs: 0, mode };
      }
      const delayMs = mode === 'initial'
        ? (cleanInitialDelays[initialUsed] ?? cleanInitialDelays.at(-1) ?? 0)
        : cleanSlowDelay;
      if (!canFitDelay(delayMs)) {
        return { retry: false, reason: 'time-budget', delayMs: 0, mode };
      }
      if (!canRetry()) {
        return { retry: false, reason: 'budget', delayMs: 0, mode };
      }
      if (mode === 'initial') initialUsed += 1;
      else slowUsed += 1;
      return { retry: true, reason: null, delayMs, mode };
    },
  };
}

export function resolveLinkedInNetworkPolicy(networkRetries) {
  if (networkRetries && typeof networkRetries.nextRetry === 'function') {
    return networkRetries;
  }
  if (networkRetries && typeof networkRetries === 'object') {
    const hasMax = Number.isInteger(networkRetries.max);
    const max = hasMax ? Math.max(0, networkRetries.max) : null;
    const delayMs = Number.isFinite(networkRetries.delayMs) && networkRetries.delayMs >= 0
      ? networkRetries.delayMs
      : NETWORK_RETRY_DELAY_MS;
    if (max === 0) {
      return createLinkedInNetworkPolicy({ initialMax: 0, slowMax: 0, slowDelayMs: delayMs });
    }
    if (hasMax) {
      return createLinkedInNetworkPolicy({
        initialMax: Math.min(max, INITIAL_NETWORK_RETRY_MAX),
        slowMax: Math.min(max, NETWORK_RETRY_MAX),
        slowDelayMs: delayMs,
      });
    }
    return createLinkedInNetworkPolicy({ slowDelayMs: delayMs });
  }
  return createLinkedInNetworkPolicy();
}

export function recordLinkedInPageLoads(limits, count, now = new Date().toISOString()) {
  const linkedin = ensureLinkedinLimits(limits);
  const utcDate = new Date(Date.parse(now)).toISOString().slice(0, 10);
  const added = Number.isSafeInteger(count) && count > 0 ? count : 0;
  if (linkedin.dailyPageLoads.utcDate !== utcDate) {
    linkedin.dailyPageLoads = { utcDate, count: added };
  } else {
    linkedin.dailyPageLoads.count += added;
  }
  return linkedinPageBudgetStatus({ linkedin }, now);
}

export function checkLinkedInAccessGate(limits, { now = new Date().toISOString(), timeZone = systemTimeZone(), kind = 'discover', minPages = 1 } = {}) {
  const rest = linkedinRestStatus(limits, now, timeZone);
  const discoveryGap = linkedinDiscoveryGapStatus(limits, now, timeZone);
  const pageLoads = linkedinPageBudgetStatus(limits, now, timeZone);
  const needed = Number.isSafeInteger(minPages) && minPages > 0 ? minPages : 1;
  if (rest.active) {
    const why = rest.kind === CASE_REFUSED ? 'LinkedIn asked cv-apply to stop' : 'the current network could not reach LinkedIn';
    return {
      ok: false,
      code: 'rest',
      case: rest.kind,
      until: rest.until,
      untilLocal: rest.untilLocal,
      reason: `LinkedIn is resting until ${rest.untilLocal.local} (${rest.untilLocal.timeZone}, ${rest.until}) because ${why}. ${rest.resumeHint}`,
      rest,
      discoveryGap,
      pageLoads,
    };
  }
  if (kind === 'discover' && !discoveryGap.ok) {
    return {
      ok: false,
      code: 'discovery-gap',
      case: null,
      until: discoveryGap.nextAllowedAt,
      untilLocal: discoveryGap.nextAllowedLocal,
      reason: `LinkedIn discovery waits at least 2 hours between runs; the next LinkedIn discovery can run at ${discoveryGap.nextAllowedLocal.local} (${discoveryGap.nextAllowedLocal.timeZone}, ${discoveryGap.nextAllowedAt}). ${CAUTIOUS_LIMIT_NOTE}`,
      rest,
      discoveryGap,
      pageLoads,
    };
  }
  if (kind !== 'apply-send' && pageLoads.remaining < needed) {
    const reason = pageLoads.remaining === 0
      ? `Today's cautious limit of ${pageLoads.limit} LinkedIn page loads is used up until ${pageLoads.resetsAtLocal.local} (${pageLoads.resetsAtLocal.timeZone}, ${pageLoads.resetsAt}). ${CAUTIOUS_LIMIT_NOTE}`
      : `Only ${pageLoads.remaining} of today's cautious limit of ${pageLoads.limit} LinkedIn page loads remain until ${pageLoads.resetsAtLocal.local} (${pageLoads.resetsAtLocal.timeZone}, ${pageLoads.resetsAt}), and this LinkedIn action needs at least ${needed}. ${CAUTIOUS_LIMIT_NOTE}`;
    return {
      ok: false,
      code: 'daily-page-limit',
      case: null,
      until: pageLoads.resetsAt,
      untilLocal: pageLoads.resetsAtLocal,
      reason,
      rest,
      discoveryGap,
      pageLoads,
    };
  }
  return { ok: true, code: null, case: null, until: null, untilLocal: null, reason: null, rest, discoveryGap, pageLoads };
}

export function readLinkedInAccess(home, { now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const pending = readOptionalDocument(home, 'pending');
  const limits = pending && typeof pending === 'object' ? pending.limits : {};
  return {
    rest: linkedinRestStatus(limits, now, timeZone),
    discoveryGap: linkedinDiscoveryGapStatus(limits, now, timeZone),
    pageLoads: linkedinPageBudgetStatus(limits, now, timeZone),
    note: CAUTIOUS_LIMIT_NOTE,
  };
}

export function updateLinkedInAccess(home, mutate) {
  return withLock(home, () => {
    const doc = readOptionalDocument(home, 'pending');
    if (!doc.limits || typeof doc.limits !== 'object' || Array.isArray(doc.limits)) doc.limits = {};
    ensureLinkedinLimits(doc.limits);
    const result = mutate(doc.limits);
    writeDocument(home, 'pending', doc);
    return result;
  });
}
