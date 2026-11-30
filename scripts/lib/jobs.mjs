import { normalizeCompanyName } from './settings.mjs';

const ID_REF = /data-occludable-job-id="(\d{6,})"|data-job-id="(\d{6,})"|urn:li:jobPosting:(\d{6,})|\/jobs\/view\/(?:[a-z0-9%-]*-)?(\d{6,})/gi;
const EMPTY_MARKER = /jobs-search-no-results|jobs-search-two-pane__no-results|no-results-banner|No matching jobs found/i;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const COMPANY_CLASSES = ['job-card-container__primary-description', 'job-card-container__company-name', 'artdeco-entity-lockup__subtitle', 'base-search-card__subtitle'];
const LOCATION_CLASSES = ['job-card-container__metadata-item', 'job-search-card__location', 'job-card-container__metadata-wrapper', 'artdeco-entity-lockup__caption'];
const WORK_TYPE_TEXT = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'onsite', onsite: 'onsite' };
const DESCRIPTIVE_FIELDS = ['url', 'title', 'company', 'location', 'workType', 'postedAt', 'easyApply'];
const MAX_TITLE = 300;
const MAX_COMPANY = 200;
const MAX_LOCATION = 200;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeEntities(text) {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? entity : named;
  });
}

export function toText(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function innerOfElementAt(html, openIndex) {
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

function findByClass(html, className) {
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
    const text = toText(candidate);
    if (text) return text.length > max ? text.slice(0, max) : text;
  }
  return null;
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
    const id = match[1] || match[2] || match[3] || match[4];
    if (current && current.id === id) continue;
    const start = Math.max(0, html.lastIndexOf('<', match.index));
    if (current) current.end = start;
    current = { id, start, end: html.length };
    segments.push(current);
  }
  return segments.map((segment) => ({ id: segment.id, html: html.slice(segment.start, segment.end) }));
}

function parseCard(id, html) {
  const link = findJobLink(html);
  const title = firstText(
    [
      link ? innerOfFirst(link.inner, /<strong\b[^>]*>/i) : null,
      link ? innerOfFirst(link.inner, /<span\b[^>]*\baria-hidden="true"[^>]*>/i) : null,
      findByClass(html, 'base-search-card__title'),
      link && link.ariaLabel !== null ? link.ariaLabel.replace(/\s+with verification\s*$/i, '') : null,
      link ? link.inner : null,
    ],
    MAX_TITLE,
  );
  const company = firstText(COMPANY_CLASSES.map((name) => findByClass(html, name)), MAX_COMPANY);
  const { location, workType } = splitWorkType(firstText(LOCATION_CLASSES.map((name) => findByClass(html, name)), MAX_LOCATION));
  const time = /<time\b[^>]*\bdatetime="(\d{4}-\d{2}-\d{2})[^"]*"/i.exec(html);
  return {
    id,
    url: `https://www.linkedin.com/jobs/view/${id}/`,
    title,
    company,
    location,
    workType,
    postedAt: time ? time[1] : null,
    easyApply: /\beasy apply\b/i.test(toText(html)) ? true : null,
  };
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
    for (const key of DESCRIPTIVE_FIELDS) {
      if (known[key] === null && card[key] !== null) known[key] = card[key];
    }
  }
  const cards = [];
  const incomplete = [];
  for (const card of byId.values()) {
    if (card.title) cards.push(card);
    else incomplete.push(card.id);
  }
  return { cards, incomplete, emptyMarker: EMPTY_MARKER.test(source) };
}

export function normalizeTitle(title) {
  if (!title) return null;
  return String(title).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function mergeJobs(doc, found, { now, blocklist = [] }) {
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const outcomes = [];
  const newIds = [];
  for (const { profileId, card } of found) {
    const normalizedCompany = card.company ? normalizeCompanyName(card.company) : null;
    if (normalizedCompany && blocked.has(normalizedCompany)) {
      outcomes.push({ profileId, id: card.id, outcome: 'blocked' });
      continue;
    }
    const existing = doc.jobs[card.id];
    if (!existing) {
      doc.jobs[card.id] = {
        id: card.id,
        url: card.url,
        title: card.title,
        normalizedTitle: normalizeTitle(card.title),
        company: card.company,
        normalizedCompany,
        location: card.location,
        workType: card.workType,
        postedAt: card.postedAt,
        firstSeenAt: now,
        lastSeenAt: now,
        profileIds: [profileId],
        easyApply: card.easyApply,
        applyUrl: null,
        status: 'new',
        score: null,
        bestProfileId: null,
        gaps: [],
        hidden: false,
      };
      newIds.push(card.id);
      outcomes.push({ profileId, id: card.id, outcome: 'new' });
      continue;
    }
    existing.lastSeenAt = now;
    if (!Array.isArray(existing.profileIds)) existing.profileIds = [];
    if (!existing.profileIds.includes(profileId)) existing.profileIds.push(profileId);
    for (const key of DESCRIPTIVE_FIELDS) {
      if ((existing[key] === null || existing[key] === undefined) && card[key] !== null && card[key] !== undefined) existing[key] = card[key];
    }
    if (!existing.normalizedTitle && existing.title) existing.normalizedTitle = normalizeTitle(existing.title);
    if (!existing.normalizedCompany && existing.company) existing.normalizedCompany = normalizeCompanyName(existing.company);
    outcomes.push({ profileId, id: card.id, outcome: 'seen-again' });
  }
  const newJobs = newIds.map((id) => {
    const job = doc.jobs[id];
    return { id, title: job.title, company: job.company, location: job.location, url: job.url, profileIds: [...job.profileIds] };
  });
  return { outcomes, newJobs };
}

function outcomeSentence(summary) {
  switch (summary.outcome) {
    case 'completed':
      return 'Outcome: completed.';
    case 'stopped':
      return `Outcome: stopped (${summary.stop.state}). ${summary.stop.reason} Jobs read before the stop were saved.`;
    case 'layout-unrecognised':
      return 'Outcome: some result pages had no job cards cv-apply could read; the skill may need an update for a LinkedIn layout change. Jobs from the other pages were saved.';
    default:
      return `Outcome: failed. ${summary.error} Jobs read before the failure were saved.`;
  }
}

export function formatRunMarkdown(summary) {
  const lines = [`# cv-apply discovery run ${summary.id}`, '', `Started ${summary.startedAt}, finished ${summary.finishedAt}.`, outcomeSentence(summary), ''];
  for (const profile of summary.profiles) {
    const pages = profile.searches.length;
    lines.push(`## ${profile.name} (${profile.id})`, '');
    lines.push(`Read ${pages} result ${pages === 1 ? 'page' : 'pages'}: ${profile.found} jobs found, ${profile.new} new, ${profile.seenAgain} already known, ${profile.blocked} skipped as blocklisted.`);
    const unrecognised = profile.searches.filter((search) => !search.recognised);
    if (unrecognised.length > 0) lines.push(`Not recognised: ${unrecognised.map((search) => `${search.location} page ${search.page + 1}`).join(', ')}.`);
    lines.push('');
  }
  lines.push('## New jobs', '');
  if (summary.newJobs.length === 0) lines.push('No new jobs.');
  for (const job of summary.newJobs) lines.push(`- ${job.title} - ${job.company ?? 'unknown company'} - ${job.location ?? 'unknown location'}: ${job.url}`);
  return `${lines.join('\n')}\n`;
}
