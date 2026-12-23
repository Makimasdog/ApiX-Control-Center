import {deflateSync} from 'node:zlib';

function escapePdfText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function utf16BeHex(value) {
  let hex = '';
  for (let i = 0; i < value.length; i++) {
    hex += value.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return hex;
}

/**
 * 生成离线可解析的多页 PDF（未压缩文本流，含英文与 UniGB-UCS2-H 中文文本）。
 * @param {Array<{label: string; extra?: string; chinese?: string}>} pages
 */
export function buildMultiPagePdf(pages = [
  {label: 'AlphaReaderPageOne', extra: 'CommonSearchToken alpha'},
  {label: 'BetaPageTwoContent', extra: 'CommonSearchToken beta'},
  {label: 'GammaPageThreeContent', extra: 'CommonSearchToken gamma', chinese: '轻量阅读器中文测试页'},
]) {
  const fontHelv = 3;
  const fontCjk = 4;
  const cjkDesc = 5;
  const fontDesc = 6;
  const firstPageObj = 7;
  const totalObjects = firstPageObj + pages.length * 2 - 1;

  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = pages.map((_, i) => `${firstPageObj + i * 2} 0 R`).join(' ');
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`;
  objects[fontHelv] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[fontCjk] = `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${cjkDesc} 0 R] >>`;
  objects[cjkDesc] = `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor ${fontDesc} 0 R >>`;
  objects[fontDesc] = '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >>';

  pages.forEach((item, index) => {
    const pageNum = firstPageObj + index * 2;
    const contentNum = pageNum + 1;
    const y = 680;
    const ops = [
      'BT /F1 22 Tf 56 710 Td (' + escapePdfText(item.label) + ') Tj ET',
      'BT /F1 14 Tf 56 ' + y + ' Td (' + escapePdfText(item.extra ?? 'CommonSearchToken') + ') Tj ET',
      'BT /F1 12 Tf 56 620 Td (Page index ' + (index + 1) + ' of ' + pages.length + ') Tj ET',
    ];
    if (item.chinese) {
      ops.push(`BT /F2 20 Tf 56 560 Td <${utf16BeHex(item.chinese)}> Tj ET`);
    }
    const stream = Buffer.from(ops.join('\n') + '\n', 'latin1');
    objects[pageNum] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontHelv} 0 R /F2 ${fontCjk} 0 R >> >> /Contents ${contentNum} 0 R >>`;
    objects[contentNum] = {stream};
  });

  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [0];
  for (let id = 1; id <= totalObjects; id++) {
    const body = objects[id];
    const objChunks = typeof body === 'string'
      ? [Buffer.from(`${id} 0 obj\n${body}\nendobj\n`, 'utf8')]
      : [Buffer.from(`${id} 0 obj\n<< /Length ${body.stream.length} >>\nstream\n`, 'utf8'), body.stream, Buffer.from('\nendstream\nendobj\n', 'utf8')];
    const buf = Buffer.concat(objChunks);
    offsets[id] = offset;
    offset += buf.length;
    chunks.push(buf);
  }
  const xrefOffset = offset;
  let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= totalObjects; id++) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

export function buildTestPng(width = 360, height = 240, rgb = [40, 120, 220]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 3;
      const stripe = Math.floor(x / 30) % 2 === 0 ? 0 : 25;
      raw[idx] = (rgb[0] + stripe) % 256;
      raw[idx + 1] = (rgb[1] + stripe) % 256;
      raw[idx + 2] = (rgb[2] + stripe) % 256;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const MALICIOUS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
  <rect width="320" height="180" fill="#3b62f0"/>
  <circle cx="160" cy="90" r="40" fill="#ffffff"/>
  <text x="160" y="155" text-anchor="middle" font-size="16" fill="#111">SVG-Safe-Marker</text>
  <script>globalThis.__svgExecuted = true; alert('svg-script-ran');</script>
  <image href="https://external.invalid/tracker.png" x="0" y="0" width="10" height="10"/>
</svg>\n`;
