import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GREENHOUSE_API_CONSENTS, allowedApplyUrl, applyQuestions, fetchForm, formTarget, parseGreenhouseForm, parseLeverForm } from '../scripts/lib/forms.mjs';
import { parseManualJob } from '../scripts/lib/manual.mjs';
import { answerQuestion, classifyField, currencyKey, forgetQuestion, listQuestions, questionIdFor, regionKey, resolveForm, saveForm, searchOptions } from '../scripts/lib/questions.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const greenhouseFixture = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');
const leverFixture = readFileSync(new URL('./fixtures/lever-apply.html', import.meta.url), 'utf8');
const NOW = '2026-12-09T10:00:00.000Z';

const UUID_A = '6ed76ce8-4156-4b60-b120-403538bd66cd';
const UUID_B = '11111111-2222-4333-8444-555555555555';
const UUID_C = '22222222-3333-4444-8555-666666666666';
const UUID_D = '33333333-4444-4555-8666-777777777777';
const UUID_E = '44444444-5555-4666-8777-888888888888';
const UUID_F = '55555555-6666-4777-8888-999999999999';
const UUID_G = '66666666-7777-4888-8999-aaaaaaaaaaaa';

const JOB_A = `lever:${UUID_A}`;
const JOB_B = `lever:${UUID_B}`;
const JOB_C = `lever:${UUID_C}`;
const JOB_D = `lever:${UUID_D}`;
const JOB_E = `lever:${UUID_E}`;
const JOB_F = `lever:${UUID_F}`;
const JOB_G = `lever:${UUID_G}`;

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-questions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route instanceof Error) throw route;
    if (!route) return new Response('missing', { status: 599 });
    return new Response(route.body ?? null, { status: route.status ?? 200, headers: route.headers ?? {} });
  };
  return { fetchImpl, calls };
}

function addLeverJob(home, uuid, location) {
  const id = `lever:${uuid}`;
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[id] = {
      id,
      source: 'lever',
      sourceId: uuid,
      url: `https://jobs.lever.co/ExampleCorp/${uuid}`,
      title: 'Backend Engineer',
      company: 'Example Corp',
      location,
      status: 'new',
    };
  });
  return id;
}

function saveHandMadeForm(home, jobId, { label, kind, multiline = false, options = [], block = null }) {
  const field = {
    questionId: questionIdFor(label),
    fieldKey: 'q1',
    label,
    description: '',
    required: true,
    kind,
    multiline,
    options,
    block,
  };
  saveForm(home, jobId, {
    source: 'lever',
    formUrl: null,
    readFrom: null,
    fetchedAt: NOW,
    fields: [field],
    standard: [],
    onScreenOnly: [],
  });
  return field.questionId;
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input,
    encoding: 'utf8',
  });
}

test('A: classifyField categorizes and sets scopes and sensitivity', () => {
  const cases = [
    ['Will you now or in the future require sponsorship for a visa to remain in your current location?', 'single-choice', false, null, { category: 'work-authorisation', scopes: ['region', 'never'], sensitive: true }],
    ['Are you legally authorized to work in the country for which you are applying?', 'yes-no', false, null, { category: 'work-authorisation', scopes: ['region', 'never'], sensitive: true }],
    ['Are you a Singapore citizen?', 'yes-no', false, null, { category: 'work-authorisation' }],
    ['Are you subject to any employment agreements and/or post-employment restrictions with your current employer or a past employer?', 'yes-no', false, null, { category: 'legal', scopes: ['never'], sensitive: true }],
    ['Have you previously worked at or consulted for GitLab?', 'yes-no', false, null, { category: 'employer', scopes: ['never'], sensitive: false }],
    ['Language Skill(s) (Check all that apply)', 'multi-choice', false, null, { category: 'other', scopes: ['never'], sensitive: false }],
    ['What is your age?', 'text', false, null, { category: 'eeo', scopes: ['never', 'global'], sensitive: true }],
    ['VeteranStatus', 'single-choice', false, 'eeoc', { category: 'eeo', scopes: ['never', 'global'], sensitive: true }],
    ['Race', 'single-choice', false, 'eeoc', { category: 'eeo' }],
    ['I acknowledge receipt of the Candidate Privacy Notice', 'checkbox', false, null, { category: 'legal' }],
    ['I agree to the Terms of Use on our website', 'checkbox', false, null, { category: 'legal' }],
    ['Do you legally agree to arbitration?', 'yes-no', false, null, { category: 'legal' }],
    ['What is your notice period?', 'text', false, null, { category: 'notice', scopes: ['global', 'never'], sensitive: true }],
    ['LinkedIn Profile', 'text', false, null, { category: 'link', scopes: ['global', 'never'], sensitive: false }],
    ['Did you hear about us on LinkedIn?', 'yes-no', false, null, { category: 'other', scopes: ['never'] }],
    ['How many years of experience do you have with Python?', 'text', false, null, { category: 'years', scopes: ['global', 'never'], kind: 'number', unit: 'years' }],
    ['How many years of experience do you have with Python?', 'text', true, null, { category: 'years', scopes: ['never'], kind: 'text', unit: null }],
    ['What are your salary expectations (USD per year)?', 'text', false, null, { category: 'salary', scopes: ['currency', 'never'], sensitive: true }],
    ['Please explain your visa situation', 'text', true, null, { category: 'work-authorisation', scopes: ['never'], sensitive: true }],
    ['Name Pronunciation | How do you pronounce your name?', 'text', false, null, { category: 'other', scopes: ['never'] }],
    ['Would you be willing to relocate?', 'yes-no', false, null, { category: 'relocation', scopes: ['never'], sensitive: false }],
    ['Have you ever been convicted of a criminal offence?', 'yes-no', false, null, { category: 'background', scopes: ['never'], sensitive: true }],
    ['Why do you want to join Example Corp?', 'text', true, null, { category: 'other', scopes: ['never'], sensitive: false, draftable: true }],
    ['Why do you want to join Example Corp?', 'text', false, null, { category: 'other', draftable: false }],
    ['Links to your GitHub and portfolio', 'text', true, null, { category: 'other', draftable: false }],
    ['Please explain your visa situation', 'text', true, null, { category: 'work-authorisation', draftable: false }],
    ['Anything else you would like to share', 'text', true, 'eeoc', { category: 'eeo', draftable: false }],
    ['Which languages do you speak?', 'multi-choice', false, null, { category: 'other', draftable: false }],
  ];
  for (const [label, kind, multiline, block, expected] of cases) {
    const actual = classifyField({ label, kind, multiline, block });
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(actual[key], value, `${label} (${key})`);
    }
  }
});

test('B: regionKey extracts single concrete place and rejects lists or umbrella areas', () => {
  assert.equal(regionKey('Remote, Canada; Remote, Poland; Remote, United Kingdom'), null);
  assert.equal(regionKey('Canada (Remote)'), 'canada');
  assert.equal(regionKey('Remote'), null);
  assert.equal(regionKey('Remote - EMEA'), null);
  assert.equal(regionKey('Europe'), null);
  assert.equal(regionKey('Hanoi, Vietnam'), 'hanoi vietnam');
  assert.equal(regionKey('London or Berlin'), null);
  assert.equal(regionKey('On-site - Berlin, Germany'), 'berlin germany');
  assert.equal(regionKey(null), null);
});

test('C: currencyKey extracts unambiguous currency and period', () => {
  assert.equal(currencyKey('Expected salary (USD per year)'), 'USD/year');
  assert.equal(currencyKey('Expected monthly salary in €'), 'EUR/month');
  assert.equal(currencyKey('What are your salary expectations?'), null);
  assert.equal(currencyKey('Salary in USD or EUR per year'), null);
});

test('D: questionIdFor normalizes wording and hashes to q- plus 12 hex chars', () => {
  const id = questionIdFor('Are you  legally authorised?');
  assert.equal(id, questionIdFor('are you legally authorised'));
  assert.match(id, /^q-[0-9a-f]{12}$/);
});

test('E: parseGreenhouseForm maps fields, standard, onScreenOnly and compliance', () => {
  const parsed = parseGreenhouseForm(greenhouseFixture);
  assert.deepEqual(
    parsed.fields.map((f) => f.label),
    [
      'LinkedIn Profile',
      'Are you subject to any employment agreements and/or post-employment restrictions with your current employer or a past employer?',
      'Will you now or in the future require sponsorship for a visa to remain in your current location?',
      'Have you previously worked at or consulted for Example Corp?',
      'What is your current country of residence?',
      'Why do you want to join Example Corp?',
      'How many years of experience do you have with Python?',
      'Which languages do you speak?',
      'I certify that the information I submit is accurate',
      'VeteranStatus',
    ],
  );
  assert.deepEqual(
    parsed.standard.map((f) => f.fieldKey),
    ['first_name', 'last_name', 'email', 'phone', 'resume,resume_text', 'cover_letter,cover_letter_text', 'question_1009'],
  );
  assert.equal(parsed.standard.find((f) => f.fieldKey === 'resume,resume_text').kind, 'file');
  assert.deepEqual(
    parsed.onScreenOnly.map((f) => f.label),
    ['Preferred contact time', 'Data retention'],
  );

  const visa = parsed.fields.find((f) => f.fieldKey === 'question_1003');
  assert.equal(visa.kind, 'single-choice');
  assert.deepEqual(visa.options, ['No', 'Yes, EU Blue Card', 'Yes, but not one of the visas listed here']);

  const agreements = parsed.fields.find((f) => f.fieldKey === 'question_1002');
  assert.equal(agreements.kind, 'yes-no');

  const whyJoin = parsed.fields.find((f) => f.fieldKey === 'question_1006');
  assert.equal(whyJoin.multiline, true);
  assert.equal(whyJoin.description, 'A few sentences are enough.');

  const languages = parsed.fields.find((f) => f.fieldKey === 'question_1008');
  assert.equal(languages.kind, 'multi-choice');

  const certify = parsed.fields.find((f) => f.fieldKey === 'question_1011');
  assert.equal(certify.kind, 'checkbox');
  assert.deepEqual(certify.options, ['I certify']);

  const veteran = parsed.fields.find((f) => f.fieldKey === 'veteran_status');
  assert.equal(veteran.block, 'eeoc');

  for (const field of parsed.fields) {
    assert.match(field.questionId, /^q-[0-9a-f]{12}$/);
  }

  assert.deepEqual(parsed.page, { url: 'https://job-boards.greenhouse.io/examplecorp/jobs/4012345', region: 'us' });
  const pageOf = (absolute_url) => parseGreenhouseForm(JSON.stringify({ absolute_url, questions: [] })).page;
  assert.deepEqual(pageOf('https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101'), { url: 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101', region: 'eu' });
  assert.deepEqual(pageOf('https://www.storyblok.com/job?gh_jid=4995084101'), { url: 'https://www.storyblok.com/job?gh_jid=4995084101', region: null });
  assert.deepEqual(pageOf('https://job-boards.eu.greenhouse.io.evil.example/idnow/jobs/1'), { url: 'https://job-boards.eu.greenhouse.io.evil.example/idnow/jobs/1', region: null });
  assert.deepEqual(pageOf(undefined), { url: null, region: null });

  assert.throws(() => parseGreenhouseForm('not json'), UserError);
  assert.throws(() => parseGreenhouseForm('{}'), UserError);

  const schoolValues = Array.from({ length: 600 }, (_, i) => ({ label: `School ${i + 1}`, value: i + 1 }));
  const ghLong = parseGreenhouseForm(JSON.stringify({
    questions: [
      { label: 'Which school did you attend?', required: true, fields: [{ name: 'question_9001', type: 'multi_value_single_select', values: schoolValues }] },
      { label: 'Which schools did you attend?', required: false, fields: [{ name: 'question_9002', type: 'multi_value_multi_select', values: schoolValues }] },
    ],
  }));
  assert.equal(ghLong.fields.length, 1);
  assert.equal(ghLong.fields[0].fieldKey, 'question_9001');
  assert.equal(ghLong.fields[0].search, true);
  assert.equal(ghLong.onScreenOnly[0].fieldKey, 'question_9002');
  assert.match(ghLong.onScreenOnly[0].reason, /more than the 500 cv-apply lists/);
});

test('E2: parseGreenhouseForm reads location questions as one location field and drops the hidden coordinates', () => {
  const doc = JSON.parse(greenhouseFixture);
  doc.location_questions = [
    { description: null, label: 'Longitude', required: true, fields: [{ name: 'longitude', type: 'input_hidden', values: [] }] },
    { description: null, label: 'Latitude', required: true, fields: [{ name: 'latitude', type: 'input_hidden', values: [] }] },
    { description: null, label: 'Location', required: true, fields: [{ name: 'location', type: 'input_text', values: [] }] },
  ];
  const parsed = parseGreenhouseForm(JSON.stringify(doc));
  assert.deepEqual(parsed.standard.filter((f) => f.fieldKey === 'location'), [{ fieldKey: 'location', label: 'Location', required: true, kind: 'text' }]);
  const labels = [...parsed.fields, ...parsed.standard, ...parsed.onScreenOnly].map((f) => f.label);
  assert.equal(labels.includes('Longitude'), false);
  assert.equal(labels.includes('Latitude'), false);
});

const greenhouseDemographicFixture = readFileSync(new URL('./fixtures/greenhouse-demographic.json', import.meta.url), 'utf8');

test('E3: parseGreenhouseForm reads Greenhouse demographic questions as EEO fields and plans their consent checkbox', () => {
  const parsed = parseGreenhouseForm(greenhouseDemographicFixture);
  const demographic = parsed.fields.filter((f) => f.block === 'eeoc');
  assert.deepEqual(demographic.map((f) => [f.fieldKey, f.label, f.required, f.kind]), [
    ['4033064002', 'Gender', true, 'single-choice'],
    ['4033065002', 'Race and Ethnicity', true, 'single-choice'],
    ['4033066002', 'Veteran Status', true, 'single-choice'],
    ['4033067002', 'Disability Status', true, 'single-choice'],
    ['4033068002', 'Gender Identity (optional)', false, 'single-choice'],
    ['4033069002', 'Race or Ethnicity (optional)', false, 'multi-choice'],
    ['4033070002', 'I consider myself a member of the LGBTQ+ community. (optional)', false, 'single-choice'],
  ]);
  assert.deepEqual(demographic[0].options, ['Male', 'Female', "I don't wish to answer"]);
  for (const field of demographic) assert.equal(classifyField(field).category, 'eeo');
  const consent = parsed.fields.find((f) => f.fieldKey === 'gdpr_demographic_data_consent_given');
  assert.equal(consent.label, 'By checking this box, I consent to Discord collecting, storing, and processing my responses to the demographic data surveys above.');
  assert.equal(consent.kind, 'checkbox');
  assert.equal(consent.required, true);
  assert.deepEqual(consent.options, []);
  assert.equal(consent.block, null);
  assert.equal(classifyField(consent).category, 'legal');
  assert.deepEqual(classifyField(consent).scopes, ['never']);
  assert.equal(parsed.onScreenOnly.some((entry) => entry.label === 'Voluntary Self Identification'), false);
  assert.equal(classifyField({ label: 'I consider myself a member of the LGBTQ+ community.', kind: 'single-choice' }).category, 'eeo');

  const doc = JSON.parse(greenhouseDemographicFixture);
  doc.data_compliance = [];
  assert.equal(parseGreenhouseForm(JSON.stringify(doc)).fields.some((f) => f.fieldKey === 'gdpr_demographic_data_consent_given'), false);
  doc.demographic_questions.questions[0].id = null;
  doc.demographic_questions.questions[1].type = 'free_form';
  const odd = parseGreenhouseForm(JSON.stringify(doc));
  assert.deepEqual(
    odd.onScreenOnly.filter((entry) => entry.label === 'Gender' || entry.label === 'Race and Ethnicity').map((entry) => [entry.fieldKey, entry.reason]),
    [[null, 'has no question id'], ['4033065002', 'has an input type cv-apply does not read']],
  );
});

const greenhouseGdprFixture = readFileSync(new URL('./fixtures/greenhouse-gdpr.json', import.meta.url), 'utf8');

test('parseGreenhouseForm plans Greenhouse privacy consent checkboxes from data_compliance', () => {
  const parsed = parseGreenhouseForm(greenhouseGdprFixture);
  const consents = parsed.fields.filter((f) => f.fieldKey.startsWith('gdpr_'));
  assert.deepEqual(consents.map((f) => [f.fieldKey, f.required, f.kind, f.block]), [
    ['gdpr_processing_consent_given', true, 'checkbox', null],
    ['gdpr_retention_consent_given', false, 'checkbox', null],
  ]);
  assert.equal(consents[0].label, 'By checking this box, I agree to allow Dataiku to store and process my data for the purpose of considering my eligibility regarding my current application for employment.');
  assert.equal(consents[1].label, 'By checking this box, I agree to allow Dataiku to retain my data for future opportunities for employment for up to 720 days after the conclusion of consideration of my current application for employment.');
  for (const field of consents) {
    assert.deepEqual(field.options, []);
    assert.equal(classifyField(field).category, 'legal');
    assert.deepEqual(classifyField(field).scopes, ['never']);
  }

  const doc = JSON.parse(greenhouseGdprFixture);
  doc.data_compliance = [{ type: 'gdpr', requires_consent: true, requires_processing_consent: false, requires_retention_consent: true, retention_period: null, demographic_data_consent_applies: false }];
  doc.company_name = '';
  const retentionOnly = parseGreenhouseForm(JSON.stringify(doc)).fields.filter((f) => f.fieldKey.startsWith('gdpr_'));
  assert.deepEqual(retentionOnly.map((f) => f.fieldKey), ['gdpr_retention_consent_given']);
  assert.equal(retentionOnly[0].label, 'By checking this box, I agree to allow the employer to retain my data for future opportunities for employment after the conclusion of consideration of my current application for employment.');

  doc.data_compliance = [{ type: 'gdpr', requires_consent: false, requires_processing_consent: false, requires_retention_consent: false, retention_period: null, demographic_data_consent_applies: false }];
  assert.equal(parseGreenhouseForm(JSON.stringify(doc)).fields.some((f) => f.fieldKey.startsWith('gdpr_')), false);
  assert.equal(parseGreenhouseForm(greenhouseDemographicFixture).fields.some((f) => GREENHOUSE_API_CONSENTS.has(f.fieldKey)), false);
});

test('F: parseLeverForm maps standard, urls, cards and skips unsafe shapes', () => {
  const parsed = parseLeverForm(leverFixture);
  assert.deepEqual(
    parsed.standard.map((f) => f.fieldKey),
    ['resume', 'name', 'email', 'phone', 'location', 'org', 'comments'],
  );
  assert.equal(parsed.standard.find((f) => f.fieldKey === 'name').required, true);
  assert.equal(parsed.standard.find((f) => f.fieldKey === 'email').required, true);
  assert.equal(parsed.standard.find((f) => f.fieldKey === 'location').required, true);
  assert.equal(parsed.standard.find((f) => f.fieldKey === 'phone').required, false);

  assert.deepEqual(
    parsed.fields.map((f) => f.label),
    [
      'LinkedIn URL',
      'GitHub URL',
      'Are you legally authorized to work in the country for which you are applying?',
      'Will you now or in the future require sponsorship for employment visa status (e.g., H-1B, etc.)?',
      'Language Skill(s) (Check all that apply)',
      'Preferred Name | What would you like us to call you?',
      'How did you hear about this opportunity?',
      'Why do you want to work at Example Corp?',
      'As part of our interview process, we may use AI notetakers. Please see our candidate privacy policy. Do you opt in?',
    ],
  );

  const authorized = parsed.fields.find((f) => f.label.startsWith('Are you legally authorized'));
  assert.equal(authorized.fieldKey, 'cards[1c719ca9-5069-4afe-9e82-39ca420e0edb][field0]');
  assert.equal(authorized.kind, 'yes-no');

  const notetaker = parsed.fields.find((f) => f.label.includes('AI notetakers'));
  assert.equal(notetaker.fieldKey, 'cards[a69a985a-eae9-4c14-90fb-b5a4b891523e][field5]');

  const language = parsed.fields.find((f) => f.label.startsWith('Language Skill'));
  assert.equal(language.kind, 'multi-choice');
  assert.equal(language.options.length, 3);

  const hear = parsed.fields.find((f) => f.label.startsWith('How did you hear'));
  assert.equal(hear.kind, 'single-choice');
  assert.equal(hear.description, 'Pick the main one.');

  const why = parsed.fields.find((f) => f.label.startsWith('Why do you want'));
  assert.equal(why.multiline, true);

  assert.deepEqual(
    parsed.onScreenOnly.map((f) => f.fieldKey),
    ['cards[a69a985a-eae9-4c14-90fb-b5a4b891523e][field4]', 'eeo[gender]'],
  );
  const serialized = JSON.stringify(parsed);
  assert.equal(serialized.includes('fromScript'), false);
  assert.equal(serialized.includes('commentedOut'), false);

  assert.throws(() => parseLeverForm('<html><body>This job is closed</body></html>'), UserError);

  const encodeValue = (obj) => JSON.stringify(obj).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const manyCard = (type, count) => ({
    text: 'Card',
    type: 'posting',
    fields: [{ type, text: 'Pick one', description: '', required: true, options: Array.from({ length: count }, (_, i) => ({ text: `Option ${i + 1}` })) }],
  });
  const cardHtml = (card) => `<form><input name="name" required><input name="email" required><input type="hidden" name="cards[11111111-2222-4333-8444-555555555555][baseTemplate]" value="${encodeValue(card)}"></form>`;
  const longParsed = parseLeverForm(cardHtml(manyCard('dropdown', 3301)));
  assert.equal(longParsed.fields.length, 1);
  assert.equal(longParsed.fields[0].kind, 'single-choice');
  assert.equal(longParsed.fields[0].search, true);
  assert.equal(longParsed.fields[0].options.length, 3301);
  assert.deepEqual(longParsed.onScreenOnly, []);
  assert.equal(parseLeverForm(cardHtml(manyCard('dropdown', 500))).fields[0].search, undefined);
  for (const type of ['multiple-select', 'multiple-choice']) {
    const parsed = parseLeverForm(cardHtml(manyCard(type, 501)));
    assert.equal(parsed.fields.length, 0);
    assert.match(parsed.onScreenOnly[0].reason, /more than the 500 cv-apply lists/);
  }
  const hugeParsed = parseLeverForm(cardHtml(manyCard('dropdown', 10001)));
  assert.equal(hugeParsed.fields.length, 0);
  assert.match(hugeParsed.onScreenOnly[0].reason, /more than the 10000 cv-apply searches/);

  const cardDup1 = { text: 'C1', type: 'posting', fields: [{ type: 'text', text: 'Anything else?', description: '', required: false }] };
  const cardDup2 = { text: 'C2', type: 'posting', fields: [{ type: 'text', text: 'Anything else?', description: '', required: false }] };
  const dupHtml = `<form><input name="name" required><input name="email" required><input type="hidden" name="cards[11111111-2222-4333-8444-555555555555][baseTemplate]" value="${encodeValue(cardDup1)}"><input type="hidden" name="cards[22222222-3333-4444-8555-666666666666][baseTemplate]" value="${encodeValue(cardDup2)}"></form>`;
  const dupParsed = parseLeverForm(dupHtml);
  assert.equal(dupParsed.fields.length, 0);
  assert.equal(dupParsed.onScreenOnly.length, 2);
  for (const item of dupParsed.onScreenOnly) {
    assert.equal(item.reason, 'has the same wording as another question on this form');
  }
});

test('G: formTarget and allowedApplyUrl enforce supported sources and safe URLs', () => {
  assert.throws(() => formTarget({ source: 'greenhouse', sourceId: 'eu-123', board: 'acme' }), /earlier cv-apply/);
  assert.throws(() => formTarget({ source: 'greenhouse', sourceId: '123', board: null }), /board name/);
  assert.throws(() => formTarget({ source: 'linkedin', sourceId: '4012345678' }), /only for Greenhouse and Lever/);
  assert.throws(() => formTarget({ source: 'manual', sourceId: 'abc' }), UserError);

  const ghManual = parseManualJob({
    url: 'https://job-boards.greenhouse.io/ExampleCorp/jobs/4012345',
    title: 'Backend Engineer',
    company: 'Example Corp',
  });
  assert.equal(
    formTarget({ ...ghManual.card, sourceId: ghManual.card.id }).url,
    'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs/4012345?questions=true',
  );

  const leverManual = parseManualJob({
    url: 'https://jobs.lever.co/ExampleCorp/6ED76CE8-4156-4B60-B120-403538BD66CD/apply',
    title: 'Backend Engineer',
    company: 'Example Corp',
  });
  assert.equal(leverManual.card.source, 'lever');
  const leverTarget = formTarget({ ...leverManual.card, sourceId: leverManual.card.id });
  assert.equal(leverTarget.url, 'https://jobs.lever.co/ExampleCorp/6ed76ce8-4156-4b60-b120-403538bd66cd/apply');
  assert.equal(leverTarget.pageUrl, 'https://jobs.lever.co/ExampleCorp/6ed76ce8-4156-4b60-b120-403538bd66cd');

  assert.equal(allowedApplyUrl('http://jobs.lever.co/x'), null);
  assert.equal(allowedApplyUrl('https://user:pw@jobs.lever.co/x'), null);
  assert.equal(allowedApplyUrl('https://jobs.lever.co:8443/x'), null);
  assert.equal(allowedApplyUrl('https://evil.example/x'), null);
  assert.equal(allowedApplyUrl('not a url'), null);
  assert.ok(allowedApplyUrl('https://jobs.lever.co/x') instanceof URL);
});

test('H: fetchForm checks robots, handles redirects safely and turns failures into UserError', async () => {
  const leverTarget = {
    source: 'lever',
    url: `https://jobs.lever.co/ExampleCorp/${UUID_A}/apply`,
    pageUrl: `https://jobs.lever.co/ExampleCorp/${UUID_A}`,
  };
  const leverRobots = 'https://jobs.lever.co/robots.txt';
  const leverEuRobots = 'https://jobs.eu.lever.co/robots.txt';
  const leverEuUrl = `https://jobs.eu.lever.co/ExampleCorp/${UUID_A}/apply`;

  {
    const { fetchImpl, calls } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: { status: 200, body: leverFixture },
    });
    const res = await fetchForm(leverTarget, { fetchImpl });
    assert.equal(res.text, leverFixture);
    const formCall = calls.find((c) => c.url === leverTarget.url);
    assert.equal(formCall.init.redirect, 'manual');
    assert.equal(formCall.init.headers.accept, 'text/html,application/xhtml+xml;q=0.9');
    assert.equal('cookie' in formCall.init.headers, false);
  }

  {
    const { fetchImpl, calls } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: { status: 302, headers: { location: leverEuUrl } },
      [leverEuRobots]: { status: 404 },
      [leverEuUrl]: { status: 200, body: leverFixture },
    });
    const res = await fetchForm(leverTarget, { fetchImpl });
    assert.equal(res.url, leverEuUrl);
    assert.ok(calls.some((c) => c.url === leverRobots));
    assert.ok(calls.some((c) => c.url === leverEuRobots));
  }

  {
    const { fetchImpl, calls } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: { status: 302, headers: { location: 'https://evil.example/x' } },
    });
    await assert.rejects(() => fetchForm(leverTarget, { fetchImpl }), (err) => err instanceof UserError && /not one of the job sites/.test(err.message));
    assert.equal(calls.some((c) => c.url.includes('evil.example')), false);
  }

  {
    const { fetchImpl } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: { status: 302, headers: { location: `http://jobs.lever.co/ExampleCorp/${UUID_A}/apply` } },
    });
    await assert.rejects(() => fetchForm(leverTarget, { fetchImpl }), UserError);
  }

  {
    const { fetchImpl } = stubFetch({
      [leverRobots]: { status: 404 },
      'https://jobs.lever.co/a': { status: 302, headers: { location: '/b' } },
      'https://jobs.lever.co/b': { status: 302, headers: { location: '/c' } },
      'https://jobs.lever.co/c': { status: 302, headers: { location: '/d' } },
      'https://jobs.lever.co/d': { status: 302, headers: { location: '/e' } },
    });
    await assert.rejects(() => fetchForm({ source: 'lever', url: 'https://jobs.lever.co/a', pageUrl: null }, { fetchImpl }), /redirected more than 3 times/);
  }

  {
    const { fetchImpl } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: { status: 404 },
    });
    await assert.rejects(() => fetchForm(leverTarget, { fetchImpl }), /may be closed/);
  }

  {
    const { fetchImpl, calls } = stubFetch({
      [leverRobots]: { status: 200, body: 'User-agent: *\nDisallow: /\n' },
      [leverTarget.url]: { status: 200, body: leverFixture },
    });
    await assert.rejects(() => fetchForm(leverTarget, { fetchImpl }), /robots.txt does not allow/);
    assert.equal(calls.some((c) => c.url === leverTarget.url), false);
  }

  {
    const { fetchImpl } = stubFetch({
      [leverRobots]: { status: 404 },
      [leverTarget.url]: new TypeError('fetch failed'),
    });
    await assert.rejects(
      () => fetchForm(leverTarget, { fetchImpl }),
      (err) => err instanceof UserError && err.message.includes('Lever could not be read: network error'),
    );
  }

  {
    const { fetchImpl } = stubFetch({
      [leverRobots]: { status: 500 },
    });
    await assert.rejects(() => fetchForm(leverTarget, { fetchImpl }), /robots.txt could not be read/);
  }

  {
    const ghTarget = formTarget({ source: 'greenhouse', sourceId: '4012345', board: 'examplecorp', url: null });
    const { fetchImpl, calls } = stubFetch({
      'https://boards-api.greenhouse.io/robots.txt': { status: 200, body: 'User-agent: *\nDisallow: /embed/\n' },
      [ghTarget.url]: { status: 200, body: greenhouseFixture },
    });
    await fetchForm(ghTarget, { fetchImpl });
    const apiCall = calls.find((c) => c.url === ghTarget.url);
    assert.equal(apiCall.init.headers.accept, 'application/json');
  }
});

test('I: question bank scoping, validation, drift detection and forgetting', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada (Remote)');
  addLeverJob(home, UUID_B, 'Canada');
  addLeverJob(home, UUID_C, 'Poland');
  addLeverJob(home, UUID_D, 'Remote, Canada; Remote, Poland');

  const parsed = parseLeverForm(leverFixture);
  for (const id of [JOB_A, JOB_B, JOB_C, JOB_D]) {
    saveForm(home, id, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parsed });
  }

  const initial = resolveForm(home, JOB_A);
  assert.equal(initial.counts.questions, 9);
  assert.equal(initial.counts.saved, 0);
  assert.equal(initial.counts.toAsk, 9);
  assert.equal(initial.counts.onScreenOnly, 2);
  assert.equal(initial.standard.length, 7);
  for (const q of initial.questions) {
    assert.equal(q.answer.state, 'ask');
    assert.equal(q.answer.reason, 'no-answer');
  }

  const authorizedField = initial.questions.find((q) => q.label.startsWith('Are you legally authorized'));
  const authorizedId = authorizedField.questionId;
  const authSaved = answerQuestion(home, { questionId: authorizedId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  assert.equal(authSaved.saved.scope, 'region');
  assert.equal(authSaved.saved.region, 'canada');
  assert.ok(authSaved.reuse.includes('"canada"'));

  const bAuth = resolveForm(home, JOB_B).questions.find((q) => q.questionId === authorizedId);
  assert.equal(bAuth.answer.state, 'saved');
  assert.equal(bAuth.answer.value, 'Yes');
  assert.equal(bAuth.answer.givenFor, JOB_A);

  const cAuth = resolveForm(home, JOB_C).questions.find((q) => q.questionId === authorizedId);
  assert.equal(cAuth.answer.state, 'ask');
  assert.equal(cAuth.answer.reason, 'region-differs');

  const dAuth = resolveForm(home, JOB_D).questions.find((q) => q.questionId === authorizedId);
  assert.equal(dAuth.answer.state, 'ask');
  assert.equal(dAuth.answer.reason, 'region-unknown');

  const dSaved = answerQuestion(home, { questionId: authorizedId, jobId: JOB_D, value: 'No' }, { now: NOW });
  assert.ok(dSaved.reuse.startsWith('Used only for lever:33333333'));
  assert.equal(resolveForm(home, JOB_C).questions.find((q) => q.questionId === authorizedId).answer.state, 'ask');

  assert.throws(() => answerQuestion(home, { questionId: authorizedId, jobId: JOB_A, value: 'Yes', scope: 'global' }), /not allowed/);
  assert.throws(() => answerQuestion(home, { questionId: authorizedId, jobId: JOB_A, value: 'Yes', sensitive: false }), /not accepted/);
  assert.throws(() => answerQuestion(home, { questionId: authorizedId, jobId: JOB_A, value: 'Yes', category: 'other' }), /not accepted/);

  const notetakerId = initial.questions.find((q) => q.label.includes('AI notetakers')).questionId;
  const noteSaved = answerQuestion(home, { questionId: notetakerId, jobId: JOB_A, value: 'Yes, I consent' }, { now: NOW });
  assert.equal(noteSaved.saved.scope, 'never');
  assert.equal(resolveForm(home, JOB_B).questions.find((q) => q.questionId === notetakerId).answer.state, 'ask');
  assert.equal(resolveForm(home, JOB_B).questions.find((q) => q.questionId === notetakerId).answer.reason, 'job-only');
  assert.equal(resolveForm(home, JOB_A).questions.find((q) => q.questionId === notetakerId).answer.state, 'saved');

  const hearId = initial.questions.find((q) => q.label.startsWith('How did you hear')).questionId;
  assert.throws(() => answerQuestion(home, { questionId: hearId, jobId: JOB_A, value: 'Maybe' }), /exactly one of the form's options/);

  const langId = initial.questions.find((q) => q.label.startsWith('Language Skill')).questionId;
  assert.throws(() => answerQuestion(home, { questionId: langId, jobId: JOB_A, value: ['English (ENG)', 'English (ENG)'] }), UserError);
  const langSaved = answerQuestion(home, { questionId: langId, jobId: JOB_A, value: ['English (ENG)'] }, { now: NOW });
  assert.deepEqual(langSaved.saved.value, ['English (ENG)']);

  answerQuestion(home, { questionId: authorizedId, jobId: JOB_A, value: 'No' }, { now: NOW });
  const authEntry = listQuestions(home).find((q) => q.id === authorizedId);
  assert.equal(authEntry.answers.filter((a) => a.region === 'canada').length, 1);

  addLeverJob(home, UUID_E, 'Canada');
  addLeverJob(home, UUID_F, 'Poland');
  addLeverJob(home, UUID_G, 'Remote');

  const noticeId = saveHandMadeForm(home, JOB_E, { label: 'What is your notice period?', kind: 'single-choice', options: ['2 weeks', '1 month'] });
  saveHandMadeForm(home, JOB_F, { label: 'What is your notice period?', kind: 'single-choice', options: ['1 month', '2 months'] });
  saveHandMadeForm(home, JOB_G, { label: 'What is your notice period?', kind: 'single-choice', options: ['One month', 'Two months'] });
  answerQuestion(home, { questionId: noticeId, jobId: JOB_E, value: '1 month' }, { now: NOW });
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.state, 'saved');
  const gNotice = resolveForm(home, JOB_G).questions[0];
  assert.equal(gNotice.answer.state, 'ask');
  assert.equal(gNotice.answer.reason, 'options-changed');

  const vetId = saveHandMadeForm(home, JOB_E, { label: 'VeteranStatus', kind: 'single-choice', block: 'eeoc', options: ['I am not a protected veteran', "I don't wish to answer"] });
  saveHandMadeForm(home, JOB_F, { label: 'VeteranStatus', kind: 'single-choice', block: 'eeoc', options: ['I am not a protected veteran', "I don't wish to answer"] });
  const vetDefault = answerQuestion(home, { questionId: vetId, jobId: JOB_E, value: 'I am not a protected veteran' }, { now: NOW });
  assert.equal(vetDefault.saved.scope, 'never');
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.state, 'ask');
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.reason, 'job-only');
  answerQuestion(home, { questionId: vetId, jobId: JOB_E, value: 'I am not a protected veteran', scope: 'global' }, { now: NOW });
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.state, 'saved');

  const certId = saveHandMadeForm(home, JOB_E, { label: 'I certify that the information I submit is accurate', kind: 'checkbox', options: ['I certify'] });
  saveHandMadeForm(home, JOB_F, { label: 'I certify that the information I submit is accurate', kind: 'checkbox', options: ['I certify and agree'] });
  assert.throws(() => answerQuestion(home, { questionId: certId, jobId: JOB_E, value: 'yes' }), UserError);
  const certSaved = answerQuestion(home, { questionId: certId, jobId: JOB_E, value: true }, { now: NOW });
  assert.equal(certSaved.saved.value, true);
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.state, 'ask');
  assert.equal(resolveForm(home, JOB_F).questions[0].answer.reason, 'options-changed');

  const yearsId = saveHandMadeForm(home, JOB_E, { label: 'How many years of experience do you have with Python?', kind: 'text', options: [] });
  const yearsSaved = answerQuestion(home, { questionId: yearsId, jobId: JOB_E, value: '6' }, { now: NOW });
  assert.equal(yearsSaved.saved.value, 6);
  assert.equal(yearsSaved.saved.kind, 'number');
  assert.throws(() => answerQuestion(home, { questionId: yearsId, jobId: JOB_E, value: 'six' }), UserError);

  const freshHome = makeHome(t);
  addLeverJob(freshHome, UUID_B, 'Canada');
  assert.throws(() => answerQuestion(freshHome, { questionId: authorizedId, jobId: JOB_B, value: 'Yes' }), /run apply questions/);

  const forgotA = forgetQuestion(home, authorizedId, { jobId: JOB_A });
  assert.equal(forgotA.answersRemoved, 1);
  assert.equal(forgotA.questionRemoved, false);
  const remainingAuth = listQuestions(home).find((q) => q.id === authorizedId);
  assert.equal(remainingAuth.answers.length, 1);
  assert.equal(remainingAuth.answers[0].givenFor, JOB_D);

  const forgotAll = forgetQuestion(home, authorizedId);
  assert.equal(forgotAll.questionRemoved, true);
  assert.throws(() => forgetQuestion(home, 'q-000000000000'), UserError);
});

test('J: applyQuestions saves form with 0600 mode without touching questions.json', async (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada (Remote)');
  const applyUrl = `https://jobs.lever.co/ExampleCorp/${UUID_A}/apply`;
  const { fetchImpl } = stubFetch({
    'https://jobs.lever.co/robots.txt': { status: 200, body: 'User-agent: *\nAllow: /\n' },
    [applyUrl]: { status: 200, body: leverFixture },
  });

  const result = await applyQuestions(home, JOB_A, { fetchImpl, now: NOW });
  assert.equal(result.counts.questions, 9);
  assert.equal(result.readFrom, applyUrl);

  const formFile = join(home, 'forms', `lever_${UUID_A}.json`);
  assert.equal(statSync(formFile).mode & 0o777, 0o600);
  assert.deepEqual(readDocument(home, 'questions').questions, []);

  await assert.rejects(() => applyQuestions(home, 'lever:not-saved-0000', { fetchImpl, now: NOW }), /not in jobs.json/);
});

test('J2: applyQuestions moves a Greenhouse job link to the job board Greenhouse names and saves the page', async (t) => {
  const home = makeHome(t);
  const id = 'greenhouse:4999299101';
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[id] = { id, source: 'greenhouse', sourceId: '4999299101', board: 'IDnow', url: 'https://job-boards.greenhouse.io/idnow/jobs/4999299101', title: 'HR Generalist', company: 'IDnow', location: 'Romania', status: 'new', alternates: [] };
  });
  const apiUrl = 'https://boards-api.greenhouse.io/v1/boards/idnow/jobs/4999299101?questions=true';
  const body = (absolute_url) => JSON.stringify({ absolute_url, questions: [{ label: 'First Name', required: true, fields: [{ name: 'first_name', type: 'input_text', values: [] }] }] });
  const robots = { status: 200, body: 'User-agent: *\nAllow: /\n' };

  const eu = stubFetch({ 'https://boards-api.greenhouse.io/robots.txt': robots, [apiUrl]: { status: 200, body: body('https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101') } });
  const euResult = await applyQuestions(home, id, { fetchImpl: eu.fetchImpl, now: NOW });
  assert.equal(readDocument(home, 'jobs').jobs[id].url, 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101');
  assert.equal(euResult.formUrl, 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101');
  assert.deepEqual(euResult.page, { url: 'https://job-boards.eu.greenhouse.io/idnow/jobs/4999299101', region: 'eu' });

  const us = stubFetch({ 'https://boards-api.greenhouse.io/robots.txt': robots, [apiUrl]: { status: 200, body: body('https://job-boards.greenhouse.io/idnow/jobs/4999299101') } });
  await applyQuestions(home, id, { fetchImpl: us.fetchImpl, now: NOW });
  assert.equal(readDocument(home, 'jobs').jobs[id].url, 'https://job-boards.greenhouse.io/idnow/jobs/4999299101');

  const careers = stubFetch({ 'https://boards-api.greenhouse.io/robots.txt': robots, [apiUrl]: { status: 200, body: body('https://www.idnow.io/careers/?gh_jid=4999299101') } });
  const careersResult = await applyQuestions(home, id, { fetchImpl: careers.fetchImpl, now: NOW });
  assert.equal(readDocument(home, 'jobs').jobs[id].url, 'https://job-boards.greenhouse.io/idnow/jobs/4999299101');
  assert.equal(careersResult.page.region, null);
});

test('K: CLI question answer, question list --job and apply questions refusals', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada (Remote)');
  saveForm(home, JOB_A, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, ...parseLeverForm(leverFixture) });
  const authorizedId = resolveForm(home, JOB_A).questions.find((q) => q.label.startsWith('Are you legally authorized')).questionId;

  const ansOk = runCli(home, ['question', 'answer'], JSON.stringify({ questionId: authorizedId, jobId: JOB_A, value: 'Yes' }));
  assert.equal(ansOk.status, 0);
  assert.equal(JSON.parse(ansOk.stdout).saved.scope, 'region');

  const listJob = runCli(home, ['question', 'list', '--job', JOB_A]);
  assert.equal(listJob.status, 0);
  assert.equal(JSON.parse(listJob.stdout).counts.saved, 1);

  const ansBad = runCli(home, ['question', 'answer'], JSON.stringify({ questionId: authorizedId, jobId: JOB_A, value: 'Yes', sensitive: false }));
  assert.equal(ansBad.status, 2);
  assert.match(JSON.parse(ansBad.stderr).error, /not accepted/);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['linkedin:4012345678'] = {
      id: 'linkedin:4012345678',
      source: 'linkedin',
      sourceId: '4012345678',
      url: 'https://www.linkedin.com/jobs/view/4012345678/',
      location: 'Remote',
    };
  });
  const liRes = runCli(home, ['apply', 'questions', 'linkedin:4012345678']);
  assert.equal(liRes.status, 2);
  assert.match(JSON.parse(liRes.stderr).error, /only for Greenhouse and Lever/);

  const optRes = runCli(home, ['question', 'options', JOB_A, authorizedId, '--search', 'yes']);
  assert.equal(optRes.status, 0);
  assert.deepEqual(JSON.parse(optRes.stdout).matches, ['Yes']);
  const optNoSearch = runCli(home, ['question', 'options', JOB_A, authorizedId]);
  assert.equal(optNoSearch.status, 2);
  const optShort = runCli(home, ['question', 'options', JOB_A, authorizedId, '--search', 'y']);
  assert.equal(optShort.status, 2);
  assert.match(JSON.parse(optShort.stderr).error, /--search must be/);
});

test('L: AI-written drafts are kept per job, offered as candidates for similar questions and refused where the AI must not write', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  addLeverJob(home, UUID_B, 'Canada');
  addLeverJob(home, UUID_C, 'Poland');

  const whyId = saveHandMadeForm(home, JOB_A, { label: 'Why do you want to work at Example Corp?', kind: 'text', multiline: true });
  const fresh = resolveForm(home, JOB_A);
  assert.equal(fresh.questions[0].draftable, true);
  assert.deepEqual(fresh.questions[0].answer.draftCandidates, []);
  assert.equal(fresh.counts.draftable, 1);

  const draftA = 'I want to build reliable backend services at Example Corp, because its payments platform matches my five years of Python work.';
  const savedA = answerQuestion(home, { questionId: whyId, jobId: JOB_A, value: draftA, source: 'ai-draft' }, { now: NOW });
  assert.equal(savedA.saved.source, 'ai-draft');
  assert.equal(savedA.saved.scope, 'never');
  const afterA = resolveForm(home, JOB_A);
  assert.equal(afterA.questions[0].answer.state, 'saved');
  assert.equal(afterA.questions[0].answer.source, 'ai-draft');
  assert.equal(afterA.counts.draftable, 0);

  saveHandMadeForm(home, JOB_B, { label: 'Why do you want to work at Example Corp?', kind: 'text', multiline: true });
  const sameWording = resolveForm(home, JOB_B).questions[0];
  assert.equal(sameWording.answer.state, 'ask');
  assert.equal(sameWording.answer.reason, 'job-only');
  assert.equal(sameWording.answer.draftCandidates.length, 1);
  assert.equal(sameWording.answer.draftCandidates[0].value, draftA);
  assert.equal(sameWording.answer.draftCandidates[0].similarity, 1);
  assert.equal(sameWording.answer.draftCandidates[0].givenFor, JOB_A);
  assert.equal(sameWording.answer.draftCandidates[0].company, 'Example Corp');
  assert.equal(sameWording.answer.draftCandidates[0].jobTitle, 'Backend Engineer');
  assert.equal(sameWording.answer.draftCandidates[0].source, 'ai-draft');
  assert.throws(() => answerQuestion(home, { questionId: whyId, jobId: JOB_B, value: `  ${draftA.toUpperCase()} `, source: 'ai-draft' }, { now: NOW }), /rewrite it for/);
  const adopted = answerQuestion(home, { questionId: whyId, jobId: JOB_B, value: draftA }, { now: NOW });
  assert.equal(adopted.saved.source, 'manual');

  const similarId = saveHandMadeForm(home, JOB_C, { label: 'Why do you want to work at Stripe?', kind: 'text', multiline: true });
  const similar = resolveForm(home, JOB_C).questions[0];
  assert.equal(similar.answer.state, 'ask');
  assert.equal(similar.answer.reason, 'no-answer');
  assert.equal(similar.answer.draftCandidates.length, 1);
  assert.equal(similar.answer.draftCandidates[0].questionId, whyId);
  assert.ok(similar.answer.draftCandidates[0].similarity >= 0.5 && similar.answer.draftCandidates[0].similarity < 1);
  const rewritten = answerQuestion(home, { questionId: similarId, jobId: JOB_C, value: 'Stripe runs the payments infrastructure I have spent five years building in Python, and I want to help scale it.', source: 'ai-draft' }, { now: NOW });
  assert.equal(rewritten.saved.source, 'ai-draft');

  const oneLineId = saveHandMadeForm(home, JOB_C, { label: 'Why do you want to work at Stripe? (one line)', kind: 'text' });
  assert.throws(() => answerQuestion(home, { questionId: oneLineId, jobId: JOB_C, value: 'Payments at scale.', source: 'ai-draft' }), /own words/);
  assert.throws(() => answerQuestion(home, { questionId: oneLineId, jobId: JOB_C, value: 'line one\nline two' }), /one line/);
  assert.throws(() => answerQuestion(home, { questionId: oneLineId, jobId: JOB_C, value: 'Payments at scale.', source: 'robot' }), /source must be one of/);

  const linksId = saveHandMadeForm(home, JOB_C, { label: 'Links to your GitHub and portfolio', kind: 'text', multiline: true });
  assert.throws(() => answerQuestion(home, { questionId: linksId, jobId: JOB_C, value: 'https://github.com/jane', source: 'ai-draft' }), /own words/);
  const visaId = saveHandMadeForm(home, JOB_C, { label: 'Please explain your visa situation', kind: 'text', multiline: true });
  assert.throws(() => answerQuestion(home, { questionId: visaId, jobId: JOB_C, value: 'I hold a work permit.', source: 'ai-draft' }), /own words/);

  const eeoText = 'I would rather describe myself in my own words.';
  const shareId = saveHandMadeForm(home, JOB_A, { label: 'Anything else you would like to share', kind: 'text', multiline: true, block: 'eeoc' });
  assert.throws(() => answerQuestion(home, { questionId: shareId, jobId: JOB_A, value: eeoText, source: 'ai-draft' }), /own words/);
  answerQuestion(home, { questionId: shareId, jobId: JOB_A, value: eeoText }, { now: NOW });
  saveHandMadeForm(home, JOB_B, { label: 'Anything else you would like to share', kind: 'text', multiline: true });
  const shareB = resolveForm(home, JOB_B).questions[0];
  assert.equal(shareB.draftable, true);
  assert.ok(shareB.answer.draftCandidates.every((candidate) => candidate.value !== eeoText));

  updateDocument(home, 'questions', (doc) => {
    const entry = doc.questions.find((item) => item.id === whyId);
    for (const answer of entry.answers) {
      delete answer.source;
      delete answer.draftable;
    }
  });
  assert.ok(listQuestions(home).find((q) => q.id === whyId).answers.every((answer) => answer.source === 'manual'));
  addLeverJob(home, UUID_D, 'Canada');
  saveHandMadeForm(home, JOB_D, { label: 'Why do you want to work at Example Corp?', kind: 'text', multiline: true });
  assert.ok(resolveForm(home, JOB_D).questions[0].answer.draftCandidates.every((candidate) => candidate.questionId !== whyId));

  const cliHome = makeHome(t);
  addLeverJob(cliHome, UUID_A, 'Canada');
  const cliWhyId = saveHandMadeForm(cliHome, JOB_A, { label: 'Why do you want to work at Example Corp?', kind: 'text', multiline: true });
  const cliRes = runCli(cliHome, ['question', 'answer'], JSON.stringify({ questionId: cliWhyId, jobId: JOB_A, value: draftA, source: 'ai-draft' }));
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).saved.source, 'ai-draft');
});

test('M: answers carry their category, re-answering keeps the remote link and forget leaves tombstones only for linked answers', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  const qId = saveHandMadeForm(home, JOB_A, { label: 'Are you legally authorized to work here?', kind: 'yes-no', options: ['Yes', 'No'] });
  answerQuestion(home, { questionId: qId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  assert.equal(readDocument(home, 'questions').questions[0].answers[0].category, 'work-authorisation');

  updateDocument(home, 'questions', (doc) => {
    doc.questions[0].answers[0].remote = { id: 'r1', updatedAt: '2026-12-10 01:00:00', base: 'x' };
  });
  answerQuestion(home, { questionId: qId, jobId: JOB_A, value: 'No' }, { now: NOW });
  const afterReplace = readDocument(home, 'questions').questions.find((entry) => entry.id === qId);
  assert.equal(afterReplace.answers.length, 1);
  assert.equal(afterReplace.answers[0].value, 'No');
  assert.equal(afterReplace.answers[0].remote.id, 'r1');

  const forgotJob = forgetQuestion(home, qId, { jobId: JOB_A, now: NOW });
  assert.deepEqual(forgotJob, { questionId: qId, answersRemoved: 1, questionRemoved: true });
  assert.deepEqual(readDocument(home, 'questions').sync.tombstones, [
    { remoteId: 'r1', updatedAt: '2026-12-10 01:00:00', questionId: qId, forgottenAt: NOW },
  ]);

  answerQuestion(home, { questionId: qId, jobId: JOB_A, value: 'Yes' }, { now: NOW });
  forgetQuestion(home, qId, { now: NOW });
  assert.equal(readDocument(home, 'questions').sync.tombstones.length, 1);
});

test('M: a long dropdown is listed by count, searched by words and answered with the exact option', (t) => {
  const home = makeHome(t);
  addLeverJob(home, UUID_A, 'Canada');
  addLeverJob(home, UUID_B, 'Canada');
  const schools = Array.from({ length: 3296 }, (_, i) => `School ${String(i + 1).padStart(4, '0')}`);
  schools.splice(1200, 0, 'Stanford University Online', 'Stanford University', 'École Polytechnique Fédérale de Lausanne');
  schools.push('Đại học Bách khoa Hà Nội', 'Other - School Not Listed');
  const label = 'Which university are you currently attending or did you last attend?';
  const field = { questionId: questionIdFor(label), fieldKey: 'cards[x][field0]', label, description: '', required: true, kind: 'single-choice', multiline: false, options: schools, block: null, search: true };
  for (const id of [JOB_A, JOB_B]) {
    saveForm(home, id, { source: 'lever', formUrl: null, readFrom: null, fetchedAt: NOW, fields: [field], standard: [], onScreenOnly: [] });
  }

  const listed = resolveForm(home, JOB_A).questions[0];
  assert.deepEqual(listed.options, []);
  assert.equal(listed.search, true);
  assert.equal(listed.optionCount, 3301);
  assert.equal(listed.answer.state, 'ask');
  assert.deepEqual(listed.scopes, ['never']);

  const search = (text) => searchOptions(home, { jobId: JOB_A, questionId: field.questionId, search: text });
  const found = search('stanford');
  assert.deepEqual(found.matches, ['Stanford University Online', 'Stanford University']);
  assert.equal(found.matchCount, 2);
  assert.equal(found.optionCount, 3301);
  assert.equal(found.search, true);
  assert.match(found.note, /untrusted/);
  assert.deepEqual(search('Stanford University').matches, ['Stanford University', 'Stanford University Online']);
  assert.deepEqual(search('ecole lausanne').matches, ['École Polytechnique Fédérale de Lausanne']);
  assert.deepEqual(search('dai hoc bach khoa').matches, ['Đại học Bách khoa Hà Nội']);
  const many = search('school');
  assert.equal(many.matches.length, 20);
  assert.equal(many.matchCount, 3297);
  assert.equal(many.matches[0], 'School 0001');
  assert.deepEqual(search('zzzz').matches, []);
  for (const text of ['s', '--', 'a!', 'x'.repeat(101)]) {
    assert.throws(() => search(text), /--search must be/);
  }
  assert.throws(() => searchOptions(home, { jobId: JOB_A, questionId: 'q-000000000000', search: 'stanford' }), /is not a question on the saved form/);

  assert.throws(() => answerQuestion(home, { questionId: field.questionId, jobId: JOB_A, value: 'Stanford' }, { now: NOW }), /closest options: "Stanford University Online", "Stanford University"/);
  assert.throws(() => answerQuestion(home, { questionId: field.questionId, jobId: JOB_A, value: 'Harvard' }, { now: NOW }), /no option contains those words/);
  assert.throws(() => answerQuestion(home, { questionId: field.questionId, jobId: JOB_A, value: 7 }, { now: NOW }), /no option contains those words/);

  const saved = answerQuestion(home, { questionId: field.questionId, jobId: JOB_A, value: 'Stanford University' }, { now: NOW });
  assert.equal(saved.saved.value, 'Stanford University');
  assert.equal(saved.saved.scope, 'never');
  const stored = readDocument(home, 'questions').questions.find((entry) => entry.id === field.questionId).answers[0];
  assert.deepEqual(stored.options, []);
  const reread = resolveForm(home, JOB_A).questions[0].answer;
  assert.equal(reread.state, 'saved');
  assert.equal(reread.value, 'Stanford University');
  const elsewhere = resolveForm(home, JOB_B).questions[0].answer;
  assert.equal(elsewhere.state, 'ask');
  assert.equal(elsewhere.reason, 'job-only');
});
