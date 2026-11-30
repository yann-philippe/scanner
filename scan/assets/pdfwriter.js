/* FLOWIM Scan - générateur PDF minimal (sans dépendance)
 * - images JPEG (DCTDecode) ou N&B 1 bit (FlateDecode)
 * - calque texte OCR invisible (mode de rendu 3) : PDF cherchable / copiable
 */

const enc = new TextEncoder();

/* Largeurs Helvetica (1/1000 em) pour ASCII 32..126 */
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667,
  944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500,
  278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];

/* Unicode -> WinAnsiEncoding (plage 0x80-0x9F) */
const WIN = {
  0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89,
  0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F,
};
const LIG = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬆ': 'st' };

function winAnsi(str) {
  const out = [];
  let width = 0;
  for (const ch0 of str.replace(/[ﬁﬂﬀﬃﬄﬆ]/g, (m) => LIG[m])) {
    const cp = ch0.codePointAt(0);
    let b;
    if (cp >= 32 && cp <= 126) b = cp;
    else if (cp >= 0xA0 && cp <= 0xFF) b = cp;
    else if (WIN[cp]) b = WIN[cp];
    else b = 63; // '?'
    out.push(b);
    let base = b;
    if (b > 126) {
      const n = ch0.normalize('NFD').charCodeAt(0);
      base = n >= 32 && n <= 126 ? n : 110; // largeur approx. d'un "n"
    }
    width += HELV[base - 32] || 556;
  }
  return { bytes: out, width: width / 1000 };
}

function pdfString(bytes) {
  let s = '(';
  for (const b of bytes) {
    if (b === 40 || b === 41 || b === 92) s += '\\' + String.fromCharCode(b);
    else if (b < 32 || b > 126) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + ')';
}

function utf16Hex(str) {
  let h = 'FEFF';
  for (let i = 0; i < str.length; i++) h += str.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return '<' + h + '>';
}

function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${sign}${p(Math.floor(Math.abs(off) / 60))}'${p(Math.abs(off) % 60)}'`;
}

const num = (n) => (Math.round(n * 100) / 100).toString();

export async function deflate(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Construit le PDF.
 * pages : [{ w, h, image: { kind: 'jpeg'|'bw', data: Uint8Array }, words: [{ text, l, t, w, h, line:{l,t,w,h} }] }]
 */
export async function buildPdf({ title, producer, pages }) {
  const chunks = [];
  const offsets = [];
  let pos = 0;
  const push = (d) => { const b = typeof d === 'string' ? enc.encode(d) : d; chunks.push(b); pos += b.length; };

  // Numérotation : 1 catalogue, 2 pages, 3 police, 4 infos, puis 3 objets par page
  const nObj = 4 + pages.length * 3;
  const pageIds = pages.map((_, i) => 5 + i * 3);

  push('%PDF-1.7\n');
  push(new Uint8Array([37, 226, 227, 207, 211, 10]));

  const obj = (id, body, stream) => {
    offsets[id] = pos;
    push(`${id} 0 obj\n`);
    push(body);
    if (stream) { push('\nstream\n'); push(stream); push('\nendstream'); }
    push('\nendobj\n');
  };

  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((i) => i + ' 0 R').join(' ')}] >>`);
  obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  obj(4, `<< /Title ${utf16Hex(title)} /Producer ${utf16Hex(producer)} /Creator ${utf16Hex(producer)} /CreationDate (${pdfDate()}) /ModDate (${pdfDate()}) >>`);

  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    const id = pageIds[i];
    // Taille physique : petit côté = 210 mm (A4)
    const short = 595.28;
    const PW = pg.w <= pg.h ? short : short * pg.w / pg.h;
    const PH = pg.w <= pg.h ? short * pg.h / pg.w : short;
    const s = PW / pg.w;

    // Contenu : image + texte invisible
    let c = `q ${num(PW)} 0 0 ${num(PH)} 0 0 cm /Im0 Do Q\n`;
    if (pg.words && pg.words.length) {
      c += 'BT 3 Tr\n';
      const lines = new Map();
      for (const w of pg.words) {
        const k = `${w.line.l},${w.line.t}`;
        if (!lines.has(k)) lines.set(k, []);
        lines.get(k).push(w);
      }
      for (const words of lines.values()) {
        words.sort((a, b) => a.l - b.l);
        const ln = words[0].line;
        const fs = Math.max(1, ln.h * s * 0.82);
        const y = PH - (ln.t + ln.h * 0.8) * s;
        words.forEach((w, idx) => {
          const txt = idx < words.length - 1 ? w.text + ' ' : w.text;
          const { bytes } = winAnsi(txt);
          const natural = winAnsi(w.text).width * fs;
          const tz = natural > 0 ? Math.max(10, Math.min(500, (w.w * s) / natural * 100)) : 100;
          c += `/F1 ${num(fs)} Tf ${num(tz)} Tz 1 0 0 1 ${num(w.l * s)} ${num(y)} Tm ${pdfString(bytes)} Tj\n`;
        });
      }
      c += 'ET\n';
    }
    const raw = enc.encode(c);
    const z = await deflate(raw);
    const content = z || raw;

    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(PW)} ${num(PH)}] /Resources << /XObject << /Im0 ${id + 1} 0 R >> /Font << /F1 3 0 R >> >> /Contents ${id + 2} 0 R >>`);

    // L'image peut être plus petite que la page (compression) : la mise en page et le calque OCR
    // restent dans le repère de la page (pg.w × pg.h), l'image est simplement étirée par la matrice cm.
    const im = pg.image;
    const iw = im.w || pg.w, ih = im.h || pg.h;
    if (im.kind === 'bw') {
      obj(id + 1, `<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${im.data.length} >>`, im.data);
    } else {
      obj(id + 1, `<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>`, im.data);
    }
    obj(id + 2, `<< /Length ${content.length}${z ? ' /Filter /FlateDecode' : ''} >>`, content);
  }

  const xref = pos;
  let x = `xref\n0 ${nObj + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= nObj; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(x);
  push(`trailer\n<< /Size ${nObj + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: 'application/pdf' });
}

/** Convertit un RGBA N&B (0/255) en 1 bit/pixel compressé (1 = blanc). */
export async function packBW(rgba, w, h) {
  const rowBytes = Math.ceil(w / 8);
  const out = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4] >= 128) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return deflate(out);
}
