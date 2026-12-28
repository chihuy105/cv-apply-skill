import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateFirmLimits, searchRuleIssue } from '../scripts/lib/firm-limits.mjs';
import { evaluatePresence } from '../scripts/lib/presence.mjs';

const NOW = '2026-12-28T00:00:00Z';
const TZ = 'Asia/Ho_Chi_Minh';

function vnProfile(search = {}) {
  return {
    id: 'mobile',
    search: {
      keywords: ['Flutter'],
      locations: ['Vietnam', 'Singapore'],
      workTypes: ['remote', 'hybrid'],
      workRightCountries: ['VN'],
      workTypeCountries: { hybrid: ['VN'] },
      workTypeCities: { hybrid: ['Ho Chi Minh City'] },
      firmLimits: { workType: true, country: false },
      ...search,
    },
  };
}

function check(description, { profile = vnProfile(), location = 'Remote', applicantLocation = 'Ho Chi Minh City, Vietnam' } = {}) {
  return evaluateFirmLimits({
    job: { title: 'Senior Flutter Engineer', location, workType: 'remote', postedAt: '2026-12-27' },
    profile,
    description,
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
}

test('remote jobs that need office attendance in a place the profile does not accept are skipped', () => {
  for (const description of [
    'This role is remote. Occasional office visits to our Singapore office.',
    'Remote role with 2 days onsite in Singapore.',
    'You must work from our Singapore office when needed.',
    'You will attend the Hanoi office twice a week.',
    'Candidates are expected to come to the office in Sydney 2 days a week.',
    'You must work from our Hanoi office 3 days a week.',
    'Candidates must be able to go to the Singapore office once a month.',
    'Hybrid role, 2 days a week in the Bangkok office.',
  ]) {
    const limits = check(description);
    assert.equal(limits.checks.presence.status, 'fail', description);
    assert.equal(limits.hasFailure, true, description);
    assert.equal(limits.ok, false, description);
    assert.ok(limits.failures.some((item) => item.dimension === 'presence'), description);
  }
});

test('remote jobs with optional, negated or home-city offices are not skipped', () => {
  for (const description of [
    'No office attendance required. Fully remote.',
    'No need to come to the Singapore office.',
    'Office is optional; you may visit our Singapore office if you like.',
    'You can work from our Singapore office or remotely.',
    'You will work from our London office or from anywhere.',
    'Work from home or from our Singapore office.',
    'We are fully remote and never require you to come to our London office.',
    'Our Singapore office is open if you want to drop in.',
    'You will report to the Singapore office manager.',
    'You will join our Singapore office team.',
    'We have offices in Singapore and London, but you can work from anywhere.',
    'Occasional visits to our Ho Chi Minh City office.',
    'You must work from our Ho Chi Minh City office 3 days a week.',
    'Quarterly team offsite in Bali.',
  ]) {
    const limits = check(description);
    assert.equal(limits.hasFailure, false, description);
    assert.equal(limits.ok, true, description);
  }
});

test('an office visit without a named place is still held for review, not skipped', () => {
  const limits = check('Occasional visits to the office are required.', { location: 'Singapore' });
  assert.equal(limits.checks.presence.status, 'unknown');
  assert.equal(limits.hasFailure, false);
  assert.equal(limits.hasUnknown, true);
});

test('allowed attendance places come from the profile, not from Ho Chi Minh City', () => {
  const ukProfile = vnProfile({
    workRightCountries: ['GB'],
    workTypeCountries: { hybrid: ['GB', 'IE'] },
    workTypeCities: undefined,
  });
  const london = check('You will attend the London office twice a week.', { profile: ukProfile, applicantLocation: 'London, United Kingdom' });
  assert.equal(london.hasFailure, false);
  const dublin = check('You will attend the Dublin office twice a week.', { profile: ukProfile, applicantLocation: 'London, United Kingdom' });
  assert.equal(dublin.hasFailure, false);
  const singapore = check('You will attend the Singapore office twice a week.', { profile: ukProfile, applicantLocation: 'London, United Kingdom' });
  assert.equal(singapore.checks.presence.status, 'fail');

  const wide = vnProfile({ workTypeCountries: { hybrid: ['VN', 'SG'] }, workTypeCities: undefined });
  assert.equal(check('You will attend the Singapore office twice a week.', { profile: wide }).hasFailure, false);
  // With no city list, a city in the applicant's own country still has to be the applicant's city.
  assert.equal(check('You will attend the Hanoi office twice a week.', { profile: wide }).hasFailure, true);
  assert.equal(check('You will attend the Ho Chi Minh City office twice a week.', { profile: wide }).hasFailure, false);
});

test('a profile with no hybrid places falls back to its own countries and city', () => {
  const remoteOnly = vnProfile({ workTypes: ['remote'], workTypeCountries: undefined, workTypeCities: undefined });
  assert.equal(check('You will attend the Singapore office twice a week.', { profile: remoteOnly }).checks.presence.status, 'fail');
  assert.equal(check('You will attend the Ho Chi Minh City office twice a week.', { profile: remoteOnly }).hasFailure, false);
});

test('a remote card whose text states hybrid in a place the profile rejects is skipped; unplaced stays held', () => {
  const sg = check('Hybrid, 3 days in the office.', { location: 'Singapore' });
  assert.equal(sg.checks.workType.status, 'fail');
  assert.equal(sg.hasFailure, true);
  const unplaced = check('Hybrid, 3 days in the office.', { location: 'Remote' });
  assert.equal(unplaced.checks.workType.status, 'unknown');
  assert.equal(unplaced.hasFailure, false);
  const home = check('Hybrid, 3 days in the office.', { location: 'Ho Chi Minh City' });
  assert.equal(home.checks.workType.status, 'unknown');
  assert.equal(home.hasFailure, false);
});

test('named attendance is a rule failure for decided cards too', () => {
  assert.match(searchRuleIssue({ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote' }, vnProfile(), {
    description: 'You must work from our Singapore office when needed.',
  }) ?? '', /Singapore/);
  assert.equal(searchRuleIssue({ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote' }, vnProfile(), {
    description: 'No office attendance required. Fully remote.',
  }), null);
});

test('evaluatePresence reports a named visit as fail and keeps based-in questions as unknown', () => {
  const visit = evaluatePresence({
    job: { location: 'Remote', workType: 'remote' },
    description: 'You must work from our Singapore office when needed.',
    ownCountries: ['VN'],
    applicantLocation: 'Ho Chi Minh City, Vietnam',
  });
  assert.equal(visit.status, 'fail');
  assert.deepEqual(visit.countries, ['SG']);
  const based = evaluatePresence({
    job: { location: 'Remote', workType: 'remote' },
    description: 'Must be based in Hanoi.',
    ownCountries: ['VN'],
    applicantLocation: 'Ho Chi Minh City, Vietnam',
  });
  assert.equal(based.status, 'unknown');
});
