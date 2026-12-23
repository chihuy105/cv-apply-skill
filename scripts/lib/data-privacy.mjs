const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const JWT_GLOBAL_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const KNOWN_SECRET_RE = /\b(?:cvk_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})\b/;
const KNOWN_SECRET_GLOBAL_RE = /\b(?:cvk_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})\b/g;

const SECRET_PREFIX_START_RE = /^(?:cvk_|gh[pousr]_|github_pat_|sk-|sk_(?:live|test)_|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-|glpat-|npm_)/;

const SECRET_PARAM_KEY_RE = /(?:^|[_-])(token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth|auth[_-]?token|authorization|secret|client[_-]?secret|password|passwd|pwd|api[_-]?key|apikey|session|session[_-]?id|sid|cookie|jwt|bearer|sig|signature|code|oauth|credential|cred|private[_-]?key|send[_-]?token|print[_-]?token|ticket|li_at|cf_clearance|csrf|xsrf)$|^(?:sendToken|printToken|authToken|accessToken|refreshToken|idToken|apiKey|clientSecret|privateKey|sessionId)$/i;

const SECRET_AUTH_VALUE_RE = /^(?:bearer|basic)\s+\S+$/i;

const FRAGMENT_SECRET_KV_RE = /(?:^|[#&?])(?:access_token|id_token|refresh_token|token|code|secret|password|passwd|api_key|apikey|session|session_id|auth|jwt|bearer|li_at|cf_clearance|sendToken|printToken)=/i;

const BLOCKED_AUTH_PATH_RE = /(?:^|\/)cv-apply\/authorize(?:\/|$)|(?:^|\/)api\/cv-apply\/print(?:\/|$)/i;
const AUTH_OR_PRINT_SEGMENT_RE = /(?:^|\/)(?:authorize|print)(?:\/|$)/i;
const SENSITIVE_ENDPOINT_QUERY_RE = /^(?:token|code|ticket)$/i;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_TRUNCATED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;)\]"']+$/;

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function hasTokenOrKeyInText(text) {
  return JWT_RE.test(text) || KNOWN_SECRET_RE.test(text);
}

export function sanitizeOutboundUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  url.username = '';
  url.password = '';

  const hostname = url.hostname.toLowerCase();
  const pathname = url.pathname;
  const decodedPath = safeDecode(pathname);

  if (BLOCKED_AUTH_PATH_RE.test(pathname) || BLOCKED_AUTH_PATH_RE.test(decodedPath)) {
    return null;
  }

  const hasEndpointQuery = [...url.searchParams.keys()].some((key) => SENSITIVE_ENDPOINT_QUERY_RE.test(key));
  if (
    (AUTH_OR_PRINT_SEGMENT_RE.test(pathname) || AUTH_OR_PRINT_SEGMENT_RE.test(decodedPath))
    && (hostname.includes('cvbuilderkit') || hasEndpointQuery)
  ) {
    return null;
  }

  if (hasTokenOrKeyInText(pathname) || hasTokenOrKeyInText(decodedPath)) {
    return null;
  }

  const isGreenhouseEmbed = (hostname === 'greenhouse.io' || hostname.endsWith('.greenhouse.io'))
    && pathname.includes('/embed/job_app');

  for (const [key, value] of [...url.searchParams.entries()]) {
    if (isGreenhouseEmbed && key === 'token' && /^\d+$/.test(value)) {
      continue;
    }
    const decodedValue = safeDecode(value);
    if (
      SECRET_PARAM_KEY_RE.test(key)
      || SECRET_AUTH_VALUE_RE.test(value.trim())
      || SECRET_AUTH_VALUE_RE.test(decodedValue.trim())
      || SECRET_PREFIX_START_RE.test(value)
      || SECRET_PREFIX_START_RE.test(decodedValue)
      || hasTokenOrKeyInText(value)
      || hasTokenOrKeyInText(decodedValue)
    ) {
      url.searchParams.delete(key, value);
    }
  }

  if (url.hash) {
    const decodedHash = safeDecode(url.hash);
    if (
      FRAGMENT_SECRET_KV_RE.test(url.hash)
      || FRAGMENT_SECRET_KV_RE.test(decodedHash)
      || hasTokenOrKeyInText(url.hash)
      || hasTokenOrKeyInText(decodedHash)
    ) {
      url.hash = '';
    }
  }

  return url.toString();
}

export function scrubSecretsFromText(text) {
  if (typeof text !== 'string' || !text) return '';

  let result = text
    .replace(PEM_BLOCK_RE, '[redacted]')
    .replace(PEM_TRUNCATED_RE, '[redacted]');

  result = result.replace(URL_IN_TEXT_RE, (match) => {
    const punctMatch = TRAILING_PUNCT_RE.exec(match);
    const trailing = punctMatch ? punctMatch[0] : '';
    const urlPart = trailing ? match.slice(0, -trailing.length) : match;
    const sanitized = sanitizeOutboundUrl(urlPart);
    return `${sanitized === null ? '[redacted-url]' : sanitized}${trailing}`;
  });

  result = result
    .replace(/\b(Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi, '$1: [redacted]')
    .replace(/\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(/\b(X-API-Key|X-Auth-Token)\s*:\s*\S+/gi, '$1: [redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*(?=$|[\s,;)\]"'.])/gi, 'Bearer [redacted]')
    .replace(/(--(?:send-)?token)(?:=|\s+)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;)}]+)/gi, '$1 [redacted]')
    .replace(/\b(sendToken|printToken|authToken|accessToken|refreshToken|idToken)(["']?\s*[:=]\s*["']?)[^\s"',;)}]+/gi, '$1$2[redacted]')
    .replace(/\b(li_at|JSESSIONID|cf_clearance|session_id|sessionid|access_token|refresh_token|id_token|api_key|apikey|client_secret|password|passwd|secret_key|private_key|auth_token|print_token|send_token|cv_apply_token)(\s*[:=]\s*["']?)[^\s"',;)}]+/gi, '$1$2[redacted]')
    .replace(/\b(secret|token)(\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2[redacted]')
    .replace(JWT_GLOBAL_RE, '[redacted]')
    .replace(KNOWN_SECRET_GLOBAL_RE, '[redacted]');

  return result;
}
