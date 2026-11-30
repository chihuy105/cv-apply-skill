export const SEARCH_BASE = 'https://www.linkedin.com/jobs/search/';
export const PAGE_SIZE = 25;
export const MAX_PAGES = 5;

const WORK_TYPE_CODES = { onsite: '1', remote: '2', hybrid: '3' };
const SENIORITY_CODES = { internship: '1', entry: '2', associate: '3', 'mid-senior': '4', director: '5', executive: '6' };
const POSTED_CODES = { day: 'r86400', week: 'r604800', month: 'r2592000' };

export function keywordQuery(keywords) {
  return keywords
    .map((keyword) => String(keyword).replace(/"/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((keyword) => `"${keyword}"`)
    .join(' OR ');
}

export function buildSearchUrl(search, location, page = 0) {
  const params = new URLSearchParams();
  params.set('keywords', keywordQuery(search.keywords));
  params.set('location', location);
  params.set('f_TPR', POSTED_CODES[search.postedWithin] ?? POSTED_CODES.week);
  const workTypes = (search.workTypes ?? []).map((type) => WORK_TYPE_CODES[type]).filter(Boolean);
  if (workTypes.length > 0) params.set('f_WT', workTypes.join(','));
  const seniority = (search.seniority ?? []).map((level) => SENIORITY_CODES[level]).filter(Boolean);
  if (seniority.length > 0) params.set('f_E', seniority.join(','));
  params.set('sortBy', 'DD');
  if (page > 0) params.set('start', String(page * PAGE_SIZE));
  return `${SEARCH_BASE}?${params.toString()}`;
}

export function buildSearchUrls(profile, { pages = 1 } = {}) {
  const targets = [];
  for (const location of profile.search.locations) {
    for (let page = 0; page < pages; page += 1) {
      targets.push({ location, page, url: buildSearchUrl(profile.search, location, page) });
    }
  }
  return targets;
}
