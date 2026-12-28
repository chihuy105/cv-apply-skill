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

const EMPLOYMENT_LABEL_NAMES = '(?:employment\\s*type|job\\s*type|contract\\s*type|role\\s*type|position\\s*type|engagement\\s*type|work\\s*type|type|work\\s*arrangement|arrangement|engagement|loai\\s+hinh(?:\\s+(?:cong\\s+viec|lam\\s+viec|hop\\s+dong))?|hinh\\s+thuc(?:\\s+(?:lam\\s+viec|hop\\s+dong))?)';
const EMPLOYMENT_LABEL_RE = new RegExp(`^(?:[-*•]\\s*)?${EMPLOYMENT_LABEL_NAMES}\\s*:\\s*(.+)$`, 'i');
const TECHNICAL_TYPE_PREFIX_RE = /\b(?:return|data|field|event|message|content|mime|file|media|input|output|response|request|error|schema|value|param|parameter|argument|node|token|record|object|entity)\s+type\s*:/gi;
const INLINE_EMP_TOKEN = [
  'full[\\s-]*time[\\s,-]+freelance(?:r)?',
  'part[\\s-]*time[\\s,-]+freelance(?:r)?',
  'freelance(?:r)?[\\s,-]+(?:full[\\s-]*time|part[\\s-]*time)',
  'full[\\s-]*time[\\s,/-]+permanent',
  'permanent[\\s,/-]+full[\\s-]*time',
  'full[\\s-]*time',
  'part[\\s-]*time',
  'permanent(?:\\s+contract)?',
  'indefinite(?:\\s+term)?(?:\\s+contract)?',
  'freelance(?:r)?',
  'independent\\s+contractor',
  'fixed[\\s-]*term(?:\\s+contract)?',
  'contract(?:or)?',
  'hourly',
  'per[\\s-]+hour',
  'by\\s+the\\s+hour',
  'toan\\s+thoi\\s+gian',
  'ban\\s+thoi\\s+gian',
  'cong\\s+tac\\s+vien',
  'nhan\\s+vien\\s+chinh\\s+thuc',
  'hop\\s+dong\\s+co\\s+thoi\\s+han',
  'hop\\s+dong\\s+khong\\s+xac\\s+dinh(?:\\s+thoi\\s+han)?',
  'hop\\s+dong\\s+chinh\\s+thuc',
  'theo\\s+gio',
].join('|');
const INLINE_EMP_VALUE = `(?:${INLINE_EMP_TOKEN})(?:\\s*(?:\\bor\\b|\\/|\\bhoac\\b)\\s*(?:${INLINE_EMP_TOKEN}))?`;
const INLINE_EMPLOYMENT_LABEL_RE = new RegExp(
  `\\b(${EMPLOYMENT_LABEL_NAMES})\\s*:\\s*(${INLINE_EMP_VALUE})(?!\\s*(?:rate|rates|wage|wages|pay|salary|compensation|platform|marketplace|experience|exp|student|students|studies|education|dedication)\\b)`,
  'gi',
);
const ALT_EMP_TERM = '(?:full[\\s-]*time|part[\\s-]*time|permanent|freelance(?:r)?|hourly|per[\\s-]+hour|fixed[\\s-]*term(?:\\s+contract)?|contract(?:or)?|toan\\s+thoi\\s+gian|ban\\s+thoi\\s+gian|cong\\s+tac\\s+vien|nhan\\s+vien\\s+chinh\\s+thuc|hop\\s+dong\\s+co\\s+thoi\\s+han)';
const ALT_EMPLOYMENT_RE = new RegExp(`\\b(${ALT_EMP_TERM})\\b\\s*(?:\\bor\\b|\\/|\\bhoac\\b)\\s*\\b(${ALT_EMP_TERM})\\b`, 'gi');

function altTermGroup(term) {
  const t = term.toLowerCase();
  if (/^(?:full[\s-]*time|permanent|toan\s+thoi\s+gian|nhan\s+vien\s+chinh\s+thuc)$/.test(t)) return 'full-time';
  if (/^(?:part[\s-]*time|ban\s+thoi\s+gian)$/.test(t)) return 'part-time';
  if (/^(?:freelance(?:r)?|cong\s+tac\s+vien)$/.test(t)) return 'freelance';
  if (/^(?:hourly|per[\s-]+hour)$/.test(t)) return 'hourly';
  return 'contract';
}

function stripEmploymentNoise(plainLine) {
  return plainLine
    .replace(/\b(?:return|data|field|event|message|content|mime|file|media|input|output|response|request|error|schema|value|param|parameter|argument|node|token|record|object|entity)\s+type\s*:\s*(?:full[\s-]*time|part[\s-]*time|freelance(?:r)?|fixed[\s-]*term(?:\s+contract)?|contract(?:or)?|permanent|hourly|per[\s-]+hour)\b/g, ' ')
    .replace(/\b(?:not|no|never|non)[\s-]+(?:an?\s+)?(?:hourly|per[\s-]+hour)\s+(?:work\s+(?:arrangement|engagement|contract|basis|model|assignment|role|position)|arrangement|engagement|contract(?:or)?|basis|role|position|assignment|billing|invoicing)\b/g, ' ')
    .replace(/\b(?:not|never)\s+on\s+(?:an?\s+)?(?:hourly|per[\s-]+hour)\s+basis\b/g, ' ')
    .replace(/\b(?:smart|api|data|service|client|customer|vendor|sales|procurement|legal)\s+contracts?\b/g, ' ')
    .replace(/\bcontracts?\s+(?:testing|management|administration|review|negotiation|law)\b/g, ' ')
    .replace(/\bsign(?:ing)?\s+(?:a|the)\s+contract\b/g, ' ')
    .replace(/\b\d+\s*\+?\s*(?:years?|yrs?|months?|mos?)\s+(?:of\s+)?(?:full[\s-]*time|part[\s-]*time|freelance)\s+(?:experience|exp)\b/g, ' ')
    .replace(/\b(?:full[\s-]*time|part[\s-]*time)\s+(?:student|students|studies|education|dedication)\b/g, ' ')
    .replace(/\b(?:worked|working|collaborat\w*)\s+with\s+freelance(?:rs?)?\b/g, ' ')
    .replace(/\bfreelance\s+(?:platform|marketplace|experience|background)\b/g, ' ');
}

function stripHourlyPayNoise(text) {
  return text
    .replace(/\b(?:hourly|per[\s-]+hour)\s+(?:rate|rates|wage|wages|pay|salary|compensation)\b/g, ' ')
    .replace(/\b(?:luong|muc\s+luong|tra\s+luong)\s+theo\s+gio\b/g, ' ')
    .replace(/\d+(?:[.,]\d+)*\s*(?:k|m|usd|vnd|eur|gbp|aud|sgd|cad)?\s*(?:\/\s*|per\s+|an?\s+)(?:hr|hour|gio)\b/g, ' ');
}

function buildStatementEvidence(rawExcerptSource, matchedPhrase) {
  const cleanedLine = cleanText(rawExcerptSource).replace(/^[-*•]\s*/, '').replace(/[.;]+$/, '').trim();
  const cleanedPhrase = cleanText(matchedPhrase).replace(/^[-*•]\s*/, '').replace(/[.;]+$/, '').trim();
  const excerpt = cleanedLine && cleanedLine.length <= 90
    ? cleanedLine
    : (cleanedPhrase || cleanedLine.slice(0, 90));
  return {
    excerpt: excerpt || cleanedPhrase,
    phrase: cleanedPhrase || excerpt,
  };
}

function recordSignal(hits, evidence, signal, excerptSource, matchedPhrase) {
  hits[signal] = true;
  if (!evidence[signal]) {
    evidence[signal] = buildStatementEvidence(excerptSource, matchedPhrase);
  }
}

function firstExec(text, patterns) {
  for (const pat of patterns) {
    const m = pat.exec(text);
    if (m) return m[0];
  }
  return null;
}

const WORK_ARRANGEMENT_LABEL_NAMES = '(?:work(?:place)?\\s*(?:type|mode|model|arrangement|style|setup|schedule|location|policy|environment)|arrangement|location|hinh\\s+thuc(?:\\s+lam\\s+viec)?|mo\\s+hinh(?:\\s+lam\\s+viec)?|che\\s+do\\s+lam\\s+viec)';
const WORK_ARRANGEMENT_LABEL_RE = new RegExp(`^(?:[-*•]\\s*)?${WORK_ARRANGEMENT_LABEL_NAMES}\\s*:\\s*(.+)$`, 'i');
const INLINE_WORK_ARRANGEMENT_LABEL_RE = new RegExp(`\\b(${WORK_ARRANGEMENT_LABEL_NAMES})\\s*:\\s*([^.;|\\n]+)`, 'gi');
const HYBRID_TECH_PAREN_RE = /\bhybrid\s*\([^)]*\b(?:flutter|react\s+native|ionic|cordova|capacitor|xamarin|kmp|maui|native|cross[\s-]*platform|mobile|apps?|web|ios|android|cloud|multi[\s-]*cloud|ai|ml|llm|rag|search|vector|bm25|neural|symbolic|frameworks?|sdks?|stacks?|architectures?|infra(?:structure)?|data(?:bases?)?|ui|ux)\b[^)]*\)/gi;
const TECH_PAIR_WORD = '(?:native|cross[\\s-]*platform|web|mobile|flutter|react\\s+native|ionic|cordova|capacitor|ios|android|cloud|multi[\\s-]*cloud|on[\\s-]*prem(?:ises)?|public|private|vector|keyword|semantic|lexical|bm25|neural|symbolic|plug[\\s-]*in)';
const PAIRED_TECH_HYBRID_RE = new RegExp(`\\b${TECH_PAIR_WORD}\\b\\s*(?:,|\\/|&|\\+|\\band\\b|\\bor\\b|-)\\s*hybrid\\b|\\bhybrid\\b\\s*(?:,|\\/|&|\\+|\\band\\b|\\bor\\b|-)\\s*\\b${TECH_PAIR_WORD}\\b`, 'gi');
const HYBRID_TECH_COMPOUND_RE = /\bhybrid[\s-]+(?:mobile|apps?|applications?|frameworks?|cloud|multi[\s-]*cloud|infra(?:structure)?|architectures?|it|networks?|deployments?|data(?:bases?)?|storage|search|retrieval|rag|vectors?|ranking|recommendations?|ai|ml|llm|neural|symbolic|inference|engines?|platforms?|systems?|solutions?|approaches?|rendering|web|sdks?|stacks?|development|dev|ui|ux|native|cross[\s-]*platform|encryption|cryptography|ciphers?|consensus|vehicles?|cars?|electric|energy|power|solar|battery|events?|conferences?|meetings?|learning|courses?|classrooms?|education|retail|commerce|software|products?|experiences?|codebases?|tools?|components?|widgets?|modules?|pipelines?|workflows?|indexes?|indices|flutter|react\s+native|ionic|cordova|capacitor|xamarin|kmp|maui)\b/gi;
const VERB_TECH_HYBRID_RE = /\b(?:build(?:ing|s)?|develop(?:ing|ed|s)?|maintain(?:ing|s)?|design(?:ing|ed|s)?|deliver(?:ing|ed|s)?|ship(?:ping|ped|s)?|architect(?:ing|ed|s)?|support(?:ing|ed|s)?|experience\s+(?:with|in|building|developing))\s+(?:[\w/-]+\s+){0,2}hybrid\b/gi;
const HYBRID_MODEL_TECH_RE = /\b(?:ai|ml|llm|search|retrieval|ranking|ml\/ai|ai\/ml|data|cloud|pricing|billing|revenue|business|monetization|delivery|engagement|licensing|operating|go-to-market)\s+hybrid\s+models?\b|\bhybrid\s+models?\s+(?:for|using|with|in)\s+(?:ai|ml|search|rag|nlp|ranking)\b/gi;
const ONSITE_NON_ARRANGEMENT_RE = /\bon[\s-]*site\s+(?:seo|search|analytics|optimi[sz]ation|conversion|messaging|banners?|merchandising|parking|gym|fitness|cafe|cafeteria|restaurant|dining|daycare|childcare|clinic|amenities|perks|laundry|barista|kitchen|snacks?|food|events?|retreats?|offsites?|summits?|gatherings?|conferences?|training\s+sessions?)\b/gi;
const WORK_ARRANGEMENT_NEGATED_RE = /\b(?:no|not|never|non|zero|0)\s+(?:an?\s+)?(?:hybrid|on[\s-]*site|onsite|in[\s-]*office)\b|\bnon[-\s]+(?:hybrid|on[\s-]*site|onsite|in[\s-]*office)\b|\b(?:hybrid|on[\s-]*site|onsite|in[\s-]*office)\b[^,;.!?]{0,40}\b(?:not|no\s+longer)\s+(?:required|needed|mandatory|necessary|expected)\b|\b(?:no|zero|0)\s+(?:mandatory\s+)?(?:office\s+days|days\s+in\s+(?:the\s+)?office|in[\s-]*office\s+days|on[\s-]*site\s+days|onsite\s+days)\b/gi;

function stripWorkArrangementNoise(plain) {
  return plain
    .replace(HYBRID_TECH_PAREN_RE, ' ')
    .replace(PAIRED_TECH_HYBRID_RE, ' ')
    .replace(HYBRID_TECH_COMPOUND_RE, ' ')
    .replace(VERB_TECH_HYBRID_RE, ' ')
    .replace(HYBRID_MODEL_TECH_RE, ' ')
    .replace(ONSITE_NON_ARRANGEMENT_RE, ' ')
    .replace(WORK_ARRANGEMENT_NEGATED_RE, ' ');
}

function shouldSkipWorkArrangementSegment(plain) {
  if (
    /\bremote\s*(?:\/|\||,|\bor\b|\band\/or\b|\bhoac\b)\s*(?:hybrid|on[\s-]*site|onsite|in[\s-]*office)\b/.test(plain)
    || /\b(?:hybrid|on[\s-]*site|onsite|in[\s-]*office)\s*(?:\/|\||,|\bor\b|\band\/or\b|\bhoac\b)\s*remote\b/.test(plain)
    || /\b(?:choice|option|flexibility)\b[^.!?\n]{0,50}\bremote\b/.test(plain)
    || /\bwork\s+remotely\s+or\s+(?:in[\s-]*office|from\s+(?:the\s+|our\s+)?office|on[\s-]*site|onsite)\b/.test(plain)
    || /\b(?:optional|voluntary|if\s+you\s+(?:prefer|wish|want|like|choose|live\s+near)|welcome\s+to|free\s+to|can\s+choose\s+to)\b/.test(plain)
  ) {
    return true;
  }
  if (
    /\b(?:this|the)\s+(?:role|position|job|opening)\s+(?:is|will\s+be)\s+(?:(?:fully|100%|strictly|entirely)\s+)?remote\b/.test(plain)
    || /\bremote\s+(?:hires?|international\s+candidates|elsewhere)\b/.test(plain)
  ) {
    return true;
  }
  if (
    /\b(?:our|the)\s+(?!role\b|position\b|job\b|team\b)[a-z0-9'-]+(?:\s+[a-z0-9'-]+){0,3}\s+(?:office|hq|headquarters|hub|branch|studio|campus)\s+(?:is|are|runs?|operates?|follows?|works?)\b/.test(plain)
    || /\b(?:other|some|certain|sales|marketing|operations|ops|support|finance|hr|legal|hardware|field|executive|leadership|corporate)\b[^.!?\n]{0,25}\b(?:roles?|positions?|teams?|departments?|staff|employees)\b/.test(plain)
    || /\b(?:for|if\s+you\s+are)\s+(?:local|in[\s-]*country|[\w-]+-based|candidates\s+(?:in|near))\b/.test(plain)
    || /\bfor\s+(?:our|the)\s+[a-z0-9'-]+(?:\s+[a-z0-9'-]+){0,3}\s+(?:office|hq|hub|branch|studio|campus)\b/.test(plain)
    || /\b(?:our|the)\s+team\s+(?:in|at)\s+[a-z0-9'-]+\b/.test(plain)
    || /\b[\w-]+-based\s+(?:employees?|staff|candidates|team\s+members?)\b/.test(plain)
  ) {
    return true;
  }
  return false;
}

function matchHybridSegment(target, { allowStandalone, isShortHeader }) {
  const trimmed = target.trim();
  if (!trimmed) return null;
  if (allowStandalone) {
    const standaloneMatch = firstExec(trimmed, [
      /^hybrid(?:\s*(?:with|[-–—,:])\s*(?:\d+\s*(?:[-–—to/]+\s*\d+\s*)?days?\b|\bwfh\b|in[\s-]*office|on[\s-]*site|onsite|work\s+from\s+home|remote).*)?$/,
      /^hybrid\s*\([^)]+\)$/,
      /^hybrid$/,
    ]);
    if (standaloneMatch) return standaloneMatch;
  }
  if (isShortHeader) {
    const headerMatch = firstExec(trimmed, [
      /\(\s*hybrid\s*\)\s*$/,
      /\[\s*hybrid\s*\]\s*$/,
      /(?:[-–—|])\s*hybrid\s*$/,
    ]);
    if (headerMatch) return headerMatch;
  }
  return firstExec(trimmed, [
    /\bhybrid\s+(?:work(?:ing)?(?:\s+(?:model|arrangement|schedule|policy|setup|environment|style|mode|hours|culture))?|role|position|job|opportunity|contract|engagement|assignment|arrangement|schedule|policy|setup|basis|workplace)\b/,
    /\b(?:this|the)\s+(?:role|position|job|opening)\s+(?:is|will\s+be|operates?|follows?|requires?)\b[^.!?\n]{0,30}\bhybrid\b/,
    /\b(?:work|working|operate|operating|follow|following)\s+(?:in|on|under)\s+(?:a\s+)?hybrid\s+(?:model|arrangement|schedule|setup|mode|basis|way|work|working)\b/,
    /\b(?:lam\s+viec\s+hybrid|mo\s+hinh\s+lam\s+viec\s+hybrid|che\s+do\s+lam\s+viec\s+hybrid)\b/,
    /\b[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\s+(?:a|per)\s+week\s+(?:in\s+(?:the|our)\s+office|on[\s-]*site|onsite|in[\s-]*office)\b/,
    /\b(?:in\s+(?:the|our)\s+office|on[\s-]*site|onsite|in[\s-]*office)\s+(?:for\s+)?[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\s+(?:a|per)\s+week\b/,
    /\b[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\s+(?:in\s+(?:the|our)\s+office|in[\s-]*office|on[\s-]*site|onsite)\b/,
    /\b\d+\s+days?\s+(?:wfh|work\s+from\s+home|remote)\b[^.!?\n]{0,25}\b\d+\s+days?\s+(?:in\s+(?:the|our)\s+office|in[\s-]*office|on[\s-]*site|onsite)\b/,
  ]);
}

function matchOnsiteSegment(target, { allowStandalone, isShortHeader }) {
  const trimmed = target.trim();
  if (!trimmed) return null;
  if (allowStandalone) {
    const standaloneMatch = firstExec(trimmed, [
      /^(?:100%\s+|fully\s+|full[\s-]*time\s+|strictly\s+|exclusively\s+)?(?:on[\s-]*site|onsite|in[\s-]*office|tai\s+van\s+phong|truc\s+tiep\s+tai\s+van\s+phong)(?:\s*\([^)]*\))?$/,
    ]);
    if (standaloneMatch) return standaloneMatch;
  }
  if (isShortHeader) {
    const headerMatch = firstExec(trimmed, [
      /\(\s*(?:on[\s-]*site|onsite|in[\s-]*office)\s*\)\s*$/,
      /\[\s*(?:on[\s-]*site|onsite|in[\s-]*office)\s*\]\s*$/,
      /(?:[-–—|])\s*(?:on[\s-]*site|onsite|in[\s-]*office)\s*$/,
    ]);
    if (headerMatch) return headerMatch;
  }
  return firstExec(trimmed, [
    /\b(?:100%|fully|full[\s-]*time|strictly|exclusively)\s+(?:on[\s-]*site|onsite|in[\s-]*office|in\s+(?:the|our)\s+office)\b/,
    /\b(?:on[\s-]*site|onsite|in[\s-]*office)\s+(?:work(?:ing)?(?:\s+(?:model|arrangement|schedule|policy|setup|environment|style|mode|hours))?|role|position|job|opportunity|contract|engagement|assignment|arrangement|schedule|presence|attendance|basis|only)\b/,
    /\b(?:this|the)\s+(?:role|position|job|opening)\s+(?:is|will\s+be|requires?)\b[^.!?\n]{0,30}\b(?:on[\s-]*site|onsite|in[\s-]*office|based\s+in\s+(?:the|our)\s+office)\b/,
    /\b(?:must|required\s+to|expected\s+to|needs?\s+to)\s+(?:work|be)\s+(?:on[\s-]*site|onsite|in[\s-]*office|(?:in|from)\s+(?:the|our)\s+office)\b/,
    /\b5\s+days?\s+(?:a|per)\s+week\s+(?:in\s+(?:the|our)\s+office|in[\s-]*office|on[\s-]*site|onsite)\b/,
    /\b(?:in\s+(?:the|our)\s+office|in[\s-]*office|on[\s-]*site|onsite)\s+5\s+days?\s+(?:a|per)\s+week\b/,
    /\b(?:lam\s+viec(?:\s+truc\s+tiep)?\s+tai\s+van\s+phong|toan\s+thoi\s+gian\s+tai\s+van\s+phong)\b/,
  ]);
}

function classifyWorkArrangementSegment(rawSegment, { allowStandalone, excerptSource, hits, evidence }) {
  const cleanSeg = cleanText(rawSegment);
  if (!cleanSeg) return { hybrid: false, onsite: false };
  const plainRaw = foldPlain(cleanSeg);
  if (!plainRaw || shouldSkipWorkArrangementSegment(plainRaw)) return { hybrid: false, onsite: false };

  const target = stripWorkArrangementNoise(plainRaw);
  const isShortHeader = cleanSeg.length <= 80;
  let lineHybrid = false;
  let lineOnsite = false;

  const labeled = target.match(WORK_ARRANGEMENT_LABEL_RE);
  if (labeled) {
    const val = labeled[1].trim();
    const h = firstExec(val, [/\bhybrid\b/]) ?? matchHybridSegment(val, { allowStandalone: true, isShortHeader: false });
    if (h) {
      recordSignal(hits, evidence, 'hybrid', excerptSource, h);
      lineHybrid = true;
    }
    const hybridDaysOnsite = lineHybrid && /\b[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\b[^.!?\n]{0,20}\b(?:on[\s-]*site|onsite|in[\s-]*office|in\s+(?:the|our)\s+office)\b/.test(val);
    if (!hybridDaysOnsite) {
      const o = firstExec(val, [/\b(?:on[\s-]*site|onsite|in[\s-]*office|tai\s+van\s+phong|truc\s+tiep\s+tai\s+van\s+phong)\b/]);
      if (o) {
        recordSignal(hits, evidence, 'onsite', excerptSource, o);
        lineOnsite = true;
      }
    }
    return { hybrid: lineHybrid, onsite: lineOnsite };
  }

  INLINE_WORK_ARRANGEMENT_LABEL_RE.lastIndex = 0;
  for (const m of target.matchAll(INLINE_WORK_ARRANGEMENT_LABEL_RE)) {
    const val = m[2].trim();
    if (!val || shouldSkipWorkArrangementSegment(val)) continue;
    const h = firstExec(val, [/\bhybrid\b/]) ?? matchHybridSegment(val, { allowStandalone: true, isShortHeader: false });
    if (h) {
      recordSignal(hits, evidence, 'hybrid', excerptSource, m[0]);
      lineHybrid = true;
    }
    const hybridDaysOnsite = lineHybrid && /\b[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\b[^.!?\n]{0,20}\b(?:on[\s-]*site|onsite|in[\s-]*office|in\s+(?:the|our)\s+office)\b/.test(val);
    if (!hybridDaysOnsite) {
      const o = firstExec(val, [/\b(?:on[\s-]*site|onsite|in[\s-]*office|tai\s+van\s+phong|truc\s+tiep\s+tai\s+van\s+phong)\b/]);
      if (o) {
        recordSignal(hits, evidence, 'onsite', excerptSource, m[0]);
        lineOnsite = true;
      }
    }
  }

  const hybridHit = matchHybridSegment(target, { allowStandalone, isShortHeader });
  if (hybridHit) {
    recordSignal(hits, evidence, 'hybrid', excerptSource, hybridHit);
    lineHybrid = true;
  }

  const hybridDaysOnsite = lineHybrid && /\b[1-4]\s*(?:[-–—to/]+\s*[1-4]\s*)?days?\b[^.!?\n]{0,20}\b(?:on[\s-]*site|onsite|in[\s-]*office|in\s+(?:the|our)\s+office)\b/.test(target);
  if (!hybridDaysOnsite) {
    const onsiteHit = matchOnsiteSegment(target, { allowStandalone, isShortHeader });
    if (onsiteHit) {
      recordSignal(hits, evidence, 'onsite', excerptSource, onsiteHit);
      lineOnsite = true;
    }
  }
  return { hybrid: lineHybrid, onsite: lineOnsite };
}

export function extractTextWorkArrangements({ title = null, description = null } = {}) {
  const hits = { hybrid: false, onsite: false };
  const evidence = {};

  if (typeof title === 'string' && title.trim()) {
    const cleanTitle = cleanText(title);
    const plainTitle = foldPlain(cleanTitle);
    if (!shouldSkipWorkArrangementSegment(plainTitle)) {
      const strippedTitle = stripWorkArrangementNoise(plainTitle);
      for (const m of cleanTitle.matchAll(/\(([^()]+)\)|\[([^\[\]]+)\]/g)) {
        const seg = (m[1] ?? m[2]).trim();
        classifyWorkArrangementSegment(seg, { allowStandalone: true, excerptSource: cleanTitle, hits, evidence });
      }
      for (const seg of strippedTitle.split(/\s*\|\s*|\s+[-–—]\s+/)) {
        classifyWorkArrangementSegment(seg, { allowStandalone: true, excerptSource: cleanTitle, hits, evidence });
      }
    }
  }

  if (typeof description === 'string' && description.trim()) {
    for (const rawLine of description.split(/\r?\n/)) {
      const cleanLine = cleanText(rawLine).replace(/^\s*(?:[-*•·‣▪▫◦\u2013\u2014+]|\d+[.)])\s*/, '').trim();
      if (!cleanLine) continue;
      const plainLine = foldPlain(cleanLine);
      if (shouldSkipWorkArrangementSegment(plainLine)) continue;

      const pipeParts = cleanLine.split(/\s*(?:\||•)\s*/).filter(Boolean);
      if (pipeParts.length > 1) {
        for (const part of pipeParts) {
          classifyWorkArrangementSegment(part, { allowStandalone: true, excerptSource: cleanLine, hits, evidence });
        }
        continue;
      }

      const sentences = cleanLine.split(/(?<=[.!?])\s+/).filter(Boolean);
      for (const sentence of sentences) {
        classifyWorkArrangementSegment(sentence, { allowStandalone: sentences.length === 1, excerptSource: sentence, hits, evidence });
      }
    }
  }

  const workTypes = ['hybrid', 'onsite'].filter((t) => hits[t]);
  return { workTypes, evidence };
}

export function detectWorkTypeTextConflict({ job = {}, description = null } = {}) {
  if (job?.workType !== 'remote' || job?.workTypeConflict === true || job?.workTypeOrigin === 'user') {
    return null;
  }
  const arrangement = extractTextWorkArrangements({ title: job?.title ?? null, description });
  const textWorkTypes = arrangement.workTypes.filter((t) => t === 'hybrid' || t === 'onsite');
  if (textWorkTypes.length === 0) return null;

  const hasHybrid = textWorkTypes.includes('hybrid');
  const hasOnsite = textWorkTypes.includes('onsite');
  const textLabel = hasHybrid && hasOnsite ? 'hybrid and on-site' : (hasHybrid ? 'hybrid' : 'on-site');
  const statements = textWorkTypes
    .map((t) => arrangement.evidence[t]?.excerpt || arrangement.evidence[t]?.phrase)
    .filter(Boolean);
  const statement = [...new Set(statements)].join('; ');
  const shortReason = `job card says remote, but job text states ${textLabel} ("${statement}")`;
  const reason = `Job card says remote, but job text states ${textLabel} ("${statement}"); check the work arrangement with the user.`;

  return {
    cardWorkType: 'remote',
    textWorkTypes,
    statement,
    reason,
    shortReason,
  };
}

function classifyEmploymentSegment(target, { allowBare, excerptSource, hits, evidence }) {
  if (!target.trim()) return;

  ALT_EMPLOYMENT_RE.lastIndex = 0;
  let hasAlternative = false;
  let altPhrase = null;
  for (const m of target.matchAll(ALT_EMPLOYMENT_RE)) {
    if (altTermGroup(m[1]) !== altTermGroup(m[2])) {
      hasAlternative = true;
      if (!altPhrase) altPhrase = m[0];
    }
  }
  if (hasAlternative) {
    recordSignal(hits, evidence, 'alternative', excerptSource, altPhrase);
  }

  const standalone = /^(?:[-*•]\s*)?(full[\s-]*time|part[\s-]*time|freelance(?:r)?(?:\s*\([^)]*\)|\s*[-–—]\s*.*)?|fixed[\s-]*term(?:\s+contract)?|contract(?:or)?|permanent|hourly|per[\s-]+hour|theo\s+gio|full[\s-]*time[\s,-]+freelance(?:r)?|part[\s-]*time[\s,-]+freelance(?:r)?|freelance(?:r)?[\s,-]+(?:full[\s-]*time|part[\s-]*time)|toan\s+thoi\s+gian|ban\s+thoi\s+gian|cong\s+tac\s+vien|hop\s+dong\s+co\s+thoi\s+han|nhan\s+vien\s+chinh\s+thuc)$/.test(target.trim());
  const effectiveAllowBare = allowBare || standalone || hasAlternative;

  if (/\bfreelance\s+contract\b|\b\d+[-\s]+(?:day|week|month|year)s?[-\s]+freelance(?:\s+contract)?\b/.test(target)) {
    hits.freelanceContractPhrase = true;
  }

  const targetForPermanent = target.replace(/\bnon[\s-]+permanent\b/g, ' ');
  const permMatch = firstExec(targetForPermanent, [
    ...(effectiveAllowBare ? [/\b(?:permanent|indefinite|nhan\s+vien\s+chinh\s+thuc)\b/] : []),
    /\b(?:full[\s-]*time[\s,/-]+permanent|permanent[\s,/-]+full[\s-]*time|permanent\s+(?:role|position|job|employment|employee|staff|contract|developer|engineer|opportunity|hire|basis)|indefinite(?:\s+term)?\s+contract|full[\s-]*time\s+(?:employee|staff)|w[\s-]?2\s+employee|regular\s+employee|direct[\s-]+hire|salaried\s+(?:employee|role|position|job|staff)|nhan\s+vien\s+chinh\s+thuc|hop\s+dong\s+khong\s+xac\s+dinh(?:\s+thoi\s+han)?|hop\s+dong\s+chinh\s+thuc)\b/,
  ]);
  if (permMatch) {
    recordSignal(hits, evidence, 'permanent', excerptSource, permMatch);
    recordSignal(hits, evidence, 'full-time', excerptSource, permMatch);
  }

  const fullTimeMatch = firstExec(target, [
    ...(effectiveAllowBare ? [/\b(?:full[\s-]*time|toan\s+thoi\s+gian)\b/] : []),
    /\b(?:full[\s-]*time\s+(?:role|position|job|employment|opportunity|employee|staff|developer|engineer|basis|work|contract|hire)|work(?:ing)?\s+full[\s-]*time|toan\s+thoi\s+gian|(?:full[\s-]*time[\s,-]+freelance(?:r)?|freelance(?:r)?[\s,-]+full[\s-]*time))\b/,
  ]);
  if (fullTimeMatch) {
    recordSignal(hits, evidence, 'full-time', excerptSource, fullTimeMatch);
  }

  const freelanceMatch = firstExec(target, [
    ...(effectiveAllowBare ? [/\b(?:freelance(?:r)?|independent\s+contractor|cong\s+tac\s+vien)\b/] : []),
    /\b(?:freelance(?:r)?\s+(?:role|position|job|contract|engagement|project|assignment|arrangement|basis|work|developer|engineer|specialist|consultant)|(?:looking\s+for|seeking|hiring)\s+(?:a\s+)?freelancers?|as\s+a\s+freelancer|\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?[-\s]+freelance(?:r)?|independent\s+contractor|cong\s+tac\s+vien|lam\s+viec\s+freelance)\b/,
    /\b(?:full[\s-]*time|part[\s-]*time|toan\s+thoi\s+gian|ban\s+thoi\s+gian)[\s,-]+freelance(?:r)?\b/,
    /\bfreelance(?:r)?[\s,-]+(?:full[\s-]*time|part[\s-]*time|toan\s+thoi\s+gian|ban\s+thoi\s+gian)\b/,
    /\bfreelance(?:r)?\s*(?:\([^)]*(?:\b\d|\b(?:day|week|month|year)s?\b|\bcontract\b|\bfixed[\s-]*term\b|\bpart[\s-]*time\b)[^)]*\)|[-–—]\s*(?:\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?|\bfixed[\s-]*term\b|\bcontract\b))/,
  ]);
  if (freelanceMatch) {
    recordSignal(hits, evidence, 'freelance', excerptSource, freelanceMatch);
  }

  const targetForBareHourly = stripHourlyPayNoise(target);
  const hourlyMatch = firstExec(target, [
    /\b(?:hourly|per[\s-]+hour)\s+(?:work\s+(?:arrangement|engagement|contract|basis|model|assignment|role|position)|arrangement|engagement|contract(?:or)?|basis|role|position|assignment|consulting|consultancy|project|freelance(?:r)?|billing|invoicing)\b/,
    /\bon\s+(?:an?\s+)?(?:hourly|per[\s-]+hour)\s+basis\b/,
    /\b(?:work(?:ing)?|engag(?:e|ed|ing)|hir(?:e|ed|ing)|contract(?:ed|ing)?|bill(?:ed|ing)?|invoic(?:e|ed|ing))\s+(?:on\s+(?:an?\s+)?)?(?:hourly|per[\s-]+hour|by\s+the\s+hour)\b/,
    /\b(?:work\s+arrangement|arrangement|engagement|contract|role|position|assignment)\s+(?:is|will\s+be)\s+(?:hourly|per[\s-]+hour|by\s+the\s+hour)\b/,
    /\b(?:lam\s+viec|cong\s+viec|hop\s+dong|thue|hinh\s+thuc(?:\s+lam\s+viec)?)\s+theo\s+gio\b/,
  ]) ?? (effectiveAllowBare ? firstExec(targetForBareHourly, [/\b(?:hourly|per[\s-]+hour|by\s+the\s+hour|theo\s+gio)\b/]) : null);
  if (hourlyMatch) {
    recordSignal(hits, evidence, 'hourly', excerptSource, hourlyMatch);
  }

  const targetForContract = target.replace(/\b(?:permanent|indefinite(?:\s+term)?)\s+contracts?\b/g, ' ');
  const contractMatch = firstExec(targetForContract, [
    ...(effectiveAllowBare ? [/\b(?:fixed[\s-]*term(?:\s+contract)?|contract(?:or)?|hop\s+dong\s+co\s+thoi\s+han)\b/] : []),
    /\b(?:fixed[\s-]*term(?:\s+contract)?|short[\s-]*term\s+contract|contract[\s-]*to[\s-]*hire|contract\s+(?:role|position|engagement|basis|assignment|job|developer|engineer|employment)|hop\s+dong\s+co\s+thoi\s+han)\b/,
    /\b\d+(?:\.\d+)?[-\s]+(?:day|week|month|year)s?[-\s]+(?:(?:initial|fixed[-\s]*term|renewable|short[-\s]*term|remote|hybrid|onsite|on[-\s]?site)\s+)*contract\b/,
    /\bcontract\s+(?:of|for)\s+\d+(?:\.\d+)?\s+(?:days?|weeks?|months?|years?)\b/,
    /\bhop\s+dong(?:\s+keo\s+dai)?\s+\d+(?:\.\d+)?\s+(?:ngay|tuan|thang|nam)\b/,
  ]);
  if (contractMatch) {
    recordSignal(hits, evidence, 'fixed-term-contract', excerptSource, contractMatch);
  }

  const partTimeMatch = firstExec(target, [
    ...(effectiveAllowBare ? [/\b(?:part[\s-]*time|ban\s+thoi\s+gian)\b/] : []),
    /\b(?:part[\s-]*time\s+(?:role|position|job|employment|basis|work|developer|engineer)|work(?:ing)?\s+part[\s-]*time|ban\s+thoi\s+gian|(?:part[\s-]*time[\s,-]+freelance(?:r)?|freelance(?:r)?[\s,-]+part[\s-]*time))\b/,
  ]);
  if (partTimeMatch) {
    recordSignal(hits, evidence, 'part-time', excerptSource, partTimeMatch);
  }
}

function scanEmploymentText(rawText, { isLoose = false } = {}) {
  const hits = {
    permanent: false,
    'full-time': false,
    freelance: false,
    hourly: false,
    'fixed-term-contract': false,
    'part-time': false,
    freelanceContractPhrase: false,
    alternative: false,
  };
  const evidence = {};
  if (typeof rawText !== 'string' || !rawText.trim()) return { hits, evidence };

  const lines = rawText.split(/\r?\n|(?<=[.;!])\s+/);
  for (const rawLine of lines) {
    const cleanRaw = cleanText(rawLine);
    const plain = foldPlain(cleanRaw);
    if (!plain) continue;

    const labeled = plain.match(EMPLOYMENT_LABEL_RE);
    if (labeled) {
      const target = stripEmploymentNoise(labeled[1]);
      classifyEmploymentSegment(target, {
        allowBare: true,
        excerptSource: rawLine,
        hits,
        evidence,
      });
      continue;
    }

    const plainForInline = plain.replace(TECHNICAL_TYPE_PREFIX_RE, (m) => ' '.repeat(m.length));
    INLINE_EMPLOYMENT_LABEL_RE.lastIndex = 0;
    for (const m of plainForInline.matchAll(INLINE_EMPLOYMENT_LABEL_RE)) {
      const shortPhrase = cleanRaw.length === plain.length
        ? cleanText(cleanRaw.slice(m.index, m.index + m[0].length))
        : cleanText(m[0]);
      classifyEmploymentSegment(stripEmploymentNoise(m[2]), {
        allowBare: true,
        excerptSource: shortPhrase,
        hits,
        evidence,
      });
    }

    const target = stripEmploymentNoise(plain);
    classifyEmploymentSegment(target, {
      allowBare: isLoose,
      excerptSource: rawLine,
      hits,
      evidence,
    });
  }
  return { hits, evidence };
}

function buildAmbiguousEmployment(matched, combinedHits, evidence) {
  const pickPair = (evA, evB) => {
    if (!evA && !evB) return null;
    if (evA && evB) {
      const a = evA.excerpt !== evB.excerpt ? evA.excerpt : evA.phrase;
      const b = evA.excerpt !== evB.excerpt ? evB.excerpt : evB.phrase;
      if (a && b && a !== b) {
        return {
          statements: [a, b],
          uncertainty: `job states both "${a}" and "${b}".`,
        };
      }
      const single = a || b;
      return {
        statements: [single],
        uncertainty: `job states mixed employment "${single}".`,
      };
    }
    const only = (evA ?? evB).excerpt;
    return {
      statements: [only],
      uncertainty: `job states mixed employment "${only}".`,
    };
  };

  if (combinedHits.alternative && evidence.alternative) {
    const altExcerpt = evidence.alternative.excerpt;
    const otherSignals = ['permanent', 'full-time', 'hourly', 'freelance', 'fixed-term-contract', 'part-time']
      .map((k) => evidence[k])
      .filter((ev) => ev && ev.excerpt !== altExcerpt);
    if (otherSignals.length > 0) {
      const other = otherSignals[0].excerpt;
      return {
        status: 'ambiguous',
        types: matched,
        primary: null,
        statements: [altExcerpt, other],
        uncertainty: `job states both "${altExcerpt}" and "${other}".`,
      };
    }
    return {
      status: 'ambiguous',
      types: matched,
      primary: null,
      statements: [altExcerpt],
      uncertainty: `job states mixed employment "${altExcerpt}".`,
    };
  }

  let pair = null;
  if (combinedHits.permanent) {
    const contra = evidence.hourly ?? evidence.freelance ?? evidence['fixed-term-contract'] ?? evidence['part-time'];
    pair = pickPair(evidence.permanent, contra);
  } else if (combinedHits['full-time'] && combinedHits['part-time']) {
    pair = pickPair(evidence.permanent ?? evidence['full-time'], evidence['part-time']);
  } else if (combinedHits['part-time'] && combinedHits['fixed-term-contract']) {
    pair = pickPair(evidence['part-time'], evidence['fixed-term-contract']);
  } else {
    const present = ['permanent', 'full-time', 'hourly', 'freelance', 'fixed-term-contract', 'part-time']
      .map((k) => evidence[k])
      .filter(Boolean);
    pair = pickPair(present[0], present[1]);
  }

  return {
    status: 'ambiguous',
    types: matched,
    primary: null,
    statements: pair?.statements ?? [],
    uncertainty: pair?.uncertainty ?? `job lists mixed employment types (${matched.join(' or ')}).`,
  };
}

export function extractJobEmploymentType({ job, description = null } = {}) {
  const structuredCandidates = [job?.employmentType, job?.contractType, job?.jobType]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n');

  const combinedHits = {
    permanent: false,
    'full-time': false,
    freelance: false,
    hourly: false,
    'fixed-term-contract': false,
    'part-time': false,
    freelanceContractPhrase: false,
    alternative: false,
  };
  const combinedEvidence = {};
  const mergeScan = ({ hits, evidence }) => {
    for (const key of Object.keys(combinedHits)) {
      if (hits[key]) combinedHits[key] = true;
    }
    for (const [key, val] of Object.entries(evidence)) {
      if (val && !combinedEvidence[key]) combinedEvidence[key] = val;
    }
  };

  if (structuredCandidates) {
    mergeScan(scanEmploymentText(structuredCandidates, { isLoose: true }));
  }
  mergeScan(scanEmploymentText(job?.title, { isLoose: true }));
  mergeScan(scanEmploymentText(description, { isLoose: false }));

  const matchedSet = new Set();
  if (combinedHits['full-time']) matchedSet.add('full-time');
  if (combinedHits.freelance || combinedHits.hourly) matchedSet.add('freelance');
  if (combinedHits['fixed-term-contract'] || combinedHits.hourly) matchedSet.add('fixed-term-contract');
  if (combinedHits['part-time']) matchedSet.add('part-time');
  const matched = ['full-time', 'freelance', 'fixed-term-contract', 'part-time'].filter((t) => matchedSet.has(t));

  if (matched.length === 0) {
    const contract = extractContractLength({ job, description });
    if (contract.status === 'known') {
      return { status: 'known', types: ['fixed-term-contract'], primary: 'fixed-term-contract' };
    }
    return { status: 'unknown', types: [], primary: null };
  }

  if (combinedHits.alternative) {
    return buildAmbiguousEmployment(matched, combinedHits, combinedEvidence);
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

  const hasPermanent = combinedHits.permanent;
  const hasFullTime = combinedHits['full-time'];
  const hasFreelance = combinedHits.freelance;
  const hasHourly = combinedHits.hourly;
  const hasContract = combinedHits['fixed-term-contract'];
  const hasPartTime = combinedHits['part-time'];

  if (hasPermanent && (hasFreelance || hasHourly || hasContract || hasPartTime)) {
    return buildAmbiguousEmployment(matched, combinedHits, combinedEvidence);
  }

  if (!hasPermanent && !hasPartTime && (hasFreelance || hasHourly)) {
    if (hasHourly || hasContract || extractContractLength({ job, description }).status === 'known') {
      return { status: 'known', types: ['freelance', 'fixed-term-contract'], primary: 'freelance' };
    }
    return { status: 'known', types: ['freelance'], primary: 'freelance' };
  }

  if (!hasPermanent && !hasPartTime && hasFullTime && hasContract && !hasFreelance && !hasHourly) {
    return { status: 'known', types: ['fixed-term-contract'], primary: 'fixed-term-contract' };
  }

  if (!hasFullTime && hasPartTime && (hasFreelance || hasHourly)) {
    if (hasHourly || hasContract || extractContractLength({ job, description }).status === 'known') {
      return { status: 'known', types: ['freelance', 'fixed-term-contract', 'part-time'], primary: 'freelance' };
    }
    return { status: 'known', types: ['freelance', 'part-time'], primary: 'freelance' };
  }

  return buildAmbiguousEmployment(matched, combinedHits, combinedEvidence);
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
    if (workType === 'conflict' || workType === 'text-conflict' || !workType) {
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
      const anyMatch = employment.types.some((t) => rule.matchEmployment.includes(t));
      if (!anyMatch) return { state: 'no-match', unknownFacts: [] };
      unknownFacts.push('employment type');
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

export function siteGroupOf(job, site = null) {
  const siteStr = typeof site === 'string' ? site.trim().toLowerCase() : '';
  const sourceStr = typeof job?.source === 'string' ? job.source.trim().toLowerCase() : '';
  const raw = siteStr || sourceStr;
  if (raw === 'linkedin') return 'linkedin';
  if (raw === 'manual' || !raw) {
    if (typeof job?.url === 'string' && job.url.trim()) {
      try {
        const host = new URL(job.url.trim()).hostname.toLowerCase();
        if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
          return 'linkedin';
        }
      } catch {}
    }
  }
  return raw ? 'other' : null;
}

function effectiveNoPayAction(minPay, siteGroup) {
  if (minPay?.noPayBySiteGroup && typeof minPay.noPayBySiteGroup === 'object') {
    const linkedinAction = minPay.noPayBySiteGroup.linkedin ?? minPay.noPay ?? 'hold';
    const otherAction = minPay.noPayBySiteGroup.other ?? minPay.noPay ?? 'hold';
    if (siteGroup === 'linkedin') return linkedinAction;
    if (siteGroup === 'other') return otherAction;
    return linkedinAction === 'pick' && otherAction === 'pick' ? 'pick' : 'hold';
  }
  return minPay?.noPay ?? 'hold';
}

function evaluateMinPayRequirement(rule, minPay, salary, exchangeRates, assumptions, siteGroup = null) {
  const reqLabel = `${minPay.comparator} ${formatMoney(minPay.amount, minPay.currency, minPay.period)}${minPay.basis ? ` ${minPay.basis}` : ''}`;
  const noPayAction = effectiveNoPayAction(minPay, siteGroup);

  if (salary.status === 'none') {
    if (noPayAction === 'pick') return { status: 'pass', reason: null };
    return { status: 'unknown', reason: `Rule "${rule.id}": job does not list pay to verify minimum (${reqLabel}).` };
  }
  if (salary.status === 'negotiable') {
    if (noPayAction === 'pick') return { status: 'pass', reason: null };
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

function evaluateSingleRule(rule, { workType, workTypeTextConflict = null, employment, contractLength, salary, exchangeRates, assumptions, siteGroup = null }) {
  const matcher = evaluateMatchers(rule, { workType, employment, contractLength });
  if (matcher.state === 'no-match') {
    return { ruleId: rule.id, matched: false, status: 'skipped', failures: [], unknowns: [] };
  }

  const reqFailures = [];
  const reqUnknowns = [];

  if (rule.requireWork) {
    if (workType === 'conflict') {
      reqFailures.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job has conflicting work type evidence.` });
    } else if (workType === 'text-conflict' && workTypeTextConflict) {
      reqUnknowns.push({
        ruleId: rule.id,
        dimension: 'workType',
        reason: `Rule "${rule.id}": ${workTypeTextConflict.shortReason}; needs review (requires ${rule.requireWork.join(' or ')}).`,
      });
    } else if (!workType) {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job work type is not stated (requires ${rule.requireWork.join(' or ')}).` });
    } else if (!rule.requireWork.includes(workType)) {
      reqFailures.push({ ruleId: rule.id, dimension: 'workType', reason: `Rule "${rule.id}": job is ${workType}, but requires ${rule.requireWork.join(' or ')}.` });
    }
  }

  const empUncertainty = employment.status === 'ambiguous'
    ? (employment.uncertainty ?? `job lists mixed employment types (${employment.types.join(' or ')}).`)
    : null;

  if (rule.requireEmployment) {
    if (employment.status === 'unknown') {
      reqUnknowns.push({ ruleId: rule.id, dimension: 'employment', reason: `Rule "${rule.id}": job employment type is not stated (requires ${rule.requireEmployment.join(' or ')}).` });
    } else if (employment.status === 'ambiguous') {
      reqUnknowns.push({
        ruleId: rule.id,
        dimension: 'employment',
        reason: `Rule "${rule.id}": ${empUncertainty} Needs review (requires ${rule.requireEmployment.join(' or ')}).`,
      });
    } else if (!employment.types.some((t) => rule.requireEmployment.includes(t))) {
      reqFailures.push({
        ruleId: rule.id,
        dimension: 'employment',
        reason: `Rule "${rule.id}": job is ${employment.types.join(', ')}, but requires ${rule.requireEmployment.join(' or ')}.`,
      });
    }
  }

  if (rule.minPay) {
    const payRes = evaluateMinPayRequirement(rule, rule.minPay, salary, exchangeRates, assumptions, siteGroup);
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
    if (workTypeTextConflict && matcher.unknownFacts.includes('work type')) {
      if (reqFailures.length === 0 && reqUnknowns.length === 0) {
        return {
          ruleId: rule.id,
          matched: true,
          status: 'unknown',
          failures: [],
          unknowns: [{
            ruleId: rule.id,
            dimension: 'workType',
            reason: `Rule "${rule.id}": ${workTypeTextConflict.shortReason}; needs review.`,
          }],
        };
      }
      const detail = [...reqFailures, ...reqUnknowns].map((item) => item.reason.replace(`Rule "${rule.id}": `, '')).join('; ');
      const otherFacts = matcher.unknownFacts.filter((f) => f !== 'work type');
      const reason = otherFacts.length > 0
        ? `Rule "${rule.id}": ${workTypeTextConflict.shortReason}; ${otherFacts.join(' and ')} is not clear to check whether this rule applies (${detail}).`
        : `Rule "${rule.id}": ${workTypeTextConflict.shortReason}; needs review (${detail}).`;
      return {
        ruleId: rule.id,
        matched: true,
        status: 'unknown',
        failures: [],
        unknowns: [{
          ruleId: rule.id,
          dimension: 'matcher',
          reason,
        }],
      };
    }
    if (employment.status === 'ambiguous') {
      if (matcher.unknownFacts.includes('employment type')) {
        if (reqFailures.length === 0 && reqUnknowns.length === 0) {
          return {
            ruleId: rule.id,
            matched: true,
            status: 'unknown',
            failures: [],
            unknowns: [{
              ruleId: rule.id,
              dimension: 'employment',
              reason: `Rule "${rule.id}": ${empUncertainty} Needs review.`,
            }],
          };
        }
        const detail = [...reqFailures, ...reqUnknowns].map((item) => item.reason.replace(`Rule "${rule.id}": `, '')).join('; ');
        const otherFacts = matcher.unknownFacts.filter((f) => f !== 'employment type');
        const reason = otherFacts.length > 0
          ? `Rule "${rule.id}": ${empUncertainty} ${otherFacts.join(' and ')} is not clear to check whether this rule applies (${detail}).`
          : `Rule "${rule.id}": ${empUncertainty} Needs review (${detail}).`;
        return {
          ruleId: rule.id,
          matched: true,
          status: 'unknown',
          failures: [],
          unknowns: [{
            ruleId: rule.id,
            dimension: 'matcher',
            unknownFacts: [...matcher.unknownFacts],
            reason,
          }],
        };
      }
      if (reqFailures.length === 0 && reqUnknowns.length === 0) {
        return {
          ruleId: rule.id,
          matched: true,
          status: 'unknown',
          failures: [],
          unknowns: [{
            ruleId: rule.id,
            dimension: 'employment',
            reason: `Rule "${rule.id}": ${empUncertainty} Needs review.`,
          }],
        };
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
          unknownFacts: [...matcher.unknownFacts],
          reason: `Rule "${rule.id}": ${empUncertainty} ${factText} is not clear to check whether this rule applies (${detail}).`,
        }],
      };
    }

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
        unknownFacts: [...matcher.unknownFacts],
        reason: `Rule "${rule.id}": ${factText} is not clear to check whether this rule applies (${detail}).`,
      }],
    };
  }

  if (employment.status === 'ambiguous' && reqFailures.length === 0 && !reqUnknowns.some((u) => u.reason.includes(empUncertainty))) {
    reqUnknowns.push({
      ruleId: rule.id,
      dimension: 'employment',
      reason: `Rule "${rule.id}": ${empUncertainty} Needs review.`,
    });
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

export function evaluatePayAndContractRules({ job, description = null, priorities = null, parseSalary = null, site = null } = {}) {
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

  const workTypeTextConflict = job?.workTypeConflict === true
    ? null
    : detectWorkTypeTextConflict({ job, description });
  const workType = job?.workTypeConflict === true
    ? 'conflict'
    : (workTypeTextConflict ? 'text-conflict' : (typeof job?.workType === 'string' ? job.workType : null));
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

  const siteGroup = siteGroupOf(job, site);
  const exchangeRates = Array.isArray(priorities.exchangeRates) ? priorities.exchangeRates : [];
  const assumptions = [];
  const ruleResults = [];
  const failures = [];
  const unknowns = [];

  for (const rule of priorities.rules) {
    const res = evaluateSingleRule(rule, { workType, workTypeTextConflict, employment, contractLength, salary, exchangeRates, assumptions, siteGroup });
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
