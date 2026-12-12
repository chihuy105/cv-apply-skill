import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALPHA3, REGION_CODES, countryCode, countryName, sameRegion } from '../scripts/lib/countries.mjs';

test('ALPHA3 maps every ISO 3166-1 alpha-3 code to a known alpha-2 region', () => {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const entries = Object.entries(ALPHA3);
  assert.equal(entries.length, 249);
  assert.equal(new Set(entries.map(([, alpha2]) => alpha2)).size, 249);
  for (const [alpha3, alpha2] of entries) {
    assert.match(alpha3, /^[A-Z]{3}$/);
    assert.match(alpha2, /^[A-Z]{2}$/);
    assert.notEqual(names.of(alpha2), alpha2, alpha3);
  }
  for (const [alpha3, alpha2] of [['CAN', 'CA'], ['GBR', 'GB'], ['USA', 'US'], ['VNM', 'VN'], ['DEU', 'DE'], ['CHE', 'CH'], ['KOR', 'KR'], ['PRK', 'KP'], ['AUS', 'AU'], ['AUT', 'AT'], ['IRL', 'IE'], ['SGP', 'SG']]) {
    assert.equal(ALPHA3[alpha3], alpha2, alpha3);
  }
});

test('countryCode reads country names, aliases and Lever alpha-3 codes but never a bare region code', () => {
  for (const [text, code] of [['Canada', 'CA'], ['CAN', 'CA'], ['United Kingdom', 'GB'], ['UK', 'GB'], ['England', 'GB'], ['USA', 'US'], ['United States', 'US'], ['US', 'US'], ['Vietnam', 'VN'], ['Viet Nam', 'VN'], ['VNM', 'VN'], ['Myanmar', 'MM'], ['Bosnia and Herzegovina', 'BA'], ['Hong Kong', 'HK'], ['Saint Lucia', 'LC'], ['Türkiye', 'TR'], ['Turkey', 'TR'], ['Côte d’Ivoire', 'CI'], ['Germany', 'DE']]) {
    assert.equal(countryCode(text), code, text);
  }
  for (const text of ['CA', 'ON', 'Ontario', 'Remote', '', 'can']) assert.equal(countryCode(text), null, text);
  assert.equal(countryName('CA'), 'Canada');
});

test('sameRegion matches a region name with its postal code in the same country only', () => {
  assert.equal(sameRegion('CA', 'Ontario', 'ON'), true);
  assert.equal(sameRegion('US', 'Missouri', 'MO'), true);
  assert.equal(sameRegion('US', 'California', 'CO'), false);
  assert.equal(sameRegion('US', 'Texas', 'TN'), false);
  assert.equal(sameRegion('AU', 'New South Wales', 'NSW'), true);
  assert.equal(sameRegion('GB', 'England', 'england'), true);
  assert.equal(sameRegion('VN', 'Ho Chi Minh', 'HCM'), false);
  assert.equal(Object.keys(REGION_CODES.US).length, 52);
  assert.equal(Object.keys(REGION_CODES.CA).length, 13);
  assert.equal(Object.keys(REGION_CODES.AU).length, 8);
});
