import { createHash } from 'node:crypto';
import { keywordText } from './ats.mjs';
import { CLIP_NOTE, findJob, readDescriptionText } from './descriptions.mjs';
import { MAX_PROFILE_TAGS } from './settings.mjs';
import { readDocument } from './store.mjs';

export const MAX_JOB_TAGS = 12;
export const MAX_BODY_FILL = 8;
export const MIN_BODY_COUNT = 2;

const CHE_PLURALS = new Set(['caches', 'niches']);
const PROTECTED_TOKENS = new Set(['redis', 'macos', 'status', 'analysis', 'basis', 'axis', 'thesis', 'campus']);

function singularizeToken(token) {
  if (token.length <= 3 || PROTECTED_TOKENS.has(token)) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ches') && token.length > 5) {
    return CHE_PLURALS.has(token) ? token.slice(0, -1) : token.slice(0, -2);
  }
  if (/(?:ss|sh|x|z)es$/.test(token) && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && !/(?:ss|us|os)$/.test(token)) return token.slice(0, -1);
  return token;
}

export function normalizeTag(tag) {
  const cleaned = keywordText(tag);
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .filter(Boolean)
    .map(singularizeToken)
    .join(' ');
}

export const TAG_VOCABULARY = Object.freeze([
  { tag: 'backend', kind: 'role', aliases: ['back end', 'back-end'] },
  { tag: 'frontend', kind: 'role', aliases: ['front end', 'front-end'] },
  { tag: 'full stack', kind: 'role', aliases: ['fullstack', 'full-stack'] },
  { tag: 'mobile', kind: 'role' },
  { tag: 'devops', kind: 'role', aliases: ['devsecops'] },
  { tag: 'sre', kind: 'role', aliases: ['site reliability'] },
  { tag: 'data engineering', kind: 'role', aliases: ['data engineer'] },
  { tag: 'data science', kind: 'role', aliases: ['data scientist'] },
  { tag: 'machine learning', kind: 'role', aliases: ['ml'] },
  { tag: 'qa', kind: 'role', aliases: ['quality assurance', 'sdet', 'test automation'] },
  { tag: 'security', kind: 'role', aliases: ['appsec', 'application security'] },
  { tag: 'python', kind: 'skill' },
  { tag: 'java', kind: 'skill' },
  { tag: 'javascript', kind: 'skill' },
  { tag: 'typescript', kind: 'skill' },
  { tag: 'go', kind: 'skill', bare: false, aliases: ['golang'], raw: [/\bGo\b(?!\s*-\s*to\b)(?!\s+(?:to|beyond|live|ahead|forward|above|through|over|into|out|back|away|off)\b)/] },
  { tag: 'rust', kind: 'skill', bare: false, raw: [/\bRust\b/] },
  { tag: 'ruby', kind: 'skill', bare: false, raw: [/\bRuby\b(?!\s+on\s+Rails)/] },
  { tag: 'kotlin', kind: 'skill' },
  { tag: 'scala', kind: 'skill' },
  { tag: 'swift', kind: 'skill', bare: false, raw: [/\bSwift\b(?!UI)(?!\s+(?:response|action|execution|delivery|resolution|decision|turnaround|progress)\b)/] },
  { tag: 'objective-c', kind: 'skill' },
  { tag: 'dart', kind: 'skill' },
  { tag: 'php', kind: 'skill' },
  { tag: 'elixir', kind: 'skill' },
  { tag: 'c', kind: 'skill', bare: false, raw: [/\bC(?=\s*\/\s*C\+\+)/, /\bC(?=,\s*C\+\+)/, /\bC(?=\s+(?:and|or)\s+C\+\+)/] },
  { tag: 'c++', kind: 'skill', aliases: ['cpp'] },
  { tag: 'c#', kind: 'skill', aliases: ['csharp'] },
  { tag: 'r', kind: 'skill', bare: false, raw: [/(?:^|[\s,(/])R(?=[\s,)/]|$)(?!\s*&)/] },
  { tag: 'sql', kind: 'skill', bare: false, raw: [/(?<!\bno\s)(?<!\bms\s)(?<!\bmicrosoft\s)\bsql\b(?!\s+server\b)/i] },
  { tag: 'react', kind: 'skill', bare: false, aliases: ['react.js', 'reactjs'], raw: [/\bReact\b(?!\s+(?:Native|to|quickly|fast|well|calmly|appropriately|effectively|immediately|promptly|positively|negatively|strongly|differently|accordingly)\b)/] },
  { tag: 'react native', kind: 'skill' },
  { tag: 'next.js', kind: 'skill', aliases: ['nextjs'] },
  { tag: 'vue', kind: 'skill', aliases: ['vue.js', 'vuejs'] },
  { tag: 'angular', kind: 'skill', aliases: ['angularjs'] },
  { tag: 'svelte', kind: 'skill' },
  { tag: 'redux', kind: 'skill' },
  { tag: 'html', kind: 'skill', aliases: ['html5'] },
  { tag: 'css', kind: 'skill', aliases: ['css3'] },
  { tag: 'tailwind', kind: 'skill', aliases: ['tailwind css', 'tailwindcss'] },
  { tag: 'graphql', kind: 'skill', aliases: ['gql'] },
  { tag: 'rest api', kind: 'skill', aliases: ['restful', 'restful api'] },
  { tag: 'grpc', kind: 'skill' },
  { tag: 'node.js', kind: 'skill', aliases: ['nodejs'], cvAliases: ['node'], raw: [/\bNode\b(?!s\b)/] },
  { tag: 'express', kind: 'skill', bare: false, aliases: ['express.js', 'expressjs'] },
  { tag: 'django', kind: 'skill' },
  { tag: 'flask', kind: 'skill' },
  { tag: 'fastapi', kind: 'skill' },
  { tag: 'ruby on rails', kind: 'skill', aliases: ['ror'], cvAliases: ['rails'], raw: [/\bRails\b/] },
  { tag: 'laravel', kind: 'skill' },
  { tag: 'spring', kind: 'skill', bare: false, raw: [/\bSpring\b(?!\s+(?:Boot|\d{4}|semester|break|term)\b)/] },
  { tag: 'spring boot', kind: 'skill' },
  { tag: '.net', kind: 'skill', bare: false, aliases: ['dotnet'], raw: [/(?:^|[^\w.])\.NET\b/] },
  { tag: 'ios', kind: 'skill' },
  { tag: 'android', kind: 'skill' },
  { tag: 'flutter', kind: 'skill' },
  { tag: 'swiftui', kind: 'skill' },
  { tag: 'jetpack compose', kind: 'skill', raw: [/(?:Kotlin|Android)[^.\n]{0,20}\bCompose\b/] },
  { tag: 'xcode', kind: 'skill' },
  { tag: 'postgresql', kind: 'skill', aliases: ['postgres'] },
  { tag: 'mysql', kind: 'skill' },
  { tag: 'sqlite', kind: 'skill' },
  { tag: 'sql server', kind: 'skill', aliases: ['mssql', 'ms sql', 'microsoft sql server'] },
  { tag: 'nosql', kind: 'skill', aliases: ['no sql'] },
  { tag: 'mongodb', kind: 'skill' },
  { tag: 'redis', kind: 'skill' },
  { tag: 'cassandra', kind: 'skill' },
  { tag: 'dynamodb', kind: 'skill' },
  { tag: 'elasticsearch', kind: 'skill' },
  { tag: 'kafka', kind: 'skill' },
  { tag: 'rabbitmq', kind: 'skill' },
  { tag: 'spark', kind: 'skill', bare: false, aliases: ['apache spark', 'pyspark'], raw: [/\bSpark\b/] },
  { tag: 'hadoop', kind: 'skill' },
  { tag: 'airflow', kind: 'skill' },
  { tag: 'dbt', kind: 'skill' },
  { tag: 'snowflake', kind: 'skill' },
  { tag: 'bigquery', kind: 'skill' },
  { tag: 'redshift', kind: 'skill' },
  { tag: 'databricks', kind: 'skill' },
  { tag: 'pandas', kind: 'skill' },
  { tag: 'numpy', kind: 'skill' },
  { tag: 'tableau', kind: 'skill' },
  { tag: 'looker', kind: 'skill' },
  { tag: 'pytorch', kind: 'skill' },
  { tag: 'tensorflow', kind: 'skill' },
  { tag: 'scikit-learn', kind: 'skill', aliases: ['sklearn'] },
  { tag: 'llm', kind: 'skill', aliases: ['large language model'] },
  { tag: 'rag', kind: 'skill', bare: false, aliases: ['retrieval augmented generation', 'retrieval-augmented generation'], raw: [/\bRAG\b/] },
  { tag: 'mcp', kind: 'skill', bare: false, aliases: ['model context protocol'], raw: [/\bMCP\b/] },
  { tag: 'langchain', kind: 'skill' },
  { tag: 'langgraph', kind: 'skill' },
  { tag: 'llamaindex', kind: 'skill', aliases: ['llama index'] },
  { tag: 'semantic kernel', kind: 'skill' },
  { tag: 'crewai', kind: 'skill', aliases: ['crew ai'] },
  { tag: 'autogen', kind: 'skill', aliases: ['auto gen'] },
  { tag: 'claude agent sdk', kind: 'skill' },
  { tag: 'nlp', kind: 'skill', aliases: ['natural language processing'] },
  { tag: 'computer vision', kind: 'skill' },
  { tag: 'aws', kind: 'skill', aliases: ['amazon web services'] },
  { tag: 'gcp', kind: 'skill', aliases: ['google cloud', 'google cloud platform'] },
  { tag: 'azure', kind: 'skill' },
  { tag: 'docker', kind: 'skill' },
  { tag: 'kubernetes', kind: 'skill', aliases: ['k8s'] },
  { tag: 'terraform', kind: 'skill' },
  { tag: 'ansible', kind: 'skill' },
  { tag: 'helm', kind: 'skill', bare: false, raw: [/\bHelm\b/] },
  { tag: 'jenkins', kind: 'skill' },
  { tag: 'github actions', kind: 'skill' },
  { tag: 'ci/cd', kind: 'skill', aliases: ['cicd'] },
  { tag: 'linux', kind: 'skill' },
  { tag: 'bash', kind: 'skill' },
  { tag: 'prometheus', kind: 'skill' },
  { tag: 'grafana', kind: 'skill' },
  { tag: 'jest', kind: 'skill' },
  { tag: 'cypress', kind: 'skill' },
  { tag: 'playwright', kind: 'skill' },
  { tag: 'selenium', kind: 'skill' },
  { tag: 'pytest', kind: 'skill' },
  { tag: 'junit', kind: 'skill' },
]);

const ALIAS_KEYS = new Map();
const TAG_KIND_BY_KEY = new Map();
const ENTRIES = TAG_VOCABULARY.map((entry) => {
  const canonical = normalizeTag(entry.tag);
  TAG_KIND_BY_KEY.set(canonical, entry.kind);
  for (const form of [entry.tag, ...(entry.aliases ?? []), ...(entry.cvAliases ?? [])]) {
    const key = normalizeTag(form);
    const known = ALIAS_KEYS.get(key);
    if (known !== undefined && known !== canonical) throw new Error(`Tag vocabulary form "${form}" belongs to two tags.`);
    ALIAS_KEYS.set(key, canonical);
  }
  const phrases = [...(entry.bare === false ? [] : [entry.tag]), ...(entry.aliases ?? [])].map(normalizeTag).filter(Boolean);
  const phraseWords = phrases.map((p) => p.split(' '));
  return { tag: entry.tag, kind: entry.kind, canonical, phrases, phraseWords, raw: entry.raw ?? [] };
});

export const TAG_DISPLAY_FORMS = Object.freeze(ENTRIES.map((entry) => entry.tag));

export function canonicalTagKey(tag) {
  const key = normalizeTag(tag);
  if (!key) return '';
  return ALIAS_KEYS.get(key) ?? key;
}

export function tagKind(tag) {
  return TAG_KIND_BY_KEY.get(canonicalTagKey(tag)) ?? 'skill';
}

export function isRoleTag(tag) {
  return tagKind(tag) === 'role';
}

export function foldDiacritics(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

const PREFERRED_HEADINGS = [
  /\b(?:preferred|nice[\s-]to[\s-]haves?|bonus|pluses|plus points|extra credit|desired|good to have|great if|would be a plus|not required|optional)\b/,
  /\bmay\s+also\s+have$/,
  /\b(?:uu tien|diem cong|loi the|ky nang uu tien|yeu cau uu tien|khong bat buoc|(?:se )?la mot loi the|la diem cong)\b/,
];
const REQUIREMENT_HEADINGS = [
  /\b(?:requirements?|qualifications?|must[\s-]haves?)\b/,
  /\brequired (?:skills?|qualifications?|experience)\b/,
  /\bminimum requirements?\b/,
  /\bwhat (?:you'?ll|you will|you) (?:need|bring|have)\b/,
  /\bwhat (?:you|we) (?:should have|require|value)\b/,
  /\bwhat we(?:'re| are) looking for\b/,
  /\bwho we(?:'re| are) looking for\b/,
  /\b(?:who you are|about you|ideal candidate)\b/,
  /\byou (?:have|bring|will have|might be|may be)\b|\byou'll (?:have|bring|need)\b/,
  /\b(?:skills|experience) (?:and|&) (?:experience|skills|qualifications)\b/,
  /\bskills you'?ll need\b/,
  /\b(?:technologies we use|our tech)\b/,
  /\b(?:tech(?:nology)?\s+stack|our\s+stack|the\s+stack)\b/,
  /^(?:(?:technical|core|key)\s+)?skills$/,
  /^(?:candidate\s+)?profile$/,
  /\b(?:you'?re|you are)\s+a\s+(?:great|good|strong)\s+fit\b|\bthis\s+(?:role|job)\s+is\s+for\s+you\b|\bwho\s+should\s+apply\b/,
  /\byour (?:experience|skills|background|profile)\b/,
  /\b(?:yeu cau(?: cong viec| ung vien| chuyen mon| ky nang| bat buoc| toi thieu| kinh nghiem)?|ky nang (?:yeu cau|bat buoc)|(?:ky nang|kinh nghiem) (?:va|&) (?:kinh nghiem|ky nang)|trinh do chuyen mon|dieu kien bat buoc|bat buoc|tieu chuan ung vien|ung vien ly tuong|ban can co|nhung gi ban can)\b/,
];
const STRICT_MUST_HAVE_HEADINGS = /\bmust[\s-]haves?\b|\brequired (?:skills?|qualifications?|experience)\b|\bminimum requirements?\b|\b(?:bat buoc|yeu cau bat buoc|ky nang bat buoc|yeu cau toi thieu|dieu kien bat buoc)\b/;
const MUST_HAVES_HEADING_RE = /\bmust[\s-]haves?\b|\b(?:bat buoc|yeu cau bat buoc|ky nang bat buoc)\b/;
const MANDATORY_LINE_CUE_RE = /\b(?:must\s+have|must[\s-]have|mandatory|required|bat\s+buoc|phai\s+co|toi\s+thieu|it\s+nhat|yeu\s+cau\s+bat\s+buoc)\b/i;
const PROFICIENCY_MUST_HAVE_RE = /\bthanh\s+thao\b|\bproficien(?:t|cy)\s+(?:in|with)\b|\bstrong\b[^.;,]{0,40}\b(?:proficien(?:t|cy)|skills?)\b/i;
const OPTIONAL_CUE_PART = 'not\\s+required|not\\s+necessary|no\\s+required|optional|preferred|nice[\\s-]+to[\\s-]+haves?|is\\s+a\\s+plus|would\\s+be\\s+a\\s+plus|bonus|helpful|beneficial|khong\\s+bat\\s+buoc|uu\\s+tien|diem\\s+cong|loi\\s+the|neu\\s+co';
const OPTIONAL_CUE_RE = new RegExp(`\\b(?:${OPTIONAL_CUE_PART})\\b`, 'i');
const EG_CUE_SRC = '(?:e\\.g\\.?(?=[\\s,:;)\\]"\'\\/]|$)|eg(?=\\.|,|:)|(?:for\\s+example|v[ií]\\s+d[uụ]|ch[aẳ]ng\\s+h[aạ]n)\\b)';
const EG_INNER_RE = new RegExp(`(?:^|[^\\p{L}\\p{N}])${EG_CUE_SRC}`, 'iu');
const SUCH_AS_CUE_RE = /(?:^|[^\p{L}\p{N}])such\s+as(?=\s|:|,|$)/iu;
const EXAMPLE_CUE_RE = new RegExp(`(?:^|[^\\p{L}\\p{N}])${EG_CUE_SRC}|\\b(?:or\\s+similar|such\\s+as|hoac\\s+tuong\\s+duong)\\b`, 'iu');
const OPTIONAL_OR_EXAMPLE_RE = new RegExp(`(?:(?:^|[^\\p{L}\\p{N}])${EG_CUE_SRC}|\\b(?:${OPTIONAL_CUE_PART}|or\\s+similar|such\\s+as|hoac\\s+tuong\\s+duong)\\b)`, 'iu');
const ANY_OF_CLAUSE_RE = /\b(?:at\s+least\s+one(?:\s+of)?|one\s+of(?:\s+the\s+following)?|any(?:\s+one)?\s+of|either|such\s+as|it\s+nhat\s+mot(?:\s+trong(?:\s+cac)?)?|mot\s+trong(?:\s+cac)?)\b|\b(?:or|hoac)\s+(?:equivalent|equivalents|similar|comparable|tuong\s+duong)\b/i;
const LIKE_SCAN_RE = /(?:^|[\s,(;:[–—])like(?:\s*[:,])?(?=\s)/giu;
const LIKE_BEFORE_REJECT_RE = /(?:^|[\s,(;:[–—])(?:would|will|might|may|we|you|i|they|who|to|also|really|can|could|should|do|does|did|don't|doesn't|didn't|not)\s+$|['’]d\s+$|-$/i;
const LIKE_AFTER_REJECT_RE = /^(?:to|working|building|using|having|seeing|finding|learning|solving|creating|developing|writing|designing|exploring|helping|mentoring|leading|minded)\b/i;
const LIKE_AFTER_PREFIX_RE = /^\s*(?:[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2}\s*,\s*){0,2}$/i;

function findLikeExampleMatch(text) {
  const str = String(text ?? '');
  if (!str) return null;
  LIKE_SCAN_RE.lastIndex = 0;
  for (const m of str.matchAll(LIKE_SCAN_RE)) {
    const likeOffset = m[0].search(/like/i);
    const likeIdx = m.index + likeOffset;
    const before = foldDiacritics(str.slice(0, likeIdx)).replace(/[‘’]/g, "'");
    if (LIKE_BEFORE_REJECT_RE.test(before)) continue;
    const endIndex = m.index + m[0].length;
    const after = str.slice(endIndex);
    const afterTrimFolded = foldDiacritics(after.trimStart());
    if (LIKE_AFTER_REJECT_RE.test(afterTrimFolded)) continue;
    const afterSpans = findSkillSpans(after);
    if (afterSpans.length === 0) continue;
    const prefixBeforeSkill = foldDiacritics(after.slice(0, afterSpans[0].start));
    if (!LIKE_AFTER_PREFIX_RE.test(prefixBeforeSkill)) continue;
    return { index: m.index, cueStart: likeIdx, endIndex, kind: 'like' };
  }
  return null;
}

function findFirstExampleIntroducer(text) {
  const str = String(text ?? '');
  if (!str) return null;
  const candidates = [];
  const egMatch = EG_INNER_RE.exec(str);
  if (egMatch) {
    candidates.push({ index: egMatch.index, endIndex: egMatch.index + egMatch[0].length, kind: 'eg' });
  }
  const suchAsMatch = SUCH_AS_CUE_RE.exec(str);
  if (suchAsMatch) {
    candidates.push({ index: suchAsMatch.index, endIndex: suchAsMatch.index + suchAsMatch[0].length, kind: 'such-as' });
  }
  const likeMatch = findLikeExampleMatch(str);
  if (likeMatch) {
    candidates.push(likeMatch);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index || a.endIndex - b.endIndex);
  return candidates[0];
}
const UNVERIFIED_EXCLUSION_RE = new RegExp(`\\b(?:${OPTIONAL_CUE_PART}|used\\s+under\\s+license|trademark|equal\\s+opportunity|privacy\\s+policy)\\b`, 'i');
const CLEARANCE_REQ_RE = /\b(?:security\s+clearance|ts\/sci|secret\s+clearance|active\s+clearance|export\s+control)\b/i;
const LANGUAGE_REQ_RE = /\b(?:fluent|native|bilingual|professional\s+(?:working\s+)?proficiency)\s+(?:in\s+)?[a-z]+\b|\b(?:english|german|french|spanish|japanese|korean|mandarin|cantonese|chinese|vietnamese|dutch|italian|portuguese|polish|arabic)\s+(?:is\s+)?(?:required|mandatory)\b|(?:thanh\s+thao|giao\s+tiep\s+tot|trinh\s+do|su\s+dung\s+tot|luu\s+loat|doc\s+hieu\s+tot)\s+(?:tieng\s+(?:anh|nhat|han|trung|duc|phap)|english|japanese|korean|chinese)\b|\b(?:ielts|toeic|jlpt|topik|hsk)\s*(?:>=?|tu|toi\s+thieu|tren)?\s*[a-z0-9.+]+\b/i;
const LICENSE_REQ_RE = /\b(?:must\s+hold|requires?\s+(?:an?\s+)?(?:active\s+)?(?:valid\s+)?|active\s+).{0,40}\b(?:license|certification|certified|cpa|cfa|bar\s+admission)\b|\b(?:certification|license)\s+(?:is\s+)?(?:required|mandatory)\b|(?:bat\s+buoc|yeu\s+cau|phai)\s+co\s+chung\s+chi\b/i;
const RESIDENCY_REQ_RE = /\b(?:must\s+(?:be\s+)?(?:reside|located|based|living|authorized|eligible\s+to\s+work)|citizenship\s+(?:is\s+)?required|u\.?s\.?\s+citizen(?:ship)?\s+(?:required|only))\b|(?:bat\s+buoc|phai)\s+(?:sinh\s+song|cu\s+tru|o|co\s+mat|lam\s+viec\s+truc\s+tiep)\s+tai\b/i;
const WORK_PERMISSION_REQ_RE = /\b(?:work\s+(?:authorization|authorisation|permit)|authorized\s+to\s+work|authorised\s+to\s+work|eligible\s+to\s+work|right\s+to\s+work|no\s+visa\s+sponsorship|without\s+(?:visa\s+)?sponsorship|sponsorship\s+(?:is\s+)?not\s+(?:available|provided|offered)|citizens?\s+only|citizenship\s+(?:is\s+)?required|must\s+be\s+(?:a\s+)?(?:u\.?s\.?\s+)?citizen|permanent\s+residen(?:t|cy)\s+(?:required|only|status\s+required))\b/i;

export function isClearanceRequirement(line) {
  const folded = foldDiacritics(line);
  if (!folded || UNVERIFIED_EXCLUSION_RE.test(folded)) return false;
  return CLEARANCE_REQ_RE.test(folded);
}

export function isWorkPermissionOrResidencyRequirement(line) {
  const folded = foldDiacritics(line);
  if (!folded || UNVERIFIED_EXCLUSION_RE.test(folded)) return false;
  return RESIDENCY_REQ_RE.test(folded) || WORK_PERMISSION_REQ_RE.test(folded);
}

export function isHardComplianceRequirement(line) {
  return isClearanceRequirement(line) || isWorkPermissionOrResidencyRequirement(line);
}
const SOFT_SKILL_STOPWORDS = new Set([
  'strong', 'excellent', 'good', 'great', 'effective', 'proven', 'solid', 'demonstrated',
  'ability', 'to', 'with', 'and', 'or', 'in', 'of', 'the', 'a', 'an', 'for', 'on', 'as',
  'skills', 'skill', 'communication', 'communicate', 'written', 'verbal', 'oral',
  'collaboration', 'collaborate', 'collaborative', 'teamwork', 'team', 'player',
  'problem', 'solving', 'interpersonal', 'self', 'motivated', 'starter', 'ownership',
  'detail', 'oriented', 'attention', 'fast', 'paced', 'environment', 'attitude',
  'mindset', 'passion', 'enthusiasm', 'work', 'ethic', 'analytical', 'thinking',
  'critical', 'adaptability', 'flexible', 'multitasking', 'time', 'management',
  'must', 'have', 'mandatory', 'required', 'experience', 'working', 'across', 'teams',
  'giao', 'tiep', 'lam', 'viec', 'nhom', 'chu', 'dong', 'trach', 'nhiem', 'nhiet', 'tinh',
  'sang', 'tao', 'tu', 'duy', 'logic', 'phan', 'tich', 'giai', 'quyet', 'van', 'de', 'ky', 'nang', 'mem',
  'than', 'thai', 'do', 'hoc', 'hoi', 'thich', 'nghi', 'nhanh', 'can', 'chi', 'tiet', 'ti', 'mi', 'dam', 'me',
  'linh', 'hoat', 'chiu', 'duoc', 'ap', 'luc', 'cao', 'tot', 'manh', 'vung', 'kha', 'doc', 'lap', 'phoi',
  'hop', 'voi', 'cac', 'bo', 'co', 'va', 'hoac', 'trong', 'moi', 'truong', 'bat', 'buoc',
]);
const ROLE_HEADINGS = [
  /\b(?:about (?:the|this|your) (?:role|job|position)|(?:the|your) (?:role|job|opportunity)|(?:role|job|position) (?:overview|summary|description)|an? overview of (?:the|this) (?:role|job|position)|what (?:you'?ll|you will) (?:do|build|work on|be doing|be working on|achieve)|responsibilit(?:y|ies)|responsiblit(?:y|ies)|duties)\b/,
  /\b(?:mo ta cong viec|trach nhiem cong viec|noi dung cong viec)\b/,
];
const OTHER_HEADINGS = [
  /\b(?:benefits?|perks|compensation|salary|pay|equity|what we offer|about (?:us|the (?:company|team))|who we are|our (?:company|team|mission|culture|values)|equal (?:employment )?opportunity|eeo|privacy policy|how to apply|(?:interview|hiring|application) process|location|why join|why (?:you'?ll|you will) love working here)\b/,
  /\b(?:quyen loi|phuc loi|che do dai ngo|ve cong ty|ve chung toi|gioi thieu cong ty|muc luong|thu nhap|luong thuong|dia diem lam viec|thoi gian lam viec|quy trinh phong van|cach thuc ung tuyen|thong tin lien he|ly do de gia nhap|tai sao ban se (?:yeu )?thich(?: lam viec tai day)?)\b/,
];

function classifyHeadingText(heading, { allowBareLabel = false } = {}) {
  if (PREFERRED_HEADINGS.some((re) => re.test(heading))) {
    return { section: 'preferred', roleSection: false, strictMustHave: false, mustHaves: false };
  }
  if (REQUIREMENT_HEADINGS.some((re) => re.test(heading))) {
    return {
      section: 'requirements',
      roleSection: false,
      strictMustHave: STRICT_MUST_HAVE_HEADINGS.test(heading),
      mustHaves: MUST_HAVES_HEADING_RE.test(heading),
    };
  }
  if (allowBareLabel && /^(?:required|mandatory)$/.test(heading)) {
    return { section: 'requirements', roleSection: false, strictMustHave: true, mustHaves: true };
  }
  if (ROLE_HEADINGS.some((re) => re.test(heading))) {
    return { section: 'other', roleSection: true, strictMustHave: false, mustHaves: false };
  }
  if (OTHER_HEADINGS.some((re) => re.test(heading))) {
    return { section: 'other', roleSection: false, strictMustHave: false, mustHaves: false };
  }
  return null;
}

const ROLE_DUTY_HEADING_RE = /^(?:responsibilities|what\s+(?:you(?:'ll|\s+will)?\s+do|you(?:'ll|\s+will|\s+need)?\s+(?:need|bring|have)|we(?:'re|\s+are)\s+looking\s+for)|about\s+(?:the|this)\s+(?:role|position|job)|the\s+role|role\s+overview|overview|job\s+description|duties|requirements?|qualifications?|must[\s-]haves?|required(?:\s+(?:skills?|qualifications?|experience))?|preferred(?:\s+(?:skills?|qualifications?))?|nice[\s-]to[\s-]haves?|bonus|strong\s+candidates\s+may\s+also\s+have|mo\s+ta\s+cong\s+viec|trach\s+nhiem\s+cong\s+viec|yeu\s+cau(?:\s+(?:cong\s+viec|ung\s+vien|chuyen\s+mon|ky\s+nang))?)$/;
const ROLE_MARKETING_HEADING_RE = /^(?:about(?:\s+(?:us|the\s+company|company|[a-z0-9][a-z0-9\s.&,-]{0,40}))?|who\s+we\s+are|our\s+(?:company|team|mission|culture|values)|benefits?|perks|compensation|salary|pay|why\s+join|equal\s+(?:employment\s+)?opportunity|eeo|how\s+to\s+apply|interview\s+process|ve\s+cong\s+ty|ve\s+chung\s+toi|gioi\s+thieu\s+cong\s+ty|quyen\s+loi|phuc\s+loi|che\s+do\s+dai\s+ngo|muc\s+luong|cach\s+thuc\s+ung\s+tuyen|quy\s+trinh\s+phong\s+van)$/;

export function extractRoleDutyLines(description, { maxLines = 600, maxChars = 50000 } = {}) {
  const raw = typeof description === 'string' ? description.slice(0, maxChars) : '';
  if (!raw.trim()) return [];

  const lines = raw.split(/\r?\n/).slice(0, maxLines);
  const kept = [];
  let inMarketingSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === CLIP_NOTE) continue;

    const isBullet = /^[-*•]\s+/.test(trimmed);
    if (!isBullet) {
      const colonMatch = trimmed.match(/^([^:：]{1,60})[:：]\s*(.+)$/);
      if (colonMatch && !/https?$/i.test(colonMatch[1].trim())) {
        const prefix = foldDiacritics(colonMatch[1].replace(/^[#*\s]+|[#*\s]+$/g, '').trim()).replace(/['’‘]/g, "'");
        if (ROLE_DUTY_HEADING_RE.test(prefix)) {
          inMarketingSection = false;
          kept.push(colonMatch[2].trim());
          continue;
        }
        if (ROLE_MARKETING_HEADING_RE.test(prefix)) continue;
      } else if (trimmed.length <= 80) {
        const heading = foldDiacritics(trimmed.replace(/^[#*\s]+|[#*\s]+$/g, '').replace(/[:：]\s*$/, '').trim()).replace(/['’‘]/g, "'");
        if (heading && !/[.!?]$/.test(heading)) {
          if (ROLE_DUTY_HEADING_RE.test(heading)) {
            inMarketingSection = false;
            continue;
          }
          if (ROLE_MARKETING_HEADING_RE.test(heading)) {
            inMarketingSection = true;
            continue;
          }
        }
      }
    }

    if (!inMarketingSection) kept.push(trimmed);
  }
  return kept;
}

function headingOf(line) {
  const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
  const candidateLine = bulletMatch ? bulletMatch[1] : line;
  const colonMatch = candidateLine.match(/^([^:：]+)[:：]\s*(.+)$/);
  if (colonMatch && !/https?$/i.test(colonMatch[1].trim())) {
    const rawPrefix = colonMatch[1].replace(/^[#*\s]+|[*\s]+$/g, '').trim();
    const inlineContent = colonMatch[2].trim();
    if (rawPrefix && rawPrefix.length <= 50 && inlineContent) {
      const foldedPrefix = foldDiacritics(rawPrefix).replace(/[‘’`]/g, "'");
      const matched = classifyHeadingText(foldedPrefix, { allowBareLabel: true });
      if (matched && (!bulletMatch || matched.section === 'preferred')) {
        return { ...matched, inline: inlineContent, scopedOnly: true };
      }
      return null;
    }
  }
  if (bulletMatch) return null;
  if (line.length > 80) return null;
  const unwrapped = line.replace(/^[#*\s]+|[*\s]+$/g, '');
  const hasTrailingColon = /[:：]\s*$/.test(unwrapped);
  const text = unwrapped.replace(/[:：]\s*$/, '').trim();
  if (!text || /[.!?]$/.test(text)) return null;
  const heading = foldDiacritics(text).replace(/[‘’`]/g, "'");
  if (!hasTrailingColon) {
    if (findTags(text, false).length > 0) return null;
    if (/\b\d{1,2}\s*(?:\+|plus)?\s*(?:years?|nam)\b/i.test(heading)) return null;
    if (/\bmust\s+have\s+\S/.test(heading) || /\b(?:bat\s+buoc|yeu\s+cau|phai)\s+co\s+\S/.test(heading) || /\b(?:required|mandatory)\s+(?:to|for|in)\s+\S/.test(heading)) {
      return null;
    }
  }
  const matched = classifyHeadingText(heading, { allowBareLabel: hasTrailingColon });
  if (matched) return { ...matched, inline: null, scopedOnly: false };
  if (hasTrailingColon) return { section: 'body', roleSection: false, strictMustHave: false, mustHaves: false, inline: null, scopedOnly: false };
  return null;
}

function isPurelySoftSkillLine(line) {
  const folded = foldDiacritics(line);
  if (/\b\d+\+?\s*(?:years?|nam)\b|\b(?:bachelor|master|phd|degree|diploma|license|certification|certified|dai hoc|cu nhan|thac si|tien si|bang cap|chung chi|kinh nghiem)\b/i.test(folded)) {
    return false;
  }
  const tokens = folded
    .replace(/^[-*•]+\s*/, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);
  return tokens.every((token) => SOFT_SKILL_STOPWORDS.has(token));
}

function maskUrlsAndCicd(line) {
  return String(line ?? '')
    .normalize('NFC')
    .replace(/https?:\/\/\S+/gi, (match) => ' '.repeat(match.length))
    .replace(/\bci\/cd\b/gi, 'ci-cd');
}

function hasDisjunctiveSeparator(line) {
  const cleaned = foldDiacritics(maskUrlsAndCicd(line));
  return /\b(?:or|hoac)\b/i.test(cleaned) || /\//.test(cleaned);
}

function splitTopLevel(text, separatorRe) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0) {
      const m = text.slice(i).match(separatorRe);
      if (m && m.index === 0) {
        parts.push(text.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts;
}

const EXAMPLE_CHAIN_TAIL_RE = /^\s*,?\s*(?:etc\.?|…|\.\.\.|(?:or|hoac)\s+(?:similar|equivalent|equivalents|comparable|tuong\s+duong)\b)/i;
const EXAMPLE_START_PREFIX_RE = /^\s*[:,]?\s*(?:[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2}\s*,\s*){0,2}$/i;

function isDepthZeroAt(text, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1;
  }
  return depth === 0;
}

function stripClauseExamples(clause) {
  let text = clause.trim();
  while (text) {
    const match = findFirstExampleIntroducer(text);
    if (!match || !isDepthZeroAt(text, match.cueStart ?? match.index)) break;
    let before = text.slice(0, match.index).replace(/[,;:\-\s]+$/, '').trim();
    if (/^[-*•]+$/.test(before)) before = '';
    const after = text.slice(match.endIndex);
    const spans = findSkillSpans(after);
    if (spans.length === 0) {
      text = before;
      break;
    }
    const startPrefix = foldDiacritics(after.slice(0, spans[0].start));
    if (!EXAMPLE_START_PREFIX_RE.test(startPrefix)) {
      text = before;
      break;
    }
    let chainEnd = spans[0].end;
    let sawAnd = false;
    for (let i = 1; i < spans.length; i += 1) {
      if (sawAnd) break;
      const prev = spans[i - 1];
      const curr = spans[i];
      const gapKind = classifyGap(after.slice(prev.end, curr.start));
      if (gapKind === null) break;
      if (gapKind === 'and') sawAnd = true;
      chainEnd = curr.end;
    }
    const tailAfterChain = after.slice(chainEnd);
    const trailingMatch = EXAMPLE_CHAIN_TAIL_RE.exec(foldDiacritics(tailAfterChain));
    const stripEnd = trailingMatch ? chainEnd + trailingMatch[0].length : chainEnd;
    const tail = after.slice(stripEnd);
    if (!tail.trim()) {
      text = before;
      break;
    }
    if (!before) {
      text = tail.replace(/^[\s,;:\-]+/, '').trim();
    } else if (/^\s*[,;.:]/.test(tail)) {
      text = `${before}${tail.trimStart()}`;
    } else {
      text = `${before} ${tail.trimStart()}`;
    }
  }
  return text.trim();
}

function stripExampleClauses(rawLine) {
  const str = maskUrlsAndCicd(rawLine);
  const withoutParens = str.replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g, (full, parenInner, bracketInner, offset, fullStr) => {
    const inner = parenInner ?? bracketInner ?? '';
    const m = findFirstExampleIntroducer(inner);
    if (m) {
      const prefix = inner.slice(0, m.index).replace(/[,;:\s]+$/, '').trim();
      if (!prefix) return ' ';
      return parenInner !== undefined ? `(${prefix})` : `[${prefix}]`;
    }
    const before = fullStr.slice(Math.max(0, offset - 80), offset);
    const localBefore = sliceLocalPrefix(before);
    const precededByExample = (
      new RegExp(`(?:^|[^\\p{L}\\p{N}])${EG_CUE_SRC}\\s*[:,]?\\s*$`, 'iu').test(localBefore)
      || /(?:^|[^\p{L}\p{N}])such\s+as\s*[:,]?\s*$/iu.test(localBefore)
      || (() => {
        const likeMatch = findLikeExampleMatch(localBefore + inner);
        return likeMatch !== null && likeMatch.endIndex <= localBefore.length;
      })()
    );
    if (precededByExample && findSkillSpans(inner).length > 0) {
      return ' ';
    }
    return full;
  });
  const semiParts = splitTopLevel(withoutParens, /^\s*;\s*/);
  const cleaned = semiParts.map((part) => {
    const sentences = splitSentences(part);
    return sentences.map(stripClauseExamples).filter(Boolean).join('; ');
  }).filter(Boolean);
  return cleaned.join('; ');
}

function parseMandatorySkillClauses(rawLine) {
  const masked = maskUrlsAndCicd(rawLine).replace(/\band\s*\/\s*or\b/gi, 'and/or');
  const topChunks = [];
  let depth = 0;
  let current = '';
  for (const ch of masked) {
    if (ch === '(') {
      if (depth === 0) {
        topChunks.push(current);
        current = '';
      }
      depth += 1;
    } else if (ch === ')') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0) {
      current += ch;
    }
  }
  topChunks.push(current);
  const topJoined = topChunks.join(' ');
  const topFolded = foldDiacritics(topJoined);
  const topWithoutAndOr = topFolded.replace(/\band\s*\/\s*or\b/gi, ' ');
  const hasTopAnd = /\b(?:and|va)\b|;|\s+\+\s+/.test(topWithoutAndOr);
  const hasTopComma = /,/.test(topJoined);
  const hasTopWordOr = /\b(?:or|hoac)\b|\s+\/\s+/.test(topWithoutAndOr);
  const topSkills = findTags(topJoined, false).filter((item) => item.entry.kind === 'skill');
  const firstTopSkillIndex = topSkills.length > 0 ? Math.min(...topSkills.map((item) => item.index)) : -1;
  const topSingularMatch = SINGULAR_OF_CUE_RE.exec(topFolded);
  const topSingularBeforeSkills = Boolean(topSingularMatch) && (firstTopSkillIndex < 0 || topSingularMatch.index < firstTopSkillIndex);

  if (hasTopAnd && hasTopWordOr) {
    const andParts = splitTopLevel(masked, /^(?:\s+(?:and|v[aà])\s+|;\s*|\s+\+\s+)/i);
    const skillBearingParts = andParts.filter((part) => findTags(part, false).some((item) => item.entry.kind === 'skill'));
    if (skillBearingParts.length >= 2) {
      const hasAmbiguousOr = skillBearingParts.some((part) => {
        const orParts = splitTopLevel(part, /^(?:\s+(?:or|ho[aặ]c)\s+|\s+\/\s+)/i);
        if (orParts.length < 2) return false;
        const orSkills = orParts.filter((sub) => findTags(sub, false).some((item) => item.entry.kind === 'skill'));
        return orSkills.length >= 2;
      });
      if (hasAmbiguousOr) {
        return { ambiguous: true, groups: [] };
      }
    }
  }

  let segments;
  if (topSkills.length > 0 && ((!hasTopAnd && (hasTopWordOr && hasTopComma || ANY_OF_CLAUSE_RE.test(topFolded))) || (hasTopAnd && topSingularBeforeSkills && !hasTopWordOr))) {
    segments = [masked];
  } else if (!hasTopAnd && hasTopWordOr && hasTopComma) {
    segments = [masked];
  } else {
    segments = splitTopLevel(masked, /^(?:\s*,\s*|\s*;\s*|\s+(?:and|v[aà])\s+|\s+\+\s+)/i);
  }

  const groups = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const segSkills = findTags(trimmed, false)
      .sort((a, b) => a.index - b.index)
      .map((item) => item.entry)
      .filter((entry) => entry.kind === 'skill');
    if (segSkills.length === 0) continue;
    const distinctCount = new Set(segSkills.map((entry) => entry.canonical)).size;
    const isAnyOfSegment = ANY_OF_CLAUSE_RE.test(foldDiacritics(trimmed));
    if (isAnyOfSegment) {
      if (distinctCount >= 2) {
        groups.push(segSkills);
      }
    } else if (distinctCount >= 2 && hasDisjunctiveSeparator(trimmed)) {
      groups.push(segSkills);
    } else {
      for (const entry of segSkills) groups.push([entry]);
    }
  }
  return { ambiguous: false, groups };
}

const SKILL_DEPTH_CUE_RE = /\b(?:deep\s+(?:in|experience|expertise|knowledge|proficiency|understanding|background|hands[\s-]?on)|expert(?:ise)?\s+(?:in|with)|expert[\s-]level|mastery\s+(?:of|in)|extensive\s+(?:experience|expertise|background)\s+(?:in|with))\b/i;
const COMPANY_HISTORY_RE = /\b(?:we\s+have\s+been|our\s+company|founded\s+in|in\s+business|serving\s+customers|for\s+over\s+\d+\s+years|our\s+team\s+has)\b/i;

export function extractSkillTagKeys(text) {
  const seen = new Set();
  const keys = [];
  for (const { entry } of findTags(text, false).sort((a, b) => a.index - b.index)) {
    if (entry.kind !== 'skill' || seen.has(entry.canonical)) continue;
    seen.add(entry.canonical);
    keys.push(entry.canonical);
  }
  return keys;
}

export function extractExperienceYears(line) {
  const folded = foldDiacritics(line);
  const vnMatch = folded.match(/(?:toi\s+thieu|it\s+nhat|tren|tu)?\s*(\d{1,2})\s*(?:\+|-\s*\d{1,2}\s*\+?)?\s*nam\s+kinh\s+nghiem\b/);
  if (vnMatch) {
    const years = Number(vnMatch[1]);
    if (years > 0 && years <= 50) return years;
  }
  const enPatterns = [
    /(?:at\s+least|minimum(?:\s+of)?)\s+(\d{1,2})\s*(?:\+|plus)?\s*(?:-\s*\d{1,2}\s*(?:\+|plus)?\s*)?years?\b/i,
    /\b(\d{1,2})\s*(?:\+|plus)?\s*(?:-\s*\d{1,2}\s*(?:\+|plus)?\s*)?years?\b(?:\s+(?:of|in|with|experience|building|developing|working|deep|hands[\s-]?on|shipping|writing|coding|programming|engineering|designing|architecting|leading|using)\b|\s*(?:'|’)?s\s+experience\b)/i,
    /\bexperience\b[^\n]{0,30}\b(\d{1,2})\s*(?:\+|plus)?\s*(?:-\s*\d{1,2}\s*(?:\+|plus)?\s*)?years?\b/i,
  ];
  for (const re of enPatterns) {
    const match = line.match(re);
    if (match) {
      const years = Number(match[1]);
      if (years > 0 && years <= 50) return years;
    }
  }
  const directRe = /\b(\d{1,2})\s*(?:\+|plus)?\s*(?:-\s*\d{1,2}\s*(?:\+|plus)?\s*)?years?\b\s+/gi;
  for (const match of String(line ?? '').matchAll(directRe)) {
    const years = Number(match[1]);
    if (years > 0 && years <= 50) {
      const after = String(line).slice(match.index + match[0].length);
      if (findSkillSpans(after).some((sp) => sp.start === 0)) return years;
    }
  }
  return null;
}

const GENERAL_EXP_MODIFIER_SRC = '(?:relevant|professional|industry|commercial|practical|production|proven|software|engineering|development|programming|coding|work|technical|hands[\\s-]?on|backend|back[\\s-]?end|frontend|front[\\s-]?end|full[\\s-]?stack|mobile|web|cloud|data|product|platform|systems?|application|app|multiplatform|cross[\\s-]?platform|infrastructure|security|ai|ml|devops|qa|test|automation|architecture|delivery)';
const GENERAL_EXP_HEAD_NOUN_SRC = '(?:experience|software|engineering|development|programming|delivery|architecture|applications?|apps?|systems?|products?|platforms?|services?|solutions?)';
const GENERAL_EXP_YEARS_OF_RE = new RegExp(`\\byears?(?:(?:'|’)?s|'|’)?\\s+(?:of\\s+)?(?:${GENERAL_EXP_MODIFIER_SRC}(?:\\s*[/&]\\s*|\\s+and\\s+|\\s+))*${GENERAL_EXP_HEAD_NOUN_SRC}\\b`, 'i');
const GENERAL_EXP_ACTION_RE = /\byears?\s+(?:of\s+)?(?:building|developing|shipping|delivering|designing|architecting|working\s+(?:in|on)|leading)\b/i;

function hasGeneralExperienceContext(line) {
  const folded = foldDiacritics(line);
  if (/\bnam\s+kinh\s+nghiem\b/.test(folded)) return true;
  if (GENERAL_EXP_YEARS_OF_RE.test(folded)) return true;
  if (GENERAL_EXP_ACTION_RE.test(folded)) return true;
  if (/\bexperience\b[^\n]{0,30}\byears?\b/i.test(folded)) return true;
  return false;
}

const GENERAL_DOMAIN_NOUN_RE = /\b(?:software|engineering|development|programming|coding|delivery|architecture|backend|back[\s-]?end|frontend|front[\s-]?end|full[\s-]?stack|mobile|web|cloud|data|product|platform|systems?|applications?|apps?|services?|solutions?|infrastructure|devops|security|ml|ai|analytics|qa|automation)\b/;
const GENERAL_DOMAIN_VERB_OBJ_RE = /\b(?:building|developing|shipping|delivering|designing|architecting|maintaining)\s+(?:[a-z0-9/-]+\s+){0,3}(?:software|systems?|applications?|apps?|products?|platforms?|services?|solutions?|infrastructure|websites?|apis?|sdks?)\b/;
const GENERAL_DOMAIN_VN_RE = /\b(?:phan\s+mem|he\s+thong|ung\s+dung|di\s+dong|ky\s+su|du\s+lieu|ha\s+tang|backend|frontend|full[\s-]?stack|mobile|web)\b/;

function hasGeneralDomainExperienceSubject(text) {
  const folded = foldDiacritics(text);
  return GENERAL_DOMAIN_NOUN_RE.test(folded)
    || GENERAL_DOMAIN_VERB_OBJ_RE.test(folded)
    || GENERAL_DOMAIN_VN_RE.test(folded);
}

function findTopLevelBracketSpans(text) {
  const str = String(text ?? '');
  const spans = [];
  const stack = [];
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(' || ch === '[') {
      stack.push({ openChar: ch, openIdx: i });
    } else if (ch === ')' || ch === ']') {
      const expectedOpen = ch === ')' ? '(' : '[';
      if (stack.length > 0 && stack[stack.length - 1].openChar === expectedOpen) {
        const top = stack.pop();
        if (stack.length === 0) {
          spans.push({ start: top.openIdx, end: i + 1, inner: str.slice(top.openIdx + 1, i) });
        }
      }
    }
  }
  return spans;
}

function stripTopLevelBrackets(text) {
  const str = String(text ?? '');
  const spans = findTopLevelBracketSpans(str);
  if (spans.length === 0) return str;
  let out = '';
  let cursor = 0;
  for (const sp of spans) {
    out += `${str.slice(cursor, sp.start)} `;
    cursor = sp.end;
  }
  out += str.slice(cursor);
  return out.replace(/\s+/g, ' ').trim();
}

const TRAILING_CLAUSE_INTRO_RE = /^(?:(?:and|or|va|hoac)\s+)?(?:with|including|using|featuring|especially|particularly|in\s+particular|focused\s+on|focusing\s+on|specializing\s+in|experienced\s+(?:in|with)|experience\s+(?:in|with)|familiar(?:ity)?\s+with|knowledge\s+of|understanding\s+of|background\s+in|hands[\s-]?on\s+(?:with|in|experience)|strong\b|solid\b|good\b|proficien(?:t|cy)\b|deep\b|expert(?:ise)?\b|mastery\b|extensive\b|building\b|developing\b|working\b|shipping\b|writing\b|designing\b|maintaining\b|voi\b|bao\s+gom\b|su\s+dung\b|dac\s+biet\b|thanh\s+thao\b|co\s+kinh\s+nghiem\b|kinh\s+nghiem\b|am\s+hieu\b)/i;
const LEADING_SKILL_CONJ_RE = /^(?:(?:and|or|and\s*\/\s*or|va|hoac)\s+)?$/i;
const TRAILING_MODIFIER_SCAN_RE = /\b(including|featuring|bao\s+g[oòóỏõọôồốổỗộ]m|with|using|v[oòóỏõọơờớởỡợ]i|s[uùúủũụưừứửữự]\s+d[uùúủũụ]ng)\b/giu;
const WITH_DEPTH_OR_PROF_TAIL_RE = /^(?:with|voi)\s+(?:strong|solid|good|deep|expert(?:ise)?|proficien(?:t|cy)|experience|knowledge|familiar(?:ity)?|thanh\s+thao|ky\s+nang)\b/i;

function splitExperienceSubClauses(clause) {
  const parts = splitTopLevel(clause, /^\s*,\s*/)
    .filter((part) => !OPTIONAL_CUE_RE.test(foldDiacritics(part)))
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];

  const commaSegments = [parts[0]];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    const prev = commaSegments[commaSegments.length - 1];
    const foldedPart = foldDiacritics(part);
    const partSpans = findSkillSpans(part);
    const shouldMerge = findSkillSpans(prev).length > 0
      && extractExperienceYears(part) === null
      && !SKILL_DEPTH_CUE_RE.test(foldedPart)
      && !PROFICIENCY_MUST_HAVE_RE.test(foldedPart)
      && !TRAILING_CLAUSE_INTRO_RE.test(foldedPart)
      && partSpans.length > 0
      && LEADING_SKILL_CONJ_RE.test(foldDiacritics(part.slice(0, partSpans[0].start)));
    if (shouldMerge) {
      commaSegments[commaSegments.length - 1] = `${prev}, ${part}`;
    } else {
      commaSegments.push(part);
    }
  }

  const out = [];
  for (const seg of commaSegments) {
    if (extractExperienceYears(seg) === null) {
      out.push(seg);
      continue;
    }
    const normalizedSeg = seg.normalize('NFC');
    const firstDigitMatch = /\d/.exec(normalizedSeg);
    const digitsIdx = firstDigitMatch ? firstDigitMatch.index : 0;
    let splitDone = false;
    TRAILING_MODIFIER_SCAN_RE.lastIndex = 0;
    for (const m of normalizedSeg.matchAll(TRAILING_MODIFIER_SCAN_RE)) {
      if (m.index <= digitsIdx) continue;
      if (!isDepthZeroAt(normalizedSeg, m.index)) continue;
      const head = normalizedSeg.slice(0, m.index).trim();
      const tail = normalizedSeg.slice(m.index).trim();
      if (!head || !tail) continue;
      if (extractExperienceYears(head) === null) continue;
      const foldedMod = foldDiacritics(m[1]).replace(/\s+/g, ' ');
      const isIncluding = foldedMod === 'including' || foldedMod === 'featuring' || foldedMod === 'bao gom';
      const headHasSkills = findSkillSpans(head).length > 0;
      let shouldSplit = false;
      if (isIncluding) {
        shouldSplit = true;
      } else if (!headHasSkills && hasGeneralDomainExperienceSubject(head)) {
        shouldSplit = true;
      } else if (
        headHasSkills
        && (foldedMod === 'using' || foldedMod === 'su dung' || WITH_DEPTH_OR_PROF_TAIL_RE.test(foldDiacritics(tail)))
      ) {
        shouldSplit = true;
      }
      if (shouldSplit) {
        out.push(head, tail);
        splitDone = true;
        break;
      }
    }
    if (splitDone) continue;

    if (normalizedSeg.includes('(') || normalizedSeg.includes('[')) {
      const spans = findTopLevelBracketSpans(normalizedSeg);
      if (spans.length > 0) {
        const outside = stripTopLevelBrackets(normalizedSeg);
        if (
          outside
          && findSkillSpans(outside).length === 0
          && extractExperienceYears(outside) !== null
          && hasGeneralDomainExperienceSubject(outside)
        ) {
          out.push(outside);
          for (const sp of spans) {
            const innerText = sp.inner.trim();
            if (innerText) out.push(innerText);
          }
          continue;
        }
      }
    }
    out.push(seg);
  }
  return out;
}

function cleanExcerpt(line) {
  return line.replace(/^[-*•]+\s*/, '').trim().slice(0, 140);
}

const SECTION_EVIDENCE_PRIORITY = {
  requirements: 4,
  title: 3,
  body: 2,
  preferred: 1,
  other: 0,
};

function findTags(line, allowRoles) {
  const plain = ` ${normalizeTag(line)} `;
  const found = [];
  for (const entry of ENTRIES) {
    if (entry.kind === 'role' && !allowRoles) continue;
    let index = -1;
    for (const phrase of entry.phrases) {
      const at = plain.indexOf(` ${phrase} `);
      if (at >= 0 && (index < 0 || at < index)) index = at;
    }
    for (const re of entry.raw) {
      const match = re.exec(line);
      if (match && (index < 0 || match.index < index)) index = match.index;
    }
    if (index >= 0) found.push({ entry, index });
  }
  return found;
}

const SPAN_TOKEN_RE = /[\p{L}\p{N}+#]+/gu;
const CHOICE_CUE_RE = /\b(?:at\s+least\s+one(?:\s+of)?|one\s+of(?:\s+the\s+following)?|any(?:\s+one)?\s+of|either|such\s+as|it\s+nhat\s+mot(?:\s+trong(?:\s+cac)?)?|mot\s+trong(?:\s+cac)?)\b|\b(?:at\s+least\s+one|one)(?:\s+[a-z0-9-]+){1,4}\s*(?:,?\s*(?:such\s+as|like|eg)\b|:)/i;
const SINGULAR_OF_CUE_RE = /\b(?:(?:at\s+least\s+one|one|any(?:\s+one)?)\s+of(?:\s+the\s+following)?|(?:it\s+nhat\s+mot|mot)\s+trong(?:\s+cac)?)\b/i;
const TRAILING_OR_RE = /^\s*(?:(?:,\s*[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2})*\s*)?,\s*(?:or|hoac)\s+\S|^\s*(?:or|hoac)\s+(?:similar|equivalent|equivalents|comparable|other|another|tuong\s+duong)\b/i;
const PAIRED_PREP_RE = /^\s+(?:with|in|on|using)\s+$/i;

function findSkillSpans(text) {
  const str = String(text ?? '');
  if (!str) return [];
  const tokens = [];
  for (const m of str.matchAll(SPAN_TOKEN_RE)) {
    const norm = singularizeToken(m[0].normalize('NFKC').toLowerCase());
    if (!norm) continue;
    tokens.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  const rawSpans = [];
  for (const entry of ENTRIES) {
    if (entry.kind !== 'skill') continue;
    for (const words of entry.phraseWords) {
      const len = words.length;
      if (len === 0 || tokens.length < len) continue;
      for (let i = 0; i <= tokens.length - len; i += 1) {
        let ok = true;
        for (let j = 0; j < len; j += 1) {
          if (tokens[i + j].norm !== words[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          rawSpans.push({ entry, start: tokens[i].start, end: tokens[i + len - 1].end });
        }
      }
    }
    for (const re of entry.raw) {
      const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      for (const m of str.matchAll(globalRe)) {
        const lead = m[0].match(/^[\s,(/]+/);
        const start = m.index + (lead ? lead[0].length : 0);
        const end = m.index + m[0].length;
        if (end > start) rawSpans.push({ entry, start, end });
      }
    }
  }
  rawSpans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const out = [];
  for (const sp of rawSpans) {
    const prev = out[out.length - 1];
    if (!prev || sp.start >= prev.end) {
      out.push(sp);
    }
  }
  return out;
}

function classifyGap(gapText) {
  const folded = foldDiacritics(gapText).replace(/\band\s*\/\s*or\b/gi, '__AND_OR__');
  if (EG_INNER_RE.test(gapText) || SUCH_AS_CUE_RE.test(gapText) || /\blike\b/i.test(folded)) {
    return null;
  }
  if (/^\s*,\s*$/.test(folded) || /^\s*(?:,\s*[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2}){1,2}\s*,\s*$/i.test(folded)) {
    return 'comma';
  }
  if (/^\s*\/\s*$/.test(folded)) {
    return 'slash';
  }
  if (
    /^\s*,?\s*(?:or|hoac|__AND_OR__)\s*$/i.test(folded)
    || /^\s*(?:,\s*[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2}){1,2}\s*,?\s*(?:or|hoac|__AND_OR__)\s*$/i.test(folded)
    || /^\s*,?\s*(?:or|hoac|__AND_OR__)\s+(?:strong|solid|deep|modern|good|basic|familiarity\s+with|experience\s+with)\s*$/i.test(folded)
  ) {
    return 'or';
  }
  if (
    /^\s*,?\s*(?:and|va|&|\+)\s*$/i.test(folded)
    || /^\s*(?:,\s*[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+){0,2}){1,2}\s*,?\s*(?:and|va|&|\+)\s*$/i.test(folded)
  ) {
    return 'and';
  }
  return null;
}

function sliceLocalPrefix(rawPrefix) {
  const str = String(rawPrefix ?? '');
  const masked = str
    .replace(/\be\.g\./gi, 'e_g_')
    .replace(/\beg\./gi, 'eg_')
    .replace(/\bi\.e\./gi, 'i_e_');
  let lastCut = 0;
  for (const m of masked.matchAll(/(?:[.;]|\b(?:and|v[aà])\b)/gi)) {
    lastCut = m.index + m[0].length;
  }
  return str.slice(lastCut);
}

function extractGroupsFromSpan(span, options = {}) {
  const {
    inheritedCue = false,
    inheritedSingularOf = false,
    inheritedExample = false,
  } = options;
  const spans = findSkillSpans(span);
  if (spans.length < 2) return [];

  const chains = [];
  let current = { items: [spans[0]], gaps: [] };
  for (let i = 1; i < spans.length; i += 1) {
    const prev = spans[i - 1];
    const curr = spans[i];
    const gapText = span.slice(prev.end, curr.start);
    const gapKind = classifyGap(gapText);
    if (gapKind !== null) {
      current.items.push(curr);
      current.gaps.push(gapKind);
    } else {
      chains.push(current);
      current = { items: [curr], gaps: [] };
    }
  }
  chains.push(current);

  const groups = [];
  for (let ci = 0; ci < chains.length; ci += 1) {
    const chain = chains[ci];
    if (chain.items.length < 2) continue;

    if (ci > 0) {
      const prevChain = chains[ci - 1];
      const prevGap = foldDiacritics(span.slice(prevChain.items[prevChain.items.length - 1].end, chain.items[0].start));
      if (PAIRED_PREP_RE.test(prevGap)) continue;
    }
    if (ci + 1 < chains.length) {
      const nextChain = chains[ci + 1];
      const nextGap = foldDiacritics(span.slice(chain.items[chain.items.length - 1].end, nextChain.items[0].start));
      if (PAIRED_PREP_RE.test(nextGap)) continue;
    }

    const prevChainEnd = ci === 0
      ? 0
      : chains[ci - 1].items[chains[ci - 1].items.length - 1].end;
    const firstStart = chain.items[0].start;
    const lastEnd = chain.items[chain.items.length - 1].end;
    const rawPrefix = span.slice(Math.max(prevChainEnd, firstStart - 80), firstStart);
    const localRawPrefix = sliceLocalPrefix(rawPrefix);
    const localPrefix = foldDiacritics(localRawPrefix);
    const suffix = foldDiacritics(span.slice(lastEnd, lastEnd + 60));

    const hasOr = chain.gaps.includes('or');
    const hasAnd = chain.gaps.includes('and');
    const hasTrailingOr = TRAILING_OR_RE.test(suffix);
    const hasChoiceCue = (ci === 0 && inheritedCue) || CHOICE_CUE_RE.test(localPrefix);
    const hasSingularOf = (ci === 0 && inheritedSingularOf) || SINGULAR_OF_CUE_RE.test(localPrefix);
    const likeMatch = findLikeExampleMatch(localRawPrefix + span.slice(firstStart));
    const hasExampleCue = (ci === 0 && inheritedExample)
      || EG_INNER_RE.test(localRawPrefix)
      || SUCH_AS_CUE_RE.test(localRawPrefix)
      || (likeMatch !== null && likeMatch.endIndex <= localRawPrefix.length);
    const singleTrailingAnd = hasAnd
      && !hasOr
      && chain.gaps.filter((g) => g === 'and').length === 1
      && chain.gaps[chain.gaps.length - 1] === 'and';

    const accepted = (!hasAnd && (hasOr || hasTrailingOr || hasChoiceCue))
      || (singleTrailingAnd && !hasTrailingOr && hasSingularOf)
      || (hasExampleCue && (!hasAnd || singleTrailingAnd));

    if (!accepted) continue;

    const unique = [];
    const seenMember = new Set();
    for (const item of chain.items) {
      if (seenMember.has(item.entry.canonical)) continue;
      seenMember.add(item.entry.canonical);
      unique.push(item.entry);
    }
    if (unique.length >= 2) {
      groups.push({ entries: unique, start: firstStart, end: lastEnd, isExample: hasExampleCue });
    }
  }
  return groups;
}

function extractGroupMatchesFromLine(rawLine) {
  const normalized = String(rawLine ?? '').normalize('NFC');
  const masked = normalized
    .replace(/https?:\/\/\S+/gi, (match) => ' '.repeat(match.length))
    .replace(/\bci\/cd\b/gi, 'ci-cd')
    .replace(/\be\.g\./gi, '\u0001eg\u0001')
    .replace(/\beg\./gi, '\u0001eg')
    .replace(/\bi\.e\./gi, '\u0001ie\u0001');

  const sentenceRanges = [];
  const sepRe = /(?:\.\s+(?=[A-Z0-9])|;\s*)/g;
  let lastStart = 0;
  for (const m of masked.matchAll(sepRe)) {
    sentenceRanges.push({ start: lastStart, end: m.index });
    lastStart = m.index + m[0].length;
  }
  sentenceRanges.push({ start: lastStart, end: masked.length });

  const results = [];
  for (const range of sentenceRanges) {
    const sentence = masked
      .slice(range.start, range.end)
      .replaceAll('\u0001eg\u0001', 'e.g.')
      .replaceAll('\u0001eg', 'eg.')
      .replaceAll('\u0001ie\u0001', 'i.e.');
    if (!sentence.trim()) continue;

    const bracketSpans = [];
    const stack = [];
    for (let i = 0; i < sentence.length; i += 1) {
      const ch = sentence[i];
      if (ch === '(' || ch === '[') {
        stack.push({ openChar: ch, openIdx: i });
      } else if (ch === ')' || ch === ']') {
        const expectedOpen = ch === ')' ? '(' : '[';
        if (stack.length > 0 && stack[stack.length - 1].openChar === expectedOpen) {
          const top = stack.pop();
          if (stack.length === 0) {
            bracketSpans.push({ openIdx: top.openIdx, closeIdx: i, inner: sentence.slice(top.openIdx + 1, i) });
          }
        }
      }
    }

    const replacedRanges = [];
    for (const ps of bracketSpans) {
      const rawBefore = sentence.slice(Math.max(0, ps.openIdx - 80), ps.openIdx);
      const localRawBefore = sliceLocalPrefix(rawBefore);
      const localFoldedBefore = foldDiacritics(localRawBefore);
      const inheritedCue = CHOICE_CUE_RE.test(localFoldedBefore);
      const inheritedSingularOf = SINGULAR_OF_CUE_RE.test(localFoldedBefore);
      const endsWithExampleCue = (
        new RegExp(`(?:^|[^\\p{L}\\p{N}])${EG_CUE_SRC}\\s*[:,]?\\s*$`, 'iu').test(localRawBefore)
        || /(?:^|[^\p{L}\p{N}])such\s+as\s*[:,]?\s*$/iu.test(localRawBefore)
        || (() => {
          const likeMatch = findLikeExampleMatch(localRawBefore + ps.inner);
          return likeMatch !== null && likeMatch.endIndex <= localRawBefore.length;
        })()
      );

      const exMatch = findFirstExampleIntroducer(ps.inner);
      if (exMatch) {
        const beforeEx = ps.inner.slice(0, exMatch.index).replace(/[,;:\s]+$/, '');
        if (beforeEx.trim()) {
          const beforeSkills = new Set(findSkillSpans(beforeEx).map((sp) => sp.entry.canonical));
          if (beforeSkills.size >= 2) {
            for (const g of extractGroupsFromSpan(beforeEx, {
              inheritedCue,
              inheritedSingularOf,
              inheritedExample: endsWithExampleCue,
            })) {
              results.push({
                entries: g.entries,
                start: range.start + ps.openIdx + 1 + g.start,
                end: range.start + ps.openIdx + 1 + g.end,
                isExample: g.isExample,
              });
            }
          }
        }
        const afterEx = ps.inner.slice(exMatch.endIndex);
        for (const g of extractGroupsFromSpan(afterEx, { inheritedExample: true })) {
          results.push({
            entries: g.entries,
            start: range.start + ps.openIdx + 1 + exMatch.endIndex + g.start,
            end: range.start + ps.openIdx + 1 + exMatch.endIndex + g.end,
            isExample: g.isExample,
          });
        }
        replacedRanges.push({ start: ps.openIdx, end: ps.closeIdx + 1 });
        continue;
      }

      const innerSkillKeys = new Set(findSkillSpans(ps.inner).map((sp) => sp.entry.canonical));
      if (innerSkillKeys.size < 2) continue;
      for (const g of extractGroupsFromSpan(ps.inner, {
        inheritedCue,
        inheritedSingularOf,
        inheritedExample: endsWithExampleCue,
      })) {
        results.push({
          entries: g.entries,
          start: range.start + ps.openIdx + 1 + g.start,
          end: range.start + ps.openIdx + 1 + g.end,
          isExample: g.isExample,
        });
      }
      replacedRanges.push({ start: ps.openIdx, end: ps.closeIdx + 1 });
    }

    let outer = sentence;
    if (replacedRanges.length > 0) {
      let rebuilt = '';
      let cursor = 0;
      for (const rr of replacedRanges) {
        rebuilt += sentence.slice(cursor, rr.start) + ' '.repeat(rr.end - rr.start);
        cursor = rr.end;
      }
      rebuilt += sentence.slice(cursor);
      outer = rebuilt;
    }
    for (const g of extractGroupsFromSpan(outer)) {
      results.push({
        entries: g.entries,
        start: range.start + g.start,
        end: range.start + g.end,
        isExample: g.isExample,
      });
    }
  }
  return results;
}

function extractAlternativeGroupsFromLine(rawLine) {
  return extractGroupMatchesFromLine(rawLine).map((g) => g.entries);
}

const EMBEDDED_HEADING_SRC = [
  "What\\s+(?:you['’]ll|you\\s+will)\\s+do",
  'Your\\s+skills\\s+and\\s+experience',
  'Job\\s+description',
  'Responsibilities',
  'Requirements',
  "Who\\s+we(?:['’]re|\\s+are)\\s+looking\\s+for",
  'Qualifications',
  'Must[\\s-]haves?',
  'Required\\s+(?:skills|qualifications)',
  'Nice[\\s-]to[\\s-]haves?',
  'Preferred(?:\\s+(?:skills|qualifications))?',
  'Bonus',
  "Why\\s+(?:you['’]ll|you\\s+will)\\s+love\\s+working\\s+here",
  'Benefits',
  'Perks',
  'About\\s+(?:us|the\\s+role)',
  'The\\s+role',
  'Tech(?:nology)?\\s+stack',
  'M[oô]\\s+t[aả]\\s+c[oô]ng\\s+vi[eệ]c',
  'Y[eê]u\\s+c[aầ]u\\s+(?:c[oô]ng\\s+vi[eệ]c|[uứ]ng\\s+vi[eê]n)',
  'K[yỹ]\\s+n[aă]ng\\s+v[aà]\\s+kinh\\s+nghi[eệ]m',
  '[ĐD]i[eể]m\\s+c[oộ]ng',
  '[ƯU]u\\s+ti[eê]n',
  'Quy[eề]n\\s+l[oợ]i',
  'Ph[uú]c\\s+l[oợ]i',
  'T[aạ]i\\s+sao\\s+b[aạ]n\\s+s[eẽ]\\s+y[eê]u\\s+th[ií]ch\\s+l[aà]m\\s+vi[eệ]c\\s+t[aạ]i\\s+[đd][aâ]y',
].join('|');
const EMBEDDED_HEADING_RE = new RegExp(`(?:^|(?<=[.!?;])\\s+)(${EMBEDDED_HEADING_SRC})(\\s*[:：]|\\.(?=\\s|$))`, 'giu');
const SENTENCE_PROTECT_RE = /https?:\/\/\S+|\b(?:e\.g\.|eg\.|i\.e\.|etc\.|vs\.)|(?:^|(?<=[^\w.]))\.NET\b|\b(?:Node|Next|Vue|React|Express|Nuxt|Nest|Three|D3|Chart)\.js\b|\d+\.\d+/gi;

function splitSentences(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  const tokens = [];
  const masked = trimmed.replace(SENTENCE_PROTECT_RE, (match) => {
    const placeholder = `\u0000${tokens.length}\u0000`;
    tokens.push(match);
    return placeholder;
  });
  const restore = (chunk) => chunk.replace(/\u0000(\d+)\u0000/g, (_, idx) => tokens[Number(idx)]).trim();
  return masked
    .split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}])/u)
    .map(restore)
    .filter(Boolean);
}

function expandDescriptionLine(rawLine) {
  const matches = [...rawLine.matchAll(EMBEDDED_HEADING_RE)];
  if (matches.length === 0) return [rawLine];
  const hasLateHeading = matches.some((m) => m.index > 0);
  if (!hasLateHeading) {
    if (/^[-*•]\s+/.test(rawLine)) return [rawLine];
    const first = matches[0];
    const bodyAfter = rawLine.slice(first.index + first[0].length).trim();
    const sentences = splitSentences(bodyAfter);
    if (sentences.length < 2) return [rawLine];
  }
  const out = [];
  let cursor = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const before = rawLine.slice(cursor, m.index).trim();
    if (before) out.push(...splitSentences(before));
    const headingText = m[1].trim();
    const delim = m[2].trim();
    out.push(delim === '.' ? headingText : `${headingText}:`);
    cursor = m.index + m[0].length;
  }
  const tail = rawLine.slice(cursor).trim();
  if (tail) out.push(...splitSentences(tail));
  return out.length > 0 ? out : [rawLine];
}

function expandDescriptionLines(rawLines) {
  const out = [];
  for (const line of rawLines) {
    out.push(...expandDescriptionLine(line));
  }
  return out;
}

function extractPlainEligibleSkillKeys(targetLine) {
  const keys = new Set();
  const foldedLine = foldDiacritics(targetLine);
  if (!foldedLine || COMPANY_HISTORY_RE.test(foldedLine)) return keys;
  const sentences = splitSentences(targetLine);
  const parts = sentences.length > 0 ? sentences : [targetLine];
  for (const sentence of parts) {
    const foldedSentence = foldDiacritics(sentence);
    if (!foldedSentence || COMPANY_HISTORY_RE.test(foldedSentence)) continue;
    if (!UNVERIFIED_EXCLUSION_RE.test(foldedSentence)) {
      for (const { entry } of findTags(sentence, false)) {
        keys.add(entry.canonical);
      }
      continue;
    }
    if (OPTIONAL_CUE_RE.test(foldedSentence)) {
      for (const clause of splitTopLevel(sentence, /^\s*;\s*/)) {
        const foldedClause = foldDiacritics(clause);
        if (!foldedClause || UNVERIFIED_EXCLUSION_RE.test(foldedClause) || COMPANY_HISTORY_RE.test(foldedClause)) {
          continue;
        }
        for (const { entry } of findTags(clause, false)) {
          keys.add(entry.canonical);
        }
      }
    }
  }
  return keys;
}

export function extractJobTags({ title = '', description = null } = {}) {
  const titleText = typeof title === 'string' ? title : '';
  const titleExcerpt = cleanExcerpt(titleText) || null;
  const rawLines = (typeof description === 'string' ? description : '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== CLIP_NOTE);
  const lines = expandDescriptionLines(rawLines);
  const picked = [];
  const seen = new Set();
  const add = (entry) => {
    if (picked.length >= MAX_JOB_TAGS || seen.has(entry.canonical)) return false;
    seen.add(entry.canonical);
    picked.push(entry);
    return true;
  };
  const bestEvidence = new Map();
  const recordTagEvidence = (canonical, sec, excerpt) => {
    if (!excerpt) return;
    const priority = SECTION_EVIDENCE_PRIORITY[sec] ?? 0;
    const prev = bestEvidence.get(canonical);
    if (!prev || priority > prev.priority) {
      bestEvidence.set(canonical, { priority, section: sec, excerpt });
    }
  };
  const titleFound = findTags(titleText, true).sort((a, b) => a.index - b.index);
  const fromTitle = titleFound
    .filter(({ entry }) => add(entry))
    .map(({ entry }) => entry.tag);
  for (const { entry } of titleFound) {
    recordTagEvidence(entry.canonical, 'title', titleExcerpt);
  }
  const mustHaveGroups = [];
  const seenGroupKeys = new Set();
  const mustHaveGroupEvidence = new Map();
  const addMustHaveGroup = (entries, sec, excerpt) => {
    const unique = [];
    const seenMember = new Set();
    for (const entry of entries) {
      if (entry.kind !== 'skill' || seenMember.has(entry.canonical)) continue;
      seenMember.add(entry.canonical);
      unique.push(entry);
    }
    if (unique.length === 0) return;
    const key = unique.map((item) => item.canonical).sort().join('|');
    if (seenGroupKeys.has(key)) {
      const prev = mustHaveGroupEvidence.get(key);
      const priority = SECTION_EVIDENCE_PRIORITY[sec] ?? 0;
      if (excerpt && (!prev || priority > prev.priority)) {
        mustHaveGroupEvidence.set(key, { priority, section: sec, excerpt });
      }
      return;
    }
    seenGroupKeys.add(key);
    mustHaveGroups.push(unique.map((item) => item.tag));
    if (excerpt) {
      mustHaveGroupEvidence.set(key, { priority: SECTION_EVIDENCE_PRIORITY[sec] ?? 0, section: sec, excerpt });
    }
  };
  const standaloneReqKeys = new Set();
  const standaloneBodyCounts = new Map();
  for (const { entry } of titleFound) {
    if (entry.kind === 'skill') {
      addMustHaveGroup([entry], 'title', titleExcerpt);
      standaloneReqKeys.add(entry.canonical);
    }
  }

  const unverifiedRequirements = [];
  const seenUnverified = new Set();
  const addUnverified = (line) => {
    if (unverifiedRequirements.length >= 5) return;
    const excerpt = cleanExcerpt(line);
    if (!excerpt || seenUnverified.has(excerpt)) return;
    seenUnverified.add(excerpt);
    unverifiedRequirements.push(excerpt);
  };

  const candidateAltGroups = [];
  const candidateAltByKey = new Map();
  const addCandidateAltGroup = (entries, sec, excerpt) => {
    const keys = entries.map((e) => e.canonical);
    const sortedKey = [...keys].sort().join('|');
    const existing = candidateAltByKey.get(sortedKey);
    const priority = SECTION_EVIDENCE_PRIORITY[sec] ?? 0;
    if (existing) {
      const prevPriority = SECTION_EVIDENCE_PRIORITY[existing.section] ?? 0;
      if (priority > prevPriority) {
        existing.section = sec;
        if (excerpt) existing.excerpt = excerpt;
      } else if (!existing.excerpt && excerpt) {
        existing.excerpt = excerpt;
      }
      return;
    }
    const item = {
      tags: entries.map((e) => e.tag),
      keys,
      section: sec,
      excerpt: excerpt ?? null,
    };
    candidateAltByKey.set(sortedKey, item);
    candidateAltGroups.push(item);
  };

  let generalExperience = null;
  const skillExperienceReqs = [];
  const seenSkillExp = new Set();
  const seenSkillExpGroups = new Set();
  const skillDepthReqs = [];
  const seenSkillDepth = new Set();
  const skillProficiencyReqs = [];
  const seenSkillProficiency = new Set();

  const stats = new Map();
  let section = 'body';
  let roleSection = false;
  let strictMustHave = false;
  let mustHavesHeading = false;
  lines.forEach((rawLine, lineIndex) => {
    const heading = headingOf(rawLine);
    let targetLine = rawLine;
    let lineSection = section;
    let lineRoleSection = roleSection;
    let lineStrict = strictMustHave;
    let lineMustHaves = mustHavesHeading;
    if (heading !== null) {
      lineSection = heading.section;
      lineRoleSection = heading.roleSection;
      lineStrict = heading.strictMustHave;
      lineMustHaves = heading.mustHaves;
      if (!heading.scopedOnly) {
        section = heading.section;
        roleSection = heading.roleSection;
        strictMustHave = heading.strictMustHave;
        mustHavesHeading = heading.mustHaves;
      }
      if (!heading.inline) return;
      targetLine = heading.inline;
    }
    const lineExcerpt = cleanExcerpt(rawLine);
    const foldedTarget = foldDiacritics(targetLine);
    const foldedRaw = foldDiacritics(rawLine);
    const foundOnLine = findTags(targetLine, false).sort((a, b) => a.index - b.index);
    const plainEligible = (lineSection === 'body' || lineRoleSection)
      ? extractPlainEligibleSkillKeys(targetLine)
      : null;
    for (const { entry, index } of foundOnLine) {
      const stat = stats.get(entry.canonical) ?? { entry, required: 0, total: 0, plain: 0, first: lineIndex * 100000 + index };
      if (lineSection === 'requirements') stat.required += 1;
      if (plainEligible?.has(entry.canonical)) stat.plain += 1;
      stat.total += 1;
      stats.set(entry.canonical, stat);
      recordTagEvidence(entry.canonical, lineRoleSection ? 'body' : lineSection, lineExcerpt);
    }

    if (lineSection === 'requirements' || lineSection === 'body') {
      const isBullet = /^[-*•]\s+/.test(rawLine);
      const nonExampleTarget = stripExampleClauses(targetLine);
      const foldedNonExample = foldDiacritics(nonExampleTarget);
      const isMandatoryLine = lineStrict || MANDATORY_LINE_CUE_RE.test(foldedTarget) || MANDATORY_LINE_CUE_RE.test(foldedRaw);
      const isOptional = OPTIONAL_OR_EXAMPLE_RE.test(foldedTarget) || OPTIONAL_OR_EXAMPLE_RE.test(foldedRaw);

      if (isMandatoryLine && !isOptional) {
        const parsed = parseMandatorySkillClauses(nonExampleTarget);
        if (parsed.ambiguous) {
          addUnverified(rawLine);
        } else {
          for (const groupEntries of parsed.groups) {
            addMustHaveGroup(groupEntries, lineSection, lineExcerpt);
          }
        }
      } else if (isOptional && (MANDATORY_LINE_CUE_RE.test(foldedNonExample) || (lineStrict && isBullet)) && !EXAMPLE_CUE_RE.test(foldedNonExample)) {
        const clauses = splitTopLevel(nonExampleTarget, /^(?:\s*,\s*|\s*;\s*)/);
        for (const clause of clauses) {
          const foldedClause = foldDiacritics(clause);
          if ((!lineStrict && !MANDATORY_LINE_CUE_RE.test(foldedClause)) || OPTIONAL_OR_EXAMPLE_RE.test(foldedClause)) continue;
          const parsed = parseMandatorySkillClauses(clause);
          if (parsed.ambiguous) {
            addUnverified(rawLine);
          } else {
            for (const groupEntries of parsed.groups) {
              addMustHaveGroup(groupEntries, lineSection, lineExcerpt);
            }
          }
        }
      }

      if (lineSection === 'requirements' && !OPTIONAL_CUE_RE.test(foldedNonExample) && !OPTIONAL_CUE_RE.test(foldedRaw)) {
        const semiClauses = splitTopLevel(nonExampleTarget, /^\s*;\s*/);
        for (const clause of semiClauses) {
          const foldedClause = foldDiacritics(clause);
          if (!PROFICIENCY_MUST_HAVE_RE.test(foldedClause) || CHOICE_CUE_RE.test(foldedClause) || OPTIONAL_CUE_RE.test(foldedClause)) {
            continue;
          }
          const subClauses = OPTIONAL_OR_EXAMPLE_RE.test(foldedClause)
            ? splitTopLevel(clause, /^\s+(?:and|v[aà])\s+/i)
            : [clause];
          for (const sub of subClauses) {
            const foldedSub = foldDiacritics(sub);
            if (!PROFICIENCY_MUST_HAVE_RE.test(foldedSub) || OPTIONAL_OR_EXAMPLE_RE.test(foldedSub) || CHOICE_CUE_RE.test(foldedSub)) {
              continue;
            }
            const subHasSkill = findTags(sub, false).some((item) => item.entry.kind === 'skill');
            if (LANGUAGE_REQ_RE.test(foldedSub) && !subHasSkill) continue;
            const parsed = parseMandatorySkillClauses(sub);
            if (parsed.ambiguous) {
              addUnverified(rawLine);
            } else {
              for (const groupEntries of parsed.groups) {
                addMustHaveGroup(groupEntries, lineSection, lineExcerpt);
              }
            }
          }
        }
      }

      if (!OPTIONAL_CUE_RE.test(foldedTarget) && !OPTIONAL_CUE_RE.test(foldedRaw)) {
        for (const altEntries of extractAlternativeGroupsFromLine(targetLine)) {
          addCandidateAltGroup(altEntries, lineSection, lineExcerpt);
        }
        const nonExampleGroupSpans = extractGroupMatchesFromLine(nonExampleTarget).filter((g) => !g.isExample);
        const seenLineStandalone = new Set();
        for (const sp of findSkillSpans(nonExampleTarget)) {
          const inGroup = nonExampleGroupSpans.some((g) => sp.start >= g.start && sp.end <= g.end);
          if (inGroup) continue;
          const key = sp.entry.canonical;
          if (lineSection === 'requirements') {
            standaloneReqKeys.add(key);
          } else if (!seenLineStandalone.has(key)) {
            seenLineStandalone.add(key);
            standaloneBodyCounts.set(key, (standaloneBodyCounts.get(key) ?? 0) + 1);
          }
        }
      }

      const lineSkills = foundOnLine.map((item) => item.entry).filter((entry) => entry.kind === 'skill');
      let extractedGeneralExp = false;
      if (lineSection === 'requirements' || (lineSection === 'body' && !COMPANY_HISTORY_RE.test(foldedTarget))) {
        const semiClauses = splitTopLevel(nonExampleTarget, /^\s*;\s*/);
        const clauses = [];
        for (const sc of semiClauses) {
          for (const sent of splitSentences(sc)) {
            if (sent) clauses.push(sent);
          }
        }
        for (const clause of clauses) {
          const foldedClause = foldDiacritics(clause);
          for (const subClause of splitExperienceSubClauses(clause)) {
            const foldedSub = foldDiacritics(subClause);
            if (!subClause || OPTIONAL_CUE_RE.test(foldedSub)) continue;
            const minYears = extractExperienceYears(subClause);
            const hasDepthCue = SKILL_DEPTH_CUE_RE.test(foldedSub);
            if (minYears !== null || hasDepthCue) {
              const parsed = parseMandatorySkillClauses(subClause);
              let skillGroups = parsed.ambiguous ? [] : parsed.groups;
              if (parsed.ambiguous || skillGroups.length === 0) {
                const uniqueEntries = [];
                const seenEntry = new Set();
                for (const { entry } of findTags(subClause, false).sort((a, b) => a.index - b.index)) {
                  if (entry.kind !== 'skill' || seenEntry.has(entry.canonical)) continue;
                  seenEntry.add(entry.canonical);
                  uniqueEntries.push(entry);
                }
                if (uniqueEntries.length > 0) {
                  skillGroups = hasDisjunctiveSeparator(subClause) ? [uniqueEntries] : uniqueEntries.map((e) => [e]);
                }
              }
              if (minYears !== null) {
                if (skillGroups.length > 0) {
                  for (const group of skillGroups) {
                    const uniqueGroup = [];
                    const seenMember = new Set();
                    for (const entry of group) {
                      if (entry.kind !== 'skill' || seenMember.has(entry.canonical)) continue;
                      seenMember.add(entry.canonical);
                      uniqueGroup.push(entry);
                    }
                    if (uniqueGroup.length === 0) continue;
                    const sortedKeys = uniqueGroup.map((e) => e.canonical).sort();
                    const groupKey = sortedKeys.join('|');
                    const expKey = `${groupKey}:${minYears}`;
                    if (!seenSkillExp.has(expKey) && skillExperienceReqs.length < 5) {
                      seenSkillExp.add(expKey);
                      seenSkillExpGroups.add(groupKey);
                      const tags = uniqueGroup.map((e) => e.tag);
                      skillExperienceReqs.push({
                        id: `skill-experience:${groupKey}:${minYears}`,
                        kind: 'skill-experience',
                        label: `${minYears}+ years of ${tags.join(' or ')}`,
                        tags,
                        mandatory: true,
                        section: lineSection,
                        minYears,
                        excerpt: lineExcerpt,
                      });
                    }
                  }
                } else if (hasGeneralExperienceContext(subClause) && (lineSection === 'requirements' || isMandatoryLine)) {
                  extractedGeneralExp = true;
                  if (!generalExperience || minYears > generalExperience.minYears) {
                    generalExperience = {
                      id: `experience:${minYears}`,
                      kind: 'experience',
                      label: `${minYears}+ years experience`,
                      tags: [],
                      mandatory: true,
                      section: lineSection,
                      minYears,
                      excerpt: lineExcerpt,
                    };
                  }
                }
              } else if (hasDepthCue && skillGroups.length > 0) {
                for (const group of skillGroups) {
                  const uniqueGroup = [];
                  const seenMember = new Set();
                  for (const entry of group) {
                    if (entry.kind !== 'skill' || seenMember.has(entry.canonical)) continue;
                    seenMember.add(entry.canonical);
                    uniqueGroup.push(entry);
                  }
                  if (uniqueGroup.length === 0) continue;
                  const sortedKeys = uniqueGroup.map((e) => e.canonical).sort();
                  const groupKey = sortedKeys.join('|');
                  if (!seenSkillDepth.has(groupKey) && skillDepthReqs.length < 5) {
                    seenSkillDepth.add(groupKey);
                    const tags = uniqueGroup.map((e) => e.tag);
                    skillDepthReqs.push({
                      id: `skill-depth:${groupKey}`,
                      kind: 'skill-depth',
                      label: `deep experience in ${tags.join(' or ')}`,
                      tags,
                      mandatory: true,
                      section: lineSection,
                      minYears: null,
                      excerpt: lineExcerpt,
                    });
                  }
                }
              }
            } else if ((lineSection === 'requirements' || isMandatoryLine) && !OPTIONAL_CUE_RE.test(foldedRaw) && !OPTIONAL_CUE_RE.test(foldedSub) && !CHOICE_CUE_RE.test(foldedClause) && !/^\s*(?:or|hoac)\b/i.test(foldedSub) && PROFICIENCY_MUST_HAVE_RE.test(foldedSub)) {
              const profParts = (
                OPTIONAL_OR_EXAMPLE_RE.test(foldedSub)
                || /\b(?:and|va)\s+(?:experience|knowledge|familiar(?:ity)?|understanding|co\s+kinh\s+nghiem)\b/i.test(foldedSub)
              )
                ? splitTopLevel(subClause, /^\s+(?:and|v[aà])\s+/i).map((p) => p.trim()).filter(Boolean)
                : [subClause];
              for (const part of profParts) {
                const foldedPart = foldDiacritics(part);
                if (!PROFICIENCY_MUST_HAVE_RE.test(foldedPart)) continue;
                if (/\b(?:working|basic|foundational|moderate)\s+proficien(?:t|cy)\b/i.test(foldedPart)) continue;
                if (CHOICE_CUE_RE.test(foldedPart) || OPTIONAL_OR_EXAMPLE_RE.test(foldedPart)) continue;
                if (/\b(?:or|hoac)\s+(?:another|other|similar|equivalent|equivalents|comparable|tuong\s+duong)\b/i.test(foldedPart)) continue;
                const partHasSkill = findTags(part, false).some((item) => item.entry.kind === 'skill');
                if (LANGUAGE_REQ_RE.test(foldedPart) && !partHasSkill) continue;
                const parsed = parseMandatorySkillClauses(part);
                if (parsed.ambiguous || parsed.groups.length === 0) continue;
                for (const group of parsed.groups) {
                  const uniqueGroup = [];
                  const seenMember = new Set();
                  for (const entry of group) {
                    if (entry.kind !== 'skill' || seenMember.has(entry.canonical)) continue;
                    seenMember.add(entry.canonical);
                    uniqueGroup.push(entry);
                  }
                  if (uniqueGroup.length === 0) continue;
                  const sortedKeys = uniqueGroup.map((e) => e.canonical).sort();
                  const groupKey = sortedKeys.join('|');
                  if (!seenSkillProficiency.has(groupKey) && skillProficiencyReqs.length < 5) {
                    seenSkillProficiency.add(groupKey);
                    const tags = uniqueGroup.map((e) => e.tag);
                    const joinedTags = tags.join(' or ');
                    let label;
                    if (/\bstrong\b[^.;,]{0,40}\bskills?\b/i.test(foldedPart)) {
                      label = `strong ${joinedTags} skills`;
                    } else if (/\bstrong\b[^.;,]{0,40}\bproficien(?:t|cy)\b/i.test(foldedPart)) {
                      label = `strong proficiency in ${joinedTags}`;
                    } else {
                      label = `proficiency in ${joinedTags}`;
                    }
                    skillProficiencyReqs.push({
                      id: `skill-proficiency:${groupKey}`,
                      kind: 'skill-proficiency',
                      label,
                      tags,
                      mandatory: true,
                      section: lineSection,
                      minYears: null,
                      excerpt: lineExcerpt,
                    });
                  }
                }
              }
            }
          }
        }
      }

      if (!UNVERIFIED_EXCLUSION_RE.test(foldedTarget) && !UNVERIFIED_EXCLUSION_RE.test(foldedRaw)) {
        const skillCount = lineSkills.length;
        const hasClearance = CLEARANCE_REQ_RE.test(foldedTarget) || CLEARANCE_REQ_RE.test(foldedRaw);
        const hasLanguage = (LANGUAGE_REQ_RE.test(foldedTarget) || LANGUAGE_REQ_RE.test(foldedRaw))
          && (lineSection === 'requirements' || /\b(?:must|required|mandatory|bat\s+buoc|phai\s+co|yeu\s+cau)\b/i.test(foldedRaw));
        const hasLicense = LICENSE_REQ_RE.test(foldedTarget)
          || LICENSE_REQ_RE.test(foldedRaw)
          || (lineSection === 'requirements' && isBullet && /\bcertification\b/i.test(foldedTarget));
        const hasResidency = RESIDENCY_REQ_RE.test(foldedTarget) || RESIDENCY_REQ_RE.test(foldedRaw);
        const hasUnknownMustHave = (
          (lineMustHaves && (isBullet || Boolean(heading?.inline)))
          || (lineSection === 'requirements' && /\bmust\s+have\b|\bmandatory\b|\brequired:\s|\bbat\s+buoc\b|\bphai\s+co\b/i.test(foldedRaw))
        )
          && skillCount === 0
          && !extractedGeneralExp
          && !isPurelySoftSkillLine(targetLine);
        if (hasClearance || hasLanguage || hasLicense || hasResidency || hasUnknownMustHave) {
          addUnverified(rawLine);
        }
      }
    } else if (lineRoleSection && !OPTIONAL_CUE_RE.test(foldedTarget) && !OPTIONAL_CUE_RE.test(foldedRaw)) {
      const nonExampleTarget = stripExampleClauses(targetLine);
      for (const altEntries of extractAlternativeGroupsFromLine(targetLine)) {
        addCandidateAltGroup(altEntries, 'body', lineExcerpt);
      }
      const nonExampleGroupSpans = extractGroupMatchesFromLine(nonExampleTarget).filter((g) => !g.isExample);
      const seenLineStandalone = new Set();
      for (const sp of findSkillSpans(nonExampleTarget)) {
        const inGroup = nonExampleGroupSpans.some((g) => sp.start >= g.start && sp.end <= g.end);
        if (inGroup) continue;
        const key = sp.entry.canonical;
        if (!seenLineStandalone.has(key)) {
          seenLineStandalone.add(key);
          standaloneBodyCounts.set(key, (standaloneBodyCounts.get(key) ?? 0) + 1);
        }
      }
    }
  });
  const all = [...stats.values()];
  const fromRequirements = all
    .filter((stat) => stat.required > 0)
    .sort((a, b) => b.required - a.required || a.first - b.first)
    .filter((stat) => add(stat.entry))
    .map((stat) => stat.entry.tag);
  const fromDescription = [];
  for (const stat of all.filter((item) => item.total >= MIN_BODY_COUNT).sort((a, b) => b.total - a.total || a.first - b.first)) {
    if (picked.length >= MAX_BODY_FILL) break;
    if (add(stat.entry)) fromDescription.push(stat.entry.tag);
  }
  const usedPlainFallback = fromRequirements.length === 0;
  if (usedPlainFallback && picked.length < MAX_BODY_FILL) {
    for (const stat of all.filter((item) => item.plain > 0).sort((a, b) => b.plain - a.plain || b.total - a.total || a.first - b.first)) {
      if (picked.length >= MAX_BODY_FILL) break;
      if (add(stat.entry)) fromDescription.push(stat.entry.tag);
    }
  }
  const mustHaveTags = [];
  const seenMustHave = new Set();
  for (const group of mustHaveGroups) {
    for (const tag of group) {
      const key = canonicalTagKey(tag);
      if (seenMustHave.has(key)) continue;
      seenMustHave.add(key);
      mustHaveTags.push(tag);
    }
  }

  const standaloneSkillKeys = new Set(standaloneReqKeys);
  const standaloneBodyThreshold = usedPlainFallback ? 1 : MIN_BODY_COUNT;
  for (const [key, count] of standaloneBodyCounts) {
    if (count >= standaloneBodyThreshold) standaloneSkillKeys.add(key);
  }
  for (const group of mustHaveGroups) {
    if (group.length === 1) standaloneSkillKeys.add(canonicalTagKey(group[0]));
  }

  const pickedKeys = new Set(picked.map((entry) => entry.canonical));
  const keptAltGroups = candidateAltGroups.filter((group) => {
    if (group.keys.every((k) => standaloneSkillKeys.has(k))) return false;
    const matchedInPicked = group.keys.filter((k) => pickedKeys.has(k)).length;
    if (group.section === 'requirements') return matchedInPicked >= 1;
    if (group.section === 'body') return matchedInPicked >= 2;
    return false;
  });
  const alternativeGroups = keptAltGroups.map((g) => [...g.tags]);

  const tagEvidence = {};
  for (const entry of picked) {
    const ev = bestEvidence.get(entry.canonical);
    if (ev?.excerpt) tagEvidence[entry.tag] = ev.excerpt;
  }

  const requirements = [];
  const seenReqSkillKeys = new Set();
  for (const group of mustHaveGroups) {
    const canonicalKeys = group.map(canonicalTagKey);
    const key = [...canonicalKeys].sort().join('|');
    const ev = mustHaveGroupEvidence.get(key) ?? bestEvidence.get(canonicalKeys[0]);
    requirements.push({
      id: group.length > 1 ? `group:${key}` : `skill:${canonicalKeys[0]}`,
      kind: group.length > 1 ? 'skill-group' : 'skill',
      label: group.length > 1 ? group.join(' or ') : group[0],
      tags: [...group],
      mandatory: true,
      section: ev?.section ?? null,
      minYears: null,
      excerpt: ev?.excerpt ?? null,
    });
    if (group.length === 1) {
      seenReqSkillKeys.add(canonicalKeys[0]);
    } else {
      for (const k of canonicalKeys) {
        if (!standaloneSkillKeys.has(k)) seenReqSkillKeys.add(k);
      }
    }
  }
  for (const g of keptAltGroups) {
    const key = [...g.keys].sort().join('|');
    if (!seenGroupKeys.has(key)) {
      seenGroupKeys.add(key);
      requirements.push({
        id: `group:${key}`,
        kind: 'skill-group',
        label: g.tags.join(' or '),
        tags: [...g.tags],
        mandatory: false,
        section: g.section ?? null,
        minYears: null,
        excerpt: g.excerpt ?? null,
      });
    }
    for (const k of g.keys) {
      if (!standaloneSkillKeys.has(k)) seenReqSkillKeys.add(k);
    }
  }
  for (const entry of picked) {
    if (seenReqSkillKeys.has(entry.canonical)) continue;
    const ev = bestEvidence.get(entry.canonical);
    requirements.push({
      id: `skill:${entry.canonical}`,
      kind: 'skill',
      label: entry.tag,
      tags: [entry.tag],
      mandatory: false,
      section: ev?.section ?? null,
      minYears: null,
      excerpt: ev?.excerpt ?? null,
    });
  }
  if (generalExperience) requirements.push(generalExperience);
  for (const req of skillExperienceReqs) requirements.push(req);
  for (const req of skillDepthReqs) {
    const groupKey = req.tags.map(canonicalTagKey).sort().join('|');
    if (seenSkillExpGroups.has(groupKey)) continue;
    requirements.push(req);
  }
  for (const req of skillProficiencyReqs) {
    const groupKey = req.tags.map(canonicalTagKey).sort().join('|');
    if (seenSkillExpGroups.has(groupKey) || seenSkillDepth.has(groupKey)) continue;
    requirements.push(req);
  }
  for (const excerpt of unverifiedRequirements) {
    const sha8 = createHash('sha256').update(excerpt).digest('hex').slice(0, 8);
    requirements.push({
      id: `unverified:${sha8}`,
      kind: 'other',
      label: excerpt,
      tags: [],
      mandatory: true,
      section: 'requirements',
      minYears: null,
      excerpt,
    });
  }

  return {
    tags: picked.map((entry) => entry.tag),
    fromTitle,
    fromRequirements,
    fromDescription,
    mustHaveTags,
    mustHaveGroups,
    alternativeGroups,
    unverifiedRequirements,
    descriptionUsed: lines.length > 0,
    tagEvidence,
    requirements,
  };
}

export function extractCvTags(text) {
  const raw = String(text ?? '');
  const plain = ` ${normalizeTag(raw)} `;
  const stats = [];
  ENTRIES.forEach((entry, order) => {
    let count = 0;
    let first = Number.POSITIVE_INFINITY;
    for (const phrase of entry.phrases) {
      const needle = ` ${phrase} `;
      let at = plain.indexOf(needle);
      while (at >= 0) {
        count += 1;
        if (at < first) first = at;
        at = plain.indexOf(needle, at + needle.length - 1);
      }
    }
    for (const re of entry.raw) {
      const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      for (const match of raw.matchAll(global)) {
        count += 1;
        if (match.index < first) first = match.index;
      }
    }
    if (count > 0) stats.push({ tag: entry.tag, count, first, order });
  });
  return stats
    .sort((a, b) => b.count - a.count || a.first - b.first || a.order - b.order)
    .slice(0, MAX_PROFILE_TAGS)
    .map((stat) => stat.tag);
}

export function readJobTags(home, jobId) {
  const job = findJob(readDocument(home, 'jobs'), jobId);
  return { jobId: job.id, title: job.title ?? null, ...extractJobTags({ title: job.title, description: readDescriptionText(home, job) }) };
}
