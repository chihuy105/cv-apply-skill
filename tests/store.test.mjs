import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DIRS, FILES, UserError, browserSessions, defaultDocument, initHome, readDocument, resolveHome, updateDocument, writeDocument } from '../scripts/lib/store.mjs';

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveHome respects CV_APPLY_HOME and falls back to ~/.cv-apply', () => {
  assert.equal(resolveHome({ CV_APPLY_HOME: '/x/y' }), '/x/y');
  assert.equal(resolveHome({}), join(homedir(), '.cv-apply'));
  assert.equal(resolveHome({ CV_APPLY_HOME: '   ' }), join(homedir(), '.cv-apply'));
});

test('initHome creates folder, subdirectories and default files with expected modes', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const created = initHome(home);
  assert.ok(created.includes('config.json'));
  assert.ok(created.includes('runs/'));
  for (const dir of DIRS) {
    assert.ok(existsSync(join(home, dir)));
  }
  for (const file of Object.values(FILES)) {
    assert.ok(existsSync(join(home, file)));
  }
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
  assert.deepEqual(readDocument(home, 'config'), defaultDocument('config'));
  assert.deepEqual(defaultDocument('config').sources, {});
});

test('initHome is idempotent and non-destructive', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  writeFileSync(join(home, 'profiles.json'), '{"schemaVersion":1,"profiles":[{"id":"keep"}]}\n');
  const second = initHome(home);
  assert.deepEqual(second, []);
  assert.deepEqual(readDocument(home, 'profiles'), { schemaVersion: 1, profiles: [{ id: 'keep' }] });
});

test('readDocument validates existence, JSON syntax and schemaVersion', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  assert.throws(
    () => readDocument(home, 'config'),
    (err) => err instanceof UserError && err.message.includes('run init first'),
  );
  initHome(home);
  writeFileSync(join(home, 'config.json'), '{oops');
  assert.throws(
    () => readDocument(home, 'config'),
    (err) => err instanceof UserError && err.message.includes('not valid JSON'),
  );
  writeFileSync(join(home, 'config.json'), '{"schemaVersion":2}');
  assert.throws(
    () => readDocument(home, 'config'),
    (err) => err instanceof UserError && err.message.includes('newer than this skill supports'),
  );
});

test('writeDocument atomically replaces file with mode 0600 and leaves no tmp file', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  const updated = { ...defaultDocument('config'), companyBlocklist: ['Acme'] };
  writeDocument(home, 'config', updated);
  assert.deepEqual(readDocument(home, 'config'), updated);
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
  const tmpEntries = readdirSync(home).filter((entry) => entry.includes('.tmp-'));
  assert.deepEqual(tmpEntries, []);
});

test('updateDocument persists mutation, releases lock and cleans up lock on error', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  const result = updateDocument(home, 'config', (doc) => {
    doc.companyBlocklist.push('Acme');
    return doc.companyBlocklist.length;
  });
  assert.equal(result, 1);
  assert.equal(existsSync(join(home, '.lock')), false);
  assert.deepEqual(readDocument(home, 'config').companyBlocklist, ['Acme']);

  assert.throws(() => {
    updateDocument(home, 'config', (doc) => {
      doc.companyBlocklist.push('ShouldNotPersist');
      throw new Error('boom');
    });
  }, /boom/);
  assert.equal(existsSync(join(home, '.lock')), false);
  assert.deepEqual(readDocument(home, 'config').companyBlocklist, ['Acme']);
});

test('updateDocument recovers from a stale lock', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  const lock = join(home, '.lock');
  mkdirSync(lock);
  const past = new Date(Date.now() - 60000);
  utimesSync(lock, past, past);
  const result = updateDocument(home, 'config', (doc) => {
    doc.companyBlocklist.push('Recovered');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readDocument(home, 'config').companyBlocklist, ['Recovered']);
});

test('default config omits scoring and existing config with scoring still reads', (t) => {
  assert.equal(Object.hasOwn(defaultDocument('config'), 'scoring'), false);
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  const legacyConfig = {
    ...defaultDocument('config'),
    scoring: { autoSubmitMin: 75, potentialMin: 50 },
  };
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(legacyConfig, null, 2)}\n`);
  const loaded = readDocument(home, 'config');
  assert.deepEqual(loaded, legacyConfig);
});

test('browserSessions gives each data folder its own stable session names', (t) => {
  const tmp = makeTmp(t);
  const a = join(tmp, 'a');
  const before = browserSessions(a);
  assert.match(before.linkedin, /^cv-apply-[0-9a-f]{12}$/);
  assert.match(before.form, /^cv-apply-form-[0-9a-f]{12}$/);
  assert.equal(before.form.slice('cv-apply-form-'.length), before.linkedin.slice('cv-apply-'.length));
  mkdirSync(a);
  assert.deepEqual(browserSessions(a), before);
  assert.deepEqual(browserSessions(`${a}/`), before);
  assert.notDeepEqual(browserSessions(join(tmp, 'b')), before);
  const link = join(tmp, 'link');
  symlinkSync(tmp, link);
  assert.deepEqual(browserSessions(join(link, 'a')), before);
  assert.deepEqual(browserSessions(join(link, 'c', 'd')), browserSessions(join(tmp, 'c', 'd')));
  assert.equal('session' in defaultDocument('config').browser, false);
});
