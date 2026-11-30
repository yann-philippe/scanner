/* FLOWIM Scan - orientation neuronale des documents (module ES)
 * PP-LCNet_x1_0_doc_ori (PaddleOCR, Apache-2.0)
 * 4 classes : 0°, 90°, 180°, 270°.
 * Le modèle est chargé à la demande depuis Hugging Face si aucune copie locale
 * vendor/docml/doc_orientation.onnx n'est présente.
 */
import * as ort from '../vendor/docml/ort.wasm.min.js';

const V = new URL(self.location.href).searchParams.get('v') || '';
const BASE = new URL('../vendor/docml/', self.location.href).href;
const SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const LABELS = [0, 90, 180, 270];
const LOCAL_MODEL = `${BASE}doc_orientation.onnx?v=${V}`;
const API_MODEL = new URL('../api.php?action=orientation_model', self.location.href).href;
const REMOTE_MODEL = 'https://huggingface.co/PaddlePaddle/PP-LCNet_x1_0_doc_ori_onnx/resolve/main/inference.onnx?download=true';

let sessionP = null;

async function fetchModel() {
  // 1) copie ONNX locale optionnelle ; 2) proxy/cache du serveur FLOWIM ;
  // 3) téléchargement direct Hugging Face en dernier recours.
  const sources = [
    { url: LOCAL_MODEL, credentials: 'same-origin' },
    { url: API_MODEL, credentials: 'same-origin' },
    { url: REMOTE_MODEL, credentials: 'omit' },
  ];
  let last = null;
  for (const src of sources) {
    try {
      const r = await fetch(src.url, { mode: 'cors', credentials: src.credentials, cache: 'force-cache' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const b = new Uint8Array(await r.arrayBuffer());
      if (b.byteLength < 5_000_000 || b.byteLength > 9_000_000) throw new Error('taille modèle invalide');
      return b;
    } catch (e) { last = e; }
  }
  throw new Error('Modèle d\'orientation indisponible' + (last ? ' : ' + last.message : ''));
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
      return ort.InferenceSession.create(await fetchModel(), {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    })().catch((e) => { sessionP = null; throw e; });
  }
  return sessionP;
}

/** RGBA 224×224 -> tensor RGB NCHW normalisé ImageNet. */
function toTensor(buf) {
  const d = new Uint8Array(buf);
  const plane = SIZE * SIZE;
  const t = new Float32Array(plane * 3);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    t[i] = (d[p] / 255 - MEAN[0]) / STD[0];
    t[plane + i] = (d[p + 1] / 255 - MEAN[1]) / STD[1];
    t[2 * plane + i] = (d[p + 2] / 255 - MEAN[2]) / STD[2];
  }
  return t;
}

function probabilities(a) {
  const v = Array.from(a, Number);
  const sum = v.reduce((s, x) => s + x, 0);
  if (v.every((x) => x >= 0 && x <= 1) && Math.abs(sum - 1) < 0.08) return v;
  const m = Math.max(...v);
  const e = v.map((x) => Math.exp(x - m));
  const z = e.reduce((s, x) => s + x, 0) || 1;
  return e.map((x) => x / z);
}

async function classify({ buf }) {
  const s = await session();
  const t0 = performance.now();
  const input = new ort.Tensor('float32', toTensor(buf), [1, 3, SIZE, SIZE]);
  const out = await s.run({ [s.inputNames[0]]: input });
  let data = null;
  for (const k of s.outputNames) {
    if (out[k] && out[k].data && out[k].data.length >= 4) { data = out[k].data; break; }
  }
  if (!data) throw new Error('Sortie du modèle d\'orientation invalide');
  const probs = probabilities(data).slice(0, 4);
  const order = probs.map((score, i) => ({ i, score })).sort((a, b) => b.score - a.score);
  const best = order[0], second = order[1] || { score: 0 };
  const angle = LABELS[best.i];
  // Le label décrit la rotation du document par rapport à la position normale.
  // Correction à appliquer dans le sens horaire = angle inverse.
  const correction = (360 - angle) % 360;
  return {
    angle,
    correction,
    score: best.score,
    margin: best.score - second.score,
    probabilities: probs,
    ms: Math.round(performance.now() - t0),
  };
}

self.onmessage = async (e) => {
  const { id, cmd, data } = e.data;
  try {
    let result;
    if (cmd === 'init') { await session(); result = { ok: true }; }
    else if (cmd === 'classify') result = await classify(data);
    else throw new Error('Commande inconnue ' + cmd);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
