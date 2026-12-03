import { UserError, readDocument } from './store.mjs';
import { classifyLinkedInPage } from './linkedin-guard.mjs';
import { buildSearchUrls } from './search-url.mjs';
import { buildCard, cleanText } from './jobs.mjs';
import { listBoards } from './settings.mjs';
import { boardSources } from './ats.mjs';
import {
  CARD_FINDER_SOURCE,
  linkedInResult,
  newProfileEntry,
  newRunSummary,
  newSearch,
  onJobsPage,
  parsePages,
  recordPage,
  runDiscovery,
  selectProfiles,
  stopRun,
  withRunLock,
} from './discover.mjs';

export const FEED_URL = 'https://www.linkedin.com/feed/';
export const MEMBER_PATHS = ['/mynetwork/', '/messaging/', '/notifications/'];
export const GUEST_PATHS = ['/login', '/signup', '/uas/login', '/authwall'];
export const LIMITS = { url: 2048, title: 500, text: 300, time: 40, lines: 8, headings: 20, cards: 60 };
const EMPTY_HEADING = /^(?:No results found|No matching jobs found)$/i;
const LOCATION_PREFIX = 'Location ';
const UNCONFIRMED_REASON = 'Could not confirm that Chrome is signed in to LinkedIn on this page.';
const SIGNED_OUT_REASON = 'LinkedIn shows its signed-out page in Chrome; sign in to LinkedIn in Chrome yourself, then try again.';
const NOT_FEED_REASON = 'Opening the LinkedIn feed in Chrome did not stay on the feed, so the sign-in could not be confirmed.';

export function readChecksum(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export const CHROME_READ_SCRIPT = String.raw`(() => {
  ${readChecksum.toString()}
  const memberPaths = ${JSON.stringify(MEMBER_PATHS)};
  const guestPaths = ${JSON.stringify(GUEST_PATHS)};
  const limits = ${JSON.stringify(LIMITS)};
  const clip = (value, max) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) : text;
  };
  ${CARD_FINDER_SOURCE}
  const query = new URLSearchParams(location.search);
  const pageKey = [location.pathname, query.get('keywords'), query.get('start')].join('|');
  if (window.__cvApplyPage !== pageKey || !(window.__cvApplyCards instanceof Map)) {
    window.__cvApplyPage = pageKey;
    window.__cvApplyCards = new Map();
  }
  const seen = window.__cvApplyCards;
  let last = null;
  for (const element of candidates()) {
    const id = idOf(element);
    if (!id) continue;
    last = element;
    const paragraphs = Array.from(element.querySelectorAll('p'));
    const hidden = paragraphs.length > 0 ? paragraphs[0].querySelector('span[aria-hidden="true"]') : null;
    const link = element.querySelector('a[href*="/jobs/view/"]');
    const time = element.querySelector('time[datetime]');
    const card = {
      id,
      hidden: hidden ? clip(hidden.textContent, limits.text) || null : null,
      lines: paragraphs.slice(0, limits.lines).map((paragraph) => clip(paragraph.textContent, limits.text)),
      link: link ? clip(link.getAttribute('aria-label') || link.textContent, limits.text) || null : null,
      time: time ? clip(time.getAttribute('datetime'), limits.time) || null : null,
    };
    const known = seen.get(id);
    if (!known || JSON.stringify(card).length > JSON.stringify(known).length) seen.set(id, card);
  }
  if (last) last.scrollIntoView({ block: 'center' });
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  const count = (paths) => anchors.filter((anchor) => /(^|\.)linkedin\.com$/i.test(anchor.hostname) && paths.some((path) => anchor.pathname.startsWith(path))).length;
  const located = Array.from(document.querySelectorAll('[aria-label]')).find((element) => (element.getAttribute('aria-label') || '').startsWith('Location '));
  const read = {
    url: clip(location.href, limits.url),
    title: clip(document.title, limits.title),
    links: { member: count(memberPaths), guest: count(guestPaths) },
    locationLabel: located ? clip(located.getAttribute('aria-label'), limits.text) : null,
    headings: Array.from(document.querySelectorAll('h1, h2, h3')).map((heading) => clip(heading.textContent, limits.text)).filter(Boolean).slice(0, limits.headings),
    cards: Array.from(seen.values()).slice(0, limits.cards),
  };
  return { read, sum: readChecksum(JSON.stringify(read)) };
})()`;

function reject(label, message) {
  throw new UserError(`${label} ${message}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkText(value, label, max, nullable) {
  if (value === null && nullable) return;
  if (typeof value !== 'string' || value.length > max) reject(label, `must be ${nullable ? 'null or ' : ''}text of at most ${max} characters.`);
}

function checkCount(value, label) {
  if (!Number.isInteger(value) || value < 0) reject(label, 'must be a whole number of 0 or more.');
}

export function validateReadEntry(entry, label) {
  if (!isObject(entry) || !isObject(entry.read)) reject(label, 'must be the object the read script returned, with read and sum.');
  if (typeof entry.sum !== 'string' || !/^[0-9a-f]{8}$/.test(entry.sum)) reject(label, 'has no valid sum; paste the read script result exactly as the tool returned it.');
  const { read } = entry;
  if (readChecksum(JSON.stringify(read)) !== entry.sum) {
    reject(label, 'does not match its sum; paste the read script result exactly as the tool returned it, without retyping or reordering anything, or read that page again.');
  }
  checkText(read.url, `${label} read.url`, LIMITS.url, false);
  checkText(read.title, `${label} read.title`, LIMITS.title, false);
  if (!isObject(read.links)) reject(`${label} read.links`, 'must be an object.');
  checkCount(read.links.member, `${label} read.links.member`);
  checkCount(read.links.guest, `${label} read.links.guest`);
  checkText(read.locationLabel, `${label} read.locationLabel`, LIMITS.text, true);
  if (!Array.isArray(read.headings) || read.headings.length > LIMITS.headings) reject(`${label} read.headings`, `must be a list of at most ${LIMITS.headings} entries.`);
  read.headings.forEach((heading, index) => checkText(heading, `${label} read.headings[${index}]`, LIMITS.text, false));
  if (!Array.isArray(read.cards) || read.cards.length > LIMITS.cards) reject(`${label} read.cards`, `must be a list of at most ${LIMITS.cards} entries.`);
  const ids = new Set();
  read.cards.forEach((card, index) => {
    const where = `${label} read.cards[${index}]`;
    if (!isObject(card)) reject(where, 'must be an object.');
    if (typeof card.id !== 'string' || !/^\d{6,20}$/.test(card.id)) reject(`${where}.id`, 'must be a LinkedIn job id of 6 to 20 digits.');
    if (ids.has(card.id)) reject(`${where}.id`, 'appears twice.');
    ids.add(card.id);
    checkText(card.hidden, `${where}.hidden`, LIMITS.text, true);
    if (!Array.isArray(card.lines) || card.lines.length > LIMITS.lines) reject(`${where}.lines`, `must be a list of at most ${LIMITS.lines} entries.`);
    card.lines.forEach((line, lineIndex) => checkText(line, `${where}.lines[${lineIndex}]`, LIMITS.text, false));
    checkText(card.link, `${where}.link`, LIMITS.text, true);
    checkText(card.time, `${where}.time`, LIMITS.time, true);
  });
  return read;
}

export function cardsFromRead(read) {
  const cards = [];
  const incomplete = [];
  for (const raw of read.cards) {
    const [titleLine = null, companyLine = null, locationLine = null] = raw.lines;
    const date = raw.time === null ? null : /^\d{4}-\d{2}-\d{2}/.exec(raw.time);
    const card = buildCard(raw.id, {
      titles: [raw.hidden, titleLine, raw.link === null ? null : raw.link.replace(/\s+with verification\s*$/i, '')],
      companies: [companyLine],
      locations: [locationLine],
      postedAt: date ? date[0] : null,
      easyApply: raw.lines.some((line) => /\beasy apply\b/i.test(line)) ? true : null,
    });
    if (card.title) cards.push(card);
    else incomplete.push(card.id);
  }
  const label = read.locationLabel !== null && read.locationLabel.startsWith(LOCATION_PREFIX) ? cleanText(read.locationLabel.slice(LOCATION_PREFIX.length)) : '';
  return {
    cards,
    incomplete,
    emptyMarker: read.headings.some((heading) => EMPTY_HEADING.test(cleanText(heading))),
    locationFilter: label || null,
  };
}

export function checkChromePage(read) {
  const member = read.links.member > 0 && read.links.guest === 0;
  const check = classifyLinkedInPage({ url: read.url, title: read.title, sessionCookie: member });
  if (check.state !== 'unknown' || member) return check;
  if (read.links.guest > 0) return { state: 'signed-out', reason: SIGNED_OUT_REASON };
  return { state: 'unknown', reason: UNCONFIRMED_REASON };
}

function onFeed(url) {
  try {
    return new URL(url).pathname.startsWith('/feed');
  } catch {
    return false;
  }
}

export function checkChromeSession(read) {
  const check = checkChromePage(read);
  if (check.state !== 'ok') return check;
  if (!onFeed(read.url)) return { state: 'unknown', reason: NOT_FEED_REASON };
  return check;
}

function searchKey(url) {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith('/jobs/search')) return null;
    return { keywords: parsed.searchParams.get('keywords') ?? '', start: parsed.searchParams.get('start') };
  } catch {
    return null;
  }
}

export function readMatchesTarget(readUrl, targetUrl) {
  const read = searchKey(readUrl);
  const target = searchKey(targetUrl);
  if (read === null || target === null) return false;
  if (read.keywords !== target.keywords) return false;
  return read.start === null || read.start === (target.start ?? '0');
}

export function chromeScript() {
  return { sessionUrl: FEED_URL, readScript: CHROME_READ_SCRIPT };
}

function buildPlan(home, profileIds, pages) {
  const pageCount = parsePages(pages);
  const selected = selectProfiles(readDocument(home, 'profiles').profiles, profileIds);
  const targets = [];
  for (const profile of selected) {
    for (const target of buildSearchUrls(profile, { pages: pageCount })) {
      targets.push({ n: targets.length, profileId: profile.id, profileName: profile.name, location: target.location, page: target.page, url: target.url });
    }
  }
  const planId = readChecksum(JSON.stringify(targets.map((target) => [target.profileId, target.location, target.page, target.url])));
  return {
    selected,
    plan: { browser: 'chrome', planId, pages: pageCount, profileIds: selected.map((profile) => profile.id), sessionUrl: FEED_URL, targets, readScript: CHROME_READ_SCRIPT },
  };
}

export function planChromeRun({ home, profileIds = [], pages = 1 }) {
  return buildPlan(home, profileIds, pages).plan;
}

function readPages(input, targets) {
  if (!Array.isArray(input.pages)) throw new UserError('The ingest input needs a pages list.');
  const reads = new Map();
  let previous = -1;
  input.pages.forEach((entry, index) => {
    if (!isObject(entry) || !Number.isInteger(entry.n) || entry.n <= previous || entry.n >= targets.length) {
      throw new UserError(`pages[${index}] needs an n from the plan, in increasing order.`);
    }
    previous = entry.n;
    reads.set(entry.n, validateReadEntry(entry, `Page ${entry.n}`));
  });
  return reads;
}

function readTargets({ summary, found, selected, targets, reads }) {
  const entries = new Map();
  const finished = new Set();
  for (const target of targets) {
    const key = JSON.stringify([target.profileId, target.location]);
    if (finished.has(key)) continue;
    const read = reads.get(target.n);
    if (!read) {
      throw new UserError(`Page ${target.n} (${target.profileName}, ${target.location}, page ${target.page + 1}) is missing; read it, or stop only at a sign-in, verification, captcha or non-LinkedIn page.`);
    }
    if (!entries.has(target.profileId)) {
      const entry = newProfileEntry(selected.find((profile) => profile.id === target.profileId));
      entries.set(target.profileId, entry);
      summary.profiles.push(entry);
    }
    summary.totals.pages += 1;
    const search = newSearch(target);
    entries.get(target.profileId).searches.push(search);
    const check = checkChromePage(read);
    if (check.state !== 'ok') return stopRun(summary, check, target.profileId, target.url);
    if (!readMatchesTarget(read.url, target.url)) {
      throw new UserError(`Page ${target.n} was read at ${read.url}, which is not the search the plan lists for it (${target.url}); check that each result is pasted with its own n.`);
    }
    const jobsPage = onJobsPage(read.url);
    const parsed = jobsPage ? cardsFromRead(read) : { cards: [], incomplete: [], emptyMarker: false, locationFilter: null };
    const page = jobsPage ? { emptyMarker: parsed.emptyMarker, locationFilter: parsed.locationFilter } : null;
    if (recordPage({ search, location: target.location, profileId: target.profileId, parsed, page, found })) finished.add(key);
  }
  return linkedInResult(summary);
}

export async function ingestChromeRun({ home, profileIds = [], pages = 1, input, clock = () => new Date(), fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { selected, plan } = buildPlan(home, profileIds, pages);
  const config = readDocument(home, 'config');
  if (!isObject(input)) throw new UserError('The ingest input must be one JSON object with planId, session and pages.');
  if (input.planId !== plan.planId) {
    throw new UserError('The plan changed since discover plan ran (search profiles or the --profile and --pages options differ); run discover plan again and read the pages again.');
  }
  const session = validateReadEntry(input.session, 'The session read');
  const reads = readPages(input, plan.targets);
  return withRunLock(home, async () => {
    const summary = newRunSummary({ startedAt: clock().toISOString(), pages: plan.pages, headed: false, profileIds: plan.profileIds, browser: 'chrome' });
    const linkedin = {
      source: 'linkedin',
      read: async (found) => {
        const sessionCheck = checkChromeSession(session);
        if (sessionCheck.state !== 'ok') return stopRun(summary, sessionCheck, null, FEED_URL);
        return readTargets({ summary, found, selected, targets: plan.targets, reads });
      },
    };
    const sources = [linkedin, ...boardSources({ boards: listBoards(config), profiles: selected, summary, fetchImpl, sleep })];
    return runDiscovery({ home, summary, sources, blocklist: config.companyBlocklist, clock });
  });
}
