import { parseCountryInput } from './countries.mjs';
import {
  canonicalCityKey,
  extractJobCities,
  locationCountries,
  parseLocation,
  parseRegionInput,
  regionContainsCountry,
  resolvePlaceCountries,
  stateNameCountries,
} from './location.mjs';
import { foldForMatch } from './text-fold.mjs';
import {
  CONNECTOR_FILLERS,
  CONNECTOR_PUNCT,
  EO_RE,
  GOVERNING_REQ_RE,
  LIVING_PHRASE_STRONG_RE,
  LIVING_PRE_BASED_STRONG_RE,
  LIVING_STRONG_RE,
  NON_PLACE_SINGLE_WORDS,
  OPTIONAL_WORD_RE,
  hasHelpBefore,
  hasNegatedNeed,
  hasSubgroupCondition,
  readPlaceListForward,
  resolveTokenGroup,
  splitSentences,
  statementCoversOwn,
  stripAccentsKeepCase,
  tokenIndexAtOrAfter,
  tokenIndexEndingAtOrBefore,
  tokenizeSentence,
} from './work-rights.mjs';

const OFFICE_NOUNS = new Set([
  'office', 'offices', 'hq', 'headquarters', 'hub', 'hubs',
  'campus', 'site', 'sites', 'premises', 'studio',
]);

const DROP_WORK_MODE_WORDS = new Set([
  'remote', 'hybrid', 'onsite', 'on-site',
]);

const EXTENDED_SUBGROUP_RE = /\b[a-z-]+-based\s+(?:team\s+members?|staff|employees|candidates|applicants|people|engineers|developers)\b/;
const OPTIONAL_EXTRA_RE = /\b(?:optional(?:ly)?|welcome\s+to|free\s+to|if\s+you\s+(?:like|wish|want|prefer))\b/;
const CLAUSE_NEGATION_RE = /\b(?:no|not|never|without)\b/;
const CONDITIONAL_RE = /\b(?:if|where\s+applicable)\b/;

const BASED_SUBJECT_RE = /\b(?:you(?:'ll\s+be|'re|\s+will(?:\s+be)?|\s+are)?|candidates?|applicants?|engineers?|developers?|designers?|architects?|leads?|managers?|consultants?|scientists?|analysts?|researchers?|someone|somebody|person|individuals?|professionals?|specialists?|contractors?|hire|team\s+members?|openings?|opportunities|(?:(?:the|this)\s+)?(?:role|position|job|opening|vacancy)(?:\s+(?:is|will\s+be))?)\s+(?:currently\s+)?(?:based|located|living|residing|resident)\s+(?:in|within|out\s+of)\b/gi;
const REMOTE_BASED_RE = /\bremote\b\s*(?:[,/(\u2013\u2014-]\s*)?(?:but\s+)?(?:must\s+be\s+)?(?:based|located)\s+(?:in|within)\b/gi;
const SINGULAR_ROLE_NOUNS = new Set([
  'engineer', 'developer', 'designer', 'candidate', 'contractor',
  'hire', 'professional', 'specialist', 'lead', 'architect', 'manager',
  'consultant', 'analyst', 'scientist', 'researcher',
  'role', 'position', 'job', 'opening', 'opportunity', 'applicant', 'member',
]);
const BASED_MODIFIER_STOP_WORDS = new Set([
  'company', 'startup', 'fintech', 'agency', 'firm', 'business',
  'organisation', 'organization', 'consultancy', 'studio', 'platform',
  'team', 'teams', 'office', 'offices', 'hq', 'headquarters',
  'brand', 'brands', 'client', 'clients', 'partner', 'partners',
  'customer', 'customers',
  'is', 'are', 'was', 'were', 'be', 'hiring', 'looking', 'seeking',
  'for', 'with', 'and', 'or', 'that', 'who', 'which',
]);
const STANDALONE_BASED_RE = /^(?:currently\s+)?(?:based|located|living|residing)\s+(?:in|within|out\s+of)\b/i;
const RESIDENCE_IN_RE = /\bresiden(?:ce|cy)\s+(?:in|within)\b/gi;
const RESIDENCE_WORD_RE = /\bresiden(?:ce|cy)\b/gi;
const RESIDENCE_REQ_SIGNAL_RE = /\b(?:required|mandatory|essential|needed|necessary|must|only)\b/;

const CLIENT_GLOBAL_SKIP_RE = /\b(?:worldwide|globally|global|around\s+the\s+world|international(?:ly)?|across\s+the\s+globe)\b/;
const CLIENT_FWD_RE = /\b(?:clients?|customers?|consultanc(?:y|ies)|partners?|accounts?|organi[sz]ations?|businesses|enterprises|brands|agencies)\s+(?:(?:currently\s+)?(?:based|located|operating|headquartered)\s+)?(?:in|across|throughout|within|from|around)\b/gi;
const CLIENT_NOUNS = new Set([
  'client', 'clients', 'customer', 'customers',
  'consultancy', 'consultancies', 'partner', 'partners',
  'account', 'accounts', 'brand', 'brands',
  'agency', 'agencies', 'enterprise', 'enterprises',
]);
const CLIENT_NEUTRAL_ADJ = new Set([
  'leading', 'major', 'enterprise', 'top', 'key', 'local', 'national',
  'public', 'private', 'tech', 'technology', 'digital', 'financial',
  'banking', 'retail', 'healthcare',
]);

const TITLE_MARKER_FILLERS = new Set([
  'remote', 'fully', 'hybrid', 'onsite', 'on-site', 'wfh', 'work', 'from', 'home',
  'only', 'based', 'located', 'living', 'residing', 'in', 'within',
  'location', 'locations', 'region', 'country',
  'timezone', 'timezones', 'time', 'zone', 'zones', 'hours',
  'role', 'position', 'job', 'open', 'to', 'for',
  'candidates', 'applicants', 'residents', 'citizens',
]);
const TITLE_ONLY_BACKWARD_FILLERS = new Set([
  'remote', 'fully', 'hybrid', 'onsite', 'on-site',
  'based', 'located', 'living', 'residing',
  'residents', 'citizens', 'candidates', 'applicants', 'in', 'within',
]);
const TITLE_ONLY_FORWARD_FILLERS = new Set([
  'in', 'within', 'for', 'to',
  'based', 'located', 'living', 'residing',
  'residents', 'citizens', 'candidates', 'applicants',
]);

const VISIT_ANCHOR_RE = /\b(?:visits?|visiting|trips?|travel(?:l?ing)?|commut(?:e|ing)|in[\s-]person|on[\s-]?site|onsite|office\s+days?|client[\s-]sites?|customer[\s-]sites?|work(?:ing)?\s+(?:at|from)\s+(?:the\s+|our\s+|a\s+)?(?:(?:client|customer|company|partner|project)(?:'s)?\s+)?(?:office|offices|site|sites|location|locations|hq|headquarters|hub|hubs|campus|premises|studio)|relocat(?:e|ing|ion))\b/gi;
const VISIT_REQ_SIGNAL_RE = /\b(?:requires?|required|must|\d+(?:\s*[-\u2013]\s*\d+)?\s+days?\b[^.;!?]{0,25}?\b(?:on[\s-]?site|onsite|in[\s-]person|in\s+(?:the|our)\s+office)|needs?\s+to|expected\s+to|will\s+need\s+to|willing(?:ness)?(?:\s+to)?|able\s+to|ability\s+to|available\s+to|ready\s+to|open\s+to|occasional(?:ly)?|regular(?:ly)?|periodic(?:ally)?|monthly|quarterly|weekly|\d+\s+days?\s+(?:a|per)\s+(?:week|month)|(?:once|twice|\d+\s+times?)\s+(?:a|per)\s+(?:week|month|quarter|year))\b/;
const OFFICE_WORD_IN_SENTENCE_RE = /\b(?:office|offices|hq|headquarters|hub|hubs|campus|site|sites|premises|studio|in[\s-]person|on[\s-]?site|onsite|office\s+days?)\b/;
const STANDALONE_ONSITE_VISIT_RE = /^\s*(?:work(?:ing)?\s+)?(?:on[\s-]?site|onsite)\s+(?:in|at)\b/i;
const RELOCATE_TO_RE = /\brelocat(?:e|ing|ion)\s+to\b/i;
const RELOCATE_BENEFIT_RE = /\b(?:offer(?:s|ing)?|provide(?:s|ing)?|available|package|assistance|support|allowance|bonus|stipend|reimbursement|sponsored|sponsorship)\b/;

const TZ_ANCHOR_RE = /\b(?:time\s*zones?|timezones?|business\s+hours|working\s+hours|hours)\b/gi;
const TZ_TIME_WORD_RE = /\btime\b/gi;
const TZ_OFFSET_RE = /\b(?:UTC|GMT)\s*[+\-\u2212]\s*\d{1,2}(?::\d{2})?\b/gi;
const TZ_REQ_SIGNAL_RE = /\b(?:must|required|requires?|needs?\s+to|have\s+to|should|expected\s+to|overlap(?:ping)?|align(?:ed)?\s+with|within|available\s+(?:during|in))\b/;
const TZ_OPEN_PHRASE_RE = /\b(?:any\s+time\s*zones?|across\s+(?:all\s+)?time\s*zones?|all\s+time\s*zones?|regardless\s+of\s+time\s*zones?|flexible\s+(?:working\s+)?hours)\b/;
const TZ_ABBREV_RE = /^(?:EST|EDT|ET|CST|CDT|CT|MST|MDT|MT|PST|PDT|PT|CET|CEST|EET|EEST|WET|WEST|BST|GMT|UTC|IST|JST|KST|SGT|ICT|HKT|AEST|AEDT|ACST|AWST|NZST|NZDT|EAT|WAT|CAT|SAST|BRT|ART)$/i;
const AU_TZ_ABBREV_RE = /^(?:AEST|AEDT)$/i;
const TZ_NAMED_ZONE_RE = /^(?:eastern|pacific|central|mountain|atlantic)$/i;

const LOCATION_LINE_RE = /^\s*(?:locations?|residen(?:ce|cy)|based(?:\s+in)?|located(?:\s+in)?|country|region)\s*:\s*(.+)$/i;

function classifyPlace(phrase, res) {
  if (res.countries.length === 0 && res.regions.length > 0) return 'region';
  if (parseCountryInput(phrase)) return 'country';
  if (resolvePlaceCountries(phrase).length === 0 && stateNameCountries(phrase).length === 0) return 'country';
  return 'city';
}

function stripDroppedTokens(tokens) {
  return tokens.filter((t) => t.isPunct || (!OFFICE_NOUNS.has(t.lower) && !DROP_WORK_MODE_WORDS.has(t.lower)));
}

function readPresencePlaces(tokens, startIdx, sentence, { dropOfficeAndMode = true } = {}) {
  const sliced = tokens.slice(startIdx);
  const workTokens = dropOfficeAndMode ? stripDroppedTokens(sliced) : sliced;
  const fwd = readPlaceListForward(workTokens, 0, sentence, { isVietnamese: false });
  if (fwd.special === 'self') {
    return { ...fwd, places: [] };
  }

  const places = [];
  let i = 0;
  while (i < workTokens.length) {
    const tok = workTokens[i];
    if (tok.isPunct) {
      if (!CONNECTOR_PUNCT.has(tok.text)) break;
      i += 1;
      continue;
    }
    if (
      i + 1 < workTokens.length
      && !workTokens[i + 1].isPunct
      && (tok.lower === 'one' || tok.lower === 'any')
      && workTokens[i + 1].lower === 'of'
    ) {
      i += 2;
      continue;
    }
    let matched = false;
    for (let size = Math.min(4, workTokens.length - i); size >= 1; size -= 1) {
      const slice = workTokens.slice(i, i + size);
      if (slice.some((t) => t.isPunct)) continue;
      const res = resolveTokenGroup(slice, { isVietnamese: false });
      if (res) {
        const text = slice.map((t) => t.text).join(' ');
        places.push({ text, level: classifyPlace(text, res) });
        i += size;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (CONNECTOR_FILLERS.has(tok.lower)) {
      i += 1;
      continue;
    }
    break;
  }

  let afterOffset = fwd.lastPlaceEnd;
  if (afterOffset !== null && dropOfficeAndMode) {
    let k = tokenIndexAtOrAfter(tokens, afterOffset);
    while (k < tokens.length && !tokens[k].isPunct && (OFFICE_NOUNS.has(tokens[k].lower) || DROP_WORK_MODE_WORDS.has(tokens[k].lower))) {
      afterOffset = tokens[k].end;
      k += 1;
    }
  }

  return { ...fwd, places, afterOffset };
}

function readAllPlacesInLine(text) {
  const tokens = stripDroppedTokens(tokenizeSentence(text))
    .filter((t) => t.isPunct || (t.lower !== 'fully' && t.lower !== 'wfh' && t.lower !== 'only'));
  const places = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].isPunct) continue;
    for (let size = Math.min(4, tokens.length - i); size >= 1; size -= 1) {
      const slice = tokens.slice(i, i + size);
      if (slice.some((t) => t.isPunct)) continue;
      const res = resolveTokenGroup(slice, { isVietnamese: false });
      if (res) {
        const phrase = slice.map((t) => t.text).join(' ');
        places.push({ text: phrase, level: classifyPlace(phrase, res) });
        i += size - 1;
        break;
      }
    }
  }
  return places;
}

function clauseBeforeAnchor(plain, anchorStart) {
  const before = plain.slice(0, anchorStart);
  const idx = Math.max(
    before.lastIndexOf(','),
    before.lastIndexOf(';'),
    before.lastIndexOf(':'),
    before.lastIndexOf(' - '),
  );
  if (idx < 0) return before;
  const offset = before.startsWith(' - ', idx) ? 3 : 1;
  return before.slice(idx + offset);
}

function shouldSkipAnchor(plain, anchorStart, anchorEnd, afterOffset, tokens, phraseStartIdx, hasParsedPlaceAfter, isOptionalSentence) {
  if (CLAUSE_NEGATION_RE.test(clauseBeforeAnchor(plain, anchorStart))) return true;
  if (hasNegatedNeed(plain, anchorStart, anchorEnd, afterOffset, tokens, phraseStartIdx, hasParsedPlaceAfter)) return true;
  if (isOptionalSentence && !GOVERNING_REQ_RE.test(plain.slice(Math.max(0, anchorStart - 40), anchorEnd))) return true;
  return false;
}

function shouldSkipSentence(sentence, plain) {
  if (EO_RE.test(plain)) return true;
  if (/\?\s*$/.test(sentence)) return true;
  if (CONDITIONAL_RE.test(plain)) return true;
  if (hasSubgroupCondition(plain, sentence)) return true;
  if (EXTENDED_SUBGROUP_RE.test(plain) && !/\bonly\b/.test(plain)) return true;
  return false;
}

function makePlaceResult(kind, fwd) {
  if (fwd.special === 'self') return null;
  if (fwd.isTimeZone) {
    return {
      kind: 'timezone',
      countries: fwd.countries,
      regions: fwd.regions,
      places: fwd.places,
      unnamed: false,
    };
  }
  if (fwd.special === 'unnamed' || (fwd.unreadPlaces.length > 0 && fwd.countries.length === 0 && fwd.regions.length === 0)) {
    return { kind, countries: [], regions: [], places: [], unnamed: true };
  }
  if (fwd.countries.length > 0 || fwd.regions.length > 0) {
    return { kind, countries: fwd.countries, regions: fwd.regions, places: fwd.places, unnamed: false };
  }
  return null;
}

function extractLocationLines(text) {
  const out = [];
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  for (const rawLine of normalized.split(/\n+/)) {
    const line = rawLine.replace(/^\s*(?:[-*•·‣▪▫◦\u2013\u2014+]|\d+[.)])\s*/, '').trim();
    const match = LOCATION_LINE_RE.exec(line);
    if (!match) continue;
    const rest = match[1].trim();
    if (!rest) continue;
    const plain = rest.toLowerCase();
    if (EO_RE.test(plain) || /\banywhere\b/.test(plain) || CLAUSE_NEGATION_RE.test(plain) || /\b(?:worldwide|global)\b/.test(plain)) continue;
    const parsed = parseLocation(rest);
    if (parsed.isWorldwide) continue;
    if (parsed.countries.length === 0 && parsed.regions.length === 0) continue;
    out.push({
      kind: 'based',
      countries: [...parsed.countries].sort(),
      regions: [...parsed.regions].sort(),
      places: readAllPlacesInLine(rest),
      unnamed: false,
    });
  }
  return out;
}

function extractZoneFromTokensBackward(tokens, endIdxExclusive) {
  const countries = new Set();
  const tzCountries = new Set();
  const regions = new Set();
  const places = [];
  let hasExternalZone = false;
  let hasUnresolvedZone = false;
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
      const res = resolveTokenGroup(slice, { isVietnamese: false });
      if (res) {
        const phrase = slice.map((t) => t.text).join(' ');
        for (const c of res.countries) countries.add(c);
        for (const r of res.regions) regions.add(r);
        places.unshift({ text: phrase, level: classifyPlace(phrase, res) });
        i -= size;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (TZ_ABBREV_RE.test(prev.text) || TZ_NAMED_ZONE_RE.test(prev.text)) {
      hasExternalZone = true;
      if (AU_TZ_ABBREV_RE.test(prev.text)) tzCountries.add('AU');
      else hasUnresolvedZone = true;
      i -= 1;
      continue;
    }
    if (CONNECTOR_FILLERS.has(prev.lower) && i - 1 > 0) {
      const beforeFiller = tokens[i - 2];
      if (!beforeFiller.isPunct && (TZ_ABBREV_RE.test(beforeFiller.text) || TZ_NAMED_ZONE_RE.test(beforeFiller.text) || resolveTokenGroup([beforeFiller], { isVietnamese: false }))) {
        i -= 1;
        continue;
      }
    }
    break;
  }

  return {
    found: countries.size > 0 || regions.size > 0 || hasExternalZone,
    countries: [...countries].sort(),
    tzCountries: [...tzCountries].sort(),
    regions: [...regions].sort(),
    places,
    hasUnresolvedZone,
  };
}

function extractZoneAfterConnector(tokens, startIdx, sentence) {
  let idx = startIdx;
  if (idx >= tokens.length || tokens[idx].isPunct) return null;
  if (!['with', 'of', 'in'].includes(tokens[idx].lower)) return null;
  idx += 1;
  while (idx < tokens.length && !tokens[idx].isPunct && CONNECTOR_FILLERS.has(tokens[idx].lower)) {
    idx += 1;
  }
  if (idx >= tokens.length || tokens[idx].isPunct) return null;
  const fwd = readPresencePlaces(tokens, idx, sentence, { dropOfficeAndMode: false });
  const tzCountries = new Set();
  const tzRegions = new Set();
  let hasUnresolvedZone = false;
  const isAllCaps = /[A-Z]/.test(sentence) && !/[a-z]/.test(sentence);

  for (const phrase of fwd.unreadPlaces) {
    if (AU_TZ_ABBREV_RE.test(phrase)) tzCountries.add('AU');
    else if (TZ_ABBREV_RE.test(phrase) || TZ_NAMED_ZONE_RE.test(phrase)) hasUnresolvedZone = true;
  }

  let pos = idx + fwd.consumedTo;
  let sawTrailingZone = false;
  while (pos < tokens.length) {
    const tok = tokens[pos];
    if (!tok.isPunct && (TZ_ABBREV_RE.test(tok.text) || TZ_NAMED_ZONE_RE.test(tok.text))) {
      sawTrailingZone = true;
      if (AU_TZ_ABBREV_RE.test(tok.text)) tzCountries.add('AU');
      else hasUnresolvedZone = true;
      pos += 1;
      continue;
    }
    if ((tok.isPunct && CONNECTOR_PUNCT.has(tok.text)) || (!tok.isPunct && CONNECTOR_FILLERS.has(tok.lower))) {
      let next = pos + 1;
      while (
        next < tokens.length
        && (
          (tokens[next].isPunct && CONNECTOR_PUNCT.has(tokens[next].text))
          || (!tokens[next].isPunct && CONNECTOR_FILLERS.has(tokens[next].lower))
        )
      ) {
        next += 1;
      }
      if (next < tokens.length && !tokens[next].isPunct) {
        if (TZ_ABBREV_RE.test(tokens[next].text) || TZ_NAMED_ZONE_RE.test(tokens[next].text)) {
          pos = next;
          continue;
        }
        if (sawTrailingZone) {
          const rem = readPresencePlaces(tokens, next, sentence, { dropOfficeAndMode: false });
          if (rem.countries.length > 0 || rem.regions.length > 0 || rem.unreadPlaces.length > 0) {
            for (const c of rem.countries) tzCountries.add(c);
            for (const r of rem.regions) tzRegions.add(r);
            for (const phrase of rem.unreadPlaces) {
              if (AU_TZ_ABBREV_RE.test(phrase)) tzCountries.add('AU');
              else if (TZ_ABBREV_RE.test(phrase) || TZ_NAMED_ZONE_RE.test(phrase)) hasUnresolvedZone = true;
            }
            sawTrailingZone = false;
            pos = next + rem.consumedTo;
            continue;
          }
          sawTrailingZone = false;
          pos = next;
          continue;
        }
      }
      break;
    }
    if (
      pos > idx
      && !tok.isPunct
      && /^[A-Z][A-Za-z]{1,}$/.test(tok.text)
      && !NON_PLACE_SINGLE_WORDS.has(tok.lower)
      && (!isAllCaps || tok.text.length <= 5)
      && (
        (tokens[pos - 1].isPunct && CONNECTOR_PUNCT.has(tokens[pos - 1].text))
        || (!tokens[pos - 1].isPunct && ['and', 'or'].includes(tokens[pos - 1].lower))
      )
    ) {
      hasUnresolvedZone = true;
    }
    break;
  }

  if (fwd.countries.length > 0 || fwd.regions.length > 0) {
    return {
      countries: fwd.countries,
      tzCountries: [...tzCountries].sort(),
      regions: fwd.regions,
      tzRegions: [...tzRegions].sort(),
      places: fwd.places,
      hasUnresolvedZone,
    };
  }
  const tok = tokens[idx];
  if (TZ_ABBREV_RE.test(tok.text) || TZ_NAMED_ZONE_RE.test(tok.text)) {
    return {
      countries: [],
      tzCountries: [...tzCountries].sort(),
      regions: [],
      tzRegions: [...tzRegions].sort(),
      places: [],
      hasUnresolvedZone,
    };
  }
  return null;
}

function hasPlaceEndingAt(tokens, endIdxExclusive) {
  for (let size = Math.min(4, endIdxExclusive); size >= 1; size -= 1) {
    const slice = tokens.slice(endIdxExclusive - size, endIdxExclusive);
    if (slice.some((t) => t.isPunct)) continue;
    if (resolveTokenGroup(slice, { isVietnamese: false })) return true;
  }
  return false;
}

function readPlacesBackward(tokens, endIdxExclusive) {
  const countries = new Set();
  const regions = new Set();
  const places = [];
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
      const res = resolveTokenGroup(slice, { isVietnamese: false });
      if (res) {
        const phrase = slice.map((t) => t.text).join(' ');
        for (const c of res.countries) countries.add(c);
        for (const r of res.regions) regions.add(r);
        places.unshift({ text: phrase, level: classifyPlace(phrase, res) });
        i -= size;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (CONNECTOR_FILLERS.has(prev.lower) && i - 1 > 0 && hasPlaceEndingAt(tokens, i - 1)) {
      i -= 1;
      continue;
    }
    break;
  }

  return {
    countries: [...countries].sort(),
    regions: [...regions].sort(),
    places,
    consumedFrom: i,
  };
}

const ATTEND_OFFICE_NOUNS = new Set(['office', 'offices', 'hq', 'headquarters', 'hub', 'hubs', 'campus', 'premises', 'studio']);
const ATTEND_CUE_RE = /(?:\b(?:work(?:ing)?|attend(?:ing)?|come|coming|go|going|commut(?:e|ing)|be|being|present|sit(?:ting)?|travel(?:l?ing)?|fly(?:ing)?|visit(?:ing)?)|\bdays?(?:\s+(?:a|per)\s+(?:week|month))?|\b(?:once|twice)\s+(?:a|per)\s+(?:week|month))\s+(?:(?:from|to|into|at|in|out\s+of)\s+)?(?:(?:the|our|a|an|one\s+of\s+our|either)\s+)*$/i;
const ATTEND_SIGNAL_RE = /\b(?:must|required|requires?|mandatory|expected|need(?:s|ed)?\s+to|have\s+to|will|you'll|\d+\s+days?|(?:one|two|three|four|five)\s+days?|(?:once|twice)\s+a|when(?:ever)?\s+(?:needed|required|necessary)|as\s+(?:needed|required)|from\s+time\s+to\s+time|regularly|weekly|monthly|quarterly|occasionally|periodically)\b/i;
const ATTEND_OPTIONAL_RE = /\b(?:optional(?:ly)?|can|could|may|welcome|free\s+to|feel\s+free|if\s+you\s+(?:like|wish|want|prefer)|your\s+choice|up\s+to\s+you|prefer(?:red)?|not\s+required|no\s+need|(?:or|and\s*\/\s*or)\s+(?:(?:from|at)\s+)?(?:home|anywhere|remotely|remote)|(?:home|anywhere|remotely|remote)\s+or)\b/i;
const ATTEND_OFFICE_FOLLOW_NOUNS = new Set(['manager', 'managers', 'team', 'teams', 'lead', 'leads', 'head', 'director', 'staff', 'colleagues', 'employees', 'culture', 'party', 'parties', 'events', 'event', 'lunch', 'perks', 'benefits']);
const ATTEND_HARD_RE = /\b(?:must|required|requires?|mandatory|expected|need(?:s|ed)?\s+to|have\s+to)\b/i;

function readAttendanceOffices(sentence, plain, tokens, isOptionalSentence) {
  if (!ATTEND_SIGNAL_RE.test(plain)) return [];
  if (ATTEND_OPTIONAL_RE.test(plain) && !ATTEND_HARD_RE.test(plain)) return [];
  const out = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.isPunct || !ATTEND_OFFICE_NOUNS.has(tok.lower)) continue;
    const bwd = readPlacesBackward(tokens, k);
    let placesFound = null;
    let cueEnd = tok.start;
    let afterOffset = tok.end;
    if (bwd.consumedFrom < k && (bwd.countries.length > 0 || bwd.regions.length > 0)) {
      placesFound = { countries: bwd.countries, regions: bwd.regions, places: bwd.places };
      cueEnd = tokens[bwd.consumedFrom].start;
    } else if (k + 2 < tokens.length && !tokens[k + 1].isPunct && (tokens[k + 1].lower === 'in' || tokens[k + 1].lower === 'at')) {
      const fwd = readPresencePlaces(tokens, k + 2, sentence);
      if (!fwd.isTimeZone && !fwd.orRelocate && (fwd.countries.length > 0 || fwd.regions.length > 0)) {
        placesFound = { countries: fwd.countries, regions: fwd.regions, places: fwd.places };
        afterOffset = fwd.afterOffset ?? fwd.lastPlaceEnd ?? tok.end;
      }
    }
    if (!placesFound) continue;
    const follow = tokens[k + 1];
    if (follow && !follow.isPunct && ATTEND_OFFICE_FOLLOW_NOUNS.has(follow.lower)) continue;
    const prefix = sentence.slice(0, cueEnd);
    const cue = ATTEND_CUE_RE.exec(prefix);
    if (!cue) continue;
    if (shouldSkipAnchor(plain, cue.index, cueEnd, afterOffset, tokens, tokenIndexEndingAtOrBefore(tokens, cue.index), true, isOptionalSentence)) continue;
    if (hasHelpBefore(plain, cue.index)) continue;
    out.push({ kind: 'visit', countries: placesFound.countries, regions: placesFound.regions, places: placesFound.places, unnamed: false });
  }
  return out;
}

function parsePresenceSentence(sentence) {
  const plain = sentence.toLowerCase();
  if (shouldSkipSentence(sentence, plain)) return [];

  const isOptionalSentence = OPTIONAL_WORD_RE.test(plain) || OPTIONAL_EXTRA_RE.test(plain);
  const tokens = tokenizeSentence(sentence);
  const results = [];

  const pushBased = (anchorStart, anchorEnd, fwdIdx, { expandHyphenBased = false, dropOfficeAndMode = true } = {}) => {
    const startTokens = expandHyphenBased
      ? tokens.slice(fwdIdx).flatMap((t) => {
          const bm = !t.isPunct ? /^(.+)-based$/i.exec(t.text) : null;
          if (!bm) return [t];
          return [
            { text: bm[1], lower: bm[1].toLowerCase(), start: t.start, end: t.start + bm[1].length, isPunct: false },
            { text: 'based', lower: 'based', start: t.start + bm[1].length + 1, end: t.end, isPunct: false },
          ];
        })
      : tokens.slice(fwdIdx);
    const fwd = readPresencePlaces(startTokens, 0, sentence, { dropOfficeAndMode });
    if (shouldSkipAnchor(plain, anchorStart, anchorEnd, fwd.afterOffset ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null, isOptionalSentence)) {
      return;
    }
    if (hasHelpBefore(plain, anchorStart)) return;
    if (fwd.orRelocate) return;
    const stmt = makePlaceResult('based', fwd);
    if (stmt) results.push(stmt);
  };

  for (const re of [BASED_SUBJECT_RE, REMOTE_BASED_RE, LIVING_STRONG_RE, LIVING_PHRASE_STRONG_RE, RESIDENCE_IN_RE]) {
    re.lastIndex = 0;
    for (const m of sentence.matchAll(re)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      pushBased(anchorStart, anchorEnd, tokenIndexAtOrAfter(tokens, anchorEnd));
    }
  }

  const standaloneMatch = STANDALONE_BASED_RE.exec(sentence);
  if (standaloneMatch) {
    const anchorStart = standaloneMatch.index;
    const anchorEnd = anchorStart + standaloneMatch[0].length;
    const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
    const fwd = readPresencePlaces(tokens, fwdIdx, sentence, { dropOfficeAndMode: true });
    if (
      fwd.lastPlaceEnd !== null
      && !fwd.isTimeZone
      && !fwd.orRelocate
      && (fwd.countries.length > 0 || fwd.regions.length > 0)
      && !shouldSkipAnchor(plain, anchorStart, anchorEnd, fwd.afterOffset ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), true, isOptionalSentence)
      && !hasHelpBefore(plain, anchorStart)
    ) {
      const consumedOffset = fwd.afterOffset ?? fwd.lastPlaceEnd;
      const tailTokens = tokens.filter((t) => t.start >= consumedOffset);
      const restOk = tailTokens.every(
        (t) => t.isPunct || CONNECTOR_FILLERS.has(t.lower) || DROP_WORK_MODE_WORDS.has(t.lower) || OFFICE_NOUNS.has(t.lower) || t.lower === 'fully' || t.lower === 'wfh' || t.lower === 'only',
      );
      if (restOk) {
        results.push({
          kind: 'based',
          countries: fwd.countries,
          regions: fwd.regions,
          places: fwd.places,
          unnamed: false,
        });
      }
    }
  }

  if (GOVERNING_REQ_RE.test(plain) || RESIDENCE_REQ_SIGNAL_RE.test(plain)) {
    RESIDENCE_WORD_RE.lastIndex = 0;
    for (const m of sentence.matchAll(RESIDENCE_WORD_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const bwdEnd = tokenIndexEndingAtOrBefore(tokens, anchorStart);
      const bwd = readPlacesBackward(tokens, bwdEnd);
      if (bwd.countries.length === 0 && bwd.regions.length === 0) continue;
      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, anchorEnd, tokens, bwd.consumedFrom, false, isOptionalSentence)) continue;
      if (hasHelpBefore(plain, anchorStart)) continue;
      results.push({
        kind: 'based',
        countries: bwd.countries,
        regions: bwd.regions,
        places: bwd.places,
        unnamed: false,
      });
    }
  }

  LIVING_PRE_BASED_STRONG_RE.lastIndex = 0;
  for (const m of sentence.matchAll(LIVING_PRE_BASED_STRONG_RE)) {
    const anchorStart = m.index;
    const anchorEnd = anchorStart + m[0].length;
    pushBased(anchorStart, anchorEnd, tokenIndexAtOrAfter(tokens, anchorEnd), { expandHyphenBased: true });
  }

  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.isPunct) continue;
    const basedMatch = /^(.+)-based$/i.exec(tok.text);
    if (!basedMatch) continue;
    let roleTok = null;
    for (let step = 1; step <= 4 && i + step < tokens.length; step += 1) {
      const cand = tokens[i + step];
      if (cand.isPunct) break;
      if (SINGULAR_ROLE_NOUNS.has(cand.lower)) {
        roleTok = cand;
        break;
      }
      if (BASED_MODIFIER_STOP_WORDS.has(cand.lower)) break;
    }
    if (!roleTok) continue;
    const prefix = basedMatch[1].replace(/[-\u2013\u2014]+/g, ' ').trim();
    if (!prefix) continue;
    if (shouldSkipAnchor(plain, tok.start, roleTok.end, roleTok.end, tokens, i, true, isOptionalSentence)) continue;
    if (hasHelpBefore(plain, tok.start)) continue;
    const prefixTokens = tokenizeSentence(prefix);
    const fwd = readPresencePlaces(prefixTokens, 0, prefix, { dropOfficeAndMode: false });
    if (fwd.countries.length > 0 || fwd.regions.length > 0) {
      results.push({
        kind: 'based',
        countries: fwd.countries,
        regions: fwd.regions,
        places: fwd.places,
        unnamed: false,
      });
    }
  }

  if (!CLIENT_GLOBAL_SKIP_RE.test(plain)) {
    CLIENT_FWD_RE.lastIndex = 0;
    for (const m of sentence.matchAll(CLIENT_FWD_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const fwdIdx = tokenIndexAtOrAfter(tokens, anchorEnd);
      const fwd = readPresencePlaces(tokens, fwdIdx, sentence);
      if (fwd.isTimeZone || fwd.orRelocate) continue;
      if (fwd.countries.length === 0 && fwd.regions.length === 0) continue;
      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, fwd.afterOffset ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null, isOptionalSentence)) {
        continue;
      }
      results.push({
        kind: 'client',
        countries: fwd.countries,
        regions: fwd.regions,
        places: fwd.places,
        unnamed: false,
      });
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.isPunct || !CLIENT_NOUNS.has(tok.lower)) continue;
      let j = i;
      while (j > 0 && !tokens[j - 1].isPunct && CLIENT_NEUTRAL_ADJ.has(tokens[j - 1].lower)) {
        j -= 1;
      }
      if (j === 0) continue;
      const prev = tokens[j - 1];
      const basedMatch = !prev.isPunct ? /^(.+)-based$/i.exec(prev.text) : null;
      if (basedMatch) {
        if (shouldSkipAnchor(plain, prev.start, tok.end, tok.end, tokens, j - 1, false, isOptionalSentence)) continue;
        const prefix = basedMatch[1].replace(/[-\u2013\u2014]+/g, ' ').trim();
        if (!prefix) continue;
        const prefixTokens = tokenizeSentence(prefix);
        const fwd = readPresencePlaces(prefixTokens, 0, prefix, { dropOfficeAndMode: false });
        if (fwd.countries.length > 0 || fwd.regions.length > 0) {
          results.push({
            kind: 'client',
            countries: fwd.countries,
            regions: fwd.regions,
            places: fwd.places,
            unnamed: false,
          });
        }
        continue;
      }

      const bwd = readPlacesBackward(tokens, j);
      if (bwd.countries.length === 0 && bwd.regions.length === 0) continue;
      if (shouldSkipAnchor(plain, tok.start, tok.end, tok.end, tokens, bwd.consumedFrom, false, isOptionalSentence)) continue;
      results.push({
        kind: 'client',
        countries: bwd.countries,
        regions: bwd.regions,
        places: bwd.places,
        unnamed: false,
      });
    }
  }

  const hasVisitSignal = VISIT_REQ_SIGNAL_RE.test(plain);
  const hasStandaloneOnsite = STANDALONE_ONSITE_VISIT_RE.test(plain);
  const hasRelocateTo = RELOCATE_TO_RE.test(plain);
  if (hasVisitSignal || hasStandaloneOnsite || hasRelocateTo) {
    const hasOfficeWord = OFFICE_WORD_IN_SENTENCE_RE.test(plain);
    const visitStmts = [];
    VISIT_ANCHOR_RE.lastIndex = 0;
    for (const m of sentence.matchAll(VISIT_ANCHOR_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const isRelocation = /^relocat/i.test(m[0]);
      if (!hasVisitSignal) {
        if (isRelocation) {
          if (!/^relocat(?:e|ing|ion)\s+to\b/i.test(sentence.slice(anchorStart))) continue;
        } else if (hasStandaloneOnsite) {
          const isLeadOnsite = /^(?:on[\s-]?site|onsite)$/i.test(m[0])
            && /^\s*(?:work(?:ing)?\s+)?$/i.test(sentence.slice(0, anchorStart))
            && /^\s+(?:in|at)\b/i.test(sentence.slice(anchorEnd));
          if (!isLeadOnsite) continue;
        } else {
          continue;
        }
      }
      const tail = sentence.slice(anchorEnd);
      const clauseLimit = tail.search(/[,;:.!?]|\s-\s/);
      const clause = clauseLimit >= 0 ? tail.slice(0, clauseLimit) : tail;
      if (isRelocation) {
        if (hasHelpBefore(plain, anchorStart)) continue;
        if (RELOCATE_BENEFIT_RE.test(clauseBeforeAnchor(plain, anchorStart)) || RELOCATE_BENEFIT_RE.test(clause.toLowerCase())) continue;
      }
      const prepMatch = /\b(?:to|at|in|from)\b\s*(?:(?:one\s+of\s+our|the|our|either)\s+)?(?:(?:client|customer|company|partner|project)(?:'s)?\s+(?:office|offices|site|sites|location|locations|hq|headquarters|hub|hubs|campus|premises|studio)\s+(?:in|at)\s+(?:the\s+)?)?/i.exec(clause);
      let readStartChar = null;
      if (prepMatch) {
        readStartChar = anchorEnd + prepMatch.index + prepMatch[0].length;
      } else if (/^visits?$/i.test(m[0]) || /^visiting$/i.test(m[0])) {
        const directMatch = /^\s+(?:(?:one\s+of\s+our|the|our|either)\s+)?/i.exec(clause);
        if (directMatch) readStartChar = anchorEnd + directMatch[0].length;
      }

      let fwd = { special: null, countries: [], regions: [], places: [], unreadPlaces: [], lastPlaceEnd: null, afterOffset: null, orRelocate: false, isTimeZone: false };
      if (readStartChar !== null) {
        fwd = readPresencePlaces(tokens, tokenIndexAtOrAfter(tokens, readStartChar), sentence);
      }

      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, fwd.afterOffset ?? anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), fwd.lastPlaceEnd !== null, isOptionalSentence)) {
        continue;
      }
      if (fwd.special === 'self') continue;
      if (fwd.isTimeZone) {
        visitStmts.push({ kind: 'timezone', countries: fwd.countries, regions: fwd.regions, places: fwd.places, unnamed: false });
        continue;
      }
      if (fwd.countries.length > 0 || fwd.regions.length > 0) {
        visitStmts.push({ kind: 'visit', countries: fwd.countries, regions: fwd.regions, places: fwd.places, unnamed: false });
      } else if (!isRelocation && (fwd.special === 'unnamed' || fwd.unreadPlaces.length > 0 || hasOfficeWord)) {
        visitStmts.push({ kind: 'visit', countries: [], regions: [], places: [], unnamed: true });
      }
    }
    const hasNamedVisit = visitStmts.some((s) => s.kind === 'visit' && !s.unnamed);
    for (const stmt of visitStmts) {
      if (stmt.kind === 'visit' && stmt.unnamed && hasNamedVisit) continue;
      results.push(stmt);
    }
  }

  results.push(...readAttendanceOffices(sentence, plain, tokens, isOptionalSentence));

  if (TZ_REQ_SIGNAL_RE.test(plain) && !TZ_OPEN_PHRASE_RE.test(plain)) {
    TZ_ANCHOR_RE.lastIndex = 0;
    for (const m of sentence.matchAll(TZ_ANCHOR_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const anchorText = m[0].toLowerCase();
      const bwdEnd = tokenIndexEndingAtOrBefore(tokens, anchorStart);
      const bwd = extractZoneFromTokensBackward(tokens, bwdEnd);
      const after = anchorText === 'hours'
        ? extractZoneAfterConnector(tokens, tokenIndexAtOrAfter(tokens, anchorEnd), sentence)
        : null;
      const zone = bwd.found ? bwd : after;
      if (!zone) continue;
      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, anchorEnd, tokens, bwdEnd, false, isOptionalSentence)) continue;
      results.push({
        kind: 'timezone',
        countries: zone.countries,
        tzCountries: zone.tzCountries ?? [],
        regions: zone.regions,
        tzRegions: zone.tzRegions ?? [],
        places: zone.places,
        unnamed: false,
        hasUnresolvedZone: Boolean(zone.hasUnresolvedZone),
      });
    }

    TZ_TIME_WORD_RE.lastIndex = 0;
    for (const m of sentence.matchAll(TZ_TIME_WORD_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      if (/^\s*zones?\b/i.test(sentence.slice(anchorEnd))) continue;
      const bwdEnd = tokenIndexEndingAtOrBefore(tokens, anchorStart);
      if (bwdEnd === 0) continue;
      const prev = tokens[bwdEnd - 1];
      if (prev.isPunct || NON_PLACE_SINGLE_WORDS.has(prev.lower)) continue;
      const bwd = extractZoneFromTokensBackward(tokens, bwdEnd);
      if (!bwd.found) continue;
      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, anchorEnd, tokens, bwdEnd, false, isOptionalSentence)) continue;
      results.push({
        kind: 'timezone',
        countries: bwd.countries,
        tzCountries: bwd.tzCountries ?? [],
        regions: bwd.regions,
        places: bwd.places,
        unnamed: false,
        hasUnresolvedZone: Boolean(bwd.hasUnresolvedZone),
      });
    }

    TZ_OFFSET_RE.lastIndex = 0;
    for (const m of sentence.matchAll(TZ_OFFSET_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      if (shouldSkipAnchor(plain, anchorStart, anchorEnd, anchorEnd, tokens, tokenIndexEndingAtOrBefore(tokens, anchorStart), false, isOptionalSentence)) continue;
      results.push({
        kind: 'timezone',
        countries: [],
        tzCountries: [],
        regions: [],
        places: [],
        unnamed: false,
        hasUnresolvedZone: true,
      });
    }
  }

  return results;
}

function dedupeStatements(statements, { includeTimezoneMeta = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const stmt of statements) {
    const key = JSON.stringify([
      stmt.kind,
      stmt.unnamed,
      stmt.countries,
      stmt.regions,
      stmt.places.map((p) => `${p.level}:${p.text}`),
      ...(includeTimezoneMeta ? [stmt.tzCountries ?? [], stmt.tzRegions ?? [], Boolean(stmt.hasUnresolvedZone)] : []),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stmt);
  }
  return out;
}

function expandTitleTokens(tokens) {
  return tokens.flatMap((t) => {
    if (t.isPunct) return [t];
    const basedMatch = /^(.+)-based$/i.exec(t.text);
    if (basedMatch) {
      return [
        { text: basedMatch[1], lower: basedMatch[1].toLowerCase(), start: t.start, end: t.start + basedMatch[1].length, isPunct: false },
        { text: 'based', lower: 'based', start: t.start + basedMatch[1].length + 1, end: t.end, isPunct: false },
      ];
    }
    const onlyMatch = /^(.+)-only$/i.exec(t.text);
    if (onlyMatch) {
      return [
        { text: onlyMatch[1], lower: onlyMatch[1].toLowerCase(), start: t.start, end: t.start + onlyMatch[1].length, isPunct: false },
        { text: 'only', lower: 'only', start: t.start + onlyMatch[1].length + 1, end: t.end, isPunct: false },
      ];
    }
    const placeModeMatch = /^(.+)-(remote|hybrid|onsite)$/i.exec(t.text);
    if (placeModeMatch) {
      return [
        { text: placeModeMatch[1], lower: placeModeMatch[1].toLowerCase(), start: t.start, end: t.start + placeModeMatch[1].length, isPunct: false },
        { text: placeModeMatch[2], lower: placeModeMatch[2].toLowerCase(), start: t.start + placeModeMatch[1].length + 1, end: t.end, isPunct: false },
      ];
    }
    const modePlaceMatch = /^(remote|hybrid|onsite)-(.+)$/i.exec(t.text);
    if (modePlaceMatch) {
      return [
        { text: modePlaceMatch[1], lower: modePlaceMatch[1].toLowerCase(), start: t.start, end: t.start + modePlaceMatch[1].length, isPunct: false },
        { text: modePlaceMatch[2], lower: modePlaceMatch[2].toLowerCase(), start: t.start + modePlaceMatch[1].length + 1, end: t.end, isPunct: false },
      ];
    }
    return [t];
  });
}

function resolveTitleTokenGroup(slice) {
  const res = resolveTokenGroup(slice, { isVietnamese: false });
  if (res) return res;
  if (slice.length === 1 && !slice[0].isPunct && /^[A-Z]{2,3}$/.test(slice[0].text)) {
    const key = canonicalCityKey(slice[0].text);
    if (key && key !== slice[0].lower) {
      const cc = resolvePlaceCountries(slice[0].text);
      if (cc.length > 0) return { countries: cc, regions: [] };
    }
  }
  if (slice.length >= 2 && slice.at(-1).lower === 'city' && slice.every((t) => !t.isPunct && /^[A-Z]/.test(t.text))) {
    const cc = locationCountries(slice.map((t) => t.text).join(' '));
    if (cc.length > 0) return { countries: cc, regions: [] };
  }
  return null;
}

function extractTitlePresenceStatements(title) {
  if (typeof title !== 'string' || !title.trim()) return [];
  const normalized = stripAccentsKeepCase(title).trim();
  if (!normalized) return [];

  const segments = [];
  for (const m of normalized.matchAll(/\(([^)]+)\)|\[([^\]]+)\]/g)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (inner) segments.push(inner);
  }
  const outer = normalized.replace(/\([^)]*\)|\[[^\]]*\]/g, ' | ');
  for (const part of outer.split(/\s+(?:[-–—|•·])\s+|\s*[|•·]\s*|\s*,\s+|\s*:\s+/)) {
    const trimmed = part.trim();
    if (trimmed) segments.push(trimmed);
  }

  const out = [];
  for (const seg of segments) {
    if (/\b(?:worldwide|global|anywhere)\b/i.test(seg) && !/\bonly\b/i.test(seg)) continue;
    const rawTokens = tokenizeSentence(seg);
    if (rawTokens.length === 0) continue;
    const tokens = expandTitleTokens(rawTokens);

    const countries = new Set();
    const regions = new Set();
    const places = [];
    let allConsumed = true;
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok.isPunct) {
        if (!CONNECTOR_PUNCT.has(tok.text)) {
          allConsumed = false;
          break;
        }
        i += 1;
        continue;
      }
      let matched = false;
      for (let size = Math.min(4, tokens.length - i); size >= 1; size -= 1) {
        const slice = tokens.slice(i, i + size);
        if (slice.some((t) => t.isPunct)) continue;
        const res = resolveTitleTokenGroup(slice);
        if (res) {
          const phrase = slice.map((t) => t.text).join(' ');
          for (const c of res.countries) countries.add(c);
          for (const r of res.regions) regions.add(r);
          places.push({ text: phrase, level: classifyPlace(phrase, res) });
          i += size;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      if (TITLE_MARKER_FILLERS.has(tok.lower) || CONNECTOR_FILLERS.has(tok.lower)) {
        i += 1;
        continue;
      }
      allConsumed = false;
      break;
    }

    if (allConsumed && (countries.size > 0 || regions.size > 0)) {
      out.push({
        kind: /\b(?:time\s*zones?|timezones?|hours)\b/i.test(seg) ? 'timezone' : 'title',
        countries: [...countries].sort(),
        regions: [...regions].sort(),
        places,
        unnamed: false,
      });
      continue;
    }

    for (const tok of rawTokens) {
      if (tok.isPunct) continue;
      const basedMatch = /^(.+)-based$/i.exec(tok.text);
      if (!basedMatch) continue;
      const prefix = basedMatch[1].replace(/[-\u2013\u2014]+/g, ' ').trim();
      if (!prefix) continue;
      const fwd = readPresencePlaces(tokenizeSentence(prefix), 0, prefix, { dropOfficeAndMode: false });
      if (fwd.countries.length > 0 || fwd.regions.length > 0) {
        out.push({
          kind: 'title',
          countries: fwd.countries,
          regions: fwd.regions,
          places: fwd.places,
          unnamed: false,
        });
      }
    }

    if (/\bonly\b/i.test(seg) && !/\bnot\s+only\b/i.test(seg)) {
      for (let idx = 0; idx < tokens.length; idx += 1) {
        if (tokens[idx].isPunct || tokens[idx].lower !== 'only') continue;

        let bwdEnd = idx;
        while (bwdEnd > 0 && !tokens[bwdEnd - 1].isPunct && TITLE_ONLY_BACKWARD_FILLERS.has(tokens[bwdEnd - 1].lower)) {
          bwdEnd -= 1;
        }
        if (bwdEnd > 0) {
          const bwd = readPlacesBackward(tokens, bwdEnd);
          if (bwd.countries.length > 0 || bwd.regions.length > 0) {
            out.push({
              kind: 'title',
              countries: bwd.countries,
              regions: bwd.regions,
              places: bwd.places,
              unnamed: false,
            });
          }
        }

        let fwdStart = idx + 1;
        while (fwdStart < tokens.length && !tokens[fwdStart].isPunct && TITLE_ONLY_FORWARD_FILLERS.has(tokens[fwdStart].lower)) {
          fwdStart += 1;
        }
        if (fwdStart < tokens.length) {
          const fwd = readPresencePlaces(tokens, fwdStart, seg, { dropOfficeAndMode: true });
          if (!fwd.isTimeZone && (fwd.countries.length > 0 || fwd.regions.length > 0)) {
            out.push({
              kind: 'title',
              countries: fwd.countries,
              regions: fwd.regions,
              places: fwd.places,
              unnamed: false,
            });
          }
        }
      }
    }
  }

  for (const stmt of parsePresenceSentence(normalized)) {
    if (stmt.kind === 'based') {
      out.push({ ...stmt, kind: 'title' });
    }
  }

  return dedupeStatements(out);
}

function findPresenceStatements(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [...extractLocationLines(text)];
  for (const sentence of splitSentences(text)) {
    if (LOCATION_LINE_RE.test(sentence)) continue;
    out.push(...parsePresenceSentence(sentence));
  }
  return dedupeStatements(out, options);
}

export function findPresenceRequirements(text) {
  return findPresenceStatements(text).map(({ kind, countries, regions, places, unnamed }) => ({
    kind,
    countries,
    regions,
    places,
    unnamed,
  }));
}

const CAUSE_PRIORITY = ['based', 'unnamed-based', 'visit', 'timezone', 'title', 'client'];

export function evaluatePresence({
  job = {},
  description = null,
  ownCountries = [],
  applicantLocation = null,
  acceptedTimezones = [],
  attendance = null,
} = {}) {
  const own = new Set(
    (Array.isArray(ownCountries) ? ownCountries : [])
      .filter((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c.trim()))
      .map((c) => c.trim().toUpperCase()),
  );
  if (own.size === 0) {
    return { status: 'pass', cause: null, countries: [], regions: [] };
  }

  const acceptedCountries = new Set();
  const acceptedRegions = new Set();
  for (const entry of Array.isArray(acceptedTimezones) ? acceptedTimezones : []) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const country = parseCountryInput(trimmed);
    if (country) {
      acceptedCountries.add(country);
      continue;
    }
    const region = parseRegionInput(trimmed);
    if (region) {
      acceptedRegions.add(region);
    }
  }
  const hasAcceptedTimezones = acceptedCountries.size > 0 || acceptedRegions.size > 0;
  const isAcceptedCountry = (c) => own.has(c)
    || acceptedCountries.has(c)
    || [...acceptedRegions].some((r) => regionContainsCountry(r, c));
  const isAcceptedRegion = (r) => acceptedRegions.has(r)
    || [...own].some((c) => regionContainsCountry(r, c));

  const applicantCountries = new Set(locationCountries(applicantLocation));
  const applicantFold = foldForMatch(applicantLocation);
  const applicantCityKeys = new Set(extractJobCities({ location: applicantLocation }).cities.map((c) => c.key));
  const jobLocCountries = resolvePlaceCountries(typeof job?.location === 'string' ? job.location : '');

  const statements = dedupeStatements([
    ...findPresenceStatements(description, { includeTimezoneMeta: hasAcceptedTimezones }),
    ...extractTitlePresenceStatements(job?.title),
  ], { includeTimezoneMeta: hasAcceptedTimezones });
  const unmet = [];

  // Places where the profile accepts going to an office (hybrid, on-site, visits).
  // Without a profile list this is the applicant's own countries and city.
  const attendCountries = new Set(
    Array.isArray(attendance?.countries) && attendance.countries.length > 0
      ? attendance.countries.map((c) => String(c).trim().toUpperCase())
      : [...own],
  );
  const attendCityKeys = Array.isArray(attendance?.cities) && attendance.cities.length > 0
    ? new Set(attendance.cities.map((c) => canonicalCityKey(c)).filter(Boolean))
    : null;

  for (const stmt of statements) {
    if (stmt.kind === 'based' && stmt.unnamed) {
      unmet.push({ cause: 'unnamed-based', countries: [], regions: [] });
      continue;
    }
    if (stmt.kind === 'visit' && stmt.unnamed) {
      const met = jobLocCountries.length > 0 && jobLocCountries.every((c) => own.has(c));
      if (!met) {
        unmet.push({ cause: 'visit', countries: [], regions: [] });
      }
      continue;
    }
    if (stmt.kind === 'timezone') {
      let met;
      if (hasAcceptedTimezones) {
        const tzCountries = [...new Set([...stmt.countries, ...(stmt.tzCountries ?? [])])];
        const tzRegions = [...new Set([...stmt.regions, ...(stmt.tzRegions ?? [])])];
        met = !stmt.hasUnresolvedZone
          && (tzCountries.length > 0 || tzRegions.length > 0)
          && tzCountries.every(isAcceptedCountry)
          && tzRegions.every(isAcceptedRegion);
      } else {
        met = (stmt.countries.length > 0 || stmt.regions.length > 0) && statementCoversOwn(stmt, own);
      }
      if (!met) {
        unmet.push({ cause: 'timezone', countries: stmt.countries, regions: stmt.regions });
      }
      continue;
    }
    if (stmt.kind === 'visit') {
      const visitCovered = statementCoversOwn(stmt, attendCountries);
      let visitCityOk = true;
      if (visitCovered) {
        const cityCountries = attendCityKeys ? attendCountries : applicantCountries;
        const cityPlaces = stmt.places.filter(
          (place) => place.level === 'city' && resolvePlaceCountries(place.text).some((c) => cityCountries.has(c)),
        );
        if (cityPlaces.length > 0) {
          visitCityOk = cityPlaces.some((place) => {
            const placeKey = canonicalCityKey(place.text);
            if (attendCityKeys) return Boolean(placeKey && attendCityKeys.has(placeKey));
            if (placeKey && applicantCityKeys.has(placeKey)) return true;
            const placeFold = foldForMatch(place.text);
            return Boolean(applicantFold && placeFold && applicantFold.includes(placeFold));
          });
        }
      }
      if (!visitCovered || !visitCityOk) {
        unmet.push({ cause: 'visit', countries: stmt.countries, regions: stmt.regions, named: true });
      }
      continue;
    }
    const covers = statementCoversOwn(stmt, own);
    let cityOk = true;
    if (covers && (stmt.kind === 'based' || stmt.kind === 'title')) {
      const sameCountryCities = stmt.places.filter(
        (place) => place.level === 'city' && resolvePlaceCountries(place.text).some((c) => applicantCountries.has(c)),
      );
      if (sameCountryCities.length > 0) {
        cityOk = sameCountryCities.some((place) => {
          const placeKey = canonicalCityKey(place.text);
          if (placeKey && applicantCityKeys.has(placeKey)) return true;
          const placeFold = foldForMatch(place.text);
          return Boolean(applicantFold && placeFold && applicantFold.includes(placeFold));
        });
      }
    }
    if (!covers || !cityOk) {
      unmet.push({ cause: stmt.kind, countries: stmt.countries, regions: stmt.regions });
    }
  }

  if (unmet.length === 0) {
    return { status: 'pass', cause: null, countries: [], regions: [] };
  }

  // A named office, visit or relocation outside the accepted places is a skip, not a question.
  const namedVisits = unmet.filter((u) => u.cause === 'visit' && u.named);
  if (namedVisits.length > 0) {
    return {
      status: 'fail',
      cause: 'visit',
      countries: [...new Set(namedVisits.flatMap((u) => u.countries))].sort(),
      regions: [...new Set(namedVisits.flatMap((u) => u.regions))].sort(),
    };
  }
  const cause = CAUSE_PRIORITY.find((c) => unmet.some((u) => u.cause === c)) ?? unmet[0].cause;
  const countries = [...new Set(unmet.flatMap((u) => u.countries))].sort();
  const regions = [...new Set(unmet.flatMap((u) => u.regions))].sort();
  return { status: 'unknown', cause, countries, regions };
}
