import { normalizeCompanyName } from './settings.mjs';
import { jobIdentityKeys } from './sources.mjs';

export const REPOST_WINDOW_DAYS = 30;
export const CLOSE_UNSEEN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeText(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function placeMatches(wanted, text) {
  if (!wanted || !text) return false;
  const a = normalizeText(wanted);
  const b = normalizeText(text);
  if (!a || !b) return false;
  return ` ${b} `.includes(` ${a} `) || ` ${a} `.includes(` ${b} `);
}

export function duplicateKey({ company, title, location }) {
  const normalizedCompany = company ? normalizeCompanyName(company) : '';
  const normalizedTitle = title ? normalizeText(title) : '';
  if (!normalizedCompany || !normalizedTitle) return null;
  return JSON.stringify([normalizedCompany, normalizedTitle, location ? normalizeText(location) : '']);
}

function timeOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}

function alternatesOf(job) {
  return Array.isArray(job.alternates) ? job.alternates : [];
}

function appliedTo(appliedIds) {
  const ids = new Set(appliedIds);
  return (job) => job.status === 'applied' || jobIdentityKeys(job).some((key) => ids.has(key));
}

export function lastSeenTime(job) {
  let latest = timeOf(job.lastSeenAt);
  for (const alternate of alternatesOf(job)) {
    const seen = timeOf(alternate.lastSeenAt);
    if (seen !== null && (latest === null || seen > latest)) latest = seen;
  }
  return latest;
}

export function createDuplicateIndex(jobs, { appliedIds = [] } = {}) {
  const isApplied = appliedTo(appliedIds);
  const byKey = new Map();
  const keyOfJob = new Map();
  const byAlternate = new Map();
  function remove(job) {
    const key = keyOfJob.get(job);
    if (key === undefined) return;
    keyOfJob.delete(job);
    const rest = byKey.get(key).filter((item) => item !== job);
    if (rest.length === 0) byKey.delete(key);
    else byKey.set(key, rest);
  }
  function add(job) {
    remove(job);
    const key = duplicateKey(job);
    if (key !== null) {
      keyOfJob.set(job, key);
      byKey.set(key, [...(byKey.get(key) ?? []), job]);
    }
    for (const alternate of alternatesOf(job)) byAlternate.set(alternate.id, job);
  }
  for (const job of Object.values(jobs)) add(job);
  return {
    add,
    isApplied,
    alternateOf(id) {
      return byAlternate.get(id) ?? null;
    },
    findRepost(card, now) {
      const key = duplicateKey(card);
      const nowTime = timeOf(now);
      if (key === null || nowTime === null) return null;
      let best = null;
      let bestTime = null;
      for (const job of byKey.get(key) ?? []) {
        if (isApplied(job)) return job;
        const first = timeOf(job.firstSeenAt);
        if (first === null || nowTime - first > REPOST_WINDOW_DAYS * DAY_MS) continue;
        if (best === null || first > bestTime) {
          best = job;
          bestTime = first;
        }
      }
      return best;
    },
  };
}

export function reopenIfClosedUnseen(job) {
  if (job.status !== 'closed' || job.closedReason !== 'unseen') return false;
  job.status = 'new';
  job.closedAt = null;
  job.closedReason = null;
  return true;
}

export function closeUnseenJobs(jobs, { now, source, profileIds, boards = null, places = null, appliedIds = [] }) {
  const isApplied = appliedTo(appliedIds);
  const searched = new Set(profileIds);
  const placeSearched = (profileId, location) => {
    const list = places && Array.isArray(places[profileId]) ? places[profileId] : null;
    return list === null || list.some((place) => placeMatches(place, location));
  };
  const boardSet = Array.isArray(boards) ? new Set(boards.map((board) => String(board).toLowerCase())) : null;
  const nowTime = timeOf(now);
  const closed = [];
  if (nowTime === null || typeof source !== 'string') return closed;
  for (const job of Object.values(jobs)) {
    if (job.source !== source || job.status !== 'new' || isApplied(job)) continue;
    if (boardSet !== null && (typeof job.board !== 'string' || !boardSet.has(job.board.toLowerCase()))) continue;
    if (!Array.isArray(job.profileIds) || !job.profileIds.some((id) => searched.has(id) && placeSearched(id, job.location))) continue;
    const seen = lastSeenTime(job);
    if (seen === null || nowTime - seen <= CLOSE_UNSEEN_DAYS * DAY_MS) continue;
    job.status = 'closed';
    job.closedAt = now;
    job.closedReason = 'unseen';
    closed.push(job.id);
  }
  return closed;
}
