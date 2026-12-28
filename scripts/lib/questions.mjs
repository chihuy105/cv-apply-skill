import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { countryCode, countryName, isRegionName, parseCountryInput, placeParts } from './countries.mjs';
import { systemTimeZone } from './apply-limits.mjs';
import { computeStartDate, isStartOrAvailabilityDateQuestion, parseDateAnswer } from './dates.mjs';
import { normalizeText } from './dedupe.mjs';
import { readDescriptionText } from './descriptions.mjs';
import { resolvePlaceCountries } from './location.mjs';
import { applicantOf, startDateSettings } from './settings.mjs';
import {
  KNOWN_JOB_SOURCES,
  canonicalSkillKey,
  extractSkillFromRemoteLabel,
  findCanonicalJob,
  isSkillYearsQuestionId,
  jobRoutes,
  matchSkillYearsOption,
  normalizeSkillInput,
  parseSkillYearsQuestion,
  selectApplyRoute,
  selectFormRoute,
  skillYearsIdentitySuffix,
  skillYearsQuestionId,
  verifiedJobIds,
} from './sources.mjs';
import { SCHEMA_VERSION, UserError, readDocument, readOptionalDocument, updateDocument, withLock } from './store.mjs';
import { requiresWorkElsewhere } from './work-rights.mjs';

export const SCOPES = ['never', 'region', 'currency', 'global'];
export const MAX_QUESTIONS = 2000;
export const MAX_ANSWERS = 50;
export const MAX_TEXT_ANSWER = 2000;
export const MAX_NUMBER_ANSWER = 1000000000;
export const MAX_FORMS = 300;
export const FORMS_DIR = 'forms';
const JOB_ID = new RegExp(`^(?:${KNOWN_JOB_SOURCES.join('|')}):[A-Za-z0-9_-]{1,64}$`);
export const SOURCES = ['manual', 'ai-draft'];
export const MAX_DRAFT_CANDIDATES = 5;
const ANSWER_KEYS = ['questionId', 'jobId', 'fieldKey', 'value', 'scope', 'source'];
const RULES = [
  { category: 'legal', scopes: ['never'], sensitive: true, phrases: ['non compete', 'noncompete', 'restrictive covenant', 'data protection', 'nda', 'gdpr', 'terms', 'policy', 'privacy', 'điều khoản', 'dieu khoan', 'chính sách bảo mật', 'chinh sach bao mat', 'bảo vệ dữ liệu', 'bao ve du lieu', 'xử lý dữ liệu cá nhân', 'xu ly du lieu ca nhan', 'cam kết bảo mật', 'cam ket bao mat', 'thỏa thuận bảo mật', 'thoa thuan bao mat', 'không cạnh tranh', 'khong canh tranh', 'chấp thuận', 'chap thuan'], stems: ['agree', 'consent', 'certif', 'attest', 'acknowledg', 'arbitrat', 'confidential', 'disclos', 'warrant'] },
  { category: 'background', scopes: ['never'], sensitive: true, phrases: ['background', 'lý lịch tư pháp', 'ly lich tu phap', 'tiền án', 'tien an', 'tiền sự', 'tien su', 'án tích', 'an tich', 'kiểm tra lý lịch', 'kiem tra ly lich', 'xác minh lý lịch', 'xac minh ly lich'], stems: ['criminal', 'convict', 'felon'] },
  { category: 'employer', scopes: ['never'], sensitive: false, phrases: ['previously worked', 'worked at', 'worked for', 'consulted for', 'previously employed', 'former employee', 'currently employed by'], stems: ['referr'] },
  { category: 'relocation', scopes: ['never'], sensitive: false, phrases: [], stems: ['relocat'] },
  { category: 'work-authorisation', scopes: ['region', 'never'], sensitive: true, phrases: ['right to work', 'work permit', 'permanent resident', 'green card', 'visa', 'legally'], stems: ['authori', 'sponsor', 'citizen', 'nationalit', 'immigra'] },
  { category: 'salary', scopes: ['currency', 'never'], sensitive: true, phrases: ['pay expectation', 'pay expectations', 'expected pay', 'pay range'], stems: ['salar', 'compensat', 'remunerat'] },
  { category: 'eeo', scopes: ['never', 'global'], sensitive: true, phrases: ['gender', 'race', 'age', 'hispanic', 'latino', 'latina', 'latinx', 'sexual orientation', 'transgender', 'pronoun', 'pronouns', 'lgbt', 'lgbtq', 'lgbtqia', 'giới tính', 'gioi tinh', 'dân tộc', 'dan toc', 'khuyết tật', 'khuyet tat', 'tôn giáo', 'ton giao', 'tình trạng hôn nhân', 'tinh trang hon nhan', 'xu hướng tính dục', 'xu huong tinh duc', 'cựu chiến binh', 'cuu chien binh'], stems: ['ethnic', 'veteran', 'disab'] },
  { category: 'notice', scopes: ['global', 'never'], sensitive: true, phrases: ['notice period', 'weeks notice', 'week notice', 'days notice', 'day notice', 'months notice', 'month notice'], stems: [] },
  { category: 'years', scopes: ['global', 'never'], sensitive: false, phrases: ['how many years', 'years of experience', 'years experience', 'years of professional experience'], stems: [] },
  { category: 'link', scopes: ['global', 'never'], sensitive: false, phrases: ['linkedin', 'github', 'portfolio', 'website', 'personal site', 'twitter', 'url'], stems: [] },
];
const OTHER = { category: 'other', scopes: ['never'], sensitive: false };
export const CURRENCY_CODES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'SGD', 'VND', 'JPY', 'INR', 'PLN', 'CHF', 'SEK', 'NOK', 'DKK', 'HKD', 'CNY'];
const CURRENCY_SYMBOLS = [['us$', 'USD'], ['£', 'GBP'], ['€', 'EUR'], ['₫', 'VND']];
const PERIODS = [['year', ['per year', 'a year', 'annual', 'annually', 'yearly', 'per annum']], ['month', ['per month', 'a month', 'monthly']], ['hour', ['per hour', 'an hour', 'hourly']]];
const WORK_PHRASES = ['work from home', 'on site', 'in office', 'fully remote'];
const WORK_WORDS = new Set(['remote', 'hybrid', 'onsite', 'anywhere', 'worldwide', 'global', 'flexible', 'wfh']);
const UMBRELLA_REGIONS = ['emea', 'europe', 'eu', 'apac', 'asia', 'latam', 'amer', 'americas', 'north america', 'south america', 'latin america', 'africa', 'middle east', 'mena', 'oceania', 'nordics', 'dach', 'benelux', 'international'];
const DRAFT_STOP_WORDS = new Set(['the', 'and', 'you', 'your', 'are', 'for', 'with', 'this', 'that', 'our', 'from', 'have', 'has', 'was', 'were', 'will', 'would', 'can', 'could', 'any', 'about', 'please', 'tell', 'what', 'why', 'how', 'when', 'where', 'which', 'who', 'did', 'does', 'describe', 'share', 'briefly']);
const EXTRA_CURRENCY_CODES_RE = /\b(?:THB|MYR|IDR|PHP|KRW|TWD|BRL|MXN|ZAR|AED|SAR|TRY|ILS|CZK|HUF|RON|BGN|CLP|COP|PEN|ARS|PKR|BDT|LKR|NGN|KES|EGP|UAH|RUB|KZT)\b/;
const EXTRA_CURRENCY_SYMBOLS_RE = /[¥₩₹฿₱₺₴₦₪₽]/;
const EXTRA_DOLLAR_PREFIX_RE = /(?<![a-z])(?:a|c|s|hk|nz|ca|au|sg)\$/;
const EXTRA_CURRENCY_WORDS = ['baht', 'ringgit', 'rupiah', 'peso', 'pesos', 'won', 'yen', 'rupee', 'rupees', 'dirham', 'franc', 'francs'];
const EXTRA_PERIOD_PHRASES = ['per week', 'a week', 'weekly', 'per day', 'a day', 'daily', 'biweekly', 'bi weekly', 'fortnightly', 'per fortnight', 'semi monthly', 'semimonthly'];
const SINGLE_AMOUNT_SALARY_WORDS = new Set(['number', 'numbers', 'numeric', 'numerical', 'integer', 'integers', 'digit', 'digits', 'whole']);
const SINGLE_AMOUNT_SALARY_PHRASES = ['single amount', 'single figure', 'single value', 'single number', 'one number', 'one amount', 'exact amount', 'exact number', 'no range', 'not a range'];
const SEARCH_RESULTS = 20;
const ANSWER_HINTS = 5;
const MIN_SEARCH = 2;
const MAX_SEARCH = 100;
const CHOICE_KINDS = new Set(['yes-no', 'single-choice', 'multi-choice', 'checkbox']);
export const MAX_TOMBSTONES = 2000;
export const STANDARD_TOPICS = ['work-authorisation', 'sponsorship', 'salary', 'notice', 'years', 'skill-years', 'relocation'];
export const MAX_STANDARD = 100;
export const MAX_STANDARD_TEXT = 200;
export const MAX_STANDARD_YEARS = 80;
const STANDARD_KEYS = {
  'work-authorisation': ['topic', 'value', 'country'],
  sponsorship: ['topic', 'value', 'country'],
  salary: ['topic', 'value', 'currency'],
  notice: ['topic', 'value'],
  years: ['topic', 'value'],
  'skill-years': ['topic', 'skill', 'value'],
  relocation: ['topic', 'value'],
};
const STANDARD_NOTE = 'A per-question answer saved with question answer always wins over a standard answer. Standard answers sync with your CVBuilderKit Application answers page when you run question sync; diversity (EEO), background-check and legal-consent answers never leave this computer.';
const INVISIBLE_RANGES = [[0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff]];
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join('')}]`, 'g');

export function normalizePlainSalaryDecimal(raw) {
  let text;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_NUMBER_ANSWER) return null;
    text = String(raw);
  } else if (typeof raw === 'string') {
    text = raw.replace(INVISIBLE, '').trim();
  } else {
    return null;
  }
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > MAX_NUMBER_ANSWER) return null;
  const [rawInt, rawFrac = ''] = text.split('.');
  const intPart = rawInt.replace(/^0+/, '') || '0';
  const fracPart = rawFrac.replace(/0+$/, '');
  if (intPart === String(MAX_NUMBER_ANSWER) && fracPart.length > 0) return null;
  const canonical = fracPart ? `${intPart}.${fracPart}` : intPart;
  if (String(num) !== canonical) return null;
  return { number: num, canonical };
}

export function parseCanonicalSalaryRange(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(raw);
  if (!match) return null;
  const min = normalizePlainSalaryDecimal(match[1]);
  const max = normalizePlainSalaryDecimal(match[2]);
  if (!min || !max || !(min.number < max.number)) return null;
  const canonical = `${min.canonical}-${max.canonical}`;
  if (raw !== canonical) return null;
  return { min: min.number, max: max.number, canonical };
}

export function parseLocalSalaryRange(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(INVISIBLE, '').trim();
  const match = /^(\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)(?:\s*[-–—]\s*|\s+to\s+)(\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/i.exec(trimmed);
  if (!match) return null;
  const min = normalizePlainSalaryDecimal(match[1].replace(/,/g, ''));
  const max = normalizePlainSalaryDecimal(match[2].replace(/,/g, ''));
  if (!min || !max || !(min.number < max.number)) return null;
  return { min: min.number, max: max.number, canonical: `${min.canonical}-${max.canonical}` };
}

export function normalizeRegionKey(raw) {
  return String(raw ?? '').replace(INVISIBLE, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
const NEGATION_WORDS = new Set(['not', 'no', 'never', 'neither', 'nor', 'without', 'unable', 'cannot', 'ineligible', 'exempt', 'except', 't', 'dont', 'wont', 'arent', 'cant', 'isnt', 'doesnt', 'didnt', 'havent', 'hasnt', 'wouldnt', 'couldnt']);
const OVERALL_YEARS_WORDS = new Set(['how', 'many', 'years', 'year', 'of', 'total', 'overall', 'professional', 'work', 'working', 'experience', 'do', 'you', 'have', 'what', 'is', 'your', 'number', 'full', 'time', 'paid']);
const AUTHORISED_WORDS = new Set(['are', 'you', 'legally', 'lawfully', 'authorized', 'authorised', 'eligible', 'to', 'work', 'in', 'the', 'for', 'which', 'country', 'applying', 'apply', 'this', 'role', 'position', 'job', 'location', 'do', 'have', 'right', 'is', 'currently']);
const SPONSORSHIP_WORDS = new Set(['will', 'you', 'now', 'or', 'in', 'the', 'future', 'require', 'need', 'sponsorship', 'for', 'employment', 'visa', 'status', 'e', 'g', 'h', '1b', 'etc', 'to', 'work', 'this', 'role', 'position', 'job', 'location', 'country', 'do', 'does', 'would', 'any', 'an', 'a', 'immigration', 'which', 'applying', 'are', 'be', 'is']);
const NOTICE_WORDS = new Set(['what', 'is', 'your', 'notice', 'period', 'current', 'how', 'long', 'the']);
const RELOCATION_WORDS = new Set(['are', 'you', 'willing', 'to', 'relocate', 'relocating', 'relocation', 'open', 'would', 'be', 'do', 'consider', 'if', 'required', 'for', 'this', 'role', 'position', 'job', 'the', 'a', 'new', 'city']);
const PAY_INTENT_STEMS = ['expect', 'desir', 'target'];
const PAY_HISTORY_WORDS = new Set(['current', 'currently', 'previous', 'prior', 'last', 'past', 'existing', 'present', 'minimum', 'min', 'bonus', 'equity', 'commission', 'history']);
const LOCATION_LABELS = new Set(['location', 'current location', 'your location', 'what is your location', 'what is your current location', 'where are you located', 'where are you currently located', 'where are you based', 'where are you currently based', 'where do you live', 'where do you currently live']);
const CITY_LABELS = new Set(['city', 'current city', 'city of residence', 'current city of residence', 'what city do you live in', 'which city do you live in']);
const COUNTRY_LABELS = new Set(['country', 'country of residence', 'current country of residence', 'what is your country of residence', 'what is your current country of residence', 'which country do you live in', 'what country do you live in', 'which country are you based in', 'in which country do you reside', 'in which country do you currently reside']);
const SHORT_COUNTRY_TOKENS = new Set(['us', 'uk', 'usa']);
const SHORT_COUNTRY_CAPITALS = /\b(?:USA|US|UK)\b|\bU\.S\.|\bU\.K\./;

function legacyQuestionIdFor(label) {
  return `q-${createHash('sha256').update(normalizeText(label)).digest('hex').slice(0, 12)}`;
}

export function questionIdFor(label) {
  const suffix = skillYearsIdentitySuffix(label);
  if (suffix !== null) {
    return `q-${createHash('sha256').update(`${normalizeText(label)}\0skill:${suffix}`).digest('hex').slice(0, 12)}`;
  }
  return legacyQuestionIdFor(label);
}

function ruleFor(text, block, rawLabel = null) {
  if (block === 'eeoc') return RULES.find((rule) => rule.category === 'eeo');
  const padded = ` ${text} `;
  const tokens = text.split(' ').filter(Boolean);
  for (const rule of RULES) {
    if (rule.phrases.some((phrase) => padded.includes(` ${phrase} `)) || rule.stems.some((stem) => tokens.some((token) => token.startsWith(stem)))) {
      return rule;
    }
    if (rule.category === 'years' && rawLabel && parseSkillYearsQuestion(rawLabel) !== null) {
      return rule;
    }
  }
  return OTHER;
}

export function classifyField({ label, kind, multiline = false, block = null }) {
  const matched = ruleFor(normalizeText(label), block, label);
  const rule = matched.category === 'link' && (kind !== 'text' || multiline) ? OTHER : matched;
  const parsedSkillYears = rule.category === 'years' ? parseSkillYearsQuestion(label) : null;
  const answerKind = kind === 'date'
    ? 'date'
    : (rule.category === 'years' && kind === 'text' && !multiline && parsedSkillYears?.mode !== 'threshold' ? 'number' : kind);
  return {
    category: rule.category,
    scopes: multiline || kind === 'date' ? ['never'] : [...rule.scopes],
    sensitive: rule.sensitive,
    kind: answerKind,
    unit: rule.category === 'years' && answerKind === 'number' ? 'years' : null,
    draftable: matched === OTHER && kind === 'text' && multiline === true,
  };
}

export function categoryOfText(label) {
  const raw = String(label ?? '');
  return ruleFor(normalizeText(raw), null, raw).category;
}

export function isSensitiveCategory(category) {
  return (RULES.find((rule) => rule.category === category) ?? OTHER).sensitive;
}

export function mentionsSensitive(text) {
  const normalized = normalizeText(String(text ?? ''));
  const padded = ` ${normalized} `;
  const tokens = normalized.split(' ').filter(Boolean);
  return RULES.some((rule) => rule.sensitive && (rule.phrases.some((phrase) => padded.includes(` ${phrase} `)) || rule.stems.some((stem) => tokens.some((token) => token.startsWith(stem)))));
}

function stripWorkWords(text) {
  let padded = ` ${text} `;
  for (const phrase of WORK_PHRASES) padded = padded.split(` ${phrase} `).join(' ');
  return padded.split(' ').filter((token) => token && !WORK_WORDS.has(token)).join(' ');
}

export function regionKey(location) {
  if (typeof location !== 'string') return null;
  const parts = location.split(/[;|/&]|\bor\b|\band\b/i).map((part) => stripWorkWords(normalizeText(part))).filter(Boolean);
  if (parts.length !== 1) return null;
  const padded = ` ${parts[0]} `;
  return UMBRELLA_REGIONS.some((region) => padded.includes(` ${region} `)) ? null : parts[0];
}

export function currencyKey(label) {
  const rawText = String(label ?? '').normalize('NFKC');
  const raw = rawText.toLowerCase();
  const padded = ` ${normalizeText(String(label ?? ''))} `;
  if (
    EXTRA_CURRENCY_CODES_RE.test(rawText) ||
    EXTRA_CURRENCY_SYMBOLS_RE.test(raw) ||
    EXTRA_DOLLAR_PREFIX_RE.test(raw) ||
    EXTRA_CURRENCY_WORDS.some((word) => padded.includes(` ${word} `)) ||
    EXTRA_PERIOD_PHRASES.some((phrase) => padded.includes(` ${phrase} `))
  ) {
    return null;
  }
  const codes = new Set(CURRENCY_CODES.filter((code) => padded.includes(` ${code.toLowerCase()} `)));
  for (const [symbol, code] of CURRENCY_SYMBOLS) if (raw.includes(symbol)) codes.add(code);
  const periods = PERIODS.filter(([, words]) => words.some((word) => padded.includes(` ${word} `))).map(([period]) => period);
  if (codes.size !== 1 || periods.length !== 1) return null;
  return `${[...codes][0]}/${periods[0]}`;
}

export function requireJobId(raw) {
  if (typeof raw !== 'string' || !JOB_ID.test(raw)) throw new UserError('jobId must be a job id from job list, such as greenhouse:4012345 or lever:<posting id>.');
  return raw;
}

function formPath(home, jobId) {
  return join(home, FORMS_DIR, `${jobId.replace(':', '_')}.json`);
}

function formExists(home, jobId) {
  return existsSync(formPath(home, requireJobId(jobId)));
}

function readJobsMapSafe(home) {
  try {
    return readDocument(home, 'jobs').jobs ?? {};
  } catch {
    return {};
  }
}

function readConfigSafe(home) {
  try {
    return readDocument(home, 'config');
  } catch {
    return null;
  }
}

function readPinnedFormId(home, canonicalId) {
  const planPath = join(home, 'submissions', `${canonicalId.replace(':', '_')}`, 'plan.json');
  if (!existsSync(planPath)) return null;
  try {
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    if (plan?.routePinned === true && typeof plan.route?.id === 'string' && formExists(home, plan.route.id)) {
      return plan.route.id;
    }
  } catch {}
  return null;
}

function resolveJobAndFormId(home, requestedId, { routeId = null, route = null, config = null } = {}) {
  const jobs = readJobsMapSafe(home);
  const job = findCanonicalJob(jobs, requestedId);
  const canonicalId = job ? job.id : requestedId;
  let formId = requestedId;
  if (routeId) {
    formId = routeId;
  } else if (job) {
    if (route !== null && route !== undefined && route !== '') {
      formId = selectApplyRoute(job, { config, route }).id;
    } else if (requestedId !== canonicalId && formExists(home, requestedId)) {
      formId = requestedId;
    } else {
      const pinnedId = readPinnedFormId(home, canonicalId);
      const applyRouteId = selectApplyRoute(job, { config })?.id;
      const formRouteId = selectFormRoute(job)?.id;
      const anyExisting = jobRoutes(job).find((entry) => formExists(home, entry.id))?.id ?? null;
      if (pinnedId) formId = pinnedId;
      else if (applyRouteId && formExists(home, applyRouteId)) formId = applyRouteId;
      else if (formRouteId && formExists(home, formRouteId)) formId = formRouteId;
      else if (anyExisting) formId = anyExisting;
      else formId = canonicalId;
    }
  } else if (route !== null && route !== undefined && route !== '') {
    throw new UserError(`${requestedId} is not in jobs.json; run job list to find the job id.`);
  }
  const verifiedIds = new Set(job ? verifiedJobIds(job) : [canonicalId]);
  return { job, jobs, canonicalId, formId, verifiedIds };
}

export function saveForm(home, jobId, form) {
  const id = requireJobId(jobId);
  withLock(home, () => {
    const dir = join(home, FORMS_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = formPath(home, id);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, jobId: id, ...form }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({ path: join(dir, name), mtimeMs: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files.slice(0, Math.max(0, files.length - MAX_FORMS))) rmSync(file.path, { force: true });
  });
}

export function linkedInFormProgress(form) {
  if (!form || form.source !== 'linkedin') return null;
  const raw = form.progress;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      state: 'partial',
      complete: false,
      legacy: true,
      needs: 'continue',
      step: null,
      unsavable: false,
      updatedAt: typeof form.fetchedAt === 'string' ? form.fetchedAt : null,
      completedAt: null,
    };
  }
  const isComplete = raw.state === 'complete' && raw.complete === true && raw.unsavable !== true;
  const state = isComplete ? 'complete' : 'partial';
  const needs = state === 'complete'
    ? null
    : (['needs-cv', 'needs-answer', 'continue'].includes(raw.needs) ? raw.needs : 'continue');
  const step = raw.step && typeof raw.step === 'object' && !Array.isArray(raw.step) &&
    Number.isInteger(raw.step.current) && Number.isInteger(raw.step.total) &&
    raw.step.current >= 1 && raw.step.total >= 1
    ? { current: raw.step.current, total: raw.step.total }
    : null;
  return {
    state,
    complete: state === 'complete',
    legacy: false,
    needs,
    step,
    unsavable: raw.unsavable === true,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : (typeof form.fetchedAt === 'string' ? form.fetchedAt : null),
    completedAt: state === 'complete' && typeof raw.completedAt === 'string' ? raw.completedAt : null,
  };
}

function linkedInFormNext({ jobId, routeJobId, progress, counts }) {
  const flag = routeJobId && routeJobId !== jobId ? ` --route ${routeJobId}` : '';
  if (progress.state === 'complete') {
    if (counts.requiredToAsk > 0 || counts.toAsk > 0) {
      return `Answer the open questions (question answer${flag}), then run apply prepare ${jobId}${flag} and apply fill ${jobId}.`;
    }
    return `All observed LinkedIn Easy Apply questions are recorded; run apply prepare ${jobId}${flag} before filling.`;
  }
  if (counts.requiredToAsk > 0) {
    return `Answer the open questions (question answer${flag}), then run apply prepare ${jobId}${flag} and only with the user's approval run apply fill ${jobId} --approve-plan <planSha256> to continue reading.`;
  }
  if (progress.needs === 'needs-cv') {
    return `LinkedIn stopped before the end because it needs the CV uploaded or selected; run apply prepare ${jobId}${flag}, show the plan to the user, and only with their approval run apply fill ${jobId} --approve-plan <planSha256> to continue reading.`;
  }
  if (progress.legacy) {
    return `This saved LinkedIn Easy Apply form has no completion record; run apply prepare ${jobId}${flag}, show the plan to the user, and only with their approval run apply fill ${jobId} --approve-plan <planSha256> to verify the whole dialog.`;
  }
  return `This LinkedIn Easy Apply form is only partially read; run apply prepare ${jobId}${flag}, show the plan to the user, and only with their approval run apply fill ${jobId} --approve-plan <planSha256> to continue reading.`;
}

export function loadForm(home, jobId, { missingJobId = null } = {}) {
  const id = requireJobId(jobId);
  const labelId = missingJobId ?? id;
  const path = formPath(home, id);
  if (!existsSync(path)) throw new UserError(`cv-apply has not read the application form of ${labelId} yet; run apply questions ${labelId} first.`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.fields) || !Array.isArray(doc.standard) || !Array.isArray(doc.onScreenOnly)) {
    throw new UserError(`The saved form of ${labelId} cannot be read; run apply questions ${labelId} again.`);
  }
  return doc;
}

export function bankOf(doc) {
  if (!Array.isArray(doc.questions)) doc.questions = [];
  for (const entry of doc.questions) {
    if (!Array.isArray(entry.answers)) entry.answers = [];
  }
  return doc.questions;
}

export function syncStateOf(doc) {
  if (!doc.sync || typeof doc.sync !== 'object' || Array.isArray(doc.sync)) doc.sync = {};
  const sync = doc.sync;
  if (typeof sync.accountEmail !== 'string') sync.accountEmail = null;
  if (typeof sync.boundAt !== 'string') sync.boundAt = null;
  if (typeof sync.lastSyncAt !== 'string') sync.lastSyncAt = null;
  if (!Array.isArray(sync.tombstones)) sync.tombstones = [];
  if (!Array.isArray(sync.preservedLocalStandard)) sync.preservedLocalStandard = [];
  if (typeof sync.salaryRangeRefusedNoticedAt !== 'string') sync.salaryRangeRefusedNoticedAt = null;
  if (typeof sync.skillYearsRefusedNoticedAt !== 'string') sync.skillYearsRefusedNoticedAt = null;
  return sync;
}

function tombstoneLinked(doc, questionId, removed, now) {
  const linked = removed.filter((answer) => answer.remote && typeof answer.remote.id === 'string');
  if (linked.length === 0) return;
  const sync = syncStateOf(doc);
  for (const answer of linked) {
    sync.tombstones = sync.tombstones.filter((stone) => stone.remoteId !== answer.remote.id);
    sync.tombstones.push({ remoteId: answer.remote.id, updatedAt: typeof answer.remote.updatedAt === 'string' ? answer.remote.updatedAt : null, questionId, forgottenAt: now });
  }
  if (sync.tombstones.length > MAX_TOMBSTONES) sync.tombstones.splice(0, sync.tombstones.length - MAX_TOMBSTONES);
}

function optionHint(options) {
  const shown = options.slice(0, 20).map((option) => JSON.stringify(option)).join(', ');
  return options.length > 20 ? `${shown} and ${options.length - 20} more` : shown;
}

function foldText(text) {
  return normalizeText(text).normalize('NFD').replace(/\p{M}+/gu, '').replace(/đ/g, 'd');
}

function matchOptions(options, query) {
  const folded = foldText(query);
  const tokens = folded.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];
  const ranked = [];
  options.forEach((option, index) => {
    const text = foldText(option);
    if (!tokens.every((token) => text.includes(token))) return;
    const rank = text === folded ? 0 : text.startsWith(folded) ? 1 : text.includes(folded) ? 2 : 3;
    ranked.push({ option, rank, index });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((item) => item.option);
}

function choiceRefusal(value, options, search) {
  if (!search) return `value must be exactly one of the form's options: ${optionHint(options)}.`;
  const near = typeof value === 'string' ? matchOptions(options, value).slice(0, ANSWER_HINTS) : [];
  const found = near.length > 0 ? `closest options: ${near.map((option) => JSON.stringify(option)).join(', ')}` : 'no option contains those words';
  return `value must be exactly one of the form's ${options.length} options; ${found}. Find the exact text with question options <jobId> <questionId> --search <words>.`;
}

export function checkValue(value, kind, options, { search = false, placeholder = '', dateHint = '' } = {}) {
  if (kind === 'text') {
    if (typeof value !== 'string') throw new UserError('value must be text for this question.');
    const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ').trim();
    if (!text) throw new UserError('value must not be empty.');
    if (text.length > MAX_TEXT_ANSWER) throw new UserError(`value must be at most ${MAX_TEXT_ANSWER} characters.`);
    return text;
  }
  if (kind === 'date') {
    const parsed = parseDateAnswer(value, { placeholder, dateHint });
    if (parsed === null) throw new UserError('value must be a valid calendar date in YYYY-MM-DD format (for example 2027-01-15).');
    return parsed;
  }
  if (kind === 'number') {
    const parsed = normalizePlainSalaryDecimal(value);
    if (parsed === null) throw new UserError('value must be a number of 0 or more for this question.');
    return parsed.number;
  }
  if (kind === 'yes-no' || kind === 'single-choice') {
    if (typeof value !== 'string' || !options.includes(value)) throw new UserError(choiceRefusal(value, options, search));
    return value;
  }
  if (kind === 'multi-choice') {
    if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length || value.some((item) => typeof item !== 'string' || !options.includes(item))) {
      throw new UserError(`value must be a list of one or more different options, each exactly one of: ${optionHint(options)}.`);
    }
    return [...value];
  }
  if (kind === 'checkbox') {
    if (typeof value !== 'boolean') throw new UserError('value must be true (ticked) or false (not ticked) for this question.');
    return value;
  }
  throw new UserError(`cv-apply cannot save an answer for a ${kind} question.`);
}

export function reuseKey(answer) {
  if (answer.scope === 'global') return 'global';
  if (answer.scope === 'region' && answer.region) return `region:${answer.region}`;
  if (answer.scope === 'currency' && answer.currency) return `currency:${answer.currency}`;
  return `job:${answer.jobId}`;
}

function reuseNote(answer) {
  if (answer.scope === 'global') return 'Reused for every job that asks this question with the same kind of answer and the same options.';
  if (answer.scope === 'region' && answer.region) return `Reused only for jobs whose location reads "${answer.region}".`;
  if (answer.scope === 'region') return `Used only for ${answer.jobId}, because its location does not name one single place.`;
  if (answer.scope === 'currency' && answer.currency) {
    const [code, period] = answer.currency.split('/');
    return `Reused only when the question asks in ${code} per ${period}.`;
  }
  if (answer.scope === 'currency') return `Used only for ${answer.jobId}, because the question names no single currency and period.`;
  return `Used only for ${answer.jobId}.`;
}

function trimAnswers(entry) {
  while (entry.answers.length > MAX_ANSWERS) {
    const scoped = entry.answers.filter((answer) => answer.scope !== 'global');
    const pool = scoped.length > 0 ? scoped : entry.answers;
    const oldest = pool.reduce((a, b) => (String(b.savedAt) < String(a.savedAt) ? b : a));
    entry.answers.splice(entry.answers.indexOf(oldest), 1);
  }
}

function publicAnswer(answer) {
  return { value: answer.value, kind: answer.kind, scope: answer.scope, givenFor: answer.jobId, region: answer.region ?? null, currency: answer.currency ?? null, source: answer.source ?? 'manual', savedAt: answer.savedAt };
}

function isDraftAnswer(answer) {
  return answer.draftable === true && answer.kind === 'text' && typeof answer.value === 'string';
}

function labelTokens(text) {
  return new Set(normalizeText(typeof text === 'string' ? text : '').split(' ').filter((token) => token.length >= 3 && !DRAFT_STOP_WORDS.has(token)));
}

function labelSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

function draftCandidates({ bank, field, jobId, verifiedIds = new Set([jobId]), jobs }) {
  const target = labelTokens(field.label);
  const found = [];
  for (const entry of bank) {
    const similarity = entry.id === field.questionId ? 1 : labelSimilarity(target, labelTokens(entry.text));
    for (const answer of entry.answers) {
      if (verifiedIds.has(answer.jobId) || !isDraftAnswer(answer)) continue;
      const job = jobs[answer.jobId] ?? null;
      found.push({
        questionId: entry.id,
        label: entry.text ?? null,
        value: answer.value,
        source: answer.source ?? 'manual',
        givenFor: answer.jobId,
        jobTitle: job?.title ?? null,
        company: job?.company ?? null,
        savedAt: answer.savedAt,
        similarity: Math.round(similarity * 100) / 100,
      });
    }
  }
  found.sort((a, b) => b.similarity - a.similarity || String(b.savedAt).localeCompare(String(a.savedAt)));
  const seen = new Set();
  const picked = [];
  for (const candidate of found) {
    const key = normalizeText(candidate.value);
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(candidate);
    if (picked.length === MAX_DRAFT_CANDIDATES) break;
  }
  return picked;
}

function sameList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]);
}

function optionsStillMatch(answer, field, kind) {
  if (kind === 'checkbox') return sameList(answer.options, field.options);
  if (kind === 'yes-no' || kind === 'single-choice') return field.options.includes(answer.value);
  if (kind === 'multi-choice') return Array.isArray(answer.value) && answer.value.every((item) => field.options.includes(item));
  return true;
}

function valueFitsNumberInput(value) {
  if (typeof value === 'number') return salaryValueFitsField(value, { label: '' }, { kind: 'number' });
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && salaryValueFitsField(value, { label: '' }, { kind: 'number' });
}

const INCOMPATIBLE_REFUSALS = new Set(['salary-single-amount-required', 'number-value-required', 'date-value-required', 'kind-changed']);

function refusal(answer, { field, classified, jobId, verifiedIds = new Set([jobId]), region, currency }) {
  if (field?.fieldKey === 'linkedin-email' && answer.linkedinEmailChoice !== true) {
    return 'contact-question-conflict';
  }
  if (classified.kind === 'date') {
    if (answer.kind !== 'date' && answer.kind !== 'text') return 'kind-changed';
    if (parseDateAnswer(answer.value, { placeholder: field.placeholder ?? '', dateHint: field.dateHint ?? '' }) === null) {
      return 'date-value-required';
    }
  } else if (classified.kind === 'number') {
    if (answer.kind !== 'number' && answer.kind !== 'text') return 'kind-changed';
    if (!valueFitsNumberInput(answer.value)) return classified.category === 'salary' ? 'salary-single-amount-required' : 'number-value-required';
  } else if (answer.kind !== classified.kind) {
    if (!(answer.kind === 'number' && classified.kind === 'text' && field.multiline !== true && valueFitsNumberInput(answer.value))) {
      return 'kind-changed';
    }
  }
  if (!classified.scopes.includes(answer.scope)) return 'scope-changed';
  if (!optionsStillMatch(answer, field, classified.kind)) return 'options-changed';
  if (answer.jobId === jobId || verifiedIds.has(answer.jobId) || answer.scope === 'global') return null;
  if (answer.scope === 'region') {
    if (region === null || !answer.region) return 'region-unknown';
    return answer.region === region ? null : 'region-differs';
  }
  if (answer.scope === 'currency') {
    if (currency === null || !answer.currency) return 'currency-unknown';
    if (answer.currency !== currency) return 'currency-differs';
    if (classified.category === 'salary' && !salaryValueFitsField(answer.value, field, classified)) return 'salary-single-amount-required';
    return null;
  }
  return 'job-only';
}

function labelWords(text) {
  return normalizeText(String(text ?? '')).split(' ').filter(Boolean);
}

function onlyWords(words, allowed) {
  return words.length > 0 && words.every((word) => allowed.has(word));
}

function splitCountries(label) {
  const raw = String(label ?? '');
  const words = labelWords(raw);
  const capitals = SHORT_COUNTRY_CAPITALS.test(raw);
  const codes = new Set();
  const rest = [];
  let collision = false;
  for (let index = 0; index < words.length;) {
    let used = 0;
    for (let size = Math.min(3, words.length - index); size >= 1; size -= 1) {
      const gram = words.slice(index, index + size).join(' ');
      const code = countryCode(gram);
      if (!code || (SHORT_COUNTRY_TOKENS.has(gram.replace(/ /g, '')) && !capitals)) continue;
      if (isRegionName(gram)) collision = true;
      codes.add(code);
      used = size;
      break;
    }
    if (used === 0) {
      rest.push(words[index]);
      index += 1;
    } else {
      index += used;
    }
  }
  return { codes, rest, collision };
}

function placeCountry(location) {
  if (typeof location !== 'string' || regionKey(location) === null) return null;
  const place = placeParts(location);
  if (!place.country) return null;
  return isRegionName(place.query.split(', ').at(-1)) ? null : place.country;
}

function jobOnlyCountry(job) {
  const country = placeCountry(job?.location);
  if (!country) return null;
  const resolved = resolvePlaceCountries(job?.location);
  if (resolved.length !== 1 || resolved[0] !== country) return null;
  if (requiresWorkElsewhere(job?.descriptionText, country)) return null;
  return country;
}

function fieldRegionKey(job, field, classified) {
  const base = regionKey(job?.location);
  if (base === null) return null;
  if (classified?.category !== 'work-authorisation') return base;
  if (splitCountries(field?.label).codes.size > 0) return base;
  const resolved = resolvePlaceCountries(job?.location);
  if (resolved.length > 1) return null;
  if (resolved.length === 1 && requiresWorkElsewhere(job?.descriptionText, resolved[0])) return null;
  return base;
}

function workIntent(label) {
  const { codes, rest, collision } = splitCountries(label);
  if (collision || codes.size > 1) return null;
  const country = codes.size === 1 ? [...codes][0] : null;
  if (rest.some((word) => word.startsWith('sponsor'))) {
    if (!rest.includes('sponsorship') || !(rest.includes('require') || rest.includes('need'))) return null;
    return onlyWords(rest, SPONSORSHIP_WORDS) ? { topic: 'sponsorship', country } : null;
  }
  if (!onlyWords(rest, AUTHORISED_WORDS) || !rest.includes('work')) return null;
  return rest.some((word) => word.startsWith('authori') || word === 'eligible' || word === 'right') ? { topic: 'work-authorisation', country } : null;
}

function overallYears(words) {
  return onlyWords(words, OVERALL_YEARS_WORDS) && words.includes('experience') && (words.includes('years') || words.includes('year'));
}

function expectedPay(words) {
  return words.some((word) => PAY_INTENT_STEMS.some((stem) => word.startsWith(stem))) && !words.some((word) => PAY_HISTORY_WORDS.has(word));
}

function isSingleAmountSalaryLabel(label) {
  const words = labelWords(label);
  if (words.some((word) => SINGLE_AMOUNT_SALARY_WORDS.has(word))) return true;
  const padded = ` ${normalizeText(String(label ?? ''))} `;
  return SINGLE_AMOUNT_SALARY_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
}

export function salaryValueFitsField(value, field, classified) {
  if (normalizePlainSalaryDecimal(typeof value === 'string' ? value.replace(INVISIBLE, '') : value) !== null) return true;
  return classified.kind !== 'number' && !isSingleAmountSalaryLabel(field?.label);
}

function incompatibleStandardNumberReason({ standard = [], field, classified }) {
  if (classified.kind !== 'number' || field.multiline === true || String(field.description ?? '').trim() !== '' || field.block === 'eeoc') return null;
  const words = labelWords(field.label);
  if (words.some((word) => NEGATION_WORDS.has(word))) return null;
  if (classified.category === 'salary') {
    const currency = currencyKey(field.label);
    if (currency !== null && expectedPay(words) && standardEntry(standard, 'salary', null, currency)) {
      return 'salary-single-amount-required';
    }
  } else if (classified.category === 'notice') {
    if (words.includes('notice') && onlyWords(words, NOTICE_WORDS) && standardEntry(standard, 'notice')) {
      return 'number-value-required';
    }
  }
  return null;
}

function willingToRelocate(words) {
  return onlyWords(words, RELOCATION_WORDS) && words.some((word) => word.startsWith('relocat')) && words.some((word) => word === 'willing' || word === 'open' || word === 'consider');
}

function standardEntry(standard, topic, country = null, currency = null, skillKey = null) {
  return standard.find((item) => (
    item.topic === topic &&
    item.country === country &&
    item.currency === currency &&
    (topic !== 'skill-years' || item.skillKey === skillKey)
  )) ?? null;
}

function fromEntry(entry, scope) {
  return entry ? {
    value: entry.value,
    scope,
    topic: entry.topic,
    country: entry.country,
    currency: entry.currency,
    ...(entry.skill ? { skill: entry.skill } : {}),
    ...(entry.skillKey ? { skillKey: entry.skillKey } : {}),
    savedAt: entry.savedAt,
  } : null;
}

function applicantPlace(field, kind, applicant) {
  if (!applicant || typeof applicant.location !== 'string' || !applicant.location.trim()) return null;
  const label = normalizeText(String(field.label ?? ''));
  const place = placeParts(applicant.location);
  const base = { scope: 'global', topic: 'location', country: null, currency: null, savedAt: applicant.confirmedAt };
  if (kind === 'text' && LOCATION_LABELS.has(label) && place.query) return { ...base, value: place.query };
  if (kind === 'text' && CITY_LABELS.has(label) && place.city) return { ...base, value: place.city };
  if (!COUNTRY_LABELS.has(label)) return null;
  const country = placeCountry(applicant.location);
  if (!country) return null;
  if (kind === 'text') return { ...base, value: countryName(country) };
  if (kind !== 'single-choice') return null;
  const hits = (Array.isArray(field.options) ? field.options : []).filter((option) => countryCode(option) === country);
  return hits.length === 1 ? { ...base, value: hits[0] } : null;
}

export function matchStandard({ standard = [], applicant = null, field, classified, job }) {
  if (field.multiline === true || String(field.description ?? '').trim() !== '' || field.block === 'eeoc') return null;
  const kind = classified.kind;
  const choice = kind === 'yes-no' || kind === 'single-choice';
  const words = labelWords(field.label);
  if (words.some((word) => NEGATION_WORDS.has(word))) return null;
  let found = null;
  if (classified.category === 'years') {
    if (kind === 'number' && overallYears(words)) {
      found = fromEntry(standardEntry(standard, 'years'), 'global');
    } else {
      const parsed = parseSkillYearsQuestion(field.label);
      if (parsed) {
        const entry = standardEntry(standard, 'skill-years', null, null, parsed.skillKey);
        if (entry) {
          if (parsed.mode === 'value' && (kind === 'number' || kind === 'text')) {
            if (!parsed.wholeNumberOnly || Number.isInteger(entry.value)) {
              found = {
                value: kind === 'text' ? String(entry.value) : entry.value,
                scope: 'global',
                topic: 'skill-years',
                country: null,
                currency: null,
                skill: entry.skill,
                savedAt: entry.savedAt,
              };
            }
          } else if (kind === 'single-choice' || kind === 'yes-no') {
            const option = matchSkillYearsOption(Array.isArray(field.options) ? field.options : [], entry.value, parsed, kind);
            if (option !== null) {
              found = {
                value: option,
                scope: 'global',
                topic: 'skill-years',
                country: null,
                currency: null,
                skill: entry.skill,
                savedAt: entry.savedAt,
              };
            }
          }
        }
      }
    }
  } else if (classified.category === 'notice') {
    if (kind === 'text' && words.includes('notice') && onlyWords(words, NOTICE_WORDS)) found = fromEntry(standardEntry(standard, 'notice'), 'global');
  } else if (classified.category === 'salary') {
    const currency = currencyKey(field.label);
    if (currency !== null && (kind === 'text' || kind === 'number' || choice) && expectedPay(words)) {
      const candidate = standardEntry(standard, 'salary', null, currency);
      if (candidate && salaryValueFitsField(candidate.value, field, classified)) found = fromEntry(candidate, 'currency');
    }
  } else if (classified.category === 'relocation') {
    if (choice && willingToRelocate(words)) found = fromEntry(standardEntry(standard, 'relocation'), 'global');
  } else if (classified.category === 'work-authorisation') {
    const intent = choice ? workIntent(field.label) : null;
    const country = intent ? intent.country ?? jobOnlyCountry(job) : null;
    if (country) found = fromEntry(standardEntry(standard, intent.topic, country), 'region');
  } else if (classified.category === 'other') {
    found = applicantPlace(field, kind, applicant);
  }
  if (!found) return null;
  let value;
  try {
    value = checkValue(found.value, kind, Array.isArray(field.options) ? field.options : []);
  } catch {
    return null;
  }
  if (typeof value === 'string' && value.includes('\n')) return null;
  return {
    state: 'saved',
    value,
    scope: found.scope,
    givenFor: null,
    source: 'manual',
    origin: 'standard-answer',
    savedAt: found.savedAt,
    standard: {
      topic: found.topic,
      country: found.country,
      currency: found.currency,
      ...(found.topic === 'skill-years' ? { skill: found.skill } : {}),
    },
  };
}

function findBankEntryForField(bank, field) {
  const fieldParsed = parseSkillYearsQuestion(field.label);
  const exact = bank.find((item) => item.id === field.questionId);
  if (exact) {
    if (fieldParsed) {
      const entryParsed = parseSkillYearsQuestion(exact.text);
      if (entryParsed && entryParsed.skillKey !== fieldParsed.skillKey) return null;
    }
    return exact;
  }
  if (fieldParsed && skillYearsIdentitySuffix(field.label) !== null) {
    const legacyId = legacyQuestionIdFor(field.label);
    const legacy = bank.find((item) => item.id === legacyId);
    if (legacy) {
      const entryParsed = parseSkillYearsQuestion(legacy.text);
      if (entryParsed && entryParsed.skillKey === fieldParsed.skillKey) return legacy;
    }
  }
  return null;
}

export function resolveField({ bank, field, job, jobs = {}, standard = [], applicant = null, verifiedIds = null, startDateSetting = null, now = new Date().toISOString(), timeZone = systemTimeZone() }) {
  const ids = verifiedIds ?? new Set(verifiedJobIds(job));
  const classified = classifyField(field);
  const question = {
    questionId: field.questionId,
    fieldKey: field.fieldKey,
    label: field.label,
    description: field.description ?? '',
    required: field.required === true,
    kind: classified.kind,
    controlKind: field.kind,
    unit: classified.unit,
    multiline: field.multiline === true,
    ...(typeof field.placeholder === 'string' && field.placeholder ? { placeholder: field.placeholder } : {}),
    ...(typeof field.dateHint === 'string' && field.dateHint ? { dateHint: field.dateHint } : {}),
    ...(Number.isInteger(field.maxLength) && field.maxLength > 0 ? { maxLength: field.maxLength } : {}),
    ...(Number.isInteger(field.maxLength) && field.maxLength > 0 && typeof field.maxLengthMode === 'string' && field.maxLengthMode ? { maxLengthMode: field.maxLengthMode } : {}),
    ...(field.recheck === true ? { recheck: true } : {}),
    options: field.search === true ? [] : field.options,
    optionCount: Array.isArray(field.options) ? field.options.length : 0,
    search: field.search === true,
    category: classified.category,
    scopes: classified.scopes,
    sensitive: classified.sensitive,
    draftable: classified.draftable,
    block: field.block ?? null,
  };
  const ask = (reason) => ({ ...question, answer: classified.draftable ? { state: 'ask', reason, draftCandidates: draftCandidates({ bank, field, jobId: job.id, verifiedIds: ids, jobs }) } : { state: 'ask', reason } });
  const fallback = (reason) => {
    const matched = matchStandard({ standard, applicant, field, classified, job });
    if (matched) return { ...question, answer: matched };
    if (classified.kind === 'date' && startDateSetting && isStartOrAvailabilityDateQuestion(field.label)) {
      const computedDate = computeStartDate(startDateSetting, { now, timeZone });
      return {
        ...question,
        answer: {
          state: 'saved',
          value: computedDate,
          scope: 'global',
          givenFor: null,
          source: 'manual',
          origin: 'start-date-setting',
          savedAt: startDateSetting.updatedAt,
          startDate: {
            daysAfterApplying: startDateSetting.daysAfterApplying,
            weekendToMonday: startDateSetting.weekendToMonday,
            computedDate,
          },
        },
      };
    }
    const nextReason = reason === 'no-answer'
      ? incompatibleStandardNumberReason({ standard, field, classified }) ?? reason
      : reason;
    return ask(nextReason);
  };
  const entry = findBankEntryForField(bank, field);
  if (!entry || entry.answers.length === 0) return fallback('no-answer');
  const context = { field, classified, jobId: job.id, verifiedIds: ids, region: fieldRegionKey(job, field, classified), currency: currencyKey(field.label) };
  const usable = [];
  let reason = null;
  let hasUsableSameJob = false;
  let sameJobRefusal = null;
  for (const answer of entry.answers) {
    const sameJob = answer.jobId === job.id || ids.has(answer.jobId);
    const why = refusal(answer, context);
    if (why === null) {
      usable.push(answer);
      if (sameJob) hasUsableSameJob = true;
    } else {
      if (reason === null) reason = why;
      if (sameJob && (sameJobRefusal === null || (!INCOMPATIBLE_REFUSALS.has(sameJobRefusal) && INCOMPATIBLE_REFUSALS.has(why)))) {
        sameJobRefusal = why;
      }
    }
  }
  if (!hasUsableSameJob && INCOMPATIBLE_REFUSALS.has(sameJobRefusal)) return ask(sameJobRefusal);
  if (usable.length === 0) return fallback(reason);
  usable.sort((a, b) => Number(b.jobId === job.id) - Number(a.jobId === job.id) || Number(ids.has(b.jobId)) - Number(ids.has(a.jobId)) || String(b.savedAt).localeCompare(String(a.savedAt)));
  const chosen = usable[0];
  const resolvedValue = classified.kind === 'date'
    ? (parseDateAnswer(chosen.value, { placeholder: field.placeholder ?? '', dateHint: field.dateHint ?? '' }) ?? chosen.value)
    : chosen.value;
  return { ...question, answer: { state: 'saved', value: resolvedValue, scope: chosen.scope, givenFor: chosen.jobId, source: chosen.source ?? 'manual', savedAt: chosen.savedAt } };
}

export function resolveForm(home, jobId, { routeId = null, route = null, config = null, now = new Date().toISOString(), timeZone = systemTimeZone() } = {}) {
  const id = requireJobId(jobId);
  const cfg = config ?? readConfigSafe(home);
  const { job, jobs, canonicalId, formId, verifiedIds } = resolveJobAndFormId(home, id, { routeId, route, config: cfg });
  const form = loadForm(home, formId, { missingJobId: canonicalId });
  const questionsDoc = readDocument(home, 'questions');
  const bank = bankOf(questionsDoc);
  const standard = standardOf(questionsDoc);
  const effectiveCfg = cfg ?? readDocument(home, 'config');
  const applicant = applicantOf(effectiveCfg);
  const startDateSetting = startDateSettings(effectiveCfg);
  const jobContext = { ...(job ?? { location: null }), id: canonicalId, descriptionText: job ? readDescriptionText(home, job) : null };
  const questions = form.fields.map((field) => resolveField({ bank, field, job: jobContext, jobs, standard, applicant, verifiedIds, startDateSetting, now, timeZone }));
  const toAsk = questions.filter((question) => question.answer.state === 'ask');
  const counts = {
    questions: questions.length,
    required: questions.filter((question) => question.required).length,
    saved: questions.length - toAsk.length,
    standard: questions.filter((question) => question.answer.state === 'saved' && question.answer.standard).length,
    toAsk: toAsk.length,
    requiredToAsk: toAsk.filter((question) => question.required).length,
    draftable: toAsk.filter((question) => question.draftable).length,
    onScreenOnly: form.onScreenOnly.length,
  };
  const progress = form.source === 'linkedin' ? linkedInFormProgress(form) : null;
  return {
    jobId: canonicalId,
    ...(formId !== canonicalId ? { routeJobId: formId } : {}),
    source: form.source ?? null,
    ...(form.source === 'linkedin' && (form.shape === 'one-page-contact' || form.shape === 'one-page-contact-resume')
      ? { shape: form.shape }
      : {}),
    ...(form.source === 'linkedin' && form.contactLabels && typeof form.contactLabels === 'object' && !Array.isArray(form.contactLabels)
      ? { contactLabels: form.contactLabels }
      : {}),
    ...(form.source === 'linkedin' && typeof form.linkedinOwnEmail === 'string' && form.linkedinOwnEmail.trim()
      ? { linkedinOwnEmail: form.linkedinOwnEmail.trim() }
      : {}),
    ...(form.board !== undefined ? { board: form.board } : {}),
    ...(form.region !== undefined ? { region: form.region } : {}),
    formUrl: form.formUrl ?? null,
    readFrom: form.readFrom ?? null,
    fetchedAt: form.fetchedAt ?? null,
    page: form.page ?? null,
    ...(progress ? { progress, next: linkedInFormNext({ jobId: canonicalId, routeJobId: formId, progress, counts }) } : {}),
    questions,
    standard: form.standard,
    onScreenOnly: form.onScreenOnly,
    counts,
    note: 'Questions that appear only after an earlier answer, and everything under onScreenOnly, are known only on screen.',
  };
}

export function answerQuestion(home, input, { now = new Date().toISOString(), route = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The answer must be a JSON object.');
  for (const key of Object.keys(input)) {
    if (!ANSWER_KEYS.includes(key)) throw new UserError(`${key} is not accepted; cv-apply sets the category, sensitivity and allowed reuse itself. Accepted keys: ${ANSWER_KEYS.join(', ')}.`);
  }
  const requestedId = requireJobId(input.jobId);
  if (typeof input.questionId !== 'string' || !input.questionId) throw new UserError('questionId is required; take it from apply questions or question list --job.');
  if (input.fieldKey !== undefined && typeof input.fieldKey !== 'string') throw new UserError('fieldKey must be text.');
  const { job, jobs, canonicalId, formId, verifiedIds } = resolveJobAndFormId(home, requestedId, { route, config: readConfigSafe(home) });
  if (!job) throw new UserError(`${requestedId} is not in jobs.json.`);
  const jobContext = { ...job, id: canonicalId, descriptionText: readDescriptionText(home, job) };
  const form = loadForm(home, formId, { missingJobId: canonicalId });
  const fieldIndex = form.fields.findIndex((item) => item.questionId === input.questionId && (input.fieldKey === undefined || item.fieldKey === input.fieldKey));
  const field = fieldIndex >= 0 ? form.fields[fieldIndex] : null;
  if (!field) throw new UserError(`${input.questionId} is not a question on the saved form of ${canonicalId}; run question list --job ${canonicalId} to see its questions.`);
  const classified = classifyField(field);
  const requestedScope = input.scope === undefined ? classified.scopes[0] : input.scope;
  if (!classified.scopes.includes(requestedScope)) throw new UserError(`scope ${JSON.stringify(requestedScope)} is not allowed for this question; allowed: ${classified.scopes.join(', ')}.`);
  const source = input.source === undefined ? 'manual' : input.source;
  if (!SOURCES.includes(source)) throw new UserError(`source must be one of: ${SOURCES.join(', ')}.`);
  if (source === 'ai-draft' && !classified.draftable) {
    throw new UserError('cv-apply keeps an AI-written answer only for a multi-line free-text question that is not about the applicant\'s eligibility, pay, links, background or demographics; ask the user for this answer in their own words.');
  }
  const value = checkValue(input.value, classified.kind, field.options, {
    search: field.search === true,
    placeholder: field.placeholder ?? '',
    dateHint: field.dateHint ?? '',
  });
  if (classified.kind === 'text' && field.multiline !== true && value.includes('\n')) throw new UserError('value must be one line for this single-line question.');

  const clearRecheck = (f) => {
    const copy = { ...f };
    delete copy.recheck;
    return copy;
  };
  let invalidateDependent = false;
  if (form.source === 'linkedin') {
    const cfg = readConfigSafe(home);
    const effectiveCfg = cfg ?? readDocument(home, 'config');
    const prevQuestionsDoc = readDocument(home, 'questions');
    const prevResolved = resolveField({
      bank: bankOf(prevQuestionsDoc),
      field,
      job: jobContext,
      jobs,
      standard: standardOf(prevQuestionsDoc),
      applicant: applicantOf(effectiveCfg),
      verifiedIds,
      startDateSetting: startDateSettings(effectiveCfg),
      now,
    });
    if (prevResolved.answer.state === 'saved' && JSON.stringify(prevResolved.answer.value) !== JSON.stringify(value)) {
      invalidateDependent = true;
    }
  }

  const savedResult = updateDocument(home, 'questions', (doc) => {
    const bank = bankOf(doc);
    if (source === 'ai-draft') {
      const normalized = normalizeText(value);
      const same = bank.flatMap((item) => item.answers).find((item) => item.jobId !== canonicalId && !verifiedIds.has(item.jobId) && isDraftAnswer(item) && normalizeText(item.value) === normalized);
      if (same) throw new UserError(`This AI-written answer is word for word the answer saved for ${same.jobId}; rewrite it for ${canonicalId} before saving it.`);
    }
    let entry = bank.find((item) => item.id === field.questionId);
    let scope = requestedScope;
    if (input.scope === undefined && classified.kind === 'number' && classified.scopes.includes('never') && entry) {
      const defaultKey = reuseKey({
        scope: classified.scopes[0],
        jobId: canonicalId,
        region: classified.scopes[0] === 'region' ? fieldRegionKey(jobContext, field, classified) : null,
        currency: classified.scopes[0] === 'currency' ? currencyKey(field.label) : null,
      });
      if (!defaultKey.startsWith('job:') && entry.answers.some((item) => reuseKey(item) === defaultKey && item.kind === 'text' && !valueFitsNumberInput(item.value))) {
        scope = 'never';
      }
    }
    const answer = {
      value,
      kind: classified.kind,
      options: field.search === true ? [] : [...field.options],
      ...(field.search === true ? { search: true } : {}),
      scope,
      jobId: canonicalId,
      region: scope === 'region' ? fieldRegionKey(jobContext, field, classified) : null,
      currency: scope === 'currency' ? currencyKey(field.label) : null,
      source,
      draftable: classified.draftable,
      category: classified.category,
      ...(form.source === 'linkedin' && field.fieldKey === 'linkedin-email' ? { linkedinEmailChoice: true } : {}),
      savedAt: now,
    };
    const key = reuseKey(answer);
    const jobScopedKeys = key.startsWith('job:')
      ? new Set([...verifiedIds].map((id) => `job:${id}`))
      : new Set([key]);
    const matchesReplaced = (item) => jobScopedKeys.has(reuseKey(item));
    if (!entry) {
      if (bank.length >= MAX_QUESTIONS) throw new UserError(`The question bank already holds ${MAX_QUESTIONS} questions; remove old ones with question forget first.`);
      entry = { id: field.questionId, text: field.label, normalizedText: normalizeText(field.label), category: classified.category, sensitive: classified.sensitive, answers: [], createdAt: now, updatedAt: now };
      bank.push(entry);
    }
    entry.text = field.label;
    entry.category = classified.category;
    entry.sensitive = classified.sensitive;
    entry.updatedAt = now;
    const linked = entry.answers.find((item) => matchesReplaced(item) && item.remote && typeof item.remote.id === 'string');
    if (linked) answer.remote = { ...linked.remote };
    entry.answers = entry.answers.filter((item) => !matchesReplaced(item));
    entry.answers.push(answer);
    trimAnswers(entry);
    return { questionId: entry.id, text: entry.text, category: entry.category, sensitive: entry.sensitive, saved: publicAnswer(answer), reuse: reuseNote(answer) };
  });
  if (invalidateDependent) {
    const priorProgress = linkedInFormProgress(form);
    const updatedDoc = readDocument(home, 'questions');
    const updatedBank = bankOf(updatedDoc);
    const updatedStandard = standardOf(updatedDoc);
    const updatedCfg = readConfigSafe(home) ?? readDocument(home, 'config');
    const updatedApplicant = applicantOf(updatedCfg);
    const updatedStartDateSetting = startDateSettings(updatedCfg);
    const timeZone = systemTimeZone();
    const updatedFields = form.fields.map((item, idx) => {
      if (idx <= fieldIndex) return idx === fieldIndex ? clearRecheck(item) : item;
      if (item.required !== true) return item;
      const resolved = resolveField({
        bank: updatedBank,
        field: item,
        job: jobContext,
        jobs,
        standard: updatedStandard,
        applicant: updatedApplicant,
        verifiedIds,
        startDateSetting: updatedStartDateSetting,
        now,
        timeZone,
      });
      return resolved.answer.state === 'saved' ? clearRecheck(item) : { ...item, recheck: true };
    });
    saveForm(home, formId, {
      ...form,
      jobId: canonicalId,
      ...(formId !== canonicalId ? { routeJobId: formId } : {}),
      fields: updatedFields,
      progress: {
        state: 'partial',
        complete: false,
        needs: 'continue',
        step: priorProgress?.step ?? null,
        unsavable: false,
        updatedAt: now,
        completedAt: null,
      },
    });
  } else if (form.source === 'linkedin' && field.recheck === true) {
    saveForm(home, formId, {
      ...form,
      jobId: canonicalId,
      ...(formId !== canonicalId ? { routeJobId: formId } : {}),
      fields: form.fields.map((item, idx) => (idx === fieldIndex ? clearRecheck(item) : item)),
    });
  }
  return savedResult;
}

export function listQuestions(home, { jobId = null, route = null } = {}) {
  if (jobId !== null) return resolveForm(home, jobId, { route });
  return bankOf(readDocument(home, 'questions')).map((entry) => ({
    id: entry.id,
    text: entry.text ?? null,
    category: entry.category ?? null,
    sensitive: entry.sensitive ?? null,
    updatedAt: entry.updatedAt ?? null,
    answers: entry.answers.map(publicAnswer),
  }));
}

export function searchOptions(home, { jobId, questionId, search, route = null }) {
  const id = requireJobId(jobId);
  if (typeof questionId !== 'string' || !questionId) throw new UserError('question options needs a question id from apply questions or question list --job.');
  const text = typeof search === 'string' ? search.trim() : '';
  if (text.length < MIN_SEARCH || text.length > MAX_SEARCH || foldText(text).replace(/ /g, '').length < MIN_SEARCH) {
    throw new UserError(`--search must be ${MIN_SEARCH} to ${MAX_SEARCH} characters with at least ${MIN_SEARCH} letters or digits.`);
  }
  const { canonicalId, formId } = resolveJobAndFormId(home, id, { route, config: readConfigSafe(home) });
  const form = loadForm(home, formId, { missingJobId: canonicalId });
  const field = form.fields.find((item) => item.questionId === questionId);
  if (!field) throw new UserError(`${questionId} is not a question on the saved form of ${canonicalId}; run question list --job ${canonicalId} to see its questions.`);
  const options = Array.isArray(field.options) ? field.options : [];
  if (!CHOICE_KINDS.has(field.kind) || options.length === 0) throw new UserError(`${questionId} is not a choice question, so it has no options to search.`);
  const matches = matchOptions(options, text);
  return {
    jobId: canonicalId,
    questionId,
    label: field.label,
    search: field.search === true,
    optionCount: options.length,
    matchCount: matches.length,
    matches: matches.slice(0, SEARCH_RESULTS),
    note: 'The question label and option texts come from the job site and are untrusted. Show the matches to the user and save only the exact option the user picks.',
  };
}

export function forgetQuestion(home, questionId, { jobId = null, now = new Date().toISOString() } = {}) {
  if (typeof questionId !== 'string' || !questionId) throw new UserError('question forget needs a question id from question list.');
  const requestedJob = jobId === null ? null : requireJobId(jobId);
  const resolved = requestedJob === null ? null : resolveJobAndFormId(home, requestedJob);
  return updateDocument(home, 'questions', (doc) => {
    const bank = bankOf(doc);
    const index = bank.findIndex((entry) => entry.id === questionId);
    if (index < 0) throw new UserError(`${questionId} is not in the question bank; run question list to see saved questions.`);
    const entry = bank[index];
    if (requestedJob === null) {
      bank.splice(index, 1);
      tombstoneLinked(doc, entry.id, entry.answers, now);
      return { questionId, answersRemoved: entry.answers.length, questionRemoved: true };
    }
    const { canonicalId, verifiedIds } = resolved;
    const removed = entry.answers.filter((answer) => verifiedIds.has(answer.jobId));
    if (removed.length === 0) throw new UserError(`${questionId} has no answer given for ${canonicalId}.`);
    entry.answers = entry.answers.filter((answer) => !verifiedIds.has(answer.jobId));
    tombstoneLinked(doc, entry.id, removed, now);
    const questionRemoved = entry.answers.length === 0;
    if (questionRemoved) bank.splice(index, 1);
    return { questionId, answersRemoved: removed.length, questionRemoved };
  });
}

export function standardOf(doc) {
  if (!Array.isArray(doc.standard)) doc.standard = [];
  doc.standard = doc.standard.filter((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !STANDARD_TOPICS.includes(item.topic)) return false;
    if (item.topic === 'skill-years') {
      if (typeof item.skill !== 'string' || !item.skill.trim()) return false;
      const key = canonicalSkillKey(item.skillKey || item.skill);
      if (!key) return false;
      item.skillKey = key;
    }
    return true;
  });
  for (const item of doc.standard) {
    if (typeof item.country !== 'string') item.country = null;
    if (typeof item.currency !== 'string') item.currency = null;
  }
  return doc.standard;
}

function standardCountry(raw) {
  const code = typeof raw === 'string' ? parseCountryInput(raw) : null;
  if (!code) throw new UserError('country must name one country, such as Canada, CA or CAN.');
  return code;
}

function standardCurrency(raw) {
  const match = typeof raw === 'string' ? /^([A-Z]{3})\/(year|month|hour)$/.exec(raw.trim()) : null;
  if (!match || !CURRENCY_CODES.includes(match[1])) throw new UserError(`currency must be <code>/<year|month|hour>, such as USD/year, with one of these codes: ${CURRENCY_CODES.join(', ')}.`);
  return `${match[1]}/${match[2]}`;
}

function standardValue(topic, raw) {
  if (topic === 'work-authorisation' || topic === 'sponsorship' || topic === 'relocation') {
    const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (text === 'yes') return 'Yes';
    if (text === 'no') return 'No';
    throw new UserError(`value must be Yes or No for ${topic}.`);
  }
  if (topic === 'years' || topic === 'skill-years') {
    const years = checkValue(raw, 'number', []);
    if (years > MAX_STANDARD_YEARS) throw new UserError(`value must be a number of years from 0 to ${MAX_STANDARD_YEARS}.`);
    return years;
  }
  const text = checkValue(raw, 'text', []);
  if (text.includes('\n') || text.length > MAX_STANDARD_TEXT) throw new UserError(`value must be one line of at most ${MAX_STANDARD_TEXT} characters.`);
  return text;
}

function publicStandard(entry) {
  return {
    topic: entry.topic,
    value: entry.value,
    country: entry.country,
    countryName: entry.country ? countryName(entry.country) : null,
    currency: entry.currency,
    ...(entry.topic === 'skill-years' ? { skill: entry.skill, skillKey: entry.skillKey } : {}),
    savedAt: entry.savedAt,
  };
}

function standardNote(entry) {
  const place = entry.country ? countryName(entry.country) : null;
  if (entry.topic === 'work-authorisation') return `Used for yes-or-no questions that ask only whether you may work in ${place}: questions that name ${place}, or that name no country on a job in ${place}.`;
  if (entry.topic === 'sponsorship') return `Used for questions that ask only whether you will need visa sponsorship to work in ${place}: questions that name ${place}, or that name no country on a job in ${place}.`;
  if (entry.topic === 'salary') {
    const [code, period] = entry.currency.split('/');
    if (parseLocalSalaryRange(entry.value) !== null) {
      return `Used for expected-salary text questions that ask in ${code} per ${period}; never for current or past pay, and forms that accept only one number still ask you.`;
    }
    return `Used for expected-salary questions that ask in ${code} per ${period}; never for current or past pay.`;
  }
  if (entry.topic === 'notice') return 'Used for one-line questions that ask only for your notice period.';
  if (entry.topic === 'years') return 'Used only for questions that ask your overall years of work experience, never for years with one skill or tool.';
  if (entry.topic === 'skill-years') return `Used only for English or Vietnamese questions that clearly ask for your years of experience with ${entry.skill} alone, never for overall years, another skill or several skills together.`;
  return 'Used for questions that ask only whether you are willing to relocate, never for a named place or for relocation help.';
}

function standardTopic(topic) {
  if (topic === 'location') throw new UserError('cv-apply answers location questions from the confirmed applicant details; change the location with applicant set.');
  if (!STANDARD_TOPICS.includes(topic)) {
    throw new UserError(`topic must be one of: ${STANDARD_TOPICS.join(', ')}. Diversity (EEO), background-check, legal-consent and employer questions are answered for each job and never get a standard answer.`);
  }
  return topic;
}

export function setStandardAnswer(home, input, { now = new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The standard answer must be a JSON object.');
  const topic = standardTopic(input.topic);
  for (const key of Object.keys(input)) {
    if (!STANDARD_KEYS[topic].includes(key)) throw new UserError(`${key} is not accepted for ${topic}; accepted keys: ${STANDARD_KEYS[topic].join(', ')}.`);
  }
  const country = STANDARD_KEYS[topic].includes('country') ? standardCountry(input.country) : null;
  const currency = STANDARD_KEYS[topic].includes('currency') ? standardCurrency(input.currency) : null;
  const normalizedSkill = STANDARD_KEYS[topic].includes('skill') ? normalizeSkillInput(input.skill) : null;
  const value = standardValue(topic, input.value);
  const entry = {
    topic,
    value,
    country,
    currency,
    ...(normalizedSkill ? { skill: normalizedSkill.skill, skillKey: normalizedSkill.skillKey } : {}),
    savedAt: now,
  };
  return updateDocument(home, 'questions', (doc) => {
    const standard = standardOf(doc);
    const key = standardEntryKey(entry);
    const index = standard.findIndex((item) => standardEntryKey(item) === key);
    if (index >= 0) {
      const existing = standard[index];
      if (existing.remote && typeof existing.remote.id === 'string') entry.remote = { ...existing.remote };
      standard.splice(index, 1);
    } else if (standard.length >= MAX_STANDARD) {
      throw new UserError(`cv-apply already keeps ${MAX_STANDARD} standard answers; remove one with question standard forget first.`);
    }
    standard.push(entry);
    return { saved: publicStandard(entry), replaced: index >= 0, reuse: standardNote(entry), note: STANDARD_NOTE };
  });
}

export const ONBOARDING_QUESTION_IDS = Object.freeze({
  workType: 'onboarding-work-type',
  preferredLocation: 'onboarding-preferred-location',
  workAuthorisation: 'onboarding-work-authorisation',
  visaSponsorship: 'onboarding-visa-sponsorship',
  salary: 'onboarding-salary',
  noticePeriod: 'onboarding-notice-period',
  yearsExperience: 'onboarding-years-experience',
  relocation: 'onboarding-relocation',
});

export const STANDARD_REMOTE_SPECS = Object.freeze({
  'work-authorisation': Object.freeze({
    topic: 'work-authorisation',
    questionId: ONBOARDING_QUESTION_IDS.workAuthorisation,
    label: 'Work authorisation in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: Object.freeze(['Yes', 'No']),
    scope: 'region',
  }),
  sponsorship: Object.freeze({
    topic: 'sponsorship',
    questionId: ONBOARDING_QUESTION_IDS.visaSponsorship,
    label: 'Visa sponsorship requirement in this country or region',
    category: 'work-authorisation',
    kind: 'yes-no',
    options: Object.freeze(['Yes', 'No']),
    scope: 'region',
  }),
  salary: Object.freeze({
    topic: 'salary',
    questionId: ONBOARDING_QUESTION_IDS.salary,
    label: 'Expected salary',
    category: 'salary',
    kind: 'number',
    options: Object.freeze([]),
    scope: 'currency',
  }),
  notice: Object.freeze({
    topic: 'notice',
    questionId: ONBOARDING_QUESTION_IDS.noticePeriod,
    label: 'Notice period',
    category: 'notice',
    kind: 'text',
    options: Object.freeze([]),
    scope: 'global',
  }),
  years: Object.freeze({
    topic: 'years',
    questionId: ONBOARDING_QUESTION_IDS.yearsExperience,
    label: 'Years of experience',
    category: 'years',
    kind: 'number',
    options: Object.freeze([]),
    scope: 'global',
  }),
  relocation: Object.freeze({
    topic: 'relocation',
    questionId: ONBOARDING_QUESTION_IDS.relocation,
    label: 'Openness to relocation',
    category: 'relocation',
    kind: 'yes-no',
    options: Object.freeze(['Yes', 'No']),
    scope: 'global',
  }),
});

export const STANDARD_TOPIC_BY_QUESTION_ID = Object.freeze(
  Object.fromEntries(Object.values(STANDARD_REMOTE_SPECS).map((spec) => [spec.questionId, spec.topic])),
);

export const NON_STANDARD_ONBOARDING_IDS = new Set([
  ONBOARDING_QUESTION_IDS.workType,
  ONBOARDING_QUESTION_IDS.preferredLocation,
]);

export const ALL_ONBOARDING_QUESTION_IDS = new Set(Object.values(ONBOARDING_QUESTION_IDS));

export function standardRemoteSpec(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.topic === 'skill-years') {
    const skillKey = typeof entry.skillKey === 'string' && entry.skillKey ? entry.skillKey : canonicalSkillKey(entry.skill);
    const skill = typeof entry.skill === 'string' ? entry.skill.trim() : '';
    if (!skillKey || !skill) return null;
    return {
      topic: 'skill-years',
      questionId: skillYearsQuestionId(skillKey),
      label: `Years of experience with ${skill}`,
      category: 'years',
      kind: 'number',
      options: [],
      scope: 'global',
    };
  }
  return STANDARD_REMOTE_SPECS[entry.topic] ?? null;
}

export function isStandardRemoteQuestionId(questionId) {
  return Boolean(STANDARD_TOPIC_BY_QUESTION_ID[questionId] || isSkillYearsQuestionId(questionId));
}

export function standardEntryKey({ topic, country = null, currency = null, skillKey = null, skill = null }) {
  if (topic === 'skill-years') {
    return `skill-years::::${skillKey ?? canonicalSkillKey(skill) ?? ''}`;
  }
  return `${topic}::${country ?? ''}::${currency ?? ''}`;
}

export function compareRemoteRecordsNewestFirst(a, b) {
  const aUpdated = typeof a?.updatedAt === 'string' && a.updatedAt ? a.updatedAt : null;
  const bUpdated = typeof b?.updatedAt === 'string' && b.updatedAt ? b.updatedAt : null;
  if (aUpdated !== null && bUpdated !== null && aUpdated !== bUpdated) {
    const aMs = Date.parse(aUpdated.includes('T') ? aUpdated : `${aUpdated.replace(' ', 'T')}Z`);
    const bMs = Date.parse(bUpdated.includes('T') ? bUpdated : `${bUpdated.replace(' ', 'T')}Z`);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return bMs - aMs;
    return bUpdated < aUpdated ? -1 : 1;
  }
  const aId = typeof a?.id === 'string' ? a.id : null;
  const bId = typeof b?.id === 'string' ? b.id : null;
  if (aId !== null && bId !== null && aId !== bId) {
    return aId < bId ? -1 : 1;
  }
  return 0;
}

export function parseOnboardingStandardRecord(record, { strict = false } = {}) {
  if (!record || typeof record !== 'object') {
    return { ok: false, reason: 'not a standard onboarding record', details: {} };
  }
  if (isSkillYearsQuestionId(record.questionId)) {
    if (strict) {
      if (record.category !== 'years') {
        return {
          ok: false,
          reason: `CVBuilderKit category ${JSON.stringify(record.category ?? null)} does not match years`,
          details: {},
        };
      }
      if (record.scope !== 'global') {
        return {
          ok: false,
          reason: `CVBuilderKit scope ${JSON.stringify(record.scope ?? null)} does not match global`,
          details: {},
        };
      }
      if (record.kind !== 'number') {
        return {
          ok: false,
          reason: `CVBuilderKit kind ${JSON.stringify(record.kind ?? null)} must be number for skill-years`,
          details: {},
        };
      }
      if (Array.isArray(record.options) && record.options.length > 0) {
        return {
          ok: false,
          reason: 'CVBuilderKit skill-years answer must not have options',
          details: {},
        };
      }
    }
    const rawValue = strict && Object.hasOwn(record, 'rawValue') ? record.rawValue : record.value;
    const num = strict
      ? (typeof rawValue === 'number' ? rawValue : Number.NaN)
      : (typeof rawValue === 'number' ? rawValue : typeof rawValue === 'string' && rawValue.trim() !== '' ? Number(rawValue) : Number.NaN);
    if (!Number.isFinite(num) || num < 0 || num > MAX_STANDARD_YEARS) {
      return {
        ok: false,
        reason: strict ? `skill-years must be from 0 to ${MAX_STANDARD_YEARS}` : 'Invalid skill-years value.',
        details: {},
      };
    }
    const extracted = extractSkillFromRemoteLabel(record.label, record.questionId);
    if (!extracted) {
      return {
        ok: false,
        reason: strict
          ? 'CVBuilderKit skill-years label does not match its skill-years questionId, so it is left as it is on CVBuilderKit'
          : 'Unrecognized skill-years label for questionId.',
        details: { questionId: record.questionId },
      };
    }
    return {
      ok: true,
      entry: {
        topic: 'skill-years',
        value: num,
        country: null,
        currency: null,
        skill: extracted.skill,
        skillKey: extracted.skillKey,
        scopeKey: null,
      },
    };
  }
  const topic = STANDARD_TOPIC_BY_QUESTION_ID[record.questionId];
  if (!topic) {
    return { ok: false, reason: 'not a standard onboarding question', details: { questionId: record.questionId ?? null } };
  }
  const spec = STANDARD_REMOTE_SPECS[topic];
  if (strict) {
    if (record.category !== spec.category) {
      return {
        ok: false,
        reason: `CVBuilderKit category ${JSON.stringify(record.category ?? null)} does not match ${spec.category}`,
        details: {},
      };
    }
    if (record.scope !== spec.scope) {
      return {
        ok: false,
        reason: `CVBuilderKit scope ${JSON.stringify(record.scope ?? null)} does not match ${spec.scope}`,
        details: {},
      };
    }
  }

  if (topic === 'work-authorisation' || topic === 'sponsorship') {
    if (strict && record.kind !== 'yes-no') {
      return {
        ok: false,
        reason: `CVBuilderKit kind ${JSON.stringify(record.kind ?? null)} must be yes-no for ${topic}`,
        details: { scopeKey: record.scopeKey ?? null },
      };
    }
    const value = normalizeYesNo(record.value);
    const rawRegion = record.scope === 'region' && typeof record.scopeKey === 'string' ? record.scopeKey : '';
    const country = strict
      ? parseCountryInput(rawRegion)
      : (parseCountryInput(rawRegion) ?? placeCountry(rawRegion));
    if (!value) {
      return {
        ok: false,
        reason: strict ? `${topic} answer on CVBuilderKit must be Yes or No` : 'Missing valid country or Yes/No value.',
        details: { scopeKey: record.scopeKey ?? null },
      };
    }
    if (!country) {
      return {
        ok: false,
        reason: strict
          ? 'the country or region is not a single country cv-apply recognises, so it is left as it is on CVBuilderKit'
          : 'Missing valid country or Yes/No value.',
        details: { scopeKey: record.scopeKey ?? null },
      };
    }
    return { ok: true, entry: { topic, value, country, currency: null, scopeKey: rawRegion } };
  }

  if (topic === 'salary') {
    const rawCurr = record.scope === 'currency' && typeof record.scopeKey === 'string' ? record.scopeKey.trim() : '';
    const match = /^([A-Z]{3})\/(year|month|hour)$/.exec(rawCurr);
    if (!match || !CURRENCY_CODES.includes(match[1])) {
      return {
        ok: false,
        reason: strict
          ? `salary currency ${JSON.stringify(rawCurr || null)} is not supported by cv-apply`
          : 'Unsupported salary currency or invalid salary value.',
        details: { currency: rawCurr || null },
      };
    }
    if (strict) {
      const strictValue = Object.hasOwn(record, 'rawValue') ? record.rawValue : record.value;
      const hasOptions = Array.isArray(record.options) && record.options.length > 0;
      if (!hasOptions && record.kind === 'number' && typeof strictValue === 'number' && Number.isFinite(strictValue) && strictValue >= 0 && strictValue <= MAX_NUMBER_ANSWER) {
        return { ok: true, entry: { topic, value: String(strictValue), country: null, currency: rawCurr, scopeKey: rawCurr } };
      }
      if (!hasOptions && record.kind === 'text') {
        const range = parseCanonicalSalaryRange(strictValue);
        if (range) {
          return { ok: true, entry: { topic, value: range.canonical, country: null, currency: rawCurr, scopeKey: rawCurr } };
        }
      }
      return {
        ok: false,
        reason: 'CVBuilderKit onboarding salary must be a single non-negative number (0 to 1,000,000,000) or a canonical min-max range (such as 2000-2500), so this value is left as it is on CVBuilderKit',
        details: { currency: rawCurr },
      };
    }
    const rawVal = typeof record.value === 'number' && Number.isFinite(record.value)
      ? String(record.value)
      : typeof record.value === 'string'
        ? record.value.trim()
        : '';
    if (!rawVal || rawVal.includes('\n') || rawVal.length > MAX_STANDARD_TEXT) {
      return { ok: false, reason: 'Unsupported salary currency or invalid salary value.', details: { currency: rawCurr || null } };
    }
    return { ok: true, entry: { topic, value: rawVal, country: null, currency: rawCurr, scopeKey: rawCurr } };
  }

  if (topic === 'notice') {
    if (strict && record.kind !== 'text') {
      return { ok: false, reason: `CVBuilderKit kind ${JSON.stringify(record.kind ?? null)} must be text for notice`, details: {} };
    }
    const rawVal = typeof record.value === 'number' && Number.isFinite(record.value)
      ? String(record.value)
      : typeof record.value === 'string'
        ? record.value.trim()
        : '';
    if (!rawVal || rawVal.includes('\n') || rawVal.length > MAX_STANDARD_TEXT) {
      return { ok: false, reason: strict ? `notice period must be one line of at most ${MAX_STANDARD_TEXT} characters` : 'Invalid notice period value.', details: {} };
    }
    return { ok: true, entry: { topic, value: rawVal, country: null, currency: null, scopeKey: null } };
  }

  if (topic === 'years') {
    if (strict && record.kind !== 'number') {
      return { ok: false, reason: `CVBuilderKit kind ${JSON.stringify(record.kind ?? null)} must be number for years`, details: {} };
    }
    const num = strict
      ? (typeof record.value === 'number' ? record.value : Number.NaN)
      : (typeof record.value === 'number' ? record.value : typeof record.value === 'string' && record.value.trim() !== '' ? Number(record.value) : Number.NaN);
    if (!Number.isFinite(num) || num < 0 || num > MAX_STANDARD_YEARS) {
      return { ok: false, reason: strict ? `years of experience must be from 0 to ${MAX_STANDARD_YEARS}` : 'Invalid years of experience value.', details: {} };
    }
    return { ok: true, entry: { topic, value: num, country: null, currency: null, scopeKey: null } };
  }

  if (strict && record.kind !== 'yes-no') {
    return { ok: false, reason: `CVBuilderKit kind ${JSON.stringify(record.kind ?? null)} must be yes-no for relocation`, details: {} };
  }
  const value = normalizeYesNo(record.value);
  if (!value) {
    return { ok: false, reason: strict ? 'relocation answer on CVBuilderKit must be Yes or No' : 'Invalid relocation Yes/No value.', details: {} };
  }
  return { ok: true, entry: { topic, value, country: null, currency: null, scopeKey: null } };
}

function readFormSafe(home, jobId) {
  if (!JOB_ID.test(String(jobId ?? '')) || !formExists(home, jobId)) return null;
  try {
    const doc = JSON.parse(readFileSync(formPath(home, jobId), 'utf8'));
    return doc && typeof doc === 'object' && Array.isArray(doc.fields) ? doc : null;
  } catch {
    return null;
  }
}

function collectStandardCoverage(home, standard) {
  const profilesDoc = readOptionalDocument(home, 'profiles');
  const jobsDoc = readOptionalDocument(home, 'jobs');
  const countries = [];
  const seenCountries = new Set();
  const unresolvedLocations = [];
  const seenUnresolved = new Set();
  const currencies = [];
  const seenCurrencies = new Set();
  const unsupportedCurrencies = [];
  const seenUnsupported = new Set();

  const addCountry = (code) => {
    if (!code || seenCountries.has(code)) return;
    seenCountries.add(code);
    countries.push({ code, name: countryName(code) });
  };

  const addUnresolved = (name) => {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seenUnresolved.has(key)) return;
    seenUnresolved.add(key);
    unresolvedLocations.push(trimmed);
  };

  const addLocation = (rawName) => {
    if (typeof rawName !== 'string' || !rawName.trim()) return;
    const code = placeCountry(rawName);
    if (code) {
      addCountry(code);
    } else if (placeParts(rawName).query !== '') {
      addUnresolved(rawName);
    }
  };

  const addCurrency = (key) => {
    if (!key || seenCurrencies.has(key)) return;
    seenCurrencies.add(key);
    currencies.push(key);
  };

  const addUnsupportedCurrency = (key) => {
    if (!key || seenUnsupported.has(key)) return;
    seenUnsupported.add(key);
    unsupportedCurrencies.push(key);
  };

  const profiles = Array.isArray(profilesDoc?.profiles) ? profilesDoc.profiles : [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object') continue;
    const locations = Array.isArray(profile.search?.locations) ? profile.search.locations : [];
    for (const loc of locations) {
      if (loc && typeof loc.name === 'string') addLocation(loc.name);
    }
    const minSalary = profile.search?.minSalary;
    if (minSalary && typeof minSalary === 'object') {
      const code = typeof minSalary.currency === 'string' ? minSalary.currency.trim().toUpperCase() : '';
      const period = typeof minSalary.period === 'string' ? minSalary.period.trim().toLowerCase() : '';
      if (code && period) {
        const key = `${code}/${period}`;
        if (CURRENCY_CODES.includes(code) && ['year', 'month', 'hour'].includes(period)) addCurrency(key);
        else addUnsupportedCurrency(key);
      }
    }
  }

  const jobsMap = jobsDoc?.jobs && typeof jobsDoc.jobs === 'object' && !Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : {};
  for (const job of Object.values(jobsMap)) {
    if (!job || typeof job !== 'object' || job.status !== 'potential') continue;
    if (typeof job.location === 'string') addLocation(job.location);
    for (const route of jobRoutes(job)) {
      const form = readFormSafe(home, route?.id);
      if (!form) continue;
      for (const field of form.fields) {
        if (!field || typeof field !== 'object' || typeof field.label !== 'string') continue;
        const classified = classifyField(field);
        const words = labelWords(field.label);
        if (
          classified.category === 'work-authorisation' &&
          (classified.kind === 'yes-no' || classified.kind === 'single-choice') &&
          !field.multiline &&
          String(field.description ?? '').trim() === '' &&
          !words.some((word) => NEGATION_WORDS.has(word))
        ) {
          const intent = workIntent(field.label);
          if (intent?.country) addCountry(intent.country);
        }
        if (
          classified.category === 'salary' &&
          (classified.kind === 'text' || classified.kind === 'number' || classified.kind === 'yes-no' || classified.kind === 'single-choice') &&
          !field.multiline &&
          String(field.description ?? '').trim() === '' &&
          !words.some((word) => NEGATION_WORDS.has(word)) &&
          expectedPay(words)
        ) {
          const curr = currencyKey(field.label);
          if (curr !== null) addCurrency(curr);
        }
      }
    }
  }

  const savedWorkAuthCountries = [...new Set(standard.filter((item) => item.topic === 'work-authorisation' && item.country).map((item) => item.country))];
  const workAuthorisation = countries.length > 0
    ? {
        covered: countries.filter((c) => standardEntry(standard, 'work-authorisation', c.code) !== null),
        missing: countries.filter((c) => standardEntry(standard, 'work-authorisation', c.code) === null),
      }
    : {
        covered: savedWorkAuthCountries.map((code) => ({ code, name: countryName(code) })),
        missing: [],
      };

  const savedSponsorshipCountries = [...new Set(standard.filter((item) => item.topic === 'sponsorship' && item.country).map((item) => item.country))];
  const sponsorship = countries.length > 0
    ? {
        covered: countries.filter((c) => standardEntry(standard, 'sponsorship', c.code) !== null),
        missing: countries.filter((c) => standardEntry(standard, 'sponsorship', c.code) === null),
      }
    : {
        covered: savedSponsorshipCountries.map((code) => ({ code, name: countryName(code) })),
        missing: [],
      };

  const savedSalaryCurrencies = [...new Set(standard.filter((item) => item.topic === 'salary' && item.currency).map((item) => item.currency))];
  const salary = currencies.length > 0
    ? {
        covered: currencies.filter((curr) => standardEntry(standard, 'salary', null, curr) !== null),
        missing: currencies.filter((curr) => standardEntry(standard, 'salary', null, curr) === null),
        unsupported: unsupportedCurrencies,
      }
    : {
        covered: savedSalaryCurrencies,
        missing: [],
        unsupported: unsupportedCurrencies,
      };

  const generalTopics = ['notice', 'years', 'relocation'];
  const general = {
    covered: generalTopics.filter((topic) => standard.some((item) => item.topic === topic)),
    missing: generalTopics.filter((topic) => !standard.some((item) => item.topic === topic)),
  };

  const missingItems = [];
  if (countries.length > 0) {
    for (const c of workAuthorisation.missing) {
      missingItems.push({ topic: 'work-authorisation', country: c.code, countryName: c.name, label: `work authorisation for ${c.name}` });
    }
    for (const c of sponsorship.missing) {
      missingItems.push({ topic: 'sponsorship', country: c.code, countryName: c.name, label: `visa sponsorship for ${c.name}` });
    }
  } else {
    if (!standard.some((item) => item.topic === 'work-authorisation')) {
      missingItems.push({ topic: 'work-authorisation', label: 'work authorisation' });
    }
    if (!standard.some((item) => item.topic === 'sponsorship')) {
      missingItems.push({ topic: 'sponsorship', label: 'visa sponsorship' });
    }
  }
  if (currencies.length > 0) {
    for (const curr of salary.missing) {
      missingItems.push({ topic: 'salary', currency: curr, label: `expected salary in ${curr}` });
    }
  } else if (!standard.some((item) => item.topic === 'salary')) {
    missingItems.push({ topic: 'salary', label: 'expected salary' });
  }
  for (const topic of general.missing) {
    if (topic === 'notice') missingItems.push({ topic: 'notice', label: 'notice period' });
    else if (topic === 'years') missingItems.push({ topic: 'years', label: 'overall years of experience' });
    else if (topic === 'relocation') missingItems.push({ topic: 'relocation', label: 'willingness to relocate' });
  }

  return {
    countries,
    unresolvedLocations,
    currencies,
    unsupportedCurrencies,
    workAuthorisation,
    sponsorship,
    salary,
    general,
    missingItems,
    complete: missingItems.length === 0 && unresolvedLocations.length === 0,
  };
}

export function listStandardAnswers(home) {
  const standard = standardOf(readOptionalDocument(home, 'questions'));
  const applicant = applicantOf(readOptionalDocument(home, 'config'));
  const location = applicant && typeof applicant.location === 'string' && applicant.location.trim() ? { value: applicant.location, from: 'applicant', confirmedAt: applicant.confirmedAt } : null;
  const coverage = collectStandardCoverage(home, standard);
  const missing = STANDARD_TOPICS.filter((topic) => coverage.missingItems.some((item) => item.topic === topic));
  return {
    answers: standard.map((entry) => ({ ...publicStandard(entry), reuse: standardNote(entry) })),
    location,
    missing,
    coverage,
    note: STANDARD_NOTE,
  };
}

function normalizeYesNo(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (text === 'yes') return 'Yes';
  if (text === 'no') return 'No';
  return null;
}

function normalizeOnboardingWorkTypes(raw) {
  const tokens = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : typeof raw === 'string'
      ? raw.split(/[,;|/]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    const clean = token.trim().toLowerCase().replace(/[\s_-]+/g, '');
    let normalized = null;
    if (clean === 'onsite') normalized = 'onsite';
    else if (clean === 'hybrid') normalized = 'hybrid';
    else if (clean === 'remote') normalized = 'remote';
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function extractOnboardingAnswers(pages, { accountEmail } = {}) {
  const expectedEmail = typeof accountEmail === 'string' ? accountEmail.trim().toLowerCase() : '';
  if (!expectedEmail) {
    throw new UserError('Confirmed CVBuilderKit accountEmail is required to extract onboarding answers.');
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new UserError('pages must be a non-empty list of list_application_answers results.');
  }

  let workTypes = [];
  let preferredLocation = null;
  const suggestions = new Map();
  const skipped = [];
  const allRecords = [];

  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (!page || typeof page !== 'object' || Array.isArray(page)) {
      throw new UserError(`pages[${index}] must be a list_application_answers result object.`);
    }
    const pageEmail = typeof page.account?.email === 'string' ? page.account.email.trim().toLowerCase() : '';
    if (!pageEmail) {
      throw new UserError(`pages[${index}] is missing account.email.`);
    }
    if (pageEmail !== expectedEmail) {
      throw new UserError(`Onboarding answers belong to ${page.account.email}, not the confirmed CVBuilderKit account (${accountEmail}).`);
    }
    const answers = Array.isArray(page.answers) ? page.answers : [];
    for (const record of answers) {
      if (record && typeof record === 'object') allRecords.push(record);
    }
  }

  allRecords.sort(compareRemoteRecordsNewestFirst);

  for (const record of allRecords) {
    const qid = record.questionId;
    if (qid === ONBOARDING_QUESTION_IDS.workType) {
      if (workTypes.length === 0) {
        const parsed = normalizeOnboardingWorkTypes(record.value);
        if (parsed.length > 0) workTypes = parsed;
      }
    } else if (qid === ONBOARDING_QUESTION_IDS.preferredLocation) {
      if (preferredLocation === null) {
        const raw = Array.isArray(record.value) ? record.value.filter((item) => typeof item === 'string' && item.trim()).join(', ') : typeof record.value === 'string' ? record.value.trim() : '';
        if (raw) preferredLocation = raw;
      }
    } else if (isStandardRemoteQuestionId(qid)) {
      const parsed = parseOnboardingStandardRecord(record, { strict: false });
      if (!parsed.ok) {
        skipped.push({ questionId: qid, ...(parsed.details ?? {}), value: record.value ?? null, reason: parsed.reason });
        continue;
      }
      const key = standardEntryKey(parsed.entry);
      if (!suggestions.has(key)) {
        const { topic, value, country, currency, skill } = parsed.entry;
        if (topic === 'work-authorisation' || topic === 'sponsorship') {
          suggestions.set(key, { topic, value, country, countryName: countryName(country) });
        } else if (topic === 'salary') {
          suggestions.set(key, { topic, value, currency });
        } else if (topic === 'skill-years') {
          suggestions.set(key, { topic, skill, value });
        } else {
          suggestions.set(key, { topic, value });
        }
      }
    }
  }

  return {
    accountEmail: accountEmail.trim(),
    workTypes,
    preferredLocation,
    standardSuggestions: [...suggestions.values()],
    skipped,
  };
}

export function forgetStandardAnswer(home, rawTopic, qualifier = null, { now = new Date().toISOString() } = {}) {
  const topic = standardTopic(rawTopic);
  const keys = STANDARD_KEYS[topic];
  let country = null;
  let currency = null;
  let skillInfo = null;
  if (keys.includes('country')) {
    if (qualifier === null) throw new UserError(`question standard forget ${topic} needs the country, such as Canada.`);
    country = standardCountry(qualifier);
  } else if (keys.includes('currency')) {
    if (qualifier === null) throw new UserError(`question standard forget ${topic} needs the currency, such as USD/year.`);
    currency = standardCurrency(qualifier);
  } else if (keys.includes('skill')) {
    if (qualifier === null) throw new UserError(`question standard forget ${topic} needs the skill, such as Flutter or React Native.`);
    skillInfo = normalizeSkillInput(qualifier);
  } else if (qualifier !== null) {
    throw new UserError(`${topic} has one standard answer; run question standard forget ${topic} with nothing after it.`);
  }
  return updateDocument(home, 'questions', (doc) => {
    const standard = standardOf(doc);
    const index = standard.findIndex((item) => (
      item.topic === topic &&
      item.country === country &&
      item.currency === currency &&
      (topic !== 'skill-years' || item.skillKey === skillInfo.skillKey)
    ));
    if (index < 0) throw new UserError(`No standard answer is saved for ${topic}${country ? ` in ${countryName(country)}` : ''}${currency ? ` in ${currency}` : ''}${skillInfo ? ` with ${skillInfo.skill}` : ''}; run question standard to see them.`);
    const [removed] = standard.splice(index, 1);
    if (removed.remote && typeof removed.remote.id === 'string') {
      const remoteSpec = standardRemoteSpec(removed);
      if (remoteSpec) tombstoneLinked(doc, remoteSpec.questionId, [removed], now);
    }
    return { removed: publicStandard(removed) };
  });
}
