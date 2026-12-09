import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CV_MATCH_THRESHOLD_PERCENT,
  CV_VARIANT_CONFIRM_THRESHOLD_PERCENT,
  decideCvForJob,
  matchCvTags,
  normalizeTag,
} from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { readJobTags } from '../scripts/lib/job-tags.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { upsertProfile } from '../scripts/lib/settings.mjs';
import { UserError, initHome, readDocument, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const NOW = '2026-12-08T10:00:00.000Z';

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-cvmatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home },
    input,
    encoding: 'utf8',
  });
}

test('CV_MATCH_THRESHOLD_PERCENT is 60 and matchCvTags checks exact 59/60/61 boundaries', () => {
  assert.equal(CV_MATCH_THRESHOLD_PERCENT, 60);
  const jobTags = Array.from({ length: 100 }, (_, i) => `skill${i}`);

  const at59 = matchCvTags({ cvTags: jobTags.slice(0, 59), jobTags });
  assert.equal(at59.matches, false);
  assert.equal(at59.overlapShare, 0.59);
  assert.equal(at59.overlapPercent, 59);
  assert.equal(at59.matchedCount, 59);
  assert.equal(at59.jobTagCount, 100);
  assert.equal(at59.threshold, 0.6);
  assert.equal(at59.thresholdPercent, 60);

  const at60 = matchCvTags({ cvTags: jobTags.slice(0, 60), jobTags });
  assert.equal(at60.matches, true);
  assert.equal(at60.overlapShare, 0.6);
  assert.equal(at60.overlapPercent, 60);
  assert.equal(at60.matchedCount, 60);

  const at61 = matchCvTags({ cvTags: jobTags.slice(0, 61), jobTags });
  assert.equal(at61.matches, true);
  assert.equal(at61.overlapShare, 0.61);
  assert.equal(at61.overlapPercent, 61);
  assert.equal(at61.matchedCount, 61);
});

test('CV_VARIANT_CONFIRM_THRESHOLD_PERCENT is 20 and cv match / cv decide check exact 19/20/21 boundaries', (t) => {
  assert.equal(CV_VARIANT_CONFIRM_THRESHOLD_PERCENT, 20);
  const home = makeHome(t);
  const jobTags = Array.from({ length: 100 }, (_, i) => `skill${i}`);
  for (const [count, expectConfirm] of [[19, true], [20, false], [21, false]]) {
    const score = matchCvTags({ cvTags: jobTags.slice(0, count), jobTags });
    assert.equal(score.matches, false);
    assert.equal(score.overlapPercent, count);
    assert.equal(score.needsVariantConfirm, expectConfirm);
    assert.equal(score.variantConfirmThresholdPercent, 20);

    const decision = decideCvForJob(home, { jobTags, candidates: [{ cvId: 'cv-1', tags: jobTags.slice(0, count) }] });
    const expectedAction = expectConfirm ? 'needs-variant-confirm' : 'needs-variant';
    assert.equal(decision.decision, expectedAction);
    assert.equal(decision.action, expectedAction);
    assert.equal(decision.cvId, null);
    assert.equal(decision.variantConfirmThresholdPercent, 20);
    assert.equal(decision.bestCandidate.overlapPercent, count);
    assert.equal(decision.bestCandidate.needsVariantConfirm, expectConfirm);
  }

  assert.equal(matchCvTags({ cvTags: jobTags.slice(0, 60), jobTags }).needsVariantConfirm, false);

  const noCandidates = decideCvForJob(home, { jobTags: ['Rust'], candidates: [] });
  assert.equal(noCandidates.action, 'needs-variant-confirm');
  assert.equal(noCandidates.bestCandidate, null);

  const cli = runCli(home, ['cv', 'decide'], JSON.stringify({ jobTags, candidates: [{ cvId: 'cv-1', tags: jobTags.slice(0, 19) }] }));
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).action, 'needs-variant-confirm');

  const cliMatch = runCli(home, ['cv', 'match'], JSON.stringify({ cvTags: jobTags.slice(0, 20), jobTags }));
  assert.equal(cliMatch.status, 0, cliMatch.stderr);
  assert.equal(JSON.parse(cliMatch.stdout).needsVariantConfirm, false);
});

test('normalizeTag and matchCvTags handle case, plurals, protected tech names, and deduplication', () => {
  const pluralPairs = [
    ['cache', 'caches', 'cache'],
    ['batch', 'batches', 'batch'],
    ['branch', 'branches', 'branch'],
    ['library', 'libraries', 'library'],
    ['API', 'APIs', 'api'],
    ['REST API', 'rest apis', 'rest api'],
    ['microservice', 'microservices', 'microservice'],
    ['class', 'classes', 'class'],
  ];
  for (const [singular, plural, expected] of pluralPairs) {
    assert.equal(normalizeTag(singular), expected);
    assert.equal(normalizeTag(plural), expected);
    const matched = matchCvTags({ cvTags: [singular], jobTags: [plural] });
    assert.equal(matched.matchedCount, 1);
    assert.equal(matched.matches, true);
  }

  const protectedCases = [
    ['CSS', 'css'],
    ['AWS', 'aws'],
    ['iOS', 'ios'],
    ['Express', 'express'],
    ['Redis', 'redis'],
    ['macOS', 'macos'],
    ['C', 'c'],
    ['C++', 'c++'],
    ['C#', 'c#'],
  ];
  for (const [raw, expected] of protectedCases) {
    assert.equal(normalizeTag(raw), expected);
  }
  assert.notEqual(normalizeTag('C'), normalizeTag('C++'));
  assert.notEqual(normalizeTag('C'), normalizeTag('C#'));
  assert.notEqual(normalizeTag('C++'), normalizeTag('C#'));

  const deduped = matchCvTags({
    cvTags: ['Cache', 'caches', 'BATCH', 'batches', 'API', 'apis'],
    jobTags: ['caches', 'CACHES', 'batches', 'APIs', 'GraphQL', 'graphql', 'Docker'],
  });
  assert.equal(deduped.cvTagCount, 3);
  assert.equal(deduped.jobTagCount, 5);
  assert.equal(deduped.matchedCount, 3);
  assert.equal(deduped.overlapPercent, 60);
  assert.equal(deduped.matches, true);
  assert.deepEqual(deduped.matchedTags, ['caches', 'batches', 'APIs']);
  assert.deepEqual(deduped.missingTags, ['GraphQL', 'Docker']);
});

test('empty or punctuation-only jobTags yield zero overlap and needs-variant-confirm', (t) => {
  const home = makeHome(t);
  for (const jobTags of [[], ['---', '   ', '///']]) {
    const score = matchCvTags({ cvTags: ['Flutter', 'Dart'], jobTags });
    assert.equal(score.matches, false);
    assert.equal(score.overlapShare, 0);
    assert.equal(score.overlapPercent, 0);
    assert.equal(score.jobTagCount, 0);
    assert.equal(score.needsVariantConfirm, true);

    const decision = decideCvForJob(home, {
      jobTags,
      candidates: [{ cvId: 'cv-1', tags: ['Flutter', 'Dart'] }],
    });
    assert.equal(decision.decision, 'needs-variant-confirm');
    assert.equal(decision.action, 'needs-variant-confirm');
    assert.equal(decision.cvId, null);
  }
});

test('decideCvForJob and CLI cv match / cv decide rank candidates deterministically and handle errors', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['Flutter', 'Dart', 'iOS'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'] },
    });
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend APIs',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      search: { keywords: ['Node.js', 'PostgreSQL', 'Redis'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'] },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        {
          profileId: 'backend',
          card: {
            id: '500001',
            source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/500001/',
            title: 'Backend Engineer',
            company: 'Acme',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-07',
            easyApply: true,
          },
        },
      ],
      { now: NOW },
    );
    doc.jobs['linkedin:500001'].alternates.push({
      id: 'greenhouse:9001',
      url: 'https://job-boards.greenhouse.io/acme/jobs/9001',
      firstSeenAt: NOW,
      lastSeenAt: NOW,
    });
    doc.jobs['linkedin:500001'].profileIds = ['mobile', 'backend'];
    doc.jobs['linkedin:500001'].selectedProfileId = 'mobile';
  });

  const cliMatch = runCli(
    home,
    ['cv', 'match'],
    JSON.stringify({ cvTags: ['Flutter', 'Dart', 'REST API'], jobTags: ['Flutter', 'Dart', 'REST APIs', 'Kotlin', 'Swift'] }),
  );
  assert.equal(cliMatch.status, 0, cliMatch.stderr);
  const parsedMatch = JSON.parse(cliMatch.stdout);
  assert.equal(parsedMatch.matches, true);
  assert.equal(parsedMatch.overlapPercent, 60);

  const fallbackUse = decideCvForJob(home, { jobTags: ['Node.js', 'Redis', 'Docker'] });
  assert.equal(fallbackUse.decision, 'use cv-backend');
  assert.equal(fallbackUse.action, 'use');
  assert.equal(fallbackUse.cvId, 'cv-backend');
  assert.equal(fallbackUse.profileId, 'backend');

  const fallbackVariant = decideCvForJob(home, { jobTags: ['Rust', 'Kafka', 'Kubernetes'] });
  assert.equal(fallbackVariant.decision, 'needs-variant-confirm');
  assert.equal(fallbackVariant.action, 'needs-variant-confirm');
  assert.equal(fallbackVariant.cvId, null);

  const fallbackNear = decideCvForJob(home, { jobTags: ['Node.js', 'Kafka', 'Kubernetes', 'Go'] });
  assert.equal(fallbackNear.decision, 'needs-variant');
  assert.equal(fallbackNear.action, 'needs-variant');
  assert.equal(fallbackNear.bestCandidate.cvId, 'cv-backend');

  const unequal = decideCvForJob(home, {
    jobTags: ['A', 'B', 'C', 'D', 'E'],
    candidates: [
      { cvId: 'cv-a', tags: ['A', 'B', 'C'] },
      { cvId: 'cv-b', tags: ['A', 'B', 'C', 'D'] },
    ],
  });
  assert.equal(unequal.decision, 'use cv-b');

  const tiedA = decideCvForJob(home, {
    jobTags: ['A', 'B', 'C'],
    candidates: [
      { cvId: 'cv-b', tags: ['A', 'B', 'C'] },
      { cvId: 'cv-a', tags: ['A', 'B', 'C'] },
    ],
  });
  const tiedB = decideCvForJob(home, {
    jobTags: ['A', 'B', 'C'],
    candidates: [
      { cvId: 'cv-a', tags: ['A', 'B', 'C'] },
      { cvId: 'cv-b', tags: ['A', 'B', 'C'] },
    ],
  });
  assert.equal(tiedA.cvId, 'cv-a');
  assert.equal(tiedB.cvId, 'cv-a');

  const affinitySelected = decideCvForJob(
    home,
    {
      jobTags: ['A', 'B', 'C'],
      candidates: [
        { cvId: 'cv-a', profileId: 'other', tags: ['A', 'B', 'C'] },
        { cvId: 'cv-b', profileId: 'backend', tags: ['A', 'B', 'C'] },
        { cvId: 'cv-c', profileId: 'mobile', tags: ['A', 'B', 'C'] },
      ],
    },
    { jobId: 'greenhouse:9001' },
  );
  assert.equal(affinitySelected.jobId, 'linkedin:500001');
  assert.equal(affinitySelected.cvId, 'cv-c');

  const affinityProfileIds = decideCvForJob(
    home,
    {
      jobTags: ['A', 'B', 'C'],
      candidates: [
        { cvId: 'cv-a', profileId: 'other', tags: ['A', 'B', 'C'] },
        { cvId: 'cv-z', profileId: 'backend', tags: ['A', 'B', 'C'] },
      ],
    },
    { jobId: 'linkedin:500001' },
  );
  assert.equal(affinityProfileIds.cvId, 'cv-z');

  const cliDecide = runCli(
    home,
    ['cv', 'decide', 'linkedin:500001'],
    JSON.stringify({ jobTags: ['Flutter', 'Dart', 'iOS', 'CI/CD', 'GraphQL'] }),
  );
  assert.equal(cliDecide.status, 0, cliDecide.stderr);
  const parsedDecide = JSON.parse(cliDecide.stdout);
  assert.equal(parsedDecide.decision, 'use cv-mobile');
  assert.equal(parsedDecide.jobId, 'linkedin:500001');

  const mismatchId = runCli(
    home,
    ['cv', 'decide', 'linkedin:500001'],
    JSON.stringify({ jobId: 'linkedin:999999', jobTags: ['Flutter'] }),
  );
  assert.equal(mismatchId.status, 2);
  assert.match(JSON.parse(mismatchId.stderr).error, /do not match/);

  const unknownJob = runCli(home, ['cv', 'decide', 'linkedin:999999'], JSON.stringify({ jobTags: ['Flutter'] }));
  assert.equal(unknownJob.status, 2);
  assert.match(JSON.parse(unknownJob.stderr).error, /was not found/);

  const badJson = runCli(home, ['cv', 'match'], '{bad');
  assert.equal(badJson.status, 2);
  assert.match(JSON.parse(badJson.stderr).error, /not valid JSON/);

  const badTags = runCli(home, ['cv', 'match'], JSON.stringify({ cvTags: 'Flutter', jobTags: ['Flutter'] }));
  assert.equal(badTags.status, 2);
  assert.match(JSON.parse(badTags.stderr).error, /must be a list of strings/);

  assert.throws(() => decideCvForJob(home, { jobTags: 'Flutter' }), UserError);
});

test('matchCvTags collapses aliases on both sides while returning raw job strings', () => {
  const result = matchCvTags({
    cvTags: ['node', 'postgres', 'k8s'],
    jobTags: ['Node.js', 'PostgreSQL', 'Kubernetes'],
  });
  assert.equal(result.matchedCount, 3);
  assert.deepEqual(result.matchedTags, ['Node.js', 'PostgreSQL', 'Kubernetes']);
});

test('decideCvForJob and CLI cv decide rank saved jobs when jobTags is omitted', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend services',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['backend', 'go', 'postgresql', 'kubernetes'],
      search: { keywords: ['Backend'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'] },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        {
          profileId: 'backend',
          card: {
            id: '7001',
            source: 'greenhouse',
            url: 'https://job-boards.greenhouse.io/acme/jobs/7001',
            title: 'Senior Backend Engineer (Go)',
            company: 'Acme',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: null,
          },
        },
        {
          profileId: 'backend',
          card: {
            id: '7002',
            source: 'greenhouse',
            url: 'https://job-boards.greenhouse.io/acme/jobs/7002',
            title: 'Staff Backend Engineer (Go)',
            company: 'Acme',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: null,
          },
        },
        {
          profileId: 'backend',
          card: {
            id: '7003',
            source: 'greenhouse',
            url: 'https://job-boards.greenhouse.io/acme/jobs/7003',
            title: 'Product Specialist',
            company: 'Acme',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: null,
          },
        },
      ],
      { now: NOW },
    );
    writeJobDescription(
      home,
      doc.jobs['greenhouse:7001'],
      'Requirements\n- Go and PostgreSQL\n- Kubernetes',
      { source: 'board-api', now: NOW },
    );
  });

  const candidates = [{ cvId: 'cv-backend', profileId: 'backend', cvTitle: 'Backend CV', tags: ['backend', 'go', 'postgresql', 'kubernetes'] }];
  const withDesc = decideCvForJob(home, { candidates }, { jobId: 'greenhouse:7001' });
  assert.equal(withDesc.jobTagSource, 'job-description');
  assert.equal(withDesc.descriptionUsed, true);
  assert.deepEqual(withDesc.jobTags, readJobTags(home, 'greenhouse:7001').tags);
  assert.equal(withDesc.jobTags.length, withDesc.candidates[0].jobTagCount);

  const titleOnly = decideCvForJob(home, { candidates }, { jobId: 'greenhouse:7002' });
  assert.equal(titleOnly.jobTagSource, 'job-title');
  assert.equal(titleOnly.descriptionUsed, false);
  assert.deepEqual(titleOnly.jobTags, ['backend', 'go']);

  const noVocabTitle = decideCvForJob(home, { candidates }, { jobId: 'greenhouse:7003' });
  assert.equal(noVocabTitle.jobTagSource, 'job-title');
  assert.equal(noVocabTitle.action, 'needs-variant-confirm');

  assert.throws(() => decideCvForJob(home, {}), UserError);
  assert.throws(() => decideCvForJob(home, { jobTags: 'Flutter' }), UserError);

  const cliWithIdEmpty = runCli(home, ['cv', 'decide', 'greenhouse:7001'], '');
  assert.equal(cliWithIdEmpty.status, 0, cliWithIdEmpty.stderr);
  const parsedEmpty = JSON.parse(cliWithIdEmpty.stdout);
  assert.equal(parsedEmpty.action, 'use');
  assert.equal(parsedEmpty.jobTagSource, 'job-description');

  const cliNoIdEmpty = runCli(home, ['cv', 'decide'], '');
  assert.equal(cliNoIdEmpty.status, 2);
  assert.match(JSON.parse(cliNoIdEmpty.stderr).error, /not valid JSON/);
});

test('cv decide saves its result on the saved job', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['Flutter', 'Dart'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'], seniority: ['mid-senior'] },
    });
  });

  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(
      doc,
      [
        {
          profileId: 'mobile',
          card: {
            id: '500001',
            source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/500001/',
            title: 'Senior Go Engineer',
            company: 'Acme',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: true,
          },
        },
        {
          profileId: 'mobile',
          card: {
            id: '500002',
            source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/500002/',
            title: 'Platform Engineer',
            company: 'Beta',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: true,
          },
        },
        {
          profileId: 'mobile',
          card: {
            id: '500003',
            source: 'linkedin',
            url: 'https://www.linkedin.com/jobs/view/500003/',
            title: 'Backend Engineer',
            company: 'Gamma',
            location: 'Remote',
            workType: 'remote',
            postedAt: '2026-12-08',
            easyApply: true,
          },
        },
      ],
      { now: NOW },
    );
    doc.jobs['linkedin:500001'].alternates.push({
      id: 'greenhouse:9001',
      url: 'https://job-boards.greenhouse.io/acme/jobs/9001',
      firstSeenAt: NOW,
      lastSeenAt: NOW,
    });
    writeJobDescription(
      home,
      doc.jobs['linkedin:500002'],
      'Requirements\n- Go and PostgreSQL\n- Kubernetes',
      { source: 'board-api', now: NOW },
    );
  });

  const savedUse = decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka'],
      candidates: [{ cvId: 'cv-a', profileId: 'p-a', tags: ['Go', 'Kafka'] }],
    },
    { jobId: 'linkedin:500001', now: NOW },
  );
  assert.equal(savedUse.saved, true);
  assert.deepEqual(readDocument(home, 'jobs').jobs['linkedin:500001'].cvDecision, {
    action: 'use',
    cvId: 'cv-a',
    profileId: 'p-a',
    overlapPercent: 100,
    jobTags: savedUse.jobTags,
    jobTagSource: 'input',
    jobTitle: 'Senior Go Engineer',
    descriptionSha256: null,
    decidedAt: NOW,
  });

  const savedVariant = decideCvForJob(
    home,
    {
      jobTags: ['Go', 'Kafka', 'Redis', 'Docker'],
      candidates: [{ cvId: 'cv-a', profileId: 'p-a', tags: ['Go'] }],
    },
    { jobId: 'linkedin:500001', now: NOW },
  );
  assert.equal(savedVariant.saved, true);
  assert.equal(savedVariant.action, 'needs-variant');
  assert.deepEqual(readDocument(home, 'jobs').jobs['linkedin:500001'].cvDecision, {
    action: 'needs-variant',
    cvId: null,
    profileId: null,
    overlapPercent: 25,
    jobTags: savedVariant.jobTags,
    jobTagSource: 'input',
    jobTitle: 'Senior Go Engineer',
    descriptionSha256: null,
    decidedAt: NOW,
  });

  const savedNoCandidates = decideCvForJob(
    home,
    { jobTags: ['Go'], candidates: [] },
    { jobId: 'linkedin:500001', now: NOW },
  );
  assert.equal(savedNoCandidates.saved, true);
  assert.equal(savedNoCandidates.action, 'needs-variant-confirm');
  assert.deepEqual(readDocument(home, 'jobs').jobs['linkedin:500001'].cvDecision, {
    action: 'needs-variant-confirm',
    cvId: null,
    profileId: null,
    overlapPercent: null,
    jobTags: savedNoCandidates.jobTags,
    jobTagSource: 'input',
    jobTitle: 'Senior Go Engineer',
    descriptionSha256: null,
    decidedAt: NOW,
  });

  const viaAlternate = decideCvForJob(
    home,
    {
      jobTags: ['Flutter', 'Dart'],
      candidates: [{ cvId: 'cv-mobile', profileId: 'mobile', tags: ['Flutter', 'Dart'] }],
    },
    { jobId: 'greenhouse:9001', now: NOW },
  );
  assert.equal(viaAlternate.saved, true);
  assert.equal(viaAlternate.jobId, 'linkedin:500001');
  const jobsAfterAlternate = readDocument(home, 'jobs').jobs;
  assert.equal(jobsAfterAlternate['linkedin:500001'].cvDecision.cvId, 'cv-mobile');
  assert.equal(Object.hasOwn(jobsAfterAlternate, 'greenhouse:9001'), false);

  const withDescription = decideCvForJob(
    home,
    { candidates: [{ cvId: 'cv-a', profileId: 'p-a', tags: ['go', 'postgresql', 'kubernetes'] }] },
    { jobId: 'linkedin:500002', now: NOW },
  );
  assert.equal(withDescription.saved, true);
  const jobWithDesc = readDocument(home, 'jobs').jobs['linkedin:500002'];
  assert.equal(jobWithDesc.cvDecision.descriptionSha256, jobWithDesc.descriptionSha256);
  assert.ok(jobWithDesc.cvDecision.descriptionSha256);

  const jobsBeforeNoId = readFileSync(join(home, 'jobs.json'), 'utf8');
  const noJobId = decideCvForJob(home, {
    jobTags: ['Flutter'],
    candidates: [{ cvId: 'cv-mobile', profileId: 'mobile', tags: ['Flutter'] }],
  });
  assert.equal(noJobId.saved, false);
  assert.equal(readFileSync(join(home, 'jobs.json'), 'utf8'), jobsBeforeNoId);

  assert.throws(
    () => decideCvForJob(home, { jobTags: 'Flutter' }, { jobId: 'linkedin:500003' }),
    UserError,
  );
  assert.equal(Object.hasOwn(readDocument(home, 'jobs').jobs['linkedin:500003'], 'cvDecision'), false);

  assert.throws(
    () => decideCvForJob(home, { jobTags: ['Flutter'] }, { jobId: 'toString' }),
    (err) => err instanceof UserError && /was not found/.test(err.message),
  );

  const cliSaved = runCli(
    home,
    ['cv', 'decide', 'linkedin:500003'],
    JSON.stringify({ jobTags: ['Flutter', 'Dart'] }),
  );
  assert.equal(cliSaved.status, 0, cliSaved.stderr);
  const cliOut = JSON.parse(cliSaved.stdout);
  assert.equal(cliOut.saved, true);
  assert.equal(cliOut.action, 'use');
  const savedCliJob = readDocument(home, 'jobs').jobs['linkedin:500003'];
  assert.equal(savedCliJob.cvDecision.action, 'use');
  assert.equal(savedCliJob.cvDecision.cvId, 'cv-mobile');
});
