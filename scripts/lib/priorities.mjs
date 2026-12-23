import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { countLocalDay, submittedRecords } from './apply-limits.mjs';
import { keywordText, titleMatches } from './ats.mjs';
import { WORK_TYPES } from './settings.mjs';
import { JOB_SOURCES } from './sources.mjs';
import { UserError } from './store.mjs';

export const PRIORITIES_FILE = 'priorities.md';
export const PRIORITIES_VERSION = 1;
export const PRIORITIES_HEADER = '# Job priorities v1';
export const FALLBACK_MODES = Object.freeze(['next', 'stop']);
export const VALID_SITES = Object.freeze([...JOB_SOURCES]);
export const VALID_WORK_TYPES = Object.freeze([...WORK_TYPES]);
export const MAX_PRIORITIES_BYTES = 32768;
export const MAX_PRIORITIES_LINES = 500;
export const MAX_CATEGORIES = 20;
export const MAX_CATEGORY_ID_LENGTH = 64;
export const MAX_TITLES_PER_CATEGORY = 20;
export const MAX_TITLE_LENGTH = 80;
export const MAX_TARGET = 1000;

const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const UNSAFE_CHAR_RE = /[\u0000-\u001f\u007f\p{Cf}]/u;
const UNSAFE_TITLE_CHARS_RE = /[<>`\\]/;
const BLANK_LINE_RE = /^ *$/;

function syntaxError(lineNumber, message) {
  return new UserError(`${PRIORITIES_FILE} line ${lineNumber}: ${message}`);
}

function parseList(rawValue, lineNumber, fieldName, maxItems) {
  const parts = rawValue.split(',');
  if (parts.length > maxItems) {
    throw syntaxError(lineNumber, `${fieldName} exceeds the maximum of ${maxItems} entries.`);
  }
  const items = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw syntaxError(lineNumber, `${fieldName} contains an empty entry.`);
    }
    items.push(trimmed);
  }
  return items;
}

function parseTitles(rawValue, lineNumber) {
  const items = parseList(rawValue, lineNumber, '- titles:', MAX_TITLES_PER_CATEGORY);
  const seen = new Set();
  for (const item of items) {
    if (item.length > MAX_TITLE_LENGTH) {
      throw syntaxError(lineNumber, `title phrase exceeds ${MAX_TITLE_LENGTH} characters.`);
    }
    if (UNSAFE_TITLE_CHARS_RE.test(item)) {
      throw syntaxError(lineNumber, 'title phrase contains disallowed markup or escape characters.');
    }
    const normalized = keywordText(item);
    if (!normalized) {
      throw syntaxError(lineNumber, 'title phrase must contain searchable letters or numbers.');
    }
    if (seen.has(normalized)) {
      throw syntaxError(lineNumber, 'duplicate title phrase in category.');
    }
    seen.add(normalized);
  }
  return items;
}

function parseWorkTypes(rawValue, lineNumber) {
  const items = parseList(rawValue, lineNumber, '- work:', VALID_WORK_TYPES.length);
  const seen = new Set();
  for (const item of items) {
    if (!VALID_WORK_TYPES.includes(item)) {
      throw syntaxError(lineNumber, `unknown work type; expected ${VALID_WORK_TYPES.join(', ')}.`);
    }
    if (seen.has(item)) {
      throw syntaxError(lineNumber, 'duplicate work type in category.');
    }
    seen.add(item);
  }
  return items;
}

function parseTarget(rawValue, lineNumber) {
  const trimmed = rawValue.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) {
    throw syntaxError(lineNumber, `target must be a positive integer between 1 and ${MAX_TARGET}.`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_TARGET) {
    throw syntaxError(lineNumber, `target must be a positive integer between 1 and ${MAX_TARGET}.`);
  }
  return num;
}

function parseSite(rawValue, lineNumber) {
  const trimmed = rawValue.trim();
  if (!trimmed || !VALID_SITES.includes(trimmed)) {
    throw syntaxError(lineNumber, `unknown site; expected one of ${VALID_SITES.join(', ')}.`);
  }
  return trimmed;
}

function parseKeyLine(line, expectedKey, lineNumber, missingMessage) {
  const prefix = `- ${expectedKey}:`;
  if (line === prefix) {
    throw syntaxError(lineNumber, `${prefix} requires a value.`);
  }
  if (!line.startsWith(`${prefix} `)) {
    throw syntaxError(lineNumber, missingMessage);
  }
  const rest = line.slice(prefix.length + 1).trim();
  if (!rest) {
    throw syntaxError(lineNumber, `${prefix} requires a value.`);
  }
  return rest;
}

export function parsePriorities(text) {
  if (typeof text !== 'string') {
    throw new UserError(`${PRIORITIES_FILE} must be UTF-8 text.`);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_PRIORITIES_BYTES) {
    throw new UserError(`${PRIORITIES_FILE} exceeds the maximum size of ${MAX_PRIORITIES_BYTES} bytes.`);
  }
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > MAX_PRIORITIES_LINES) {
    throw new UserError(`${PRIORITIES_FILE} exceeds the maximum of ${MAX_PRIORITIES_LINES} lines.`);
  }

  let stage = 'header';
  let fallback = null;
  const categories = [];
  const seenIds = new Set();
  let current = null;
  let lastLine = 1;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNumber = i + 1;
    lastLine = lineNumber;
    const raw = rawLines[i];
    if (UNSAFE_CHAR_RE.test(raw)) {
      throw syntaxError(lineNumber, 'contains disallowed control or invisible formatting characters.');
    }
    if (BLANK_LINE_RE.test(raw)) {
      continue;
    }
    if (raw.startsWith(' ')) {
      throw syntaxError(lineNumber, 'unexpected leading whitespace.');
    }
    const line = raw.replace(/ +$/, '');

    if (stage === 'header') {
      if (line !== PRIORITIES_HEADER) {
        throw syntaxError(lineNumber, `expected "${PRIORITIES_HEADER}" header.`);
      }
      stage = 'fallback';
      continue;
    }

    if (stage === 'fallback') {
      const value = parseKeyLine(line, 'fallback', lineNumber, 'expected "- fallback: next" or "- fallback: stop".');
      if (!FALLBACK_MODES.includes(value)) {
        throw syntaxError(lineNumber, 'fallback must be "next" or "stop".');
      }
      fallback = value;
      stage = 'category';
      continue;
    }

    if (stage === 'category' || stage === 'target-or-category' || stage === 'after-target') {
      if (line.startsWith('##')) {
        if (current) {
          categories.push(current);
          current = null;
        }
        if (!line.startsWith('## ')) {
          throw syntaxError(lineNumber, 'invalid category heading; expected "## <lowercase-ascii-slug>".');
        }
        const id = line.slice(3);
        if (!id || id.length > MAX_CATEGORY_ID_LENGTH || !CATEGORY_SLUG_RE.test(id)) {
          throw syntaxError(lineNumber, 'invalid category id; expected lowercase ASCII slug.');
        }
        if (seenIds.has(id)) {
          throw syntaxError(lineNumber, 'duplicate category id.');
        }
        if (categories.length >= MAX_CATEGORIES) {
          throw syntaxError(lineNumber, `exceeds maximum of ${MAX_CATEGORIES} categories.`);
        }
        seenIds.add(id);
        current = { id, site: null, titles: null, workTypes: null, target: null };
        stage = 'site';
        continue;
      }
      if (stage === 'target-or-category' && line.startsWith('- target:')) {
        const value = parseKeyLine(line, 'target', lineNumber, 'expected "- target: <positive-integer>".');
        current.target = parseTarget(value, lineNumber);
        categories.push(current);
        current = null;
        stage = 'after-target';
        continue;
      }
      if (stage === 'category') {
        throw syntaxError(lineNumber, 'expected "## <category-id>" section heading.');
      }
      if (stage === 'after-target') {
        throw syntaxError(lineNumber, 'expected "## <category-id>" section heading after target.');
      }
      throw syntaxError(lineNumber, 'expected "- target: <positive-integer>" or "## <category-id>".');
    }

    if (stage === 'site') {
      const value = parseKeyLine(line, 'site', lineNumber, 'expected "- site: <site>".');
      current.site = parseSite(value, lineNumber);
      stage = 'titles';
      continue;
    }

    if (stage === 'titles') {
      const value = parseKeyLine(line, 'titles', lineNumber, 'expected "- titles: <comma-separated titles>".');
      current.titles = parseTitles(value, lineNumber);
      stage = 'work';
      continue;
    }

    if (stage === 'work') {
      const value = parseKeyLine(line, 'work', lineNumber, 'expected "- work: <comma-separated work types>".');
      current.workTypes = parseWorkTypes(value, lineNumber);
      stage = 'target-or-category';
    }
  }

  if (stage === 'header') {
    throw syntaxError(1, `missing "${PRIORITIES_HEADER}" header.`);
  }
  if (stage === 'fallback') {
    throw syntaxError(lastLine, 'missing "- fallback: next" or "- fallback: stop".');
  }
  if (stage === 'site') {
    throw syntaxError(lastLine, 'incomplete category section; missing "- site:".');
  }
  if (stage === 'titles') {
    throw syntaxError(lastLine, 'incomplete category section; missing "- titles:".');
  }
  if (stage === 'work') {
    throw syntaxError(lastLine, 'incomplete category section; missing "- work:".');
  }
  if (current) {
    categories.push(current);
  }
  if (categories.length === 0) {
    throw syntaxError(lastLine, 'at least one category section is required.');
  }

  return {
    version: PRIORITIES_VERSION,
    fallback,
    categories,
  };
}

export function readPriorities(home) {
  const filePath = join(home, PRIORITIES_FILE);
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new UserError(`Could not inspect ${PRIORITIES_FILE}: ${err.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw new UserError(`${PRIORITIES_FILE} cannot be a symbolic link.`);
  }
  if (!stat.isFile()) {
    throw new UserError(`${PRIORITIES_FILE} must be a regular file.`);
  }
  if (stat.size > MAX_PRIORITIES_BYTES) {
    throw new UserError(`${PRIORITIES_FILE} exceeds the maximum size of ${MAX_PRIORITIES_BYTES} bytes.`);
  }
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new UserError(`Could not read ${PRIORITIES_FILE}: ${err.message}`);
  }
  return parsePriorities(text);
}

export function checkPriorities(home) {
  const filePath = join(home, PRIORITIES_FILE);
  const priorities = readPriorities(home);
  if (priorities === null) {
    return { enabled: false, file: filePath, priorities: null };
  }
  return { enabled: true, file: filePath, priorities };
}

export function matchPriorityCategory(priorities, job, { site = null } = {}) {
  if (!priorities || !job || typeof job !== 'object') return null;
  const resolvedSite = site ?? job.source ?? null;
  if (typeof resolvedSite !== 'string' || !resolvedSite) return null;
  if (job.workTypeConflict === true) return null;
  if (typeof job.workType !== 'string' || !VALID_WORK_TYPES.includes(job.workType)) return null;
  if (typeof job.title !== 'string' || !job.title.trim()) return null;

  for (let index = 0; index < priorities.categories.length; index += 1) {
    const category = priorities.categories[index];
    if (category.site !== resolvedSite) continue;
    if (!category.workTypes.includes(job.workType)) continue;
    if (category.titles.some((phrase) => titleMatches(job.title, phrase))) {
      return { category, index };
    }
  }
  return null;
}

export function orderLinkedInProfiles(profiles, priorities) {
  if (!priorities || !Array.isArray(profiles) || profiles.length <= 1) return profiles;
  const linkedinCategories = priorities.categories
    .map((category, index) => ({ category, index }))
    .filter(({ category }) => category.site === 'linkedin');
  if (linkedinCategories.length === 0) return profiles;

  const ranked = profiles.map((profile, originalIndex) => {
    const keywords = Array.isArray(profile?.search?.keywords) ? profile.search.keywords : [];
    const workTypes = Array.isArray(profile?.search?.workTypes) ? profile.search.workTypes : [];
    let matchIndex = Infinity;
    for (const { category, index } of linkedinCategories) {
      const workOverlap = workTypes.length === 0 || workTypes.some((wt) => category.workTypes.includes(wt));
      if (!workOverlap) continue;
      const titleOverlap = keywords.some((kw) => category.titles.some((phrase) => titleMatches(kw, phrase) || titleMatches(phrase, kw)));
      if (titleOverlap) {
        matchIndex = index;
        break;
      }
    }
    return { profile, originalIndex, matchIndex };
  });

  ranked.sort((a, b) => (a.matchIndex - b.matchIndex) || (a.originalIndex - b.originalIndex));
  return ranked.map((entry) => entry.profile);
}

export function countPriorityUsedToday({
  priorities,
  applicationsDoc = null,
  pendingDoc = null,
  jobsDoc = null,
  now,
  timeZone,
}) {
  const counts = new Map();
  if (!priorities) return counts;
  const jobsMap = jobsDoc && typeof jobsDoc.jobs === 'object' && jobsDoc.jobs !== null ? jobsDoc.jobs : {};
  const records = submittedRecords(applicationsDoc?.applications, pendingDoc?.pending);
  for (const record of records) {
    if (countLocalDay([record], now, timeZone) === 0) continue;
    const job = Object.hasOwn(jobsMap, record.jobId) ? jobsMap[record.jobId] : null;
    const site = typeof record.source === 'string' && record.source ? record.source : null;
    if (!job || typeof job !== 'object' || !site) continue;
    const match = matchPriorityCategory(priorities, job, { site });
    if (!match) continue;
    counts.set(match.category.id, (counts.get(match.category.id) ?? 0) + 1);
  }
  return counts;
}

export function allocateByPriority(items, {
  priorities,
  usedCounts = new Map(),
  getJob = (item) => item,
  getSite = (item) => getJob(item)?.source ?? null,
}) {
  if (!priorities) {
    return {
      ordered: items,
      primary: items.map((item) => ({ item, category: null, allocated: true, status: 'unrestricted', reason: null })),
      held: [],
      overflow: [],
      unmatched: [],
      allocations: items.map((item) => ({ item, category: null, allocated: true, status: 'unrestricted', reason: null })),
    };
  }

  const buckets = new Map(priorities.categories.map((category) => [category.id, []]));
  const unmatched = [];
  for (const item of items) {
    const job = getJob(item);
    const site = getSite(item);
    const match = matchPriorityCategory(priorities, job, { site });
    if (match) {
      buckets.get(match.category.id).push({ item, category: match.category });
    } else {
      unmatched.push({ item, category: null, allocated: false, status: 'unmatched', reason: 'Does not match any category in priorities.md.' });
    }
  }

  const primary = [];
  const held = [];
  const overflow = [];
  let stoppedBy = null;

  for (const category of priorities.categories) {
    const entries = buckets.get(category.id) ?? [];
    const used = usedCounts.get(category.id) ?? 0;
    const remainingTarget = category.target === null ? Infinity : Math.max(0, category.target - used);

    if (stoppedBy !== null) {
      for (const entry of entries) {
        held.push({
          ...entry,
          allocated: false,
          status: 'held',
          reason: `Held behind priority category "${stoppedBy.id}" (fallback: stop).`,
        });
      }
      continue;
    }

    const takeCount = remainingTarget === Infinity ? entries.length : Math.min(entries.length, remainingTarget);
    for (let i = 0; i < takeCount; i += 1) {
      primary.push({
        ...entries[i],
        allocated: true,
        status: 'try',
        reason: null,
      });
    }
    for (let i = takeCount; i < entries.length; i += 1) {
      overflow.push({
        ...entries[i],
        allocated: priorities.fallback === 'next',
        status: priorities.fallback === 'next' ? 'try' : 'target-met',
        reason: priorities.fallback === 'next' ? null : `Category "${category.id}" target (${category.target}) is already met and fallback is stop.`,
      });
    }
    if (priorities.fallback === 'stop' && category.target !== null && takeCount < remainingTarget) {
      stoppedBy = category;
    }
  }

  const ordered = [
    ...primary.map((entry) => entry.item),
    ...held.map((entry) => entry.item),
    ...overflow.map((entry) => entry.item),
    ...unmatched.map((entry) => entry.item),
  ];

  const allocations = [...primary, ...held, ...overflow, ...unmatched];
  return { ordered, primary, held, overflow, unmatched, allocations };
}

export function allocateDynamicByPriority(items, {
  priorities,
  usedCounts = new Map(),
  getJob = (item) => item,
  getSite = (item) => getJob(item)?.source ?? null,
  onAttempt,
  onSkip,
}) {
  if (!priorities) {
    for (const item of items) {
      onAttempt(item, null);
    }
    return;
  }

  const buckets = new Map(priorities.categories.map((category) => [category.id, []]));
  const unmatched = [];
  for (const item of items) {
    const match = matchPriorityCategory(priorities, getJob(item), { site: getSite(item) });
    if (match) buckets.get(match.category.id).push(item);
    else unmatched.push(item);
  }

  const remainingByCategory = new Map();
  let stoppedBy = null;
  let full = false;

  for (const category of priorities.categories) {
    const queue = buckets.get(category.id) ?? [];
    const used = usedCounts.get(category.id) ?? 0;
    let remaining = category.target === null ? Infinity : Math.max(0, category.target - used);

    if (stoppedBy !== null) {
      while (queue.length > 0) {
        onSkip(queue.shift(), category, 'priority-stopped', `Held behind priority category "${stoppedBy.id}" (fallback: stop).`);
      }
      remainingByCategory.set(category.id, 0);
      continue;
    }

    while (queue.length > 0 && remaining > 0) {
      if (full) {
        onSkip(queue.shift(), category, 'queue-full', null);
        continue;
      }
      const item = queue.shift();
      const outcome = onAttempt(item, category);
      if (outcome === 'selected') {
        if (remaining !== Infinity) remaining -= 1;
      } else if (outcome === 'full') {
        full = true;
      }
    }

    remainingByCategory.set(category.id, remaining);
    if (priorities.fallback === 'stop' && category.target !== null && remaining > 0 && !full) {
      stoppedBy = category;
    }
  }

  if (priorities.fallback === 'next') {
    for (const category of priorities.categories) {
      const queue = buckets.get(category.id) ?? [];
      while (queue.length > 0) {
        const item = queue.shift();
        if (full) {
          onSkip(item, category, 'queue-full', null);
        } else {
          const outcome = onAttempt(item, category);
          if (outcome === 'full') full = true;
        }
      }
    }
  } else {
    for (const category of priorities.categories) {
      const queue = buckets.get(category.id) ?? [];
      while (queue.length > 0) {
        onSkip(queue.shift(), category, 'priority-target-met', `Category "${category.id}" target (${category.target}) is already met and fallback is stop.`);
      }
    }
  }

  for (const item of unmatched) {
    onSkip(item, null, 'priority-unmatched', 'Job does not match any category in priorities.md.');
  }
}
