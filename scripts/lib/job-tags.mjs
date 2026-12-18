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
  { tag: 'go', kind: 'skill', bare: false, aliases: ['golang'], raw: [/\bGo\b(?!\s*-\s*to\b)(?!\s+(?:to|beyond|live|ahead|forward|above)\b)/] },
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
  { tag: 'sql', kind: 'skill' },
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
  return { tag: entry.tag, kind: entry.kind, canonical, phrases, raw: entry.raw ?? [] };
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

const PREFERRED_HEADINGS = [/\b(?:preferred|nice[\s-]to[\s-]haves?|bonus|pluses|plus points|extra credit|desired|good to have|great if|would be a plus|not required)\b/];
const VN_PREFERRED_HEADINGS = /\b(?:uu tien|diem cong|loi the|khong bat buoc|se la mot loi the|la mot loi the|ky nang uu tien)\b/;
const REQUIREMENT_HEADINGS = [
  /\b(?:requirements?|qualifications?|must[\s-]haves?)\b/,
  /\bwhat (?:you'?ll|you will|you) (?:need|bring|have)\b/,
  /\bwhat (?:you|we) (?:should have|require|value)\b/,
  /\bwhat we(?:'re| are) looking for\b/,
  /\b(?:who you are|about you|ideal candidate)\b/,
  /\byou (?:have|bring|will have|might be|may be)\b|\byou'll (?:have|bring|need)\b/,
  /\b(?:skills|experience) (?:and|&) (?:experience|skills|qualifications)\b/,
  /\bskills you'?ll need\b/,
  /\b(?:technologies we use|our tech)\b/,
  /\byour (?:experience|skills|background|profile)\b/,
];
const VN_REQUIREMENT_HEADINGS = [
  /\b(?:yeu cau cong viec|yeu cau ung vien|yeu cau chuyen mon|yeu cau ky nang|yeu cau bat buoc|yeu cau kinh nghiem|ky nang va kinh nghiem|ky nang & kinh nghiem|trinh do chuyen mon|kinh nghiem va ky nang)\b/,
  /^yeu cau$/,
];
const STRICT_MUST_HAVE_HEADINGS = /\bmust[\s-]haves?\b|\brequired (?:skills?|qualifications?|experience)\b|\bminimum requirements?\b/;
const MUST_HAVES_HEADING_RE = /\bmust[\s-]haves?\b/;
const MANDATORY_LINE_CUE_RE = /\b(?:must\s+have|must[\s-]have|mandatory|required)\b/i;
const VN_MANDATORY_LINE_CUE_RE = /\bbat buoc\b/;
const OPTIONAL_OR_EXAMPLE_RE = /(?:(?:^|[\s,(])e\.g\.(?=[\s,):]|$)|\b(?:not\s+required|not\s+necessary|no\s+required|optional|preferred|nice\s+to\s+have|is\s+a\s+plus|would\s+be\s+a\s+plus|bonus|helpful|beneficial|or\s+similar|such\s+as|for\s+example)\b)/i;
const UNVERIFIED_EXCLUSION_RE = /\b(?:not\s+required|not\s+necessary|no\s+required|beneficial|preferred|is\s+a\s+plus|would\s+be\s+a\s+plus|bonus|helpful|optional|used\s+under\s+license|trademark|equal\s+opportunity|privacy\s+policy)\b/i;
const VN_OPTIONAL_OR_EXCLUSION_RE = /\b(?:uu tien|khong bat buoc|diem cong|loi the|vi du|chang han|hoac tuong duong)\b/;
const CLEARANCE_REQ_RE = /\b(?:security\s+clearance|ts\/sci|secret\s+clearance|active\s+clearance|export\s+control)\b/i;
const LANGUAGE_REQ_RE = /\b(?:fluent|native|bilingual|professional\s+(?:working\s+)?proficiency)\s+(?:in\s+)?[a-z]+\b|\b(?:english|german|french|spanish|japanese|korean|mandarin|cantonese|chinese|vietnamese|dutch|italian|portuguese|polish|arabic)\s+(?:is\s+)?(?:required|mandatory)\b/i;
const LICENSE_REQ_RE = /\b(?:must\s+hold|requires?\s+(?:an?\s+)?(?:active\s+)?(?:valid\s+)?|active\s+).{0,40}\b(?:license|certification|certified|cpa|cfa|bar\s+admission)\b|\b(?:certification|license)\s+(?:is\s+)?(?:required|mandatory)\b/i;
const RESIDENCY_REQ_RE = /\b(?:must\s+(?:be\s+)?(?:reside|located|based|living|authorized|eligible\s+to\s+work)|citizenship\s+(?:is\s+)?required|u\.?s\.?\s+citizen(?:ship)?\s+(?:required|only))\b/i;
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
  'ky', 'nang', 'kha', 'giao', 'tiep', 'lam', 'viec', 'nhom', 'doc', 'lap', 'chu',
  'dong', 'trach', 'nhiem', 'tu', 'duy', 'logic', 'phan', 'tich', 'giai', 'quyet',
  'van', 'de', 'hoc', 'hoi', 'nhanh', 'can', 'than', 'ti', 'mi', 'nhiet', 'tinh',
  'dam', 'me', 'linh', 'hoat', 'chiu', 'duoc', 'ap', 'luc', 'cao', 'tot', 'manh',
  'vung', 'co', 'va', 'hoac', 'trong', 'moi', 'truong', 'bat', 'buoc', 'than', 'thai',
  'do', 'kinh', 'nghiem', 'phoi', 'hop', 'voi', 'cac', 'bo',
]);
const OTHER_HEADINGS = [/\b(?:benefits?|perks|compensation|salary|pay|about (?:us|the (?:company|team|role))|who we are|our (?:team|mission|culture|values)|what (?:you'?ll|you will) do|responsibilities|the role|the opportunity|equal (?:employment )?opportunity|eeo|how to apply|interview process|location|why join)\b/];
const VN_OTHER_HEADINGS = /\b(?:mo ta cong viec|quyen loi|phuc loi|che do dai ngo|ve cong ty|ve chung toi|gioi thieu cong ty|tai sao ban se yeu thich lam viec tai day|ly do de gia nhap|dia diem lam viec|thoi gian lam viec|thong tin lien he|cach thuc ung tuyen)\b/;

function foldVietnamese(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function headingOf(line) {
  if (line.startsWith('- ') || line.length > 80) return null;
  const text = line.replace(/[:：]\s*$/, '').replace(/^[#*\s]+|[*\s]+$/g, '').trim();
  if (!text || /[.!?]$/.test(text)) return null;
  const heading = text.toLowerCase().replace(/[‘’`]/g, "'");
  const foldedHeading = foldVietnamese(text).replace(/[‘’`]/g, "'");
  if (PREFERRED_HEADINGS.some((re) => re.test(heading)) || VN_PREFERRED_HEADINGS.test(foldedHeading)) {
    return { section: 'preferred', strictMustHave: false, mustHaves: false };
  }
  if (REQUIREMENT_HEADINGS.some((re) => re.test(heading)) || VN_REQUIREMENT_HEADINGS.some((re) => re.test(foldedHeading))) {
    return {
      section: 'requirements',
      strictMustHave: STRICT_MUST_HAVE_HEADINGS.test(heading) || /\byeu cau bat buoc\b/.test(foldedHeading),
      mustHaves: MUST_HAVES_HEADING_RE.test(heading) || /\byeu cau bat buoc\b/.test(foldedHeading),
    };
  }
  if (OTHER_HEADINGS.some((re) => re.test(heading)) || VN_OTHER_HEADINGS.test(foldedHeading)) {
    return { section: 'other', strictMustHave: false, mustHaves: false };
  }
  if (/[:：]\s*$/.test(line)) return { section: 'body', strictMustHave: false, mustHaves: false };
  return null;
}

function isPurelySoftSkillLine(line) {
  const folded = foldVietnamese(line);
  if (/\b\d+\+?\s*(?:years?|nam)\b|\b(?:bachelor|master|phd|degree|diploma|license|certification|certified|dai hoc|cu nhan|thac si|chung chi|bang cap)\b/i.test(folded)) {
    return false;
  }
  const tokens = folded
    .replace(/^[-*•]+\s*/, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);
  return tokens.every((token) => SOFT_SKILL_STOPWORDS.has(token));
}

function hasDisjunctiveSeparator(line) {
  const cleaned = line
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bci\/cd\b/gi, 'ci-cd');
  return /\bor\b/i.test(cleaned) || /\//.test(cleaned) || /\bhoac\b/.test(foldVietnamese(cleaned));
}

function cleanExcerpt(line) {
  return line.replace(/^[-*•]+\s*/, '').trim().slice(0, 140);
}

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

export function extractJobTags({ title = '', description = null } = {}) {
  const titleText = typeof title === 'string' ? title : '';
  const lines = (typeof description === 'string' ? description : '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== CLIP_NOTE);
  const picked = [];
  const seen = new Set();
  const add = (entry) => {
    if (picked.length >= MAX_JOB_TAGS || seen.has(entry.canonical)) return false;
    seen.add(entry.canonical);
    picked.push(entry);
    return true;
  };
  const titleFound = findTags(titleText, true).sort((a, b) => a.index - b.index);
  const fromTitle = titleFound
    .filter(({ entry }) => add(entry))
    .map(({ entry }) => entry.tag);
  const mustHaveGroups = [];
  const seenGroupKeys = new Set();
  const addMustHaveGroup = (entries) => {
    const unique = [];
    const seenMember = new Set();
    for (const entry of entries) {
      if (entry.kind !== 'skill' || seenMember.has(entry.canonical)) continue;
      seenMember.add(entry.canonical);
      unique.push(entry);
    }
    if (unique.length === 0) return;
    const key = unique.map((item) => item.canonical).sort().join('|');
    if (seenGroupKeys.has(key)) return;
    seenGroupKeys.add(key);
    mustHaveGroups.push(unique.map((item) => item.tag));
  };
  for (const { entry } of titleFound) {
    if (entry.kind === 'skill') addMustHaveGroup([entry]);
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

  const stats = new Map();
  let section = 'body';
  let strictMustHave = false;
  let mustHavesHeading = false;
  lines.forEach((line, lineIndex) => {
    const heading = headingOf(line);
    if (heading !== null) {
      section = heading.section;
      strictMustHave = heading.strictMustHave;
      mustHavesHeading = heading.mustHaves;
      return;
    }
    const foundOnLine = findTags(line, false).sort((a, b) => a.index - b.index);
    for (const { entry, index } of foundOnLine) {
      const stat = stats.get(entry.canonical) ?? { entry, required: 0, total: 0, first: lineIndex * 100000 + index };
      if (section === 'requirements') stat.required += 1;
      stat.total += 1;
      stats.set(entry.canonical, stat);
    }

    if (section === 'requirements' || section === 'body') {
      const isBullet = /^[-*•]\s+/.test(line);
      const foldedLine = foldVietnamese(line);
      if ((strictMustHave || MANDATORY_LINE_CUE_RE.test(line) || VN_MANDATORY_LINE_CUE_RE.test(foldedLine)) && !OPTIONAL_OR_EXAMPLE_RE.test(line) && !VN_OPTIONAL_OR_EXCLUSION_RE.test(foldedLine)) {
        const lineSkills = foundOnLine.map((item) => item.entry).filter((entry) => entry.kind === 'skill');
        const distinctCount = new Set(lineSkills.map((entry) => entry.canonical)).size;
        if (distinctCount >= 2 && hasDisjunctiveSeparator(line)) {
          addMustHaveGroup(lineSkills);
        } else {
          for (const entry of lineSkills) addMustHaveGroup([entry]);
        }
      }

      if (!UNVERIFIED_EXCLUSION_RE.test(line) && !VN_OPTIONAL_OR_EXCLUSION_RE.test(foldedLine)) {
        const skillCount = foundOnLine.filter((item) => item.entry.kind === 'skill').length;
        const hasClearance = CLEARANCE_REQ_RE.test(line);
        const hasLanguage = LANGUAGE_REQ_RE.test(line) && (section === 'requirements' || /\b(?:must|required|mandatory)\b/i.test(line) || VN_MANDATORY_LINE_CUE_RE.test(foldedLine));
        const hasLicense = LICENSE_REQ_RE.test(line) || (section === 'requirements' && isBullet && /\bcertification\b/i.test(line));
        const hasResidency = RESIDENCY_REQ_RE.test(line);
        const hasUnknownMustHave = ((mustHavesHeading && isBullet) || (section === 'requirements' && (/\bmust\s+have\b|\bmandatory\b|\brequired:\s/i.test(line) || VN_MANDATORY_LINE_CUE_RE.test(foldedLine))))
          && skillCount === 0
          && !isPurelySoftSkillLine(line);
        if (hasClearance || hasLanguage || hasLicense || hasResidency || hasUnknownMustHave) {
          addUnverified(line);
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
  return {
    tags: picked.map((entry) => entry.tag),
    fromTitle,
    fromRequirements,
    fromDescription,
    mustHaveTags,
    mustHaveGroups,
    unverifiedRequirements,
    descriptionUsed: lines.length > 0,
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
