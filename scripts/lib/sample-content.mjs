import { UserError } from './store.mjs';
import { foldForMatch } from './text-fold.mjs';

const MAX_EXAMPLES = 2;
const MAX_EXAMPLE_CHARS = 60;

export const SAMPLE_MARKERS = [
  { section: 'Header', phrases: ['john.doe@example.com'] },
  {
    section: 'Summary',
    phrases: ['Software engineer with 4 years building web products in small teams', 'leaving it better documented than it was found'],
  },
  {
    section: 'Experience',
    phrases: [
      'Brightlane Software',
      'Shipped 30+ features across a React and Node.js booking product',
      'Cut the checkout API p95 from 1.8s to 620ms',
      'taking release rollbacks from about one a month to none',
      'Built the refund flow so support stopped filing manual tickets',
      'Rebuilt the booking checkout as a resumable multi-step flow',
      'A portal giving patients access to consultations, appointment booking and health records',
      'Built the internal admin dashboard that replaced a spreadsheet',
      'Migrated 40 legacy jQuery pages to React components',
    ],
  },
  {
    section: 'Achievements',
    phrases: [
      'Batched three sequential queries and took p95 from 1.8s to 620ms',
      'Integration tests around the payment path catch the regressions first',
      'Rewrote the service setup guide every new hire now follows',
    ],
  },
  { section: 'References', phrases: ['jordan@blakestudio.com', 'priya@blakestudio.com'] },
  { section: 'Awards', phrases: ['for the self-serve refunds launch', 'Built an on-call handover bot in 24 hours'] },
  {
    section: 'Projects',
    phrases: ['A plaintext budget tracker with a Node.js CLI and 400 GitHub stars', 'A Slack bot collecting async standups for three remote teams'],
  },
  { section: 'Custom section', phrases: ['Mentors two students a term at a local coding bootcamp'] },
  {
    section: 'Project groups',
    phrases: [
      'Plaintext budget tracker with a shared web dashboard',
      'Weekly reading summaries as a static site',
      'Offline hiking log with GPX import',
      'PDF invoice extraction into a tidy CSV',
      'Small uptime checker with a status page',
      'Docs fixes and two reproducible bug reports',
    ],
  },
];

const FOLDED_MARKERS = SAMPLE_MARKERS.map(({ section, phrases }) => ({
  section,
  phrases: phrases.map((phrase) => ({ phrase, folded: foldForMatch(phrase) })),
}));

function matchFolded(folded) {
  const found = [];
  for (const { section, phrases } of FOLDED_MARKERS) {
    const examples = phrases.filter((item) => folded.includes(item.folded)).map((item) => item.phrase);
    if (examples.length > 0) found.push({ section, examples });
  }
  return found;
}

export function findSampleContentInText(text) {
  return matchFolded(foldForMatch(text));
}

function collectText(value, out) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'id') collectText(item, out);
    }
  }
  return out;
}

function examplesIn(value) {
  return findSampleContentInText(collectText(value, []).join('\n')).flatMap((item) => item.examples);
}

export function findSampleContentInCv(cv) {
  const data = cv && typeof cv === 'object' && !Array.isArray(cv) ? cv.data : null;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.sections)) {
    throw new UserError('cv check needs the get_cv result as JSON on stdin, with its data.sections; a CV whose parseStatus is not ready has nothing to check yet.');
  }
  const findings = [];
  const headerExamples = examplesIn(data.header ?? null);
  if (headerExamples.length > 0) findings.push({ section: 'Header', type: 'header', position: null, examples: headerExamples });
  data.sections.forEach((section, index) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) return;
    const examples = examplesIn(section.items ?? []);
    if (examples.length === 0) return;
    const type = typeof section.type === 'string' ? section.type : null;
    const title = typeof section.title === 'string' && section.title.trim() ? section.title.trim() : type ?? 'Section';
    findings.push({ section: title, type, position: index + 1, examples });
  });
  return findings;
}

function shorten(text) {
  return text.length > MAX_EXAMPLE_CHARS ? `${text.slice(0, MAX_EXAMPLE_CHARS - 3).trimEnd()}...` : text;
}

export function sampleContentReason(findings, nextStep) {
  const parts = findings.map((item) => {
    const where = Number.isInteger(item.position) ? `${item.section} (section ${item.position})` : item.section;
    return `${where}: "${item.examples.slice(0, MAX_EXAMPLES).map(shorten).join('", "')}"`;
  });
  return `This CV still holds CVBuilderKit's example content instead of the user's own, in ${parts.join('; ')}. Delete or replace that example text in the CV, then ${nextStep}.`;
}

const DENSE_SUMMARY_CHARS = 600;

function blank(value) {
  return typeof value !== 'string' || value.trim() === '';
}

function isBlankItem(item) {
  if (!item || typeof item !== 'object') return true;
  switch (item.kind) {
    case 'entry':
      return (
        blank(item.title) &&
        blank(item.subtitle) &&
        blank(item.location) &&
        blank(item.period?.start) &&
        blank(item.period?.end) &&
        !item.period?.present &&
        (item.bullets ?? []).every(blank) &&
        (item.projects ?? []).length === 0
      );
    case 'text':
      return blank(item.text);
    case 'tag':
    case 'rated':
    case 'contact':
      return blank(item.label);
    case 'achievement':
      return blank(item.title) && blank(item.description);
    case 'skillRow':
      return blank(item.label) && blank(item.value);
    case 'iconLine':
      return blank(item.title) && blank(item.meta);
    case 'groupList':
      return blank(item.label) && (item.entries ?? []).every((entry) => blank(entry?.name) && blank(entry?.description));
    default:
      return false;
  }
}

function sectionTitle(section) {
  const title = typeof section.title === 'string' && section.title.trim() ? section.title.trim() : null;
  return title ?? (typeof section.type === 'string' ? section.type : 'Section');
}

/**
 * Finds the parts of a CV that would look unfinished to an employer: a section heading with
 * nothing under it (for example a "References" heading over an empty entry) and a group label
 * with no entries ("Game 2048:" and nothing after it). These block a send. A summary that is
 * one long paragraph is only a warning, because how a summary reads is the user's choice.
 */
export function findUntidyContentInCv(cv) {
  const data = cv && typeof cv === 'object' && !Array.isArray(cv) ? cv.data : null;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.sections)) {
    throw new UserError('cv check needs the get_cv result as JSON on stdin, with its data.sections; a CV whose parseStatus is not ready has nothing to check yet.');
  }
  const empty = [];
  const warnings = [];
  data.sections.forEach((section, index) => {
    if (!section || typeof section !== 'object' || Array.isArray(section) || section.hidden === true) return;
    const position = index + 1;
    const title = sectionTitle(section);
    const items = Array.isArray(section.items) ? section.items.filter((item) => !(item && item.hidden === true)) : [];
    const filled = items.filter((item) => !isBlankItem(item));
    if (filled.length === 0) {
      empty.push({ section: title, type: typeof section.type === 'string' ? section.type : null, position, problem: 'no content under its heading' });
      return;
    }
    for (const item of filled) {
      if (item.kind === 'groupList' && !blank(item.label) && (item.entries ?? []).every((entry) => blank(entry?.name) && blank(entry?.description))) {
        empty.push({ section: title, type: typeof section.type === 'string' ? section.type : null, position, problem: `"${String(item.label).trim().slice(0, 60)}" has nothing under it` });
      }
    }
    if (section.type === 'summary') {
      const longest = Math.max(0, ...filled.map((item) => (item.kind === 'text' && typeof item.text === 'string' ? item.text.trim().length : 0)));
      const hasBreak = filled.some((item) => item.kind === 'text' && /\n/.test(item.text.trim()));
      if (longest > DENSE_SUMMARY_CHARS && !hasBreak) {
        warnings.push({ section: title, type: 'summary', position, problem: `one paragraph of ${longest} characters; shorter lines or a few short paragraphs read more easily` });
      }
    }
  });
  return { empty, warnings };
}

function untidyReason(empty) {
  const parts = empty.map((item) => `${item.section} (section ${item.position}): ${item.problem}`);
  return `This CV has parts that look unfinished to an employer, in ${parts.join('; ')}. Delete those sections or entries, or fill them in, on the CV.`;
}

export function checkCvForSampleContent(cv) {
  const findings = findSampleContentInCv(cv);
  const { empty, warnings } = findUntidyContentInCv(cv);
  const reasons = [];
  if (findings.length > 0) reasons.push(sampleContentReason(findings, 'make its PDF'));
  if (empty.length > 0) reasons.push(untidyReason(empty));
  return {
    clean: findings.length === 0 && empty.length === 0,
    findings,
    emptySections: empty,
    warnings,
    reason: reasons.length === 0 ? null : reasons.join(' '),
  };
}
