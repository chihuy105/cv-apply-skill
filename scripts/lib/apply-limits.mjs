import { UserError } from './store.mjs';
import { checkLinkedInAccessGate, normalizeLinkedInAccess } from './linkedin-guard.mjs';

export const DAILY_CEILING = 10;
export const ITVIEC_ATTENDED_DAILY_CEILING = DAILY_CEILING;
export const CAP_TARGETS = Object.freeze(['linkedin', 'other']);
export const APPLY_SOURCES = ['greenhouse', 'lever', 'ashby', 'linkedin'];
export const SUBMITTED_MODES = ['assisted', 'auto'];
export const OWN_BROWSER_COUNTED_SOURCES = [...APPLY_SOURCES, 'itviec'];

export function countsTowardDailyLimits(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (SUBMITTED_MODES.includes(entry.mode)) return true;
  return entry.mode === 'manual' && OWN_BROWSER_COUNTED_SOURCES.includes(entry.source);
}
export const LINKEDIN_WEEK1_PER_DAY = 2;
export const LINKEDIN_WEEK2_PER_DAY = 3;
export const LINKEDIN_MAX_PER_DAY = 5;
export const LINKEDIN_WEEK1_MAX_DAYS = 4;
export const LIMIT_HALVING_DAYS = 7;
export const LINKEDIN_START_HOUR = 9;
export const LINKEDIN_END_HOUR = 19;
export const SAME_SITE_GAP_MS = [4 * 60000, 9 * 60000];
export const CROSS_SITE_GAP_MS = 2 * 60000;
export const SITE_BLOCK_KINDS = Object.freeze(['limit', 'speed', 'unusual-activity', 'captcha', 'verification', 'restriction', 'automation-warning']);
export const STOP_KINDS = ['limit', 'speed', 'unusual-activity', 'captcha', 'verification', 'restriction', 'automation-warning', 'form', 'failed-submit', 'unconfirmed-submit'];

const DAY_MS = 24 * 60 * 60 * 1000;
const SITE_BLOCK_SET = new Set(SITE_BLOCK_KINDS);
const LINKEDIN_NOTICES = SITE_BLOCK_SET;
const LINKEDIN_SWITCH_OFF = new Set(['verification', 'restriction', 'automation-warning']);
const SUBMIT_FAILURES = new Set(['failed-submit', 'unconfirmed-submit']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SITE_KEY = /^[a-z0-9-]+$/;

function objectOf(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function isoOrNull(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

function dateOrNull(value) {
  return typeof value === 'string' && DATE.test(value) ? value : null;
}

function countOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function timeOf(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid timestamp: ${iso}`);
  return ms;
}

export function systemTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function zonedParts(iso, timeZone, withMinutes = false) {
  const parts = {};
  const options = { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' };
  if (withMinutes) {
    options.minute = '2-digit';
    options.second = '2-digit';
  }
  const format = new Intl.DateTimeFormat('en-CA', options);
  for (const part of format.formatToParts(new Date(timeOf(iso)))) parts[part.type] = part.value;
  return parts;
}

export function formatLocalTime(iso, timeZone) {
  const parts = zonedParts(iso, timeZone, true);
  return {
    at: new Date(timeOf(iso)).toISOString(),
    local: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`,
    timeZone,
    subjectToRecheck: true,
  };
}

function addUtcDays(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function localTimeInstant(dateStr, hour, timeZone) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const wantWall = Date.UTC(year, month - 1, day, hour, 0, 0);
  let ms = wantWall;
  for (let i = 0; i < 4; i += 1) {
    const parts = zonedParts(new Date(ms).toISOString(), timeZone, true);
    const gotWall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    const diff = wantWall - gotWall;
    if (diff === 0) break;
    ms += diff;
  }
  for (let step = 0; step < 8; step += 1) {
    const iso = new Date(ms).toISOString();
    const gotDate = localDateOf(iso, timeZone);
    const gotHour = localHourOf(iso, timeZone);
    if (gotDate > dateStr || (gotDate === dateStr && gotHour >= hour)) break;
    ms += 15 * 60 * 1000;
  }
  return ms;
}

export function localDateOf(iso, timeZone) {
  const parts = zonedParts(iso, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function localHourOf(iso, timeZone) {
  return Number(zonedParts(iso, timeZone).hour);
}

export function utcDateOf(iso) {
  return new Date(timeOf(iso)).toISOString().slice(0, 10);
}

function daysBetween(fromDate, toDate) {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

export function normalizeLimits(raw) {
  const source = objectOf(raw);
  const linkedin = objectOf(source.linkedin);
  const pacing = objectOf(source.pacing);
  const nextAt = {};
  for (const [key, value] of Object.entries(objectOf(pacing.nextAt))) {
    if (isoOrNull(value)) nextAt[key] = value;
  }
  const streaks = objectOf(source.streaks);
  const sitePauses = {};
  for (const [site, entry] of Object.entries(objectOf(source.sitePauses))) {
    if (!SITE_KEY.test(site) || site === 'linkedin') continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const localDate = dateOrNull(entry.localDate);
    const kind = SITE_BLOCK_SET.has(entry.kind) ? entry.kind : null;
    const at = isoOrNull(entry.at);
    if (localDate && kind && at) {
      sitePauses[site] = { localDate, kind, at };
    }
  }
  return {
    linkedin: {
      rampStartedAt: isoOrNull(linkedin.rampStartedAt),
      week1Days: Array.isArray(linkedin.week1Days) ? linkedin.week1Days.filter((day) => dateOrNull(day)) : [],
      limitNoticeAt: isoOrNull(linkedin.limitNoticeAt),
      pausedUtcDate: dateOrNull(linkedin.pausedUtcDate),
      ...normalizeLinkedInAccess(linkedin),
    },
    pausedLocalDate: dateOrNull(source.pausedLocalDate),
    sitePauses,
    pacing: { lastSubmitAt: isoOrNull(pacing.lastSubmitAt), nextAt },
    streaks: { failedSubmits: countOf(streaks.failedSubmits), linkedinStops: countOf(streaks.linkedinStops) },
  };
}

export function capBucketOf(source) {
  return source === 'linkedin' ? 'linkedin' : 'other';
}

function rawCapValue(autoSubmit, key) {
  if (!autoSubmit || typeof autoSubmit !== 'object' || Array.isArray(autoSubmit)) return 0;
  if (key && autoSubmit[key] !== undefined && autoSubmit[key] !== null) {
    return Number.isSafeInteger(autoSubmit[key]) && autoSubmit[key] > 0 ? autoSubmit[key] : 0;
  }
  return Number.isSafeInteger(autoSubmit.dailyCap) && autoSubmit.dailyCap > 0 ? autoSubmit.dailyCap : 0;
}

export function effectiveCap(config, target = null) {
  const autoSubmit = config && typeof config === 'object' ? config.autoSubmit : null;
  let key = null;
  if (target === 'linkedin') key = 'linkedinDailyCap';
  else if (target === 'other') key = 'otherSitesDailyCap';
  const raw = rawCapValue(autoSubmit, key);
  return { dailyCap: raw, effectiveCap: Math.min(raw, DAILY_CEILING), ceiling: DAILY_CEILING, ceilingApplied: raw > DAILY_CEILING };
}

export function effectiveCaps(config) {
  return {
    linkedin: effectiveCap(config, 'linkedin'),
    otherSites: effectiveCap(config, 'other'),
  };
}

export function submittedRecords(applications, pending) {
  const seen = new Set();
  const out = [];
  for (const entry of [...(Array.isArray(pending) ? pending : []), ...(Array.isArray(applications) ? applications : [])]) {
    if (!entry || typeof entry !== 'object' || typeof entry.jobId !== 'string' || seen.has(entry.jobId)) continue;
    if (!countsTowardDailyLimits(entry) || !isoOrNull(entry.submittedAt)) continue;
    seen.add(entry.jobId);
    out.push(entry);
  }
  return out;
}

export function countLocalDay(records, now, timeZone, { bucket = 'all' } = {}) {
  const today = localDateOf(now, timeZone);
  return records.filter((entry) => {
    if ((dateOrNull(entry.localDate) ?? localDateOf(entry.submittedAt, timeZone)) !== today) return false;
    if (bucket === 'linkedin') return entry.source === 'linkedin';
    if (bucket === 'other') return entry.source !== 'linkedin';
    return true;
  }).length;
}

export function capToday(config, records, now, timeZone, { bucket = null } = {}) {
  if (bucket === 'linkedin' || bucket === 'other') {
    const cap = effectiveCap(config, bucket);
    const usedToday = countLocalDay(records, now, timeZone, { bucket });
    return { ...cap, usedToday, remainingToday: Math.max(0, cap.effectiveCap - usedToday) };
  }
  const linkedin = capToday(config, records, now, timeZone, { bucket: 'linkedin' });
  const otherSites = capToday(config, records, now, timeZone, { bucket: 'other' });
  return {
    dailyCap: Math.max(linkedin.dailyCap, otherSites.dailyCap),
    effectiveCap: Math.max(linkedin.effectiveCap, otherSites.effectiveCap),
    ceiling: DAILY_CEILING,
    ceilingApplied: linkedin.ceilingApplied || otherSites.ceilingApplied,
    usedToday: linkedin.usedToday + otherSites.usedToday,
    remainingToday: linkedin.remainingToday + otherSites.remainingToday,
    linkedin,
    otherSites,
  };
}

export function siteDisplayName(source) {
  switch (source) {
    case 'linkedin':
      return 'LinkedIn';
    case 'itviec':
      return 'ITviec';
    case 'greenhouse':
      return 'Greenhouse';
    case 'lever':
      return 'Lever';
    case 'ashby':
      return 'Ashby';
    default:
      return typeof source === 'string' && source ? source : 'This site';
  }
}

export function siteBlockLabel(kind) {
  switch (kind) {
    case 'captcha':
      return 'captcha or human check';
    case 'verification':
      return 'verification check';
    case 'restriction':
      return 'site block or restriction';
    case 'automation-warning':
      return 'automation warning';
    case 'limit':
      return 'rate or application limit notice';
    case 'speed':
      return 'speed limit notice';
    case 'unusual-activity':
      return 'unusual-activity notice';
    default:
      return 'site block';
  }
}

export function sitePauseToday(limits, source, now, timeZone) {
  if (typeof source !== 'string' || !source || source === 'linkedin') return null;
  const entry = limits?.sitePauses?.[source];
  if (!entry || typeof entry !== 'object') return null;
  const today = localDateOf(now, timeZone);
  if (entry.localDate !== today || !SITE_BLOCK_SET.has(entry.kind)) return null;
  return { localDate: entry.localDate, kind: entry.kind, at: entry.at };
}

export function activeSitePauses(limits, now, timeZone) {
  const today = localDateOf(now, timeZone);
  const out = {};
  for (const [source, entry] of Object.entries(objectOf(limits?.sitePauses))) {
    if (!SITE_KEY.test(source) || source === 'linkedin') continue;
    if (!entry || typeof entry !== 'object') continue;
    if (entry.localDate === today && SITE_BLOCK_SET.has(entry.kind) && isoOrNull(entry.at)) {
      out[source] = { localDate: entry.localDate, kind: entry.kind, at: entry.at };
    }
  }
  return out;
}

export function countLinkedinUtcDay(records, now) {
  const today = utcDateOf(now);
  return records.filter((entry) => entry.source === 'linkedin' && utcDateOf(entry.submittedAt) === today).length;
}

export function linkedinCeiling(limits, now) {
  const linkedin = limits.linkedin;
  const today = utcDateOf(now);
  let ceiling = LINKEDIN_WEEK1_PER_DAY;
  let stage = 'week-1';
  if (linkedin.rampStartedAt) {
    const day = daysBetween(utcDateOf(linkedin.rampStartedAt), today);
    if (day >= 14) {
      ceiling = LINKEDIN_MAX_PER_DAY;
      stage = 'full';
    } else if (day >= 7) {
      ceiling = LINKEDIN_WEEK2_PER_DAY;
      stage = 'week-2';
    } else if (linkedin.week1Days.length >= LINKEDIN_WEEK1_MAX_DAYS && !linkedin.week1Days.includes(today)) {
      ceiling = 0;
    }
  }
  const noticeMs = linkedin.limitNoticeAt ? Date.parse(linkedin.limitNoticeAt) : Number.NaN;
  const halved = !Number.isNaN(noticeMs) && timeOf(now) - noticeMs < LIMIT_HALVING_DAYS * DAY_MS;
  if (halved) ceiling = Math.floor(ceiling / 2);
  return { ceiling, stage, halved, halvedUntil: halved ? new Date(noticeMs + LIMIT_HALVING_DAYS * DAY_MS).toISOString() : null };
}

export function paceCheck(limits, source, now) {
  const times = [limits.pacing.nextAt.any, limits.pacing.nextAt[source]].filter((value) => isoOrNull(value)).map((value) => Date.parse(value));
  const next = times.length > 0 ? Math.max(...times) : null;
  const waiting = next !== null && timeOf(now) < next;
  return { ok: !waiting, nextAllowedAt: waiting ? new Date(next).toISOString() : null };
}

const ITVIEC_ATTENDED_CONTEXTS = new WeakSet();

function requireNonEmptyContextText(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UserError(`ITviec attended context requires ${label}.`);
  }
  return value.trim();
}

export function createItviecAttendedContext({ jobId, runId, lockId, routeId = null, sourceId, url, mode = 'assisted' }) {
  const cleanJobId = requireNonEmptyContextText(jobId, 'jobId');
  const cleanRunId = requireNonEmptyContextText(runId, 'runId');
  const cleanLockId = requireNonEmptyContextText(lockId, 'lockId');
  const cleanRouteId = routeId === null || routeId === undefined ? cleanJobId : requireNonEmptyContextText(routeId, 'routeId');
  const cleanSourceId = requireNonEmptyContextText(sourceId, 'sourceId');
  const cleanUrl = requireNonEmptyContextText(url, 'url');
  if (!cleanUrl.startsWith('https://itviec.com/it-jobs/')) {
    throw new UserError('ITviec attended context requires a canonical ITviec job URL.');
  }
  if (mode !== 'assisted' && mode !== 'auto') {
    throw new UserError('ITviec context mode must be "assisted" or "auto".');
  }
  const ctx = Object.freeze({
    source: 'itviec',
    mode,
    jobId: cleanJobId,
    runId: cleanRunId,
    lockId: cleanLockId,
    routeId: cleanRouteId,
    sourceId: cleanSourceId,
    url: cleanUrl,
  });
  ITVIEC_ATTENDED_CONTEXTS.add(ctx);
  return ctx;
}

export function isItviecAttendedContext(ctx) {
  return Boolean(ctx && typeof ctx === 'object' && ITVIEC_ATTENDED_CONTEXTS.has(ctx));
}

export function isItviecUnattendedContext(ctx) {
  return isItviecAttendedContext(ctx) && ctx.mode === 'auto';
}

export function assertItviecAttendedContext(ctx, { jobId = null, runId = null, lockId = null, url = null, mode = null } = {}) {
  if (!isItviecAttendedContext(ctx)) {
    throw new UserError('ITviec applying requires an active attended ITviec session context.');
  }
  if (mode !== null && mode !== undefined && ctx.mode !== mode) {
    throw new UserError(`ITviec context mode is "${ctx.mode}", not "${mode}".`);
  }
  if (jobId !== null && jobId !== undefined && ctx.jobId !== jobId) {
    throw new UserError(`ITviec attended context belongs to ${ctx.jobId}, not ${jobId}.`);
  }
  if (runId !== null && runId !== undefined && ctx.runId !== runId) {
    throw new UserError(`ITviec attended context belongs to run ${ctx.runId}, not ${runId}.`);
  }
  if (lockId !== null && lockId !== undefined && ctx.lockId !== lockId) {
    throw new UserError('ITviec attended context does not match the active apply lock.');
  }
  if (url !== null && url !== undefined && ctx.url !== url) {
    throw new UserError('ITviec attended context does not match the selected job URL.');
  }
  return ctx;
}

export function allowance({ config, limits, records, source, now, timeZone, ignorePacing = false, ignorePageBudget = false, minLinkedInPages = 1, itviecContext = null }) {
  const reasons = [];
  const bucket = capBucketOf(source);
  const cap = capToday(config, records, now, timeZone, { bucket });
  const itviecAllowed = source === 'itviec' && isItviecAttendedContext(itviecContext);
  const { usedToday, remainingToday } = cap;
  if (!APPLY_SOURCES.includes(source) && !itviecAllowed) reasons.push(`cv-apply cannot send applications on ${source} jobs.`);
  if (cap.effectiveCap === 0) {
    reasons.push(
      bucket === 'linkedin'
        ? 'Your LinkedIn daily cap is 0; raise it with cap set linkedin <n> --accept-risk (or cap set <n> --accept-risk) first.'
        : 'Your daily cap for other job sites is 0; raise it with cap set other <n> --accept-risk (or cap set <n> --accept-risk) first.',
    );
  } else if (remainingToday === 0) {
    reasons.push(
      bucket === 'linkedin'
        ? `Today's LinkedIn daily cap of ${cap.effectiveCap} is used up (${usedToday} LinkedIn sent or pending today).`
        : `Today's daily cap of ${cap.effectiveCap} for other job sites is used up (${usedToday} sent or pending outside LinkedIn today).`,
    );
  }
  if (limits.pausedLocalDate === localDateOf(now, timeZone)) reasons.push('Applying is stopped for the rest of today after two failed or unconfirmed submits in a row.');
  let sitePause = null;
  if (source !== 'linkedin') {
    sitePause = sitePauseToday(limits, source, now, timeZone);
    if (sitePause) {
      reasons.push(`${siteDisplayName(source)} applying is stopped for the rest of today after a ${siteBlockLabel(sitePause.kind)}.`);
    }
  }
  let linkedin = null;
  if (source === 'linkedin') {
    const ceiling = linkedinCeiling(limits, now);
    const used = countLinkedinUtcDay(records, now);
    const accessGate = checkLinkedInAccessGate(limits, {
      now,
      timeZone,
      kind: ignorePageBudget ? 'apply-send' : 'apply-fill',
      minPages: minLinkedInPages,
    });
    linkedin = { ...ceiling, usedToday: used, remaining: Math.max(0, ceiling.ceiling - used), rest: accessGate.rest, pageLoads: accessGate.pageLoads };
    if (!accessGate.ok) reasons.push(accessGate.reason);
    const off = config && config.apply ? config.apply.linkedinOff : null;
    if (off) reasons.push(`LinkedIn applying was switched off after a ${off.reason} notice at ${off.at}; only the user can turn it on again with apply on linkedin --accept-risk.`);
    if (limits.linkedin.pausedUtcDate === utcDateOf(now)) reasons.push('LinkedIn applying is stopped for the rest of this UTC day after a LinkedIn notice or two LinkedIn stops in a row.');
    if (linkedin.remaining === 0) reasons.push(`The LinkedIn limit for this UTC day (${ceiling.ceiling}, ${ceiling.stage}${ceiling.halved ? ', halved after a limit notice' : ''}) is used up.`);
    const hour = localHourOf(now, timeZone);
    if (hour < LINKEDIN_START_HOUR || hour >= LINKEDIN_END_HOUR) reasons.push('LinkedIn applications are sent only between 09:00 and 19:00 local time.');
  }
  const pace = paceCheck(limits, source, now);
  if (!pace.ok && !ignorePacing) reasons.push(`The next application may be sent at ${pace.nextAllowedAt}.`);
  return { ok: reasons.length === 0, reasons, cap, linkedin, sitePause, nextAllowedAt: pace.nextAllowedAt };
}

export function nextAllowanceAt({ config, limits, records, source, now, timeZone, applyLock = null, discoverLock = false, browserApply = null, horizonDays = 15 }) {
  const current = allowance({ config, limits, records, source, now, timeZone, ignorePacing: false });
  if (!APPLY_SOURCES.includes(source) || current.cap.effectiveCap === 0) {
    return { available: false, allowance: current, nextRestart: null };
  }
  if (source === 'linkedin' && config && config.apply && config.apply.linkedinOff) {
    return { available: false, allowance: current, nextRestart: null };
  }
  if (discoverLock || browserApply) {
    return { available: false, allowance: current, nextRestart: null };
  }
  if (current.ok && !applyLock) {
    return { available: true, allowance: current, nextRestart: null };
  }
  const nowMs = timeOf(now);
  const lockMs = applyLock && isoOrNull(applyLock.expiresAt) ? Date.parse(applyLock.expiresAt) : null;
  const minMs = lockMs !== null && lockMs > nowMs ? lockMs : nowMs;
  const candidates = new Set([minMs]);
  for (const value of [limits.pacing?.nextAt?.any, limits.pacing?.nextAt?.[source], current.linkedin?.halvedUntil, source === 'linkedin' ? limits.linkedin?.rest?.until : null]) {
    if (isoOrNull(value)) {
      const ms = Date.parse(value);
      if (ms >= minMs) candidates.add(ms);
    }
  }
  const utcBase = utcDateOf(now);
  const localBase = localDateOf(now, timeZone);
  for (let d = 0; d <= horizonDays; d += 1) {
    const utcDay = addUtcDays(utcBase, d);
    const utcMs = Date.parse(`${utcDay}T00:00:00.000Z`);
    if (utcMs >= minMs) candidates.add(utcMs);
    const localDay = addUtcDays(localBase, d);
    const localMidnight = localTimeInstant(localDay, 0, timeZone);
    if (localMidnight >= minMs) candidates.add(localMidnight);
    if (source === 'linkedin') {
      const nineAm = localTimeInstant(localDay, LINKEDIN_START_HOUR, timeZone);
      if (nineAm >= minMs) candidates.add(nineAm);
    }
  }
  const sorted = [...candidates].filter((t) => Number.isFinite(t) && t >= minMs).sort((a, b) => a - b);
  for (const t of sorted) {
    const candidateIso = new Date(t).toISOString();
    const probe = allowance({ config, limits, records, source, now: candidateIso, timeZone, ignorePacing: false });
    if (probe.ok) {
      return { available: false, allowance: current, nextRestart: formatLocalTime(candidateIso, timeZone) };
    }
  }
  return { available: false, allowance: current, nextRestart: null };
}

export function noteSubmit(limits, source, now, random = Math.random) {
  const nowMs = timeOf(now);
  const [low, high] = SAME_SITE_GAP_MS;
  limits.pacing.lastSubmitAt = now;
  limits.pacing.nextAt[source] = new Date(nowMs + low + Math.floor(random() * (high - low + 1))).toISOString();
  limits.pacing.nextAt.any = new Date(nowMs + CROSS_SITE_GAP_MS).toISOString();
  if (source === 'linkedin') {
    const linkedin = limits.linkedin;
    if (!linkedin.rampStartedAt) linkedin.rampStartedAt = now;
    const today = utcDateOf(now);
    if (daysBetween(utcDateOf(linkedin.rampStartedAt), today) < 7 && !linkedin.week1Days.includes(today)) linkedin.week1Days.push(today);
  }
  return limits;
}

export function noteSuccess(limits, source) {
  limits.streaks.failedSubmits = 0;
  if (source === 'linkedin') limits.streaks.linkedinStops = 0;
  return limits;
}

export function recordStop(limits, apply, { source, kind, now, timeZone }) {
  if (!STOP_KINDS.includes(kind)) throw new UserError(`The stop kind must be one of: ${STOP_KINDS.join(', ')}.`);
  const effects = [];
  if (SUBMIT_FAILURES.has(kind)) {
    const today = localDateOf(now, timeZone);
    if (limits.pausedLocalDate && limits.pausedLocalDate !== today) {
      limits.pausedLocalDate = null;
      limits.streaks.failedSubmits = 0;
    }
    limits.streaks.failedSubmits += 1;
    if (limits.streaks.failedSubmits >= 2) {
      limits.pausedLocalDate = today;
      effects.push('all-paused-today');
    }
  }
  if (source === 'linkedin') {
    limits.streaks.linkedinStops += 1;
    if (LINKEDIN_NOTICES.has(kind) || limits.streaks.linkedinStops >= 2) {
      limits.linkedin.pausedUtcDate = utcDateOf(now);
      effects.push('linkedin-paused-today');
    }
    if (kind === 'limit') {
      limits.linkedin.limitNoticeAt = now;
      effects.push('linkedin-halved-7-days');
    }
    if (LINKEDIN_SWITCH_OFF.has(kind)) {
      apply.linkedinOff = { reason: kind, at: now };
      if (apply.sources && typeof apply.sources === 'object') delete apply.sources.linkedin;
      effects.push('linkedin-switched-off');
    }
  } else if (typeof source === 'string' && source && SITE_BLOCK_SET.has(kind)) {
    if (!limits.sitePauses || typeof limits.sitePauses !== 'object' || Array.isArray(limits.sitePauses)) {
      limits.sitePauses = {};
    }
    limits.sitePauses[source] = {
      localDate: localDateOf(now, timeZone),
      kind,
      at: now,
    };
    effects.push('site-paused-today');
  }
  return { source, kind, effects };
}
