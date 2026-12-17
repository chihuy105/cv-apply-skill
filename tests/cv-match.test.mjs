import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectJobs, unselectJobs } from '../scripts/lib/applications.mjs';
import {
  CV_MATCH_RULES_VERSION,
  CV_MATCH_THRESHOLD_PERCENT,
  CV_VARIANT_CONFIRM_THRESHOLD_PERCENT,
  currentCvDecision,
  decideCvForJob,
  matchCvTags,
  normalizeTag,
  profileTags,
  resolveCvDecision,
} from '../scripts/lib/cv-match.mjs';
import { writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { readJobTags } from '../scripts/lib/job-tags.mjs';
import { addLocalCv, readLocalCv } from '../scripts/lib/local-cv.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { readOwnPdf } from '../scripts/lib/pdf.mjs';
import { upsertProfile, useOwnPdf } from '../scripts/lib/settings.mjs';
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
    matchedTags: ['Go', 'Kafka'],
    matchedSkills: ['Go', 'Kafka'],
    matchedRoles: [],
    missingTags: [],
    missingSkills: [],
    mustHaveTags: [],
    mustHaveGroups: [],
    missingMustHaves: [],
    unverifiedRequirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: true,
    needsReview: false,
    reviewReasons: [],
    candidateSource: 'input',
    chosenCandidate: {
      cvId: 'cv-a',
      profileId: 'p-a',
      tags: ['go', 'kafka'],
      tagSource: 'cv-tags',
      cvRevision: 'remote:unversioned',
    },
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedUse.fingerprint,
    profilesFingerprint: savedUse.profilesFingerprint,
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
    matchedTags: ['Go'],
    matchedSkills: ['Go'],
    matchedRoles: [],
    missingTags: ['Kafka', 'Redis', 'Docker'],
    missingSkills: ['Kafka', 'Redis', 'Docker'],
    mustHaveTags: [],
    mustHaveGroups: [],
    missingMustHaves: [],
    unverifiedRequirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: true,
    needsReview: false,
    reviewReasons: [],
    candidateSource: 'input',
    chosenCandidate: {
      cvId: 'cv-a',
      profileId: 'p-a',
      tags: ['go'],
      tagSource: 'cv-tags',
      cvRevision: 'remote:unversioned',
    },
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedVariant.fingerprint,
    profilesFingerprint: savedVariant.profilesFingerprint,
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
    matchedTags: [],
    matchedSkills: [],
    matchedRoles: [],
    missingTags: [],
    missingSkills: [],
    mustHaveTags: [],
    mustHaveGroups: [],
    missingMustHaves: [],
    unverifiedRequirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: false,
    needsReview: false,
    reviewReasons: [],
    candidateSource: 'input',
    chosenCandidate: null,
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedNoCandidates.fingerprint,
    profilesFingerprint: savedNoCandidates.profilesFingerprint,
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

function minimalPdfBytes(marker = 'Clean CV text') {
  return Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n(${marker})\n%%EOF\n`, 'latin1');
}

function writeGeneratedPdfFixture(home, cvId, { cvUpdatedAt, marker }) {
  const dir = join(home, 'pdfs', 'auto');
  mkdirSync(dir, { recursive: true });
  const buf = minimalPdfBytes(marker);
  const sha = createHash('sha256').update(buf).digest('hex');
  writeFileSync(join(dir, `${cvId}.pdf`), buf);
  writeFileSync(join(dir, `${cvId}.json`), JSON.stringify({ cvId, cvUpdatedAt, generatedAt: NOW, sha256: sha, pages: 1 }));
}

function setupJob(home, id, { title = 'Backend Engineer', description = 'Requirements\n- Python\n- PostgreSQL\n- AWS', profileId = 'backend' } = {}) {
  const [source, sourceId] = id.split(':');
  updateDocument(home, 'jobs', (doc) => {
    mergeJobs(doc, [{
      profileId,
      card: {
        id: sourceId,
        source,
        url: `https://job-boards.greenhouse.io/acme/jobs/${sourceId}`,
        title,
        company: `Company ${sourceId}`,
        location: 'Remote',
        workType: 'remote',
        postedAt: '2026-12-08',
        easyApply: null,
      },
    }], { now: NOW });
    if (description !== null) {
      writeJobDescription(home, doc.jobs[id], description, { source: 'board-api', now: NOW });
    }
  });
}

test('stale profile tag change invalidates 66.67% decision and selectJobs recomputes and refuses', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Python', 'PostgreSQL'],
      search: { keywords: ['Backend'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6102', {
    title: 'Software Engineer',
    description: 'Requirements\n- Python\n- PostgreSQL\n- Kubernetes',
  });
  const exactTwoThirds = decideCvForJob(home, {}, { jobId: 'greenhouse:6102', now: NOW });
  assert.equal(exactTwoThirds.action, 'use');
  assert.equal(exactTwoThirds.overlapPercent, 66.67);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['Rust'];
  });
  const profilesDoc = readDocument(home, 'profiles');
  const staleJob = readDocument(home, 'jobs').jobs['greenhouse:6102'];
  assert.equal(currentCvDecision(staleJob, { home, profilesDoc }), null);

  const resolved = resolveCvDecision(home, profilesDoc, staleJob, { now: '2026-12-09T00:00:00.000Z' });
  assert.equal(resolved.recomputed, true);
  assert.equal(resolved.decision.action, 'needs-variant-confirm');
  assert.equal(resolved.decision.overlapPercent, 0);

  assert.throws(
    () => selectJobs(home, ['greenhouse:6102'], 'backend', { now: '2026-12-09T00:00:00.000Z' }),
    (err) => err instanceof UserError && /needs-variant-confirm/.test(err.message),
  );
  const persisted = readDocument(home, 'jobs').jobs['greenhouse:6102'].cvDecision;
  assert.equal(persisted.action, 'needs-variant-confirm');
  assert.equal(persisted.overlapPercent, 0);
});

test('CV revision changes (generated, own, local) invalidate fingerprint and readOwnPdf validates edge cases', (t) => {
  const home = makeHome(t);
  writeGeneratedPdfFixture(home, 'cv-gen', { cvUpdatedAt: '2026-12-08T00:00:00Z', marker: 'v1' });
  mkdirSync(join(home, 'pdfs'), { recursive: true });
  writeFileSync(join(home, 'pdfs', 'own-p.pdf'), minimalPdfBytes('own v1'));

  const srcLocal = join(home, 'tmp-local.pdf');
  writeFileSync(srcLocal, minimalPdfBytes('local v1'));
  const localAdded = addLocalCv(home, srcLocal, { now: NOW });

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'gen-p',
      name: 'Gen',
      description: 'Gen roles',
      cvId: 'cv-gen',
      cvTitle: 'Gen CV',
      tags: ['Python', 'PostgreSQL', 'AWS'],
      pdf: { autoGenerate: true },
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'own-p',
      name: 'Own',
      description: 'Own roles',
      cvId: 'cv-own',
      cvTitle: 'Own CV',
      tags: ['Go', 'Docker'],
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useOwnPdf(home, doc, 'own-p', join(home, 'pdfs', 'own-p.pdf'));
    upsertProfile(doc, {
      id: 'loc-p',
      name: 'Loc',
      description: 'Local roles',
      cvId: localAdded.cvId,
      cvTitle: 'Local CV',
      tags: ['Flutter', 'Dart'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW, { localCv: (id) => readLocalCv(home, id) });
  });

  setupJob(home, 'greenhouse:6201', { title: 'Software Engineer', description: 'Requirements\n- Python\n- PostgreSQL\n- AWS', profileId: 'gen-p' });
  const genDec = decideCvForJob(home, {}, { jobId: 'greenhouse:6201', now: NOW });
  assert.equal(genDec.action, 'use');
  assert.ok(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6201'], { home }));

  writeGeneratedPdfFixture(home, 'cv-gen', { cvUpdatedAt: '2026-12-09T00:00:00Z', marker: 'v2' });
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6201'], { home }), null);

  setupJob(home, 'greenhouse:6202', { title: 'Software Engineer', description: 'Requirements\n- Go\n- Docker', profileId: 'own-p' });
  decideCvForJob(home, {}, { jobId: 'greenhouse:6202', now: NOW });
  assert.ok(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6202'], { home }));
  writeFileSync(join(home, 'pdfs', 'own-p.pdf'), minimalPdfBytes('own v2'));
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6202'], { home }), null);

  setupJob(home, 'greenhouse:6203', { title: 'Software Engineer', description: 'Requirements\n- Flutter\n- Dart', profileId: 'loc-p' });
  decideCvForJob(home, {}, { jobId: 'greenhouse:6203', now: NOW });
  assert.ok(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6203'], { home }));
  const srcLocal2 = join(home, 'tmp-local-2.pdf');
  writeFileSync(srcLocal2, minimalPdfBytes('local v2'));
  const localAdded2 = addLocalCv(home, srcLocal2, { now: NOW });
  updateDocument(home, 'profiles', (doc) => {
    const p = doc.profiles.find((item) => item.id === 'loc-p');
    p.cvId = localAdded2.cvId;
  });
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6203'], { home }), null);

  assert.equal(readOwnPdf(home, { id: 'own-p', pdf: { ownPdf: 'pdfs/other.pdf' } }).code, 'unexpected-path');
  assert.equal(readOwnPdf(home, { id: 'missing-p', pdf: { ownPdf: 'pdfs/missing-p.pdf' } }).code, 'missing');
  writeFileSync(join(home, 'pdfs', 'big-p.pdf'), Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(10 * 1024 * 1024 + 5, 'a')]));
  assert.equal(readOwnPdf(home, { id: 'big-p', pdf: { ownPdf: 'pdfs/big-p.pdf' } }).code, 'oversized');
});

test('adding a better matching profile invalidates prior needs-variant decision and selects the new CV', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile roles',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['Flutter', 'Dart'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6301', { title: 'Software Engineer', description: 'Requirements\n- Python\n- PostgreSQL\n- AWS', profileId: 'mobile' });
  const first = decideCvForJob(home, {}, { jobId: 'greenhouse:6301', now: NOW });
  assert.equal(first.action, 'needs-variant-confirm');

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Python', 'PostgreSQL', 'AWS'],
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  const profilesDoc = readDocument(home, 'profiles');
  const job = readDocument(home, 'jobs').jobs['greenhouse:6301'];
  assert.equal(currentCvDecision(job, { home, profilesDoc }), null);
  const resolved = resolveCvDecision(home, profilesDoc, job, { now: '2026-12-09T00:00:00.000Z' });
  assert.equal(resolved.recomputed, true);
  assert.equal(resolved.decision.action, 'use');
  assert.equal(resolved.decision.cvId, 'cv-backend');
});

test('remote-only external candidate changes fingerprint and flags unverifiedExternalCandidate', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Go', 'Kafka'],
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6401', { title: 'Software Engineer', description: 'Requirements\n- Go\n- Kafka' });

  const d1 = decideCvForJob(home, {
    jobTags: ['Go', 'Kafka'],
    candidates: [{ cvId: 'cv-remote-only', tags: ['Go', 'Kafka'], cvUpdatedAt: '2026-12-08T00:00:00Z' }],
  }, { jobId: 'greenhouse:6401', now: NOW });
  assert.equal(d1.unverifiedExternalCandidate, true);

  const d2 = decideCvForJob(home, {
    jobTags: ['Go', 'Kafka'],
    candidates: [{ cvId: 'cv-remote-only', tags: ['Go', 'Kafka'], cvUpdatedAt: '2026-12-09T00:00:00Z' }],
  }, { jobId: 'greenhouse:6401', now: NOW });
  assert.notEqual(d1.fingerprint, d2.fingerprint);
  assert.equal(d1.profilesFingerprint, d2.profilesFingerprint);
});

test('generic-only mobile match scores 100% on role tag but flags genericOnly and needsReview', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['mobile', 'flutter', 'dart'],
      search: { keywords: ['mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6501', {
    title: 'Mobile Application Developer',
    description: 'Requirements\n- Strong communication and collaboration skills',
    profileId: 'mobile',
  });
  const res = decideCvForJob(home, {}, { jobId: 'greenhouse:6501', now: NOW });
  assert.equal(res.action, 'use');
  assert.equal(res.overlapPercent, 100);
  assert.deepEqual(res.matchedSkills, []);
  assert.deepEqual(res.matchedRoles, ['mobile']);
  assert.equal(res.genericOnly, true);
  assert.equal(res.needsReview, true);
  assert.match(res.reviewReasons[0], /generic role tags/i);
});

test('mandatory alternatives require at least one skill while optional alternatives do not trigger review', () => {
  const neither = matchCvTags({
    cvTags: ['python', 'postgresql', 'aws'],
    jobTags: ['python', 'postgresql', 'aws', 'go'],
    mustHaveGroups: [['go', 'rust']],
  });
  assert.equal(neither.overlapPercent, 75);
  assert.deepEqual(neither.missingMustHaves, ['go or rust']);
  assert.equal(neither.needsReview, true);

  const either = matchCvTags({
    cvTags: ['python', 'postgresql', 'aws', 'rust'],
    jobTags: ['python', 'postgresql', 'aws', 'go'],
    mustHaveGroups: [['go', 'rust']],
  });
  assert.deepEqual(either.missingMustHaves, []);
  assert.equal(either.needsReview, false);

  const optional = matchCvTags({
    cvTags: ['python', 'postgresql', 'aws'],
    jobTags: ['python', 'postgresql', 'aws'],
    mustHaveGroups: [],
  });
  assert.equal(optional.needsReview, false);
});

test('keyword-only skills flag needsReview while tailored copies never fall back to search.keywords', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'kw-only',
      name: 'KW',
      description: 'Backend roles',
      cvId: 'cv-kw',
      cvTitle: 'KW CV',
      search: { keywords: ['Python', 'PostgreSQL'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'tailored-empty',
      name: 'Tailored Empty',
      description: 'Tailored',
      cvId: 'cv-tailored-empty',
      cvTitle: 'Tailored Empty CV',
      basedOnCvId: 'cv-kw',
      search: { keywords: ['Python', 'PostgreSQL'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  const profiles = readDocument(home, 'profiles').profiles;
  assert.deepEqual(profileTags(profiles.find((p) => p.id === 'tailored-empty')), []);

  setupJob(home, 'greenhouse:6601', { title: 'Software Engineer', description: 'Requirements\n- Python\n- PostgreSQL', profileId: 'kw-only' });
  const res = decideCvForJob(home, {}, { jobId: 'greenhouse:6601', now: NOW });
  assert.equal(res.action, 'use');
  assert.equal(res.cvId, 'cv-kw');
  assert.equal(res.keywordOnlySkills, true);
  assert.equal(res.needsReview, true);
  assert.match(res.reviewReasons[0], /search keywords/i);
});

test('tie-breaking associations (profileIds, selectedProfileId) invalidate on new association or unselect but stay fresh when selecting chosen profile', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'alpha',
      name: 'Alpha',
      description: 'Alpha',
      cvId: 'cv-alpha',
      cvTitle: 'Alpha CV',
      tags: ['Python', 'PostgreSQL'],
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'beta',
      name: 'Beta',
      description: 'Beta',
      cvId: 'cv-beta',
      cvTitle: 'Beta CV',
      tags: ['Python', 'PostgreSQL'],
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6701', { title: 'Software Engineer', description: 'Requirements\n- Python\n- PostgreSQL', profileId: 'alpha' });
  const first = decideCvForJob(home, {}, { jobId: 'greenhouse:6701', now: NOW });
  assert.equal(first.profileId, 'alpha');

  // Selecting the already-chosen profile keeps the decision fresh
  selectJobs(home, ['greenhouse:6701'], 'alpha', { now: NOW });
  const profilesDoc = readDocument(home, 'profiles');
  assert.ok(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6701'], { home, profilesDoc }));

  // Adding a second profileId association invalidates the tied decision
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:6701'].profileIds.push('beta');
  });
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6701'], { home, profilesDoc }), null);

  // Re-decide after selecting beta or after association change, then unselect invalidates selectedProfileId
  const second = decideCvForJob(home, {}, { jobId: 'greenhouse:6701', now: NOW });
  assert.equal(second.profileId, 'alpha');
  unselectJobs(home, ['greenhouse:6701']);
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6701'], { home, profilesDoc }), null);
});
