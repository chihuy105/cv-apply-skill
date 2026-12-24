import { REGION_CODES, countryCode, countryName, isRegionName, parseCountryInput, placeParts } from './countries.mjs';
import { cleanText } from './jobs.mjs';
import { foldForMatch } from './text-fold.mjs';

const WORK_MODE_TOKENS = new Set([
  'remote',
  'hybrid',
  'onsite',
  'wfh',
  'workfromhome',
  'fullyremote',
  'remoteonly',
  'anywhere',
  'worldwide',
  'global',
]);

const CITY_COUNTRIES = new Map([
  // Vietnam
  ['hochiminh', 'VN'],
  ['hochiminhcity', 'VN'],
  ['hcmc', 'VN'],
  ['hcm', 'VN'],
  ['tphcm', 'VN'],
  ['saigon', 'VN'],
  ['thanhphohochiminh', 'VN'],
  ['hanoi', 'VN'],
  ['danang', 'VN'],
  ['haiphong', 'VN'],
  ['cantho', 'VN'],
  ['binhduong', 'VN'],
  ['dongnai', 'VN'],
  ['bacninh', 'VN'],
  ['nhatrang', 'VN'],
  ['hue', 'VN'],
  ['thuathienhue', 'VN'],
  ['vungtau', 'VN'],
  ['bariavungtau', 'VN'],
  ['quynhon', 'VN'],
  ['dalat', 'VN'],
  ['bienhoa', 'VN'],
  ['thuduc', 'VN'],
  ['thudaumot', 'VN'],
  ['bacgiang', 'VN'],
  ['haiduong', 'VN'],
  ['thainguyen', 'VN'],
  ['vinh', 'VN'],
  ['phuquoc', 'VN'],
  ['halong', 'VN'],
  ['quangninh', 'VN'],
  ['longan', 'VN'],
  ['hungyen', 'VN'],
  ['namdinh', 'VN'],
  // Global tech hubs
  ['singapore', 'SG'],
  ['tokyo', 'JP'],
  ['osaka', 'JP'],
  ['kyoto', 'JP'],
  ['yokohama', 'JP'],
  ['fukuoka', 'JP'],
  ['seoul', 'KR'],
  ['busan', 'KR'],
  ['taipei', 'TW'],
  ['taichung', 'TW'],
  ['kaohsiung', 'TW'],
  ['hongkong', 'HK'],
  ['bangkok', 'TH'],
  ['chiangmai', 'TH'],
  ['kualalumpur', 'MY'],
  ['penang', 'MY'],
  ['jakarta', 'ID'],
  ['bandung', 'ID'],
  ['bali', 'ID'],
  ['surabaya', 'ID'],
  ['manila', 'PH'],
  ['cebu', 'PH'],
  ['makati', 'PH'],
  ['taguig', 'PH'],
  ['bengaluru', 'IN'],
  ['bangalore', 'IN'],
  ['hyderabad', 'IN'],
  ['mumbai', 'IN'],
  ['pune', 'IN'],
  ['chennai', 'IN'],
  ['gurugram', 'IN'],
  ['gurgaon', 'IN'],
  ['noida', 'IN'],
  ['newdelhi', 'IN'],
  ['sydney', 'AU'],
  ['melbourne', 'AU'],
  ['brisbane', 'AU'],
  ['perth', 'AU'],
  ['adelaide', 'AU'],
  ['canberra', 'AU'],
  ['auckland', 'NZ'],
  ['wellington', 'NZ'],
  ['london', 'GB'],
  ['manchester', 'GB'],
  ['edinburgh', 'GB'],
  ['bristol', 'GB'],
  ['belfast', 'GB'],
  ['glasgow', 'GB'],
  ['dublin', 'IE'],
  ['berlin', 'DE'],
  ['munich', 'DE'],
  ['munchen', 'DE'],
  ['frankfurt', 'DE'],
  ['hamburg', 'DE'],
  ['stuttgart', 'DE'],
  ['cologne', 'DE'],
  ['koln', 'DE'],
  ['amsterdam', 'NL'],
  ['rotterdam', 'NL'],
  ['utrecht', 'NL'],
  ['eindhoven', 'NL'],
  ['paris', 'FR'],
  ['lyon', 'FR'],
  ['toulouse', 'FR'],
  ['zurich', 'CH'],
  ['geneva', 'CH'],
  ['basel', 'CH'],
  ['stockholm', 'SE'],
  ['gothenburg', 'SE'],
  ['warsaw', 'PL'],
  ['krakow', 'PL'],
  ['wroclaw', 'PL'],
  ['gdansk', 'PL'],
  ['prague', 'CZ'],
  ['brno', 'CZ'],
  ['barcelona', 'ES'],
  ['madrid', 'ES'],
  ['valencia', 'ES'],
  ['lisbon', 'PT'],
  ['porto', 'PT'],
  ['milan', 'IT'],
  ['rome', 'IT'],
  ['turin', 'IT'],
  ['toronto', 'CA'],
  ['vancouver', 'CA'],
  ['montreal', 'CA'],
  ['ottawa', 'CA'],
  ['calgary', 'CA'],
  ['waterloo', 'CA'],
  ['sanfrancisco', 'US'],
  ['newyork', 'US'],
  ['newyorkcity', 'US'],
  ['nyc', 'US'],
  ['seattle', 'US'],
  ['austin', 'US'],
  ['boston', 'US'],
  ['losangeles', 'US'],
  ['chicago', 'US'],
  ['denver', 'US'],
  ['atlanta', 'US'],
  ['miami', 'US'],
  ['sanjose', 'US'],
  ['sandiego', 'US'],
  ['mountainview', 'US'],
  ['paloalto', 'US'],
  ['menlopark', 'US'],
  ['sunnyvale', 'US'],
  ['redmond', 'US'],
  ['bellevue', 'US'],
  ['cupertino', 'US'],
  ['washingtondc', 'US'],
  ['dubai', 'AE'],
  ['abudhabi', 'AE'],
  ['telaviv', 'IL'],
  ['jerusalem', 'IL'],
  ['haifa', 'IL'],
  ['beijing', 'CN'],
  ['shanghai', 'CN'],
  ['shenzhen', 'CN'],
  ['guangzhou', 'CN'],
  ['hangzhou', 'CN'],
]);

const EXPLICIT_SHORT_CODES = new Map([
  ['US', 'US'],
  ['UK', 'GB'],
  ['GB', 'GB'],
  ['VN', 'VN'],
  ['SG', 'SG'],
  ['AU', 'AU'],
  ['DE', 'DE'],
  ['JP', 'JP'],
  ['KR', 'KR'],
  ['NL', 'NL'],
  ['FR', 'FR'],
  ['CH', 'CH'],
  ['IE', 'IE'],
  ['NZ', 'NZ'],
  ['ID', 'ID'],
  ['MY', 'MY'],
  ['TH', 'TH'],
  ['PH', 'PH'],
  ['TW', 'TW'],
  ['HK', 'HK'],
  ['AE', 'AE'],
  ['IL', 'IL'],
  ['PL', 'PL'],
  ['CZ', 'CZ'],
  ['SE', 'SE'],
  ['ES', 'ES'],
  ['PT', 'PT'],
  ['IT', 'IT'],
  ['CN', 'CN'],
  ['HN', 'VN'],
]);

const REGION_MEMBERS = Object.freeze({
  APAC: new Set(['VN', 'SG', 'JP', 'KR', 'TW', 'HK', 'TH', 'MY', 'ID', 'PH', 'IN', 'AU', 'NZ', 'CN', 'KH', 'LA', 'MM', 'BD', 'PK', 'LK', 'NP', 'BN', 'MO', 'MN']),
  SEA: new Set(['VN', 'SG', 'TH', 'MY', 'ID', 'PH', 'KH', 'LA', 'MM', 'BN', 'TL']),
  ANZ: new Set(['AU', 'NZ']),
  EUROPE: new Set([
    'AL', 'AD', 'AT', 'BA', 'BE', 'BG', 'BY', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR',
    'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MC', 'MD', 'ME', 'MK', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'RS',
    'RU', 'SE', 'SI', 'SK', 'SM', 'UA', 'VA', 'XK',
  ]),
  EU: new Set([
    'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV',
    'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
  ]),
  EMEA: new Set([
    'AL', 'AD', 'AT', 'BA', 'BE', 'BG', 'BY', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR',
    'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MC', 'MD', 'ME', 'MK', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'RS',
    'RU', 'SE', 'SI', 'SK', 'SM', 'UA', 'VA',
    'AE', 'BH', 'EG', 'IL', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SA', 'SY', 'TR', 'YE',
    'DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CM', 'CV', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI', 'DJ', 'GQ', 'ER', 'SZ', 'ET',
    'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY', 'MG', 'MW', 'ML', 'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'NG',
    'RW', 'ST', 'SN', 'SC', 'SL', 'SO', 'ZA', 'SS', 'SD', 'TZ', 'TG', 'TN', 'UG', 'ZM', 'ZW',
  ]),
  NORTH_AMERICA: new Set(['US', 'CA', 'MX']),
  LATAM: new Set(['AR', 'BO', 'BR', 'CL', 'CO', 'CR', 'CU', 'DO', 'EC', 'SV', 'GT', 'HN', 'MX', 'NI', 'PA', 'PY', 'PE', 'PR', 'UY', 'VE']),
  AMERICAS: new Set([
    'US', 'CA', 'MX', 'AR', 'BO', 'BR', 'CL', 'CO', 'CR', 'CU', 'DO', 'EC', 'SV', 'GT', 'HN', 'NI', 'PA', 'PY', 'PE',
    'PR', 'UY', 'VE',
  ]),
});

const REGION_LABELS = Object.freeze({
  APAC: 'APAC',
  SEA: 'Southeast Asia',
  ANZ: 'Australia & New Zealand',
  EUROPE: 'Europe',
  EU: 'EU',
  EMEA: 'EMEA',
  NORTH_AMERICA: 'North America',
  LATAM: 'Latin America',
  AMERICAS: 'Americas',
});

const REGION_INPUT_MAP = new Map();
for (const id of Object.keys(REGION_MEMBERS)) {
  REGION_INPUT_MAP.set(id.toLowerCase(), id);
  const label = REGION_LABELS[id];
  if (label) REGION_INPUT_MAP.set(label.toLowerCase(), id);
}

let stateNameCountriesCache = null;
function getStateNameCountries() {
  if (stateNameCountriesCache) return stateNameCountriesCache;
  const map = new Map();
  for (const [country, states] of Object.entries(REGION_CODES)) {
    for (const name of Object.values(states)) {
      const key = foldForMatch(name);
      if (!key) continue;
      const list = map.get(key) ?? [];
      if (!list.includes(country)) list.push(country);
      map.set(key, list);
    }
  }
  stateNameCountriesCache = map;
  return map;
}

export function regionContainsCountry(regionId, country) {
  const members = REGION_MEMBERS[regionId];
  return Boolean(members && typeof country === 'string' && members.has(country.trim().toUpperCase()));
}

export function regionLabel(regionId) {
  return REGION_LABELS[regionId] ?? null;
}

export function parseRegionInput(text) {
  if (typeof text !== 'string') return null;
  const key = text.trim().toLowerCase();
  return key ? (REGION_INPUT_MAP.get(key) ?? null) : null;
}

export function stateNameCountries(name) {
  const key = foldForMatch(name);
  if (!key) return [];
  return [...(getStateNameCountries().get(key) ?? [])];
}

function foldPlain(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function foldWords(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .map(foldForMatch)
    .filter(Boolean)
    .join(' ');
}

function stripWorkModes(text) {
  return cleanText(
    String(text ?? '')
      .replace(/\b(?:fully\s+remote|remote\s+only|work\s+from\s+home|on[\s-]?site|remote|hybrid|wfh|worldwide|global|anywhere)\b/gi, ' ')
      .replace(/\s*[-–|/:,]+\s*$/g, '')
      .replace(/^\s*[-–|/:,]+\s*/g, ''),
  );
}

function stateCodeCountries(token) {
  const upper = String(token ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(upper)) return [];
  const hits = [];
  for (const [country, codes] of Object.entries(REGION_CODES)) {
    if (Object.hasOwn(codes, upper)) hits.push(country);
  }
  return hits;
}

function resolveSinglePart(part, { allowShortCode = true } = {}) {
  const cleaned = stripWorkModes(part);
  if (!cleaned) return null;
  const trimmed = cleaned.trim();

  // Check explicit uppercase short codes like US, UK, VN, SG (but never bare CA)
  if (allowShortCode && /^[A-Z]{2}$/.test(trimmed)) {
    const code = EXPLICIT_SHORT_CODES.get(trimmed);
    if (code) return code;
  }
  if (/^[A-Z]{3}$/.test(trimmed)) {
    const code = countryCode(trimmed);
    if (code) return code;
  }

  // Exact country / alias match (avoid matching bare "ca")
  const folded = foldForMatch(trimmed);
  if (!folded || WORK_MODE_TOKENS.has(folded)) return null;
  if (folded === 'vn' && allowShortCode) return 'VN';
  if (folded === 'hn' && /^\s*hn\s*$/i.test(trimmed)) return 'VN';
  if (folded === 'hcm' || folded === 'tphcm' || folded === 'hcmc') return 'VN';
  if (folded === 'ca') return null;

  const byCountry = countryCode(trimmed);
  if (byCountry) return byCountry;

  const byCity = CITY_COUNTRIES.get(folded);
  if (byCity) return byCity;

  return null;
}

function resolveCommaSegment(segment) {
  const rawParts = segment
    .split(',')
    .map((p) => stripWorkModes(p))
    .filter(Boolean);
  if (rawParts.length === 0) return [];
  if (rawParts.length === 1) {
    const c = resolveSinglePart(rawParts[0], { allowShortCode: true });
    return c ? [c] : [];
  }

  const last = rawParts.at(-1).trim();
  const lastCountry = resolveSinglePart(last, { allowShortCode: true });
  const prev = rawParts.at(-2).trim();
  const prevStateHits = stateCodeCountries(prev);
  const prevStateNameHits = getStateNameCountries().get(foldForMatch(prev)) ?? [];

  // City, ST, Country (e.g., "New York, NY, USA" or "London, Ontario, Canada")
  if (lastCountry && rawParts.length >= 2) {
    if (rawParts.length >= 3 && (prevStateHits.includes(lastCountry) || prevStateNameHits.includes(lastCountry))) {
      return [lastCountry];
    }
    if (rawParts.length === 2) {
      const firstCountry = resolveSinglePart(rawParts[0], { allowShortCode: true });
      const firstIsExplicitCountry = Boolean(countryCode(rawParts[0]) || (/^[A-Z]{2,3}$/.test(rawParts[0]) && EXPLICIT_SHORT_CODES.has(rawParts[0])));
      if (firstIsExplicitCountry && firstCountry && firstCountry !== lastCountry) {
        return [firstCountry, lastCountry];
      }
      if (firstCountry && firstCountry !== lastCountry) {
        // Check if rawParts[0] is a known city in a DIFFERENT country vs a shared city like London, Canada
        const foldedFirst = foldForMatch(rawParts[0]);
        if (foldedFirst === 'london' && lastCountry === 'CA') return ['CA'];
        return [firstCountry, lastCountry];
      }
      return [lastCountry];
    }
    // Check if earlier parts are regions/districts of lastCountry
    return [lastCountry];
  }

  // City, ST (e.g., "San Francisco, CA" -> US, "Toronto, ON" -> CA, "Sydney, NSW" -> AU)
  if (/^[A-Z]{2,3}$/.test(last)) {
    const stateHits = stateCodeCountries(last);
    if (stateHits.length === 1) return stateHits;
    if (stateHits.length > 1) {
      const firstCountry = resolveSinglePart(rawParts[0], { allowShortCode: false });
      if (firstCountry && stateHits.includes(firstCountry)) return [firstCountry];
      return [stateHits[0]];
    }
  }

  // City, StateName (e.g., "Austin, Texas" or "Toronto, Ontario")
  const stateNameHits = getStateNameCountries().get(foldForMatch(last)) ?? [];
  if (stateNameHits.length === 1 && isRegionName(last)) {
    return stateNameHits;
  }

  // Fallback: resolve each comma part independently (e.g. "District 1, Ho Chi Minh City" or "HCMC, Singapore")
  const out = [];
  for (const part of rawParts) {
    const c = resolveSinglePart(part, { allowShortCode: true });
    if (c) out.push(c);
    else {
      const viaPlace = placeParts(part).country;
      if (viaPlace) out.push(viaPlace);
    }
  }
  return out;
}

function splitLocationSegments(text) {
  const normalized = cleanText(String(text ?? ''))
    .replace(/\(([^)]*)\)/g, ' | $1 | ')
    .replace(/\s+(?:or|hoac|hoặc)\s+/gi, ' | ');
  return normalized
    .split(/\s*(?:;|\||\n|\/)\s*|\s+[-–—]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function locationCountries(text) {
  const raw = cleanText(String(text ?? ''));
  if (!raw) return [];
  const found = new Set();
  for (const seg of splitLocationSegments(raw)) {
    for (const code of resolveCommaSegment(seg)) {
      if (code) found.add(code);
    }
  }
  return [...found].sort();
}

export function detectRegions(text) {
  const raw = cleanText(String(text ?? ''));
  if (!raw) return [];
  const plain = foldPlain(raw);
  const found = new Set();
  if (/\bapac\b|\basia[\s-]+pacific\b/.test(plain)) found.add('APAC');
  if (/\bsoutheast\s+asia\b|\bsouth[\s-]+east\s+asia\b|\basean\b|\bremote[\s-]+sea\b|\bsea\s+only\b|\bin\s+sea\b/.test(plain)) found.add('SEA');
  if (/\banz\b/.test(plain)) found.add('ANZ');
  if (/\bemea\b/.test(plain)) found.add('EMEA');
  if (/\beurope\b|\beuropean\b/.test(plain)) found.add('EUROPE');
  if (/\beu\b/.test(plain)) found.add('EU');
  if (/\bnorth\s+america\b|\bnamer\b/.test(plain)) found.add('NORTH_AMERICA');
  if (/\blatam\b|\blatin\s+america\b|\bsouth\s+america\b/.test(plain)) found.add('LATAM');
  if (/\bamericas\b/.test(plain)) found.add('AMERICAS');
  return [...found];
}

export function parseLocation(text) {
  const raw = cleanText(String(text ?? ''));
  const plain = foldPlain(raw);
  const countries = locationCountries(raw);
  const regions = detectRegions(raw);
  const isRemote = /\b(?:remote|wfh|work\s+from\s+home|fully\s+remote|remote\s+only|tu\s+xa)\b/.test(plain);
  const isWorldwide = /\b(?:worldwide|global|anywhere\s+in\s+the\s+world|work\s+from\s+anywhere)\b/.test(plain)
    || /\bremote\s*(?:[-–:/(]\s*)?anywhere\b/.test(plain);
  const isUnspecified = !raw || (countries.length === 0 && regions.length === 0 && !isWorldwide);
  return {
    raw,
    countries,
    regions,
    isRemote,
    isWorldwide,
    isUnspecified,
  };
}

export function resolveProfileCountries(profile) {
  const explicit = profile?.search?.firmLimits?.countries;
  if (Array.isArray(explicit) && explicit.length > 0) {
    const out = new Set();
    for (const item of explicit) {
      const parsed = parseCountryInput(item) ?? locationCountries(item)[0] ?? null;
      if (parsed) out.add(parsed);
    }
    return [...out].sort();
  }
  const locations = Array.isArray(profile?.search?.locations) ? profile.search.locations : [];
  const out = new Set();
  for (const loc of locations) {
    const name = typeof loc === 'string' ? loc : loc?.name;
    for (const code of locationCountries(name)) out.add(code);
  }
  return [...out].sort();
}

const SKIP_CUE_LINE = /\b(?:equal\s+opportunity|without\s+regard\s+to|relocation\s+assistance|regardless\s+of\s+location|no\s+location\s+restriction)\b/;
const DESCRIPTION_VN_RE = /\b(?:vietnam|viet nam|ho chi minh(?: city)?|hcmc|tphcm|tp hcm|saigon|sai gon|hanoi|ha noi|da nang|danang)\b/;
const SEGMENT_VN_RE = /\b(?:vietnam|viet nam|ho chi minh(?: city)?|hcmc|tphcm|tp hcm|saigon|sai gon|hanoi|ha noi|da nang|danang|can tho|hai phong|nha trang|thu duc|binh duong|dong nai|vung tau|quy nhon|hue city)\b/;
const DESCRIPTION_EXCLUSION_RE = /\b(?:except|exclud(?:e|es|ing|ed)|not\s+(?:open|available|hiring|eligible|supported|permitted|able)|unable\s+to\s+hire|cannot\s+hire|can\s+t\s+hire|no\s+longer\s+hiring|outside(?:\s+of)?|other\s+than|ngoai\s+tru|khong\s+(?:tuyen|ap\s+dung|ho\s+tro)(?:\s+tai|\s+o)?)\b/;
const DESCRIPTION_ELIGIBLE_RE = /\b(?:hiring|hire|open|eligible|eligibility|available|based|located|residing|reside|living|work(?:ing)?|candidates?|applicants?|employees?|remote|countries|locations?|hubs?|offices?|teams?|authorized|authorised|welcomed?|accept(?:s|ing)?)\b/;
const OFFICE_ONLY_RE = /\b(?:office[\s-]?based|on[\s-]?site|onsite|in[\s-]?office)\b/i;
const REMOTE_CUE_RE = /\b(?:remote|home[\s-]?based|work[\s-]?from[\s-]?home|wfh|distributed|anywhere|worldwide|global)\b/i;
const HYBRID_RE = /\bhybrid\b/i;
const STRIP_WORK_MODE_RE = /\b(?:fully\s+remote|remote\s+only|remote\s+roles?|home\s+based|work\s+from\s+home|on\s+site|remote|wfh|distributed|flexible|virtual|hybrid|onsite|office|based|roles?|only|in|or|and|the)\b/g;
const ALLOWED_REGION_RE = /\b(?:asia pacific|southeast asia|south east asia|se asia|any location|global|worldwide|anywhere|international|apac|asean)\b/g;

function resolveCuePlace(placeText) {
  const countries = new Set(locationCountries(placeText));
  const cleaned = cleanText(placeText);
  if (/\b(?:u\.?\s*s\.?|united\s+states)\b/i.test(cleaned)) countries.add('US');
  if (/\b(?:u\.?\s*k\.?|united\s+kingdom)\b/i.test(cleaned)) countries.add('GB');
  const regions = detectRegions(cleaned);
  return { countries: [...countries], regions };
}

function chunkMentionsTargetCountry(foldedWords, rawChunk, target) {
  if (target === 'VN') {
    return DESCRIPTION_VN_RE.test(foldedWords) || locationCountries(rawChunk).includes('VN');
  }
  return locationCountries(rawChunk).includes(target);
}

export function descriptionConfirmsCountry(description, target = 'VN') {
  if (typeof description !== 'string' || !description.trim()) return false;
  const code = typeof target === 'string' && /^[A-Za-z]{2}$/.test(target.trim()) ? target.trim().toUpperCase() : null;
  if (!code) return false;
  const chunks = description.split(/\n+|(?<=[.!?])\s+/);
  let confirmed = false;
  for (const chunk of chunks) {
    const folded = foldWords(chunk);
    if (!folded || !chunkMentionsTargetCountry(folded, chunk, code)) continue;
    if (DESCRIPTION_EXCLUSION_RE.test(folded)) return false;
    if (DESCRIPTION_ELIGIBLE_RE.test(folded)) confirmed = true;
  }
  return confirmed;
}

export function extractDescriptionCountryCues(description) {
  const raw = String(description ?? '');
  if (!raw.trim()) return { restrictedCountries: [], eligibleCountries: [], excludedCountries: [], restrictedRegions: [] };
  const restrictedCountries = new Set();
  const eligibleCountries = new Set();
  const excludedCountries = new Set();
  const restrictedRegions = new Set();

  const enRestrictPatterns = [
    /\b(u\.?\s*s\.?|united\s+states|uk|united\s+kingdom|canada|eu|europe|emea|apac|sea|southeast\s+asia|latam|north\s+america|australia|singapore|vietnam|viet\s+nam)\s+only\b/gi,
    /\b(?:must\s+(?:reside|live|be\s+(?:located|based))|residents?\s+of|authori[sz]ed\s+to\s+work\s+in|eligible\s+to\s+work\s+in|only\s+hiring\s+in|hiring\s+only\s+in|remote\s+(?:within|in))\s+(?:the\s+)?([a-z0-9\s,&/-]{2,60}?)(?:\s+only)?(?=[.;,\n()]|$)/gi,
  ];
  const viRestrictPatterns = [
    /\bchi\s+tuyen\s+(?:ung\s+vien\s+)?tai\s+([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
    /\bbat\s+buoc\s+(?:sinh\s+song|cu\s+tru|lam\s+viec(?:\s+truc\s+tiep)?|o)\s+tai\s+([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
    /\bphai\s+(?:sinh\s+song|cu\s+tru|o|co\s+mat|lam\s+viec)\s+tai\s+([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
    /\bchi\s+danh\s+cho\s+(?:ung\s+vien\s+)?tai\s+([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
  ];
  const positivePatterns = [
    /\b(?:open\s+to\s+candidates\s+in|hiring\s+(?:remotely\s+)?in|remote\s+from|eligible\s+countries\s*:)\s+(?:the\s+)?([a-z0-9\s,&/-]{2,80}?)(?=[.;\n()]|$)/gi,
    /\b(?:tuyen\s+dung\s+tai|lam\s+viec\s+tai|ung\s+vien\s+tai)\s+([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
  ];
  const exclusionPlacePatterns = [
    /\b(?:except|exclud(?:e|es|ing|ed)|not\s+(?:open|available|hiring|eligible|supported|permitted|able)\s+(?:in|to|for)|unable\s+to\s+hire\s+in|cannot\s+hire\s+in|can't\s+hire\s+in|no\s+longer\s+hiring\s+in|outside\s+(?:of\s+)?|other\s+than|ngoai\s+tru|khong\s+(?:tuyen|ap\s+dung|ho\s+tro)(?:\s+tai|\s+o)?)\s+(?:the\s+)?([a-z0-9\s,&/-]{2,60}?)(?=[.;,\n()]|$)/gi,
  ];

  for (const line of raw.split(/\r?\n|[.!?]+/)) {
    const plain = foldPlain(cleanText(line));
    if (!plain || SKIP_CUE_LINE.test(plain)) continue;
    const words = foldWords(line);

    if (DESCRIPTION_EXCLUSION_RE.test(words)) {
      for (const pat of exclusionPlacePatterns) {
        pat.lastIndex = 0;
        for (const m of plain.matchAll(pat)) {
          const { countries } = resolveCuePlace(m[1]);
          for (const c of countries) excludedCountries.add(c);
        }
      }
      if (DESCRIPTION_VN_RE.test(words)) excludedCountries.add('VN');
      continue;
    }

    for (const pat of enRestrictPatterns) {
      pat.lastIndex = 0;
      for (const m of plain.matchAll(pat)) {
        const place = m[1];
        const { countries, regions } = resolveCuePlace(place);
        for (const c of countries) restrictedCountries.add(c);
        for (const r of regions) restrictedRegions.add(r);
      }
    }
    for (const pat of viRestrictPatterns) {
      pat.lastIndex = 0;
      for (const m of plain.matchAll(pat)) {
        const { countries, regions } = resolveCuePlace(m[1]);
        for (const c of countries) restrictedCountries.add(c);
        for (const r of regions) restrictedRegions.add(r);
      }
    }
    for (const pat of positivePatterns) {
      pat.lastIndex = 0;
      for (const m of plain.matchAll(pat)) {
        const { countries } = resolveCuePlace(m[1]);
        for (const c of countries) eligibleCountries.add(c);
      }
    }
  }

  return {
    restrictedCountries: [...restrictedCountries].sort(),
    eligibleCountries: [...eligibleCountries].sort(),
    excludedCountries: [...excludedCountries].sort(),
    restrictedRegions: [...restrictedRegions].sort(),
  };
}

function formatCountries(codes) {
  return codes.map((code) => countryName(code) || code).join(', ');
}

function regionExcludesAll(regionId, allowedCountries) {
  const members = REGION_MEMBERS[regionId];
  if (!members) return false;
  return allowedCountries.every((c) => !members.has(c));
}

function regionIncludesAny(regionId, allowedCountries) {
  const members = REGION_MEMBERS[regionId];
  if (!members) return false;
  return allowedCountries.some((c) => members.has(c));
}

export function evaluateCountryEligibility({ location, description = null, allowedCountries = [] }) {
  const allowed = [...new Set(allowedCountries)].sort();
  const allowedSet = new Set(allowed);
  const parsed = parseLocation(location);
  const descCues = extractDescriptionCountryCues(description);
  const allowedNames = formatCountries(allowed);

  const base = {
    observedCountries: parsed.countries,
    observedRegions: parsed.regions,
    restrictedCountries: descCues.restrictedCountries,
    isRemoteOnly: parsed.isRemote && parsed.countries.length === 0 && parsed.regions.length === 0 && !parsed.isWorldwide,
    isWorldwide: parsed.isWorldwide,
    assumptions: [],
  };

  if (allowed.length === 0) {
    return {
      status: 'unknown',
      ...base,
      reason: 'No target countries could be resolved from the search profile.',
    };
  }

  // Description exclusion or restriction cues override even "Remote" or "Worldwide"
  const excludedAllowed = descCues.excludedCountries.filter((c) => allowedSet.has(c));
  if (excludedAllowed.length > 0) {
    return {
      status: 'fail',
      ...base,
      reason: `Job description excludes ${formatCountries(excludedAllowed)}.`,
    };
  }
  if (descCues.restrictedCountries.length > 0) {
    const anyRestrictedAllowed = descCues.restrictedCountries.some((c) => allowedSet.has(c));
    if (!anyRestrictedAllowed) {
      return {
        status: 'fail',
        ...base,
        reason: `Job description restricts eligibility to ${formatCountries(descCues.restrictedCountries)}, which excludes ${allowedNames}.`,
      };
    }
    if (parsed.countries.length > 0 && !parsed.countries.some((c) => allowedSet.has(c))) {
      return {
        status: 'fail',
        ...base,
        reason: `Job location is ${formatCountries(parsed.countries)}, which is outside your firm country limit (${allowedNames}).`,
      };
    }
    return { status: 'pass', ...base, reason: null };
  }

  if (parsed.countries.length > 0) {
    const anyAllowed = parsed.countries.some((c) => allowedSet.has(c));
    if (!anyAllowed) {
      return {
        status: 'fail',
        ...base,
        reason: `Job location is ${formatCountries(parsed.countries)}, which is outside your firm country limit (${allowedNames}).`,
      };
    }
    const excludedRegion = descCues.restrictedRegions.find((r) => regionExcludesAll(r, allowed));
    if (excludedRegion) {
      return {
        status: 'fail',
        ...base,
        reason: `Job description restricts eligibility to ${REGION_LABELS[excludedRegion] ?? excludedRegion}, which excludes ${allowedNames}.`,
      };
    }
    return { status: 'pass', ...base, reason: null };
  }

  // No explicit countries in job.location
  const allRegions = [...new Set([...parsed.regions, ...descCues.restrictedRegions])];
  if (allRegions.length > 0) {
    const excluding = allRegions.find((r) => regionExcludesAll(r, allowed));
    const including = allRegions.find((r) => regionIncludesAny(r, allowed));
    if (excluding && !including) {
      return {
        status: 'fail',
        ...base,
        reason: `Job location is ${REGION_LABELS[excluding] ?? excluding}, which excludes ${allowedNames}.`,
      };
    }
    if (including) {
      return {
        status: 'unknown',
        ...base,
        reason: `Job lists regional location ${REGION_LABELS[including] ?? including}, which may still restrict specific countries and needs review for ${allowedNames}.`,
      };
    }
  }

  if (descCues.eligibleCountries.some((c) => allowedSet.has(c))) {
    return { status: 'pass', ...base, reason: null };
  }

  if (parsed.isWorldwide) {
    return {
      status: 'pass',
      ...base,
      assumptions: ['Job states worldwide/anywhere remote eligibility; verify local payroll or contractor eligibility if needed.'],
      reason: null,
    };
  }

  if (parsed.isRemote) {
    return {
      status: 'unknown',
      ...base,
      reason: `"Remote" alone does not prove the job is open in ${allowedNames}.`,
    };
  }

  return {
    status: 'unknown',
    ...base,
    reason: parsed.raw
      ? `Could not determine country from job location "${parsed.raw}" for firm country limit (${allowedNames}).`
      : `Job has no location listed to verify firm country limit (${allowedNames}).`,
  };
}

export function locationMatchesProfile(jobLocation, profile, { description = null } = {}) {
  const allowedCountries = resolveProfileCountries(profile);
  if (allowedCountries.length === 0) {
    return { matched: true, status: 'pass', reason: null };
  }
  const result = evaluateCountryEligibility({ location: jobLocation, description, allowedCountries });
  const strict = profile?.search?.firmLimits?.country === true;
  return {
    matched: strict ? result.status === 'pass' : result.status !== 'fail',
    status: result.status,
    reason: result.reason,
  };
}

function isVietnamSegment(rawSegment) {
  const words = foldWords(rawSegment);
  if (words && SEGMENT_VN_RE.test(words)) return true;
  if (locationCountries(rawSegment).includes('VN')) return true;
  return false;
}

function isBroadOrApacSegment(rawSegment, { workType, country }) {
  if (workType === 'onsite') return false;
  if (country && country !== 'VN') return false;
  if (OFFICE_ONLY_RE.test(rawSegment)) return false;
  const hasRemoteCue = REMOTE_CUE_RE.test(rawSegment);
  if (HYBRID_RE.test(rawSegment) && !hasRemoteCue) return false;
  const words = foldWords(rawSegment);
  if (!words) return false;
  const remainder = words.replace(STRIP_WORK_MODE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (remainder === '') return hasRemoteCue;
  const leftover = remainder.replace(ALLOWED_REGION_RE, ' ').replace(/\s+/g, ' ').trim();
  return leftover === '';
}

export function matchBoardLocation({ location = null, extraLocations = [], country = null, workType = null, description = null, filter } = {}) {
  if (!filter) {
    return { matched: true, countryRule: null, countryRuleTarget: null, countryRuleConfirmedBy: null };
  }
  const countryCodeNorm = typeof country === 'string' && /^[A-Za-z]{2}$/.test(country.trim()) ? country.trim().toUpperCase() : null;
  const rawLocations = [location, ...(Array.isArray(extraLocations) ? extraLocations : [])].filter((s) => typeof s === 'string' && s.trim());
  const segments = rawLocations.flatMap((raw) => raw.split(/[;|]|\s+\/\s+|\s+\bor\b\s+/i).map((s) => s.trim()).filter(Boolean));

  if (countryCodeNorm === 'VN' || segments.some(isVietnamSegment)) {
    return { matched: true, countryRule: 'confirmed', countryRuleTarget: 'VN', countryRuleConfirmedBy: 'location' };
  }
  if (filter === 'vietnam') {
    return { matched: false, countryRule: null, countryRuleTarget: null, countryRuleConfirmedBy: null };
  }
  if (filter === 'apac-remote') {
    if (segments.some((segment) => isBroadOrApacSegment(segment, { workType, country: countryCodeNorm }))) {
      if (descriptionConfirmsCountry(description, 'VN')) {
        return { matched: true, countryRule: 'confirmed', countryRuleTarget: 'VN', countryRuleConfirmedBy: 'description' };
      }
      return { matched: true, countryRule: 'unconfirmed', countryRuleTarget: 'VN', countryRuleConfirmedBy: null };
    }
  }
  return { matched: false, countryRule: null, countryRuleTarget: null, countryRuleConfirmedBy: null };
}

export function unconfirmedCountryReason(job) {
  return `Location (${job?.location || 'Remote'}) does not confirm eligibility from Vietnam; verify country rules in the job ad before applying.`;
}

const PLACE_QUALIFIER_WORDS = /\b(?:greater|metropolitan|metro|capital|area|region)\b/gi;

export function resolvePlaceCountries(text) {
  const cleaned = cleanText(text);
  if (!cleaned) return [];
  const found = new Set();
  for (const segment of splitLocationSegments(cleaned)) {
    let codes = locationCountries(segment);
    if (codes.length === 0) {
      const stripped = cleanText(segment.replace(PLACE_QUALIFIER_WORDS, ' '));
      if (stripped) codes = locationCountries(stripped);
    }
    if (codes.length === 0 && isVietnamSegment(segment)) {
      codes = ['VN'];
    }
    for (const code of codes) found.add(code);
  }
  return [...found].sort();
}

export function workTypeCountriesFor(search, type) {
  const raw = search?.workTypeCountries;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return [];
  if (typeof type !== 'string' || !Object.hasOwn(raw, type) || raw[type] === undefined) return null;
  const entry = raw[type];
  if (!Array.isArray(entry)) return [];
  return entry.filter((item) => typeof item === 'string');
}

export function searchWorkTypes(search, placeName) {
  const workTypes = Array.isArray(search?.workTypes) ? search.workTypes : [];
  const placeCountries = resolvePlaceCountries(placeName);
  if (placeCountries.length === 0) return [...workTypes];
  const placeSet = new Set(placeCountries);
  return workTypes.filter((type) => {
    const allowed = workTypeCountriesFor(search, type);
    if (allowed === null) return true;
    return allowed.some((code) => placeSet.has(code));
  });
}

export function evaluateWorkTypePlace({ location, description = null, workType, allowedCountries }) {
  const allowed = Array.isArray(allowedCountries)
    ? [...new Set(allowedCountries.filter((code) => typeof code === 'string' && code.trim()))].sort()
    : [];
  if (workType === 'remote') {
    const res = evaluateCountryEligibility({ location, description, allowedCountries: allowed });
    return {
      status: allowed.length === 0 ? 'unknown' : res.status,
      countries: res.observedCountries,
      restrictedCountries: res.restrictedCountries,
    };
  }
  const countries = resolvePlaceCountries(location);
  const restrictedCountries = extractDescriptionCountryCues(description).restrictedCountries;
  if (allowed.length === 0 || countries.length === 0) {
    return { status: 'unknown', countries, restrictedCountries };
  }
  const allowedSet = new Set(allowed);
  const allowedHits = countries.filter((code) => allowedSet.has(code));
  if (allowedHits.length === 0) {
    return { status: 'fail', countries, restrictedCountries };
  }
  if (allowedHits.length < countries.length) {
    return { status: 'unknown', countries, restrictedCountries };
  }
  if (restrictedCountries.length > 0 && !restrictedCountries.some((code) => allowedSet.has(code))) {
    return { status: 'unknown', countries, restrictedCountries };
  }
  return { status: 'pass', countries, restrictedCountries };
}

const CITY_ALIASES = new Map([
  ['hochiminh', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['hochiminhcity', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['hcmc', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['hcm', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['tphcm', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['saigon', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['tphochiminh', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['thanhphohochiminh', { key: 'hochiminh', label: 'Ho Chi Minh City' }],
  ['hanoi', { key: 'hanoi', label: 'Hanoi' }],
  ['hn', { key: 'hanoi', label: 'Hanoi' }],
  ['thudohanoi', { key: 'hanoi', label: 'Hanoi' }],
  ['danang', { key: 'danang', label: 'Da Nang' }],
  ['dn', { key: 'danang', label: 'Da Nang' }],
  ['haiphong', { key: 'haiphong', label: 'Hai Phong' }],
  ['cantho', { key: 'cantho', label: 'Can Tho' }],
  ['bengaluru', { key: 'bengaluru', label: 'Bengaluru' }],
  ['bangalore', { key: 'bengaluru', label: 'Bengaluru' }],
  ['newyork', { key: 'newyork', label: 'New York' }],
  ['newyorkcity', { key: 'newyork', label: 'New York' }],
  ['nyc', { key: 'newyork', label: 'New York' }],
  ['sanfrancisco', { key: 'sanfrancisco', label: 'San Francisco' }],
  ['sf', { key: 'sanfrancisco', label: 'San Francisco' }],
  ['munich', { key: 'munich', label: 'Munich' }],
  ['munchen', { key: 'munich', label: 'Munich' }],
  ['cologne', { key: 'cologne', label: 'Cologne' }],
  ['koln', { key: 'cologne', label: 'Cologne' }],
  ['gurugram', { key: 'gurugram', label: 'Gurugram' }],
  ['gurgaon', { key: 'gurugram', label: 'Gurugram' }],
  ['hongkong', { key: 'hongkong', label: 'Hong Kong' }],
  ['hk', { key: 'hongkong', label: 'Hong Kong' }],
  ['singapore', { key: 'singapore', label: 'Singapore' }],
  ['sg', { key: 'singapore', label: 'Singapore' }],
]);

const CITY_STATE_KEYS = new Set(['singapore', 'hongkong']);

const DISTRICT_EXACT_NAMES = new Set([
  'binh thanh',
  'tan binh',
  'phu nhuan',
  'go vap',
  'cau giay',
  'ba dinh',
  'dong da',
  'thanh xuan',
  'hoan kiem',
  'hai ba trung',
]);

function stripCityDecorations(text) {
  let plain = foldPlain(cleanText(text));
  if (!plain) return '';
  plain = plain.replace(/^(?:tp\.\s*|tp\s+|thanh\s+pho\s+|city\s+of\s+|greater\s+|metropolitan\s+|metro\s+)+/, '');
  plain = plain.replace(/(?:\s+metropolitan\s+area|\s+city|\s+area|\s+metro|\s+region)+$/, '');
  return plain.trim();
}

export function canonicalCityKey(text) {
  const stripped = stripCityDecorations(text);
  if (!stripped) return '';
  const compact = stripped.replace(/[^\p{L}\p{N}]+/gu, '');
  if (!compact) return '';
  return CITY_ALIASES.get(compact)?.key ?? compact;
}

export function canonicalCityLabel(text) {
  const cleaned = cleanText(text);
  if (!cleaned) return '';
  const key = canonicalCityKey(cleaned);
  if (!key) return '';
  const alias = CITY_ALIASES.get(key);
  if (alias) return alias.label;
  return cleaned
    .replace(/^(?:tp\.?\s+|thành\s+phố\s+|thanh\s+pho\s+|city\s+of\s+|greater\s+|metropolitan\s+|metro\s+)/i, '')
    .replace(/\s+(?:metropolitan\s+area|city|area|metro|region)$/i, '')
    .trim() || cleaned;
}

function isDistrictToken(part) {
  const words = foldWords(part);
  if (!words) return false;
  if (/^(?:district|quan)\s+(?:\d+|[a-z]+)$/.test(words)) return true;
  if (/^q\s*\d+$/.test(words)) return true;
  if (/^(?:ward|phuong)\s+.+$/.test(words)) return true;
  return DISTRICT_EXACT_NAMES.has(words);
}

function isPureCountryOrRegionToken(part) {
  const trimmed = cleanText(part);
  if (!trimmed) return true;
  const key = canonicalCityKey(trimmed);
  if (CITY_STATE_KEYS.has(key)) return false;
  const folded = foldForMatch(trimmed);
  if (!folded || WORK_MODE_TOKENS.has(folded)) return true;
  if (/^[A-Z]{2,3}$/.test(trimmed)) {
    if (EXPLICIT_SHORT_CODES.has(trimmed) || countryCode(trimmed)) return true;
  }
  if (countryCode(trimmed)) return true;
  if (isRegionName(trimmed) || detectRegions(trimmed).length > 0) {
    const words = foldWords(trimmed).replace(/\b(?:apac|sea|emea|europe|european|eu|anz|latam|americas|north america|southeast asia|south east asia|asia pacific|worldwide|global|anywhere)\b/g, '').trim();
    if (!words) return true;
  }
  return false;
}

function isPureStateToken(part, hasPriorCity) {
  const trimmed = cleanText(part);
  if (!trimmed) return false;
  const key = canonicalCityKey(trimmed);
  if (CITY_ALIASES.has(key)) return false;
  if (/^[A-Z]{2,3}$/.test(trimmed) && stateCodeCountries(trimmed).length > 0) return true;
  const stateHits = stateNameCountries(trimmed);
  if (stateHits.length > 0 && (hasPriorCity || !CITY_COUNTRIES.has(foldForMatch(trimmed)))) {
    return true;
  }
  return false;
}

const ADDRESS_COMPONENT_RE = /\b(?:floor|tang|tower|toa(?:\s+nha)?|building|plaza|center|centre|street|road|avenue|boulevard|lane|alley|suite|ste|unit|room|lot|block|duong|pho|ngo|hem|so\s+\d+|ward|phuong|commune|xa|district|quan|huyen|thi\s+xa|khu\s+(?:do\s+thi|cong\s+nghiep|pho)|times\s+city|etown|viettel)\b|\S\s+\b(?:st|rd|ave|blvd)\.?(?:\s|$)/i;

function isKnownCityToken(part) {
  const cleaned = cleanText(part);
  if (!cleaned) return false;
  if (CITY_ALIASES.has(canonicalCityKey(cleaned))) return true;
  const stripped = foldForMatch(stripCityDecorations(cleaned));
  return Boolean(stripped && CITY_COUNTRIES.has(stripped));
}

function isAddressComponentToken(part) {
  const cleaned = cleanText(part);
  if (!cleaned) return false;
  if (isDistrictToken(cleaned)) return true;
  const plain = foldPlain(cleaned);
  if (/^\d+(?:\/\d+[a-z]?)*(?:st|nd|rd|th)?\b/i.test(plain)) return true;
  return ADDRESS_COMPONENT_RE.test(plain);
}

function isParenPlaceContainer(inner) {
  const trimmed = cleanText(inner);
  if (!trimmed) return false;
  const parts = trimmed.split(/[,;/|]/).map((p) => cleanText(p)).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.some((part) => (
    isKnownCityToken(part)
    || isDistrictToken(part)
    || isPureCountryOrRegionToken(part)
    || isPureStateToken(part, true)
  ));
}

function splitPlaceDashSegment(chunk) {
  const dashRe = /\s+[-–—]\s+/g;
  const out = [];
  let segStart = 0;
  for (const m of chunk.matchAll(dashRe)) {
    const left = chunk.slice(segStart, m.index).trim();
    const right = chunk.slice(m.index + m[0].length).trim();
    const combined = `${left} - ${right}`;
    const hasCommaAddress = combined.includes(',');
    let endsWithKnownCity = false;
    if (hasCommaAddress) {
      const commaParts = combined
        .split(',')
        .map((p) => stripWorkModes(p).replace(/^(?:in|at|tai|tại|o|ở)\s+/i, '').replace(/[.,;:!?]+$/g, '').trim())
        .filter(Boolean);
      while (commaParts.length > 0) {
        const tail = commaParts[commaParts.length - 1];
        if (isPureCountryOrRegionToken(tail) || (commaParts.length >= 2 && isPureStateToken(tail, true))) {
          commaParts.pop();
        } else {
          break;
        }
      }
      endsWithKnownCity = commaParts.length > 0 && isKnownCityToken(commaParts[commaParts.length - 1]);
    }
    const leftParts = left.split(',').map((p) => cleanText(p)).filter(Boolean);
    const leftIsCityOrRegionOrMode = leftParts.some((p) => (
      isKnownCityToken(p) || isPureCountryOrRegionToken(p) || stripWorkModes(p) === ''
    ));
    if (!endsWithKnownCity || leftIsCityOrRegionOrMode) {
      if (left) out.push(left);
      segStart = m.index + m[0].length;
    }
  }
  const rest = chunk.slice(segStart).trim();
  if (rest) out.push(rest);
  return out;
}

function extractCitiesFromPlaceText(rawText) {
  const cleaned = cleanText(rawText);
  if (!cleaned) return [];
  const houseNumbers = [];
  const withHouseMasked = cleaned.replace(/\b\d+(?:\/\d+[a-z]?)+\b/gi, (match) => {
    const placeholder = `\u0000HN${houseNumbers.length}\u0000`;
    houseNumbers.push(match);
    return placeholder;
  });
  const restoreHouseNumbers = (text) => text.replace(/\u0000HN(\d+)\u0000/g, (_, idx) => houseNumbers[Number(idx)]);
  const normalized = withHouseMasked
    .replace(/\(([^)]*)\)/g, (full, inner) => (isParenPlaceContainer(restoreHouseNumbers(inner)) ? ` | ${inner} | ` : full))
    .replace(/(?<!\d)\s+(?:or|and|&|hoac|hoặc)\s+(?!\d)/gi, ' | ');
  const primaryChunks = normalized
    .split(/\s*(?:;|\||\n|\/)\s*/)
    .map((s) => restoreHouseNumbers(s).trim())
    .filter(Boolean);
  const segments = primaryChunks.flatMap((chunk) => splitPlaceDashSegment(chunk));

  const found = new Map();
  for (const seg of segments) {
    const parts = seg
      .split(',')
      .map((p) => stripWorkModes(p).replace(/^(?:in|at|tai|tại|o|ở)\s+/i, '').replace(/[.,;:!?]+$/g, '').trim())
      .filter(Boolean);
    const coreParts = [...parts];
    while (coreParts.length > 0) {
      const tail = coreParts[coreParts.length - 1];
      if (isPureCountryOrRegionToken(tail) || (coreParts.length >= 2 && isPureStateToken(tail, true))) {
        coreParts.pop();
      } else {
        break;
      }
    }
    if (coreParts.length >= 2) {
      const last = coreParts[coreParts.length - 1];
      const lastKey = canonicalCityKey(last);
      const earlier = coreParts.slice(0, -1);
      if (
        isKnownCityToken(last)
        && earlier.every((p) => !isKnownCityToken(p) || (lastKey === 'hochiminh' && canonicalCityKey(p) === 'thuduc'))
        && earlier.some((p) => isAddressComponentToken(p) || (lastKey === 'hochiminh' && canonicalCityKey(p) === 'thuduc'))
      ) {
        if (lastKey && !found.has(lastKey)) {
          found.set(lastKey, { key: lastKey, label: canonicalCityLabel(last) });
        }
        continue;
      }
    }
    let segHasCity = false;
    for (const part of parts) {
      if (isDistrictToken(part)) continue;
      if (isAddressComponentToken(part)) continue;
      if (isPureCountryOrRegionToken(part)) continue;
      if (isPureStateToken(part, segHasCity)) continue;
      const key = canonicalCityKey(part);
      if (!key) continue;
      if (!found.has(key)) {
        found.set(key, { key, label: canonicalCityLabel(part) });
      }
      segHasCity = true;
    }
  }
  return [...found.values()];
}

const DESCRIPTION_CITY_LABELED_RE = /^(?:[-*•]\s*)?(?:work\s*location|workplace|office(?:\s+location)?|location|dia\s+diem\s+lam\s+viec|noi\s+lam\s+viec)\s*:\s*(.+)$/i;
const DESCRIPTION_CITY_INLINE_RE = /\b(?:hybrid\s+(?:in|at)|based\s+in|office\s+in|working\s+at\s+(?:our|the))\s+([a-z0-9\u00c0-\u024f\u1e00-\u1eff\s.,/&()-]{2,80}?)(?=\s+(?:office\b|\d+\s*days?|one\s+day|two\s+days|three\s+days|four\s+days|five\s+days|per\s+week|a\s+week|with\b|for\b|where\b)|[.;!\n()]|$)/gi;

function extractDescriptionCities(description) {
  if (typeof description !== 'string' || !description.trim()) return [];
  const found = new Map();
  const addCities = (placeText) => {
    for (const city of extractCitiesFromPlaceText(placeText)) {
      if (!found.has(city.key)) found.set(city.key, city);
    }
  };
  for (const rawLine of description.split(/\r?\n|(?<=[.!?])\s+/)) {
    const line = cleanText(rawLine);
    if (!line) continue;
    const foldedLine = foldPlain(line);
    if (/\b(?:headquartered|headquarters|hq|founded)\s+in\b/.test(foldedLine)) continue;
    const labeled = line.match(DESCRIPTION_CITY_LABELED_RE) ?? foldedLine.match(DESCRIPTION_CITY_LABELED_RE);
    if (labeled) {
      addCities(labeled[1]);
      continue;
    }
    DESCRIPTION_CITY_INLINE_RE.lastIndex = 0;
    for (const m of line.matchAll(DESCRIPTION_CITY_INLINE_RE)) {
      addCities(m[1]);
    }
  }
  return [...found.values()];
}

export function extractJobCities({ location, description = null } = {}) {
  const locationCities = extractCitiesFromPlaceText(location);
  const descriptionCities = extractDescriptionCities(description);
  return {
    cities: locationCities.length > 0 ? locationCities : descriptionCities,
    locationCities,
    descriptionCities,
  };
}

export function workTypeCitiesFor(search, type) {
  const raw = search?.workTypeCities;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return [];
  if (typeof type !== 'string' || !Object.hasOwn(raw, type) || raw[type] === undefined) return null;
  const entry = raw[type];
  if (!Array.isArray(entry)) return [];
  return entry.filter((item) => typeof item === 'string');
}

export function evaluateWorkTypeCities({ location, description = null, workType: _workType, allowedCities }) {
  const allowedMap = new Map();
  for (const raw of Array.isArray(allowedCities) ? allowedCities : []) {
    if (typeof raw !== 'string') continue;
    const key = canonicalCityKey(raw);
    if (!key) continue;
    if (!allowedMap.has(key)) allowedMap.set(key, canonicalCityLabel(raw));
  }
  const { cities, locationCities, descriptionCities } = extractJobCities({ location, description });
  if (allowedMap.size === 0 || cities.length === 0) {
    return { status: 'unknown', cities, matchedCities: [], unmatchedCities: [], conflictCities: [] };
  }
  const matchedCities = cities.filter((city) => allowedMap.has(city.key));
  const unmatchedCities = cities.filter((city) => !allowedMap.has(city.key));
  if (matchedCities.length === 0) {
    return { status: 'fail', cities, matchedCities, unmatchedCities, conflictCities: [] };
  }
  if (unmatchedCities.length > 0) {
    return { status: 'unknown', cities, matchedCities, unmatchedCities, conflictCities: [] };
  }
  if (locationCities.length > 0 && descriptionCities.length > 0 && !descriptionCities.some((city) => allowedMap.has(city.key))) {
    return { status: 'unknown', cities, matchedCities, unmatchedCities, conflictCities: descriptionCities };
  }
  return { status: 'pass', cities, matchedCities, unmatchedCities: [], conflictCities: [] };
}
