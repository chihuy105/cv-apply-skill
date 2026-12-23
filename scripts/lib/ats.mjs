import { cleanDescription, greenhouseContentText, htmlToText } from './descriptions.mjs';
import { cleanText } from './jobs.mjs';
import { BOARD_NAME, GREENHOUSE_PAGE_HOSTS, SOURCES, greenhouseRegionOfUrl } from './sources.mjs';
import { isValidBoardLocationFilter, matchBoardLocation } from './board-presets.mjs';

export const USER_AGENT = 'cv-apply (+https://github.com/chihuy105/cv-apply-skill)';
export const ROBOTS_TOKEN = 'cv-apply';
export const MAX_ROBOTS_BYTES = 500 * 1024;
export const MAX_CRAWL_DELAY_MS = 10000;
export const SOURCE_BUDGET_MS = 180000;
export const ROBOTS_TIMEOUT_MS = 20000;
export const DESCRIPTION_BUDGET_MS = 120000;
export const DESCRIPTION_REQUESTS_PER_RUN = 25;
export const DESCRIPTION_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TITLE = 300;
const MAX_LOCATION = 200;
const WORK_TYPE_WORD = /\b(remote|hybrid|on-site|onsite)\b/i;
const WORK_TYPE_VALUES = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'onsite', onsite: 'onsite' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKPLACE_VALUES = { remote: 'remote', hybrid: 'hybrid', onsite: 'onsite', 'on-site': 'onsite' };
const LEVER_JOB_HOSTS = { default: 'jobs.lever.co', eu: 'jobs.eu.lever.co' };

export const SOURCE_TERMS = {
  greenhouse: {
    hosts: { default: 'boards-api.greenhouse.io' },
    termsUrl: 'https://docs.greenhouse.io/job-board.html',
    checkedAt: '2026-12-03',
    minDelayMs: 1000,
    maxRequestsPerRun: 40,
    maxResponseBytes: 8 * 1024 * 1024,
    timeoutMs: 20000,
  },
  lever: {
    hosts: { default: 'api.lever.co', eu: 'api.eu.lever.co' },
    termsUrl: 'https://github.com/lever/postings-api',
    checkedAt: '2026-12-03',
    minDelayMs: 1000,
    maxRequestsPerRun: 64,
    maxResponseBytes: 16 * 1024 * 1024,
    timeoutMs: 60000,
  },
  ashby: {
    hosts: { default: 'api.ashbyhq.com' },
    termsUrl: 'https://developers.ashbyhq.com/docs/public-job-posting-api',
    checkedAt: '2026-12-03',
    minDelayMs: 1000,
    maxRequestsPerRun: 40,
    maxResponseBytes: 32 * 1024 * 1024,
    timeoutMs: 90000,
  },
};

export function robotsUrlFor(host) {
  return `https://${host}/robots.txt`;
}

export function robotsUnavailable(status) {
  return status >= 400 && status < 500 && status !== 429;
}

export class FetchError extends Error {}
export class ResponseTooLargeError extends FetchError {}

const ROBOTS_DIRECTIVE_NAME = /^[a-z][a-z0-9-]*$/i;
const ROBOTS_HTML_MIME = /^(?:text\/html|application\/xhtml\+xml)$/i;
const ROBOTS_HTML_CONTENT = /<!doctype\s+html\b|<\/?(?:html|head|body|title|meta|script|style|div|span|form|iframe|noscript|h[1-6]|p|a)\b/i;
const ROBOTS_CHALLENGE_CONTENT = /(?:just a moment|verify you are human|verifying you are human|security check|attention required|access denied|403 forbidden|sorry,\s*you have been blocked|429 too many requests|enable javascript and cookies|checking your browser|_cf_chl_opt|cf-browser-verification|cf-turnstile|challenge-(?:form|running|stage|error-text)|cf-wrapper|cf-error-details|\/cdn-cgi\/challenge-platform)/i;

function parseRobotsDocument(text, token = ROBOTS_TOKEN) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  let invalidLines = 0;
  for (const rawLine of raw.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) {
      invalidLines += 1;
      continue;
    }
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!ROBOTS_DIRECTIVE_NAME.test(field)) {
      invalidLines += 1;
      continue;
    }
    if (field === 'user-agent') {
      if (!lastWasAgent || current === null) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      if (!value) invalidLines += 1;
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (current === null) {
      if (field !== 'sitemap' && field !== 'host') invalidLines += 1;
      continue;
    }
    if (field === 'allow' || field === 'disallow') {
      if (value) current.rules.push({ allow: field === 'allow', path: value });
    } else if (field === 'crawl-delay') {
      const seconds = Number(value);
      if (value && Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
    }
  }
  const own = groups.filter((group) => group.agents.includes(token.toLowerCase()));
  const chosen = own.length > 0 ? own : groups.filter((group) => group.agents.includes('*'));
  const delays = chosen.map((group) => group.crawlDelay).filter((delay) => delay !== null);
  const hasValidGroup = groups.some((group) => group.agents.some((agent) => agent.length > 0));
  return {
    robots: { rules: chosen.flatMap((group) => group.rules), crawlDelayMs: delays.length > 0 ? Math.max(...delays) * 1000 : 0 },
    hasValidGroup,
    invalidLines,
  };
}

export function parseRobots(text, token = ROBOTS_TOKEN) {
  return parseRobotsDocument(text, token).robots;
}

function rulePattern(path) {
  const anchored = path.endsWith('$');
  const body = (anchored ? path.slice(0, -1) : path)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

export function robotsAllows(robots, path) {
  let best = null;
  for (const rule of robots.rules) {
    if (!rulePattern(rule.path).test(path)) continue;
    if (best === null || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best === null || best.allow;
}

function failureText(err, timeoutMs) {
  if (err instanceof FetchError) return err.message;
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return `timed out after ${timeoutMs} ms`;
  return `network error: ${err instanceof Error ? err.message : String(err)}`;
}

export async function fetchCapped(fetchImpl, url, { maxBytes, timeoutMs, redirect = 'manual', accept = 'application/json, text/plain;q=0.9' }) {
  try {
    const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept }, redirect, signal: AbortSignal.timeout(timeoutMs) });
    const meta = {
      url: typeof response.url === 'string' && response.url ? response.url : null,
      redirected: response.redirected === true,
      contentType: response.headers?.get?.('content-type') ?? null,
      cfMitigated: response.headers?.get?.('cf-mitigated') ?? null,
    };
    if (!response.ok) {
      const location = response.headers?.get?.('location') ?? null;
      try {
        await response.body?.cancel();
      } catch {}
      return { status: response.status, text: null, location, ...meta };
    }
    const chunks = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new ResponseTooLargeError(`the response is larger than ${maxBytes} bytes`);
        chunks.push(chunk);
      }
    }
    return { status: response.status, text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'), ...meta };
  } catch (err) {
    if (err instanceof FetchError) throw err;
    throw new FetchError(failureText(err, timeoutMs));
  }
}

function clip(value, max) {
  const text = typeof value === 'string' ? cleanText(value) : '';
  if (!text) return null;
  return text.length > max ? text.slice(0, max) : text;
}

function workTypeOf(location) {
  const match = location ? WORK_TYPE_WORD.exec(location) : null;
  return match ? WORK_TYPE_VALUES[match[1].toLowerCase()] : null;
}

function workplaceOf(value) {
  return typeof value === 'string' ? WORKPLACE_VALUES[value.toLowerCase()] ?? null : null;
}

export function objectOf(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function isoDate(value) {
  const match = typeof value === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(value) : null;
  return match ? match[0] : null;
}

function epochDate(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new FetchError('the board did not return valid JSON');
  }
}

export function jobsList(doc) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.jobs)) throw new FetchError('the board response has no jobs list');
  return doc.jobs;
}

function boardCard(source, entry, { id, url, title, location, workType, postedAt, directApply }) {
  return {
    id,
    source,
    url,
    title,
    company: entry.company,
    location,
    workType,
    postedAt,
    easyApply: null,
    directApply: typeof directApply === 'boolean' ? directApply : null,
    board: entry.board.toLowerCase(),
  };
}

export function leverDescription(item) {
  const parts = [typeof item.descriptionPlain === 'string' ? item.descriptionPlain : htmlToText(item.description)];
  if (Array.isArray(item.lists)) {
    for (const list of item.lists) {
      const entry = objectOf(list);
      const heading = typeof entry.text === 'string' ? cleanText(entry.text) : '';
      const body = htmlToText(entry.content);
      if (heading || body) parts.push([heading, body].filter(Boolean).join('\n'));
    }
  }
  parts.push(typeof item.additionalPlain === 'string' ? item.additionalPlain : htmlToText(item.additional));
  return cleanDescription(parts.map((part) => cleanDescription(part)).filter(Boolean).join('\n\n')) || null;
}

export function ashbyDescription(item) {
  const plain = typeof item.descriptionPlain === 'string' ? cleanDescription(item.descriptionPlain) : '';
  return plain || htmlToText(item.descriptionHtml) || null;
}

function collectCards(items, read) {
  const cards = [];
  const descriptions = new Map();
  const locationMeta = new Map();
  const seen = new Set();
  let invalid = 0;
  for (const raw of items) {
    const entry = read(objectOf(raw));
    if (entry === null) {
      invalid += 1;
      continue;
    }
    const { card, description, locationMeta: meta } = entry;
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    cards.push(card);
    if (typeof description === 'string' && description) descriptions.set(card.id, description);
    if (meta) locationMeta.set(card.id, meta);
  }
  return { cards, invalid, descriptions, locationMeta };
}

function postingId(value) {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

export function parseGreenhouseJobs(text, entry) {
  const doc = parseJson(text);
  const jobs = jobsList(doc);
  const board = entry.board.toLowerCase();
  const { cards, invalid, descriptions, locationMeta } = collectCards(jobs, (item) => {
    const title = clip(item.title, MAX_TITLE);
    if (!Number.isSafeInteger(item.id) || item.id <= 0 || title === null) return null;
    const id = String(item.id);
    const location = clip(objectOf(item.location).name, MAX_LOCATION);
    const ghRegion = greenhouseRegionOfUrl(item.absolute_url);
    const pageHost = GREENHOUSE_PAGE_HOSTS[ghRegion ?? 'us'][0];
    return {
      card: boardCard('greenhouse', entry, {
        id,
        url: `https://${pageHost}/${board}/jobs/${id}`,
        title,
        location,
        workType: workTypeOf(location),
        postedAt: isoDate(item.first_published),
        directApply: ghRegion !== null,
      }),
      description: null,
    };
  });
  const total = doc.meta && typeof doc.meta === 'object' && Number.isInteger(doc.meta.total) ? doc.meta.total : null;
  return { cards, invalid, descriptions, locationMeta, total, listed: jobs.length };
}

export function parseLeverJobs(text, entry) {
  const doc = parseJson(text);
  if (!Array.isArray(doc)) throw new FetchError('the board response has no jobs list');
  const jobHost = LEVER_JOB_HOSTS[entry.region ?? 'default'] ?? LEVER_JOB_HOSTS.default;
  const { cards, invalid, descriptions, locationMeta } = collectCards(doc, (item) => {
    const id = postingId(item.id);
    const title = clip(item.text, MAX_TITLE);
    if (id === null || title === null) return null;
    const categories = objectOf(item.categories);
    const location = clip(categories.location, MAX_LOCATION);
    const extraLocations = Array.isArray(categories.allLocations)
      ? categories.allLocations.map((loc) => clip(loc, MAX_LOCATION)).filter(Boolean)
      : [];
    const country = typeof item.country === 'string' && item.country.trim() ? item.country.trim() : null;
    return {
      card: boardCard('lever', entry, {
        id,
        url: `https://${jobHost}/${entry.board}/${id}`,
        title,
        location,
        workType: workplaceOf(item.workplaceType) ?? workTypeOf(location),
        postedAt: epochDate(item.createdAt),
        directApply: true,
      }),
      description: leverDescription(item),
      locationMeta: { extraLocations, country },
    };
  });
  return { cards, invalid, descriptions, locationMeta, total: doc.length, listed: doc.length };
}

export function parseAshbyJobs(text, entry) {
  const jobs = jobsList(parseJson(text)).filter((raw) => objectOf(raw).isListed !== false);
  const board = entry.board.toLowerCase();
  const { cards, invalid, descriptions, locationMeta } = collectCards(jobs, (item) => {
    const id = postingId(item.id);
    const title = clip(item.title, MAX_TITLE);
    if (id === null || title === null) return null;
    const location = clip(item.location, MAX_LOCATION);
    const workType = workplaceOf(item.workplaceType) ?? (item.isRemote === true ? 'remote' : workTypeOf(location));
    const extraLocations = Array.isArray(item.secondaryLocations)
      ? item.secondaryLocations.map((s) => clip(typeof s === 'string' ? s : objectOf(s).location, MAX_LOCATION)).filter(Boolean)
      : [];
    return {
      card: boardCard('ashby', entry, {
        id,
        url: `https://jobs.ashbyhq.com/${board}/${id}`,
        title,
        location,
        workType,
        postedAt: isoDate(item.publishedAt),
        directApply: true,
      }),
      description: ashbyDescription(item),
      locationMeta: { extraLocations, country: null },
    };
  });
  return { cards, invalid, descriptions, locationMeta, total: jobs.length, listed: jobs.length };
}

export function keywordText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .trim();
}

export function titleMatches(title, keyword) {
  const want = keywordText(keyword);
  if (!want) return false;
  return ` ${keywordText(title)} `.includes(` ${want} `);
}

export function matchingProfiles(title, profiles) {
  return profiles.filter((profile) => profile.search.keywords.some((keyword) => titleMatches(title, keyword))).map((profile) => profile.id);
}

const READERS = {
  greenhouse: {
    path: (board) => `/v1/boards/${encodeURIComponent(board.board)}/jobs`,
    parse: parseGreenhouseJobs,
    notFound: (board) => `Greenhouse has no job board named "${board.board}"; check the name in the board's link.`,
  },
  lever: {
    path: (board) => `/v0/postings/${encodeURIComponent(board.board)}?mode=json`,
    tailPath: (board, listed) => `/v0/postings/${encodeURIComponent(board.board)}?mode=json&skip=${listed}&limit=1`,
    parse: parseLeverJobs,
    notFound: (board) =>
      board.region === 'eu'
        ? `Lever has no job board named "${board.board}" on its EU job boards (api.eu.lever.co); check the name in the board's link, where capital letters count.`
        : `Lever has no job board named "${board.board}" on its US job boards (api.lever.co); check the name in the board's link, where capital letters count. A board whose link starts with https://jobs.eu.lever.co is read only when added with --region eu.`,
  },
  ashby: {
    path: (board) => `/posting-api/job-board/${encodeURIComponent(board.board)}`,
    parse: parseAshbyJobs,
    notFound: (board) => `Ashby has no job board named "${board.board}"; check the name in the board's link (https://jobs.ashbyhq.com/<name>).`,
  },
};

export const BOARD_READER_SOURCES = Object.keys(READERS);

function newBoardEntry(board) {
  const entry = { source: board.source, board: board.board, company: board.company, status: 'skipped', complete: false, jobs: 0, matched: 0, reason: null };
  if (board.locationFilter !== undefined && board.locationFilter !== null) {
    entry.locationFilter = board.locationFilter;
    entry.locationFiltered = 0;
  }
  return entry;
}

function hostFor(terms, board) {
  return terms.hosts[board.region ?? 'default'] ?? null;
}

export async function readRobots(host, fetchImpl, { strict = false } = {}) {
  const url = robotsUrlFor(host);
  let result;
  try {
    result = await fetchCapped(fetchImpl, url, {
      maxBytes: MAX_ROBOTS_BYTES,
      timeoutMs: ROBOTS_TIMEOUT_MS,
      redirect: strict ? 'manual' : 'follow',
      ...(strict ? { accept: 'text/plain' } : {}),
    });
  } catch (err) {
    if (!strict) return { error: `${url} could not be read (${err.message})` };
    const transient = !(err instanceof ResponseTooLargeError);
    const reason = transient ? err.message : `the response is larger than ${MAX_ROBOTS_BYTES} bytes`;
    return { error: `${url} could not be read (${reason})`, transient };
  }
  if (!strict) {
    if (result.text !== null) return { robots: parseRobots(result.text) };
    if (robotsUnavailable(result.status)) return { robots: { rules: [], crawlDelayMs: 0 } };
    return { error: `${url} could not be read (HTTP ${result.status})` };
  }
  const fail = (reason) => ({ error: `${url} could not be read (${reason})`, transient: false });
  if (result.cfMitigated && result.cfMitigated.trim()) return fail('challenge response');
  if (result.redirected || (result.url !== null && result.url !== url)) return fail('redirected response');
  if (result.status !== 200 || result.text === null) return fail(`HTTP ${result.status}`);
  const mime = (result.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ROBOTS_HTML_MIME.test(mime)) return fail('unexpected HTML content-type');
  if (mime && mime !== 'text/plain') return fail('unexpected content-type');
  const body = result.text.replace(/^\uFEFF/, '');
  if (!body.trim()) return fail('empty robots.txt');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(body)) return fail('invalid robots.txt');
  if (ROBOTS_HTML_CONTENT.test(body) || ROBOTS_CHALLENGE_CONTENT.test(body)) return fail('challenge or HTML content');
  const parsed = parseRobotsDocument(body);
  if (parsed.invalidLines > 0 || !parsed.hasValidGroup) return fail('invalid robots.txt');
  return { robots: parsed.robots };
}

function rollUp(entries, profiles, label) {
  const ok = entries.filter((entry) => entry.status === 'ok');
  const errors = entries.filter((entry) => entry.status === 'error');
  const completeBoards = ok.filter((entry) => entry.complete).map((entry) => entry.board.toLowerCase());
  const closeScope = completeBoards.length > 0 ? { profileIds: profiles.map((profile) => profile.id), boards: completeBoards } : null;
  const notes = entries.filter((entry) => entry.reason !== null).map((entry) => `${entry.board}: ${entry.reason}`);
  if (errors.length > 0) {
    return { status: 'error', reason: `${errors.length} of ${entries.length} ${label} job boards could not be read. ${notes.join(' ')}`, closeScope };
  }
  if (ok.length === 0) return { status: 'skipped', reason: notes.join(' ') || null, closeScope: null };
  return { status: 'ok', complete: completeBoards.length === entries.length, reason: notes.length > 0 ? notes.join(' ') : null, closeScope };
}

function messageOf(err) {
  return `${err instanceof Error ? err.message : String(err)}.`;
}

export async function readBoardSource({ source, boards, profiles, summary, found, fetchImpl, sleep, now = Date.now, terms = SOURCE_TERMS[source], shared = { robotsByHost: new Map(), rateLimited: false } }) {
  const reader = READERS[source];
  const label = SOURCES[source].label;
  const entries = boards.map((board) => {
    const entry = newBoardEntry(board);
    summary.boards.push(entry);
    return entry;
  });
  const started = now();
  const { robotsByHost } = shared;
  let requests = 0;
  let stopReason = null;
  const limitReason = (delay) => {
    if (requests >= terms.maxRequestsPerRun) return `the limit of ${terms.maxRequestsPerRun} ${label} requests per run was reached.`;
    if (now() - started + delay > SOURCE_BUDGET_MS) return `the ${SOURCE_BUDGET_MS / 1000} seconds cv-apply spends on ${label} per run were used up.`;
    return null;
  };
  const request = async (host, path, delay) => {
    await sleep(delay);
    requests += 1;
    return fetchCapped(fetchImpl, `https://${host}${path}`, { maxBytes: terms.maxResponseBytes, timeoutMs: terms.timeoutMs });
  };
  const slowDown = `${label} asked cv-apply to slow down, so this board was not read.`;
  for (const [index, entry] of entries.entries()) {
    const board = boards[index];
    if (stopReason !== null) {
      entry.reason = stopReason;
      continue;
    }
    if (!BOARD_NAME.test(board.board)) {
      entry.status = 'error';
      entry.reason = 'the board name in config.json is not valid; take it off with board remove and add it again.';
      continue;
    }
    const host = hostFor(terms, board);
    if (host === null) {
      entry.status = 'error';
      entry.reason = 'the region in config.json is not valid; take the board off with board remove and add it again.';
      continue;
    }
    if (board.locationFilter !== undefined && board.locationFilter !== null && !isValidBoardLocationFilter(board.locationFilter)) {
      entry.status = 'error';
      entry.reason = 'the locationFilter in config.json is not valid; take the board off with board remove and add it again.';
      continue;
    }
    if (!robotsByHost.has(host)) {
      const limit = limitReason(0);
      if (limit !== null) {
        stopReason = limit;
        entry.reason = limit;
        continue;
      }
      requests += 1;
      robotsByHost.set(host, await readRobots(host, fetchImpl));
    }
    const checked = robotsByHost.get(host);
    const robotsUrl = robotsUrlFor(host);
    if (checked.error) {
      entry.status = 'error';
      entry.reason = `robots.txt could not be checked, so this board was not read: ${checked.error}.`;
      continue;
    }
    const { robots } = checked;
    if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
      entry.reason = `${robotsUrl} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so this board was not read.`;
      continue;
    }
    const path = reader.path(board);
    if (!robotsAllows(robots, path)) {
      entry.reason = `${robotsUrl} does not allow reading ${path}.`;
      continue;
    }
    const delay = Math.max(terms.minDelayMs, robots.crawlDelayMs);
    const limit = limitReason(delay);
    if (limit !== null) {
      stopReason = limit;
      entry.reason = limit;
      continue;
    }
    try {
      const result = await request(host, path, delay);
      if (result.text === null) {
        entry.status = 'error';
        if (result.status === 404) entry.reason = reader.notFound(board);
        else if (result.status === 429) {
          entry.reason = `${label} answered that it is being asked too often (HTTP 429).`;
          shared.rateLimited = true;
          stopReason = slowDown;
        } else entry.reason = `${label} answered HTTP ${result.status}.`;
        continue;
      }
      const parsed = reader.parse(result.text, board);
      entry.jobs = parsed.listed;
      if (parsed.listed > 0 && parsed.cards.length === 0) {
        entry.status = 'error';
        entry.reason = `none of the ${parsed.listed} jobs on the board could be read.`;
        continue;
      }
      for (const card of parsed.cards) {
        const profileIds = matchingProfiles(card.title, profiles);
        if (profileIds.length === 0) continue;
        const description = parsed.descriptions.get(card.id) ?? null;
        const meta = parsed.locationMeta?.get(card.id) ?? {};
        let taggedCard = card;
        if (board.locationFilter) {
          const locMatch = matchBoardLocation({
            location: card.location,
            extraLocations: meta.extraLocations ?? [],
            country: meta.country ?? null,
            workType: card.workType,
            description,
            filter: board.locationFilter,
          });
          if (!locMatch.matched) {
            entry.locationFiltered += 1;
            continue;
          }
          taggedCard = {
            ...card,
            countryRule: locMatch.countryRule,
            countryRuleTarget: locMatch.countryRuleTarget,
            ...(locMatch.countryRuleConfirmedBy ? { countryRuleConfirmedBy: locMatch.countryRuleConfirmedBy } : {}),
          };
        }
        entry.matched += 1;
        for (const profileId of profileIds) found.push({ profileId, card: taggedCard, description });
      }
      entry.status = 'ok';
      entry.complete = parsed.invalid === 0 && parsed.total === parsed.listed;
      if (parsed.invalid > 0) entry.reason = `${parsed.invalid} of the ${parsed.listed} jobs on the board could not be read, so none of its jobs were closed as unseen.`;
      else if (!entry.complete) entry.reason = `the board says it has ${parsed.total ?? 'an unknown number of'} jobs but listed ${parsed.listed}, so none of its jobs were closed as unseen.`;
      else if (reader.tailPath) {
        const tailPath = reader.tailPath(board, parsed.listed);
        let tailReason = robotsAllows(robots, tailPath) ? limitReason(delay) : `${robotsUrl} does not allow reading ${tailPath}.`;
        if (tailReason === null) {
          try {
            const tail = await request(host, tailPath, delay);
            if (tail.text === null) {
              tailReason = `${label} answered HTTP ${tail.status} when asked for jobs past the first ${parsed.listed}.`;
              if (tail.status === 429) {
                shared.rateLimited = true;
                stopReason = slowDown;
              }
            } else if (reader.parse(tail.text, board).listed > 0) tailReason = `${label} listed more jobs past the first ${parsed.listed} it sent.`;
          } catch (err) {
            tailReason = messageOf(err);
          }
        }
        if (tailReason !== null) {
          entry.complete = false;
          entry.reason = `cv-apply could not confirm the board sent all its jobs, so none of its jobs were closed as unseen: ${tailReason}`;
        }
      }
    } catch (err) {
      entry.status = 'error';
      entry.reason = messageOf(err);
    }
  }
  return rollUp(entries, profiles, label);
}

export function greenhouseJobText(text, sourceId) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || String(doc.id) !== sourceId || typeof doc.content !== 'string') return null;
  return greenhouseContentText(doc.content) || null;
}

export async function readGreenhouseDescriptions({ jobs, shared, fetchImpl, sleep, now = Date.now, terms = SOURCE_TERMS.greenhouse }) {
  const result = { texts: new Map(), fetched: 0, failed: [], deferred: 0, reason: null };
  const queue = jobs.slice(0, DESCRIPTION_REQUESTS_PER_RUN);
  result.deferred = jobs.length - queue.length;
  if (queue.length === 0) return result;
  const stop = (index, reason) => {
    result.deferred += queue.length - index;
    result.reason = reason;
    return result;
  };
  if (shared.rateLimited) return stop(0, 'Greenhouse asked cv-apply to slow down while reading the boards, so no job descriptions were read one by one; they are read in a later run.');
  const host = terms.hosts.default;
  const robotsUrl = robotsUrlFor(host);
  const started = now();
  if (!shared.robotsByHost.has(host)) shared.robotsByHost.set(host, await readRobots(host, fetchImpl));
  const checked = shared.robotsByHost.get(host);
  if (checked.error) return stop(0, `robots.txt could not be checked, so no job descriptions were read one by one: ${checked.error}.`);
  const { robots } = checked;
  if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) return stop(0, `${robotsUrl} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so no job descriptions were read one by one.`);
  const delay = Math.max(terms.minDelayMs, robots.crawlDelayMs);
  for (const [index, job] of queue.entries()) {
    const path = `/v1/boards/${encodeURIComponent(job.board)}/jobs/${job.sourceId}`;
    if (!robotsAllows(robots, path)) {
      result.failed.push(job.id);
      continue;
    }
    if (now() - started + delay > DESCRIPTION_BUDGET_MS) return stop(index, `the ${DESCRIPTION_BUDGET_MS / 1000} seconds cv-apply spends reading Greenhouse job descriptions per run were used up; the rest are read in a later run.`);
    await sleep(delay);
    let response;
    try {
      response = await fetchCapped(fetchImpl, `https://${host}${path}`, { maxBytes: DESCRIPTION_MAX_BYTES, timeoutMs: terms.timeoutMs });
    } catch (err) {
      if (err instanceof ResponseTooLargeError) {
        result.failed.push(job.id);
        continue;
      }
      return stop(index, `reading a Greenhouse job description failed (${messageOf(err)}) so the rest are read in a later run.`);
    }
    if (response.text === null) {
      if (response.status === 429 || response.status >= 500) {
        if (response.status === 429) shared.rateLimited = true;
        return stop(index, `Greenhouse answered HTTP ${response.status} when asked for a job description, so the rest are read in a later run.`);
      }
      result.failed.push(job.id);
      continue;
    }
    const text = greenhouseJobText(response.text, job.sourceId);
    if (text === null) {
      result.failed.push(job.id);
      continue;
    }
    result.texts.set(job.id, text);
    result.fetched += 1;
  }
  return result;
}

export function boardSources({ boards, profiles, summary, fetchImpl, sleep, now }) {
  return BOARD_READER_SOURCES.flatMap((source) => {
    const listed = boards.filter((board) => board.source === source);
    if (listed.length === 0) return [];
    const shared = { robotsByHost: new Map(), rateLimited: false };
    const entry = { source, read: (found) => readBoardSource({ source, boards: listed, profiles, summary, found, fetchImpl, sleep, now, shared }) };
    if (source === 'greenhouse') entry.describe = (jobs) => readGreenhouseDescriptions({ jobs, shared, fetchImpl, sleep, now });
    return [entry];
  });
}
