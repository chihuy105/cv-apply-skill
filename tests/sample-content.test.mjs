import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCvForSampleContent,
  findSampleContentInCv,
  findSampleContentInText,
  findUntidyContentInCv,
  sampleContentReason,
} from '../scripts/lib/sample-content.mjs';
import { UserError, initHome } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-sample-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return home;
}

function runCli(home, args, input = undefined, envExtra = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: home, TZ: 'UTC', ...envExtra },
    input,
    encoding: 'utf8',
  });
}

const sampleCv = {
  cvId: 'cv-1',
  title: 'Test CV',
  parseStatus: 'ready',
  data: {
    header: {
      name: 'Jane Nguyen',
      headline: ['Backend Engineer'],
      contacts: [{ id: 'c1', icon: 'mail', label: 'jane@example.org' }],
    },
    sections: [
      {
        id: 's1',
        type: 'summary',
        title: 'Summary',
        items: [{ id: 'i1', kind: 'text', text: 'Backend engineer with six years on payment systems.' }],
      },
      {
        id: 's2',
        type: 'summary',
        title: 'Summary',
        items: [
          {
            id: 'i2',
            kind: 'text',
            text: 'Software engineer with 4 years building web products in small teams. Works across a React front end and a Node.js API.',
          },
        ],
      },
      {
        id: 's3',
        type: 'experience',
        title: 'Experience',
        items: [
          {
            id: 'i3',
            kind: 'entry',
            title: 'Backend Engineer',
            subtitle: 'Acme Pay',
            location: 'Hanoi',
            period: { start: '01/2020', end: '', present: true },
            bullets: ['Built the settlement service.'],
            projects: [],
          },
        ],
      },
      {
        id: 's4',
        type: 'experience',
        title: 'Experience',
        items: [
          {
            id: 'i4',
            kind: 'entry',
            title: 'Software Engineer',
            subtitle: 'Brightlane Software',
            location: 'Austin, TX',
            period: { start: '02/2023', end: '', present: true },
            bullets: ['Cut the checkout API p95 from 1.8s to 620ms by batching three sequential queries.'],
            projects: [],
          },
          {
            id: 'i5',
            kind: 'entry',
            title: 'Senior Developer',
            subtitle: 'Meridian Health',
            location: 'Remote',
            period: { start: '03/2022', end: '01/2023' },
            bullets: [],
            projects: [
              {
                id: 'p1',
                name: 'Patient portal',
                subtitle: 'Healthcare services',
                description:
                  'A portal giving patients access to consultations, appointment booking and health records, with activity syncing from Apple Health and Google Fit.',
                links: [],
                tech: [],
              },
            ],
          },
        ],
      },
    ],
  },
};

const cleanCv = {
  cvId: 'cv-1',
  title: 'Test CV',
  parseStatus: 'ready',
  data: {
    header: {
      name: 'John Doe Nguyen',
      headline: ['Backend Engineer'],
      contacts: [{ id: 'c1', icon: 'mail', label: 'jane@example.org' }],
    },
    sections: [
      sampleCv.data.sections[0],
      sampleCv.data.sections[2],
      {
        id: 's5',
        type: 'experience',
        title: 'Experience',
        items: [
          {
            id: 'i6',
            kind: 'entry',
            title: 'Software Engineer',
            subtitle: 'Meridian Health',
            location: 'Austin, TX',
            period: { start: '01/2018', end: '12/2019' },
            bullets: ['Maintained the TypeScript and React patient app.'],
            projects: [],
          },
        ],
      },
      {
        id: 's6',
        type: 'education',
        title: 'Education',
        items: [
          {
            id: 'i7',
            kind: 'entry',
            title: 'BSc in Computer Science',
            subtitle: 'University of Texas at Austin',
            location: 'Austin, TX',
            period: { start: '09/2014', end: '06/2018' },
            bullets: [],
            projects: [],
          },
        ],
      },
    ],
  },
};

test('findSampleContentInCv finds example sections by position and ignores clean real-world CVs', () => {
  const findings = findSampleContentInCv(sampleCv);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].section, 'Summary');
  assert.equal(findings[0].type, 'summary');
  assert.equal(findings[0].position, 2);
  assert.equal(findings[1].section, 'Experience');
  assert.equal(findings[1].type, 'experience');
  assert.equal(findings[1].position, 4);
  assert.equal(findings[1].examples.includes('Brightlane Software'), true);
  assert.equal(
    findings[1].examples.includes('A portal giving patients access to consultations, appointment booking and health records'),
    true,
  );
  assert.deepEqual(findSampleContentInCv(cleanCv), []);
});

test('checkCvForSampleContent formats plain reason and reports clean CVs as clean', () => {
  const dirty = checkCvForSampleContent(sampleCv);
  assert.equal(dirty.clean, false);
  assert.match(dirty.reason, /Summary \(section 2\)/);
  assert.match(dirty.reason, /Experience \(section 4\)/);
  assert.match(dirty.reason, /Delete or replace that example text in the CV, then make its PDF\./);

  assert.deepEqual(checkCvForSampleContent(cleanCv), { clean: true, findings: [], emptySections: [], warnings: [], reason: null });
});

test('findSampleContentInText matches distinctive phrases and avoids real-world false positives', () => {
  const hit = findSampleContentInText('Worked at Brightlane Software; reference jordan@blakestudio.com');
  assert.deepEqual(
    hit.map((item) => item.section),
    ['Experience', 'References'],
  );

  const miss = findSampleContentInText(
    'Senior Developer at Meridian Health, BSc University of Texas at Austin, AWS Certified Developer - Associate, TypeScript, React, Node.js, GPA 3.8/4',
  );
  assert.deepEqual(miss, []);
  assert.deepEqual(findSampleContentInText('John Doe, linkedin.com/in/johndoe1990, john.doe@acme.io'), []);
});

test('sampleContentReason shortens examples past 60 characters and caps at two per section', () => {
  const longExample = 'A portal giving patients access to consultations, appointment booking and health records';
  const reason = sampleContentReason(
    [
      {
        section: 'Experience',
        position: 2,
        examples: [longExample, 'Brightlane Software', 'Migrated 40 legacy jQuery pages to React components'],
      },
    ],
    'make its PDF',
  );
  assert.match(reason, /"[^"]+\.\.\.", "Brightlane Software"/);
  assert.equal(reason.includes('Migrated 40 legacy'), false);
});

test('findSampleContentInCv rejects malformed or unparsed inputs with UserError', () => {
  for (const bad of [{}, { data: null, parseStatus: 'parsing' }, { data: { sections: 'x' } }, []]) {
    assert.throws(
      () => findSampleContentInCv(bad),
      (err) => err instanceof UserError && /data\.sections/.test(err.message),
    );
  }
});

test('CLI cv check exits 0 for dirty or clean CVs and exits 2 for malformed input', (t) => {
  const home = makeHome(t);
  const dirtyRun = runCli(home, ['cv', 'check'], JSON.stringify(sampleCv));
  assert.equal(dirtyRun.status, 0, dirtyRun.stderr);
  assert.equal(JSON.parse(dirtyRun.stdout).clean, false);

  const cleanRun = runCli(home, ['cv', 'check'], JSON.stringify(cleanCv));
  assert.equal(cleanRun.status, 0, cleanRun.stderr);
  assert.equal(JSON.parse(cleanRun.stdout).clean, true);

  const badRun = runCli(home, ['cv', 'check'], '{"data":null}');
  assert.equal(badRun.status, 2);
});

function cvWith(sections) {
  return { cvId: 'cv-2', title: 'T', parseStatus: 'ready', data: { header: { name: 'Jane Nguyen', headline: [], contacts: [] }, sections } };
}

test('cv check flags a heading with nothing under it and a group label with no entries, and only warns on a one-paragraph summary', () => {
  const longSummary = 'Senior developer with many years of experience building products. '.repeat(12);
  const cv = cvWith([
    { id: 's1', type: 'summary', title: 'Summary', items: [{ id: 'i1', kind: 'text', text: longSummary }] },
    { id: 's2', type: 'references', title: 'Reference from my colleagues', items: [{ id: 'i2', kind: 'achievement', title: '', description: ' ' }] },
    { id: 's3', type: 'projectGroups', title: 'Other Projects', items: [
      { id: 'g1', kind: 'groupList', label: 'Game 2048', entries: [{ id: 'e1', name: '', description: '' }] },
      { id: 'g2', kind: 'groupList', label: 'Tools', entries: [{ id: 'e2', name: 'CLI', description: 'A small CLI' }] },
    ] },
    { id: 's4', type: 'skills', title: 'Hidden skills', hidden: true, items: [] },
  ]);
  const { empty, warnings } = findUntidyContentInCv(cv);
  assert.deepEqual(empty.map((item) => [item.position, item.section]), [[2, 'Reference from my colleagues'], [3, 'Other Projects']]);
  assert.match(empty[1].problem, /Game 2048/);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].section, 'Summary');

  const result = checkCvForSampleContent(cv);
  assert.equal(result.clean, false);
  assert.match(result.reason, /Reference from my colleagues \(section 2\)/);
});

test('a long summary alone or a summary with line breaks does not make the CV unclean', () => {
  const longSummary = 'Senior developer with many years of experience building products. '.repeat(12);
  const dense = checkCvForSampleContent(cvWith([{ id: 's1', type: 'summary', title: 'Summary', items: [{ id: 'i1', kind: 'text', text: longSummary }] }]));
  assert.equal(dense.clean, true);
  assert.equal(dense.warnings.length, 1);
  const broken = checkCvForSampleContent(cvWith([{ id: 's1', type: 'summary', title: 'Summary', items: [{ id: 'i1', kind: 'text', text: `${longSummary}\n${longSummary}` }] }]));
  assert.equal(broken.warnings.length, 0);
});
