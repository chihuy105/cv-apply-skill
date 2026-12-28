import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindApplicationsAccount, listJobs, selectJobs } from '../scripts/lib/applications.mjs';
import { beginSubmit, issueToken, prepareApply } from '../scripts/lib/apply.mjs';
import { previewAutopilot, reportAutopilot, shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import { buildCvDecisionRecord, decideCvForJob } from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { evaluateFirmLimits, evaluateWorkRightLimit } from '../scripts/lib/firm-limits.mjs';
import { parseGreenhouseForm } from '../scripts/lib/forms.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { planInboxPush } from '../scripts/lib/inbox.mjs';
import { answerQuestion, questionIdFor, resolveForm, saveForm, setStandardAnswer } from '../scripts/lib/questions.mjs';
import { enableApply, enableAutopilot, enableUnattended, setApplicant, setInboxUploadConsent, upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, initHome, readDocument, releaseApplyLock, updateDocument, withLock } from '../scripts/lib/store.mjs';
import { evaluateWorkRights, findWorkRightStatements, requiresWorkElsewhere } from '../scripts/lib/work-rights.mjs';
import { evaluatePresence, findPresenceRequirements } from '../scripts/lib/presence.mjs';
import { buildPdf } from './helpers/pdf-fixtures.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-10T10:00:00.000Z';
const TZ = 'UTC';
const SCREEN_SHA = 'c'.repeat(64);
const ACCOUNT_EMAIL = 'minh@example.com';
const LIVE_ACCOUNT = { account: { email: ACCOUNT_EMAIL } };
const CLEAN_PDF = buildPdf(['Minh Tran Mobile Developer Flutter Dart iOS Android 4 years experience']);
const TAGS = ['flutter', 'dart', 'mobile', 'ios', 'android'];
const greenhouseRaw = readFileSync(new URL('./fixtures/greenhouse-questions.json', import.meta.url), 'utf8');

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-work-rights-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser', TZ: 'UTC' },
    input,
    encoding: 'utf8',
  });
}

function setupProfileWorld(t, { search = {} } = {}) {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableApply(config, 'lever', true, NOW);
    config.autoSubmit = { dailyCap: 10, riskAcceptedAt: NOW };
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    setApplicant(config, {
      firstName: 'Minh',
      lastName: 'Tran',
      email: ACCOUNT_EMAIL,
      phone: '+84 909 000 222',
      location: 'Ho Chi Minh City, Vietnam',
      cvId: 'cv-mobile',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    const profile = upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Flutter mobile roles',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: TAGS,
      search: {
        keywords: ['Flutter'],
        locations: ['Vietnam', 'Singapore', 'United Kingdom'],
        workTypes: ['remote', 'hybrid'],
        workRightCountries: ['VN'],
        postedWithin: 'week',
        ...search,
      },
    }, NOW);
    writeFileSync(join(home, 'pdfs/mobile.pdf'), CLEAN_PDF, { mode: 0o600 });
    profile.pdf = { autoGenerate: false, ownPdf: 'pdfs/mobile.pdf' };
  });
  bindApplicationsAccount(home, LIVE_ACCOUNT, { now: NOW });
  return home;
}

function seedJob(home, overrides = {}, { description = 'Flutter Dart mobile engineer building iOS and Android apps.', withDecision = true } = {}) {
  const profilesDoc = readDocument(home, 'profiles');
  const id = overrides.id ?? 'greenhouse:6001';
  const [source, sourceId] = id.split(':');
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id,
      source,
      sourceId,
      board: 'acme',
      url: `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`,
      title: 'Flutter Developer',
      company: `Acme ${sourceId}`,
      location: 'Ho Chi Minh City, Vietnam',
      workType: 'remote',
      postedAt: '2026-12-09',
      status: 'new',
      firstSeenAt: '2026-12-08T00:00:00.000Z',
      lastSeenAt: '2026-12-09T00:00:00.000Z',
      alternates: [],
      profileIds: ['mobile'],
      ...overrides,
    };
    doc.jobs[id] = job;
    writeJobDescription(home, job, description, { source: 'board-api', now: NOW });
    if (withDecision) {
      job.cvDecision = buildCvDecisionRecord(
        home,
        profilesDoc,
        job,
        { jobTags: TAGS, jobTagSource: 'job-description', cvId: 'cv-mobile', profileId: 'mobile', overlapPercent: 100 },
        NOW,
      );
    }
  });
}

function seedCleanGreenhouseForm(home, jobId) {
  const parsed = JSON.parse(greenhouseRaw);
  parsed.compliance = [];
  parsed.questions = parsed.questions.slice(0, 5);
  const job = readDocument(home, 'jobs').jobs[jobId];
  parsed.absolute_url = job.url;
  parsed.id = Number(job.sourceId) || 1;
  const form = parseGreenhouseForm(JSON.stringify(parsed));
  saveForm(home, jobId, {
    jobId,
    source: 'greenhouse',
    board: job.board ?? 'acme',
    region: job.region ?? 'us',
    formUrl: job.url,
    readFrom: 'board-api',
    fetchedAt: NOW,
    ...form,
  });
}

function gateOf(plan, name) {
  return plan.gates.find((g) => g.gate === name);
}

test('A. evaluateWorkRights handles fail, pass, unknown, regions, CRLF, all-caps, and 200k chars', () => {
  const failRows = [
    ['United Kingdom', 'This is a fully remote role within the UK. You must have the right to work in the UK.'],
    ['Remote', 'Fully remote within the UK'],
    ['Singapore', 'Must be based in Singapore.'],
    ['Remote', 'Must be based in Singapore and work closely with our Vietnam team.'],
    ['Remote', 'Must be authorized to work in the U.S. without sponsorship. We offer great benefits.'],
    ['Remote', 'Must be legally authorized to work in the US, UK, or Canada'],
    ['Worldwide', 'Applicants must have the right to work in the UK.'],
    ['Remote - APAC', 'Must be based in Singapore'],
    ['Remote', '- Right to work in the United Kingdom'],
    ['Remote', 'Candidates without the right to work in the UK will not be considered.'],
    ['Remote', 'We are unable to consider applicants who do not have the right to work in Australia.'],
    ['Remote', 'US citizens only'],
    ['Remote', 'Must be a Singapore citizen or PR.'],
    ['Remote', 'Only Singaporeans or PRs'],
    ['Remote', 'U.S. citizenship is required.'],
    ['Remote', 'Australian or New Zealand citizens only'],
    ['Remote', 'You must hold a valid EU work permit.'],
    ['Remote', 'Must have full working rights in Australia'],
    ['Remote', 'Must reside in California'],
    ['Remote (US only)', 'Build Flutter apps.'],
    ['Leeds, United Kingdom', 'Must be based in Leeds.'],
    ['Remote', 'Must be based in the UK, ideally London.'],
    ['Remote', 'Must have the right to work in the UK and not require sponsorship.'],
    ['Remote', 'This role requires visa sponsorship.'],
    ['Remote', 'Ứng viên phải có quyền làm việc hợp pháp tại Singapore.'],
    ['Remote', 'Bắt buộc sinh sống tại Nhật Bản.'],
    ['Remote', 'Chỉ tuyển ứng viên đang sinh sống tại Úc'],
    ['Remote', 'Phải có giấy phép lao động tại Đức'],
    ['Remote', 'Ứng viên phải có quốc tịch Mỹ'],
    ['Remote', 'Ứng viên cần được bảo lãnh visa.'],
    ['United Kingdom', 'This position is open to UK-based candidates only.'],
    ['United Kingdom', 'You must be UK based'],
    ['United Kingdom', 'You must be UK-based'],
    ['Remote', 'Must be US-based'],
    ['Remote', 'We are currently only able to hire in the US and Canada.'],
    ['Remote', 'We can only hire in the US and Canada.'],
    ['Remote', 'We only employ people in the US.'],
    ['Remote', 'At this time, we are only accepting applications from candidates located in the United States'],
    ['Remote', 'Remote - must be in the United States'],
    ['Remote', 'Must be within the United States'],
    ['Remote', 'Applicants must be authorized to work for any employer in the U.S.'],
    ['Remote', 'Authorization to work in the US is required'],
    ['Remote', 'Must be able to work legally in Japan'],
    ['Remote', 'Must be legally able to work in Japan'],
    ['Remote', 'Must legally work in Japan'],
    ['Remote', 'Ứng viên phải ở Singapore'],
    ['Remote', 'You must be eligible to work in the UK'],
    ['Remote', 'We can only hire people located in Canada.'],
    ['Remote', 'This is a remote position, but you must live in Poland or Romania.'],
    ['Remote', 'Applicants need to be based in Europe.'],
    ['Remote', 'Must be a U.S. citizen or green card holder.'],
    ['Remote', 'Chỉ nhận ứng viên có quốc tịch Nhật Bản'],
    ['Remote', 'Please only apply if you have the right to work in the UK.'],
    ['Remote', 'Location: Remote, US only'],
    ['Remote', 'Chỉ tuyển người Nhật'],
    ['Remote', 'We are looking for someone based in Germany only.'],
    ['Remote', 'You live in the EU (must have)'],
    ['Remote', 'UK residents only.'],
    ['Remote', 'Must be based in the UK.'],
    ['Remote', 'Must have the right to work in the UK.'],
    ['Remote', 'Requires visa sponsorship.'],
    ['Remote', 'No UK residency required, but must have the right to work in Singapore.'],
    ['Remote', 'You do not need UK residency but must have the right to work in Singapore.'],
    ['Remote', 'Must be based in the UK, no US residency required.'],
    ['Remote', 'Candidates with no UK residency will not be considered.'],
  ];

  for (const [location, description] of failRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'fail', `expected fail for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const titleOnlyFail = evaluateWorkRights({
    job: { title: 'Flutter Developer (UK only)', location: 'Remote' },
    description: '',
    allowedCountries: ['VN'],
  });
  assert.equal(titleOnlyFail.status, 'fail');
  assert.equal(titleOnlyFail.cause, 'place');
  assert.deepEqual(titleOnlyFail.countries, ['GB']);

  const passRows = [
    ['Remote', 'Flutter Dart mobile engineer.'],
    ['Singapore', 'Our office is based in Singapore.'],
    ['Worldwide', 'We do not sponsor visas.'],
    ['Remote - Worldwide', 'You must be legally authorized to work.'],
    ['Remote', 'Work from anywhere in the world. We do not sponsor visas.'],
    ['Vietnam', 'We do not sponsor visas.'],
    ['Ho Chi Minh City, Vietnam', 'Visa sponsorship is available for foreign engineers.'],
    ['Ho Chi Minh City, Vietnam', 'You must have a valid work permit.'],
    ['Remote', 'Must be based in Singapore or Vietnam.'],
    ['Remote', 'You must have the right to work in Vietnam. We do not sponsor visas.'],
    ['Remote', 'Must be based in APAC.'],
    ['Remote', 'Must be located in Southeast Asia'],
    ['Remote', 'You must have the right to work in your country of residence. No visa sponsorship.'],
    ['Remote', 'You do not need the right to work in the UK.'],
    ['Remote', 'Right to work in the UK is a plus.'],
    ['Remote', 'Preferably based in Singapore'],
    ['Remote', 'Must be based in a US time zone'],
    ['Remote', 'We hire regardless of citizenship, visa status or national origin.'],
    ['Remote', 'Eligible to work from home two days a week.'],
    ['Remote', 'You must have 5 years of experience, and our team is based in Singapore.'],
    ['Remote', 'We build banking apps serving US citizens.'],
    ['Remote', 'Health insurance (US only)'],
    ['Remote', 'You must work with us in a fast-paced IT team.'],
    ['Remote', 'Proud sponsor of community events.'],
    ['Remote', 'Không yêu cầu sinh sống tại Singapore.'],
    ['Remote', 'Ưu tiên ứng viên đang sống tại Singapore'],
    ['Hà Nội, Việt Nam', 'Phải làm việc tại văn phòng.'],
    ['Remote', 'Phải sinh sống tại Việt Nam.'],
    ['Remote', 'Company sponsors your visa card fees.'],
    ['Remote', 'Annual company trip, travel visa support for trips to Thailand.'],
    ['Remote', 'Hỗ trợ thanh toán visa và napas'],
    ['Remote', 'Phải có passport còn hạn'],
    ['Remote', 'Must have a valid driver license and passport.'],
    ['Remote', 'Must have experience with the Apple Pay and residents portal.'],
    ['Singapore', 'Contractors in Vietnam are welcome. No visa sponsorship.'],
    ['Remote', 'You must have the right to work in the country you reside in.'],
    ['Remote', 'You must have the right to work in the country you live in.'],
    ['Remote', 'You must have the right to work in the country you are based in.'],
    ['Remote', 'Must be based where you are located.'],
    ['Remote', 'You must have the right to work in your country.'],
    ['Remote', 'This role does not require visa sponsorship as it is fully remote for contractors worldwide.'],
    ['Remote', 'We have offices in Singapore and Vietnam and you must be located in one of these countries.'],
    ['Remote', 'You must be comfortable working in the US market.'],
    ['Ho Chi Minh City, Vietnam', 'Must be able to travel to Singapore. Company supports visa.'],
    ['Remote', 'We welcome applicants from any country. No visa sponsorship is provided.'],
    ['Remote', 'Must overlap 4 hours with US working hours'],
    ['Remote', 'Visa, Mastercard and PayPal integration required.'],
    ['Remote', 'Phải có kinh nghiệm thanh toán visa, mastercard'],
    ['Remote', 'Benefits: 401k for US employees only.'],
    ['Remote', 'Must have worked in Singapore startups before.'],
    ['Remote', 'Phải làm việc tại nhà 100%.'],
    ['Remote', 'Phải có kinh nghiệm làm việc với khách hàng Nhật Bản.'],
    ['Remote', 'Yêu cầu tiếng Nhật N3, có cơ hội làm việc tại Nhật Bản.'],
    ['Remote', 'You must live in a place with stable internet.'],
    ['Remote', 'We are hiring only senior engineers for our Singapore office team.'],
    ['Remote', 'You must be in daily contact with the Singapore team.'],
    ['Remote', 'Must be in good standing with our UK partners.'],
    ['Remote', 'Phải ở lại văn phòng khi cần.'],
    ['Remote', 'You must be able to work legally and ethically.'],
    ['Remote', 'We are only able to hire senior engineers; our main client is in Japan.'],
    ['Remote', 'We are open to remote candidates from Vietnam. We cannot sponsor visas.'],
    ['Remote', 'We are hiring talented engineers from Vietnam and the Philippines. No visa sponsorship.'],
    ['Remote', 'We are looking for experienced developers based in Singapore.'],
    ['Ho Chi Minh City, Vietnam', 'Company will sponsor Employment Pass for the right candidate.'],
    ['Remote', 'Our team is based in Singapore (Flutter experience is required).'],
    ['United Kingdom', 'Location: Fully remote - applications welcome worldwide. No UK residency required.'],
    ['Remote', 'No UK residency required.'],
    ['Remote', 'UK right to work not required.'],
    ['Remote', 'No visa needed.'],
    ['Remote', 'No UK work visa required.'],
    ['Remote', 'No US residency required.'],
    ['Remote', 'US right to work not required.'],
    ['Remote', 'No visa sponsorship needed.'],
    ['United Kingdom', 'Applications welcome worldwide. No visa sponsorship.'],
    ['United Kingdom', 'Open to candidates anywhere. No visa sponsorship.'],
  ];

  for (const [location, description] of passRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'pass', `expected pass for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const unknownRows = [
    ['Remote', 'We do not sponsor visas.'],
    ['Singapore', 'We are unable to provide visa sponsorship.'],
    ['Remote - APAC', 'We do not sponsor visas.'],
    ['Remote', 'Visa sponsorship is available.'],
    ['Remote', 'If you require visa sponsorship, let us know.'],
    ['Remote', 'You must have a valid work permit.'],
    ['Remote', 'You must have the right to work in the country of employment.'],
    ['Remote', 'Must be based in Leeds.'],
    ['Remote', 'Do you have the right to work in the UK?'],
    ['Remote', 'If you are in the US, you must be authorized to work in the US.'],
    ['Remote', 'Must be based in Singapore or willing to relocate.'],
    ['Vietnam', 'Must be based in Singapore.'],
    ['Remote', 'Open to candidates worldwide. You must be based in the UK.'],
    ['Remote', 'Công ty không hỗ trợ visa.'],
    ['Remote', 'Công ty hỗ trợ xin giấy phép lao động.'],
    ['Remote', 'Must be based in a country where we have an entity.'],
    ['Remote', 'Must be based in one of the countries where we operate.'],
    ['Remote', 'Must be located in countries where we operate.'],
    ['Remote', 'Applicants requiring sponsorship will not be considered.'],
    ['Remote', 'Applicants must not require sponsorship.'],
    ['Remote', 'Must be based in the EU or a similar timezone.'],
    ['Remote', 'We will help you get the right to work in Japan.'],
    ['Remote', 'Visa sponsorship: No'],
    ['Germany', 'We offer visa support and relocation.'],
    ['Remote', 'We are open to remote candidates from Indonesia. We cannot sponsor visas.'],
    ['Singapore', 'Company will sponsor Employment Pass for the right candidate.'],
    ['Germany', 'We can sponsor an EU Blue Card.'],
    ['United Kingdom', 'No visa sponsorship.'],
    ['United Kingdom', 'Applications are not welcome worldwide. No visa sponsorship.'],
    ['United Kingdom', 'Not open to candidates anywhere. No visa sponsorship.'],
    ['United Kingdom', 'Open to candidates anywhere in the UK. No visa sponsorship.'],
    ['United Kingdom', 'Applications welcome anywhere in Europe. No visa sponsorship.'],
    ['United Kingdom', 'Applications welcome worldwide. Must be based in the UK.'],
    ['United Kingdom', 'Open to candidates anywhere. You must have the right to work in the UK.'],
    ['Remote', 'Applications welcome worldwide. Requires visa sponsorship.'],
  ];

  for (const [location, description] of unknownRows) {
    const res = evaluateWorkRights({ job: { title: 'Flutter Developer', location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'unknown', `expected unknown for ${location} | ${description}, got ${JSON.stringify(res)}`);
  }

  const euText = 'You must have the right to work in the EU. We do not sponsor visas.';
  assert.equal(evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: euText, allowedCountries: ['DE'] }).status, 'pass');
  assert.equal(evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: euText, allowedCountries: ['GB'] }).status, 'fail');
  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'Must be legally authorized to work in the US, UK, or Canada', allowedCountries: ['US'] }).status,
    'pass',
  );

  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'Role overview.\r\nMust be based in Singapore.\r\n', allowedCountries: ['VN'] }).status,
    'fail',
  );
  assert.equal(
    evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: 'MUST BE AUTHORIZED TO WORK IN THE US', allowedCountries: ['VN'] }).status,
    'fail',
  );

  const big = 'Flutter Dart mobile engineer building apps. '.repeat(5000);
  assert.ok(big.length >= 200000);
  const start = Date.now();
  const bigRes = evaluateWorkRights({ job: { title: 'Dev', location: 'Remote' }, description: big, allowedCountries: ['VN'] });
  const elapsed = Date.now() - start;
  assert.equal(bigRes.status, 'pass');
  assert.ok(elapsed < 2000, `200k char evaluation took ${elapsed}ms`);

  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', 'VN'), true);
  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', 'SG'), false);
  assert.equal(requiresWorkElsewhere('', 'VN'), false);
  assert.equal(requiresWorkElsewhere('Must be based in Singapore.', ''), false);
  assert.ok(findWorkRightStatements('You must have the right to work in the UK.').some((s) => s.kind === 'place' && s.strong && s.countries.includes('GB')));

  const ehgDesc = 'Location: Fully remote - applications welcome worldwide. No UK residency required.';
  const ehgRes = evaluateWorkRights({
    job: { title: 'Part-Time Mobile App Developer (Flutter)', location: 'United Kingdom' },
    description: ehgDesc,
    allowedCountries: ['VN'],
  });
  assert.equal(ehgRes.status, 'pass');
  assert.equal(findWorkRightStatements(ehgDesc).some((s) => s.kind === 'place'), false);
  assert.equal(requiresWorkElsewhere(ehgDesc, 'VN'), false);

  const foreignRefused = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'United Kingdom' },
    description: 'No visa sponsorship.',
    allowedCountries: ['VN'],
  });
  assert.equal(foreignRefused.status, 'unknown');
  assert.equal(foreignRefused.cause, 'sponsorship-refused');

  const bareNeedsSponsor = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'Remote' },
    description: 'Requires visa sponsorship.',
    allowedCountries: ['VN'],
  });
  assert.equal(bareNeedsSponsor.status, 'fail');
  assert.equal(bareNeedsSponsor.cause, 'needs-sponsorship');

  const adjacentWaiverAndReq = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'Remote' },
    description: 'No UK residency required, but must have the right to work in Singapore.',
    allowedCountries: ['VN'],
  });
  assert.equal(adjacentWaiverAndReq.status, 'fail');
  assert.equal(adjacentWaiverAndReq.cause, 'place');
  assert.deepEqual(adjacentWaiverAndReq.countries, ['SG']);

  const ukConflict1 = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'United Kingdom' },
    description: 'Applications welcome worldwide. Must be based in the UK.',
    allowedCountries: ['VN'],
  });
  assert.equal(ukConflict1.status, 'unknown');
  assert.equal(ukConflict1.cause, 'conflict');
  assert.deepEqual(ukConflict1.countries, ['GB']);

  const ukConflict2 = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'United Kingdom' },
    description: 'Open to candidates anywhere. You must have the right to work in the UK.',
    allowedCountries: ['VN'],
  });
  assert.equal(ukConflict2.status, 'unknown');
  assert.equal(ukConflict2.cause, 'conflict');
  assert.deepEqual(ukConflict2.countries, ['GB']);

  assert.equal(
    evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'Remote' },
      description: 'Does this role require visa sponsorship?',
      allowedCountries: ['VN'],
    }).cause,
    'sponsorship-mentioned',
  );
  assert.equal(
    evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'Remote' },
      description: 'If this role requires visa sponsorship, let us know.',
      allowedCountries: ['VN'],
    }).cause,
    'sponsorship-mentioned',
  );

  const worldwideWaiverSponsorConflict = evaluateWorkRights({
    job: { title: 'Flutter Developer', location: 'United Kingdom' },
    description: 'Applications welcome worldwide. No UK residency required, but this role requires visa sponsorship.',
    allowedCountries: ['VN'],
  });
  assert.equal(worldwideWaiverSponsorConflict.status, 'unknown');
  assert.equal(worldwideWaiverSponsorConflict.cause, 'conflict');

  for (const desc of [
    'No UK residency required, but this role requires visa sponsorship.',
    'This role requires visa sponsorship but no UK residency required.',
    'No UK residency required but requires visa sponsorship.',
  ]) {
    const res = evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'United Kingdom' },
      description: desc,
      allowedCountries: ['VN'],
    });
    assert.equal(res.status, 'fail', `expected fail for ${desc}, got ${JSON.stringify(res)}`);
    assert.equal(res.cause, 'needs-sponsorship', `expected needs-sponsorship for ${desc}, got ${JSON.stringify(res)}`);
  }

  for (const desc of [
    'No UK residency required, but we do not sponsor visas.',
    'We do not provide work permit and visa sponsorship.',
    'We do not offer visa, work permit, or H-1B sponsorship.',
  ]) {
    const res = evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'United Kingdom' },
      description: desc,
      allowedCountries: ['VN'],
    });
    assert.equal(res.status, 'unknown', `expected unknown for ${desc}, got ${JSON.stringify(res)}`);
    assert.equal(res.cause, 'sponsorship-refused', `expected sponsorship-refused for ${desc}, got ${JSON.stringify(res)}`);
  }

  assert.equal(
    evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'United Kingdom' },
      description: 'No UK residency required, and no visa sponsorship needed.',
      allowedCountries: ['VN'],
    }).status,
    'pass',
  );
  assert.equal(
    evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'United Kingdom' },
      description: 'If you require visa sponsorship, no UK residency is required.',
      allowedCountries: ['VN'],
    }).cause,
    'sponsorship-mentioned',
  );
  assert.equal(
    evaluateWorkRights({
      job: { title: 'Flutter Developer', location: 'United Kingdom' },
      description: 'Does this role require visa sponsorship, or is no UK residency required?',
      allowedCountries: ['VN'],
    }).cause,
    'sponsorship-mentioned',
  );
});

test('B. evaluateWorkRightLimit produces exact fail and unknown reasons', () => {
  const profile = { search: { workRightCountries: ['VN'] } };

  const ukFail = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'You must have the right to work in the UK.',
  });
  assert.equal(ukFail.status, 'fail');
  assert.equal(
    ukFail.reason,
    'This job is only for people who can already work or live in United Kingdom, and the search profile says you can work in Vietnam without visa sponsorship.',
  );

  const sponsorFail = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'This role requires visa sponsorship.',
  });
  assert.equal(sponsorFail.status, 'fail');
  assert.equal(
    sponsorFail.reason,
    'This job says the applicant needs visa sponsorship, and the search profile skips jobs that need it.',
  );

  const unknownRefused = evaluateWorkRightLimit({
    job: { title: 'Flutter Developer', location: 'Remote' },
    profile,
    description: 'We do not sponsor visas.',
  });
  assert.equal(unknownRefused.status, 'unknown');
  assert.equal(
    unknownRefused.reason,
    'This job says it does not sponsor visas, and cv-apply cannot tell whether people in Vietnam can apply; check it with the user.',
  );

  const ehgPass = evaluateWorkRightLimit({
    job: { title: 'Part-Time Mobile App Developer (Flutter)', location: 'United Kingdom' },
    profile,
    description: 'Location: Fully remote - applications welcome worldwide. No UK residency required.',
  });
  assert.equal(ehgPass.status, 'pass');
  assert.equal(ehgPass.reason, null);
});

test('C. setting normalization, evaluateFirmLimits without setting, and CLI round trip', (t) => {
  const home = makeHome(t);
  const job = { title: 'Dev', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' };
  const ukDesc = 'You must have the right to work in the UK.';

  const baseEval = evaluateFirmLimits({
    job,
    profile: { search: { workTypes: ['remote'], postedWithin: 'week' } },
    description: ukDesc,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(baseEval.checks.workRights.status, 'not-set');
  assert.equal(baseEval.checks.workRights.firm, false);
  assert.equal(baseEval.ok, true);
  assert.equal(baseEval.hasFailure, false);
  assert.equal(baseEval.hasUnknown, false);

  const doc = { schemaVersion: 1, profiles: [] };
  const baseInput = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    search: { keywords: ['Flutter'], locations: ['Vietnam'], workTypes: ['remote'] },
  };
  const saved = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: ['Vietnam', 'DE'] } }, NOW);
  assert.deepEqual(saved.search.workRightCountries, ['DE', 'VN']);

  for (const offVal of [undefined, null, []]) {
    const p = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: offVal } }, NOW);
    assert.equal(Object.hasOwn(p.search, 'workRightCountries'), false);
  }

  const eu27 = [
    'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
    'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  ];
  const saved27 = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: eu27 } }, NOW);
  assert.equal(saved27.search.workRightCountries.length, 27);

  assert.throws(() => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: ['Atlantis'] } }, NOW), UserError);
  assert.throws(() => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, workRightCountries: 'VN' } }, NOW), UserError);

  const cliPayload = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    tags: TAGS,
    search: {
      keywords: ['Flutter'],
      locations: ['Vietnam'],
      workTypes: ['remote'],
      workRightCountries: ['Vietnam', 'DE'],
    },
  };
  const upRes = runCli(home, ['profile', 'upsert'], JSON.stringify(cliPayload));
  assert.equal(upRes.status, 0, upRes.stderr);
  const listRes = runCli(home, ['profile', 'list']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listed = JSON.parse(listRes.stdout).find((p) => p.id === 'mobile');
  assert.deepEqual(listed.search.workRightCountries, ['DE', 'VN']);
});

test('D. stages enforce workRightCountries across shortlist, report, prepareApply, beginSubmit, handoff, selectJobs, inbox, cv decide, and listJobs', async (t) => {
  const home = setupProfileWorld(t);

  // Use real decideCvForJob for shortlist cases so unverified must-have path is exercised
  seedJob(home, { id: 'greenhouse:6011', location: 'Remote', countryRule: 'unconfirmed' }, {
    description: 'Flutter Dart mobile engineer. You must have the right to work in the UK.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6012', location: 'Remote' }, {
    description: 'Flutter Dart mobile engineer. Must be based in Singapore.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6013', location: 'Remote' }, {
    description: 'Flutter Dart mobile engineer. We do not sponsor visas.',
    withDecision: false,
  });
  seedJob(home, { id: 'greenhouse:6014', location: 'Ho Chi Minh City, Vietnam' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps.',
    withDecision: false,
  });

  for (const id of ['greenhouse:6011', 'greenhouse:6012', 'greenhouse:6013', 'greenhouse:6014']) {
    decideCvForJob(home, { jobTags: TAGS }, { jobId: id, now: NOW });
  }
  const jobsAfterDecide = readDocument(home, 'jobs').jobs;
  assert.equal(jobsAfterDecide['greenhouse:6012'].cvDecision.needsReview, true);

  const reportBefore = reportAutopilot(home, { now: NOW, timeZone: TZ });
  const reviewIdsBefore = reportBefore.needsYou.review.map((r) => r.jobId);
  assert.equal(reviewIdsBefore.includes('greenhouse:6011'), false);
  assert.equal(reviewIdsBefore.includes('greenhouse:6012'), false);

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:6014']);
  const ex6011 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6011');
  const ex6012 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6012');
  assert.equal(ex6011.reason, 'firm-limits');
  assert.match(ex6011.detail, /United Kingdom/);
  assert.equal(ex6012.reason, 'firm-limits');
  assert.match(ex6012.detail, /Singapore/);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6011' || r.jobId === 'greenhouse:6012'), false);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6013'), true);

  // prepareApply assisted vs unattended
  seedJob(home, { id: 'greenhouse:6021', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'You must have the right to work in the UK.',
  });
  seedJob(home, { id: 'greenhouse:6022', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'We do not sponsor visas.',
  });
  seedJob(home, { id: 'greenhouse:6023', location: 'Remote', status: 'potential', selectedProfileId: 'mobile' }, {
    description: 'Flutter Dart mobile engineer.',
  });
  for (const id of ['greenhouse:6021', 'greenhouse:6022', 'greenhouse:6023']) {
    seedCleanGreenhouseForm(home, id);
  }

  const assistedFail = prepareApply(home, 'greenhouse:6021', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedFail.ready, false);
  assert.equal(gateOf(assistedFail, 'firm-limits').ok, false);

  const assistedUnknown = prepareApply(home, 'greenhouse:6022', { unattended: false, now: NOW, timeZone: TZ });
  assert.equal(assistedUnknown.ready, true);
  assert.ok(assistedUnknown.firmLimits.warnings.some((w) => w.startsWith('Check with the user: ') && w.includes('does not sponsor visas')));

  const autoUnknown = prepareApply(home, 'greenhouse:6022', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(autoUnknown.ready, false);
  assert.equal(gateOf(autoUnknown, 'unattended').ok, false);

  // beginSubmit refuses when description changes to UK-only after prepareApply
  const readyPlan = prepareApply(home, 'greenhouse:6023', { now: NOW, timeZone: TZ });
  assert.equal(readyPlan.ready, true);
  withLock(home, () => acquireApplyLock(home, 'greenhouse:6023', NOW));
  const issued = issueToken(home, { jobId: 'greenhouse:6023', planSha256: readyPlan.planSha256, screenSha256: SCREEN_SHA, screenshots: 2, now: NOW });
  const job6023 = readDocument(home, 'jobs').jobs['greenhouse:6023'];
  writeJobDescription(home, job6023, 'You must have the right to work in the UK.', { source: 'board-api', now: NOW });
  assert.throws(
    () => beginSubmit(home, { jobId: 'greenhouse:6023', token: issued.token, planSha256: readyPlan.planSha256, screenSha256: SCREEN_SHA, account: LIVE_ACCOUNT, now: NOW, timeZone: TZ }),
    (err) => err instanceof UserError && /United Kingdom/.test(err.message),
  );
  withLock(home, () => releaseApplyLock(home, 'greenhouse:6023'));

  // prepareHandoff
  const handoffUnknown = await prepareHandoff(home, 'greenhouse:6022', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(handoffUnknown.ready, true);
  assert.equal(handoffUnknown.warnings.filter((w) => w.includes('does not sponsor visas')).length, 1);

  const handoffFail = await prepareHandoff(home, 'greenhouse:6021', { profileId: 'mobile', now: NOW, timeZone: TZ });
  assert.equal(handoffFail.ready, false);
  assert.equal(gateOf(handoffFail, 'firm-limits').ok, false);

  const handoffOverride = await prepareHandoff(home, 'greenhouse:6021', { profileId: 'mobile', allowFirmLimits: true, now: NOW, timeZone: TZ });
  assert.equal(handoffOverride.ready, true);

  // selectJobs
  seedJob(home, { id: 'greenhouse:6031', location: 'Remote' }, { description: 'You must have the right to work in the UK.' });
  seedJob(home, { id: 'greenhouse:6032', location: 'Remote' }, { description: 'We do not sponsor visas.' });
  assert.throws(
    () => selectJobs(home, ['greenhouse:6031'], 'mobile', { now: NOW }),
    (err) => err instanceof UserError && err.message.includes('United Kingdom'),
  );
  const selectedUnknown = selectJobs(home, ['greenhouse:6032'], 'mobile', { now: NOW });
  assert.deepEqual(selectedUnknown.selected.map((s) => s.id), ['greenhouse:6032']);

  // planInboxPush
  updateDocument(home, 'config', (config) => {
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
  });
  const inboxPlan = planInboxPush(home, { account: LIVE_ACCOUNT, now: NOW });
  const skippedById = new Map(inboxPlan.skippedJobs.map((s) => [s.jobId, s]));
  assert.equal(skippedById.get('greenhouse:6031')?.reason, 'outside-search-rules');
  assert.equal(inboxPlan.calls.some((c) => c.jobId === 'greenhouse:6032'), true);

  // decideCvForJob
  const decFail = decideCvForJob(home, { jobTags: TAGS }, { jobId: 'greenhouse:6031', now: NOW });
  assert.equal(decFail.searchRules.ok, false);
  assert.match(decFail.searchRules.reason, /United Kingdom/);

  // listJobs
  const listed = listJobs(home);
  const byId = new Map(listed.jobs.map((j) => [j.id, j]));
  assert.match(byId.get('greenhouse:6031').skipReason, /United Kingdom/);
  assert.equal(Object.hasOwn(byId.get('greenhouse:6032'), 'skipReason'), false);
});

test('E. saved work-authorisation and sponsorship answers never cross countries', (t) => {
  const home = makeHome(t);
  setStandardAnswer(home, { topic: 'work-authorisation', value: 'Yes', country: 'VN' }, { now: NOW });
  setStandardAnswer(home, { topic: 'sponsorship', value: 'No', country: 'VN' }, { now: NOW });

  const authLabel = 'Are you legally authorized to work in the country for which you are applying?';
  const sponsorLabel = 'Will you now or in the future require sponsorship for employment visa status?';
  const ukAuthLabel = 'Are you legally authorized to work in the United Kingdom?';

  const makeFields = (labels) => labels.map((label) => ({
    questionId: questionIdFor(label),
    fieldKey: questionIdFor(label),
    label,
    description: '',
    required: true,
    kind: 'yes-no',
    multiline: false,
    options: ['Yes', 'No'],
    block: null,
  }));

  const addAndSave = (id, location, description, labels = [authLabel, sponsorLabel]) => {
    seedJob(home, { id, location }, { description, withDecision: false });
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields(labels),
      standard: [],
      onScreenOnly: [],
    });
    return resolveForm(home, id);
  };

  for (const [id, loc, desc] of [
    ['greenhouse:7001', 'Singapore, Vietnam', 'Flutter engineer.'],
    ['greenhouse:7002', 'Singapore', 'Flutter engineer.'],
    ['greenhouse:7003', 'Remote', 'Flutter engineer.'],
    ['greenhouse:7004', 'Vietnam', 'Must have the right to work in Singapore.'],
  ]) {
    const res = addAndSave(id, loc, desc);
    assert.equal(res.questions[0].answer.state, 'ask', `${id} auth`);
    assert.equal(res.questions[1].answer.state, 'ask', `${id} sponsor`);
  }

  const vnPlain = addAndSave('greenhouse:7005', 'Ho Chi Minh City, Vietnam', 'Flutter engineer.', [authLabel, sponsorLabel, ukAuthLabel]);
  assert.equal(vnPlain.questions[0].answer.state, 'saved');
  assert.equal(vnPlain.questions[0].answer.value, 'Yes');
  assert.equal(vnPlain.questions[1].answer.state, 'saved');
  assert.equal(vnPlain.questions[1].answer.value, 'No');
  assert.equal(vnPlain.questions[2].answer.state, 'ask');

  // Region-scoped per-question answer reuse isolation
  const bankLabel = 'Do you hold permanent work authorization here?';
  seedJob(home, { id: 'greenhouse:7010', location: 'Vietnam' }, { description: 'Plain Vietnam job 1.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7011', location: 'Vietnam' }, { description: 'Plain Vietnam job 2.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7012', location: 'Vietnam' }, { description: 'Must be based in Singapore.', withDecision: false });

  for (const id of ['greenhouse:7010', 'greenhouse:7011', 'greenhouse:7012']) {
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields([bankLabel]),
      standard: [],
      onScreenOnly: [],
    });
  }

  const qId = questionIdFor(bankLabel);
  answerQuestion(home, { jobId: 'greenhouse:7010', questionId: qId, value: 'Yes', scope: 'region' }, { now: NOW });
  assert.equal(resolveForm(home, 'greenhouse:7011').questions[0].answer.state, 'saved');
  assert.equal(resolveForm(home, 'greenhouse:7012').questions[0].answer.state, 'ask');

  const bankLabel2 = 'Are you legally authorized to work without restrictions?';
  const qId2 = questionIdFor(bankLabel2);
  seedJob(home, { id: 'greenhouse:7013', location: 'Vietnam' }, { description: 'Must be based in Singapore.', withDecision: false });
  seedJob(home, { id: 'greenhouse:7014', location: 'Vietnam' }, { description: 'Plain Vietnam job.', withDecision: false });
  for (const id of ['greenhouse:7013', 'greenhouse:7014']) {
    saveForm(home, id, {
      source: 'greenhouse',
      formUrl: null,
      readFrom: null,
      fetchedAt: NOW,
      fields: makeFields([bankLabel2]),
      standard: [],
      onScreenOnly: [],
    });
  }
  answerQuestion(home, { jobId: 'greenhouse:7013', questionId: qId2, value: 'Yes', scope: 'region' }, { now: NOW });
  assert.equal(resolveForm(home, 'greenhouse:7014').questions[0].answer.state, 'ask');
});

test('F. evaluatePresence and evaluateFirmLimits handle based, visit, timezone, city, and duplicate suppression', (t) => {
  const ownCountries = ['VN'];
  const applicantLocation = 'Ho Chi Minh City, Vietnam';

  const intermediaDesc = 'While primarily remote, this role requires occasional visits to the Bristol office or London.';
  const jobgetherDesc = 'Our partner is looking for a Full Stack Engineer based in United Kingdom';

  const intermediaRes = evaluatePresence({
    job: { location: 'United Kingdom', workType: 'remote' },
    description: intermediaDesc,
    ownCountries,
    applicantLocation,
  });
  assert.equal(intermediaRes.status, 'fail');
  assert.equal(intermediaRes.cause, 'visit');
  assert.deepEqual(intermediaRes.countries, ['GB']);

  const jobgetherRes = evaluatePresence({
    job: { location: 'United Kingdom', workType: 'remote' },
    description: jobgetherDesc,
    ownCountries,
    applicantLocation,
  });
  assert.equal(jobgetherRes.status, 'unknown');
  assert.equal(jobgetherRes.cause, 'based');
  assert.deepEqual(jobgetherRes.countries, ['GB']);

  const unknownCases = [
    ['Must be based in Hanoi.', 'Vietnam', 'based'],
    ['You will be required to visit our Hanoi office monthly.', 'Vietnam', 'visit', 'fail'],
    ['Must overlap 4 hours with EST.', 'Remote', 'timezone'],
    ['We are hiring a UK-based engineer.', 'United Kingdom', 'based'],
    ['Occasional visits to the office are required.', 'United Kingdom', 'visit'],
  ];
  for (const [description, location, expectedCause, expectedStatus = 'unknown'] of unknownCases) {
    const res = evaluatePresence({
      job: { location, workType: 'remote' },
      description,
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, expectedStatus, description);
    assert.equal(res.cause, expectedCause, description);
  }

  const passCases = [
    ['Location: Fully remote - applications welcome worldwide. No UK residency required.', 'United Kingdom'],
    ['This role is remote, based in Vietnam.', 'Vietnam'],
    ['You will visit our Ho Chi Minh City office monthly.', 'Vietnam'],
    ['Must work in APAC time zones.', 'Remote'],
    ['We are a fintech based in London, hiring remote engineers worldwide.', 'Remote'],
    ['We have offices in London, Berlin and Singapore.', 'Remote'],
    ['London-based team members visit the office monthly; everyone else is fully remote.', 'Remote'],
    ['Our office is based in Singapore.', 'Remote'],
    ['Occasional travel for our annual team retreat.', 'Remote'],
    ['No office visits required.', 'Remote'],
    ['Occasional visits to the office are required.', 'Ho Chi Minh City, Vietnam'],
  ];
  for (const [description, location] of passCases) {
    const res = evaluatePresence({
      job: { location, workType: 'remote' },
      description,
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, 'pass', description);
  }

  assert.equal(
    evaluatePresence({
      job: { location: 'United Kingdom', workType: 'remote' },
      description: jobgetherDesc,
      ownCountries: [],
      applicantLocation: null,
    }).status,
    'pass',
  );
  assert.ok(findPresenceRequirements(jobgetherDesc).length > 0);

  const home = setupProfileWorld(t);
  const profile = readDocument(home, 'profiles').profiles[0];

  const jobgetherLimits = evaluateFirmLimits({
    job: { location: 'United Kingdom', workType: 'remote', postedAt: '2026-12-09' },
    profile,
    description: jobgetherDesc,
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(jobgetherLimits.checks.presence.status, 'unknown');
  assert.ok(
    jobgetherLimits.reviewWarnings.some((w) => w.startsWith('Check with the user: ') && w.includes('United Kingdom')),
  );

  const suppressedLimits = evaluateFirmLimits({
    job: { location: 'Remote', workType: 'remote', postedAt: '2026-12-09' },
    profile,
    description: 'Must be based in Singapore.',
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(suppressedLimits.checks.workRights.status, 'fail');
  assert.equal(suppressedLimits.checks.presence.observed.suppressedBy, 'workRights');
});

test('G. stages keep region-bound jobs out of autopilot shortlist and unattended sends into needsReview', (t) => {
  const home = setupProfileWorld(t);

  const intermediaDesc = 'While primarily remote, this role requires occasional visits to the Bristol office or London.';
  const jobgetherDesc = 'Our partner is looking for a Full Stack Engineer based in United Kingdom';
  const vietnamDesc = 'This role is remote, based in Vietnam. Flutter Dart mobile engineer building iOS and Android apps.';

  seedJob(home, { id: 'greenhouse:6041', location: 'United Kingdom', company: 'Intermedia' }, {
    description: intermediaDesc,
    withDecision: true,
  });
  seedJob(home, { id: 'greenhouse:6042', location: 'United Kingdom', company: 'Jobgether' }, {
    description: jobgetherDesc,
    withDecision: true,
  });
  seedJob(home, { id: 'greenhouse:6043', location: 'Vietnam', company: 'VietApp' }, {
    description: vietnamDesc,
    withDecision: true,
  });

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:6043']);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6041'), false);
  assert.equal(shortlist.needsReview.some((r) => r.jobId === 'greenhouse:6042'), true);

  const ex6041 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6041');
  const ex6042 = shortlist.excluded.find((e) => e.jobId === 'greenhouse:6042');
  assert.equal(ex6041.reason, 'firm-limits');
  assert.match(ex6041.detail, /United Kingdom/);
  assert.equal(ex6042.reason, 'needs-review');
  assert.match(ex6042.detail, /United Kingdom/);

  seedJob(home, { id: 'greenhouse:6044', location: 'United Kingdom', company: 'Intermedia', status: 'potential', selectedProfileId: 'mobile' }, {
    description: intermediaDesc,
    withDecision: true,
  });
  seedJob(home, { id: 'greenhouse:6045', location: 'United Kingdom', company: 'Jobgether', status: 'potential', selectedProfileId: 'mobile' }, {
    description: jobgetherDesc,
    withDecision: true,
  });
  seedCleanGreenhouseForm(home, 'greenhouse:6044');
  seedCleanGreenhouseForm(home, 'greenhouse:6045');

  const secondShortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.equal(secondShortlist.queueBreakdown.blocked, 2);

  const skippedPlan = prepareApply(home, 'greenhouse:6044', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(skippedPlan.ready, false);
  assert.equal(skippedPlan.firmLimits.checks.presence.status, 'fail');

  for (const id of ['greenhouse:6045']) {
    const autoPlan = prepareApply(home, id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(autoPlan.ready, false);
    assert.equal(gateOf(autoPlan, 'unattended').ok, false);
    assert.ok(gateOf(autoPlan, 'unattended').reason.startsWith('Unattended sending paused for review'));

    const assistedPlan = prepareApply(home, id, { unattended: false, now: NOW, timeZone: TZ });
    assert.equal(assistedPlan.ready, true);
    assert.ok(
      assistedPlan.firmLimits.warnings.some((w) => w.startsWith('Check with the user: ') && w.includes('United Kingdom')),
    );
  }
});

test('H. title markers, residence/based-in wording, client-country wording, alias-aware city matching, and autopilot integration', (t) => {
  const ownCountries = ['VN'];
  const applicantLocation = 'Ho Chi Minh, Vietnam';

  // 1. Title country / region / "X only" markers
  const mynTitleRes = evaluatePresence({
    job: { title: 'Senior AI Engineer - UK', location: 'Remote', workType: 'remote' },
    description: 'Working with consultancies across the United Kingdom on production AI systems.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(mynTitleRes.status, 'unknown');
  assert.equal(mynTitleRes.cause, 'title');
  assert.deepEqual(mynTitleRes.countries, ['GB']);

  const ukDottedRes = evaluatePresence({
    job: { title: 'Senior AI Engineer - U.K.', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(ukDottedRes.status, 'unknown');
  assert.equal(ukDottedRes.cause, 'title');
  assert.deepEqual(ukDottedRes.countries, ['GB']);

  const munichRes = evaluatePresence({
    job: { title: 'Senior Engineer - München', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(munichRes.status, 'unknown');
  assert.equal(munichRes.cause, 'title');
  assert.deepEqual(munichRes.countries, ['DE']);

  const ukOnlyRes = evaluatePresence({
    job: { title: 'Senior AI Engineer - UK only', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(ukOnlyRes.status, 'unknown');
  assert.equal(ukOnlyRes.cause, 'title');
  assert.deepEqual(ukOnlyRes.countries, ['GB']);

  const emeaRes = evaluatePresence({
    job: { title: 'Senior AI Engineer (EMEA)', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(emeaRes.status, 'unknown');
  assert.equal(emeaRes.cause, 'title');
  assert.deepEqual(emeaRes.regions, ['EMEA']);

  const apacPass = evaluatePresence({
    job: { title: 'Senior Forward Deployed Engineer, APAC', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(apacPass.status, 'pass');

  const neutralPass = evaluatePresence({
    job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote' },
    description: 'Build production AI services.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(neutralPass.status, 'pass');

  for (const title of ['EU Mixed Engineer', 'APAC Sales Operations Lead', 'Vietnam Market Analyst']) {
    const res = evaluatePresence({
      job: { title, location: 'Remote', workType: 'remote' },
      description: 'Build production services.',
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, 'pass', title);
  }

  const nycTitle = evaluatePresence({
    job: { title: 'Senior Engineer (New York City)', location: 'Remote', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(nycTitle.status, 'unknown');
  assert.equal(nycTitle.cause, 'title');
  assert.deepEqual(nycTitle.countries, ['US']);

  const hcmcCityTitle = evaluatePresence({
    job: { title: 'Senior Engineer (Ho Chi Minh City)', location: 'Vietnam', workType: 'remote' },
    description: 'Remote engineering role.',
    ownCountries,
    applicantLocation: 'Ho Chi Minh City, Vietnam',
  });
  assert.equal(hcmcCityTitle.status, 'pass');

  // 2. Description residence / based-in wording
  for (const desc of [
    'UK residence is required.',
    'Candidates must hold residence in the UK.',
    'We are hiring a UK-based Senior AI Engineer.',
  ]) {
    const res = evaluatePresence({
      job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote' },
      description: desc,
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, 'unknown', desc);
    assert.equal(res.cause, 'based', desc);
    assert.deepEqual(res.countries, ['GB'], desc);
  }

  for (const desc of [
    'No UK residence required.',
    'Based in London, we build fintech tools.',
  ]) {
    const res = evaluatePresence({
      job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote' },
      description: desc,
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, 'pass', desc);
  }

  // 3. Client-country wording
  for (const desc of [
    'Remote role working with consultancies across the United Kingdom.',
    'Remote role supporting our UK client.',
  ]) {
    const res = evaluatePresence({
      job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote' },
      description: desc,
      ownCountries,
      applicantLocation,
    });
    assert.equal(res.status, 'unknown', desc);
    assert.equal(res.cause, 'client', desc);
    assert.deepEqual(res.countries, ['GB'], desc);
  }

  const globalClientPass = evaluatePresence({
    job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote' },
    description: 'Serving global clients in London and New York.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(globalClientPass.status, 'pass');

  // 4. Alias-aware city matching
  assert.equal(
    evaluatePresence({
      job: { title: 'Senior Flutter Engineer - HCMC', location: 'Vietnam', workType: 'remote' },
      description: 'Remote role.',
      ownCountries,
      applicantLocation,
    }).status,
    'pass',
  );
  assert.equal(
    evaluatePresence({
      job: { title: 'Senior Flutter Engineer', location: 'Vietnam', workType: 'remote' },
      description: 'Must be based in HCMC.',
      ownCountries,
      applicantLocation,
    }).status,
    'pass',
  );
  assert.equal(
    evaluatePresence({
      job: { title: 'Senior Flutter Engineer [HCM/Hanoi]', location: 'Vietnam', workType: 'remote' },
      description: 'Remote role.',
      ownCountries,
      applicantLocation,
    }).status,
    'pass',
  );
  const hanoiHeld = evaluatePresence({
    job: { title: 'Senior Flutter Engineer - Hanoi', location: 'Vietnam', workType: 'remote' },
    description: 'Remote role.',
    ownCountries,
    applicantLocation,
  });
  assert.equal(hanoiHeld.status, 'unknown');
  assert.equal(hanoiHeld.cause, 'title');
  assert.deepEqual(hanoiHeld.countries, ['VN']);

  // 5. Firm limits & autopilot integration (shortlistAutopilot + previewAutopilot)
  const home = setupProfileWorld(t);
  const profile = readDocument(home, 'profiles').profiles[0];

  const mynLimits = evaluateFirmLimits({
    job: { title: 'Senior AI Engineer - UK', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' },
    profile,
    description: 'Flutter Dart mobile engineer working with consultancies across the United Kingdom.',
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(mynLimits.hasFailure, false);
  assert.equal(mynLimits.checks.presence.status, 'unknown');
  assert.equal(mynLimits.checks.presence.observed.cause, 'title');
  assert.ok(mynLimits.reviewWarnings.some((w) => w.includes('This job title names United Kingdom')));

  const clientLimits = evaluateFirmLimits({
    job: { title: 'Senior AI Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' },
    profile,
    description: 'Flutter Dart mobile engineer supporting our UK client.',
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(clientLimits.hasFailure, false);
  assert.equal(clientLimits.checks.presence.status, 'unknown');
  assert.equal(clientLimits.checks.presence.observed.cause, 'client');
  assert.ok(clientLimits.reviewWarnings.some((w) => w.includes('This job mentions clients or partners in United Kingdom')));

  seedJob(home, {
    id: 'greenhouse:6201',
    title: 'Senior AI Engineer - UK',
    location: 'Remote',
    workType: 'remote',
    company: 'Myn',
  }, {
    description: 'Flutter Dart mobile engineer working with consultancies across the United Kingdom.',
    withDecision: true,
  });
  seedJob(home, {
    id: 'greenhouse:6202',
    title: 'Senior AI Engineer',
    location: 'Remote',
    workType: 'remote',
    company: 'ClientCo',
  }, {
    description: 'Flutter Dart mobile engineer supporting our UK client.',
    withDecision: true,
  });
  seedJob(home, {
    id: 'greenhouse:6203',
    title: 'Senior Flutter Engineer [HCM/Hanoi]',
    location: 'Vietnam',
    workType: 'remote',
    company: 'VietCo',
  }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps.',
    withDecision: true,
  });

  const preview = previewAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });

  assert.deepEqual(preview.wouldAttempt.map((j) => j.jobId), ['greenhouse:6203']);
  assert.deepEqual(shortlist.selected.map((j) => j.jobId), ['greenhouse:6203']);
  assert.deepEqual(preview.heldForReview.map((j) => j.jobId).sort(), ['greenhouse:6201', 'greenhouse:6202']);
  assert.deepEqual(shortlist.needsReview.map((j) => j.jobId).sort(), ['greenhouse:6201', 'greenhouse:6202']);
  assert.equal(preview.excluded.some((e) => e.jobId === 'greenhouse:6201' && e.reason !== 'needs-review'), false);
  assert.equal(shortlist.excluded.find((e) => e.jobId === 'greenhouse:6201').reason, 'needs-review');
  assert.equal(shortlist.excluded.find((e) => e.jobId === 'greenhouse:6202').reason, 'needs-review');
});

test('I. acceptedTimezones validation, CLI round trip, presence matching, and unattended gating', (t) => {
  const home = setupProfileWorld(t);
  const doc = { schemaVersion: 1, profiles: [] };
  const baseInput = {
    id: 'mobile',
    name: 'Mobile',
    description: 'Flutter roles',
    cvId: 'cv-mobile',
    cvTitle: 'Mobile CV',
    search: { keywords: ['Flutter'], locations: ['Vietnam'], workTypes: ['remote'], workRightCountries: ['VN'] },
  };

  const normalized = upsertProfile(doc, {
    ...baseInput,
    search: {
      ...baseInput.search,
      acceptedTimezones: ['Australia', 'au', 'North America', 'north_america', 'Southeast Asia', 'apac', ' APAC '],
    },
  }, NOW);
  assert.deepEqual(normalized.search.acceptedTimezones, ['APAC', 'AU', 'NORTH_AMERICA', 'SEA']);

  const resaved = upsertProfile(doc, {
    ...baseInput,
    search: { ...baseInput.search, acceptedTimezones: normalized.search.acceptedTimezones },
  }, NOW);
  assert.deepEqual(resaved.search.acceptedTimezones, ['APAC', 'AU', 'NORTH_AMERICA', 'SEA']);

  for (const offVal of [undefined, null, []]) {
    const cleared = upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, acceptedTimezones: offVal } }, NOW);
    assert.equal(Object.hasOwn(cleared.search, 'acceptedTimezones'), false);
  }

  for (const badVal of [
    ['APAC only'],
    ['Asia-Pacific'],
    ['Atlantis'],
    ['Sydney'],
    [''],
    ['   '],
    [null],
    'AU',
    123,
    {},
    Array.from({ length: 61 }, (_, i) => (i % 2 === 0 ? 'AU' : 'VN')),
  ]) {
    assert.throws(() => upsertProfile(doc, { ...baseInput, search: { ...baseInput.search, acceptedTimezones: badVal } }, NOW), UserError);
  }

  const listedBefore = JSON.parse(runCli(home, ['profile', 'list']).stdout);
  const upPayload = { ...listedBefore[0], search: { ...listedBefore[0].search, acceptedTimezones: ['Australia', 'North America'] } };
  const upRes = runCli(home, ['profile', 'upsert'], JSON.stringify(upPayload));
  assert.equal(upRes.status, 0, upRes.stderr);
  const listedAfter = JSON.parse(runCli(home, ['profile', 'list']).stdout).find((p) => p.id === 'mobile');
  assert.deepEqual(listedAfter.search.acceptedTimezones, ['AU', 'NORTH_AMERICA']);
  assert.deepEqual(listedAfter.search.workRightCountries, ['VN']);

  const clearPayload = { ...listedAfter, search: { ...listedAfter.search, acceptedTimezones: [] } };
  assert.equal(runCli(home, ['profile', 'upsert'], JSON.stringify(clearPayload)).status, 0);
  const listedCleared = JSON.parse(runCli(home, ['profile', 'list']).stdout).find((p) => p.id === 'mobile');
  assert.equal(Object.hasOwn(listedCleared.search, 'acceptedTimezones'), false);

  const ownCountries = ['VN'];
  const applicantLocation = 'Ho Chi Minh City, Vietnam';

  assert.deepEqual(findPresenceRequirements('Must overlap 4 hours with AEST.')[0].countries, []);
  assert.equal(findPresenceRequirements('Must work AEST hours. Must work EST hours.').length, 1);
  assert.deepEqual(findPresenceRequirements('Must overlap 4 hours with EST and Australia.')[0].countries, []);
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with Australia, Vietnam and EST.', ownCountries, applicantLocation }).status, 'pass');
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with Vietnam, AEST and US.', ownCountries, applicantLocation }).status, 'pass');
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with AEST.', ownCountries, applicantLocation }).status, 'unknown');
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with EST.', ownCountries: [], applicantLocation: null, acceptedTimezones: ['AU'] }).status, 'pass');
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with Vietnam or US hours.', ownCountries, applicantLocation }).status, 'pass');
  assert.equal(evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: 'Must overlap 4 hours with Vietnam or US hours.', ownCountries, applicantLocation, acceptedTimezones: ['AU'] }).status, 'unknown');

  for (const desc of [
    'Must overlap 4 hours with AEST.',
    'Must overlap 4 hours with AEDT.',
    'Must overlap 4 hours with AEST/AEDT.',
    'Must overlap 4 hours with AEST and Australia.',
    'Must overlap 4 hours with Australia and AEST.',
    'Must work Australian business hours.',
    'Must overlap with Australian working hours.',
    'Must overlap 4 hours with Sydney.',
    'Must overlap 4 hours with Melbourne.',
    'Must work Sydney time.',
    'Must work Melbourne time.',
    'Must align with AEST time.',
    'Must overlap 4 hours with Vietnam or Australia hours.',
  ]) {
    assert.equal(
      evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: desc, ownCountries, applicantLocation, acceptedTimezones: ['AU'] }).status,
      'pass',
      desc,
    );
  }

  for (const [desc, accepted, expectedStatus] of [
    ['Must overlap 4 hours with EU hours.', ['EU'], 'pass'],
    ['Must work in Germany business hours.', ['EU'], 'pass'],
    ['Must work in Europe time zones.', ['EU'], 'unknown'],
    ['Must work in UK business hours.', ['EU'], 'unknown'],
    ['Must overlap 4 hours with EU hours.', ['DE'], 'unknown'],
    ['Must overlap 4 hours with Australia and New Zealand hours.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with Australia and New Zealand hours.', ['ANZ'], 'pass'],
    ['Must overlap 4 hours with AEST.', ['ANZ'], 'pass'],
    ['Must overlap 4 hours with US.', ['NORTH_AMERICA'], 'pass'],
    ['Must overlap 4 hours with North America hours.', ['NORTH_AMERICA'], 'pass'],
    ['Must overlap 4 hours with Americas hours.', ['NORTH_AMERICA'], 'unknown'],
    ['Must overlap 4 hours with APAC hours.', ['US'], 'pass'],
    ['Must overlap 4 hours with Australia and US hours.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with Australia and US hours.', ['AU', 'US'], 'pass'],
    ['Must overlap 4 hours with AEST and US.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with AEST and US.', ['AU', 'US'], 'pass'],
    ['Must overlap 4 hours with US and AEST.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with US and AEST.', ['AU', 'US'], 'pass'],
    ['Must overlap 4 hours with Vietnam, AEST and US.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with Vietnam, AEST and US.', ['AU', 'US'], 'pass'],
    ['Must overlap 4 hours with AEST/AEDT and US.', ['AU'], 'unknown'],
    ['Must overlap 4 hours with AEST/AEDT and US.', ['AU', 'US'], 'pass'],
  ]) {
    assert.equal(
      evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: desc, ownCountries, applicantLocation, acceptedTimezones: accepted }).status,
      expectedStatus,
      `${desc} (${accepted.join(',')})`,
    );
  }

  for (const mixedDesc of [
    'Must overlap 4 hours with AEST and EST.',
    'Must overlap 4 hours with EST and AEST.',
    'Must overlap 4 hours with Australia and EST.',
    'Must overlap 4 hours with EST and Australia.',
    'Must overlap 4 hours with Australia, Vietnam and EST.',
    'Must overlap 4 hours with Australia and XYZ.',
    'Must overlap 4 hours with Australia and UTC+2.',
    'Must overlap 4 hours with UTC+2 and Australia.',
    'Must work AEST and EST hours.',
    'Must work EST and AEST hours.',
    'Must align with AEST and EST time.',
    'Must align with EST and AEST time.',
    'Must overlap 4 hours with UTC+10.',
    'Must work AEST hours. Must work EST hours.',
    'Must overlap 4 hours with AEST. Must also overlap 2 hours with EST.',
    'Must overlap 4 hours with Australia. Must overlap 4 hours with Australia and EST.',
  ]) {
    const res = evaluatePresence({ job: { location: 'Remote', workType: 'remote' }, description: mixedDesc, ownCountries, applicantLocation, acceptedTimezones: ['AU'] });
    assert.equal(res.status, 'unknown', mixedDesc);
    assert.equal(res.cause, 'timezone', mixedDesc);
  }

  const auProfile = { ...listedAfter, search: { ...listedAfter.search, acceptedTimezones: ['AU'] } };
  const nonTzCases = [
    [{ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'Must be based in Australia.', { workRights: 'fail' }],
    [{ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'Requires occasional visits to our Sydney office.', { cause: 'visit' }],
    [{ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'Applicants must relocate to Melbourne.', { cause: 'visit' }],
    [{ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'Supporting our clients in Australia.', { cause: 'client' }],
    [{ title: 'Senior Flutter Engineer - Australia', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'Remote engineering role.', { cause: 'title' }],
    [{ title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' }, 'You must have the right to work in Australia.', { workRights: 'fail' }],
  ];
  for (const [job, desc, expected] of nonTzCases) {
    const limits = evaluateFirmLimits({ job, profile: auProfile, description: desc, applicantLocation, now: NOW, timeZone: TZ });
    if (expected.workRights) {
      assert.equal(limits.checks.workRights.status, expected.workRights, desc);
      assert.equal(limits.hasFailure, true, desc);
    } else if (expected.cause === 'visit') {
      assert.equal(limits.checks.presence.status, 'fail', desc);
      assert.equal(limits.checks.presence.observed.cause, 'visit', desc);
      assert.equal(limits.hasFailure, true, desc);
    } else {
      assert.equal(limits.checks.presence.status, 'unknown', desc);
      assert.equal(limits.checks.presence.observed.cause, expected.cause, desc);
      assert.equal(limits.hasUnknown, true, desc);
    }
  }

  assert.equal(runCli(home, ['profile', 'upsert'], JSON.stringify({ ...listedAfter, search: { ...listedAfter.search, acceptedTimezones: ['AU'] } })).status, 0);

  const aestLimits = evaluateFirmLimits({
    job: { title: 'Senior Flutter Engineer', location: 'Remote', workType: 'remote', postedAt: '2026-12-09' },
    profile: auProfile,
    description: 'Flutter Dart mobile engineer. Must overlap 4 hours with AEST.',
    applicantLocation,
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(aestLimits.hasFailure, false);
  assert.equal(aestLimits.hasUnknown, false);
  assert.deepEqual(aestLimits.reviewWarnings, []);

  seedJob(home, { id: 'greenhouse:6301', location: 'Remote', company: 'AuHoursCo' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps. Must overlap 4 hours with AEST.',
    withDecision: true,
  });
  seedJob(home, { id: 'greenhouse:6302', location: 'Remote', company: 'EstHoursCo' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps. Must overlap 4 hours with EST.',
    withDecision: true,
  });
  seedJob(home, { id: 'greenhouse:6303', location: 'Remote', company: 'MixedHoursCo' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps. Must overlap 4 hours with AEST and EST.',
    withDecision: true,
  });

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:6301']);
  assert.deepEqual(shortlist.needsReview.map((r) => r.jobId).sort(), ['greenhouse:6302', 'greenhouse:6303']);

  updateDocument(home, 'jobs', (jobsDoc) => {
    for (const id of ['greenhouse:6301', 'greenhouse:6302', 'greenhouse:6303']) {
      jobsDoc.jobs[id].status = 'potential';
      jobsDoc.jobs[id].selectedProfileId = 'mobile';
    }
  });
  seedCleanGreenhouseForm(home, 'greenhouse:6301');
  seedCleanGreenhouseForm(home, 'greenhouse:6302');
  seedCleanGreenhouseForm(home, 'greenhouse:6303');

  const readyPlan = prepareApply(home, 'greenhouse:6301', { unattended: true, now: NOW, timeZone: TZ });
  assert.equal(readyPlan.ready, true);
  assert.equal(gateOf(readyPlan, 'unattended').ok, true);

  for (const heldId of ['greenhouse:6302', 'greenhouse:6303']) {
    const heldPlan = prepareApply(home, heldId, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(heldPlan.ready, false);
    assert.equal(gateOf(heldPlan, 'unattended').ok, false);
  }
});

test('J. verb-free citizenship, security clearances, near misses, and stage integration', (t) => {
  const failCases = [
    ['Remote', 'Australian citizens with Baseline MUST', 'place', ['AU']],
    ['Remote', 'Australian citizens (MUST)', 'place', ['AU']],
    ['Remote', 'US citizens only', 'place', ['US']],
    ['Remote', 'Not only great benefits, US citizens only.', 'place', ['US']],
    ['Remote', 'Citizenship: Australian', 'place', ['AU']],
    ['Remote', 'NV1 clearance required', 'place', ['AU']],
    ['Remote', 'NV1 or NV2 clearance required', 'place', ['AU']],
    ['Remote', '- NV1 clearance', 'place', ['AU']],
    ['Remote', 'Baseline security clearance required', 'place', ['AU']],
    ['Remote', 'Must hold Baseline clearance', 'place', ['AU']],
    ['Remote', 'Must be eligible to obtain Baseline security clearance', 'place', ['AU']],
    ['Remote', 'NV1 clearance preferred, Australian citizens with Baseline MUST', 'place', ['AU']],
    ['Remote', 'TS/SCI clearance required', 'place', ['US']],
    ['Remote', 'DoD Secret clearance required', 'place', ['US']],
    ['Remote', 'UK SC clearance required', 'place', ['GB']],
    ['Remote', 'DV clearance mandatory', 'place', ['GB']],
    ['Canberra, Australia', 'Security clearance required', 'place', ['AU']],
    ['Remote', 'Security clearance required', 'security-clearance', []],
    ['Worldwide', 'Security clearance required', 'security-clearance', []],
    ['Remote', 'Active Secret clearance required', 'security-clearance', []],
    ['Remote', 'Top Secret clearance mandatory', 'security-clearance', []],
  ];
  for (const [location, description, expectedCause, expectedCountries] of failCases) {
    const res = evaluateWorkRights({ job: { location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'fail', `${location}: ${description}`);
    assert.equal(res.cause, expectedCause, `${location}: ${description}`);
    assert.deepEqual(res.countries, expectedCountries, `${location}: ${description}`);
  }

  const namedOpenClearance = evaluateWorkRights({
    job: { location: 'Remote' },
    description: 'Open to candidates from any country. Security clearance required.',
    allowedCountries: ['VN'],
  });
  assert.equal(namedOpenClearance.status, 'unknown');
  assert.equal(namedOpenClearance.cause, 'security-clearance');

  const auLimitFail = evaluateWorkRightLimit({
    job: { location: 'Remote' },
    profile: { search: { workRightCountries: ['VN'] } },
    description: 'Security clearance required',
  });
  assert.equal(auLimitFail.status, 'fail');
  assert.match(auLimitFail.reason, /requires a security clearance/i);
  assert.equal(auLimitFail.reason.includes('\n'), false);

  const auLimitUnknown = evaluateWorkRightLimit({
    job: { location: 'Remote' },
    profile: { search: { workRightCountries: ['VN'] } },
    description: 'Open to candidates from any country. Security clearance required.',
  });
  assert.equal(auLimitUnknown.status, 'unknown');
  assert.match(auLimitUnknown.reason, /mentions a security clearance/i);
  assert.equal(auLimitUnknown.reason.includes('\n'), false);

  for (const text of [
    'Australian citizens with Baseline MUST',
    'NV1 clearance required',
  ]) {
    assert.equal(requiresWorkElsewhere(text, 'VN'), true, text);
    assert.equal(requiresWorkElsewhere(text, 'AU'), false, text);
  }

  const passNearMisses = [
    ['Remote', 'No citizenship requirement'],
    ['Remote', 'No US citizenship requirement'],
    ['Remote', 'No security clearance required'],
    ['Remote', 'Security clearance is not required'],
    ['Remote', 'NV1 clearance preferred'],
    ['Remote', 'Baseline clearance is a plus'],
    ['Remote', 'Citizens and residents of any country'],
    ['Remote', 'Open to citizens and residents of any country. No visa sponsorship.'],
    ['Remote', 'Equal opportunity employer regardless of citizenship, national origin, or security clearance status.'],
    ['Remote', 'We build tools for teams managing security clearance workflows.'],
    ['Remote', 'Work on our e-commerce clearance sale platform.'],
    ['Remote', 'Optimize retail inventory clearance workflows.'],
    ['Remote', 'Automate customs clearance integrations.'],
    ['Remote', 'Support regulatory clearance submissions.'],
    ['Remote', 'Track FDA clearance milestones.'],
    ['Remote', 'Manage medical clearance forms.'],
    ['Remote', 'Build tax clearance reporting tools.'],
    ['Remote', 'Integrate police clearance verification checks.'],
    ['Remote', 'Simulate aircraft ground clearance telemetry.'],
    ['Remote', 'Handle music copyright clearance licensing.'],
    ['Remote', 'Model aviation flight clearance systems.'],
  ];
  for (const [location, description] of passNearMisses) {
    const res = evaluateWorkRights({ job: { location }, description, allowedCountries: ['VN'] });
    assert.equal(res.status, 'pass', `${location}: ${description}`);
  }

  const home = setupProfileWorld(t);
  const profile = readDocument(home, 'profiles').profiles[0];

  for (const [idx, [location, line]] of [
    ['Remote', 'Australian citizens with Baseline MUST'],
    ['Remote', 'NV1 clearance required'],
    ['Remote', 'US citizens only'],
  ].entries()) {
    const limits = evaluateFirmLimits({
      job: { title: 'Flutter Developer', location, workType: 'remote', postedAt: '2026-12-09' },
      profile,
      description: `Flutter Dart mobile engineer.\n${line}`,
      applicantLocation: 'Ho Chi Minh City, Vietnam',
      now: NOW,
      timeZone: TZ,
    });
    assert.equal(limits.checks.workRights.status, 'fail', line);
    assert.equal(limits.hasFailure, true, line);

    const jobId = `greenhouse:640${idx + 1}`;
    seedJob(home, { id: jobId, location, company: `BlockedCo${idx + 1}` }, {
      description: `Flutter Dart mobile engineer building iOS and Android apps.\n${line}`,
      withDecision: true,
    });
  }
  seedJob(home, { id: 'greenhouse:6404', location: 'Remote', company: 'OpenCo' }, {
    description: 'Flutter Dart mobile engineer building iOS and Android apps. Open to citizens and residents of any country. No visa sponsorship.',
    withDecision: true,
  });

  const shortlist = shortlistAutopilot(home, { max: 10, now: NOW, timeZone: TZ });
  assert.deepEqual(shortlist.selected.map((s) => s.jobId), ['greenhouse:6404']);
  assert.deepEqual(shortlist.needsReview, []);
  const excludedIds = shortlist.excluded.map((e) => e.jobId).sort();
  assert.deepEqual(excludedIds, ['greenhouse:6401', 'greenhouse:6402', 'greenhouse:6403']);

  assert.throws(
    () => selectJobs(home, ['greenhouse:6401'], { profileId: 'mobile', now: NOW, timeZone: TZ }),
    UserError,
  );
  assert.throws(
    () => selectJobs(home, ['greenhouse:6402'], { profileId: 'mobile', now: NOW, timeZone: TZ }),
    UserError,
  );
  assert.throws(
    () => selectJobs(home, ['greenhouse:6403'], { profileId: 'mobile', now: NOW, timeZone: TZ }),
    UserError,
  );

  updateDocument(home, 'jobs', (jobsDoc) => {
    for (const id of ['greenhouse:6401', 'greenhouse:6402', 'greenhouse:6403']) {
      jobsDoc.jobs[id].status = 'potential';
      jobsDoc.jobs[id].selectedProfileId = 'mobile';
    }
  });
  for (const id of ['greenhouse:6401', 'greenhouse:6402', 'greenhouse:6403']) {
    seedCleanGreenhouseForm(home, id);
    const plan = prepareApply(home, id, { unattended: true, now: NOW, timeZone: TZ });
    assert.equal(plan.ready, false, id);
    assert.equal(gateOf(plan, 'firm-limits').ok, false, id);
  }
});
