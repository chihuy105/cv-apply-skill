import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOPDEV_CLOSED_MESSAGE } from '../scripts/lib/sources.mjs';
import { DIRS, FILES, UserError, assertSafeFormStorage, browserSessions, defaultDocument, discardItviecProfile, initHome, readDocument, readOptionalDocument, resolveHome, siteBrowserProfile, updateDocument, withLock, writeDocument } from '../scripts/lib/store.mjs';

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
  mkdirSync(lock, { mode: 0o700 });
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
  assert.equal(Object.hasOwn(before, 'topdev'), false);
  assert.equal(before.form.slice('cv-apply-form-'.length), before.linkedin.slice('cv-apply-'.length));
  assert.equal(before.itviec.slice('cv-apply-itviec-'.length), before.linkedin.slice('cv-apply-'.length));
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

  assert.throws(
    () => siteBrowserProfile(home, 'topdev'),
    (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
  );
  assert.equal(existsSync(join(home, 'topdev-profile')), false);

  const linkedTmp = join(tmp, 'linked-root');
  symlinkSync(tmp, linkedTmp);
  const linkedHome = join(linkedTmp, 'home');
  assert.equal(siteBrowserProfile(linkedHome, 'itviec').session, itviec.session);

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

  for (const badDir of ['topdev-profile', 'sub/../topdev-profile']) {
    for (const withExisting of [false, true]) {
      const tdHome = join(tmp, `td-${badDir.replace(/[^a-z0-9]/gi, '_')}-${withExisting ? 'existing' : 'absent'}`);
      initHome(tdHome);
      if (withExisting) {
        mkdirSync(join(tdHome, 'topdev-profile'), { mode: 0o700 });
        writeFileSync(join(tdHome, 'topdev-profile', 'state'), 'topdev-state', { mode: 0o600 });
      }
      const badConfig = { ...defaultDocument('config'), browser: { profileDir: badDir, signedInAt: null, agentBrowserVersion: null } };
      assert.throws(() => siteBrowserProfile(tdHome, 'linkedin', badConfig), UserError, `expected ${badDir} to fail for linkedin`);
      if (withExisting) {
        assert.equal(readFileSync(join(tdHome, 'topdev-profile', 'state'), 'utf8'), 'topdev-state');
      } else {
        assert.equal(existsSync(join(tdHome, 'topdev-profile')), false);
      }
    }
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
  assert.throws(
    () => siteBrowserProfile(peerHome, 'topdev'),
    (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
  );
  assert.throws(() => siteBrowserProfile(peerHome, 'itviec'), UserError);

  const revPeerHome = join(tmp, 'rev-peer-alias');
  initHome(revPeerHome);
  mkdirSync(join(revPeerHome, 'topdev-profile'), { mode: 0o700 });
  writeFileSync(join(revPeerHome, 'topdev-profile', 'state'), 'topdev-state', { mode: 0o600 });
  symlinkSync(join(revPeerHome, 'topdev-profile'), join(revPeerHome, 'itviec-profile'));
  assert.throws(() => siteBrowserProfile(revPeerHome, 'itviec'), UserError);
  assert.equal(readFileSync(join(revPeerHome, 'topdev-profile', 'state'), 'utf8'), 'topdev-state');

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

test('initHome refuses unsafe existing home, subdirectories, and files without modifying them', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;

  const permHome = join(tmp, 'perm-home');
  mkdirSync(permHome, { mode: 0o755 });
  chmodSync(permHome, 0o755);
  assert.throws(() => initHome(permHome), UserError);
  assert.equal(statSync(permHome).mode & 0o777, 0o755);
  assert.equal(existsSync(join(permHome, 'config.json')), false);

  const realTarget = join(tmp, 'real-target');
  mkdirSync(realTarget, { mode: 0o700 });
  const symHome = join(tmp, 'sym-home');
  symlinkSync(realTarget, symHome);
  assert.throws(() => initHome(symHome), UserError);
  assert.throws(() => initHome(`${symHome}/`), UserError);
  assert.equal(lstatSync(symHome).isSymbolicLink(), true);
  assert.equal(existsSync(join(realTarget, 'config.json')), false);

  const danglingHome = join(tmp, 'dangling-home');
  symlinkSync(join(tmp, 'missing-target'), danglingHome);
  assert.throws(() => initHome(danglingHome), UserError);
  assert.equal(lstatSync(danglingHome).isSymbolicLink(), true);

  const fileAsHome = join(tmp, 'file-home');
  writeFileSync(fileAsHome, 'not-a-dir', { mode: 0o600 });
  assert.throws(() => initHome(fileAsHome), UserError);

  const uidHome = join(tmp, 'uid-home');
  initHome(uidHome);
  assert.throws(() => initHome(uidHome, { expectedUid: wrongUid }), UserError);

  const permDirHome = join(tmp, 'perm-dir-home');
  mkdirSync(permDirHome, { mode: 0o700 });
  mkdirSync(join(permDirHome, 'runs'), { mode: 0o755 });
  chmodSync(join(permDirHome, 'runs'), 0o755);
  assert.throws(() => initHome(permDirHome), UserError);
  assert.equal(statSync(join(permDirHome, 'runs')).mode & 0o777, 0o755);

  const symDirHome = join(tmp, 'sym-dir-home');
  mkdirSync(symDirHome, { mode: 0o700 });
  symlinkSync(realTarget, join(symDirHome, 'browser-profile'));
  assert.throws(() => initHome(symDirHome), UserError);

  const fileSubdirHome = join(tmp, 'file-subdir-home');
  mkdirSync(fileSubdirHome, { mode: 0o700 });
  writeFileSync(join(fileSubdirHome, 'runs'), 'not-a-dir', { mode: 0o600 });
  assert.throws(() => initHome(fileSubdirHome), UserError);

  const permFileHome = join(tmp, 'perm-file-home');
  mkdirSync(permFileHome, { mode: 0o700 });
  for (const dir of DIRS) mkdirSync(join(permFileHome, dir), { mode: 0o700 });
  writeFileSync(join(permFileHome, 'config.json'), JSON.stringify(defaultDocument('config')), { mode: 0o644 });
  chmodSync(join(permFileHome, 'config.json'), 0o644);
  assert.throws(() => initHome(permFileHome), UserError);
  assert.equal(statSync(join(permFileHome, 'config.json')).mode & 0o777, 0o644);

  const symFileHome = join(tmp, 'sym-file-home');
  mkdirSync(symFileHome, { mode: 0o700 });
  for (const dir of DIRS) mkdirSync(join(symFileHome, dir), { mode: 0o700 });
  const secretFile = join(tmp, 'secret.json');
  writeFileSync(secretFile, JSON.stringify(defaultDocument('config')), { mode: 0o600 });
  symlinkSync(secretFile, join(symFileHome, 'config.json'));
  assert.throws(() => initHome(symFileHome), UserError);

  const danglingFileHome = join(tmp, 'dangling-file-home');
  mkdirSync(danglingFileHome, { mode: 0o700 });
  for (const dir of DIRS) mkdirSync(join(danglingFileHome, dir), { mode: 0o700 });
  symlinkSync(join(tmp, 'missing-config.json'), join(danglingFileHome, 'config.json'));
  assert.throws(() => initHome(danglingFileHome), UserError);

  const dirAsFileHome = join(tmp, 'dir-as-file-home');
  mkdirSync(dirAsFileHome, { mode: 0o700 });
  for (const dir of DIRS) mkdirSync(join(dirAsFileHome, dir), { mode: 0o700 });
  mkdirSync(join(dirAsFileHome, 'jobs.json'), { mode: 0o700 });
  assert.throws(() => initHome(dirAsFileHome), UserError);
});

test('readDocument, readOptionalDocument, writeDocument, and withLock enforce safety checks', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;

  const home = join(tmp, 'home');
  initHome(home);
  const configPath = join(home, 'config.json');

  assert.throws(() => readDocument(home, 'config', { expectedUid: wrongUid }), UserError);
  assert.throws(() => readOptionalDocument(home, 'config', { expectedUid: wrongUid }), UserError);
  assert.throws(() => writeDocument(home, 'config', defaultDocument('config'), { expectedUid: wrongUid }), UserError);

  chmodSync(configPath, 0o644);
  assert.throws(() => readDocument(home, 'config'), UserError);
  assert.throws(() => readOptionalDocument(home, 'config'), UserError);
  assert.throws(() => writeDocument(home, 'config', defaultDocument('config')), UserError);
  chmodSync(configPath, 0o600);

  const outsideTarget = join(tmp, 'outside.json');
  writeFileSync(outsideTarget, JSON.stringify(defaultDocument('profiles')), { mode: 0o600 });
  rmSync(join(home, 'profiles.json'));
  symlinkSync(outsideTarget, join(home, 'profiles.json'));
  assert.throws(() => readDocument(home, 'profiles'), UserError);
  assert.throws(() => readOptionalDocument(home, 'profiles'), UserError);
  assert.throws(() => writeDocument(home, 'profiles', defaultDocument('profiles')), UserError);
  assert.equal(lstatSync(join(home, 'profiles.json')).isSymbolicLink(), true);

  rmSync(join(home, 'jobs.json'));
  symlinkSync(join(tmp, 'missing-jobs.json'), join(home, 'jobs.json'));
  assert.throws(() => readDocument(home, 'jobs'), UserError);
  assert.throws(() => readOptionalDocument(home, 'jobs'), UserError);

  const badHome = join(tmp, 'bad-home');
  mkdirSync(badHome, { mode: 0o755 });
  chmodSync(badHome, 0o755);
  assert.throws(() => readOptionalDocument(badHome, 'config'), UserError);
  assert.throws(() => writeDocument(badHome, 'config', defaultDocument('config')), UserError);

  const missingHome = join(tmp, 'never-created');
  assert.deepEqual(readOptionalDocument(missingHome, 'config'), defaultDocument('config'));

  let lockModeInside = null;
  withLock(home, () => {
    lockModeInside = statSync(join(home, '.lock')).mode & 0o777;
  });
  assert.equal(lockModeInside, 0o700);

  const lock = join(home, '.lock');
  mkdirSync(lock, { mode: 0o755 });
  chmodSync(lock, 0o755);
  assert.throws(
    () => updateDocument(home, 'config', (doc) => {
      doc.companyBlocklist.push('ShouldNotRun');
    }),
    UserError,
  );
  assert.equal(existsSync(lock), true);
  assert.deepEqual(readDocument(home, 'config').companyBlocklist, []);
  rmSync(lock, { recursive: true, force: true });

  const lockTarget = join(tmp, 'lock-target');
  mkdirSync(lockTarget, { mode: 0o700 });
  symlinkSync(lockTarget, lock);
  assert.throws(() => withLock(home, () => {}), UserError);
  assert.equal(lstatSync(lock).isSymbolicLink(), true);
  assert.equal(existsSync(lockTarget), true);
  unlinkSync(lock);

  mkdirSync(lock, { mode: 0o700 });
  assert.throws(() => withLock(home, () => {}, { expectedUid: wrongUid }), UserError);
  assert.equal(existsSync(lock), true);
  rmSync(lock, { recursive: true, force: true });
});

test('siteBrowserProfile checks home, LinkedIn profile safety, ownership, and form-profile overlap', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;

  const home = join(tmp, 'home');
  initHome(home);
  assert.throws(() => siteBrowserProfile(home, 'linkedin', null, { expectedUid: wrongUid }), UserError);
  assert.throws(() => siteBrowserProfile(home, 'itviec', null, { create: false, expectedUid: wrongUid }), UserError);

  const permHome = join(tmp, 'perm-home');
  initHome(permHome);
  chmodSync(permHome, 0o755);
  assert.throws(() => siteBrowserProfile(permHome, 'linkedin'), UserError);
  assert.throws(() => siteBrowserProfile(permHome, 'itviec'), UserError);

  for (const badLinkedin of ['../outside', '/abs/path']) {
    const cfg = { ...defaultDocument('config'), browser: { profileDir: badLinkedin, signedInAt: null, agentBrowserVersion: null } };
    assert.throws(() => siteBrowserProfile(home, 'linkedin', cfg), UserError);
    assert.throws(() => siteBrowserProfile(home, 'itviec', cfg, { create: false }), UserError);
  }
  for (const formAlias of ['form-profile', 'form-upload']) {
    const cfg = { ...defaultDocument('config'), browser: { profileDir: formAlias, signedInAt: null, agentBrowserVersion: null } };
    assert.throws(() => siteBrowserProfile(home, 'linkedin', cfg), UserError);
  }

  chmodSync(join(home, 'browser-profile'), 0o755);
  assert.throws(() => siteBrowserProfile(home, 'linkedin'), UserError);
  chmodSync(join(home, 'browser-profile'), 0o700);

  const symLiHome = join(tmp, 'sym-li-home');
  initHome(symLiHome);
  rmSync(join(symLiHome, 'browser-profile'), { recursive: true, force: true });
  const outsideDir = join(tmp, 'outside-dir');
  mkdirSync(outsideDir, { mode: 0o700 });
  symlinkSync(outsideDir, join(symLiHome, 'browser-profile'));
  assert.throws(() => siteBrowserProfile(symLiHome, 'linkedin'), UserError);

  const overlapHome = join(tmp, 'overlap-home');
  initHome(overlapHome);
  symlinkSync(join(overlapHome, 'itviec-profile'), join(overlapHome, 'form-profile'));
  assert.throws(() => siteBrowserProfile(overlapHome, 'itviec', null, { create: false }), UserError);
  assert.throws(
    () => siteBrowserProfile(overlapHome, 'topdev', null, { create: false }),
    (err) => err instanceof UserError && err.message === TOPDEV_CLOSED_MESSAGE,
  );

  for (const formDir of ['form-profile', 'form-upload']) {
    const formTopdevOverlapHome = join(tmp, `form-topdev-${formDir}-overlap-home`);
    initHome(formTopdevOverlapHome);
    mkdirSync(join(formTopdevOverlapHome, 'topdev-profile'), { mode: 0o700 });
    writeFileSync(join(formTopdevOverlapHome, 'topdev-profile', 'state'), 'topdev-state', { mode: 0o600 });
    symlinkSync(join(formTopdevOverlapHome, 'topdev-profile'), join(formTopdevOverlapHome, formDir));
    assert.throws(() => assertSafeFormStorage(formTopdevOverlapHome), UserError);
    assert.equal(readFileSync(join(formTopdevOverlapHome, 'topdev-profile', 'state'), 'utf8'), 'topdev-state');
  }
});

test('discardItviecProfile deletes only itviec-profile after verifying storage and refuses unsafe targets', (t) => {
  if (process.platform === 'win32') return;
  const tmp = makeTmp(t);
  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;
  const home = join(tmp, 'home');
  initHome(home);
  writeFileSync(join(home, 'browser-profile', 'Cookies'), 'linkedin-cookies', { mode: 0o600 });
  const topdevProfileDir = join(home, 'topdev-profile');
  mkdirSync(topdevProfileDir, { mode: 0o700 });
  writeFileSync(join(topdevProfileDir, 'state'), 'topdev-state', { mode: 0o600 });

  let closedCalls = [];
  const absent = discardItviecProfile(home, {
    closeBrowser: (arg) => closedCalls.push(arg),
  });
  assert.deepEqual(absent, {
    site: 'itviec',
    session: browserSessions(home).itviec,
    profileDir: join(home, 'itviec-profile'),
    existed: false,
    discarded: false,
  });
  assert.deepEqual(closedCalls, []);

  const itviec = siteBrowserProfile(home, 'itviec');
  writeFileSync(join(itviec.profileDir, 'session'), 'itviec-data', { mode: 0o600 });
  const removed = discardItviecProfile(home, {
    closeBrowser: (arg) => closedCalls.push(arg),
  });
  assert.deepEqual(removed, {
    site: 'itviec',
    session: browserSessions(home).itviec,
    profileDir: join(home, 'itviec-profile'),
    existed: true,
    discarded: true,
  });
  assert.deepEqual(closedCalls, [{ session: browserSessions(home).itviec, profileDir: join(home, 'itviec-profile') }]);
  assert.equal(existsSync(itviec.profileDir), false);
  assert.equal(existsSync(join(home, 'browser-profile', 'Cookies')), true);
  assert.equal(existsSync(join(topdevProfileDir, 'state')), true);
  assert.equal(existsSync(join(home, 'config.json')), true);

  closedCalls = [];
  mkdirSync(itviec.profileDir, { mode: 0o755 });
  chmodSync(itviec.profileDir, 0o755);
  assert.throws(() => discardItviecProfile(home, { closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(existsSync(itviec.profileDir), true);
  rmSync(itviec.profileDir, { recursive: true, force: true });

  mkdirSync(itviec.profileDir, { mode: 0o700 });
  assert.throws(() => discardItviecProfile(home, { expectedUid: wrongUid, closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(existsSync(itviec.profileDir), true);
  rmSync(itviec.profileDir, { recursive: true, force: true });

  writeFileSync(itviec.profileDir, 'not-a-dir', { mode: 0o600 });
  assert.throws(() => discardItviecProfile(home, { closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(existsSync(itviec.profileDir), true);
  rmSync(itviec.profileDir, { force: true });

  symlinkSync(join(home, 'browser-profile'), itviec.profileDir);
  assert.throws(() => discardItviecProfile(home, { closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(lstatSync(itviec.profileDir).isSymbolicLink(), true);
  assert.equal(existsSync(join(home, 'browser-profile', 'Cookies')), true);
  unlinkSync(itviec.profileDir);

  symlinkSync(join(home, 'missing-target'), itviec.profileDir);
  assert.throws(() => discardItviecProfile(home, { closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(lstatSync(itviec.profileDir).isSymbolicLink(), true);
  unlinkSync(itviec.profileDir);

  mkdirSync(itviec.profileDir, { mode: 0o700 });
  const aliasCfg = { ...defaultDocument('config'), browser: { profileDir: 'itviec-profile', signedInAt: null, agentBrowserVersion: null } };
  assert.throws(() => discardItviecProfile(home, { config: aliasCfg, closeBrowser: (arg) => closedCalls.push(arg) }), UserError);
  assert.deepEqual(closedCalls, []);
  assert.equal(existsSync(itviec.profileDir), true);
});
