import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareApply } from '../scripts/lib/apply.mjs';
import { bindApplicationsAccount, listJobs, selectJobs, unselectJobs } from '../scripts/lib/applications.mjs';
import { shortlistAutopilot } from '../scripts/lib/autopilot.mjs';
import {
  CV_MATCH_RULES_VERSION,
  CV_MATCH_THRESHOLD_PERCENT,
  CV_VARIANT_CONFIRM_THRESHOLD_PERCENT,
  buildCvDecisionRecord,
  buildManualCvChoice,
  currentCvDecision,
  cvDecisionGate,
  decideCvForJob,
  formatFitSummaryText,
  matchCvTags,
  normalizeTag,
  profileTags,
  profilesMatchFingerprint,
  recheckTailoredCopy,
  resolveCvDecision,
  unattendedMatchIssue,
} from '../scripts/lib/cv-match.mjs';
import { forgetDescription, pruneDescriptions, showJob, writeJobDescription } from '../scripts/lib/descriptions.mjs';
import { approveJobGaps } from '../scripts/lib/gap-approval.mjs';
import { prepareHandoff } from '../scripts/lib/handoff.mjs';
import { extractFitPayload, planInboxPush } from '../scripts/lib/inbox.mjs';
import { canonicalTagKey, extractJobTags, readJobTags } from '../scripts/lib/job-tags.mjs';
import { addLocalCv, readLocalCv } from '../scripts/lib/local-cv.mjs';
import { mergeJobs } from '../scripts/lib/jobs.mjs';
import { readOwnPdf } from '../scripts/lib/pdf.mjs';
import { enableApply, enableAutopilot, enableUnattended, setApplicant, setInboxUploadConsent, upsertProfile, useAutoPdf, useOwnPdf } from '../scripts/lib/settings.mjs';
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

test('empty or punctuation-only jobTags yield zero overlap and hold with no-job-tags', (t) => {
  const home = makeHome(t);
  for (const jobTags of [[], ['---', '   ', '///']]) {
    const score = matchCvTags({ cvTags: ['Flutter', 'Dart'], jobTags });
    assert.equal(score.matches, false);
    assert.equal(score.overlapShare, 0);
    assert.equal(score.overlapPercent, 0);
    assert.equal(score.jobTagCount, 0);
    assert.equal(score.needsVariantConfirm, false);

    const decision = decideCvForJob(home, {
      jobTags,
      candidates: [{ cvId: 'cv-1', tags: ['Flutter', 'Dart'] }],
    });
    assert.equal(decision.decision, 'hold');
    assert.equal(decision.action, 'hold');
    assert.equal(decision.holdKind, 'no-job-tags');
    assert.equal(decision.needsReview, true);
    assert.equal(decision.cvId, null);
    assert.match(decision.holdReason, /no recognizable job tags/i);
    assert.equal(decision.reviewReasons.some((r) => /no recognizable job tags/i.test(r)), true);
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
    JSON.stringify({ jobTags: ['Node.js', 'PostgreSQL', 'Redis', 'Docker'] }),
  );
  assert.equal(cliDecide.status, 0, cliDecide.stderr);
  const parsedDecide = JSON.parse(cliDecide.stdout);
  assert.equal(parsedDecide.decision, 'use cv-backend');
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
  assert.equal(noVocabTitle.action, 'hold');
  assert.equal(noVocabTitle.holdKind, 'no-job-tags');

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
    requirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: true,
    needsReview: false,
    reviewReasons: [],
    fitSummary: savedUse.fitSummary,
    candidateSource: 'input',
    chosenCandidate: {
      cvId: 'cv-a',
      profileId: 'p-a',
      tags: ['go', 'kafka'],
      tagSource: 'cv-tags',
      cvRevision: 'remote:unversioned',
      yearsOfExperience: null,
    },
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedUse.fingerprint,
    profilesFingerprint: savedUse.profilesFingerprint,
    profilesMatchFingerprint: savedUse.profilesMatchFingerprint,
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
    requirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: true,
    needsReview: false,
    reviewReasons: [],
    fitSummary: savedVariant.bestCandidate.fitSummary,
    candidateSource: 'input',
    chosenCandidate: {
      cvId: 'cv-a',
      profileId: 'p-a',
      tags: ['go'],
      tagSource: 'cv-tags',
      cvRevision: 'remote:unversioned',
      yearsOfExperience: null,
    },
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedVariant.fingerprint,
    profilesFingerprint: savedVariant.profilesFingerprint,
    profilesMatchFingerprint: savedVariant.profilesMatchFingerprint,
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
    requirements: [],
    genericOnly: false,
    keywordOnlySkills: false,
    unverifiedExternalCandidate: false,
    needsReview: false,
    reviewReasons: [],
    fitSummary: null,
    candidateSource: 'input',
    chosenCandidate: null,
    profileIds: ['mobile'],
    selectedProfileId: null,
    rulesVersion: CV_MATCH_RULES_VERSION,
    fingerprint: savedNoCandidates.fingerprint,
    profilesFingerprint: savedNoCandidates.profilesFingerprint,
    profilesMatchFingerprint: savedNoCandidates.profilesMatchFingerprint,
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

test('matchCvTags builds structured fitSummary headlines, counts, jobExcerpt, and honest cvSource', () => {
  const tenSkills = ['Go', 'Python', 'PostgreSQL', 'Redis', 'Docker', 'Kubernetes', 'AWS', 'Terraform', 'Kotlin', 'Swift'];
  const eight = matchCvTags({
    cvTags: tenSkills.slice(0, 8),
    jobTags: tenSkills,
    mustHaveGroups: [['Kotlin']],
    tagEvidence: { kotlin: 'Must have Kotlin', go: 'Go backend services' },
    cvExcerpts: { go: 'Built Go microservices for 4 years' },
  });
  assert.equal(eight.fitSummary.summary, 'fits 8 of 10, missing Kotlin, Swift');
  assert.equal(eight.fitSummary.metCount, 8);
  assert.equal(eight.fitSummary.missingCount, 2);
  assert.equal(eight.fitSummary.unclearCount, 0);
  assert.equal(eight.fitSummary.totalCount, 10);
  const goItem = eight.fitSummary.requirements.find((r) => r.id === 'skill:go');
  assert.equal(goItem.evidence.jobExcerpt, 'Go backend services');
  assert.equal(goItem.evidence.cvSource, 'cv-excerpt');
  assert.equal(goItem.evidence.cvEvidence, 'Built Go microservices for 4 years');
  const pgItem = eight.fitSummary.requirements.find((r) => r.id === 'skill:postgresql');
  assert.equal(pgItem.evidence.cvSource, 'cv-tags');

  const kw = matchCvTags({
    cvTags: ['Go', 'Python', 'PostgreSQL'],
    jobTags: ['Go', 'Python', 'PostgreSQL', 'Kotlin'],
    mustHaveGroups: [['Kotlin']],
    unverifiedRequirements: ['Active US security clearance required'],
    tagSource: 'search-keywords',
  });
  assert.equal(kw.fitSummary.summary, 'fits 3 of 5, missing Kotlin. Please check 1 more yourself, because your CV does not clearly show it: Active US security clearance required');
  const kwGo = kw.fitSummary.requirements.find((r) => r.id === 'skill:go');
  assert.equal(kwGo.evidence.cvSource, 'search-keywords');
  assert.match(kwGo.evidence.cvEvidence, /Search keyword only \(unverified\)/);
  assert.equal(kw.needsReview, true);

  const four = matchCvTags({
    cvTags: ['Go', 'Python'],
    jobTags: ['Go', 'Python', 'Kotlin'],
    unverifiedRequirements: ['Fluent in German required'],
  });
  assert.equal(four.fitSummary.summary, 'fits 2 of 4, missing Kotlin. Please check 1 more yourself, because your CV does not clearly show it: Fluent in German required');
});

test('general experience years evaluate met, missing, and unclear and invalidate on profile.yearsOfExperience change', (t) => {
  const reqs = [
    { id: 'skill:go', kind: 'skill', label: 'Go', tags: ['Go'], mandatory: false, minYears: null, excerpt: 'Go' },
    { id: 'experience:3', kind: 'experience', label: '3+ years experience', tags: [], mandatory: true, minYears: 3, excerpt: '3+ years of software engineering experience' },
  ];
  const met = matchCvTags({ cvTags: ['Go'], jobTags: ['Go'], requirements: reqs, yearsOfExperience: 5 });
  assert.equal(met.needsReview, false);
  assert.equal(met.fitSummary.metCount, 2);
  assert.equal(met.fitSummary.requirements[1].evidence.cvSource, 'profile-experience');

  const missing = matchCvTags({ cvTags: ['Go'], jobTags: ['Go'], requirements: reqs, yearsOfExperience: 2 });
  assert.equal(missing.needsReview, true);
  assert.equal(missing.fitSummary.missingCount, 1);
  assert.match(missing.reviewReasons[0], /2 years.*3\+ years/);

  const unclear = matchCvTags({ cvTags: ['Go'], jobTags: ['Go'], requirements: reqs, yearsOfExperience: null });
  assert.equal(unclear.needsReview, true);
  assert.equal(unclear.fitSummary.unclearCount, 1);

  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Go', 'PostgreSQL', 'AWS'],
      yearsOfExperience: 5,
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6801', {
    title: 'Software Engineer',
    description: 'Requirements\n- 3+ years of software engineering experience\n- Go\n- PostgreSQL\n- AWS',
  });
  const first = decideCvForJob(home, {}, { jobId: 'greenhouse:6801', now: NOW });
  assert.equal(first.needsReview, false);
  assert.equal(first.fitSummary.metCount, 4);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].yearsOfExperience = 2;
  });
  const job = readDocument(home, 'jobs').jobs['greenhouse:6801'];
  const profilesDoc = readDocument(home, 'profiles');
  assert.equal(currentCvDecision(job, { home, profilesDoc }), null);
  const resolved = resolveCvDecision(home, profilesDoc, job, { now: NOW });
  assert.equal(resolved.recomputed, true);
  assert.equal(resolved.decision.needsReview, true);
  assert.equal(resolved.decision.fitSummary.missingCount, 1);
});

test('skill-specific durations stay unclear even with matching skill tag and high general years', () => {
  const en = matchCvTags({
    cvTags: ['Kotlin', 'Flutter'],
    jobTags: ['Kotlin', 'Flutter'],
    yearsOfExperience: 8,
    requirements: [
      { id: 'skill-experience:kotlin:5', kind: 'skill-experience', label: '5+ years of Kotlin', tags: ['Kotlin'], mandatory: true, minYears: 5, excerpt: '5+ years of Kotlin' },
      { id: 'skill-experience:flutter:3', kind: 'skill-experience', label: '3+ years of Flutter', tags: ['Flutter'], mandatory: true, minYears: 3, excerpt: '3 năm kinh nghiệm Flutter' },
    ],
  });
  assert.equal(en.needsReview, true);
  assert.deepEqual(en.fitSummary.unclear, ['5+ years of Kotlin', '3+ years of Flutter']);
  assert.equal(en.fitSummary.requirements[0].status, 'unclear');
  assert.equal(en.fitSummary.requirements[1].status, 'unclear');

  const lacked = matchCvTags({
    cvTags: ['Go'],
    jobTags: ['Go', 'Kotlin'],
    yearsOfExperience: 8,
    requirements: [
      { id: 'skill-experience:kotlin:5', kind: 'skill-experience', label: '5+ years of Kotlin', tags: ['Kotlin'], mandatory: true, minYears: 5, excerpt: '5+ years of Kotlin' },
    ],
  });
  assert.equal(lacked.needsReview, true);
  assert.deepEqual(lacked.fitSummary.missing, ['5+ years of Kotlin']);
});

test('external candidate yearsOfExperience handles omitted, 0, conflicting, and invalid values', (t) => {
  const home = makeHome(t);
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-01T00:00:00Z', marker: 'backend' });
  writeGeneratedPdfFixture(home, 'cv-intern', { cvUpdatedAt: '2026-12-01T00:00:00Z', marker: 'intern' });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Go', 'PostgreSQL'],
      yearsOfExperience: 5,
      pdf: { autoGenerate: true },
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'intern',
      name: 'Intern',
      description: 'Intern',
      cvId: 'cv-intern',
      cvTitle: 'Intern CV',
      tags: ['Python'],
      yearsOfExperience: 0,
      pdf: { autoGenerate: true },
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6810', { title: 'Software Engineer', description: 'Requirements\n- 3+ years of software engineering experience\n- Go\n- PostgreSQL' });

  const omitted = decideCvForJob(home, {
    jobTags: ['Go', 'PostgreSQL'],
    candidates: [{ cvId: 'cv-backend', profileId: 'backend', tags: ['Go', 'PostgreSQL'], cvUpdatedAt: '2026-12-01T00:00:00Z' }],
  }, { jobId: 'greenhouse:6810', now: NOW });
  assert.equal(omitted.unverifiedExternalCandidate, false);
  assert.equal(omitted.chosenCandidate.yearsOfExperience, 5);
  assert.equal(omitted.needsReview, false);

  const zeroYears = decideCvForJob(home, {
    jobTags: ['Python'],
    candidates: [{ cvId: 'cv-intern', profileId: 'intern', tags: ['Python'], yearsOfExperience: 0, cvUpdatedAt: '2026-12-01T00:00:00Z' }],
  });
  assert.equal(zeroYears.unverifiedExternalCandidate, false);
  assert.equal(zeroYears.chosenCandidate.yearsOfExperience, 0);

  const conflicting = decideCvForJob(home, {
    jobTags: ['Go', 'PostgreSQL'],
    candidates: [{ cvId: 'cv-backend', profileId: 'backend', tags: ['Go', 'PostgreSQL'], yearsOfExperience: 7, cvUpdatedAt: '2026-12-01T00:00:00Z' }],
  }, { jobId: 'greenhouse:6810', now: NOW });
  assert.equal(conflicting.unverifiedExternalCandidate, true);

  for (const bad of [-1, 81, 'five']) {
    assert.throws(
      () => decideCvForJob(home, {
        jobTags: ['Go'],
        candidates: [{ cvId: 'cv-backend', profileId: 'backend', tags: ['Go'], yearsOfExperience: bad }],
      }),
      UserError,
    );
  }
});

test('explicit jobTags on a saved job with description cannot suppress mandatory description requirements', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Go', 'PostgreSQL'],
      yearsOfExperience: 2,
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6820', {
    title: 'Software Engineer',
    description: 'Requirements\n- 5+ years of software engineering experience\n- Must have Rust\n- Go\n- PostgreSQL',
  });
  const res = decideCvForJob(home, { jobTags: ['Go', 'PostgreSQL'] }, { jobId: 'greenhouse:6820', now: NOW });
  assert.equal(res.action, 'hold');
  assert.equal(res.holdKind, 'missing-must-have');
  assert.equal(res.cvId, null);
  assert.equal(res.bestCandidate.overlapPercent, 100);
  assert.equal(res.needsReview, true);
  assert.deepEqual(res.missingMustHaves, ['rust']);
  assert.match(res.holdReason, /rust/i);
  assert.equal(res.fitSummary.missing.includes('5+ years experience'), true);
});

test('explicit requirements decision stays fresh through currentCvDecision, selectJobs, and prepareApply', (t) => {
  const home = makeHome(t);
  mkdirSync(join(home, 'pdfs'), { recursive: true });
  writeFileSync(join(home, 'pdfs', 'backend.pdf'), Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n(Clean CV)\n%%EOF\n', 'latin1'));
  updateDocument(home, 'config', (config) => {
    setApplicant(config, {
      firstName: 'Alex',
      lastName: 'Tran',
      email: 'alex@example.com',
      phone: '+1 555 0100',
      location: 'Remote',
      cvId: 'cv-backend',
    }, { confirmed: true, now: NOW });
    enableApply(config, 'greenhouse', false, NOW);
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Go', 'PostgreSQL'],
      yearsOfExperience: 5,
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useOwnPdf(home, doc, 'backend', join(home, 'pdfs', 'backend.pdf'));
  });
  setupJob(home, 'greenhouse:6830', { title: 'Software Engineer', description: null });
  const dec = decideCvForJob(home, {
    jobTags: ['Go', 'PostgreSQL'],
    requirements: [
      { id: 'skill:go', kind: 'skill', label: 'Go', tags: ['Go'], mandatory: true, excerpt: 'Go' },
      { id: 'skill:postgresql', kind: 'skill', label: 'PostgreSQL', tags: ['PostgreSQL'], mandatory: false, excerpt: 'PostgreSQL' },
      { id: 'experience:3', kind: 'experience', label: '3+ years experience', tags: [], mandatory: true, minYears: 3, excerpt: '3+ years' },
    ],
  }, { jobId: 'greenhouse:6830', now: NOW });
  assert.equal(dec.action, 'use');
  const profilesDoc = readDocument(home, 'profiles');
  assert.ok(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:6830'], { home, profilesDoc }));

  const sel = selectJobs(home, ['greenhouse:6830'], 'backend', { now: NOW });
  assert.equal(sel.selected[0].cvMatch.fitSummary.metCount, 3);

  const plan = prepareApply(home, 'greenhouse:6830', { now: NOW });
  assert.equal(plan.cvDecision.fitSummary.metCount, 3);
});

test('v2->v3 migration preserves title must-haves at 75% and flags missing description file instead of fabricating a pass', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['mobile', 'flutter', 'dart'],
      search: { keywords: ['Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6840', { title: 'Mobile Engineer (Flutter, Dart, Kotlin)', description: null, profileId: 'mobile' });
  setupJob(home, 'greenhouse:6841', { title: 'Software Engineer', description: 'Requirements\n- Flutter\n- Dart', profileId: 'mobile' });
  const profilesDoc = readDocument(home, 'profiles');

  updateDocument(home, 'jobs', (doc) => {
    const titleJob = doc.jobs['greenhouse:6840'];
    titleJob.cvDecision = {
      ...buildCvDecisionRecord(home, profilesDoc, titleJob, {
        cvId: 'cv-mobile',
        profileId: 'mobile',
        overlapPercent: 75,
        jobTags: ['mobile', 'flutter', 'dart', 'kotlin'],
        jobTagSource: 'job-title',
        matchedTags: ['mobile', 'flutter', 'dart'],
      }, NOW),
      rulesVersion: 2,
    };
    const descJob = doc.jobs['greenhouse:6841'];
    descJob.cvDecision = {
      ...buildCvDecisionRecord(home, profilesDoc, descJob, {
        cvId: 'cv-mobile',
        profileId: 'mobile',
        overlapPercent: 100,
        jobTags: ['flutter', 'dart'],
        jobTagSource: 'job-description',
      }, NOW),
      rulesVersion: 2,
    };
    rmSync(join(home, descJob.descriptionFile));
  });

  const jobs = readDocument(home, 'jobs').jobs;
  const titleResolved = resolveCvDecision(home, profilesDoc, jobs['greenhouse:6840'], { now: NOW });
  assert.equal(titleResolved.recomputed, true);
  assert.equal(titleResolved.decision.overlapPercent, 75);
  assert.deepEqual(titleResolved.decision.missingMustHaves, ['kotlin']);
  assert.equal(titleResolved.decision.needsReview, true);
  assert.match(unattendedMatchIssue(titleResolved.decision) ?? '', /Missing must-have skills: kotlin/i);

  const missingDescResolved = resolveCvDecision(home, profilesDoc, jobs['greenhouse:6841'], { now: NOW });
  assert.equal(missingDescResolved.fresh, false);
  assert.equal(missingDescResolved.recomputed, false);
  assert.equal(missingDescResolved.staleReason, 'description-missing');
  assert.equal(missingDescResolved.decision, null);
});

test('forgetDescription and pruneDescriptions clear description-derived cvDecision and showJob suppresses stale fitSummary', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      tags: ['Backend', 'Go', 'PostgreSQL'],
      search: { keywords: ['Go'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6850', { title: 'Backend Engineer', description: 'Requirements\n- Go\n- PostgreSQL' });
  setupJob(home, 'greenhouse:6851', { title: 'Backend Engineer', description: 'Requirements\n- Go\n- PostgreSQL' });
  decideCvForJob(home, {}, { jobId: 'greenhouse:6850', now: NOW });
  decideCvForJob(home, {}, { jobId: 'greenhouse:6851', now: NOW });

  const shownFresh = showJob(home, 'greenhouse:6850');
  assert.equal(shownFresh.fitSummaryStale, false);
  assert.equal(shownFresh.fitSummary.metCount, 3);

  updateDocument(home, 'profiles', (doc) => {
    doc.profiles[0].tags = ['Rust'];
  });
  const shownStale = showJob(home, 'greenhouse:6850');
  assert.equal(shownStale.fitSummaryStale, true);
  assert.equal(shownStale.fitSummary, null);
  assert.equal(shownStale.job.cvDecision.fitSummary, undefined);

  forgetDescription(home, 'greenhouse:6850', { now: NOW });
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:6850'].cvDecision, undefined);

  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:6851'].status = 'closed';
    doc.jobs['greenhouse:6851'].closedAt = '2026-09-01T00:00:00.000Z';
  });
  updateDocument(home, 'jobs', (doc) => {
    pruneDescriptions(home, doc, { now: NOW });
  });
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:6851'].cvDecision, undefined);
});

test('Vietnamese job ad decideCvForJob end-to-end produces fitSummary and needsReview for unclear Vietnamese must-haves', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['mobile', 'flutter', 'dart'],
      yearsOfExperience: 4,
      search: { keywords: ['Flutter'], locations: ['Ho Chi Minh City'], workTypes: ['hybrid'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:6860', {
    title: 'Mobile Engineer',
    profileId: 'mobile',
    description: [
      'Yêu cầu công việc',
      '- Tối thiểu 3 năm kinh nghiệm phát triển phần mềm',
      '- 3 năm kinh nghiệm Flutter',
      '- Thành thạo tiếng Anh',
      'Kỹ năng bắt buộc',
      '- Flutter, Dart',
    ].join('\n'),
  });
  const res = decideCvForJob(home, {}, { jobId: 'greenhouse:6860', now: NOW });
  assert.equal(res.action, 'use');
  assert.equal(res.needsReview, true);
  assert.ok(res.fitSummary.met.includes('3+ years experience'));
  assert.ok(res.fitSummary.unclear.includes('3+ years of flutter'));
  assert.ok(res.fitSummary.unclear.some((item) => /tiếng Anh/i.test(item)));
  assert.match(res.fitSummary.summary, /^fits \d+ of \d+\. Please check 2 more yourself, because your CV does not clearly show them: .+; .+$/);
});

test('generating a PDF keeps an input-candidate decision on a tagless profile unless CV, profile, or job changed', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      search: { keywords: ['Java'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'backend');
  });
  setupJob(home, 'greenhouse:7010', {
    title: 'Backend Engineer',
    profileId: 'backend',
    description: 'Requirements\n- Python\n- PostgreSQL\n- AWS',
  });

  const decided = decideCvForJob(home, {
    candidates: [{
      cvId: 'cv-backend',
      profileId: 'backend',
      cvUpdatedAt: '2026-12-08 09:00:00',
      tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
    }],
  }, { jobId: 'greenhouse:7010', now: NOW });
  assert.equal(decided.action, 'use');
  assert.equal(decided.cvId, 'cv-backend');
  const originalMatchFp = profilesMatchFingerprint(home, readDocument(home, 'profiles'));
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:7010'].cvDecision.profilesMatchFingerprint, originalMatchFp);

  // Write generated PDF with cvUpdatedAt <= decidedAt -> saved decision survives with refreshed profilesFingerprint
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Backend' });
  const profilesAfterPdf = readDocument(home, 'profiles');
  assert.equal(profilesMatchFingerprint(home, profilesAfterPdf), originalMatchFp);
  const jobAfterPdf = readDocument(home, 'jobs').jobs['greenhouse:7010'];
  const kept = resolveCvDecision(home, profilesAfterPdf, jobAfterPdf, { now: '2026-12-08T10:05:00.000Z' });
  assert.equal(kept.fresh, true);
  assert.equal(kept.recomputed, true);
  assert.equal(kept.staleReason, 'pdf-changed');
  assert.equal(kept.decision.action, 'use');
  assert.equal(kept.decision.cvId, 'cv-backend');
  assert.equal(kept.decision.overlapPercent, 100);
  assert.notEqual(kept.decision.profilesFingerprint, jobAfterPdf.cvDecision.profilesFingerprint);

  // PDF updated later than decidedAt -> saved decision is NOT kept
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T10:01:00.000Z', marker: 'Backend v2' });
  const newerPdf = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:7010'], { now: '2026-12-08T10:05:00.000Z' });
  assert.notEqual(newerPdf.staleReason, 'pdf-changed');
  assert.notEqual(newerPdf.decision?.action, 'use');

  // Reset PDF to earlier time and re-save decision, then change profile yearsOfExperience -> NOT kept
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Backend' });
  decideCvForJob(home, {
    candidates: [{ cvId: 'cv-backend', profileId: 'backend', cvUpdatedAt: '2026-12-08 09:00:00', tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'] }],
  }, { jobId: 'greenhouse:7010', now: NOW });
  updateDocument(home, 'profiles', (doc) => { doc.profiles[0].yearsOfExperience = 5; });
  const yearsChanged = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:7010'], { now: '2026-12-08T10:05:00.000Z' });
  assert.notEqual(yearsChanged.staleReason, 'pdf-changed');

  // Change profile tags -> NOT kept
  updateDocument(home, 'profiles', (doc) => { doc.profiles[0].tags = ['Go']; });
  const tagsChanged = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:7010'], { now: '2026-12-08T10:05:00.000Z' });
  assert.notEqual(tagsChanged.staleReason, 'pdf-changed');

  // Decision with zoneless cvUpdatedAt equal to PDF ISO time is not unverifiedExternalCandidate
  updateDocument(home, 'profiles', (doc) => { doc.profiles[0].tags = ['Backend', 'Python', 'PostgreSQL', 'AWS']; });
  const zonelessVerified = decideCvForJob(home, {
    candidates: [{
      cvId: 'cv-backend',
      profileId: 'backend',
      cvUpdatedAt: '2026-12-08 09:00:00',
      tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
    }],
  }, { jobId: 'greenhouse:7010', now: NOW });
  assert.equal(zonelessVerified.unverifiedExternalCandidate, false);

  // Change job title -> NOT kept (job-changed)
  const jobWithChangedTitle = { ...readDocument(home, 'jobs').jobs['greenhouse:7010'], title: 'Staff Java Engineer' };
  const titleChanged = resolveCvDecision(home, readDocument(home, 'profiles'), jobWithChangedTitle, { now: '2026-12-08T10:05:00.000Z' });
  assert.equal(titleChanged.fresh, false);
  assert.equal(titleChanged.staleReason, 'job-changed');
});

test('formatFitSummaryText handles multiple unclear items, mandatory priority, 100-char label cuts, and stays under 2000 chars', () => {
  assert.equal(formatFitSummaryText([]), 'no requirements extracted');

  const multiUnclear = formatFitSummaryText([
    { status: 'met', label: 'Python', mandatory: true },
    { status: 'unclear', label: 'Optional nice to have', mandatory: false },
    { status: 'unclear', label: 'Must have clearance', mandatory: true },
    { status: 'unclear', label: '3+ years of Go', mandatory: true },
    { status: 'unclear', label: 'Must speak Japanese', mandatory: true },
  ]);
  assert.equal(
    multiUnclear,
    'fits 1 of 5. Please check 4 more yourself, because your CV does not clearly show them: Must have clearance; 3+ years of Go; Must speak Japanese +1 more',
  );

  const longMissing = 'M'.repeat(120);
  const longUnclear = 'U'.repeat(120);
  const cut = formatFitSummaryText([
    { status: 'missing', label: longMissing, mandatory: true },
    { status: 'unclear', label: longUnclear, mandatory: true },
  ]);
  assert.equal(
    cut,
    `fits 0 of 2, missing ${'M'.repeat(97)}.... Please check 1 more yourself, because your CV does not clearly show it: ${'U'.repeat(97)}...`,
  );

  const worst = [
    ...Array.from({ length: 20 }, (_, i) => ({ status: 'missing', label: `Missing-${i}-${'x'.repeat(250)}`, mandatory: i < 5 })),
    ...Array.from({ length: 20 }, (_, i) => ({ status: 'unclear', label: `Unclear-${i}-${'y'.repeat(250)}`, mandatory: i < 5 })),
  ];
  const worstText = formatFitSummaryText(worst);
  assert.ok(worstText.length < 2000, `expected < 2000, got ${worstText.length}`);
  assert.match(worstText, /fits 0 of 40, missing .+\.\.\. \+17 more\. Please check 20 more yourself, because your CV does not clearly show them: .+\.\.\. \+17 more$/);
});

test('legacy decision without profilesMatchFingerprint survives PDF generation unless tags changed or older PDF existed', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend roles',
      cvId: 'cv-backend',
      cvTitle: 'Backend CV',
      search: { keywords: ['Java'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'backend');
    upsertProfile(doc, {
      id: 'frontend',
      name: 'Frontend',
      description: 'Frontend roles',
      cvId: 'cv-frontend',
      cvTitle: 'Frontend CV',
      search: { keywords: ['React'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'frontend');
  });
  setupJob(home, 'greenhouse:7020', {
    title: 'Backend Engineer',
    profileId: 'backend',
    description: 'Requirements\n- Python\n- PostgreSQL\n- AWS',
  });

  decideCvForJob(home, {
    candidates: [{
      cvId: 'cv-backend',
      profileId: 'backend',
      cvUpdatedAt: '2026-12-08 09:00:00',
      tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
    }],
  }, { jobId: 'greenhouse:7020', now: NOW });

  // Simulate decision saved before profilesMatchFingerprint existed
  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs['greenhouse:7020'].cvDecision.profilesMatchFingerprint;
  });

  // Both chosen PDF and another pdf-auto profile's PDF are made -> still kept, and profilesMatchFingerprint is populated
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Backend' });
  writeGeneratedPdfFixture(home, 'cv-frontend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Frontend' });
  const profilesDoc = readDocument(home, 'profiles');
  const kept = resolveCvDecision(home, profilesDoc, readDocument(home, 'jobs').jobs['greenhouse:7020'], { now: '2026-12-08T10:05:00.000Z' });
  assert.equal(kept.fresh, true);
  assert.equal(kept.recomputed, true);
  assert.equal(kept.staleReason, 'pdf-changed');
  assert.equal(kept.decision.cvId, 'cv-backend');
  assert.equal(kept.decision.profilesMatchFingerprint, profilesMatchFingerprint(home, profilesDoc));

  // Old decision without field is NOT kept when profile tags changed
  updateDocument(home, 'profiles', (doc) => { doc.profiles[0].tags = ['Go']; });
  const tagsChanged = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:7020'], { now: '2026-12-08T10:05:00.000Z' });
  assert.notEqual(tagsChanged.staleReason, 'pdf-changed');
  assert.notEqual(tagsChanged.decision?.action, 'use');

  // Old decision without field is NOT kept when an older PDF already existed at decide time
  updateDocument(home, 'profiles', (doc) => { delete doc.profiles[0].tags; });
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T08:00:00.000Z', marker: 'Backend Old' });
  decideCvForJob(home, {
    candidates: [{
      cvId: 'cv-backend',
      profileId: 'backend',
      cvUpdatedAt: '2026-12-08 08:00:00',
      tags: ['Backend', 'Python', 'PostgreSQL', 'AWS'],
    }],
  }, { jobId: 'greenhouse:7020', now: NOW });
  updateDocument(home, 'jobs', (doc) => {
    delete doc.jobs['greenhouse:7020'].cvDecision.profilesMatchFingerprint;
  });
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Backend Updated' });
  const olderPdfExisted = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:7020'], { now: '2026-12-08T10:05:00.000Z' });
  assert.notEqual(olderPdfExisted.staleReason, 'pdf-changed');
  assert.notEqual(olderPdfExisted.decision?.action, 'use');
});

test('title-first multi-CV choice handles F9 Flutter vs Full Stack, below-60% refusal, Full Stack mentioning Flutter, and Mobile Developer', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-flutter',
      cvTitle: 'Flutter Mobile CV',
      tags: ['Flutter', 'Dart', 'Mobile', 'AWS', 'PostgreSQL'],
      search: { keywords: ['Flutter', 'Mobile Developer'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full Stack',
      description: 'Full Stack web',
      cvId: 'cv-fullstack',
      cvTitle: 'Full Stack CV',
      tags: ['Full Stack', 'TypeScript', 'Node.js', 'PostgreSQL', 'AWS'],
      search: { keywords: ['Full Stack', 'Node.js'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });

  // 1a. Flutter Developer job mostly TypeScript, Node.js, PostgreSQL, AWS: Flutter reaches 60% while Full Stack reaches 80% -> Flutter wins
  setupJob(home, 'greenhouse:8101', {
    title: 'Flutter Developer',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- TypeScript\n- Node.js\n- PostgreSQL\n- AWS',
  });
  const flutter60 = decideCvForJob(home, {
    jobTags: ['Flutter', 'TypeScript', 'Node.js', 'PostgreSQL', 'AWS'],
  }, { jobId: 'greenhouse:8101', now: NOW });
  assert.equal(flutter60.action, 'use');
  assert.equal(flutter60.cvId, 'cv-flutter');
  assert.equal(flutter60.overlapPercent, 60);
  assert.equal(flutter60.choiceBasis, 'title');
  assert.equal(flutter60.choiceUnclear, false);
  assert.match(flutter60.choiceReason, /Flutter Mobile CV.*60% skill match/);
  const selectedFlutter = selectJobs(home, ['greenhouse:8101'], 'mobile', { now: NOW });
  assert.equal(selectedFlutter.selected[0].cvCheck.ok, true);
  assert.equal(selectedFlutter.selected[0].cvMatch.choiceReason, flutter60.choiceReason);

  // 1b. Flutter Developer job where Flutter CV reaches only 20% while Full Stack reaches 80% -> Flutter ranks first, action needs-variant
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles.find((p) => p.id === 'mobile').tags = ['Flutter', 'Dart'];
  });
  setupJob(home, 'greenhouse:8102', {
    title: 'Flutter Developer',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- TypeScript\n- Node.js\n- PostgreSQL\n- AWS',
  });
  const flutter20 = decideCvForJob(home, {
    jobTags: ['Flutter', 'TypeScript', 'Node.js', 'PostgreSQL', 'AWS'],
  }, { jobId: 'greenhouse:8102', now: NOW });
  assert.equal(flutter20.action, 'needs-variant');
  assert.equal(flutter20.cvId, null);
  assert.equal(flutter20.bestCandidate.cvId, 'cv-flutter');
  assert.equal(flutter20.bestCandidate.overlapPercent, 20);
  assert.equal(flutter20.choiceBasis, 'title');
  assert.match(flutter20.choiceReason, /another CV was not used in its place/i);
  assert.throws(
    () => selectJobs(home, ['greenhouse:8102'], 'mobile', { now: NOW }),
    (err) => err instanceof UserError && /another CV was not used in its place/i.test(err.message),
  );
  assert.throws(
    () => selectJobs(home, ['greenhouse:8102'], 'fullstack', { now: NOW }),
    (err) => err instanceof UserError && /another CV was not used in its place/i.test(err.message),
  );

  // 2. Full Stack Developer job that mentions Flutter once in description -> Full Stack wins even if Flutter CV has higher overlap
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles.find((p) => p.id === 'mobile').tags = ['Flutter', 'TypeScript', 'Node.js', 'PostgreSQL', 'AWS'];
    doc.profiles.find((p) => p.id === 'fullstack').tags = ['Full Stack', 'TypeScript', 'Node.js', 'PostgreSQL'];
  });
  setupJob(home, 'greenhouse:8103', {
    title: 'Full Stack Developer',
    profileId: 'fullstack',
    description: 'Requirements\n- TypeScript\n- Node.js\n- PostgreSQL\n- AWS\nNice to have: Flutter awareness',
  });
  const fullstackJob = decideCvForJob(home, {}, { jobId: 'greenhouse:8103', now: NOW });
  assert.equal(fullstackJob.action, 'use');
  assert.equal(fullstackJob.cvId, 'cv-fullstack');
  assert.equal(fullstackJob.choiceBasis, 'title');
  assert.equal(fullstackJob.choiceUnclear, false);

  // 3. Mobile Developer -> picks Mobile CV via stored keywords/category/tags
  setupJob(home, 'greenhouse:8104', {
    title: 'Mobile Developer',
    profileId: 'mobile',
    description: 'Requirements\n- Mobile\n- TypeScript\n- PostgreSQL',
  });
  const mobileJob = decideCvForJob(home, {}, { jobId: 'greenhouse:8104', now: NOW });
  assert.equal(mobileJob.action, 'use');
  assert.equal(mobileJob.cvId, 'cv-flutter');
  assert.equal(mobileJob.choiceBasis, 'title');
});

test('multi-CV unclear title (Flutter + Node.js), manual override lifecycle, PDF preservation, and 3-CV rule', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    config.browser.signedInAt = NOW;
    config.autoSubmit = { dailyCap: 5, riskAcceptedAt: NOW };
    setApplicant(config, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+15550100',
      location: 'Remote, United States',
      cvId: 'cv-mobile',
    }, { confirmed: true, now: NOW });
  });
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-flutter',
      cvTitle: 'Flutter Mobile CV',
      tags: ['Mobile', 'Flutter', 'Dart', 'AWS'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'mobile');
    upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full Stack',
      description: 'Full Stack web',
      cvId: 'cv-fullstack',
      cvTitle: 'Full Stack CV',
      tags: ['Full Stack', 'Node.js', 'TypeScript', 'AWS'],
      search: { keywords: ['Full Stack', 'Node.js'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'fullstack');
    upsertProfile(doc, {
      id: 'unfit',
      name: 'Unfit',
      description: 'Python only',
      cvId: 'cv-python',
      cvTitle: 'Python CV',
      tags: ['Python'],
      search: { keywords: ['Python'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'unfit');
  });
  writeGeneratedPdfFixture(home, 'cv-flutter', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Flutter' });
  writeGeneratedPdfFixture(home, 'cv-fullstack', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'FullStack' });
  writeGeneratedPdfFixture(home, 'cv-python', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Python' });

  setupJob(home, 'greenhouse:8201', {
    title: 'Full Stack Mobile Engineer',
    profileId: 'fullstack',
    description: 'Requirements\n- Flutter\n- Node.js\n- AWS\n- Dart',
  });

  const decided = decideCvForJob(home, {
    jobTags: ['Flutter', 'Node.js', 'AWS', 'Dart'],
    candidates: [
      { cvId: 'cv-flutter', profileId: 'mobile', cvTitle: 'Flutter Mobile CV', tags: ['Mobile', 'Flutter', 'Dart', 'AWS'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Full Stack', 'Node.js', 'AWS', 'Dart'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
      { cvId: 'cv-python', profileId: 'unfit', cvTitle: 'Python CV', tags: ['Python'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
    ],
  }, { jobId: 'greenhouse:8201', now: NOW });

  assert.equal(decided.action, 'use');
  assert.equal(decided.cvId, 'cv-fullstack');
  assert.equal(decided.overlapPercent, 75);
  assert.equal(decided.choiceUnclear, true);
  assert.equal(decided.needsReview, true);
  assert.ok(decided.reviewReasons.some((r) => r.includes('Flutter Mobile CV') && r.includes('Full Stack CV')));
  assert.match(unattendedMatchIssue(decided) ?? '', /paused for review/);

  // Unattended selectJobs and autopilot shortlist must refuse/hold unclear multi-CV choice
  assert.throws(
    () => selectJobs(home, ['greenhouse:8201'], 'fullstack', { now: NOW, unattended: true }),
    (err) => err instanceof UserError && /paused for review/i.test(err.message),
  );
  const autoRun = shortlistAutopilot(home, { now: NOW });
  assert.equal(autoRun.selected.length, 0);
  assert.equal(autoRun.needsReview.length, 1);
  assert.equal(autoRun.needsReview[0].choiceReason, decided.choiceReason);

  // Manual selectJobs refuses unfit CV (< 60%)
  assert.throws(
    () => selectJobs(home, ['greenhouse:8201'], 'unfit', { now: NOW }),
    (err) => err instanceof UserError && /chose cv-fullstack/i.test(err.message),
  );

  // Manual selectJobs accepts EITHER fitting CV ('mobile') and updates cvDecision honestly
  const manualSel = selectJobs(home, ['greenhouse:8201'], 'mobile', { now: NOW });
  assert.equal(manualSel.selected[0].cvCheck.ok, true);
  assert.equal(manualSel.selected[0].cvMatch.needsReview, true);
  assert.equal(manualSel.selected[0].cvMatch.overlapPercent, 75);
  assert.match(manualSel.selected[0].cvMatch.choiceReason, /Chosen by you.*Flutter Mobile CV/);

  const savedAfterManual = readDocument(home, 'jobs').jobs['greenhouse:8201'].cvDecision;
  assert.equal(savedAfterManual.choiceBasis, 'manual');
  assert.equal(savedAfterManual.cvId, 'cv-flutter');
  assert.equal(savedAfterManual.profileId, 'mobile');
  assert.equal(savedAfterManual.selectedProfileId, 'mobile');
  assert.equal(savedAfterManual.needsReview, true);

  // Survives PDF-only refresh (writeGeneratedPdfFixture with same cvUpdatedAt <= decidedAt)
  writeGeneratedPdfFixture(home, 'cv-flutter', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Flutter PDF refreshed' });
  const preparedAssisted = prepareApply(home, 'greenhouse:8201', { unattended: false, now: '2026-12-08T10:05:00.000Z' });
  assert.equal(preparedAssisted.gates.find((g) => g.gate === 'cv').ok, true);
  assert.equal(preparedAssisted.cvDecision.cvId, 'cv-flutter');
  assert.equal(preparedAssisted.cvDecision.choiceReason, savedAfterManual.choiceReason);

  // Stays blocked for unattended prepareApply
  const preparedAuto = prepareApply(home, 'greenhouse:8201', { unattended: true, now: '2026-12-08T10:05:00.000Z' });
  assert.equal(preparedAuto.gates.find((g) => g.gate === 'unattended').ok, false);

  // Invalidates on job unselect
  unselectJobs(home, ['greenhouse:8201']);
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:8201'], { home }), null);
  const resolvedAfterUnselect = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:8201'], { now: '2026-12-08T10:10:00.000Z' });
  assert.notEqual(resolvedAfterUnselect.decision.choiceBasis, 'manual');
  assert.equal(resolvedAfterUnselect.decision.choiceUnclear, true);

  // Re-select mobile then test invalidation on profile keyword/name edit
  decideCvForJob(home, {}, { jobId: 'greenhouse:8201', now: NOW });
  selectJobs(home, ['greenhouse:8201'], 'mobile', { now: NOW });
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles.find((p) => p.id === 'mobile').search.keywords = ['Swift'];
  });
  const afterKeywordEdit = resolveCvDecision(home, readDocument(home, 'profiles'), readDocument(home, 'jobs').jobs['greenhouse:8201'], { now: '2026-12-08T10:10:00.000Z' });
  assert.notEqual(afterKeywordEdit.staleReason, 'pdf-changed');
  assert.notEqual(afterKeywordEdit.decision.choiceBasis, 'manual');

  // 3-CV rule: two match title ('Flutter' + 'Node.js'), third CV ('Cloud') scores higher -> skill counting across all 3 wins
  const threeCv = decideCvForJob(home, {
    jobTitle: 'Full Stack (Flutter + Node.js)',
    jobTags: ['Flutter', 'Node.js', 'AWS', 'Kubernetes', 'Terraform'],
    candidates: [
      { cvId: 'cv-flutter', cvTitle: 'Flutter CV', tags: ['Flutter'] },
      { cvId: 'cv-node', cvTitle: 'Node.js CV', tags: ['Node.js'] },
      { cvId: 'cv-cloud', cvTitle: 'Cloud CV', tags: ['AWS', 'Kubernetes', 'Terraform', 'Node.js'] },
    ],
  });
  assert.equal(threeCv.action, 'use');
  assert.equal(threeCv.cvId, 'cv-cloud');
  assert.equal(threeCv.choiceUnclear, true);
  assert.equal(threeCv.needsReview, true);
});

test('generic Software Engineer title, Vietnamese IT & non-IT titles, and single-CV invariance', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['Flutter', 'Dart', 'Mobile', 'AWS'],
      search: { keywords: ['Flutter', 'Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full Stack',
      description: 'Full Stack web',
      cvId: 'cv-fullstack',
      cvTitle: 'Full Stack CV',
      tags: ['Full Stack', 'Node.js', 'TypeScript', 'AWS'],
      search: { keywords: ['Full Stack', 'Node.js'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });

  // Generic title with 1 fitting CV -> clean pick (needsReview: false)
  const genericOneFit = decideCvForJob(home, {
    jobTitle: 'Software Engineer',
    jobTags: ['Node.js', 'TypeScript', 'AWS'],
  });
  assert.equal(genericOneFit.action, 'use');
  assert.equal(genericOneFit.cvId, 'cv-fullstack');
  assert.equal(genericOneFit.choiceUnclear, false);
  assert.equal(genericOneFit.needsReview, false);

  // Generic title with 2 fitting CVs -> choiceUnclear: true, needsReview: true
  const genericTwoFit = decideCvForJob(home, {
    jobTitle: 'Software Engineer',
    jobTags: ['Flutter', 'Node.js', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Node.js', 'AWS'] },
    ],
  });
  assert.equal(genericTwoFit.action, 'use');
  assert.equal(genericTwoFit.choiceUnclear, true);
  assert.equal(genericTwoFit.needsReview, true);

  // Vietnamese titles
  const vnFlutter = decideCvForJob(home, {
    jobTitle: 'Lập trình viên Flutter',
    jobTags: ['Flutter', 'Node.js', 'TypeScript', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'Node.js', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Flutter', 'Node.js', 'TypeScript', 'AWS'] },
    ],
  });
  assert.equal(vnFlutter.cvId, 'cv-mobile');
  assert.equal(vnFlutter.choiceBasis, 'title');

  const vnMobileDiacritic = decideCvForJob(home, {
    jobTitle: 'Lập trình viên Di động',
    jobTags: ['Mobile', 'Node.js', 'TypeScript', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Mobile', 'Node.js', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Mobile', 'Node.js', 'TypeScript', 'AWS'] },
    ],
  });
  assert.equal(vnMobileDiacritic.cvId, 'cv-mobile');
  assert.equal(vnMobileDiacritic.choiceBasis, 'title');

  const vnMobilePlain = decideCvForJob(home, {
    jobTitle: 'Lap trinh vien di dong',
    jobTags: ['Mobile', 'Node.js', 'TypeScript', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Mobile', 'Node.js', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Mobile', 'Node.js', 'TypeScript', 'AWS'] },
    ],
  });
  assert.equal(vnMobilePlain.cvId, 'cv-mobile');

  const vnFullstack = decideCvForJob(home, {
    jobTitle: 'Lập trình viên Fullstack',
    jobTags: ['Flutter', 'Node.js', 'TypeScript', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'Node.js', 'TypeScript', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Node.js', 'TypeScript', 'AWS'] },
    ],
  });
  assert.equal(vnFullstack.cvId, 'cv-fullstack');
  assert.equal(vnFullstack.choiceBasis, 'title');

  const vnBoth = decideCvForJob(home, {
    jobTitle: 'Lập trình viên Fullstack (Flutter + Node.js)',
    jobTags: ['Flutter', 'Node.js', 'TypeScript', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'AWS'] },
      { cvId: 'cv-fullstack', profileId: 'fullstack', cvTitle: 'Full Stack CV', tags: ['Node.js', 'TypeScript', 'AWS'] },
    ],
  });
  assert.equal(vnBoth.cvId, 'cv-fullstack');
  assert.equal(vnBoth.choiceUnclear, true);
  assert.equal(vnBoth.needsReview, true);

  // Non-IT Vietnamese role pair (zero hard-coding)
  const vnAccounting = decideCvForJob(home, {
    jobTitle: 'Kế toán trưởng',
    jobTags: ['Accounting', 'Tax', 'Excel'],
    candidates: [
      { cvId: 'cv-ketoan', cvTitle: 'CV Kế toán', keywords: ['Kế toán'], tags: ['Accounting', 'Tax'] },
      { cvId: 'cv-nhansu', cvTitle: 'CV Nhân sự', keywords: ['Nhân sự'], tags: ['Accounting', 'Tax', 'Excel'] },
    ],
  });
  assert.equal(vnAccounting.cvId, 'cv-ketoan');
  assert.equal(vnAccounting.choiceBasis, 'title');

  const vnHr = decideCvForJob(home, {
    jobTitle: 'Chuyên viên Nhân sự',
    jobTags: ['Recruiting', 'Payroll', 'HRIS'],
    candidates: [
      { cvId: 'cv-ketoan', cvTitle: 'CV Kế toán', keywords: ['Kế toán'], tags: ['Recruiting', 'Payroll', 'HRIS'] },
      { cvId: 'cv-nhansu', cvTitle: 'CV Nhân sự', keywords: ['Nhân sự'], tags: ['Recruiting', 'Payroll'] },
    ],
  });
  assert.equal(vnHr.cvId, 'cv-nhansu');
  assert.equal(vnHr.choiceBasis, 'title');

  // Single-CV invariance on Vietnamese mobile title and v3->v4 tagless external match upgrade
  const singleHome = makeHome(t);
  updateDocument(singleHome, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      search: { keywords: ['Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'mobile');
  });
  setupJob(singleHome, 'greenhouse:8301', {
    title: 'Lập trình viên Di động',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- Dart',
  });
  const singleRes = decideCvForJob(singleHome, {
    candidates: [{ cvId: 'cv-mobile', profileId: 'mobile', cvUpdatedAt: '2026-12-08T09:00:00.000Z', tags: ['Flutter', 'Dart'] }],
  }, { jobId: 'greenhouse:8301', now: NOW });
  assert.equal(singleRes.action, 'use');
  assert.equal(singleRes.overlapPercent, 100);
  assert.equal(Object.hasOwn(singleRes, 'choiceReason'), false);
  assert.equal(Object.hasOwn(singleRes, 'choiceUnclear'), false);
  const singleSaved = readDocument(singleHome, 'jobs').jobs['greenhouse:8301'].cvDecision;
  assert.equal(Object.hasOwn(singleSaved, 'choiceReason'), false);
  assert.equal(Object.hasOwn(singleSaved, 'choiceUnclear'), false);
  assert.equal(Object.hasOwn(singleSaved, 'evaluatedCandidates'), false);

  // Simulate v3 external match on tagless profile before v4 upgrade
  const v3Fingerprint = createHash('sha256').update(JSON.stringify({
    rulesVersion: 3,
    profiles: [{
      id: 'mobile',
      cvId: 'cv-mobile',
      tags: ['mobile'],
      tagSource: 'search-keywords',
      cvRevision: 'remote:unversioned',
      yearsOfExperience: null,
    }],
  })).digest('hex');
  updateDocument(singleHome, 'jobs', (doc) => {
    doc.jobs['greenhouse:8301'].cvDecision = {
      ...singleSaved,
      rulesVersion: 3,
      profilesMatchFingerprint: v3Fingerprint,
      profilesFingerprint: v3Fingerprint,
    };
  });
  const upgraded = resolveCvDecision(singleHome, readDocument(singleHome, 'profiles'), readDocument(singleHome, 'jobs').jobs['greenhouse:8301'], { now: NOW });
  assert.equal(upgraded.fresh, true);
  assert.equal(upgraded.decision.action, 'use');
  assert.equal(upgraded.decision.cvId, 'cv-mobile');
  assert.equal(upgraded.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(Object.hasOwn(upgraded.decision, 'choiceReason'), false);
});

test('targetCategory, evaluatedCandidates conflict isolation, tailored-copy override, rules safety, and full choiceReason propagation', async (t) => {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    config.browser.signedInAt = NOW;
    config.autoSubmit = { dailyCap: 5, riskAcceptedAt: NOW };
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
    setApplicant(config, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+15550100',
      location: 'Remote, United States',
      cvId: 'cv-mobile',
    }, { confirmed: true, now: NOW });
  });
  bindApplicationsAccount(home, { account: { email: 'ada@example.com' } }, { now: NOW });

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'backend',
      name: 'Backend',
      description: 'Backend',
      cvId: 'cv-backend',
      cvTitle: 'Untitled CV',
      // Local tags intentionally pass Flutter, while external candidate tags will fail
      tags: ['Flutter', 'Dart', 'AWS'],
      search: {
        keywords: ['Backend'],
        locations: ['Remote'],
        workTypes: ['remote'],
        excludedLevels: ['director'],
      },
    }, NOW);
    useAutoPdf(doc, 'backend');
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Flutter mobile roles',
      cvId: 'cv-mobile',
      cvTitle: 'Untitled CV',
      // Local profile is tagless, while external candidate tags pass
      search: {
        keywords: ['Mobile'],
        locations: ['Remote'],
        workTypes: ['remote'],
      },
    }, NOW);
    useAutoPdf(doc, 'mobile');
    upsertProfile(doc, {
      id: 'mobile-copy',
      name: 'Mobile Copy',
      description: 'Tailored mobile copy',
      cvId: 'cv-mobile-copy',
      cvTitle: 'Mobile Copy CV',
      basedOnCvId: 'cv-mobile',
      review: { verdict: 'passed', protectedFieldsMatch: true },
      tags: ['Flutter', 'Dart', 'AWS', 'Node.js'],
      search: { keywords: ['Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'mobile-copy');
  });
  writeGeneratedPdfFixture(home, 'cv-backend', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Backend' });
  writeGeneratedPdfFixture(home, 'cv-mobile', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Mobile' });
  writeGeneratedPdfFixture(home, 'cv-mobile-copy', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'MobileCopy' });

  setupJob(home, 'greenhouse:8401', {
    title: 'Mobile Developer',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS\nMust have:\n- 5+ years of Flutter',
  });

  // External candidates use targetCategory with generic cvTitle 'Untitled CV'
  const decided = decideCvForJob(home, {
    jobTags: ['Flutter', 'Dart', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Untitled CV', targetCategory: 'Mobile', tags: ['Flutter', 'Dart', 'AWS'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
      { cvId: 'cv-backend', profileId: 'backend', cvTitle: 'Untitled CV', targetCategory: 'Backend', tags: ['Go'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
    ],
  }, { jobId: 'greenhouse:8401', now: NOW });
  assert.equal(decided.action, 'use');
  assert.equal(decided.cvId, 'cv-mobile');
  assert.equal(decided.choiceBasis, 'title');
  assert.equal(decided.needsReview, true);

  // Conflicting remote vs local tags: failing remote tag ('cv-backend' has ['Go']) cannot be promoted by passing local tags
  assert.throws(
    () => selectJobs(home, ['greenhouse:8401'], 'backend', { now: NOW }),
    (err) => err instanceof UserError && /chose cv-mobile/i.test(err.message),
  );

  // Reverse conflict: passing remote tag on tagless local profile ('cv-mobile') CAN be manually chosen when another CV won
  setupJob(home, 'greenhouse:8402', {
    title: 'Software Engineer',
    profileId: 'backend',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS',
  });
  decideCvForJob(home, {
    jobTags: ['Flutter', 'Dart', 'AWS'],
    candidates: [
      { cvId: 'cv-backend', profileId: 'backend', cvTitle: 'Backend CV', tags: ['Flutter', 'Dart', 'AWS'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'Dart'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
    ],
  }, { jobId: 'greenhouse:8402', now: NOW });
  const manualTagless = selectJobs(home, ['greenhouse:8402'], 'mobile', { now: NOW });
  assert.equal(manualTagless.selected[0].cvCheck.ok, true);
  assert.equal(manualTagless.selected[0].cvMatch.needsReview, true);
  assert.match(manualTagless.selected[0].cvMatch.choiceReason, /Chosen by you/);

  // Tailored copy on existing action: 'use' decision goes through manual override (needsReview: true, blocked unattended)
  setupJob(home, 'greenhouse:8403', {
    title: 'Software Engineer',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS',
  });
  decideCvForJob(home, {}, { jobId: 'greenhouse:8403', now: NOW });
  const copyManual = selectJobs(home, ['greenhouse:8403'], 'mobile-copy', { now: NOW });
  assert.equal(copyManual.selected[0].cvCheck.ok, true);
  assert.equal(copyManual.selected[0].cvMatch.needsReview, true);
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:8403'].cvDecision.choiceBasis, 'manual');
  assert.match(unattendedMatchIssue(readDocument(home, 'jobs').jobs['greenhouse:8403'].cvDecision) ?? '', /paused for review/);

  // Search rules still block manual select even for a fitting CV
  setupJob(home, 'greenhouse:8404', {
    title: 'Director Backend Engineer',
    profileId: 'backend',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS',
  });
  decideCvForJob(home, {}, { jobId: 'greenhouse:8404', now: NOW });
  assert.throws(
    () => selectJobs(home, ['greenhouse:8404'], 'backend', { now: NOW }),
    (err) => err instanceof UserError && /excludedLevels|director/i.test(err.message),
  );

  // Full choiceReason propagation: job show, job list, job select, apply prepare, apply handoff, autopilot shortlist, inbox push plan
  setupJob(home, 'itviec:8405', {
    title: 'Flutter Developer',
    profileId: 'mobile',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS',
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['itviec:8405'].url = 'https://itviec.com/it-jobs/flutter-developer-8405';
  });
  const decidedItviec = decideCvForJob(home, {
    jobTags: ['Flutter', 'Dart', 'AWS'],
    candidates: [
      { cvId: 'cv-mobile', profileId: 'mobile', cvTitle: 'Mobile CV', tags: ['Flutter', 'Dart', 'AWS'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
      { cvId: 'cv-backend', profileId: 'backend', cvTitle: 'Backend CV', tags: ['AWS'], cvUpdatedAt: '2026-12-08T09:00:00.000Z' },
    ],
  }, { jobId: 'itviec:8405', now: NOW });
  assert.ok(decidedItviec.choiceReason);
  assert.equal(showJob(home, 'itviec:8405').job.cvDecision.choiceReason, decidedItviec.choiceReason);
  assert.equal(listJobs(home).jobs.find((j) => j.id === 'itviec:8405').choiceReason, decidedItviec.choiceReason);
  const selItviec = selectJobs(home, ['itviec:8405'], 'mobile', { now: NOW });
  assert.equal(selItviec.selected[0].cvMatch.choiceReason, decidedItviec.choiceReason);

  const handoff = await prepareHandoff(home, 'itviec:8405', { now: NOW });
  assert.equal(handoff.ready, true);
  assert.equal(handoff.cv.match.choiceReason, decidedItviec.choiceReason);

  const preparedGh = prepareApply(home, 'greenhouse:8402', { now: NOW });
  assert.equal(preparedGh.cvDecision.choiceReason, manualTagless.selected[0].cvMatch.choiceReason);

  const fitPayload = extractFitPayload(readDocument(home, 'jobs').jobs['itviec:8405'].cvDecision);
  assert.ok(fitPayload.fitSummary.includes(decidedItviec.choiceReason));
  const pushPlan = planInboxPush(home, { account: { email: 'ada@example.com' }, jobIds: ['itviec:8405'], now: NOW });
  assert.ok(pushPlan.calls[0].args.fitSummary.includes(decidedItviec.choiceReason));

  // Autopilot shortlist selected summary includes choiceReason when clear multi-CV winner passes all gates
  updateDocument(home, 'profiles', (doc) => {
    const mob = doc.profiles.find((p) => p.id === 'mobile');
    mob.tags = ['Flutter', 'Dart', 'AWS'];
    mob.search.keywords = ['Mobile', 'Flutter'];
  });
  setupJob(home, 'greenhouse:8406', {
    title: 'Flutter Developer',
    profileId: 'mobile',
    description: 'Build and ship mobile apps.\nRequirements\n- Flutter\n- Dart\n- AWS',
  });
  const autoClean = shortlistAutopilot(home, { now: NOW });
  const autoSelected = autoClean.selected.find((item) => item.jobId === 'greenhouse:8406');
  assert.ok(autoSelected);
  assert.match(autoSelected.choiceReason, /flutter/i);

  // Rules safety: workTypes, workTypeCountries, firmLimits.country, and workRightCountries still block job select & autopilot
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'vn-hybrid',
      name: 'VN Hybrid',
      description: 'VN Hybrid',
      cvId: 'cv-vn-hybrid',
      cvTitle: 'VN Hybrid CV',
      tags: ['Flutter', 'Dart', 'AWS'],
      search: {
        keywords: ['VN Hybrid'],
        locations: ['Ho Chi Minh City'],
        workTypes: ['hybrid'],
        workTypeCountries: { hybrid: ['Vietnam'] },
        workRightCountries: ['Vietnam'],
        firmLimits: { country: true },
      },
    }, NOW);
    useAutoPdf(doc, 'vn-hybrid');
  });
  writeGeneratedPdfFixture(home, 'cv-vn-hybrid', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'VNHybrid' });
  setupJob(home, 'greenhouse:8407', {
    title: 'VN Hybrid Developer',
    profileId: 'vn-hybrid',
    description: 'Requirements\n- Flutter\n- Dart\n- AWS\nMust have:\n- Sponsorship is required / no visa sponsorship',
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:8407'].location = 'London, United Kingdom';
    doc.jobs['greenhouse:8407'].workType = 'remote';
  });
  decideCvForJob(home, {}, { jobId: 'greenhouse:8407', now: NOW });
  assert.throws(
    () => selectJobs(home, ['greenhouse:8407'], 'vn-hybrid', { now: NOW }),
    (err) => err instanceof UserError && /workType|country|remote|United Kingdom/i.test(err.message),
  );
  const autoRuleBlocked = shortlistAutopilot(home, { profileIds: ['vn-hybrid'], now: NOW });
  assert.equal(autoRuleBlocked.selected.some((item) => item.jobId === 'greenhouse:8407'), false);
});

test('either/or skill groups score as one requirement unit across matchCvTags, decideCvForJob, and lifecycle flows', (t) => {
  // 1. Direct matchCvTags with alternativeGroups: multiple matched options count as 1 unit; invalid input throws UserError
  const multiMatch = matchCvTags({
    cvTags: ['java', 'javascript', 'typescript', 'aws'],
    jobTags: ['python', 'java', 'c#', 'javascript', 'typescript', 'aws', 'docker'],
    alternativeGroups: [['python', 'java', 'c#', 'javascript', 'typescript']],
  });
  assert.equal(multiMatch.matchedCount, 2);
  assert.equal(multiMatch.jobTagCount, 3);
  assert.equal(multiMatch.overlapPercent, 66.67);
  assert.equal(multiMatch.matches, true);
  assert.deepEqual(multiMatch.missingTags, ['docker']);
  assert.deepEqual(multiMatch.missingSkills, ['docker']);
  assert.equal(multiMatch.missingTags.includes('python'), false);
  assert.equal(multiMatch.missingTags.includes('c#'), false);

  assert.throws(
    () => matchCvTags({ cvTags: ['java'], jobTags: ['java'], alternativeGroups: 'java' }),
    (err) => err instanceof UserError && /alternativeGroups must be a list of tag lists/.test(err.message),
  );

  // 2. fram^ fixture end-to-end with decideCvForJob
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'fde-fit',
      name: 'FDE Fit',
      description: 'FDE Fit',
      cvId: 'cv-fde-fit',
      cvTitle: 'FDE Fit CV',
      tags: ['llm', 'java', 'javascript', 'typescript', 'node.js', 'rest api', 'aws'],
      search: { keywords: ['Forward Deployed'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  const framDesc = [
    'Requirements',
    '- Experience building with LLMs, Node.js, REST APIs, CI/CD, and AWS',
    '- Strong proficiency in at least one backend language, such as Python, Java, C#, or JavaScript/TypeScript',
  ].join('\n');
  setupJob(home, 'greenhouse:8501', {
    title: 'Forward Deployed Engineer (FDE)',
    profileId: 'fde-fit',
    description: framDesc,
  });

  const framFit = decideCvForJob(home, {}, { jobId: 'greenhouse:8501', now: NOW });
  assert.equal(framFit.action, 'use');
  assert.equal(framFit.overlapPercent, 83.33);
  assert.deepEqual(framFit.alternativeGroups, [['python', 'java', 'c#', 'javascript', 'typescript']]);
  assert.deepEqual(framFit.missingTags, ['ci/cd']);
  assert.deepEqual(framFit.missingSkills, ['ci/cd']);
  assert.equal(framFit.fitSummary.metCount, 5);
  assert.equal(framFit.fitSummary.totalCount, 6);
  assert.equal(framFit.fitSummary.met.includes('python or java or c# or javascript or typescript'), true);
  assert.deepEqual(framFit.fitSummary.missing, ['ci/cd']);

  const savedFram = readDocument(home, 'jobs').jobs['greenhouse:8501'];
  assert.deepEqual(savedFram.cvDecision.alternativeGroups, [['python', 'java', 'c#', 'javascript', 'typescript']]);
  assert.ok(currentCvDecision(savedFram, { home, profilesDoc: readDocument(home, 'profiles') }));

  // Same fram^ fixture with NONE of the language options -> 1 missing requirement naming options
  const framNoneFull = matchCvTags({
    cvTags: ['llm', 'node.js', 'rest api', 'ci/cd', 'aws'],
    jobTags: framFit.jobTags,
    alternativeGroups: framFit.alternativeGroups,
  });
  assert.equal(framNoneFull.matchedCount, 5);
  assert.equal(framNoneFull.jobTagCount, 6);
  assert.equal(framNoneFull.overlapPercent, 83.33);
  assert.deepEqual(framNoneFull.missingTags, ['python or java or c# or javascript or typescript']);
  assert.deepEqual(framNoneFull.missingSkills, ['python or java or c# or javascript or typescript']);
  assert.deepEqual(framNoneFull.fitSummary.missing, ['python or java or c# or javascript or typescript']);

  const framNoneLow = matchCvTags({
    cvTags: ['llm', 'node.js', 'rest api'],
    jobTags: framFit.jobTags,
    alternativeGroups: framFit.alternativeGroups,
  });
  assert.equal(framNoneLow.matchedCount, 3);
  assert.equal(framNoneLow.jobTagCount, 6);
  assert.equal(framNoneLow.overlapPercent, 50);
  assert.equal(framNoneLow.matches, false);
  assert.deepEqual(framNoneLow.missingTags, ['ci/cd', 'aws', 'python or java or c# or javascript or typescript']);

  // 3. "and" list and unclear wording stay all-required
  setupJob(home, 'greenhouse:8502', {
    title: 'Software Engineer',
    profileId: 'fde-fit',
    description: 'Requirements\n- Strong proficiency in Python, Java, C#, and TypeScript',
  });
  const andList = decideCvForJob(home, {}, { jobId: 'greenhouse:8502', now: NOW });
  assert.equal(andList.bestCandidate.overlapPercent, 50);
  assert.equal(andList.action, 'hold');
  assert.equal(andList.holdKind, 'missing-must-have');
  assert.deepEqual(andList.missingMustHaves, ['python', 'c#']);
  assert.deepEqual(andList.missingTags, ['python', 'c#']);
  assert.equal(Object.hasOwn(readDocument(home, 'jobs').jobs['greenhouse:8502'].cvDecision, 'alternativeGroups'), false);

  for (const [jid, line] of [
    ['greenhouse:8503', '- Must have Python or Go and Kubernetes'],
    ['greenhouse:8504', '- HTML/CSS/TypeScript/React'],
    ['greenhouse:8505', '- Python, Java, C#'],
  ]) {
    setupJob(home, jid, {
      title: 'Software Engineer',
      profileId: 'fde-fit',
      description: `Requirements\n${line}`,
    });
    const res = decideCvForJob(home, {}, { jobId: jid, now: NOW });
    assert.equal(Object.hasOwn(res, 'alternativeGroups'), false, `${jid} should have no alternativeGroups`);
  }
  // HTML/CSS/TypeScript/React: CV only has TypeScript -> 1/4 = 25%, never collapsed
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:8504'].cvDecision.overlapPercent, 25);

  // 4. jobTagSource: 'input' with alternativeGroups stays fresh in currentCvDecision
  setupJob(home, 'greenhouse:8506', {
    title: 'Platform Engineer',
    profileId: 'fde-fit',
    description: null,
  });
  const inputDecided = decideCvForJob(home, {
    jobTags: ['aws', 'python', 'java', 'c#', 'javascript', 'typescript'],
    alternativeGroups: [['python', 'java', 'c#', 'javascript', 'typescript']],
  }, { jobId: 'greenhouse:8506', now: NOW });
  assert.equal(inputDecided.action, 'use');
  assert.equal(inputDecided.overlapPercent, 100);
  const inputJob = readDocument(home, 'jobs').jobs['greenhouse:8506'];
  assert.ok(currentCvDecision(inputJob, { home, profilesDoc: readDocument(home, 'profiles') }));
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:8506'].cvDecision.alternativeGroups = [['python', 'java']];
  });
  assert.equal(currentCvDecision(readDocument(home, 'jobs').jobs['greenhouse:8506'], { home, profilesDoc: readDocument(home, 'profiles') }), null);

  // 5. buildManualCvChoice and recheckTailoredCopy preserve either/or scoring and never collapse slash-only mustHaveGroups
  const manualHome = makeHome(t);
  updateDocument(manualHome, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'primary',
      name: 'Primary',
      description: 'Primary',
      cvId: 'cv-primary',
      cvTitle: 'Primary CV',
      tags: ['llm', 'node.js', 'rest api', 'ci/cd', 'aws', 'python'],
      search: { keywords: ['Engineer'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'alt-lang',
      name: 'Alt Lang',
      description: 'Alt Lang',
      cvId: 'cv-alt-lang',
      cvTitle: 'Alt Lang CV',
      tags: ['llm', 'java', 'javascript', 'typescript', 'node.js', 'rest api', 'aws'],
      search: { keywords: ['Engineer'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(manualHome, 'greenhouse:8507', {
    title: 'Forward Deployed Engineer (FDE)',
    profileId: 'primary',
    description: framDesc,
  });
  const baseFram = decideCvForJob(manualHome, {}, { jobId: 'greenhouse:8507', now: NOW });
  assert.equal(baseFram.cvId, 'cv-primary');
  const profilesForManual = readDocument(manualHome, 'profiles');
  const manualAlt = buildManualCvChoice(
    readDocument(manualHome, 'jobs').jobs['greenhouse:8507'],
    profilesForManual.profiles.find((p) => p.id === 'alt-lang'),
    { home: manualHome, profilesDoc: profilesForManual, now: NOW },
  );
  assert.ok(manualAlt);
  assert.equal(manualAlt.overlapPercent, 83.33);
  assert.deepEqual(manualAlt.alternativeGroups, [['python', 'java', 'c#', 'javascript', 'typescript']]);

  // Slash-only mustHaveGroups (HTML/CSS/TypeScript/React) must NOT be collapsed by buildManualCvChoice or recheckTailoredCopy
  setupJob(manualHome, 'greenhouse:8508', {
    title: 'Frontend Engineer',
    profileId: 'primary',
    description: 'Must-haves\n- Must have HTML/CSS/TypeScript/React',
  });
  updateDocument(manualHome, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'full-fe',
      name: 'Full FE',
      description: 'Full FE',
      cvId: 'cv-full-fe',
      cvTitle: 'Full FE CV',
      tags: ['html', 'css', 'typescript', 'react'],
      search: { keywords: ['Frontend'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'ts-only',
      name: 'TS Only',
      description: 'TS Only',
      cvId: 'cv-ts-only',
      cvTitle: 'TS Only CV',
      tags: ['typescript'],
      search: { keywords: ['Frontend'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'ts-copy',
      name: 'TS Copy',
      description: 'TS Copy',
      cvId: 'cv-ts-copy',
      cvTitle: 'TS Copy CV',
      basedOnCvId: 'cv-ts-only',
      review: { verdict: 'passed', protectedFieldsMatch: true },
      tags: ['typescript'],
      search: { keywords: ['Frontend'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  const slashUse = decideCvForJob(manualHome, {}, { jobId: 'greenhouse:8508', now: NOW });
  assert.equal(slashUse.cvId, 'cv-full-fe');
  assert.deepEqual(slashUse.mustHaveGroups, [['html', 'css', 'typescript', 'react']]);
  const slashProfiles = readDocument(manualHome, 'profiles');
  assert.equal(
    buildManualCvChoice(
      readDocument(manualHome, 'jobs').jobs['greenhouse:8508'],
      slashProfiles.profiles.find((p) => p.id === 'ts-only'),
      { home: manualHome, profilesDoc: slashProfiles, now: NOW },
    ),
    null,
  );

  setupJob(manualHome, 'greenhouse:8509', {
    title: 'Frontend Engineer',
    profileId: 'ts-only',
    description: 'Must-haves\n- Must have HTML/CSS/TypeScript/React',
  });
  updateDocument(manualHome, 'jobs', (doc) => {
    doc.jobs['greenhouse:8509'].cvDecision = buildCvDecisionRecord(
      manualHome,
      slashProfiles,
      doc.jobs['greenhouse:8509'],
      {
        action: 'needs-variant',
        cvId: null,
        profileId: null,
        overlapPercent: 25,
        jobTags: ['html', 'css', 'typescript', 'react'],
        jobTagSource: 'job-description',
        mustHaveTags: ['html', 'css', 'typescript', 'react'],
        mustHaveGroups: [['html', 'css', 'typescript', 'react']],
        matchedTags: ['typescript'],
        missingTags: ['html', 'css', 'react'],
        cvTags: ['typescript'],
      },
      NOW,
    );
  });
  assert.equal(
    recheckTailoredCopy(
      readDocument(manualHome, 'jobs').jobs['greenhouse:8509'],
      slashProfiles.profiles.find((p) => p.id === 'ts-copy'),
      { home: manualHome, profilesDoc: slashProfiles, now: NOW },
    ),
    false,
  );

  // recheckTailoredCopy succeeds when a tailored copy satisfies the fram^ either/or group and clears 60%
  const recheckHome = makeHome(t);
  updateDocument(recheckHome, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'ts-base',
      name: 'TS Base',
      description: 'TS Base',
      cvId: 'cv-ts-base',
      cvTitle: 'TS Base CV',
      tags: ['typescript'],
      search: { keywords: ['Forward Deployed'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    upsertProfile(doc, {
      id: 'fram-copy',
      name: 'Fram Copy',
      description: 'Fram Copy',
      cvId: 'cv-fram-copy',
      cvTitle: 'Fram Copy CV',
      basedOnCvId: 'cv-ts-base',
      review: { verdict: 'passed', protectedFieldsMatch: true },
      tags: ['llm', 'node.js', 'rest api', 'aws', 'typescript'],
      search: { keywords: ['Forward Deployed'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(recheckHome, 'greenhouse:8510', {
    title: 'Forward Deployed Engineer (FDE)',
    profileId: 'ts-base',
    description: framDesc,
  });
  const baseVariant = decideCvForJob(
    recheckHome,
    { candidates: [{ cvId: 'cv-ts-base', profileId: 'ts-base', tags: ['typescript'] }] },
    { jobId: 'greenhouse:8510', now: NOW },
  );
  assert.equal(baseVariant.action, 'needs-variant-confirm');
  const framProfiles = readDocument(recheckHome, 'profiles');
  const framJob = readDocument(recheckHome, 'jobs').jobs['greenhouse:8510'];
  assert.equal(
    recheckTailoredCopy(framJob, framProfiles.profiles.find((p) => p.id === 'fram-copy'), { home: recheckHome, profilesDoc: framProfiles, now: NOW }),
    true,
  );
  assert.equal(framJob.cvDecision.action, 'use');
  assert.equal(framJob.cvDecision.overlapPercent, 83.33);
  assert.deepEqual(framJob.cvDecision.alternativeGroups, [['python', 'java', 'c#', 'javascript', 'typescript']]);

  // 6. v4 -> v5 automatic recomputation via resolveCvDecision lifts a stale v4 58.33% fram^ decision over 60%
  const v4Home = makeHome(t);
  updateDocument(v4Home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'fde-v4',
      name: 'FDE v4',
      description: 'FDE v4',
      cvId: 'cv-fde-v4',
      cvTitle: 'FDE v4 CV',
      tags: ['llm', 'java', 'javascript', 'typescript', 'node.js', 'rest api', 'aws'],
      search: { keywords: ['Forward Deployed'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(v4Home, 'greenhouse:8511', {
    title: 'Forward Deployed Engineer (FDE)',
    profileId: 'fde-v4',
    description: [
      'Requirements',
      '- Experience building with LLMs, Node.js, REST APIs, CI/CD, AWS, Docker, and PostgreSQL',
      '- Strong proficiency in at least one backend language, such as Python, Java, C#, or JavaScript/TypeScript',
    ].join('\n'),
  });
  const v5Fresh = decideCvForJob(v4Home, {}, { jobId: 'greenhouse:8511', now: NOW });
  assert.equal(v5Fresh.overlapPercent, 62.5);
  assert.equal(v5Fresh.action, 'use');
  updateDocument(v4Home, 'jobs', (doc) => {
    const saved = doc.jobs['greenhouse:8511'].cvDecision;
    doc.jobs['greenhouse:8511'].cvDecision = {
      ...saved,
      action: 'needs-variant',
      cvId: null,
      profileId: null,
      overlapPercent: 58.33,
      rulesVersion: 4,
    };
    delete doc.jobs['greenhouse:8511'].cvDecision.alternativeGroups;
  });
  const upgradedV5 = resolveCvDecision(
    v4Home,
    readDocument(v4Home, 'profiles'),
    readDocument(v4Home, 'jobs').jobs['greenhouse:8511'],
    { now: NOW },
  );
  assert.equal(upgradedV5.recomputed, true);
  assert.equal(upgradedV5.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(upgradedV5.decision.action, 'use');
  assert.equal(upgradedV5.decision.overlapPercent, 62.5);
  assert.deepEqual(upgradedV5.decision.alternativeGroups, [['python', 'java', 'c#', 'javascript', 'typescript']]);
});

test('may also have headings, optional lines, scope reset, and stale v5->v6 upgrade preserve manual requirements', (t) => {
  assert.equal(CV_MATCH_RULES_VERSION, 12);

  const headingVariants = [
    'Strong candidates may also have:',
    'STRONG CANDIDATES MAY ALSO HAVE',
    'Candidates may also have:',
    'May also have:',
  ];
  for (const heading of headingVariants) {
    const parsed = extractJobTags({
      title: 'Senior Flutter Engineer',
      description: [
        'Must-haves:',
        '- Flutter',
        '- Dart',
        '- REST APIs',
        heading,
        '- Native iOS or Android experience',
        '- 3+ years of Swift or Kotlin',
        '- Security clearance required',
        'Required:',
        '- PostgreSQL',
      ].join('\n'),
    });
    assert.equal(parsed.mustHaveTags.includes('ios'), false, `${heading}: ios should not be must-have`);
    assert.equal(parsed.mustHaveTags.includes('android'), false, `${heading}: android should not be must-have`);
    assert.equal(parsed.mustHaveTags.includes('swift'), false, `${heading}: swift should not be must-have`);
    assert.equal(parsed.mustHaveTags.includes('kotlin'), false, `${heading}: kotlin should not be must-have`);
    assert.equal(parsed.mustHaveTags.includes('postgresql'), true, `${heading}: later Required section must reset`);
    assert.deepEqual(parsed.alternativeGroups, [], `${heading}: optional alternatives must not become alternativeGroups`);
    assert.equal(parsed.requirements.some((r) => r.kind === 'skill-experience' || r.kind === 'experience'), false, `${heading}: optional experience excluded`);
    assert.deepEqual(parsed.unverifiedRequirements, [], `${heading}: optional unverified requirement excluded`);
  }

  const inlineScoped = extractJobTags({
    title: 'Senior Flutter Engineer',
    description: [
      'Must-haves:',
      '- Flutter',
      'Strong candidates may also have: Native iOS or Android experience',
      '- PostgreSQL',
    ].join('\n'),
  });
  assert.deepEqual(inlineScoped.mustHaveTags, ['flutter', 'postgresql']);
  assert.deepEqual(inlineScoped.alternativeGroups, []);

  const prose = extractJobTags({
    title: 'Backend Engineer',
    description: [
      'Must-haves:',
      'You may also have to maintain Go services.',
      '- Go',
      'Strong candidates may also have experience in Rust.',
      '- PostgreSQL',
    ].join('\n'),
  });
  assert.equal(prose.mustHaveTags.includes('go'), true);
  assert.equal(prose.mustHaveTags.includes('postgresql'), true);

  const inlineBullets = extractJobTags({
    title: 'Flutter Developer',
    description: [
      'Requirements',
      '- Flutter',
      '- Dart',
      '- Nice to have: Native iOS or Android',
      '- Bonus: 2+ years of Swift or Kotlin',
      '- Preferred: Active security clearance required',
      '- Must have: REST APIs',
    ].join('\n'),
  });
  assert.deepEqual(inlineBullets.mustHaveTags, ['flutter', 'rest api']);
  assert.deepEqual(inlineBullets.alternativeGroups, []);
  assert.equal(inlineBullets.requirements.some((r) => r.kind === 'skill-experience' || r.kind === 'experience'), false);
  assert.deepEqual(inlineBullets.unverifiedRequirements, []);

  const mixedGo = extractJobTags({
    title: 'Backend Engineer',
    description: 'Must-haves:\n- Must have Go, you may also have Rust',
  });
  assert.equal(mixedGo.mustHaveTags.includes('go'), true);
  assert.equal(mixedGo.fromRequirements.includes('go'), true);

  const mixedFlutter = extractJobTags({
    title: 'Mobile Engineer',
    description: 'Requirements\n- Flutter required, Kotlin is a bonus',
  });
  assert.equal(mixedFlutter.fromRequirements.includes('flutter'), true);
  assert.equal(mixedFlutter.tags.includes('flutter'), true);
  assert.equal(mixedFlutter.mustHaveTags.includes('flutter'), true);
  assert.equal(mixedFlutter.mustHaveTags.includes('kotlin'), false);

  const optMatch = matchCvTags({
    cvTags: ['mobile', 'flutter', 'dart', 'rest api'],
    jobTags: ['mobile', 'flutter', 'dart', 'rest api', 'ios'],
    mustHaveTags: ['flutter', 'dart', 'rest api'],
  });
  assert.equal(optMatch.overlapPercent, 80);
  assert.equal(optMatch.needsReview, false);
  assert.equal(optMatch.fitSummary.requirements.find((r) => r.label === 'ios')?.mandatory, false);

  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'mobile',
      name: 'Mobile',
      description: 'Mobile apps',
      cvId: 'cv-mobile',
      cvTitle: 'Mobile CV',
      tags: ['mobile', 'flutter', 'dart', 'rest api', 'firebase'],
      search: { keywords: ['Flutter'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });
  setupJob(home, 'greenhouse:8601', {
    title: 'Senior Flutter Engineer',
    profileId: 'mobile',
    description: [
      'About the role',
      'Build and ship cross-platform mobile applications with Flutter and Dart.',
      'Must-haves:',
      '- Flutter',
      '- Dart',
      '- REST APIs',
      'Strong candidates may also have:',
      '- Native iOS or Android experience',
    ].join('\n'),
  });
  const freshMobile = decideCvForJob(home, {}, { jobId: 'greenhouse:8601', now: NOW });
  assert.equal(freshMobile.action, 'use');
  assert.equal(freshMobile.needsReview, false);
  assert.equal(freshMobile.overlapPercent, 100);
  assert.equal(freshMobile.rulesVersion, CV_MATCH_RULES_VERSION);

  updateDocument(home, 'jobs', (doc) => {
    const saved = doc.jobs['greenhouse:8601'].cvDecision;
    doc.jobs['greenhouse:8601'].cvDecision = {
      ...saved,
      action: 'needs-variant',
      cvId: null,
      profileId: null,
      overlapPercent: 60,
      needsReview: true,
      reviewReasons: ['Missing must-have skills: ios or android.'],
      rulesVersion: 5,
    };
  });
  const upgradedV6 = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:8601'],
    { now: NOW },
  );
  assert.equal(upgradedV6.recomputed, true);
  assert.equal(upgradedV6.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(upgradedV6.decision.action, 'use');
  assert.equal(upgradedV6.decision.needsReview, false);
  assert.equal(upgradedV6.decision.overlapPercent, 100);

  setupJob(home, 'greenhouse:8602', {
    title: 'Flutter Engineer',
    profileId: 'mobile',
    description: 'Build Flutter apps.',
  });
  const manualInputReqs = [
    { id: 'skill:flutter', kind: 'skill', label: 'flutter', tags: ['flutter'], mandatory: true, section: 'requirements', minYears: null, excerpt: 'Manual Flutter requirement' },
    { id: 'other:manual', kind: 'other', label: 'Manual security check', tags: [], mandatory: true, section: 'requirements', minYears: null, excerpt: 'Manual security check' },
  ];
  const manualDecided = decideCvForJob(home, {
    jobTags: ['flutter'],
    mustHaveTags: ['flutter'],
    unverifiedRequirements: ['Manual security check'],
    requirements: manualInputReqs,
  }, { jobId: 'greenhouse:8602', now: NOW });
  assert.equal(manualDecided.needsReview, true);
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:8602'].cvDecision.rulesVersion = 5;
  });
  const upgradedManual = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:8602'],
    { now: NOW },
  );
  assert.equal(upgradedManual.recomputed, true);
  assert.equal(upgradedManual.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(upgradedManual.decision.needsReview, true);
  assert.equal(upgradedManual.decision.unverifiedRequirements.includes('Manual security check'), true);
});

test('F38 and F39: missing must-haves hold with plain reasons, ranking prefers all-must-haves-met, v6->v7 recomputes, and tagless jobs hold without variant prompt', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'node-only',
      name: 'Node Backend',
      description: 'Node backend',
      cvId: 'cv-node',
      cvTitle: 'Node CV',
      tags: ['Node.js', 'PostgreSQL', 'REST API', 'SQL', 'Docker'],
      search: { keywords: ['Node.js'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
  });

  // 1. GeoIntegrate-style 66.67% match missing mandatory Python holds, while neighbour with Python passes
  setupJob(home, 'greenhouse:9001', {
    title: 'Backend Engineer',
    description: 'Requirements\n- Proficiency in Python and experience with Django or similar backend frameworks.\n- PostgreSQL\n- Docker',
  });
  const missingPy = decideCvForJob(home, {}, { jobId: 'greenhouse:9001', now: NOW });
  assert.equal(missingPy.action, 'hold');
  assert.equal(missingPy.decision, 'hold');
  assert.equal(missingPy.holdKind, 'missing-must-have');
  assert.equal(missingPy.cvId, null);
  assert.deepEqual(missingPy.missingMustHaves, ['python']);
  assert.match(missingPy.holdReason, /python/i);

  const withPy = decideCvForJob(home, {
    candidates: [{ cvId: 'cv-py', cvTitle: 'Python CV', tags: ['Python', 'PostgreSQL', 'Docker'] }],
  }, { jobId: 'greenhouse:9001', now: NOW });
  assert.equal(withPy.action, 'use');
  assert.equal(withPy.cvId, 'cv-py');

  // 2. Multi-CV ranking: CV satisfying must-haves at lower overlap beats higher-overlap CV missing must-have;
  //    when no CV satisfies must-haves, hold choiceReason explains missing must-have (never "below 60%")
  const ranked = decideCvForJob(home, {
    jobTitle: 'Backend Engineer',
    jobTags: ['Python', 'PostgreSQL', 'Docker', 'AWS', 'Redis'],
    mustHaveTags: ['Python'],
    candidates: [
      { cvId: 'cv-80-no-py', cvTitle: 'Infra CV', tags: ['PostgreSQL', 'Docker', 'AWS', 'Redis'] },
      { cvId: 'cv-60-with-py', cvTitle: 'Python CV', tags: ['Python', 'PostgreSQL', 'Docker'] },
    ],
  });
  assert.equal(ranked.action, 'use');
  assert.equal(ranked.cvId, 'cv-60-with-py');

  const multiHold = decideCvForJob(home, {
    jobTitle: 'Backend Engineer',
    jobTags: ['Python', 'PostgreSQL', 'Docker', 'AWS', 'Redis'],
    mustHaveTags: ['Python'],
    candidates: [
      { cvId: 'cv-80-no-py', cvTitle: 'Infra CV', tags: ['PostgreSQL', 'Docker', 'AWS', 'Redis'] },
      { cvId: 'cv-60-no-py', cvTitle: 'Data CV', tags: ['PostgreSQL', 'Docker', 'AWS'] },
    ],
  });
  assert.equal(multiHold.action, 'hold');
  assert.equal(multiHold.holdKind, 'missing-must-have');
  assert.match(multiHold.choiceReason, /missing must-have/i);
  assert.equal(/below 60%/i.test(multiHold.choiceReason), false);

  // 3. Saved v6 'use' decision with missingMustHaves recomputes to 'hold' at v7
  setupJob(home, 'greenhouse:9002', {
    title: 'Backend Engineer',
    description: 'Requirements\n- Must have Python\n- Node.js\n- PostgreSQL\n- Docker',
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:9002'].cvDecision = {
      ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs['greenhouse:9002'], {
        action: 'use',
        cvId: 'cv-node',
        profileId: 'node-only',
        overlapPercent: 75,
        jobTags: ['python', 'node.js', 'postgresql', 'docker'],
        mustHaveTags: ['python'],
        missingMustHaves: ['python'],
      }, NOW),
      rulesVersion: 6,
    };
  });
  const recomputedV7 = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:9002'],
    { now: NOW },
  );
  assert.equal(recomputedV7.recomputed, true);
  assert.equal(recomputedV7.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(recomputedV7.decision.action, 'hold');
  assert.equal(recomputedV7.decision.holdKind, 'missing-must-have');

  // 4. Compoundian Vietnamese + Accenture single-line both hold naming python when CV lacks python
  setupJob(home, 'greenhouse:9003', {
    title: 'Backend Engineer',
    description: 'Your skills and experience\n- Thành thạo Python, Node.js (async, typing, testing); có kinh nghiệm xây dựng REST API và làm việc với SQL/PostgreSQL.',
  });
  const compoundianRes = decideCvForJob(home, {}, { jobId: 'greenhouse:9003', now: NOW });
  assert.equal(compoundianRes.action, 'hold');
  assert.equal(compoundianRes.holdKind, 'missing-must-have');
  assert.match(compoundianRes.holdReason, /python/i);

  setupJob(home, 'greenhouse:9004', {
    title: 'AI Software Engineer',
    description: "What you'll do: Design agentic AI systems. Your skills and experience. Must have: 2+ years of software engineering experience, with strong Python skills. Experience building LLM applications using RAG (e.g. LangGraph) and MCP. Nice to have: Production MCP. Why you'll love working here: Hybrid.",
  });
  const accentureRes = decideCvForJob(home, {}, { jobId: 'greenhouse:9004', now: NOW });
  assert.equal(accentureRes.jobTags.length > 0, true);
  assert.equal(accentureRes.action, 'hold');
  assert.equal(accentureRes.holdKind, 'missing-must-have');
  assert.match(accentureRes.holdReason, /python/i);

  // 5. Genuinely tagless job holds with no-job-tags and null saved overlapPercent
  setupJob(home, 'greenhouse:9005', {
    title: 'Office Coordinator',
    description: 'Manage office supplies, welcome guests, and coordinate travel schedules.',
  });
  const tagless = decideCvForJob(home, {}, { jobId: 'greenhouse:9005', now: NOW });
  assert.equal(tagless.action, 'hold');
  assert.equal(tagless.holdKind, 'no-job-tags');
  assert.match(tagless.holdReason, /no recognizable job tags/i);
  assert.equal(readDocument(home, 'jobs').jobs['greenhouse:9005'].cvDecision.overlapPercent, null);
});

test('SQL/NoSQL one-way matching, and/or clause parsing, and v7->v8 recompute', (t) => {
  assert.notEqual(canonicalTagKey('sql'), canonicalTagKey('postgresql'));
  assert.notEqual(canonicalTagKey('sql'), canonicalTagKey('sql server'));
  assert.notEqual(canonicalTagKey('sql'), canonicalTagKey('nosql'));

  for (const cvDb of ['PostgreSQL', 'MySQL', 'SQL Server', 'MSSQL', 'SQLite']) {
    const matched = matchCvTags({
      cvTags: ['Python', cvDb],
      jobTags: ['python', 'sql'],
      mustHaveTags: ['sql'],
    });
    assert.equal(matched.matches, true, `Expected ${cvDb} to satisfy sql`);
    assert.deepEqual(matched.missingMustHaves, []);
    const sqlReq = matched.fitSummary.requirements.find((r) => r.label === 'sql');
    assert.equal(sqlReq.status, 'met');
    assert.equal(sqlReq.evidence.cvEvidence, `Saved CV tag: ${cvDb}`);
    assert.equal(matched.cvTagCount, 2);
  }

  for (const nosqlDb of ['MongoDB', 'Redis', 'DynamoDB', 'NoSQL']) {
    const unmatched = matchCvTags({
      cvTags: ['Python', nosqlDb],
      jobTags: ['python', 'sql'],
      mustHaveTags: ['sql'],
    });
    assert.equal(unmatched.matches, false, `Expected ${nosqlDb} alone NOT to satisfy plain sql`);
    assert.deepEqual(unmatched.missingMustHaves, ['sql']);
  }

  for (const cvTag of ['SQL', 'MySQL']) {
    const reverse = matchCvTags({
      cvTags: ['Python', cvTag],
      jobTags: ['python', 'postgresql'],
      mustHaveTags: ['postgresql'],
    });
    assert.equal(reverse.matches, false, `Expected CV ${cvTag} NOT to satisfy PostgreSQL`);
    assert.deepEqual(reverse.missingMustHaves, ['postgresql']);
  }

  for (const line of [
    'Requirements:\n- Must have SQL and/or NoSQL',
    'Requirements:\n- Must have SQL and / or NoSQL',
    'Requirements:\n- Must have Python, SQL and/or NoSQL, Docker',
  ]) {
    const parsed = extractJobTags({ title: 'Backend Engineer', description: line });
    assert.equal(
      parsed.mustHaveGroups.some((g) => g.includes('sql') && g.includes('nosql') && g.length === 2),
      true,
      `Expected either-or [sql, nosql] group for: ${line}`,
    );
    const pgMatch = matchCvTags({
      cvTags: ['Python', 'PostgreSQL', 'Docker'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
    });
    assert.deepEqual(pgMatch.missingMustHaves, []);
    const mongoMatch = matchCvTags({
      cvTags: ['Python', 'MongoDB', 'Docker'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
    });
    assert.deepEqual(mongoMatch.missingMustHaves, []);
    const neitherMatch = matchCvTags({
      cvTags: ['Python', 'Docker'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
    });
    assert.deepEqual(neitherMatch.missingMustHaves, ['sql or nosql']);
  }

  const sqlServerParsed = extractJobTags({
    title: 'Backend Engineer',
    description: 'Requirements:\n- Must have SQL Server and MS SQL',
  });
  assert.equal(sqlServerParsed.mustHaveTags.includes('sql server'), true);
  assert.equal(sqlServerParsed.mustHaveTags.includes('sql'), false);

  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles = [{
      id: 'ai-eng',
      name: 'AI Engineer',
      cvId: 'cv-ai',
      cvTitle: 'AI Engineer',
      tags: ['Python', 'LLM', 'RAG', 'PostgreSQL', 'Docker'],
      cvUpdatedAt: NOW,
      search: { keywords: ['AI Engineer'], workTypes: ['hybrid'] },
    }];
  });
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id: 'greenhouse:9100',
      source: 'greenhouse',
      sourceId: '9100',
      title: 'AI Engineer',
      company: 'TestCo',
      status: 'new',
      workType: 'hybrid',
    };
    writeJobDescription(
      home,
      job,
      'Requirements\n- Must have Python, LLM, RAG, LangGraph, SQL, Docker',
      { source: 'detail-page', now: NOW },
    );
    doc.jobs['greenhouse:9100'] = job;
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:9100'].cvDecision = {
      ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs['greenhouse:9100'], {
        action: 'hold',
        holdKind: 'missing-must-have',
        cvId: null,
        profileId: null,
        overlapPercent: 66.67,
        jobTags: ['python', 'llm', 'rag', 'langgraph', 'sql', 'docker'],
        mustHaveTags: ['python', 'llm', 'rag', 'langgraph', 'sql', 'docker'],
        missingMustHaves: ['langgraph', 'sql'],
      }, NOW),
      rulesVersion: 7,
    };
  });
  const recomputedV8 = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:9100'],
    { now: NOW },
  );
  assert.equal(recomputedV8.recomputed, true);
  assert.equal(recomputedV8.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(recomputedV8.decision.action, 'hold');
  assert.equal(recomputedV8.decision.holdKind, 'missing-must-have');
  assert.deepEqual(recomputedV8.decision.missingMustHaves, ['langgraph']);

  // LARION real framework + data lines satisfied by LangChain + PostgreSQL/MongoDB
  const larionDesc = [
    'Requirements',
    '- Experience designing agentic workflows with at least one framework (LangChain, LangGraph, LlamaIndex, Semantic Kernel, or equivalent)',
    '- Strong data foundations: SQL and/or NoSQL, data processing, and data quality.',
  ].join('\n');
  for (const heading of ['Requirements', 'Must-haves']) {
    const extracted = extractJobTags({
      title: 'AI Engineer',
      description: larionDesc.replace('Requirements', heading),
    });
    for (const dbTag of ['PostgreSQL', 'MongoDB']) {
      const res = matchCvTags({
        cvTags: ['LangChain', dbTag],
        jobTags: extracted.tags,
        mustHaveTags: extracted.mustHaveTags,
        mustHaveGroups: extracted.mustHaveGroups,
        alternativeGroups: extracted.alternativeGroups,
        requirements: extracted.requirements,
      });
      assert.equal(res.matches, true, `${heading} with ${dbTag}: ${JSON.stringify(res)}`);
      assert.deepEqual(res.missingMustHaves, []);
      assert.equal(res.missingSkills.includes('langgraph'), false);
    }
  }

  // Accenture e.g. agent frameworks never block a Python CV as missing must-haves
  const accentureTags = extractJobTags({
    title: 'AI Engineer',
    description: [
      'Must-haves',
      '- Must have Python (e.g. LangGraph, CrewAI, AutoGen, Semantic Kernel, Claude Agent SDK)',
      '- e.g. LangGraph, CrewAI, AutoGen, Semantic Kernel, Claude Agent SDK',
    ].join('\n'),
  });
  const accentureMatch = matchCvTags({
    cvTags: ['Python'],
    jobTags: accentureTags.tags,
    mustHaveTags: accentureTags.mustHaveTags,
    mustHaveGroups: accentureTags.mustHaveGroups,
    alternativeGroups: accentureTags.alternativeGroups,
    requirements: accentureTags.requirements,
  });
  assert.deepEqual(accentureMatch.missingMustHaves, []);
});

test('example skill lists score as one non-mandatory group, recompute v8->v9, and preserve standalone required skills', (t) => {
  const accentureFullDesc = [
    'Requirements',
    '- Python',
    '- LLM',
    '- RAG',
    '- Docker',
    '- AWS',
    '- PostgreSQL',
    '- Experience with multi-agent workflows (e.g. LangGraph, CrewAI, AutoGen, Semantic Kernel, Claude Agent SDK,…)',
  ].join('\n');
  const accentureExtracted = extractJobTags({ title: 'AI Engineer', description: accentureFullDesc });
  assert.deepEqual(
    accentureExtracted.alternativeGroups,
    [['langgraph', 'crewai', 'autogen', 'semantic kernel', 'claude agent sdk']],
  );

  const matchFiveOfSix = matchCvTags({
    cvTags: ['Python', 'LLM', 'RAG', 'Docker', 'AWS'],
    jobTags: accentureExtracted.tags,
    mustHaveTags: accentureExtracted.mustHaveTags,
    mustHaveGroups: accentureExtracted.mustHaveGroups,
    alternativeGroups: accentureExtracted.alternativeGroups,
    requirements: accentureExtracted.requirements,
  });
  assert.equal(matchFiveOfSix.matchedCount, 5);
  assert.equal(matchFiveOfSix.jobTagCount, 7);
  assert.equal(matchFiveOfSix.overlapPercent, 71.43);
  assert.equal(matchFiveOfSix.matches, true);
  assert.deepEqual(matchFiveOfSix.missingMustHaves, []);
  assert.equal(matchFiveOfSix.missingSkills.length, 2);
  assert.equal(matchFiveOfSix.missingSkills.includes('postgresql'), true);
  assert.equal(matchFiveOfSix.missingSkills.some((s) => s.includes(' or ') && s.includes('langgraph')), true);

  const matchSixOfSix = matchCvTags({
    cvTags: ['Python', 'LLM', 'RAG', 'Docker', 'AWS', 'PostgreSQL'],
    jobTags: accentureExtracted.tags,
    mustHaveTags: accentureExtracted.mustHaveTags,
    mustHaveGroups: accentureExtracted.mustHaveGroups,
    alternativeGroups: accentureExtracted.alternativeGroups,
    requirements: accentureExtracted.requirements,
  });
  assert.equal(matchSixOfSix.matchedCount, 6);
  assert.equal(matchSixOfSix.jobTagCount, 7);
  assert.equal(matchSixOfSix.overlapPercent, 85.71);
  assert.equal(matchSixOfSix.missingSkills.length, 1);

  for (const exampleSkill of ['CrewAI', 'Claude Agent SDK']) {
    const matchAllSeven = matchCvTags({
      cvTags: ['Python', 'LLM', 'RAG', 'Docker', 'AWS', 'PostgreSQL', exampleSkill],
      jobTags: accentureExtracted.tags,
      mustHaveTags: accentureExtracted.mustHaveTags,
      mustHaveGroups: accentureExtracted.mustHaveGroups,
      alternativeGroups: accentureExtracted.alternativeGroups,
      requirements: accentureExtracted.requirements,
    });
    assert.equal(matchAllSeven.matchedCount, 7);
    assert.equal(matchAllSeven.jobTagCount, 7);
    assert.equal(matchAllSeven.overlapPercent, 100);
    assert.deepEqual(matchAllSeven.missingSkills, []);
  }

  // Saved v8 Accenture decision recomputes automatically to v9
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    doc.profiles = [{
      id: 'ai-eng',
      name: 'AI Engineer',
      cvId: 'cv-ai',
      cvTitle: 'AI Engineer',
      tags: ['Python', 'LLM', 'RAG', 'Docker', 'AWS'],
      cvUpdatedAt: NOW,
      search: { keywords: ['AI Engineer'], workTypes: ['hybrid'] },
    }];
  });
  updateDocument(home, 'jobs', (doc) => {
    const job = {
      id: 'itviec:9200',
      source: 'itviec',
      sourceId: '9200',
      title: 'AI Engineer',
      company: 'Accenture',
      status: 'new',
      workType: 'hybrid',
    };
    writeJobDescription(home, job, accentureFullDesc, { source: 'detail-page', now: NOW });
    doc.jobs['itviec:9200'] = job;
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['itviec:9200'].cvDecision = {
      ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs['itviec:9200'], {
        action: 'needs-variant',
        cvId: null,
        profileId: null,
        overlapPercent: 45.45,
        jobTags: accentureExtracted.tags,
        mustHaveTags: [],
        missingMustHaves: [],
      }, NOW),
      rulesVersion: 8,
    };
  });
  const recomputedV9 = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['itviec:9200'],
    { now: NOW },
  );
  assert.equal(recomputedV9.recomputed, true);
  assert.equal(recomputedV9.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(recomputedV9.decision.action, 'use');
  assert.equal(recomputedV9.decision.overlapPercent, 71.43);

  // LARION line stays met by LangChain under Requirements and Must-haves
  const larionDesc = '- Experience designing agentic workflows with at least one framework (LangChain, LangGraph, LlamaIndex, Semantic Kernel, or equivalent)';
  for (const heading of ['Requirements', 'Must-haves']) {
    const parsed = extractJobTags({ title: 'AI Engineer', description: `${heading}\n${larionDesc}` });
    const res = matchCvTags({
      cvTags: ['LangChain'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
      alternativeGroups: parsed.alternativeGroups,
      requirements: parsed.requirements,
    });
    assert.equal(res.matches, true, `LARION ${heading}`);
    assert.equal(res.overlapPercent, 100);
    assert.deepEqual(res.missingMustHaves, []);
  }

  // Two-item example lists across all four introducers (comma & and forms)
  const twoItemExampleLines = [
    '- Frameworks (e.g. LangGraph, CrewAI)',
    '- Frameworks (e.g. LangGraph and CrewAI)',
    '- Frameworks, for example LangGraph, CrewAI',
    '- Frameworks (for example LangGraph and CrewAI)',
    '- Frameworks such as LangGraph, CrewAI',
    '- Frameworks such as LangGraph and CrewAI',
    '- Frameworks like LangGraph, CrewAI',
    '- Frameworks like LangGraph and CrewAI',
  ];
  for (const line of twoItemExampleLines) {
    const parsed = extractJobTags({
      title: 'AI Engineer',
      description: `Must-haves\n- Python\n${line}`,
    });
    const metEither = matchCvTags({
      cvTags: ['Python', 'CrewAI'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
      alternativeGroups: parsed.alternativeGroups,
      requirements: parsed.requirements,
    });
    assert.equal(metEither.overlapPercent, 100, `metEither: ${line}`);
    assert.equal(metEither.matches, true, `metEither matches: ${line}`);
    assert.deepEqual(metEither.missingMustHaves, [], `metEither mustHave: ${line}`);

    const missingGroup = matchCvTags({
      cvTags: ['Python'],
      jobTags: parsed.tags,
      mustHaveTags: parsed.mustHaveTags,
      mustHaveGroups: parsed.mustHaveGroups,
      alternativeGroups: parsed.alternativeGroups,
      requirements: parsed.requirements,
    });
    assert.equal(missingGroup.matchedCount, 1, `missingGroup matched: ${line}`);
    assert.equal(missingGroup.jobTagCount, 2, `missingGroup jobTagCount: ${line}`);
    assert.equal(missingGroup.missingSkills.length, 1, `missingGroup missingSkills: ${line}`);
    assert.deepEqual(missingGroup.missingMustHaves, [], `missingGroup mustHave: ${line}`);
  }

  // Skill named as example AND mandatory elsewhere
  const mandatoryAndExample = extractJobTags({
    title: 'AI Engineer',
    description: [
      'Must-haves',
      '- LangGraph',
      '- Multi-agent workflows (e.g. LangGraph, CrewAI, AutoGen)',
    ].join('\n'),
  });
  const crewAiOnly = matchCvTags({
    cvTags: ['CrewAI'],
    jobTags: mandatoryAndExample.tags,
    mustHaveTags: mandatoryAndExample.mustHaveTags,
    mustHaveGroups: mandatoryAndExample.mustHaveGroups,
    alternativeGroups: mandatoryAndExample.alternativeGroups,
    requirements: mandatoryAndExample.requirements,
  });
  assert.equal(crewAiOnly.matches, false);
  assert.deepEqual(crewAiOnly.missingMustHaves, ['langgraph']);
  assert.equal(crewAiOnly.missingSkills.includes('langgraph'), true);

  const langGraphCv = matchCvTags({
    cvTags: ['LangGraph'],
    jobTags: mandatoryAndExample.tags,
    mustHaveTags: mandatoryAndExample.mustHaveTags,
    mustHaveGroups: mandatoryAndExample.mustHaveGroups,
    alternativeGroups: mandatoryAndExample.alternativeGroups,
    requirements: mandatoryAndExample.requirements,
  });
  assert.equal(langGraphCv.matches, true);
  assert.deepEqual(langGraphCv.missingMustHaves, []);

  // Skill named as example AND non-mandatory required elsewhere
  const reqAndExample = extractJobTags({
    title: 'AI Engineer',
    description: [
      'Requirements',
      '- Experience with LangGraph',
      '- Python, LLM, RAG',
      '- Multi-agent workflows (e.g. LangGraph, CrewAI, AutoGen)',
    ].join('\n'),
  });
  const reqMissingStandalone = matchCvTags({
    cvTags: ['Python', 'LLM', 'RAG', 'CrewAI'],
    jobTags: reqAndExample.tags,
    mustHaveTags: reqAndExample.mustHaveTags,
    mustHaveGroups: reqAndExample.mustHaveGroups,
    alternativeGroups: reqAndExample.alternativeGroups,
    requirements: reqAndExample.requirements,
  });
  assert.equal(reqMissingStandalone.matchedCount, 4);
  assert.equal(reqMissingStandalone.jobTagCount, 5);
  assert.equal(reqMissingStandalone.overlapPercent, 80);
  assert.equal(reqMissingStandalone.missingSkills.includes('langgraph'), true);

  // Every item in 2-item example list required standalone elsewhere -> no double counting
  const allStandaloneExtracted = extractJobTags({
    title: 'Software Engineer',
    description: [
      'Requirements',
      '- Python',
      '- Go',
      '- Scripting (e.g. Python, Go)',
    ].join('\n'),
  });
  const onlyPython = matchCvTags({
    cvTags: ['Python'],
    jobTags: allStandaloneExtracted.tags,
    mustHaveTags: allStandaloneExtracted.mustHaveTags,
    mustHaveGroups: allStandaloneExtracted.mustHaveGroups,
    alternativeGroups: allStandaloneExtracted.alternativeGroups,
    requirements: allStandaloneExtracted.requirements,
  });
  assert.equal(onlyPython.matchedCount, 1);
  assert.equal(onlyPython.jobTagCount, 2);
  assert.equal(onlyPython.overlapPercent, 50);
  assert.deepEqual(onlyPython.missingSkills, ['go']);
});

test('v10 skill-depth and skill-years: Fuse Energy hold, standard years, main stack, Flutter+plus, AI Python, Full-stack, and v9->v10 recompute', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    config.browser.signedInAt = NOW;
    config.autoSubmit = { dailyCap: 5, riskAcceptedAt: NOW };
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
    setApplicant(config, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+15550100',
      location: 'Remote, United States',
      cvId: 'cv-flutter',
    }, { confirmed: true, now: NOW });
  });
  bindApplicationsAccount(home, { account: { email: 'ada@example.com' } }, { now: NOW });

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'flutter',
      name: 'Flutter Mobile',
      description: 'Senior Flutter and Dart mobile developer',
      cvId: 'cv-flutter',
      cvTitle: 'Senior Flutter Developer',
      tags: ['Flutter', 'Dart', 'Mobile', 'iOS', 'Android', 'Kotlin', 'Java'],
      yearsOfExperience: 8,
      search: { keywords: ['Flutter', 'Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'flutter');
    upsertProfile(doc, {
      id: 'ai',
      name: 'AI Engineer',
      description: 'AI and LLM systems engineer',
      cvId: 'cv-ai',
      cvTitle: 'AI Engineer CV',
      tags: ['LLM', 'RAG', 'LangChain', 'Python'],
      yearsOfExperience: 8,
      search: { keywords: ['AI', 'LLM'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'ai');
    upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full Stack Engineer',
      description: 'Full stack TypeScript, React, and Node.js engineer',
      cvId: 'cv-fullstack',
      cvTitle: 'Full Stack Developer',
      tags: ['TypeScript', 'React', 'Node.js', 'SQL'],
      yearsOfExperience: 8,
      search: { keywords: ['Full Stack', 'TypeScript'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'fullstack');
  });
  writeGeneratedPdfFixture(home, 'cv-flutter', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Flutter' });
  writeGeneratedPdfFixture(home, 'cv-ai', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'AI' });
  writeGeneratedPdfFixture(home, 'cv-fullstack', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'FullStack' });

  updateDocument(home, 'questions', (doc) => {
    doc.standard = [
      { id: 'years', topic: 'years', value: 8, answer: '8' },
      { id: 'skill-years-flutter', topic: 'skill-years', skill: 'Flutter', skillKey: 'flutter', value: 6, answer: '6' },
    ];
  });

  // a. Fuse Energy: held on Flutter CV with <100% honest overlap and blocked unattended
  const fuseDesc = [
    "You'll work in Swift and Kotlin across iOS and Android",
    'Requirements:',
    '- iOS and Android',
    '- 5+ years building mobile applications, deep in Swift or Kotlin with the range to work across both',
  ].join('\n');
  setupJob(home, 'greenhouse:9101', {
    title: 'Senior Mobile Engineer',
    profileId: 'flutter',
    description: fuseDesc,
  });
  const fuseDecided = decideCvForJob(home, {}, { jobId: 'greenhouse:9101', now: NOW });
  assert.equal(fuseDecided.action, 'hold');
  assert.equal(fuseDecided.holdKind, 'missing-must-have');
  assert.equal(fuseDecided.bestCandidate.overlapPercent < 100, true);
  assert.equal(fuseDecided.bestCandidate.overlapPercent >= 60, true);
  assert.match(fuseDecided.holdReason, /deep experience in swift or kotlin/i);
  assert.equal(fuseDecided.needsReview, true);

  const shortlistFuse = shortlistAutopilot(home, { now: NOW, timeZone: 'UTC', limit: 5 });
  assert.equal(shortlistFuse.selected.some((s) => s.jobId === 'greenhouse:9101'), false);
  assert.equal(unattendedMatchIssue(readDocument(home, 'jobs').jobs['greenhouse:9101'].cvDecision) !== null, true);

  // Watched approveJobGaps accepts when overlapPercent >= 60%, and refuses when < 60%
  const approvedFuse = approveJobGaps(home, 'greenhouse:9101', {
    profileId: 'flutter',
    acceptedSkills: ['swift or kotlin'],
    confirmed: true,
    now: NOW,
    timeZone: 'UTC',
  });
  assert.equal(approvedFuse.approved, true);

  setupJob(home, 'greenhouse:9102', {
    title: 'Senior Mobile Engineer',
    profileId: 'flutter',
    description: `${fuseDesc}\nRequirements:\n- Rust\n- Kubernetes\n- Terraform`,
  });
  const lowFuse = decideCvForJob(home, {}, { jobId: 'greenhouse:9102', now: NOW });
  assert.equal(lowFuse.action, 'hold');
  assert.equal(lowFuse.bestCandidate.overlapPercent < 60, true);
  assert.throws(
    () => approveJobGaps(home, 'greenhouse:9102', {
      profileId: 'flutter',
      acceptedSkills: ['swift or kotlin', 'rust', 'kubernetes', 'terraform'],
      confirmed: true,
      now: NOW,
      timeZone: 'UTC',
    }),
    (err) => err instanceof UserError,
  );

  // Native Kotlin/Swift CV with main stack or stated years is NOT held
  const nativeMainStack = matchCvTags({
    cvTags: ['Kotlin', 'Swift', 'iOS', 'Android', 'Mobile'],
    jobTags: fuseDecided.jobTags,
    alternativeGroups: fuseDecided.alternativeGroups,
    requirements: fuseDecided.requirements,
    yearsOfExperience: 8,
    mainStack: ['Kotlin', 'Swift'],
  });
  assert.equal(nativeMainStack.matches, true);
  assert.deepEqual(nativeMainStack.missingMustHaves, []);
  const nativeStated = matchCvTags({
    cvTags: ['Kotlin', 'Swift', 'iOS', 'Android', 'Mobile'],
    jobTags: fuseDecided.jobTags,
    alternativeGroups: fuseDecided.alternativeGroups,
    requirements: fuseDecided.requirements,
    yearsOfExperience: 8,
    skillYears: { kotlin: 6 },
  });
  assert.equal(nativeStated.matches, true);
  assert.equal(nativeStated.needsReview, false);

  // b. Flutter job listing Kotlin as a plus -> NOT held
  setupJob(home, 'greenhouse:9103', {
    title: 'Senior Flutter Engineer',
    profileId: 'flutter',
    description: 'Requirements\n- 5+ years of Flutter, Kotlin is a plus\n- Dart\nNice to have:\n- Kotlin',
  });
  const flutterPlus = decideCvForJob(home, {}, { jobId: 'greenhouse:9103', now: NOW });
  assert.equal(flutterPlus.action, 'use');
  assert.equal(flutterPlus.cvId, 'cv-flutter');

  // c. Flutter job with "5+ years of Flutter": met by standard answer 6, allowed on main stack, held when skillYears=3 < 5
  const flutterReqOnly = extractJobTags({ title: 'Flutter Engineer', description: 'Requirements\n- 5+ years of Flutter\n- Dart' });
  const flutterByStd = matchCvTags({
    cvTags: ['Flutter', 'Dart'],
    jobTags: flutterReqOnly.tags,
    requirements: flutterReqOnly.requirements,
    yearsOfExperience: 8,
    skillYears: { flutter: 6 },
    mainStack: ['Flutter'],
  });
  assert.equal(flutterByStd.matches, true);
  assert.equal(flutterByStd.needsReview, false);
  const flutterByMain = matchCvTags({
    cvTags: ['Flutter', 'Dart'],
    jobTags: flutterReqOnly.tags,
    requirements: flutterReqOnly.requirements,
    yearsOfExperience: 8,
    mainStack: ['Flutter'],
  });
  assert.equal(flutterByMain.matches, true);
  assert.equal(flutterByMain.needsReview, true);
  const flutterTooLow = matchCvTags({
    cvTags: ['Flutter', 'Dart'],
    jobTags: flutterReqOnly.tags,
    requirements: flutterReqOnly.requirements,
    yearsOfExperience: 8,
    skillYears: { flutter: 3 },
    mainStack: ['Flutter'],
  });
  assert.equal(flutterTooLow.matches, false);
  assert.deepEqual(flutterTooLow.missingMustHaves, ['flutter']);

  // d. AI job with "2+ years of Python": held on AI CV without Python years, then recomputed to 'use' after saving Python=3
  setupJob(home, 'greenhouse:9104', {
    title: 'AI Engineer',
    profileId: 'ai',
    description: 'Requirements\n- LLM\n- RAG\n- 2+ years Python',
  });
  const aiHeld = decideCvForJob(home, {}, { jobId: 'greenhouse:9104', now: NOW });
  assert.equal(aiHeld.action, 'hold');
  assert.equal(aiHeld.holdKind, 'missing-must-have');
  assert.equal(aiHeld.bestCandidate.overlapPercent < 100, true);
  assert.match(aiHeld.holdReason, /2\+ years of python/i);
  assert.equal(unattendedMatchIssue(readDocument(home, 'jobs').jobs['greenhouse:9104'].cvDecision) !== null, true);

  updateDocument(home, 'questions', (doc) => {
    doc.standard.push({ id: 'skill-years-python', topic: 'skill-years', skill: 'Python', skillKey: 'python', value: 3, answer: '3' });
  });
  const aiRecomputed = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:9104'],
    { now: NOW },
  );
  assert.equal(aiRecomputed.recomputed, true);
  assert.equal(aiRecomputed.decision.action, 'use');
  assert.equal(aiRecomputed.decision.needsReview, false);

  // e. Full-stack job with general years ("5+ years of software development") -> NOT held
  setupJob(home, 'greenhouse:9105', {
    title: 'Full Stack Engineer',
    profileId: 'fullstack',
    description: 'Requirements\n- 5+ years of software development\n- TypeScript, React, Node.js',
  });
  const fsDecided = decideCvForJob(home, {}, { jobId: 'greenhouse:9105', now: NOW });
  assert.equal(fsDecided.action, 'use');
  assert.equal(fsDecided.cvId, 'cv-fullstack');

  // f. v9 -> v10 recompute: saved v9 Fuse Energy 'use' at 100% automatically recomputes to v10 'hold'
  setupJob(home, 'greenhouse:9106', {
    title: 'Senior Mobile Engineer',
    profileId: 'flutter',
    description: fuseDesc,
  });
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs['greenhouse:9106'].cvDecision = {
      ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs['greenhouse:9106'], {
        action: 'use',
        cvId: 'cv-flutter',
        profileId: 'flutter',
        overlapPercent: 100,
        jobTags: ['mobile', 'swift', 'kotlin', 'ios', 'android'],
      }, NOW),
      rulesVersion: 9,
    };
  });
  const recomputedFuse = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:9106'],
    { now: NOW },
  );
  assert.equal(recomputedFuse.recomputed, true);
  assert.equal(recomputedFuse.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(recomputedFuse.decision.action, 'hold');
});

test('v11 clause-scoped years, non-holding skill-proficiency review notes, still-held cases, Vietnamese, and v10->v11 recompute', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'config', (config) => {
    enableApply(config, 'greenhouse', true, NOW);
    enableUnattended(config, true, NOW);
    enableAutopilot(config, true, NOW);
    config.browser.signedInAt = NOW;
    config.autoSubmit = { dailyCap: 5, riskAcceptedAt: NOW };
    setInboxUploadConsent(config, 'granted', { acceptUpload: true, now: NOW });
    setApplicant(config, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+15550100',
      location: 'Remote, United States',
      cvId: 'cv-flutter',
    }, { confirmed: true, now: NOW });
  });
  bindApplicationsAccount(home, { account: { email: 'ada@example.com' } }, { now: NOW });

  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'flutter',
      name: 'Flutter Mobile',
      description: 'Senior Flutter and Dart mobile developer',
      cvId: 'cv-flutter',
      cvTitle: 'Senior Flutter Developer',
      tags: ['Flutter', 'Dart', 'Mobile', 'iOS', 'Android'],
      yearsOfExperience: 8,
      search: { keywords: ['Flutter', 'Mobile'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'flutter');
    upsertProfile(doc, {
      id: 'ai',
      name: 'AI Engineer',
      description: 'AI and LLM systems engineer',
      cvId: 'cv-ai',
      cvTitle: 'AI Engineer CV',
      tags: ['LLM', 'RAG', 'LangChain', 'Python'],
      yearsOfExperience: 8,
      search: { keywords: ['AI', 'LLM'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'ai');
  });
  writeGeneratedPdfFixture(home, 'cv-flutter', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'Flutter' });
  writeGeneratedPdfFixture(home, 'cv-ai', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'AI' });

  updateDocument(home, 'questions', (doc) => {
    doc.standard = [
      { id: 'years', topic: 'years', value: 8, answer: '8' },
      { id: 'skill-years-flutter', topic: 'skill-years', skill: 'Flutter', skillKey: 'flutter', value: 6, answer: '6' },
    ];
  });

  // Accenture: general years met, skill:python met, skill-proficiency emits non-holding review note
  const accentureDesc = [
    'Must have: 2+ years of software engineering experience, with strong Python skills',
    'Requirements:',
    '- LLM',
    '- RAG',
  ].join('\n');
  setupJob(home, 'greenhouse:9201', {
    title: 'AI Engineer',
    profileId: 'ai',
    description: accentureDesc,
  });
  const accentureDecided = decideCvForJob(home, {}, { jobId: 'greenhouse:9201', now: NOW });
  assert.equal(accentureDecided.action, 'use');
  assert.equal(accentureDecided.cvId, 'cv-ai');
  assert.deepEqual(accentureDecided.missingMustHaves, []);
  assert.equal(accentureDecided.overlapPercent, 100);
  assert.equal(accentureDecided.requirements.some((r) => r.kind === 'skill-experience'), false);
  const accExpEval = accentureDecided.fitSummary.requirements.find((r) => r.kind === 'experience');
  assert.equal(accExpEval?.status, 'met');
  const accPyEval = accentureDecided.fitSummary.requirements.find((r) => r.id === 'skill:python');
  assert.equal(accPyEval?.status, 'met');
  assert.equal(accentureDecided.needsReview, true);
  assert.equal(accentureDecided.reviewReasons.some((r) => /does not state how strong/i.test(r)), true);

  // Accenture on a CV missing Python still holds without duplicating proficiency review noise
  const accParsed = extractJobTags({ title: 'AI Engineer', description: accentureDesc });
  const missingPython = matchCvTags({
    cvTags: ['LLM', 'RAG'],
    jobTags: accParsed.tags,
    mustHaveTags: accParsed.mustHaveTags,
    mustHaveGroups: accParsed.mustHaveGroups,
    requirements: accParsed.requirements,
    yearsOfExperience: 8,
  });
  assert.equal(missingPython.matches, false);
  assert.deepEqual(missingPython.missingMustHaves, ['python']);
  assert.equal(missingPython.reviewReasons.some((r) => /does not state how strong/i.test(r)), false);

  // Citylink Shuttle: 8+ years of mobile/full-stack delivery, including recent multiplatform production apps (Flutter, KMP or React Native)
  const citylinkDesc = [
    'Requirements:',
    '- 8+ years of mobile/full-stack delivery, including recent multiplatform production apps (Flutter, KMP or React Native)',
    '- Mobile',
  ].join('\n');
  setupJob(home, 'greenhouse:9202', {
    title: 'Senior Mobile Engineer',
    profileId: 'flutter',
    description: citylinkDesc,
  });
  const citylinkDecided = decideCvForJob(home, {}, { jobId: 'greenhouse:9202', now: NOW });
  assert.equal(citylinkDecided.action, 'use');
  assert.equal(citylinkDecided.cvId, 'cv-flutter');
  assert.deepEqual(citylinkDecided.missingMustHaves, []);
  assert.equal(citylinkDecided.overlapPercent, 100);
  assert.equal(citylinkDecided.needsReview, false);
  const cityExpEval = citylinkDecided.fitSummary.requirements.find((r) => r.kind === 'experience');
  assert.equal(cityExpEval?.status, 'met');

  // Still-held cases on AI / Flutter CVs without stated years
  const stillHeldCases = [
    { id: 'greenhouse:9203', title: 'AI Engineer', profileId: 'ai', desc: 'Requirements:\n- LLM\n- RAG\n- 2+ years of Python' },
    { id: 'greenhouse:9204', title: 'Senior Mobile Engineer', profileId: 'flutter', desc: 'Requirements:\n- iOS and Android\n- 5+ years building mobile applications, deep in Swift or Kotlin' },
    { id: 'greenhouse:9205', title: 'AI Engineer', profileId: 'ai', desc: 'Requirements:\n- LLM\n- 8+ years with Python and RAG' },
    { id: 'greenhouse:9206', title: 'AI Engineer', profileId: 'ai', desc: 'Requirements:\n- LLM\n- RAG\n- Expertise in Python' },
    { id: 'greenhouse:9207', title: 'AI Engineer', profileId: 'ai', desc: 'Requirements:\n- LLM\n- RAG\n- 2+ years of experience in Python' },
    { id: 'greenhouse:9208', title: 'AI Engineer', profileId: 'ai', desc: 'Requirements:\n- LLM\n- RAG\n- 2+ years of Python development' },
    { id: 'greenhouse:9209', title: 'AI Engineer', profileId: 'ai', desc: 'Yêu cầu:\n- LLM\n- RAG\n- 2 năm kinh nghiệm với Python' },
  ];
  for (const item of stillHeldCases) {
    setupJob(home, item.id, { title: item.title, profileId: item.profileId, description: item.desc });
    const held = decideCvForJob(home, {}, { jobId: item.id, now: NOW });
    assert.equal(held.action, 'hold', `${item.id} should hold`);
    assert.equal(held.holdKind, 'missing-must-have', `${item.id} holdKind`);
  }

  // Vietnamese non-holding cases
  setupJob(home, 'greenhouse:9210', {
    title: 'AI Engineer',
    profileId: 'ai',
    description: 'Tối thiểu 2 năm kinh nghiệm phát triển phần mềm, thành thạo Python\nYêu cầu:\n- LLM\n- RAG',
  });
  const vnAcc = decideCvForJob(home, {}, { jobId: 'greenhouse:9210', now: NOW });
  assert.equal(vnAcc.action, 'use');
  assert.equal(vnAcc.cvId, 'cv-ai');
  assert.equal(vnAcc.needsReview, true);
  assert.equal(vnAcc.reviewReasons.some((r) => /does not state how strong/i.test(r)), true);

  setupJob(home, 'greenhouse:9211', {
    title: 'Senior Mobile Engineer',
    profileId: 'flutter',
    description: 'Yêu cầu:\n- 3 năm kinh nghiệm phát triển ứng dụng di động, bao gồm Flutter hoặc React Native\n- Mobile',
  });
  const vnCity = decideCvForJob(home, {}, { jobId: 'greenhouse:9211', now: NOW });
  assert.equal(vnCity.action, 'use');
  assert.equal(vnCity.cvId, 'cv-flutter');
  assert.equal(vnCity.needsReview, false);

  // v10 -> v11 recompute: saved v10 hold on Accenture and Citylink automatically recompute to v11 'use'
  for (const jobId of ['greenhouse:9201', 'greenhouse:9202']) {
    updateDocument(home, 'jobs', (doc) => {
      doc.jobs[jobId].cvDecision = {
        ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs[jobId], {
          action: 'hold',
          holdKind: 'missing-must-have',
          holdReason: 'CV does not state required years.',
        }, NOW),
        rulesVersion: 10,
      };
    });
    const recomputed = resolveCvDecision(
      home,
      readDocument(home, 'profiles'),
      readDocument(home, 'jobs').jobs[jobId],
      { now: NOW },
    );
    assert.equal(recomputed.recomputed, true);
    assert.equal(recomputed.decision.rulesVersion, CV_MATCH_RULES_VERSION);
    assert.equal(recomputed.decision.action, 'use');
  }

  // Adding skillYears: { python: 3 } clears Accenture needsReview to false
  updateDocument(home, 'questions', (doc) => {
    doc.standard.push({ id: 'skill-years-python', topic: 'skill-years', skill: 'Python', skillKey: 'python', value: 3, answer: '3' });
  });
  const accCleared = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs['greenhouse:9201'],
    { now: NOW },
  );
  assert.equal(accCleared.recomputed, true);
  assert.equal(accCleared.decision.action, 'use');
  assert.equal(accCleared.decision.needsReview, false);
});

test('end-to-end job add and cv decide handles plain-text Dreamshift, AKTOR, non-tech hold, and v11->v12 recompute', (t) => {
  const home = makeHome(t);
  updateDocument(home, 'profiles', (doc) => {
    upsertProfile(doc, {
      id: 'fullstack',
      name: 'Full-Stack',
      description: 'TypeScript, Node.js, and React engineer',
      cvId: 'cv-fullstack',
      cvTitle: 'Full-Stack Engineer CV',
      tags: ['TypeScript', 'Node.js', 'React'],
      yearsOfExperience: 5,
      search: { keywords: ['TypeScript', 'Node.js'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'fullstack');
    upsertProfile(doc, {
      id: 'ai',
      name: 'AI Engineer',
      description: 'LLM and RAG systems engineer',
      cvId: 'cv-ai',
      cvTitle: 'AI Engineer CV',
      tags: ['LLM', 'RAG', 'Python'],
      yearsOfExperience: 5,
      search: { keywords: ['LLM', 'RAG'], locations: ['Remote'], workTypes: ['remote'] },
    }, NOW);
    useAutoPdf(doc, 'ai');
  });
  writeGeneratedPdfFixture(home, 'cv-fullstack', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'FullStack' });
  writeGeneratedPdfFixture(home, 'cv-ai', { cvUpdatedAt: '2026-12-08T09:00:00.000Z', marker: 'AI' });

  const dreamshiftAdd = runCli(home, ['job', 'add'], JSON.stringify({
    title: 'Software Engineer',
    company: 'Dreamshift',
    location: 'Remote',
    workType: 'remote',
    description: [
      'The role',
      '3+ years building production software with strong TypeScript and Node.js.',
      'You will ship TypeScript services, stay comfortable on Linux servers, and build with Claude Code; React and Electron apps.',
    ].join('\n'),
  }));
  assert.equal(dreamshiftAdd.status, 0, dreamshiftAdd.stderr);
  const dreamshiftId = JSON.parse(dreamshiftAdd.stdout).id;

  const dreamshiftDecide = runCli(home, ['cv', 'decide', dreamshiftId], '');
  assert.equal(dreamshiftDecide.status, 0, dreamshiftDecide.stderr);
  const dreamshift = JSON.parse(dreamshiftDecide.stdout);
  assert.equal(dreamshift.action, 'use');
  assert.notEqual(dreamshift.holdKind, 'no-job-tags');
  assert.equal(dreamshift.cvId, 'cv-fullstack');
  assert.deepEqual(dreamshift.jobTags, ['typescript', 'node.js', 'linux', 'react']);
  assert.equal(dreamshift.overlapPercent, 75);
  assert.deepEqual(dreamshift.missingSkills, ['linux']);
  assert.deepEqual(dreamshift.fitSummary.missing, ['linux']);
  assert.deepEqual(readDocument(home, 'profiles').profiles.find((p) => p.id === 'fullstack').tags, ['TypeScript', 'Node.js', 'React']);

  const aktorAdd = runCli(home, ['job', 'add'], JSON.stringify({
    title: '(Senior) AI Solutions Engineer',
    company: 'AKTOR',
    location: 'Remote',
    workType: 'remote',
    description: [
      'About the role',
      'Build production LLM agents with RAG pipelines, evaluation datasets, and prompt engineering.',
    ].join('\n'),
  }));
  assert.equal(aktorAdd.status, 0, aktorAdd.stderr);
  const aktorId = JSON.parse(aktorAdd.stdout).id;

  const aktorDecide = runCli(home, ['cv', 'decide', aktorId], '');
  assert.equal(aktorDecide.status, 0, aktorDecide.stderr);
  const aktor = JSON.parse(aktorDecide.stdout);
  assert.equal(aktor.action, 'use');
  assert.notEqual(aktor.holdKind, 'no-job-tags');
  assert.equal(aktor.cvId, 'cv-ai');
  assert.deepEqual(aktor.jobTags, ['llm', 'rag']);
  assert.equal(aktor.overlapPercent, 100);

  const nonTechAdd = runCli(home, ['job', 'add'], JSON.stringify({
    title: 'Office Operations Coordinator',
    company: 'Northwind Operations',
    location: 'Remote',
    workType: 'remote',
    description: [
      'The role',
      'Go through customer requests every day, react quickly to incidents, and coordinate office logistics.',
    ].join('\n'),
  }));
  assert.equal(nonTechAdd.status, 0, nonTechAdd.stderr);
  const nonTechId = JSON.parse(nonTechAdd.stdout).id;

  const nonTechDecide = runCli(home, ['cv', 'decide', nonTechId], '');
  assert.equal(nonTechDecide.status, 0, nonTechDecide.stderr);
  const nonTech = JSON.parse(nonTechDecide.stdout);
  assert.equal(nonTech.action, 'hold');
  assert.equal(nonTech.holdKind, 'no-job-tags');
  assert.deepEqual(nonTech.jobTags, []);

  // Saved v11 hold: no-job-tags on plain-text job automatically recomputes to v12
  updateDocument(home, 'jobs', (doc) => {
    doc.jobs[dreamshiftId].cvDecision = {
      ...buildCvDecisionRecord(home, readDocument(home, 'profiles'), doc.jobs[dreamshiftId], {
        action: 'hold',
        holdKind: 'no-job-tags',
        holdReason: 'No recognizable skills were found in the job description.',
        jobTags: [],
      }, NOW),
      rulesVersion: 11,
    };
  });
  const upgraded = resolveCvDecision(
    home,
    readDocument(home, 'profiles'),
    readDocument(home, 'jobs').jobs[dreamshiftId],
    { now: NOW },
  );
  assert.equal(upgraded.recomputed, true);
  assert.equal(upgraded.decision.rulesVersion, 12);
  assert.equal(upgraded.decision.rulesVersion, CV_MATCH_RULES_VERSION);
  assert.equal(upgraded.decision.action, 'use');
  assert.deepEqual(upgraded.decision.jobTags, ['typescript', 'node.js', 'linux', 'react']);
  assert.deepEqual(upgraded.decision.missingSkills, ['linux']);
});
