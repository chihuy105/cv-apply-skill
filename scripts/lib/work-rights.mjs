import { countryCode } from './countries.mjs';
import {
  detectRegions,
  extractDescriptionCountryCues,
  locationCountries,
  parseLocation,
  regionContainsCountry,
  resolvePlaceCountries,
  stateNameCountries,
} from './location.mjs';
import { foldForMatch } from './text-fold.mjs';

const UPPER_COUNTRY_CODES = Object.freeze({
  US: 'US',
  USA: 'US',
  UK: 'GB',
  GB: 'GB',
  UAE: 'AE',
  VN: 'VN',
  SG: 'SG',
  HK: 'HK',
  NZ: 'NZ',
  AU: 'AU',
  JP: 'JP',
  KR: 'KR',
  TH: 'TH',
  MY: 'MY',
  PH: 'PH',
  TW: 'TW',
  DE: 'DE',
  FR: 'FR',
  NL: 'NL',
  PL: 'PL',
});

const UPPER_REGION_CODES = Object.freeze({
  EU: 'EU',
  EEA: 'EUROPE',
});

const CUSTOM_SINGLE_REGIONS = Object.freeze({
  schengen: 'EUROPE',
  asia: 'APAC',
  africa: 'EMEA',
});

const CUSTOM_MULTI_REGIONS = Object.freeze({
  'middle east': 'EMEA',
});

const DEMONYMS = Object.freeze({
  singaporean: 'SG',
  singaporeans: 'SG',
  american: 'US',
  americans: 'US',
  british: 'GB',
  australian: 'AU',
  australians: 'AU',
  canadian: 'CA',
  canadians: 'CA',
  german: 'DE',
  germans: 'DE',
  french: 'FR',
  dutch: 'NL',
  japanese: 'JP',
  korean: 'KR',
  koreans: 'KR',
  indian: 'IN',
  indians: 'IN',
  vietnamese: 'VN',
  irish: 'IE',
  polish: 'PL',
  swiss: 'CH',
  swedish: 'SE',
  spanish: 'ES',
  italian: 'IT',
  italians: 'IT',
  portuguese: 'PT',
  thai: 'TH',
  thais: 'TH',
  malaysian: 'MY',
  malaysians: 'MY',
  indonesian: 'ID',
  indonesians: 'ID',
  filipino: 'PH',
  filipinos: 'PH',
  chinese: 'CN',
  taiwanese: 'TW',
});

const DEMONYM_REGIONS = Object.freeze({
  european: 'EUROPE',
  europeans: 'EUROPE',
});

const DEMONYMS_MULTI = Object.freeze({
  'new zealander': 'NZ',
  'new zealanders': 'NZ',
});

const VI_SINGLE_COUNTRIES = Object.freeze({
  my: 'US',
  anh: 'GB',
  uc: 'AU',
  duc: 'DE',
  phap: 'FR',
  nhat: 'JP',
  nga: 'RU',
  ao: 'AT',
  campuchia: 'KH',
  sing: 'SG',
});

const VI_MULTI_PLACES = Object.freeze({
  'hoa ky': { countries: ['US'], regions: [] },
  'vuong quoc anh': { countries: ['GB'], regions: [] },
  'nhat ban': { countries: ['JP'], regions: [] },
  'han quoc': { countries: ['KR'], regions: [] },
  'trung quoc': { countries: ['CN'], regions: [] },
  'dai loan': { countries: ['TW'], regions: [] },
  'thai lan': { countries: ['TH'], regions: [] },
  'ha lan': { countries: ['NL'], regions: [] },
  'an do': { countries: ['IN'], regions: [] },
  'tay ban nha': { countries: ['ES'], regions: [] },
  'thuy si': { countries: ['CH'], regions: [] },
  'thuy sy': { countries: ['CH'], regions: [] },
  'thuy dien': { countries: ['SE'], regions: [] },
  'na uy': { countries: ['NO'], regions: [] },
  'dan mach': { countries: ['DK'], regions: [] },
  'phan lan': { countries: ['FI'], regions: [] },
  'ba lan': { countries: ['PL'], regions: [] },
  'chau au': { countries: [], regions: ['EUROPE'] },
  'dong nam a': { countries: [], regions: ['SEA'] },
  'chau a': { countries: [], regions: ['APAC'] },
});

export const CONNECTOR_PUNCT = new Set([',', '/', '&', '(', ')', '[', ']', ':', '-']);

export const CONNECTOR_FILLERS = new Set([
  'and', 'or', 'va', 'hoac',
  'the', 'a', 'an', 'either', 'following', 'countries',
  'our', 'greater', 'mainland', 'near', 'around', 'in', 'within', 'both',
]);

const WORK_MODE_WORDS = new Set([
  'remote', 'hybrid', 'onsite', 'on-site', 'wfh', 'anywhere', 'worldwide', 'global',
]);

export const NON_PLACE_SINGLE_WORDS = new Set([
  ...CONNECTOR_FILLERS,
  ...WORK_MODE_WORDS,
  'of', 'for', 'from', 'to', 'is', 'are', 'be', 'was', 'were', 'will', 'can', 'could',
  'office', 'offices', 'team', 'teams', 'home', 'only', 'citizens', 'citizen',
  'residents', 'resident', 'nationals', 'national', 'passport', 'passports', 'pr', 'prs',
  'permit', 'permits', 'visa', 'visas', 'work', 'working', 'based', 'located', 'living',
  'residing', 'candidates', 'applicants', 'people', 'must', 'have', 'hold', 'valid',
  'legal', 'full', 'current', 'existing', 'unrestricted', 'time', 'zone', 'zones',
  'timezone', 'timezones', 'hours', 'relocate', 'relocation', 'elsewhere', 'one', 'any',
  'role', 'position', 'job', 'company', 'world', 'area', 'region', 'location', 'place',
  'country', 'city', 'state', 'english', 'vietnamese',
]);

const MULTI_WORD_FORBIDDEN = new Set([
  'or', 'va', 'hoac', 'in', 'within', 'for', 'from', 'either', 'following',
  'countries', 'our', 'only', 'the', 'a', 'an', 'both', 'near', 'around', 'mainland',
  'greater', 'one', 'any',
  'are', 'is', 'was', 'were', 'be', 'been', 'being', 'can', 'could', 'may', 'might',
  'will', 'would', 'should', 'must', 'do', 'does', 'did', 'have', 'has', 'had',
  'welcome', 'apply', 'encouraged', 'team', 'teams', 'office', 'offices',
  'based', 'located', 'living', 'residing', 'work', 'working',
  'citizens', 'citizen', 'residents', 'resident', 'nationals', 'national',
  'candidates', 'applicants', 'contractors', 'people', 'talent', 'workers',
  'engineers', 'developers', 'employees', 'staff', 'startups', 'market',
  'hours', 'client', 'clients', 'partners', 'partner', 'portal',
]);

const ONLY_FILLER_WORDS = new Set([
  'remote', 'fully', 'location', 'work', 'working', 'from', 'home', 'hybrid', 'onsite',
  'on-site', 'role', 'position', 'job', 'open', 'to', 'hiring', 'we', 'can', 'hire',
  'based', 'located', 'living', 'residing', 'candidates', 'applicants', 'people',
  'residents', 'resident', 'citizens', 'citizen', 'nationals', 'national', 'pr', 'prs',
  'eligible', 'available', 'currently', 'must', 'be', 'are', 'is', 'this', 'the',
  'a', 'an', 'for', 'in', 'within', 'and', 'or', 'either', 'any', 'of', 'who',
  'have', 'hold', 'with', 'only',
]);

const SELF_PHRASE_PATTERNS = [
  /^your\s+(?:current\s+)?country\s+of\s+residence\b/i,
  /^the\s+country\s+(?:(?:where|in\s+which)\s+)?you\s+(?:live|reside|are\s+based|are\s+located)\b/i,
  /^the\s+country\s+(?:that\s+)?you\s+(?:live|reside|are\s+based|are\s+located)\s+in\b/i,
  /^where\s+you\s+(?:live|reside|are\s+based|are\s+located)\b/i,
  /^your\s+home\s+country\b/i,
  /^your\s+own\s+country\b/i,
  /^your\s+(?:current\s+)?country\b(?!\s+of\s+(?:origin|birth|citizenship))/i,
];

const UNNAMED_PHRASE_PATTERNS = [
  /^the\s+country\s+of\s+employment\b/i,
  /^the\s+same\s+country\b/i,
  /^this\s+country\b/i,
  /^this\s+location\b/i,
  /^the\s+country\b/i,
  /^a\s+country\b/i,
  /^one\s+of\s+the\s+countries\b/i,
  /^countries\s+where\b/i,
];

const REFERENTIAL_COUNTRIES_RE = /^(?:one\s+of\s+)?(?:these|those)\s+countries\b/i;

const VI_SENTENCE_RE = /\b(?:ung\s+vien|phai|bat\s+buoc|yeu\s+cau|can\s+phai|can\s+co|da\s+co|co\s+san|chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|chi\s+ap\s+dung\s+cho|sinh\s+song|cu\s+tru|lam\s+viec|quoc\s+tich|giay\s+phep|bao\s+lanh|ho\s+tro|tai\s+tro|thi\s+thuc|tu\s+cach|duoc\s+phep|the\s+xanh|ho\s+chieu|dinh\s+cu|co\s+mat|khong|tai|hoac|nguoi|viet\s+nam|cong\s+ty|vi\s+tri|cong\s+viec|uu\s+tien|hop\s+phap|truc\s+tiep|van\s+phong)\b/;

export const EO_RE = /\b(?:regardless\s+of|without\s+regard\s+to|equal\s+opportunity|discriminat\w*)\b/;
const EXCLUSION_RE = /\b(?:unable\s+to|cannot|can't|will\s+not|won't)\s+(?:be\s+)?(?:consider(?:ed)?|accept(?:ed)?|hir(?:e|ed)|employ(?:ed)?|proceed)\b|\b(?:only\s+apply\s+if|do\s+not\s+apply\s+if|don't\s+apply\s+if)\b/;
const ONLY_APPLY_IF_RE = /\b(?:only\s+apply\s+if|do\s+not\s+apply\s+if|don't\s+apply\s+if)\b/;
export const OPTIONAL_WORD_RE = /\b(?:preferred|preferably|a\s+plus|nice\s+to\s+have|ideally|bonus|desirable|advantage|uu\s+tien|diem\s+cong|loi\s+the)\b/;
export const GOVERNING_REQ_RE = /\b(?:must|required|needs?\s+to|have\s+to|has\s+to|should|essential|mandatory|necessary|a\s+must|only|phai|bat\s+buoc|yeu\s+cau|can\s+phai|can\s+co|da\s+co|co\s+san|chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|chi\s+ap\s+dung\s+cho)\b/;
const NEGATED_NEED_BEFORE_RE = /\b(?:do\s+not\s+need|don't\s+need|does\s+not\s+need|doesn't\s+need|need\s+not|no\s+need(?:\s+to)?|not\s+required\s+to|do\s+not\s+have\s+to|don't\s+have\s+to|not\s+necessary\s+to|without\s+(?:needing|the\s+need\s+for)|khong\s+can(?:\s+phai)?|khong\s+yeu\s+cau|khong\s+bat\s+buoc)\b/;
const NEGATED_NEED_ADJACENT_AFTER_RE = /^\s*(?:\([^)]*\)\s*)?(?:(?:(?:is|are|will\s+be)\s+)?not|no\s+longer)\s+(?:required|needed|necessary|mandatory|essential)\b/;
const NEGATED_NEED_AFTER_RE = /^(?:\s+in\s+(?:(?!\b(?:case|fact|addition|which|that|if|unless|although|though|while|whereas|because|since|as|and|but)\b)[^,;.!?]){1,60})?\s+(?:\([^)]*\)\s*)?(?:(?:(?:is|are|will\s+be)\s+)?not|no\s+longer)\s+(?:required|needed|necessary|mandatory|essential)\b/;
const ADJACENT_NO_REQ_AFTER_RE = /^\s*(?:\([^)]*\)\s*)?(?:(?:or|and)\s+(?:a\s+|an\s+)?(?:work\s+)?(?:visas?|permits?|residency|citizenship|sponsorship)\s+)?(?:(?:is|are|will\s+be)\s+)?(?:required|requirements?|needed|necessary|mandatory|essential)\b/;
const NO_SKIP_FILLERS = new Set(['valid', 'legal', 'full', 'current', 'existing', 'prior', 'active', 'unrestricted', 'local', 'a', 'an', 'any', 'the']);
const NEGATION_CLAUSE_BREAK_RE = /(?:[,;:]|\s-\s|\b(?:but|however|yet|though|although|while|whereas|instead|unless|except)\b)/g;
const NEGATION_GAP_BLOCK_RE = /\b(?:and|must|required|needs?\s+to|have\s+to|has\s+to|should|mandatory|essential|necessary|only|phai|bat\s+buoc|yeu\s+cau|chi)\b/;

const RTW_ANCHOR_SPECS = [
  { group: 'permission', re: /\brights?\s+to\s+live\s+and\s+work\b/gi },
  { group: 'permission', re: /\brights?\s+to\s+work\b/gi },
  { group: 'permission', re: /\b(?:(?:legally|lawfully|currently|already|permanently)\s+)?authori[sz]ed\s+to\s+work\b/gi },
  { group: 'permission', re: /\b(?:(?:legally|lawfully)\s+)?authori[sz]ation\s+to\s+work\b/gi },
  { group: 'permission', re: /\b(?:(?:legally|lawfully)\s+)?permission\s+to\s+work\b/gi },
  { group: 'permission', re: /\blegally\s+authori[sz]ed\b/gi },
  { group: 'soft-allow', re: /\b(?:(?:legally|lawfully)\s+)?(?:eligible|entitled|permitted|allowed)\s+to\s+work\b/gi },
  { group: 'soft-allow', re: /\b(?:(?:legally|lawfully)\s+able\s+to\s+work|able\s+to\s+work\s+(?:legally|lawfully)|(?:legally|lawfully)\s+work)\b/gi },
  { group: 'permission', re: /\b(?:(?:legally|lawfully)\s+)?cleared\s+to\s+work\b/gi },
  { group: 'permission', re: /\beligibility\s+to\s+work\b/gi },
  { group: 'permission', re: /\bwork\s+permits?\b/gi },
  { group: 'permission', re: /\bwork\s+visas?\b/gi },
  { group: 'permission', re: /\bwork\s+authori[sz]ations?\b/gi },
  { group: 'permission', re: /\bwork(?:ing)?\s+rights?\b/gi },
  { group: 'permission', re: /\bwork\s+eligibility\b/gi },
  { group: 'permission', re: /\bemployment\s+pass(?:es)?\b/gi },
  { group: 'status', re: /\bcitizenship\b/gi },
  { group: 'status', re: /\bcitizens?(?:\s+or\s+PRs?)?\b/gi },
  { group: 'status', re: /\bnationality\b/gi },
  { group: 'status', re: /\bnationals?\b/gi },
  { group: 'status', re: /\bresidency\b/gi },
  { group: 'status', re: /\bpermanent\s+residents?(?:\s+or\s+PRs?)?\b/gi },
  { group: 'status', re: /\bresidents?(?:\s+or\s+PRs?)?\b/gi },
  { group: 'status', re: /\bPRs?\b/g },
  { group: 'status', re: /\bpassports?\b/gi },
  { group: 'green-card', re: /\bgreen\s+cards?\b/gi },
];

const CLEARANCE_SPECS = [
  {
    countries: ['AU'],
    re: /\bAGSVA\b(?:\s+(?:Baseline|NV-?[12](?:\s*(?:\/|\bor\b|\band\b|\bto\b)\s*NV-?[12])?|Positive\s+Vetting|Negative\s+Vetting(?:\s+(?:Level\s*)?[12])?|PV))?(?:\s+security)?\s+(?:clearances?|vetting)\b|\bAGSVA\s+(?:Baseline|NV-?[12]|Positive\s+Vetting|Negative\s+Vetting(?:\s+(?:Level\s*)?[12])?|PV)\b/gi,
  },
  {
    countries: ['AU'],
    re: /\bBaseline(?:\s*(?:\/|,|\bor\b|\band\b|\bto\b)\s*(?:NV-?[12]|PV))?(?:\s+security)?\s+(?:clearances?|vetting)\b/gi,
  },
  {
    countries: ['AU'],
    re: /\bNegative\s+Vetting(?:\s+(?:Level\s*)?[12])?(?:\s+(?:security\s+)?(?:clearances?|vetting))?\b/gi,
  },
  {
    countries: ['AU'],
    re: /\bPositive\s+Vetting(?:\s+(?:security\s+)?(?:clearances?|vetting))?\b/gi,
  },
  {
    countries: ['AU'],
    re: /\bNV-?[12](?:\s*(?:\/|\bor\b|\band\b|\bto\b)\s*NV-?[12])?(?:\s+security)?\s+(?:clearances?|vetting)\b/gi,
  },
  {
    countries: ['AU'],
    standalone: true,
    re: /\bNV-?[12](?:\s*(?:\/|\bor\b|\band\b|\bto\b)\s*NV-?[12])?\b/gi,
  },
  {
    countries: ['AU'],
    re: /\bPV(?:\s+(?:[Ss]ecurity|SECURITY))?\s+(?:[Cc]learances?|CLEARANCES?|[Vv]etting|VETTING)\b/g,
  },
  {
    countries: ['US'],
    re: /\bTS\s*[\/-]\s*SCI(?:\s+(?:security\s+)?clearances?)?\b/gi,
  },
  {
    countries: ['US'],
    re: /\bDoD(?:\s+(?:Top\s+Secret|Secret|Confidential))?(?:\s+security)?\s+clearances?\b/gi,
  },
  {
    countries: ['US'],
    re: /\bPublic\s+Trust(?:\s+security)?\s+clearances?\b/gi,
  },
  {
    countries: ['GB'],
    re: /\bUKSV(?:\s+(?:SC|DV|BPSS)(?:\s*(?:\/|\bor\b|\band\b)\s*(?:SC|DV|BPSS))*)?(?:\s+(?:security\s+)?(?:clearances?|vetting))?\b/gi,
  },
  {
    countries: ['GB'],
    re: /\bDeveloped\s+Vetting(?:\s+(?:security\s+)?(?:clearances?|vetting))?\b/gi,
  },
  {
    countries: ['GB'],
    re: /\b(?:SC|DV|BPSS)(?:\s*(?:\/|\bor\b|\band\b)\s*(?:SC|DV|BPSS))?(?:\s+(?:[Ss]ecurity|SECURITY))?\s+(?:[Cc]learances?|CLEARANCES?|[Vv]etting|VETTING)\b/g,
  },
  {
    countries: null,
    re: /\b(?:(?:top\s+secret|secret|confidential|government|federal|national|defence|defense|military|nato)(?:\s+security)?|security)\s+clearances?\b/gi,
  },
];

const NON_SECURITY_CLEARANCE_BEFORE_RE = /\b(?:customs|inventory|sale|sales|regulatory|fda|medical|tax|police|ground|copyright|flight|land|drug|background)\s+$/i;
const CLEARANCE_REQ_BEFORE_RE = /\b(?:eligib(?:le|ility)\s+for|abilit(?:y|ies)\s+to\s+obtain|able\s+to\s+obtain|willing(?:ness)?\s+to\s+obtain|hold(?:ing)?|possess(?:ing)?|maintain(?:ing)?|active|current|valid|existing|minimum)\b/;
const CLEARANCE_STANDALONE_CUE_RE = /\b(?:required|mandatory|essential|must|only|hold|holding|active|current|valid|existing|eligib(?:le|ility)|obtain|possess|maintain|minimum|bat\s+buoc|can\s+thiet|yeu\s+cau)\b/;
const CLEARANCE_LABEL_RE = /^\s*(?:security\s+)?clearance(?:\s+level)?\s*:/i;

export const LIVING_STRONG_RE = /\b(?:must|needs?\s+to|have\s+to|has\s+to|required\s+to|should)\s+(?:(?:be|currently|already|also|physically|permanently|legally|all)\s+){0,3}(?:(?:based|located|live|living|reside|residing|resident|present|domiciled)\s+(?:in|within)|(?:in|within))\b/gi;
export const LIVING_PRE_BASED_STRONG_RE = /\b(?:must|needs?\s+to|have\s+to|has\s+to|required\s+to|should)\s+(?:(?:currently|already|also|physically|permanently|legally|all)\s+){0,3}be\s+(?:(?:currently|already|also|physically|permanently|legally)\s+){0,2}(?=[\w-]{2,}[-\s]+based\b)/gi;
export const LIVING_PHRASE_STRONG_RE = /\b(?:fully\s+)?remote(?:\s+(?:role|position|job))?\s+within\b|\bwork\s+from\s+anywhere\s+(?:in|within)\b|\bonly\s+(?:able\s+to\s+)?(?:hire|hiring|employ|employing|consider|considering|accept|accepting|open\s+to|recruit(?:ing)?)\b(?:\s+[\w'-]+){0,5}?\s+(?:based|located|living|residing)\s+(?:in|within|from)\b|\bonly\s+(?:able\s+to\s+)?(?:hire|hiring|employ|employing|consider|considering|accept|accepting|open\s+to|recruit(?:ing)?)\b(?:\s+(?:people|candidates|applicants|talent|engineers|developers|staff|employees|remotely))?\s+(?:in|within|from)\b|\bopen\s+only\s+to\b(?:\s+\w+){0,4}?\s+(?:(?:based|located|living|residing)\s+)?(?:in|within|from)\b|\b(?:hire|hiring|consider|accept|open)\s+only\s+(?:to\s+)?(?:\w+\s+){0,3}(?:in|within|from)\b|\b(?:candidates|applicants)\s+(?:based|located|living|residing)\s+(?:in|within|from)\b(?=[^.!;?\n]*\bonly\b)/gi;
const LIVING_WEAK_RE = /\bremote\s+in\b/gi;

const VI_LIVING_RE = /\b(?:phai|bat\s+buoc|yeu\s+cau|can\s+phai|chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|chi\s+ap\s+dung\s+cho)\b(?:\s+\w+){0,5}?\s+(?:(?:sinh\s+song|song|cu\s+tru|lam\s+viec(?:\s+truc\s+tiep)?|co\s+mat|dinh\s+cu)\s+(?:tai|o)|\bo(?:\s+tai)?\b|ung\s+vien\s+(?:tai|o|den\s+tu))\b/gi;
const VI_NATIONAL_RE = /\b(?:chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|phai(?:\s+(?:co|la))?|bat\s+buoc(?:\s+(?:co|la))?|yeu\s+cau(?:\s+(?:co|la))?)\b(?:\s+\w+){0,4}?\s+(?:nguoi|quoc\s+tich)\b/gi;
const VI_RTW_PLACE_RE = /\b(?:quyen|giay\s+phep|visa|thi\s+thuc|tu\s+cach|duoc\s+phep)\s+(?:lam\s+viec|lao\s+dong|cu\s+tru)(?:\s+hop\s+phap)?\s+(?:tai|o|cho)\b/gi;
const VI_DIRECT_PERMIT_RE = /\b(?:giay\s+phep\s+lao\s+dong|visa|thi\s+thuc|quoc\s+tich|the\s+xanh|ho\s+chieu)\b(?:\s+(?:tai|o|cua|cho))?/gi;

const START_FILLERS = new Set([
  'valid', 'legal', 'full', 'current', 'existing', 'unrestricted', 'unconditional',
  'active', 'proof', 'of', 'have', 'hold', 'you', 'the', 'a', 'an',
]);

export function stripAccentsKeepCase(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\b([Uu])\.([Ss])\.([Aa])\./g, '$1$2$3')
    .replace(/\b([Uu])\.([Ss])\./g, '$1$2')
    .replace(/\b([Uu])\.([Kk])\./g, '$1$2')
    .replace(/\b([Ee])\.([Uu])\./g, '$1$2')
    .replace(/\b([Uu])\.([Aa])\.([Ee])\./g, '$1$2$3')
    .replace(/\bTP\.\s*/g, 'TP ');
}

export function splitSentences(raw) {
  const normalized = stripAccentsKeepCase(raw).replace(/\r\n?/g, '\n');
  const out = [];
  for (const rawLine of normalized.split(/\n+/)) {
    const line = rawLine.replace(/^\s*(?:[-*•·‣▪▫◦\u2013\u2014+]|\d+[.)])\s*/, '').trim();
    if (!line) continue;
    for (const part of line.split(/(?<=[.!?;])\s+/)) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

const SINGLE_PUNCT = new Set([',', '/', '&', '(', ')', '[', ']', ':', ';', '.', '!', '?']);

function isWordChar(ch) {
  return /[A-Za-z0-9']/.test(ch);
}

export function tokenizeSentence(sentence) {
  const tokens = [];
  const len = sentence.length;
  let i = 0;
  while (i < len) {
    const ch = sentence[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (SINGLE_PUNCT.has(ch)) {
      tokens.push({ text: ch, lower: ch, start: i, end: i + 1, isPunct: true });
      i += 1;
      continue;
    }
    if (ch === '-' || ch === '\u2013' || ch === '\u2014') {
      tokens.push({ text: '-', lower: '-', start: i, end: i + 1, isPunct: true });
      i += 1;
      continue;
    }
    const start = i;
    while (i < len) {
      const c = sentence[i];
      if (isWordChar(c)) {
        i += 1;
      } else if ((c === '-' || c === '\u2013' || c === '\u2014') && i > start && i + 1 < len && isWordChar(sentence[i + 1])) {
        i += 1;
      } else {
        break;
      }
    }
    if (i === start) {
      i += 1;
      continue;
    }
    let text = sentence.slice(start, i);
    text = text.replace(/^'+|'+$/g, '');
    if (text) {
      tokens.push({ text, lower: text.toLowerCase(), start, end: i, isPunct: false });
    }
  }
  return tokens;
}

export function resolveTokenGroup(wordTokens, { isVietnamese }) {
  if (wordTokens.length === 0) return null;
  if (wordTokens.length === 1) {
    const w = wordTokens[0].text;
    const lower = wordTokens[0].lower;
    if (NON_PLACE_SINGLE_WORDS.has(lower)) return null;

    if (/^[A-Za-z]{2,3}$/.test(w)) {
      if (Object.hasOwn(UPPER_COUNTRY_CODES, w)) {
        return { countries: [UPPER_COUNTRY_CODES[w]], regions: [] };
      }
      if (Object.hasOwn(UPPER_REGION_CODES, w)) {
        return { countries: [], regions: [UPPER_REGION_CODES[w]] };
      }
      if (isVietnamese && /^[A-Z]/.test(w) && Object.hasOwn(VI_SINGLE_COUNTRIES, lower)) {
        return { countries: [VI_SINGLE_COUNTRIES[lower]], regions: [] };
      }
      return null;
    }

    const startsUpper = /^[A-Z]/.test(w);
    if (!startsUpper) {
      if (lower.length >= 5 && /^[a-z]+$/.test(lower)) {
        const cc = countryCode(w);
        if (cc) return { countries: [cc], regions: [] };
      }
      return null;
    }

    if (isVietnamese && Object.hasOwn(VI_SINGLE_COUNTRIES, lower)) {
      return { countries: [VI_SINGLE_COUNTRIES[lower]], regions: [] };
    }
    if (Object.hasOwn(DEMONYMS, lower)) {
      return { countries: [DEMONYMS[lower]], regions: [] };
    }
    if (Object.hasOwn(DEMONYM_REGIONS, lower)) {
      return { countries: [], regions: [DEMONYM_REGIONS[lower]] };
    }
    if (Object.hasOwn(CUSTOM_SINGLE_REGIONS, lower)) {
      return { countries: [], regions: [CUSTOM_SINGLE_REGIONS[lower]] };
    }

    const countries = new Set(resolvePlaceCountries(w));
    const cc = countryCode(w);
    if (cc) countries.add(cc);
    for (const sc of stateNameCountries(w)) countries.add(sc);
    const regions = detectRegions(w);
    if (countries.size > 0 || regions.length > 0) {
      return { countries: [...countries], regions };
    }
    return null;
  }

  for (const tok of wordTokens) {
    if (tok.isPunct || MULTI_WORD_FORBIDDEN.has(tok.lower)) return null;
  }
  if (NON_PLACE_SINGLE_WORDS.has(wordTokens[0].lower) || NON_PLACE_SINGLE_WORDS.has(wordTokens.at(-1).lower)) {
    return null;
  }

  const phrase = wordTokens.map((t) => t.text).join(' ');
  const lowerPhrase = wordTokens.map((t) => t.lower).join(' ');
  const hasAnd = wordTokens.some((t) => t.lower === 'and');
  if (hasAnd && !countryCode(phrase) && stateNameCountries(phrase).length === 0) {
    return null;
  }

  const startsUpper = /^[A-Z]/.test(wordTokens[0].text);
  if (!startsUpper) {
    if (lowerPhrase.length >= 5) {
      const cc = countryCode(phrase);
      if (cc) return { countries: [cc], regions: [] };
    }
    return null;
  }

  if (isVietnamese && Object.hasOwn(VI_MULTI_PLACES, lowerPhrase)) {
    const entry = VI_MULTI_PLACES[lowerPhrase];
    return { countries: [...entry.countries], regions: [...entry.regions] };
  }
  if (Object.hasOwn(DEMONYMS_MULTI, lowerPhrase)) {
    return { countries: [DEMONYMS_MULTI[lowerPhrase]], regions: [] };
  }
  if (Object.hasOwn(CUSTOM_MULTI_REGIONS, lowerPhrase)) {
    return { countries: [], regions: [CUSTOM_MULTI_REGIONS[lowerPhrase]] };
  }

  const hasUnallowedLowerWord = wordTokens.some(
    (t, idx) => idx > 0 && !/^[A-Z]/.test(t.text) && t.lower !== 'of' && t.lower !== 'and',
  );
  if (hasUnallowedLowerWord) return null;

  const hasDisallowedShortCode = wordTokens.some(
    (t) => /^[A-Z]{2,3}$/.test(t.text) && !Object.hasOwn(UPPER_COUNTRY_CODES, t.text) && !Object.hasOwn(UPPER_REGION_CODES, t.text),
  );
  if (hasDisallowedShortCode) return null;

  const countries = new Set(locationCountries(phrase));
  const cc = countryCode(phrase);
  if (cc) countries.add(cc);
  for (const sc of stateNameCountries(phrase)) countries.add(sc);
  const leftRegions = new Set(detectRegions(wordTokens.slice(0, -1).map((t) => t.text).join(' ')));
  const rightRegions = new Set(detectRegions(wordTokens.slice(1).map((t) => t.text).join(' ')));
  const regions = detectRegions(phrase).filter((r) => !leftRegions.has(r) && !rightRegions.has(r));
  if (countries.size > 0 || regions.length > 0) {
    return { countries: [...countries], regions };
  }
  return null;
}

function isSentenceAllCaps(sentence) {
  return /[A-Z]/.test(sentence) && !/[a-z]/.test(sentence);
}

function isUnreadCandidateToken(tok, allCapsSentence) {
  if (tok.isPunct) return false;
  if (!/^[A-Z]/.test(tok.text)) return false;
  if (/^[A-Z]{2,3}$/.test(tok.text)) return false;
  if (NON_PLACE_SINGLE_WORDS.has(tok.lower)) return false;
  if (allCapsSentence && (tok.text.length <= 3 || ONLY_FILLER_WORDS.has(tok.lower))) return false;
  return true;
}

function extractSentencePriorPlaces(sentence, beforeOffset, { isVietnamese }) {
  const prefix = sentence.slice(0, beforeOffset);
  const tokens = tokenizeSentence(prefix);
  const countries = new Set();
  const regions = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].isPunct) continue;
    let matched = false;
    for (let size = Math.min(4, tokens.length - i); size >= 1; size -= 1) {
      const slice = tokens.slice(i, i + size);
      if (slice.some((t) => t.isPunct)) continue;
      const res = resolveTokenGroup(slice, { isVietnamese });
      if (res) {
        for (const c of res.countries) countries.add(c);
        for (const r of res.regions) regions.add(r);
        i += size - 1;
        matched = true;
        break;
      }
    }
    if (matched) continue;
  }
  return { countries: [...countries].sort(), regions: [...regions].sort() };
}

export function readPlaceListForward(tokens, startIdx, sentence, { isVietnamese }) {
  const tailSlice = startIdx < tokens.length ? sentence.slice(tokens[startIdx].start) : '';
  for (const pat of SELF_PHRASE_PATTERNS) {
    if (pat.test(tailSlice)) {
      return { special: 'self', countries: [], regions: [], unreadPlaces: [], consumedTo: startIdx, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
    }
  }
  if (REFERENTIAL_COUNTRIES_RE.test(tailSlice)) {
    const prior = extractSentencePriorPlaces(sentence, tokens[startIdx].start, { isVietnamese });
    if (prior.countries.length > 0 || prior.regions.length > 0) {
      return { special: null, countries: prior.countries, regions: prior.regions, unreadPlaces: [], consumedTo: startIdx, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
    }
    return { special: 'unnamed', countries: [], regions: [], unreadPlaces: [], consumedTo: startIdx, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
  }
  for (const pat of UNNAMED_PHRASE_PATTERNS) {
    if (pat.test(tailSlice)) {
      return { special: 'unnamed', countries: [], regions: [], unreadPlaces: [], consumedTo: startIdx, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
    }
  }

  const allCaps = isSentenceAllCaps(sentence);
  const countries = new Set();
  const regions = new Set();
  const unreadPlaces = [];
  let foundPlace = false;
  let lastPlaceEnd = null;
  let i = startIdx;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.isPunct) {
      if (!CONNECTOR_PUNCT.has(tok.text)) break;
      i += 1;
      continue;
    }

    if (
      i + 1 < tokens.length
      && !tokens[i + 1].isPunct
      && (tok.lower === 'one' || tok.lower === 'any')
      && tokens[i + 1].lower === 'of'
    ) {
      i += 2;
      continue;
    }

    let matched = false;
    for (let size = Math.min(4, tokens.length - i); size >= 1; size -= 1) {
      const slice = tokens.slice(i, i + size);
      if (slice.some((t) => t.isPunct)) continue;
      const res = resolveTokenGroup(slice, { isVietnamese });
      if (res) {
        for (const c of res.countries) countries.add(c);
        for (const r of res.regions) regions.add(r);
        foundPlace = true;
        i += size;
        lastPlaceEnd = tokens[i - 1].end;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    if (CONNECTOR_FILLERS.has(tok.lower)) {
      i += 1;
      continue;
    }

    if (!foundPlace && isUnreadCandidateToken(tok, allCaps)) {
      const group = [tok];
      let j = i + 1;
      while (j < tokens.length && group.length < 3 && isUnreadCandidateToken(tokens[j], allCaps)) {
        group.push(tokens[j]);
        j += 1;
      }
      unreadPlaces.push(group.map((t) => t.text).join(' '));
      lastPlaceEnd = group.at(-1).end;
      i = j;
      foundPlace = true;
      continue;
    }

    break;
  }

  const afterPlaceText = lastPlaceEnd !== null ? sentence.slice(lastPlaceEnd) : '';
  const isTimeZone = /^\s*(?:time\s*zones?|hours)\b/i.test(afterPlaceText);
  const orRelocate = lastPlaceEnd !== null
    && /^\s*(?:,\s*)?\bor\b[^.!;?\n]{0,50}\b(?:relocat\w*|remote|anywhere|elsewhere|similar\s+time\s*zones?)\b/i.test(afterPlaceText);

  return {
    special: null,
    countries: [...countries].sort(),
    regions: [...regions].sort(),
    unreadPlaces,
    consumedTo: i,
    lastPlaceEnd,
    orRelocate,
    isTimeZone,
  };
}

function readPlaceListBackward(tokens, endIdxExclusive, { isVietnamese }) {
  const countries = new Set();
  const regions = new Set();
  let i = endIdxExclusive;

  while (i > 0) {
    const prev = tokens[i - 1];
    if (prev.isPunct) {
      if (!CONNECTOR_PUNCT.has(prev.text)) break;
      i -= 1;
      continue;
    }

    let matched = false;
    for (let size = Math.min(4, i); size >= 1; size -= 1) {
      const slice = tokens.slice(i - size, i);
      if (slice.some((t) => t.isPunct)) continue;
      const res = resolveTokenGroup(slice, { isVietnamese });
      if (res) {
        for (const c of res.countries) countries.add(c);
        for (const r of res.regions) regions.add(r);
        i -= size;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    if (CONNECTOR_FILLERS.has(prev.lower)) {
      i -= 1;
      continue;
    }
    break;
  }

  return {
    countries: [...countries].sort(),
    regions: [...regions].sort(),
    consumedFrom: i,
  };
}

export function tokenIndexAtOrAfter(tokens, charOffset) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].start >= charOffset) return i;
  }
  return tokens.length;
}

export function tokenIndexEndingAtOrBefore(tokens, charOffset) {
  let count = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].end <= charOffset) count = i + 1;
    else break;
  }
  return count;
}

export function hasSubgroupCondition(plain, sentence) {
  if (/\b[a-z-]+-based\s+(?:candidates|applicants|employees|staff)\b/.test(plain)) {
    return !/\bonly\b/.test(plain);
  }
  if (/^\s*for\s+[a-z0-9\s-]{2,25}\s+(?:applicants|candidates)\b/.test(plain)) {
    return !/\bonly\b/.test(plain);
  }
  if (/^\s*(?:[a-z]{2,20})\s+(?:applicants|candidates)\s+(?:must|need|should|are\s+required)\b/.test(plain)) {
    return !/\bonly\b/.test(plain);
  }
  if (/^[A-Z]{2,3}\s+(?:applicants|candidates)\s+(?:must|need|should|are\s+required)\b/.test(sentence)) {
    return !/\bonly\b/.test(plain);
  }
  return false;
}

export function hasNegatedNeed(plain, anchorStart, anchorEnd, afterPlaceOffset, tokens = null, phraseStartIdx = null, hasParsedPlaceAfter = false) {
  const phraseStart = tokens && phraseStartIdx !== null && phraseStartIdx < tokens.length
    ? Math.min(anchorStart, tokens[phraseStartIdx].start)
    : anchorStart;
  const winStart = Math.max(0, phraseStart - 60);
  const before = plain.slice(winStart, phraseStart);
  let clauseStart = winStart;
  NEGATION_CLAUSE_BREAK_RE.lastIndex = 0;
  for (const bm of before.matchAll(NEGATION_CLAUSE_BREAK_RE)) {
    clauseStart = winStart + bm.index + bm[0].length;
  }
  const upToAnchorEnd = plain.slice(clauseStart, anchorEnd);
  const beforeMatch = NEGATED_NEED_BEFORE_RE.exec(upToAnchorEnd);
  if (beforeMatch) {
    const matchEnd = clauseStart + beforeMatch.index + beforeMatch[0].length;
    const gap = matchEnd < phraseStart ? plain.slice(matchEnd, phraseStart) : '';
    const anchorHeadBlocked = matchEnd <= anchorStart && GOVERNING_REQ_RE.test(plain.slice(anchorStart, anchorEnd));
    const afterText = afterPlaceOffset !== null ? plain.slice(afterPlaceOffset) : '';
    const explicitPosAfter = /^[^,;.!?]{0,40}\b(?:required|needed|necessary|mandatory|essential|bat\s+buoc|can\s+thiet)\b/.test(afterText.replace(/\([^)]*\)/g, ' '))
      && !(hasParsedPlaceAfter ? NEGATED_NEED_ADJACENT_AFTER_RE : NEGATED_NEED_AFTER_RE).test(afterText);
    if (!NEGATION_GAP_BLOCK_RE.test(gap) && !anchorHeadBlocked && !explicitPosAfter) {
      return true;
    }
  }
  if (tokens && phraseStartIdx !== null) {
    let idx = phraseStartIdx - 1;
    let skipped = 0;
    while (idx >= 0 && skipped < 2 && !tokens[idx].isPunct && NO_SKIP_FILLERS.has(tokens[idx].lower)) {
      idx -= 1;
      skipped += 1;
    }
    if (idx >= 0 && !tokens[idx].isPunct && tokens[idx].lower === 'no') {
      const after = afterPlaceOffset !== null ? plain.slice(afterPlaceOffset) : '';
      if (ADJACENT_NO_REQ_AFTER_RE.test(after)) {
        const localEnd = plain.slice(tokens[idx].start).search(/[,;]/);
        const localClause = localEnd >= 0 ? plain.slice(tokens[idx].start, tokens[idx].start + localEnd) : plain.slice(tokens[idx].start);
        if (!EXCLUSION_RE.test(localClause)) return true;
      }
    }
  }
  if (afterPlaceOffset !== null) {
    const after = plain.slice(afterPlaceOffset);
    if ((hasParsedPlaceAfter ? NEGATED_NEED_ADJACENT_AFTER_RE : NEGATED_NEED_AFTER_RE).test(after)) return true;
  }
  return false;
}

export function hasHelpBefore(plain, anchorStart) {
  const before = plain.slice(0, anchorStart);
  if (/\b(?:unable|cannot|can't)\s+to\s+(?:help|assist|support)\b/.test(before)) return false;
  return /\b(?:help|assist|support)\b(?:\s+\w+){0,3}\s+(?:you|candidates|applicants|employees|to)?\b|\b(?:obtain|arrange|secure|ho\s+tro|giup|tai\s+tro)\b|\bverify\s+identity\b/.test(before);
}

function hasGovWordForAnchor(plain, sentence, anchorStart, afterPlaceOffset, tokens, consumedFrom) {
  const winStart = Math.max(0, anchorStart - 60);
  const before = plain.slice(winStart, anchorStart);
  const noCommaBefore = before.slice(before.lastIndexOf(',') + 1);
  if (/\b(?:must|required\s+to|needs?\s+to|have\s+to|has\s+to|should|phai|bat\s+buoc|yeu\s+cau|can\s+phai|can\s+co|da\s+co|co\s+san|chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|chi\s+ap\s+dung\s+cho|chi)\b/.test(noCommaBefore)) {
    return { gov: true, onlyStart: false };
  }
  if (afterPlaceOffset !== null) {
    const after = plain.slice(afterPlaceOffset);
    if (/^\s*\(\s*(?:must(?:\s+have)?|required|mandatory|essential|necessary|a\s+must)\s*\)/.test(after)) {
      return { gov: true, onlyStart: false };
    }
    const outsideParens = after.replace(/\([^)]*\)/g, ' ');
    if (/^[^,;.!?]{0,60}\b(?:required|essential|mandatory|necessary|a\s+must|must\s+have|must(?=\s*(?:[,;.!?\-–—/)]|$))|bat\s+buoc|can\s+thiet)\b/.test(outsideParens) && !NEGATED_NEED_AFTER_RE.test(outsideParens)) {
      return { gov: true, onlyStart: false };
    }
  }
  if (/(?<!\bnot\s)\bonly\b/.test(plain)) {
    return { gov: true, onlyStart: false };
  }
  if (EXCLUSION_RE.test(plain)) {
    return { gov: true, onlyStart: false };
  }
  const prefixTokens = tokens.slice(0, consumedFrom);
  if (prefixTokens.length <= 4 && prefixTokens.every((t) => !t.isPunct && START_FILLERS.has(t.lower))) {
    return { gov: false, onlyStart: true };
  }
  return { gov: false, onlyStart: false };
}

function isNonEmploymentVisaSentence(plain) {
  const hasExplicitWorkSponsor = /\b(?:work\s+visa|work\s+permit|work\s+pass(?:es)?|employment\s+pass(?:es)?|s\s+pass(?:es)?|tech\s+pass(?:es)?|blue\s+cards?|skilled\s+worker\s+visas?|(?:tss|482)\s+visas?|immigration|employment|h-?1b|giay\s+phep\s+lao\s+dong|bao\s+lanh)\b/.test(plain);
  if (hasExplicitWorkSponsor) return false;
  const hasPaymentVisa = /\bvisa\s+(?:card|cards|debit|credit|payment|payments|fee|fees|billing|checkout|integration|api|gateway)\b|\b(?:mastercard|napas|amex|jcb|paypal|stripe|vnpay|momo|zalopay|credit|debit|payment|thanh\s+toan|the|cong\s+thanh\s+toan)\b[^.!;?\n]{0,30}\bvisa\b|\bvisa\b[^.!;?\n]{0,30}\b(?:mastercard|napas|amex|jcb|paypal|stripe|vnpay|momo|zalopay|credit|debit|card|cards|thanh\s+toan)\b/.test(plain);
  const hasTravelVisa = /\b(?:travel|tourist|visitor|business\s+trip|company\s+trip|trips?|conference|vacation|holiday|du\s+lich|cong\s+tac)\b[^.!;?\n]{0,30}\b(?:visa|visas|thi\s+thuc)\b|\b(?:visa|visas|thi\s+thuc)\b[^.!;?\n]{0,30}\b(?:trips?|travel|tourist|company\s+trip|business\s+trip|du\s+lich|cong\s+tac)\b/.test(plain);
  return hasPaymentVisa || hasTravelVisa;
}

const SPONSOR_PERMIT_SOURCE = '(?:visas?|work\\s+permits?|work\\s+pass(?:es)?|employment\\s+pass(?:es)?|s\\s+pass(?:es)?|tech\\s+pass(?:es)?|blue\\s+cards?|skilled\\s+worker\\s+visas?|(?:tss|482)\\s+visas?|h-?1b)';
const SPONSOR_CLAUSE_VERB_RE = /\b(?:requires?|needs?|must|will|can|cannot|can't|unable|do|does|did|don't|doesn't|didn't|is|are|was|were|be|have|has|had|offer(?:s|ed|ing)?|provid(?:e[sd]?|ing)|sponsor(?:s|ed|ing)?|consider(?:s|ed|ing)?|accept(?:s|ed|ing)?|apply|available)\b/;
const SPONSOR_COMMA_RIGHT_START_RE = /^(?:but|however|yet|though|although|while|whereas|instead|unless|except|no|not|never|without|neither)\b/;
const SPONSOR_AND_RIGHT_RE = /^(?:(?:not|no|never|without)\b|(?:this|the|it|they|we|you|applicants|candidates|role|position|job|vacancy)\b[^,]{0,30}\b(?:requires?|needs?|must|will|can|cannot|can't|do|does|don't|doesn't|is|are|offer(?:s|ed|ing)?|provid(?:e[sd]?|ing)|sponsor(?:s|ed|ing)?)\b|(?:requires?|needs?|must|will|can|cannot|can't|do|does|don't|doesn't|is|are|offer(?:s|ed|ing)?|provid(?:e[sd]?|ing)|sponsor(?:s|ed|ing)?)\b)/;

function splitSponsorshipClauses(sentence, plain) {
  const sepRe = /\s[-\u2013\u2014]\s|,\s*|\b(?:but|however|yet|though|although|while|whereas|instead|unless|except|and)\b/g;
  const clauses = [];
  let start = 0;
  for (const m of plain.matchAll(sepRe)) {
    const sep = m[0].trim();
    const right = plain.slice(m.index + m[0].length).trimStart();
    if (sep === ',' && !SPONSOR_COMMA_RIGHT_START_RE.test(right) && !SPONSOR_CLAUSE_VERB_RE.test(right)) continue;
    if (sep === 'and' && !SPONSOR_AND_RIGHT_RE.test(right)) continue;
    const rawPart = sentence.slice(start, m.index).trim();
    const plainPart = plain.slice(start, m.index).trim();
    if (plainPart) clauses.push({ raw: rawPart, plain: plainPart });
    start = m.index + m[0].length;
  }
  const rawTail = sentence.slice(start).trim();
  const plainTail = plain.slice(start).trim();
  if (plainTail) clauses.push({ raw: rawTail, plain: plainTail });
  return clauses.length > 0 ? clauses : [{ raw: sentence, plain }];
}

function extractClauseSponsorshipStatements(sentence, plain, { isQuestion, hasConditionalWord }) {
  if (isNonEmploymentVisaSentence(plain)) return [];
  const hasEventSponsorOnly = /\b(?:event|events|brand|brands|project|projects|sports?|community|conference|conferences|charity|podcast)\s+sponsorship\b|\bsponsorship\s+(?:of|for)\s+(?:an?\s+|the\s+)?(?:event|events|brand|brands|project|projects|sports?|community|conference|conferences|charity|podcast)\b/.test(plain);
  const hasEpSponsor = /\b(?:[Ss]ponsor|SPONSOR)(?:s|ed|ing|ship)?\b[^.!;?\n]{0,25}\bEP\b|\bEP\b[^.!;?\n]{0,25}\b(?:[Ss]ponsor|SPONSOR)(?:s|ed|ing|ship)?\b/.test(sentence);
  const hasTopic = new RegExp(`\\b(?:visa|work\\s+permit|work\\s+pass|employment\\s+pass|s\\s+pass|tech\\s+pass|blue\\s+card|skilled\\s+worker\\s+visa|(?:tss|482)\\s+visa|immigration|employment|h-?1b)\\s+sponsor(?:ship|s|ed|ing)?\\b|\\b${SPONSOR_PERMIT_SOURCE}\\s+(?:support|assistance)\\b|\\bsponsor(?:s|ed|ing)?\\b[^.!;?\\n]{0,40}\\b${SPONSOR_PERMIT_SOURCE}\\b|\\b(?:bao\\s+lanh|ho\\s+tro|tai\\s+tro|xin)\\b(?:\\s+\\w+){0,3}\\s+(?:visa|thi\\s+thuc|giay\\s+phep\\s+lao\\s+dong)\\b`).test(plain)
    || hasEpSponsor
    || (!hasEventSponsorOnly && /\bsponsorship\b/.test(plain) && /\b(?:requir(?:e\w*|ing)|need\w*|provid(?:e\w*|ing)|offer\w*|available|unable|without|now\s+or\s+in\s+the\s+future)\b/.test(plain));
  if (!hasTopic) return [];

  const hasRefusalVerb = /\b(?:not\s+(?:available|offered|provided|possible)|cannot\s+(?:provide|offer|sponsor)|unable\s+to\s+(?:provide|offer|sponsor)|do\s+not\s+sponsor|don't\s+sponsor|no\s+(?:visa\s+)?sponsorship\s+(?:is\s+)?(?:available|offered|provided))\b/.test(plain);
  if (
    !hasRefusalVerb
    && (
      /\b(?:this|the)\s+(?:role|position|job|vacancy)\s+(?:does\s+not|doesn't|will\s+not|won't)\s+(?:require|need)\b/.test(plain)
      || /\b(?:(?:work\s+)?visa\s+)?sponsorship\s+(?:(?:is|are|will\s+be)\s+)?not\s+(?:required|needed|necessary)\b/.test(plain)
      || /\bno\s+(?:(?:work\s+)?visa\s+)?sponsorship\s+(?:(?:is|will\s+be)\s+)?(?:required|needed|necessary)\b/.test(plain)
      || /\bno\s+need\s+(?:for\s+)?(?:(?:work\s+)?visa\s+)?sponsorship\b/.test(plain)
    )
  ) {
    return [];
  }

  if (/\b(?:no|not|cannot|unable|without|never|khong)\b|n't\b/.test(plain)) {
    return [{ kind: 'sponsorship-refused', strong: false, countries: [], regions: [], unreadPlaces: [] }];
  }

  if (
    !isQuestion
    && !hasConditionalWord
    && !/\b(?:candidates|applicants)\s+who\s+(?:require|need)\b/.test(plain)
    && (
      /\b(?:role|position|job|vacancy)\s+(?:requires?|needs?)\b|\b(?:applicants|candidates|you)\s+(?:will|must)\s+(?:require|need)\b|\b(?:visa\s+)?sponsorship\s+is\s+required\b|\b(?:ung\s+vien|vi\s+tri|cong\s+viec)\s+(?:can|phai)(?:\s+duoc)?\s+(?:bao\s+lanh|xin\s+(?:visa|thi\s+thuc))\b/.test(plain)
      || /(?:^|[,:-]\s*)(?:requires|needs)\s+(?:(?:work\s+)?visa|work\s+permit|work\s+pass|employment\s+pass|s\s+pass|tech\s+pass|blue\s+card|skilled\s+worker\s+visa|(?:tss|482)\s+visa|h-?1b|immigration|employment)?\s*sponsorship\b/.test(plain)
    )
  ) {
    return [{ kind: 'needs-sponsorship', strong: true, countries: [], regions: [], unreadPlaces: [] }];
  }

  return [{ kind: 'sponsorship-mentioned', strong: false, countries: [], regions: [], unreadPlaces: [] }];
}

function extractSponsorshipStatements(sentence, plain, opts) {
  const out = [];
  for (const clause of splitSponsorshipClauses(sentence, plain)) {
    out.push(...extractClauseSponsorshipStatements(clause.raw, clause.plain, opts));
  }
  return out;
}

function tryOnlyPlaceStatement(sentence, plain, tokens, { isVietnamese, isQuestion, hasConditionalWord, hasSubgroup, hasOptionalWord }) {
  if (isQuestion || hasConditionalWord || hasSubgroup || hasOptionalWord) return null;
  if (!/\bonly\b/.test(plain) || /\bnot\s+only\b/.test(plain) || EXCLUSION_RE.test(plain)) return null;
  if (NEGATED_NEED_BEFORE_RE.test(plain)) return null;

  const onlyTokens = tokens.flatMap((t) => {
    const basedMatch = !t.isPunct ? /^(.+)-based$/i.exec(t.text) : null;
    if (basedMatch) {
      return [
        { text: basedMatch[1], lower: basedMatch[1].toLowerCase(), start: t.start, end: t.start + basedMatch[1].length, isPunct: false },
        { text: 'based', lower: 'based', start: t.start + basedMatch[1].length + 1, end: t.end, isPunct: false },
      ];
    }
    return [t];
  });

  for (let idx = 0; idx < onlyTokens.length; idx += 1) {
    if (onlyTokens[idx].isPunct || onlyTokens[idx].lower !== 'only') continue;

    let fwdStart = idx + 1;
    while (fwdStart < onlyTokens.length && !onlyTokens[fwdStart].isPunct && ONLY_FILLER_WORDS.has(onlyTokens[fwdStart].lower)) {
      fwdStart += 1;
    }
    if (fwdStart < onlyTokens.length) {
      const fwd = readPlaceListForward(onlyTokens, fwdStart, sentence, { isVietnamese });
      if (!fwd.isTimeZone && (fwd.countries.length > 0 || fwd.regions.length > 0)) {
        const restOk = onlyTokens.every((t, ti) => t.isPunct || ti === idx || (ti >= fwdStart && ti < fwd.consumedTo) || ONLY_FILLER_WORDS.has(t.lower));
        if (restOk) {
          return {
            kind: 'place',
            strong: !fwd.orRelocate,
            countries: fwd.countries,
            regions: fwd.regions,
            unreadPlaces: [],
          };
        }
      }
    }

    let bwdEnd = idx;
    while (bwdEnd > 0 && !onlyTokens[bwdEnd - 1].isPunct && ONLY_FILLER_WORDS.has(onlyTokens[bwdEnd - 1].lower)) {
      bwdEnd -= 1;
    }
    if (bwdEnd > 0) {
      const bwd = readPlaceListBackward(onlyTokens, bwdEnd, { isVietnamese });
      if (bwd.countries.length > 0 || bwd.regions.length > 0) {
        const restOk = onlyTokens.every((t, ti) => t.isPunct || ti === idx || (ti >= bwd.consumedFrom && ti < bwdEnd) || ONLY_FILLER_WORDS.has(t.lower));
        if (restOk) {
          return {
            kind: 'place',
            strong: true,
            countries: bwd.countries,
            regions: bwd.regions,
            unreadPlaces: [],
          };
        }
      }
    }
  }
  return null;
}

function parseSentence(sentence) {
  const plain = sentence.toLowerCase();
  if (EO_RE.test(plain)) return [];

  const isVietnamese = VI_SENTENCE_RE.test(plain);
  const isQuestion = /\?\s*$/.test(sentence);
  const hasOnlyApplyIf = ONLY_APPLY_IF_RE.test(plain);
  const hasConditionalWord = /\b(?:if|neu|where\s+applicable)\b/.test(plain) && !hasOnlyApplyIf;
  const hasSubgroup = hasSubgroupCondition(plain, sentence);
  const hasOptionalWord = OPTIONAL_WORD_RE.test(plain);

  const out = [];
  out.push(...extractSponsorshipStatements(sentence, plain, { isQuestion, hasConditionalWord }));

  const tokens = tokenizeSentence(sentence);
  let hasPlaceOrUnnamedInSentence = false;

  for (const [re, baseStrong] of [
    [LIVING_STRONG_RE, true],
    [LIVING_PHRASE_STRONG_RE, true],
    [LIVING_WEAK_RE, false],
  ]) {
    re.lastIndex = 0;
    for (const m of sentence.matchAll(re)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
      const fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
      if (fwd.isTimeZone) continue;
      if (hasNegatedNeed(plain, anchorStart, anchorEnd, fwd.lastPlaceEnd ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null)) continue;
      if (hasOptionalWord && !GOVERNING_REQ_RE.test(plain.slice(Math.max(0, anchorStart - 40), anchorEnd))) continue;

      let strong = baseStrong;
      if (isQuestion || hasConditionalWord || hasSubgroup || hasHelpBefore(plain, anchorStart) || fwd.orRelocate) {
        strong = false;
      }

      if (fwd.special === 'self') {
        out.push({ kind: 'self', strong, countries: [], regions: [], unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
      } else if (fwd.special === 'unnamed' || (fwd.unreadPlaces.length > 0 && fwd.countries.length === 0 && fwd.regions.length === 0)) {
        out.push({ kind: 'unnamed', strong, countries: [], regions: [], unreadPlaces: fwd.unreadPlaces });
        hasPlaceOrUnnamedInSentence = true;
      } else if (fwd.countries.length > 0 || fwd.regions.length > 0) {
        out.push({ kind: 'place', strong, countries: fwd.countries, regions: fwd.regions, unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
      }
    }
  }

  const BARE_LIVING_PLACE_RE = /\b(?:based|located|live|living|reside|residing)\s+(?:in|within|from)\b/gi;
  BARE_LIVING_PLACE_RE.lastIndex = 0;
  for (const m of sentence.matchAll(BARE_LIVING_PLACE_RE)) {
    const anchorStart = m.index;
    const anchorEnd = anchorStart + m[0].length;
    const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
    const fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
    if (fwd.isTimeZone || fwd.lastPlaceEnd === null) continue;
    if (hasNegatedNeed(plain, anchorStart, anchorEnd, fwd.lastPlaceEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), true)) continue;
    const afterPlace = plain.slice(fwd.lastPlaceEnd);
    const hasTrailingOnly = /^\s*(?:,\s*)?only\b/.test(afterPlace);
    const hasTrailingBracketReq = /^\s*\(\s*(?:must\s+have|required|mandatory|essential|a\s+must)\s*\)/.test(afterPlace);
    if (!hasTrailingOnly && !hasTrailingBracketReq) continue;
    let strong = true;
    if (isQuestion || hasConditionalWord || hasSubgroup || hasHelpBefore(plain, anchorStart) || fwd.orRelocate) {
      strong = false;
    }
    if (fwd.countries.length > 0 || fwd.regions.length > 0) {
      out.push({ kind: 'place', strong, countries: fwd.countries, regions: fwd.regions, unreadPlaces: [] });
      hasPlaceOrUnnamedInSentence = true;
    }
  }

  LIVING_PRE_BASED_STRONG_RE.lastIndex = 0;
  for (const m of sentence.matchAll(LIVING_PRE_BASED_STRONG_RE)) {
    const anchorStart = m.index;
    const anchorEnd = anchorStart + m[0].length;
    const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
    const expandedTokens = tokens.slice(fwdIdx).flatMap((t) => {
      const basedMatch = !t.isPunct ? /^(.+)-based$/i.exec(t.text) : null;
      if (basedMatch) {
        return [
          { text: basedMatch[1], lower: basedMatch[1].toLowerCase(), start: t.start, end: t.start + basedMatch[1].length, isPunct: false },
          { text: 'based', lower: 'based', start: t.start + basedMatch[1].length + 1, end: t.end, isPunct: false },
        ];
      }
      return [t];
    });
    const fwd = readPlaceListForward(expandedTokens, 0, sentence, { isVietnamese });
    if (fwd.isTimeZone) continue;
    if (hasNegatedNeed(plain, anchorStart, anchorEnd, fwd.lastPlaceEnd ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null)) continue;
    let strong = true;
    if (isQuestion || hasConditionalWord || hasSubgroup || hasHelpBefore(plain, anchorStart) || fwd.orRelocate) {
      strong = false;
    }
    if (fwd.countries.length > 0 || fwd.regions.length > 0) {
      out.push({ kind: 'place', strong, countries: fwd.countries, regions: fwd.regions, unreadPlaces: [] });
      hasPlaceOrUnnamedInSentence = true;
    }
  }

  const coveredRanges = [];
  for (const spec of RTW_ANCHOR_SPECS) {
    spec.re.lastIndex = 0;
    for (const m of sentence.matchAll(spec.re)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      if (coveredRanges.some(([s, e]) => anchorStart >= s && anchorEnd <= e)) continue;
      coveredRanges.push([anchorStart, anchorEnd]);

      if (hasOptionalWord && !GOVERNING_REQ_RE.test(plain) && !EXCLUSION_RE.test(plain)) continue;

      const bwdEnd = tokenIndexEndingAtOrBefore(tokens, anchorStart);
      const bwd = readPlaceListBackward(tokens, bwdEnd, { isVietnamese });

      const afterAnchor = sentence.slice(anchorEnd);
      const prepMatch = /^\s*(?:(?:holders?|status)\s+)?(?:in|within|for|of|from|:)\b\s*/i.exec(afterAnchor)
        ?? /^\s*:\s*/.exec(afterAnchor);
      let fwd = { special: null, countries: [], regions: [], unreadPlaces: [], consumedTo: 0, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
      if (prepMatch) {
        const fwdStartChar = anchorEnd + prepMatch[0].length;
        const fwdIdx = tokenIndexAtOrAfter(tokens, fwdStartChar);
        fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
        if (fwd.isTimeZone) continue;
      }
      if (!fwd.special && fwd.countries.length === 0 && fwd.regions.length === 0 && fwd.unreadPlaces.length === 0) {
        const delayedPrep = /^\s*[^,;.!?]{1,40}?\b(?:in|within)\s+/i.exec(afterAnchor);
        if (delayedPrep && !/\b(?:and|or|not)\b/i.test(delayedPrep[0])) {
          const fwdStartChar = anchorEnd + delayedPrep[0].length;
          const fwdIdx = tokenIndexAtOrAfter(tokens, fwdStartChar);
          const delayedFwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
          if (delayedFwd.isTimeZone) continue;
          if (delayedFwd.special || delayedFwd.countries.length > 0 || delayedFwd.regions.length > 0 || delayedFwd.unreadPlaces.length > 0) {
            fwd = delayedFwd;
          }
        }
      }

      if (hasNegatedNeed(plain, anchorStart, anchorEnd, fwd.lastPlaceEnd ?? anchorEnd, tokens, bwd.consumedFrom, fwd.lastPlaceEnd !== null)) continue;

      const { gov, onlyStart } = hasGovWordForAnchor(plain, sentence, anchorStart, fwd.lastPlaceEnd ?? anchorEnd, tokens, bwd.consumedFrom);
      const statusLabel = spec.group === 'status'
        && onlyStart
        && /^\s*(?:citizenship|nationality)\s*:/i.test(sentence)
        && (fwd.countries.length > 0 || fwd.regions.length > 0);
      if (spec.group === 'status' && !gov && !statusLabel) continue;
      let strong = spec.group === 'status' ? (gov || statusLabel) : (gov || onlyStart);

      if (isQuestion || hasConditionalWord || hasSubgroup || hasHelpBefore(plain, anchorStart) || fwd.orRelocate) {
        strong = false;
      }

      if (fwd.special === 'self') {
        out.push({ kind: 'self', strong, countries: [], regions: [], unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
        continue;
      }
      if (fwd.special === 'unnamed' || (fwd.unreadPlaces.length > 0 && fwd.countries.length === 0 && fwd.regions.length === 0 && bwd.countries.length === 0 && bwd.regions.length === 0)) {
        out.push({ kind: 'unnamed', strong, countries: [], regions: [], unreadPlaces: fwd.unreadPlaces });
        hasPlaceOrUnnamedInSentence = true;
        continue;
      }

      const countries = [...new Set([...bwd.countries, ...fwd.countries])].sort();
      const regions = [...new Set([...bwd.regions, ...fwd.regions])].sort();
      if (countries.length > 0 || regions.length > 0) {
        out.push({ kind: 'place', strong, countries, regions, unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
      } else if (spec.group === 'green-card' && (gov || onlyStart)) {
        out.push({ kind: 'place', strong, countries: ['US'], regions: [], unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
      } else if (spec.group !== 'soft-allow' && spec.group !== 'status' && strong) {
        out.push({ kind: 'unnamed', strong: true, countries: [], regions: [], unreadPlaces: [] });
        hasPlaceOrUnnamedInSentence = true;
      }
    }
  }

  const clearanceCoveredRanges = [];
  const clearanceLabel = CLEARANCE_LABEL_RE.test(sentence);
  for (const spec of CLEARANCE_SPECS) {
    spec.re.lastIndex = 0;
    for (const m of sentence.matchAll(spec.re)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      if (clearanceCoveredRanges.some(([s, e]) => anchorStart < e && anchorEnd > s)) continue;
      clearanceCoveredRanges.push([anchorStart, anchorEnd]);

      if (NON_SECURITY_CLEARANCE_BEFORE_RE.test(sentence.slice(0, anchorStart))) continue;

      const bwdEnd = tokenIndexEndingAtOrBefore(tokens, anchorStart);
      const bwd = readPlaceListBackward(tokens, bwdEnd, { isVietnamese });

      const afterAnchor = sentence.slice(anchorEnd);
      const prepMatch = /^\s*(?:(?:holders?|status)\s+)?(?:in|within|for|of|from|:)\b\s*/i.exec(afterAnchor)
        ?? /^\s*:\s*/.exec(afterAnchor);
      let fwd = { special: null, countries: [], regions: [], unreadPlaces: [], consumedTo: 0, lastPlaceEnd: null, orRelocate: false, isTimeZone: false };
      if (prepMatch) {
        const fwdStartChar = anchorEnd + prepMatch[0].length;
        const fwdIdx = tokenIndexAtOrAfter(tokens, fwdStartChar);
        fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
        if (fwd.isTimeZone) continue;
      }
      if (!fwd.special && fwd.countries.length === 0 && fwd.regions.length === 0 && fwd.unreadPlaces.length === 0) {
        const delayedPrep = /^\s*[^,;.!?]{1,40}?\b(?:in|within)\s+/i.exec(afterAnchor);
        if (delayedPrep && !/\b(?:and|or|not)\b/i.test(delayedPrep[0])) {
          const fwdStartChar = anchorEnd + delayedPrep[0].length;
          const fwdIdx = tokenIndexAtOrAfter(tokens, fwdStartChar);
          const delayedFwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
          if (delayedFwd.isTimeZone) continue;
          if (delayedFwd.special || delayedFwd.countries.length > 0 || delayedFwd.regions.length > 0 || delayedFwd.unreadPlaces.length > 0) {
            fwd = delayedFwd;
          }
        }
      }

      const afterOffset = fwd.lastPlaceEnd ?? anchorEnd;
      if (hasNegatedNeed(plain, anchorStart, anchorEnd, afterOffset, tokens, bwd.consumedFrom, fwd.lastPlaceEnd !== null)) continue;
      if (/^\s*:\s*(?:none|n\/a|not\s+(?:required|needed|necessary|applicable))\b/.test(plain.slice(anchorEnd))) continue;
      const beforeWin = plain.slice(Math.max(0, anchorStart - 40), anchorStart);
      if (/\bno\s+(?:[\w'-]+\s+){0,3}$/.test(beforeWin) && ADJACENT_NO_REQ_AFTER_RE.test(plain.slice(afterOffset))) continue;
      const beforeClauseShort = beforeWin.split(/[,;]/).at(-1);
      if (/\bwithout\b[^,;.!?]{0,30}$/.test(beforeClauseShort) && !EXCLUSION_RE.test(plain) && !/\b(?:cannot|can't|unable|not\s+eligible|ineligible)\b/.test(beforeClauseShort)) continue;

      const { gov: baseGov, onlyStart } = hasGovWordForAnchor(plain, sentence, anchorStart, afterOffset, tokens, bwd.consumedFrom);
      const beforeClause = plain.slice(Math.max(0, anchorStart - 60), anchorStart);
      const noCommaBefore = beforeClause.slice(beforeClause.lastIndexOf(',') + 1);
      const gov = baseGov || CLEARANCE_REQ_BEFORE_RE.test(noCommaBefore);
      const clearanceStart = onlyStart || clearanceLabel;

      if (spec.standalone && !CLEARANCE_STANDALONE_CUE_RE.test(plain) && !clearanceLabel) continue;
      if (!gov && !clearanceStart) continue;
      if (hasOptionalWord && !baseGov) continue;
      if (!gov && /^\s*(?:workflows?|tools?|software|platforms?|systems?|management|processes?|tracking)\b/i.test(afterAnchor)) continue;

      let strong = true;
      const beforeAnchor = plain.slice(0, anchorStart);
      const hasEmployerHelp = !/\b(?:unable\s+to|cannot|can't)\s+(?:help|assist|support)\b/.test(beforeAnchor)
        && /\b(?:help|assist|support)\b(?:\s+\w+){0,3}\s+(?:you|candidates|applicants|employees|to)?\b|\b(?:ho\s+tro|giup|tai\s+tro)\b/.test(beforeAnchor);
      if (isQuestion || hasConditionalWord || hasSubgroup || hasEmployerHelp || fwd.orRelocate) {
        strong = false;
      }

      const explicitCountries = [...new Set([...bwd.countries, ...fwd.countries])].sort();
      const explicitRegions = [...new Set([...bwd.regions, ...fwd.regions])].sort();
      const countries = explicitCountries.length > 0 || explicitRegions.length > 0
        ? explicitCountries
        : (spec.countries ? [...spec.countries] : []);
      const regions = explicitCountries.length > 0 || explicitRegions.length > 0
        ? explicitRegions
        : [];

      if (countries.length > 0 || regions.length > 0) {
        out.push({ kind: 'place', strong, countries, regions, unreadPlaces: [] });
      } else {
        out.push({ kind: 'security-clearance', strong, countries: [], regions: [], unreadPlaces: [] });
      }
      hasPlaceOrUnnamedInSentence = true;
    }
  }

  if (isVietnamese) {
    for (const [re, requireGov] of [
      [VI_LIVING_RE, false],
      [VI_NATIONAL_RE, false],
      [VI_RTW_PLACE_RE, true],
      [VI_DIRECT_PERMIT_RE, true],
    ]) {
      re.lastIndex = 0;
      for (const m of sentence.matchAll(re)) {
        if (/\b(?:visa|thi\s+thuc)\b/i.test(m[0]) && isNonEmploymentVisaSentence(plain)) continue;
        const anchorStart = m.index;
        const anchorEnd = anchorStart + m[0].length;
        const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
        const fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese: true });
        if (fwd.isTimeZone) continue;
        if (hasNegatedNeed(plain, anchorStart, anchorEnd, fwd.lastPlaceEnd ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null)) continue;

        const before = plain.slice(Math.max(0, anchorStart - 60), anchorStart);
        const noCommaBefore = before.slice(before.lastIndexOf(',') + 1);
        const hasViGov = !requireGov
          || /\b(?:phai|bat\s+buoc|yeu\s+cau|can\s+phai|can\s+co|da\s+co|co\s+san|chi\s+tuyen|chi\s+nhan|chi\s+danh\s+cho|chi\s+ap\s+dung\s+cho|chi)\b/.test(noCommaBefore)
          || /\b(?:bat\s+buoc|can\s+thiet)\b/.test(plain.slice(fwd.lastPlaceEnd ?? anchorEnd));

        if (hasOptionalWord && !hasViGov) continue;
        if (requireGov && !hasViGov) {
          const prefixTokens = tokens.slice(0, tokenIndexEndingAtOrBefore(tokens, anchorStart));
          if (!(prefixTokens.length <= 2 && prefixTokens.every((t) => !t.isPunct && ['co', 'giu', 'ung', 'vien'].includes(t.lower)))) {
            continue;
          }
        }

        let strong = true;
        if (isQuestion || hasConditionalWord || hasSubgroup || hasHelpBefore(plain, anchorStart) || fwd.orRelocate) {
          strong = false;
        }

        if (fwd.special === 'self') {
          out.push({ kind: 'self', strong, countries: [], regions: [], unreadPlaces: [] });
          hasPlaceOrUnnamedInSentence = true;
        } else if (fwd.special === 'unnamed' || (fwd.unreadPlaces.length > 0 && fwd.countries.length === 0 && fwd.regions.length === 0)) {
          out.push({ kind: 'unnamed', strong, countries: [], regions: [], unreadPlaces: fwd.unreadPlaces });
          hasPlaceOrUnnamedInSentence = true;
        } else if (fwd.countries.length > 0 || fwd.regions.length > 0) {
          out.push({ kind: 'place', strong, countries: fwd.countries, regions: fwd.regions, unreadPlaces: [] });
          hasPlaceOrUnnamedInSentence = true;
        } else if (/\bthe\s+xanh\b/i.test(m[0])) {
          out.push({ kind: 'place', strong, countries: ['US'], regions: [], unreadPlaces: [] });
          hasPlaceOrUnnamedInSentence = true;
        }
      }
    }
  }

  if (!hasPlaceOrUnnamedInSentence) {
    const onlyStmt = tryOnlyPlaceStatement(sentence, plain, tokens, {
      isVietnamese,
      isQuestion,
      hasConditionalWord,
      hasSubgroup,
      hasOptionalWord,
    });
    if (onlyStmt) out.push(onlyStmt);
  }

  return out;
}

function parseStatements(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  for (const sentence of splitSentences(text)) {
    out.push(...parseSentence(sentence));
  }
  return out;
}

export function findWorkRightStatements(text) {
  return parseStatements(text).map(({ kind, strong, countries, regions }) => ({
    kind,
    strong,
    countries,
    regions,
  }));
}

function parseMetadataOnlySegments(line) {
  if (typeof line !== 'string' || !line.trim()) return [];
  const out = [];
  const normalized = stripAccentsKeepCase(line);
  for (const m of normalized.matchAll(/\(([^)]*\bonly\b[^)]*)\)|\[([^\]]*\bonly\b[^\]]*)\]/gi)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (!inner) continue;
    const tokens = tokenizeSentence(inner);
    const plain = inner.toLowerCase();
    const stmt = tryOnlyPlaceStatement(inner, plain, tokens, {
      isVietnamese: VI_SENTENCE_RE.test(plain),
      isQuestion: false,
      hasConditionalWord: false,
      hasSubgroup: false,
      hasOptionalWord: false,
    });
    if (stmt) out.push(stmt);
  }
  return out;
}

export function statementCoversOwn(stmt, own) {
  if (stmt.countries.some((c) => own.has(c))) return true;
  return stmt.regions.some((r) => {
    for (const c of own) {
      if (regionContainsCountry(r, c)) return true;
    }
    return false;
  });
}

const OPEN_LEAD_IN_RE = /\b(?:open\s+to|hiring|we\s+hire|looking\s+for|accepting\s+applications\s+from)\b(?:\s+(?:remote|qualified|talented|experienced|full-time|part-time|senior|junior|passionate|great|top|local|skilled)){0,4}\s+(?:candidates|applicants|people|developers?|engineers?|talent|contractors?|remote\s+workers?)\s+(?:(?:based|located|living|residing)\s+)?(?:in|from)\b/gi;
const OPEN_SUBJ_RE = /\b(?:candidates|applicants|contractors|people|talent|remote\s+workers?|engineers?|developers?)\s+(?:(?:based|located|living|residing)\s+)?(?:in|from)\b/gi;

function descriptionNamesOpenPlaces(description, own) {
  if (typeof description !== 'string' || !description.trim()) return false;
  for (const sentence of splitSentences(description)) {
    const plain = sentence.toLowerCase();
    if (EO_RE.test(plain)) continue;
    if (/\b(?:not\s+welcome|cannot\s+apply|can't\s+apply|may\s+not\s+apply|unable\s+to\s+apply|not\s+open\s+to|not\s+hiring|not\s+accepting|no\s+longer\s+hiring|unable\s+to\s+hire|cannot\s+hire|can't\s+hire)\b/.test(plain)) continue;
    const tokens = tokenizeSentence(sentence);
    const isVietnamese = VI_SENTENCE_RE.test(plain);

    OPEN_LEAD_IN_RE.lastIndex = 0;
    for (const m of sentence.matchAll(OPEN_LEAD_IN_RE)) {
      const fwdIdx = tokenIndexAtOrAfter(tokens, m.index + m[0].length);
      const fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
      if (fwd.countries.length === 0 && fwd.regions.length === 0) continue;
      if (statementCoversOwn({ countries: fwd.countries, regions: fwd.regions }, own)) return true;
    }

    OPEN_SUBJ_RE.lastIndex = 0;
    for (const m of sentence.matchAll(OPEN_SUBJ_RE)) {
      const fwdIdx = tokenIndexAtOrAfter(tokens, m.index + m[0].length);
      const fwd = readPlaceListForward(tokens, fwdIdx, sentence, { isVietnamese });
      if (fwd.countries.length === 0 && fwd.regions.length === 0) continue;
      const tail = plain.slice(fwd.lastPlaceEnd ?? (m.index + m[0].length));
      if (/^\s*(?:,\s*)?(?:are\s+)?(?:welcome|can\s+apply|may\s+apply|are\s+encouraged\s+to\s+apply)\b/.test(tail)) {
        if (statementCoversOwn({ countries: fwd.countries, regions: fwd.regions }, own)) return true;
      }
    }
  }
  return false;
}

const OPEN_ANYWHERE_PATTERNS = [
  /\b(?:work|live|based|located|remote(?:ly)?)\s+(?:from\s+)?anywhere\s+in\s+the\s+world\b/g,
  /\b(?:work|live|remote(?:ly)?)\s+from\s+anywhere\b(?!\s+(?:in|within|across|inside|throughout)\b)/g,
  /\b(?:candidates|applicants|people|hire|hiring|open\s+to)\b[^.!;?\n]{0,40}\b(?:worldwide|anywhere\s+in\s+the\s+world|(?:of|from)\s+any\s+country)\b/g,
  /\b(?:citizens|residents|nationals)\b[^.!;?\n]{0,30}\b(?:of|from)\s+any\s+country\b/g,
  /\b(?:applications?|applicants?|candidates?)\s+(?:are\s+)?(?:welcome|invited|encouraged)\s+(?:worldwide|globally|anywhere\s+in\s+the\s+world|(?:from\s+)?anywhere(?!\s+(?:in|within|across|inside|throughout)\b))/g,
  /\bopen\s+to\s+(?:(?:remote|qualified|talented|experienced|full-time|part-time|skilled)\s+){0,2}(?:candidates|applicants|people|engineers?|developers?|talent|contractors?|anyone)\s+(?:from\s+)?(?:anywhere\s+in\s+the\s+world|anywhere(?!\s+(?:in|within|across|inside|throughout)\b))/g,
  /\b(?:lam\s+viec\s+tu\s+bat\s+ky\s+dau|ung\s+vien\s+tren\s+toan\s+the\s+gioi)\b/g,
];

const OPEN_ANYWHERE_NEGATION_RE = /\b(?:not(?!\s+(?:only|just)\b)|no\s+longer|cannot|can't|aren't|isn't|won't|don't|doesn't|do\s+not|does\s+not|will\s+not|unable\s+to|never)\b/;

function descriptionSaysOpenAnywhere(description) {
  if (typeof description !== 'string' || !description.trim()) return false;
  for (const sentence of splitSentences(description)) {
    const plain = sentence.toLowerCase();
    if (EO_RE.test(plain) || /\?\s*$/.test(sentence)) continue;
    for (const re of OPEN_ANYWHERE_PATTERNS) {
      re.lastIndex = 0;
      for (const m of plain.matchAll(re)) {
        const lookbackStart = Math.max(0, m.index - 35);
        const leadIn = plain.slice(lookbackStart, m.index);
        const sepIdx = Math.max(leadIn.lastIndexOf(','), leadIn.lastIndexOf(';'), leadIn.lastIndexOf(':'), leadIn.lastIndexOf(' - '));
        const localLeadIn = sepIdx >= 0 ? leadIn.slice(sepIdx + 1) : leadIn;
        if (OPEN_ANYWHERE_NEGATION_RE.test(localLeadIn) || OPEN_ANYWHERE_NEGATION_RE.test(m[0])) continue;
        return true;
      }
    }
  }
  return false;
}

function resolveUnreadFromJobLocation(statements, jobLocation) {
  const loc = typeof jobLocation === 'string' ? jobLocation : '';
  if (!loc.trim()) return statements;
  const locCountries = resolvePlaceCountries(loc);
  if (locCountries.length !== 1) return statements;
  const locFolded = foldForMatch(loc);
  return statements.map((stmt) => {
    if (stmt.kind !== 'unnamed' || !stmt.unreadPlaces || stmt.unreadPlaces.length === 0) return stmt;
    const allAppear = stmt.unreadPlaces.every((place) => {
      const pf = foldForMatch(place);
      return pf && locFolded.includes(pf);
    });
    if (!allAppear) return stmt;
    return { kind: 'place', strong: stmt.strong, countries: [locCountries[0]], regions: [], unreadPlaces: [] };
  });
}

export function evaluateWorkRights({ job = {}, description = null, allowedCountries = [] } = {}) {
  const own = new Set(
    (Array.isArray(allowedCountries) ? allowedCountries : [])
      .filter((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c.trim()))
      .map((c) => c.trim().toUpperCase()),
  );
  if (own.size === 0) {
    return { status: 'pass', cause: null, countries: [], regions: [] };
  }

  const lines = [];
  if (typeof job?.title === 'string' && job.title.trim()) lines.push(job.title.trim());
  const loc = typeof job?.location === 'string' ? job.location.trim() : '';
  if (loc && /\b(?:only|within)\b/i.test(loc)) lines.push(loc);
  if (typeof description === 'string' && description.trim()) lines.push(description);

  let statements = parseStatements(lines.join('\n'));
  if (typeof job?.title === 'string' && job.title.trim()) {
    const titleStmts = parseMetadataOnlySegments(job.title);
    if (titleStmts.length > 0 && !statements.some((s) => s.kind === 'place' && s.strong)) {
      statements.push(...titleStmts);
    }
  }
  if (loc && /\b(?:only|within)\b/i.test(loc)) {
    const locStmts = parseMetadataOnlySegments(loc);
    if (locStmts.length > 0 && !statements.some((s) => s.kind === 'place' && s.strong)) {
      statements.push(...locStmts);
    }
  }

  statements = resolveUnreadFromJobLocation(statements, loc);

  const locCountries = resolvePlaceCountries(loc);
  if (locCountries.length === 1) {
    statements = statements.map((stmt) => (stmt.kind === 'security-clearance'
      ? { kind: 'place', strong: stmt.strong, countries: [locCountries[0]], regions: [], unreadPlaces: [] }
      : stmt));
  }
  const descCues = extractDescriptionCountryCues(description);
  const namedOpen = locCountries.some((c) => own.has(c))
    || (job?.countryRule === 'confirmed' && typeof job?.countryRuleTarget === 'string' && own.has(job.countryRuleTarget.trim().toUpperCase()))
    || descCues.eligibleCountries.some((c) => own.has(c))
    || statements.some((s) => s.kind === 'place' && statementCoversOwn(s, own))
    || statements.some((s) => s.kind === 'self')
    || descriptionNamesOpenPlaces(description, own)
    || descriptionSaysOpenAnywhere(description);

  const locParsed = parseLocation(loc);
  const vagueOpen = namedOpen || (locParsed.isWorldwide && locParsed.countries.length === 0);

  const strongUnmetPlaces = statements.filter((s) => s.kind === 'place' && s.strong && !statementCoversOwn(s, own));
  if (strongUnmetPlaces.length > 0) {
    const countries = [...new Set(strongUnmetPlaces.flatMap((s) => s.countries))].sort();
    const regions = [...new Set(strongUnmetPlaces.flatMap((s) => s.regions))].sort();
    return {
      status: namedOpen ? 'unknown' : 'fail',
      cause: namedOpen ? 'conflict' : 'place',
      countries,
      regions,
    };
  }

  if (statements.some((s) => s.kind === 'needs-sponsorship')) {
    return {
      status: namedOpen ? 'unknown' : 'fail',
      cause: namedOpen ? 'conflict' : 'needs-sponsorship',
      countries: [],
      regions: [],
    };
  }

  if (statements.some((s) => s.kind === 'security-clearance' && s.strong)) {
    return {
      status: namedOpen ? 'unknown' : 'fail',
      cause: 'security-clearance',
      countries: [],
      regions: [],
    };
  }

  if (!vagueOpen) {
    const weakUnmetPlaces = statements.filter((s) => s.kind === 'place' && !s.strong && !statementCoversOwn(s, own));
    if (weakUnmetPlaces.length > 0) {
      return {
        status: 'unknown',
        cause: 'weak-place',
        countries: [...new Set(weakUnmetPlaces.flatMap((s) => s.countries))].sort(),
        regions: [...new Set(weakUnmetPlaces.flatMap((s) => s.regions))].sort(),
      };
    }
    if (statements.some((s) => s.kind === 'security-clearance' && !s.strong)) {
      return { status: 'unknown', cause: 'security-clearance', countries: [], regions: [] };
    }
    if (statements.some((s) => s.kind === 'unnamed')) {
      return { status: 'unknown', cause: 'unnamed', countries: [], regions: [] };
    }
    if (statements.some((s) => s.kind === 'sponsorship-refused')) {
      return { status: 'unknown', cause: 'sponsorship-refused', countries: [], regions: [] };
    }
    if (statements.some((s) => s.kind === 'sponsorship-mentioned')) {
      return { status: 'unknown', cause: 'sponsorship-mentioned', countries: [], regions: [] };
    }
  }

  return { status: 'pass', cause: null, countries: [], regions: [] };
}

export function requiresWorkElsewhere(text, country) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (typeof country !== 'string' || !country.trim()) return false;
  const code = country.trim().toUpperCase();
  const strongPlaces = findWorkRightStatements(text).filter((s) => s.kind === 'place' && s.strong);
  if (strongPlaces.length === 0) return false;
  return !strongPlaces.some((s) => s.countries.includes(code) || s.regions.some((r) => regionContainsCountry(r, code)));
}
