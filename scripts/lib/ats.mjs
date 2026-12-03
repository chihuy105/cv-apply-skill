import { cleanText } from './jobs.mjs';
import { BOARD_NAME, SOURCES } from './sources.mjs';

export const USER_AGENT = 'cv-apply (+https://github.com/chihuy105/cv-apply-skill)';
export const ROBOTS_TOKEN = 'cv-apply';
export const MAX_ROBOTS_BYTES = 500 * 1024;
export const MAX_CRAWL_DELAY_MS = 10000;
export const SOURCE_BUDGET_MS = 180000;
const MAX_TITLE = 300;
const MAX_LOCATION = 200;
const WORK_TYPE_WORD = /\b(remote|hybrid|on-site|onsite)\b/i;
const WORK_TYPE_VALUES = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'onsite', onsite: 'onsite' };

export const SOURCE_TERMS = {
  greenhouse: {
    host: 'boards-api.greenhouse.io',
    robotsUrl: 'https://boards-api.greenhouse.io/robots.txt',
    termsUrl: 'https://docs.greenhouse.io/job-board.html',
    checkedAt: '2026-12-03',
    minDelayMs: 1000,
    maxRequestsPerRun: 40,
    maxResponseBytes: 8 * 1024 * 1024,
    timeoutMs: 20000,
  },
};

export class FetchError extends Error {}

export function parseRobots(text, token = ROBOTS_TOKEN) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const rawLine of String(text ?? '').split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!lastWasAgent || current === null) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (current === null) continue;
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
  return { rules: chosen.flatMap((group) => group.rules), crawlDelayMs: delays.length > 0 ? Math.max(...delays) * 1000 : 0 };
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

export async function fetchCapped(fetchImpl, url, { maxBytes, timeoutMs, redirect = 'manual' }) {
  try {
    const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept: 'application/json, text/plain;q=0.9' }, redirect, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {}
      return { status: response.status, text: null };
    }
    const chunks = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new FetchError(`the response is larger than ${maxBytes} bytes`);
        chunks.push(chunk);
      }
    }
    return { status: response.status, text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8') };
  } catch (err) {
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

export function parseGreenhouseJobs(text, entry) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new FetchError('the board did not return valid JSON');
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.jobs)) throw new FetchError('the board response has no jobs list');
  const board = entry.board.toLowerCase();
  const cards = [];
  const seen = new Set();
  let invalid = 0;
  for (const raw of doc.jobs) {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const id = item.id;
    const title = clip(item.title, MAX_TITLE);
    if (!Number.isSafeInteger(id) || id <= 0 || title === null) {
      invalid += 1;
      continue;
    }
    const sourceId = String(id);
    if (seen.has(sourceId)) continue;
    seen.add(sourceId);
    const location = clip(item.location && typeof item.location === 'object' ? item.location.name : null, MAX_LOCATION);
    const published = typeof item.first_published === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(item.first_published) : null;
    cards.push({
      id: sourceId,
      source: 'greenhouse',
      url: `https://job-boards.greenhouse.io/${board}/jobs/${sourceId}`,
      title,
      company: entry.company,
      location,
      workType: workTypeOf(location),
      postedAt: published ? published[0] : null,
      easyApply: null,
      board,
    });
  }
  const total = doc.meta && typeof doc.meta === 'object' && Number.isInteger(doc.meta.total) ? doc.meta.total : null;
  return { cards, invalid, total, listed: doc.jobs.length };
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
    path: (board) => `/v1/boards/${encodeURIComponent(board)}/jobs`,
    parse: parseGreenhouseJobs,
    notFound: (board) => `Greenhouse has no job board named "${board}" on its US job boards (boards-api.greenhouse.io); check the name in the board's link. Boards on Greenhouse's EU job boards cannot be read.`,
  },
};

export const BOARD_READER_SOURCES = Object.keys(READERS);

function newBoardEntry(board) {
  return { source: board.source, board: board.board, company: board.company, status: 'skipped', complete: false, jobs: 0, matched: 0, reason: null };
}

async function readRobots(terms, fetchImpl) {
  let result;
  try {
    result = await fetchCapped(fetchImpl, terms.robotsUrl, { maxBytes: MAX_ROBOTS_BYTES, timeoutMs: terms.timeoutMs, redirect: 'follow' });
  } catch (err) {
    return { error: `${terms.robotsUrl} could not be read (${err.message})` };
  }
  if (result.status === 404 || result.status === 410) return { robots: { rules: [], crawlDelayMs: 0 } };
  if (result.text === null) return { error: `${terms.robotsUrl} could not be read (HTTP ${result.status})` };
  return { robots: parseRobots(result.text) };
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

export async function readBoardSource({ source, boards, profiles, summary, found, fetchImpl, sleep, now = Date.now, terms = SOURCE_TERMS[source] }) {
  const reader = READERS[source];
  const label = SOURCES[source].label;
  const entries = boards.map((board) => {
    const entry = newBoardEntry(board);
    summary.boards.push(entry);
    return entry;
  });
  const started = now();
  const checked = await readRobots(terms, fetchImpl);
  let requests = 1;
  if (checked.error) {
    const reason = `robots.txt could not be checked, so no ${label} job board was read: ${checked.error}.`;
    for (const entry of entries) entry.reason = reason;
    return { status: 'error', reason, closeScope: null };
  }
  const { robots } = checked;
  if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
    const reason = `${terms.robotsUrl} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits, so no ${label} job board was read.`;
    for (const entry of entries) entry.reason = reason;
    return { status: 'skipped', reason, closeScope: null };
  }
  const delay = Math.max(terms.minDelayMs, robots.crawlDelayMs);
  let stopReason = null;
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
    const path = reader.path(board.board);
    if (!robotsAllows(robots, path)) {
      entry.reason = `${terms.robotsUrl} does not allow reading ${path}.`;
      continue;
    }
    if (requests >= terms.maxRequestsPerRun) {
      stopReason = `the limit of ${terms.maxRequestsPerRun} ${label} requests per run was reached.`;
      entry.reason = stopReason;
      continue;
    }
    if (now() - started + delay > SOURCE_BUDGET_MS) {
      stopReason = `the ${SOURCE_BUDGET_MS / 1000} seconds cv-apply spends on ${label} per run were used up.`;
      entry.reason = stopReason;
      continue;
    }
    await sleep(delay);
    requests += 1;
    try {
      const result = await fetchCapped(fetchImpl, `https://${terms.host}${path}`, { maxBytes: terms.maxResponseBytes, timeoutMs: terms.timeoutMs });
      if (result.text === null) {
        entry.status = 'error';
        if (result.status === 404) entry.reason = reader.notFound(board.board);
        else if (result.status === 429) {
          entry.reason = `${label} answered that it is being asked too often (HTTP 429).`;
          stopReason = `${label} asked cv-apply to slow down, so this board was not read.`;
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
        if (profileIds.length > 0) entry.matched += 1;
        for (const profileId of profileIds) found.push({ profileId, card });
      }
      entry.status = 'ok';
      entry.complete = parsed.invalid === 0 && parsed.total === parsed.listed;
      if (parsed.invalid > 0) entry.reason = `${parsed.invalid} of the ${parsed.listed} jobs on the board could not be read, so none of its jobs were closed as unseen.`;
      else if (!entry.complete) entry.reason = `the board says it has ${parsed.total ?? 'an unknown number of'} jobs but listed ${parsed.listed}, so none of its jobs were closed as unseen.`;
    } catch (err) {
      entry.status = 'error';
      entry.reason = `${err instanceof Error ? err.message : String(err)}.`;
    }
  }
  return rollUp(entries, profiles, label);
}

export function boardSources({ boards, profiles, summary, fetchImpl, sleep, now }) {
  return BOARD_READER_SOURCES.flatMap((source) => {
    const listed = boards.filter((board) => board.source === source);
    if (listed.length === 0) return [];
    return [{ source, read: (found) => readBoardSource({ source, boards: listed, profiles, summary, found, fetchImpl, sleep, now }) }];
  });
}
