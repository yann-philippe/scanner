/* FLOWIM Scan - worker UVDoc (module ES)
 * UVDoc (Verhoeven et al., 2023 ; export ONNX « grid », licence Apache 2.0) : estime une grille
 * de déformation 45 × 31 de la page (perspective + courbure + gondolage).
 * Runtime : ONNX Runtime Web 1.30 complet (WASM, 1 thread), auto-hébergé dans vendor/uvdoc/.
 * Entrée : image RGBA 496 × 720 (recadrage de la photo autour de la page, étiré).
 * Sortie : { grid: Float32Array(2 × 45 × 31) dans [-1, 1] (canal 0 = x, canal 1 = y), gw: 31, gh: 45, ms }
 *
 * v2.5.2 : les poids (UVDoc_grid.onnx.data, 31,6 Mo) ne sont pas livrés dans le zip.
 * Sources essayées dans l'ordre : 1) copie locale vendor/uvdoc/ ; 2) cache du serveur FLOWIM
 * (api.php télécharge une fois depuis Hugging Face et vérifie le SHA-256) ; 3) Hugging Face en direct.
 * Chaque source est vérifiée (taille + SHA-256) avant usage. Aucune image n'est envoyée nulle part.
 */
import * as ort from '../vendor/uvdoc/ort.wasm.min.js';

const V = new URL(self.location.href).searchParams.get('v') || '';
const BASE = new URL('../vendor/uvdoc/', self.location.href).href;
const IN_W = 496, IN_H = 720;
const DATA_SHA = '3a58a04944e59578200d7b0ed02ccb3ade934e9d88efa21454fbb8b53fa40f02';
const DATA_MIN = 31000000, DATA_MAX = 32500000;
const DATA_SOURCES = [
  { url: `${BASE}UVDoc_grid.onnx.data`, credentials: 'same-origin' },
  { url: new URL('../api.php?action=uvdoc_model', self.location.href).href, credentials: 'same-origin' },
  { url: 'https://huggingface.co/fredcallagan/uvdoc-grid-onnx/resolve/main/UVDoc_grid.onnx.data?download=true', credentials: 'omit' },
];

let sessionP = null;

async function sha256Hex(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchData() {
  let last = null;
  for (const src of DATA_SOURCES) {
    try {
      const r = await fetch(src.url, { mode: 'cors', credentials: src.credentials, cache: 'force-cache' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const b = new Uint8Array(await r.arrayBuffer());
      if (b.byteLength < DATA_MIN || b.byteLength > DATA_MAX) throw new Error('taille invalide');
      if ((await sha256Hex(b)) !== DATA_SHA) throw new Error('empreinte SHA-256 invalide');
      return b;
    } catch (e) { last = e; }
  }
  throw new Error('Poids UVDoc indisponibles' + (last ? ' : ' + last.message : ''));
}

function session() {
  if (!sessionP) {
    sessionP = (async () => {
      ort.env.wasm.wasmPaths = {
        mjs: `${BASE}ort-wasm-simd-threaded.js?v=${V}`,
        wasm: `${BASE}ort-wasm-simd-threaded.wasm?v=${V}`,
      };
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      const [m, data] = await Promise.all([fetch(`${BASE}UVDoc_grid.onnx?v=${V}`), fetchData()]);
      if (!m.ok) throw new Error('Modèle UVDoc introuvable (' + m.status + ')');
      const model = new Uint8Array(await m.arrayBuffer());
      return ort.InferenceSession.create(model, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        externalData: [{ path: 'UVDoc_grid.onnx.data', data }],
      });
    })().catch((e) => { sessionP = null; throw e; });
  }
  return sessionP;
}

async function grid({ buf }) {
  const s = await session();
  const t0 = performance.now();
  const d = new Uint8Array(buf), n = IN_W * IN_H;
  const t = new Float32Array(3 * n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    t[i] = d[p] / 255;
    t[n + i] = d[p + 1] / 255;
    t[2 * n + i] = d[p + 2] / 255;
  }
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, IN_H, IN_W]) });
  const o = out[s.outputNames[0]];
  const [, , gh, gw] = o.dims;
  const g = new Float32Array(o.data);
  return { grid: g, gw, gh, ms: Math.round(performance.now() - t0) };
}

self.onmessage = async (e) => {
  const { id, cmd, data } = e.data;
  try {
    let result, transfer = [];
    if (cmd === 'init') { await session(); result = { ok: true }; }
    else if (cmd === 'grid') { result = await grid(data); transfer = [result.grid.buffer]; }
    else throw new Error('Commande inconnue ' + cmd);
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
