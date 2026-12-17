import { titleMatches } from './ats.mjs';
import { acceptsBoardDescription, htmlToText } from './descriptions.mjs';
import { decodeEntities, innerOfElementAt, normalizeWorkType, toText } from './jobs.mjs';
import { normalizeCompanyName } from './settings.mjs';
import { identifyJobUrl } from './sources.mjs';

export const DETAIL_SETTLE_MS = 2500;
export const DETAIL_MIN_DELAY_MS = 8000;
export const DETAIL_DELAY_SPREAD_MS = 7000;
export const DETAIL_BUDGET_MS = 300000;
export const UNREADABLE_IN_A_ROW = 2;
export const MAX_APPLY_URL = 2000;
export const MAX_DETAIL_HTML = 400000;
export const DETAIL_FAILURE_REASONS = ['no-read', 'wrong-page', 'wrong-job', 'no-description'];
const JOB_ID = /^\d{6,20}$/;
const ABOUT_HEADING = /<h2\b[^>]*>\s*About the job\s*<\/h2>/i;
const TEXT_BOX = /<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*\bdata-testid="expandable-text-box"[^>]*>/gi;
const TOP_CARD = /<section\b[^>]*\baria-label="Primary content"[^>]*>/i;
const PAGE_JOB_KEY = /\bcomponentkey="JobDetails[A-Za-z_]*_(\d{6,20})"/g;
const NEXT_SECTION = /\bcomponentkey="JobDetails/;
const EASY_APPLY = /<(?:button|a)\b[^>]*\baria-label="\s*Easy Apply\b[^"]*"/i;
const APPLY_CONTROL = /<(button|a)\b[^>]*\baria-label="\s*Apply\b[^"]*"[^>]*>/i;
const HREF = /\bhref="([^"]*)"/i;
const BUTTON = /<button\b[^>]*>[\s\S]*?<\/button>/gi;
const REDIRECT_PATH = /^\/redir\/redirect\/?$/;
const BADGE_TAGS = ['a', 'button', 'li'];
const BADGE_SKIP_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const BADGE_SKIP_SELECTOR = `${BADGE_SKIP_TAGS.join(', ')}, [role="heading"]`;
const BADGE_EXCLUDED_LABEL = /^\s*(?:Company,|Easy Apply\b|Apply\b|Save\b|More options\b)/i;
const BADGE_EXCLUDED_HREF = /\/(?:company|jobs|in|school|redir)\//i;
const WORK_TYPE_EXACT = /^(?:remote|hybrid|on-site|onsite)$/i;
const BADGE_OR_HEADING_OPEN = new RegExp(`<(?:(${BADGE_SKIP_TAGS.join('|')}|${BADGE_TAGS.join('|')})\\b[^>]*>|([a-zA-Z][a-zA-Z0-9-]*)\\b[^>]*\\brole\\s*=\\s*(?:"heading"|'heading'|heading\\b)[^>]*>)`, 'gi');
const BADGE_SKIP_INNER = new RegExp(`<(?:${BADGE_SKIP_TAGS.join('|')})\\b[^>]*>|<[a-zA-Z][a-zA-Z0-9-]*\\b[^>]*\\brole\\s*=\\s*(?:"heading"|'heading'|heading\\b)[^>]*>`, 'i');
const NON_BADGE_BLOCKS = /<!--[\s\S]*?-->|<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/gi;

export const TOP_CARD_BADGE_SOURCE = String.raw`const collectTopCardBadges = (root, clipText) => {
  if (!root) return [];
  const badgeSelector = ${JSON.stringify(BADGE_TAGS.join(', '))};
  const skipSelector = ${JSON.stringify(BADGE_SKIP_SELECTOR)};
  const excludedLabel = ${BADGE_EXCLUDED_LABEL.toString()};
  const excludedHref = ${BADGE_EXCLUDED_HREF.toString()};
  const workTypeExact = ${WORK_TYPE_EXACT.toString()};
  const found = [];
  for (const element of root.querySelectorAll(badgeSelector)) {
    if (element.closest(skipSelector) || element.querySelector(skipSelector)) continue;
    const tag = element.tagName.toLowerCase();
    const label = element.getAttribute('aria-label') || '';
    const href = element.getAttribute('href') || '';
    if ((tag === 'a' || tag === 'button') && (excludedLabel.test(label) || excludedHref.test(href))) continue;
    const container = element.closest(badgeSelector);
    if (container && container !== element) continue;
    if (found.some((prev) => prev.contains(element))) continue;
    const probe = element.cloneNode(true);
    probe.querySelectorAll('svg, style, script, noscript, template').forEach((node) => node.remove());
    if (!workTypeExact.test(clipText(probe.textContent, 40))) continue;
    found.push(element);
    if (found.length >= 8) break;
  }
  return found;
};`;
export const DETAIL_BUDGET_REASON = `the ${DETAIL_BUDGET_MS / 1000} seconds cv-apply spends reading LinkedIn job pages per run were used up; the rest are read in a later run.`;

export const DETAIL_FINDER_SOURCE = String.raw`const top = document.querySelector('section[aria-label="Primary content"]');
  const heading = Array.from(document.querySelectorAll('h2')).find((element) => element.textContent.replace(/\s+/g, ' ').trim() === 'About the job');
  const boxes = Array.from(document.querySelectorAll('[data-testid="expandable-text-box"]'));
  const box = heading ? boxes.find((element) => heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) : boxes[0];`;

export const DETAIL_READ_SCRIPT = String.raw`(() => {
  const max = ${MAX_DETAIL_HTML};
  ${DETAIL_FINDER_SOURCE}
  const parts = [];
  if (top) parts.push(top.outerHTML);
  if (heading) parts.push('<h2>About the job</h2>');
  if (box) parts.push(box.outerHTML);
  return JSON.stringify({ url: location.href, html: parts.join('\n').slice(0, max) });
})()`;

function isLinkedInHost(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  return host === 'linkedin.com' || host.endsWith('.linkedin.com');
}

export function externalApplyUrl(raw) {
  const text = decodeEntities(String(raw ?? '')).trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(text, 'https://www.linkedin.com');
  } catch {
    return null;
  }
  if (isLinkedInHost(url.hostname)) {
    if (!REDIRECT_PATH.test(url.pathname)) return null;
    const target = url.searchParams.get('url');
    if (!target) return null;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
  }
  if (url.protocol !== 'https:' || url.username || url.password || isLinkedInHost(url.hostname)) return null;
  const value = url.toString();
  return value.length <= MAX_APPLY_URL ? value : null;
}

export function detailPageUrl(sourceId) {
  return `https://www.linkedin.com/jobs/view/${sourceId}/`;
}

function readDescription(html, from) {
  const box = [...html.matchAll(TEXT_BOX)].find((match) => match.index >= from);
  if (!box) return { start: null, text: null };
  const rest = html.slice(box.index);
  const end = rest.search(NEXT_SECTION);
  const scoped = end > 0 ? rest.slice(0, end) : rest;
  const text = htmlToText(innerOfElementAt(scoped, 0).replace(BUTTON, ' '));
  return { start: box.index, text: text || null };
}

function extractTopCardWorkType(primaryHtml) {
  if (!primaryHtml) return { workType: null, workTypeConflict: false };
  const cleaned = primaryHtml.replace(NON_BADGE_BLOCKS, ' ');
  const found = new Set();
  BADGE_OR_HEADING_OPEN.lastIndex = 0;
  for (let match = BADGE_OR_HEADING_OPEN.exec(cleaned); match; match = BADGE_OR_HEADING_OPEN.exec(cleaned)) {
    const openTag = match[0];
    const tag = (match[1] || match[2]).toLowerCase();
    const inner = innerOfElementAt(cleaned, match.index);
    const closeEnd = openTag.endsWith('/>') ? match.index + openTag.length : Math.min(cleaned.length, match.index + openTag.length + inner.length + tag.length + 3);
    BADGE_OR_HEADING_OPEN.lastIndex = closeEnd;
    if (match[2] || !BADGE_TAGS.includes(tag)) continue;
    const labelMatch = /\baria-label="([^"]*)"/i.exec(openTag);
    const hrefMatch = /\bhref="([^"]*)"/i.exec(openTag);
    const label = labelMatch ? decodeEntities(labelMatch[1]) : '';
    const href = hrefMatch ? decodeEntities(hrefMatch[1]) : '';
    if ((tag === 'a' || tag === 'button') && (BADGE_EXCLUDED_LABEL.test(label) || BADGE_EXCLUDED_HREF.test(href))) continue;
    if (BADGE_SKIP_INNER.test(inner)) continue;
    const wt = normalizeWorkType(toText(inner));
    if (wt !== null) found.add(wt);
  }
  if (found.size > 1) return { workType: null, workTypeConflict: true };
  if (found.size === 1) return { workType: [...found][0], workTypeConflict: false };
  return { workType: null, workTypeConflict: false };
}

export function parseJobPage(html, jobId) {
  const source = String(html ?? '');
  const ids = [...source.matchAll(PAGE_JOB_KEY)].map((match) => match[1]);
  const jobShown = ids.length === 0 ? null : ids.includes(String(jobId));
  const heading = ABOUT_HEADING.exec(source);
  const description = readDescription(source, heading ? heading.index : 0);
  const end = heading ? heading.index : description.start ?? source.length;
  const card = TOP_CARD.exec(source);
  const top = source.slice(card && card.index < end ? card.index : 0, end);
  let easyApply = null;
  let applyUrl = null;
  if (EASY_APPLY.test(top)) {
    easyApply = true;
  } else {
    const control = APPLY_CONTROL.exec(top);
    if (control) {
      easyApply = false;
      const href = control[1].toLowerCase() === 'a' ? HREF.exec(control[0]) : null;
      applyUrl = href ? externalApplyUrl(href[1]) : null;
    }
  }
  const primaryHtml = card && card.index < end && jobShown !== false ? innerOfElementAt(source, card.index) : '';
  const { workType, workTypeConflict } = extractTopCardWorkType(primaryHtml);
  return { jobShown, description: description.text, easyApply, applyUrl, workType, workTypeConflict };
}

function acceptsWorkType(profile, workType) {
  const wanted = Array.isArray(profile.search.workTypes) ? profile.search.workTypes : [];
  return workType === null || wanted.length === 0 || wanted.includes(workType);
}

export function pickDetailJobs(candidates, { profiles, blocklist = [], limit }) {
  if (!Number.isInteger(limit) || limit < 0) return { jobs: [], deferred: 0 };
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const text = (value) => (typeof value === 'string' ? value : '');
  const eligible = candidates
    .filter((job) => JOB_ID.test(String(job.sourceId ?? '')))
    .filter((job) => !(job.normalizedCompany && blocked.has(job.normalizedCompany)))
    .filter((job) => profiles.some((profile) => (job.profileIds ?? []).includes(profile.id) && profile.search.keywords.some((keyword) => titleMatches(job.title, keyword)) && acceptsWorkType(profile, job.workType ?? null)))
    .sort((a, b) => {
      const fa = text(a.descriptionFailedAt);
      const fb = text(b.descriptionFailedAt);
      if ((fa === '') !== (fb === '')) return fa === '' ? -1 : 1;
      if (fa !== fb) return fa.localeCompare(fb);
      const pa = text(a.postedAt);
      const pb = text(b.postedAt);
      if ((pa === '') !== (pb === '')) return pa === '' ? 1 : -1;
      return pb.localeCompare(pa) || text(b.firstSeenAt).localeCompare(text(a.firstSeenAt)) || a.id.localeCompare(b.id);
    });
  return { jobs: eligible.slice(0, limit), deferred: Math.max(0, eligible.length - limit) };
}

export function detailCandidates(jobs) {
  return jobs
    .filter((job) => job && job.source === 'linkedin' && job.status === 'new' && acceptsBoardDescription(job, 'detail-page') && !job.descriptionFile)
    .map((job) => ({
      id: job.id,
      sourceId: job.sourceId,
      title: job.title,
      workType: job.workType ?? null,
      normalizedCompany: job.normalizedCompany ?? null,
      postedAt: job.postedAt ?? null,
      firstSeenAt: job.firstSeenAt ?? null,
      descriptionFailedAt: job.descriptionFailedAt ?? null,
      profileIds: Array.isArray(job.profileIds) ? [...job.profileIds] : [],
    }));
}

export function emptyDetailResult(limit) {
  return { descriptionSource: 'detail-page', limit, texts: new Map(), details: new Map(), failed: [], failures: [], deferred: 0, opened: 0, reason: null, stop: null };
}

export function jobIdOfUrl(url) {
  try {
    const found = identifyJobUrl(url);
    return found.source === 'linkedin' ? found.sourceId : null;
  } catch {
    return null;
  }
}

function parseDetailRead(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return value && typeof value === 'object' && typeof value.html === 'string' ? value : null;
}

function readPageOutcome(job, check, read) {
  if (read === null) return { failure: 'no-read' };
  if (jobIdOfUrl(check.url) !== job.sourceId) return { failure: 'wrong-page' };
  const parsed = parseJobPage(read.html, job.sourceId);
  if (parsed.jobShown === false) return { failure: 'wrong-job' };
  if (parsed.description === null) return { failure: 'no-description' };
  return { failure: null, parsed };
}

export async function readDetailPages({ picked, limit, openPage, onPage = async () => {}, isBrowserError = () => false, sleep, random = Math.random, now = Date.now }) {
  const result = emptyDetailResult(limit);
  result.deferred = picked.deferred;
  if (picked.jobs.length === 0) return result;
  const started = now();
  let position = 0;
  let unreadable = 0;
  const leave = (reason) => {
    result.deferred += picked.jobs.length - position;
    if (reason) result.reason = reason;
  };
  try {
    for (; position < picked.jobs.length; position += 1) {
      const job = picked.jobs[position];
      const delay = DETAIL_MIN_DELAY_MS + Math.floor(random() * DETAIL_DELAY_SPREAD_MS);
      if (now() - started + delay + DETAIL_SETTLE_MS > DETAIL_BUDGET_MS) {
        leave(DETAIL_BUDGET_REASON);
        break;
      }
      await sleep(delay);
      const url = detailPageUrl(job.sourceId);
      result.opened += 1;
      const { check, read } = await openPage(url);
      if (check.state !== 'ok') {
        result.stop = { state: check.state, reason: check.reason, url };
        leave(null);
        break;
      }
      const outcome = readPageOutcome(job, check, read);
      const page =
        outcome.failure === null
          ? {
              job,
              url,
              text: outcome.parsed.description,
              detail: {
                easyApply: outcome.parsed.easyApply,
                applyUrl: outcome.parsed.applyUrl,
                workType: outcome.parsed.workType,
                workTypeConflict: outcome.parsed.workTypeConflict,
              },
              failure: null,
            }
          : { job, url, text: null, detail: null, failure: outcome.failure };
      try {
        await onPage(page);
      } catch (err) {
        leave(`jobs.json was not updated with LinkedIn job page ${url}: ${err instanceof Error ? err.message : String(err)}; the rest are read in a later run.`);
        break;
      }
      if (page.failure !== null) {
        result.failed.push(job.id);
        result.failures.push({ jobId: job.id, url, reason: page.failure });
        unreadable += 1;
        if (unreadable >= UNREADABLE_IN_A_ROW) {
          position += 1;
          leave(`${UNREADABLE_IN_A_ROW} LinkedIn job pages in a row showed no job description cv-apply could read (the last was ${url}), so LinkedIn's job page may have changed; the rest are read in a later run.`);
          break;
        }
        continue;
      }
      unreadable = 0;
      result.texts.set(job.id, page.text);
      result.details.set(job.id, page.detail);
    }
  } catch (err) {
    if (!isBrowserError(err)) throw err;
    leave(`Reading LinkedIn job pages stopped: ${err.message}; the rest are read in a later run.`);
  }
  return result;
}

export async function readLinkedInDetails({ browser, guard, isBrowserError = () => false, candidates, profiles, blocklist = [], limit, onPage = async () => {}, sleep, random = Math.random, now = Date.now }) {
  const picked = pickDetailJobs(candidates, { profiles, blocklist, limit });
  let opened = false;
  const openPage = (url) => {
    opened = true;
    browser.open(url);
    let check = guard(browser);
    if (check.state === 'ok') {
      browser.wait(DETAIL_SETTLE_MS);
      check = guard(browser);
    }
    let read = null;
    if (check.state === 'ok') {
      read = parseDetailRead(browser.evaluate(DETAIL_READ_SCRIPT));
      check = guard(browser);
    }
    return { check, read };
  };
  try {
    return await readDetailPages({ picked, limit, openPage, onPage, isBrowserError, sleep, random, now });
  } finally {
    if (opened) {
      try {
        browser.close();
      } catch {}
    }
  }
}
