import { parseCountryInput } from './countries.mjs';
import {
  locationCountries,
  parseLocation,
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

const BASED_SUBJECT_RE = /\b(?:you(?:'ll\s+be|'re|\s+will(?:\s+be)?|\s+are)?|candidates?|applicants?|engineers?|developers?|designers?|someone|somebody|person|individuals?|professionals?|specialists?|contractors?|hire|team\s+members?|(?:(?:the|this)\s+)?(?:role|position|job|opening|vacancy)\s+(?:is|will\s+be))\s+(?:currently\s+)?(?:based|located|living|residing|resident)\s+(?:in|within|out\s+of)\b/gi;
const REMOTE_BASED_RE = /\bremote\b\s*(?:[,/(\u2013\u2014-]\s*)?(?:but\s+)?(?:must\s+be\s+)?(?:based|located)\s+(?:in|within)\b/gi;
const SINGULAR_ROLE_NOUNS = new Set([
  'engineer', 'developer', 'designer', 'candidate', 'contractor',
  'hire', 'professional', 'specialist', 'lead', 'architect', 'manager',
]);

const VISIT_ANCHOR_RE = /\b(?:visits?|visiting|trips?|travel(?:l?ing)?|commut(?:e|ing)|in[\s-]person|on[\s-]?site|onsite|office\s+days?)\b/gi;
const VISIT_REQ_SIGNAL_RE = /\b(?:requires?|required|must|needs?\s+to|expected\s+to|will\s+need\s+to|occasional(?:ly)?|regular(?:ly)?|periodic(?:ally)?|monthly|quarterly|weekly|\d+\s+days?\s+(?:a|per)\s+(?:week|month)|(?:once|twice|\d+\s+times?)\s+(?:a|per)\s+(?:week|month|quarter|year))\b/;
const OFFICE_WORD_IN_SENTENCE_RE = /\b(?:office|offices|hq|headquarters|hub|hubs|campus|site|sites|premises|studio|in[\s-]person|on[\s-]?site|onsite|office\s+days?)\b/;

const TZ_ANCHOR_RE = /\b(?:time\s*zones?|timezones?|business\s+hours|working\s+hours|hours)\b/gi;
const TZ_TIME_WORD_RE = /\btime\b/gi;
const TZ_OFFSET_RE = /\b(?:UTC|GMT)\s*[+\-\u2212]\s*\d{1,2}(?::\d{2})?\b/gi;
const TZ_REQ_SIGNAL_RE = /\b(?:must|required|requires?|needs?\s+to|have\s+to|should|expected\s+to|overlap(?:ping)?|align(?:ed)?\s+with|within|available\s+(?:during|in))\b/;
const TZ_OPEN_PHRASE_RE = /\b(?:any\s+time\s*zones?|across\s+(?:all\s+)?time\s*zones?|all\s+time\s*zones?|regardless\s+of\s+time\s*zones?|flexible\s+(?:working\s+)?hours)\b/;
const TZ_ABBREV_RE = /^(?:EST|EDT|ET|CST|CDT|CT|MST|MDT|MT|PST|PDT|PT|CET|CEST|EET|EEST|WET|WEST|BST|GMT|UTC|IST|JST|KST|SGT|ICT|HKT|AEST|AEDT|ACST|AWST|NZST|NZDT|EAT|WAT|CAT|SAST|BRT|ART)$/i;
const TZ_NAMED_ZONE_RE = /^(?:eastern|pacific|central|mountain|atlantic)$/i;

const LOCATION_LINE_RE = /^\s*locations?\s*:\s*(.+)$/i;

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
    if (EO_RE.test(plain) || /\banywhere\b/.test(plain)) continue;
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
  const regions = new Set();
  const places = [];
  let hasExternalZone = false;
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
    regions: [...regions].sort(),
    places,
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
  if (fwd.countries.length > 0 || fwd.regions.length > 0) {
    return {
      countries: fwd.countries,
      regions: fwd.regions,
      places: fwd.places,
    };
  }
  const tok = tokens[idx];
  if (TZ_ABBREV_RE.test(tok.text) || TZ_NAMED_ZONE_RE.test(tok.text)) {
    return { countries: [], regions: [], places: [] };
  }
  return null;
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

  for (const re of [BASED_SUBJECT_RE, REMOTE_BASED_RE, LIVING_STRONG_RE, LIVING_PHRASE_STRONG_RE]) {
    re.lastIndex = 0;
    for (const m of sentence.matchAll(re)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      pushBased(anchorStart, anchorEnd, tokenIndexAtOrAfter(tokens, anchorEnd));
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
    const next = tokens[i + 1];
    if (tok.isPunct || next.isPunct) continue;
    const basedMatch = /^(.+)-based$/i.exec(tok.text);
    if (!basedMatch || !SINGULAR_ROLE_NOUNS.has(next.lower)) continue;
    const prefix = basedMatch[1].replace(/[-\u2013\u2014]+/g, ' ').trim();
    if (!prefix) continue;
    if (shouldSkipAnchor(plain, tok.start, next.end, next.end, tokens, i, true, isOptionalSentence)) continue;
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

  if (VISIT_REQ_SIGNAL_RE.test(plain)) {
    const hasOfficeWord = OFFICE_WORD_IN_SENTENCE_RE.test(plain);
    const visitStmts = [];
    VISIT_ANCHOR_RE.lastIndex = 0;
    for (const m of sentence.matchAll(VISIT_ANCHOR_RE)) {
      const anchorStart = m.index;
      const anchorEnd = anchorStart + m[0].length;
      const tail = sentence.slice(anchorEnd);
      const clauseLimit = tail.search(/[,;:.!?]|\s-\s/);
      const clause = clauseLimit >= 0 ? tail.slice(0, clauseLimit) : tail;
      const prepMatch = /\b(?:to|at|in|from)\b\s*(?:(?:one\s+of\s+our|the|our|either)\s+)?/i.exec(clause);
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
      } else if (fwd.special === 'unnamed' || fwd.unreadPlaces.length > 0 || hasOfficeWord) {
        visitStmts.push({ kind: 'visit', countries: [], regions: [], places: [], unnamed: true });
      }
    }
    const hasNamedVisit = visitStmts.some((s) => s.kind === 'visit' && !s.unnamed);
    for (const stmt of visitStmts) {
      if (stmt.kind === 'visit' && stmt.unnamed && hasNamedVisit) continue;
      results.push(stmt);
    }
  }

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
        regions: zone.regions,
        places: zone.places,
        unnamed: false,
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
        regions: bwd.regions,
        places: bwd.places,
        unnamed: false,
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
        regions: [],
        places: [],
        unnamed: false,
      });
    }
  }

  return results;
}

function dedupeStatements(statements) {
  const seen = new Set();
  const out = [];
  for (const stmt of statements) {
    const key = JSON.stringify([
      stmt.kind,
      stmt.unnamed,
      stmt.countries,
      stmt.regions,
      stmt.places.map((p) => `${p.level}:${p.text}`),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stmt);
  }
  return out;
}

export function findPresenceRequirements(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [...extractLocationLines(text)];
  for (const sentence of splitSentences(text)) {
    if (LOCATION_LINE_RE.test(sentence)) continue;
    out.push(...parsePresenceSentence(sentence));
  }
  return dedupeStatements(out);
}

const CAUSE_PRIORITY = ['based', 'unnamed-based', 'visit', 'timezone'];

export function evaluatePresence({ job = {}, description = null, ownCountries = [], applicantLocation = null } = {}) {
  const own = new Set(
    (Array.isArray(ownCountries) ? ownCountries : [])
      .filter((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c.trim()))
      .map((c) => c.trim().toUpperCase()),
  );
  if (own.size === 0) {
    return { status: 'pass', cause: null, countries: [], regions: [] };
  }

  const applicantCountries = new Set(locationCountries(applicantLocation));
  const applicantFold = foldForMatch(applicantLocation);
  const jobLocCountries = resolvePlaceCountries(typeof job?.location === 'string' ? job.location : '');

  const statements = findPresenceRequirements(description);
  const unmet = [];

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
      const met = (stmt.countries.length > 0 || stmt.regions.length > 0) && statementCoversOwn(stmt, own);
      if (!met) {
        unmet.push({ cause: 'timezone', countries: stmt.countries, regions: stmt.regions });
      }
      continue;
    }
    const covers = statementCoversOwn(stmt, own);
    let cityOk = true;
    if (covers && (stmt.kind === 'based' || stmt.kind === 'visit')) {
      for (const place of stmt.places) {
        if (place.level !== 'city') continue;
        const placeCountries = resolvePlaceCountries(place.text);
        if (placeCountries.some((c) => applicantCountries.has(c))) {
          const placeFold = foldForMatch(place.text);
          if (!applicantFold || !placeFold || !applicantFold.includes(placeFold)) {
            cityOk = false;
            break;
          }
        }
      }
    }
    if (!covers || !cityOk) {
      unmet.push({ cause: stmt.kind, countries: stmt.countries, regions: stmt.regions });
    }
  }

  if (unmet.length === 0) {
    return { status: 'pass', cause: null, countries: [], regions: [] };
  }

  const cause = CAUSE_PRIORITY.find((c) => unmet.some((u) => u.cause === c)) ?? unmet[0].cause;
  const countries = [...new Set(unmet.flatMap((u) => u.countries))].sort();
  const regions = [...new Set(unmet.flatMap((u) => u.regions))].sort();
  return { status: 'unknown', cause, countries, regions };
}
