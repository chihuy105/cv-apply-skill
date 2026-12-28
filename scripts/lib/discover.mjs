import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DISCOVER_LOCK_DIR, UserError, assertNoApplyLock, discoverLockLive, readDocument, readOptionalDocument, siteBrowserProfile, updateDocument, withLock } from './store.mjs';
import { MIN_AGENT_BROWSER, applySettings, compareVersions, linkedinDetailToday, listBoards, listSources, normalizeCompanyName } from './settings.mjs';
import { LINKEDIN_END_HOUR, LINKEDIN_START_HOUR, localDateOf, localHourOf, normalizeLimits, systemTimeZone, utcDateOf } from './apply-limits.mjs';
import { checkReachable as defaultCheckReachable } from './autopilot.mjs';
import {
  CASE_NETWORK,
  CASE_REFUSED,
  NETWORK_RETRY_DELAY_MS,
  checkLinkedInAccessGate,
  classifyLinkedInIssue,
  classifyLinkedInPage,
  clearLinkedInRestOnSuccess,
  createLinkedInAttempt,
  createLinkedInNetworkPolicy,
  hasSessionCookie,
  linkedinPageBudgetStatus,
  recordLinkedInDiscovery,
  recordLinkedInPageLoads,
  recordLinkedInRest,
  resolveLinkedInNetworkPolicy,
  updateLinkedInAccess,
} from './linkedin-guard.mjs';
import { cardEligibleForFallback } from './firm-limits.mjs';
import { FILTER_KEYS, FILTER_WORDS, MAX_PAGES, PAGE_SIZE, buildSearchUrls, droppedFiltersFromChecks, formatFilterCheck, inspectSearchFilters } from './search-url.mjs';
import { appliedJobIds, formatRunMarkdown, jobKey, locationHonoured, mergeJobs, parseSearchResults, reconcileJobWorkType } from './jobs.mjs';
import { closeUnseenJobs, createDuplicateIndex } from './dedupe.mjs';
import { BOARD_NAME, identifyJobUrl, jobRoutes, SOURCES, TOPDEV_CLOSED_MESSAGE, isRetiredSource, sourceLabel } from './sources.mjs';
import { acceptsBoardDescription, pruneDescriptions, saveBoardDescriptions } from './descriptions.mjs';
import { boardSources } from './ats.mjs';
import { emptyItviecPagesResult, pruneFallbackEvidence } from './vn-boards.mjs';
import {
  MAX_REQUESTED_DETAIL_JOBS,
  candidateFromLive,
  checkSingleDetailJob,
  classifyLinkedInDetailRun,
  collectLinkedInSightings,
  detailPageUrl,
  emptyDetailResult,
  emptyJobPageCounts,
  readLinkedInDetails,
  reconcileDetailOutcome,
  resolveRequestedDetailIds,
  validateRequestedDetailJobs,
} from './linkedin-detail.mjs';
import { safeBrowserErrorDetail, safeErrorText, safeReportText, safeSearchUrl, sanitizeRunSummaryInPlace } from './safe-report.mjs';
import { countPriorityUsedToday, orderLinkedInProfiles, readPriorities } from './priorities.mjs';

export const EXIT_CODES = { completed: 0, failed: 1, stopped: 3, 'layout-unrecognised': 4, 'location-ignored': 4 };
export const DEFAULT_TIMEOUTS = { open: 60000, eval: 120000, close: 15000, other: 30000 };
export const SETTLE_MS = 2500;
export const MIN_DELAY_MS = 3000;
export const DELAY_SPREAD_MS = 4000;
export const DISCOVER_SOURCES = ['linkedin', 'greenhouse', 'lever', 'ashby', 'itviec'];
export const RUN_ID = /^\d{8}T\d{6}Z(?:-\d{1,2})?$/;
const NO_SESSION = /no (?:active |running )?(?:browser|session)|not running|not open|no such session|session not found/i;
const PROFILE_IN_USE = /SingletonLock|ProcessSingleton|profile (?:directory )?is (?:already )?in use/i;
const COVERED_ELEMENT = /\bis covered by (<[^>\r\n]+>)/;

export const CARD_FINDER_SOURCE = String.raw`const jobLink = /\/jobs\/view\/(?:[^\/?"]*-)?(\d{6,})/;
  const idOf = (element) => {
    const key = /^job-card-component-ref-(\d{6,})$/.exec(element.getAttribute('componentkey') || '');
    if (key) return key[1];
    const direct = element.getAttribute('data-occludable-job-id') || element.getAttribute('data-job-id');
    if (direct) return direct;
    const link = element.querySelector('a[href*="/jobs/view/"]');
    const match = link ? jobLink.exec(link.getAttribute('href') || '') : null;
    return match ? match[1] : null;
  };
  const candidates = () => {
    const components = Array.from(document.querySelectorAll('[componentkey^="job-card-component-ref-"]'));
    if (components.length > 0) return components;
    const occludable = Array.from(document.querySelectorAll('[data-occludable-job-id]'));
    if (occludable.length > 0) return occludable;
    const cards = Array.from(document.querySelectorAll('[data-job-id]'));
    if (cards.length > 0) return cards;
    return Array.from(document.querySelectorAll('a[href*="/jobs/view/"]')).map((link) => link.closest('li') || link.parentElement).filter(Boolean);
  };`;

export const LOAD_CARDS_SCRIPT = String.raw`(async () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  ${CARD_FINDER_SOURCE}
  const seen = new Map();
  for (let round = 0; round < 6; round += 1) {
    let changed = false;
    for (const element of candidates()) {
      const id = idOf(element);
      if (!id) continue;
      const known = seen.get(id);
      if (known !== undefined && known.includes('/jobs/view/')) continue;
      element.scrollIntoView({ block: 'center' });
      await pause(150);
      const html = element.outerHTML;
      if (known === undefined || html.length > known.length) {
        seen.set(id, html);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return Array.from(seen.values()).join('\n');
})()`;

export class BrowserError extends Error {}

function lastLine(text) {
  const lines = String(text ?? '').trim().split('\n');
  return lines[lines.length - 1].trim();
}

export function readString(data, key) {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    if (typeof data[key] === 'string') return data[key];
    for (const value of Object.values(data)) {
      if (typeof value === 'string') return value;
    }
  }
  throw new BrowserError(`agent-browser returned no ${key}.`);
}

export function createAgentBrowserCall({ bin = 'agent-browser', session, profileDir, headed = false, timeouts = {}, spawn = spawnSync }) {
  if (typeof session !== 'string' || !session.trim()) throw new Error('An agent-browser session name is required.');
  const limits = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const launch = ['--profile', profileDir, ...(headed ? ['--headed'] : []), '--no-webmcp'];
  function call(name, args, { input, timeout = limits.other, quiet = false } = {}) {
    const result = spawn(bin, ['--session', session, '--json', ...launch, ...args], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', input, maxBuffer: 64 * 1024 * 1024 });
    if (result.error) {
      const reason = result.error.code === 'ETIMEDOUT'
        ? `timed out after ${timeout} ms`
        : (safeBrowserErrorDetail(result.error.message) || safeErrorText(result.error, 'spawn failed'));
      throw new BrowserError(`agent-browser ${name} failed: ${reason}`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
    if (result.status !== 0 || !parsed || typeof parsed !== 'object' || parsed.success === false) {
      if (PROFILE_IN_USE.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
        throw new BrowserError(`agent-browser ${name} failed: the browser profile folder ${profileDir} is already open in another agent-browser window, for example one an older cv-apply version left open under the session name cv-apply. Close that window (agent-browser --session cv-apply --profile "${profileDir}" close) and try again.`);
      }
      const rawDetail = quiet ? '' : parsed && typeof parsed.error === 'string' ? parsed.error : lastLine(result.stderr) || lastLine(result.stdout);
      const detail = safeBrowserErrorDetail(rawDetail);
      const code = result.status !== 0 ? ` (exit ${result.status})` : '';
      const err = new BrowserError(`agent-browser ${name} failed${code}${detail ? `: ${detail}` : ''}`);
      const coveredMatch = COVERED_ELEMENT.exec(rawDetail);
      if (coveredMatch) {
        Object.defineProperty(err, 'coveredBy', { value: coveredMatch[1], enumerable: false });
      }
      throw err;
    }
    return parsed.data;
  }
  return { call, limits };
}

export function createAgentBrowser({ bin = 'agent-browser', session, profileDir, headed = false, timeouts = {}, spawn = spawnSync }) {
  const { call, limits } = createAgentBrowserCall({ bin, session, profileDir, headed, timeouts, spawn });
  return {
    close() {
      try {
        call('close', ['close'], { timeout: limits.close });
      } catch (err) {
        if (!(err instanceof BrowserError) || !NO_SESSION.test(err.message)) throw err;
      }
    },
    open(url) {
      call('open', ['open', url], { timeout: limits.open });
    },
    url() {
      return readString(call('get url', ['get', 'url']), 'url');
    },
    title() {
      return readString(call('get title', ['get', 'title']), 'title');
    },
    cookies() {
      return call('cookies', ['cookies'], { quiet: true });
    },
    evaluate(script, { timeout = limits.eval } = {}) {
      return readString(call('eval', ['eval', '--stdin'], { input: script, timeout }), 'result');
    },
    cdpUrl() {
      return readString(call('get cdp-url', ['get', 'cdp-url']), 'url');
    },
    wait(ms) {
      call('wait', ['wait', String(ms)], { timeout: ms + limits.other });
    },
    loadCards() {
      return this.evaluate(LOAD_CARDS_SCRIPT);
    },
    bodyHtml() {
      return readString(call('get html', ['get', 'html', 'body']), 'html');
    },
  };
}

export async function withRunLock(home, fn) {
  const lock = join(home, DISCOVER_LOCK_DIR);
  const owner = join(lock, 'owner.json');
  for (let attempt = 0; ; attempt += 1) {
    try {
      withLock(home, () => {
        assertNoApplyLock(home);
        mkdirSync(lock, { mode: 0o700 });
        writeFileSync(owner, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
      });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let pid = null;
      try {
        pid = JSON.parse(readFileSync(owner, 'utf8')).pid;
      } catch {
        pid = null;
      }
      const stale = !discoverLockLive(home);
      if (attempt === 0 && stale) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      throw new UserError(`Another discovery run is in progress${Number.isInteger(pid) ? ` (process ${pid})` : ''}; wait for it to finish, or delete ${lock} if no cv-apply discover command is running.`);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function parsePages(raw) {
  const text = String(raw ?? '').trim();
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGES) throw new UserError(`--pages must be a whole number from 1 to ${MAX_PAGES}.`);
  return value;
}

export function newRunSummary({ startedAt, pages, headed, profileIds, browser }) {
  return {
    schemaVersion: 2,
    kind: 'discover',
    id: null,
    startedAt,
    finishedAt: null,
    outcome: 'completed',
    stop: null,
    error: null,
    allSourcesFailed: false,
    options: { pages, headed, profileIds, browser, sources: [] },
    sources: [],
    profiles: [],
    boards: [],
    searches: [],
    totals: { pages: 0, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0, incomplete: 0, unrecognisedPages: 0, locationIgnored: 0, filtersDropped: 0 },
    newJobs: [],
    descriptions: { saved: 0, fromBoardLists: 0, readOneByOne: 0, deferred: 0, failed: 0, removed: 0, reason: null, jobPages: { limit: 0, opened: 0, saved: 0, failed: 0, failures: [], deferred: 0, reason: null, stop: null, counts: emptyJobPageCounts(), jobs: [] } },
    files: null,
  };
}

export function newSourceEntry(source) {
  return { source, label: sourceLabel(source), status: 'ok', complete: false, reason: null, found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0, closed: 0 };
}

export function newProfileEntry(profile) {
  return { id: profile.id, name: profile.name, locationMode: profile.search.locationMode ?? 'all', skippedLocations: [], searches: [], found: 0, new: 0, seenAgain: 0, reposts: 0, blocked: 0 };
}

export function locationGate(entry) {
  let jobsAt = null;
  return {
    skips(location) {
      if (jobsAt === null || location === jobsAt) return false;
      if (!entry.skippedLocations.includes(location)) entry.skippedLocations.push(location);
      return true;
    },
    record(location, search) {
      const fitCount = Number.isInteger(search.eligibleCards) ? search.eligibleCards : search.cards;
      if (entry.locationMode === 'fallback' && jobsAt === null && fitCount > 0) jobsAt = location;
    },
  };
}

export function newSearch(target) {
  return {
    location: target.location,
    page: target.page,
    url: target.url,
    finalUrl: null,
    cards: 0,
    eligibleCards: 0,
    incomplete: 0,
    empty: false,
    recognised: true,
    locationShown: null,
    filtersDropped: [],
    filterChecks: null,
  };
}

export function recordPage({ search, location, profileId, profile = null, parsed, page, found, finalUrl = null, blocklist = [], now = null, timeZone = 'UTC' }) {
  search.finalUrl = finalUrl ? safeSearchUrl(finalUrl, { source: 'linkedin' }) : null;
  if (page !== null && !locationHonoured(location, { locationFilter: page.locationFilter, cards: parsed.cards })) {
    search.locationShown = page.locationFilter;
    search.recognised = false;
    return true;
  }
  if (page !== null) {
    search.filterChecks = inspectSearchFilters(search.url, finalUrl);
    search.filtersDropped = droppedFiltersFromChecks(search.filterChecks);
  }
  search.cards = parsed.cards.length;
  search.eligibleCards = profile
    ? parsed.cards.filter((card) => cardEligibleForFallback(card, profile, { blocklist, now: now ?? new Date().toISOString(), timeZone })).length
    : parsed.cards.length;
  search.incomplete = parsed.incomplete.length;
  for (const card of parsed.cards) found.push({ profileId, card });
  if (parsed.cards.length === 0) {
    search.empty = page !== null && page.emptyMarker;
    search.recognised = search.empty;
  }
  return parsed.cards.length + parsed.incomplete.length < PAGE_SIZE;
}

export function selectProfiles(profiles, ids) {
  if (ids.length === 0) {
    if (profiles.length === 0) throw new UserError('There are no search profiles yet; do setup step 3 first.');
    return profiles;
  }
  const selected = [];
  for (const id of ids) {
    const profile = profiles.find((item) => item.id === id);
    if (!profile) throw new UserError(`No search profile with id "${id}"; run profile list to see the ids.`);
    if (!selected.includes(profile)) selected.push(profile);
  }
  return selected;
}

export function parseSourceKeys(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const selected = new Set();
  for (const key of raw) {
    if (isRetiredSource(key)) throw new UserError(TOPDEV_CLOSED_MESSAGE);
    if (!DISCOVER_SOURCES.includes(key)) throw new UserError(`--source must be one of: ${DISCOVER_SOURCES.join(', ')}.`);
    selected.add(key);
  }
  return selected;
}

function runBaseOf(startedAt) {
  return startedAt.replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

function guardPage(browser) {
  const url = browser.url();
  const title = browser.title();
  const sessionCookie = hasSessionCookie(browser.cookies());
  return { ...classifyLinkedInPage({ url, title, sessionCookie }), url };
}

export function onJobsPage(url) {
  try {
    return new URL(url).pathname.startsWith('/jobs/');
  } catch {
    return false;
  }
}

const LINKEDIN_UNUSABLE = 'None of the LinkedIn result pages could be used: they had no job cards cv-apply could read.';
const LINKEDIN_NONE_USABLE = 'None of the LinkedIn result pages could be used.';
const LINKEDIN_SOME_UNREADABLE = 'Some LinkedIn result pages had no job cards cv-apply could read.';

export function stopRun(summary, check, profileId, searchUrl) {
  if (summary.stop === null) summary.stop = { state: check.state, reason: check.reason, profileId, searchUrl };
  return { status: 'blocked', reason: check.reason };
}

export function locationIgnoredNote(searches) {
  const shown = new Map();
  for (const search of searches) {
    if (search.locationShown && !shown.has(search.location)) shown.set(search.location, search.locationShown);
  }
  if (shown.size === 0) return null;
  const places = [...shown].map(([asked, seen]) => `${asked} (LinkedIn showed ${seen})`).join(', ');
  const one = shown.size === 1;
  return `LinkedIn searched a different place than asked for ${places}, so no jobs from ${one ? 'that search were' : 'those searches were'} saved; set ${one ? 'that location' : 'those locations'} again from a LinkedIn search URL for the place.`;
}

const FILTER_KINDS = {
  workType: 'work types',
  seniority: 'seniority levels',
  postedWithin: 'older posting dates',
  easyApply: 'non-Easy Apply jobs',
};

function joinList(items, conjunction) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

export function filtersDroppedNote(searches) {
  const dropped = searches.filter((search) => Array.isArray(search.filtersDropped) && search.filtersDropped.length > 0);
  if (dropped.length === 0) return null;
  const names = [...new Set(dropped.flatMap((search) => search.filtersDropped))];
  const filters = `${joinList(names.map((name) => FILTER_WORDS[name] ?? name), 'and')} ${names.length === 1 ? 'filter' : 'filters'}`;
  const kinds = joinList(names.map((name) => FILTER_KINDS[name] ?? name), 'or');
  const pages = dropped
    .map((search) => {
      const details = search.filterChecks
        ? search.filtersDropped.filter((name) => search.filterChecks[name]).map((name) => formatFilterCheck(name, search.filterChecks[name]))
        : [];
      return details.length > 0 ? `${search.location} page ${search.page + 1} (${details.join('; ')})` : `${search.location} page ${search.page + 1}`;
    })
    .join(', ');
  const one = dropped.length === 1;
  return `LinkedIn ignored the ${filters} the search profile asked for on ${pages}, so the jobs saved from ${one ? 'that page' : 'those pages'} may include ${kinds} the profile did not ask for.`;
}

export function filtersUnknownNote(searches) {
  const unknownPages = [];
  const names = new Set();
  for (const search of searches) {
    if (!search.recognised || !search.filterChecks) continue;
    const keys = FILTER_KEYS.filter((key) => search.filterChecks[key]?.status === 'unknown');
    if (keys.length === 0) continue;
    for (const key of keys) names.add(key);
    const details = keys.map((key) => formatFilterCheck(key, search.filterChecks[key]));
    unknownPages.push(`${search.location} page ${search.page + 1} (${details.join('; ')})`);
  }
  if (unknownPages.length === 0) return null;
  const nameList = [...names];
  const filters = `${joinList(nameList.map((name) => FILTER_WORDS[name] ?? name), 'and')} ${nameList.length === 1 ? 'filter' : 'filters'}`;
  return `Could not verify the ${filters} on ${unknownPages.join(', ')}.`;
}

export function linkedInResult(summary) {
  const searches = summary.profiles.flatMap((entry) => entry.searches);
  const misplaced = locationIgnoredNote(searches);
  const ignoredFilters = filtersDroppedNote(searches);
  const unknownFilters = filtersUnknownNote(searches);
  const unreadable = searches.some((search) => !search.recognised && !search.locationShown);
  if (searches.length > 0 && unreadable && searches.every((search) => !search.recognised)) {
    return { status: 'error', reason: misplaced ? `${LINKEDIN_NONE_USABLE} ${LINKEDIN_SOME_UNREADABLE} ${misplaced}` : LINKEDIN_UNUSABLE, layout: true };
  }
  const reason = [unreadable ? LINKEDIN_SOME_UNREADABLE : null, misplaced, ignoredFilters, unknownFilters].filter(Boolean).join(' ') || null;
  const places = {};
  for (const entry of summary.profiles) {
    if (entry.skippedLocations.length > 0) places[entry.id] = [...new Set(entry.searches.map((search) => search.location))];
  }
  const closeScope = Object.keys(places).length > 0 ? { profileIds: summary.options.profileIds, places } : { profileIds: summary.options.profileIds };
  return { status: 'ok', reason, complete: searches.every((search) => search.recognised), closeScope };
}

async function readAll({
  browser,
  profiles,
  pages,
  summary,
  found,
  sleep,
  random,
  blocklist = [],
  timeZone = 'UTC',
  networkRetries = createLinkedInNetworkPolicy(),
  canOpenPage = () => ({ ok: true }),
  onOpenPage = () => {},
  onPageSuccess = () => {},
  onIssue = () => {},
  onNetworkFailure = () => {},
}) {
  const networkPolicy = resolveLinkedInNetworkPolicy(networkRetries);
  browser.close();
  let priorUrl = null;
  for (const profile of profiles) {
    const entry = newProfileEntry(profile);
    summary.profiles.push(entry);
    let finishedLocation = null;
    const gate = locationGate(entry);
    for (const target of buildSearchUrls(profile, { pages })) {
      if (target.location === finishedLocation || gate.skips(target.location)) continue;
      const budget = canOpenPage();
      if (!budget.ok) {
        const base = linkedInResult(summary);
        return {
          ...base,
          status: base.status === 'error' ? 'error' : 'ok',
          complete: false,
          reason: [base.reason, budget.reason].filter(Boolean).join(' '),
        };
      }
      if (summary.totals.pages > 0) await sleep(MIN_DELAY_MS + Math.floor(random() * DELAY_SPREAD_MS));
      summary.totals.pages += 1;
      const search = newSearch(target);
      entry.searches.push(search);
      let pageData = null;
      while (true) {
        const openBudget = canOpenPage();
        if (!openBudget.ok) {
          const base = linkedInResult(summary);
          return {
            ...base,
            status: base.status === 'error' ? 'error' : 'ok',
            complete: false,
            reason: [base.reason, openBudget.reason].filter(Boolean).join(' '),
          };
        }
        const attempt = createLinkedInAttempt({
          targetUrl: target.url,
          priorUrl,
          probePage: () => guardPage(browser),
        });
        const flushCharge = () => {
          if (attempt.consumeCharge()) onOpenPage();
        };
        let check;
        let failure = null;
        try {
          browser.open(target.url);
          attempt.markOpenCompleted();
          check = guardPage(browser);
          attempt.observePageState(check);
          flushCharge();
          if (check.state === 'ok') {
            browser.wait(SETTLE_MS);
            check = guardPage(browser);
            attempt.observePageState(check);
          }
          if (check.state === 'ok') {
            const cardsHtml = browser.loadCards();
            check = guardPage(browser);
            attempt.observePageState(check);
            if (check.state === 'ok') {
              pageData = { check, cardsHtml, bodyHtml: onJobsPage(check.url) ? browser.bodyHtml() : '' };
              priorUrl = attempt.observedUrl ?? priorUrl;
              break;
            }
          }
          failure = { issue: classifyLinkedInIssue({ pageState: check, url: target.url }), check, navigated: attempt.navigated };
        } catch (err) {
          if (!(err instanceof BrowserError)) throw err;
          const inspected = attempt.inspectError(err);
          flushCharge();
          if (!inspected.issue && !inspected.pageState) throw err;
          failure = {
            issue: inspected.issue,
            check: inspected.pageState ?? { state: inspected.issue.state, reason: inspected.issue.reason, url: target.url },
            navigated: inspected.navigated,
          };
        }
        priorUrl = attempt.observedUrl ?? priorUrl;
        const { issue, check: failCheck, navigated } = failure;
        if (issue?.case === CASE_REFUSED) {
          onIssue(issue, 'discover');
          return stopRun(summary, { state: issue.state, reason: issue.reason }, profile.id, target.url);
        }
        if (issue?.case === CASE_NETWORK) {
          const decision = networkPolicy.nextRetry({ issue, navigated, canRetry: () => canOpenPage().ok });
          if (decision.retry) {
            await sleep(decision.delayMs);
            continue;
          }
          onNetworkFailure();
          const rest = onIssue(issue, 'discover');
          return {
            status: 'error',
            reason: `${issue.reason} LinkedIn is resting until ${rest.untilLocal.local} (${rest.untilLocal.timeZone}, ${rest.until}). ${issue.next}`,
          };
        }
        return stopRun(summary, failCheck, profile.id, target.url);
      }
      networkPolicy.markConnected();
      onPageSuccess();
      const { check, cardsHtml, bodyHtml } = pageData;
      const jobsPage = onJobsPage(check.url);
      const parsed = parseSearchResults(jobsPage ? cardsHtml : '');
      const page = jobsPage ? parseSearchResults(bodyHtml) : null;
      const done = recordPage({ search, location: target.location, profileId: profile.id, profile, parsed, page, found, finalUrl: check.url, blocklist, now: summary.startedAt, timeZone });
      gate.record(target.location, search);
      if (done) finishedLocation = target.location;
    }
  }
  return linkedInResult(summary);
}

export function writeRunSummary(home, summary) {
  sanitizeRunSummaryInPlace(summary);
  const dir = join(home, 'runs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = runBaseOf(summary.startedAt);
  for (let n = 1; n <= 50; n += 1) {
    const id = n === 1 ? base : `${base}-${n}`;
    const json = join(dir, `${id}.json`);
    const markdown = join(dir, `${id}.md`);
    if (existsSync(json) || existsSync(markdown)) continue;
    summary.id = id;
    summary.files = { json: `runs/${id}.json`, markdown: `runs/${id}.md` };
    try {
      writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    writeFileSync(markdown, formatRunMarkdown(summary), { mode: 0o600 });
    return summary.files;
  }
  throw new Error(`No free run summary name in ${dir}.`);
}

export function rewriteRunSummary(home, summary) {
  sanitizeRunSummaryInPlace(summary);
  if (typeof summary.id !== 'string' || !RUN_ID.test(summary.id)) throw new Error('The run summary has no valid id.');
  const dir = join(home, 'runs');
  const write = (name, text) => {
    const path = join(dir, name);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  };
  write(`${summary.id}.json`, `${JSON.stringify(summary, null, 2)}\n`);
  write(`${summary.id}.md`, formatRunMarkdown(summary));
}

const OUTCOME_COUNTS = { new: 'new', 'seen-again': 'seenAgain', repost: 'reposts', blocked: 'blocked' };
const SOURCE_COUNTS = ['found', 'new', 'seenAgain', 'reposts', 'blocked', 'closed'];

function messageOf(err) {
  if (err instanceof UserError) return safeReportText(err.message, { maxLength: 1000 }) || 'an unexpected error occurred';
  return safeErrorText(err, 'an unexpected error occurred');
}

function runOutcome(summary) {
  if (summary.stop !== null || summary.sources.some((entry) => entry.status === 'blocked')) return 'stopped';
  if (summary.error !== null) return 'failed';
  if (summary.totals.unrecognisedPages > 0) return summary.totals.locationIgnored === summary.totals.unrecognisedPages ? 'location-ignored' : 'layout-unrecognised';
  return 'completed';
}

function boardListTexts(doc, found) {
  const index = createDuplicateIndex(doc.jobs);
  const texts = new Map();
  for (const { card, description } of found) {
    if (typeof description !== 'string' || !description) continue;
    const key = jobKey(card.source, card.id);
    if (Object.hasOwn(doc.jobs, key)) {
      if (!texts.has(key)) texts.set(key, description);
      continue;
    }
    const canonical = index.alternateOf(key);
    const targetId = canonical ? (!canonical.descriptionFile ? canonical.id : null) : key;
    if (targetId && !texts.has(targetId)) texts.set(targetId, description);
  }
  return texts;
}

function greenhouseCandidates(doc, found) {
  const index = createDuplicateIndex(doc.jobs);
  const byJobId = new Map();
  for (const { card } of found) {
    if (card.source !== 'greenhouse') continue;
    const key = jobKey(card.source, card.id);
    const job = Object.hasOwn(doc.jobs, key) ? doc.jobs[key] : index.alternateOf(key);
    if (!job || byJobId.has(job.id)) continue;
    const route = jobRoutes(job).find((entry) => entry.id === key);
    const board = route?.board ?? card.board ?? null;
    const sourceId = route?.sourceId ?? card.id;
    if (!acceptsBoardDescription(job) || job.descriptionFile) continue;
    if (!/^\d+$/.test(String(sourceId ?? '')) || typeof board !== 'string' || !BOARD_NAME.test(board)) continue;
    byJobId.set(job.id, { job, candidate: { id: key, board, sourceId: String(sourceId) } });
  }
  const failedAt = (job) => (typeof job.descriptionFailedAt === 'string' ? job.descriptionFailedAt : '');
  return [...byJobId.values()]
    .sort((a, b) => {
      const fa = failedAt(a.job);
      const fb = failedAt(b.job);
      if ((fa === '') !== (fb === '')) return fa === '' ? -1 : 1;
      if (fa !== fb) return fa.localeCompare(fb);
      return String(b.job.firstSeenAt ?? '').localeCompare(String(a.job.firstSeenAt ?? '')) || a.job.id.localeCompare(b.job.id);
    })
    .map((entry) => entry.candidate);
}

export function itviecCandidates(doc, found, { appliedIds = [], blocklist = [] } = {}) {
  const index = createDuplicateIndex(doc.jobs);
  const applied = new Set(appliedIds);
  const blocked = new Set(blocklist.map(normalizeCompanyName));
  const byJobId = new Map();
  for (const { card } of found) {
    if (card.source !== 'itviec') continue;
    const key = jobKey(card.source, card.id);
    const job = Object.hasOwn(doc.jobs, key) ? doc.jobs[key] : index.alternateOf(key);
    if (!job || byJobId.has(job.id)) continue;
    if (job.status !== 'new' || applied.has(job.id) || job.descriptionFile || !acceptsBoardDescription(job, 'detail-page')) continue;
    if (job.normalizedCompany && blocked.has(job.normalizedCompany)) continue;
    let candidateUrl = null;
    let candidateSourceId = null;
    for (const rawUrl of [job.url, card.url]) {
      if (typeof rawUrl !== 'string' || !rawUrl) continue;
      try {
        const foundId = identifyJobUrl(rawUrl);
        if (foundId.source === 'itviec') {
          if (job.source === 'itviec' && job.sourceId && foundId.sourceId !== job.sourceId) continue;
          candidateUrl = foundId.url;
          candidateSourceId = foundId.sourceId;
          break;
        }
      } catch {}
    }
    if (!candidateUrl || !candidateSourceId) continue;
    byJobId.set(job.id, {
      job,
      candidate: { id: job.id, sourceId: candidateSourceId, url: candidateUrl, title: job.title ?? card.title ?? null },
    });
  }
  const failedAt = (job) => (typeof job.descriptionFailedAt === 'string' ? job.descriptionFailedAt : '');
  return [...byJobId.values()]
    .sort((a, b) => {
      const fa = failedAt(a.job);
      const fb = failedAt(b.job);
      if ((fa === '') !== (fb === '')) return fa === '' ? -1 : 1;
      if (fa !== fb) return fa.localeCompare(fb);
      return String(b.job.firstSeenAt ?? '').localeCompare(String(a.job.firstSeenAt ?? '')) || a.job.id.localeCompare(b.job.id);
    })
    .map((entry) => entry.candidate);
}

export function recordDetailStop(summary, stop) {
  summary.descriptions.jobPages.stop = stop;
  if (summary.stop === null || summary.stop.state === 'blocked') summary.stop = { state: stop.state, reason: stop.reason, profileId: null, searchUrl: stop.url };
}

function noteDescriptions(summary, note) {
  summary.descriptions.reason = summary.descriptions.reason ? `${summary.descriptions.reason} ${note}` : note;
}

function isProtectedJob(job, applied) {
  return !job || job.status === 'applied' || applied.has(job.id) || job.status === 'skipped' || job.status === 'closed';
}

function applyDescriptionReads(home, doc, { textsBySource, details, failed, reasons = new Map(), deferredIds = [], clearRequestedIds = [], now, observedAt = now, appliedIds = [] }) {
  const index = createDuplicateIndex(doc.jobs);
  const mergedInto = new Map();
  const canonicalIdOf = (id) => {
    let cur = id;
    const seen = new Set();
    while (mergedInto.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = mergedInto.get(cur);
    }
    return (Object.hasOwn(doc.jobs, cur) ? doc.jobs[cur] : index.alternateOf(cur))?.id ?? cur;
  };
  const applied = new Set(appliedIds);
  for (const rawId of failed) {
    const id = canonicalIdOf(rawId);
    if (!Object.hasOwn(doc.jobs, id)) continue;
    const job = doc.jobs[id];
    if (isProtectedJob(job, applied) || job.descriptionFile) continue;
    job.descriptionFailedAt = now;
    const reason = reasons.get(rawId) ?? reasons.get(id);
    if (reason !== undefined) job.descriptionFailedReason = reason;
    else delete job.descriptionFailedReason;
  }
  const seenDeferred = new Set();
  for (const rawId of deferredIds) {
    const id = canonicalIdOf(rawId);
    if (seenDeferred.has(id) || !Object.hasOwn(doc.jobs, id)) continue;
    seenDeferred.add(id);
    const job = doc.jobs[id];
    if (isProtectedJob(job, applied) || job.descriptionFile) continue;
    job.detailDeferredCount = (Number.isSafeInteger(job.detailDeferredCount) && job.detailDeferredCount > 0 ? job.detailDeferredCount : 0) + 1;
  }
  for (const rawId of clearRequestedIds) {
    const id = canonicalIdOf(rawId);
    if (!Object.hasOwn(doc.jobs, id)) continue;
    delete doc.jobs[id].detailRequestedAt;
  }
  const saved = {};
  const errors = [];
  for (const [kind, texts] of textsBySource) {
    const activeTexts = new Map();
    for (const [rawId, text] of texts) {
      const id = canonicalIdOf(rawId);
      if (Object.hasOwn(doc.jobs, id) && !isProtectedJob(doc.jobs[id], applied) && !activeTexts.has(id)) {
        activeTexts.set(id, text);
      }
    }
    const written = saveBoardDescriptions(home, doc, activeTexts, { now, onlyMissing: true, source: kind, appliedIds });
    if (written.mergedInto) {
      for (const [fromId, toId] of written.mergedInto) mergedInto.set(fromId, toId);
    }
    if (written.errors.length > 0) errors.push(`${written.errors.length} job descriptions could not be saved: ${written.errors.join('; ')}`);
    saved[kind] = written.saved;
  }
  for (const [rawId, detail] of details) {
    const id = canonicalIdOf(rawId);
    if (!Object.hasOwn(doc.jobs, id)) continue;
    const job = doc.jobs[id];
    if (isProtectedJob(job, applied)) continue;
    if (detail.easyApply === true || detail.easyApply === false) job.easyApply = detail.easyApply;
    if (typeof detail.applyUrl === 'string' && detail.applyUrl) job.applyUrl = detail.applyUrl;
    if (Object.hasOwn(detail, 'workType') || detail.workTypeConflict === true) {
      reconcileJobWorkType(
        job,
        {
          workType: detail.workType ?? null,
          conflict: detail.workTypeConflict === true,
          origin: detail.workTypeOrigin ?? 'board',
          fromPage: true,
        },
        { now: observedAt ?? now, isApplied: false },
      );
    }
  }
  return { saved, errors, mergedInto };
}

export function saveDescriptionReads(home, { textsBySource, details, failed, deferredIds = [], clearRequestedIds = [], now, observedAt = now }) {
  return updateDocument(home, 'jobs', (doc) => {
    const appliedIds = appliedJobIds(readDocument(home, 'applications'), doc);
    const { saved, errors } = applyDescriptionReads(home, doc, { textsBySource, details, failed, deferredIds, clearRequestedIds, now, observedAt, appliedIds });
    return { saved, errors, removed: pruneDescriptions(home, doc, { now, appliedIds }) };
  });
}

export function detailPageSaver(home, { now, observedAt = null, prune = false }) {
  const counts = { saved: 0, errors: [], removed: 0 };
  const savedIds = new Set();
  const mergedInto = new Map();
  const onPage = async ({ job, text, detail, failure }) => {
    const written = updateDocument(home, 'jobs', (doc) => {
      const currentNow = now();
      const appliedIds = appliedJobIds(readDocument(home, 'applications'), doc);
      const res = applyDescriptionReads(home, doc, {
        textsBySource: new Map([['detail-page', text === null ? new Map() : new Map([[job.id, text]])]]),
        details: detail === null ? new Map() : new Map([[job.id, detail]]),
        failed: failure === null ? [] : [job.id],
        reasons: failure === null ? new Map() : new Map([[job.id, failure]]),
        now: currentNow,
        observedAt: observedAt ?? currentNow,
        appliedIds,
      });
      const merged = writtenMergedIntoHas(res, job.id);
      if (merged) {
        const targetId = res.mergedInto.get(job.id);
        if (Object.hasOwn(doc.jobs, targetId)) delete doc.jobs[targetId].detailRequestedAt;
      }
      const removed = prune === true && ((res.saved['detail-page'] ?? 0) > 0 || merged)
        ? pruneDescriptions(home, doc, { now: currentNow, appliedIds })
        : 0;
      return { ...res, removed };
    });
    const added = written.saved['detail-page'] ?? 0;
    counts.saved += added;
    counts.removed += written.removed ?? 0;
    if (written.mergedInto) {
      for (const [fromId, toId] of written.mergedInto) mergedInto.set(fromId, toId);
    }
    if (added > 0 && !written.mergedInto?.has(job.id)) savedIds.add(job.id);
    counts.errors.push(...written.errors);
  };
  return { onPage, counts, savedIds, mergedInto };
}

function writtenMergedIntoHas(written, jobId) {
  return Boolean(written.mergedInto && written.mergedInto.has(jobId));
}

async function readDescriptionsOneByOne({ home, summary, sources, candidates, itviecCandidates: itviecPending = [], clock, linkedinContext = null }) {
  const report = summary.descriptions;
  const pages = report.jobPages;
  const textsBySource = new Map();
  const details = new Map();
  const failed = [];
  const saver = detailPageSaver(home, { now: () => clock().toISOString(), observedAt: summary.startedAt });
  const itviecSaver = detailPageSaver(home, { now: () => clock().toISOString(), observedAt: summary.startedAt });
  let detailResult = null;
  const runDescriber = async (describe, own, targetTexts, targetDetails, targetFailed) => {
    let result;
    try {
      result = await describe(own, { onPage: saver.onPage });
    } catch (err) {
      noteDescriptions(summary, `Job descriptions were not read one by one: ${messageOf(err)}`);
      return;
    }
    const kind = result.descriptionSource ?? 'board-api';
    if (kind === 'detail-page') {
      detailResult = result;
      pages.opened += result.opened ?? 0;
      pages.failed += result.failed.length;
      pages.failures.push(...(result.failures ?? []));
      pages.deferred = result.deferred;
      if (result.reason) pages.reason = pages.reason ? `${pages.reason} ${result.reason}` : result.reason;
      if (result.stop) recordDetailStop(summary, result.stop);
      return;
    }
    if (!targetTexts.has(kind)) targetTexts.set(kind, new Map());
    for (const [id, text] of result.texts) targetTexts.get(kind).set(id, text);
    for (const [id, detail] of result.details ?? []) targetDetails.set(id, detail);
    targetFailed.push(...result.failed);
    report.failed += result.failed.length;
    report.deferred += result.deferred;
    if (result.reason) noteDescriptions(summary, result.reason);
  };

  for (const { source, describe } of sources) {
    if (typeof describe !== 'function' || source === 'linkedin' || source === 'itviec') continue;
    const own = candidates.filter((job) => job.id.startsWith(`${source}:`));
    if (own.length === 0) continue;
    await runDescriber(describe, own, textsBySource, details, failed);
  }
  let removedTotal = 0;
  try {
    const { saved, errors, removed } = saveDescriptionReads(home, { textsBySource, details, failed, now: clock().toISOString(), observedAt: summary.startedAt });
    for (const note of errors) noteDescriptions(summary, note);
    report.readOneByOne = saved['board-api'] ?? 0;
    removedTotal += removed;
  } catch (err) {
    noteDescriptions(summary, `jobs.json was not updated with job descriptions: ${messageOf(err)}`);
  }

  let linkedinClassification = null;
  let linkedinCandidates = [];
  let staleRequestedIds = [];
  if (linkedinContext) {
    const liveJobs = readOptionalDocument(home, 'jobs').jobs ?? {};
    const applicationsDoc = readOptionalDocument(home, 'applications');
    const appliedIds = appliedJobIds(applicationsDoc, { jobs: liveJobs });
    const { requestedIds, staleIds } = resolveRequestedDetailIds({
      inlineIds: linkedinContext.requestedJobIds ?? [],
      liveJobs,
      blocklist: linkedinContext.blocklist,
      appliedIds,
      max: MAX_REQUESTED_DETAIL_JOBS,
    });
    staleRequestedIds = staleIds;
    const priorities = linkedinContext.priorities ?? null;
    const usedCounts = priorities
      ? countPriorityUsedToday({
          priorities,
          applicationsDoc,
          pendingDoc: readOptionalDocument(home, 'pending'),
          jobsDoc: { jobs: liveJobs },
          now: clock().toISOString(),
          timeZone: linkedinContext.timeZone ?? systemTimeZone(),
        })
      : null;
    linkedinClassification = classifyLinkedInDetailRun({
      sightings: linkedinContext.sightings.sightings,
      distinct: linkedinContext.sightings.distinct,
      liveJobs,
      profiles: linkedinContext.profiles,
      blocklist: linkedinContext.blocklist,
      limit: linkedinContext.detailLimits.limit,
      perRun: linkedinContext.detailLimits.perRun,
      detailReason: linkedinContext.detailLimits.reason,
      searchStatus: linkedinContext.searchStatus,
      searchReason: linkedinContext.searchReason,
      priorities,
      usedCounts,
      requestedJobIds: requestedIds,
      appliedIds,
    });
    linkedinCandidates = linkedinClassification.picked.jobs;
    Object.assign(pages, {
      deferred: linkedinClassification.picked.deferred,
      reason: linkedinClassification.reason,
      counts: linkedinClassification.counts,
      jobs: linkedinClassification.jobs,
    });
  }

  const afterTexts = new Map();
  const afterDetails = new Map();
  const afterFailed = [];
  let ranDetailPhase = false;
  for (const { source, describe } of sources) {
    if (typeof describe !== 'function' || source !== 'linkedin') continue;
    if (linkedinCandidates.length === 0) continue;
    ranDetailPhase = true;
    await runDescriber(describe, linkedinCandidates, afterTexts, afterDetails, afterFailed);
  }
  pages.saved = saver.counts.saved;
  if (linkedinClassification && detailResult !== null) {
    const reconciled = reconcileDetailOutcome({
      counts: pages.counts,
      jobs: pages.jobs,
      tierById: linkedinClassification.tierById,
      result: { ...detailResult, failures: pages.failures, stop: pages.stop, deferred: pages.deferred },
      savedIds: saver.savedIds,
    });
    pages.counts = reconciled.counts;
    pages.jobs = reconciled.jobs;
  }
  for (const note of saver.counts.errors) noteDescriptions(summary, note);

  const itviecSource = sources.find((entry) => entry.source === 'itviec' && typeof entry.describe === 'function');
  if (itviecSource) {
    let itviecResult = emptyItviecPagesResult();
    if (typeof itviecSource.describe === 'function') {
      try {
        itviecResult = await itviecSource.describe(itviecPending, { onPage: itviecSaver.onPage });
      } catch (err) {
        noteDescriptions(summary, `ITviec job pages were not read: ${messageOf(err)}`);
      }
    }
    report.itviecPages = {
      limit: itviecResult.limit,
      opened: itviecResult.opened ?? 0,
      saved: itviecSaver.counts.saved,
      failed: Array.isArray(itviecResult.failed) ? itviecResult.failed.length : 0,
      failures: Array.isArray(itviecResult.failures) ? itviecResult.failures : [],
      deferred: itviecResult.deferred ?? 0,
      reason: itviecResult.reason ?? null,
      stop: itviecResult.stop ?? null,
    };
    for (const note of itviecSaver.counts.errors) noteDescriptions(summary, note);
    if (itviecResult.stop && summary.stop === null) {
      summary.stop = {
        state: itviecResult.stop.state,
        reason: itviecResult.stop.reason,
        profileId: null,
        searchUrl: itviecResult.stop.url,
      };
    }
  }

  const deferredIds =
    pages.opened > 0
      ? [...new Set(pages.jobs.filter((entry) => entry.outcome === 'deferred' && (entry.reason === 'limit' || entry.reason === 'budget')).map((entry) => entry.jobId))]
      : [];
  const clearRequestedIds = [
    ...new Set([
      ...staleRequestedIds,
      ...pages.jobs.filter((entry) => ['saved', 'failed', 'already-described', 'excluded'].includes(entry.outcome)).map((entry) => entry.jobId),
    ]),
  ];

  if (ranDetailPhase || pages.saved > 0 || deferredIds.length > 0 || clearRequestedIds.length > 0 || (report.itviecPages?.saved ?? 0) > 0) {
    try {
      const { saved, errors, removed } = saveDescriptionReads(home, {
        textsBySource: afterTexts,
        details: afterDetails,
        failed: afterFailed,
        deferredIds,
        clearRequestedIds,
        now: clock().toISOString(),
        observedAt: summary.startedAt,
      });
      for (const note of errors) noteDescriptions(summary, note);
      report.readOneByOne += saved['board-api'] ?? 0;
      removedTotal += removed;
    } catch (err) {
      noteDescriptions(summary, `jobs.json was not updated with job descriptions: ${messageOf(err)}`);
    }
  }
  report.removed = removedTotal;
  report.saved = report.fromBoardLists + report.readOneByOne + pages.saved + (report.itviecPages?.saved ?? 0);
}

function refreshNewJobsCountryRule(home, summary) {
  if (!Array.isArray(summary.newJobs) || summary.newJobs.length === 0) return;
  try {
    const jobs = readOptionalDocument(home, 'jobs').jobs ?? {};
    for (const entry of summary.newJobs) {
      const live = jobs[entry.id];
      if (live && live.countryRule) entry.countryRule = live.countryRule;
      else if (live && Object.hasOwn(entry, 'countryRule') && !live.countryRule) delete entry.countryRule;
    }
  } catch {
  }
}

export async function finishRun({ home, summary, found, scopes, blocklist, clock, timeZone = systemTimeZone(), sources = [], profiles = null, priorities = undefined, detail = null, readJobIds = [] }) {
  let writeError = null;
  let candidates = null;
  let itviecPending = [];
  let linkedinContext = null;
  const resolvedPriorities = priorities !== undefined ? priorities : readPriorities(home);
  const hasLinkedIn = sources.some((entry) => entry.source === 'linkedin') || summary.sources.some((entry) => entry.source === 'linkedin');
  const selectedProfiles = profiles ?? readOptionalDocument(home, 'profiles').profiles.filter((profile) => summary.options.profileIds.includes(profile.id));
  const linkedinEntry = summary.sources.find((entry) => entry.source === 'linkedin');
  const hasDescribe = typeof sources.find((entry) => entry.source === 'linkedin')?.describe === 'function';
  const resolvedDetail = typeof detail === 'function' ? detail() : detail;
  const detailLimits = resolvedDetail ?? (hasDescribe ? { limit: Number.MAX_SAFE_INTEGER, perRun: Number.MAX_SAFE_INTEGER, reason: null } : { limit: summary.descriptions.jobPages.limit, perRun: summary.descriptions.jobPages.limit, reason: summary.descriptions.jobPages.reason });
  if (hasLinkedIn && resolvedDetail) summary.descriptions.jobPages.limit = detailLimits.limit;
  try {
    const { outcomes, newJobs, closed, boardSaved, pending, itviecPending: nextItviecPending, sightings } = updateDocument(home, 'jobs', (doc) => {
      const appliedIds = appliedJobIds(readDocument(home, 'applications'), doc);
      const applied = new Set(appliedIds);
      const merged = mergeJobs(doc, found, { now: summary.startedAt, blocklist, appliedIds });
      const closedByScope = scopes.map((scope) => ({ source: scope.source, count: closeUnseenJobs(doc.jobs, { now: summary.startedAt, source: scope.source, profileIds: scope.profileIds, boards: scope.boards ?? null, places: scope.places ?? null, appliedIds }).length }));
      const activeBoardTexts = new Map([...boardListTexts(doc, found)].filter(([id]) => !isProtectedJob(doc.jobs[id], applied)));
      const boardSaved = saveBoardDescriptions(home, doc, activeBoardTexts, { now: summary.startedAt });
      const sightings = hasLinkedIn ? collectLinkedInSightings(found, merged.outcomes) : null;
      return {
        ...merged,
        closed: closedByScope,
        boardSaved,
        sightings,
        pending: greenhouseCandidates(doc, found),
        itviecPending: itviecCandidates(doc, found, { appliedIds, blocklist }),
      };
    });
    for (const { profileId, source, outcome } of outcomes) {
      const field = OUTCOME_COUNTS[outcome];
      for (const entry of [source === 'linkedin' ? summary.profiles.find((item) => item.id === profileId) : undefined, summary.sources.find((item) => item.source === source)]) {
        if (!entry) continue;
        entry.found += 1;
        if (field) entry[field] += 1;
      }
    }
    for (const { source, count } of closed) summary.sources.find((item) => item.source === source).closed += count;
    summary.newJobs = newJobs;
    summary.descriptions.fromBoardLists = boardSaved.saved;
    if (boardSaved.errors.length > 0) noteDescriptions(summary, `${boardSaved.errors.length} job descriptions could not be saved: ${boardSaved.errors.join('; ')}`);
    if (hasLinkedIn && sightings) {
      if (summary.options.browser === 'chrome') {
        summary.descriptions.linkedinSeen = sightings;
      }
      linkedinContext = {
        sightings,
        profiles: selectedProfiles,
        blocklist,
        detailLimits,
        searchStatus: linkedinEntry?.status ?? 'ok',
        searchReason: linkedinEntry?.reason ?? null,
        priorities: resolvedPriorities,
        timeZone,
        requestedJobIds: readJobIds,
      };
    }
    candidates = pending;
    itviecPending = nextItviecPending;
  } catch (err) {
    writeError = `jobs.json was not updated: ${messageOf(err)}`;
  }
  if (candidates !== null) await readDescriptionsOneByOne({ home, summary, sources, candidates, itviecCandidates: itviecPending, clock, linkedinContext });
  refreshNewJobsCountryRule(home, summary);
  for (const entry of summary.sources) {
    for (const key of SOURCE_COUNTS) summary.totals[key] += entry[key];
  }
  for (const entry of summary.profiles) {
    for (const search of entry.searches) {
      summary.totals.incomplete += search.incomplete;
      if (!search.recognised) summary.totals.unrecognisedPages += 1;
      if (!search.recognised && search.locationShown) summary.totals.locationIgnored += 1;
      if (Array.isArray(search.filtersDropped) && search.filtersDropped.length > 0) summary.totals.filtersDropped += 1;
    }
  }
  for (const search of summary.searches) {
    if (search.status === 'unrecognised') summary.totals.unrecognisedPages += 1;
  }
  summary.outcome = runOutcome(summary);
  if (writeError !== null) {
    summary.outcome = 'failed';
    summary.error = `${summary.error ? `${summary.error} ` : ''}${writeError}`;
  }
  summary.allSourcesFailed = summary.sources.some((entry) => entry.status === 'blocked' || entry.status === 'error') && summary.sources.every((entry) => entry.status !== 'ok');
  summary.finishedAt = clock().toISOString();
  writeRunSummary(home, summary);
  pruneFallbackEvidence(home, { keepRunId: summary.id, now: summary.finishedAt ?? summary.startedAt });
  return { summary, exitCode: EXIT_CODES[summary.outcome] };
}

export async function runDiscovery({ home, summary, sources, blocklist, clock, timeZone = systemTimeZone(), profiles = null, priorities = undefined, detail = null, readJobIds = [] }) {
  const found = [];
  const scopes = [];
  summary.options.sources = sources.map(({ source }) => source);
  for (const [index, { source, read }] of sources.entries()) {
    const entry = newSourceEntry(source);
    summary.sources.push(entry);
    let result;
    try {
      result = await read(found);
    } catch (err) {
      if (err instanceof UserError && index === 0) throw err;
      result = { status: 'error', reason: messageOf(err) };
    }
    entry.status = result.status;
    entry.reason = result.reason ?? null;
    entry.complete = result.status === 'ok' && result.complete === true;
    if (result.status === 'blocked' && summary.stop === null) summary.stop = { state: 'blocked', reason: entry.reason, profileId: null, searchUrl: null };
    if (result.status === 'error' && result.layout !== true && summary.error === null) summary.error = entry.reason;
    const boardScope = Boolean(result.closeScope) && Array.isArray(result.closeScope.boards) && result.status !== 'blocked';
    if (result.closeScope && (entry.complete || boardScope)) scopes.push({ ...result.closeScope, source });
  }
  return finishRun({ home, summary, found, scopes, blocklist, clock, timeZone, sources, profiles, priorities, detail, readJobIds });
}

function createLinkedInAccessCallbacks(home, { clock, timeZone, onCleanRead = () => {} }) {
  const canOpenLinkedInPage = () => {
    const pendingDoc = readOptionalDocument(home, 'pending');
    const budget = linkedinPageBudgetStatus(normalizeLimits(pendingDoc.limits), clock().toISOString(), timeZone);
    return {
      ok: budget.ok,
      remaining: budget.remaining,
      reason: budget.ok
        ? null
        : `Today's cautious limit of ${budget.limit} LinkedIn page loads is used up until ${budget.resetsAtLocal.local} (${timeZone}, ${budget.resetsAt}). ${budget.note}`,
    };
  };
  const noteLinkedInOpen = () => updateLinkedInAccess(home, (limits) => recordLinkedInPageLoads(limits, 1, clock().toISOString()));
  const noteLinkedInSuccess = () => {
    onCleanRead();
    return updateLinkedInAccess(home, (limits) => clearLinkedInRestOnSuccess(limits, clock().toISOString()));
  };
  const noteLinkedInIssue = (issue, sourceCommand) =>
    updateLinkedInAccess(home, (limits) => recordLinkedInRest(limits, issue, { now: clock().toISOString(), sourceCommand, timeZone }));
  return { canOpenLinkedInPage, noteLinkedInOpen, noteLinkedInSuccess, noteLinkedInIssue };
}

export async function readSingleLinkedInDetail({
  home,
  jobId,
  headed = false,
  agentBrowserVersion,
  browserFactory,
  checkReachable = defaultCheckReachable,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  clock = () => new Date(),
  timeZone = systemTimeZone(),
  networkRetryDelayMs = NETWORK_RETRY_DELAY_MS,
}) {
  const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!cleanId) {
    throw new UserError('Give one saved LinkedIn job id to read.');
  }
  const preflight = () => {
    const config = readDocument(home, 'config');
    const jobsDoc = readOptionalDocument(home, 'jobs');
    const applicationsDoc = readOptionalDocument(home, 'applications');
    const pendingDoc = readOptionalDocument(home, 'pending');
    const nowIso = clock().toISOString();
    const limits = normalizeLimits(pendingDoc.limits);

    const check = checkSingleDetailJob(cleanId, {
      liveJobs: jobsDoc.jobs ?? {},
      blocklist: config.companyBlocklist,
      appliedIds: appliedJobIds(applicationsDoc, jobsDoc),
    });
    if (!check.ok) throw new UserError(check.message);

    if (!config.browser?.signedInAt) throw new UserError('The dedicated LinkedIn browser profile is not signed in yet; do setup step 5 first.');
    if (!agentBrowserVersion) throw new UserError('agent-browser is not installed; do setup step 4 first.');
    if (compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) < 0) {
      throw new UserError(`agent-browser ${agentBrowserVersion} is older than ${MIN_AGENT_BROWSER}; run agent-browser upgrade (setup step 4).`);
    }

    const hour = localHourOf(nowIso, timeZone);
    if (hour < LINKEDIN_START_HOUR || hour >= LINKEDIN_END_HOUR) {
      throw new UserError('LinkedIn job pages are read only between 09:00 and 19:00 local time.');
    }

    const apply = applySettings(config);
    if (apply.linkedinOff) {
      throw new UserError(`LinkedIn was switched off after a ${apply.linkedinOff.reason} notice at ${apply.linkedinOff.at}, so cv-apply opens no LinkedIn job pages.`);
    }
    if (limits.linkedin.pausedUtcDate === utcDateOf(nowIso)) {
      throw new UserError('LinkedIn is paused for the rest of this UTC day after a LinkedIn notice or two LinkedIn stops in a row, so cv-apply opens no LinkedIn job pages.');
    }
    if (limits.pausedLocalDate === localDateOf(nowIso, timeZone)) {
      throw new UserError('Applying is paused for the rest of today after two failed or unconfirmed submits in a row, so cv-apply opens no LinkedIn job pages.');
    }

    const gate = checkLinkedInAccessGate(limits, { now: nowIso, timeZone, kind: 'detail', minPages: 1 });
    if (!gate.ok) throw new UserError(gate.reason);

    const detailToday = linkedinDetailToday({
      config,
      applications: applicationsDoc,
      pending: pendingDoc,
      now: nowIso,
      timeZone,
    });
    if (detailToday.perRun === 0) {
      throw new UserError('LinkedIn job page reading is turned off (detail set 0), so cv-apply opens no LinkedIn job pages.');
    }
    if (detailToday.limit <= 0) {
      throw new UserError(detailToday.reason || 'No LinkedIn job pages can be opened right now.');
    }

    return { config, targetJob: check.job, nowIso };
  };

  preflight();

  return withRunLock(home, async () => {
    const { config, targetJob, nowIso: startedAt } = preflight();
    const wasRequested = typeof targetJob.detailRequestedAt === 'string' && targetJob.detailRequestedAt.trim() !== '';
    const url = detailPageUrl(targetJob.sourceId);
    const { canOpenLinkedInPage, noteLinkedInOpen, noteLinkedInSuccess, noteLinkedInIssue } = createLinkedInAccessCallbacks(home, {
      clock,
      timeZone,
    });

    const reach = await checkReachable('www.linkedin.com');
    if (!reach || reach.reachable !== true) {
      const issue = reach?.classification ?? classifyLinkedInIssue({ reachable: false, reason: reach?.reason ?? 'unreachable' });
      const rest = noteLinkedInIssue(issue, 'detail-read');
      return {
        result: {
          jobId: targetJob.id,
          savedJobId: targetJob.id,
          mergedInto: null,
          url,
          outcome: 'failed',
          saved: false,
          opened: 0,
          descriptionFile: null,
          descriptionSource: null,
          easyApply: targetJob.easyApply ?? null,
          applyUrl: targetJob.applyUrl ?? null,
          workType: targetJob.workType ?? null,
          clearedRequest: false,
          failure: null,
          reason: safeReportText(`${issue.reason} LinkedIn is resting until ${rest.untilLocal.local} (${rest.untilLocal.timeZone}, ${rest.until}). ${issue.next}`),
          stop: null,
          issue,
          rest,
          pageLoads: linkedinPageBudgetStatus(normalizeLimits(readOptionalDocument(home, 'pending').limits), clock().toISOString(), timeZone),
        },
        exitCode: EXIT_CODES.failed,
      };
    }

    const browser = browserFactory({ ...siteBrowserProfile(home, 'linkedin', config, { create: false }), headed });
    const saver = detailPageSaver(home, { now: () => clock().toISOString(), observedAt: startedAt, prune: true });
    const candidate = candidateFromLive(targetJob);
    const canOpenSinglePage = () => {
      const currentNow = clock().toISOString();
      const hour = localHourOf(currentNow, timeZone);
      if (hour < LINKEDIN_START_HOUR || hour >= LINKEDIN_END_HOUR) {
        return { ok: false, remaining: 0, reason: 'LinkedIn job pages are read only between 09:00 and 19:00 local time.' };
      }
      const currentPending = readOptionalDocument(home, 'pending');
      const currentGate = checkLinkedInAccessGate(normalizeLimits(currentPending.limits), { now: currentNow, timeZone, kind: 'detail', minPages: 1 });
      if (!currentGate.ok) {
        return { ok: false, remaining: currentGate.pageLoads?.remaining ?? 0, reason: currentGate.reason };
      }
      return canOpenLinkedInPage();
    };

    let recordedRest = null;
    let detailResult;
    try {
      detailResult = await readLinkedInDetails({
        browser,
        guard: guardPage,
        isBrowserError: (err) => err instanceof BrowserError,
        candidates: [candidate],
        profiles: [],
        blocklist: config.companyBlocklist,
        limit: 1,
        picked: { jobs: [candidate], deferred: 0 },
        onPage: saver.onPage,
        sleep,
        random,
        now: () => clock().getTime(),
        networkRetries: createLinkedInNetworkPolicy({ slowDelayMs: networkRetryDelayMs }),
        canOpenPage: canOpenSinglePage,
        onOpenPage: noteLinkedInOpen,
        onPageSuccess: noteLinkedInSuccess,
        onIssue: (issue) => {
          recordedRest = noteLinkedInIssue(issue, 'detail-read');
          return recordedRest;
        },
        closeOnExit: false,
      });
    } finally {
      try {
        browser.close();
      } catch {}
    }

    const mergedTargetId = saver.mergedInto.get(targetJob.id) ?? null;
    const saved = saver.counts.saved > 0 || mergedTargetId !== null;
    const savedJobId = mergedTargetId ?? targetJob.id;
    const liveAfter = readOptionalDocument(home, 'jobs').jobs?.[savedJobId] ?? targetJob;
    const pageLoads = linkedinPageBudgetStatus(
      normalizeLimits(readOptionalDocument(home, 'pending').limits),
      clock().toISOString(),
      timeZone,
    );

    let outcome;
    let exitCode;
    let failure = null;
    let reason = null;
    if (detailResult.stop !== null) {
      outcome = 'stopped';
      exitCode = EXIT_CODES.stopped;
      reason = detailResult.stop.reason ?? null;
    } else if (saved) {
      outcome = 'saved';
      exitCode = EXIT_CODES.completed;
      reason = saver.counts.errors.length > 0 ? saver.counts.errors.join(' ') : null;
    } else if (detailResult.failures.length > 0) {
      outcome = 'failed';
      exitCode = EXIT_CODES.failed;
      failure = detailResult.failures[0].reason;
      reason = `Could not read LinkedIn job page (${failure}).`;
    } else {
      outcome = 'failed';
      exitCode = EXIT_CODES.failed;
      reason = detailResult.reason || (saver.counts.errors.length > 0 ? saver.counts.errors.join(' ') : 'Could not read LinkedIn job page.');
    }

    return {
      result: {
        jobId: targetJob.id,
        savedJobId,
        mergedInto: mergedTargetId,
        url,
        outcome,
        saved,
        opened: detailResult.opened ?? 0,
        descriptionFile: saved ? (liveAfter?.descriptionFile ?? null) : null,
        descriptionSource: saved ? (liveAfter?.descriptionSource ?? null) : null,
        easyApply: liveAfter?.easyApply ?? null,
        applyUrl: liveAfter?.applyUrl ?? null,
        workType: liveAfter?.workType ?? null,
        clearedRequest: wasRequested && saved,
        failure,
        reason: reason !== null ? safeReportText(reason) : null,
        stop: detailResult.stop ?? null,
        issue: detailResult.issue ?? null,
        rest: recordedRest,
        pageLoads,
      },
      exitCode,
    };
  });
}

export async function discover({
  home,
  profileIds = [],
  pages = 1,
  headed = false,
  agentBrowserVersion,
  browserFactory,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  fetchImpl = globalThis.fetch,
  clock = () => new Date(),
  timeZone = systemTimeZone(),
  sources: sourceKeys = [],
  readJobIds = [],
  networkRetryDelayMs = NETWORK_RETRY_DELAY_MS,
}) {
  const pageCount = parsePages(pages);
  const config = readDocument(home, 'config');
  const selected = selectProfiles(readDocument(home, 'profiles').profiles, profileIds);
  const priorities = readPriorities(home);
  const linkedinProfiles = orderLinkedInProfiles(selected, priorities);
  const wanted = parseSourceKeys(sourceKeys);
  const wantLinkedIn = wanted === null || wanted.has('linkedin');
  let validatedReadJobIds = [];
  if (Array.isArray(readJobIds) && readJobIds.length > 0) {
    if (!wantLinkedIn) throw new UserError('--job applies only when LinkedIn is included in discovery.');
    const jobsDoc = readOptionalDocument(home, 'jobs');
    const applicationsDoc = readOptionalDocument(home, 'applications');
    validatedReadJobIds = validateRequestedDetailJobs(readJobIds, {
      liveJobs: jobsDoc.jobs ?? {},
      blocklist: config.companyBlocklist,
      appliedIds: appliedJobIds(applicationsDoc, jobsDoc),
      max: MAX_REQUESTED_DETAIL_JOBS,
    });
  }
  if (wantLinkedIn && !config.browser.signedInAt) throw new UserError('The dedicated LinkedIn browser profile is not signed in yet; do setup step 5 first.');
  if (wantLinkedIn && !agentBrowserVersion) throw new UserError('agent-browser is not installed; do setup step 4 first.');
  if (wantLinkedIn && compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) < 0) {
    throw new UserError(`agent-browser ${agentBrowserVersion} is older than ${MIN_AGENT_BROWSER}; run agent-browser upgrade (setup step 4).`);
  }
  const boards = listBoards(config).filter((board) => wanted === null || wanted.has(board.source));
  if (wanted !== null) {
    for (const key of ['greenhouse', 'lever', 'ashby']) {
      if (wanted.has(key) && !boards.some((board) => board.source === key)) throw new UserError(`No ${SOURCES[key].label} job board is listed; add one with board add, or leave out --source ${key}.`);
    }
    const onSources = new Set(listSources(config).filter(({ on }) => on).map(({ source }) => source));
    if (wanted.has('itviec') && !onSources.has('itviec')) {
      throw new UserError(`${SOURCES.itviec.label} is turned off; turn it on with source on itviec, or leave out --source itviec.`);
    }
  }
  const itviecSkipped = listSources(config).some(({ source, on }) => source === 'itviec' && on && (wanted === null || wanted.has('itviec')));
  if (!wantLinkedIn && boards.length === 0 && !itviecSkipped) throw new UserError('There is nothing to read: no source was chosen that has something to read.');
  let linkedinBlockedGate = null;
  if (wantLinkedIn) {
    const pendingDoc = readOptionalDocument(home, 'pending');
    const gate = checkLinkedInAccessGate(normalizeLimits(pendingDoc.limits), { now: clock().toISOString(), timeZone, kind: 'discover' });
    if (!gate.ok) {
      const hasOtherSources = boards.length > 0;
      const explicitLinkedIn = wanted !== null && wanted.has('linkedin');
      if (!hasOtherSources || explicitLinkedIn) throw new UserError(gate.reason);
      linkedinBlockedGate = gate;
    }
  }
  return withRunLock(home, async () => {
    const summary = newRunSummary({ startedAt: clock().toISOString(), pages: pageCount, headed, profileIds: selected.map((profile) => profile.id), browser: 'agent-browser' });
    const linkedinOwnsBrowser = wantLinkedIn && !linkedinBlockedGate;
    const linkedinProfile = linkedinOwnsBrowser ? siteBrowserProfile(home, 'linkedin', config, { create: false }) : null;
    const browser = linkedinProfile ? browserFactory({ ...linkedinProfile, headed }) : null;
    const computeDetailLimits = () =>
      linkedinOwnsBrowser
        ? linkedinDetailToday({ config, applications: readDocument(home, 'applications'), pending: readOptionalDocument(home, 'pending'), now: clock().toISOString(), timeZone })
        : null;
    const initialDetail = computeDetailLimits();
    const initialDetailLimit = initialDetail ? initialDetail.limit : 0;
    summary.descriptions.jobPages.limit = initialDetailLimit;
    let linkedinStatus = null;
    const networkRetries = createLinkedInNetworkPolicy({ slowDelayMs: networkRetryDelayMs });
    let cleanLinkedInReads = 0;
    let endedWithNetworkFailure = false;
    const { canOpenLinkedInPage, noteLinkedInOpen, noteLinkedInSuccess, noteLinkedInIssue } = createLinkedInAccessCallbacks(home, {
      clock,
      timeZone,
      onCleanRead: () => {
        cleanLinkedInReads += 1;
      },
    });
    const linkedin = {
      source: 'linkedin',
      read: async (found) => {
        if (linkedinBlockedGate) {
          linkedinStatus = 'skipped';
          return { status: 'skipped', reason: linkedinBlockedGate.reason };
        }
        const result = await readAll({
          browser,
          profiles: linkedinProfiles,
          pages: pageCount,
          summary,
          found,
          sleep,
          random,
          blocklist: config.companyBlocklist,
          timeZone,
          networkRetries,
          canOpenPage: canOpenLinkedInPage,
          onOpenPage: noteLinkedInOpen,
          onPageSuccess: noteLinkedInSuccess,
          onIssue: noteLinkedInIssue,
          onNetworkFailure: () => {
            endedWithNetworkFailure = true;
          },
        });
        linkedinStatus = result.status;
        return result;
      },
      describe: async (candidates, { onPage } = {}) => {
        if (linkedinBlockedGate || linkedinStatus !== 'ok') return emptyDetailResult(0);
        const liveDetail = computeDetailLimits();
        const liveLimit = liveDetail ? liveDetail.limit : 0;
        if (!liveDetail || liveDetail.perRun === 0 || liveLimit === 0 || candidates.length === 0) return emptyDetailResult(liveLimit);
        const bounded = candidates.slice(0, liveLimit);
        const extraDeferred = candidates.length - bounded.length;
        return readLinkedInDetails({
          browser,
          guard: guardPage,
          isBrowserError: (err) => err instanceof BrowserError,
          candidates: bounded,
          profiles: selected,
          blocklist: config.companyBlocklist,
          limit: liveLimit,
          picked: { jobs: bounded, deferred: summary.descriptions.jobPages.deferred + extraDeferred },
          onPage,
          sleep,
          random,
          now: () => clock().getTime(),
          networkRetries,
          canOpenPage: canOpenLinkedInPage,
          onOpenPage: noteLinkedInOpen,
          onPageSuccess: noteLinkedInSuccess,
          onIssue: (issue) => {
            if (issue?.case === CASE_NETWORK) endedWithNetworkFailure = true;
            return noteLinkedInIssue(issue, 'discover-detail');
          },
          closeOnExit: false,
        });
      },
    };
    const itviecSkipSource = {
      source: 'itviec',
      read: async () => ({
        status: 'skipped',
        reason: 'ITviec is skipped during ordinary discovery and scheduled runs; use source read itviec --live in a live Claude Code chat with Claude in Chrome, or paste the job link and description with job add.',
      }),
    };
    const sources = [
      ...(wantLinkedIn ? [linkedin] : []),
      ...boardSources({ boards, profiles: selected, summary, fetchImpl, sleep }),
      ...(itviecSkipped ? [itviecSkipSource] : []),
    ];
    try {
      const runResult = await runDiscovery({ home, summary, sources, blocklist: config.companyBlocklist, clock, timeZone, profiles: selected, priorities, detail: computeDetailLimits, readJobIds: validatedReadJobIds });
      if (wantLinkedIn && !linkedinBlockedGate && cleanLinkedInReads > 0 && !endedWithNetworkFailure) {
        updateLinkedInAccess(home, (limits) => recordLinkedInDiscovery(limits, clock().toISOString()));
      }
      return runResult;
    } finally {
      if (browser) {
        try {
          browser.close();
        } catch {}
      }
      for (const entry of sources) {
        if (typeof entry.cleanup === 'function') {
          try {
            entry.cleanup();
          } catch {}
        }
      }
    }
  });
}
