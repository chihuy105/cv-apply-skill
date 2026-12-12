import { chmodSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FormStop } from './form-page.mjs';

export const MAX_REVIEW_SHOTS = 25;
export const REVIEW_SHOT_MARGIN = 24;
export const REVIEW_SHOT_OVERLAP = 0.15;
export const REVIEW_SCROLL_TOLERANCE = 2;
const PART = /^review-(\d+)\.png$/;

export const REVIEW_REGIONS = {
  greenhouse: { region: 'form#application-form', modal: null },
  lever: { region: 'form#application-form', modal: null },
  ashby: { region: '.ashby-application-form-field-entry, .ashby-application-form-autofill-uploader, button.ashby-application-form-submit-button', modal: null },
  linkedin: { region: '[data-sdui-screen*="easyapply" i]', modal: 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]' },
};

export function reviewScrollScript({ region, modal }, top = null) {
  return String.raw`(() => {
  const REGION = ${JSON.stringify(region)};
  const MODAL = ${JSON.stringify(modal)};
  const TOP = ${JSON.stringify(top)};
  const shown = (node) => {
    if (!node || !node.isConnected) return false;
    for (let current = node; current && current.nodeType === 1; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const box = node.getBoundingClientRect();
    return box.width > 2 && box.height > 2;
  };
  const scrolls = (node) => /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 2;
  const missing = () => JSON.stringify({ found: false, url: location.href });
  let nodes = Array.from(document.querySelectorAll(REGION)).filter(shown);
  let modalNode = null;
  if (MODAL) {
    const modals = Array.from(document.querySelectorAll(MODAL)).filter(shown);
    modalNode = modals.find((candidate) => nodes.some((node) => candidate.contains(node))) || null;
    if (!modalNode) return missing();
    nodes = nodes.filter((node) => modalNode.contains(node));
  }
  if (nodes.length === 0) return missing();
  const edge = modalNode ? modalNode.parentElement : null;
  let scroller = null;
  for (let node = nodes[0]; node && node !== document.body && node !== document.documentElement && node !== edge; node = node.parentElement) {
    if (scrolls(node)) {
      scroller = node;
      break;
    }
  }
  let whole = false;
  if (!scroller && modalNode) {
    const least = modalNode.getBoundingClientRect().height * 0.5;
    const inner = Array.from(modalNode.querySelectorAll('*')).filter((node) => shown(node) && scrolls(node) && node.getBoundingClientRect().height >= least).sort((a, b) => b.clientHeight - a.clientHeight);
    if (inner.length > 0) {
      scroller = inner[0];
      whole = true;
    } else {
      return JSON.stringify({ found: true, fixed: true, url: location.href, scrollTop: 0, view: 0, regionTop: 0, regionBottom: 0, maxScroll: 0 });
    }
  }
  const page = scroller === null;
  const target = page ? (document.scrollingElement || document.documentElement) : scroller;
  const view = page ? window.innerHeight : scroller.clientHeight;
  const maxScroll = Math.max(0, target.scrollHeight - view);
  if (TOP !== null) {
    if (page) window.scrollTo({ top: TOP, left: window.scrollX, behavior: 'instant' });
    else scroller.scrollTo({ top: TOP, left: scroller.scrollLeft, behavior: 'instant' });
  }
  const scrollTop = page ? window.scrollY : scroller.scrollTop;
  let regionTop = 0;
  let regionBottom = target.scrollHeight;
  if (!whole) {
    const origin = page ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
    const boxes = nodes.map((node) => node.getBoundingClientRect());
    regionTop = Math.min(...boxes.map((box) => box.top)) - origin + scrollTop;
    regionBottom = Math.max(...boxes.map((box) => box.bottom)) - origin + scrollTop;
  }
  let coverTop = 0;
  let coverBottom = 0;
  if (page) {
    for (const node of Array.from(document.querySelectorAll('body *')).slice(0, 20000)) {
      const style = getComputedStyle(node);
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;
      if (!shown(node) || nodes.some((item) => node.contains(item) || item.contains(node))) continue;
      const box = node.getBoundingClientRect();
      if (box.width < window.innerWidth * 0.5 || box.height > view * 0.4) continue;
      if (box.top <= 1 && box.bottom > 0) coverTop = Math.max(coverTop, box.bottom);
      else if (box.bottom >= view - 1 && box.top < view) coverBottom = Math.max(coverBottom, view - box.top);
    }
  }
  return JSON.stringify({ found: regionBottom > regionTop, fixed: false, url: location.href, scrollTop, view, regionTop, regionBottom, maxScroll, coverTop, coverBottom });
})()`;
}

export function reviewShotTops(measure, max = MAX_REVIEW_SHOTS) {
  if (!measure || measure.found !== true) return null;
  if (measure.fixed === true) return [];
  const { view, regionTop, regionBottom, maxScroll } = measure;
  if (![view, regionTop, regionBottom, maxScroll].every(Number.isFinite) || view <= 0 || regionBottom <= regionTop) return null;
  let coverTop = Number.isFinite(measure.coverTop) ? Math.max(0, measure.coverTop) : 0;
  let coverBottom = Number.isFinite(measure.coverBottom) ? Math.max(0, measure.coverBottom) : 0;
  if (view - coverTop - coverBottom < view * 0.3) {
    coverTop = 0;
    coverBottom = 0;
  }
  const usable = view - coverTop - coverBottom;
  const limit = Math.max(0, Math.round(maxScroll));
  const clamp = (value) => Math.min(Math.max(0, Math.round(value)), limit);
  const start = clamp(regionTop - REVIEW_SHOT_MARGIN - coverTop);
  const end = Math.max(start, clamp(regionBottom + REVIEW_SHOT_MARGIN + coverBottom - view));
  const step = Math.max(1, Math.floor(usable * (1 - REVIEW_SHOT_OVERLAP)));
  const tops = [start];
  while (tops[tops.length - 1] < end) {
    tops.push(Math.min(tops[tops.length - 1] + step, end));
    if (tops.length > max) return null;
  }
  return tops;
}

export function listReviewShots(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => PART.test(name))
    .sort((a, b) => Number(PART.exec(a)[1]) - Number(PART.exec(b)[1]));
}

export function clearReviewShots(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === 'review.png' || PART.test(name)) rmSync(join(dir, name), { force: true });
  }
}

function shootPart(shoot, dir, index) {
  const name = `review-${index}.png`;
  const path = join(dir, name);
  shoot(path);
  if (existsSync(path)) chmodSync(path, 0o600);
  return name;
}

export function captureStopShot({ shoot }, dir) {
  clearReviewShots(dir);
  try {
    shootPart(shoot, dir, 1);
  } catch {
  }
  return listReviewShots(dir);
}

export function captureReviewShots({ measure, shoot, checkUrl }, dir) {
  clearReviewShots(dir);
  const first = measure(null);
  if (!first || first.found !== true) {
    throw new FormStop('error', 'cv-apply could not find the filled form to capture it for the review.');
  }
  checkUrl(first.url);
  const tops = reviewShotTops(first);
  if (tops === null) {
    throw new FormStop('error', `cv-apply could not capture the whole filled form in at most ${MAX_REVIEW_SHOTS} screenshots.`);
  }
  const names = [];
  try {
    if (tops.length === 0) {
      names.push(shootPart(shoot, dir, 1));
      return names;
    }
    tops.forEach((top, index) => {
      const moved = measure(top);
      if (!moved || moved.found !== true || Math.abs(moved.scrollTop - top) > REVIEW_SCROLL_TOLERANCE) {
        throw new FormStop('error', 'cv-apply could not scroll the filled form to capture every part of it.');
      }
      checkUrl(moved.url);
      names.push(shootPart(shoot, dir, index + 1));
    });
    return names;
  } catch (err) {
    clearReviewShots(dir);
    throw err;
  } finally {
    if (tops.length > 0) {
      try {
        measure(first.scrollTop);
      } catch {
      }
    }
  }
}
