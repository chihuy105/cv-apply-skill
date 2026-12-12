import { deflateSync } from 'node:zlib';

export const SAMPLE_CV_TEXT = 'Software engineer with 4 years building web products in small teams. Software Engineer, Brightlane Software, Austin, TX. Shipped 30+ features across a React and Node.js booking product used by 40,000 customers a month.';

export function buildPdf(pages, { width = 595.28, height = 1133.86, compress = true, toUnicode = true, viaForm = false } = {}) {
  const chars = [...new Set(pages.join(''))];
  const code = (ch) => (chars.indexOf(ch) + 1).toString(16).padStart(4, '0').toUpperCase();
  const hex = (text) => [...text].map(code).join('');
  const utf16 = (ch) => Buffer.from(ch, 'utf16le').swap16().toString('hex').toUpperCase();
  const encode = (dict, data) => {
    const raw = Buffer.from(data, 'latin1');
    const body = compress ? deflateSync(raw) : raw;
    return Buffer.concat([Buffer.from(`<< ${dict}${compress ? ' /Filter /FlateDecode' : ''} /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]);
  };
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${chars.length} beginbfchar\n${chars.map((ch) => `<${code(ch)}> <${utf16(ch)}>`).join('\n')}\nendbfchar\nendcmap\nend\nend`;
  const objects = [];
  objects[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[3] = Buffer.from(`<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H${toUnicode ? ' /ToUnicode 4 0 R' : ''} >>`, 'latin1');
  objects[4] = encode('', cmap);
  const kids = [];
  pages.forEach((text, index) => {
    const pageNum = 5 + index * 3;
    const draw = `BT /F1 12 Tf 40 1000 Td [<${hex(text.slice(0, Math.ceil(text.length / 2)))}> -120 <${hex(text.slice(Math.ceil(text.length / 2)))}>] TJ ET`;
    objects[pageNum + 2] = encode('/Type /XObject /Subtype /Form /BBox [0 0 600 1200] /Resources << /Font << /F1 3 0 R >> >>', draw);
    objects[pageNum + 1] = encode('', viaForm ? '/X1 Do' : draw);
    objects[pageNum] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> /XObject << /X1 ${pageNum + 2} 0 R >> >> /Contents ${pageNum + 1} 0 R >>`, 'latin1');
    kids.push(`${pageNum} 0 R`);
  });
  objects[2] = Buffer.from(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`, 'latin1');
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  objects.forEach((body, num) => {
    if (body) parts.push(Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}
