import { deflateSync } from 'node:zlib';

export const SAMPLE_CV_TEXT = 'Software engineer with 4 years building web products in small teams. Software Engineer, Brightlane Software, Austin, TX. Shipped 30+ features across a React and Node.js booking product used by 40,000 customers a month.';

export const DESIGNED_CV_LINES = [
  'Lan Pham',
  'SENIOR MOBILE ENGINEER',
  'Built Flutter and Dart apps for iOS and Android with Kotlin',
  'modules and a mobile CI/CD pipeline.',
  'Led a team of five engineers shipping offline-first apps.',
];

function streamObject(dict, data, compress = true) {
  const raw = Buffer.from(data, 'latin1');
  const body = compress ? deflateSync(raw) : raw;
  return Buffer.concat([Buffer.from(`<< ${dict}${compress ? ' /Filter /FlateDecode' : ''} /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]);
}

function utf16(ch) {
  return Buffer.from(ch, 'utf16le').swap16().toString('hex').toUpperCase();
}

function toUnicodeCMap(chars, code, range) {
  return `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n${range}\nendcodespacerange\n${chars.length} beginbfchar\n${chars.map((ch) => `<${code(ch)}> <${utf16(ch)}>`).join('\n')}\nendbfchar\nendcmap\nend\nend`;
}

function assemble(objects) {
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  objects.forEach((body, num) => {
    if (body) parts.push(Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

export function buildPdf(pages, { width = 595.28, height = 1133.86, compress = true, toUnicode = true, viaForm = false } = {}) {
  const chars = [...new Set(pages.join(''))];
  const code = (ch) => (chars.indexOf(ch) + 1).toString(16).padStart(4, '0').toUpperCase();
  const hex = (text) => [...text].map(code).join('');
  const objects = [];
  objects[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[3] = Buffer.from(`<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H${toUnicode ? ' /ToUnicode 4 0 R' : ''} >>`, 'latin1');
  objects[4] = streamObject('', toUnicodeCMap(chars, code, '<0000> <FFFF>'), compress);
  const kids = [];
  pages.forEach((text, index) => {
    const pageNum = 5 + index * 3;
    const draw = `BT /F1 12 Tf 40 1000 Td [<${hex(text.slice(0, Math.ceil(text.length / 2)))}> -120 <${hex(text.slice(Math.ceil(text.length / 2)))}>] TJ ET`;
    objects[pageNum + 2] = streamObject('/Type /XObject /Subtype /Form /BBox [0 0 600 1200] /Resources << /Font << /F1 3 0 R >> >>', draw, compress);
    objects[pageNum + 1] = streamObject('', viaForm ? '/X1 Do' : draw, compress);
    objects[pageNum] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> /XObject << /X1 ${pageNum + 2} 0 R >> >> /Contents ${pageNum + 1} 0 R >>`, 'latin1');
    kids.push(`${pageNum} 0 R`);
  });
  objects[2] = Buffer.from(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`, 'latin1');
  return assemble(objects);
}

function glyphWidth(ch) {
  if (ch === ' ') return 280;
  if (/[A-Z]/.test(ch)) return 680;
  if (/[a-z]/.test(ch)) return 540;
  return 400;
}

function testFont(kind, chars, num) {
  const single = kind === 'type3' || kind === 'truetype';
  const code = single
    ? (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()
    : (ch) => (chars.indexOf(ch) + 1).toString(16).padStart(4, '0').toUpperCase();
  const cmap = streamObject('', toUnicodeCMap(chars, code, single ? '<00> <FF>' : '<0000> <FFFF>'));
  const toUnicode = `/ToUnicode ${num + 1} 0 R`;
  const codes = chars.map((ch) => ch.charCodeAt(0));
  const first = Math.min(...codes);
  const last = Math.max(...codes);
  const widthsFor = (from, to, scale) => Array.from({ length: to - from + 1 }, (_, i) => {
    const ch = String.fromCharCode(from + i);
    return chars.includes(ch) ? glyphWidth(ch) * scale : 0;
  }).join(' ');
  let dict;
  if (kind === 'type3') {
    dict = `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 2000 2000] /FontMatrix [0.0005 0 0 -0.0005 0 0] /CharProcs << >> /Resources << >> /FirstChar ${first} /LastChar ${last} /Widths [${widthsFor(first, last, 2)}] ${toUnicode} >>`;
  } else if (kind === 'truetype') {
    dict = `<< /Type /Font /Subtype /TrueType /BaseFont /Test /FirstChar ${first} /LastChar ${last - 1} /Widths [${widthsFor(first, last - 1, 1)}] /FontDescriptor << /Type /FontDescriptor /FontName /Test /Flags 32 /MissingWidth ${glyphWidth(String.fromCharCode(last))} >> ${toUnicode} >>`;
  } else if (kind === 'type0') {
    const arrayWidths = chars.slice(0, -1).map(glyphWidth).join(' ');
    dict = `<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test /DW 1000 /W [1 [${arrayWidths}] ${chars.length} ${chars.length} ${glyphWidth(chars[chars.length - 1])}] >>] ${toUnicode} >>`;
  } else {
    dict = `<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H ${toUnicode} >>`;
  }
  return { objects: [[num, Buffer.from(dict, 'latin1')], [num + 1, cmap]], code, em: (ch) => glyphWidth(ch) / 1000 };
}

export function buildContentPdf(chars, draw, { font = 'type3', width = 595.28, height = 841.89 } = {}) {
  const set = [...new Set(chars)];
  const main = testFont(font, set, 3);
  const spaces = testFont(font, set, 5);
  const hex = (text) => `<${[...text].map(main.code).join('')}>`;
  const advance = (text, size) => [...text].reduce((sum, ch) => sum + main.em(ch) * size, 0);
  const objects = [];
  objects[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[2] = Buffer.from('<< /Type /Pages /Kids [7 0 R] /Count 1 >>', 'latin1');
  for (const [num, body] of [...main.objects, ...spaces.objects]) objects[num] = body;
  objects[7] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 5 0 R >> >> /Contents 8 0 R >>`, 'latin1');
  objects[8] = streamObject('', draw({ hex, advance }));
  return assemble(objects);
}

export function buildDesignedPdf(lines, { font = 'type3', tracking = 0.03, spaceGlyph = true } = {}) {
  const size = 16;
  return buildContentPdf(lines.join(''), ({ hex, advance }) => lines.map((line, row) => {
    const track = (/[a-z]/.test(line) ? tracking : 0.1) * size;
    const ops = [`BT /F1 ${size} Tf 1 0 0 -1 48 ${80 + row * 24} Tm`];
    let pending = null;
    for (const ch of line) {
      const step = advance(ch, size) + track;
      if (ch === ' ' && !spaceGlyph) {
        pending = (pending ?? 0) + step;
        continue;
      }
      const move = pending === null ? '' : `${pending.toFixed(4)} 0 Td `;
      ops.push(ch === ' ' ? `/F2 ${size} Tf ${move}${hex(ch)} Tj /F1 ${size} Tf` : `${move}${hex(ch)} Tj`);
      pending = step;
    }
    ops.push('ET');
    return ops.join('\n');
  }).join('\n'), { font });
}
