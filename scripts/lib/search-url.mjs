import { searchWorkTypes } from './location.mjs';
import { UserError } from './store.mjs';

export const SEARCH_BASE = 'https://www.linkedin.com/jobs/search/';
export const PAGE_SIZE = 25;
export const MAX_PAGES = 5;

const WORK_TYPE_CODES = { onsite: '1', remote: '2', hybrid: '3' };
const SENIORITY_CODES = { internship: '1', entry: '2', associate: '3', 'mid-senior': '4', director: '5', executive: '6' };
const POSTED_CODES = { day: 'r86400', week: 'r604800', month: 'r2592000' };
const SEARCH_HOST = /^(?:www\.|[a-z]{2}\.)?linkedin\.com$/;
const MAPPED_PARAMS = new Set(['keywords', 'geoId', 'location', 'f_TPR', 'f_WT', 'f_E', 'f_AL']);
const NOISE_PARAMS = new Set(['currentJobId', 'origin', 'refresh', 'position', 'pageNum', 'start', 'sortBy', 'trk', 'lipi', 'skipRedirect', 'infoNotice', 'originToLandingJobPostings', 'distance', 'geoUrn']);

export function keywordQuery(keywords) {
  return keywords
    .map((keyword) => String(keyword).replace(/"/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((keyword) => `"${keyword}"`)
    .join(' OR ');
}

function place(entry) {
  return typeof entry === 'string' ? { name: entry, geoId: null } : { name: entry.name, geoId: entry.geoId ?? null };
}

export function buildSearchUrl(search, location, page = 0) {
  const where = place(location);
  const params = new URLSearchParams();
  params.set('keywords', keywordQuery(search.keywords));
  if (where.geoId) params.set('geoId', where.geoId);
  params.set('location', where.name);
  params.set('f_TPR', POSTED_CODES[search.postedWithin] ?? POSTED_CODES.week);
  const filteredWorkTypes = searchWorkTypes(search, where.name);
  const activeWorkTypes = filteredWorkTypes.length > 0 ? filteredWorkTypes : (search.workTypes ?? []);
  const workTypes = activeWorkTypes.map((type) => WORK_TYPE_CODES[type]).filter(Boolean);
  if (workTypes.length > 0) params.set('f_WT', workTypes.join(','));
  const seniority = (search.seniority ?? []).map((level) => SENIORITY_CODES[level]).filter(Boolean);
  if (seniority.length > 0) params.set('f_E', seniority.join(','));
  if (search.easyApplyOnly === true) params.set('f_AL', 'true');
  params.set('sortBy', 'DD');
  if (page > 0) params.set('start', String(page * PAGE_SIZE));
  return `${SEARCH_BASE}?${params.toString()}`;
}

export function buildSearchUrls(profile, { pages = 1 } = {}) {
  const targets = [];
  for (const entry of profile.search.locations) {
    const where = place(entry);
    for (let page = 0; page < pages; page += 1) {
      targets.push({ location: where.name, geoId: where.geoId, page, url: buildSearchUrl(profile.search, where, page) });
    }
  }
  return targets;
}

function codes(raw, table) {
  const reverse = Object.fromEntries(Object.entries(table).map(([name, code]) => [code, name]));
  return String(raw ?? '')
    .split(',')
    .map((code) => reverse[code.trim()])
    .filter((name, index, all) => name && all.indexOf(name) === index);
}

function postedWithin(raw) {
  const match = /^r(\d+)$/.exec(String(raw ?? '').trim());
  if (!match) return null;
  const seconds = Number(match[1]);
  if (seconds <= 86400) return 'day';
  if (seconds <= 604800) return 'week';
  return 'month';
}

export function parseKeywords(raw) {
  return String(raw ?? '')
    .split(/\s+OR\s+/)
    .map((part) => part.replace(/^[\s"()]+|[\s"()]+$/g, '').replace(/\s+/g, ' '))
    .filter(Boolean);
}

export function parseSearchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new UserError('That is not a URL; paste the address of a LinkedIn job search page.');
  }
  if (url.protocol !== 'https:' || !SEARCH_HOST.test(url.hostname) || !url.pathname.startsWith('/jobs/search')) {
    throw new UserError('Paste the address of a LinkedIn job search page (https://www.linkedin.com/jobs/search...).');
  }
  const params = url.searchParams;
  const geoId = /^\d{1,15}$/.test(params.get('geoId') ?? '') ? params.get('geoId') : null;
  const name = (params.get('location') ?? '').trim().slice(0, 100) || null;
  const ignored = [...new Set([...params.keys()].filter((key) => !MAPPED_PARAMS.has(key) && !NOISE_PARAMS.has(key)))];
  return {
    keywords: parseKeywords(params.get('keywords')).slice(0, 10),
    location: { name, geoId },
    workTypes: codes(params.get('f_WT'), WORK_TYPE_CODES),
    seniority: codes(params.get('f_E'), SENIORITY_CODES),
    postedWithin: postedWithin(params.get('f_TPR')),
    easyApplyOnly: params.get('f_AL') === 'true',
    ignored,
  };
}

export const FILTER_KEYS = ['workType', 'seniority', 'postedWithin', 'easyApply'];
export const FILTER_WORDS = {
  workType: 'work type',
  seniority: 'seniority',
  postedWithin: 'posting date',
  easyApply: 'Easy Apply',
};
const POSTED_SECONDS = { 86400: 'day', 604800: 'week', 2592000: 'month' };

function parseFinalSearchParams(finalUrl) {
  if (typeof finalUrl !== 'string' || !finalUrl.trim()) return null;
  let url;
  try {
    url = new URL(finalUrl);
  } catch {
    return null;
  }
  if (!SEARCH_HOST.test(url.hostname) || !url.pathname.startsWith('/jobs/search')) return null;
  return url.searchParams;
}

function parseCodeListParam(raw, table) {
  const reverse = Object.fromEntries(Object.entries(table).map(([name, code]) => [code, name]));
  const codes = [];
  const values = [];
  for (const part of String(raw ?? '').split(',')) {
    const code = part.trim();
    if (!code) continue;
    if (!codes.includes(code)) codes.push(code);
    const value = reverse[code] ?? code;
    if (!values.includes(value)) values.push(value);
  }
  return { present: codes.length > 0, codes, values };
}

function parsePostedParam(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { present: false, seconds: null, value: null };
  const match = /^r(\d+)$/i.exec(text);
  if (!match) return { present: true, seconds: null, value: null };
  const seconds = Number(match[1]);
  return { present: true, seconds, value: POSTED_SECONDS[seconds] ?? `r${seconds}` };
}

function parseEasyApplyParam(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return { present: false, value: null };
  if (text === 'true') return { present: true, value: true };
  if (text === 'false') return { present: true, value: false };
  return { present: true, value: null };
}

function inspectCodeListFilter(param, table, reqParams, finalParams) {
  const req = parseCodeListParam(reqParams.get(param), table);
  const obs = finalParams ? parseCodeListParam(finalParams.get(param), table) : { present: false, codes: [], values: [] };
  if (!req.present) {
    return { param, requested: null, observed: obs.present ? obs.values : null, status: 'not-requested' };
  }
  if (finalParams === null) {
    return { param, requested: req.values, observed: null, status: 'unknown' };
  }
  if (!obs.present) {
    return { param, requested: req.values, observed: null, status: 'dropped' };
  }
  const kept = new Set(obs.codes);
  const status = req.codes.every((code) => kept.has(code)) ? 'kept' : 'dropped';
  return { param, requested: req.values, observed: obs.values, status };
}

function inspectPostedFilter(reqParams, finalParams) {
  const req = parsePostedParam(reqParams.get('f_TPR'));
  const obs = finalParams ? parsePostedParam(finalParams.get('f_TPR')) : { present: false, seconds: null, value: null };
  if (!req.present || req.seconds === null) {
    return { param: 'f_TPR', requested: null, observed: obs.value, status: 'not-requested' };
  }
  if (finalParams === null) {
    return { param: 'f_TPR', requested: req.value, observed: null, status: 'unknown' };
  }
  if (!obs.present) {
    return { param: 'f_TPR', requested: req.value, observed: null, status: 'dropped' };
  }
  if (obs.seconds === null) {
    return { param: 'f_TPR', requested: req.value, observed: null, status: 'unknown' };
  }
  return {
    param: 'f_TPR',
    requested: req.value,
    observed: obs.value,
    status: obs.seconds === req.seconds ? 'kept' : 'dropped',
  };
}

function inspectEasyApplyFilter(reqParams, finalParams) {
  const req = parseEasyApplyParam(reqParams.get('f_AL'));
  const obs = finalParams ? parseEasyApplyParam(finalParams.get('f_AL')) : { present: false, value: null };
  if (!req.present || req.value !== true) {
    return { param: 'f_AL', requested: null, observed: obs.value, status: 'not-requested' };
  }
  if (finalParams === null) {
    return { param: 'f_AL', requested: true, observed: null, status: 'unknown' };
  }
  if (!obs.present) {
    return { param: 'f_AL', requested: true, observed: null, status: 'dropped' };
  }
  if (obs.value === true) {
    return { param: 'f_AL', requested: true, observed: true, status: 'kept' };
  }
  if (obs.value === false) {
    return { param: 'f_AL', requested: true, observed: false, status: 'dropped' };
  }
  return { param: 'f_AL', requested: true, observed: null, status: 'unknown' };
}

export function inspectSearchFilters(requestedUrl, finalUrl) {
  let reqParams;
  try {
    reqParams = new URL(requestedUrl).searchParams;
  } catch {
    return {
      workType: { param: 'f_WT', requested: null, observed: null, status: 'not-requested' },
      seniority: { param: 'f_E', requested: null, observed: null, status: 'not-requested' },
      postedWithin: { param: 'f_TPR', requested: null, observed: null, status: 'not-requested' },
      easyApply: { param: 'f_AL', requested: null, observed: null, status: 'not-requested' },
    };
  }
  const finalParams = parseFinalSearchParams(finalUrl);
  return {
    workType: inspectCodeListFilter('f_WT', WORK_TYPE_CODES, reqParams, finalParams),
    seniority: inspectCodeListFilter('f_E', SENIORITY_CODES, reqParams, finalParams),
    postedWithin: inspectPostedFilter(reqParams, finalParams),
    easyApply: inspectEasyApplyFilter(reqParams, finalParams),
  };
}

export function droppedFiltersFromChecks(checks) {
  return FILTER_KEYS.filter((key) => checks?.[key]?.status === 'dropped');
}

export function droppedFilters(requestedUrl, finalUrl) {
  return droppedFiltersFromChecks(inspectSearchFilters(requestedUrl, finalUrl));
}

function formatFilterValue(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function formatFilterCheck(key, check) {
  const reqText = formatFilterValue(check?.requested) ?? 'none';
  const obsText = check?.status === 'unknown' ? 'unknown' : (formatFilterValue(check?.observed) ?? 'none');
  return `${FILTER_WORDS[key] ?? key}: requested ${reqText}, observed ${obsText}`;
}
