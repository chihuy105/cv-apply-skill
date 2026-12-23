import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError, readDocument, readOptionalDocument } from './store.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
  checkLinkedInAccessGate,
  classifyLinkedInIssue,
  classifyLinkedInPage,
  clearLinkedInRestOnSuccess,
  recordLinkedInDiscovery,
  recordLinkedInPageLoads,
  recordLinkedInRest,
  updateLinkedInAccess,
} from './linkedin-guard.mjs';
import { buildSearchUrls } from './search-url.mjs';
import { buildCard, cleanText, appliedJobIds } from './jobs.mjs';
import { linkedinDetailToday, listBoards } from './settings.mjs';
import { countPriorityUsedToday, orderLinkedInProfiles, readPriorities } from './priorities.mjs';
import { normalizeLimits, systemTimeZone } from './apply-limits.mjs';
import { boardSources } from './ats.mjs';
import {
  DETAIL_BUDGET_REASON,
  DETAIL_FINDER_SOURCE,
  MAX_REQUESTED_DETAIL_JOBS,
  TOP_CARD_BADGE_SOURCE,
  classifyLinkedInDetailRun,
  detailPageUrl,
  emptyJobPageCounts,
  jobIdOfUrl,
  readDetailPages,
  reconcileDetailOutcome,
  resolveRequestedDetailIds,
  validateRequestedDetailJobs,
} from './linkedin-detail.mjs';
import {
  CARD_FINDER_SOURCE,
  EXIT_CODES,
  RUN_ID,
  detailPageSaver,
  linkedInResult,
  locationGate,
  newProfileEntry,
  newRunSummary,
  newSearch,
  onJobsPage,
  parsePages,
  recordDetailStop,
  recordPage,
  rewriteRunSummary,
  runDiscovery,
  saveDescriptionReads,
  selectProfiles,
  stopRun,
  withRunLock,
} from './discover.mjs';

export const FEED_URL = 'https://www.linkedin.com/feed/';
export const MEMBER_PATHS = ['/mynetwork/', '/messaging/', '/notifications/'];
export const GUEST_PATHS = ['/login', '/signup', '/uas/login', '/authwall'];
export const LIMITS = { url: 2048, title: 500, text: 300, time: 40, lines: 8, headings: 20, cards: 60, detailHtml: 60000 };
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

const PAGE_SOURCE = String.raw`${readChecksum.toString()}
  const memberPaths = ${JSON.stringify(MEMBER_PATHS)};
  const guestPaths = ${JSON.stringify(GUEST_PATHS)};
  const limits = ${JSON.stringify(LIMITS)};
  const clip = (value, max) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) : text;
  };
  const pageLinks = () => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const count = (paths) => anchors.filter((anchor) => /(^|\.)linkedin\.com$/i.test(anchor.hostname) && paths.some((path) => anchor.pathname.startsWith(path))).length;
    return { member: count(memberPaths), guest: count(guestPaths) };
  };`;

export const CHROME_READ_SCRIPT = String.raw`(() => {
  ${PAGE_SOURCE}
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
  const located = Array.from(document.querySelectorAll('[aria-label]')).find((element) => (element.getAttribute('aria-label') || '').startsWith('Location '));
  const read = {
    url: clip(location.href, limits.url),
    title: clip(document.title, limits.title),
    links: pageLinks(),
    locationLabel: located ? clip(located.getAttribute('aria-label'), limits.text) : null,
    headings: Array.from(document.querySelectorAll('h1, h2, h3')).map((heading) => clip(heading.textContent, limits.text)).filter(Boolean).slice(0, limits.headings),
    cards: Array.from(seen.values()).slice(0, limits.cards),
  };
  return { read, sum: readChecksum(JSON.stringify(read)) };
})()`;

export const CHROME_DETAIL_READ_SCRIPT = String.raw`(() => {
  ${PAGE_SOURCE}
  ${DETAIL_FINDER_SOURCE}
  const kept = ['aria-label', 'href', 'data-testid', 'componentkey'];
  const compact = (element) => {
    const copy = element.cloneNode(true);
    copy.querySelectorAll('svg, img, picture, video, audio, canvas, style, script, template, iframe, noscript').forEach((node) => node.remove());
    for (const node of [copy, ...copy.querySelectorAll('*')]) {
      for (const name of node.getAttributeNames()) {
        if (!kept.includes(name)) node.removeAttribute(name);
      }
    }
    return copy.outerHTML;
  };
  const parts = [];
  if (box) {
    const keyed = top ? [top, ...top.querySelectorAll('[componentkey]')] : [];
    const keys = keyed
      .map((element) => (element.getAttribute('componentkey') || '').replace(/[^A-Za-z0-9_-]/g, ''))
      .filter((key) => key.startsWith('JobDetails'))
      .map((key) => '<i componentkey="' + key + '"></i>');
    const controls = top ? Array.from(top.querySelectorAll('button[aria-label], a[aria-label]')).filter((element) => /^\s*(?:Easy Apply|Apply)\b/i.test(element.getAttribute('aria-label') || '')).map(compact) : [];
    ${TOP_CARD_BADGE_SOURCE}
    const badges = collectTopCardBadges(top, clip).map(compact);
    parts.push('<section aria-label="Primary content">' + keys.join('') + badges.join('') + controls.join('') + '</section>');
    if (heading) parts.push('<h2>About the job</h2>');
    parts.push(compact(box));
  }
  const read = {
    url: clip(location.href, limits.url),
    title: clip(document.title, limits.title),
    links: pageLinks(),
    html: parts.join('\n').slice(0, limits.detailHtml),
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

function checkSum(entry, label) {
  if (!isObject(entry) || !isObject(entry.read)) reject(label, 'must be the object the read script returned, with read and sum.');
  if (typeof entry.sum !== 'string' || !/^[0-9a-f]{8}$/.test(entry.sum)) reject(label, 'has no valid sum; paste the read script result exactly as the tool returned it.');
  if (readChecksum(JSON.stringify(entry.read)) !== entry.sum) {
    reject(label, 'does not match its sum; paste the read script result exactly as the tool returned it, without retyping or reordering anything, or read that page again.');
  }
  return entry.read;
}

function checkPage(read, label) {
  checkText(read.url, `${label} read.url`, LIMITS.url, false);
  checkText(read.title, `${label} read.title`, LIMITS.title, false);
  if (!isObject(read.links)) reject(`${label} read.links`, 'must be an object.');
  checkCount(read.links.member, `${label} read.links.member`);
  checkCount(read.links.guest, `${label} read.links.guest`);
}

export function validateReadEntry(entry, label) {
  const read = checkSum(entry, label);
  checkPage(read, label);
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

export function validateDetailReadEntry(entry, label) {
  const read = checkSum(entry, label);
  checkPage(read, label);
  checkText(read.html, `${label} read.html`, LIMITS.detailHtml, false);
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
  const headingText = Array.isArray(read.headings) ? read.headings.join(' ') : '';
  const check = classifyLinkedInPage({ url: read.url, title: read.title, sessionCookie: member, text: headingText });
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

function buildPlan(home, profileIds, pages, priorities = readPriorities(home)) {
  const pageCount = parsePages(pages);
  const selected = selectProfiles(readDocument(home, 'profiles').profiles, profileIds);
  const linkedinProfiles = orderLinkedInProfiles(selected, priorities);
  const targets = [];
  for (const profile of linkedinProfiles) {
    for (const target of buildSearchUrls(profile, { pages: pageCount })) {
      targets.push({ n: targets.length, profileId: profile.id, profileName: profile.name, location: target.location, locationMode: profile.search.locationMode ?? 'all', page: target.page, url: target.url });
    }
  }
  const planId = readChecksum(JSON.stringify(targets.map((target) => [target.profileId, target.location, target.locationMode, target.page, target.url])));
  return {
    selected,
    priorities,
    plan: { browser: 'chrome', planId, pages: pageCount, profileIds: selected.map((profile) => profile.id), sessionUrl: FEED_URL, targets, readScript: CHROME_READ_SCRIPT },
  };
}

function dailyPageBudgetReason(pageLoads) {
  return `Today's cautious limit of ${pageLoads.limit} LinkedIn page loads is used up until ${pageLoads.resetsAtLocal.local} (${pageLoads.resetsAtLocal.timeZone}, ${pageLoads.resetsAt}). ${pageLoads.note}`;
}

export function planChromeRun({ home, profileIds = [], pages = 1, clock = () => new Date(), timeZone = systemTimeZone() }) {
  const built = buildPlan(home, profileIds, pages);
  const gate = checkLinkedInAccessGate(normalizeLimits(readOptionalDocument(home, 'pending').limits), {
    now: clock().toISOString(),
    timeZone,
    kind: 'discover',
  });
  if (!gate.ok) throw new UserError(gate.reason);
  const maxSearchPages = Math.max(0, gate.pageLoads.remaining - 1);
  if (maxSearchPages === 0) throw new UserError(dailyPageBudgetReason(gate.pageLoads));
  return { ...built.plan, maxSearchPages };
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

function readTargets({ summary, found, selected, targets, reads, blocklist = [], timeZone = 'UTC', maxSearchPages = Infinity, budgetReason = null }) {
  const entries = new Map();
  const gates = new Map();
  const finished = new Set();
  const profileById = new Map(selected.map((profile) => [profile.id, profile]));
  let stoppedCheck = null;
  let cleanPages = 0;
  for (const target of targets) {
    const key = JSON.stringify([target.profileId, target.location]);
    if (finished.has(key)) continue;
    if (!entries.has(target.profileId)) {
      const entry = newProfileEntry(profileById.get(target.profileId));
      entries.set(target.profileId, entry);
      gates.set(target.profileId, locationGate(entry));
      summary.profiles.push(entry);
    }
    const gate = gates.get(target.profileId);
    if (gate.skips(target.location)) continue;
    if (summary.totals.pages >= maxSearchPages) {
      const base = linkedInResult(summary);
      return {
        result: {
          ...base,
          status: base.status === 'error' ? 'error' : 'ok',
          complete: false,
          reason: [base.reason, budgetReason].filter(Boolean).join(' '),
        },
        stoppedCheck,
        cleanPages,
      };
    }
    const read = reads.get(target.n);
    if (!read) {
      throw new UserError(`Page ${target.n} (${target.profileName}, ${target.location}, page ${target.page + 1}) is missing; read it, or stop only at a sign-in, verification, captcha or non-LinkedIn page.`);
    }
    summary.totals.pages += 1;
    const search = newSearch(target);
    entries.get(target.profileId).searches.push(search);
    const check = checkChromePage(read);
    if (check.state !== 'ok') {
      stoppedCheck = { check, url: read.url || target.url };
      return { result: stopRun(summary, check, target.profileId, target.url), stoppedCheck, cleanPages };
    }
    if (!readMatchesTarget(read.url, target.url)) {
      throw new UserError(`Page ${target.n} was read at ${read.url}, which is not the search the plan lists for it (${target.url}); check that each result is pasted with its own n.`);
    }
    cleanPages += 1;
    const jobsPage = onJobsPage(read.url);
    const parsed = jobsPage ? cardsFromRead(read) : { cards: [], incomplete: [], emptyMarker: false, locationFilter: null };
    const page = jobsPage ? { emptyMarker: parsed.emptyMarker, locationFilter: parsed.locationFilter } : null;
    const done = recordPage({
      search,
      location: target.location,
      profileId: target.profileId,
      profile: profileById.get(target.profileId) ?? null,
      parsed,
      page,
      found,
      finalUrl: read.url,
      blocklist,
      now: summary.startedAt,
      timeZone,
    });
    gate.record(target.location, search);
    if (done) finished.add(key);
  }
  return { result: linkedInResult(summary), stoppedCheck, cleanPages };
}

export async function ingestChromeRun({ home, profileIds = [], pages = 1, input, clock = () => new Date(), timeZone = systemTimeZone(), fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { selected, priorities, plan } = buildPlan(home, profileIds, pages);
  const config = readDocument(home, 'config');
  if (!isObject(input)) throw new UserError('The ingest input must be one JSON object with planId, session and pages.');
  if (input.planId !== plan.planId) {
    throw new UserError('The plan changed since discover plan ran (search profiles or the --profile and --pages options differ); run discover plan again and read the pages again.');
  }
  const session = validateReadEntry(input.session, 'The session read');
  const reads = readPages(input, plan.targets);
  const gateNow = clock().toISOString();
  const gate = checkLinkedInAccessGate(normalizeLimits(readOptionalDocument(home, 'pending').limits), { now: gateNow, timeZone, kind: 'discover' });
  if (!gate.ok) throw new UserError(gate.reason);
  const maxSearchPages = Math.max(0, gate.pageLoads.remaining - 1);
  const budgetReason = dailyPageBudgetReason(gate.pageLoads);
  if (maxSearchPages === 0) throw new UserError(budgetReason);
  return withRunLock(home, async () => {
    const summary = newRunSummary({ startedAt: clock().toISOString(), pages: plan.pages, headed: false, profileIds: plan.profileIds, browser: 'chrome' });
    const computeDetailLimits = () =>
      linkedinDetailToday({ config, applications: readDocument(home, 'applications'), pending: readOptionalDocument(home, 'pending'), now: summary.startedAt, timeZone });
    const detail = computeDetailLimits();
    summary.descriptions.jobPages.limit = detail.limit;
    const linkedin = {
      source: 'linkedin',
      read: async (found) => {
        const sessionCheck = checkChromeSession(session);
        const nowIso = clock().toISOString();
        if (sessionCheck.state !== 'ok') {
          const issue = classifyLinkedInIssue({ pageState: sessionCheck, url: session.url || FEED_URL });
          updateLinkedInAccess(home, (limits) => {
            recordLinkedInPageLoads(limits, 1 + reads.size, nowIso);
            if (issue && (issue.case === CASE_REFUSED || issue.case === CASE_NETWORK)) {
              recordLinkedInRest(limits, issue, { now: nowIso, sourceCommand: 'chrome-ingest', timeZone });
            }
          });
          return stopRun(summary, sessionCheck, null, FEED_URL);
        }
        const { result, stoppedCheck, cleanPages } = readTargets({ summary, found, selected, targets: plan.targets, reads, blocklist: config.companyBlocklist, timeZone, maxSearchPages, budgetReason });
        updateLinkedInAccess(home, (limits) => {
          recordLinkedInPageLoads(limits, 1 + reads.size, nowIso);
          if (stoppedCheck) {
            const issue = classifyLinkedInIssue({ pageState: stoppedCheck.check, url: stoppedCheck.url });
            if (issue && (issue.case === CASE_REFUSED || issue.case === CASE_NETWORK)) {
              recordLinkedInRest(limits, issue, { now: nowIso, sourceCommand: 'chrome-ingest', timeZone });
            }
            if (issue?.case !== CASE_NETWORK && cleanPages > 0) {
              recordLinkedInDiscovery(limits, nowIso);
            }
          } else {
            clearLinkedInRestOnSuccess(limits, nowIso);
            recordLinkedInDiscovery(limits, nowIso);
          }
        });
        return result;
      },
    };
    const sources = [linkedin, ...boardSources({ boards: listBoards(config), profiles: selected, summary, fetchImpl, sleep })];
    return runDiscovery({ home, summary, sources, blocklist: config.companyBlocklist, clock, timeZone, profiles: selected, priorities, detail: computeDetailLimits });
  });
}

function loadChromeRun(home, runId) {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new UserError('--run must be the run id that discover ingest printed, like 20261212T081500Z.');
  let run;
  try {
    run = JSON.parse(readFileSync(join(home, 'runs', `${runId}.json`), 'utf8'));
  } catch {
    throw new UserError(`runs/${runId}.json is missing or could not be read; use the run id that discover ingest printed.`);
  }
  if (!isObject(run) || run.kind !== 'discover' || run.id !== runId || !isObject(run.options) || run.options.browser !== 'chrome') {
    throw new UserError(`Run ${runId} is not a Claude in Chrome discovery run; an agent-browser discover run reads its LinkedIn job pages itself.`);
  }
  const pages = isObject(run.descriptions) ? run.descriptions.jobPages : null;
  if (!isObject(pages)) throw new UserError(`Run ${runId} was written by an older cv-apply that had no LinkedIn job pages; run discover plan and discover ingest again.`);
  const hasSavedSeen = isObject(run.descriptions.linkedinSeen);
  if (pages.opened > 0 || pages.stop !== null || run.descriptions.detailIngestedAt !== undefined || (!hasSavedSeen && pages.reason !== null)) {
    throw new UserError(`Run ${runId} already has its LinkedIn job pages read; run discover plan and discover ingest again for a new run.`);
  }
  return run;
}

function detailPlanId(runId, jobs) {
  return readChecksum(JSON.stringify([runId, jobs.map((job) => [job.id, detailPageUrl(job.sourceId)])]));
}

function detailTargets(jobs) {
  return jobs.map((job, n) => ({ n, jobId: job.id, url: detailPageUrl(job.sourceId) }));
}

function detailRunInputs(run, liveJobs) {
  const savedSeen = isObject(run.descriptions) && isObject(run.descriptions.linkedinSeen) ? run.descriptions.linkedinSeen : null;
  if (savedSeen && Array.isArray(savedSeen.distinct)) {
    return {
      sightings: Number.isInteger(savedSeen.sightings) ? savedSeen.sightings : savedSeen.distinct.length,
      distinct: savedSeen.distinct,
      checkLastSeen: true,
    };
  }
  const seen = Object.values(liveJobs).filter((job) => isObject(job) && job.source === 'linkedin' && job.lastSeenAt === run.startedAt);
  return {
    sightings: seen.length,
    distinct: seen.map((job) => ({
      id: job.id,
      sourceId: job.sourceId,
      title: job.title ?? null,
      company: job.company ?? null,
      normalizedCompany: job.normalizedCompany ?? null,
      workType: job.workType ?? null,
      postedAt: job.postedAt ?? null,
      profileIds: Array.isArray(job.profileIds) ? [...job.profileIds] : [],
      mergeOutcome: 'seen-again',
      repostOf: null,
    })),
    checkLastSeen: false,
  };
}

function buildDetailPlan(home, runId, { readJobIds = [], clock = () => new Date(), timeZone = systemTimeZone() } = {}) {
  const priorities = readPriorities(home);
  const run = loadChromeRun(home, runId);
  const nowIso = clock().toISOString();
  const pendingDoc = readOptionalDocument(home, 'pending');
  const gate = checkLinkedInAccessGate(normalizeLimits(pendingDoc.limits), { now: nowIso, timeZone, kind: 'detail' });
  if (gate.code === 'rest') throw new UserError(gate.reason);
  const config = readDocument(home, 'config');
  const applicationsDoc = readDocument(home, 'applications');
  const today = linkedinDetailToday({ config, applications: applicationsDoc, pending: pendingDoc, now: nowIso, timeZone });
  const linkedin = Array.isArray(run.sources) ? run.sources.find((entry) => isObject(entry) && entry.source === 'linkedin') : undefined;
  const linkedinOk = Boolean(linkedin) && linkedin.status === 'ok';
  const searchStatus = linkedinOk ? 'ok' : (linkedin?.status ?? 'error');
  const searchReason = linkedinOk ? (linkedin.reason ?? null) : `LinkedIn was not read in run ${runId}, so no LinkedIn job pages are opened.`;
  const profileIds = Array.isArray(run.options.profileIds) ? run.options.profileIds : [];
  const profiles = readDocument(home, 'profiles').profiles.filter((profile) => profileIds.includes(profile.id));
  const liveJobs = readDocument(home, 'jobs').jobs;
  const appliedIds = appliedJobIds(applicationsDoc, { jobs: liveJobs });
  const validatedReadJobIds =
    Array.isArray(readJobIds) && readJobIds.length > 0
      ? validateRequestedDetailJobs(readJobIds, { liveJobs, blocklist: config.companyBlocklist, appliedIds, max: MAX_REQUESTED_DETAIL_JOBS })
      : [];
  const { requestedIds, staleIds } = resolveRequestedDetailIds({
    inlineIds: validatedReadJobIds,
    liveJobs,
    blocklist: config.companyBlocklist,
    appliedIds,
    max: MAX_REQUESTED_DETAIL_JOBS,
  });
  const inputs = detailRunInputs(run, liveJobs);
  const usedCounts = priorities
    ? countPriorityUsedToday({ priorities, applicationsDoc, pendingDoc, jobsDoc: { jobs: liveJobs }, now: nowIso, timeZone })
    : null;
  const classify = (limit) =>
    classifyLinkedInDetailRun({
      sightings: inputs.sightings,
      distinct: inputs.distinct,
      liveJobs,
      profiles,
      blocklist: config.companyBlocklist,
      limit,
      perRun: today.perRun,
      detailReason: today.reason,
      searchStatus,
      searchReason,
      runStartedAt: run.startedAt,
      checkLastSeen: inputs.checkLastSeen,
      priorities,
      usedCounts,
      requestedJobIds: requestedIds,
      appliedIds,
    });
  const rankedClass = classify(today.perRun);
  const planClass = today.limit === today.perRun ? rankedClass : classify(today.limit);
  const ranked = rankedClass.picked;
  const picked = planClass.picked;
  const eligible = ranked.jobs.length + ranked.deferred;
  const plan = {
    browser: 'chrome',
    runId,
    planId: detailPlanId(runId, picked.jobs),
    limit: today.limit,
    deferred: picked.deferred,
    reason: planClass.reason,
    counts: planClass.counts ?? emptyJobPageCounts(),
    jobs: planClass.jobs ?? [],
    targets: detailTargets(picked.jobs),
    readScript: CHROME_DETAIL_READ_SCRIPT,
  };
  return { picked, ranked, eligible, plan, classify, staleRequestedIds: staleIds };
}

export function planChromeDetails({ home, runId, readJobIds = [], clock = () => new Date(), timeZone = systemTimeZone() }) {
  return buildDetailPlan(home, runId, { readJobIds, clock, timeZone }).plan;
}

function detailReads(input, plan, picked) {
  if (!Array.isArray(input.pages) || input.pages.length === 0) {
    throw new UserError('The detail ingest input needs a pages list that starts with job page 0; when discover detail plan printed no targets, skip discover detail ingest.');
  }
  const owners = new Map(picked.jobs.map((job, n) => [job.sourceId, n]));
  return input.pages.map((entry, index) => {
    if (!isObject(entry) || entry.n !== index) throw new UserError(`pages[${index}] needs n ${index}: paste the job pages in plan order, starting at 0, without gaps.`);
    if (index >= plan.targets.length) throw new UserError(`pages[${index}] has no job page in the plan, which lists ${plan.targets.length}.`);
    const read = validateDetailReadEntry(entry, `Job page ${index}`);
    const shown = jobIdOfUrl(read.url);
    if (shown !== null && shown !== picked.jobs[index].sourceId && owners.has(shown)) {
      throw new UserError(`Job page ${index} was read at ${read.url}, which is job page ${owners.get(shown)} of the plan; check that each result is pasted with its own n.`);
    }
    return read;
  });
}

export async function ingestChromeDetails({ home, runId, readJobIds = [], input, clock = () => new Date(), timeZone = systemTimeZone() }) {
  const { picked, ranked, eligible, plan, classify, staleRequestedIds } = buildDetailPlan(home, runId, { readJobIds, clock, timeZone });
  if (!isObject(input)) throw new UserError('The detail ingest input must be one JSON object with planId and pages.');
  let jobs = input.planId === plan.planId ? picked.jobs : null;
  let limit = plan.limit;
  for (let n = 1; jobs === null && n <= ranked.jobs.length; n += 1) {
    if (detailPlanId(runId, ranked.jobs.slice(0, n)) === input.planId) {
      jobs = ranked.jobs.slice(0, n);
      limit = n;
    }
  }
  if (jobs === null) {
    throw new UserError('The job pages to read changed since discover detail plan ran; run discover detail plan again and read its pages again.');
  }
  const targets = detailTargets(jobs);
  const reads = detailReads(input, { targets }, { jobs });
  const effectiveClass = limit === plan.limit ? { counts: plan.counts, jobs: plan.jobs, tierById: new Map(plan.jobs.filter((e) => e.match).map((e) => [e.jobId, e.match])) } : classify(limit);
  return withRunLock(home, async () => {
    const run = loadChromeRun(home, runId);
    const byUrl = new Map(reads.map((read, n) => [targets[n].url, read]));
    const walk = (onPage) =>
      readDetailPages({
        picked: { jobs: jobs.slice(0, reads.length), deferred: eligible - jobs.length },
        limit,
        openPage: (url) => {
          const read = byUrl.get(url);
          return { check: { ...checkChromePage(read), url: read.url }, read: { url: read.url, html: read.html } };
        },
        onPage,
        sleep: async () => {},
        now: () => 0,
        networkRetries: { used: 0, max: 0, delayMs: 0 },
      });
    const checked = await walk(undefined);
    const tail = jobs.length - reads.length;
    const short = tail > 0 && checked.stop === null && checked.reason === null;
    if (short && input.timeUp !== true) {
      throw new UserError(`Job page ${reads.length} (${targets[reads.length].url}) is missing; read it, or stop only at a sign-in, verification, captcha or non-LinkedIn page, after two job pages in a row with an empty html, or at the time limit with "timeUp": true.`);
    }
    const saver = detailPageSaver(home, { now: () => clock().toISOString(), observedAt: run.startedAt });
    const result = await walk(saver.onPage);
    if (result.stop === null && checked.stop !== null) result.stop = checked.stop;
    result.deferred += tail;
    const notes = result.reason ? [result.reason] : [];
    if (short) notes.push(DETAIL_BUDGET_REASON);
    notes.push(...saver.counts.errors);
    const prelimReason = notes.length > 0 ? notes.join(' ') : null;
    const prelimReconciled = reconcileDetailOutcome({
      counts: effectiveClass.counts,
      jobs: effectiveClass.jobs,
      tierById: effectiveClass.tierById,
      result: { ...result, reason: prelimReason },
      savedIds: saver.savedIds,
    });
    const deferredIds =
      result.opened > 0
        ? [...new Set(prelimReconciled.jobs.filter((entry) => entry.outcome === 'deferred' && (entry.reason === 'limit' || entry.reason === 'budget')).map((entry) => entry.jobId))]
        : [];
    const clearRequestedIds = [
      ...new Set([
        ...staleRequestedIds,
        ...prelimReconciled.jobs.filter((entry) => ['saved', 'failed', 'already-described', 'excluded'].includes(entry.outcome)).map((entry) => entry.jobId),
      ]),
    ];
    let removed = 0;
    try {
      removed = saveDescriptionReads(home, {
        textsBySource: new Map(),
        details: new Map(),
        failed: [],
        deferredIds,
        clearRequestedIds,
        now: clock().toISOString(),
        observedAt: run.startedAt,
      }).removed;
    } catch (err) {
      notes.push(`jobs.json was not updated with job descriptions: ${err instanceof Error ? err.message : String(err)}`);
    }
    const saved = saver.counts.saved;
    const finalReason = notes.length > 0 ? notes.join(' ') : null;
    const reconciled =
      finalReason === prelimReason
        ? prelimReconciled
        : reconcileDetailOutcome({
            counts: effectiveClass.counts,
            jobs: effectiveClass.jobs,
            tierById: effectiveClass.tierById,
            result: { ...result, reason: finalReason },
            savedIds: saver.savedIds,
          });
    Object.assign(run.descriptions.jobPages, {
      limit,
      opened: result.opened,
      saved,
      failed: result.failed.length,
      failures: result.failures,
      deferred: result.deferred,
      reason: finalReason,
      stop: result.stop,
      counts: reconciled.counts,
      jobs: reconciled.jobs,
    });
    run.descriptions.detailIngestedAt = clock().toISOString();
    run.descriptions.saved += saved;
    run.descriptions.removed += removed;
    if (result.stop) {
      recordDetailStop(run, result.stop);
      run.outcome = 'stopped';
    }
    const detailNowIso = clock().toISOString();
    updateLinkedInAccess(home, (limits) => {
      recordLinkedInPageLoads(limits, reads.length, detailNowIso);
      if (result.stop) {
        const issue = classifyLinkedInIssue({ pageState: result.stop, url: result.stop.url });
        if (issue && (issue.case === CASE_REFUSED || issue.case === CASE_NETWORK)) {
          recordLinkedInRest(limits, issue, { now: detailNowIso, sourceCommand: 'chrome-detail-ingest', timeZone });
        }
      } else if (result.issue && (result.issue.case === CASE_REFUSED || result.issue.case === CASE_NETWORK)) {
        recordLinkedInRest(limits, result.issue, { now: detailNowIso, sourceCommand: 'chrome-detail-ingest', timeZone });
      } else if (result.opened > 0) {
        clearLinkedInRestOnSuccess(limits, detailNowIso);
      }
    });
    rewriteRunSummary(home, run);
    return { summary: run, exitCode: result.stop ? EXIT_CODES.stopped : EXIT_CODES.completed };
  });
}
