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
  const workTypes = (search.workTypes ?? []).map((type) => WORK_TYPE_CODES[type]).filter(Boolean);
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

export const FILTER_WORDS = { workType: 'work type', seniority: 'seniority' };
const DROPPABLE_FILTERS = [['f_WT', 'workType'], ['f_E', 'seniority']];

function filterCodes(raw) {
  return String(raw ?? '')
    .split(',')
    .map((code) => code.trim())
    .filter(Boolean);
}

export function droppedFilters(requestedUrl, finalUrl) {
  let requested;
  let final;
  try {
    requested = new URL(requestedUrl).searchParams;
    final = new URL(finalUrl).searchParams;
  } catch {
    return [];
  }
  return DROPPABLE_FILTERS.filter(([param]) => {
    const asked = filterCodes(requested.get(param));
    if (asked.length === 0) return false;
    const kept = new Set(filterCodes(final.get(param)));
    return asked.some((code) => !kept.has(code));
  }).map(([, name]) => name);
}
