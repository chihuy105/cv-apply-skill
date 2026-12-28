import { localDateOf } from './apply-limits.mjs';
import { normalizeText } from './dedupe.mjs';

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;
const ISO_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const YMD_SEP_RE = /^(\d{4})([\/\-.])(\d{1,2})\2(\d{1,2})$/;
const ABY_SEP_RE = /^(\d{1,2})([\/\-.])(\d{1,2})\2(\d{4})$/;
const TWO_DIGIT_SEP_RE = /^(\d{1,2})([\/\-.])(\d{1,2})\2(\d{1,2})$/;
const DATE_FORMAT_TOKEN_RE = /(?:^|[^a-z0-9])([mdy]{1,4})([\/\-.])([mdy]{1,4})\2([mdy]{1,4})(?=$|[^a-z0-9])/gi;
const DATE_ENTRY_HINT_RE = /\b(?:enter\s+a\s+date|select\s+a\s+date|choose\s+a\s+date|pick\s+a\s+date|date\s+format)\b/i;

const MONTH_MAP = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
});

const DAY_MONTH_NAME_RE = /^(\d{1,2})\s+([a-z]{3,9})\.?\s*,?\s*(\d{4})$/i;
const MONTH_NAME_DAY_RE = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})$/i;

const START_DATE_DENY_RE = /\b(?:birth|dob|born|birthday|previous|prior|last|past|former|end|ended|ending|expir\w*|graduat\w*|degree|school|university|college|visa|passport|licen[cs]e|certif\w*|interview|assessment|test|call|meeting|resign|left|leave|worked|employment|since|until|through|completed|completion|issued|issue|obtained|awarded|effective|today|current\s+date|signature|signed|submitted|application\s+date|not|no|never|unable|cannot|unavailable)\b/i;

const START_DATE_ALLOW_PHRASES = new Set([
  'date available',
  'available date',
  'availability date',
  'earliest available date',
  'earliest start date',
  'start date',
  'available start date',
  'expected start date',
  'preferred start date',
  'desired start date',
  'possible start date',
  'proposed start date',
  'target start date',
  'joining date',
  'join date',
  'date of joining',
  'date you can start',
  'date available to start',
]);

const START_DATE_ALLOW_PATTERNS = [
  /\bwhen\s+(?:are\s+you|will\s+you\s+be|can\s+you|could\s+you)(?:\s+be)?\s+(?:available|start|begin|join)\b/i,
  /\bwhat\s+is\s+(?:the\s+)?(?:earliest\s+)?(?:date\s+)?(?:you\s+(?:can|could|are\s+available\s+to)\s+(?:start|begin|join)|your\s+(?:earliest\s+)?(?:available|availability|start|joining)\s+date)\b/i,
  /\b(?:earliest|first|preferred|desired|expected|possible)\s+(?:date\s+)?(?:you\s+(?:can|could|are\s+able\s+to)\s+(?:start|begin|join|available)|(?:start|available|availability|joining)\s+date)\b/i,
  /\b(?:available|availability)\s+to\s+(?:start|begin|join|work)\b/i,
  /\bdate\s+(?:you\s+are\s+)?available(?:\s+to\s+(?:start|begin|join|work))?\b/i,
];

function cleanDateText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(INVISIBLE_RE, '').trim();
}

export function isValidYmd(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function formatYmd(year, month, day) {
  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function classifyFormatPart(part) {
  const lower = part.toLowerCase();
  if (lower === 'm' || lower === 'mm') return { role: 'M', pad: lower.length === 2 };
  if (lower === 'd' || lower === 'dd') return { role: 'D', pad: lower.length === 2 };
  if (lower === 'yy' || lower === 'yyyy') return { role: 'Y', yearDigits: lower.length };
  return null;
}

export function parseDateFormat(hint) {
  const text = cleanDateText(hint);
  if (!text) return null;
  DATE_FORMAT_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = DATE_FORMAT_TOKEN_RE.exec(text)) !== null) {
    const [, raw1, sep, raw2, raw3] = match;
    const p1 = classifyFormatPart(raw1);
    const p2 = classifyFormatPart(raw2);
    const p3 = classifyFormatPart(raw3);
    if (!p1 || !p2 || !p3) continue;
    const orderKey = `${p1.role}${p2.role}${p3.role}`;
    if (orderKey !== 'MDY' && orderKey !== 'DMY' && orderKey !== 'YMD') continue;
    const monthPart = [p1, p2, p3].find((p) => p.role === 'M');
    const dayPart = [p1, p2, p3].find((p) => p.role === 'D');
    const yearPart = [p1, p2, p3].find((p) => p.role === 'Y');
    return {
      order: orderKey,
      sep,
      padMonth: monthPart.pad,
      padDay: dayPart.pad,
      yearDigits: yearPart.yearDigits,
      template: `${raw1}${sep}${raw2}${sep}${raw3}`,
    };
  }
  return null;
}

export function hasDateHintText(text) {
  const clean = cleanDateText(text);
  if (!clean) return false;
  return parseDateFormat(clean) !== null || DATE_ENTRY_HINT_RE.test(clean);
}

export function parseDateAnswer(raw, { placeholder = '', dateHint = '', strictOrder = false } = {}) {
  const text = cleanDateText(raw);
  if (!text) return null;

  const ymd = YMD_SEP_RE.exec(text);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[3]);
    const day = Number(ymd[4]);
    return isValidYmd(year, month, day) ? formatYmd(year, month, day) : null;
  }

  const fmt = parseDateFormat(placeholder) || parseDateFormat(dateHint);

  const aby = ABY_SEP_RE.exec(text);
  if (aby) {
    const a = Number(aby[1]);
    const b = Number(aby[3]);
    const year = Number(aby[4]);
    let month = null;
    let day = null;
    if (strictOrder && fmt) {
      if (fmt.order === 'YMD') return null;
      if (fmt.order === 'MDY') {
        month = a;
        day = b;
      } else if (fmt.order === 'DMY') {
        day = a;
        month = b;
      }
    } else if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (a === b && a >= 1 && a <= 12) {
      month = a;
      day = b;
    } else if (fmt?.order === 'MDY') {
      month = a;
      day = b;
    } else if (fmt?.order === 'DMY') {
      day = a;
      month = b;
    } else {
      return null;
    }
    return isValidYmd(year, month, day) ? formatYmd(year, month, day) : null;
  }

  if (strictOrder && fmt?.yearDigits === 2) {
    const two = TWO_DIGIT_SEP_RE.exec(text);
    if (two) {
      const p1 = Number(two[1]);
      const p2 = Number(two[3]);
      const p3 = Number(two[4]);
      let year;
      let month;
      let day;
      if (fmt.order === 'MDY') {
        month = p1;
        day = p2;
        year = 2000 + p3;
      } else if (fmt.order === 'DMY') {
        day = p1;
        month = p2;
        year = 2000 + p3;
      } else {
        year = 2000 + p1;
        month = p2;
        day = p3;
      }
      return isValidYmd(year, month, day) ? formatYmd(year, month, day) : null;
    }
  }

  const dmyNamed = DAY_MONTH_NAME_RE.exec(text);
  if (dmyNamed) {
    const day = Number(dmyNamed[1]);
    const month = MONTH_MAP[dmyNamed[2].toLowerCase()];
    const year = Number(dmyNamed[3]);
    return month && isValidYmd(year, month, day) ? formatYmd(year, month, day) : null;
  }

  const mdyNamed = MONTH_NAME_DAY_RE.exec(text);
  if (mdyNamed) {
    const month = MONTH_MAP[mdyNamed[1].toLowerCase()];
    const day = Number(mdyNamed[2]);
    const year = Number(mdyNamed[3]);
    return month && isValidYmd(year, month, day) ? formatYmd(year, month, day) : null;
  }

  return null;
}

function parseStrictIsoYmd(isoDate) {
  if (typeof isoDate !== 'string') return null;
  const match = ISO_YMD_RE.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidYmd(year, month, day)) return null;
  return { year, month, day, iso: formatYmd(year, month, day) };
}

export function formatDateForInput(isoDate, { inputType = 'text', placeholder = '', dateHint = '' } = {}) {
  const parsed = parseStrictIsoYmd(isoDate);
  if (!parsed) {
    return {
      ok: false,
      reason: 'invalid-date',
      message: `Invalid calendar date "${String(isoDate ?? '')}". Expected YYYY-MM-DD.`,
    };
  }
  const { year, month, day, iso } = parsed;
  if (inputType === 'date') {
    return { ok: true, text: iso, order: 'YMD' };
  }
  const fmt = parseDateFormat(placeholder) || parseDateFormat(dateHint);
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const yyyy = String(year).padStart(4, '0');
  if (fmt) {
    const mStr = fmt.padMonth ? mm : String(month);
    const dStr = fmt.padDay ? dd : String(day);
    const yStr = fmt.yearDigits === 2 ? yyyy.slice(-2) : yyyy;
    let text;
    if (fmt.order === 'MDY') text = `${mStr}${fmt.sep}${dStr}${fmt.sep}${yStr}`;
    else if (fmt.order === 'DMY') text = `${dStr}${fmt.sep}${mStr}${fmt.sep}${yStr}`;
    else text = `${yStr}${fmt.sep}${mStr}${fmt.sep}${dStr}`;
    return { ok: true, text, order: fmt.order };
  }
  if (day <= 12) {
    return {
      ok: false,
      reason: 'no-date-order',
      message: 'The date field does not show a month/day order and the planned date has day 12 or under, so cv-apply stopped instead of risking a swapped month and day.',
    };
  }
  return { ok: true, text: `${mm}/${dd}/${yyyy}`, order: 'MDY-unambiguous-day' };
}

export function datesMatchOnScreen(shownText, expectedIsoDate, { inputType = 'text', placeholder = '', dateHint = '' } = {}) {
  const parsedExpected = parseStrictIsoYmd(expectedIsoDate);
  if (!parsedExpected) return false;
  const cleanShown = cleanDateText(shownText);
  if (!cleanShown) return false;
  if (inputType === 'date') {
    const shownIso = parseStrictIsoYmd(cleanShown);
    return shownIso !== null && shownIso.iso === parsedExpected.iso;
  }
  const parsedShown = parseDateAnswer(cleanShown, { placeholder, dateHint, strictOrder: true });
  return parsedShown === parsedExpected.iso;
}

export function computeStartDate({ daysAfterApplying, weekendToMonday = true }, { now, timeZone }) {
  const base = localDateOf(now, timeZone);
  const [year, month, day] = base.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1, day + daysAfterApplying));
  if (weekendToMonday === true) {
    const dow = target.getUTCDay();
    if (dow === 6) target.setUTCDate(target.getUTCDate() + 2);
    else if (dow === 0) target.setUTCDate(target.getUTCDate() + 1);
  }
  return formatYmd(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate());
}

export function isStartOrAvailabilityDateQuestion(label) {
  const normalized = normalizeText(label);
  if (!normalized) return false;
  if (START_DATE_DENY_RE.test(normalized)) return false;
  if (START_DATE_ALLOW_PHRASES.has(normalized)) return true;
  return START_DATE_ALLOW_PATTERNS.some((re) => re.test(normalized));
}
