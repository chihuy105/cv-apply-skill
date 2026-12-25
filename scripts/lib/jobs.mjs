import { CLOSE_UNSEEN_DAYS, createDuplicateIndex, normalizeText, placeMatches, reopenIfClosedUnseen } from './dedupe.mjs';
import { normalizeCompanyName } from './settings.mjs';
import { collectAppliedKeys, hasVerifiedEmployerUrl, JOB_SOURCES, routeRegionOfUrl, SOURCES } from './sources.mjs';
import { FILTER_KEYS, FILTER_WORDS, formatFilterCheck } from './search-url.mjs';
import { sanitizeRunSummary } from './safe-report.mjs';

export { placeMatches } from './dedupe.mjs';

const ID_REF = /data-occludable-job-id="(\d{6,})"|data-job-id="(\d{6,})"|componentkey="job-card-component-ref-(\d{6,})"|urn:li:jobPosting:(\d{6,})|\/jobs\/view\/(?:[a-z0-9%-]*-)?(\d{6,})/gi;
const EMPTY_MARKER = /jobs-search-no-results|jobs-search-two-pane__no-results|no-results-banner|No matching jobs found|<h2\b[^>]*>\s*No results found\s*<\/h2>/i;
const CARD_COMPONENT = /\bcomponentkey="job-card-component-ref-\d{6,}"/i;
const LOCATION_FILTER = /<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*\baria-label="Location ([^"]+)"/i;
const ARIA_HIDDEN_SPAN = /<span\b[^>]*\baria-hidden="true"[^>]*>/i;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const COMPANY_CLASSES = ['job-card-container__primary-description', 'job-card-container__company-name', 'artdeco-entity-lockup__subtitle', 'base-search-card__subtitle'];
const LOCATION_CLASSES = ['job-card-container__metadata-item', 'job-search-card__location', 'job-card-container__metadata-wrapper', 'artdeco-entity-lockup__caption'];
const WORK_TYPE_TEXT = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'onsite', onsite: 'onsite' };
const OTHER_DESCRIPTIVE_FIELDS = ['url', 'title', 'company', 'location', 'salary', 'postedAt', 'easyApply'];
const MAX_TITLE = 300;
const MAX_COMPANY = 200;
const MAX_LOCATION = 200;

export function jobKey(source, sourceId) {
  if (!JOB_SOURCES.includes(source)) throw new Error(`Unknown job source "${source}".`);
  if (typeof sourceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId)) throw new Error(`Invalid ${source} job id "${sourceId}".`);
  return `${source}:${sourceId}`;
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function decodeEntities(text) {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? entity : named;
  });
}

export function cleanText(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toText(html) {
  return cleanText(
    decodeEntities(
      String(html ?? '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' '),
    ),
  );
}

export function innerOfElementAt(html, openIndex) {
  const open = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/.exec(html.slice(openIndex));
  if (!open) return '';
  const tag = open[1].toLowerCase();
  const start = openIndex + open[0].length;
  if (VOID_TAGS.has(tag) || open[0].endsWith('/>')) return '';
  const pattern = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  pattern.lastIndex = start;
  let depth = 1;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  return html.slice(start);
}

function innerOfFirst(html, openPattern) {
  const match = openPattern.exec(html);
  return match ? innerOfElementAt(html, match.index) : null;
}

export function findByClass(html, className) {
  const pattern = new RegExp(`<[a-zA-Z][a-zA-Z0-9-]*\\b[^>]*\\bclass="(?:[^"]*\\s)?${escapeRegExp(className)}(?:\\s[^"]*)?"[^>]*>`, 'i');
  return innerOfFirst(html, pattern);
}

function findJobLink(html) {
  const match = /<a\b[^>]*\bhref="[^"]*\/jobs\/view\/[^"]*"[^>]*>/i.exec(html);
  if (!match) return null;
  const label = /\baria-label="([^"]*)"/i.exec(match[0]);
  return { inner: innerOfElementAt(html, match.index), ariaLabel: label ? label[1] : null };
}

function firstText(candidates, max) {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const text = cleanText(candidate);
    if (text) return text.length > max ? text.slice(0, max) : text;
  }
  return null;
}

function htmlTexts(candidates) {
  return candidates.map((candidate) => (candidate === null || candidate === undefined ? null : toText(candidate)));
}

function splitWorkType(text) {
  if (!text) return { location: null, workType: null };
  const match = /\s*\((remote|hybrid|on-site|onsite)\)\s*$/i.exec(text);
  if (!match) return { location: text, workType: null };
  const location = text.slice(0, match.index).trim();
  return { location: location || text, workType: WORK_TYPE_TEXT[match[1].toLowerCase()] };
}

function splitCards(html) {
  const segments = [];
  let current = null;
  for (const match of html.matchAll(ID_REF)) {
    const id = match[1] || match[2] || match[3] || match[4] || match[5];
    if (current && current.id === id) continue;
    const start = Math.max(0, html.lastIndexOf('<', match.index));
    if (current) current.end = start;
    current = { id, start, end: html.length };
    segments.push(current);
  }
  return segments.map((segment) => ({ id: segment.id, html: html.slice(segment.start, segment.end) }));
}

function paragraphs(html) {
  const found = [];
  const pattern = /<p\b[^>]*>/gi;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) found.push(innerOfElementAt(html, match.index));
  return found;
}

function componentFields(html) {
  if (!CARD_COMPONENT.test(html)) return { titles: [], company: null, location: null };
  const [title = null, company = null, location = null] = paragraphs(html);
  return { titles: title === null ? [] : [innerOfFirst(title, ARIA_HIDDEN_SPAN), title], company, location };
}

export function buildCard(id, { titles = [], companies = [], locations = [], postedAt = null, easyApply = null }) {
  const { location, workType } = splitWorkType(firstText(locations, MAX_LOCATION));
  return {
    id,
    source: 'linkedin',
    url: `https://www.linkedin.com/jobs/view/${id}/`,
    title: firstText(titles, MAX_TITLE),
    company: firstText(companies, MAX_COMPANY),
    location,
    workType,
    postedAt,
    easyApply,
  };
}

function parseCard(id, html) {
  const link = findJobLink(html);
  const component = componentFields(html);
  const time = /<time\b[^>]*\bdatetime="(\d{4}-\d{2}-\d{2})[^"]*"/i.exec(html);
  return buildCard(id, {
    titles: htmlTexts([
      link ? innerOfFirst(link.inner, /<strong\b[^>]*>/i) : null,
      link ? innerOfFirst(link.inner, ARIA_HIDDEN_SPAN) : null,
      findByClass(html, 'base-search-card__title'),
      link && link.ariaLabel !== null ? link.ariaLabel.replace(/\s+with verification\s*$/i, '') : null,
      link ? link.inner : null,
      ...component.titles,
    ]),
    companies: htmlTexts([...COMPANY_CLASSES.map((name) => findByClass(html, name)), component.company]),
    locations: htmlTexts([...LOCATION_CLASSES.map((name) => findByClass(html, name)), component.location]),
    postedAt: time ? time[1] : null,
    easyApply: /\beasy apply\b/i.test(toText(html)) ? true : null,
  });
}

export function normalizeWorkType(value) {
  if (typeof value !== 'string') return null;
  const key = cleanText(value).toLowerCase();
  return Object.hasOwn(WORK_TYPE_TEXT, key) ? WORK_TYPE_TEXT[key] : null;
}

export function parseSearchResults(html) {
  const source = String(html ?? '');
  const byId = new Map();
  for (const segment of splitCards(source)) {
    const card = parseCard(segment.id, segment.html);
    const known = byId.get(segment.id);
    if (!known) {
      byId.set(segment.id, card);
      continue;
    }
    for (const key of OTHER_DESCRIPTIVE_FIELDS) {
      if (known[key] === null && card[key] !== null) known[key] = card[key];
    }
    const knownWt = normalizeWorkType(known.workType);
    const cardWt = normalizeWorkType(card.workType);
    if (known.workTypeConflict === true) {
      known.workType = null;
    } else if (card.workTypeConflict === true || (knownWt !== null && cardWt !== null && knownWt !== cardWt)) {
      known.workType = null;
      known.workTypeConflict = true;
    } else if (knownWt === null && cardWt !== null) {
      known.workType = cardWt;
    }
  }
  const cards = [];
  const incomplete = [];
  for (const card of byId.values()) {
    if (card.title) cards.push(card);
    else incomplete.push(card.id);
  }
  const filter = LOCATION_FILTER.exec(source);
  const locationFilter = filter ? toText(filter[1]) || null : null;
  return { cards, incomplete, emptyMarker: EMPTY_MARKER.test(source), locationFilter };
}

export function normalizeTitle(title) {
  if (!title) return null;
  return normalizeText(title);
}

export function locationHonoured(wanted, { locationFilter, cards }) {
  if (!locationFilter || placeMatches(wanted, locationFilter)) return true;
  const want = normalizeText(wanted);
  return cards.some((card) => placeMatches(wanted, card.location) || (card.workType !== null && card.workType === want));
}

function addProfile(job, profileId) {
  if (profileId === null) return;
  if (!Array.isArray(job.profileIds)) job.profileIds = [];
  if (!job.profileIds.includes(profileId)) job.profileIds.push(profileId);
}

function upgradeDestination(target, card, { isPrimary }) {
  const verifiedCard = hasVerifiedEmployerUrl(card.source, card.url);
  if (typeof card.board === 'string' && card.board) {
    if (!target.board || (target.origin === 'manual' && card.origin !== 'manual') || (verifiedCard && target.board !== card.board)) {
      target.board = card.board;
    }
  }
  if (card.url) {
    const verifiedTarget = hasVerifiedEmployerUrl(card.source, target.url);
    const cardRegion = routeRegionOfUrl(card.source, card.url);
    const targetRegion = routeRegionOfUrl(card.source, target.url);
    const upgradesToEu = verifiedCard && cardRegion === 'eu' && targetRegion !== 'eu';
    if (!target.url || (verifiedCard && (!verifiedTarget || target.origin === 'manual' || card.origin !== 'manual' || upgradesToEu))) {
      target.url = card.url;
    }
  }
  if (!isPrimary) {
    const region = routeRegionOfUrl(card.source, target.url ?? card.url);
    if (region !== null) target.region = region;
  }
}

function recordAlternate(job, card, id, now) {
  if (!Array.isArray(job.alternates)) job.alternates = [];
  const known = job.alternates.find((alternate) => alternate.id === id);
  if (known) {
    known.lastSeenAt = now;
    upgradeDestination(known, card, { isPrimary: false });
    if (job.source !== card.source && typeof card.easyApply === 'boolean') known.easyApply = card.easyApply;
    if (known.origin === 'manual' && card.origin !== 'manual') delete known.origin;
    return;
  }
  const entry = { id, url: card.url, firstSeenAt: now, lastSeenAt: now };
  if (typeof card.board === 'string' && card.board) entry.board = card.board;
  const region = routeRegionOfUrl(card.source, card.url);
  if (region !== null) entry.region = region;
  if (job.source !== card.source) {
    if (typeof card.easyApply === 'boolean') entry.easyApply = card.easyApply;
    if (card.origin === 'manual') entry.origin = 'manual';
  }
  job.alternates.push(entry);
}

function timeOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}

export function invalidateWorkTypeState(job) {
  if (job.status === 'potential') job.status = 'new';
  job.selectedProfileId = null;
  delete job.cvDecision;
  job.score = null;
  job.bestProfileId = null;
  job.gaps = [];
  job.workTypeRevision = (Number.isInteger(job.workTypeRevision) && job.workTypeRevision >= 0 ? job.workTypeRevision : 0) + 1;
}

export function appendJobHistory(job, entry, { maxEntries = 50 } = {}) {
  if (!job || !entry || typeof entry !== 'object' || Array.isArray(entry)) return;
  if (!Array.isArray(job.history)) job.history = [];
  job.history.push({ ...entry });
  if (job.history.length > maxEntries) job.history = job.history.slice(-maxEntries);
}

export function reconcileJobWorkType(job, observation, { now, isApplied = false } = {}) {
  if (!job || isApplied || job.status === 'applied' || job.status === 'skipped' || job.status === 'closed') return;
  const incomingConflict = observation?.conflict === true;
  const normalized = incomingConflict ? null : normalizeWorkType(observation?.workType);
  if (!incomingConflict && normalized === null) return;

  const origin = ['page', 'board', 'manual', 'user'].includes(observation?.origin) ? observation.origin : 'board';
  const fromPage = origin === 'page' || observation?.fromPage === true;
  const jobOrigin = job.workTypeOrigin ?? (job.origin === 'manual' ? 'manual' : 'board');
  const prevWorkType = normalizeWorkType(job.workType);
  const prevConflict = job.workTypeConflict === true;
  const prevTime = timeOf(job.workTypeObservedAt);
  const obsTime = timeOf(now);

  const recordPageObservation = () => {
    if (!fromPage || incomingConflict || normalized === null) return;
    const prevPageTime = timeOf(job.workTypePageObservedAt);
    if (prevPageTime === null || obsTime === null || obsTime >= prevPageTime) {
      job.workTypePageValue = normalized;
      job.workTypePageObservedAt = now;
    }
  };

  if (jobOrigin === 'user') {
    if (!fromPage) return;
    recordPageObservation();
    const confirmedVal = normalizeWorkType(job.workTypeConfirmedValue) ?? prevWorkType;
    if (incomingConflict || (normalized !== null && confirmedVal !== null && normalized !== confirmedVal)) {
      job.workType = null;
      job.workTypeConflict = true;
      delete job.workTypeOverridesPage;
      job.workTypeObservedAt = now;
      if (prevWorkType !== null || !prevConflict) invalidateWorkTypeState(job);
      return;
    }
    if (normalized !== null && normalized === confirmedVal) {
      job.workType = normalized;
      delete job.workTypeConflict;
      delete job.workTypeOverridesPage;
      job.workTypeObservedAt = now;
      if (prevWorkType !== normalized || prevConflict) invalidateWorkTypeState(job);
      return;
    }
    return;
  }

  if (jobOrigin === 'page') {
    if (origin !== 'page') return;
    if (prevTime !== null && obsTime !== null && obsTime < prevTime) return;
    let sameRunConflict = false;
    if (prevTime !== null && obsTime !== null && obsTime === prevTime) {
      if (!prevConflict && !incomingConflict && (prevWorkType === null || normalized === prevWorkType)) {
        if (prevWorkType === normalized) return;
      } else {
        sameRunConflict = true;
      }
    }
    const nextConflict = incomingConflict || sameRunConflict;
    const nextWorkType = nextConflict ? null : normalized;
    job.workType = nextWorkType;
    if (nextConflict) job.workTypeConflict = true;
    else delete job.workTypeConflict;
    job.workTypeOrigin = 'page';
    job.workTypeObservedAt = now;
    if (!nextConflict) recordPageObservation();
    if (prevWorkType !== nextWorkType || prevConflict !== nextConflict) invalidateWorkTypeState(job);
    return;
  }

  if (origin === 'page') {
    if (jobOrigin !== 'manual' && prevTime !== null && obsTime !== null && obsTime < prevTime) return;
    const nextConflict = incomingConflict;
    const nextWorkType = nextConflict ? null : normalized;
    job.workType = nextWorkType;
    if (nextConflict) job.workTypeConflict = true;
    else delete job.workTypeConflict;
    job.workTypeOrigin = 'page';
    job.workTypeObservedAt = now;
    if (!nextConflict) recordPageObservation();
    if (prevWorkType !== nextWorkType || prevConflict !== nextConflict) invalidateWorkTypeState(job);
    return;
  }

  const jobIsManual = job.origin === 'manual' || job.workTypeOrigin === 'manual';
  if (origin === 'manual' && !jobIsManual && (prevWorkType !== null || prevConflict)) return;

  let sameRunConflict = false;
  if (!jobIsManual && prevTime !== null && obsTime !== null) {
    if (obsTime < prevTime) return;
    if (obsTime === prevTime) {
      if (!prevConflict && !incomingConflict && (prevWorkType === null || normalized === prevWorkType)) {
        if (prevWorkType === normalized) {
          recordPageObservation();
          return;
        }
      } else {
        sameRunConflict = true;
      }
    }
  }

  const nextConflict = incomingConflict || sameRunConflict;
  const nextWorkType = nextConflict ? null : normalized;
  job.workType = nextWorkType;
  if (nextConflict) job.workTypeConflict = true;
  else delete job.workTypeConflict;
  job.workTypeObservedAt = now;
  if (!sameRunConflict && origin === 'manual') job.workTypeOrigin = 'manual';
  else if (!sameRunConflict && origin === 'board' && job.origin === 'manual') job.workTypeOrigin = 'board';
  else delete job.workTypeOrigin;
  if (fromPage && !nextConflict && nextWorkType !== null) recordPageObservation();

  if (prevWorkType !== nextWorkType || prevConflict !== nextConflict) invalidateWorkTypeState(job);
}

function resolveBucket(bucket, origin) {
  if (bucket.conflict || bucket.values.size > 1) return { workType: null, conflict: true, origin };
  if (bucket.values.size === 1) return { workType: [...bucket.values][0], conflict: false, origin };
  return null;
}

function aggregateWorkTypes(found, blocked) {
  const map = new Map();
  for (const { card } of found) {
    const key = jobKey(card.source, card.id);
    const normalizedCompany = card.company ? normalizeCompanyName(card.company) : null;
    if (normalizedCompany && blocked.has(normalizedCompany)) continue;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        page: { values: new Set(), conflict: false },
        board: { values: new Set(), conflict: false },
        manual: { values: new Set(), conflict: false },
      };
      map.set(key, entry);
    }
    const bucketName = card.workTypeOrigin === 'page' ? 'page' : (card.workTypeOrigin === 'board' || card.origin !== 'manual') ? 'board' : 'manual';
    const bucket = entry[bucketName];
    if (card.workTypeConflict === true) bucket.conflict = true;
    const wt = normalizeWorkType(card.workType);
    if (wt !== null) bucket.values.add(wt);
  }
  const resolved = new Map();
  for (const [key, entry] of map) {
    resolved.set(
      key,
      resolveBucket(entry.page, 'page')
        ?? resolveBucket(entry.board, 'board')
        ?? resolveBucket(entry.manual, 'manual')
        ?? { workType: null, conflict: false, origin: 'board' },
    );
  }
  return resolved;
}

function reconcileBoardMetadata(existing, card) {
  if (typeof card.directApply === 'boolean' && existing.source === card.source) {
    existing.directApply = card.directApply;
  }
  if (card.countryRule === 'confirmed') {
    existing.countryRule = 'confirmed';
    existing.countryRuleTarget = card.countryRuleTarget ?? existing.countryRuleTarget ?? 'VN';
    if (card.countryRuleConfirmedBy) existing.countryRuleConfirmedBy = card.countryRuleConfirmedBy;
    else delete existing.countryRuleConfirmedBy;
  } else if (card.countryRule === 'unconfirmed') {
    if (
      existing.countryRule === 'confirmed'
      && existing.countryRuleConfirmedBy === 'description'
      && typeof existing.descriptionFile === 'string'
      && existing.descriptionFile !== ''
    ) {
      return;
    }
    existing.countryRule = 'unconfirmed';
    existing.countryRuleTarget = card.countryRuleTarget ?? existing.countryRuleTarget ?? 'VN';
    delete existing.countryRuleConfirmedBy;
  }
}

export function mergeJobs(doc, found, { now, blocklist = [], appliedIds = [] }) {
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const index = createDuplicateIndex(doc.jobs, { appliedIds });
  const batchObs = aggregateWorkTypes(found, blocked);
  const reconciledKeys = new Set();
  const outcomes = [];
  const newIds = [];
  for (const { profileId, card } of found) {
    const key = jobKey(card.source, card.id);
    const normalizedCompany = card.company ? normalizeCompanyName(card.company) : null;
    if (normalizedCompany && blocked.has(normalizedCompany)) {
      outcomes.push({ profileId, source: card.source, id: key, outcome: 'blocked' });
      continue;
    }
    const existing = doc.jobs[key];
    if (existing) {
      existing.lastSeenAt = now;
      addProfile(existing, profileId);
      const isApplied = index.isApplied(existing);
      if (!isApplied) {
        reopenIfClosedUnseen(existing);
        if (!reconciledKeys.has(key)) {
          reconciledKeys.add(key);
          const obs = batchObs.get(key);
          if (obs) reconcileJobWorkType(existing, obs, { now, isApplied: false });
        }
        if (existing.origin === 'manual' && card.origin !== 'manual') {
          for (const field of OTHER_DESCRIPTIVE_FIELDS) {
            if (card[field] !== null && card[field] !== undefined) existing[field] = card[field];
          }
          existing.normalizedTitle = existing.title ? normalizeTitle(existing.title) : null;
          existing.normalizedCompany = existing.company ? normalizeCompanyName(existing.company) : null;
          if (existing.workType !== null && !existing.workTypeObservedAt && !existing.workTypeOrigin) existing.workTypeOrigin = 'manual';
          delete existing.origin;
        }
        for (const field of OTHER_DESCRIPTIVE_FIELDS) {
          if ((existing[field] === null || existing[field] === undefined) && card[field] !== null && card[field] !== undefined) existing[field] = card[field];
        }
        if (!existing.site && typeof card.site === 'string' && card.site && typeof card.siteLabel === 'string' && card.siteLabel) {
          existing.site = card.site;
          existing.siteLabel = card.siteLabel;
        }
        upgradeDestination(existing, card, { isPrimary: true });
        reconcileBoardMetadata(existing, card);
        if (!existing.normalizedTitle && existing.title) existing.normalizedTitle = normalizeTitle(existing.title);
        if (!existing.normalizedCompany && existing.company) existing.normalizedCompany = normalizeCompanyName(existing.company);
      }
      index.add(existing);
      outcomes.push({ profileId, source: card.source, id: key, outcome: 'seen-again' });
      continue;
    }
    const original = index.alternateOf(key) ?? index.findRepost(card, now);
    if (original) {
      recordAlternate(original, card, key, now);
      addProfile(original, profileId);
      if (!index.isApplied(original)) reopenIfClosedUnseen(original);
      index.add(original);
      outcomes.push({ profileId, source: card.source, id: key, outcome: 'repost', repostOf: original.id });
      continue;
    }
    const obs = batchObs.get(key) ?? { workType: null, conflict: false, origin: card.origin === 'manual' ? 'manual' : 'board' };
    const job = {
      id: key,
      source: card.source,
      sourceId: card.id,
      url: card.url,
      title: card.title,
      normalizedTitle: normalizeTitle(card.title),
      company: card.company,
      normalizedCompany,
      location: card.location,
      workType: obs.conflict ? null : obs.workType,
      postedAt: card.postedAt,
      firstSeenAt: now,
      lastSeenAt: now,
      profileIds: profileId === null ? [] : [profileId],
      alternates: [],
      easyApply: card.easyApply,
      applyUrl: null,
      status: 'new',
      closedAt: null,
      closedReason: null,
      score: null,
      bestProfileId: null,
      gaps: [],
      hidden: false,
    };
    if (obs.conflict) job.workTypeConflict = true;
    if (obs.conflict || obs.workType !== null) job.workTypeObservedAt = now;
    if (obs.origin === 'page' && !obs.conflict && obs.workType !== null) {
      job.workTypeOrigin = 'page';
      job.workTypePageValue = obs.workType;
      job.workTypePageObservedAt = now;
    } else if (obs.origin === 'board' && card.origin === 'manual' && (obs.conflict || obs.workType !== null)) {
      job.workTypeOrigin = 'board';
    } else if (obs.origin === 'manual' && (obs.conflict || obs.workType !== null)) {
      job.workTypeOrigin = 'manual';
    }
    if (card.origin === 'manual') job.origin = 'manual';
    if (typeof card.salary === 'string' && card.salary) job.salary = card.salary;
    if (card.board !== undefined) job.board = card.board;
    if (typeof card.site === 'string' && card.site && typeof card.siteLabel === 'string' && card.siteLabel) {
      job.site = card.site;
      job.siteLabel = card.siteLabel;
    }
    if (typeof card.directApply === 'boolean') job.directApply = card.directApply;
    if (card.countryRule === 'confirmed' || card.countryRule === 'unconfirmed') {
      job.countryRule = card.countryRule;
      if (card.countryRuleTarget) job.countryRuleTarget = card.countryRuleTarget;
      if (card.countryRuleConfirmedBy) job.countryRuleConfirmedBy = card.countryRuleConfirmedBy;
    }
    reconciledKeys.add(key);
    doc.jobs[key] = job;
    index.add(job);
    newIds.push(key);
    outcomes.push({ profileId, source: card.source, id: key, outcome: 'new' });
  }
  const newJobs = newIds.map((id) => {
    const job = doc.jobs[id];
    return {
      id,
      title: job.title,
      company: job.company,
      location: job.location,
      ...(job.salary ? { salary: job.salary } : {}),
      url: job.url,
      profileIds: [...job.profileIds],
      ...(typeof job.directApply === 'boolean' ? { directApply: job.directApply } : {}),
      ...(job.countryRule ? { countryRule: job.countryRule } : {}),
    };
  });
  return { outcomes, newJobs };
}

export function appliedJobIds(applicationsDoc, jobsDoc = null) {
  return [...collectAppliedKeys(jobsDoc?.jobs ?? {}, applicationsDoc?.applications ?? [])];
}

function outcomeSentence(summary) {
  const others = summary.sources.length > 1 ? ', and jobs from the other sources,' : '';
  switch (summary.outcome) {
    case 'completed':
      return 'Outcome: completed.';
    case 'stopped':
      return `Outcome: stopped (${summary.stop.state}). ${summary.stop.reason} Jobs read before the stop${others} were saved.`;
    case 'layout-unrecognised':
      return 'Outcome: some result pages could not be used: either no job cards cv-apply could read, or the site searched something other than what was asked. The skill may need an update for a site change. Jobs from the other pages were saved.';
    case 'location-ignored':
      return 'Outcome: LinkedIn searched a different place than the profile asked for, so no jobs from those searches were saved; the profile sections below name each place. Jobs from the other pages were saved.';
    default:
      return `Outcome: failed. ${summary.error} Jobs read before the failure${others} were saved.`;
  }
}

const ALL_SOURCES_FAILED = '> **Every job source failed this run.** The Sources section says why for each; jobs read before a failure were saved.';

function sourceLine(entry) {
  const counts = `${entry.found} jobs found, ${entry.new} new, ${entry.seenAgain} already known, ${entry.reposts} skipped as reposts, ${entry.blocked} skipped as blocklisted, ${entry.closed} closed as unseen.`;
  switch (entry.status) {
    case 'ok':
      return `- ${entry.label}: ${entry.complete ? 'read completely' : 'read, but not completely, so none of its jobs were closed as unseen'}; ${counts}${entry.reason ? ` Reason: ${entry.reason}` : ''}`;
    case 'blocked':
      return `- ${entry.label}: blocked; ${counts} Reason: ${entry.reason}`;
    case 'skipped':
      return `- ${entry.label}: skipped. Reason: ${entry.reason}`;
    default:
      return `- ${entry.label}: failed; ${counts} Reason: ${entry.reason}`;
  }
}

function boardLine(board) {
  const name = `${SOURCES[board.source] ? SOURCES[board.source].label : board.source} ${board.board} (${board.company})`;
  switch (board.status) {
    case 'ok': {
      const filterNote = board.locationFilter
        ? ` (${board.locationFilter} filter${Number.isInteger(board.locationFiltered) && board.locationFiltered > 0 ? `, ${board.locationFiltered} outside location filter` : ''})`
        : '';
      return `- ${name}: ${board.jobs} jobs on the board, ${board.matched} matched a search profile keyword${filterNote}${board.complete ? '.' : `; not read completely. Reason: ${board.reason}`}`;
    }
    case 'skipped':
      return `- ${name}: not read. Reason: ${board.reason}`;
    default:
      return `- ${name}: failed. Reason: ${board.reason}`;
  }
}

function searchLine(search) {
  const label = SOURCES[search.source]?.label ?? search.source;
  let status;
  switch (search.status) {
    case 'ok':
      status = `${search.cards} jobs read of ${search.total}${search.complete ? '.' : `; not read completely. Reason: ${search.reason}`}`;
      break;
    case 'empty':
      status = 'no jobs.';
      break;
    case 'unrecognised':
      status = `page not recognised. ${search.reason}`;
      break;
    default:
      status = `${search.status === 'skipped' ? 'not read' : search.status}. Reason: ${search.reason}`;
  }
  return `- ${label} "${search.keyword}" (${search.profileIds.join(', ')}): ${status}`;
}

const EXCLUDED_SUMMARY_LABELS = {
  blocked: 'blocklisted',
  repost: 'repost',
  status: 'not new',
  forgotten: 'forgotten',
  invalid: 'invalid id',
  profile: 'different profile',
  title: 'title mismatch',
  workType: 'work type',
  level: 'skipped level',
  laterRun: 'later run',
};

function jobPagesLine(pages) {
  const counts = `${pages.opened} of at most ${pages.limit} opened, ${pages.saved} descriptions saved, ${pages.failed} could not be read, ${pages.deferred} left for a later run.`;
  const summaryCounts = pages.counts && typeof pages.counts === 'object' ? pages.counts : null;
  let prefix = '';
  if (summaryCounts) {
    const excludedParts = Object.entries(summaryCounts.excludedByReason ?? {})
      .filter(([, value]) => value > 0)
      .map(([key, value]) => `${value} ${EXCLUDED_SUMMARY_LABELS[key] ?? key}`);
    const excludedDetail = excludedParts.length > 0 ? ` (${excludedParts.join(', ')})` : '';
    prefix = `${summaryCounts.distinct} distinct LinkedIn ${summaryCounts.distinct === 1 ? 'job' : 'jobs'} (${summaryCounts.sightings} ${summaryCounts.sightings === 1 ? 'sighting' : 'sightings'}): ${summaryCounts.alreadyDescribed} already described, ${summaryCounts.excluded} excluded${excludedDetail}, ${summaryCounts.eligible} eligible (${summaryCounts.exact} exact, ${summaryCounts.variant} variant), ${summaryCounts.selected} selected; `;
  }
  const failures = Array.isArray(pages.failures) && pages.failures.length > 0 ? ` Could not read: ${pages.failures.map((entry) => `${entry.url ?? entry.jobId ?? 'unknown job'} (${entry.reason})`).join(', ')}.` : '';
  const stop = pages.stop
    ? (pages.stop.url ? ` Stopped (${pages.stop.state}) at ${pages.stop.url}: ${pages.stop.reason}` : ` Stopped (${pages.stop.state}): ${pages.stop.reason}`)
    : '';
  const reason = pages.reason ? ` Reason: ${pages.reason}` : '';
  return `- ${prefix}${counts}${failures}${stop}${reason}`;
}

function itviecPagesLine(pages) {
  const counts = `${pages.opened} of at most ${pages.limit} opened, ${pages.saved} descriptions saved, ${pages.failed} could not be read, ${pages.deferred} left for a later run.`;
  const failures = Array.isArray(pages.failures) && pages.failures.length > 0 ? ` Could not read: ${pages.failures.map((entry) => `${entry.url ?? entry.jobId ?? 'unknown job'} (${entry.reason})`).join(', ')}.` : '';
  const stop = pages.stop
    ? (pages.stop.url ? ` Stopped (${pages.stop.state}) at ${pages.stop.url}: ${pages.stop.reason}` : ` Stopped (${pages.stop.state}): ${pages.stop.reason}`)
    : '';
  const reason = pages.reason ? ` Reason: ${pages.reason}` : '';
  return `- ${counts}${failures}${stop}${reason}`;
}

function joinList(items, conjunction) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

export function formatRunMarkdown(rawSummary) {
  const summary = sanitizeRunSummary(rawSummary);
  const lines = [`# cv-apply discovery run ${summary.id}`, '', `Started ${summary.startedAt}, finished ${summary.finishedAt}.`, outcomeSentence(summary), ''];
  if (summary.allSourcesFailed) lines.push(ALL_SOURCES_FAILED, '');
  lines.push('## Sources', '');
  for (const entry of summary.sources) lines.push(sourceLine(entry));
  lines.push('');
  const hasLinkedIn = Array.isArray(summary.sources) && summary.sources.some((entry) => entry && entry.source === 'linkedin');
  const jobPages = summary.descriptions && summary.descriptions.jobPages;
  if (jobPages && (hasLinkedIn || jobPages.opened > 0 || jobPages.stop || jobPages.reason)) lines.push('## LinkedIn job pages', '', jobPagesLine(jobPages), '');
  const itviecPages = summary.descriptions && summary.descriptions.itviecPages;
  if (itviecPages) lines.push('## ITviec job pages', '', itviecPagesLine(itviecPages), '');
  const boards = Array.isArray(summary.boards) ? summary.boards : [];
  if (boards.length > 0) {
    lines.push('## Company job boards', '');
    for (const board of boards) lines.push(boardLine(board));
    lines.push('');
  }
  const searches = Array.isArray(summary.searches) ? summary.searches : [];
  if (searches.length > 0) {
    lines.push('## ITviec and TopDev searches', '');
    for (const search of searches) lines.push(searchLine(search));
    lines.push('');
  }
  for (const profile of summary.profiles) {
    const pages = profile.searches.length;
    lines.push(`## ${profile.name} (${profile.id})`, '');
    lines.push(`Read ${pages} result ${pages === 1 ? 'page' : 'pages'}: ${profile.found} jobs found, ${profile.new} new, ${profile.seenAgain} already known, ${profile.reposts} skipped as reposts, ${profile.blocked} skipped as blocklisted.`);
    const unrecognised = profile.searches.filter((search) => !search.recognised && !search.locationShown);
    if (unrecognised.length > 0) lines.push(`Not recognised: ${unrecognised.map((search) => `${search.location} page ${search.page + 1}`).join(', ')}.`);
    const misplaced = profile.searches.filter((search) => search.locationShown);
    if (misplaced.length > 0) lines.push(`Location ignored by LinkedIn: ${misplaced.map((search) => `${search.location} page ${search.page + 1} showed ${search.locationShown}`).join(', ')}; jobs from those pages were not saved. Set the location again from a LinkedIn search URL for the place (setup step 3).`);
    const filtered = profile.searches.filter((search) => Array.isArray(search.filtersDropped) && search.filtersDropped.length > 0);
    if (filtered.length > 0) {
      const allDroppedNames = [...new Set(filtered.flatMap((search) => search.filtersDropped))];
      const pageTexts = filtered.map((search) => {
        const names = joinList(search.filtersDropped.map((name) => FILTER_WORDS[name] ?? name), 'and');
        const details = search.filterChecks && typeof search.filterChecks === 'object'
          ? search.filtersDropped.filter((name) => search.filterChecks[name]).map((name) => formatFilterCheck(name, search.filterChecks[name]))
          : [];
        const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
        return `${search.location} page ${search.page + 1} dropped the ${names} filter${suffix}`;
      });
      lines.push(`Filters ignored by LinkedIn: ${pageTexts.join(', ')}; jobs from those pages were saved, but may not match the profile's ${joinList(allDroppedNames.map((name) => FILTER_WORDS[name] ?? name), 'or')}.`);
    }
    const unknownPages = [];
    for (const search of profile.searches) {
      if (search.recognised === false || !search.filterChecks || typeof search.filterChecks !== 'object') continue;
      const unknownKeys = FILTER_KEYS.filter((key) => search.filterChecks[key]?.status === 'unknown');
      if (unknownKeys.length === 0) continue;
      unknownPages.push(`${search.location} page ${search.page + 1} (${unknownKeys.map((key) => formatFilterCheck(key, search.filterChecks[key])).join('; ')})`);
    }
    if (unknownPages.length > 0) lines.push(`Filters not verified by LinkedIn: ${unknownPages.join(', ')}.`);
    const skipped = Array.isArray(profile.skippedLocations) ? profile.skippedLocations : [];
    const tried = [...new Set(profile.searches.map((search) => search.location))];
    if (profile.locationMode === 'fallback' && (tried.length > 1 || skipped.length > 0)) {
      const triedText = tried.map((place) => {
        const placeSearches = profile.searches.filter((search) => search.location === place);
        const cards = placeSearches.reduce((sum, search) => sum + search.cards, 0);
        const eligible = placeSearches.reduce((sum, search) => sum + (typeof search.eligibleCards === 'number' ? search.eligibleCards : search.cards), 0);
        if (cards === 0) return `${place} (no jobs)`;
        if (eligible === 0) return `${place} (${cards} ${cards === 1 ? 'job' : 'jobs'}, none fit)`;
        return `${place} (${cards} ${cards === 1 ? 'job' : 'jobs'})`;
      });
      lines.push(`Locations tried in order: ${triedText.join(', ')}.`);
      if (skipped.length > 0) lines.push(`Not searched because an earlier place had jobs: ${skipped.join(', ')}.`);
    }
    lines.push('');
  }
  const closed = summary.totals.closed;
  if (closed > 0) lines.push(`Marked ${closed} ${closed === 1 ? 'job' : 'jobs'} closed because no run has seen ${closed === 1 ? 'it' : 'them'} for ${CLOSE_UNSEEN_DAYS} days.`, '');
  lines.push('## New jobs', '');
  if (summary.newJobs.length === 0) lines.push('No new jobs.');
  for (const job of summary.newJobs) lines.push(`- ${job.title} - ${job.company ?? 'unknown company'} - ${job.location ?? 'unknown location'}: ${job.url ?? 'no link'}`);
  return `${lines.join('\n')}\n`;
}
