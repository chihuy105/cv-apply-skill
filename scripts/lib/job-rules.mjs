import { cleanText } from './jobs.mjs';
import { locationCountries } from './location.mjs';

const CONTRACT_UNIT_MONTHS = Object.freeze({
  day: 1 / 30,
  ngay: 1 / 30,
  week: 7 / 30,
  tuan: 7 / 30,
  month: 1,
  thang: 1,
  year: 12,
  nam: 12,
});

function foldPlain(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

export function hasPriorityRules(priorities) {
  return Boolean(Array.isArray(priorities?.rules) && priorities.rules.length > 0);
}

function toMonths(value, unitRaw) {
  const lower = unitRaw.toLowerCase().replace(/s$/, '');
  const mult = CONTRACT_UNIT_MONTHS[lower];
  if (!mult || !Number.isFinite(value) || value <= 0) return null;
  return Number((value * mult).toFixed(4));
}

function stripContractNoise(plainLine) {
  return plainLine
    .replace(/\b(?:\d+(?:\.\d+)?(?:\s*[-–—~]\s*\d+(?:\.\d+)?)?\s*\+?\s*(?:years?|yrs?|months?|mos?|weeks?|days?|nam|thang|tuan|ngay)\s+(?:of\s+)?(?:\w+\s+){0,2}(?:experience|exp|kinh\s+nghiem))\b/g, ' ')
    .replace(/\b(?:probation|thu\s+viec|trial\s+period|notice\s+period|bao\s+truoc|maternity|parental|paternity|thai\s+san|nghi\s+phep|warranty|bao\s+hanh)\b[^.;\n]*/g, ' ')
    .replace(/\b(?:12th|13th|14th)\s*months?\b|\b(?:12|13|14)(?:th)?\s*months?\s+(?:salary|bonus|pay)\b/g, ' ')
    .replace(/\bwithin\s+\d+(?:\.\d+)?\s+(?:days?|weeks?|months?|years?|ngay|tuan|thang|nam)\b/g, ' ');
}

function parseDurationSpan(text) {
  const rangeMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:-|–|—|~|\bto\b|\bden\b|\btoi\b)\s*(\d+(?:\.\d+)?)\s+(days?|weeks?|months?|years?|ngay|tuan|thang|nam)\b/i);
  if (rangeMatch) {
    const min = toMonths(Number(rangeMatch[1]), rangeMatch[3]);
    const max = toMonths(Number(rangeMatch[2]), rangeMatch[3]);
    if (min !== null && max !== null && min <= max) return { minMonths: min, maxMonths: max };
  }
  const singleMatch = text.match(/(\d+(?:\.\d+)?)[-\s]+(days?|weeks?|months?|years?|ngay|tuan|thang|nam)\b/i);
  if (singleMatch) {
    const months = toMonths(Number(singleMatch[1]), singleMatch[2]);
    if (months !== null) return { minMonths: months, maxMonths: months };
  }
  return null;
}

const CONTRACT_LABEL_RE = /^(?:[-*•]\s*)?(?:contract\s*length|contract\s*duration|contract\s*term|duration|term|thoi\s+han\s+hop\s+dong|hop\s+dong)\s*:\s*(.+)$/i;
const CONTRACT_INLINE_BEFORE_RE = /(?:(\d+(?:\.\d+)?)\s*(?:-|–|—|~|\bto\b|\bden\b|\btoi\b)\s*)?(\d+(?:\.\d+)?)[-\s]+(days?|weeks?|months?|years?)[-\s]+(?:(?:initial|fixed[-\s]*term|renewable|extendable|short[-\s]*term|long[-\s]*term|freelance|contractor|contract|consulting|remote|hybrid|onsite|on[-\s]?site)\s+)*(?:contract|fixed[-\s]*term|freelance|engagement|assignment|project)\b/gi;
const CONTRACT_INLINE_AFTER_RE = /\b(?:contract|engagement|assignment|project)\s+(?:of|for|duration|length)\s+(?:(\d+(?:\.\d+)?)\s*(?:-|–|—|~|\bto\b)\s*)?(\d+(?:\.\d+)?)\s+(days?|weeks?|months?|years?)\b/gi;
const CONTRACT_VI_RE = /\b(?:hop\s+dong(?:\s+keo\s+dai)?|du\s+an|freelance)\s+(?:tu\s+)?(?:(\d+(?:\.\d+)?)\s*(?:-|–|—|~|\bden\b|\btoi\b)\s*)?(\d+(?:\.\d+)?)\s+(ngay|tuan|thang|nam)\b/gi;

function collectContractCandidates(rawText, candidates) {
  if (typeof rawText !== 'string' || !rawText.trim()) return;
  for (const rawLine of rawText.split(/\r?\n|(?<=[.;!])\s+/)) {
    const plain = foldPlain(cleanText(rawLine));
    if (!plain) continue;

    const labeled = plain.match(CONTRACT_LABEL_RE);
    if (labeled && !/\b(?:interview|call|process|probation|thu\s+viec)\b/.test(plain)) {
      const cleanedVal = stripContractNoise(labeled[1]);
      const span = parseDurationSpan(cleanedVal);
      if (span) {
        candidates.set(`${span.minMonths}|${span.maxMonths}`, span);
        continue;
      }
    }

    const cleaned = stripContractNoise(plain);
    for (const pat of [CONTRACT_INLINE_BEFORE_RE, CONTRACT_INLINE_AFTER_RE, CONTRACT_VI_RE]) {
      pat.lastIndex = 0;
      for (const m of cleaned.matchAll(pat)) {
        const left = m[1] ? Number(m[1]) : null;
        const right = Number(m[2]);
        const unit = m[3];
        const minMonths = toMonths(left ?? right, unit);
        const maxMonths = toMonths(right, unit);
        if (minMonths !== null && maxMonths !== null && minMonths <= maxMonths) {
          candidates.set(`${minMonths}|${maxMonths}`, { minMonths, maxMonths });
        }
      }
    }
  }
}

export function extractContractLength({ job, description = null } = {}) {
  if (typeof job?.contractLengthMonths === 'number' && Number.isFinite(job.contractLengthMonths) && job.contractLengthMonths > 0) {
    return { status: 'known', minMonths: job.contractLengthMonths, maxMonths: job.contractLengthMonths, uncertainty: null };
  }
  const structured = job?.contractLength;
  if (typeof structured === 'number' && Number.isFinite(structured) && structured > 0) {
    return { status: 'known', minMonths: structured, maxMonths: structured, uncertainty: null };
  }
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    if (typeof structured.minMonths === 'number' && Number.isFinite(structured.minMonths) && structured.minMonths > 0) {
      const maxMonths = typeof structured.maxMonths === 'number' && Number.isFinite(structured.maxMonths) && structured.maxMonths >= structured.minMonths
        ? structured.maxMonths
        : structured.minMonths;
      return { status: 'known', minMonths: structured.minMonths, maxMonths, uncertainty: null };
    }
    if (typeof structured.value === 'number' && typeof structured.unit === 'string') {
      const months = toMonths(structured.value, structured.unit);
      if (months !== null) return { status: 'known', minMonths: months, maxMonths: months, uncertainty: null };
    }
  }
  if (typeof structured === 'string' && structured.trim()) {
    const span = parseDurationSpan(foldPlain(structured));
    if (span) return { status: 'known', ...span, uncertainty: null };
  }

  const candidates = new Map();
  collectContractCandidates(job?.title, candidates);
  collectContractCandidates(description, candidates);

  if (candidates.size === 0) {
    return { status: 'unknown', minMonths: null, maxMonths: null, uncertainty: null };
  }
  if (candidates.size > 1) {
    return {
      status: 'ambiguous',
      minMonths: null,
      maxMonths: null,
      uncertainty: 'Posting lists multiple conflicting contract lengths.',
    };
  }
  const [only] = candidates.values();
  return { status: 'known', minMonths: only.minMonths, maxMonths: only.maxMonths, uncertainty: null };
}

const EMPLOYMENT_LABEL_RE = /^(?:[-*•]\s*)?(?:employment\s*type|job\s*type|contract\s*type|work\s*arrangement|loai\s+hinh(?:\s+(?:cong\s+viec|lam\s+viec|hop\s+dong))?|hinh\s+thuc(?:\s+lam\s+viec)?)\s*:\s*(.+)$/i;
const ALT_EMPLOYMENT_RE = /\b(?:full[\s-]*time|part[\s-]*time|freelance|fixed[\s-]*term(?:\s+contract)?|contract(?:or)?)\b\s*(?:\bor\b|\/)\s*\b(?:full[\s-]*time|part[\s-]*time|freelance|fixed[\s-]*term(?:\s+contract)?|contract(?:or)?)\b/i;

function stripEmploymentNoise(plainLine) {
  return plainLine
    .replace(/\b(?:smart|api|data|service|client|customer|vendor|sales|procurement|legal)\s+contracts?\b/g, ' ')
    .replace(/\bcontracts?\s+(?:testing|management|administration|review|negotiation|law)\b/g, ' ')
    .replace(/\bsign(?:ing)?\s+(?:a|the)\s+contract\b/g, ' ')
    .replace(/\b\d+\s*\+?\s*(?:years?|yrs?|months?|mos?)\s+(?:of\s+)?(?:full[\s-]*time|part[\s-]*time|freelance)\s+(?:experience|exp)\b/g, ' ')
    .replace(/\b(?:full[\s-]*time|part[\s-]*time)\s+(?:student|students|studies|education|dedication)\b/g, ' ')
    .replace(/\b(?:worked|working|collaborat\w*)\s+with\s+freelance(?:rs?)?\b/g, ' ')
    .replace(/\bfreelance\s+(?:platform|marketplace|experience|background)\b/g, ' ');
}

function scanEmploymentText(rawText, { isLoose = false } = {}) {
  const hits = {
    'full-time': false,
    freelance: false,
    'fixed-term-contract': false,
    'part-time': false,
    freelanceContractPhrase: false,
    alternative: false,
  };
  if (typeof rawText !== 'string' || !rawText.trim()) return hits;

  const lines = rawText.split(/\r?\n|(?<=[.;!])\s+/);
  for (const rawLine of lines) {
    const plain = foldPlain(cleanText(rawLine));
    if (!plain) continue;

    const labeled = plain.match(EMPLOYMENT_LABEL_RE);
    const lineLoose = isLoose || Boolean(labeled);
    const target = stripEmploymentNoise(labeled ? labeled[1] : plain);
    if (!target.trim()) continue;

    const hasAlternative = ALT_EMPLOYMENT_RE.test(target);
    if (hasAlternative) {
      hits.alternative = true;
    }

    const standalone = /^(?:[-*•]\s*)?(full[\s-]*time|part[\s-]*time|freelance(?:r)?(?:\s*\([^)]*\)|\s*[-–—]\s*.*)?|fixed[\s-]*term(?:\s+contract)?|contract(?:or)?|permanent|toan\s+thoi\s+gian|ban\s+thoi\s+gian|cong\s+tac\s+vien|hop\s+dong\s+co\s+thoi\s+han)$/.test(target.trim());
    const allowBare = lineLoose || standalone || hasAlternative;

    if (/\bfreelance\s+contract\b|\b\d+[-\s]+(?:day|week|month|year)s?[-\s]+freelance(?:\s+contract)?\b/.test(target)) {
      hits.freelanceContractPhrase = true;
    }

    if (
      (allowBare && /\b(?:full[\s-]*time|permanent|toan\s+thoi\s+gian)\b/.test(target))
      || /\b(?:full[\s-]*time\s+(?:role|position|job|employment|opportunity|employee|staff|developer|engineer|basis|work|contract|hire)|full[\s-]*time[\s,/-]+permanent|work(?:ing)?\s+full[\s-]*time|permanent[\s,/-]+full[\s-]*time|permanent\s+(?:role|position|job|employment|employee|staff|contract|developer|engineer|opportunity|hire|basis)|indefinite(?:\s+term)?\s+contract|toan\s+thoi\s+gian|nhan\s+vien\s+chinh\s+thuc|hop\s+dong\s+khong\s+xac\s+dinh(?:\s+thoi\s+han)?)\b/.test(target)
    ) {
      hits['full-time'] = true;
    }

    if (
      (allowBare && /\b(?:freelance(?:r)?|independent\s+contractor|cong\s+tac\s+vien)\b/.test(target))
      || /\b(?:freelance(?:r)?\s+(?:role|position|job|contract|engagement|project|assignment|arrangement|basis|work|developer|engineer|specialist|consultant)|(?:looking\s+for|seeking|hiring)\s+(?:a\s+)?freelancers?|as\s+a\s+freelancer|\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?[-\s]+freelance(?:r)?|independent\s+contractor|cong\s+tac\s+vien|lam\s+viec\s+freelance)\b/.test(target)
      || /\bfreelance(?:r)?\s*(?:\([^)]*(?:\b\d|\b(?:day|week|month|year)s?\b|\bcontract\b|\bfixed[\s-]*term\b|\bpart[\s-]*time\b)[^)]*\)|[-–—]\s*(?:\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?|\bfixed[\s-]*term\b|\bcontract\b))/.test(target)
    ) {
      hits.freelance = true;
    }

    const targetForContract = target.replace(/\b(?:permanent|indefinite(?:\s+term)?)\s+contracts?\b/g, ' ');
    if (
      (allowBare && /\b(?:fixed[\s-]*term(?:\s+contract)?|contract(?:or)?|hop\s+dong\s+co\s+thoi\s+han)\b/.test(targetForContract))
      || /\b(?:fixed[\s-]*term(?:\s+contract)?|short[\s-]*term\s+contract|contract[\s-]*to[\s-]*hire|contract\s+(?:role|position|engagement|basis|assignment|job|developer|engineer|employment)|hop\s+dong\s+co\s+thoi\s+han)\b/.test(targetForContract)
      || /\b\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?[-\s]+(?:(?:initial|fixed[-\s]*term|renewable|short[-\s]*term|remote|hybrid|onsite|on[-\s]?site)\s+)*contract\b/.test(targetForContract)
      || /\bcontract\s+(?:of|for)\s+\d+(?:\.\d+)?\s+(?:days?|weeks?|months?|years?)\b/.test(targetForContract)
      || /\bhop\s+dong(?:\s+keo\s+dai)?\s+\d+(?:\.\d+)?\s+(?:ngay|tuan|thang|nam)\b/.test(targetForContract)
    ) {
      hits['fixed-term-contract'] = true;
    }

    if (
      (allowBare && /\b(?:part[\s-]*time|ban\s+thoi\s+gian)\b/.test(target))
      || /\b(?:part[\s-]*time\s+(?:role|position|job|employment|basis|work|developer|engineer)|work(?:ing)?\s+part[\s-]*time|ban\s+thoi\s+gian)\b/.test(target)
    ) {
      hits['part-time'] = true;
    }
  }
  return hits;
}

export function extractJobEmploymentType({ job, description = null } = {}) {
  const structuredCandidates = [job?.employmentType, job?.contractType, job?.jobType]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n');

  const combinedHits = {
    'full-time': false,
    freelance: false,
    'fixed-term-contract': false,
    'part-time': false,
    freelanceContractPhrase: false,
    alternative: false,
  };
  const mergeHits = (src) => {
    for (const key of Object.keys(combinedHits)) {
      if (src[key]) combinedHits[key] = true;
    }
  };

  if (structuredCandidates) {
    mergeHits(scanEmploymentText(structuredCandidates, { isLoose: true }));
  } else {
    mergeHits(scanEmploymentText(job?.title, { isLoose: true }));
    mergeHits(scanEmploymentText(description, { isLoose: false }));
  }

  const matched = ['full-time', 'freelance', 'fixed-term-contract', 'part-time'].filter((t) => combinedHits[t]);
  if (matched.length === 0) {
    const contract = extractContractLength({ job, description });
    if (contract.status === 'known') {
      return { status: 'known', types: ['fixed-term-contract'], primary: 'fixed-term-contract' };
    }
    return { status: 'unknown', types: [], primary: null };
  }

  if (matched.length === 1) {
    if (matched[0] === 'freelance') {
      const contract = extractContractLength({ job, description });
      if (contract.status === 'known') {
        return { status: 'known', types: ['freelance', 'fixed-term-contract'], primary: 'freelance' };
      }
    }
    return { status: 'known', types: matched, primary: matched[0] };
  }

  if (
    !combinedHits.alternative
    && combinedHits.freelance
    && combinedHits['fixed-term-contract']
    && !combinedHits['full-time']
  ) {
    return {
      status: 'known',
      types: combinedHits['part-time'] ? ['freelance', 'fixed-term-contract', 'part-time'] : ['freelance', 'fixed-term-contract'],
      primary: 'freelance',
    };
  }

  if (
    !combinedHits.alternative
    && combinedHits['full-time']
    && combinedHits['fixed-term-contract']
    && !combinedHits.freelance
    && !combinedHits['part-time']
  ) {
    return { status: 'known', types: ['fixed-term-contract'], primary: 'fixed-term-contract' };
  }

  if (
    !combinedHits.alternative
    && combinedHits.freelance
    && combinedHits['part-time']
    && !combinedHits['full-time']
    && !combinedHits['fixed-term-contract']
  ) {
    const contract = extractContractLength({ job, description });
    return {
      status: 'known',
      types: contract.status === 'known' ? ['freelance', 'fixed-term-contract', 'part-time'] : ['freelance', 'part-time'],
      primary: 'freelance',
    };
  }

  return { status: 'ambiguous', types: matched, primary: null };
}

export function convertCurrencyAmount(amount, fromCurrency, toCurrency, exchangeRates = []) {
  if (fromCurrency === toCurrency) {
    return { ok: true, amount, factor: 1, assumption: null };
  }
  const rates = Array.isArray(exchangeRates) ? exchangeRates : [];
  for (const entry of rates) {
    if (!entry || typeof entry.rate !== 'number' || entry.rate <= 0) continue;
    if (entry.from === fromCurrency && entry.to === toCurrency) {
      return {
        ok: true,
        amount: amount * entry.rate,
        factor: entry.rate,
        assumption: `Converted ${fromCurrency} to ${toCurrency} using saved rate 1 ${fromCurrency} = ${entry.rate} ${toCurrency} (as of ${entry.asOf}).`,
      };
    }
    if (entry.from === toCurrency && entry.to === fromCurrency) {
      return {
        ok: true,
        amount: amount / entry.rate,
        factor: 1 / entry.rate,
        assumption: `Converted ${fromCurrency} to ${toCurrency} using saved rate 1 ${toCurrency} = ${entry.rate} ${fromCurrency} (as of ${entry.asOf}).`,
      };
    }
  }
  return { ok: false, amount: null, factor: null, assumption: null };
}

function formatMoney(amount, currency, period) {
  const num = Number.isInteger(amount) ? amount.toLocaleString('en-US') : Number(amount.toFixed(2)).toLocaleString('en-US');
  return `${num} ${currency}/${period}`;
}

function compareOp(val, op, target) {
  if (op === '<') return val < target;
  if (op === '<=') return val <= target;
  if (op === '>') return val > target;
  if (op === '>=') return val >= target;
  if (op === '=') return Math.abs(val - target) < 1e-6;
  return false;
}

function evaluateMatchers(rule, { workType, employment, contractLength }) {
  const unknownFacts = [];

  if (rule.matchWork) {
    if (workType === 'conflict' || !workType) {
      unknownFacts.push('work type');
    } else if (!rule.matchWork.includes(workType)) {
      return { state: 'no-match', unknownFacts: [] };
    }
  }

  if (rule.matchEmployment) {
    if (employment.status === 'unknown') {
      return { state: 'no-match', unknownFacts: [] };
    }
    if (employment.status === 'known') {
      if (!employment.types.some((t) => rule.matchEmployment.includes(t))) {
        return { state: 'no-match', unknownFacts: [] };
      }
    } else {
      const allMatch = employment.types.every((t) => rule.matchEmployment.includes(t));
      const anyMatch = employment.types.some((t) => rule.matchEmployment.includes(t));
      if (!anyMatch) return { state: 'no-match', unknownFacts: [] };
      if (!allMatch) unknownFacts.push('employment type');
    }
  }

  if (rule.matchContract) {
    if (contractLength.status === 'unknown') {
      if (
        employment.status === 'known'
        && employment.types.includes('full-time')
        && !employment.types.includes('fixed-term-contract')
      ) {
        return { state: 'no-match', unknownFacts: [] };
      }
      unknownFacts.push('contract length');
    } else if (contractLength.status !== 'known') {
      unknownFacts.push('contract length');
    } else {
      const minOk = compareOp(contractLength.minMonths, rule.matchContract.op, rule.matchContract.months);
      const maxOk = compareOp(contractLength.maxMonths, rule.matchContract.op, rule.matchContract.months);
      if (!minOk && !maxOk) return { state: 'no-match', unknownFacts: [] };
      if (!minOk || !maxOk) unknownFacts.push('contract length');
    }
  }

  return {
    state: unknownFacts.length > 0 ? 'unknown' : 'match',
    unknownFacts,
  };
}

function evaluateMinPayRequirement(rule, minPay, salary, exchangeRates, assumptions) {
  const reqLabel = `${minPay.comparator} ${formatMoney(minPay.amount, minPay.currency, minPay.period)}${minPay.basis ? ` ${minPay.basis}` : ''}`;

  if (salary.status === 'none') {
    if (minPay.noPay === 'pick') return { status: 'pass', reason: null };
    return { status: 'unknown', reason: `Rule "${rule.id}": job does not list pay to verify minimum (${reqLabel}).` };
  }
  if (salary.status === 'negotiable') {
    if (minPay.noPay === 'pick') return { status: 'pass', reason: null };
    return { status: 'unknown', reason: `Rule "${rule.id}": job lists pay as negotiable rather than an amount to verify minimum (${reqLabel}).` };
  }
  if (salary.status === 'ambiguous') {
    return { status: 'unknown', reason: `Rule "${rule.id}": ${salary.uncertainty ?? `job pay could not be parsed unambiguously for minimum (${reqLabel}).`}` };
  }

  for (const item of salary.assumptions ?? []) {
    assumptions.push(item);
  }

  const conv = convertCurrencyAmount(1, salary.currency, minPay.currency, exchangeRates);
  if (!conv.ok) {
    return {
      status: 'unknown',
      reason: `Rule "${rule.id}": job lists pay in ${salary.currency} while rule requires ${minPay.currency}; no saved exchange rate.`,
    };
  }
  if (conv.assumption) assumptions.push(conv.assumption);

  if (minPay.basis === 'gross' || minPay.basis === 'net') {
    if (salary.basis && salary.basis !== minPay.basis) {
      return { status: 'unknown', reason: `Rule "${rule.id}": job lists ${salary.basis} pay while rule requires ${minPay.basis}.` };
    }
    if (!salary.basis) {
      return { status: 'unknown', reason: `Rule "${rule.id}": job pay does not state gross or net while rule requires ${minPay.basis}.` };
    }
  } else if (salary.basis) {
    assumptions.push(`Rule "${rule.id}" does not specify gross or net; compared directly against stated ${salary.basis} pay.`);
  }

  if (!salary.period) {
    return { status: 'unknown', reason: `Rule "${rule.id}": job pay does not state whether it is per month, year, or hour.` };
  }

  let periodFactor = 1;
  if (salary.period !== minPay.period) {
    if (salary.period === 'year' && minPay.period === 'month') {
      periodFactor = 1 / 12;
      assumptions.push('Converted yearly salary to monthly using 12 months/year (no 13th-month bonus assumed).');
    } else if (salary.period === 'month' && minPay.period === 'year') {
      periodFactor = 12;
      assumptions.push('Converted monthly salary to yearly using 12 months/year (no 13th-month bonus assumed).');
    } else {
      return { status: 'unknown', reason: `Rule "${rule.id}": cannot compare ${salary.period}ly pay against ${minPay.period}ly minimum without assuming hours.` };
    }
  }

  const totalFactor = conv.factor * periodFactor;
  const low = salary.min !== null ? salary.min * totalFactor : null;
  const high = salary.max !== null ? salary.max * totalFactor : null;
  const meets = (val) => (minPay.comparator === '>' ? val > minPay.amount : val >= minPay.amount);

  if (salary.qualifier === 'range' && low !== null && high !== null) {
    const bound = minPay.rangeEnd === 'bottom' ? low : high;
    if (meets(bound)) return { status: 'pass', reason: null };
    return {
      status: 'fail',
      reason: `Rule "${rule.id}": job pay (${formatMoney(bound, minPay.currency, minPay.period)} at ${minPay.rangeEnd} of range) does not meet ${reqLabel}.`,
    };
  }

  if (salary.qualifier === 'exact' && high !== null) {
    if (meets(high)) return { status: 'pass', reason: null };
    return {
      status: 'fail',
      reason: `Rule "${rule.id}": job pay (${formatMoney(high, minPay.currency, minPay.period)}) does not meet ${reqLabel}.`,
    };
  }

  if (salary.qualifier === 'up-to' && high !== null) {
    if (!meets(high)) {
      return {
        status: 'fail',
        reason: `Rule "${rule.id}": job pays at most ${formatMoney(high, minPay.currency, minPay.period)}, below ${reqLabel}.`,
      };
    }
    if (minPay.rangeEnd === 'top') return { status: 'pass', reason: null };
    return {
      status: 'unknown',
      reason: `Rule "${rule.id}": job states pay up to ${formatMoney(high, minPay.currency, minPay.period)} without a lower bound for range-end bottom.`,
    };
  }

  if (salary.qualifier === 'from' && low !== null) {
    if (meets(low)) return { status: 'pass', reason: null };
    if (minPay.rangeEnd === 'bottom') {
      return {
        status: 'fail',
        reason: `Rule "${rule.id}": job pay starts at ${formatMoney(low, minPay.currency, minPay.period)}, below ${reqLabel}.`,
      };
    }
    return {
      status: 'unknown',
      reason: `Rule "${rule.id}": job pay starts at ${formatMoney(low, minPay.currency, minPay.period)} with no upper bound to verify ${reqLabel}.`,
    };
  }

  return { status: 'unknown', reason: `Rule "${rule.id}": job pay range could not be verified against ${reqLabel}.` };
}

function evaluateSingleRule(rule, { workType, employment, contractLength, salary, exchangeRates, assumptions }) {
  const matcher = evaluateMatchers(rule, { workType, employment, contractLength });
  if (matcher.state === 'no-match') {
    return { ruleId: rule.id, matched: false, status: 'skipped', failures: [], unknowns: [] };
  }

  const reqFailures = [];
  const reqUnknowns = [];

  if (rule.requireWork) {
    if (workType === 'conflict') {
      reqFailures.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job has conflicting work type evidence.` });
    } else if (!workType) {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job work type is not stated (requires ${rule.requireWork.join(' or ')}).` });
    } else if (!rule.requireWork.includes(workType)) {
      reqFailures.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job is ${workType}, but requires ${rule.requireWork.join(' or ')}.` });
    }
  }

  if (rule.requireEmployment) {
    if (employment.status === 'unknown') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'employment', reason: `Rule "${rule.id}": job employment type is not stated (requires ${rule.requireEmployment.join(' or ')}).` });
    } else if (employment.status === 'ambiguous') {
      if (!employment.types.every((t) => rule.requireEmployment.includes(t))) {
        reqUnknowns.push({
          ruleId: rule.id,
          dimension: 'employment',
          reason: `Rule "${rule.id}": job lists mixed employment types (${employment.types.join(' or ')}) and needs review (requires ${rule.requireEmployment.join(' or ')}).`,
        });
      }
    } else if (!employment.types.some((t) => rule.requireEmployment.includes(t))) {
      reqFailures.push({
        ruleId: rule.id,
        dimension: 'employment',
        reason: `Rule "${rule.id}": job is ${employment.types.join(', ')}, but requires ${rule.requireEmployment.join(' or ')}.`,
      });
    }
  }

  if (rule.minPay) {
    const payRes = evaluateMinPayRequirement(rule, rule.minPay, salary, exchangeRates, assumptions);
    if (payRes.status === 'fail') {
      reqFailures.push({ ruleId: rule.id, dimension: 'minPay', reason: payRes.reason });
    } else if (payRes.status === 'unknown') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'minPay', reason: payRes.reason });
    }
  }

  if (rule.minContract) {
    if (contractLength.status === 'unknown') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": job contract length is not stated (requires ${rule.minContract.raw}).` });
    } else if (contractLength.status === 'ambiguous') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": ${contractLength.uncertainty}` });
    } else {
      const minOk = compareOp(contractLength.minMonths, rule.minContract.comparator, rule.minContract.months);
      const maxOk = compareOp(contractLength.maxMonths, rule.minContract.comparator, rule.minContract.months);
      if (!maxOk) {
        reqFailures.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": contract length is below minimum (${rule.minContract.raw}).` });
      } else if (!minOk) {
        reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": contract length range may fall below minimum (${rule.minContract.raw}).` });
      }
    }
  }

  if (rule.maxContract) {
    if (contractLength.status === 'unknown') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": job contract length is not stated (maximum ${rule.maxContract.raw}).` });
    } else if (contractLength.status === 'ambiguous') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": ${contractLength.uncertainty}` });
    } else {
      const minOk = compareOp(contractLength.minMonths, rule.maxContract.comparator, rule.maxContract.months);
      const maxOk = compareOp(contractLength.maxMonths, rule.maxContract.comparator, rule.maxContract.months);
      if (!minOk) {
        reqFailures.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": contract length exceeds maximum (${rule.maxContract.raw}).` });
      } else if (!maxOk) {
        reqUnknowns.push({ ruleId: rule.id, dimension: 'contract', reason: `Rule "${rule.id}": contract length range may exceed maximum (${rule.maxContract.raw}).` });
      }
    }
  }

  if (matcher.state === 'unknown') {
    if (reqFailures.length === 0 && reqUnknowns.length === 0) {
      return { ruleId: rule.id, matched: true, status: 'pass', failures: [], unknowns: [] };
    }
    const factText = matcher.unknownFacts.join(' and ');
    const detail = [...reqFailures, ...reqUnknowns].map((item) => item.reason.replace(`Rule "${rule.id}": `, '')).join('; ');
    return {
      ruleId: rule.id,
      matched: true,
      status: 'unknown',
      failures: [],
      unknowns: [{
        ruleId: rule.id,
        dimension: 'matcher',
        reason: `Rule "${rule.id}": ${factText} is not clear to check whether this rule applies (${detail}).`,
      }],
    };
  }

  const status = reqFailures.length > 0 ? 'fail' : (reqUnknowns.length > 0 ? 'unknown' : 'pass');
  return {
    ruleId: rule.id,
    matched: true,
    status,
    failures: reqFailures,
    unknowns: reqUnknowns,
  };
}

export function evaluatePayAndContractRules({ job, description = null, priorities = null, parseSalary = null } = {}) {
  if (!hasPriorityRules(priorities)) {
    return {
      dimension: 'jobRules',
      firm: false,
      status: 'not-set',
      requested: [],
      observed: null,
      ruleResults: [],
      failures: [],
      unknowns: [],
      reasons: [],
      assumptions: [],
      reason: null,
    };
  }

  const workType = job?.workTypeConflict === true
    ? 'conflict'
    : (typeof job?.workType === 'string' ? job.workType : null);
  const employment = extractJobEmploymentType({ job, description });
  const contractLength = extractContractLength({ job, description });

  const locationCountry = locationCountries(job?.location)[0] ?? null;
  const rawSalaryField = job?.salary ?? job?.salaryText;
  let salary = typeof parseSalary === 'function'
    ? parseSalary(rawSalaryField, { locationCountry, isSalaryField: true })
    : { status: 'none', min: null, max: null, currency: null, period: null, basis: null, qualifier: null, assumptions: [], uncertainty: null };
  if ((salary.status === 'none' || salary.status === 'negotiable') && typeof parseSalary === 'function') {
    const fromDesc = parseSalary(description, { locationCountry, isSalaryField: false });
    if (fromDesc.status === 'parsed' || fromDesc.status === 'ambiguous' || (salary.status === 'none' && fromDesc.status === 'negotiable')) {
      salary = fromDesc;
    }
  }

  const exchangeRates = Array.isArray(priorities.exchangeRates) ? priorities.exchangeRates : [];
  const assumptions = [];
  const ruleResults = [];
  const failures = [];
  const unknowns = [];

  for (const rule of priorities.rules) {
    const res = evaluateSingleRule(rule, { workType, employment, contractLength, salary, exchangeRates, assumptions });
    ruleResults.push(res);
    failures.push(...res.failures);
    unknowns.push(...res.unknowns);
  }

  const status = failures.length > 0 ? 'fail' : (unknowns.length > 0 ? 'unknown' : 'pass');
  const reasons = failures.length > 0
    ? failures.map((item) => item.reason)
    : unknowns.map((item) => item.reason);

  return {
    dimension: 'jobRules',
    firm: true,
    status,
    requested: priorities.rules.map((rule) => rule.id),
    observed: {
      workType,
      employment,
      contractLength,
      salary,
    },
    ruleResults,
    failures,
    unknowns,
    reasons,
    assumptions: [...new Set(assumptions)],
    reason: reasons.length > 0 ? reasons.join(' ') : null,
  };
}
