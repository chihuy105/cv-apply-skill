import {
  DESCRIPTION_MAX_BYTES,
  MAX_CRAWL_DELAY_MS,
  ROBOTS_TIMEOUT_MS,
  SOURCE_TERMS,
  ashbyDescription,
  fetchCapped,
  greenhouseJobText,
  jobsList,
  leverDescription,
  objectOf,
  parseJson,
  readRobots,
  robotsAllows,
  robotsUrlFor,
} from './ats.mjs';
import { BOARD_NAME, SOURCES } from './sources.mjs';

const NUMERIC_ID = /^\d{1,20}$/;

function fail(note) {
  return { text: null, note };
}

function buildPath(source, boardName, id) {
  if (source === 'greenhouse') return `/v1/boards/${encodeURIComponent(boardName.toLowerCase())}/jobs/${id}`;
  if (source === 'lever') return `/v0/postings/${encodeURIComponent(boardName)}/${id}?mode=json`;
  return `/posting-api/job-board/${encodeURIComponent(boardName)}`;
}

function parseBody(source, raw, id, label) {
  try {
    if (source === 'greenhouse') {
      const text = greenhouseJobText(raw, id);
      return text ? { text, note: null } : fail(`${label} had no readable description.`);
    }
    if (source === 'lever') {
      const doc = JSON.parse(raw);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fail(`${label} had no readable description.`);
      if (String(doc.id ?? '').toLowerCase() !== id) return fail(`${label}: the job was not found in the board's answer, it may be closed.`);
      const text = leverDescription(doc);
      return text ? { text, note: null } : fail(`${label} had no readable description.`);
    }
    const jobs = jobsList(parseJson(raw));
    const item = jobs.find((entry) => String(objectOf(entry).id ?? '').toLowerCase() === id);
    if (!item) return fail(`${label}: the job was not found in the board's answer, it may be closed.`);
    const text = ashbyDescription(objectOf(item));
    return text ? { text, note: null } : fail(`${label} had no readable description.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(`${label} could not be read (${message}).`);
  }
}

export async function readLinkDescription({ card, board, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const source = card?.source;
  const label = SOURCES[source]?.label ?? 'Job board';
  const terms = SOURCE_TERMS[source];
  if (!terms || !board || typeof board.board !== 'string' || !BOARD_NAME.test(board.board)) {
    return fail(`${label} board setting in config.json is not valid.`);
  }
  const host = terms.hosts[board.region ?? 'default'] ?? null;
  if (!host) {
    return fail(`${label} region in config.json is not valid.`);
  }
  const id = typeof card?.id === 'string' ? card.id : '';
  if (source === 'greenhouse') {
    if (id.startsWith('eu-')) return fail("Greenhouse's EU job boards cannot be read.");
    if (!NUMERIC_ID.test(id)) return fail(`${label} job id is not valid.`);
  } else if (!id) {
    return fail(`${label} job id is not valid.`);
  }
  const path = buildPath(source, board.board, id);
  const robotsUrl = robotsUrlFor(host);
  let checked;
  try {
    checked = await readRobots(host, fetchImpl);
  } catch (err) {
    return fail(`${label} robots.txt could not be checked (${err instanceof Error ? err.message : String(err)}).`);
  }
  if (checked.error) {
    return fail(`${label} robots.txt could not be checked (${checked.error}).`);
  }
  const { robots } = checked;
  if (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS) {
    return fail(`${label}: ${robotsUrl} asks for ${robots.crawlDelayMs / 1000} seconds between requests, more than the ${MAX_CRAWL_DELAY_MS / 1000} seconds cv-apply waits.`);
  }
  if (!robotsAllows(robots, path)) {
    return fail(`${label}: ${robotsUrl} does not allow reading it.`);
  }
  await sleep(Math.max(terms.minDelayMs, robots.crawlDelayMs));
  const maxBytes = source === 'ashby' ? terms.maxResponseBytes : DESCRIPTION_MAX_BYTES;
  const timeoutMs = source === 'ashby' ? terms.timeoutMs : Math.min(terms.timeoutMs, ROBOTS_TIMEOUT_MS);
  let response;
  try {
    response = await fetchCapped(fetchImpl, `https://${host}${path}`, { maxBytes, timeoutMs });
  } catch (err) {
    return fail(`${label} could not be read (${err instanceof Error ? err.message : String(err)}).`);
  }
  if (response.text === null) {
    if (response.status === 404 || response.status === 410) {
      return fail(`${label} has no such job on that board; it may be closed.`);
    }
    if (response.status === 429) {
      return fail(`${label} asked cv-apply to slow down, try again later.`);
    }
    return fail(`${label} answered HTTP ${response.status}.`);
  }
  return parseBody(source, response.text, id, label);
}
