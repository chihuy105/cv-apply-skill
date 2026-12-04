import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError, readDocument, updateDocument } from './store.mjs';
import { SOURCES, VN_SOURCES, identifyJobUrl } from './sources.mjs';
import { cleanText, toText, innerOfElementAt, findByClass, mergeJobs, appliedJobIds } from './jobs.mjs';
import { readRobots, robotsAllows, robotsUrlFor, keywordText, MAX_CRAWL_DELAY_MS } from './ats.mjs';
import { slugify, listSources } from './settings.mjs';

export const VN_SOURCE_TERMS = {
  itviec: {
    host: 'itviec.com',
    termsUrl: 'https://itviec.com/blog/terms-conditions-vn/',
    regulationUrl: 'https://itviec.com/blog/quy-che-hoat-dong-cua-itviec/',
    checkedAt: '2026-12-04',
    readAllowed: true,
    minDelayMs: 5000,
    delaySpreadMs: 3000,
    settleMs: 4000,
    maxPagesPerRun: 10,
    budgetMs: 300000,
  },
  topdev: {
    host: 'topdev.vn',
    termsUrl: 'https://topdev.vn/term-of-services',
    regulationUrl: 'https://topdev.vn/operation-regulation',
    checkedAt: '2026-12-04',
    readAllowed: true,
    minDelayMs: 5000,
    delaySpreadMs: 3000,
    settleMs: 4000,
    maxPagesPerRun: 10,
    budgetMs: 300000,
  },
};

export function searchUrlFor(source, keyword) {
  return source === 'itviec' ? `https://itviec.com/it-jobs?query=${encodeURIComponent(keyword)}` : `https://topdev.vn/jobs/search?keyword=${encodeURIComponent(keyword)}`;
}

export function pathAndQuery(raw) {
  const url = new URL(raw);
  return `${url.pathname}${url.search}`;
}

const WALL_TITLE = /just a moment|attention required|access denied|verify you are human|captcha|security check|403 forbidden/i;
const WALL_BODY = /_cf_chl_opt|id="challenge-(?:form|running|stage|error-text)"|cf-browser-verification/i;
export const WALL_WAIT_MS = 3000;
export const WALL_CHECKS = 5;

export function looksLikeCheck({ title, html }) {
  return WALL_TITLE.test(title ?? '') || WALL_BODY.test(html ?? '');
}

export function detectWall({ source, url, title, html }) {
  const label = SOURCES[source].label;
  let host = null;
  try {
    host = new URL(url).hostname;
  } catch {
    host = null;
  }
  const own = VN_SOURCE_TERMS[source].host;
  if (host !== own && host !== `www.${own}`) return `${label} sent cv-apply to ${host ?? 'a page that is not a web address'} instead of its search page.`;
  if (looksLikeCheck({ title, html })) return `${label} showed a check or block page (${cleanText(title).slice(0, 120) || 'no title'}); cv-apply never tries to get past it.`;
  return null;
}

export const ITVIEC_CHECK_URL = 'https://itviec.com/it-jobs';

function requireCheckSource(source) {
  if (source !== 'itviec') throw new UserError('Only ITviec has a check the user can pass by hand; use source check itviec.');
}

export async function openCheckWindow({ source, browser }) {
  requireCheckSource(source);
  try { browser.close(); } catch {}
  try {
    await browser.open(ITVIEC_CHECK_URL);
  } catch (error) {
    try { browser.close(); } catch {}
    throw new UserError(`cv-apply could not open the ITviec window: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { source, opened: ITVIEC_CHECK_URL, next: 'Ask the user to confirm they are human in the open ITviec window and say continue, then run source check itviec --done.' };
}

export async function finishCheckWindow({ source, browser }) {
  requireCheckSource(source);
  let reason = null;
  try {
    const url = browser.url();
    reason = detectWall({ source, url, title: browser.title(), html: browser.bodyHtml() });
  } catch (error) {
    reason = `cv-apply could not read the ITviec window: ${error instanceof Error ? error.message : String(error)}`;
  }
  try { browser.close(); } catch {}
  return { source, cleared: reason === null, reason };
}

function attr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\b${escaped}="([^"]*)"`, 'i').exec(tag);
  return match ? match[1] : null;
}

function clip(value, max) {
  const text = cleanText(value);
  return text ? text.slice(0, max) : null;
}

function cardFor(source, rawUrl, title, company, location, workType) {
  try {
    const identity = identifyJobUrl(rawUrl);
    if (identity.source !== source) return null;
    const cleanTitle = clip(title, 300);
    if (!cleanTitle) return null;
    return { id: identity.sourceId, source, url: identity.url, title: cleanTitle, company: clip(company, 200), location: clip(location, 200), workType, postedAt: null, easyApply: null };
  } catch {
    return null;
  }
}

function workTypeOf(value) {
  const text = cleanText(value).toLowerCase();
  if (text === 'at office') return 'onsite';
  if (text === 'hybrid') return 'hybrid';
  if (text === 'remote') return 'remote';
  return null;
}

function dedupe(cards) {
  const seen = new Set();
  return cards.filter((card) => {
    if (seen.has(card.id)) return false;
    seen.add(card.id);
    return true;
  });
}

function itviecCards(html) {
  const cards = [];
  let invalid = 0;
  const pattern = /<div\b[^>]*\bclass="[^"]*\bjob-card\b[^"]*"[^>]*\bdata-job-key="[^"]+"[^>]*>/gi;
  for (const match of html.matchAll(pattern)) {
    const inner = innerOfElementAt(html, match.index);
    const heading = /<h3\b[^>]*>/i.exec(inner);
    const anchor = heading ? /<a\b[^>]*\bhref="([^"]+)"[^>]*>/i.exec(inner.slice(heading.index + heading[0].length)) : null;
    let href = null;
    let title = '';
    if (anchor) {
      href = new URL(anchor[1], 'https://itviec.com').toString();
      const anchorAt = heading.index + heading[0].length + anchor.index;
      title = toText(innerOfElementAt(inner, anchorAt));
    }
    let company = null;
    for (const companyMatch of inner.matchAll(/<a\b[^>]*\bhref="\/companies\/[^"]*"[^>]*>/gi)) {
      const text = toText(innerOfElementAt(inner, companyMatch.index));
      if (text) {
        company = text;
        break;
      }
    }
    const modeMatch = /<div\b[^>]*class="text-rich-grey flex-shrink-0"[^>]*>/i.exec(inner);
    const mode = modeMatch ? toText(innerOfElementAt(inner, modeMatch.index)) : '';
    const locationMatch = /<div\b[^>]*\bclass="[^"]*text-truncate[^"]*"[^>]*\btitle="([^"]+)"[^>]*>/i.exec(inner);
    const location = locationMatch ? locationMatch[1] : null;
    const card = href ? cardFor('itviec', href, title, company, location, workTypeOf(mode)) : null;
    if (card) cards.push(card);
    else invalid += 1;
  }
  return { cards: dedupe(cards), invalid };
}

export function parseItviecSearch(html, { keyword, finalUrl }) {
  const header = findByClass(html, 'headline-total-jobs');
  const shown = header === null ? '' : toText(findByClass(header, 'text-it-red'));
  const totalText = header === null ? null : /^\s*([\d,.]+)/.exec(toText(header))?.[1] ?? null;
  const total = totalText === null ? null : Number(totalText.replace(/[,.]/g, ''));
  const noResultText = /The job you(?:'|&#39;|&apos;|’|&#x27;)re looking for doesn(?:'|&#39;|&apos;|’|&#x27;)t exist/i.test(html);
  const parsedCards = itviecCards(html);
  let urlSearchKept = false;
  try {
    const url = new URL(finalUrl);
    const parts = url.pathname.split('/').filter(Boolean);
    urlSearchKept = parts.length === 1 && parts[0] === 'it-jobs' && url.searchParams.has('query') && keywordText(url.searchParams.get('query')) === keywordText(keyword);
    urlSearchKept ||= parts.length === 2 && parts[0] === 'it-jobs' && parts[1] === slugify(keyword);
  } catch {
    urlSearchKept = false;
  }
  const searchKept = (header !== null && keywordText(shown) === keywordText(keyword)) || urlSearchKept;
  const emptyMarker = parsedCards.invalid === 0 && parsedCards.cards.length === 0 && (total === 0 || noResultText);
  const state = searchKept && header !== null && parsedCards.cards.length > 0 ? 'ok' : searchKept && emptyMarker ? 'empty' : 'unrecognised';
  return { state, total: total ?? (noResultText ? 0 : null), cards: parsedCards.cards, invalid: parsedCards.invalid, searchKept };
}

function topdevHeader(html) {
  return /<span\b[^>]*\bclass="[^"]*\bfont-semibold\b[^"]*"[^>]*>\s*(\d[\d,.]*)\s+results?\s*<\/span>/i.exec(html);
}

function topdevRegion(html, header) {
  const openings = [...html.slice(0, header.index).matchAll(/<div\b[^>]*>/gi)];
  for (const opening of openings.slice(-12).reverse()) {
    const inner = innerOfElementAt(html, opening.index);
    const end = opening.index + opening[0].length + inner.length;
    const region = html.slice(opening.index, end);
    if (header.index < end && /\/detail-jobs\//i.test(region)) return region;
  }
  return '';
}

function topdevCards(region) {
  const links = [...region.matchAll(/<a\b[^>]*\bhref="(\/detail-jobs\/[^"]+)"[^>]*>/gi)];
  const cards = [];
  let invalid = 0;
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];
    const end = links[index + 1]?.index ?? region.length;
    const segment = region.slice(link.index, end);
    const title = toText(innerOfElementAt(region, link.index));
    const companyMatch = /<span\b[^>]*\bclass="[^"]*line-clamp-1[^"]*font-medium[^"]*"[^>]*>/i.exec(segment);
    const locationMatch = /<span\b[^>]*\bclass="line-clamp-1"[^>]*>/i.exec(segment);
    const href = new URL(link[1].replace(/&amp;/g, '&'), 'https://topdev.vn').toString();
    const card = cardFor('topdev', href, title, companyMatch ? toText(innerOfElementAt(segment, companyMatch.index)) : null, locationMatch ? toText(innerOfElementAt(segment, locationMatch.index)) : null, null);
    if (card) cards.push(card);
    else invalid += 1;
  }
  return { cards: dedupe(cards), invalid };
}

export function parseTopdevSearch(html, { keyword, finalUrl }) {
  let searchKept = false;
  try {
    const url = new URL(finalUrl);
    searchKept = url.pathname === '/jobs/search' && keywordText(url.searchParams.get('keyword') ?? '') === keywordText(keyword);
  } catch {
    searchKept = false;
  }
  const header = topdevHeader(html);
  const total = header ? Number(header[1].replace(/[,.]/g, '')) : null;
  const region = header ? topdevRegion(html, header) : '';
  const parsedCards = topdevCards(region);
  const emptyMarker = /no matching jobs found/i.test(toText(html)) && !(header && total > 0);
  const state = searchKept && header && total > 0 && parsedCards.cards.length > 0 ? 'ok' : searchKept && (emptyMarker || total === 0) ? 'empty' : 'unrecognised';
  return { state, total, cards: parsedCards.cards, invalid: parsedCards.invalid, searchKept };
}

const EVIDENCE_PATTERNS = {
  itviec: String.raw`^https://(?:www\.)?itviec\.com/it-jobs/[a-z0-9]+(?:-[a-z0-9]+)*-\d{1,10}(?:[?#]|$)`,
  topdev: String.raw`^https://(?:www\.)?topdev\.vn/detail-jobs/[a-z0-9]+(?:-[a-z0-9]+)*-\d{5,10}(?:[?#]|$)`,
};
export const MAX_EVIDENCE_LINKS = 80;

export function evidenceScript(source) {
  return String.raw`(() => {
      const pattern = new RegExp(${JSON.stringify(EVIDENCE_PATTERNS[source])}, 'i');
      const clip = (value, max) => {
        const text = String(value ?? '').replace(/\s+/g, ' ').trim();
        return text.length > max ? text.slice(0, max) : text;
      };
      const links = [];
      const seen = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        const href = anchor.href;
        if (!pattern.test(href) || seen.has(href)) continue;
        seen.add(href);
        let box = anchor;
        for (let step = 0; step < 6 && box.parentElement && (box.parentElement.innerText || '').length <= 1500; step += 1) box = box.parentElement;
        links.push({ href: clip(href, 2048), text: clip(anchor.innerText, 300), context: clip(box.innerText, 1500) });
        if (links.length >= ${MAX_EVIDENCE_LINKS}) break;
      }
      return JSON.stringify({ url: clip(location.href, 2048), title: clip(document.title, 500), links });
    })()`;
}

export function parseEvidence(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.links)) return null;
  const links = doc.links
    .filter((link) => link && typeof link.href === 'string' && typeof link.text === 'string' && typeof link.context === 'string')
    .slice(0, MAX_EVIDENCE_LINKS)
    .map((link) => ({ href: link.href.slice(0, 2048), text: link.text.slice(0, 300), context: link.context.slice(0, 1500) }));
  return { url: typeof doc.url === 'string' ? doc.url.slice(0, 2048) : null, title: typeof doc.title === 'string' ? doc.title.slice(0, 500) : null, links };
}

export function newSearchEntry(source, keyword, profileIds, url) {
  return { source, keyword, profileIds, url, finalUrl: null, status: 'skipped', total: null, cards: 0, complete: false, reason: null, evidenceFile: null, fallback: null, userCheck: false };
}

export const ROBOTS_ATTEMPTS = 3;
export const ROBOTS_RETRY_MS = 2000;

async function readRobotsWithRetry(host, fetchImpl, sleep) {
  let result = await readRobots(host, fetchImpl);
  for (let attempt = 1; attempt < ROBOTS_ATTEMPTS && result.error && !/\(HTTP \d+\)$/.test(result.error); attempt += 1) {
    await sleep(ROBOTS_RETRY_MS);
    result = await readRobots(host, fetchImpl);
  }
  return result;
}

function sourceReason(entries) {
  return entries.map((entry) => entry.reason).filter(Boolean).join(' ');
}

export async function readVnSource({ source, profiles, summary, found, browser, browserReady, browserReason, fetchImpl, sleep, now = Date.now, random = Math.random, home, runBase, terms = VN_SOURCE_TERMS[source] }) {
  const label = SOURCES[source].label;
  if (terms.readAllowed !== true) return { status: 'skipped', reason: `${label}'s terms (${terms.termsUrl}, checked ${terms.checkedAt}) do not allow automated reading, so cv-apply does not read it.` };
  if (browserReady !== true) return { status: 'skipped', reason: browserReason };
  const groups = new Map();
  for (const profile of profiles) {
    for (const keyword of profile.search.keywords) {
      const key = keywordText(keyword);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { keyword, profileIds: [] });
      const group = groups.get(key);
      if (!group.profileIds.includes(profile.id)) group.profileIds.push(profile.id);
    }
  }
  const entries = [...groups.values()].map(({ keyword, profileIds }) => newSearchEntry(source, keyword, profileIds, searchUrlFor(source, keyword)));
  summary.searches.push(...entries);
  if (entries.length === 0) return { status: 'skipped', reason: `No non-empty search keywords were available for ${label}.` };
  const robotsResult = await readRobotsWithRetry(terms.host, fetchImpl, sleep);
  if (robotsResult.error) {
    const reason = `robots.txt could not be checked, so ${label} was not read: ${robotsResult.error}.`;
    for (const entry of entries) { entry.status = 'error'; entry.reason = reason; }
    return { status: 'error', reason };
  }
  const robots = robotsResult.robots;
  if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
    const reason = `${robotsUrlFor(terms.host)} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so ${label} was not read.`;
    for (const entry of entries) { entry.status = 'skipped'; entry.reason = reason; }
    return { status: 'skipped', reason };
  }
  try { browser.close(); } catch {}
  const started = now();
  let loads = 0;
  let stopReason = null;
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (stopReason) { entry.status = 'skipped'; entry.reason = stopReason; continue; }
      if (index >= terms.maxPagesPerRun) {
        stopReason = `the limit of ${terms.maxPagesPerRun} ${label} pages per run was reached.`;
        entry.status = 'skipped'; entry.reason = stopReason; continue;
      }
      const delay = loads === 0 ? 0 : Math.max(terms.minDelayMs + Math.floor(random() * terms.delaySpreadMs), robots.crawlDelayMs);
      if (now() - started + delay > terms.budgetMs) {
        stopReason = `the ${terms.budgetMs / 1000} seconds cv-apply spends on ${label} per run were used up.`;
        entry.status = 'skipped'; entry.reason = stopReason; continue;
      }
      const searchPath = pathAndQuery(entry.url);
      if (!robotsAllows(robots, searchPath)) {
        entry.status = 'skipped'; entry.reason = `${robotsUrlFor(terms.host)} does not allow reading ${searchPath}.`;
        continue;
      }
      try {
        if (delay) await sleep(delay);
        await browser.open(entry.url);
        loads += 1;
        await browser.wait(terms.settleMs);
        let title = browser.title();
        let html = browser.bodyHtml();
        for (let check = 1; check < WALL_CHECKS && looksLikeCheck({ title, html }); check += 1) {
          await browser.wait(WALL_WAIT_MS);
          title = browser.title();
          html = browser.bodyHtml();
        }
        const finalUrl = browser.url();
        entry.finalUrl = finalUrl;
        const wall = detectWall({ source, url: finalUrl, title, html });
        if (wall) {
          entry.status = 'blocked';
          entry.reason = wall;
          entry.userCheck = source === 'itviec' && detectWall({ source, url: finalUrl, title: '', html: '' }) === null;
          for (const pending of entries.slice(index + 1)) { pending.status = 'skipped'; pending.reason = `cv-apply stopped reading ${label} after it showed a check or block page.`; }
          return { status: 'blocked', reason: wall };
        }
        const finalPath = pathAndQuery(finalUrl);
        if (!robotsAllows(robots, finalPath)) {
          entry.status = 'error';
          entry.reason = `${label} moved the search to ${finalPath}, which ${robotsUrlFor(terms.host)} does not allow, so the page was not used.`;
          continue;
        }
        const parsed = source === 'itviec' ? parseItviecSearch(html, { keyword: entry.keyword, finalUrl }) : parseTopdevSearch(html, { keyword: entry.keyword, finalUrl });
        entry.total = parsed.total;
        entry.cards = parsed.cards.length;
        if (parsed.state === 'ok' || parsed.state === 'empty') {
          entry.status = parsed.state;
          entry.complete = parsed.state === 'empty' || (parsed.total === parsed.cards.length && parsed.invalid === 0);
          if (parsed.invalid > 0) entry.reason = `${parsed.invalid} of the cards on this page could not be read.`;
          else if (!entry.complete) entry.reason = `the page lists ${parsed.cards.length} of ${parsed.total} jobs; only the first page is read.`;
          for (const card of parsed.cards) for (const profileId of entry.profileIds) found.push({ profileId, card });
          continue;
        }
        entry.status = 'unrecognised';
        let evidenceSaved = false;
        if (parsed.searchKept) {
          try {
            const evidence = parseEvidence(await browser.evaluate(evidenceScript(source)));
            if (evidence && evidence.links.length > 0) {
              const relative = `runs/fallback/${runBase}-${source}-${index + 1}.json`;
              const destination = join(home, relative);
              mkdirSync(join(home, 'runs', 'fallback'), { recursive: true, mode: 0o700 });
              writeFileSync(destination, JSON.stringify({ source, keyword: entry.keyword, capturedAt: new Date(now()).toISOString(), url: evidence.url, title: evidence.title, links: evidence.links }, null, 2), { mode: 0o600 });
              entry.evidenceFile = relative;
              evidenceSaved = true;
            }
          } catch {}
        }
        entry.reason = evidenceSaved ? `cv-apply did not recognise this ${label} page; the skill can read the saved links with discover fallback.` : `cv-apply did not recognise this ${label} page${parsed.searchKept ? '' : ', and it no longer showed the search for this keyword'}.`;
      } catch (error) {
        entry.status = 'error';
        entry.reason = error instanceof Error ? error.message : String(error);
        stopReason = `cv-apply stopped reading ${label} after a browser error.`;
        for (const pending of entries.slice(index + 1)) { pending.status = 'skipped'; pending.reason = stopReason; }
      }
    }
  } finally {
    try { browser.close(); } catch {}
  }
  const used = entries.filter((entry) => entry.status === 'ok' || entry.status === 'empty');
  if (entries.some((entry) => entry.status === 'error') && used.length === 0) return { status: 'error', reason: sourceReason(entries) };
  if (used.length === 0 && entries.some((entry) => entry.status === 'unrecognised')) return { status: 'error', layout: true, reason: `none of the ${label} result pages could be used.` };
  if (used.length === 0) return { status: 'skipped', reason: sourceReason(entries) || null };
  const complete = used.length === entries.length && entries.every((entry) => entry.complete);
  return { status: 'ok', complete, reason: complete ? null : 'not every search was read completely, so none of its jobs were closed as unseen.', closeScope: complete ? { profileIds: profiles.map((profile) => profile.id) } : undefined };
}

export function vnSources({ config, selected, profiles, summary, browser, browserReady, browserReason, fetchImpl, sleep, now, random, home, runBase }) {
  return listSources(config).filter(({ source, on }) => on && (!(selected instanceof Set) || selected.has(source))).map(({ source }) => ({
    source,
    read: (found) => readVnSource({ source, profiles, summary, found, browser, browserReady, browserReason, fetchImpl, sleep, now, random, home, runBase }),
  }));
}

export const MAX_FALLBACK_JOBS = 60;

function fallbackError(message) {
  throw new UserError(message);
}

function ownKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function normalizeGrounding(value) {
  return cleanText(value).normalize('NFKC').toLowerCase();
}

function evidenceIdentity(link, source) {
  try {
    const identity = identifyJobUrl(link);
    return identity.source === source ? identity : null;
  } catch {
    return null;
  }
}

export function planFallback({ home, input, profiles }) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !ownKeys(input, ['run', 'search', 'jobs']) || Object.keys(input).length !== 3) fallbackError('The fallback input must contain exactly run, search and jobs.');
  if (typeof input.run !== 'string' || !/^\d{8}T\d{6}Z(?:-\d{1,2})?$/.test(input.run)) fallbackError('run must be a discovery run id.');
  const runPath = join(home, 'runs', `${input.run}.json`);
  if (!existsSync(runPath)) fallbackError(`runs/${input.run}.json is missing; only saved discovery runs can take a fallback reading.`);
  let run;
  try { run = JSON.parse(readFileSync(runPath, 'utf8')); } catch { fallbackError(`runs/${input.run}.json could not be read.`); }
  if (!run || run.kind !== 'discover' || !Array.isArray(run.searches)) fallbackError(`runs/${input.run}.json is not a discovery run with searches.`);
  const ids = readdirSync(join(home, 'runs')).map((name) => /^((\d{8}T\d{6}Z)(?:-(\d{1,2}))?)\.json$/.exec(name)).filter(Boolean);
  ids.sort((a, b) => a[2].localeCompare(b[2]) || Number(a[3] ?? 1) - Number(b[3] ?? 1));
  if (ids.at(-1)?.[1] !== input.run) fallbackError(`Only the newest discovery run (${ids.at(-1)?.[1] ?? 'none'}) can take a fallback reading; run discovery again and use its run.`);
  if (!Number.isInteger(input.search) || input.search < 0 || input.search >= run.searches.length) fallbackError('search must be an index in the discovery run searches.');
  const entry = run.searches[input.search];
  if (entry.status !== 'unrecognised' || !entry.evidenceFile || entry.fallback !== null) fallbackError(`search ${input.search} is not an unread fallback search, has no saved evidence, or was already read.`);
  const profileIds = entry.profileIds.filter((id) => {
    const profile = profiles.find((item) => item.id === id);
    return profile && profile.search.keywords.some((keyword) => keywordText(keyword) === keywordText(entry.keyword));
  });
  if (profileIds.length === 0) fallbackError(`None of the search profiles that searched "${entry.keyword}" still have that keyword, so this reading was not added.`);
  if (!Array.isArray(input.jobs) || input.jobs.length < 1 || input.jobs.length > MAX_FALLBACK_JOBS) fallbackError(`jobs must contain 1 to ${MAX_FALLBACK_JOBS} jobs.`);
  const evidencePath = join(home, entry.evidenceFile);
  let evidence;
  try { evidence = parseEvidence(readFileSync(evidencePath, 'utf8')); } catch { evidence = null; }
  if (!evidence) fallbackError('The saved page evidence could not be read.');
  const seen = new Set();
  const cards = input.jobs.map((job, index) => {
    if (!job || typeof job !== 'object' || Array.isArray(job) || !ownKeys(job, ['url', 'title', 'company', 'location'])) fallbackError(`jobs[${index}] must contain only url, title, company and location.`);
    let identity;
    try { identity = identifyJobUrl(job.url); } catch { fallbackError(`jobs[${index}].url is not a ${SOURCES[entry.source].label} job link.`); }
    if (identity.source !== entry.source) fallbackError(`jobs[${index}].url is not a ${SOURCES[entry.source].label} job link.`);
    const title = clip(job.title, 300);
    const company = clip(job.company, 200);
    const location = job.location === undefined || job.location === null ? null : clip(job.location, 200);
    if (!title || typeof job.title !== 'string' || job.title.trim().length > 300) fallbackError(`jobs[${index}].title must be 1 to 300 characters.`);
    if (!company || typeof job.company !== 'string' || job.company.trim().length > 200) fallbackError(`jobs[${index}].company must be 1 to 200 characters.`);
    if (job.location !== undefined && job.location !== null && (typeof job.location !== 'string' || cleanText(job.location).length > 200)) fallbackError(`jobs[${index}].location must be null or at most 200 characters.`);
    const key = `${identity.source}:${identity.sourceId}`;
    if (seen.has(key)) fallbackError(`jobs[${index}] duplicates another job.`);
    seen.add(key);
    const link = evidence.links.find((item) => {
      const found = evidenceIdentity(item.href, entry.source);
      return found && found.sourceId === identity.sourceId;
    });
    if (!link) fallbackError(`jobs[${index}] is not among the links cv-apply saved from that page.`);
    for (const [field, value, required] of [['title', title, true], ['company', company, true], ['location', location, false]]) {
      if (required || value) {
        const text = normalizeGrounding(value);
        const contexts = field === 'title' ? [link.text, link.context] : [link.context];
        if (!contexts.some((context) => normalizeGrounding(context).includes(text))) fallbackError(`jobs[${index}].${field} does not appear with that job's link on the saved page.`);
      }
    }
    return { id: identity.sourceId, source: entry.source, url: identity.url, title, company, location, workType: null, postedAt: null, easyApply: null };
  });
  return { runId: input.run, index: input.search, entry, cards, profileIds };
}

export function applyFallback({ home, runId, index, entry, cards, profileIds, blocklist, now }) {
  const found = cards.flatMap((card) => profileIds.map((profileId) => ({ profileId, card })));
  const merge = updateDocument(home, 'jobs', (doc) => mergeJobs(doc, found, { now, blocklist, appliedIds: appliedJobIds(readDocument(home, 'applications')) }));
  const runPath = join(home, 'runs', `${runId}.json`);
  const run = JSON.parse(readFileSync(runPath, 'utf8'));
  run.searches[index].fallback = { addedAt: now, jobs: cards.length };
  writeFileSync(runPath, `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
  const outcomes = merge.outcomes;
  return {
    run: runId,
    search: index,
    source: entry.source,
    keyword: entry.keyword,
    jobs: cards.length,
    new: outcomes.filter((item) => item.outcome === 'new').length,
    seenAgain: outcomes.filter((item) => item.outcome === 'seen-again').length,
    reposts: outcomes.filter((item) => item.outcome === 'repost').length,
    blocked: outcomes.filter((item) => item.outcome === 'blocked').length,
    newJobs: merge.newJobs,
  };
}
