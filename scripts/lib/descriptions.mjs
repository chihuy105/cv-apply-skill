import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentCvDecision } from './cv-match.mjs';
import { createDuplicateIndex, descriptionTextHash, findDescriptionDuplicate, lastSeenTime, reopenIfClosedUnseen } from './dedupe.mjs';
import { toText } from './jobs.mjs';
import { collectAppliedKeys, jobIdentityKeys, routeRegionOfUrl } from './sources.mjs';
import { UserError, readDocument, readOptionalDocument, updateDocument } from './store.mjs';
import { descriptionConfirmsCountry } from './board-presets.mjs';

export const MAX_DESCRIPTION = 50000;
export const MAX_DESCRIPTION_FILES = 3000;
export const DESCRIPTION_RETENTION_DAYS = 60;
export const DESCRIPTIONS_DIR = 'descriptions';
export const DESCRIPTION_SOURCES = ['board-api', 'detail-page', 'pasted'];
export const OPEN_MARKER = '<<<JOB_DESCRIPTION';
export const CLOSE_MARKER = 'JOB_DESCRIPTION>>>';
export const CLIP_NOTE = '[cv-apply: the rest of this description was cut at 50,000 characters]';
const STORED_FIELDS = ['descriptionFile', 'descriptionSource', 'descriptionFetchedAt', 'descriptionSha256', 'descriptionTextSha256', 'descriptionTruncated'];
const SAFE_FILE = /^descriptions\/[A-Za-z0-9_-]+\.txt$/;
const LINE_BREAK = '\uE000';
const BLOCK_BOUNDARY = /<\/?(?:p|div|h[1-6]|tr|ul|ol|table|section|article|blockquote|pre)\b[^>]*>|<br\s*\/?>|<\/li\s*>/gi;
const DAY_MS = 24 * 60 * 60 * 1000;

function timeOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function neutralizeMarkers(text, name = 'JOB_DESCRIPTION') {
  const open = new RegExp(`<+(?=${name})`, 'g');
  const close = new RegExp(`(?<=${name})>+`, 'g');
  let current = String(text ?? '');
  for (;;) {
    const next = current.replace(open, '').replace(close, '');
    if (next === current) return next;
    current = next;
  }
}

export function cleanDescription(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ');
  return neutralizeMarkers(normalized)
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function htmlToText(html) {
  const marked = String(html ?? '')
    .replaceAll(LINE_BREAK, ' ')
    .replace(/<li\b[^>]*>/gi, `${LINE_BREAK}- `)
    .replace(BLOCK_BOUNDARY, LINE_BREAK);
  const lines = [];
  let bullet = false;
  for (const raw of toText(marked).split(LINE_BREAK)) {
    const line = raw.trim();
    if (!line) continue;
    if (line === '-') {
      bullet = true;
      continue;
    }
    lines.push(bullet && !line.startsWith('- ') ? `- ${line}` : line);
    bullet = false;
  }
  return cleanDescription(lines.join('\n'));
}

export function greenhouseContentText(content) {
  const raw = String(content ?? '');
  return htmlToText(/<[a-z!/]/i.test(raw) ? raw : toText(raw));
}

export function clipDescription(text) {
  if (text.length <= MAX_DESCRIPTION) return { text, truncated: false };
  const room = MAX_DESCRIPTION - CLIP_NOTE.length - 1;
  const head = text.slice(0, room);
  const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' '));
  return { text: `${(cut > room / 2 ? head.slice(0, cut) : head).trimEnd()}\n${CLIP_NOTE}`, truncated: true };
}

export function descriptionPath(job) {
  return `${DESCRIPTIONS_DIR}/${job.id.replace(':', '_')}.txt`;
}

function reconcileCountryRuleWithDescription(job, cleanedText) {
  if (!job || job.status === 'applied') return;
  const target = job.countryRuleTarget ?? 'VN';
  if (job.countryRule === 'unconfirmed' && descriptionConfirmsCountry(cleanedText, target)) {
    job.countryRule = 'confirmed';
    job.countryRuleConfirmedBy = 'description';
  } else if (job.countryRule === 'confirmed' && job.countryRuleConfirmedBy === 'description' && !descriptionConfirmsCountry(cleanedText, target)) {
    job.countryRule = 'unconfirmed';
    delete job.countryRuleConfirmedBy;
  }
}

export function writeJobDescription(home, job, text, { source, now }) {
  if (!DESCRIPTION_SOURCES.includes(source)) throw new Error(`Unknown description source "${source}".`);
  const cleaned = cleanDescription(text);
  if (!cleaned) return false;
  const relative = descriptionPath(job);
  if (!SAFE_FILE.test(relative)) throw new Error(`Job id "${job.id}" cannot name a description file.`);
  const { text: stored, truncated } = clipDescription(cleaned);
  mkdirSync(join(home, DESCRIPTIONS_DIR), { recursive: true, mode: 0o700 });
  const path = join(home, relative);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${stored}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  job.descriptionFile = relative;
  job.descriptionSource = source;
  job.descriptionFetchedAt = now;
  job.descriptionSha256 = sha256(cleaned);
  job.descriptionTextSha256 = descriptionTextHash(cleaned);
  job.descriptionTruncated = truncated;
  reconcileCountryRuleWithDescription(job, cleaned);
  delete job.descriptionFailedAt;
  delete job.descriptionFailedReason;
  delete job.descriptionForgottenAt;
  delete job.detailDeferredCount;
  delete job.detailRequestedAt;
  return true;
}

function hasDescriptionDerivedDecision(job) {
  const decision = job?.cvDecision;
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return false;
  if (decision.descriptionSha256 != null || decision.jobTagSource === 'job-description') return true;
  return Array.isArray(decision.fitSummary?.requirements)
    && decision.fitSummary.requirements.some((r) => Boolean(r?.evidence?.jobExcerpt));
}

function removeDescriptionFile(home, job) {
  const had = typeof job.descriptionFile === 'string';
  if (had && SAFE_FILE.test(job.descriptionFile)) rmSync(join(home, job.descriptionFile), { force: true });
  for (const field of STORED_FIELDS) delete job[field];
  if (job.status !== 'applied' && job.countryRule === 'confirmed' && job.countryRuleConfirmedBy === 'description') {
    job.countryRule = 'unconfirmed';
    delete job.countryRuleConfirmedBy;
  }
  if (had || hasDescriptionDerivedDecision(job)) {
    delete job.cvDecision;
  }
  return had;
}

export function acceptsBoardDescription(job, source = 'board-api') {
  if (!job || typeof job !== 'object' || job.descriptionForgottenAt) return false;
  if (job.status === 'closed' || job.status === 'skipped') return false;
  return !job.descriptionFile || job.descriptionSource === source;
}

export function mergeDuplicateJobInto(home, doc, canonical, duplicate, { now, appliedIds = [] } = {}) {
  if (!canonical || !duplicate || canonical.id === duplicate.id) return null;
  const appliedSet = new Set(appliedIds);
  const isProtected = (job) => job.status === 'applied' || appliedSet.has(job.id) || job.status === 'potential';
  if (isProtected(canonical) && isProtected(duplicate)) return null;
  if (isProtected(duplicate) && !isProtected(canonical)) {
    [canonical, duplicate] = [duplicate, canonical];
  }
  if (!Array.isArray(canonical.alternates)) canonical.alternates = [];
  const addAlt = (entry) => {
    if (!entry || !entry.id || entry.id === canonical.id) return;
    const known = canonical.alternates.find((a) => a.id === entry.id);
    if (known) {
      const entrySeen = timeOf(entry.lastSeenAt);
      const knownSeen = timeOf(known.lastSeenAt);
      if (entrySeen !== null && (knownSeen === null || entrySeen > knownSeen)) {
        known.lastSeenAt = entry.lastSeenAt;
      }
      return;
    }
    canonical.alternates.push({ ...entry });
  };
  const dupEntry = {
    id: duplicate.id,
    url: duplicate.url ?? null,
    firstSeenAt: duplicate.firstSeenAt ?? now,
    lastSeenAt: duplicate.lastSeenAt ?? now,
  };
  if (typeof duplicate.board === 'string' && duplicate.board) dupEntry.board = duplicate.board;
  const region = routeRegionOfUrl(duplicate.source, duplicate.url);
  if (region !== null) dupEntry.region = region;
  if (canonical.source !== duplicate.source) {
    if (typeof duplicate.easyApply === 'boolean') dupEntry.easyApply = duplicate.easyApply;
    if (duplicate.origin === 'manual') dupEntry.origin = 'manual';
  }
  addAlt(dupEntry);
  for (const alt of Array.isArray(duplicate.alternates) ? duplicate.alternates : []) {
    addAlt(alt);
  }
  if (Array.isArray(duplicate.profileIds)) {
    if (!Array.isArray(canonical.profileIds)) canonical.profileIds = [];
    for (const pid of duplicate.profileIds) {
      if (typeof pid === 'string' && pid && !canonical.profileIds.includes(pid)) {
        canonical.profileIds.push(pid);
      }
    }
  }
  const dupSeen = timeOf(duplicate.lastSeenAt);
  const canSeen = timeOf(canonical.lastSeenAt);
  if (dupSeen !== null && (canSeen === null || dupSeen > canSeen)) {
    canonical.lastSeenAt = duplicate.lastSeenAt;
  }
  if (!appliedSet.has(canonical.id) && canonical.status !== 'applied') {
    reopenIfClosedUnseen(canonical);
  }
  if (home && !canonical.descriptionFile && duplicate.descriptionFile) {
    const text = readDescriptionText(home, duplicate);
    if (text) {
      writeJobDescription(home, canonical, text, {
        source: duplicate.descriptionSource ?? 'board-api',
        now: duplicate.descriptionFetchedAt ?? now,
      });
    }
  }
  if (home && duplicate.descriptionFile) {
    removeDescriptionFile(home, duplicate);
  }
  delete doc.jobs[duplicate.id];
  return { canonical, removedId: duplicate.id };
}

export function saveBoardDescriptions(home, doc, texts, { now, onlyMissing = false, source = 'board-api', appliedIds = [] }) {
  const result = { saved: 0, errors: [], mergedInto: new Map() };
  for (const [id, text] of texts) {
    const job = Object.hasOwn(doc.jobs, id) ? doc.jobs[id] : null;
    if (!acceptsBoardDescription(job, source) || (onlyMissing && job.descriptionFile)) continue;
    const cleaned = cleanDescription(text);
    if (!cleaned) continue;
    reconcileCountryRuleWithDescription(job, cleaned);
    if (job.descriptionFile && job.descriptionSha256 === sha256(cleaned)) continue;
    const dup = findDescriptionDuplicate(doc.jobs, job, cleaned, {
      now,
      appliedIds,
      readDescription: (other) => readDescriptionText(home, other),
    });
    if (dup) {
      const merged = mergeDuplicateJobInto(home, doc, dup, job, { now, appliedIds });
      if (merged) {
        result.mergedInto.set(id, merged.canonical.id);
        continue;
      }
    }
    try {
      if (writeJobDescription(home, job, cleaned, { source, now })) result.saved += 1;
    } catch (err) {
      result.errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

export function pruneDescriptions(home, doc, { now, appliedIds = [] }) {
  const nowTime = timeOf(now);
  const jobsMap = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
  const jobs = Object.values(jobsMap).filter((job) => job && typeof job === 'object');
  const appliedEntries = [
    ...Array.from(appliedIds ?? []).filter((id) => typeof id === 'string' && id).map((jobId) => ({ jobId })),
    ...jobs.filter((job) => job.status === 'applied' && typeof job.id === 'string' && job.id).map((job) => ({ jobId: job.id })),
  ];
  const applied = collectAppliedKeys(jobsMap, appliedEntries);
  const isApplied = (job) => job.status === 'applied' || jobIdentityKeys(job).some((key) => applied.has(key));
  let removed = 0;
  const drop = (job) => {
    if (removeDescriptionFile(home, job)) removed += 1;
  };
  if (nowTime !== null) {
    for (const job of jobs) {
      if (!job.descriptionFile || isApplied(job)) continue;
      let since = null;
      if (job.status === 'closed') since = timeOf(job.closedAt);
      else if (job.status === 'skipped') since = timeOf(job.skippedAt) ?? timeOf(job.descriptionFetchedAt);
      if (since !== null && nowTime - since > DESCRIPTION_RETENTION_DAYS * DAY_MS) drop(job);
    }
  }
  const dir = join(home, DESCRIPTIONS_DIR);
  if (!existsSync(dir)) return removed;
  const referenced = new Set(jobs.filter((job) => typeof job.descriptionFile === 'string').map((job) => job.descriptionFile));
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.txt'))) {
    if (referenced.has(`${DESCRIPTIONS_DIR}/${name}`)) continue;
    rmSync(join(dir, name), { force: true });
    removed += 1;
  }
  let excess = readdirSync(dir).filter((entry) => entry.endsWith('.txt')).length - MAX_DESCRIPTION_FILES;
  if (excess <= 0) return removed;
  const rank = (job) => (job.status === 'closed' || job.status === 'skipped' ? 0 : 1);
  const candidates = jobs
    .filter((job) => job.descriptionFile && job.status !== 'potential' && !isApplied(job))
    .sort((a, b) => rank(a) - rank(b) || (lastSeenTime(a) ?? 0) - (lastSeenTime(b) ?? 0) || String(a.id).localeCompare(String(b.id)));
  for (const job of candidates) {
    if (excess <= 0) break;
    drop(job);
    excess -= 1;
  }
  return removed;
}

export function findJob(doc, jobId) {
  const id = typeof jobId === 'string' ? jobId.trim() : '';
  if (!id) throw new UserError('Give one jobId.');
  const jobs = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : null;
  if (!jobs) throw new UserError('jobs.json has an invalid jobs map; fix or restore it by hand.');
  const job = Object.hasOwn(jobs, id) ? jobs[id] : createDuplicateIndex(jobs).alternateOf(id);
  if (!job) throw new UserError(`Job "${id}" was not found in jobs.json.`);
  return job;
}

export function readDescriptionText(home, job) {
  if (typeof job.descriptionFile !== 'string' || !SAFE_FILE.test(job.descriptionFile)) return null;
  let text;
  try {
    text = readFileSync(join(home, job.descriptionFile), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return cleanDescription(text) || null;
}

function readDescription(home, job) {
  const cleaned = readDescriptionText(home, job);
  return cleaned ? `${OPEN_MARKER}\n${cleaned}\n${CLOSE_MARKER}` : null;
}

export function showJob(home, jobId) {
  const job = findJob(readDocument(home, 'jobs'), jobId);
  const profilesDoc = readOptionalDocument(home, 'profiles') ?? { profiles: [] };
  const jobOut = { ...job };
  let fitSummary = null;
  let fitSummaryStale = false;
  if (jobOut.cvDecision && typeof jobOut.cvDecision === 'object' && !Array.isArray(jobOut.cvDecision)) {
    const fresh = currentCvDecision(job, { home, profilesDoc });
    if (fresh) {
      fitSummary = fresh.fitSummary ?? null;
    } else {
      fitSummaryStale = true;
      const { fitSummary: _dropped, ...restDecision } = jobOut.cvDecision;
      jobOut.cvDecision = restDecision;
    }
  }
  return {
    job: jobOut,
    description: readDescription(home, job),
    fitSummary,
    fitSummaryStale,
  };
}

export function forgetDescription(home, jobId, { now = new Date().toISOString() } = {}) {
  return updateDocument(home, 'jobs', (doc) => {
    const job = findJob(doc, jobId);
    const forgotten = removeDescriptionFile(home, job);
    delete job.descriptionFailedAt;
    delete job.descriptionFailedReason;
    delete job.detailDeferredCount;
    delete job.detailRequestedAt;
    job.descriptionForgottenAt = now;
    return { id: job.id, forgotten };
  });
}
