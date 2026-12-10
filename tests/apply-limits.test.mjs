import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowance,
  countLinkedinUtcDay,
  countLocalDay,
  effectiveCap,
  linkedinCeiling,
  localDateOf,
  normalizeLimits,
  noteSubmit,
  noteSuccess,
  recordStop,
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

test('effectiveCap applies ceiling of 10 without mutating stored cap and handles missing autoSubmit', () => {
  assert.deepEqual(effectiveCap({ autoSubmit: { dailyCap: 25 } }), {
    dailyCap: 25,
    effectiveCap: 10,
    ceiling: 10,
    ceilingApplied: true,
  });
  assert.deepEqual(effectiveCap({ autoSubmit: { dailyCap: 3 } }), {
    dailyCap: 3,
    effectiveCap: 3,
    ceiling: 10,
    ceilingApplied: false,
  });
  assert.deepEqual(effectiveCap({}), {
    dailyCap: 0,
    effectiveCap: 0,
    ceiling: 10,
    ceilingApplied: false,
  });
});

test('linkedinCeiling computes week-1, week-2, full stages, 4-day cap, and 7-day halving', () => {
  const noAnchor = normalizeLimits({});
  assert.deepEqual(linkedinCeiling(noAnchor, '2026-12-01T10:00:00.000Z'), {
    ceiling: 2,
    stage: 'week-1',
    halved: false,
    halvedUntil: null,
  });

  const week1 = normalizeLimits({
    linkedin: {
      rampStartedAt: '2026-12-01T10:00:00.000Z',
      week1Days: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
    },
  });
  assert.equal(linkedinCeiling(week1, '2026-12-04T12:00:00.000Z').ceiling, 2);
  assert.equal(linkedinCeiling(week1, '2026-12-05T12:00:00.000Z').ceiling, 0);
  assert.equal(linkedinCeiling(week1, '2026-12-08T10:00:00.000Z').ceiling, 3);
  assert.equal(linkedinCeiling(week1, '2026-12-08T10:00:00.000Z').stage, 'week-2');
  assert.equal(linkedinCeiling(week1, '2026-12-15T10:00:00.000Z').ceiling, 5);
  assert.equal(linkedinCeiling(week1, '2026-12-15T10:00:00.000Z').stage, 'full');

  const noticeAt = '2026-12-12T10:00:00.000Z';
  const halvedFull = normalizeLimits({
    linkedin: { rampStartedAt: '2026-11-01T10:00:00.000Z', limitNoticeAt: noticeAt },
  });
  const after3Days = linkedinCeiling(halvedFull, '2026-12-15T10:00:00.000Z');
  assert.equal(after3Days.ceiling, 2);
  assert.equal(after3Days.halved, true);
  assert.equal(after3Days.halvedUntil, '2026-12-19T10:00:00.000Z');

  const halvedWeek1 = normalizeLimits({
    linkedin: { rampStartedAt: '2026-12-12T10:00:00.000Z', limitNoticeAt: noticeAt },
  });
  assert.equal(linkedinCeiling(halvedWeek1, '2026-12-15T10:00:00.000Z').ceiling, 1);

  const after8Days = linkedinCeiling(halvedFull, '2026-12-20T10:00:00.000Z');
  assert.equal(after8Days.ceiling, 5);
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

test('noteSubmit sets pacing windows and tracks LinkedIn ramp anchor and week1Days only for linkedin', () => {
  const now = '2026-12-01T10:00:00.000Z';
  const limitsMin = normalizeLimits({});
  noteSubmit(limitsMin, 'greenhouse', now, () => 0);
  assert.equal(limitsMin.pacing.lastSubmitAt, now);
  assert.equal(limitsMin.pacing.nextAt.greenhouse, '2026-12-01T10:04:00.000Z');
  assert.equal(limitsMin.pacing.nextAt.any, '2026-12-01T10:02:00.000Z');
  assert.equal(limitsMin.linkedin.rampStartedAt, null);
  assert.deepEqual(limitsMin.linkedin.week1Days, []);

  const limitsMax = normalizeLimits({});
  noteSubmit(limitsMax, 'linkedin', now, () => 0.999999);
  assert.equal(limitsMax.pacing.nextAt.linkedin, '2026-12-01T10:09:00.000Z');
  assert.equal(limitsMax.pacing.nextAt.any, '2026-12-01T10:02:00.000Z');
  assert.equal(limitsMax.linkedin.rampStartedAt, now);
  assert.deepEqual(limitsMax.linkedin.week1Days, ['2026-12-01']);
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
