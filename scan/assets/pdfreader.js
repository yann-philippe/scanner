/* FLOWIM Scan - lecteur PDF minimal : extrait les images des pages
 * - PDF produits par FLOWIM Scan (JPEG DCTDecode, N&B 1 bit FlateDecode) : support complet
 * - autres PDF : best effort (pages image JPEG ou Flate 8 bits sans prédicteur)
 */

const dec = new TextDecoder('latin1'); // 1 octet = 1 caractère : les index restent des offsets

async function inflate(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('Décompression non supportée par ce navigateur');
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function parseObjects(str) {
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(str))) {
    const id = +m[1];
    const start = m.index + m[0].length;
    let end = str.indexOf('endobj', start);
    if (end < 0) break;
    const sPos = str.indexOf('stream', start);
    let dict = str.slice(start, end), streamStart = -1;
    if (sPos >= 0 && sPos < end) {
      dict = str.slice(start, sPos);
      streamStart = sPos + 6;
      if (str[streamStart] === '\r') streamStart++;
      if (str[streamStart] === '\n') streamStart++;
      // Longueur directe connue : on saute le binaire (évite les faux "endobj" dans les données)
      const lm = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
      if (lm) {
        const e2 = str.indexOf('endobj', streamStart + +lm[1]);
        if (e2 > 0) end = e2;
      }
    }
    objs.set(id, { id, dict, streamStart, end });
    re.lastIndex = end;
  }
  return objs;
}

function refOf(dict, key) {
  const m = new RegExp('/' + key + '\\s+(\\d+)\\s+\\d+\\s+R').exec(dict);
  return m ? +m[1] : null;
}

function numOf(objs, dict, key) {
  const r = new RegExp('/' + key + '\\s+(\\d+)(\\s+\\d+\\s+R)?').exec(dict);
  if (!r) return null;
  if (r[2]) { const o = objs.get(+r[1]); return o ? parseInt(o.dict.trim(), 10) : null; }
  return +r[1];
}

function streamBytes(bytes, str, objs, o) {
  let len = numOf(objs, o.dict, 'Length');
  if (!Number.isFinite(len) || len <= 0 || o.streamStart + len > bytes.length) {
    const e = str.indexOf('endstream', o.streamStart);
    len = e - o.streamStart;
    while (len > 0 && (bytes[o.streamStart + len - 1] === 10 || bytes[o.streamStart + len - 1] === 13)) len--;
  }
  return bytes.subarray(o.streamStart, o.streamStart + len);
}

function isImage(o) { return o && o.streamStart > 0 && /\/Subtype\s*\/Image/.test(o.dict); }

/** Ordre des pages via /Root > /Pages > /Kids (si objets non compressés). */
function pageOrder(str, objs) {
  const tr = /trailer[\s\S]*?\/Root\s+(\d+)\s+\d+\s+R/.exec(str);
  let rootId = tr ? +tr[1] : null;
  if (!rootId) for (const o of objs.values()) if (/\/Type\s*\/Catalog/.test(o.dict)) { rootId = o.id; break; }
  const root = objs.get(rootId);
  if (!root) return null;
  const out = [];
  const walk = (id, depth) => {
    const o = objs.get(id);
    if (!o || depth > 30) return;
    if (/\/Type\s*\/Pages/.test(o.dict)) {
      const k = /\/Kids\s*\[([^\]]*)\]/.exec(o.dict);
      if (!k) return;
      for (const r of k[1].matchAll(/(\d+)\s+\d+\s+R/g)) walk(+r[1], depth + 1);
    } else if (/\/Type\s*\/Page\b/.test(o.dict)) out.push(o);
  };
  walk(refOf(root.dict, 'Pages'), 0);
  return out.length ? out : null;
}

function pageImages(objs, page) {
  let res = page.dict;
  const rr = refOf(page.dict, 'Resources');
  if (rr && objs.get(rr)) res = objs.get(rr).dict;
  let xo = '';
  const xr = refOf(res, 'XObject');
  if (xr && objs.get(xr)) xo = objs.get(xr).dict;
  else { const m = /\/XObject\s*<<([^>]*)>>/.exec(res); if (m) xo = m[1]; }
  const imgs = [];
  for (const r of xo.matchAll(/\/[^\s/]+\s+(\d+)\s+\d+\s+R/g)) {
    const o = objs.get(+r[1]);
    if (isImage(o)) imgs.push(o);
  }
  return imgs;
}

async function decodeImage(bytes, str, objs, o) {
  const d = o.dict;
  const w = numOf(objs, d, 'Width'), h = numOf(objs, d, 'Height');
  const data = streamBytes(bytes, str, objs, o);
  if (/\/DCTDecode/.test(d)) {
    if (/DeviceCMYK/.test(d)) throw new Error('Image CMJN non prise en charge');
    return { kind: 'jpeg', blob: new Blob([data], { type: 'image/jpeg' }), w, h };
  }
  if (/\/FlateDecode/.test(d) && !/\/Predictor\s+(1\d)/.test(d)) {
    const bpc = numOf(objs, d, 'BitsPerComponent') || 8;
    const nc = /DeviceRGB/.test(d) ? 3 : (/DeviceGray/.test(d) ? 1 : 0);
    if (!nc || !w || !h) throw new Error('Espace colorimétrique non pris en charge');
    const raw = await inflate(data);
    const rgba = new Uint8ClampedArray(w * h * 4);
    if (bpc === 1 && nc === 1) {
      const rb = Math.ceil(w / 8);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const v = (raw[y * rb + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0, i = (y * w + x) * 4;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = v; rgba[i + 3] = 255;
      }
      return { kind: 'bw', rgba, w, h };
    }
    if (bpc === 8) {
      for (let i = 0, j = 0; i < w * h; i++, j += nc) {
        const o4 = i * 4;
        if (nc === 3) { rgba[o4] = raw[j]; rgba[o4 + 1] = raw[j + 1]; rgba[o4 + 2] = raw[j + 2]; }
        else rgba[o4] = rgba[o4 + 1] = rgba[o4 + 2] = raw[j];
        rgba[o4 + 3] = 255;
      }
      return { kind: 'raw', rgba, w, h };
    }
  }
  throw new Error('Format d\'image non pris en charge');
}

/**
 * Retourne [{ kind: 'jpeg', blob, w, h } | { kind: 'bw'|'raw', rgba, w, h }] dans l'ordre des pages.
 */
export async function extractPdfImages(buffer) {
  const bytes = new Uint8Array(buffer);
  const str = dec.decode(bytes);
  if (!str.startsWith('%PDF')) throw new Error('Ce fichier n\'est pas un PDF');
  if (/\/Encrypt\s/.test(str)) throw new Error('PDF protégé : import impossible');
  const objs = parseObjects(str);
  let list = [];
  const pages = pageOrder(str, objs);
  if (pages) {
    for (const p of pages) {
      const imgs = pageImages(objs, p);
      if (!imgs.length) continue;
      imgs.sort((a, b) => (numOf(objs, b.dict, 'Width') * numOf(objs, b.dict, 'Height')) - (numOf(objs, a.dict, 'Width') * numOf(objs, a.dict, 'Height')));
      list.push(imgs[0]);
    }
  }
  if (!list.length) {
    // Secours : toutes les grandes images, dans l'ordre du fichier
    list = [...objs.values()].filter((o) => isImage(o) && (numOf(objs, o.dict, 'Width') || 0) >= 300 && !/\/SMask\b/.test(o.dict.slice(0, 20)));
  }
  if (!list.length) throw new Error('Aucune page image trouvée dans ce PDF');
  const out = [];
  for (const o of list) out.push(await decodeImage(bytes, str, objs, o));
  return out;
}
