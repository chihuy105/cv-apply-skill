import { ITVIEC_JOB_SLUG, JOB_SOURCES, TOPDEV_JOB_SLUG, identifyJobUrl } from './sources.mjs';

const MAX_URL = 2000;
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const STRIP_REPORT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const JOB_ID_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LINKEDIN_HOST = /^(?:www\.|[a-z]{2}\.)?linkedin\.com$/i;
const LINKEDIN_SEARCH_PATHS = new Set(['/jobs/search', '/jobs/search/', '/jobs/search-results', '/jobs/search-results/']);
const LINKEDIN_SEARCH_PARAMS = new Set(['keywords', 'location', 'geoId', 'f_WT', 'f_E', 'f_TPR', 'f_AL', 'sortBy', 'start', 'currentJobId']);
const ITVIEC_HOSTS = new Set(['itviec.com', 'www.itviec.com']);
const TOPDEV_HOSTS = new Set(['topdev.vn', 'www.topdev.vn']);
const SLUG_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const PAGE_PARAM_RE = /^\d{1,3}$/;
const GREENHOUSE_EMBED_HOSTS = new Set([
  'job-boards.greenhouse.io',
  'boards.greenhouse.io',
  'job-boards.eu.greenhouse.io',
  'boards.eu.greenhouse.io',
]);
const SAFE_DOC_HOSTS = new Set([
  'cvbuilderkit.com',
  'www.linkedin.com',
  'itviec.com',
  'topdev.vn',
  'job-boards.greenhouse.io',
  'boards.greenhouse.io',
  'job-boards.eu.greenhouse.io',
  'boards.eu.greenhouse.io',
  'jobs.lever.co',
  'jobs.eu.lever.co',
  'jobs.ashbyhq.com',
]);

const EMBEDDED_URL_RE = /(?:https?|ftp):\/\//i;
const SECRET_VALUE_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*|(?:li_at|JSESSIONID|set-cookie|cookie|authorization|access_token|refresh_token|id_token|api_key|secret|token|password|passwd|code_challenge)\s*[:=]/i;
const SAFE_OS_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EEXIST', 'EISDIR', 'ENOTDIR', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED']);

const NETWORK_CODES = [
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_ABORTED',
  'ERR_EMPTY_RESPONSE',
  'ERR_SSL_PROTOCOL_ERROR',
  'ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
  'ERR_CERT_AUTHORITY_INVALID',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_NETWORK_CHANGED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_DNS_NO_MATCHING_SUPPORTED_ALPN',
];

const NODE_NET_CODES = [
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
];

const NETWORK_PHRASES = [
  [/socket hang up/i, 'socket hang up'],
  [/tls handshake/i, 'tls handshake'],
  [/client network socket disconnected/i, 'client network socket disconnected'],
  [/connection closed/i, 'connection closed'],
  [/connection reset/i, 'connection reset'],
  [/this site can.?t be reached/i, "this site can't be reached"],
  [/unexpectedly closed the connection/i, 'unexpectedly closed the connection'],
  [/took too long to respond/i, 'took too long to respond'],
];

const OS_SPAWN_CODES = ['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'ENOMEM', 'EMFILE', 'SIGKILL', 'SIGTERM'];

export function safeJobId(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  const source = text.slice(0, colon);
  const id = text.slice(colon + 1);
  if (!JOB_SOURCES.includes(source) || !JOB_ID_SUFFIX.test(id)) return null;
  return text;
}

export function safeJobUrl(raw, { expectedSource = null, allowManual = false } = {}) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL || UNSAFE_URL_CHARS.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hostname.toLowerCase() === 'api.cvbuilderkit.com') return null;

  try {
    const identified = identifyJobUrl(text);
    if (identified && identified.source !== 'manual') {
      if (expectedSource && identified.source !== expectedSource) return null;
      if (
        identified.source === 'greenhouse'
        && identified.board === null
        && !GREENHOUSE_EMBED_HOSTS.has(url.hostname.toLowerCase())
        && url.searchParams.has('gh_jid')
      ) {
        const rebuilt = `${url.origin}${url.pathname}?gh_jid=${identified.sourceId}`;
        return rebuilt.length <= MAX_URL ? rebuilt : null;
      }
      return identified.url.length <= MAX_URL ? identified.url : null;
    }
  } catch {
    // Fall through to allowManual check when URL is not a recognized job posting.
  }

  if (allowManual && (!expectedSource || expectedSource === 'manual')) {
    const rebuilt = `${url.origin}${url.pathname}`;
    return rebuilt.length <= MAX_URL ? rebuilt : null;
  }
  return null;
}

function cleanSearchParamValue(rawValue, maxLength) {
  if (typeof rawValue !== 'string') return null;
  if (CONTROL_CHARS_RE.test(rawValue)) return null;
  if (EMBEDDED_URL_RE.test(rawValue) || SECRET_VALUE_RE.test(rawValue)) return null;
  const clamped = rawValue.slice(0, maxLength);
  return clamped;
}

export function safeSearchUrl(raw, { source = null } = {}) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL || UNSAFE_URL_CHARS.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  const resolvedSource = source
    ?? (LINKEDIN_HOST.test(host) ? 'linkedin'
      : ITVIEC_HOSTS.has(host) ? 'itviec'
        : TOPDEV_HOSTS.has(host) ? 'topdev'
          : null);

  if (resolvedSource === 'linkedin') {
    if (!LINKEDIN_HOST.test(host) || !LINKEDIN_SEARCH_PATHS.has(url.pathname)) return null;
    const out = new URL(`https://${host}${url.pathname}`);
    for (const [key, value] of url.searchParams.entries()) {
      if (!LINKEDIN_SEARCH_PARAMS.has(key)) continue;
      const cleaned = cleanSearchParamValue(value, 200);
      if (cleaned !== null) out.searchParams.set(key, cleaned);
    }
    const result = out.toString();
    return result.length <= MAX_URL ? result : null;
  }

  if (resolvedSource === 'itviec') {
    if (!ITVIEC_HOSTS.has(host)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const validPath = (parts.length === 1 && parts[0] === 'it-jobs')
      || (parts.length === 2
        && parts[0] === 'it-jobs'
        && SLUG_SEGMENT.test(parts[1])
        && !ITVIEC_JOB_SLUG.test(parts[1].toLowerCase()));
    if (!validPath) return null;
    const out = new URL(`https://itviec.com${url.pathname}`);
    for (const [key, value] of url.searchParams.entries()) {
      if (key === 'query') {
        const cleaned = cleanSearchParamValue(value, 120);
        if (cleaned !== null) out.searchParams.set('query', cleaned);
      } else if (key === 'page' && PAGE_PARAM_RE.test(value)) {
        out.searchParams.set('page', value);
      }
    }
    const result = out.toString();
    return result.length <= MAX_URL ? result : null;
  }

  if (resolvedSource === 'topdev') {
    if (!TOPDEV_HOSTS.has(host)) return null;
    if (url.pathname !== '/jobs/search' && url.pathname !== '/jobs/search/') return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 2 && parts[0] === 'detail-jobs' && TOPDEV_JOB_SLUG.test(parts[1].toLowerCase())) return null;
    const out = new URL(`https://topdev.vn${url.pathname}`);
    for (const [key, value] of url.searchParams.entries()) {
      if (key === 'keyword') {
        const cleaned = cleanSearchParamValue(value, 120);
        if (cleaned !== null) out.searchParams.set('keyword', cleaned);
      } else if (key === 'page' && PAGE_PARAM_RE.test(value)) {
        out.searchParams.set('page', value);
      }
    }
    const result = out.toString();
    return result.length <= MAX_URL ? result : null;
  }

  return null;
}

function safeLinkedInFeedUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL || UNSAFE_URL_CHARS.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  if (!LINKEDIN_HOST.test(url.hostname) || (url.pathname !== '/feed' && url.pathname !== '/feed/')) return null;
  return 'https://www.linkedin.com/feed/';
}

export function safeReportUrl(raw, { source = null, allowManual = false } = {}) {
  const recognizedJob = safeJobUrl(raw, { expectedSource: source, allowManual: false });
  if (recognizedJob) return recognizedJob;
  const search = safeSearchUrl(raw, { source });
  if (search) return search;
  if (source === null || source === 'linkedin') {
    const feed = safeLinkedInFeedUrl(raw);
    if (feed) return feed;
  }
  if (allowManual) {
    return safeJobUrl(raw, { expectedSource: source, allowManual: true });
  }
  return null;
}

export function safeWallLabel(kind, title = '') {
  if (kind === 'sign-in') return 'sign-in';
  const text = typeof title === 'string' ? title : '';
  if (/just a moment/i.test(text)) return 'Just a moment...';
  if (/attention required/i.test(text)) return 'Attention Required';
  if (/403 forbidden/i.test(text)) return '403 Forbidden';
  if (/429 too many requests/i.test(text)) return '429 Too Many Requests';
  if (/access denied/i.test(text)) return 'Access Denied';
  if (/security check/i.test(text)) return 'Security Check';
  return 'access check';
}

export function safeBrowserErrorDetail(raw) {
  const text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw ?? '');
  if (!text) return '';
  const found = [];
  const add = (item) => {
    if (item && !found.includes(item)) found.push(item);
  };

  let matchedSpecificTimeout = false;
  const timedOutAfter = /timed out after (\d{1,7})\s*ms/i.exec(text);
  if (timedOutAfter) {
    add(`timed out after ${timedOutAfter[1]} ms`);
    matchedSpecificTimeout = true;
  }
  const timeoutExceeded = /timeout (\d{1,7})\s*ms exceeded/i.exec(text);
  if (timeoutExceeded) {
    add(`timeout ${timeoutExceeded[1]} ms exceeded`);
    matchedSpecificTimeout = true;
  }
  if (/navigation timeout/i.test(text)) {
    add('navigation timeout');
    matchedSpecificTimeout = true;
  }
  if (!matchedSpecificTimeout && /\btimed out\b/i.test(text)) {
    add('timed out');
  }

  if (/no (?:active |running )?(?:browser|session)|session not found|no such session|no browser running|(?:browser|session|daemon)\s+(?:is\s+)?not\s+(?:running|open)/i.test(text)) {
    add('No active session');
  }
  if (/Daemon crashed/i.test(text)) {
    add('Daemon crashed');
  }
  if (/Socket path would be|AGENT_BROWSER_SOCKET_DIR|session name\b.*\btoo long/i.test(text)) {
    add('session name too long (AGENT_BROWSER_SOCKET_DIR)');
  }
  if (/Failed to launch Chrome|Chrome\b.*\b(?:not found|not installed)|(?:not found|not installed)\b.*\bChrome/i.test(text)) {
    add('Failed to launch Chrome');
  }
  if (/Chrome exited/i.test(text)) {
    add('Chrome exited');
  }
  if (/Failed to create socket directory/i.test(text)) {
    add('Failed to create socket directory');
  }
  if (/Read-only file system/i.test(text)) {
    add('Read-only file system');
  }
  if (/Permission denied/i.test(text)) {
    add('Permission denied');
  }
  if (/No space left/i.test(text)) {
    add('No space left');
  }
  if (/browser connection failed/i.test(text)) {
    add('browser connection failed');
  }
  if (/browser connection closed/i.test(text)) {
    add('browser connection closed');
  }
  if (/\bis covered by <[^>\r\n]+>/.test(text)) {
    add('element is covered');
  }

  for (const code of NETWORK_CODES) {
    if (new RegExp(`\\b${code}\\b`).test(text)) add(code);
  }
  for (const sslMatch of text.matchAll(/\bERR_SSL_[A-Z0-9_]+\b/g)) {
    add(sslMatch[0]);
  }
  if (text.includes('chrome-error://')) add('chrome-error://');
  for (const code of NODE_NET_CODES) {
    if (new RegExp(`\\b${code}\\b`).test(text)) add(code);
  }
  for (const [pattern, phrase] of NETWORK_PHRASES) {
    if (pattern.test(text)) add(phrase);
  }

  if (/\b(?:http(?:\s+(?:status|error))?\s*:?\s*)?429\b|\btoo many requests\b/i.test(text)) {
    add('HTTP 429 (too many requests)');
  }
  if (/\b(?:http(?:\s+(?:status|error))?\s*:?\s*)?999\b|\brequest denied\b/i.test(text)) {
    add('HTTP 999 (request denied)');
  }
  if (/\bhttp(?:\s+(?:status|error))?\s*:?\s*403\b/i.test(text)) {
    add('HTTP 403');
  }
  if (/\bhttp(?:\s+(?:status|error))?\s*:?\s*401\b/i.test(text)) {
    add('HTTP 401');
  }

  const matchedSpawnEnoent = /\bspawn(?:Sync)?\b.*\bENOENT\b/i.test(text);
  if (matchedSpawnEnoent) {
    add('spawn ENOENT');
  }
  for (const code of OS_SPAWN_CODES) {
    if (matchedSpawnEnoent && code === 'ENOENT') continue;
    if (new RegExp(`\\b${code}\\b`).test(text)) add(code);
  }

  return found.join('; ');
}

export function safeErrorText(err, fallback = 'an unexpected error occurred') {
  const raw = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err ?? '');
  const abMatch = /^agent-browser ([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?) failed(?:\s*\(exit\s+(-?\d+)\))?(?::\s*([\s\S]*))?$/i.exec(raw.trim());
  if (abMatch) {
    const [, cmd, exitCode, rest = ''] = abMatch;
    if (/the browser profile folder .* is already open in another agent-browser window/i.test(rest)) {
      return safeReportText(raw, { maxLength: 1000 }) || `agent-browser ${cmd} failed`;
    }
    const prefix = `agent-browser ${cmd} failed${exitCode ? ` (exit ${exitCode})` : ''}`;
    const detail = safeBrowserErrorDetail(rest);
    return detail ? `${prefix}: ${detail}` : prefix;
  }

  const detail = safeBrowserErrorDetail(raw);
  if (detail) return detail;
  if (err && typeof err === 'object' && typeof err.code === 'string' && SAFE_OS_CODES.has(err.code)) {
    return err.code;
  }
  return fallback;
}

function isSafeDocUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  const host = url.hostname.toLowerCase();
  if (host === 'api.cvbuilderkit.com') {
    return url.pathname === '/authorize' ? 'https://api.cvbuilderkit.com/authorize' : null;
  }
  if (SAFE_DOC_HOSTS.has(host)) {
    return `${url.origin}${url.pathname}`;
  }
  return null;
}

export function safeReportText(raw, { maxLength = 2000 } = {}) {
  if (raw === null || raw === undefined) return '';
  let text = typeof raw === 'string' ? raw : String(raw);
  text = text.replace(/https?:\/\/[^\s"'<>`()[\]{}]+/gi, (match) => {
    const trailingMatch = /[.,;:!?]+$/.exec(match);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    const safeUrl = safeReportUrl(candidate) ?? isSafeDocUrl(candidate);
    return `${safeUrl ?? '[redacted-url]'}${trailing}`;
  });
  text = text
    .replace(/\b(?:Set-Cookie|Cookie)\s*:\s*[^\r\n;]+(?:\s*;\s*[^\s\r\n;]+)*/gi, '[redacted]')
    .replace(/\bAuthorization\s*:\s*(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted]')
    .replace(/\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|session|code|state|code_challenge|auth|cookie|li_at|JSESSIONID)\s*[:=]\s*[^\s;,&"'<>]+/gi, '[redacted]')
    .replace(STRIP_REPORT_CONTROL_RE, '')
    .trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

export function safeCliError(err, { known = false } = {}) {
  if (known) {
    const raw = err instanceof Error ? err.message : String(err ?? 'Invalid command.');
    return safeReportText(raw, { maxLength: 2000 }) || 'Invalid command.';
  }
  const detail = safeErrorText(err, '');
  return detail ? `Unexpected error: ${detail}` : 'Unexpected error: the command failed.';
}

export function sanitizeFallbackEvidence(doc, { source = null } = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.links)) return null;
  const url = typeof doc.url === 'string' ? safeSearchUrl(doc.url, { source }) : null;
  const title = typeof doc.title === 'string' ? safeReportText(doc.title, { maxLength: 500 }) : null;
  const seen = new Set();
  const links = [];
  for (const link of doc.links) {
    if (!link || typeof link.href !== 'string' || typeof link.text !== 'string' || typeof link.context !== 'string') continue;
    const href = safeJobUrl(link.href, { expectedSource: source });
    if (!href || seen.has(href)) continue;
    seen.add(href);
    links.push({
      href,
      text: safeReportText(link.text, { maxLength: 300 }),
      context: safeReportText(link.context, { maxLength: 1500 }),
    });
    if (links.length >= 80) break;
  }
  return { url, title, links };
}

function sanitizeStop(stop, defaultSource = null) {
  if (!stop || typeof stop !== 'object') return stop;
  const next = { ...stop };
  if ('reason' in stop) next.reason = stop.reason ? safeReportText(stop.reason) : null;
  if ('searchUrl' in stop) next.searchUrl = stop.searchUrl ? safeReportUrl(stop.searchUrl, { source: defaultSource }) : null;
  if ('url' in stop) next.url = stop.url ? safeReportUrl(stop.url, { source: defaultSource }) : null;
  return next;
}

function sanitizeDetailPages(pages, source) {
  if (!pages || typeof pages !== 'object') return pages;
  const next = { ...pages };
  if ('reason' in pages) next.reason = pages.reason ? safeReportText(pages.reason) : null;
  if (pages.stop) next.stop = sanitizeStop(pages.stop, source);
  if (Array.isArray(pages.failures)) {
    next.failures = pages.failures.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const item = { ...entry };
      if ('jobId' in entry) item.jobId = entry.jobId ? safeJobId(entry.jobId) : null;
      if ('url' in entry) item.url = entry.url ? safeJobUrl(entry.url, { expectedSource: source }) : null;
      if ('reason' in entry) item.reason = entry.reason ? safeReportText(entry.reason) : null;
      return item;
    });
  }
  if (Array.isArray(pages.jobs)) {
    next.jobs = pages.jobs.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const item = { ...entry };
      if ('jobId' in entry) item.jobId = entry.jobId ? safeJobId(entry.jobId) : null;
      if ('id' in entry) item.id = entry.id ? safeJobId(entry.id) : null;
      if ('title' in entry) item.title = entry.title ? safeReportText(entry.title) : entry.title;
      if ('company' in entry) item.company = entry.company ? safeReportText(entry.company) : entry.company;
      if ('reason' in entry) item.reason = entry.reason ? safeReportText(entry.reason) : null;
      if ('detail' in entry) item.detail = entry.detail ? safeReportText(entry.detail) : null;
      return item;
    });
  }
  return next;
}

export function sanitizeRunSummary(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const next = { ...summary };

  if (typeof summary.error === 'string') {
    next.error = safeReportText(summary.error);
  }
  if (summary.stop && typeof summary.stop === 'object') {
    next.stop = sanitizeStop(summary.stop);
  }
  if (Array.isArray(summary.sources)) {
    next.sources = summary.sources.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      return 'reason' in entry
        ? { ...entry, reason: entry.reason ? safeReportText(entry.reason) : null }
        : { ...entry };
    });
  }
  if (Array.isArray(summary.boards)) {
    next.boards = summary.boards.map((board) => {
      if (!board || typeof board !== 'object') return board;
      return 'reason' in board
        ? { ...board, reason: board.reason ? safeReportText(board.reason) : null }
        : { ...board };
    });
  }
  if (Array.isArray(summary.searches)) {
    next.searches = summary.searches.map((search) => {
      if (!search || typeof search !== 'object') return search;
      const item = { ...search };
      if ('url' in search) {
        item.url = search.url
          ? (safeSearchUrl(search.url, { source: search.source ?? null }) ?? safeReportUrl(search.url, { source: search.source ?? null }))
          : null;
      }
      if ('finalUrl' in search) {
        item.finalUrl = search.finalUrl ? safeSearchUrl(search.finalUrl, { source: search.source ?? null }) : null;
      }
      if ('reason' in search) {
        item.reason = search.reason ? safeReportText(search.reason) : null;
      }
      return item;
    });
  }
  if (Array.isArray(summary.profiles)) {
    next.profiles = summary.profiles.map((profile) => {
      if (!profile || typeof profile !== 'object') return profile;
      const item = { ...profile };
      if (Array.isArray(profile.searches)) {
        item.searches = profile.searches.map((search) => {
          if (!search || typeof search !== 'object') return search;
          const s = { ...search };
          if ('url' in search) s.url = search.url ? safeSearchUrl(search.url, { source: 'linkedin' }) : null;
          if ('finalUrl' in search) s.finalUrl = search.finalUrl ? safeSearchUrl(search.finalUrl, { source: 'linkedin' }) : null;
          if ('locationShown' in search) s.locationShown = search.locationShown ? safeReportText(search.locationShown) : search.locationShown;
          return s;
        });
      }
      return item;
    });
  }
  if (summary.descriptions && typeof summary.descriptions === 'object') {
    const desc = { ...summary.descriptions };
    if ('reason' in desc) desc.reason = desc.reason ? safeReportText(desc.reason) : null;
    if (desc.jobPages) desc.jobPages = sanitizeDetailPages(desc.jobPages, 'linkedin');
    if (desc.itviecPages) desc.itviecPages = sanitizeDetailPages(desc.itviecPages, 'itviec');
    if (Array.isArray(desc.linkedinSeen)) {
      desc.linkedinSeen = desc.linkedinSeen.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const item = { ...entry };
        if ('id' in entry) item.id = entry.id ? safeJobId(entry.id) : null;
        if ('title' in entry) item.title = entry.title ? safeReportText(entry.title) : entry.title;
        if ('company' in entry) item.company = entry.company ? safeReportText(entry.company) : entry.company;
        return item;
      });
    }
    next.descriptions = desc;
  }
  if (Array.isArray(summary.newJobs)) {
    next.newJobs = summary.newJobs.map((job) => {
      if (!job || typeof job !== 'object') return job;
      const item = { ...job };
      if ('id' in job) item.id = job.id ? safeJobId(job.id) : null;
      if ('url' in job) item.url = job.url ? safeJobUrl(job.url, { allowManual: true }) : null;
      if ('title' in job) item.title = job.title ? safeReportText(job.title) : job.title;
      if ('company' in job) item.company = job.company ? safeReportText(job.company) : job.company;
      if ('location' in job) item.location = job.location ? safeReportText(job.location) : job.location;
      return item;
    });
  }

  return next;
}

export function sanitizeRunSummaryInPlace(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const clean = sanitizeRunSummary(summary);
  Object.assign(summary, clean);
  return summary;
}
