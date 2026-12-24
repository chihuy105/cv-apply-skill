import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError, readDocument, updateDocument } from './store.mjs';
import { ITVIEC_JOB_SLUG, SOURCES, VN_SOURCES, identifyJobUrl } from './sources.mjs';
import { cleanText, decodeEntities, toText, innerOfElementAt, findByClass, mergeJobs, appliedJobIds } from './jobs.mjs';
import { cleanDescription, greenhouseContentText, htmlToText } from './descriptions.mjs';
import { readRobots, robotsAllows, robotsUrlFor, keywordText, MAX_CRAWL_DELAY_MS } from './ats.mjs';
import { slugify } from './settings.mjs';
import { safeBrowserErrorDetail, safeErrorText, safeJobId, safeJobUrl, safeSearchUrl, safeWallLabel, sanitizeFallbackEvidence } from './safe-report.mjs';

export const ITVIEC_MAX_SEARCH_PAGES_PER_KEYWORD = 2;
export const ITVIEC_MAX_DETAIL_PAGES = 10;
export const ITVIEC_DETAIL_BUDGET_MS = 300000;
export const ITVIEC_UNREADABLE_IN_A_ROW = 2;
export const MIN_ITVIEC_DESCRIPTION_CHARS = 80;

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

export function searchUrlFor(source, keyword, page = 1) {
  if (source === 'itviec') {
    const base = `https://itviec.com/it-jobs?query=${encodeURIComponent(keyword)}`;
    return page > 1 ? `${base}&page=${page}` : base;
  }
  return `https://topdev.vn/jobs/search?keyword=${encodeURIComponent(keyword)}`;
}

export function pathAndQuery(raw) {
  const url = new URL(raw);
  return `${url.pathname}${url.search}`;
}

const AUTO_CHECK_TITLE = /just a moment|verify you are human|captcha|security check/i;
const AUTO_CHECK_BODY = /_cf_chl_opt|id="challenge-(?:form|running|stage|error-text)"|cf-browser-verification/i;
const HARD_BLOCK_TITLE = /attention required|access denied|403 forbidden|sorry,\s*you have been blocked|429 too many requests/i;
const HARD_BLOCK_BODY = /\bid="cf-wrapper"|\bclass="[^"]*\bcf-error-details\b|sorry,\s*you have been blocked\b|429 too many requests\b/i;
const SIGN_IN_PATH = /^\/(?:users\/|customer\/|account\/)?(?:sign[_-]?in|log[_-]?in|dang-nhap)(?:\/|$)/i;
const SIGN_IN_TITLE = /^\s*(?:sign in|log in|đăng nhập)\b/i;
const PASSWORD_INPUT = /<input\b[^>]*\btype=["']password["']/i;
const ITVIEC_CONTENT = /\bclass="[^"]*\b(?:job-card|headline-total-jobs|job-description|job-details|job-reason-to-join-us|job-experiences)\b|"JobPosting"/i;
const TOPDEV_CONTENT = /\/detail-jobs\/|\bresults?\b/i;
export const WALL_WAIT_MS = 3000;
export const WALL_CHECKS = 5;

export function looksLikeAutoCheck({ title, html }) {
  return AUTO_CHECK_TITLE.test(title ?? '') || AUTO_CHECK_BODY.test(html ?? '');
}

function looksLikeHardBlock({ title, html }) {
  return HARD_BLOCK_TITLE.test(title ?? '') || HARD_BLOCK_BODY.test(html ?? '');
}

export function looksLikeCheck({ title, html }) {
  return looksLikeAutoCheck({ title, html }) || looksLikeHardBlock({ title, html });
}

function hasJobContent(source, html) {
  return source === 'itviec' ? ITVIEC_CONTENT.test(html ?? '') : TOPDEV_CONTENT.test(html ?? '');
}

const ALLOWED_BOARD_ORIGINS = {
  itviec: new Set(['https://itviec.com', 'https://www.itviec.com']),
  topdev: new Set(['https://topdev.vn', 'https://www.topdev.vn']),
};
const ITVIEC_KEYWORD_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;

function parseAllowedBoardUrl(source, rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
    if (!ALLOWED_BOARD_ORIGINS[source]?.has(parsed.origin)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function unexpectedAddressLabel(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'a page that is not a web address';
  }
  if (parsed.protocol !== 'https:') {
    if (parsed.hostname) return `${parsed.protocol}//${parsed.hostname}`;
    return parsed.protocol === 'about:' ? 'about:blank' : `a ${parsed.protocol} page`;
  }
  if (parsed.username || parsed.password) return 'an address with login credentials';
  if (parsed.port) return `${parsed.hostname}:${parsed.port}`;
  return parsed.hostname || 'a page that is not a web address';
}

export function classifyVnWall({ source, url, title, html, kind = 'search' }) {
  const label = SOURCES[source].label;
  const parsedUrl = parseAllowedBoardUrl(source, url);
  if (!parsedUrl) {
    return {
      state: 'blocked',
      reason: `${label} sent cv-apply to ${unexpectedAddressLabel(url)} instead of ${kind === 'detail' ? 'its own page' : 'its search page'}.`,
      userCheck: false,
    };
  }
  const pathname = parsedUrl.pathname;
  if (
    SIGN_IN_PATH.test(pathname)
    || SIGN_IN_TITLE.test(title ?? '')
    || (PASSWORD_INPUT.test(html ?? '') && !hasJobContent(source, html))
  ) {
    return {
      state: 'sign-in',
      reason: `${label} showed a sign-in page (${safeWallLabel('sign-in', title)}); cv-apply never signs in.`,
      userCheck: false,
    };
  }
  if (looksLikeAutoCheck({ title, html })) {
    return {
      state: 'blocked',
      reason: `${label} showed a check or block page (${safeWallLabel('block', title)}); cv-apply never tries to get past it.`,
      userCheck: source === 'itviec',
    };
  }
  if (looksLikeHardBlock({ title, html })) {
    return {
      state: 'blocked',
      reason: `${label} showed a check or block page (${safeWallLabel('block', title)}); cv-apply never tries to get past it.`,
      userCheck: false,
    };
  }
  return null;
}

export function detectWall({ source, url, title, html, kind = 'search' }) {
  return classifyVnWall({ source, url, title, html, kind })?.reason ?? null;
}

export const ITVIEC_CHECK_URL = 'https://itviec.com/it-jobs';
const ITVIEC_CHECK_ORIGIN = new URL(ITVIEC_CHECK_URL).origin;

function isItviecSearchRoute(parsedUrl) {
  if (!parsedUrl || parsedUrl.origin !== ITVIEC_CHECK_ORIGIN) return false;
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.port) return false;
  const parts = parsedUrl.pathname.split('/').filter(Boolean);
  if (parts.length === 1) return parts[0] === 'it-jobs';
  if (parts.length === 2 && parts[0] === 'it-jobs') {
    return ITVIEC_KEYWORD_SLUG.test(parts[1]) && !ITVIEC_JOB_SLUG.test(parts[1].toLowerCase());
  }
  return false;
}

function canonicalLinks(html, baseUrl) {
  const urls = [];
  for (const linkMatch of String(html ?? '').matchAll(/<link\b[^>]*>/gi)) {
    const tag = linkMatch[0];
    const rel = attrAny(tag, 'rel');
    if (!rel || !rel.toLowerCase().split(/\s+/).includes('canonical')) continue;
    const href = attrAny(tag, 'href');
    if (!href) continue;
    try {
      urls.push(new URL(decodeEntities(href), baseUrl));
    } catch {}
  }
  return urls;
}

export function requireCheckSource(source) {
  if (source !== 'itviec') throw new UserError('Only ITviec has a check the user can pass by hand; use source check itviec.');
}

export async function openCheckWindow({ source, browser }) {
  requireCheckSource(source);
  try { browser.close(); } catch {}
  try {
    await browser.open(ITVIEC_CHECK_URL);
  } catch (error) {
    try { browser.close(); } catch {}
    throw new UserError(`cv-apply could not open the ITviec window: ${safeErrorText(error, 'the browser command failed')}`);
  }
  return { source, opened: ITVIEC_CHECK_URL, next: 'Ask the user to confirm they are human in the open ITviec window and say continue, then run source check itviec --done.' };
}

export async function finishCheckWindow({ source, browser }) {
  requireCheckSource(source);
  let reason = null;
  try {
    const url = browser.url();
    const title = browser.title();
    const html = browser.bodyHtml();
    if (typeof url !== 'string' || typeof title !== 'string' || typeof html !== 'string') {
      reason = 'cv-apply could not read the ITviec window.';
    } else {
      reason = detectWall({ source, url, title, html });
      if (reason === null) {
        const parsedUrl = parseAllowedBoardUrl(source, url);
        if (!isItviecSearchRoute(parsedUrl)) {
          reason = 'ITviec is not showing an ITviec job search results page yet; stay on https://itviec.com/it-jobs and make sure job listings are visible before running --done.';
        } else if (canonicalLinks(html, url).some((canon) => !isItviecSearchRoute(canon))) {
          reason = 'ITviec did not show a consistent job search results page yet; stay on https://itviec.com/it-jobs and make sure job listings are visible before running --done.';
        } else {
          const recognized = recognizeItviecSearch(html);
          if (recognized.header === null || recognized.total === null || recognized.total <= 0 || recognized.parsedCards.cards.length === 0) {
            reason = 'ITviec has not shown job search listings yet; wait for the job listings on https://itviec.com/it-jobs to load before running --done.';
          }
        }
      }
    }
  } catch (error) {
    reason = `cv-apply could not read the ITviec window: ${safeErrorText(error, 'the browser command failed')}`;
  } finally {
    try { browser.close(); } catch {}
  }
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

export function workTypeOf(value) {
  const text = cleanText(value).toLowerCase();
  if (text === 'at office' || text === 'tại văn phòng') return 'onsite';
  if (text === 'hybrid' || text === 'linh hoạt') return 'hybrid';
  if (text === 'remote' || text === 'từ xa') return 'remote';
  return null;
}

const ITVIEC_DETAIL_CONTAINERS = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bclass=["'][^"']*\b(?:job-reason-to-join-us|top-3-reasons|job-description|job-experiences|why-you-love-working-here|job-details__paragraph)\b[^"']*["'][^>]*>/gi;
const ITVIEC_STRIP_BLOCKS = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bclass=["'][^"']*\b(?:similar-jobs|more-jobs|related-jobs|job-card)\b[^"']*["'][^>]*>/gi;
const ITVIEC_STRIP_TAGS = /<(nav|footer|aside|script|style|noscript|template)\b[^>]*>/gi;
const ITVIEC_DETAIL_SCOPES = [
  /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bclass=["'][^"']*\b(?:job-details|job-detail|jd-page)\b[^"']*["'][^>]*>/i,
  /<(main)\b[^>]*>/i,
  /<(article)\b[^>]*>/i,
];
const ITVIEC_SECTION_HEADINGS = new Set([
  'top 3 reasons',
  'top 3 reasons to join us',
  'job description',
  'your skills and experience',
  'why you\'ll love working here',
  'why you will love working here',
  'responsibilities',
  'requirements',
  'qualifications',
  'lý do để gia nhập',
  'mô tả công việc',
  'yêu cầu công việc',
  'yêu cầu ứng viên',
  'kỹ năng và kinh nghiệm',
  'kỹ năng & kinh nghiệm',
  'tại sao bạn sẽ yêu thích làm việc tại đây',
  'quyền lợi',
  'phúc lợi',
]);

function attrAny(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? '') : null;
}

function elementEnd(html, openIndex, tag, openLen, inner) {
  const afterInner = openIndex + openLen + inner.length;
  const closeMatch = new RegExp(`^</${tag}\\b[^>]*>`, 'i').exec(html.slice(afterInner));
  return closeMatch ? afterInner + closeMatch[0].length : afterInner;
}

function stripMatchingElements(html, pattern) {
  let out = '';
  let cursor = 0;
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(html); match; match = re.exec(html)) {
    if (match.index < cursor) continue;
    const tag = match[1].toLowerCase();
    const inner = innerOfElementAt(html, match.index);
    const end = elementEnd(html, match.index, tag, match[0].length, inner);
    out += `${html.slice(cursor, match.index)} `;
    cursor = end;
    re.lastIndex = end;
  }
  return out + html.slice(cursor);
}

function collectJobPostings(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) collectJobPostings(item, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const rawType = node['@type'];
  const types = Array.isArray(rawType) ? rawType : [rawType];
  if (types.some((item) => typeof item === 'string' && item.toLowerCase() === 'jobposting')) {
    out.push(node);
  }
  if (Array.isArray(node['@graph'])) collectJobPostings(node['@graph'], out);
}

function extractItviecWorkType(cleanedHtml, fallbackWorkType = null) {
  const withoutBody = stripMatchingElements(cleanedHtml, ITVIEC_DETAIL_CONTAINERS).replace(/<svg\b[\s\S]*?<\/svg>/gi, '');
  const found = new Set();
  for (const match of withoutBody.matchAll(/<(div|span|li|p)\b[^>]*>([^<]{1,40})<\/\1>/gi)) {
    const wt = workTypeOf(toText(match[2]));
    if (wt !== null) found.add(wt);
  }
  if (found.size === 1) return [...found][0];
  if (found.size > 1) return null;
  return fallbackWorkType;
}

function extractAnchoredItviecSections(cleanedHtml) {
  let scope = '';
  for (const pattern of ITVIEC_DETAIL_SCOPES) {
    const match = pattern.exec(cleanedHtml);
    if (match) {
      scope = innerOfElementAt(cleanedHtml, match.index);
      if (scope) break;
    }
  }
  if (!scope) return '';
  const headings = [...scope.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
  const blocks = [];
  const seen = new Set();
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i];
    const level = Number(heading[1]);
    const label = toText(heading[2]).replace(/:+\s*$/, '').toLowerCase();
    if (!ITVIEC_SECTION_HEADINGS.has(label)) continue;
    let end = scope.length;
    for (let j = i + 1; j < headings.length; j += 1) {
      if (Number(headings[j][1]) <= level) {
        end = headings[j].index;
        break;
      }
    }
    const text = htmlToText(scope.slice(heading.index, end));
    if (text && !seen.has(text)) {
      seen.add(text);
      blocks.push(text);
    }
  }
  return cleanDescription(blocks.join('\n\n'));
}

export function parseItviecJobPage(html, { finalUrl, expectedSourceId } = {}) {
  const sourceHtml = String(html ?? '');
  let urlIdentity = null;
  try {
    urlIdentity = identifyJobUrl(finalUrl);
  } catch {
    urlIdentity = null;
  }
  if (!urlIdentity || urlIdentity.source !== 'itviec' || (expectedSourceId && urlIdentity.sourceId !== expectedSourceId)) {
    return { ok: false, reason: 'wrong-page', description: null, workType: null };
  }
  for (const canonUrl of canonicalLinks(sourceHtml, finalUrl)) {
    try {
      const canonId = identifyJobUrl(canonUrl.toString());
      if (canonId.source === 'itviec' && expectedSourceId && canonId.sourceId !== expectedSourceId) {
        return { ok: false, reason: 'wrong-job', description: null, workType: null };
      }
    } catch {}
  }

  let ldDescription = '';
  let ldWorkType = null;
  for (const ldMatch of sourceHtml.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed;
    try {
      parsed = JSON.parse(ldMatch[1]);
    } catch {
      continue;
    }
    const postings = [];
    collectJobPostings(parsed, postings);
    for (const posting of postings) {
      if (typeof posting.url === 'string' && posting.url.trim()) {
        try {
          const postingId = identifyJobUrl(new URL(posting.url.trim(), finalUrl).toString());
          if (postingId.source === 'itviec' && expectedSourceId && postingId.sourceId !== expectedSourceId) {
            return { ok: false, reason: 'wrong-job', description: null, workType: null };
          }
        } catch {}
      }
      if (!ldDescription && typeof posting.description === 'string') {
        ldDescription = cleanDescription(greenhouseContentText(posting.description));
      }
      if (!ldWorkType && posting.jobLocationType) {
        const locTypes = Array.isArray(posting.jobLocationType) ? posting.jobLocationType : [posting.jobLocationType];
        if (locTypes.some((item) => typeof item === 'string' && item.toUpperCase() === 'TELECOMMUTE')) {
          ldWorkType = 'remote';
        }
      }
    }
  }

  let working = sourceHtml.replace(/<!--[\s\S]*?-->/g, ' ');
  working = stripMatchingElements(working, ITVIEC_STRIP_TAGS);
  working = stripMatchingElements(working, ITVIEC_STRIP_BLOCKS);

  const blocks = [];
  const seenBlocks = new Set();
  let cursor = 0;
  const containerPattern = new RegExp(ITVIEC_DETAIL_CONTAINERS.source, 'gi');
  for (const match of working.matchAll(containerPattern)) {
    if (match.index < cursor) continue;
    const tag = match[1].toLowerCase();
    const inner = innerOfElementAt(working, match.index);
    cursor = elementEnd(working, match.index, tag, match[0].length, inner);
    const text = htmlToText(inner);
    if (text && !seenBlocks.has(text)) {
      seenBlocks.add(text);
      blocks.push(text);
    }
  }
  let domDescription = cleanDescription(blocks.join('\n\n'));
  if (domDescription.length < MIN_ITVIEC_DESCRIPTION_CHARS) {
    const anchored = extractAnchoredItviecSections(working);
    if (anchored.length > domDescription.length) domDescription = anchored;
  }

  const description = domDescription.length >= MIN_ITVIEC_DESCRIPTION_CHARS
    ? domDescription
    : ldDescription.length >= MIN_ITVIEC_DESCRIPTION_CHARS
      ? ldDescription
      : '';
  if (!description) {
    return { ok: false, reason: 'no-description', description: null, workType: null };
  }
  const workType = extractItviecWorkType(working, ldWorkType);
  return { ok: true, reason: null, description, workType };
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

function recognizeItviecSearch(html) {
  const sourceHtml = String(html ?? '');
  const header = findByClass(sourceHtml, 'headline-total-jobs');
  const shown = header === null ? '' : toText(findByClass(header, 'text-it-red'));
  const totalText = header === null ? null : /^\s*([\d,.]+)/.exec(toText(header))?.[1] ?? null;
  const total = totalText === null ? null : Number(totalText.replace(/[,.]/g, ''));
  const noResultText = /The job you(?:'|&#39;|&apos;|’|&#x27;)re looking for doesn(?:'|&#39;|&apos;|’|&#x27;)t exist/i.test(sourceHtml);
  const parsedCards = itviecCards(sourceHtml);
  return { header, shown, total, noResultText, parsedCards };
}

export function parseItviecSearch(html, { keyword, finalUrl }) {
  const { header, shown, total, noResultText, parsedCards } = recognizeItviecSearch(html);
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
        const cleanHref = String(anchor.href ?? '').split(/[?#]/, 1)[0];
        if (!pattern.test(cleanHref) || seen.has(cleanHref)) continue;
        seen.add(cleanHref);
        let box = anchor;
        for (let step = 0; step < 6 && box.parentElement && (box.parentElement.innerText || '').length <= 1500; step += 1) box = box.parentElement;
        links.push({ href: clip(cleanHref, 2048), text: clip(anchor.innerText, 300), context: clip(box.innerText, 1500) });
        if (links.length >= ${MAX_EVIDENCE_LINKS}) break;
      }
      return JSON.stringify({ url: clip(location.href, 2048), title: clip(document.title, 500), links });
    })()`;
}

export function parseEvidence(text, { source = null } = {}) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  return sanitizeFallbackEvidence(doc, { source });
}

export function newSearchEntry(source, keyword, profileIds, url) {
  return { source, keyword, profileIds, url, finalUrl: null, status: 'skipped', total: null, cards: 0, complete: false, reason: null, evidenceFile: null, fallback: null, userCheck: false };
}

export const ROBOTS_ATTEMPTS = 3;
export const ROBOTS_RETRY_MS = 2000;

async function readRobotsWithRetry(host, fetchImpl, sleep) {
  let result = await readRobots(host, fetchImpl, { strict: true });
  for (let attempt = 1; attempt < ROBOTS_ATTEMPTS && result.error && result.transient === true; attempt += 1) {
    await sleep(ROBOTS_RETRY_MS);
    result = await readRobots(host, fetchImpl, { strict: true });
  }
  return result;
}

function sourceReason(entries) {
  return [...new Set(entries.map((entry) => entry.reason).filter(Boolean))].join(' ');
}

export function emptyItviecPagesResult(limit = ITVIEC_MAX_DETAIL_PAGES) {
  return {
    descriptionSource: 'detail-page',
    source: 'itviec',
    limit,
    opened: 0,
    saved: 0,
    failed: [],
    failures: [],
    deferred: 0,
    reason: null,
    stop: null,
    texts: new Map(),
    details: new Map(),
  };
}

export async function readItviecDetails({
  browser,
  robots = null,
  fetchImpl,
  candidates = [],
  onPage = async () => {},
  sleep,
  random = Math.random,
  now = Date.now,
  terms = VN_SOURCE_TERMS.itviec,
  headed = false,
  searchStatus = 'ok',
  hasPriorLoad = true,
}) {
  const result = emptyItviecPagesResult(ITVIEC_MAX_DETAIL_PAGES);
  const closeBrowser = () => {
    try {
      browser?.close();
    } catch {}
  };
  if (terms.readAllowed !== true) {
    closeBrowser();
    result.deferred = candidates.length;
    result.reason = `ITviec's terms (${terms.termsUrl}, checked ${terms.checkedAt}) do not allow automated reading, so cv-apply does not read ITviec job pages.`;
    return result;
  }
  if (searchStatus !== 'ok') {
    closeBrowser();
    result.deferred = candidates.length;
    result.reason = candidates.length > 0 ? 'ITviec search did not succeed, so no ITviec job pages were opened.' : null;
    return result;
  }
  if (headed !== true) {
    closeBrowser();
    result.deferred = candidates.length;
    result.reason = candidates.length > 0 ? "ITviec job pages are read only in a --headed session after passing ITviec's check." : null;
    return result;
  }
  const picked = candidates.slice(0, result.limit);
  result.deferred = Math.max(0, candidates.length - result.limit);
  if (picked.length === 0) {
    closeBrowser();
    return result;
  }
  let activeRobots = robots;
  if (!activeRobots) {
    const robotsResult = await readRobotsWithRetry(terms.host, fetchImpl, sleep);
    if (robotsResult.error) {
      closeBrowser();
      result.deferred += picked.length;
      result.reason = `robots.txt could not be checked, so ITviec job pages were not read: ${robotsResult.error}.`;
      return result;
    }
    activeRobots = robotsResult.robots;
  }
  if (activeRobots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
    closeBrowser();
    result.deferred += picked.length;
    result.reason = `${robotsUrlFor(terms.host)} asks for ${activeRobots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so ITviec job pages were not read.`;
    return result;
  }
  const started = now();
  let position = 0;
  let unreadable = 0;
  const leave = (reason) => {
    result.deferred += picked.length - position;
    if (reason) result.reason = reason;
  };
  try {
    for (; position < picked.length; position += 1) {
      const job = picked[position];
      const jobPath = pathAndQuery(job.url);
      if (!robotsAllows(activeRobots, jobPath)) {
        result.failed.push(job.id);
        result.failures.push({ jobId: job.id, url: job.url, reason: 'robots-disallowed' });
        try {
          await onPage({ job, url: job.url, text: null, detail: null, failure: 'robots-disallowed' });
        } catch {}
        continue;
      }
      const delay = (hasPriorLoad || result.opened > 0)
        ? Math.max(terms.minDelayMs + Math.floor(random() * terms.delaySpreadMs), activeRobots.crawlDelayMs)
        : 0;
      if (now() - started + delay + terms.settleMs > ITVIEC_DETAIL_BUDGET_MS) {
        leave(`the ${ITVIEC_DETAIL_BUDGET_MS / 1000} seconds cv-apply spends reading ITviec job pages per run were used up; the rest are read in a later run.`);
        break;
      }
      if (delay) await sleep(delay);
      await browser.open(job.url);
      result.opened += 1;
      await browser.wait(terms.settleMs);
      let title = browser.title();
      let html = browser.bodyHtml();
      for (let check = 1; check < WALL_CHECKS && looksLikeAutoCheck({ title, html }); check += 1) {
        await browser.wait(WALL_WAIT_MS);
        title = browser.title();
        html = browser.bodyHtml();
      }
      const finalUrl = browser.url();
      const safeUrl = safeJobUrl(job.url, { expectedSource: 'itviec' });
      const safeId = safeJobId(job.id);
      const wall = classifyVnWall({ source: 'itviec', url: finalUrl, title, html, kind: 'detail' });
      if (wall) {
        result.stop = { state: wall.state, reason: wall.reason, url: safeUrl, userCheck: wall.userCheck };
        leave(null);
        break;
      }
      const finalPath = pathAndQuery(finalUrl);
      if (!robotsAllows(activeRobots, finalPath)) {
        result.failed.push(safeId);
        result.failures.push({ jobId: safeId, url: safeUrl, reason: 'robots-disallowed' });
        try {
          await onPage({ job, url: safeUrl, text: null, detail: null, failure: 'robots-disallowed' });
        } catch {}
        continue;
      }
      const parsed = parseItviecJobPage(html, { finalUrl, expectedSourceId: job.sourceId });
      const page = parsed.ok
        ? { job, url: safeUrl, text: parsed.description, detail: parsed.workType ? { workType: parsed.workType, workTypeOrigin: 'page' } : null, failure: null }
        : { job, url: safeUrl, text: null, detail: null, failure: parsed.reason };
      try {
        await onPage(page);
      } catch (err) {
        leave(`jobs.json was not updated with ITviec job page ${safeUrl ?? 'the job'}: ${safeErrorText(err)}; the rest are read in a later run.`);
        break;
      }
      if (!parsed.ok) {
        result.failed.push(safeId);
        result.failures.push({ jobId: safeId, url: safeUrl, reason: parsed.reason });
        unreadable += 1;
        if (unreadable >= ITVIEC_UNREADABLE_IN_A_ROW) {
          position += 1;
          leave(`${ITVIEC_UNREADABLE_IN_A_ROW} ITviec job pages in a row showed no job description cv-apply could read (the last was ${safeUrl ?? 'the last job'}), so ITviec's job page may have changed; the rest are read in a later run.`);
          break;
        }
        continue;
      }
      unreadable = 0;
      result.texts.set(job.id, parsed.description);
      if (parsed.workType) result.details.set(job.id, { workType: parsed.workType, workTypeOrigin: 'page' });
      result.saved += 1;
    }
  } catch (err) {
    leave(`Reading ITviec job pages stopped: ${safeErrorText(err)}; the rest are read in a later run.`);
  } finally {
    closeBrowser();
  }
  return result;
}

export async function readVnSource({ source, profiles, summary, found, browser = null, createBrowser = null, browserReady, browserReason, fetchImpl, sleep, now = Date.now, random = Math.random, home, runBase, terms = VN_SOURCE_TERMS[source], pages = 1, keepOpen = false, onState = null }) {
  const label = SOURCES[source].label;
  const maxSearchPages = source === 'itviec' ? Math.min(Math.max(1, Number(pages) || 1), ITVIEC_MAX_SEARCH_PAGES_PER_KEYWORD) : 1;
  const reportState = (state) => {
    if (typeof onState === 'function') onState(state);
  };
  if (terms.readAllowed !== true) {
    reportState({ robots: null, searchStatus: 'skipped', hadLoad: false, retainedBrowser: null });
    return { status: 'skipped', reason: `${label}'s terms (${terms.termsUrl}, checked ${terms.checkedAt}) do not allow automated reading, so cv-apply does not read it.` };
  }
  if (browserReady !== true) {
    reportState({ robots: null, searchStatus: 'skipped', hadLoad: false, retainedBrowser: null });
    return { status: 'skipped', reason: browserReason };
  }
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
  if (entries.length === 0) {
    reportState({ robots: null, searchStatus: 'skipped', hadLoad: false, retainedBrowser: null });
    return { status: 'skipped', reason: `No non-empty search keywords were available for ${label}.` };
  }
  const robotsResult = await readRobotsWithRetry(terms.host, fetchImpl, sleep);
  if (robotsResult.error) {
    const reason = source === 'topdev' && robotsResult.transient === true
      ? 'TopDev could not be reached from this network after 3 tries, so TopDev was skipped for this run. Try again later or paste a TopDev job link and description to add it by hand.'
      : `robots.txt could not be checked, so ${label} was not read: ${robotsResult.error}.`;
    for (const entry of entries) { entry.status = 'error'; entry.reason = reason; }
    reportState({ robots: null, searchStatus: 'error', hadLoad: false, retainedBrowser: null });
    return { status: 'error', reason };
  }
  const robots = robotsResult.robots;
  if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
    const reason = `${robotsUrlFor(terms.host)} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so ${label} was not read.`;
    for (const entry of entries) { entry.status = 'skipped'; entry.reason = reason; }
    reportState({ robots, searchStatus: 'skipped', hadLoad: false, retainedBrowser: null });
    return { status: 'skipped', reason };
  }
  const activeBrowser = browser ?? (typeof createBrowser === 'function' ? createBrowser() : null);
  if (!activeBrowser) throw new Error(`No browser controller was provided for ${source}.`);
  try { activeBrowser.close(); } catch {}
  const started = now();
  let loads = 0;
  let stopReason = null;
  let keepBrowserOpen = false;
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (stopReason) { entry.status = 'skipped'; entry.reason = stopReason; continue; }
      if (loads >= terms.maxPagesPerRun) {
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
        await activeBrowser.open(entry.url);
        loads += 1;
        await activeBrowser.wait(terms.settleMs);
        let title = activeBrowser.title();
        let html = activeBrowser.bodyHtml();
        for (let check = 1; check < WALL_CHECKS && looksLikeAutoCheck({ title, html }); check += 1) {
          await activeBrowser.wait(WALL_WAIT_MS);
          title = activeBrowser.title();
          html = activeBrowser.bodyHtml();
        }
        const finalUrl = activeBrowser.url();
        const wall = classifyVnWall({ source, url: finalUrl, title, html, kind: 'search' });
        if (wall) {
          entry.status = 'blocked';
          entry.finalUrl = null;
          entry.reason = wall.reason;
          entry.userCheck = wall.userCheck;
          for (const pending of entries.slice(index + 1)) { pending.status = 'skipped'; pending.reason = `cv-apply stopped reading ${label} after it showed a check or block page.`; }
          reportState({ robots, searchStatus: 'blocked', hadLoad: loads > 0, retainedBrowser: null });
          return { status: 'blocked', state: wall.state, reason: wall.reason };
        }
        const finalPath = pathAndQuery(finalUrl);
        if (!robotsAllows(robots, finalPath)) {
          entry.status = 'error';
          entry.finalUrl = null;
          entry.reason = `${label} moved the search to a page that ${robotsUrlFor(terms.host)} does not allow, so the page was not used.`;
          continue;
        }
        entry.finalUrl = safeSearchUrl(finalUrl, { source });
        const parsed = source === 'itviec' ? parseItviecSearch(html, { keyword: entry.keyword, finalUrl }) : parseTopdevSearch(html, { keyword: entry.keyword, finalUrl });
        entry.total = parsed.total;
        entry.cards = parsed.cards.length;
        if (parsed.state === 'ok' || parsed.state === 'empty') {
          entry.status = parsed.state;
          let combinedCards = parsed.cards;
          let totalInvalid = parsed.invalid;
          let page2Note = null;
          for (const card of parsed.cards) for (const profileId of entry.profileIds) found.push({ profileId, card });
          if (source === 'itviec' && maxSearchPages >= 2 && parsed.state === 'ok' && parsed.total !== null && parsed.total > parsed.cards.length) {
            const page2Url = searchUrlFor(source, entry.keyword, 2);
            const page2Path = pathAndQuery(page2Url);
            const delay2 = Math.max(terms.minDelayMs + Math.floor(random() * terms.delaySpreadMs), robots.crawlDelayMs);
            if (loads >= terms.maxPagesPerRun) {
              page2Note = `the limit of ${terms.maxPagesPerRun} ${label} pages per run was reached.`;
            } else if (now() - started + delay2 > terms.budgetMs) {
              page2Note = `the ${terms.budgetMs / 1000} seconds cv-apply spends on ${label} per run were used up.`;
            } else if (!robotsAllows(robots, page2Path)) {
              page2Note = `${robotsUrlFor(terms.host)} does not allow reading ${page2Path}.`;
            } else {
              await sleep(delay2);
              await activeBrowser.open(page2Url);
              loads += 1;
              await activeBrowser.wait(terms.settleMs);
              let title2 = activeBrowser.title();
              let html2 = activeBrowser.bodyHtml();
              for (let check = 1; check < WALL_CHECKS && looksLikeAutoCheck({ title: title2, html: html2 }); check += 1) {
                await activeBrowser.wait(WALL_WAIT_MS);
                title2 = activeBrowser.title();
                html2 = activeBrowser.bodyHtml();
              }
              const finalUrl2 = activeBrowser.url();
              const wall2 = classifyVnWall({ source, url: finalUrl2, title: title2, html: html2, kind: 'search' });
              if (wall2) {
                entry.status = 'blocked';
                entry.finalUrl = null;
                entry.reason = wall2.reason;
                entry.userCheck = wall2.userCheck;
                for (const pending of entries.slice(index + 1)) {
                  pending.status = 'skipped';
                  pending.reason = `cv-apply stopped reading ${label} after it showed a check or block page.`;
                }
                reportState({ robots, searchStatus: 'blocked', hadLoad: loads > 0, retainedBrowser: null });
                return { status: 'blocked', state: wall2.state, reason: wall2.reason };
              }
              const finalPath2 = pathAndQuery(finalUrl2);
              if (!robotsAllows(robots, finalPath2)) {
                page2Note = `${label} moved page 2 to a page that ${robotsUrlFor(terms.host)} does not allow, so page 2 was not used.`;
              } else {
                const parsed2 = parseItviecSearch(html2, { keyword: entry.keyword, finalUrl: finalUrl2 });
                if (parsed2.state === 'ok') {
                  const seen1 = new Set(combinedCards.map((card) => card.id));
                  combinedCards = dedupe([...combinedCards, ...parsed2.cards]);
                  totalInvalid += parsed2.invalid;
                  for (const card of combinedCards) {
                    if (!seen1.has(card.id)) {
                      for (const profileId of entry.profileIds) found.push({ profileId, card });
                    }
                  }
                  if (parsed2.total !== null) entry.total = parsed2.total;
                } else if (parsed2.state === 'unrecognised') {
                  page2Note = `page 2 of ${label} could not be read.`;
                }
              }
            }
          }
          entry.cards = combinedCards.length;
          entry.complete = parsed.state === 'empty' || (entry.total === combinedCards.length && totalInvalid === 0);
          if (totalInvalid > 0) entry.reason = `${totalInvalid} of the cards on this page could not be read.`;
          else if (page2Note) entry.reason = `the page lists ${combinedCards.length} of ${entry.total} jobs; ${page2Note}`;
          else if (!entry.complete) {
            entry.reason = maxSearchPages >= 2
              ? `the pages list ${combinedCards.length} of ${entry.total} jobs; at most ${maxSearchPages} pages per keyword are read.`
              : `the page lists ${combinedCards.length} of ${entry.total} jobs; only the first page is read.`;
          }
          continue;
        }
        entry.status = 'unrecognised';
        let evidenceSaved = false;
        if (parsed.searchKept) {
          try {
            const evidence = parseEvidence(await activeBrowser.evaluate(evidenceScript(source)), { source });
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
        const rawMessage = error instanceof Error ? error.message : String(error);
        const isConnectionDrop = /ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_CONNECTION_REFUSED|timed out/i.test(rawMessage);
        entry.status = 'error';
        if (source === 'topdev' && isConnectionDrop) {
          entry.reason = 'TopDev closed the connection or could not be reached from this network, so TopDev was skipped for this run. Try again later or paste a TopDev job link and description to add it by hand.';
          stopReason = entry.reason;
        } else {
          const detail = safeBrowserErrorDetail(rawMessage);
          entry.reason = detail ? `${label} could not be read (${detail}).` : `${label} could not be read because of a browser error.`;
          stopReason = `cv-apply stopped reading ${label} after a browser error.`;
        }
        for (const pending of entries.slice(index + 1)) { pending.status = 'skipped'; pending.reason = stopReason; }
      }
    }
    const used = entries.filter((entry) => entry.status === 'ok' || entry.status === 'empty');
    if (entries.some((entry) => entry.status === 'error') && used.length === 0) {
      reportState({ robots, searchStatus: 'error', hadLoad: loads > 0, retainedBrowser: null });
      return { status: 'error', reason: sourceReason(entries) };
    }
    if (used.length === 0 && entries.some((entry) => entry.status === 'unrecognised')) {
      reportState({ robots, searchStatus: 'error', hadLoad: loads > 0, retainedBrowser: null });
      return { status: 'error', layout: true, reason: `none of the ${label} result pages could be used.` };
    }
    if (used.length === 0) {
      reportState({ robots, searchStatus: 'skipped', hadLoad: loads > 0, retainedBrowser: null });
      return { status: 'skipped', reason: sourceReason(entries) || null };
    }
    const complete = used.length === entries.length && entries.every((entry) => entry.complete);
    keepBrowserOpen = keepOpen === true && source === 'itviec';
    reportState({ robots, searchStatus: 'ok', hadLoad: loads > 0, retainedBrowser: keepBrowserOpen ? activeBrowser : null });
    return { status: 'ok', complete, reason: complete ? null : 'not every search was read completely, so none of its jobs were closed as unseen.', closeScope: complete ? { profileIds: profiles.map((profile) => profile.id) } : undefined };
  } finally {
    if (!keepBrowserOpen) {
      try { activeBrowser.close(); } catch {}
    }
  }
}

export function vnSources({ activeSources, profiles, summary, createBrowser, browserReady, browserReason, fetchImpl, sleep, now, random, home, runBase, pages = 1, headed = false }) {
  if (!Array.isArray(activeSources)) throw new Error('activeSources array is required for vnSources.');
  if (activeSources.length > 0 && typeof createBrowser !== 'function') throw new Error('createBrowser function is required for vnSources.');
  const active = [...activeSources];
  if (headed === true) {
    active.sort((a, b) => (a.source === 'itviec' ? 1 : 0) - (b.source === 'itviec' ? 1 : 0));
  }
  return active.map(({ source }) => {
    const isItviec = source === 'itviec';
    const itviecState = isItviec ? { robots: null, searchStatus: 'skipped', hadLoad: false, retainedBrowser: null } : null;
    const read = (found) => readVnSource({
      source,
      profiles,
      summary,
      found,
      createBrowser: () => createBrowser(source),
      browserReady,
      browserReason,
      fetchImpl,
      sleep,
      now,
      random,
      home,
      runBase,
      pages: isItviec ? pages : 1,
      keepOpen: isItviec && headed === true,
      onState: isItviec ? (state) => Object.assign(itviecState, state) : null,
    });
    if (!isItviec) return { source, read };
    return {
      source,
      read,
      describe: (candidates, { onPage } = {}) => {
        const retained = itviecState.retainedBrowser;
        itviecState.retainedBrowser = null;
        return readItviecDetails({
          browser: retained,
          robots: itviecState.robots,
          fetchImpl,
          candidates,
          onPage,
          sleep,
          random,
          now,
          headed: headed === true,
          searchStatus: itviecState.searchStatus,
          hasPriorLoad: itviecState.hadLoad,
        });
      },
      cleanup: () => {
        const retained = itviecState.retainedBrowser;
        itviecState.retainedBrowser = null;
        if (retained) {
          try { retained.close(); } catch {}
        }
      },
    };
  });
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
  const evidenceRel = typeof entry?.evidenceFile === 'string' ? entry.evidenceFile : run.searches[index]?.evidenceFile;
  if (typeof evidenceRel === 'string' && evidenceRel.startsWith('runs/fallback/')) {
    const base = evidenceRel.slice('runs/fallback/'.length);
    if (base && !base.includes('/') && !base.includes('\\') && base !== '.' && base !== '..') {
      rmSync(join(home, 'runs', 'fallback', base), { force: true });
    }
  }
  run.searches[index].fallback = { addedAt: now, jobs: cards.length };
  run.searches[index].evidenceFile = null;
  writeFileSync(runPath, `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
  pruneFallbackEvidence(home, { keepRunId: runId, now });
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

export const FALLBACK_EVIDENCE_RETENTION_DAYS = 1;

export function pruneFallbackEvidence(home, { keepRunId = null, now = new Date().toISOString(), maxAgeMs = FALLBACK_EVIDENCE_RETENTION_DAYS * 24 * 60 * 60 * 1000 } = {}) {
  const fallbackDir = join(home, 'runs', 'fallback');
  if (!existsSync(fallbackDir)) return { removed: [], warnings: [] };

  const runsDir = join(home, 'runs');
  let targetRunId = typeof keepRunId === 'string' && keepRunId ? keepRunId : null;
  if (!targetRunId && existsSync(runsDir)) {
    const ids = readdirSync(runsDir)
      .map((name) => /^((\d{8}T\d{6}Z)(?:-(\d{1,2}))?)\.json$/.exec(name))
      .filter(Boolean);
    ids.sort((a, b) => a[2].localeCompare(b[2]) || Number(a[3] ?? 1) - Number(b[3] ?? 1));
    targetRunId = ids.at(-1)?.[1] ?? null;
  }

  let run = null;
  if (targetRunId) {
    const runPath = join(runsDir, `${targetRunId}.json`);
    if (existsSync(runPath)) {
      try {
        run = JSON.parse(readFileSync(runPath, 'utf8'));
      } catch {
        run = null;
      }
    }
  }

  const keepFiles = new Set();
  if (run && Array.isArray(run.searches)) {
    for (const item of run.searches) {
      if (
        item
        && item.status === 'unrecognised'
        && item.fallback === null
        && typeof item.evidenceFile === 'string'
        && item.evidenceFile.startsWith('runs/fallback/')
      ) {
        const base = item.evidenceFile.slice('runs/fallback/'.length);
        if (base && !base.includes('/') && !base.includes('\\') && base !== '.' && base !== '..') {
          keepFiles.add(base);
        }
      }
    }
  }

  const runTsMs = Date.parse(run?.finishedAt ?? run?.startedAt ?? '');
  const nowMs = Date.parse(now);
  const removed = [];
  const warnings = [];

  for (const dirent of readdirSync(fallbackDir, { withFileTypes: true })) {
    if (!dirent.isFile()) continue;
    const filePath = join(fallbackDir, dirent.name);
    if (!keepFiles.has(dirent.name)) {
      try {
        rmSync(filePath, { force: true });
        removed.push(dirent.name);
      } catch (err) {
        warnings.push(`Could not remove runs/fallback/${dirent.name}: ${err.message}`);
      }
      continue;
    }

    let baseMs = runTsMs;
    if (Number.isNaN(baseMs)) {
      try {
        baseMs = statSync(filePath).mtimeMs;
      } catch {
        baseMs = Number.NaN;
      }
    }
    if (!Number.isNaN(nowMs) && !Number.isNaN(baseMs) && nowMs - baseMs > maxAgeMs) {
      try {
        rmSync(filePath, { force: true });
        removed.push(dirent.name);
      } catch (err) {
        warnings.push(`Could not remove runs/fallback/${dirent.name}: ${err.message}`);
      }
    }
  }

  return { removed, warnings };
}
