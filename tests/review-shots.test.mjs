import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { createFormBrowser } from '../scripts/lib/form-browser.mjs';
import { FormStop, formPage } from '../scripts/lib/form-page.mjs';
import {
  MAX_REVIEW_SHOTS,
  REVIEW_REGIONS,
  captureReviewShots,
  captureStopShot,
  clearReviewShots,
  listReviewShots,
  reviewScrollScript,
  reviewShotTops,
} from '../scripts/lib/review-shots.mjs';

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-shots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeDom({
  url = 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002',
  innerWidth = 1200,
  innerHeight = 800,
  scrollY = 0,
  docScrollHeight = 3000,
  bodyStyle = { display: 'block', visibility: 'visible', overflowY: 'visible' },
  queryMap = {},
} = {}) {
  const styles = new Map();
  const allNodes = [];
  const body = {
    nodeType: 1,
    isConnected: true,
    parentElement: null,
    scrollHeight: docScrollHeight,
    clientHeight: innerHeight,
    clientTop: 0,
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: docScrollHeight, width: 1200, height: docScrollHeight }),
    contains: () => false,
    querySelectorAll: () => [],
  };
  const documentElement = {
    nodeType: 1,
    isConnected: true,
    parentElement: null,
    scrollHeight: docScrollHeight,
    clientHeight: innerHeight,
    clientTop: 0,
    scrollTop: scrollY,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: docScrollHeight, width: 1200, height: docScrollHeight }),
    contains: () => true,
    querySelectorAll: () => [],
  };
  body.parentElement = documentElement;
  styles.set(body, bodyStyle);
  styles.set(documentElement, { display: 'block', visibility: 'visible', overflowY: 'visible' });

  const state = { scrollY, scrollX: 0 };
  const windowObj = {
    innerWidth,
    innerHeight,
    get scrollY() {
      return state.scrollY;
    },
    get scrollX() {
      return state.scrollX;
    },
    scrollTo({ top, left }) {
      state.scrollY = top;
      if (left !== undefined) state.scrollX = left;
      documentElement.scrollTop = top;
    },
  };

  function makeNode({
    rect = { top: 0, bottom: 100, width: 800, height: 100 },
    style = { display: 'block', visibility: 'visible', overflowY: 'visible' },
    parent = body,
    scrollHeight = 100,
    clientHeight = 100,
    clientTop = 0,
    scrollTop = 0,
    descendants = [],
    containsList = [],
  } = {}) {
    const node = {
      nodeType: 1,
      isConnected: true,
      parentElement: parent,
      scrollHeight,
      clientHeight,
      clientTop,
      scrollTop,
      scrollLeft: 0,
      getBoundingClientRect: () => {
        if (typeof rect === 'function') return rect(state);
        return rect;
      },
      scrollTo({ top, left }) {
        node.scrollTop = top;
        if (left !== undefined) node.scrollLeft = left;
      },
      contains(target) {
        if (target === node) return true;
        if (containsList.includes(target)) return true;
        let curr = target;
        while (curr) {
          if (curr === node) return true;
          curr = curr.parentElement;
        }
        return false;
      },
      querySelectorAll(sel) {
        if (sel === '*') return descendants;
        return [];
      },
    };
    styles.set(node, style);
    allNodes.push(node);
    return node;
  }

  const documentObj = {
    body,
    documentElement,
    scrollingElement: documentElement,
    querySelectorAll(selector) {
      if (selector in queryMap) return queryMap[selector];
      if (selector === 'body *') return allNodes;
      return [];
    },
  };

  const sandbox = {
    document: documentObj,
    window: windowObj,
    location: { href: url },
    getComputedStyle(node) {
      return styles.get(node) || { display: 'block', visibility: 'visible', overflowY: 'visible' };
    },
  };

  return { sandbox, body, documentElement, windowObj, state, makeNode, setQuery: (sel, nodes) => { queryMap[sel] = nodes; } };
}

test('reviewShotTops computes ordered overlapping tops and handles edge cases', () => {
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 100, regionBottom: 500, maxScroll: 2000 }),
    [76],
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 }),
    [976, 1656, 2224],
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 10, regionBottom: 500, maxScroll: 2000 }),
    [0],
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 100, regionBottom: 2500, maxScroll: 1200 }),
    [76, 756, 1200],
  );

  const many = reviewShotTops({ found: true, view: 100, regionTop: 0, regionBottom: 1500, maxScroll: 2000 });
  assert.ok(Array.isArray(many) && many.length > 1);
  for (let i = 1; i < many.length; i += 1) {
    assert.ok(many[i] - many[i - 1] <= 85);
  }

  assert.deepEqual(reviewShotTops({ found: true, fixed: true }), []);
  assert.equal(reviewShotTops({ found: false, view: 800, regionTop: 0, regionBottom: 100, maxScroll: 100 }), null);
  assert.equal(reviewShotTops({ found: true, view: 0, regionTop: 0, regionBottom: 100, maxScroll: 100 }), null);
  assert.equal(reviewShotTops({ found: true, view: 800, regionTop: 500, regionBottom: 500, maxScroll: 1000 }), null);
  assert.equal(
    reviewShotTops({ found: true, view: 100, regionTop: 0, regionBottom: 3000, maxScroll: 5000 }, MAX_REVIEW_SHOTS),
    null,
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000, coverTop: 80, coverBottom: 84 }),
    [896, 1436, 1976, 2308],
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000, coverTop: 300, coverBottom: 300 }),
    [976, 1656, 2224],
  );
  assert.deepEqual(
    reviewShotTops({ found: true, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000, coverTop: -50, coverBottom: 'bad' }),
    [976, 1656, 2224],
  );
});

test('clearReviewShots and listReviewShots manage only review screenshot files in numeric order', (t) => {
  const dir = makeTmp(t);
  writeFileSync(join(dir, 'review.png'), 'old');
  writeFileSync(join(dir, 'review-2.png'), '2');
  writeFileSync(join(dir, 'review-10.png'), '10');
  writeFileSync(join(dir, 'review-1.png'), '1');
  writeFileSync(join(dir, 'plan.json'), '{}');
  writeFileSync(join(dir, 'confirmation.png'), 'ok');

  assert.deepEqual(listReviewShots(dir), ['review-1.png', 'review-2.png', 'review-10.png']);

  clearReviewShots(dir);
  assert.deepEqual(listReviewShots(dir), []);
  assert.equal(existsSync(join(dir, 'review.png')), false);
  assert.equal(existsSync(join(dir, 'plan.json')), true);
  assert.equal(existsSync(join(dir, 'confirmation.png')), true);
});

test('captureReviewShots captures parts in order, sets 0600, restores scroll, and fails closed', (t) => {
  const dir = makeTmp(t);
  writeFileSync(join(dir, 'review-7.png'), 'stale');
  writeFileSync(join(dir, 'review.png'), 'legacy');

  const calls = [];
  let currentScroll = 420;
  const names = captureReviewShots({
    measure(top) {
      calls.push(['measure', top]);
      if (top !== null) currentScroll = top;
      return { found: true, fixed: false, url: 'https://job-boards.greenhouse.io/gitlab/jobs/1', scrollTop: currentScroll, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 };
    },
    shoot(path) {
      calls.push(['shoot', path]);
      writeFileSync(path, 'PNG');
    },
    checkUrl(url) {
      calls.push(['checkUrl', url]);
    },
  }, dir);

  assert.deepEqual(names, ['review-1.png', 'review-2.png', 'review-3.png']);
  assert.equal(existsSync(join(dir, 'review-7.png')), false);
  assert.equal(existsSync(join(dir, 'review.png')), false);
  for (const name of names) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  }
  assert.deepEqual(calls, [
    ['measure', null],
    ['checkUrl', 'https://job-boards.greenhouse.io/gitlab/jobs/1'],
    ['measure', 976],
    ['checkUrl', 'https://job-boards.greenhouse.io/gitlab/jobs/1'],
    ['shoot', join(dir, 'review-1.png')],
    ['measure', 1656],
    ['checkUrl', 'https://job-boards.greenhouse.io/gitlab/jobs/1'],
    ['shoot', join(dir, 'review-2.png')],
    ['measure', 2224],
    ['checkUrl', 'https://job-boards.greenhouse.io/gitlab/jobs/1'],
    ['shoot', join(dir, 'review-3.png')],
    ['measure', 420],
  ]);

  const fixedDir = makeTmp(t);
  const fixedCalls = [];
  const fixedNames = captureReviewShots({
    measure(top) {
      fixedCalls.push(['measure', top]);
      return { found: true, fixed: true, url: 'https://www.linkedin.com/jobs/view/1/', scrollTop: 0, view: 0, regionTop: 0, regionBottom: 0, maxScroll: 0 };
    },
    shoot(path) {
      fixedCalls.push(['shoot', path]);
      writeFileSync(path, 'PNG');
    },
    checkUrl() {},
  }, fixedDir);
  assert.deepEqual(fixedNames, ['review-1.png']);
  assert.deepEqual(fixedCalls, [
    ['measure', null],
    ['shoot', join(fixedDir, 'review-1.png')],
  ]);

  const missingDir = makeTmp(t);
  assert.throws(
    () => captureReviewShots({
      measure: () => ({ found: false, url: 'https://job-boards.greenhouse.io/gitlab/jobs/1' }),
      shoot: () => {},
      checkUrl: () => {},
    }, missingDir),
    (err) => err instanceof FormStop && err.kind === 'error',
  );
  assert.deepEqual(listReviewShots(missingDir), []);

  const badScrollDir = makeTmp(t);
  const restoreLog = [];
  assert.throws(
    () => captureReviewShots({
      measure(top) {
        restoreLog.push(top);
        if (top === null) return { found: true, fixed: false, url: 'https://job-boards.greenhouse.io/gitlab/jobs/1', scrollTop: 55, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 };
        if (top === 55) return { found: true, fixed: false, url: 'https://job-boards.greenhouse.io/gitlab/jobs/1', scrollTop: 55, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 };
        return { found: true, fixed: false, url: 'https://job-boards.greenhouse.io/gitlab/jobs/1', scrollTop: top + 10, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 };
      },
      shoot(path) {
        writeFileSync(path, 'PNG');
      },
      checkUrl() {},
    }, badScrollDir),
    (err) => err instanceof FormStop && err.kind === 'error',
  );
  assert.deepEqual(listReviewShots(badScrollDir), []);
  assert.equal(restoreLog[restoreLog.length - 1], 55);

  const hostDir = makeTmp(t);
  let shotCount = 0;
  assert.throws(
    () => captureReviewShots({
      measure(top) {
        const scrollTop = top === null ? 0 : top;
        return { found: true, fixed: false, url: 'https://evil.example/login', scrollTop, view: 800, regionTop: 1000, regionBottom: 3000, maxScroll: 4000 };
      },
      shoot(path) {
        writeFileSync(path, 'PNG');
      },
      checkUrl() {
        shotCount += 1;
        if (shotCount >= 3) throw new FormStop('host', 'Left form');
      },
    }, hostDir),
    (err) => err instanceof FormStop && err.kind === 'host',
  );
  assert.deepEqual(listReviewShots(hostDir), []);
});

test('captureStopShot clears stale shots, keeps one review-1.png, and ignores shoot errors', (t) => {
  const dir = makeTmp(t);
  writeFileSync(join(dir, 'review-2.png'), 'stale');
  writeFileSync(join(dir, 'review.png'), 'stale');
  const names = captureStopShot({
    shoot(path) {
      writeFileSync(path, 'PNG');
    },
  }, dir);
  assert.deepEqual(names, ['review-1.png']);
  assert.deepEqual(listReviewShots(dir), ['review-1.png']);
  assert.equal(existsSync(join(dir, 'review-2.png')), false);
  assert.equal(existsSync(join(dir, 'review.png')), false);

  const errDir = makeTmp(t);
  writeFileSync(join(errDir, 'review-3.png'), 'stale');
  const empty = captureStopShot({
    shoot() {
      throw new Error('boom');
    },
  }, errDir);
  assert.deepEqual(empty, []);
  assert.deepEqual(listReviewShots(errDir), []);
});

test('reviewScrollScript measures document, ancestor scroller, ashby union, and LinkedIn modal', () => {
  const docDom = makeFakeDom({ innerHeight: 800, scrollY: 200, docScrollHeight: 4000 });
  const formNode = docDom.makeNode({
    rect: (st) => ({ top: 1000 - st.scrollY, bottom: 2600 - st.scrollY, width: 700, height: 1600 }),
  });
  docDom.setQuery(REVIEW_REGIONS.greenhouse.region, [formNode]);

  const docMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.greenhouse, null), docDom.sandbox));
  assert.equal(docMeasure.found, true);
  assert.equal(docMeasure.fixed, false);
  assert.equal(docMeasure.scrollTop, 200);
  assert.equal(docMeasure.regionTop, 1000);
  assert.equal(docMeasure.regionBottom, 2600);
  assert.equal(docMeasure.maxScroll, 3200);

  const docMoved = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.greenhouse, 976), docDom.sandbox));
  assert.equal(docMoved.scrollTop, 976);
  assert.equal(docDom.state.scrollY, 976);

  const bodyScrollDom = makeFakeDom({
    innerHeight: 800,
    scrollY: 0,
    docScrollHeight: 3000,
    bodyStyle: { display: 'block', visibility: 'visible', overflowY: 'scroll' },
  });
  const bodyForm = bodyScrollDom.makeNode({
    rect: (st) => ({ top: 300 - st.scrollY, bottom: 1500 - st.scrollY, width: 700, height: 1200 }),
  });
  bodyScrollDom.setQuery(REVIEW_REGIONS.greenhouse.region, [bodyForm]);
  const bodyMoved = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.greenhouse, 276), bodyScrollDom.sandbox));
  assert.equal(bodyScrollDom.state.scrollY, 276);
  assert.equal(bodyMoved.scrollTop, 276);

  const ancDom = makeFakeDom({ innerHeight: 900, docScrollHeight: 900 });
  const scroller = ancDom.makeNode({
    rect: { top: 100, bottom: 600, width: 600, height: 500 },
    style: { display: 'block', visibility: 'visible', overflowY: 'auto' },
    scrollHeight: 1500,
    clientHeight: 500,
    clientTop: 2,
    scrollTop: 50,
  });
  const innerForm = ancDom.makeNode({
    parent: scroller,
    rect: () => ({ top: 102 + 200 - scroller.scrollTop, bottom: 102 + 1200 - scroller.scrollTop, width: 500, height: 1000 }),
  });
  ancDom.setQuery(REVIEW_REGIONS.lever.region, [innerForm]);
  const ancMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.lever, null), ancDom.sandbox));
  assert.equal(ancMeasure.view, 500);
  assert.equal(ancMeasure.scrollTop, 50);
  assert.equal(ancMeasure.regionTop, 200);
  assert.equal(ancMeasure.regionBottom, 1200);
  assert.equal(ancMeasure.maxScroll, 1000);
  assert.equal(ancMeasure.coverTop, 0);
  assert.equal(ancMeasure.coverBottom, 0);

  const ashbyDom = makeFakeDom({ innerHeight: 800, docScrollHeight: 2500 });
  const hiddenEntry = ashbyDom.makeNode({
    rect: { top: 10, bottom: 50, width: 400, height: 40 },
    style: { display: 'none', visibility: 'visible', overflowY: 'visible' },
  });
  const zeroEntry = ashbyDom.makeNode({
    rect: { top: 20, bottom: 20, width: 0, height: 0 },
  });
  const shownEntry = ashbyDom.makeNode({
    rect: { top: 300, bottom: 900, width: 600, height: 600 },
  });
  ashbyDom.setQuery(REVIEW_REGIONS.ashby.region, [hiddenEntry, zeroEntry, shownEntry]);
  const ashbyMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.ashby, null), ashbyDom.sandbox));
  assert.equal(ashbyMeasure.regionTop, 300);
  assert.equal(ashbyMeasure.regionBottom, 900);

  const liFixedDom = makeFakeDom({ url: 'https://www.linkedin.com/jobs/view/1/' });
  const liModalFixed = liFixedDom.makeNode({
    rect: { top: 50, bottom: 650, width: 600, height: 600 },
  });
  const liRegionFixed = liFixedDom.makeNode({
    parent: liModalFixed,
    rect: { top: 100, bottom: 500, width: 500, height: 400 },
  });
  liFixedDom.setQuery(REVIEW_REGIONS.linkedin.modal, [liModalFixed]);
  liFixedDom.setQuery(REVIEW_REGIONS.linkedin.region, [liRegionFixed]);
  const liFixedMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.linkedin, null), liFixedDom.sandbox));
  assert.deepEqual(liFixedMeasure, { found: true, fixed: true, url: 'https://www.linkedin.com/jobs/view/1/', scrollTop: 0, view: 0, regionTop: 0, regionBottom: 0, maxScroll: 0 });

  const liDescDom = makeFakeDom({ url: 'https://www.linkedin.com/jobs/view/1/' });
  const innerScrollDesc = liDescDom.makeNode({
    rect: { top: 100, bottom: 600, width: 560, height: 500 },
    style: { display: 'block', visibility: 'visible', overflowY: 'auto' },
    scrollHeight: 1400,
    clientHeight: 500,
  });
  const liModalDesc = liDescDom.makeNode({
    rect: { top: 50, bottom: 750, width: 600, height: 700 },
    descendants: [innerScrollDesc],
  });
  const liRegionDesc = liDescDom.makeNode({
    parent: liModalDesc,
    rect: { top: 100, bottom: 700, width: 560, height: 600 },
  });
  liDescDom.setQuery(REVIEW_REGIONS.linkedin.modal, [liModalDesc]);
  liDescDom.setQuery(REVIEW_REGIONS.linkedin.region, [liRegionDesc]);
  const liDescMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.linkedin, null), liDescDom.sandbox));
  assert.equal(liDescMeasure.found, true);
  assert.equal(liDescMeasure.fixed, false);
  assert.equal(liDescMeasure.regionTop, 0);
  assert.equal(liDescMeasure.regionBottom, 1400);
  assert.equal(liDescMeasure.view, 500);
  assert.equal(liDescMeasure.coverTop, 0);
  assert.equal(liDescMeasure.coverBottom, 0);

  const liMissingDom = makeFakeDom({ url: 'https://www.linkedin.com/jobs/view/1/' });
  const hiddenModal = liMissingDom.makeNode({
    style: { display: 'none', visibility: 'visible', overflowY: 'visible' },
  });
  const orphanRegion = liMissingDom.makeNode({ parent: liMissingDom.body });
  liMissingDom.setQuery(REVIEW_REGIONS.linkedin.modal, [hiddenModal]);
  liMissingDom.setQuery(REVIEW_REGIONS.linkedin.region, [orphanRegion]);
  const liMissingMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.linkedin, null), liMissingDom.sandbox));
  assert.deepEqual(liMissingMeasure, { found: false, url: 'https://www.linkedin.com/jobs/view/1/' });

  const bottomBannerDom = makeFakeDom({ innerWidth: 1200, innerHeight: 800, scrollY: 0, docScrollHeight: 3000 });
  const bottomBannerForm = bottomBannerDom.makeNode({
    rect: { top: 200, bottom: 2000, width: 700, height: 1800 },
  });
  bottomBannerDom.makeNode({
    rect: { top: 716, bottom: 800, width: 1200, height: 84 },
    style: { display: 'block', visibility: 'visible', overflowY: 'visible', position: 'fixed' },
  });
  bottomBannerDom.setQuery(REVIEW_REGIONS.lever.region, [bottomBannerForm]);
  const bottomBannerMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.lever, null), bottomBannerDom.sandbox));
  assert.equal(bottomBannerMeasure.coverTop, 0);
  assert.equal(bottomBannerMeasure.coverBottom, 84);

  const stickyHeaderDom = makeFakeDom({ innerWidth: 1200, innerHeight: 800, scrollY: 0, docScrollHeight: 3000 });
  const stickyHeaderForm = stickyHeaderDom.makeNode({
    rect: { top: 200, bottom: 2000, width: 700, height: 1800 },
  });
  stickyHeaderDom.makeNode({
    rect: { top: 0, bottom: 80, width: 1200, height: 80 },
    style: { display: 'block', visibility: 'visible', overflowY: 'visible', position: 'sticky' },
  });
  stickyHeaderDom.setQuery(REVIEW_REGIONS.ashby.region, [stickyHeaderForm]);
  const stickyHeaderMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.ashby, null), stickyHeaderDom.sandbox));
  assert.equal(stickyHeaderMeasure.coverTop, 80);
  assert.equal(stickyHeaderMeasure.coverBottom, 0);

  const ignoredOverlayDom = makeFakeDom({ innerWidth: 1200, innerHeight: 800, scrollY: 0, docScrollHeight: 3000 });
  const wrapperFixed = ignoredOverlayDom.makeNode({
    rect: { top: 0, bottom: 80, width: 1200, height: 80 },
    style: { display: 'block', visibility: 'visible', overflowY: 'visible', position: 'fixed' },
  });
  const ignoredForm = ignoredOverlayDom.makeNode({
    parent: wrapperFixed,
    rect: { top: 200, bottom: 2000, width: 700, height: 1800 },
  });
  ignoredOverlayDom.makeNode({
    rect: { top: 740, bottom: 800, width: 400, height: 60 },
    style: { display: 'block', visibility: 'visible', overflowY: 'visible', position: 'fixed' },
  });
  ignoredOverlayDom.makeNode({
    rect: { top: 450, bottom: 800, width: 1200, height: 350 },
    style: { display: 'block', visibility: 'visible', overflowY: 'visible', position: 'fixed' },
  });
  ignoredOverlayDom.setQuery(REVIEW_REGIONS.greenhouse.region, [ignoredForm]);
  const ignoredMeasure = JSON.parse(vm.runInNewContext(reviewScrollScript(REVIEW_REGIONS.greenhouse, null), ignoredOverlayDom.sandbox));
  assert.equal(ignoredMeasure.coverTop, 0);
  assert.equal(ignoredMeasure.coverBottom, 0);
});

test('createFormBrowser reviewShots measures, scrolls, shoots parts in order with mode 0600', (t) => {
  const tmp = makeTmp(t);
  const home = join(tmp, 'home');
  const shotDir = join(tmp, 'shots');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(shotDir, { recursive: true });
  const binPath = join(tmp, 'fake-agent-browser');
  const logPath = join(tmp, 'ab.log');

  const fakeScript = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + '\\n');
if (argv.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('eval')) {
  const stdin = readFileSync(0, 'utf8');
  if (stdin.includes('REGION')) {
    const match = /const TOP = ([^;]+);/.exec(stdin);
    const parsedTop = match ? JSON.parse(match[1]) : null;
    const scrollTop = parsedTop === null ? 0 : parsedTop;
    process.stdout.write(JSON.stringify({
      success: true,
      data: {
        result: JSON.stringify({
          found: true,
          fixed: false,
          url: 'https://job-boards.greenhouse.io/gitlab/jobs/8955474002',
          scrollTop,
          view: 800,
          regionTop: 1000,
          regionBottom: 3000,
          maxScroll: 4000,
        }),
      },
    }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ success: true, data: { result: '{}' } }) + '\\n');
  process.exit(0);
}
if (argv.includes('screenshot')) {
  const idx = argv.indexOf('screenshot');
  writeFileSync(argv[idx + 1], 'PNG');
  process.stdout.write(JSON.stringify({ success: true, data: { path: argv[idx + 1] } }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ success: true, data: { ok: true } }) + '\\n');
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  const page = formPage({ source: 'greenhouse', sourceId: '8955474002', board: 'gitlab' });
  const browser = createFormBrowser({ bin: binPath, home, page });
  const parts = browser.reviewShots(shotDir);

  assert.deepEqual(parts, ['review-1.png', 'review-2.png', 'review-3.png']);
  for (const name of parts) {
    assert.equal(statSync(join(shotDir, name)).mode & 0o777, 0o600);
  }

  const logs = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).argv);
  const ops = logs.filter((argv) => argv.includes('eval') || argv.includes('screenshot')).map((argv) => (argv.includes('eval') ? 'eval' : 'screenshot'));
  assert.deepEqual(ops, ['eval', 'eval', 'screenshot', 'eval', 'screenshot', 'eval', 'screenshot', 'eval']);
});
