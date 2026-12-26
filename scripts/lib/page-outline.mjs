export const SAFE_ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'button', 'cell', 'checkbox', 'columnheader',
  'combobox', 'complementary', 'contentinfo', 'definition', 'dialog', 'directory', 'document', 'feed',
  'figure', 'form', 'grid', 'gridcell', 'group', 'heading', 'img', 'link', 'list', 'listbox', 'listitem',
  'log', 'main', 'marquee', 'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'navigation', 'none', 'note', 'option', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region',
  'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'separator', 'slider', 'spinbutton',
  'status', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'timer', 'toolbar',
  'tooltip', 'tree', 'treegrid', 'treeitem',
]);

export const SAFE_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'date', 'datetime-local', 'email', 'file', 'hidden', 'image', 'month',
  'number', 'password', 'radio', 'range', 'reset', 'search', 'submit', 'tel', 'text', 'time', 'url', 'week',
]);

export const OUTLINE_STRUCTURAL_TAGS = new Set([
  'dialog', 'header', 'footer', 'form', 'section', 'main', 'nav', 'fieldset', 'legend', 'label',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'figure', 'img', 'svg', 'progress', 'iframe',
  'ul', 'ol', 'li', 'input', 'select', 'textarea', 'button', 'a',
]);

export const OUTLINE_CONTROL_TAGS = new Set([
  'input', 'select', 'textarea', 'button', 'a', 'iframe', 'fieldset', 'progress',
]);

export const MAX_OUTLINE_NODES = 200;
export const MAX_OUTLINE_DEPTH = 24;
export const MAX_RAW_OUTLINE_DEPTH = 120;

export const OUTLINE_SPEC = Object.freeze({
  safeRoles: Object.freeze([...SAFE_ARIA_ROLES]),
  safeInputTypes: Object.freeze([...SAFE_INPUT_TYPES]),
  structuralTags: Object.freeze([...OUTLINE_STRUCTURAL_TAGS]),
  controlTags: Object.freeze([...OUTLINE_CONTROL_TAGS]),
  maxNodes: MAX_OUTLINE_NODES,
  maxDepth: MAX_OUTLINE_DEPTH,
  maxRawDepth: MAX_RAW_OUTLINE_DEPTH,
});

function cleanToken(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeRole(raw) {
  const token = cleanToken(raw).toLowerCase();
  if (!token) return '';
  return SAFE_ARIA_ROLES.has(token) ? token : 'other';
}

export function sanitizeInputType(raw, fallback = '') {
  const token = cleanToken(raw).toLowerCase();
  if (!token) return fallback;
  return SAFE_INPUT_TYPES.has(token) ? token : 'other';
}

export function sanitizeTag(tag) {
  const t = String(tag ?? '').toLowerCase();
  return /^[a-z][a-z0-9:-]{0,30}$/.test(t) ? t : 'unknown';
}

export function buildOutlineTree(rootChildren, adapter, spec) {
  const safeRoles = spec?.safeRoles instanceof Set ? spec.safeRoles : new Set(spec?.safeRoles ?? []);
  const safeInputTypes = spec?.safeInputTypes instanceof Set ? spec.safeInputTypes : new Set(spec?.safeInputTypes ?? []);
  const structuralTags = spec?.structuralTags instanceof Set ? spec.structuralTags : new Set(spec?.structuralTags ?? []);
  const controlTags = spec?.controlTags instanceof Set ? spec.controlTags : new Set(spec?.controlTags ?? []);
  const maxNodes = Number.isInteger(spec?.maxNodes) && spec.maxNodes > 0 ? spec.maxNodes : 200;
  const maxDepth = Number.isInteger(spec?.maxDepth) && spec.maxDepth > 0 ? spec.maxDepth : 24;
  const maxRawDepth = Number.isInteger(spec?.maxRawDepth) && spec.maxRawDepth > 0 ? spec.maxRawDepth : 120;

  const clean = (raw) => String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const cleanTag = (raw) => {
    const t = String(raw ?? '').toLowerCase();
    return /^[a-z][a-z0-9:-]{0,30}$/.test(t) ? t : 'unknown';
  };
  const cleanRole = (raw) => {
    const token = clean(raw);
    if (!token) return '';
    return safeRoles.has(token) ? token : 'other';
  };
  const cleanType = (raw, fallback = '') => {
    const token = clean(raw);
    if (!token) return fallback;
    return safeInputTypes.has(token) ? token : 'other';
  };

  let rawTruncated = false;

  const collapse = (node, rawDepth) => {
    if (!node || (typeof adapter?.skip === 'function' && adapter.skip(node))) {
      return [];
    }
    if (rawDepth >= maxRawDepth) {
      rawTruncated = true;
      return [];
    }

    const rawTag = String(typeof adapter?.getTag === 'function' ? adapter.getTag(node) : '').toLowerCase();
    const tag = cleanTag(rawTag);
    const role = cleanRole(typeof adapter?.getRole === 'function' ? adapter.getRole(node) : '');
    const extra = typeof adapter?.getExtra === 'function' ? adapter.getExtra(node, rawTag, role) : null;
    const isControl = controlTags.has(rawTag) || role !== '' || Boolean(extra && extra.contentEditable === true);

    const keptChildren = [];
    const children = typeof adapter?.getChildren === 'function' ? adapter.getChildren(node, rawTag) : null;
    if (children) {
      for (const child of children) {
        for (const k of collapse(child, rawDepth + 1)) keptChildren.push(k);
      }
    }

    const hasFlag = typeof adapter?.hasKeepFlag === 'function'
      ? Boolean(adapter.hasKeepFlag(node, rawTag, extra))
      : Boolean(extra && Object.keys(extra).length > 0);

    const keep = structuralTags.has(rawTag) || role !== '' || hasFlag;
    if (!keep) {
      if (keptChildren.length === 0) return [];
      if (keptChildren.length === 1) return keptChildren;
    }

    const entry = { tag };
    if (role) entry.role = role;
    if (rawTag === 'input' || rawTag === 'button') {
      const rawType = typeof adapter?.getType === 'function' ? adapter.getType(node, rawTag) : '';
      entry.type = cleanType(rawType, rawTag === 'input' ? 'text' : 'button');
    }

    const st = typeof adapter?.getState === 'function' ? adapter.getState(node, rawTag, role, isControl) : null;
    if (st) {
      if (st.hasVisible) entry.visible = st.visible;
      if (st.hasDisabled) entry.disabled = st.disabled;
    }

    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) entry[k] = v;
      }
    }
    if (keptChildren.length > 0) entry.children = keptChildren;
    return [entry];
  };

  const collapsedRoots = [];
  if (rootChildren) {
    for (const child of rootChildren) {
      for (const item of collapse(child, 0)) collapsedRoots.push(item);
    }
  }

  const isPriorityNode = (node) => Boolean(node && (node.unknownControl || (typeof adapter?.isPriority === 'function' && adapter.isPriority(node))));
  const mustKeep = new Set();
  const keepSibling = new Set();
  const ancestors = [];
  const collectPriority = (node) => {
    if (!node) return;
    if (isPriorityNode(node)) {
      mustKeep.add(node);
      for (const anc of ancestors) mustKeep.add(anc);
      const parent = ancestors[ancestors.length - 1];
      if (parent && Array.isArray(parent.children)) {
        for (const sib of parent.children) {
          if (sib !== node) keepSibling.add(sib);
        }
        if (parent.children.length === 1 && ancestors.length >= 2) {
          const grandParent = ancestors[ancestors.length - 2];
          if (grandParent && Array.isArray(grandParent.children)) {
            for (const sib of grandParent.children) {
              if (sib !== parent) keepSibling.add(sib);
            }
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      ancestors.push(node);
      for (const child of node.children) collectPriority(child);
      ancestors.pop();
    }
  };
  for (const item of collapsedRoots) collectPriority(item);
  if (collapsedRoots.length > 1 && collapsedRoots.some(isPriorityNode)) {
    for (const item of collapsedRoots) {
      if (!mustKeep.has(item)) keepSibling.add(item);
    }
  }
  for (const n of mustKeep) keepSibling.delete(n);

  let siblingBudget = Math.max(0, maxNodes - mustKeep.size);
  const reservedSiblings = Math.min(keepSibling.size, siblingBudget);
  let normalBudget = Math.max(0, maxNodes - mustKeep.size - reservedSiblings);

  let truncated = rawTruncated;
  const trimNode = (node, depth) => {
    if (mustKeep.has(node)) {
    } else if (keepSibling.has(node)) {
      if (siblingBudget <= 0) {
        truncated = true;
        return null;
      }
      siblingBudget -= 1;
    } else {
      if (depth >= maxDepth || normalBudget <= 0) {
        truncated = true;
        return null;
      }
      normalBudget -= 1;
    }
    const out = { ...node };
    if (Array.isArray(node.children)) {
      const nextChildren = [];
      for (const child of node.children) {
        const trimmed = trimNode(child, depth + 1);
        if (trimmed) nextChildren.push(trimmed);
      }
      if (nextChildren.length > 0) out.children = nextChildren;
      else delete out.children;
    }
    return out;
  };

  const trimmedRoots = [];
  for (const item of collapsedRoots) {
    const trimmed = trimNode(item, 0);
    if (trimmed) trimmedRoots.push(trimmed);
  }

  const tree = trimmedRoots.length === 0 ? null : trimmedRoots.length === 1 ? trimmedRoots[0] : trimmedRoots;
  return { summary: spec?.summary ?? {}, tree, truncated };
}

const SUMMARY_NUMERIC_KEYS = [
  'totalFormCount',
  'visibleFormCount',
  'appFormCount',
  'fileInputCount',
  'visibleFileInputCount',
  'submitButtonCount',
  'disabledSubmitCount',
  'controlCount',
  'iframeCount',
  'dialogCount',
  'alertCount',
];

const SUMMARY_BOOLEAN_KEYS = [
  'hasConfirmationNode',
  'hasErrorNode',
];

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sanitizeOutlinePayload(rawOutline) {
  if (!isPlainRecord(rawOutline)) return null;

  const summary = {};
  if (isPlainRecord(rawOutline.summary)) {
    for (const key of SUMMARY_NUMERIC_KEYS) {
      const v = rawOutline.summary[key];
      if (Number.isSafeInteger(v) && v >= 0) {
        summary[key] = v;
      }
    }
    for (const key of SUMMARY_BOOLEAN_KEYS) {
      const v = rawOutline.summary[key];
      if (typeof v === 'boolean') {
        summary[key] = v;
      }
    }
  }

  let nodeCount = 0;
  let trimmedTruncated = false;

  const sanitizeNode = (node, depth) => {
    if (!isPlainRecord(node)) return null;
    if (depth >= MAX_OUTLINE_DEPTH || nodeCount >= MAX_OUTLINE_NODES) {
      trimmedTruncated = true;
      return null;
    }
    nodeCount += 1;

    const tag = sanitizeTag(node.tag);
    const out = { tag };

    if (typeof node.role === 'string') {
      const role = sanitizeRole(node.role);
      if (role) out.role = role;
    }

    if (tag === 'input' || tag === 'button') {
      const fallback = tag === 'input' ? 'text' : 'button';
      out.type = sanitizeInputType(typeof node.type === 'string' ? node.type : '', fallback);
    }

    if (typeof node.visible === 'boolean' || node.visible === null) {
      out.visible = node.visible;
    }

    if (typeof node.disabled === 'boolean') {
      out.disabled = node.disabled;
    }

    if (node.contentEditable === true) out.contentEditable = true;
    if (tag === 'a' && node.hasHref === true) out.hasHref = true;
    if (node.hiddenAttr === true) out.hiddenAttr = true;
    if (node.ariaHidden === true) out.ariaHidden = true;
    if (node.required === true) out.required = true;

    if (tag === 'select' && Number.isSafeInteger(node.optionCount) && node.optionCount >= 0) {
      out.optionCount = node.optionCount;
    }

    if (Array.isArray(node.children)) {
      const nextChildren = [];
      for (const child of node.children) {
        const cleanChild = sanitizeNode(child, depth + 1);
        if (cleanChild) nextChildren.push(cleanChild);
      }
      if (nextChildren.length > 0) out.children = nextChildren;
    }

    return out;
  };

  let tree = null;
  if (Array.isArray(rawOutline.tree)) {
    const cleanRoots = [];
    for (const item of rawOutline.tree) {
      const cleanItem = sanitizeNode(item, 0);
      if (cleanItem) cleanRoots.push(cleanItem);
    }
    tree = cleanRoots.length === 0 ? null : cleanRoots.length === 1 ? cleanRoots[0] : cleanRoots;
  } else if (isPlainRecord(rawOutline.tree)) {
    tree = sanitizeNode(rawOutline.tree, 0);
  }

  return {
    summary,
    tree,
    truncated: Boolean(rawOutline.truncated) || trimmedTruncated,
  };
}
