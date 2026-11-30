/* FLOWIM Scan - worker OCR (Tesseract, 100 % local) */
'use strict';

const V = new URL(self.location.href).searchParams.get('v') || '';
let Mod = null;
let api = null;
let langsLoaded = '';
const written = new Set();

function simdSupported() {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch (e) { return false; }
}

async function fetchLang(lang) {
  const r = await fetch('../vendor/tessdata/' + lang + '.traineddata.gz?v=' + V);
  if (!r.ok) throw new Error('Langue OCR introuvable : ' + lang + ' (' + r.status + ')');
  let buf = new Uint8Array(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Navigateur trop ancien (DecompressionStream)');
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return buf;
}

async function init(langs) {
  if (!Mod) {
    const core = simdSupported() ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js';
    self.importScripts('../vendor/tesseract/' + core + '?v=' + V);
    Mod = await self.TesseractCore({
      TesseractProgress(p) { self.postMessage({ type: 'progress', p }); },
    });
  }
  if (langsLoaded === langs && api) return;
  for (const l of langs.split('+')) {
    if (!/^[a-z_]{3,10}$/.test(l)) throw new Error('Langue invalide');
    if (!written.has(l)) {
      Mod.FS.writeFile('./' + l + '.traineddata', await fetchLang(l));
      written.add(l);
    }
  }
  if (api) { try { api.End(); } catch (e) { /* ignore */ } }
  api = new Mod.TessBaseAPI();
  if (api.Init(null, langs, 1) === -1) throw new Error('Initialisation OCR impossible');
  api.SetVariable('tessedit_pageseg_mode', '3');
  api.SetVariable('user_defined_dpi', '300');
  langsLoaded = langs;
}

function parseTsv(tsv) {
  const lines = new Map();
  const words = [];
  for (const row of tsv.split('\n')) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const level = +c[0];
    const key = c[2] + '-' + c[3] + '-' + c[4];
    const box = { l: +c[6], t: +c[7], w: +c[8], h: +c[9] };
    if (level === 4) lines.set(key, box);
    else if (level === 5) {
      const text = c.slice(11).join('\t').trim();
      if (text && +c[10] >= 0) words.push({ text, line: key, ...box, conf: +c[10] });
    }
  }
  return words.map((w) => ({ ...w, line: lines.get(w.line) || { l: w.l, t: w.t, w: w.w, h: w.h } }));
}

self.onmessage = async (e) => {
  const { id, cmd, data } = e.data;
  try {
    let result;
    if (cmd === 'init') {
      await init(data.langs);
      result = { ok: true };
    } else if (cmd === 'recognize') {
      await init(data.langs);
      Mod.FS.writeFile('/input', new Uint8Array(data.bytes));
      const r = api.SetImageFile(1, 0);
      if (r === 1) throw new Error('Image illisible pour l\'OCR');
      api.Recognize(null);
      const tsv = api.GetTSVText(0);
      result = { words: parseTsv(tsv) };
      try { api.Clear(); Mod.FS.unlink('/input'); } catch (err) { /* ignore */ }
    } else throw new Error('Commande inconnue');
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
