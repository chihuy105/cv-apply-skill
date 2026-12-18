import { countryCode } from './countries.mjs';
import { UserError } from './store.mjs';
import { foldForMatch } from './text-fold.mjs';

export const BOARD_LOCATION_FILTERS = Object.freeze(['vietnam', 'apac-remote']);

function freezeBoard(board) {
  return Object.freeze({ ...board });
}

function freezePreset(preset) {
  return Object.freeze({
    ...preset,
    boards: Object.freeze(preset.boards.map(freezeBoard)),
  });
}

export const BOARD_PRESETS = Object.freeze([
  freezePreset({
    id: 'vietnam-it',
    label: 'Vietnam IT companies',
    description: '15 tech companies hiring IT roles in Vietnam (Ho Chi Minh City, Hanoi, Da Nang, or Vietnam remote).',
    locationFilter: 'vietnam',
    boards: [
      { source: 'ashby', board: 'doit', company: 'BJAK / Doit', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'opswat', company: 'OPSWAT', locationFilter: 'vietnam', directApply: false },
      { source: 'greenhouse', board: 'axon', company: 'Axon', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'worldquant', company: 'WorldQuant', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'avepoint', company: 'AvePoint', locationFilter: 'vietnam', directApply: false },
      { source: 'greenhouse', board: 'temus', company: 'Temus', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'flodesk', company: 'Flodesk', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'beyondsoft', company: 'Beyondsoft', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'skymavis', company: 'Sky Mavis', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'what3words', company: 'what3words', locationFilter: 'vietnam', directApply: true },
      { source: 'lever', board: 'Clearer', company: 'Clearer', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'navervietnam', company: 'NAVER Vietnam', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'airtasker', company: 'Airtasker', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'thoughtworks', company: 'Thoughtworks', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'dedale-intelligence', company: 'Dedale Intelligence', locationFilter: 'vietnam', directApply: true },
    ],
  }),
  freezePreset({
    id: 'apac-remote-it',
    label: 'APAC & global remote IT companies',
    description: '8 tech companies hiring APAC or worldwide remote IT roles (remote jobs without an explicit Vietnam mention are kept for review).',
    locationFilter: 'apac-remote',
    boards: [
      { source: 'greenhouse', board: 'canonical', company: 'Canonical', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'supabase', company: 'Supabase', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'cloudflare', company: 'Cloudflare', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'revenuecat', company: 'RevenueCat', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'factory', company: 'Factory', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'bitwarden', company: 'Bitwarden', locationFilter: 'apac-remote', directApply: false },
      { source: 'greenhouse', board: 'gitlab', company: 'GitLab', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'okx', company: 'OKX', locationFilter: 'apac-remote', directApply: true },
    ],
  }),
]);

export const BOARD_PRESET_IDS = Object.freeze(BOARD_PRESETS.map((preset) => preset.id));

export function getBoardPreset(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const preset = BOARD_PRESETS.find((item) => item.id === key);
  if (!preset) {
    throw new UserError(`Unknown board preset "${raw ?? ''}". Valid presets: ${BOARD_PRESET_IDS.join(', ')}.`);
  }
  return preset;
}

export function isValidBoardLocationFilter(value) {
  return typeof value === 'string' && BOARD_LOCATION_FILTERS.includes(value);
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

const DESCRIPTION_VN_RE = /\b(?:vietnam|viet nam|ho chi minh(?: city)?|hcmc|tphcm|tp hcm|saigon|sai gon|hanoi|ha noi|da nang|danang)\b/;
const DESCRIPTION_EXCLUSION_RE = /\b(?:except|exclud(?:e|es|ing|ed)|not\s+(?:open|available|hiring|eligible|supported|permitted|able)|unable\s+to\s+hire|cannot\s+hire|can\s+t\s+hire|no\s+longer\s+hiring|outside\s+of?|other\s+than)\b/;
const DESCRIPTION_ELIGIBLE_RE = /\b(?:hiring|hire|open|eligible|eligibility|available|based|located|residing|reside|living|work(?:ing)?|candidates?|applicants?|employees?|remote|countries|locations?|hubs?|offices?|teams?|authorized|authorised|welcomed?|accept(?:s|ing)?)\b/;

export function descriptionConfirmsCountry(description, target = 'VN') {
  if (typeof description !== 'string' || !description.trim() || target !== 'VN') return false;
  const chunks = description.split(/\n+|(?<=[.!?])\s+/);
  let confirmed = false;
  for (const chunk of chunks) {
    const folded = foldWords(chunk);
    if (!folded || !DESCRIPTION_VN_RE.test(folded)) continue;
    if (DESCRIPTION_EXCLUSION_RE.test(folded)) return false;
    if (DESCRIPTION_ELIGIBLE_RE.test(folded)) confirmed = true;
  }
  return confirmed;
}

const SEGMENT_VN_RE = /\b(?:vietnam|viet nam|ho chi minh(?: city)?|hcmc|tphcm|tp hcm|saigon|sai gon|hanoi|ha noi|da nang|danang|can tho|hai phong|nha trang|thu duc|binh duong|dong nai|vung tau|quy nhon|hue city)\b/;
const DELIMITED_VN_RE = /(?:^|[\s,(\-/])VN(?:$|[\s,)\-/])/;
const OFFICE_ONLY_RE = /\b(?:office[\s-]?based|on[\s-]?site|onsite|in[\s-]?office)\b/i;
const REMOTE_CUE_RE = /\b(?:remote|home[\s-]?based|work[\s-]?from[\s-]?home|wfh|distributed|anywhere|worldwide|global)\b/i;
const HYBRID_RE = /\bhybrid\b/i;
const STRIP_WORK_MODE_RE = /\b(?:fully\s+remote|remote\s+only|remote\s+roles?|home\s+based|work\s+from\s+home|on\s+site|remote|wfh|distributed|flexible|virtual|hybrid|onsite|office|based|roles?|only|in|or|and|the)\b/g;
const ALLOWED_REGION_RE = /\b(?:asia pacific|southeast asia|south east asia|se asia|any location|global|worldwide|anywhere|international|apac|asean)\b/g;

function isVietnamSegment(rawSegment) {
  const words = foldWords(rawSegment);
  if (words && SEGMENT_VN_RE.test(words)) return true;
  if (DELIMITED_VN_RE.test(rawSegment)) return true;
  return rawSegment
    .split(/[,\-–()]/)
    .some((part) => {
      const trimmed = part.trim();
      return trimmed !== '' && countryCode(trimmed) === 'VN';
    });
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
