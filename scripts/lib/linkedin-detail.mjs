import { keywordText, titleMatches } from './ats.mjs';
import { REPOST_WINDOW_DAYS, companyTitleKey, createDuplicateIndex } from './dedupe.mjs';
import { acceptsBoardDescription, htmlToText } from './descriptions.mjs';
import { evaluateExcludedLevels, evaluateWorkTypeLimit, normalizeFirmLimits } from './firm-limits.mjs';
import { appliedJobIds, decodeEntities, innerOfElementAt, normalizeWorkType, toText } from './jobs.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
  classifyLinkedInIssue,
  createLinkedInAttempt,
  createLinkedInNetworkPolicy,
  resolveLinkedInNetworkPolicy,
} from './linkedin-guard.mjs';
import { normalizeCompanyName } from './settings.mjs';
import { identifyJobUrl } from './sources.mjs';
import { allocateByPriority, matchPriorityCategory } from './priorities.mjs';
import { UserError, readOptionalDocument, updateDocument } from './store.mjs';

export const DETAIL_SETTLE_MS = 2500;
export const DETAIL_MIN_DELAY_MS = 8000;
export const DETAIL_DELAY_SPREAD_MS = 7000;
export const DETAIL_BUDGET_MS = 300000;
export const UNREADABLE_IN_A_ROW = 2;
export const MAX_APPLY_URL = 2000;
export const MAX_DETAIL_HTML = 400000;
export const MAX_REQUESTED_DETAIL_JOBS = 4;
export const DETAIL_FAILURE_REASONS = ['no-read', 'wrong-page', 'wrong-job', 'no-description'];
const DAY_MS = 24 * 60 * 60 * 1000;
const WORK_TYPE_UNKNOWN_RANK = 100;
const WORK_TYPE_UNLISTED_RANK = 200;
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
// LinkedIn wraps an employer link in one of these redirect pages; only the `url` parameter is read, never opened here.
const REDIRECT_PATH = /^\/(?:redir\/redirect|safety\/go|jobs\/view\/externalApply\/\d{1,20})\/?$/;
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

function checkWorkTypeDetail(profile, job) {
  const limits = normalizeFirmLimits(profile);
  if (!limits.workType) return { ok: true, detail: null };
  const wanted = Array.isArray(profile.search?.workTypes) ? profile.search.workTypes : [];
  const workType = job?.workType ?? null;
  if (wanted.length === 0 || workType === null || job?.workTypeConflict === true) {
    return { ok: true, detail: null };
  }
  const check = evaluateWorkTypeLimit(job, profile, limits);
  if (check.status !== 'fail') return { ok: true, detail: null };
  const detail = !wanted.includes(workType)
    ? `Work type "${workType}" is not accepted by the matching search profile.`
    : check.reason;
  return { ok: false, detail };
}

function titleMatchTier(title, keyword) {
  if (titleMatches(title, keyword)) return 'exact';
  if (keywordText(keyword) === 'mobile developer' && titleMatches(title, 'Mobile Application Developer')) return 'variant';
  return null;
}

function matchProfileDetail(job, profiles) {
  const profileIds = Array.isArray(job.profileIds) ? job.profileIds : [];
  const byId = profiles.filter((profile) => profile && profileIds.includes(profile.id));
  if (byId.length === 0) {
    return { ok: false, reason: 'profile', detail: 'Not found by any search profile in this run.' };
  }
  const matched = [];
  for (const profile of byId) {
    const keywords = Array.isArray(profile.search?.keywords) ? profile.search.keywords : [];
    let best = null;
    for (const keyword of keywords) {
      const tier = titleMatchTier(job.title, keyword);
      if (tier === 'exact') {
        best = 'exact';
        break;
      }
      if (tier === 'variant') best = 'variant';
    }
    if (best !== null) matched.push({ profile, tier: best });
  }
  if (matched.length === 0) {
    return { ok: false, reason: 'title', detail: 'Job title did not match any search profile keyword.' };
  }
  const acceptedWorkType = [];
  let workTypeFailDetail = null;
  for (const entry of matched) {
    const wtCheck = checkWorkTypeDetail(entry.profile, job);
    if (wtCheck.ok) acceptedWorkType.push(entry);
    else if (!workTypeFailDetail) workTypeFailDetail = wtCheck.detail;
  }
  if (acceptedWorkType.length === 0) {
    return { ok: false, reason: 'work-type', detail: workTypeFailDetail };
  }
  const accepted = [];
  let levelFailDetail = null;
  for (const entry of acceptedWorkType) {
    const lvlCheck = evaluateExcludedLevels({ job, profile: entry.profile, description: null });
    if (lvlCheck.status !== 'fail') accepted.push(entry);
    else if (!levelFailDetail) levelFailDetail = lvlCheck.reason;
  }
  if (accepted.length === 0) {
    return { ok: false, reason: 'level', detail: levelFailDetail };
  }
  const tier = accepted.some((entry) => entry.tier === 'exact') ? 'exact' : 'variant';
  return {
    ok: true,
    tier,
    profiles: accepted.filter((entry) => entry.tier === tier).map((entry) => entry.profile),
  };
}

function profileWorkTypeRank(job, profiles) {
  if (!Array.isArray(profiles) || profiles.length === 0) return WORK_TYPE_UNKNOWN_RANK;
  const lists = profiles
    .map((profile) => (Array.isArray(profile?.search?.workTypes) ? profile.search.workTypes : []))
    .filter((list) => list.length > 0);
  if (lists.length === 0) return WORK_TYPE_UNKNOWN_RANK;
  if (job?.workTypeConflict === true || typeof job?.workType !== 'string' || !job.workType) {
    return WORK_TYPE_UNKNOWN_RANK;
  }
  let best = WORK_TYPE_UNLISTED_RANK;
  for (const list of lists) {
    const idx = list.indexOf(job.workType);
    const rank = idx >= 0 ? idx : WORK_TYPE_UNLISTED_RANK;
    if (rank < best) best = rank;
  }
  return best;
}

function effectiveWorkTypeRank(job, acceptedProfiles, priorityMatch) {
  if (priorityMatch?.category && Array.isArray(priorityMatch.category.workTypes)) {
    const idx = priorityMatch.category.workTypes.indexOf(job?.workType);
    if (idx >= 0) return idx;
  }
  return profileWorkTypeRank(job, acceptedProfiles);
}

function deferredCountOf(job) {
  return Number.isSafeInteger(job?.detailDeferredCount) && job.detailDeferredCount > 0 ? job.detailDeferredCount : 0;
}

function compareDetailCandidates(a, b, optsA = {}, optsB = {}) {
  const text = (value) => (typeof value === 'string' ? value : '');
  const tierA = typeof optsA === 'string' ? optsA : (optsA?.tier ?? 'exact');
  const tierB = typeof optsB === 'string' ? optsB : (optsB?.tier ?? 'exact');
  const workTypeRankA = typeof optsA === 'object' && optsA !== null && Number.isInteger(optsA.workTypeRank) ? optsA.workTypeRank : WORK_TYPE_UNKNOWN_RANK;
  const workTypeRankB = typeof optsB === 'object' && optsB !== null && Number.isInteger(optsB.workTypeRank) ? optsB.workTypeRank : WORK_TYPE_UNKNOWN_RANK;
  const ta = tierA === 'variant' ? 1 : 0;
  const tb = tierB === 'variant' ? 1 : 0;
  if (ta !== tb) return ta - tb;
  const fa = text(a.descriptionFailedAt);
  const fb = text(b.descriptionFailedAt);
  if ((fa === '') !== (fb === '')) return fa === '' ? -1 : 1;
  if (fa !== fb) return fa.localeCompare(fb);
  if (workTypeRankA !== workTypeRankB) return workTypeRankA - workTypeRankB;
  const da = deferredCountOf(a);
  const db = deferredCountOf(b);
  if (da !== db) return db - da;
  const pa = text(a.postedAt);
  const pb = text(b.postedAt);
  if ((pa === '') !== (pb === '')) return pa === '' ? 1 : -1;
  return pb.localeCompare(pa) || text(b.firstSeenAt).localeCompare(text(a.firstSeenAt)) || a.id.localeCompare(b.id);
}

function prioritizeDetailItems(items, { priorities = null, usedCounts = null, getJob }) {
  if (!priorities) return items;
  return allocateByPriority(items, {
    priorities,
    usedCounts: usedCounts ?? new Map(),
    getJob,
    getSite: () => 'linkedin',
  }).ordered;
}

function orderDetailItems(items, { priorities = null, usedCounts = null, getJob }) {
  const requested = items
    .filter((entry) => Number.isInteger(entry.requestedRank))
    .sort((a, b) => a.requestedRank - b.requestedRank);
  const regular = items
    .filter((entry) => !Number.isInteger(entry.requestedRank))
    .map((entry) => {
      const job = getJob(entry);
      const priorityMatch = priorities ? matchPriorityCategory(priorities, job, { site: 'linkedin' }) : null;
      return {
        entry,
        workTypeRank: effectiveWorkTypeRank(job, entry.acceptedProfiles, priorityMatch),
      };
    });
  regular.sort((a, b) =>
    compareDetailCandidates(
      getJob(a.entry),
      getJob(b.entry),
      { tier: a.entry.tier, workTypeRank: a.workTypeRank },
      { tier: b.entry.tier, workTypeRank: b.workTypeRank },
    ),
  );
  const orderedRegular = prioritizeDetailItems(
    regular.map((item) => item.entry),
    { priorities, usedCounts, getJob },
  );
  return [...requested, ...orderedRegular];
}

function buildRequestedOrder(requestedJobIds) {
  const order = new Map();
  for (const raw of Array.isArray(requestedJobIds) ? requestedJobIds : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || order.has(id)) continue;
    order.set(id, order.size);
    if (order.size >= MAX_REQUESTED_DETAIL_JOBS) break;
  }
  return order;
}

export function normalizeRequestedJobIds(rawIds, { max = MAX_REQUESTED_DETAIL_JOBS } = {}) {
  if (!Array.isArray(rawIds)) throw new UserError('Job ids must be a list.');
  const unique = [];
  const seen = new Set();
  for (const raw of rawIds) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) throw new UserError('Give a non-empty LinkedIn job id.');
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length > max) {
    throw new UserError(`At most ${max} LinkedIn jobs can be requested at once.`);
  }
  return unique;
}

export function checkRequestedDetailJob(jobId, { liveJobs, blocklist = [], appliedIds = [] }) {
  const jobsMap = liveJobs && typeof liveJobs === 'object' && !Array.isArray(liveJobs) ? liveJobs : {};
  const live = Object.hasOwn(jobsMap, jobId) ? jobsMap[jobId] : createDuplicateIndex(jobsMap).alternateOf(jobId);
  if (!live || typeof live !== 'object') {
    return { ok: false, reason: 'missing', message: `Job "${jobId}" was not found in jobs.json.` };
  }
  if (live.source !== 'linkedin') {
    return { ok: false, reason: 'source', message: `Job "${jobId}" is not a LinkedIn job; only saved LinkedIn jobs can be requested for job-page reading.` };
  }
  if (!JOB_ID.test(String(live.sourceId ?? ''))) {
    return { ok: false, reason: 'invalid', message: `Job "${jobId}" does not have a valid LinkedIn job id.` };
  }
  const blocked = new Set((Array.isArray(blocklist) ? blocklist : []).map(normalizeCompanyName));
  const companyKey = live.normalizedCompany ?? (live.company ? normalizeCompanyName(live.company) : null);
  if (companyKey && blocked.has(companyKey)) {
    return { ok: false, reason: 'blocked', message: `Job "${jobId}" is from a blocklisted company.` };
  }
  const appliedSet = new Set(Array.isArray(appliedIds) ? appliedIds : []);
  if (live.status !== 'new' || appliedSet.has(live.id ?? jobId)) {
    return { ok: false, reason: 'status', message: `Job "${jobId}" has status "${live.status}" (or is already applied); only new unread LinkedIn jobs can be requested.` };
  }
  if (live.descriptionFile) {
    return { ok: false, reason: 'already-described', message: `Job "${jobId}" already has a saved description.` };
  }
  if (live.descriptionForgottenAt || !acceptsBoardDescription(live, 'detail-page')) {
    return { ok: false, reason: 'forgotten', message: `Job "${jobId}" had its description forgotten with job forget; paste it with job add if needed.` };
  }
  return { ok: true, job: live };
}

export function checkSingleDetailJob(jobId, { liveJobs = {}, blocklist = [], appliedIds = [] } = {}) {
  const check = checkRequestedDetailJob(jobId, { liveJobs, blocklist, appliedIds });
  if (check.ok) return check;
  const jobsMap = liveJobs && typeof liveJobs === 'object' && !Array.isArray(liveJobs) ? liveJobs : {};
  const live = Object.hasOwn(jobsMap, jobId) ? jobsMap[jobId] : createDuplicateIndex(jobsMap).alternateOf(jobId);
  const appliedSet = new Set(Array.isArray(appliedIds) ? appliedIds : []);
  if (check.reason === 'status') {
    if (live?.status === 'applied' || appliedSet.has(live?.id ?? jobId)) {
      return { ok: false, reason: 'status', message: `Job "${jobId}" has already been applied to, so no job page was opened.` };
    }
    if (live?.status === 'closed') {
      return { ok: false, reason: 'status', message: `Job "${jobId}" is closed, so no job page was opened.` };
    }
    return { ok: false, reason: 'status', message: `Job "${jobId}" has status "${live?.status}", so no job page was opened.` };
  }
  const messages = {
    missing: `Job "${jobId}" was not found in jobs.json.`,
    source: `Job "${jobId}" is not a LinkedIn job; only saved LinkedIn jobs can be read with detail read.`,
    invalid: `Job "${jobId}" does not have a valid LinkedIn job id.`,
    blocked: `Job "${jobId}" is from a blocklisted company, so no job page was opened.`,
    'already-described': `Job "${jobId}" already has a saved description, so no job page was opened.`,
    forgotten: `Job "${jobId}" had its description forgotten with job forget; paste it with job add if needed.`,
  };
  return { ok: false, reason: check.reason, message: messages[check.reason] ?? check.message };
}

export function validateRequestedDetailJobs(rawIds, { liveJobs = {}, blocklist = [], appliedIds = [], max = MAX_REQUESTED_DETAIL_JOBS } = {}) {
  const ids = normalizeRequestedJobIds(rawIds, { max });
  for (const id of ids) {
    const check = checkRequestedDetailJob(id, { liveJobs, blocklist, appliedIds });
    if (!check.ok) throw new UserError(check.message);
  }
  return ids;
}

export function resolveRequestedDetailIds({ inlineIds = [], liveJobs = {}, blocklist = [], appliedIds = [], max = MAX_REQUESTED_DETAIL_JOBS } = {}) {
  const normalizedInline = normalizeRequestedJobIds(inlineIds, { max });
  const jobsMap = liveJobs && typeof liveJobs === 'object' && !Array.isArray(liveJobs) ? liveJobs : {};
  const persisted = Object.entries(jobsMap)
    .map(([key, job]) => ({ id: job?.id ?? key, job }))
    .filter(({ job }) => job && typeof job === 'object' && typeof job.detailRequestedAt === 'string' && job.detailRequestedAt.trim() !== '')
    .sort((a, b) => a.job.detailRequestedAt.localeCompare(b.job.detailRequestedAt) || a.id.localeCompare(b.id));
  const eligiblePersistedIds = [];
  const staleIds = [];
  for (const { id } of persisted) {
    const check = checkRequestedDetailJob(id, { liveJobs: jobsMap, blocklist, appliedIds });
    if (check.ok) eligiblePersistedIds.push(id);
    else staleIds.push(id);
  }
  const requestedIds = [...normalizedInline];
  const seen = new Set(requestedIds);
  for (const id of eligiblePersistedIds) {
    if (requestedIds.length >= max) break;
    if (!seen.has(id)) {
      seen.add(id);
      requestedIds.push(id);
    }
  }
  return { requestedIds, staleIds };
}

function formatRequestedEntry(job) {
  return {
    jobId: job.id,
    title: job.title ?? null,
    company: job.company ?? null,
    workType: job.workType ?? null,
    requestedAt: job.detailRequestedAt,
  };
}

export function requestDetailJobs(home, rawIds, { now = new Date().toISOString() } = {}) {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new UserError('Give at least one LinkedIn job id to request.');
  }
  const ids = normalizeRequestedJobIds(rawIds, { max: MAX_REQUESTED_DETAIL_JOBS });
  return updateDocument(home, 'jobs', (doc) => {
    const jobsMap = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
    const config = readOptionalDocument(home, 'config');
    const blocklist = config.companyBlocklist ?? [];
    const appliedIds = appliedJobIds(readOptionalDocument(home, 'applications'), doc);
    for (const id of ids) {
      const check = checkRequestedDetailJob(id, { liveJobs: jobsMap, blocklist, appliedIds });
      if (!check.ok) throw new UserError(check.message);
    }
    const { requestedIds: activeIds, staleIds } = resolveRequestedDetailIds({
      inlineIds: [],
      liveJobs: jobsMap,
      blocklist,
      appliedIds,
      max: Number.MAX_SAFE_INTEGER,
    });
    const activeSet = new Set(activeIds);
    const combinedCount = activeIds.length + ids.filter((id) => !activeSet.has(id)).length;
    if (combinedCount > MAX_REQUESTED_DETAIL_JOBS) {
      throw new UserError(
        `At most ${MAX_REQUESTED_DETAIL_JOBS} saved LinkedIn jobs can be queued for the next search run (currently ${activeIds.length} queued); run detail clear first.`,
      );
    }
    for (const id of staleIds) {
      if (Object.hasOwn(jobsMap, id)) delete jobsMap[id].detailRequestedAt;
    }
    const parsedMs = Date.parse(now);
    const baseMs = Number.isNaN(parsedMs) ? Date.now() : parsedMs;
    let offset = 0;
    const added = [];
    for (const id of ids) {
      const job = jobsMap[id];
      if (!(typeof job.detailRequestedAt === 'string' && job.detailRequestedAt.trim() !== '')) {
        job.detailRequestedAt = new Date(baseMs + offset).toISOString();
        offset += 1;
        added.push(id);
      }
    }
    const { requestedIds } = resolveRequestedDetailIds({
      inlineIds: [],
      liveJobs: jobsMap,
      blocklist,
      appliedIds,
      max: Number.MAX_SAFE_INTEGER,
    });
    const requested = requestedIds.map((id) => formatRequestedEntry(jobsMap[id]));
    return { requested, added, count: requested.length, max: MAX_REQUESTED_DETAIL_JOBS };
  });
}

export function listRequestedDetailJobs(home) {
  const doc = readOptionalDocument(home, 'jobs');
  const jobsMap = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
  const config = readOptionalDocument(home, 'config');
  const blocklist = config.companyBlocklist ?? [];
  const appliedIds = appliedJobIds(readOptionalDocument(home, 'applications'), doc);
  const { requestedIds } = resolveRequestedDetailIds({
    inlineIds: [],
    liveJobs: jobsMap,
    blocklist,
    appliedIds,
    max: Number.MAX_SAFE_INTEGER,
  });
  const requested = requestedIds.map((id) => formatRequestedEntry(jobsMap[id]));
  return { requested, count: requested.length, max: MAX_REQUESTED_DETAIL_JOBS };
}

export function clearRequestedDetailJobs(home, rawIds = []) {
  const ids = normalizeRequestedJobIds(rawIds, { max: Number.MAX_SAFE_INTEGER });
  return updateDocument(home, 'jobs', (doc) => {
    const jobsMap = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
    if (ids.length === 0) {
      const cleared = [];
      for (const [key, job] of Object.entries(jobsMap)) {
        if (job && typeof job === 'object' && Object.hasOwn(job, 'detailRequestedAt')) {
          delete job.detailRequestedAt;
          cleared.push(job.id ?? key);
        }
      }
      cleared.sort((a, b) => a.localeCompare(b));
      return { cleared, remaining: [], max: MAX_REQUESTED_DETAIL_JOBS };
    }
    for (const id of ids) {
      if (!Object.hasOwn(jobsMap, id) || !jobsMap[id] || typeof jobsMap[id] !== 'object') {
        throw new UserError(`Job "${id}" was not found in jobs.json.`);
      }
    }
    const cleared = [];
    for (const id of ids) {
      if (Object.hasOwn(jobsMap[id], 'detailRequestedAt')) {
        delete jobsMap[id].detailRequestedAt;
        cleared.push(id);
      }
    }
    const config = readOptionalDocument(home, 'config');
    const blocklist = config.companyBlocklist ?? [];
    const appliedIds = appliedJobIds(readOptionalDocument(home, 'applications'), doc);
    const { requestedIds } = resolveRequestedDetailIds({
      inlineIds: [],
      liveJobs: jobsMap,
      blocklist,
      appliedIds,
      max: Number.MAX_SAFE_INTEGER,
    });
    const remaining = requestedIds.map((id) => formatRequestedEntry(jobsMap[id]));
    return { cleared, remaining, max: MAX_REQUESTED_DETAIL_JOBS };
  });
}

export function pickDetailJobs(candidates, { profiles, blocklist = [], limit, priorities = null, usedCounts = null, requestedJobIds = [] }) {
  if (!Number.isInteger(limit) || limit < 0) return { jobs: [], deferred: 0 };
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const requestedOrder = buildRequestedOrder(requestedJobIds);
  const matched = [];
  for (const job of candidates) {
    if (!JOB_ID.test(String(job.sourceId ?? ''))) continue;
    if (job.normalizedCompany && blocked.has(job.normalizedCompany)) continue;
    const isRequested = requestedOrder.has(job.id);
    const match = matchProfileDetail(job, profiles);
    if (!match.ok && !isRequested) continue;
    matched.push({
      job,
      tier: match.ok ? match.tier : 'requested',
      acceptedProfiles: match.ok ? match.profiles : [],
      requestedRank: isRequested ? requestedOrder.get(job.id) : null,
    });
  }
  const ordered = orderDetailItems(matched, { priorities, usedCounts, getJob: (entry) => entry.job });
  const jobs = ordered.slice(0, limit).map((entry) => entry.job);
  return { jobs, deferred: Math.max(0, ordered.length - limit) };
}

export function detailCandidates(jobs) {
  return jobs
    .filter((job) => job && job.source === 'linkedin' && job.status === 'new' && acceptsBoardDescription(job, 'detail-page') && !job.descriptionFile)
    .map(candidateFromLive);
}

export function emptyJobPageCounts() {
  return {
    sightings: 0,
    distinct: 0,
    alreadyDescribed: 0,
    excluded: 0,
    eligible: 0,
    exact: 0,
    variant: 0,
    selected: 0,
    opened: 0,
    saved: 0,
    failed: 0,
    deferred: 0,
    excludedByReason: {
      blocked: 0,
      repost: 0,
      status: 0,
      forgotten: 0,
      invalid: 0,
      profile: 0,
      title: 0,
      workType: 0,
      level: 0,
      laterRun: 0,
    },
  };
}

export function emptyDetailResult(limit) {
  return {
    descriptionSource: 'detail-page',
    limit,
    texts: new Map(),
    details: new Map(),
    failed: [],
    failures: [],
    deferred: 0,
    opened: 0,
    reason: null,
    stop: null,
    counts: emptyJobPageCounts(),
    jobs: [],
  };
}

export function collectLinkedInSightings(found, outcomes) {
  const byId = new Map();
  let sightings = 0;
  const count = Math.min(Array.isArray(found) ? found.length : 0, Array.isArray(outcomes) ? outcomes.length : 0);
  for (let i = 0; i < count; i += 1) {
    const entry = found[i];
    const out = outcomes[i];
    if (!entry || !out || out.source !== 'linkedin') continue;
    sightings += 1;
    const card = entry.card ?? {};
    const existing = byId.get(out.id);
    const normalizedCompany = card.company ? normalizeCompanyName(card.company) : null;
    if (!existing) {
      byId.set(out.id, {
        id: out.id,
        sourceId: card.id ?? out.id.slice('linkedin:'.length),
        title: card.title ?? null,
        company: card.company ?? null,
        normalizedCompany,
        workType: card.workType ?? null,
        postedAt: card.postedAt ?? null,
        profileIds: entry.profileId ? [entry.profileId] : [],
        mergeOutcome: out.outcome,
        repostOf: out.repostOf ?? null,
      });
      continue;
    }
    if (entry.profileId && !existing.profileIds.includes(entry.profileId)) existing.profileIds.push(entry.profileId);
    if (!existing.title && card.title) existing.title = card.title;
    if (!existing.company && card.company) existing.company = card.company;
    if (!existing.normalizedCompany && normalizedCompany) existing.normalizedCompany = normalizedCompany;
    if (existing.workType === null && card.workType !== null && card.workType !== undefined) existing.workType = card.workType;
    if (!existing.postedAt && card.postedAt) existing.postedAt = card.postedAt;
    if (out.outcome === 'new') existing.mergeOutcome = 'new';
    else if (out.outcome === 'seen-again' && existing.mergeOutcome !== 'new') existing.mergeOutcome = 'seen-again';
    if (!existing.repostOf && out.repostOf) existing.repostOf = out.repostOf;
  }
  return { sightings, distinct: [...byId.values()] };
}

const EXCLUDED_COUNT_KEY = {
  blocked: 'blocked',
  repost: 'repost',
  status: 'status',
  forgotten: 'forgotten',
  invalid: 'invalid',
  profile: 'profile',
  title: 'title',
  'work-type': 'workType',
  level: 'level',
  'later-run': 'laterRun',
};

const EXCLUDED_LABEL = {
  blocked: 'blocklisted company',
  repost: 'repost',
  status: 'not new',
  forgotten: 'description forgotten',
  invalid: 'invalid id',
  profile: 'different search profile',
  title: 'title mismatch',
  workType: 'work-type mismatch',
  level: 'skipped level',
  laterRun: 'updated by a later run',
};

export function candidateFromLive(job) {
  return {
    id: job.id,
    sourceId: job.sourceId,
    title: job.title,
    location: job.location ?? null,
    workType: job.workType ?? null,
    workTypeConflict: job.workTypeConflict === true,
    normalizedCompany: job.normalizedCompany ?? null,
    postedAt: job.postedAt ?? null,
    firstSeenAt: job.firstSeenAt ?? null,
    descriptionFailedAt: job.descriptionFailedAt ?? null,
    detailDeferredCount: deferredCountOf(job),
    profileIds: Array.isArray(job.profileIds) ? [...job.profileIds] : [],
  };
}

function zeroSelectionReason({ counts, searchStatus, searchReason, perRun, limit, detailReason }) {
  if (searchStatus !== 'ok') {
    return searchReason || `LinkedIn search did not finish (${searchStatus}), so no LinkedIn job pages were opened.`;
  }
  if (counts.distinct === 0) {
    return 'LinkedIn found 0 jobs in this run, so no LinkedIn job pages were opened.';
  }
  if (counts.eligible === 0) {
    const parts = [];
    if (counts.alreadyDescribed > 0) parts.push(`${counts.alreadyDescribed} already described`);
    for (const [key, value] of Object.entries(counts.excludedByReason)) {
      if (value > 0) parts.push(`${value} ${EXCLUDED_LABEL[key]}`);
    }
    const detail = parts.length > 0 ? `: ${parts.join(', ')}` : '';
    return `0 of ${counts.distinct} distinct LinkedIn ${counts.distinct === 1 ? 'job' : 'jobs'} qualified for job page reading${detail}.`;
  }
  if (perRun === 0) {
    return `LinkedIn job page reading is turned off (detail set 0), so ${counts.eligible} eligible ${counts.eligible === 1 ? 'job was' : 'jobs were'} left for a later run.`;
  }
  if (limit <= 0) {
    return detailReason || 'No LinkedIn job pages could be opened in this run.';
  }
  return null;
}

export function classifyLinkedInDetailRun({
  sightings = 0,
  distinct = [],
  liveJobs = {},
  profiles = [],
  blocklist = [],
  limit = 0,
  perRun = 0,
  detailReason = null,
  searchStatus = 'ok',
  searchReason = null,
  runStartedAt = null,
  checkLastSeen = false,
  priorities = null,
  usedCounts = null,
  requestedJobIds = [],
  appliedIds = [],
}) {
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const requestedOrder = buildRequestedOrder(requestedJobIds);
  const appliedSet = new Set(Array.isArray(appliedIds) ? appliedIds : []);
  const parsedRefTime = runStartedAt ? Date.parse(runStartedAt) : Number.NaN;
  const refTime = Number.isNaN(parsedRefTime) ? null : parsedRefTime;
  const describedRemoteByKey = new Map();
  for (const job of Object.values(liveJobs ?? {})) {
    if (!job || typeof job !== 'object') continue;
    if (job.source !== 'linkedin' || !job.descriptionFile || job.workType !== 'remote') continue;
    const applied = job.status === 'applied' || appliedSet.has(job.id);
    if (!applied && refTime !== null) {
      const first = typeof job.firstSeenAt === 'string' ? Date.parse(job.firstSeenAt) : Number.NaN;
      if (Number.isNaN(first) || refTime - first > REPOST_WINDOW_DAYS * DAY_MS) continue;
    }
    const ctKey = companyTitleKey({ company: job.company ?? job.normalizedCompany, title: job.title });
    if (ctKey && !describedRemoteByKey.has(ctKey)) {
      describedRemoteByKey.set(ctKey, job);
    }
  }
  const seenIds = new Set(distinct.map((item) => item.id));
  const allItems = [...distinct];
  for (const jobId of requestedOrder.keys()) {
    if (seenIds.has(jobId)) continue;
    const live = Object.hasOwn(liveJobs, jobId) ? liveJobs[jobId] : null;
    if (!live || live.source !== 'linkedin') continue;
    seenIds.add(jobId);
    allItems.push({
      id: live.id,
      sourceId: live.sourceId,
      title: live.title ?? null,
      company: live.company ?? null,
      normalizedCompany: live.normalizedCompany ?? null,
      workType: live.workType ?? null,
      postedAt: live.postedAt ?? null,
      profileIds: Array.isArray(live.profileIds) ? [...live.profileIds] : [],
      mergeOutcome: 'requested',
      repostOf: null,
      requestedOnly: true,
    });
  }
  const counts = emptyJobPageCounts();
  counts.sightings = sightings;
  counts.distinct = allItems.length;
  const eligibleItems = [];
  const entriesById = new Map();

  for (const item of allItems) {
    const live = Object.hasOwn(liveJobs, item.id) ? liveJobs[item.id] : null;
    const companyKey = live?.normalizedCompany ?? item.normalizedCompany ?? null;
    const title = live?.title ?? item.title ?? null;
    const isRequested = requestedOrder.has(item.id);
    const base = {
      jobId: item.id,
      sourceId: item.sourceId,
      title,
      mergeOutcome: item.mergeOutcome,
      outcome: 'excluded',
      reason: 'status',
      match: null,
      detail: '',
    };
    const exclude = (reason, detail) => {
      counts.excluded += 1;
      const key = EXCLUDED_COUNT_KEY[reason];
      if (key) counts.excludedByReason[key] += 1;
      entriesById.set(item.id, { ...base, outcome: 'excluded', reason, detail });
    };

    if (item.mergeOutcome === 'blocked' || (companyKey && blocked.has(companyKey))) {
      exclude('blocked', 'Company is on the blocklist.');
    } else if (item.mergeOutcome === 'repost') {
      exclude('repost', item.repostOf ? `Repost of ${item.repostOf}.` : 'Detected as a repost.');
    } else if (!JOB_ID.test(String(item.sourceId ?? ''))) {
      exclude('invalid', 'Invalid LinkedIn job id.');
    } else if (!live) {
      exclude('status', 'Job is no longer in jobs.json.');
    } else if (
      checkLastSeen &&
      runStartedAt &&
      (item.requestedOnly ? typeof live.lastSeenAt === 'string' && live.lastSeenAt > runStartedAt : live.lastSeenAt !== runStartedAt)
    ) {
      exclude('later-run', 'Job was updated by a later run.');
    } else if (live.status !== 'new' || (isRequested && appliedSet.has(item.id))) {
      exclude('status', isRequested && appliedSet.has(item.id) && live.status === 'new' ? 'Job is already applied.' : `Job status is ${live.status}, not new.`);
    } else if (live.descriptionFile) {
      counts.alreadyDescribed += 1;
      entriesById.set(item.id, {
        ...base,
        outcome: 'already-described',
        reason: 'already-described',
        detail: `Already has a saved description (${live.descriptionSource ?? 'saved'}).`,
      });
    } else if (live.descriptionForgottenAt || !acceptsBoardDescription(live, 'detail-page')) {
      exclude('forgotten', 'Saved description was forgotten with job forget.');
    } else if (!isRequested && (live.workType === 'remote' || live.workType === null)) {
      const ctKey = companyTitleKey({ company: live.company ?? item.company ?? live.normalizedCompany, title: live.title ?? item.title });
      const other = ctKey ? describedRemoteByKey.get(ctKey) : null;
      if (other && other.id !== item.id) {
        exclude('repost', `Same remote posting as already-read ${other.id} (same company and title).`);
      } else {
        const profileIds = Array.isArray(item.profileIds) ? item.profileIds : [];
        const match = matchProfileDetail({ ...live, profileIds }, profiles);
        if (match.ok) {
          counts.eligible += 1;
          if (match.tier === 'variant') counts.variant += 1;
          else counts.exact += 1;
          eligibleItems.push({
            base,
            candidate: candidateFromLive({ ...live, profileIds }),
            tier: match.tier,
            acceptedProfiles: match.profiles,
            requestedRank: null,
          });
        } else {
          exclude(match.reason, match.detail);
        }
      }
    } else {
      const profileIds = Array.isArray(item.profileIds) ? item.profileIds : [];
      const match = matchProfileDetail({ ...live, profileIds }, profiles);
      if (match.ok) {
        counts.eligible += 1;
        if (match.tier === 'variant') counts.variant += 1;
        else counts.exact += 1;
        eligibleItems.push({
          base,
          candidate: candidateFromLive({ ...live, profileIds }),
          tier: match.tier,
          acceptedProfiles: match.profiles,
          requestedRank: isRequested ? requestedOrder.get(item.id) : null,
        });
      } else if (isRequested) {
        counts.eligible += 1;
        eligibleItems.push({
          base,
          candidate: candidateFromLive({ ...live, profileIds }),
          tier: 'requested',
          acceptedProfiles: [],
          requestedRank: requestedOrder.get(item.id),
        });
      } else {
        exclude(match.reason, match.detail);
      }
    }
  }

  const orderedItems = orderDetailItems(eligibleItems, { priorities, usedCounts, getJob: (entry) => entry.candidate });
  const selectedRemoteByKey = new Map();
  const filteredOrderedItems = [];
  for (const entry of orderedItems) {
    if (entry.candidate.workType === 'remote') {
      const ctKey = companyTitleKey({
        company: entry.candidate.normalizedCompany ?? liveJobs[entry.base.jobId]?.company,
        title: entry.candidate.title ?? entry.base.title,
      });
      if (ctKey) {
        if (!Number.isInteger(entry.requestedRank) && selectedRemoteByKey.has(ctKey)) {
          const first = selectedRemoteByKey.get(ctKey);
          counts.eligible -= 1;
          if (entry.tier === 'variant') counts.variant -= 1;
          else counts.exact -= 1;
          counts.excluded += 1;
          counts.excludedByReason.repost += 1;
          entriesById.set(entry.base.jobId, {
            ...entry.base,
            outcome: 'excluded',
            reason: 'repost',
            detail: `Same remote posting as ${first.id} already selected in this run (same company and title).`,
          });
          continue;
        }
        if (!selectedRemoteByKey.has(ctKey)) {
          selectedRemoteByKey.set(ctKey, entry.candidate);
        }
      }
    }
    filteredOrderedItems.push(entry);
  }
  const canSelect = searchStatus === 'ok' && Number.isInteger(perRun) && perRun > 0 && Number.isInteger(limit) && limit > 0;
  const selectedItems = canSelect ? filteredOrderedItems.slice(0, limit) : [];
  const deferredItems = canSelect ? filteredOrderedItems.slice(limit) : filteredOrderedItems;
  counts.selected = selectedItems.length;
  counts.deferred = deferredItems.length;

  const tierById = new Map();
  for (const { base, tier, requestedRank } of selectedItems) {
    tierById.set(base.jobId, tier);
    entriesById.set(base.jobId, {
      ...base,
      outcome: 'selected',
      reason: tier,
      match: tier,
      detail: Number.isInteger(requestedRank)
        ? 'Requested by job id.'
        : tier === 'variant'
          ? 'Matched Mobile Developer via approved Mobile Application Developer variant.'
          : 'Matched search profile keyword.',
    });
  }
  const deferReason =
    searchStatus === 'blocked'
      ? 'search-stopped'
      : searchStatus !== 'ok'
        ? 'search-failed'
        : perRun === 0
          ? 'disabled'
          : !Number.isInteger(limit) || limit <= 0
            ? detailReason && /daily cap is 0/.test(detailReason)
              ? 'cap-zero'
              : 'cap-used'
            : 'limit';
  const deferDetail =
    deferReason === 'limit'
      ? 'Left for a later run because this run reached its job page limit.'
      : deferReason === 'disabled'
        ? 'Job page reading is turned off (detail set 0).'
        : deferReason === 'cap-zero' || deferReason === 'cap-used'
          ? detailReason || 'Daily cap allows no job page reads right now.'
          : 'LinkedIn search did not complete.';
  for (const { base, tier } of deferredItems) {
    tierById.set(base.jobId, tier);
    entriesById.set(base.jobId, {
      ...base,
      outcome: 'deferred',
      reason: deferReason,
      match: tier,
      detail: deferDetail,
    });
  }

  const jobs = allItems.map((item) => entriesById.get(item.id));
  const reason = selectedItems.length === 0 ? zeroSelectionReason({ counts, searchStatus, searchReason, perRun, limit, detailReason }) : null;
  return {
    picked: { jobs: selectedItems.map((item) => item.candidate), deferred: deferredItems.length },
    tierById,
    counts,
    jobs,
    reason,
  };
}

export function reconcileDetailOutcome({ counts, jobs, tierById = new Map(), result, savedIds = null }) {
  const nextCounts = { ...emptyJobPageCounts(), ...counts, excludedByReason: { ...emptyJobPageCounts().excludedByReason, ...(counts?.excludedByReason ?? {}) } };
  const saved = savedIds instanceof Set ? savedIds : new Set(result.texts ? result.texts.keys() : []);
  const failureMap = new Map((Array.isArray(result.failures) ? result.failures : []).map((entry) => [entry.jobId, entry.reason]));
  const stopReason = result.stop
    ? 'stopped'
    : result.reason && /in a row/.test(result.reason)
      ? 'unreadable-limit'
      : result.reason && /used up|time limit/.test(result.reason)
        ? 'budget'
        : result.reason && /jobs\.json was not updated/.test(result.reason)
          ? 'write-error'
          : 'browser-error';
  const nextJobs = (Array.isArray(jobs) ? jobs : []).map((entry) => {
    if (entry.outcome !== 'selected') return entry;
    const tier = tierById.get(entry.jobId) ?? entry.match ?? 'exact';
    if (saved.has(entry.jobId)) {
      return { ...entry, outcome: 'saved', reason: tier, match: tier, detail: 'Saved description from LinkedIn job page.' };
    }
    if (failureMap.has(entry.jobId)) {
      const reason = failureMap.get(entry.jobId);
      return { ...entry, outcome: 'failed', reason, match: tier, detail: `Could not read LinkedIn job page (${reason}).` };
    }
    return { ...entry, outcome: 'deferred', reason: stopReason, match: tier, detail: result.stop?.reason ?? result.reason ?? 'Left for a later run.' };
  });
  nextCounts.opened = result.opened ?? 0;
  nextCounts.saved = nextJobs.length > 0 ? nextJobs.filter((entry) => entry.outcome === 'saved').length : saved.size;
  nextCounts.failed = nextJobs.length > 0 ? nextJobs.filter((entry) => entry.outcome === 'failed').length : failureMap.size;
  nextCounts.deferred = Math.max(result.deferred ?? 0, nextJobs.filter((entry) => entry.outcome === 'deferred').length);
  return { counts: nextCounts, jobs: nextJobs };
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

export async function readDetailPages({
  picked,
  limit,
  openPage,
  onPage = async () => {},
  isBrowserError = () => false,
  sleep,
  random = Math.random,
  now = Date.now,
  networkRetries = createLinkedInNetworkPolicy(),
  canOpenPage = () => ({ ok: true }),
  onOpenPage = () => {},
  onPageSuccess = () => {},
  onIssue = () => {},
  classifyIssue = classifyLinkedInIssue,
  probePage = null,
}) {
  const networkPolicy = resolveLinkedInNetworkPolicy(networkRetries);
  const result = emptyDetailResult(limit);
  result.deferred = picked.deferred;
  if (picked.jobs.length === 0) return result;
  const started = now();
  let position = 0;
  let unreadable = 0;
  let priorUrl = null;
  const leave = (reason) => {
    result.deferred += picked.jobs.length - position;
    if (reason) result.reason = reason;
  };
  for (; position < picked.jobs.length; position += 1) {
    const budget = await canOpenPage();
    if (!budget.ok) {
      leave(budget.reason);
      break;
    }
    const job = picked.jobs[position];
    const delay = DETAIL_MIN_DELAY_MS + Math.floor(random() * DETAIL_DELAY_SPREAD_MS);
    if (now() - started + delay + DETAIL_SETTLE_MS > DETAIL_BUDGET_MS) {
      leave(DETAIL_BUDGET_REASON);
      break;
    }
    await sleep(delay);
    const url = detailPageUrl(job.sourceId);
    result.opened += 1;
    let openedPage = null;
    let stopLoop = false;
    while (true) {
      const openBudget = await canOpenPage();
      if (!openBudget.ok) {
        leave(openBudget.reason);
        stopLoop = true;
        break;
      }
      const attempt = createLinkedInAttempt({
        targetUrl: url,
        priorUrl,
        probePage,
        classifyIssue,
      });
      const flushCharge = async () => {
        if (attempt.consumeCharge()) await onOpenPage(url);
      };
      let failure = null;
      try {
        const rawResult = await openPage(url, attempt);
        attempt.observePageState(rawResult.check);
        await flushCharge();
        priorUrl = attempt.observedUrl ?? priorUrl;
        if (rawResult.check.state === 'ok') {
          networkPolicy.markConnected();
          await onPageSuccess(url);
          openedPage = rawResult;
          break;
        }
        failure = { issue: classifyIssue({ pageState: rawResult.check, url }), check: rawResult.check, navigated: attempt.navigated, threw: false };
      } catch (err) {
        if (!isBrowserError(err)) throw err;
        const inspected = attempt.inspectError(err);
        await flushCharge();
        priorUrl = attempt.observedUrl ?? priorUrl;
        failure = {
          issue: inspected.issue,
          check: inspected.pageState ?? (inspected.issue ? { state: inspected.issue.state, reason: inspected.issue.reason, url } : null),
          navigated: inspected.navigated,
          err,
          threw: true,
        };
      }
      const { issue, check: failCheck, navigated, err, threw } = failure;
      if (issue?.case === CASE_REFUSED) {
        await onIssue(issue, url);
        result.issue = issue;
        result.stop = threw
          ? { state: issue.state, case: CASE_REFUSED, reason: issue.reason, url }
          : { state: failCheck.state, reason: failCheck.reason, url };
        leave(null);
        stopLoop = true;
        break;
      }
      if (issue?.case === CASE_NETWORK) {
        const retryBudget = await canOpenPage();
        const decision = networkPolicy.nextRetry({
          issue,
          navigated,
          canRetry: () => retryBudget.ok,
          canFitDelay: (retryDelayMs) => now() - started + retryDelayMs + DETAIL_SETTLE_MS <= DETAIL_BUDGET_MS,
        });
        if (decision.retry) {
          await sleep(decision.delayMs);
          continue;
        }
        await onIssue(issue, url);
        result.issue = issue;
        leave(
          !retryBudget.ok && decision.reason === 'budget'
            ? retryBudget.reason
            : `Reading LinkedIn job pages stopped: ${issue.reason}; the rest are read in a later run.`,
        );
        stopLoop = true;
        break;
      }
      if (threw && !failCheck) {
        leave(`Reading LinkedIn job pages stopped: ${err.message}; the rest are read in a later run.`);
        stopLoop = true;
        break;
      }
      if (issue) result.issue = issue;
      result.stop = { state: failCheck.state, reason: failCheck.reason, url };
      leave(null);
      stopLoop = true;
      break;
    }
    if (stopLoop) break;
    const { check, read } = openedPage;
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
  return result;
}

export async function readLinkedInDetails({
  browser,
  guard,
  isBrowserError = () => false,
  candidates,
  profiles,
  blocklist = [],
  limit,
  picked: prePicked = null,
  onPage = async () => {},
  sleep,
  random = Math.random,
  now = Date.now,
  networkRetries = createLinkedInNetworkPolicy(),
  canOpenPage = () => ({ ok: true }),
  onOpenPage = () => {},
  onPageSuccess = () => {},
  onIssue = () => {},
  classifyIssue = classifyLinkedInIssue,
  closeOnExit = true,
  priorities = null,
  usedCounts = null,
  requestedJobIds = [],
}) {
  const picked = prePicked ?? pickDetailJobs(candidates, { profiles, blocklist, limit, priorities, usedCounts, requestedJobIds });
  let opened = false;
  const openPage = (url, attempt) => {
    opened = true;
    browser.open(url);
    attempt?.markOpenCompleted?.();
    let check = guard(browser);
    attempt?.observePageState?.(check);
    if (check.state === 'ok') {
      browser.wait(DETAIL_SETTLE_MS);
      check = guard(browser);
      attempt?.observePageState?.(check);
    }
    let read = null;
    if (check.state === 'ok') {
      read = parseDetailRead(browser.evaluate(DETAIL_READ_SCRIPT));
      check = guard(browser);
      attempt?.observePageState?.(check);
    }
    return { check, read };
  };
  try {
    return await readDetailPages({
      picked,
      limit,
      openPage,
      onPage,
      isBrowserError,
      sleep,
      random,
      now,
      networkRetries,
      canOpenPage,
      onOpenPage,
      onPageSuccess,
      onIssue,
      classifyIssue,
      probePage: () => guard(browser),
    });
  } finally {
    if (opened && closeOnExit) {
      try {
        browser.close();
      } catch {}
    }
  }
}
