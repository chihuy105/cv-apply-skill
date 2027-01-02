import { chmodSync, closeSync, copyFileSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BOARD_LOCATION_FILTERS, BOARD_PRESETS, getBoardPreset } from './board-presets.mjs';
import { CASE_REFUSED, CAUTIOUS_LIMIT_NOTE, linkedinDiscoveryGapStatus, linkedinPageBudgetStatus, linkedinRestStatus } from './linkedin-guard.mjs';
import { countryCode, isRegionName, parseCountryInput } from './countries.mjs';
import { EXCLUDABLE_LEVELS } from './firm-limits.mjs';
import { placeMatches } from './jobs.mjs';
import { canonicalCityKey, detectRegions, locationCountries, parseRegionInput, searchWorkTypes } from './location.mjs';
import { parseSearchUrl } from './search-url.mjs';
import { BOARD_NAME, BOARD_REGIONS, BOARD_SOURCES, SOURCES, TOPDEV_CLOSED_MESSAGE, VN_SOURCES, isRetiredSource } from './sources.mjs';
import { UserError, browserSessions } from './store.mjs';
import {
  APPLY_SOURCES,
  DAILY_CEILING,
  LINKEDIN_END_HOUR,
  LINKEDIN_MAX_PER_DAY,
  LINKEDIN_START_HOUR,
  activeSitePauses,
  UNLIMITED_CAP,
  capText,
  capToday,
  countLinkedinUtcDay,
  effectiveCap,
  effectiveCaps,
  linkedinCeiling,
  localDateOf,
  normalizeLimits,
  siteBlockLabel,
  siteDisplayName,
  submittedRecords,
  systemTimeZone,
  utcDateOf,
} from './apply-limits.mjs';

export { EXCLUDABLE_LEVELS };
export const WORK_TYPES = ['onsite', 'hybrid', 'remote'];
export const SENIORITY = ['internship', 'entry', 'associate', 'mid-senior', 'director', 'executive'];
export const POSTED_WITHIN = ['day', 'week', 'month'];
export const LOCATION_MODES = ['all', 'fallback'];
export const SALARY_PERIODS = ['year', 'month', 'hour'];
export const FIRM_LIMIT_KEYS = ['salary', 'country', 'seniority', 'workType', 'postedWithin'];
export const SALARY_BASES = ['gross', 'net'];
export const MIN_AGENT_BROWSER = '0.38.1';
export const BROWSER_PATHS = ['agent-browser', 'chrome'];
export const MAX_BOARDS = 50;
export const EXPERIENCE_LEVELS = ['junior', 'mid', 'senior', 'lead'];
export const SENIORITY_CUT_YEARS = Object.freeze({
  mid: 2,
  senior: 5,
  lead: 8,
});
export const MAX_EXPERIENCE_YEARS = 80;
export const MAX_PROFILE_TAGS = 50;
export const LOCAL_CV_ID = /^local-[0-9a-f]{16}$/;

export function isLocalCvId(value) {
  return typeof value === 'string' && LOCAL_CV_ID.test(value);
}

export function hasLocalPrefix(value) {
  return typeof value === 'string' && /^local-/i.test(value.trim());
}

function localPdfRefusal(profile) {
  return `Search profile ${profile.id} uses the local PDF CV "${profile.cvTitle}" as its CV file; to use another PDF, add it with cv local add <path> and save the profile with the cvId it prints.`;
}

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugify(name) {
  return String(name)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeCompanyName(name) {
  return String(name).normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

const LEGAL_SUFFIXES = new Set(['inc', 'incorporated', 'llc', 'ltd', 'limited', 'gmbh', 'jsc', 'corp', 'corporation', 'co', 'company', 'plc', 'pte', 'pty', 'sa', 'ag', 'bv', 'nv', 'srl', 'sas', 'oy', 'ab', 'kk', 'llp', 'lp', 'lda', 'ltda', 'sarl', 'spa', 'tnhh', 'cp']);
const LEGAL_PREFIXES = [['cong', 'ty', 'tnhh'], ['cong', 'ty', 'co', 'phan'], ['cong', 'ty', 'cp'], ['cong', 'ty']];

export function companyKey(name) {
  if (typeof name !== 'string') return '';
  const tokens = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  for (const prefix of LEGAL_PREFIXES) {
    if (tokens.length > prefix.length && prefix.every((token, index) => tokens[index] === token)) {
      tokens.splice(0, prefix.length);
      break;
    }
  }
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ');
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim()) throw new UserError(`${label} is required.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return trimmed;
}

function textList(value, label, maxItems, maxLength) {
  const list = value === undefined || value === null ? [] : value;
  if (!Array.isArray(list)) throw new UserError(`${label} must be a list.`);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const entry = text(item, `Each ${label} entry`, maxLength);
    const key = entry.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
  }
  if (out.length === 0) throw new UserError(`${label} needs at least one entry.`);
  if (out.length > maxItems) throw new UserError(`${label} allows at most ${maxItems} entries.`);
  return out;
}

function placeKey(name, geoId) {
  return JSON.stringify([name.trim().toLowerCase(), geoId]);
}

function savedLocationIds(profiles) {
  const known = new Set();
  for (const profile of Array.isArray(profiles) ? profiles : []) {
    const list = profile && profile.search && Array.isArray(profile.search.locations) ? profile.search.locations : [];
    for (const item of list) {
      if (item && typeof item === 'object' && typeof item.name === 'string' && item.geoId !== undefined && item.geoId !== null) known.add(placeKey(item.name, String(item.geoId)));
    }
  }
  return known;
}

function locationFromUrl(entry) {
  const parsed = parseSearchUrl(entry.searchUrl);
  const urlName = parsed.location.name;
  const given = entry.name === undefined || entry.name === null ? null : text(entry.name, 'Each search.locations name', 100);
  const name = given ?? urlName;
  if (!name) throw new UserError("That LinkedIn search URL names no place; add the place as LinkedIn shows it in the search's Location filter as name.");
  if (given !== null && urlName !== null && !placeMatches(given, urlName)) {
    throw new UserError(`search.locations name "${given}" does not match the place its LinkedIn search URL searched ("${urlName}"); use that place's name or leave name out.`);
  }
  const geoId = parsed.location.geoId;
  if (geoId === null) {
    throw new UserError(`The LinkedIn search URL for "${name}" carries no location id (geoId); pick the place from LinkedIn's location suggestions, search again and paste that address, or give the name alone without searchUrl.`);
  }
  const typed = entry.geoId === undefined || entry.geoId === null ? null : String(entry.geoId).trim();
  if (typed !== null && typed !== geoId) throw new UserError(`search.locations geoId for "${name}" differs from the location id in its LinkedIn search URL; leave geoId out.`);
  return { name, geoId };
}

function locationList(value, known = new Set()) {
  const list = value === undefined || value === null ? [] : value;
  if (!Array.isArray(list)) throw new UserError('search.locations must be a list.');
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const entry = typeof item === 'string' ? { name: item } : item;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UserError('Each search.locations entry must be a place name, an object with name, or an object with searchUrl.');
    let place;
    if (entry.searchUrl !== undefined && entry.searchUrl !== null) {
      place = locationFromUrl(entry);
    } else {
      const name = text(entry.name, 'Each search.locations name', 100);
      const raw = entry.geoId === undefined || entry.geoId === null ? null : String(entry.geoId).trim();
      if (raw !== null && !/^\d{1,15}$/.test(raw)) throw new UserError(`search.locations geoId for "${name}" must be digits only, as in LinkedIn's geoId URL parameter.`);
      if (raw !== null && !known.has(placeKey(name, raw))) {
        throw new UserError(`search.locations "${name}" has a location id (geoId) that did not come from LinkedIn; pass the LinkedIn search URL the user ran for that place as searchUrl, or leave geoId out.`);
      }
      place = { name, geoId: raw };
    }
    const key = place.name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(place);
    }
  }
  if (out.length === 0) throw new UserError('search.locations needs at least one entry.');
  if (out.length > 10) throw new UserError('search.locations allows at most 10 entries.');
  return out;
}

function enumList(value, label, allowed) {
  const list = value === undefined || value === null ? [] : value;
  if (!Array.isArray(list)) throw new UserError(`${label} must be a list.`);
  const out = [];
  for (const item of list) {
    if (!allowed.includes(item)) throw new UserError(`${label} entry "${item}" is not one of: ${allowed.join(', ')}.`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function minSalary(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new UserError('search.minSalary must be null or an object with amount, currency and period.');
  const { amount, currency, period, basis } = value;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) throw new UserError('search.minSalary.amount must be a positive number.');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new UserError('search.minSalary.currency must be a 3-letter ISO code such as USD.');
  if (!SALARY_PERIODS.includes(period)) throw new UserError(`search.minSalary.period must be one of: ${SALARY_PERIODS.join(', ')}.`);
  if (basis !== undefined && basis !== null) {
    if (typeof basis !== 'string' || !SALARY_BASES.includes(basis)) {
      throw new UserError(`search.minSalary.basis must be one of: ${SALARY_BASES.join(', ')}.`);
    }
    return { amount, currency, period, basis };
  }
  return { amount, currency, period };
}

const FIRM_LIMIT_ALLOWED_KEYS = new Set([...FIRM_LIMIT_KEYS, 'countries']);

function parseCountriesList(raw, label, max = 10) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) {
    throw new UserError(`${label} must be a list of 1 to ${max} country names or codes.`);
  }
  const resolved = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new UserError(`Each ${label} entry must be a country name or ISO code.`);
    }
    const direct = parseCountryInput(item);
    const fromLocation = direct ? null : locationCountries(item);
    const code = direct ?? (fromLocation && fromLocation.length === 1 ? fromLocation[0] : null);
    if (!code) {
      throw new UserError(`Unrecognized country "${item}" in ${label}.`);
    }
    resolved.add(code);
  }
  return [...resolved].sort();
}

function parseAcceptedTimezones(raw, label, max = 60) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) {
    throw new UserError(`${label} must be a list of 1 to ${max} country names, ISO codes, or known region names or IDs.`);
  }
  const resolved = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new UserError(`Each ${label} entry must be a country name, ISO code, or known region name or ID.`);
    }
    const code = parseCountryInput(item) ?? parseRegionInput(item);
    if (!code) {
      throw new UserError(`Unrecognized country or region "${item}" in ${label}.`);
    }
    resolved.add(code);
  }
  return [...resolved].sort();
}

function parseWorkTypeCountries(raw, { workTypes, firmLimits, locations }) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('search.workTypeCountries must be an object.');
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) return undefined;
  const out = {};
  for (const type of keys) {
    if (!WORK_TYPES.includes(type)) {
      throw new UserError(`search.workTypeCountries has unknown work type "${type}"; expected one of: ${WORK_TYPES.join(', ')}.`);
    }
    if (raw[type] === undefined) continue;
    if (!workTypes.includes(type)) {
      throw new UserError(`search.workTypeCountries.${type} requires "${type}" to be listed in search.workTypes.`);
    }
    out[type] = parseCountriesList(raw[type], `search.workTypeCountries.${type}`);
  }
  if (Object.keys(out).length === 0) return undefined;
  if (firmLimits?.workType === false) {
    throw new UserError('search.workTypeCountries cannot be used when search.firmLimits.workType is false, because the rule would not be enforced.');
  }
  for (const loc of locations) {
    if (searchWorkTypes({ workTypes, workTypeCountries: out }, loc.name).length === 0) {
      throw new UserError(`Search location "${loc.name}" has no allowed work type under search.workTypeCountries; remove "${loc.name}" from search.locations or allow a work type there.`);
    }
  }
  return out;
}

const CITY_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\p{Cf}]/u;
const BROAD_PLACE_TOKENS = new Set(['worldwide', 'global', 'anywhere', 'remote', 'hybrid', 'onsite']);

function parseCitiesList(raw, label, { allowedCountries = null, max = 20 } = {}) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) {
    throw new UserError(`${label} must be a list of 1 to ${max} city names.`);
  }
  const out = [];
  const seenKeys = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new UserError(`Each ${label} entry must be a non-empty city name.`);
    }
    const trimmed = item.trim();
    if (trimmed.length > 80) {
      throw new UserError(`Each ${label} entry must be at most 80 characters.`);
    }
    if (CITY_CONTROL_CHAR_RE.test(trimmed)) {
      throw new UserError(`Each ${label} entry cannot contain control or invisible formatting characters.`);
    }
    const key = canonicalCityKey(trimmed);
    if (!key) {
      throw new UserError(`Unrecognized city "${trimmed}" in ${label}.`);
    }
    const isCityState = key === 'singapore' || key === 'hongkong';
    if (!isCityState) {
      if (countryCode(trimmed) || parseCountryInput(trimmed)) {
        throw new UserError(`"${trimmed}" in ${label} is a country, not a city; use search.workTypeCountries for country limits.`);
      }
      if (isRegionName(trimmed) || detectRegions(trimmed).length > 0 || BROAD_PLACE_TOKENS.has(key)) {
        throw new UserError(`"${trimmed}" in ${label} is a region or broad place, not a city; use search.workTypeCountries for country limits.`);
      }
    }
    if (Array.isArray(allowedCountries) && allowedCountries.length > 0) {
      const resolvedCountries = locationCountries(trimmed);
      if (resolvedCountries.length === 1 && !allowedCountries.includes(resolvedCountries[0])) {
        throw new UserError(`City "${trimmed}" in ${label} is in ${resolvedCountries[0]}, which is excluded by search.workTypeCountries.`);
      }
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function parseWorkTypeCities(raw, { workTypes, firmLimits, workTypeCountries }) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('search.workTypeCities must be an object.');
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) return undefined;
  const out = {};
  for (const type of keys) {
    if (!WORK_TYPES.includes(type)) {
      throw new UserError(`search.workTypeCities has unknown work type "${type}"; expected one of: ${WORK_TYPES.join(', ')}.`);
    }
    if (raw[type] === undefined) continue;
    if (!workTypes.includes(type)) {
      throw new UserError(`search.workTypeCities.${type} requires "${type}" to be listed in search.workTypes.`);
    }
    out[type] = parseCitiesList(raw[type], `search.workTypeCities.${type}`, {
      allowedCountries: workTypeCountries?.[type] ?? null,
    });
  }
  if (Object.keys(out).length === 0) return undefined;
  if (firmLimits?.workType === false) {
    throw new UserError('search.workTypeCities cannot be used when search.firmLimits.workType is false, because the rule would not be enforced.');
  }
  return out;
}

function parseFirmLimits(raw, { locations, workTypes, seniority, minSalary: parsedMinSalary }) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UserError('search.firmLimits must be an object.');

  for (const key of Object.keys(raw)) {
    if (!FIRM_LIMIT_ALLOWED_KEYS.has(key)) {
      throw new UserError(`search.firmLimits has unknown key "${key}".`);
    }
  }

  const out = {};
  for (const key of FIRM_LIMIT_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) {
      if (typeof raw[key] !== 'boolean') throw new UserError(`search.firmLimits.${key} must be true or false.`);
      out[key] = raw[key];
    }
  }

  if (raw.countries !== undefined && raw.countries !== null) {
    out.countries = parseCountriesList(raw.countries, 'search.firmLimits.countries');
  }

  if (out.countries !== undefined && out.country !== true) {
    throw new UserError('search.firmLimits.countries applies only when search.firmLimits.country is true.');
  }
  if (out.salary === true && !parsedMinSalary) {
    throw new UserError('search.firmLimits.salary requires search.minSalary to be set.');
  }
  if (out.country === true) {
    const resolvedCountries = out.countries && out.countries.length > 0
      ? out.countries
      : locations.flatMap((loc) => locationCountries(loc.name));
    if (resolvedCountries.length === 0) {
      throw new UserError('search.firmLimits.country requires at least one country in search.locations or search.firmLimits.countries.');
    }
  }
  if (out.seniority === true && seniority.length === 0) {
    throw new UserError('search.firmLimits.seniority requires at least one entry in search.seniority.');
  }
  if (out.workType === true && workTypes.length === 0) {
    throw new UserError('search.firmLimits.workType requires at least one entry in search.workTypes.');
  }

  return Object.keys(out).length === 0 ? undefined : out;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return null;
  return text(value, label, max);
}

function optionalTextList(value, label, maxItems, maxLength) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list.`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const entry = text(item, `Each ${label} entry`, maxLength);
    const key = entry.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
  }
  if (out.length > maxItems) throw new UserError(`${label} allows at most ${maxItems} entries.`);
  return out;
}

export function seniorityFromYears(years) {
  if (typeof years !== 'number' || !Number.isFinite(years) || years < 0 || years > MAX_EXPERIENCE_YEARS) {
    throw new UserError(`yearsOfExperience must be a number between 0 and ${MAX_EXPERIENCE_YEARS}.`);
  }
  if (years >= SENIORITY_CUT_YEARS.lead) return 'lead';
  if (years >= SENIORITY_CUT_YEARS.senior) return 'senior';
  if (years >= SENIORITY_CUT_YEARS.mid) return 'mid';
  return 'junior';
}

function findProfile(doc, id) {
  const profile = doc.profiles.find((item) => item.id === id);
  if (!profile) throw new UserError(`No search profile with id "${id}"; run profile list to see the ids.`);
  return profile;
}

const REVIEW_VERDICTS = ['passed', 'flagged'];

function profileReview(raw, basedOnCvId, now) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (basedOnCvId === null) throw new UserError('review applies only to a tailored CV copy, which needs basedOnCvId.');
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UserError('review must be an object with verdict and protectedFieldsMatch.');
  if (!REVIEW_VERDICTS.includes(raw.verdict)) throw new UserError(`review.verdict must be one of: ${REVIEW_VERDICTS.join(', ')}.`);
  if (typeof raw.protectedFieldsMatch !== 'boolean') throw new UserError('review.protectedFieldsMatch must be true or false, exactly as create_cv_variant returned it.');
  const reviewedAt = typeof raw.reviewedAt === 'string' && !Number.isNaN(Date.parse(raw.reviewedAt)) ? raw.reviewedAt : now;
  return { verdict: raw.verdict, protectedFieldsMatch: raw.protectedFieldsMatch, reviewedAt };
}

export function upsertProfile(doc, input, now = new Date().toISOString(), { localCv = () => null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The profile must be a JSON object.');
  const name = text(input.name, 'name', 60);
  const id = input.id === undefined || input.id === null ? slugify(name) : input.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new UserError('id must be lowercase letters, digits and single dashes; give a name with at least one letter or digit.');
  const description = text(input.description, 'description', 500);
  const cvId = text(input.cvId, 'cvId', 100);
  const cvTitle = text(input.cvTitle, 'cvTitle', 200);
  const basedOnCvId = optionalText(input.basedOnCvId, 'basedOnCvId', 100);
  if (basedOnCvId !== null && basedOnCvId === cvId) {
    throw new UserError('basedOnCvId cannot be the same as cvId.');
  }
  if (hasLocalPrefix(cvId) && !isLocalCvId(cvId)) {
    throw new UserError(`cvId ${cvId} looks like a local CV id but is not one; copy the cvId that cv local add or cv local list printed.`);
  }
  if (hasLocalPrefix(basedOnCvId)) {
    throw new UserError('A tailored CV copy needs a CVBuilderKit CV as its source; a local PDF CV cannot be one.');
  }
  const local = isLocalCvId(cvId) ? localCv(cvId) : null;
  if (isLocalCvId(cvId)) {
    if (!local) throw new UserError(`No local CV ${cvId}; add the PDF with cv local add <path> first.`);
    if (basedOnCvId !== null) throw new UserError('A local PDF CV is an original CV; leave basedOnCvId out for it.');
  }
  const yearsOfExperience = input.yearsOfExperience === undefined || input.yearsOfExperience === null
    ? null
    : (() => {
        seniorityFromYears(input.yearsOfExperience);
        return input.yearsOfExperience;
      })();
  let experienceLevel = null;
  if (input.experienceLevel !== undefined && input.experienceLevel !== null) {
    if (typeof input.experienceLevel !== 'string' || !EXPERIENCE_LEVELS.includes(input.experienceLevel)) {
      throw new UserError(`experienceLevel must be one of: ${EXPERIENCE_LEVELS.join(', ')}.`);
    }
    experienceLevel = input.experienceLevel;
  } else if (yearsOfExperience !== null) {
    experienceLevel = seniorityFromYears(yearsOfExperience);
  }
  const tags = optionalTextList(input.tags, 'tags', MAX_PROFILE_TAGS, 100);
  const review = profileReview(input.review, basedOnCvId, now);
  const search = input.search === undefined || input.search === null ? {} : input.search;
  if (typeof search !== 'object' || Array.isArray(search)) throw new UserError('search must be an object.');
  const postedWithin = search.postedWithin === undefined || search.postedWithin === null ? 'week' : search.postedWithin;
  if (!POSTED_WITHIN.includes(postedWithin)) throw new UserError(`search.postedWithin must be one of: ${POSTED_WITHIN.join(', ')}.`);
  const locationMode = search.locationMode === undefined || search.locationMode === null ? 'all' : search.locationMode;
  if (!LOCATION_MODES.includes(locationMode)) throw new UserError(`search.locationMode must be one of: ${LOCATION_MODES.join(', ')}.`);
  const clash = doc.profiles.find((item) => item.cvId === cvId && item.id !== id);
  if (clash) throw new UserError(`CV ${cvId} already backs search profile "${clash.id}"; each category CV has exactly one search profile.`);
  const existing = doc.profiles.find((item) => item.id === id);
  const keptReview = existing && existing.cvId === cvId && (existing.basedOnCvId ?? null) === basedOnCvId && basedOnCvId !== null ? existing.review ?? null : null;
  const parsedLocations = locationList(search.locations, savedLocationIds(doc.profiles));
  const parsedWorkTypes = enumList(search.workTypes, 'search.workTypes', WORK_TYPES);
  const parsedSeniority = enumList(search.seniority, 'search.seniority', SENIORITY);
  const parsedExcludedLevels = enumList(search.excludedLevels, 'search.excludedLevels', EXCLUDABLE_LEVELS);
  const parsedWorkRightCountries = search.workRightCountries === undefined || search.workRightCountries === null
    || (Array.isArray(search.workRightCountries) && search.workRightCountries.length === 0)
    ? undefined
    : parseCountriesList(search.workRightCountries, 'search.workRightCountries', 60);
  const parsedAcceptedTimezones = search.acceptedTimezones === undefined || search.acceptedTimezones === null
    || (Array.isArray(search.acceptedTimezones) && search.acceptedTimezones.length === 0)
    ? undefined
    : parseAcceptedTimezones(search.acceptedTimezones, 'search.acceptedTimezones', 60);
  const levelOverlap = parsedExcludedLevels.filter((level) => parsedSeniority.includes(level));
  if (levelOverlap.length > 0) {
    throw new UserError(`search.excludedLevels cannot include ${levelOverlap.join(', ')} because ${levelOverlap.length === 1 ? 'it is' : 'they are'} also listed in search.seniority.`);
  }
  const parsedMinSalary = minSalary(search.minSalary);
  const firmLimits = parseFirmLimits(search.firmLimits, {
    locations: parsedLocations,
    workTypes: parsedWorkTypes,
    seniority: parsedSeniority,
    minSalary: parsedMinSalary,
  });
  const workTypeCountries = parseWorkTypeCountries(search.workTypeCountries, {
    workTypes: parsedWorkTypes,
    firmLimits,
    locations: parsedLocations,
  });
  const workTypeCities = parseWorkTypeCities(search.workTypeCities, {
    workTypes: parsedWorkTypes,
    firmLimits,
    workTypeCountries,
  });
  const onsiteSources = parseOnsiteSources(search.onsiteSources, parsedWorkTypes);
  const profile = {
    id,
    name,
    description,
    cvId,
    cvTitle,
    basedOnCvId,
    yearsOfExperience,
    experienceLevel,
    tags,
    review: review !== undefined ? review : keptReview,
    search: {
      keywords: textList(search.keywords, 'search.keywords', 10, 100),
      locations: parsedLocations,
      locationMode,
      workTypes: parsedWorkTypes,
      seniority: parsedSeniority,
      postedWithin,
      easyApplyOnly: easyApplyOnly(search.easyApplyOnly),
      minSalary: parsedMinSalary,
      ...(firmLimits !== undefined ? { firmLimits } : {}),
      ...(workTypeCountries !== undefined ? { workTypeCountries } : {}),
      ...(workTypeCities !== undefined ? { workTypeCities } : {}),
      ...(onsiteSources !== undefined ? { onsiteSources } : {}),
      ...(parsedExcludedLevels.length > 0 ? { excludedLevels: parsedExcludedLevels } : {}),
      ...(parsedWorkRightCountries !== undefined ? { workRightCountries: parsedWorkRightCountries } : {}),
      ...(parsedAcceptedTimezones !== undefined ? { acceptedTimezones: parsedAcceptedTimezones } : {}),
    },
    pdf: local ? { autoGenerate: false, ownPdf: local.file } : existing && !isLocalCvId(existing.cvId) ? existing.pdf : { autoGenerate: true, ownPdf: null },
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
  if (existing) doc.profiles[doc.profiles.indexOf(existing)] = profile;
  else doc.profiles.push(profile);
  return profile;
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The job sites whose on-site jobs the profile accepts; on-site jobs from any other site are refused. Unset means every site. */
function parseOnsiteSources(raw, workTypes) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new UserError('search.onsiteSources must be a list of job site ids such as ["itviec"].');
  if (raw.length === 0) return undefined;
  if (!workTypes.includes('onsite')) throw new UserError('search.onsiteSources requires "onsite" to be listed in search.workTypes.');
  if (raw.length > 20) throw new UserError('search.onsiteSources can list at most 20 sites.');
  const out = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!SOURCE_ID.test(id)) throw new UserError('Each search.onsiteSources entry must be a job site id such as itviec or linkedin.');
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function easyApplyOnly(raw) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw new UserError('search.easyApplyOnly must be true or false.');
  return raw;
}

export function removeProfile(doc, id) {
  const profile = findProfile(doc, id);
  doc.profiles.splice(doc.profiles.indexOf(profile), 1);
  return profile;
}

export function setDailyCap(config, raw, acceptRisk, now = new Date().toISOString(), { target = 'all' } = {}) {
  if (!['all', 'linkedin', 'other'].includes(target)) {
    throw new UserError('The cap target must be linkedin or other.');
  }
  const capLabel = target === 'linkedin' ? 'LinkedIn daily cap' : target === 'other' ? 'daily cap for other job sites' : 'daily cap';
  const unlimited = String(raw ?? '').trim().toLowerCase() === UNLIMITED_CAP;
  if (unlimited && target !== 'other') throw new UserError('Only the daily cap for other job sites can be unlimited: use cap set other unlimited --accept-risk.');
  const value = unlimited ? Infinity : typeof raw === 'number' ? raw : /^\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : Number.NaN;
  if (!unlimited && (!Number.isSafeInteger(value) || value < 0)) throw new UserError(`The ${capLabel} must be a whole number, 0 or higher${target === 'other' ? ', or unlimited' : ''}.`);
  if (target === 'linkedin' && value > LINKEDIN_MAX_PER_DAY) throw new UserError(`The ${capLabel} can be at most ${LINKEDIN_MAX_PER_DAY}; cv-apply never sends more than ${LINKEDIN_MAX_PER_DAY} LinkedIn applications a day.`);
  if (target !== 'linkedin' && !unlimited && value > DAILY_CEILING) throw new UserError(`The ${capLabel} can be at most ${DAILY_CEILING}${target === 'other' ? ', or unlimited' : ''}; LinkedIn never sends more than ${LINKEDIN_MAX_PER_DAY} a day.`);
  if (value > 0 && acceptRisk !== true) {
    if (target === 'other') {
      throw new UserError('Setting the daily limit for other job sites above 0 needs --accept-risk, passed only after the user has read and accepted the automated-applying warning.');
    }
    throw new UserError('A daily cap above 0 needs --accept-risk, passed only after the user has read and accepted the LinkedIn account-ban warning.');
  }
  if (!config.autoSubmit || typeof config.autoSubmit !== 'object' || Array.isArray(config.autoSubmit)) {
    config.autoSubmit = { dailyCap: 0, riskAcceptedAt: null };
  }
  const prevLinkedin = effectiveCap(config, 'linkedin').dailyCap;
  const prevOtherCap = effectiveCap(config, 'other');
  const prevOther = prevOtherCap.unlimited ? UNLIMITED_CAP : prevOtherCap.dailyCap;
  if (target === 'all') {
    config.autoSubmit.dailyCap = value;
    delete config.autoSubmit.linkedinDailyCap;
    delete config.autoSubmit.otherSitesDailyCap;
  } else if (target === 'linkedin') {
    config.autoSubmit.dailyCap = value;
    config.autoSubmit.linkedinDailyCap = value;
    config.autoSubmit.otherSitesDailyCap = prevOther;
  } else {
    config.autoSubmit.dailyCap = prevLinkedin;
    config.autoSubmit.linkedinDailyCap = prevLinkedin;
    config.autoSubmit.otherSitesDailyCap = unlimited ? UNLIMITED_CAP : value;
  }
  if (value > 0) config.autoSubmit.riskAcceptedAt = now;
  return {
    ...config.autoSubmit,
    ...effectiveCap(config, target === 'all' ? null : target),
    target,
    linkedin: effectiveCap(config, 'linkedin'),
    otherSites: effectiveCap(config, 'other'),
  };
}

export function capStatus({ config, pending = null, applications = null, now = new Date().toISOString(), timeZone = systemTimeZone() }) {
  const records = recordsOf(applications, pending);
  const limits = normalizeLimits(pending && pending.limits);
  const cap = capToday(config, records, now, timeZone);
  const linkedinRamp = linkedinCeiling(limits, now);
  const linkedinUtcUsed = countLinkedinUtcDay(records, now);
  const sitePauses = activeSitePauses(limits, now, timeZone);
  const localDate = localDateOf(now, timeZone);
  const pausedToday = limits.pausedLocalDate === localDate;
  const linkedinPausedUtc = limits.linkedin.pausedUtcDate === utcDateOf(now);
  const parts = [
    `LinkedIn: ${cap.linkedin.usedToday} of ${cap.linkedin.effectiveCap} used today (${linkedinRamp.ceiling}/UTC day).`,
    cap.otherSites.unlimited ? `Other job sites: no daily limit (${cap.otherSites.usedToday} sent today).` : `Other job sites: ${cap.otherSites.usedToday} of ${cap.otherSites.effectiveCap} used today.`,
  ];
  if (pausedToday) {
    parts.push('All sending is stopped for the rest of today after two failed or unconfirmed submits in a row.');
  } else if (linkedinPausedUtc) {
    parts.push('LinkedIn sending is stopped for the rest of this UTC day.');
  }
  const pausedSites = Object.entries(sitePauses);
  if (pausedSites.length > 0) {
    parts.push(`Stopped for today: ${pausedSites.map(([site, entry]) => `${siteDisplayName(site)} (${siteBlockLabel(entry.kind)})`).join(', ')}.`);
  }
  return {
    localDate,
    linkedin: {
      ...cap.linkedin,
      ramp: {
        ...linkedinRamp,
        usedToday: linkedinUtcUsed,
        remaining: Math.max(0, linkedinRamp.ceiling - linkedinUtcUsed),
        utcDate: utcDateOf(now),
        pausedToday: linkedinPausedUtc,
      },
    },
    otherSites: cap.otherSites,
    pausedToday,
    sitePauses,
    summary: parts.join(' '),
  };
}

export const LINKEDIN_DETAIL_DEFAULT = 10;
export const LINKEDIN_DETAIL_MAX = 10;
export const LINKEDIN_DETAIL_SPARE = 3;

export function linkedinDetailLimit(config) {
  const stored = config && config.linkedinDetail && typeof config.linkedinDetail === 'object' && !Array.isArray(config.linkedinDetail) ? config.linkedinDetail.perRun : undefined;
  if (!Number.isSafeInteger(stored)) return LINKEDIN_DETAIL_DEFAULT;
  return Math.min(Math.max(stored, 0), LINKEDIN_DETAIL_MAX);
}

export function setLinkedinDetail(config, raw) {
  const value = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0 || value > LINKEDIN_DETAIL_MAX) {
    throw new UserError(`The number of LinkedIn job pages one discovery run may open must be a whole number from 0 to ${LINKEDIN_DETAIL_MAX}.`);
  }
  config.linkedinDetail = { perRun: value };
  return { linkedinDetail: { perRun: value, max: LINKEDIN_DETAIL_MAX } };
}

function recordsOf(applications, pending) {
  return submittedRecords(applications && Array.isArray(applications.applications) ? applications.applications : [], pending && Array.isArray(pending.pending) ? pending.pending : []);
}

export function linkedinDetailToday({ config, applications, pending, now, timeZone }) {
  const perRun = linkedinDetailLimit(config);
  const cap = capToday(config, recordsOf(applications, pending), now, timeZone, { bucket: 'linkedin' });
  const limits = normalizeLimits(pending && pending.limits);
  const pageBudget = linkedinPageBudgetStatus(limits, now, timeZone);
  const rest = linkedinRestStatus(limits, now, timeZone);
  const baseLimit = cap.remainingToday === 0 ? 0 : Math.min(perRun, cap.remainingToday + LINKEDIN_DETAIL_SPARE);
  let limit = baseLimit;
  let reason = null;
  if (perRun > 0 && cap.effectiveCap === 0) reason = 'The LinkedIn daily cap is 0, so cv-apply opens no LinkedIn job pages: it reads job pages only for jobs it can still apply to today.';
  else if (perRun > 0 && cap.remainingToday === 0) reason = `Today's LinkedIn daily cap of ${cap.effectiveCap} is used up, so cv-apply opens no LinkedIn job pages until tomorrow.`;
  if (rest.active) {
    limit = 0;
    if (perRun > 0 && reason === null) {
      const why = rest.kind === CASE_REFUSED ? 'LinkedIn asked cv-apply to stop' : 'the current network could not reach LinkedIn';
      reason = `LinkedIn is resting until ${rest.untilLocal.local} (${rest.untilLocal.timeZone}, ${rest.until}) because ${why}, so cv-apply opens no LinkedIn job pages.`;
    }
  } else if (baseLimit > pageBudget.remaining) {
    limit = pageBudget.remaining;
    if (perRun > 0 && limit === 0 && reason === null) {
      reason = `Today's cautious limit of ${pageBudget.limit} LinkedIn page loads is used up until ${pageBudget.resetsAtLocal.local} (${timeZone}, ${pageBudget.resetsAt}). ${CAUTIOUS_LIMIT_NOTE}`;
    }
  }
  return { perRun, spare: LINKEDIN_DETAIL_SPARE, remainingToday: cap.remainingToday, limit, reason };
}

function linkedinDetailStatus(options) {
  const today = linkedinDetailToday(options);
  return { perRun: today.perRun, max: LINKEDIN_DETAIL_MAX, spare: today.spare, today: today.limit };
}

export const COMPANY_APPLY_NOTICE = 'cv-apply will fill and send company job forms in a browser window you can watch. Some sites use automatic checks against automated forms; cv-apply stops at any check and never gets past one.';

export function linkedinApplyWarning() {
  return `LinkedIn's User Agreement forbids bots, browser extensions and AI agents that automate activity on LinkedIn, and applying with cv-apply is that kind of automation. LinkedIn may restrict or permanently ban this account, and you could lose your connections and messages. cv-apply applies from its own browser window that you signed in to yourself, at most ${LINKEDIN_MAX_PER_DAY} applications a day (counted per UTC day), one at a time, 4 to 9 minutes apart and only between ${String(LINKEDIN_START_HOUR).padStart(2, '0')}:00 and ${LINKEDIN_END_HOUR}:00 your time. It stops all LinkedIn applying at any LinkedIn limit, warning or security check and never gets past one, but it cannot make this safe. Do you accept this risk for this account?`;
}

export function applySettings(config) {
  const raw = config.apply && typeof config.apply === 'object' && !Array.isArray(config.apply) ? config.apply : {};
  const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : {};
  const off = raw.linkedinOff && typeof raw.linkedinOff === 'object' && typeof raw.linkedinOff.reason === 'string' && typeof raw.linkedinOff.at === 'string' ? raw.linkedinOff : null;
  const unattendedRaw = raw.unattended && typeof raw.unattended === 'object' && !Array.isArray(raw.unattended) ? raw.unattended : null;
  const aiRaw = unattendedRaw && unattendedRaw.aiAnswers && typeof unattendedRaw.aiAnswers === 'object' && !Array.isArray(unattendedRaw.aiAnswers) ? unattendedRaw.aiAnswers : null;
  const aiAnswers = aiRaw && typeof aiRaw.enabledAt === 'string'
    ? { enabledAt: aiRaw.enabledAt, riskAcceptedAt: typeof aiRaw.riskAcceptedAt === 'string' ? aiRaw.riskAcceptedAt : aiRaw.enabledAt }
    : null;
  const unattended = unattendedRaw && typeof unattendedRaw.enabledAt === 'string'
    ? { enabledAt: unattendedRaw.enabledAt, riskAcceptedAt: typeof unattendedRaw.riskAcceptedAt === 'string' ? unattendedRaw.riskAcceptedAt : unattendedRaw.enabledAt, aiAnswers }
    : null;
  const autopilotRaw = raw.autopilot && typeof raw.autopilot === 'object' && !Array.isArray(raw.autopilot) ? raw.autopilot : null;
  const autopilot = autopilotRaw && typeof autopilotRaw.enabledAt === 'string'
    ? { enabledAt: autopilotRaw.enabledAt, riskAcceptedAt: typeof autopilotRaw.riskAcceptedAt === 'string' ? autopilotRaw.riskAcceptedAt : autopilotRaw.enabledAt }
    : null;
  const linkedinOwnEmailRaw = raw.linkedinOwnEmail && typeof raw.linkedinOwnEmail === 'object' && !Array.isArray(raw.linkedinOwnEmail) ? raw.linkedinOwnEmail : null;
  const linkedinOwnEmail = linkedinOwnEmailRaw && typeof linkedinOwnEmailRaw.enabledAt === 'string'
    ? { enabledAt: linkedinOwnEmailRaw.enabledAt, riskAcceptedAt: typeof linkedinOwnEmailRaw.riskAcceptedAt === 'string' ? linkedinOwnEmailRaw.riskAcceptedAt : linkedinOwnEmailRaw.enabledAt }
    : null;
  const itviecUnattendedRaw = raw.itviecUnattended && typeof raw.itviecUnattended === 'object' && !Array.isArray(raw.itviecUnattended) ? raw.itviecUnattended : null;
  const itviecUnattended = itviecUnattendedRaw
    && typeof itviecUnattendedRaw.enabledAt === 'string'
    && !Number.isNaN(Date.parse(itviecUnattendedRaw.enabledAt))
    && (itviecUnattendedRaw.riskAcceptedAt === undefined || itviecUnattendedRaw.riskAcceptedAt === null || (typeof itviecUnattendedRaw.riskAcceptedAt === 'string' && !Number.isNaN(Date.parse(itviecUnattendedRaw.riskAcceptedAt))))
    ? {
      enabledAt: itviecUnattendedRaw.enabledAt,
      riskAcceptedAt: typeof itviecUnattendedRaw.riskAcceptedAt === 'string' ? itviecUnattendedRaw.riskAcceptedAt : itviecUnattendedRaw.enabledAt,
    }
    : null;
  const startDateRaw = raw.startDate && typeof raw.startDate === 'object' && !Array.isArray(raw.startDate) ? raw.startDate : null;
  const startDate = startDateRaw
    && Number.isInteger(startDateRaw.daysAfterApplying)
    && startDateRaw.daysAfterApplying >= 0
    && startDateRaw.daysAfterApplying <= 365
    && typeof startDateRaw.updatedAt === 'string'
    && !Number.isNaN(Date.parse(startDateRaw.updatedAt))
    ? {
      daysAfterApplying: startDateRaw.daysAfterApplying,
      weekendToMonday: startDateRaw.weekendToMonday !== false,
      updatedAt: startDateRaw.updatedAt,
    }
    : null;
  config.apply = {
    sources,
    linkedinApplyRiskAcceptedAt: typeof raw.linkedinApplyRiskAcceptedAt === 'string' ? raw.linkedinApplyRiskAcceptedAt : null,
    linkedinOff: off,
    unattended,
    autopilot,
    linkedinOwnEmail,
    itviecUnattended,
    startDate,
  };
  return config.apply;
}

export function listApplySources(config) {
  const { sources } = applySettings(config);
  return APPLY_SOURCES.map((source) => {
    const enabledAt = sources[source] && typeof sources[source].enabledAt === 'string' ? sources[source].enabledAt : null;
    return { source, label: SOURCES[source].label, on: enabledAt !== null, enabledAt };
  });
}

function applySource(raw) {
  if (APPLY_SOURCES.includes(raw)) return raw;
  throw new UserError(`The apply source must be one of: ${APPLY_SOURCES.join(', ')}.`);
}

export function enableApply(config, raw, acceptRisk, now = new Date().toISOString()) {
  const source = applySource(raw);
  const apply = applySettings(config);
  const first = !apply.sources[source] || typeof apply.sources[source].enabledAt !== 'string';
  if (source === 'linkedin') {
    if (acceptRisk !== true) throw new UserError(`${linkedinApplyWarning()} Turning on LinkedIn applying needs --accept-risk, passed only after the user has read this warning and answered yes.`);
    apply.linkedinApplyRiskAcceptedAt = now;
    apply.linkedinOff = null;
  }
  if (first) apply.sources[source] = { enabledAt: now };
  return { source, on: true, notice: source !== 'linkedin' && first ? COMPANY_APPLY_NOTICE : null, sources: listApplySources(config) };
}

export function disableApply(config, raw) {
  const source = applySource(raw);
  delete applySettings(config).sources[source];
  return { source, on: false, sources: listApplySources(config) };
}

export const UNATTENDED_NOTICE = 'With unattended sending on, cv-apply sends the applications for jobs you shortlisted without asking you before each one, once every check passes: at most your daily cap, one at a time and several minutes apart. Each application goes out in your name, you are answerable for what it says, and cv-apply cannot recall it once it is sent. Some employers treat applications they see as automated less favourably. cv-apply stops and leaves the job for you at any human check, emailed code, error, or question it does not know or has no saved answer for. You can turn it off at any time with apply unattended off. Do you want cv-apply to send applications without asking you each time?';

export function enableUnattended(config, acceptRisk, now = new Date().toISOString()) {
  const apply = applySettings(config);
  if (acceptRisk !== true) {
    throw new UserError(`${UNATTENDED_NOTICE} Turning on unattended sending needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  const aiAnswers = apply.unattended ? apply.unattended.aiAnswers : null;
  apply.unattended = { enabledAt: now, riskAcceptedAt: now, aiAnswers };
  return { unattended: true, enabledAt: now, riskAcceptedAt: now, aiAnswers: aiAnswers !== null, notice: UNATTENDED_NOTICE, cap: effectiveCap(config), caps: effectiveCaps(config) };
}

export function disableUnattended(config) {
  const apply = applySettings(config);
  const wasOn = apply.unattended !== null;
  const aiAnswersWasOn = Boolean(apply.unattended && apply.unattended.aiAnswers);
  apply.unattended = null;
  apply.autopilot = null;
  return { unattended: false, wasOn, aiAnswersWasOn };
}

export const AUTOPILOT_NOTICE = 'With autopilot on, cv-apply works on its own after setup: on each run it finds new jobs, shortlists the ones that match your CV at 75% or more and fit your search profile, answers their questions from your saved answers, and sends the applications without asking you, at most your daily cap a day, one at a time and several minutes apart, after a separate reviewer checked each filled form. You check the results afterwards on your CVBuilderKit applications page and in the report cv-apply prints. Each application goes out in your name, you are answerable for what it says, and cv-apply cannot recall it once it is sent. Some employers treat applications they see as automated less favourably. cv-apply stops and leaves a job for you at any human check, emailed code, error, or question it has no saved answer for; those jobs wait for you in the report. You can turn autopilot off at any time with autopilot off, which also turns unattended sending off. Do you want cv-apply to apply on its own from now on?';

export function enableAutopilot(config, acceptRisk, now = new Date().toISOString()) {
  applySettings(config);
  if (acceptRisk !== true) {
    throw new UserError(`${AUTOPILOT_NOTICE} Turning on autopilot needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  const unattended = enableUnattended(config, true, now);
  applySettings(config).autopilot = { enabledAt: now, riskAcceptedAt: now };
  return { autopilot: true, enabledAt: now, unattended: true, aiAnswers: unattended.aiAnswers, notice: AUTOPILOT_NOTICE, cap: effectiveCap(config), caps: effectiveCaps(config) };
}

export function disableAutopilot(config) {
  const apply = applySettings(config);
  const wasOn = apply.autopilot !== null;
  const { wasOn: unattendedWasOn } = disableUnattended(config);
  return { autopilot: false, wasOn, unattendedWasOn };
}

export const UNATTENDED_AI_ANSWERS_NOTICE = 'With AI answers on, during unattended sending the AI in your chat writes the answers to required free-text questions such as "Why do you want to join us?" from your CV and the job description, and cv-apply sends them without showing them to you first. A separate AI reviewer checks every filled form, these answers included, and nothing is sent unless it passes. The AI never writes answers to diversity (EEO), background-check, legal, salary, work-authorisation or notice-period questions, or to questions about facts only you know; a job with such a question still waits for you. Each AI-written answer is saved for that job only, marked as AI-written, and shows on your CVBuilderKit Application answers page once your answers sync. These answers go out in your name and cannot be recalled once sent. You can turn AI answers off at any time with apply unattended ai-answers off, and turning unattended sending off turns them off too. Do you want the AI to write and send these answers for you?';

export function enableUnattendedAiAnswers(config, acceptRisk, now = new Date().toISOString()) {
  const apply = applySettings(config);
  if (!apply.unattended) {
    throw new UserError('AI answers work only during unattended sending; turn unattended sending on first with apply unattended on --accept-risk.');
  }
  if (acceptRisk !== true) {
    throw new UserError(`${UNATTENDED_AI_ANSWERS_NOTICE} Turning on AI answers needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  apply.unattended.aiAnswers = { enabledAt: now, riskAcceptedAt: now };
  return { aiAnswers: true, enabledAt: now, riskAcceptedAt: now, notice: UNATTENDED_AI_ANSWERS_NOTICE };
}

export function disableUnattendedAiAnswers(config) {
  const apply = applySettings(config);
  const wasOn = Boolean(apply.unattended && apply.unattended.aiAnswers);
  if (apply.unattended) apply.unattended.aiAnswers = null;
  return { aiAnswers: false, wasOn };
}

export const LINKEDIN_OWN_EMAIL_NOTICE = 'When LinkedIn Easy Apply shows an email list that does not include your confirmed applicant email, cv-apply will keep the valid email address LinkedIn already selected without touching that dropdown. This sends an address from your LinkedIn account that you have not confirmed in cv-apply, and employers may reply to it. Whenever your confirmed applicant email is in LinkedIn\'s list, cv-apply still selects it, and any email field cv-apply types into (on LinkedIn or anywhere else) still uses your confirmed applicant email. If nothing is selected, a placeholder is selected, or a non-email value is shown, cv-apply still stops and never picks an address from the list. You can turn this off anytime with apply linkedin-own-email off. Do you want cv-apply to keep LinkedIn\'s own selected email when your confirmed email is not in the list?';

export function enableLinkedinOwnEmail(config, acceptRisk, now = new Date().toISOString()) {
  const apply = applySettings(config);
  if (acceptRisk !== true) {
    throw new UserError(`${LINKEDIN_OWN_EMAIL_NOTICE} Turning on LinkedIn own email needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  apply.linkedinOwnEmail = { enabledAt: now, riskAcceptedAt: now };
  return { linkedinOwnEmail: true, enabledAt: now, riskAcceptedAt: now, notice: LINKEDIN_OWN_EMAIL_NOTICE };
}

export function disableLinkedinOwnEmail(config) {
  const apply = applySettings(config);
  const wasOn = apply.linkedinOwnEmail !== null;
  apply.linkedinOwnEmail = null;
  return { linkedinOwnEmail: false, wasOn };
}

export const ITVIEC_UNATTENDED_NOTICE = 'With unattended ITviec applying on, cv-apply can submit ITviec applications in your own signed-in Google Chrome without opening a separate Terminal window or asking you to approve the CV upload or type send. Before it runs, your Mac must be awake and Google Chrome must be open and signed in to ITviec with the Claude in Chrome extension connected. For each shortlisted ITviec job that passes your job rules and your daily limit for other job sites, cv-apply opens one ITviec tab, fills only your confirmed details and saved answers (never AI-written answers), uploads your chosen CV PDF, and gives a readback of every field, the CV name and size, the job, and the job rules check (with no screenshots) to a separate read-only AI reviewer. Nothing is sent unless that reviewer passes that exact form and nothing changes on screen before submit. Each application goes out in your name, you are answerable for what it says, and cv-apply cannot recall it once sent. If ITviec asks to sign in, shows a human check or block, or asks a required question without a saved answer, cv-apply immediately closes the tab, sends nothing, sends you one notification, and leaves the job for you (and pauses ITviec for the rest of the day on a block). Turning this on does not turn on the daily schedule or LinkedIn unattended sending, and you can turn it off at any time with apply itviec-unattended off. Do you want cv-apply to send ITviec applications without asking you each time?';

export function enableItviecUnattended(config, acceptRisk, now = new Date().toISOString()) {
  const apply = applySettings(config);
  if (acceptRisk !== true) {
    throw new UserError(`${ITVIEC_UNATTENDED_NOTICE} Turning on unattended ITviec applying needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  if (typeof now !== 'string' || Number.isNaN(Date.parse(now))) {
    throw new UserError('now must be a valid ISO timestamp.');
  }
  apply.itviecUnattended = { enabledAt: now, riskAcceptedAt: now };
  return { itviecUnattended: true, enabledAt: now, riskAcceptedAt: now, notice: ITVIEC_UNATTENDED_NOTICE };
}

export function disableItviecUnattended(config) {
  const apply = applySettings(config);
  const wasOn = apply.itviecUnattended !== null;
  apply.itviecUnattended = null;
  return { itviecUnattended: false, wasOn };
}

export function startDateSettings(config) {
  return applySettings(config).startDate;
}

export function setStartDateSetting(config, { daysAfterApplying, weekendToMonday = true }, now = new Date().toISOString()) {
  if (!Number.isInteger(daysAfterApplying) || daysAfterApplying < 0 || daysAfterApplying > 365) {
    throw new UserError('daysAfterApplying must be an integer between 0 and 365.');
  }
  if (typeof weekendToMonday !== 'boolean') {
    throw new UserError('weekendToMonday must be a boolean.');
  }
  if (typeof now !== 'string' || Number.isNaN(Date.parse(now))) {
    throw new UserError('now must be a valid ISO timestamp.');
  }
  const apply = applySettings(config);
  apply.startDate = { daysAfterApplying, weekendToMonday, updatedAt: now };
  return { startDate: { on: true, daysAfterApplying, weekendToMonday, updatedAt: now } };
}

export function clearStartDateSetting(config) {
  const apply = applySettings(config);
  const wasOn = apply.startDate !== null;
  apply.startDate = null;
  return { startDate: { on: false, daysAfterApplying: null, weekendToMonday: false, updatedAt: null }, wasOn };
}

export const INBOX_UPLOAD_NOTICE = 'Do you want me to save the jobs I find to the job inbox in your CVBuilderKit account, the one you confirmed, so you can review them and approve or reject them from your phone or computer? For each job I save its details, the job description, a short summary of how well you fit, the CV chosen for it, and your synced application answers (work permission, pay expectations, notice period, years of experience, profile links, relocation, past-employer and other job answers, including one-job answers). These never leave this computer: your answers about diversity (such as gender, ethnicity, disability or veteran status), background checks and legal consent, and any CV PDF kept only on this computer. You can change your mind at any time: just ask me to turn it off.';

export const INBOX_REMOTE_SEND_NOTICE = 'Do you want me to send applications for you after you approve them in your CVBuilderKit job inbox? If you say yes, I can send an approved job without waiting for you to type send on this computer. I only do this on job sites you have turned on, and only when I can complete the whole form on Greenhouse (US), Lever or LinkedIn Easy Apply. Before each one is sent, I check that you are within your daily limit, that enough time has passed since the last one, that sending is not paused, that you have not already applied to this job, or to the same company in the last 30 days, that the company is not on your blocked list, and that the work type (remote, hybrid or on-site), your CV and the filled form are right. A second AI check, which can only look and cannot change or send anything, must also pass; screenshots of the filled form and the filled answers are shared with that check and may leave this computer. I never send jobs on ITviec, TopCV, VietnamWorks or other outside links for you: I open the job page and get your CV file ready, and you send it yourself. Each application goes out in your name and cannot be taken back once it is sent. You can change your mind at any time: just ask me to turn it off.';

export function inboxSettings(config) {
  const raw = config && typeof config === 'object' && !Array.isArray(config) && config.inbox && typeof config.inbox === 'object' && !Array.isArray(config.inbox)
    ? config.inbox
    : {};
  const uploadRaw = raw.upload && typeof raw.upload === 'object' && !Array.isArray(raw.upload) ? raw.upload : null;
  const upload = uploadRaw && (uploadRaw.decision === 'granted' || uploadRaw.decision === 'declined') && typeof uploadRaw.decidedAt === 'string'
    ? { decision: uploadRaw.decision, decidedAt: uploadRaw.decidedAt }
    : null;
  const remoteRaw = raw.remoteSend && typeof raw.remoteSend === 'object' && !Array.isArray(raw.remoteSend) ? raw.remoteSend : null;
  const remoteSend = remoteRaw && typeof remoteRaw.enabledAt === 'string'
    ? { enabledAt: remoteRaw.enabledAt, riskAcceptedAt: typeof remoteRaw.riskAcceptedAt === 'string' ? remoteRaw.riskAcceptedAt : remoteRaw.enabledAt }
    : null;
  const toolsMissingNoticedAt = typeof raw.toolsMissingNoticedAt === 'string' && raw.toolsMissingNoticedAt.trim()
    ? raw.toolsMissingNoticedAt
    : null;
  return { upload, remoteSend, toolsMissingNoticedAt };
}

export function setInboxUploadConsent(config, decision, { acceptUpload = false, now = new Date().toISOString() } = {}) {
  if (decision !== 'granted' && decision !== 'declined') {
    throw new UserError('Inbox upload consent decision must be "granted" or "declined".');
  }
  const inbox = inboxSettings(config);
  if (decision === 'granted' && acceptUpload !== true) {
    throw new UserError(`${INBOX_UPLOAD_NOTICE} Turning on inbox upload needs --accept-upload, passed only after the user has read this notice and answered yes.`);
  }
  inbox.upload = { decision, decidedAt: now };
  config.inbox = inbox;
  return decision === 'granted'
    ? { upload: inbox.upload, notice: INBOX_UPLOAD_NOTICE }
    : { upload: inbox.upload };
}

export function enableInboxRemoteSend(config, acceptRisk, now = new Date().toISOString()) {
  const inbox = inboxSettings(config);
  if (acceptRisk !== true) {
    throw new UserError(`${INBOX_REMOTE_SEND_NOTICE} Turning on remote sending needs --accept-risk, passed only after the user has read this notice and answered yes.`);
  }
  inbox.remoteSend = { enabledAt: now, riskAcceptedAt: now };
  config.inbox = inbox;
  return { remoteSend: true, enabledAt: now, riskAcceptedAt: now, notice: INBOX_REMOTE_SEND_NOTICE };
}

export function disableInboxRemoteSend(config) {
  const inbox = inboxSettings(config);
  const wasOn = inbox.remoteSend !== null;
  inbox.remoteSend = null;
  config.inbox = inbox;
  return { remoteSend: false, wasOn };
}

export function markInboxToolsMissingNoticed(config, now = new Date().toISOString()) {
  const inbox = inboxSettings(config);
  if (inbox.toolsMissingNoticedAt !== null) {
    config.inbox = inbox;
    return { noticed: false, shouldNotify: false, noticedAt: inbox.toolsMissingNoticedAt };
  }
  inbox.toolsMissingNoticedAt = now;
  config.inbox = inbox;
  return { noticed: true, shouldNotify: true, noticedAt: now };
}

const APPLICANT_KEYS = ['firstName', 'lastName', 'email', 'phone', 'location', 'currentCompany', 'links', 'cvId'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{4,40}$/;

function applicantLinks(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError('links must be a list of { label, url } objects.');
  if (value.length > 10) throw new UserError('links allows at most 10 entries.');
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UserError('Each links entry must be an object with label and url.');
    const label = text(entry.label, 'Each links label', 40);
    const raw = text(entry.url, 'Each links url', 500);
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new UserError(`links url "${raw}" is not a valid link.`);
    }
    if (url.protocol !== 'https:' || url.username || url.password) throw new UserError(`links url "${raw}" must start with https:// and hold no user name or password.`);
    return { label, url: url.toString() };
  });
}

export function parseApplicant(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The applicant must be a JSON object.');
  for (const key of Object.keys(input)) {
    if (!APPLICANT_KEYS.includes(key)) throw new UserError(`${key} is not accepted. Accepted keys: ${APPLICANT_KEYS.join(', ')}.`);
  }
  const email = text(input.email, 'email', 254);
  if (!EMAIL.test(email)) throw new UserError('email is not a valid email address.');
  const phone = optionalText(input.phone, 'phone', 40);
  if (phone !== null && !PHONE.test(phone)) throw new UserError('phone may hold only digits, spaces, brackets, dots, dashes and a leading +.');
  return {
    firstName: text(input.firstName, 'firstName', 100),
    lastName: text(input.lastName, 'lastName', 100),
    email,
    phone,
    location: optionalText(input.location, 'location', 200),
    currentCompany: optionalText(input.currentCompany, 'currentCompany', 200),
    links: applicantLinks(input.links),
    cvId: text(input.cvId, 'cvId', 100),
  };
}

export function applicantOf(config) {
  const value = config && config.applicant;
  return value && typeof value === 'object' && !Array.isArray(value) && typeof value.email === 'string' && typeof value.confirmedAt === 'string' ? value : null;
}

export function setApplicant(config, input, { confirmed = false, now = new Date().toISOString() } = {}) {
  const next = parseApplicant(input);
  const previous = applicantOf(config);
  const changes = APPLICANT_KEYS
    .filter((key) => JSON.stringify(previous ? previous[key] ?? null : null) !== JSON.stringify(next[key]))
    .map((key) => ({ field: key, from: previous ? previous[key] ?? null : null, to: next[key] }));
  if (confirmed !== true) {
    return { saved: false, applicant: next, changes, note: 'Nothing was saved. Show these details to the user and save them with applicant set --confirmed only after they confirm them.' };
  }
  config.applicant = { ...next, confirmedAt: now };
  return { saved: true, applicant: config.applicant, changes };
}

export function addToBlocklist(config, names) {
  const added = [];
  for (const raw of names) {
    const name = text(raw, 'Company name', 200);
    const key = normalizeCompanyName(name);
    if (!config.companyBlocklist.some((item) => normalizeCompanyName(item) === key)) {
      config.companyBlocklist.push(name);
      added.push(name);
    }
  }
  return { added, companyBlocklist: config.companyBlocklist };
}

export function removeFromBlocklist(config, names) {
  const keys = new Set(names.map(normalizeCompanyName));
  const removed = config.companyBlocklist.filter((item) => keys.has(normalizeCompanyName(item)));
  config.companyBlocklist = config.companyBlocklist.filter((item) => !keys.has(normalizeCompanyName(item)));
  return { removed, companyBlocklist: config.companyBlocklist };
}

export function listBoards(config) {
  return Array.isArray(config.boards) ? config.boards : [];
}

export function listSources(config) {
  const stored = config.sources && typeof config.sources === 'object' && !Array.isArray(config.sources) ? config.sources : {};
  return VN_SOURCES.map((source) => {
    const entry = stored[source];
    const enabledAt = entry && typeof entry === 'object' && typeof entry.enabledAt === 'string' ? entry.enabledAt : null;
    return { source, label: SOURCES[source].label, on: enabledAt !== null, enabledAt };
  });
}

function vnSource(raw) {
  if (isRetiredSource(raw)) throw new UserError(TOPDEV_CLOSED_MESSAGE);
  if (VN_SOURCES.includes(raw)) return raw;
  throw new UserError(`The source must be one of: ${VN_SOURCES.join(', ')}.`);
}

export function enableSource(config, raw, now = new Date().toISOString()) {
  const source = vnSource(raw);
  const stored = config.sources && typeof config.sources === 'object' && !Array.isArray(config.sources) ? config.sources : {};
  config.sources = stored;
  if (!stored[source] || typeof stored[source].enabledAt !== 'string') stored[source] = { enabledAt: now };
  return { source, on: true, sources: listSources(config) };
}

export function disableSource(config, raw) {
  const source = vnSource(raw);
  if (config.sources && typeof config.sources === 'object' && !Array.isArray(config.sources)) delete config.sources[source];
  if (source === 'itviec') applySettings(config).itviecUnattended = null;
  return { source, on: false, sources: listSources(config) };
}

function boardSource(raw) {
  if (BOARD_SOURCES.includes(raw)) return raw;
  throw new UserError(`The job board source must be one of: ${BOARD_SOURCES.join(', ')}.`);
}

function boardName(raw, source) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!BOARD_NAME.test(name)) {
    throw new UserError('The board name must be the company part of the job board link (acme in https://job-boards.greenhouse.io/acme, https://jobs.lever.co/acme or https://jobs.ashbyhq.com/acme): letters, digits, dots, dashes and underscores, at most 100 characters.');
  }
  return source === 'lever' ? name : name.toLowerCase();
}

function boardRegion(source, raw) {
  if (raw === undefined || raw === null) return null;
  const allowed = BOARD_REGIONS[source];
  if (!allowed) throw new UserError(`--region applies only to Lever job boards; ${SOURCES[source].label} job boards have one region.`);
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!allowed.includes(value)) throw new UserError(`--region must be one of: ${allowed.join(', ')}.`);
  return value;
}

function boardLocationFilter(raw) {
  if (raw === undefined || raw === null) return null;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'all' || value === 'none') return 'all';
  if (BOARD_LOCATION_FILTERS.includes(value)) return value;
  throw new UserError(`--location-filter must be one of: ${BOARD_LOCATION_FILTERS.join(', ')}, all.`);
}

function applyLocationFilter(entry, filter) {
  if (filter === 'all') delete entry.locationFilter;
  else if (filter !== null) entry.locationFilter = filter;
}

function sameBoard(item, source, name) {
  return item.source === source && typeof item.board === 'string' && item.board.toLowerCase() === name.toLowerCase();
}

export function findBoard(config, source, name) {
  return listBoards(config).find((item) => item && typeof item === 'object' && sameBoard(item, source, name)) ?? null;
}

function applyRegion(entry, region) {
  if (region === 'eu') entry.region = 'eu';
  else if (region === 'us') delete entry.region;
}

export function addBoard(config, { source, board, company, region, locationFilter }, now = new Date().toISOString()) {
  const key = boardSource(source);
  const name = boardName(board, key);
  const label = text(company, '--company', 200);
  const chosen = boardRegion(key, region);
  const filter = boardLocationFilter(locationFilter);
  const boards = listBoards(config);
  config.boards = boards;
  const existing = boards.find((item) => sameBoard(item, key, name));
  if (existing) {
    existing.board = name;
    existing.company = label;
    applyRegion(existing, chosen);
    applyLocationFilter(existing, filter);
    delete existing.preset;
    return { board: existing, updated: true, boards };
  }
  if (boards.length >= MAX_BOARDS) throw new UserError(`cv-apply reads at most ${MAX_BOARDS} job boards; take one off with board remove first.`);
  const entry = { source: key, board: name, company: label, addedAt: now };
  applyRegion(entry, chosen);
  applyLocationFilter(entry, filter);
  boards.push(entry);
  return { board: entry, updated: false, boards };
}

function resolvePresets(rawPresets) {
  const list = Array.isArray(rawPresets) ? rawPresets : [rawPresets];
  if (list.length === 0) throw new UserError('Give at least one board preset name.');
  const presets = [];
  const seen = new Set();
  for (const raw of list) {
    const preset = getBoardPreset(raw);
    if (!seen.has(preset.id)) {
      seen.add(preset.id);
      presets.push(preset);
    }
  }
  return presets;
}

export function addBoardPreset(config, rawPresets, now = new Date().toISOString()) {
  const presets = resolvePresets(rawPresets);
  const presetIds = presets.map((preset) => preset.id);
  const boards = listBoards(config);
  const toAdd = [];
  const kept = [];
  const seenNew = new Set();
  const seenKept = new Set();
  for (const preset of presets) {
    for (const item of preset.boards) {
      const existing = boards.find((entry) => entry && typeof entry === 'object' && sameBoard(entry, item.source, item.board));
      if (existing) {
        if (!seenKept.has(existing)) {
          seenKept.add(existing);
          kept.push(existing);
        }
        continue;
      }
      const key = `${item.source}:${item.board.toLowerCase()}`;
      if (seenNew.has(key)) continue;
      seenNew.add(key);
      toAdd.push({
        source: item.source,
        board: item.board,
        company: item.company,
        addedAt: now,
        ...(item.region ? { region: item.region } : {}),
        ...(item.locationFilter ? { locationFilter: item.locationFilter } : {}),
        preset: preset.id,
      });
    }
  }
  if (boards.length + toAdd.length > MAX_BOARDS) {
    throw new UserError(`Adding ${toAdd.length} preset job boards would exceed the limit of ${MAX_BOARDS} job boards (currently ${boards.length}); take some off with board remove first.`);
  }
  config.boards = boards;
  for (const entry of toAdd) boards.push(entry);
  return {
    presets: presetIds,
    added: toAdd,
    kept,
    boards,
    note: 'Added boards are read during discovery only; applying and unattended sending stay off until you turn them on.',
  };
}

export function removeBoardPreset(config, rawPresets) {
  const presets = resolvePresets(rawPresets);
  const presetIds = presets.map((preset) => preset.id);
  const targetIds = new Set(presetIds);
  const boards = listBoards(config);
  const removed = [];
  const remaining = [];
  for (const item of boards) {
    if (item && typeof item === 'object' && typeof item.preset === 'string' && targetIds.has(item.preset)) {
      removed.push(item);
    } else {
      remaining.push(item);
    }
  }
  const presetBoards = presets.flatMap((preset) => preset.boards);
  const keptManual = remaining.filter((item) => item && typeof item === 'object' && presetBoards.some((pb) => sameBoard(item, pb.source, pb.board)));
  config.boards = remaining;
  return { presets: presetIds, removed, keptManual, boards: config.boards };
}

export function listBoardPresetsStatus(config) {
  const boards = listBoards(config);
  const presets = BOARD_PRESETS.map((preset) => {
    let presentBoards = 0;
    let presetBoards = 0;
    let directApplyBoards = 0;
    let handOverBoards = 0;
    for (const item of preset.boards) {
      if (item.directApply === true) directApplyBoards += 1;
      else if (item.directApply === false) handOverBoards += 1;
      const existing = boards.find((entry) => entry && typeof entry === 'object' && sameBoard(entry, item.source, item.board));
      if (existing) {
        presentBoards += 1;
        if (existing.preset === preset.id) presetBoards += 1;
      }
    }
    return {
      id: preset.id,
      label: preset.label,
      description: preset.description,
      locationFilter: preset.locationFilter,
      totalBoards: preset.boards.length,
      directApplyBoards,
      handOverBoards,
      enabled: presentBoards === preset.boards.length,
      presentBoards,
      presetBoards,
      boards: preset.boards.map((item) => ({ ...item })),
    };
  });
  return {
    maxBoards: MAX_BOARDS,
    listedBoards: boards.length,
    remainingSlots: Math.max(0, MAX_BOARDS - boards.length),
    presets,
  };
}

export function removeBoard(config, source, board) {
  const name = typeof board === 'string' ? board.trim() : '';
  const boards = listBoards(config);
  const existing = name ? boards.find((item) => sameBoard(item, source, name)) : undefined;
  if (!existing) throw new UserError(`No ${source} job board named "${board}" is listed; run board list to see them.`);
  config.boards = boards.filter((item) => item !== existing);
  return { removed: existing, boards: config.boards };
}

export function assertPdf(path) {
  if (!existsSync(path) || !statSync(path).isFile()) throw new UserError(`No file at ${path}.`);
  const fd = openSync(path, 'r');
  const head = Buffer.alloc(5);
  try {
    readSync(fd, head, 0, 5, 0);
  } finally {
    closeSync(fd);
  }
  if (head.toString('latin1') !== '%PDF-') throw new UserError(`${path} is not a PDF file.`);
}

export function useOwnPdf(home, doc, id, sourcePath) {
  const profile = findProfile(doc, id);
  if (isLocalCvId(profile.cvId)) throw new UserError(localPdfRefusal(profile));
  const source = resolve(sourcePath);
  assertPdf(source);
  const relative = `pdfs/${id}.pdf`;
  const destination = join(home, relative);
  if (source !== destination) copyFileSync(source, destination);
  chmodSync(destination, 0o600);
  profile.pdf = { autoGenerate: false, ownPdf: relative };
  return profile;
}

export function useAutoPdf(doc, id) {
  const profile = findProfile(doc, id);
  if (isLocalCvId(profile.cvId)) throw new UserError(localPdfRefusal(profile));
  profile.pdf = { autoGenerate: true, ownPdf: profile.pdf ? profile.pdf.ownPdf : null };
  return profile;
}

export function recordConnector(config, rawCount, now = new Date().toISOString()) {
  const value = String(rawCount ?? '').trim();
  if (!/^\d+$/.test(value)) throw new UserError('connector record needs --cv-count with a whole number, 0 or higher.');
  config.connector = { verifiedAt: now, cvCount: Number(value) };
  return config.connector;
}

export function markSignedIn(config, agentBrowserVersion, now = new Date().toISOString()) {
  config.browser.signedInAt = now;
  config.browser.agentBrowserVersion = agentBrowserVersion;
  return config.browser;
}

export function parseAgentBrowserVersion(output) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? ''));
  return match ? match[0] : null;
}

export function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function applyStatus({ config, pending, applications, applyLock, now, timeZone }) {
  const apply = applySettings(config);
  const limits = normalizeLimits(pending && pending.limits);
  const pendingList = pending && Array.isArray(pending.pending) ? pending.pending : [];
  const records = recordsOf(applications, pending);
  const linkedin = linkedinCeiling(limits, now);
  const linkedinUsed = countLinkedinUtcDay(records, now);
  const applicant = applicantOf(config);
  const rest = linkedinRestStatus(limits, now, timeZone);
  return {
    sources: listApplySources(config),
    linkedinApplyRiskAcceptedAt: apply.linkedinApplyRiskAcceptedAt,
    linkedinOff: apply.linkedinOff,
    cap: { ...capToday(config, records, now, timeZone), localDate: localDateOf(now, timeZone) },
    linkedin: { ...linkedin, usedToday: linkedinUsed, remaining: Math.max(0, linkedin.ceiling - linkedinUsed), utcDate: utcDateOf(now), pausedToday: limits.linkedin.pausedUtcDate === utcDateOf(now), rest },
    pausedToday: limits.pausedLocalDate === localDateOf(now, timeZone),
    sitePauses: activeSitePauses(limits, now, timeZone),
    pending: pendingList.length,
    held: pending && Array.isArray(pending.holds) ? pending.holds.length : 0,
    autopilot: apply.autopilot && apply.unattended
      ? { on: true, enabledAt: apply.autopilot.enabledAt, riskAcceptedAt: apply.autopilot.riskAcceptedAt }
      : { on: false, enabledAt: null, riskAcceptedAt: null },
    unattended: apply.unattended
      ? { on: true, enabledAt: apply.unattended.enabledAt, riskAcceptedAt: apply.unattended.riskAcceptedAt, aiAnswers: apply.unattended.aiAnswers ? { on: true, enabledAt: apply.unattended.aiAnswers.enabledAt, riskAcceptedAt: apply.unattended.aiAnswers.riskAcceptedAt } : { on: false, enabledAt: null, riskAcceptedAt: null } }
      : { on: false, enabledAt: null, riskAcceptedAt: null, aiAnswers: { on: false, enabledAt: null, riskAcceptedAt: null } },
    linkedinOwnEmail: apply.linkedinOwnEmail
      ? { on: true, enabledAt: apply.linkedinOwnEmail.enabledAt, riskAcceptedAt: apply.linkedinOwnEmail.riskAcceptedAt }
      : { on: false, enabledAt: null, riskAcceptedAt: null },
    itviecUnattended: apply.itviecUnattended
      ? { on: true, enabledAt: apply.itviecUnattended.enabledAt, riskAcceptedAt: apply.itviecUnattended.riskAcceptedAt }
      : { on: false, enabledAt: null, riskAcceptedAt: null },
    startDate: apply.startDate
      ? { on: true, daysAfterApplying: apply.startDate.daysAfterApplying, weekendToMonday: apply.startDate.weekendToMonday, updatedAt: apply.startDate.updatedAt }
      : { on: false, daysAfterApplying: null, weekendToMonday: false, updatedAt: null },
    lock: applyLock,
    applicant: applicant ? { confirmedAt: applicant.confirmedAt, cvId: applicant.cvId } : null,
    generatedPdfs: true,
  };
}

export function buildStatus({ home, config, profiles, agentBrowserVersion, browserProfileExists, fileExists, browser = 'agent-browser', pending = null, applications = null, applyLock = null, generatedPdf = () => null, localCv = () => null, now = new Date().toISOString(), timeZone = systemTimeZone() }) {
  const missing = [];
  const agentBrowser = {
    installed: Boolean(agentBrowserVersion),
    version: agentBrowserVersion,
    minimum: MIN_AGENT_BROWSER,
    supported: Boolean(agentBrowserVersion) && compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) >= 0,
  };
  if (!config.connector.verifiedAt) missing.push('connector');
  if (browser === 'agent-browser') {
    if (!agentBrowser.installed) missing.push('agent-browser');
    else if (!agentBrowser.supported) missing.push('agent-browser-upgrade');
    if (!config.browser.signedInAt || !browserProfileExists) missing.push('linkedin-sign-in');
  }
  if (profiles.profiles.length === 0) missing.push('search-profiles');
  const profileSummaries = profiles.profiles.map((profile) => {
    const local = isLocalCvId(profile.cvId);
    const auto = !local && profile.pdf.autoGenerate === true;
    const ready = local ? Boolean(localCv(profile.cvId)) : auto || (Boolean(profile.pdf.ownPdf) && fileExists(profile.pdf.ownPdf));
    if (!ready) missing.push(`pdf:${profile.id}`);
    const generated = auto ? generatedPdf(profile.cvId) : null;
    return {
      id: profile.id,
      name: profile.name,
      cvId: profile.cvId,
      cvTitle: profile.cvTitle,
      localCv: local,
      basedOnCvId: profile.basedOnCvId ?? null,
      yearsOfExperience: profile.yearsOfExperience ?? null,
      experienceLevel: profile.experienceLevel ?? null,
      pdf: {
        autoGenerate: profile.pdf.autoGenerate,
        ownPdf: profile.pdf.ownPdf,
        ready,
        autoAvailable: !local && agentBrowser.supported,
        generated: generated ? { file: generated.file, pages: generated.pages, cvUpdatedAt: generated.generated.cvUpdatedAt, generatedAt: generated.generated.generatedAt } : null,
      },
    };
  });
  const limits = normalizeLimits(pending && pending.limits);
  const inbox = inboxSettings(config);
  return {
    home,
    configured: missing.length === 0,
    missing,
    verifyEachRun: ['connector', 'linkedin-session'],
    browserPath: browser,
    connector: config.connector,
    agentBrowser,
    browser: {
      session: browserSessions(home).linkedin,
      profileDir: join(home, config.browser.profileDir),
      profileDirExists: browserProfileExists,
      signedInAt: config.browser.signedInAt,
    },
    autoSubmit: config.autoSubmit,
    linkedinDetail: linkedinDetailStatus({ config, applications, pending, now, timeZone }),
    linkedinAccess: {
      rest: linkedinRestStatus(limits, now, timeZone),
      discoveryGap: linkedinDiscoveryGapStatus(limits, now, timeZone),
      pageLoads: linkedinPageBudgetStatus(limits, now, timeZone),
      note: CAUTIOUS_LIMIT_NOTE,
    },
    apply: applyStatus({ config, pending, applications, applyLock, now, timeZone }),
    inbox: {
      upload: inbox.upload ? { decision: inbox.upload.decision, decidedAt: inbox.upload.decidedAt } : { decision: null, decidedAt: null },
      remoteSend: inbox.remoteSend
        ? { on: true, enabledAt: inbox.remoteSend.enabledAt, riskAcceptedAt: inbox.remoteSend.riskAcceptedAt }
        : { on: false, enabledAt: null, riskAcceptedAt: null },
      toolsMissingNoticedAt: inbox.toolsMissingNoticedAt,
    },
    companyBlocklist: config.companyBlocklist,
    boards: listBoards(config),
    sources: listSources(config),
    profiles: profileSummaries,
  };
}
