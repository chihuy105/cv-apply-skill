import { localDateOf } from './apply-limits.mjs';
import { countryName } from './countries.mjs';
import { cleanText } from './jobs.mjs';
import { convertCurrencyAmount, detectWorkTypeTextConflict, evaluatePayAndContractRules, hasPriorityRules } from './job-rules.mjs';
import { canonicalCityLabel, evaluateCountryEligibility, evaluateWorkTypeCities, evaluateWorkTypePlace, locationCountries, regionLabel, resolveProfileCountries, workTypeCitiesFor, workTypeCountriesFor } from './location.mjs';
import { foldForMatch } from './text-fold.mjs';
import { evaluatePresence } from './presence.mjs';
import { evaluateWorkRights } from './work-rights.mjs';

export const FIRM_LIMIT_KEYS = ['salary', 'country', 'seniority', 'workType', 'postedWithin'];
export const EXCLUDABLE_LEVELS = ['internship', 'fresher', 'junior', 'associate', 'mid-senior', 'director', 'executive'];
export const SALARY_BASES = ['gross', 'net'];
export const POSTED_WITHIN_DAYS = Object.freeze({ day: 1, week: 7, month: 30 });

const DAY_MS = 24 * 60 * 60 * 1000;
const AMBIGUOUS_DOLLAR_COUNTRIES = new Set(['SG', 'AU', 'CA', 'HK', 'NZ']);
const WORK_TYPE_WORDS = { onsite: 'on-site', hybrid: 'hybrid', remote: 'remote' };
const LEVEL_WORDS = {
  internship: 'internship',
  fresher: 'fresher',
  junior: 'junior',
  associate: 'associate',
  'mid-senior': 'senior',
  director: 'director',
  executive: 'executive',
};
const SENIORITY_LABELS = {
  internship: 'Internship',
  entry: 'Entry level',
  associate: 'Associate',
  'mid-senior': 'Mid-Senior level',
  director: 'Director',
  executive: 'Executive',
};

const METRIC_NOISE_RE = /\b(?:series\s+[a-f]|funding|funded|raised|valuation|revenue|arr|mrr|gmv|users?|customers?|downloads?|transactions?|budget|allowances?|stipends?|reimburs\w*|subsid\w*|vouchers?|perks?|funds?|wellbeing|wellness|employees?|headcount|von|doanh\s+thu|nguoi\s+dung|khach\s+hang|nhan\s+vien)\b/i;
const EXPLICIT_SALARY_LABEL_RE = /\b(?:salary|compensation|remuneration|pay\s*range|base\s*pay|package|muc\s*luong|luong|thu\s+nhap|dai\s+ngo)\b\s*[:\-–]?/i;
const SALARY_CUE_RE = /\b(?:salary|compensation|pay|remuneration|base|package|offer|luong|muc\s+luong|thu\s+nhap|dai\s+ngo|gross|up\s+to|upto|len\s+den|len\s+toi|toi\s+da|thoa\s+thuan|thuong\s+luong|canh\s+tranh|hap\s+dan|negotiable|competitive|attractive|you'?ll\s+love\s+it)\b|(?<![.\w/])net\b(?!\s*(?:core|framework|developer|engineer|stack|work|\d))/i;
const NEGOTIABLE_RE = /\b(?:thoa\s+thuan|thuong\s+luong|canh\s+tranh|hap\s+dan|trao\s+doi\s+(?:khi\s+phong\s+van|truc\s+tiep)|negotiable|competitive|attractive|depending\s+on\s+experience|doe|commensurate\s+with\s+experience|you'?ll\s+love\s+it)\b/i;

function foldPlain(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

export function normalizeFirmLimits(profile) {
  const raw = profile?.search?.firmLimits;
  const country = Boolean(raw?.country);
  return {
    salary: Boolean(raw?.salary),
    country,
    countries: country ? resolveProfileCountries(profile) : [],
    seniority: Boolean(raw?.seniority),
    workType: typeof raw?.workType === 'boolean'
      ? raw.workType
      : (Array.isArray(profile?.search?.workTypes) && profile.search.workTypes.length > 0),
    workTypeExplicit: typeof raw?.workType === 'boolean',
    postedWithin: Boolean(raw?.postedWithin),
    anyExplicit: Boolean(raw && typeof raw === 'object' && Object.keys(raw).some((k) => FIRM_LIMIT_KEYS.includes(k))),
  };
}

function parseNumericToken(numStr, multStr) {
  let num;
  if (/^\d{1,3}(?:\.\d{3})+$/.test(numStr)) {
    num = Number(numStr.replace(/\./g, ''));
  } else if (/^\d{1,3}(?:,\d{3})+$/.test(numStr)) {
    num = Number(numStr.replace(/,/g, ''));
  } else if (/^\d+,\d{1,2}$/.test(numStr)) {
    num = Number.parseFloat(numStr.replace(',', '.'));
  } else if (/^\d+\.\d{1,2}$/.test(numStr)) {
    num = Number.parseFloat(numStr);
  } else {
    num = Number.parseFloat(numStr.replace(/,/g, ''));
  }
  if (!Number.isFinite(num) || num <= 0) return null;

  const mult = multStr ? foldPlain(multStr).trim() : '';
  let factor = 1;
  if (mult === 'k') factor = 1000;
  else if (mult === 'm' || mult === 'million' || mult === 'mil' || mult === 'trieu' || mult === 'tr') factor = 1_000_000;
  else if (mult === 'b' || mult === 'billion' || mult === 'bil' || mult === 'ty') factor = 1_000_000_000;
  return { rawVal: num, value: num * factor, factor, mult };
}

function detectBasis(plainLine) {
  const hasGross = /\bgross\b|\btruoc\s+thue\b|\bchua\s+tru\s+thue\b/.test(plainLine);
  const hasNet = /(?<![.\w/])net\b(?!\s*(?:core|framework|developer|engineer|stack|work|\d))|\bsau\s+thue\b|\bthuc\s+nhan\b|\bthuc\s+linh\b/.test(plainLine);
  if (hasGross && hasNet) return { basis: null, basisConflict: true };
  if (hasGross) return { basis: 'gross', basisConflict: false };
  if (hasNet) return { basis: 'net', basisConflict: false };
  return { basis: null, basisConflict: false };
}

function detectPeriod(plainLine) {
  if (/(?:\/\s*|\bper\s+|\ba\s+|\bmoi\s+|\bhang\s+|\b1\s+)(?:mo|month|mth|thang)\b|\bmonthly\b/.test(plainLine)) {
    return 'month';
  }
  if (/(?:\/\s*|\bper\s+|\ba\s+|\bmoi\s+|\bhang\s+)(?:yr|year|y|nam)\b|\b(?:yearly|annual|annually|per\s+annum)\b|\bp\.?a\.?\b/.test(plainLine)) {
    return 'year';
  }
  if (/(?:\/\s*|\bper\s+|\ba\s+)(?:hr|hour|h|gio)\b|\bhourly\b/.test(plainLine)) {
    return 'hour';
  }
  return null;
}

function detectCurrency(rawLine, plainLine, locationCountry) {
  // Check non-USD currencies before bare '$'
  if (/\bsgd\b|s\$|sg\$/i.test(rawLine)) return { currency: 'SGD', ambiguousReason: null };
  if (/\baud\b|a\$|au\$/i.test(rawLine)) return { currency: 'AUD', ambiguousReason: null };
  if (/\bcad\b|c\$|ca\$/i.test(rawLine)) return { currency: 'CAD', ambiguousReason: null };
  if (/\bhkd\b|hk\$/i.test(rawLine)) return { currency: 'HKD', ambiguousReason: null };
  if (/\bnzd\b|nz\$/i.test(rawLine)) return { currency: 'NZD', ambiguousReason: null };
  if (/\beur\b|€/i.test(rawLine)) return { currency: 'EUR', ambiguousReason: null };
  if (/\bgbp\b|£/i.test(rawLine)) return { currency: 'GBP', ambiguousReason: null };
  if (/\bjpy\b|¥/i.test(rawLine)) return { currency: 'JPY', ambiguousReason: null };
  if (/\bkrw\b|₩/i.test(rawLine)) return { currency: 'KRW', ambiguousReason: null };

  const hasUsdExplicit = /us\$|\busd\b/i.test(rawLine);
  const hasVndCue = /\b(?:vnd|dong|trieu)\b|₫|\d\s*tr\b|\d\s*ty\b|\d\s*d(?:\s|\/|$)/i.test(plainLine)
    || /vnđ|đồng|\d\s*đ(?:\s|\/|$)/i.test(rawLine)
    || (/\d\s*(?:m|million|mil)\b/i.test(plainLine) && (/\b(?:luong|thu\s+nhap|thang|trieu)\b/.test(plainLine) || locationCountry === 'VN'));

  // Strip prefixed '$' so we can detect bare '$' accurately
  const strippedPrefixedDollars = rawLine.replace(/(?:us|sg|au|ca|hk|nz|[sachn])\$/gi, ' ');
  const hasBareDollar = /\$/.test(strippedPrefixedDollars);

  if (hasUsdExplicit && hasVndCue) return { currency: null, ambiguousReason: 'Salary line mixes USD and VND; verify currency.' };
  if (hasVndCue && hasBareDollar) return { currency: null, ambiguousReason: 'Salary line mixes dollar and VND cues; verify currency.' };

  if (hasUsdExplicit) return { currency: 'USD', ambiguousReason: null };
  if (hasVndCue) return { currency: 'VND', ambiguousReason: null };
  if (hasBareDollar) {
    if (locationCountry && AMBIGUOUS_DOLLAR_COUNTRIES.has(locationCountry)) {
      return {
        currency: null,
        ambiguousReason: `Bare "$" in a ${countryName(locationCountry)} job could mean local dollars or USD; verify the currency.`,
      };
    }
    return { currency: 'USD', ambiguousReason: null };
  }

  return { currency: null, ambiguousReason: null };
}

function parseSalaryLine(rawLine, { locationCountry = null, isSalaryField = false } = {}) {
  const plain = foldPlain(cleanText(rawLine));
  if (!plain) return null;

  const hasExplicitLabel = EXPLICIT_SALARY_LABEL_RE.test(plain);
  if (METRIC_NOISE_RE.test(plain) && !hasExplicitLabel) return null;

  const period = detectPeriod(plain);
  const { currency, ambiguousReason } = detectCurrency(rawLine, plain, locationCountry);
  const hasCue = isSalaryField || hasExplicitLabel || SALARY_CUE_RE.test(plain) || Boolean(currency && period);
  if (!hasCue) return null;

  const isNegotiable = NEGOTIABLE_RE.test(plain);
  const { basis, basisConflict } = detectBasis(plain);

  // Strip period words/ordinals like "13th month" or "12 months" so they aren't parsed as amounts
  const numSource = plain
    .replace(/\b\d+(?:st|nd|rd|th)\b/g, ' ')
    .replace(/\b(?:12|13|14)\s*months?\b/g, ' ')
    .replace(/\b\d+\s*\+?\s*(?:years?|yrs?|nam)\s*(?:of\s+)?(?:experience|exp|kinh\s+nghiem)\b/g, ' ');

  const NUM_RE = /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(million|mil|billion|bil|trieu|tr|ty|k|m)?\b/g;
  const CURR_PREFIX = '(?:(?:us|sg|au|ca|hk|nz|[sachn])?\\$|€|£|¥|₩|(?:usd|vnd|eur|gbp|sgd|aud|cad|hkd|nzd|jpy|krw)(?=\\s))';

  // Try range first: [from/tu] NUM1 [-|to|den|toi|~] NUM2
  const RANGE_RE = new RegExp(
    `(?:\\b(?:from|tu)\\s+)?(?:${CURR_PREFIX}\\s*)?(${NUM_RE.source})\\s*(?:-|–|—|~|\\bto\\b|\\bden\\b|\\btoi\\b)\\s*(?:${CURR_PREFIX}\\s*)?(${NUM_RE.source})`,
    'i',
  );
  const rangeMatch = RANGE_RE.exec(numSource);
  if (rangeMatch) {
    if (ambiguousReason) {
      return { status: 'ambiguous', min: null, max: null, currency: null, period, basis, qualifier: null, assumptions: [], uncertainty: ambiguousReason };
    }
    if (!currency) return null;
    if (basisConflict) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis: null, qualifier: null, assumptions: [], uncertainty: 'Salary line mentions both gross and net; verify tax basis.' };
    }
    let left = parseNumericToken(rangeMatch[2], rangeMatch[3]);
    const right = parseNumericToken(rangeMatch[5], rangeMatch[6]);
    if (!left || !right) return null;
    if (!left.mult && right.factor > 1 && left.rawVal < 1000) {
      left = { ...left, value: left.rawVal * right.factor, factor: right.factor, mult: right.mult };
    }
    if (left.value > right.value) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis, qualifier: null, assumptions: [], uncertainty: 'Salary range has minimum higher than maximum.' };
    }
    const assumptions = [];
    if (isNegotiable) assumptions.push('Salary ad also notes negotiable.');
    return {
      status: 'parsed',
      min: left.value,
      max: right.value,
      currency,
      period,
      basis,
      qualifier: 'range',
      assumptions,
      uncertainty: null,
    };
  }

  // Try up-to: (up to | upto | len den | len toi | toi da | max | den | toi) NUM
  const UP_TO_RE = new RegExp(
    `\\b(?:up\\s+to|upto|len\\s+den|len\\s+toi|toi\\s+da|max|den|toi)\\s+(?:${CURR_PREFIX}\\s*)?(${NUM_RE.source})`,
    'i',
  );
  const upToMatch = UP_TO_RE.exec(numSource);
  if (upToMatch) {
    if (ambiguousReason) {
      return { status: 'ambiguous', min: null, max: null, currency: null, period, basis, qualifier: null, assumptions: [], uncertainty: ambiguousReason };
    }
    if (!currency) return null;
    if (basisConflict) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis: null, qualifier: null, assumptions: [], uncertainty: 'Salary line mentions both gross and net; verify tax basis.' };
    }
    const parsed = parseNumericToken(upToMatch[2], upToMatch[3]);
    if (!parsed) return null;
    const assumptions = [];
    if (isNegotiable) assumptions.push('Salary ad also notes negotiable.');
    return {
      status: 'parsed',
      min: null,
      max: parsed.value,
      currency,
      period,
      basis,
      qualifier: 'up-to',
      assumptions,
      uncertainty: null,
    };
  }

  // Try from / minimum: (from | minimum | min | at least | above | over | tu | tren | toi thieu) NUM OR NUM (+ | tro len | or more | and up)
  const FROM_PREFIX_RE = new RegExp(
    `\\b(?:from|minimum|min|at\\s+least|above|over|tu|tren|toi\\s+thieu)\\s+(?:${CURR_PREFIX}\\s*)?(${NUM_RE.source})`,
    'i',
  );
  const FROM_SUFFIX_RE = new RegExp(
    `(?:${CURR_PREFIX}\\s*)?(${NUM_RE.source})\\s*(?:\\+|\\b(?:tro\\s+len|or\\s+more|and\\s+up)\\b)`,
    'i',
  );
  const fromMatch = FROM_PREFIX_RE.exec(numSource) ?? FROM_SUFFIX_RE.exec(numSource);
  if (fromMatch) {
    if (ambiguousReason) {
      return { status: 'ambiguous', min: null, max: null, currency: null, period, basis, qualifier: null, assumptions: [], uncertainty: ambiguousReason };
    }
    if (!currency) return null;
    if (basisConflict) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis: null, qualifier: null, assumptions: [], uncertainty: 'Salary line mentions both gross and net; verify tax basis.' };
    }
    const parsed = parseNumericToken(fromMatch[2], fromMatch[3]);
    if (!parsed) return null;
    const assumptions = [];
    if (isNegotiable) assumptions.push('Salary ad also notes negotiable.');
    return {
      status: 'parsed',
      min: parsed.value,
      max: null,
      currency,
      period,
      basis,
      qualifier: 'from',
      assumptions,
      uncertainty: null,
    };
  }

  // Single exact numeric figure tied to currency/multiplier
  const SINGLE_RE = new RegExp(
    `(?:${CURR_PREFIX}\\s*)(${NUM_RE.source})|(${NUM_RE.source})(?=\\s*(?:million|mil|billion|bil|trieu|tr|ty|vnd|dong|usd|sgd|aud|cad|hkd|nzd|eur|gbp|jpy|krw|d\\b|\\/|gross|net|per\\b|a\\b|monthly|yearly|annually|hourly|\\b(?:tro\\s+len)?\\b))`,
    'gi',
  );
  const matches = [];
  for (const m of numSource.matchAll(SINGLE_RE)) {
    const numStr = m[2] ?? m[5];
    const multStr = m[3] ?? m[6];
    const parsed = parseNumericToken(numStr, multStr);
    if (parsed) matches.push(parsed);
  }
  if (matches.length > 0) {
    if (ambiguousReason) {
      return { status: 'ambiguous', min: null, max: null, currency: null, period, basis, qualifier: null, assumptions: [], uncertainty: ambiguousReason };
    }
    if (!currency) return null;
    if (basisConflict) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis: null, qualifier: null, assumptions: [], uncertainty: 'Salary line mentions both gross and net; verify tax basis.' };
    }
    if (matches.length > 1 && new Set(matches.map((m) => m.value)).size > 1) {
      return { status: 'ambiguous', min: null, max: null, currency, period, basis, qualifier: null, assumptions: [], uncertainty: 'Multiple salary numbers appear on the same line; verify which applies.' };
    }
    const assumptions = [];
    if (isNegotiable) assumptions.push('Salary ad also notes negotiable.');
    return {
      status: 'parsed',
      min: matches[0].value,
      max: matches[0].value,
      currency,
      period,
      basis,
      qualifier: 'exact',
      assumptions,
      uncertainty: null,
    };
  }

  if (ambiguousReason) {
    return { status: 'ambiguous', min: null, max: null, currency: null, period, basis, qualifier: null, assumptions: [], uncertainty: ambiguousReason };
  }

  if (isNegotiable) {
    return { status: 'negotiable', min: null, max: null, currency: null, period: null, basis, qualifier: null, assumptions: [], uncertainty: null };
  }

  return null;
}

export function parseSalaryText(text, { locationCountry = null, isSalaryField = false } = {}) {
  const empty = { status: 'none', min: null, max: null, currency: null, period: null, basis: null, qualifier: null, assumptions: [], uncertainty: null };
  if (typeof text !== 'string' || !text.trim()) return empty;

  const lines = isSalaryField ? [cleanText(text)] : text.split(/\r?\n|(?<=[.!?;])\s+/);
  const parsedCandidates = [];
  let sawNegotiable = false;
  let ambiguousCandidate = null;

  for (const line of lines) {
    const result = parseSalaryLine(line, { locationCountry, isSalaryField });
    if (!result) continue;
    if (result.status === 'ambiguous') {
      ambiguousCandidate = result;
      break;
    }
    if (result.status === 'negotiable') {
      sawNegotiable = true;
      continue;
    }
    if (result.status === 'parsed') {
      parsedCandidates.push(result);
    }
  }

  if (ambiguousCandidate) return ambiguousCandidate;

  if (parsedCandidates.length > 0) {
    const dedup = new Map();
    for (const item of parsedCandidates) {
      const key = `${item.currency}|${item.period}|${item.basis}|${item.min}|${item.max}|${item.qualifier}`;
      if (!dedup.has(key)) dedup.set(key, item);
    }
    if (dedup.size > 1) {
      return {
        status: 'ambiguous',
        min: null,
        max: null,
        currency: null,
        period: null,
        basis: null,
        qualifier: null,
        assumptions: [],
        uncertainty: 'Job description lists multiple conflicting salary figures; verify which one applies.',
      };
    }
    return [...dedup.values()][0];
  }

  if (sawNegotiable) {
    return { status: 'negotiable', min: null, max: null, currency: null, period: null, basis: null, qualifier: null, assumptions: [], uncertainty: null };
  }

  return empty;
}

function formatMoney(amount, currency, period) {
  const num = Number.isInteger(amount) ? amount.toLocaleString('en-US') : Number(amount.toFixed(2)).toLocaleString('en-US');
  return `${num} ${currency}/${period}`;
}

export function evaluateSalaryLimit({ job, profile, description = null, exchangeRates = [] }) {
  const minReq = profile?.search?.minSalary;
  if (!minReq) {
    return { dimension: 'salary', firm: false, status: 'not-set', requested: null, observed: null, assumptions: [], reason: null };
  }

  const locationCountry = locationCountries(job?.location)[0] ?? null;
  let parsed = parseSalaryText(job?.salary ?? job?.salaryText, { locationCountry, isSalaryField: true });
  if (parsed.status === 'none' || parsed.status === 'negotiable') {
    const fromDesc = parseSalaryText(description, { locationCountry, isSalaryField: false });
    if (fromDesc.status === 'parsed' || fromDesc.status === 'ambiguous' || (parsed.status === 'none' && fromDesc.status === 'negotiable')) {
      parsed = fromDesc;
    }
  }

  const reqLabel = `${formatMoney(minReq.amount, minReq.currency, minReq.period)}${minReq.basis ? ` (${minReq.basis})` : ''}`;

  if (parsed.status === 'none') {
    return {
      dimension: 'salary',
      firm: true,
      status: 'unknown',
      requested: minReq,
      observed: null,
      assumptions: [],
      reason: `Job does not list a salary to verify your firm minimum (${reqLabel}).`,
    };
  }
  if (parsed.status === 'negotiable') {
    return {
      dimension: 'salary',
      firm: true,
      status: 'unknown',
      requested: minReq,
      observed: parsed,
      assumptions: [],
      reason: `Job lists salary as negotiable/competitive rather than a number to verify your firm minimum (${reqLabel}).`,
    };
  }
  if (parsed.status === 'ambiguous') {
    return {
      dimension: 'salary',
      firm: true,
      status: 'unknown',
      requested: minReq,
      observed: parsed,
      assumptions: [],
      reason: parsed.uncertainty ?? `Job salary could not be parsed unambiguously for your firm minimum (${reqLabel}).`,
    };
  }

  const assumptions = [...(parsed.assumptions ?? [])];

  let currencyFactor = 1;
  if (parsed.currency !== minReq.currency) {
    const conv = convertCurrencyAmount(1, parsed.currency, minReq.currency, exchangeRates);
    if (!conv.ok) {
      return {
        dimension: 'salary',
        firm: true,
        status: 'unknown',
        requested: minReq,
        observed: parsed,
        assumptions,
        reason: `Job lists salary in ${parsed.currency} while your firm minimum is in ${minReq.currency}; cv-apply never converts currencies silently.`,
      };
    }
    currencyFactor = conv.factor;
    if (conv.assumption) assumptions.push(conv.assumption);
  }

  if (minReq.basis === 'gross' || minReq.basis === 'net') {
    if (parsed.basis && parsed.basis !== minReq.basis) {
      return {
        dimension: 'salary',
        firm: true,
        status: 'unknown',
        requested: minReq,
        observed: parsed,
        assumptions,
        reason: `Job lists ${parsed.basis} salary while your firm minimum is ${minReq.basis}; cv-apply never converts gross and net silently.`,
      };
    }
    if (!parsed.basis) {
      return {
        dimension: 'salary',
        firm: true,
        status: 'unknown',
        requested: minReq,
        observed: parsed,
        assumptions,
        reason: `Job salary does not state gross or net while your firm minimum requires ${minReq.basis}.`,
      };
    }
  } else if (parsed.basis) {
    assumptions.push(`Profile minimum does not specify gross or net; compared directly against stated ${parsed.basis} salary.`);
  }

  if (!parsed.period) {
    return {
      dimension: 'salary',
      firm: true,
      status: 'unknown',
      requested: minReq,
      observed: parsed,
      assumptions,
      reason: 'Job salary does not state whether it is per month, year, or hour.',
    };
  }

  let factor = 1;
  if (parsed.period !== minReq.period) {
    if (parsed.period === 'year' && minReq.period === 'month') {
      factor = 1 / 12;
      assumptions.push('Converted yearly salary to monthly using 12 months/year (no 13th-month bonus assumed).');
    } else if (parsed.period === 'month' && minReq.period === 'year') {
      factor = 12;
      assumptions.push('Converted monthly salary to yearly using 12 months/year (no 13th-month bonus assumed).');
    } else {
      return {
        dimension: 'salary',
        firm: true,
        status: 'unknown',
        requested: minReq,
        observed: parsed,
        assumptions,
        reason: `Cannot compare ${parsed.period}ly pay against a ${minReq.period}ly minimum without assuming working hours.`,
      };
    }
  }

  const totalFactor = factor * currencyFactor;
  const low = parsed.min !== null ? parsed.min * totalFactor : null;
  const high = parsed.max !== null ? parsed.max * totalFactor : null;

  if (low !== null && low >= minReq.amount) {
    return { dimension: 'salary', firm: true, status: 'pass', requested: minReq, observed: parsed, assumptions, reason: null };
  }
  if (high !== null && high < minReq.amount) {
    return {
      dimension: 'salary',
      firm: true,
      status: 'fail',
      requested: minReq,
      observed: parsed,
      assumptions,
      reason: `Job pays at most ${formatMoney(high, minReq.currency, minReq.period)}, below your firm minimum of ${reqLabel}.`,
    };
  }

  return {
    dimension: 'salary',
    firm: true,
    status: 'unknown',
    requested: minReq,
    observed: parsed,
    assumptions,
    reason: `Job salary range or cap may fall below your firm minimum (${reqLabel}) and needs review.`,
  };
}

const VALID_SENIORITY = new Set(['internship', 'entry', 'associate', 'mid-senior', 'director', 'executive']);
const EXECUTIVE_LEVEL_RE = /\b(?:cto|ceo|coo|cfo|cio|ciso|cpo|chief\s+\w+\s+officer|vp|vice\s+president|svp|evp)\b/;
const DIRECTOR_LEVEL_RE = /\b(?:director|head\s+of|giam\s+doc|truong\s+phong)\b/;
const ASSOCIATE_LEVEL_RE = /\bassociate\b/;
const MID_SENIOR_LEVEL_RE = /\b(?:senior|sr\.?|mid[\s-]senior|mid[\s-]level|middle|staff|principal|lead|tech\s+lead|team\s+lead|architect|truong\s+nhom)\b/;
const INTERNSHIP_LEVEL_RE = /\binterns?\b|\binternships?\b|\bco-op\b|\btrainees?\b|\bapprentice(?:s|ships?)?\b|\bworking\s+student\b|\bthuc\s+tap(?:\s+sinh\b|(?!\s+(?:trung|hop|the)\b))\b|\btap\s+su\b|\bhoc\s+viec\b|\btts\s+(?:lap\s+trinh|it|ky\s+su|nhan\s+vien|phat\s+trien)\b/;
const FRESHER_LEVEL_RE = /\bfreshers?\b|\bentry[\s-]+level\b|\b(?:new|fresh|recent)\s+grad(?:s|uates?)?\b|\bgraduates?\b|\bmoi\s+ra\s+truong\b|\bmoi\s+tot\s+nghiep\b|\bsinh\s+vien\s+nam\s+(?:cuoi|\d+)\b/;
const JUNIOR_LEVEL_RE = /\bjuniors?\b|\bjr\b/;

const STATED_LEVEL_LABEL_SOURCE = '(?:job\\s+level|experience\\s+level|seniority\\s+level|position\\s+level|career\\s+level|employment\\s+type|job\\s+type|level|seniority|cap\\s+bac|cap\\s+do|vi\\s+tri|chuc\\s+vu|chuc\\s+danh|loai\\s+hinh(?:\\s+(?:cong\\s+viec|lam\\s+viec))?|hinh\\s+thuc(?:\\s+lam\\s+viec)?)';
const STATED_LEVEL_INLINE_RE = new RegExp(`^${STATED_LEVEL_LABEL_SOURCE}\\s*[:\\-\\u2013]\\s*(.+)$`);
const STATED_LEVEL_BARE_RE = new RegExp(`^${STATED_LEVEL_LABEL_SOURCE}\\s*[:\\-\\u2013]?\\s*$`);

function joinList(items, conjunction) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

function formatCountryNames(codes, conjunction = 'and') {
  return joinList(codes.map((code) => countryName(code) || code), conjunction);
}

function matchSeniorityTokens(plainText) {
  const levels = new Set();
  if (EXECUTIVE_LEVEL_RE.test(plainText)) {
    levels.add('executive');
  }
  if (DIRECTOR_LEVEL_RE.test(plainText)) {
    levels.add('director');
  }
  if (/\b(?:intern|internship|co-op|thuc\s+tap(?:\s+sinh)?)\b/.test(plainText)) {
    levels.add('internship');
  }
  if (/\b(?:junior|jr\.?|fresher|entry[\s-]level|new\s+grad|graduate|moi\s+ra\s+truong)\b/.test(plainText)) {
    levels.add('entry');
  }
  if (ASSOCIATE_LEVEL_RE.test(plainText)) {
    levels.add('associate');
  }
  if (MID_SENIOR_LEVEL_RE.test(plainText)) {
    levels.add('mid-senior');
  }
  return [...levels];
}

export function statedLevels(plainText) {
  const plain = foldPlain(cleanText(plainText));
  if (!plain) return [];
  const levels = new Set();
  if (INTERNSHIP_LEVEL_RE.test(plain)) levels.add('internship');
  if (FRESHER_LEVEL_RE.test(plain)) levels.add('fresher');
  if (JUNIOR_LEVEL_RE.test(plain)) levels.add('junior');
  if (ASSOCIATE_LEVEL_RE.test(plain)) levels.add('associate');
  if (MID_SENIOR_LEVEL_RE.test(plain)) levels.add('mid-senior');
  if (DIRECTOR_LEVEL_RE.test(plain)) levels.add('director');
  if (EXECUTIVE_LEVEL_RE.test(plain)) levels.add('executive');
  return EXCLUDABLE_LEVELS.filter((level) => levels.has(level));
}

function stripLeadingBullet(line) {
  return cleanText(String(line ?? '').replace(/^\s*(?:[-*•·‣▪▫◦\u2013\u2014]|\d+[.)])\s*/, ''));
}

function extractStatedDescriptionLevels(description) {
  if (typeof description !== 'string' || !description.trim()) return [];
  const lines = description.split(/\r?\n/);
  const found = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const plain = foldPlain(stripLeadingBullet(lines[i]));
    if (!plain) continue;
    let value = null;
    const inline = STATED_LEVEL_INLINE_RE.exec(plain);
    if (inline && inline[1].trim()) {
      value = inline[1].trim();
    } else if (STATED_LEVEL_BARE_RE.test(plain)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextPlain = foldPlain(stripLeadingBullet(lines[j]));
        if (!nextPlain) continue;
        if (!STATED_LEVEL_BARE_RE.test(nextPlain) && !STATED_LEVEL_INLINE_RE.test(nextPlain)) {
          value = nextPlain;
        }
        break;
      }
    }
    if (!value) continue;
    for (const level of statedLevels(value.slice(0, 80))) {
      found.add(level);
    }
  }
  return EXCLUDABLE_LEVELS.filter((level) => found.has(level));
}

function levelArticle(word) {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

function levelFailReason(observed, excluded) {
  const observedWords = observed.map((level) => LEVEL_WORDS[level] ?? level);
  const excludedWords = excluded.map((level) => LEVEL_WORDS[level] ?? level);
  const firstWord = observedWords[0] ?? 'excluded';
  return `This is ${levelArticle(firstWord)} ${joinList(observedWords, 'and')} job, and the search profile skips ${joinList(excludedWords, 'and')} jobs.`;
}

function levelUnknownReason(observed, excludedHits) {
  const observedWords = observed.map((level) => LEVEL_WORDS[level] ?? level);
  const hitWords = excludedHits.map((level) => LEVEL_WORDS[level] ?? level);
  return `This job names several levels (${joinList(observedWords, 'and')}), and the search profile skips ${joinList(hitWords, 'and')} jobs; check the level with the user.`;
}

export function evaluateExcludedLevels({ job, profile, description = null } = {}) {
  const raw = profile?.search?.excludedLevels;
  const excluded = Array.isArray(raw) ? raw.filter((level) => typeof level === 'string' && EXCLUDABLE_LEVELS.includes(level)) : [];
  const result = (status, observed, reason = null, firm = true) => ({
    dimension: 'level',
    firm,
    status,
    requested: excluded,
    observed,
    assumptions: [],
    reason,
  });
  if (excluded.length === 0) return result('not-set', null, null, false);
  const excludedSet = new Set(excluded);
  const titleLevels = statedLevels(job?.title ?? '');
  if (titleLevels.length > 0) {
    const titleExcluded = titleLevels.filter((level) => excludedSet.has(level));
    if (titleExcluded.length === titleLevels.length) {
      return result('fail', titleLevels, levelFailReason(titleLevels, excluded));
    }
    if (titleExcluded.length > 0) {
      return result('unknown', titleLevels, levelUnknownReason(titleLevels, titleExcluded));
    }
  }

  const descLevels = extractStatedDescriptionLevels(description);
  const descExcluded = descLevels.filter((level) => excludedSet.has(level));
  if (titleLevels.length === 0) {
    if (descLevels.length === 0) return result('pass', []);
    if (descExcluded.length === descLevels.length) {
      return result('fail', descLevels, levelFailReason(descLevels, excluded));
    }
    if (descExcluded.length > 0) {
      return result('unknown', descLevels, levelUnknownReason(descLevels, descExcluded));
    }
    return result('pass', descLevels);
  }

  if (descExcluded.length > 0) {
    const combinedSet = new Set([...titleLevels, ...descLevels]);
    const combined = EXCLUDABLE_LEVELS.filter((level) => combinedSet.has(level));
    return result('unknown', combined, levelUnknownReason(combined, descExcluded));
  }
  return result('pass', titleLevels);
}

export function evaluateWorkRightLimit({ job, profile, description = null } = {}) {
  const raw = profile?.search?.workRightCountries;
  const allowed = Array.isArray(raw)
    ? [...new Set(raw.filter((code) => typeof code === 'string' && /^[A-Za-z]{2}$/.test(code.trim())).map((code) => code.trim().toUpperCase()))]
    : [];
  const result = (status, observed, reason = null, firm = true) => ({
    dimension: 'workRights',
    firm,
    status,
    requested: allowed,
    observed,
    assumptions: [],
    reason,
  });
  if (allowed.length === 0) return result('not-set', null, null, false);

  const res = evaluateWorkRights({ job, description, allowedCountries: allowed });
  if (res.status === 'pass') return result('pass', { cause: null, countries: [], regions: [] });

  const own = formatCountryNames(allowed, 'or');
  const placeLabels = [
    ...res.countries.map((code) => countryName(code) || code),
    ...res.regions.map((id) => regionLabel(id) ?? id),
  ];
  const places = joinList(placeLabels, 'and');

  let reason = null;
  if (res.status === 'fail' && res.cause === 'place') {
    reason = `This job is only for people who can already work or live in ${places}, and the search profile says you can work in ${own} without visa sponsorship.`;
  } else if (res.status === 'fail' && res.cause === 'needs-sponsorship') {
    reason = 'This job says the applicant needs visa sponsorship, and the search profile skips jobs that need it.';
  } else if (res.status === 'fail' && res.cause === 'security-clearance') {
    reason = `This job requires a security clearance, and the search profile says you can work in ${own} without visa sponsorship.`;
  } else if (res.status === 'unknown' && res.cause === 'security-clearance') {
    reason = 'This job mentions a security clearance, and cv-apply cannot tell whether you hold it; check it with the user.';
  } else if (res.status === 'unknown' && res.cause === 'conflict' && (res.countries.length > 0 || res.regions.length > 0)) {
    reason = `This job asks for the right to work or live in ${places}, but it also looks open to people in ${own}; check it with the user.`;
  } else if (res.status === 'unknown' && res.cause === 'conflict') {
    reason = `This job says the applicant needs visa sponsorship, but it also looks open to people in ${own}; check it with the user.`;
  } else if (res.status === 'unknown' && res.cause === 'weak-place') {
    reason = `This job mentions the right to work or live in ${places}, and cv-apply cannot tell whether it is required; the search profile says you can work in ${own}, so check it with the user.`;
  } else if (res.status === 'unknown' && res.cause === 'unnamed') {
    reason = `This job asks for the right to work or live somewhere, and cv-apply cannot tell in which country; check with the user whether people in ${own} can apply.`;
  } else if (res.status === 'unknown' && res.cause === 'sponsorship-refused') {
    reason = `This job says it does not sponsor visas, and cv-apply cannot tell whether people in ${own} can apply; check it with the user.`;
  } else if (res.status === 'unknown' && res.cause === 'sponsorship-mentioned') {
    reason = `This job mentions visa sponsorship, and cv-apply cannot tell whether people in ${own} can apply without it; check it with the user.`;
  }

  return result(res.status, { cause: res.cause, countries: res.countries, regions: res.regions }, reason);
}

// Where the profile accepts going to an office: the places listed for its hybrid and
// on-site work types. null countries/cities mean the profile lists none, so the
// applicant's own countries and city apply.
export function attendancePlacesFor(profile) {
  const search = profile?.search;
  const types = (Array.isArray(search?.workTypes) ? search.workTypes : []).filter((t) => t === 'hybrid' || t === 'onsite');
  const countries = new Set();
  const cities = new Set();
  let countriesListed = false;
  let citiesListed = false;
  for (const type of types) {
    const c = workTypeCountriesFor(search, type);
    if (c !== null) {
      countriesListed = true;
      for (const code of c) countries.add(String(code).trim().toUpperCase());
    }
    const k = workTypeCitiesFor(search, type);
    if (k !== null) {
      citiesListed = true;
      for (const city of k) cities.add(city);
    }
  }
  return {
    countries: countriesListed ? [...countries] : null,
    cities: citiesListed ? [...cities] : null,
  };
}

export function evaluatePresenceLimit({ job, profile, description = null, applicantLocation = null, workRightsCheck = null } = {}) {
  const raw = profile?.search?.workRightCountries;
  const fromWorkRights = Array.isArray(raw)
    ? raw.filter((code) => typeof code === 'string' && /^[A-Za-z]{2}$/.test(code.trim())).map((code) => code.trim().toUpperCase())
    : [];
  const fromApplicant = locationCountries(applicantLocation)
    .filter((code) => typeof code === 'string' && /^[A-Za-z]{2}$/.test(code.trim()))
    .map((code) => code.trim().toUpperCase());
  const own = [...new Set([...fromWorkRights, ...fromApplicant])];
  const acceptedTimezones = Array.isArray(profile?.search?.acceptedTimezones) ? profile.search.acceptedTimezones : [];
  const result = (status, observed, reason = null, firm = true) => ({
    dimension: 'presence',
    firm,
    status,
    requested: own,
    observed,
    assumptions: [],
    reason,
  });
  if (own.length === 0) return result('not-set', null, null, false);

  const res = evaluatePresence({ job, description, ownCountries: own, applicantLocation, acceptedTimezones, attendance: attendancePlacesFor(profile) });
  if (res.status === 'pass') return result('pass', { cause: null, countries: [], regions: [] });

  const wrObserved = workRightsCheck?.observed;
  const wrCountries = Array.isArray(wrObserved?.countries) ? wrObserved.countries : [];
  const wrRegions = Array.isArray(wrObserved?.regions) ? wrObserved.regions : [];
  const intersects = wrCountries.some((c) => res.countries.includes(c))
    || wrRegions.some((r) => res.regions.includes(r));
  if (workRightsCheck?.status === 'fail' || (workRightsCheck?.status === 'unknown' && intersects)) {
    return result('pass', { cause: null, countries: [], regions: [], suppressedBy: 'workRights' });
  }

  const ownText = formatCountryNames(own, 'or');
  const placeLabels = [
    ...res.countries.map((code) => countryName(code) || code),
    ...res.regions.map((id) => regionLabel(id) ?? id),
  ];
  const places = joinList(placeLabels, 'and');

  let reason = null;
  if (res.cause === 'based') {
    reason = `This job says the person must be based in ${places}, and your saved location and work countries are ${ownText}; check it with the user.`;
  } else if (res.cause === 'unnamed-based') {
    reason = `This job says where the person must be based, and cv-apply cannot tell which place; check with the user whether someone in ${ownText} can take it.`;
  } else if (res.cause === 'visit' && (res.countries.length > 0 || res.regions.length > 0)) {
    reason = `This job asks for onsite work, office visits, travel or relocation to ${places}, and your saved location and work countries are ${ownText}; check it with the user.`;
  } else if (res.cause === 'visit') {
    reason = `This job asks for office visits, and cv-apply cannot tell where the office is; check with the user whether someone in ${ownText} can take it.`;
  } else if (res.cause === 'timezone') {
    reason = `This job asks for work in a time zone outside ${ownText}; check with the user.`;
  } else if (res.cause === 'title') {
    reason = `This job title names ${places}, and your saved location and work countries are ${ownText}; check with the user whether someone in ${ownText} can take it.`;
  } else if (res.cause === 'client') {
    reason = `This job mentions clients or partners in ${places}, and your saved location and work countries are ${ownText}; check with the user whether someone in ${ownText} can take it.`;
  }

  if (res.status === 'fail') {
    const attend = attendancePlacesFor(profile);
    const acceptedText = attend.countries !== null && attend.countries.length > 0
      ? formatCountryNames(attend.countries, 'or')
      : ownText;
    const where = places || 'another place';
    reason = `This job asks for office attendance, onsite work or relocation in ${where}, and the search profile accepts it only in ${attend.cities !== null && attend.cities.length > 0 ? joinList(attend.cities.map((c) => canonicalCityLabel(c) || c), 'or') : acceptedText}.`;
    return result('fail', { cause: res.cause, countries: res.countries, regions: res.regions }, reason);
  }

  return result('unknown', { cause: res.cause, countries: res.countries, regions: res.regions }, reason);
}

export function extractJobSeniority({ job, description = null }) {
  if (typeof job?.seniority === 'string' && VALID_SENIORITY.has(job.seniority)) {
    return [job.seniority];
  }
  const titlePlain = foldPlain(cleanText(job?.title ?? ''));
  const fromTitle = titlePlain ? matchSeniorityTokens(titlePlain) : [];
  if (fromTitle.length > 0) return fromTitle;

  if (typeof description === 'string' && description.trim()) {
    const found = new Set();
    for (const rawLine of description.split(/\r?\n/)) {
      const plain = foldPlain(cleanText(rawLine));
      if (!plain) continue;
      if (/^(?:seniority(?:\s+level)?|level|cap\s+bac|vi\s+tri|trinh\s+do)\s*[:\-–]/i.test(plain)) {
        for (const lvl of matchSeniorityTokens(plain)) found.add(lvl);
      }
    }
    if (found.size > 0) return [...found];
  }
  return [];
}

export function evaluateSeniorityLimit({ job, profile, description = null }) {
  const wanted = Array.isArray(profile?.search?.seniority) ? profile.search.seniority : [];
  const observed = extractJobSeniority({ job, description });
  const wantedLabels = wanted.map((s) => SENIORITY_LABELS[s] ?? s).join(' or ');

  if (observed.length === 0) {
    return {
      dimension: 'seniority',
      firm: true,
      status: 'unknown',
      requested: wanted,
      observed: [],
      assumptions: [],
      reason: `Could not determine seniority from the job title or description for your firm seniority limit (${wantedLabels}).`,
    };
  }

  const inWanted = observed.filter((lvl) => wanted.includes(lvl));
  if (inWanted.length === observed.length) {
    return { dimension: 'seniority', firm: true, status: 'pass', requested: wanted, observed, assumptions: [], reason: null };
  }
  const obsLabels = observed.map((s) => SENIORITY_LABELS[s] ?? s).join(' / ');
  if (inWanted.length === 0) {
    return {
      dimension: 'seniority',
      firm: true,
      status: 'fail',
      requested: wanted,
      observed,
      assumptions: [],
      reason: `Job seniority is ${obsLabels}, which does not match your firm seniority limit (${wantedLabels}).`,
    };
  }
  return {
    dimension: 'seniority',
    firm: true,
    status: 'unknown',
    requested: wanted,
    observed,
    assumptions: [],
    reason: `Job lists mixed seniority (${obsLabels}) that only partly overlaps your firm seniority limit (${wantedLabels}).`,
  };
}

export function evaluatePostedWithinLimit({ job, profile, now = new Date().toISOString(), timeZone = 'UTC' }) {
  const postedWithin = profile?.search?.postedWithin ?? 'week';
  const maxDays = POSTED_WITHIN_DAYS[postedWithin] ?? 7;
  const rawPosted = typeof job?.postedAt === 'string' ? job.postedAt.trim() : '';

  if (!rawPosted) {
    return {
      dimension: 'postedWithin',
      firm: true,
      status: 'unknown',
      requested: postedWithin,
      observed: null,
      assumptions: [],
      reason: `Job has no posting date to check against your firm ${postedWithin} limit (${maxDays} days).`,
    };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(rawPosted)) {
    const todayDate = localDateOf(now, timeZone || 'UTC');
    const diffDays = Math.round((Date.parse(`${todayDate}T00:00:00Z`) - Date.parse(`${rawPosted}T00:00:00Z`)) / DAY_MS);
    if (diffDays >= -1 && diffDays <= maxDays) {
      return { dimension: 'postedWithin', firm: true, status: 'pass', requested: postedWithin, observed: rawPosted, assumptions: [], reason: null };
    }
    if (diffDays > maxDays) {
      return {
        dimension: 'postedWithin',
        firm: true,
        status: 'fail',
        requested: postedWithin,
        observed: rawPosted,
        assumptions: [],
        reason: `Job was posted on ${rawPosted} (${diffDays} days ago), older than your firm ${postedWithin} limit (${maxDays} days).`,
      };
    }
    return {
      dimension: 'postedWithin',
      firm: true,
      status: 'unknown',
      requested: postedWithin,
      observed: rawPosted,
      assumptions: [],
      reason: `Job posting date (${rawPosted}) could not be verified against your firm ${postedWithin} limit.`,
    };
  }

  const nowMs = Date.parse(now);
  const postedMs = Date.parse(rawPosted);
  if (Number.isNaN(nowMs) || Number.isNaN(postedMs)) {
    return {
      dimension: 'postedWithin',
      firm: true,
      status: 'unknown',
      requested: postedWithin,
      observed: rawPosted,
      assumptions: [],
      reason: `Job posting date ("${rawPosted}") could not be parsed for your firm ${postedWithin} limit.`,
    };
  }

  const diffDays = (nowMs - postedMs) / DAY_MS;
  if (diffDays >= -1 && diffDays <= maxDays) {
    return { dimension: 'postedWithin', firm: true, status: 'pass', requested: postedWithin, observed: rawPosted, assumptions: [], reason: null };
  }
  if (diffDays > maxDays) {
    return {
      dimension: 'postedWithin',
      firm: true,
      status: 'fail',
      requested: postedWithin,
      observed: rawPosted,
      assumptions: [],
      reason: `Job was posted ${Math.floor(diffDays)} days ago, older than your firm ${postedWithin} limit (${maxDays} days).`,
    };
  }
  return {
    dimension: 'postedWithin',
    firm: true,
    status: 'unknown',
    requested: postedWithin,
    observed: rawPosted,
    assumptions: [],
    reason: `Job posting date (${rawPosted}) could not be verified against your firm ${postedWithin} limit.`,
  };
}

export function workTypeOverrideWarning(job) {
  if (job?.workTypeOverridesPage !== true || !job?.workType || !job?.workTypePageValue || job.workType === job.workTypePageValue) {
    return null;
  }
  const confirmedWord = WORK_TYPE_WORDS[job.workType] ?? job.workType;
  const pageWord = WORK_TYPE_WORDS[job.workTypePageValue] ?? job.workTypePageValue;
  return `Using hand-confirmed ${confirmedWord} (set by user${job.workTypeConfirmedAt ? ` at ${job.workTypeConfirmedAt}` : ''}), which overrides the job page's stated ${pageWord}.`;
}

export function workTypeConflictMessage(jobOrId, next = 'before applying') {
  const job = jobOrId && typeof jobOrId === 'object' ? jobOrId : null;
  const jobId = job ? (job.id || '<jobId>') : (typeof jobOrId === 'string' && jobOrId ? jobOrId : '<jobId>');
  const pageVal = job?.workTypePageValue;
  const confirmedVal = job?.workTypeConfirmedValue;
  if (pageVal && confirmedVal && pageVal !== confirmedVal) {
    const pageWord = WORK_TYPE_WORDS[pageVal] ?? pageVal;
    const confirmedWord = WORK_TYPE_WORDS[confirmedVal] ?? confirmedVal;
    return `Conflicting work type for ${jobId} (workTypeConflict): the job page states ${pageWord} (${pageVal}), which contradicts the hand-confirmed ${confirmedWord} (${confirmedVal}); inspect the page and run job work-type ${jobId} <onsite|hybrid|remote> --confirmed ${next}.`;
  }
  return `Conflicting work type evidence was seen for ${jobId} (workTypeConflict); review and resolve with job work-type ${jobId} <onsite|hybrid|remote> --confirmed ${next}.`;
}

export function evaluateWorkTypeLimit(job, profile, limits = normalizeFirmLimits(profile), { description = null } = {}) {
  const wanted = Array.isArray(profile?.search?.workTypes) ? profile.search.workTypes : [];
  if (job?.workTypeConflict === true) {
    return {
      dimension: 'workType',
      firm: true,
      conflict: true,
      status: 'fail',
      requested: wanted,
      observed: job.workType ?? null,
      assumptions: [],
      reason: workTypeConflictMessage(job),
    };
  }
  if (!limits.workType) {
    return {
      dimension: 'workType',
      firm: false,
      conflict: false,
      status: 'not-set',
      requested: wanted,
      observed: job?.workType ?? null,
      assumptions: [],
      reason: null,
    };
  }
  const list = wanted.map((type) => WORK_TYPE_WORDS[type] ?? type).join(' or ');
  if (job?.workType === null || job?.workType === undefined) {
    const jobIdRef = job?.id || '<jobId>';
    return {
      dimension: 'workType',
      firm: true,
      conflict: false,
      status: 'unknown',
      requested: wanted,
      observed: null,
      assumptions: [],
      reason: `The search profile wants ${list} jobs and cv-apply cannot tell this job's work type; read the job page and confirm its work type for this job by hand with job work-type ${jobIdRef} <onsite|hybrid|remote> --confirmed before applying.`,
    };
  }
  if (!wanted.includes(job.workType)) {
    return {
      dimension: 'workType',
      firm: true,
      conflict: false,
      status: 'fail',
      requested: wanted,
      observed: job.workType,
      assumptions: [],
      reason: `The search profile wants ${list} jobs, but this job is ${WORK_TYPE_WORDS[job.workType] ?? job.workType}.`,
    };
  }
  const onsiteSources = profile?.search?.onsiteSources;
  if (job.workType === 'onsite' && Array.isArray(onsiteSources) && onsiteSources.length > 0 && !onsiteSources.includes(job.source)) {
    return {
      dimension: 'workType',
      firm: true,
      conflict: false,
      status: 'fail',
      requested: wanted,
      observed: job.workType,
      assumptions: [],
      reason: `The search profile accepts on-site jobs only from ${onsiteSources.join(' or ')}, and this on-site job is from ${job.source ?? 'another site'}.`,
    };
  }
  const allowedCountries = workTypeCountriesFor(profile?.search, job.workType);
  const typeWord = WORK_TYPE_WORDS[job.workType] ?? job.workType;
  let countryUnknownCheck = null;
  let countryList = undefined;
  if (allowedCountries !== null) {
    const res = evaluateWorkTypePlace({
      location: job.location,
      description,
      workType: job.workType,
      allowedCountries,
    });
    countryList = res.countries;
    const allowedText = formatCountryNames(allowedCountries, 'or');
    if (res.status === 'fail') {
      const failCountries = res.countries.length > 0 ? res.countries : res.restrictedCountries;
      const reason = failCountries.length > 0
        ? `This job is ${typeWord} in ${formatCountryNames(failCountries, 'and')}, and the search profile accepts ${typeWord} jobs only in ${allowedText}.`
        : `This job is ${typeWord} outside ${allowedText}, and the search profile accepts ${typeWord} jobs only in ${allowedText}.`;
      return {
        dimension: 'workType',
        firm: true,
        conflict: false,
        status: 'fail',
        requested: wanted,
        observed: job.workType,
        countries: res.countries,
        assumptions: [],
        reason,
      };
    }
    if (res.status === 'unknown') {
      let reason;
      if (allowedCountries.length === 0) {
        reason = `This job is ${typeWord}, and the search profile has no allowed countries listed for ${typeWord} jobs; check the place with the user.`;
      } else if (res.countries.length === 0) {
        reason = job.workType === 'remote'
          ? `This job is ${typeWord}, and cv-apply cannot tell which country it is open to; the search profile accepts ${typeWord} jobs only in ${allowedText}, so check with the user whether people there can apply.`
          : `This job is ${typeWord}, and cv-apply cannot tell which country it is in; the search profile accepts ${typeWord} jobs only in ${allowedText}, so check the place with the user.`;
      } else if (
        res.countries.every((code) => allowedCountries.includes(code))
        && res.restrictedCountries.length > 0
        && !res.restrictedCountries.some((code) => allowedCountries.includes(code))
      ) {
        reason = `This ${typeWord} job is listed in ${formatCountryNames(res.countries, 'and')}, but its text asks for people in ${formatCountryNames(res.restrictedCountries, 'and')}; check it with the user.`;
      } else {
        reason = `This ${typeWord} job names several countries (${formatCountryNames(res.countries, 'and')}), and the search profile accepts ${typeWord} jobs only in ${allowedText}; check with the user which one it is.`;
      }
      countryUnknownCheck = {
        dimension: 'workType',
        firm: true,
        conflict: false,
        status: 'unknown',
        requested: wanted,
        observed: job.workType,
        countries: res.countries,
        assumptions: [],
        reason,
      };
    }
  }
  const allowedCities = workTypeCitiesFor(profile?.search, job.workType);
  if (allowedCities !== null) {
    const cityRes = evaluateWorkTypeCities({
      location: job.location,
      description,
      workType: job.workType,
      allowedCities,
    });
    const allowedCityText = joinList(allowedCities.map((c) => canonicalCityLabel(c) || c), 'or');
    if (cityRes.status === 'fail') {
      const cityList = joinList(cityRes.cities.map((c) => c.label), 'and');
      return {
        dimension: 'workType',
        firm: true,
        conflict: false,
        status: 'fail',
        requested: wanted,
        observed: job.workType,
        ...(countryList !== undefined ? { countries: countryList } : {}),
        cities: cityRes.cities.map((c) => c.label),
        assumptions: [],
        reason: `This job is ${typeWord} in ${cityList}, and the search profile accepts ${typeWord} jobs only in ${allowedCityText}.`,
      };
    }
    if (cityRes.status === 'unknown') {
      let reason;
      if (allowedCities.length === 0) {
        reason = `This job is ${typeWord}, and the search profile has no allowed cities listed for ${typeWord} jobs; check the city with the user.`;
      } else if (cityRes.cities.length === 0) {
        reason = `This job is ${typeWord}, and cv-apply cannot tell which city it is in; the search profile accepts ${typeWord} jobs only in ${allowedCityText}, so check the city with the user.`;
      } else if (cityRes.conflictCities.length > 0) {
        reason = `This ${typeWord} job is listed in ${joinList(cityRes.cities.map((c) => c.label), 'and')}, but its description mentions ${joinList(cityRes.conflictCities.map((c) => c.label), 'and')}; check with the user which city applies.`;
      } else {
        reason = `This ${typeWord} job names several cities (${joinList(cityRes.cities.map((c) => c.label), 'and')}), and the search profile accepts ${typeWord} jobs only in ${allowedCityText}; check with the user which one it is.`;
      }
      return {
        dimension: 'workType',
        firm: true,
        conflict: false,
        status: 'unknown',
        requested: wanted,
        observed: job.workType,
        ...(countryList !== undefined ? { countries: countryList } : {}),
        cities: cityRes.cities.map((c) => c.label),
        assumptions: [],
        reason,
      };
    }
  }
  const textConflict = detectWorkTypeTextConflict({ job, description });
  if (textConflict) {
    // A remote card whose text states hybrid or on-site work, in a place the profile
    // does not accept for that work type, is a skip rather than a question.
    for (const textType of textConflict.textWorkTypes) {
      if (!wanted.includes(textType)) continue;
      const typeText = WORK_TYPE_WORDS[textType] ?? textType;
      const placeCountries = workTypeCountriesFor(profile?.search, textType);
      const placeCities = workTypeCitiesFor(profile?.search, textType);
      let outside = null;
      if (placeCountries !== null && placeCountries.length > 0) {
        const res = evaluateWorkTypePlace({ location: job.location, description: null, workType: textType, allowedCountries: placeCountries });
        if (res.status === 'fail' && res.countries.length > 0) {
          outside = { where: formatCountryNames(res.countries, 'and'), allowed: formatCountryNames(placeCountries, 'or') };
        }
      }
      if (!outside && placeCities !== null && placeCities.length > 0) {
        const res = evaluateWorkTypeCities({ location: job.location, description: null, workType: textType, allowedCities: placeCities });
        if (res.status === 'fail' && res.cities.length > 0) {
          outside = {
            where: joinList(res.cities.map((c) => c.label), 'and'),
            allowed: joinList(placeCities.map((c) => canonicalCityLabel(c) || c), 'or'),
          };
        }
      }
      if (outside) {
        return {
          dimension: 'workType',
          firm: true,
          conflict: false,
          status: 'fail',
          requested: wanted,
          observed: job.workType,
          textWorkTypes: textConflict.textWorkTypes,
          textEvidence: textConflict.statement,
          assumptions: [],
          reason: `This job card says remote, but its text states ${typeText} work ("${textConflict.statement}") in ${outside.where}, and the search profile accepts ${typeText} jobs only in ${outside.allowed}.`,
        };
      }
    }
    return {
      dimension: 'workType',
      firm: true,
      conflict: false,
      status: 'unknown',
      requested: wanted,
      observed: job.workType,
      textWorkTypes: textConflict.textWorkTypes,
      textEvidence: textConflict.statement,
      ...(countryList !== undefined ? { countries: countryList } : {}),
      assumptions: [],
      reason: textConflict.reason,
    };
  }
  if (countryUnknownCheck) return countryUnknownCheck;
  return {
    dimension: 'workType',
    firm: true,
    conflict: false,
    status: 'pass',
    requested: wanted,
    observed: job.workType,
    ...(countryList !== undefined ? { countries: countryList } : {}),
    assumptions: [],
    reason: null,
  };
}

export function evaluateFirmLimits({
  job,
  profile,
  description = null,
  priorities = null,
  applicantLocation = null,
  now = new Date().toISOString(),
  timeZone = 'UTC',
  allowUnknownWorkType = false,
  allowFirmLimits = false,
  site = null,
}) {
  const limits = normalizeFirmLimits(profile);
  const exchangeRates = Array.isArray(priorities?.exchangeRates) ? priorities.exchangeRates : [];

  const salaryCheck = limits.salary
    ? evaluateSalaryLimit({ job, profile, description, exchangeRates })
    : { dimension: 'salary', firm: false, status: 'not-set', requested: profile?.search?.minSalary ?? null, observed: null, assumptions: [], reason: null };

  let countryCheck;
  if (limits.country) {
    const res = evaluateCountryEligibility({ location: job?.location, description, allowedCountries: limits.countries });
    countryCheck = {
      dimension: 'country',
      firm: true,
      status: res.status,
      requested: limits.countries,
      observed: res.observedCountries,
      observedRegions: res.observedRegions,
      restrictedCountries: res.restrictedCountries,
      assumptions: res.assumptions,
      reason: res.reason,
    };
  } else {
    countryCheck = {
      dimension: 'country',
      firm: false,
      status: 'not-set',
      requested: resolveProfileCountries(profile),
      observed: null,
      assumptions: [],
      reason: null,
    };
  }

  const seniorityCheck = limits.seniority
    ? evaluateSeniorityLimit({ job, profile, description })
    : { dimension: 'seniority', firm: false, status: 'not-set', requested: profile?.search?.seniority ?? [], observed: null, assumptions: [], reason: null };

  const postedWithinCheck = limits.postedWithin
    ? evaluatePostedWithinLimit({ job, profile, now, timeZone })
    : { dimension: 'postedWithin', firm: false, status: 'not-set', requested: profile?.search?.postedWithin ?? null, observed: null, assumptions: [], reason: null };

  const workTypeCheck = evaluateWorkTypeLimit(job, profile, limits, { description });
  const levelCheck = evaluateExcludedLevels({ job, profile, description });
  const workRightsCheck = evaluateWorkRightLimit({ job, profile, description });
  const presenceCheck = evaluatePresenceLimit({ job, profile, description, applicantLocation, workRightsCheck });
  const jobRulesCheck = evaluatePayAndContractRules({ job, description, priorities, parseSalary: parseSalaryText, site });

  const checks = {
    salary: salaryCheck,
    country: countryCheck,
    seniority: seniorityCheck,
    workType: workTypeCheck,
    postedWithin: postedWithinCheck,
    level: levelCheck,
    workRights: workRightsCheck,
    presence: presenceCheck,
    jobRules: jobRulesCheck,
  };

  const otherChecks = [salaryCheck, countryCheck, seniorityCheck, postedWithinCheck];
  const allChecks = [salaryCheck, countryCheck, seniorityCheck, workTypeCheck, postedWithinCheck, levelCheck, workRightsCheck, presenceCheck, jobRulesCheck];

  const failures = allChecks.filter((c) => c.firm && c.status === 'fail');
  const unknowns = allChecks.filter((c) => c.firm && c.status === 'unknown');
  const nonWorkTypeBlocking = [
    ...otherChecks.filter((c) => c.firm && (c.status === 'fail' || c.status === 'unknown')),
    ...(levelCheck.firm && levelCheck.status === 'fail' ? [levelCheck] : []),
    ...(workRightsCheck.firm && workRightsCheck.status === 'fail' ? [workRightsCheck] : []),
    ...(presenceCheck.firm && presenceCheck.status === 'fail' ? [presenceCheck] : []),
    ...(jobRulesCheck.firm && jobRulesCheck.status === 'fail' ? [jobRulesCheck] : []),
  ];

  const legacyUnknownWorkType = workTypeCheck.firm
    && workTypeCheck.status === 'unknown'
    && workTypeCheck.observed === null
    && allowUnknownWorkType
    && !limits.workTypeExplicit;
  const workTypeBlocks = workTypeCheck.firm
    && (workTypeCheck.status === 'fail' || (workTypeCheck.status === 'unknown' && workTypeCheck.observed === null && !legacyUnknownWorkType));

  const assumptions = [...new Set(allChecks.filter((c) => c.firm).flatMap((c) => c.assumptions ?? []))];

  const conflictBlocked = job?.workTypeConflict === true;
  const overridden = Boolean(allowFirmLimits && !conflictBlocked && (nonWorkTypeBlocking.length > 0 || workTypeBlocks));
  const ok = !conflictBlocked && (allowFirmLimits ? true : (nonWorkTypeBlocking.length === 0 && !workTypeBlocks));

  const warnings = [];
  const reviewWarnings = [];
  const overrideWarn = workTypeOverrideWarning(job);
  if (overrideWarn) warnings.push(overrideWarn);
  if (overridden) {
    for (const item of nonWorkTypeBlocking) {
      warnings.push(`Continuing past firm ${item.dimension} limit: ${item.reason}`);
    }
    if (workTypeBlocks) {
      warnings.push(`Continuing past firm work type limit: ${workTypeCheck.reason}`);
    }
  }
  if (legacyUnknownWorkType) {
    const wanted = (profile?.search?.workTypes ?? []).map((type) => WORK_TYPE_WORDS[type] ?? type).join(' or ');
    warnings.push(`The search profile wants ${wanted} jobs, and this job's work type is not saved; check the job page before applying.`);
  }
  if (workTypeCheck.firm && workTypeCheck.status === 'unknown' && workTypeCheck.observed !== null && workTypeCheck.reason) {
    const msg = `Check with the user: ${workTypeCheck.reason}`;
    reviewWarnings.push(msg);
    warnings.push(msg);
  }
  if (levelCheck.firm && levelCheck.status === 'unknown' && levelCheck.reason) {
    const msg = `Check with the user: ${levelCheck.reason}`;
    reviewWarnings.push(msg);
    warnings.push(msg);
  }
  if (workRightsCheck.firm && workRightsCheck.status === 'unknown' && workRightsCheck.reason) {
    const msg = `Check with the user: ${workRightsCheck.reason}`;
    reviewWarnings.push(msg);
    warnings.push(msg);
  }
  if (presenceCheck.firm && presenceCheck.status === 'unknown' && presenceCheck.reason) {
    const msg = `Check with the user: ${presenceCheck.reason}`;
    reviewWarnings.push(msg);
    warnings.push(msg);
  }
  if (jobRulesCheck.firm && jobRulesCheck.status === 'unknown') {
    const ruleReasons = Array.isArray(jobRulesCheck.unknowns) && jobRulesCheck.unknowns.length > 0
      ? jobRulesCheck.unknowns.map((item) => item.reason).filter(Boolean)
      : (jobRulesCheck.reason ? [jobRulesCheck.reason] : []);
    for (const r of ruleReasons) {
      const msg = `Check with the user: ${r}`;
      reviewWarnings.push(msg);
      warnings.push(msg);
    }
  }
  for (const assumption of assumptions) {
    warnings.push(`Assumption: ${assumption}`);
  }

  return {
    active: allChecks.some((c) => c.firm),
    limits,
    checks,
    failures,
    unknowns,
    nonWorkTypeBlocking,
    hasFailure: failures.length > 0,
    hasUnknown: unknowns.length > 0,
    assumptions,
    overridden,
    ok,
    warnings,
    reviewWarnings,
  };
}

export function hasSearchRules(profile) {
  const wtc = profile?.search?.workTypeCountries;
  const hasWorkTypeCountries = Boolean(wtc && typeof wtc === 'object' && !Array.isArray(wtc) && Object.keys(wtc).length > 0);
  const wtCities = profile?.search?.workTypeCities;
  const hasWorkTypeCities = Boolean(wtCities && typeof wtCities === 'object' && !Array.isArray(wtCities) && Object.keys(wtCities).length > 0);
  const hasExcludedLevels = Array.isArray(profile?.search?.excludedLevels) && profile.search.excludedLevels.length > 0;
  const hasWorkRightCountries = Array.isArray(profile?.search?.workRightCountries) && profile.search.workRightCountries.length > 0;
  return hasWorkTypeCountries || hasWorkTypeCities || hasExcludedLevels || hasWorkRightCountries;
}

export function searchRuleIssue(job, profile, { description = null, priorities = null, site = null } = {}) {
  const profileRulesActive = hasSearchRules(profile);
  const priorityRulesActive = hasPriorityRules(priorities);
  if (!profileRulesActive && !priorityRulesActive) return null;
  const cleanJob = job?.workTypeConflict ? { ...job, workTypeConflict: false } : job;
  const reasons = [];
  if (profileRulesActive) {
    const workTypeCheck = evaluateWorkTypeLimit(cleanJob, profile, normalizeFirmLimits(profile), { description });
    const levelCheck = evaluateExcludedLevels({ job: cleanJob, profile, description });
    const workRightsCheck = evaluateWorkRightLimit({ job: cleanJob, profile, description });
    const presenceCheck = evaluatePresenceLimit({ job: cleanJob, profile, description, workRightsCheck });
    for (const check of [workTypeCheck, levelCheck, workRightsCheck, presenceCheck]) {
      if (check.status === 'fail' && check.reason) reasons.push(check.reason);
    }
  }
  if (priorityRulesActive) {
    const jobRulesCheck = evaluatePayAndContractRules({ job: cleanJob, description, priorities, parseSalary: parseSalaryText, site });
    if (jobRulesCheck.status === 'fail' && jobRulesCheck.reason) reasons.push(jobRulesCheck.reason);
  }
  return reasons.length > 0 ? reasons.join(' ') : null;
}

export function jobRuleIssue(job, profiles, { description = null, priorities = null, site = null } = {}) {
  const list = Array.isArray(profiles) ? profiles : [];
  if (job?.selectedProfileId) {
    const selected = list.find((item) => item && item.id === job.selectedProfileId);
    if (selected) return searchRuleIssue(job, selected, { description, priorities, site });
  }
  const ids = Array.isArray(job?.profileIds) ? job.profileIds : [];
  const matched = ids.map((id) => list.find((item) => item && item.id === id)).filter(Boolean);
  if (matched.length === 0) {
    if (!hasPriorityRules(priorities)) return null;
    const cleanJob = job?.workTypeConflict ? { ...job, workTypeConflict: false } : job;
    const jobRulesCheck = evaluatePayAndContractRules({ job: cleanJob, description, priorities, parseSalary: parseSalaryText, site });
    return jobRulesCheck.status === 'fail' && jobRulesCheck.reason ? jobRulesCheck.reason : null;
  }
  const issues = matched.map((profile) => searchRuleIssue(job, profile, { description, priorities, site }));
  return issues.every((issue) => issue !== null) ? issues[0] : null;
}

export function decidedRuleIssue(job, decision, profiles, { description = null, priorities = null, site = null } = {}) {
  const list = Array.isArray(profiles) ? profiles : [];
  const profile = decision?.profileId
    ? list.find((item) => item && item.id === decision.profileId)
    : decision?.cvId
      ? list.find((item) => item && item.cvId === decision.cvId)
      : null;
  return profile ? searchRuleIssue(job, profile, { description, priorities, site }) : jobRuleIssue(job, list, { description, priorities, site });
}

export function cardEligibleForFallback(card, profile, { blocklist = [], now = new Date().toISOString(), timeZone = 'UTC' } = {}) {
  const companyNorm = foldForMatch(card?.company ?? '');
  if (companyNorm && Array.isArray(blocklist)) {
    for (const blocked of blocklist) {
      const blockedNorm = foldForMatch(blocked);
      if (blockedNorm && blockedNorm === companyNorm) return false;
    }
  }
  const evaluation = evaluateFirmLimits({ job: card, profile, now, timeZone });
  return !evaluation.hasFailure;
}
