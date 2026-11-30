/* FLOWIM Scan - worker neuronal (module ES)
 * DocCornerNet LEAN (scanic-ml, licence MIT) : 4 coins du document + score de présence.
 * Exécuté sur un ONNX Runtime Web minimal (WASM, 1 thread) auto-hébergé dans vendor/docml/.
 * Entrée : image RGBA 224×224 (photo entière redimensionnée, sans conserver le ratio).
 * Sortie : { quad: [[x,y]×4] normalisés 0-1 (TL, TR, BR, BL), score: 0-1, ms }
 */
import * as ort from '../vendor/docml/ort.wasm.min.js';

const V = new URL(self.location.href).searchParams.get('v') || '';
const BASE = new URL('../vendor/docml/', self.location.href).href;
const SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let sessionP = null;

function session() {
  if (!sessionP) {
    sessionP = (async () => {
      ort.env.wasm.wasmPaths = {
        mjs: `${BASE}ort-wasm-simd-threaded.js?v=${V}`,
        wasm: `${BASE}ort-wasm-simd-threaded.wasm?v=${V}`,
      };
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      const r = await fetch(`${BASE}doccornernet_lean.ort?v=${V}`);
      if (!r.ok) throw new Error('Modèle neuronal introuvable (' + r.status + ')');
      const bytes = new Uint8Array(await r.arrayBuffer());
      return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    })().catch((e) => { sessionP = null; throw e; });
  }
  return sessionP;
}

function toTensor(buf) {
  const d = new Uint8Array(buf);
  const t = new Float32Array(SIZE * SIZE * 3);
  for (let p = 0, o = 0; p < d.length; p += 4, o += 3) {
    t[o] = (d[p] / 255 - MEAN[0]) / STD[0];
    t[o + 1] = (d[p + 1] / 255 - MEAN[1]) / STD[1];
    t[o + 2] = (d[p + 2] / 255 - MEAN[2]) / STD[2];
  }
  return t;
}

async function corners({ buf }) {
  const s = await session();
  const t0 = performance.now();
  const input = new ort.Tensor('float32', toTensor(buf), [1, SIZE, SIZE, 3]);
  const out = await s.run({ [s.inputNames[0]]: input });
  let c = null, logit = null;
  for (const k in out) {
    const d = out[k].data;
    if (d.length === 8) c = d;
    else if (d.length === 1) logit = d[0];
  }
  if (!c) return { quad: null, score: 0 };
  return {
    quad: [[c[0], c[1]], [c[2], c[3]], [c[4], c[5]], [c[6], c[7]]],
    score: logit === null ? 0.5 : 1 / (1 + Math.exp(-logit)),
    ms: Math.round(performance.now() - t0),
  };
}

self.onmessage = async (e) => {
  const { id, cmd, data } = e.data;
  try {
    let result;
    if (cmd === 'init') { await session(); result = { ok: true }; }
    else if (cmd === 'corners') result = await corners(data);
    else throw new Error('Commande inconnue ' + cmd);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
