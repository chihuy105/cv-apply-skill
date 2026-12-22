import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DIRS, FILES, UserError, browserSessions, defaultDocument, initHome, readDocument, resolveHome, siteBrowserProfile, updateDocument, writeDocument } from '../scripts/lib/store.mjs';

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
  assert.match(before.itviec, /^cv-apply-itviec-[0-9a-f]{12}$/);
  assert.match(before.topdev, /^cv-apply-topdev-[0-9a-f]{12}$/);
  assert.equal(before.form.slice('cv-apply-form-'.length), before.linkedin.slice('cv-apply-'.length));
  assert.equal(before.itviec.slice('cv-apply-itviec-'.length), before.linkedin.slice('cv-apply-'.length));
  assert.equal(before.topdev.slice('cv-apply-topdev-'.length), before.linkedin.slice('cv-apply-'.length));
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

test('siteBrowserProfile isolates site directories, enforces 0700 privacy, avoids seeding, and rejects aliases', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  initHome(home);
  assert.equal(existsSync(join(home, 'itviec-profile')), false);
  assert.equal(existsSync(join(home, 'topdev-profile')), false);

  writeFileSync(join(home, 'browser-profile', 'Cookies'), 'linkedin-sentinel', { mode: 0o600 });

  const li = siteBrowserProfile(home, 'linkedin');
  assert.deepEqual(li, { session: browserSessions(home).linkedin, profileDir: join(home, 'browser-profile') });
  assert.equal(existsSync(join(home, 'itviec-profile')), false);
  assert.equal(existsSync(join(home, 'topdev-profile')), false);

  const itviec = siteBrowserProfile(home, 'itviec');
  assert.deepEqual(itviec, { session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile') });
  assert.equal(existsSync(join(home, 'itviec-profile')), true);
  assert.equal(existsSync(join(home, 'topdev-profile')), false);
  assert.deepEqual(readdirSync(itviec.profileDir), []);
  assert.equal(statSync(itviec.profileDir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(itviec.profileDir, 'Cookies')), false);

  writeFileSync(join(itviec.profileDir, 'board-state'), 'keep', { mode: 0o600 });
  const itviecAgain = siteBrowserProfile(home, 'itviec');
  assert.deepEqual(itviecAgain, itviec);
  assert.equal(existsSync(join(itviec.profileDir, 'board-state')), true);

  const topdev = siteBrowserProfile(home, 'topdev');
  assert.deepEqual(topdev, { session: browserSessions(home).topdev, profileDir: join(home, 'topdev-profile') });
  assert.deepEqual(readdirSync(topdev.profileDir), []);
  assert.equal(statSync(topdev.profileDir).mode & 0o777, 0o700);

  const linkedTmp = join(tmp, 'linked-root');
  symlinkSync(tmp, linkedTmp);
  const linkedHome = join(linkedTmp, 'home');
  assert.equal(siteBrowserProfile(linkedHome, 'itviec').session, itviec.session);
  assert.equal(siteBrowserProfile(linkedHome, 'topdev').session, topdev.session);

  for (const unknown of ['greenhouse', 'form', 'bogus', '', '__proto__']) {
    assert.throws(() => siteBrowserProfile(home, unknown), UserError);
  }

  if (process.platform !== 'win32') {
    const modeHome = join(tmp, 'mode-home');
    initHome(modeHome);
    mkdirSync(join(modeHome, 'itviec-profile'), { mode: 0o755 });
    chmodSync(join(modeHome, 'itviec-profile'), 0o755);
    assert.throws(() => siteBrowserProfile(modeHome, 'itviec'), UserError);
    assert.equal(statSync(join(modeHome, 'itviec-profile')).mode & 0o777, 0o755);

    const fileHome = join(tmp, 'file-home');
    initHome(fileHome);
    writeFileSync(join(fileHome, 'topdev-profile'), 'not-a-dir', { mode: 0o600 });
    assert.throws(() => siteBrowserProfile(fileHome, 'topdev'), UserError);
  }

  for (const badDir of ['itviec-profile', './itviec-profile', 'itviec-profile/', 'sub/../itviec-profile', '.', 'itviec-profile/nested']) {
    const aliasHome = join(tmp, `alias-${badDir.replace(/[^a-z0-9]/gi, '_')}`);
    initHome(aliasHome);
    const badConfig = { ...defaultDocument('config'), browser: { profileDir: badDir, signedInAt: null, agentBrowserVersion: null } };
    assert.throws(() => siteBrowserProfile(aliasHome, 'itviec', badConfig), UserError, `expected ${badDir} to fail for itviec`);
    assert.throws(() => siteBrowserProfile(aliasHome, 'linkedin', badConfig), UserError, `expected ${badDir} to fail for linkedin`);
    assert.equal(existsSync(join(aliasHome, 'itviec-profile')), false);
  }

  const symParent = join(tmp, 'sym-parent');
  initHome(symParent);
  symlinkSync(join(symParent, 'itviec-profile'), join(symParent, 'sub'));
  const nestedConfig = { ...defaultDocument('config'), browser: { profileDir: 'sub/leaf', signedInAt: null, agentBrowserVersion: null } };
  assert.throws(() => siteBrowserProfile(symParent, 'itviec', nestedConfig), UserError);
  assert.equal(existsSync(join(symParent, 'itviec-profile')), false);

  const symBoardHome = join(tmp, 'sym-board');
  initHome(symBoardHome);
  symlinkSync(join(symBoardHome, 'browser-profile'), join(symBoardHome, 'itviec-profile'));
  assert.throws(() => siteBrowserProfile(symBoardHome, 'itviec'), UserError);

  const danglingBoardHome = join(tmp, 'dangling-board');
  initHome(danglingBoardHome);
  const danglingTarget = join(danglingBoardHome, 'browser-profile', 'missing-target');
  symlinkSync(danglingTarget, join(danglingBoardHome, 'itviec-profile'));
  assert.throws(() => siteBrowserProfile(danglingBoardHome, 'itviec'), UserError);
  assert.equal(existsSync(danglingTarget), false);

  const reverseSymHome = join(tmp, 'reverse-sym');
  initHome(reverseSymHome);
  rmSync(join(reverseSymHome, 'browser-profile'), { recursive: true, force: true });
  symlinkSync(join(reverseSymHome, 'itviec-profile'), join(reverseSymHome, 'browser-profile'));
  assert.throws(() => siteBrowserProfile(reverseSymHome, 'itviec'), UserError);
  assert.throws(() => siteBrowserProfile(reverseSymHome, 'linkedin'), UserError);
  assert.equal(existsSync(join(reverseSymHome, 'itviec-profile')), false);

  const customLiHome = join(tmp, 'custom-li');
  initHome(customLiHome);
  const customConfig = { ...defaultDocument('config'), browser: { profileDir: 'custom-li', signedInAt: null, agentBrowserVersion: null } };
  mkdirSync(join(customLiHome, 'custom-li'), { mode: 0o700 });
  assert.deepEqual(siteBrowserProfile(customLiHome, 'itviec', customConfig), {
    session: browserSessions(customLiHome).itviec,
    profileDir: join(customLiHome, 'itviec-profile'),
  });
  const customDefaultAlias = join(tmp, 'custom-default-alias');
  initHome(customDefaultAlias);
  symlinkSync(join(customDefaultAlias, 'browser-profile'), join(customDefaultAlias, 'itviec-profile'));
  assert.throws(() => siteBrowserProfile(customDefaultAlias, 'itviec', customConfig), UserError);

  const peerHome = join(tmp, 'peer-alias');
  initHome(peerHome);
  symlinkSync(join(peerHome, 'itviec-profile'), join(peerHome, 'topdev-profile'));
  assert.throws(() => siteBrowserProfile(peerHome, 'topdev'), UserError);
  assert.throws(() => siteBrowserProfile(peerHome, 'itviec'), UserError);

  let caseInsensitive = false;
  try {
    const s1 = lstatSync(home, { bigint: true });
    const s2 = lstatSync(join(tmp, 'HOME'), { bigint: true });
    caseInsensitive = s1.dev === s2.dev && s1.ino === s2.ino;
  } catch {
    caseInsensitive = false;
  }
  if (caseInsensitive) {
    const caseHome = join(tmp, 'case-home');
    initHome(caseHome);
    const upperConfig = { ...defaultDocument('config'), browser: { profileDir: 'ITVIEC-PROFILE', signedInAt: null, agentBrowserVersion: null } };
    assert.throws(() => siteBrowserProfile(caseHome, 'itviec', upperConfig), UserError);
    assert.equal(existsSync(join(caseHome, 'itviec-profile')), false);
  }

  const symlinkDotDotHome = join(tmp, 'symlink-dotdot');
  initHome(symlinkDotDotHome);
  mkdirSync(join(symlinkDotDotHome, 'sub'), { mode: 0o700 });
  mkdirSync(join(symlinkDotDotHome, 'other'), { mode: 0o700 });
  symlinkSync(join(symlinkDotDotHome, 'sub'), join(symlinkDotDotHome, 'other', 'link'));
  symlinkSync('other/link/../itviec-profile', join(symlinkDotDotHome, 'custom-li'));
  const dotDotConfig = { ...defaultDocument('config'), browser: { profileDir: 'custom-li', signedInAt: null, agentBrowserVersion: null } };
  assert.throws(() => siteBrowserProfile(symlinkDotDotHome, 'itviec', dotDotConfig), UserError);
  assert.throws(() => siteBrowserProfile(symlinkDotDotHome, 'linkedin', dotDotConfig), UserError);
  assert.equal(existsSync(join(symlinkDotDotHome, 'itviec-profile')), false);

  const nestedDotDotHome = join(tmp, 'nested-dotdot');
  initHome(nestedDotDotHome);
  mkdirSync(join(nestedDotDotHome, 'sub'), { mode: 0o700 });
  mkdirSync(join(nestedDotDotHome, 'other'), { mode: 0o700 });
  mkdirSync(join(nestedDotDotHome, 'itviec-profile'), { mode: 0o700 });
  symlinkSync(join(nestedDotDotHome, 'sub'), join(nestedDotDotHome, 'other', 'link'));
  symlinkSync('other/link/../itviec-profile/nested', join(nestedDotDotHome, 'custom-nested-li'));
  const nestedDotDotConfig = { ...defaultDocument('config'), browser: { profileDir: 'custom-nested-li', signedInAt: null, agentBrowserVersion: null } };
  assert.throws(() => siteBrowserProfile(nestedDotDotHome, 'itviec', nestedDotDotConfig), UserError);
  assert.throws(() => siteBrowserProfile(nestedDotDotHome, 'linkedin', nestedDotDotConfig), UserError);

  if (process.platform !== 'win32') {
    const backslashHome = join(tmp, 'backslash-home');
    initHome(backslashHome);
    symlinkSync('.', join(backslashHome, 'other\\link'));
    symlinkSync('other\\link/itviec-profile', join(backslashHome, 'custom-li'));
    const backslashConfig = { ...defaultDocument('config'), browser: { profileDir: 'custom-li', signedInAt: null, agentBrowserVersion: null } };
    assert.throws(() => siteBrowserProfile(backslashHome, 'itviec', backslashConfig), UserError);
    assert.equal(existsSync(join(backslashHome, 'itviec-profile')), false);
  }
});
