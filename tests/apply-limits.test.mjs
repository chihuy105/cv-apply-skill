import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ITVIEC_ATTENDED_DAILY_CEILING,
  SITE_BLOCK_KINDS,
  activeSitePauses,
  allowance,
  assertItviecAttendedContext,
  capBucketOf,
  capText,
  capToday,
  countLinkedinUtcDay,
  countLocalDay,
  createItviecAttendedContext,
  effectiveCap,
  effectiveCaps,
  isItviecAttendedContext,
  isItviecUnattendedContext,
  linkedinCeiling,
  localDateOf,
  normalizeLimits,
  noteSubmit,
  noteSuccess,
  recordStop,
  sitePauseToday,
  submittedRecords,
  utcDateOf,
} from '../scripts/lib/apply-limits.mjs';
import { UserError, defaultDocument } from '../scripts/lib/store.mjs';

test('localDateOf and utcDateOf split boundary timestamps and count records into respective days', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const boundary = '2026-12-01T20:00:00.000Z';
  assert.equal(localDateOf(boundary, tz), '2026-12-02');
  assert.equal(utcDateOf(boundary), '2026-12-01');

  const records = [
    { jobId: 'linkedin:1', source: 'linkedin', mode: 'auto', submittedAt: '2026-12-01T16:00:00.000Z' },
    { jobId: 'linkedin:2', source: 'linkedin', mode: 'auto', submittedAt: '2026-12-01T20:00:00.000Z' },
  ];
  assert.equal(countLocalDay(records, '2026-12-01T21:00:00.000Z', tz), 1);
  assert.equal(countLinkedinUtcDay(records, '2026-12-01T21:00:00.000Z'), 2);
});

test('submittedRecords filters non-submitted entries and deduplicates across pending and applications', () => {
  const pending = [
    { jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: '2026-12-01T10:00:00.000Z' },
    { jobId: 'greenhouse:2', source: 'greenhouse', mode: 'auto', submittedAt: 'bad-date' },
  ];
  const applications = [
    { jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: '2026-12-01T10:00:00.000Z' },
    { jobId: 'manual:1', source: 'manual', mode: 'manual', submittedAt: '2026-12-01T11:00:00.000Z' },
    { jobId: 'lever:1', source: 'lever', mode: 'assisted', submittedAt: '2026-12-01T12:00:00.000Z' },
  ];
  const out = submittedRecords(applications, pending);
  assert.deepEqual(out.map((item) => item.jobId), ['greenhouse:1', 'lever:1']);
});

test('applications the user sent in their own browser count toward the daily limits of their site', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const now = '2026-12-29T03:00:00.000Z';
  const applications = [
    { jobId: 'linkedin:9', source: 'linkedin', mode: 'manual', submittedAt: '2026-12-29T02:11:01.288Z', localDate: '2026-12-29' },
    { jobId: 'itviec:9', source: 'itviec', mode: 'manual', submittedAt: '2026-12-29T02:12:00.000Z', localDate: '2026-12-29' },
    { jobId: 'manual:topcv', source: 'manual', mode: 'manual', submittedAt: '2026-12-29T02:13:00.000Z', localDate: '2026-12-29' },
  ];
  const records = submittedRecords(applications, []);
  assert.deepEqual(records.map((item) => item.jobId), ['linkedin:9', 'itviec:9']);
  assert.equal(countLocalDay(records, now, tz, { bucket: 'linkedin' }), 1);
  assert.equal(countLocalDay(records, now, tz, { bucket: 'other' }), 1);
  assert.equal(countLinkedinUtcDay(records, now), 1);
  assert.equal(capToday({ autoSubmit: { linkedinDailyCap: 4, otherSitesDailyCap: 10 } }, records, now, tz, { bucket: 'linkedin' }).remainingToday, 3);
});

test('effectiveCap applies ceiling of 10 (4 for LinkedIn) without mutating stored cap, handles missing autoSubmit and unlimited other sites', () => {
  assert.deepEqual(effectiveCap({ autoSubmit: { dailyCap: 25 } }), {
    dailyCap: 25,
    effectiveCap: 10,
    ceiling: 10,
    ceilingApplied: true,
    unlimited: false,
  });
  assert.deepEqual(effectiveCap({ autoSubmit: { dailyCap: 3 } }), {
    dailyCap: 3,
    effectiveCap: 3,
    ceiling: 10,
    ceilingApplied: false,
    unlimited: false,
  });
  assert.deepEqual(effectiveCap({}), {
    dailyCap: 0,
    effectiveCap: 0,
    ceiling: 10,
    ceilingApplied: false,
    unlimited: false,
  });
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 9, linkedinDailyCap: 9 } }, 'linkedin').effectiveCap, 4);
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 9, linkedinDailyCap: 9 } }, 'linkedin').ceilingApplied, true);
  const unlimited = effectiveCap({ autoSubmit: { dailyCap: 4, linkedinDailyCap: 4, otherSitesDailyCap: 'unlimited' } }, 'other');
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.effectiveCap, Infinity);
  assert.equal(capText(unlimited), 'no limit');
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 4, linkedinDailyCap: 'unlimited' } }, 'linkedin').effectiveCap, 0);
});

test('linkedinCeiling is a fixed 4 a day with no ramp and halves for 7 days after a limit notice', () => {
  const plain = normalizeLimits({});
  assert.deepEqual(linkedinCeiling(plain, '2026-12-01T10:00:00.000Z'), {
    ceiling: 4,
    stage: 'daily',
    halved: false,
    halvedUntil: null,
  });
  const oldRamp = normalizeLimits({
    linkedin: { rampStartedAt: '2026-12-01T10:00:00.000Z', week1Days: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'] },
  });
  assert.equal(linkedinCeiling(oldRamp, '2026-12-05T12:00:00.000Z').ceiling, 4);
  assert.equal(linkedinCeiling(oldRamp, '2026-12-08T10:00:00.000Z').ceiling, 4);

  const noticeAt = '2026-12-12T10:00:00.000Z';
  const halved = normalizeLimits({ linkedin: { limitNoticeAt: noticeAt } });
  const after3Days = linkedinCeiling(halved, '2026-12-15T10:00:00.000Z');
  assert.equal(after3Days.ceiling, 2);
  assert.equal(after3Days.halved, true);
  assert.equal(after3Days.halvedUntil, '2026-12-19T10:00:00.000Z');

  const after8Days = linkedinCeiling(halved, '2026-12-20T10:00:00.000Z');
  assert.equal(after8Days.ceiling, 4);
  assert.equal(after8Days.halved, false);
  assert.equal(after8Days.halvedUntil, null);
});

test('allowance enforces cap, pending counts, LinkedIn hours, off switch, pauses, and pacing', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const morningOk = '2026-12-01T02:00:00.000Z';
  const tooEarly = '2026-12-01T01:59:00.000Z';
  const eveningCutoff = '2026-12-01T12:00:00.000Z';

  const zeroCapConfig = defaultDocument('config');
  assert.equal(allowance({ config: zeroCapConfig, limits: normalizeLimits({}), records: [], source: 'greenhouse', now: morningOk, timeZone: tz }).ok, false);

  const config = defaultDocument('config');
  config.autoSubmit.dailyCap = 1;
  const usedPending = [{ jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: '2026-12-01T01:00:00.000Z' }];
  assert.equal(allowance({ config, limits: normalizeLimits({}), records: usedPending, source: 'lever', now: morningOk, timeZone: tz }).ok, false);

  config.autoSubmit.dailyCap = 5;
  assert.equal(allowance({ config, limits: normalizeLimits({}), records: [], source: 'linkedin', now: tooEarly, timeZone: tz }).ok, false);
  assert.equal(allowance({ config, limits: normalizeLimits({}), records: [], source: 'linkedin', now: eveningCutoff, timeZone: tz }).ok, false);
  assert.equal(allowance({ config, limits: normalizeLimits({}), records: [], source: 'linkedin', now: morningOk, timeZone: tz }).ok, true);

  config.apply.linkedinOff = { reason: 'verification', at: '2026-12-01T00:00:00.000Z' };
  assert.equal(allowance({ config, limits: normalizeLimits({}), records: [], source: 'linkedin', now: morningOk, timeZone: tz }).ok, false);
  config.apply.linkedinOff = null;

  const utcPaused = normalizeLimits({ linkedin: { pausedUtcDate: '2026-12-01' } });
  assert.equal(allowance({ config, limits: utcPaused, records: [], source: 'linkedin', now: morningOk, timeZone: tz }).ok, false);
  assert.equal(allowance({ config, limits: utcPaused, records: [], source: 'greenhouse', now: morningOk, timeZone: tz }).ok, true);

  const localPaused = normalizeLimits({ pausedLocalDate: '2026-12-01' });
  assert.equal(allowance({ config, limits: localPaused, records: [], source: 'greenhouse', now: morningOk, timeZone: tz }).ok, false);
  assert.equal(allowance({ config, limits: localPaused, records: [], source: 'linkedin', now: morningOk, timeZone: tz }).ok, false);

  const paced = normalizeLimits({ pacing: { nextAt: { greenhouse: '2026-12-01T02:05:00.000Z' } } });
  const paceRes = allowance({ config, limits: paced, records: [], source: 'greenhouse', now: morningOk, timeZone: tz });
  assert.equal(paceRes.ok, false);
  assert.equal(paceRes.nextAllowedAt, '2026-12-01T02:05:00.000Z');
});

test('noteSubmit sets pacing windows for every site and keeps no LinkedIn ramp state', () => {
  const now = '2026-12-01T10:00:00.000Z';
  const limitsMin = normalizeLimits({});
  noteSubmit(limitsMin, 'greenhouse', now, () => 0);
  assert.equal(limitsMin.pacing.lastSubmitAt, now);
  assert.equal(limitsMin.pacing.nextAt.greenhouse, '2026-12-01T10:04:00.000Z');
  assert.equal(limitsMin.pacing.nextAt.any, '2026-12-01T10:02:00.000Z');

  const limitsMax = normalizeLimits({});
  noteSubmit(limitsMax, 'linkedin', now, () => 0.999999);
  assert.equal(limitsMax.pacing.nextAt.linkedin, '2026-12-01T10:09:00.000Z');
  assert.equal(limitsMax.pacing.nextAt.any, '2026-12-01T10:02:00.000Z');
  assert.equal('rampStartedAt' in limitsMax.linkedin, false);
  assert.equal('week1Days' in limitsMax.linkedin, false);
});

test('recordStop and noteSuccess manage streaks, pauses, halving, and LinkedIn switch-off', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const now = '2026-12-01T20:00:00.000Z';

  const limits = normalizeLimits({});
  const apply = { sources: { linkedin: { enabledAt: now } }, linkedinApplyRiskAcceptedAt: now, linkedinOff: null };

  const limitRes = recordStop(limits, apply, { source: 'linkedin', kind: 'limit', now, timeZone: tz });
  assert.deepEqual(limitRes.effects, ['linkedin-paused-today', 'linkedin-halved-7-days']);
  assert.equal(limits.linkedin.pausedUtcDate, '2026-12-01');
  assert.equal(limits.linkedin.limitNoticeAt, now);
  assert.equal(apply.linkedinOff, null);

  const verifyRes = recordStop(limits, apply, { source: 'linkedin', kind: 'verification', now, timeZone: tz });
  assert.ok(verifyRes.effects.includes('linkedin-switched-off'));
  assert.deepEqual(apply.linkedinOff, { reason: 'verification', at: now });
  assert.equal(Object.hasOwn(apply.sources, 'linkedin'), false);

  const streakLimits = normalizeLimits({});
  const streakApply = { sources: {}, linkedinApplyRiskAcceptedAt: null, linkedinOff: null };
  recordStop(streakLimits, streakApply, { source: 'linkedin', kind: 'form', now, timeZone: tz });
  assert.equal(streakLimits.linkedin.pausedUtcDate, null);
  noteSuccess(streakLimits, 'greenhouse');
  assert.equal(streakLimits.streaks.linkedinStops, 1);
  noteSuccess(streakLimits, 'linkedin');
  assert.equal(streakLimits.streaks.linkedinStops, 0);

  recordStop(streakLimits, streakApply, { source: 'linkedin', kind: 'form', now, timeZone: tz });
  assert.equal(streakLimits.linkedin.pausedUtcDate, null);
  recordStop(streakLimits, streakApply, { source: 'linkedin', kind: 'form', now, timeZone: tz });
  assert.equal(streakLimits.linkedin.pausedUtcDate, '2026-12-01');

  const failLimits = normalizeLimits({});
  recordStop(failLimits, streakApply, { source: 'greenhouse', kind: 'unconfirmed-submit', now, timeZone: tz });
  assert.equal(failLimits.pausedLocalDate, null);
  recordStop(failLimits, streakApply, { source: 'greenhouse', kind: 'unconfirmed-submit', now, timeZone: tz });
  assert.equal(failLimits.pausedLocalDate, '2026-12-02');

  assert.throws(() => recordStop(failLimits, streakApply, { source: 'greenhouse', kind: 'bogus', now, timeZone: tz }), UserError);
});

test('recordStop restarts the failed-submit streak on the local day after a pause', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const day1 = '2026-12-01T03:00:00.000Z';
  const day2 = '2026-12-02T03:00:00.000Z';
  const apply = { sources: {}, linkedinApplyRiskAcceptedAt: null, linkedinOff: null };
  const limits = normalizeLimits({});
  recordStop(limits, apply, { source: 'greenhouse', kind: 'unconfirmed-submit', now: day1, timeZone: tz });
  recordStop(limits, apply, { source: 'lever', kind: 'failed-submit', now: day1, timeZone: tz });
  assert.equal(limits.pausedLocalDate, '2026-12-01');
  const next = recordStop(limits, apply, { source: 'greenhouse', kind: 'unconfirmed-submit', now: day2, timeZone: tz });
  assert.deepEqual(next.effects, []);
  assert.equal(limits.streaks.failedSubmits, 1);
  assert.equal(limits.pausedLocalDate, null);
  const second = recordStop(limits, apply, { source: 'greenhouse', kind: 'unconfirmed-submit', now: day2, timeZone: tz });
  assert.deepEqual(second.effects, ['all-paused-today']);
  assert.equal(limits.pausedLocalDate, '2026-12-02');
});

test('split caps preserve legacy dailyCap, fail closed on invalid split caps, and isolate LinkedIn from other sites', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const now = '2026-12-01T03:00:00.000Z';

  // Legacy { dailyCap: 4 } -> both LinkedIn 4 and other sites 4
  const legacy = { autoSubmit: { dailyCap: 4 } };
  assert.deepEqual(effectiveCaps(legacy), {
    linkedin: { dailyCap: 4, effectiveCap: 4, ceiling: 10, ceilingApplied: false, unlimited: false },
    otherSites: { dailyCap: 4, effectiveCap: 4, ceiling: 10, ceilingApplied: false, unlimited: false },
  });

  // Explicit split caps with independent values
  const split = { autoSubmit: { dailyCap: 4, linkedinDailyCap: 4, otherSitesDailyCap: 10 } };
  assert.deepEqual(effectiveCaps(split), {
    linkedin: { dailyCap: 4, effectiveCap: 4, ceiling: 10, ceilingApplied: false, unlimited: false },
    otherSites: { dailyCap: 10, effectiveCap: 10, ceiling: 10, ceilingApplied: false, unlimited: false },
  });

  // Explicit invalid non-integer/negative values fail closed to 0 rather than falling back to dailyCap
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 5, linkedinDailyCap: -1, otherSitesDailyCap: 'abc' } }, 'linkedin').effectiveCap, 0);
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 5, linkedinDailyCap: -1, otherSitesDailyCap: 1.5 } }, 'other').effectiveCap, 0);
  assert.equal(effectiveCap({ autoSubmit: { dailyCap: 5, linkedinDailyCap: null, otherSitesDailyCap: undefined } }, 'linkedin').effectiveCap, 4);

  // LinkedIn sends count only against LinkedIn, non-LinkedIn sends count only against other sites
  const records = [
    { jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: now },
    { jobId: 'lever:1', source: 'lever', mode: 'auto', submittedAt: now },
    { jobId: 'itviec:1', source: 'itviec', mode: 'assisted', submittedAt: now },
    { jobId: 'linkedin:1', source: 'linkedin', mode: 'auto', submittedAt: now },
  ];
  assert.equal(capBucketOf('linkedin'), 'linkedin');
  assert.equal(capBucketOf('itviec'), 'other');
  assert.equal(capBucketOf('greenhouse'), 'other');
  const todaySummary = capToday(split, records, now, tz);
  assert.equal(todaySummary.linkedin.usedToday, 1);
  assert.equal(todaySummary.linkedin.remainingToday, 3);
  assert.equal(todaySummary.otherSites.usedToday, 3);
  assert.equal(todaySummary.otherSites.remainingToday, 7);

  // Filling LinkedIn cap (1) does not block Greenhouse/ITviec, and filling other cap (1) does not block LinkedIn
  const liFullCfg = { autoSubmit: { dailyCap: 1, linkedinDailyCap: 1, otherSitesDailyCap: 4 } };
  const liRecord = [{ jobId: 'linkedin:1', source: 'linkedin', mode: 'auto', submittedAt: now }];
  assert.equal(allowance({ config: liFullCfg, limits: normalizeLimits({}), records: liRecord, source: 'linkedin', now, timeZone: tz }).ok, false);
  assert.equal(allowance({ config: liFullCfg, limits: normalizeLimits({}), records: liRecord, source: 'greenhouse', now, timeZone: tz }).ok, true);

  const otherFullCfg = { autoSubmit: { dailyCap: 4, linkedinDailyCap: 4, otherSitesDailyCap: 1 } };
  const ghRecord = [{ jobId: 'greenhouse:1', source: 'greenhouse', mode: 'auto', submittedAt: now }];
  assert.equal(allowance({ config: otherFullCfg, limits: normalizeLimits({}), records: ghRecord, source: 'greenhouse', now, timeZone: tz }).ok, false);
  assert.equal(allowance({ config: otherFullCfg, limits: normalizeLimits({}), records: ghRecord, source: 'linkedin', now, timeZone: tz }).ok, true);
});

test('unlimited other sites never run out, never count against LinkedIn, and have no send window', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const cfg = { autoSubmit: { dailyCap: 4, linkedinDailyCap: 4, otherSitesDailyCap: 'unlimited' } };
  const night = '2026-12-01T20:00:00.000Z';
  const many = Array.from({ length: 40 }, (_, i) => ({ jobId: `ashby:${i}`, source: 'ashby', mode: 'manual', submittedAt: night }));
  const summary = capToday(cfg, many, night, tz);
  assert.equal(summary.otherSites.unlimited, true);
  assert.equal(summary.otherSites.usedToday, 40);
  assert.equal(summary.otherSites.remainingToday, Infinity);
  assert.equal(summary.linkedin.usedToday, 0);
  const other = allowance({ config: cfg, limits: normalizeLimits({}), records: many, source: 'ashby', now: night, timeZone: tz, ignorePacing: true });
  assert.equal(other.ok, true);
  assert.equal(other.linkedin, null);
  const linkedinAtNight = allowance({ config: cfg, limits: normalizeLimits({}), records: [], source: 'linkedin', now: night, timeZone: tz, ignorePageBudget: true });
  assert.equal(linkedinAtNight.ok, false);
  assert.ok(linkedinAtNight.reasons.some((reason) => reason.includes('09:00 and 19:00')));
  const linkedinRecords = Array.from({ length: 4 }, (_, i) => ({ jobId: `linkedin:${i}`, source: 'linkedin', mode: 'auto', submittedAt: '2026-12-01T03:00:00.000Z' }));
  const full = allowance({ config: cfg, limits: normalizeLimits({}), records: linkedinRecords, source: 'linkedin', now: '2026-12-01T04:00:00.000Z', timeZone: tz, ignorePageBudget: true, ignorePacing: true });
  assert.equal(full.ok, false);
  assert.equal(full.linkedin.remaining, 0);
});

test('ITviec uses other-sites cap up to 10 counting only non-LinkedIn sends while keeping pacing', () => {
  assert.equal(ITVIEC_ATTENDED_DAILY_CEILING, 10);
  const tz = 'Asia/Ho_Chi_Minh';
  const now = '2026-12-01T03:00:00.000Z';
  const ctx = createItviecAttendedContext({
    jobId: 'itviec:10',
    runId: 'run-it',
    lockId: 'lock-it',
    sourceId: '10',
    url: 'https://itviec.com/it-jobs/backend-dev-10',
  });
  const cfg = { autoSubmit: { dailyCap: 2, linkedinDailyCap: 2, otherSitesDailyCap: 10 } };
  const nineOtherPlusThreeLinkedin = [
    ...Array.from({ length: 9 }, (_, i) => ({ jobId: `greenhouse:${i}`, source: 'greenhouse', mode: 'auto', submittedAt: now })),
    ...Array.from({ length: 3 }, (_, i) => ({ jobId: `linkedin:${i}`, source: 'linkedin', mode: 'auto', submittedAt: now })),
  ];
  const atNine = allowance({ config: cfg, limits: normalizeLimits({}), records: nineOtherPlusThreeLinkedin, source: 'itviec', now, timeZone: tz, ignorePacing: true, itviecContext: ctx });
  assert.equal(atNine.ok, true);
  assert.equal(atNine.cap.effectiveCap, 10);
  assert.equal(atNine.cap.usedToday, 9);
  assert.equal(atNine.cap.remainingToday, 1);

  const atTen = allowance({
    config: cfg,
    limits: normalizeLimits({}),
    records: [...nineOtherPlusThreeLinkedin, { jobId: 'itviec:9', source: 'itviec', mode: 'assisted', submittedAt: now }],
    source: 'itviec',
    now,
    timeZone: tz,
    ignorePacing: true,
    itviecContext: ctx,
  });
  assert.equal(atTen.ok, false);
  assert.equal(atTen.cap.remainingToday, 0);

  // Pacing (4-9 min same-site, 2 min cross-site) still applies
  const limits = normalizeLimits({});
  noteSubmit(limits, 'itviec', now, () => 0);
  const paced = allowance({ config: cfg, limits, records: [], source: 'itviec', now: '2026-12-01T03:02:30.000Z', timeZone: tz, itviecContext: ctx });
  assert.equal(paced.ok, false);
  assert.equal(paced.nextAllowedAt, '2026-12-01T03:04:00.000Z');
});

test('non-LinkedIn site block pauses isolate only that site for the local day and reset next day', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const day1 = '2026-12-01T03:00:00.000Z';
  const day2 = '2026-12-02T03:00:00.000Z';
  const config = { autoSubmit: { dailyCap: 5, linkedinDailyCap: 5, otherSitesDailyCap: 5 } };
  const apply = { sources: { linkedin: { enabledAt: day1 }, greenhouse: { enabledAt: day1 }, lever: { enabledAt: day1 } }, linkedinOff: null };

  for (const kind of SITE_BLOCK_KINDS) {
    const limits = normalizeLimits({});
    const res = recordStop(limits, apply, { source: 'greenhouse', kind, now: day1, timeZone: tz });
    assert.deepEqual(res.effects, ['site-paused-today'], kind);
    assert.equal(apply.linkedinOff, null, kind);
    assert.equal(limits.linkedin.pausedUtcDate, null, kind);
    assert.ok(sitePauseToday(limits, 'greenhouse', day1, tz), kind);
    assert.equal(sitePauseToday(limits, 'lever', day1, tz), null, kind);
    assert.ok(activeSitePauses(limits, day1, tz).greenhouse, kind);

    // Greenhouse is blocked on day1, Lever and LinkedIn remain allowed, and Greenhouse resets on day2
    assert.equal(allowance({ config, limits, records: [], source: 'greenhouse', now: day1, timeZone: tz }).ok, false, kind);
    assert.equal(allowance({ config, limits, records: [], source: 'lever', now: day1, timeZone: tz }).ok, true, kind);
    assert.equal(allowance({ config, limits, records: [], source: 'linkedin', now: day1, timeZone: tz }).ok, true, kind);
    assert.equal(allowance({ config, limits, records: [], source: 'greenhouse', now: day2, timeZone: tz }).ok, true, kind);
    assert.deepEqual(activeSitePauses(limits, day2, tz), {}, kind);
  }
});

test('ITviec session context enforces verified mode via WeakSet and assertItviecAttendedContext', () => {
  const base = {
    jobId: 'itviec:42',
    runId: 'run-42',
    lockId: 'lock-42',
    sourceId: '42',
    url: 'https://itviec.com/it-jobs/senior-dev-42',
  };
  const assisted = createItviecAttendedContext(base);
  assert.equal(assisted.mode, 'assisted');
  assert.equal(isItviecAttendedContext(assisted), true);
  assert.equal(isItviecUnattendedContext(assisted), false);
  assert.equal(assertItviecAttendedContext(assisted, { mode: 'assisted' }), assisted);
  assert.throws(() => assertItviecAttendedContext(assisted, { mode: 'auto' }), UserError);

  const auto = createItviecAttendedContext({ ...base, mode: 'auto' });
  assert.equal(auto.mode, 'auto');
  assert.equal(isItviecAttendedContext(auto), true);
  assert.equal(isItviecUnattendedContext(auto), true);
  assert.equal(assertItviecAttendedContext(auto, { mode: 'auto' }), auto);
  assert.throws(() => assertItviecAttendedContext(auto, { mode: 'assisted' }), UserError);

  const forged = { ...auto };
  assert.equal(isItviecAttendedContext(forged), false);
  assert.equal(isItviecUnattendedContext(forged), false);
  assert.throws(() => assertItviecAttendedContext(forged, { mode: 'auto' }), UserError);
  assert.throws(() => createItviecAttendedContext({ ...base, mode: 'bogus' }), UserError);
});
