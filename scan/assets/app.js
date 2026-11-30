/* FLOWIM Scan - application (capture, recadrage, filtres, OCR, PDF, envoi) */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const VERSION = $('meta[name="app-version"]').content;
const CSRF = $('meta[name="csrf"]').content;

const MAX_ORIG = 3000;          // côté max conservé : marge suffisante pour un PDF 2200 px sans saturer la RAM mobile
const DETECT_SIDE = 1200;       // V2.4 : le réseau donne la géométrie globale, 1200 px suffit au raffinement des bords
const PREVIEW_SIDE = 1200;      // aperçu interactif allégé pour Safari/iOS
const QUALITY = { std: 2200, hq: 3000 };
const FULL_QUAD = [[0, 0], [1, 0], [1, 1], [0, 1]];

/* ================================================================ réglages */

const DEFAULTS = { v: 5, pdfSize: 'compact', mode: 'auto', capture: 'live', liveAuto: false, flash: false, neural: true, autoRotate: true, flatten: false, trimBg: true, quality: 'std', lang: 'fra', quick: false, draft: true, autoCleanup: true, ocr: true, dropbox: true, gdrive: true, local: false };
const settings = (() => {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('fscan.settings') || '{}'); } catch (e) { s = {}; }
  if (!s.v || s.v < 2) { s.mode = 'auto'; s.v = 2; } // v1.1 : mode Auto par défaut
  if (s.v < 3) { s.liveAuto = false; s.v = 3; }       // v2.2 : déclenchement manuel par défaut
  if (s.v < 4) { s.flatten = false; s.flash = false; s.v = 4; } // v2.4 : stabilité d'abord, dewarp expérimental opt-in
  if (s.v < 5) { if (typeof s.autoCleanup !== 'boolean') s.autoCleanup = true; s.v = 5; } // v2.4.1 : purge auto des données de travail après sauvegarde
  return { ...DEFAULTS, ...s };
})();
function saveSettings() { try { localStorage.setItem('fscan.settings', JSON.stringify(settings)); } catch (e) { /* ignore */ } }

/* ================================================================== état */

const state = {
  pages: [],        // pages validées du document en cours
  status: null,     // statut serveur
  page: null,       // page en cours d'édition
  isNew: false,     // la page éditée n'est pas encore dans le document
  snapshot: null,   // réglages de la page avant édition (pour annuler)
  cropQuad: null,
  replaceIndex: null,       // >= 0 lorsqu'une reprise doit remplacer une page existante
  replaceOriginal: null,    // page précédente conservée tant que la reprise n'est pas validée
  replaceWasNew: false,
  source: null,     // { id, title } : document serveur rouvert pour modification
  tab: 'scan',      // onglet de l'accueil
};

/* ================================================================ workers */

class WorkerClient {
  constructor(url, opts = undefined) { this.url = url; this.opts = opts; this.w = null; this.seq = 0; this.pending = new Map(); this.onprogress = null; }
  start() {
    if (this.w) return;
    this.w = new Worker(this.url, this.opts);
    this.w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') { if (this.onprogress) this.onprogress(m.p); return; }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
    };
    this.w.onerror = (e) => {
      e.preventDefault();
      const err = new Error(e.message || 'Le module de traitement n\'a pas pu démarrer');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.w.terminate();
      this.w = null;
    };
  }
  terminate() {
    if (!this.w) return;
    const err = new Error('Traitement interrompu');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.w.terminate();
    this.w = null;
  }
  call(cmd, data = {}, transfer = []) {
    this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.w.postMessage({ id, cmd, data }, transfer);
    });
  }
}

const cvw = new WorkerClient(`assets/cv-worker.js?v=${VERSION}`);
// Moteur dédié au suivi temps réel : il ne doit jamais attendre derrière le traitement
// (lourd) des pages déjà capturées, sinon le cadre se fige après 1-2 prises.
const cvLive = new WorkerClient(`assets/cv-worker.js?v=${VERSION}`);
const ocrw = new WorkerClient(`assets/ocr-worker.js?v=${VERSION}`);
const mlw = new WorkerClient(`assets/ml-worker.js?v=${VERSION}`, { type: 'module' });
const oriw = new WorkerClient(`assets/orientation-worker.js?v=${VERSION}`, { type: 'module' });
// UVDoc (aplatissement IA) : chargé uniquement à la demande, libéré en revenant à l'accueil
const uvw = new WorkerClient(`assets/uvdoc-worker.js?v=${VERSION}`, { type: 'module' });
let uvLoaded = false;

/* ---------------------------------------------------------------- réseau neuronal (DocCornerNet) */

const ML_SIZE = 224;
const ml = { state: 'idle', warm: null }; // idle | loading | ready | failed

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('délai dépassé')), ms); })]).finally(() => clearTimeout(t));
}

/** Précharge le modèle (≈3,6 Mo, mis en cache par le service worker). */
function mlWarmup() {
  if (!settings.neural || ml.state === 'ready' || ml.state === 'failed') return Promise.resolve(ml.state === 'ready');
  if (!ml.warm) {
    ml.state = 'loading';
    ml.warm = withTimeout(mlw.call('init'), 45000)
      .then(() => { ml.state = 'ready'; return true; })
      .catch((e) => { console.warn('ML', e); ml.state = 'failed'; return false; });
  }
  return ml.warm;
}

/** Image entière réduite à 224×224 (sans conserver le ratio : entrée du réseau). */
function mlInput(source, sw, sh) {
  const c = makeCanvas(ML_SIZE, ML_SIZE);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(source, 0, 0, sw, sh, 0, 0, ML_SIZE, ML_SIZE);
  return ctx.getImageData(0, 0, ML_SIZE, ML_SIZE);
}

/** 4 coins + score par le réseau, ou null (désactivé, pas prêt, erreur). waitMs : attente du chargement. */
async function mlCorners(img224, waitMs = 0) {
  if (!settings.neural || !img224) return null;
  if (ml.state !== 'ready') {
    if (!waitMs) { mlWarmup(); return null; }
    const ok = await withTimeout(mlWarmup(), waitMs).catch(() => false);
    if (!ok) return null;
  }
  try {
    const r = await withTimeout(mlw.call('corners', { buf: img224.data.buffer }, [img224.data.buffer]), 3000);
    return r && r.quad ? r : null;
  } catch (e) { console.warn('ML', e); return null; }
}

/* ================================================================ UI utils */

let toastTimer = null;
/** Message éphémère ; action facultative { label, fn } (ex. « Annuler »). */
function toast(msg, kind = '', action = null) {
  const t = $('#toast');
  t.textContent = '';
  t.append(el('span', {}, msg));
  if (action) {
    t.append(el('button', { type: 'button', class: 'toast-act', onclick: () => { t.hidden = true; clearTimeout(toastTimer); action.fn(); } }, action.label));
  }
  t.className = 'toast ' + kind + (action ? ' with-act' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, action ? 7000 : (kind === 'error' ? 6000 : 3000));
}

function busy(on, text = '') {
  $('#global-busy').hidden = !on;
  $('#global-busy-text').textContent = text;
}

function show(screen) {
  for (const s of $$('.screen')) s.classList.toggle('active', s.id === 'screen-' + screen);
  if (screen === 'settings') renderSettings();
  if (screen === 'home' && state.tab === 'docs') loadDocs();
  if (screen === 'home' && uvLoaded) { uvw.terminate(); uvLoaded = false; } // libère la RAM du modèle
  window.scrollTo(0, 0);
}

function nextFrame() { return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))); }

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function fmtSize(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' Mo' : Math.max(1, Math.round(b / 1024)) + ' Ko'; }
function fmtDate(iso) { return new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function ymd(d = new Date()) { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function uid() { return crypto.getRandomValues(new Uint32Array(2)).join('-') + '-' + Date.now().toString(36); }

/* ================================================================ géométrie des bords courbes
 * curves[i] = { a, b } pour le côté i (q[i] -> q[i+1]) : flèche parabolique a et terme
 * asymétrique b, en fraction de la longueur de la corde, positif = bombé vers l'extérieur.
 */
const CUB_K = 1 / 0.096225;
function bulge(t) { return [4 * t * (1 - t), t * (1 - t) * (2 * t - 1) * CUB_K]; }
function hasCurves(c) { return Array.isArray(c) && c.some((s) => s && (Math.abs(s.a) > 1e-4 || Math.abs(s.b) > 1e-4)); }
function cleanCurves(c) { return hasCurves(c) ? c.map((s) => ({ a: +(s && s.a || 0), b: +(s && s.b || 0) })) : null; }
function sideFrame(q, i) {
  const a = q[i], b = q[(i + 1) % 4];
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  let nx = dy / L, ny = -dx / L;
  if (((a[0] + b[0]) / 2 - cx) * nx + ((a[1] + b[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
  return { a, dx, dy, L, nx, ny };
}
function sidePoint(q, curves, i, t) {
  const s = sideFrame(q, i), c = curves && curves[i];
  const [b1, b2] = bulge(t);
  const o = c ? (c.a * b1 + c.b * b2) * s.L : 0;
  return [s.a[0] + s.dx * t + s.nx * o, s.a[1] + s.dy * t + s.ny * o];
}
function outlinePts(q, curves, n = 18) {
  const pts = [];
  for (let i = 0; i < 4; i++) for (let k = 0; k < n; k++) pts.push(sidePoint(q, curves, i, k / n));
  return pts;
}

/* ================================================================ API */

async function api(action, { method = 'GET', body = null, params = {} } = {}) {
  const url = 'api.php?' + new URLSearchParams({ action, ...params });
  const opt = { method, headers: { 'X-CSRF-Token': CSRF }, credentials: 'same-origin', cache: 'no-store' };
  if (body) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(body)) fd.append(k, v);
    opt.body = fd;
  }
  const r = await fetch(url, opt);
  if (r.status === 401) { location.reload(); throw new Error('Session expirée'); }
  let j;
  try { j = await r.json(); } catch (e) { throw new Error('Réponse serveur invalide (' + r.status + ')'); }
  if (!r.ok || j.ok === false) throw new Error(j.error || ('Erreur ' + r.status));
  return j;
}

function uploadPdf(blob, fields, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'api.php?action=upload');
    xhr.setRequestHeader('X-CSRF-Token', CSRF);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status === 401) { location.reload(); return; }
      const j = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300 && j && j.ok) resolve(j);
      else reject(new Error((j && j.error) || ('Erreur serveur ' + xhr.status)));
    };
    xhr.onerror = () => reject(new Error('Réseau indisponible'));
    const fd = new FormData();
    fd.append('pdf', blob, 'scan.pdf');
    for (const [k, v] of Object.entries(fields)) {
      if (v instanceof Blob) fd.append(k, v, k + '.jpg'); else fd.append(k, v);
    }
    xhr.send(fd);
  });
}

async function refreshStatus() {
  try { state.status = await api('status'); } catch (e) { state.status = null; }
  return state.status;
}

/* ================================================================ images */

async function decodeBlob(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try { await img.decode(); } catch (e) { URL.revokeObjectURL(url); throw new Error('Image illisible'); }
  return { img, url };
}

function canvasBlob(canvas, type, q) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Encodage impossible'))), type, q));
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** Normalise la photo (orientation EXIF appliquée par le navigateur, taille bornée). */
async function normalizeFile(file) {
  const { img, url } = await decodeBlob(file);
  try {
    const w0 = img.naturalWidth, h0 = img.naturalHeight;
    const s = Math.min(1, MAX_ORIG / Math.max(w0, h0));
    const w = Math.round(w0 * s), h = Math.round(h0 * s);
    const c = makeCanvas(w, h);
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    const blob = await canvasBlob(c, 'image/jpeg', 0.92);
    const ds = Math.min(1, DETECT_SIDE / Math.max(w, h));
    const dw = Math.round(w * ds), dh = Math.round(h * ds);
    const dc = makeCanvas(dw, dh);
    const dctx = dc.getContext('2d', { willReadFrequently: true });
    dctx.drawImage(c, 0, 0, dw, dh);
    const small = dctx.getImageData(0, 0, dw, dh);
    const ml224 = settings.neural ? mlInput(dc, dw, dh) : null;
    const ts = Math.min(1, 260 / Math.max(w, h));
    const tc = makeCanvas(Math.max(1, Math.round(w * ts)), Math.max(1, Math.round(h * ts)));
    tc.getContext('2d').drawImage(c, 0, 0, tc.width, tc.height);
    const thumb = await canvasBlob(tc, 'image/jpeg', 0.78);
    tc.width = tc.height = 0;
    c.width = c.height = 0;
    return { blob, w, h, small, ml224, thumb };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function origData(page) {
  const { img, url } = await decodeBlob(page.orig);
  try {
    const c = makeCanvas(page.ow, page.oh);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, page.ow, page.oh);
    const d = ctx.getImageData(0, 0, page.ow, page.oh);
    c.width = c.height = 0;
    return d;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function detectDocument(small, quiet = false, prior = null, ml224 = null) {
  try {
    const mlr = await mlCorners(ml224, 8000);
    return await cvw.call('detect', { w: small.width, h: small.height, buf: small.data.buffer, prior, ml: mlr }, [small.data.buffer]);
  } catch (e) {
    console.warn(e);
    if (!quiet) toast('Détection automatique indisponible : ' + e.message, 'error');
    return { quad: null, confidence: 0, quality: null };
  }
}

async function detectQuad(small) {
  return (await detectDocument(small)).quad;
}

function suspiciousRender(r) {
  if (!r || !r.buf || !r.w || !r.h || r.w * r.h * 4 !== r.buf.byteLength) return true;
  const d = new Uint8Array(r.buf), step = Math.max(4, Math.floor(d.length / 4096 / 4) * 4);
  let n = 0, sum = 0, sum2 = 0, alpha = 0;
  for (let i = 0; i < d.length; i += step) {
    const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
    sum += v; sum2 += v * v; alpha += d[i + 3]; n++;
  }
  if (!n) return true;
  const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
  return alpha / n < 200 || (mean < 2.5 && sd < 1.2);
}

/* ------------------------------------------------ orientation neuronale
 * L'ancien détecteur morphologique savait assez bien dire « horizontal/vertical »,
 * mais distinguait mal 0° de 180° et 90° de 270°. On utilise maintenant un vrai
 * classifieur de document 4 directions, uniquement au premier rendu de la page.
 * La capture rafale reste donc aussi rapide qu'en 2.4.0.
 */
const ORIENT_SIDE = 520;
const ORIENT_SIZE = 224;
const ori = { state: 'idle', warm: null }; // idle | loading | ready | failed

function oriWarmup() {
  if (!settings.autoRotate || ori.state === 'ready' || ori.state === 'failed') return Promise.resolve(ori.state === 'ready');
  if (!ori.warm) {
    ori.state = 'loading';
    ori.warm = withTimeout(oriw.call('init'), 30000)
      .then(() => { ori.state = 'ready'; return true; })
      .catch((e) => { console.warn('Orientation ML', e); ori.state = 'failed'; return false; });
  }
  return ori.warm;
}

/** Prétraitement PaddleOCR : resize du petit côté à 256, crop central 224×224. */
function orientationInput(r) {
  const src = makeCanvas(r.w, r.h);
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.buf), r.w, r.h), 0, 0);
  const scale = 256 / Math.max(1, Math.min(r.w, r.h));
  const sw = Math.max(256, Math.round(r.w * scale));
  const sh = Math.max(256, Math.round(r.h * scale));
  const tmp = makeCanvas(sw, sh);
  const tctx = tmp.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(src, 0, 0, sw, sh);
  const out = makeCanvas(ORIENT_SIZE, ORIENT_SIZE);
  const octx = out.getContext('2d', { willReadFrequently: true });
  const sx = Math.max(0, Math.floor((sw - ORIENT_SIZE) / 2));
  const sy = Math.max(0, Math.floor((sh - ORIENT_SIZE) / 2));
  octx.drawImage(tmp, sx, sy, ORIENT_SIZE, ORIENT_SIZE, 0, 0, ORIENT_SIZE, ORIENT_SIZE);
  const d = octx.getImageData(0, 0, ORIENT_SIZE, ORIENT_SIZE);
  src.width = src.height = tmp.width = tmp.height = out.width = out.height = 0;
  return d;
}

/**
 * Oriente la page une seule fois. En cas de modèle absent ou de score ambigu,
 * on NE tourne PAS : mieux vaut laisser une page à corriger qu'inventer un 90/180°.
 */
async function neuralOrientPage(page, curves, { waitMs = 1800 } = {}) {
  if (!page.autoOrient) return;
  let didRender = false;
  try {
    // Ne jamais sacrifier la réactivité de l'édition au premier téléchargement du modèle.
    // Si le modèle n'est pas encore prêt, on laisse autoOrient=true : l'aperçu/export suivant
    // réessaiera automatiquement. L'export final, lui, précharge le modèle avant les rendus.
    let ok = ori.state === 'ready';
    if (!ok) {
      const warm = oriWarmup();
      if (waitMs <= 0) return;
      ok = await withTimeout(warm, waitMs).catch(() => false);
      if (!ok) {
        if (ori.state === 'failed') page.autoOrient = false;
        return;
      }
    }

    const base = { key: page.id + ':ori', quad: page.quad, curves, grid: page.grid || null, rot: page.rot, mode: 'color', intensity: 0, maxSide: ORIENT_SIDE, autoOrient: false, trim: settings.trimBg !== false };
    let r = await cvw.call('process', base);
    if (r.needBuf) {
      const d = await origData(page);
      r = await cvw.call('process', { ...base, w: d.width, h: d.height, buf: d.data.buffer }, [d.data.buffer]);
    }
    didRender = true;
    if (suspiciousRender(r)) { page.autoOrient = false; return; }
    const input = orientationInput(r);
    const o = await withTimeout(oriw.call('classify', { buf: input.data.buffer }, [input.data.buffer]), 12000);

    // PaddleOCR prédit l'orientation 0/90/180/270 du document. Son propre pipeline
    // corrige 90° par une rotation antihoraire et 270° par une rotation horaire :
    // notre worker renvoie donc directement la rotation horaire inverse à appliquer.
    if (o && o.score >= 0.62 && o.margin >= 0.12 && [0, 90, 180, 270].includes(o.correction)) {
      page.rot = (page.rot + o.correction) % 360;
      page.orientationInfo = { angle: o.angle, correction: o.correction, score: o.score, margin: o.margin, ms: o.ms };
    } else {
      // Une couverture, une photo ou une page presque vide peut être ambiguë : ne pas inventer
      // une rotation. Le bouton manuel reste disponible pour ces rares cas.
      page.orientationInfo = o ? { angle: o.angle, correction: 0, score: o.score, margin: o.margin, uncertain: true } : null;
    }
    page.autoOrient = false;
  } catch (e) {
    console.warn('Orientation automatique indisponible', e);
    if (ori.state === 'failed') page.autoOrient = false;
  } finally {
    if (didRender) await cvw.call('clear').catch(() => {});
  }
}

async function runProcess(page, maxSide) {
  const doRun = async (curves) => {
    const base = { key: page.id, quad: page.quad, curves, grid: page.grid || null, lines: !page.grid && !!page.lines, rot: page.rot, mode: page.mode, intensity: page.intensity, maxSide, autoOrient: false, trim: settings.trimBg !== false };
    let r = await cvw.call('process', base);
    if (r.needBuf) {
      const d = await origData(page);
      r = await cvw.call('process', { ...base, w: d.width, h: d.height, buf: d.data.buffer }, [d.data.buffer]);
    }
    return r;
  };
  const curves = cleanCurves(page.curves);
  await neuralOrientPage(page, curves);
  let r = await doRun(curves);
  // Filet de sécurité supplémentaire : une grille non linéaire ne doit jamais produire
  // une page noire. Dans ce cas on retombe automatiquement sur l'homographie 4 coins.
  if ((curves || page.grid) && suspiciousRender(r)) {
    await cvw.call('clear').catch(() => {});
    page.curves = null; page.autoCurves = null; page.grid = null;
    r = await doRun(null);
  }
  if (page.lines && !page.grid) page.linesFound = r.lines || 0;
  return r;
}

function drawResult(canvas, r) {
  canvas.width = r.w;
  canvas.height = r.h;
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.buf), r.w, r.h), 0, 0);
}

/** Rendu pleine résolution de la page + vignette. */
async function finalizePage(page) {
  const r = await runProcess(page, QUALITY[settings.quality] || QUALITY.std);
  const c = makeCanvas(r.w, r.h);
  drawResult(c, r);
  page.out = page.mode === 'bw' ? await canvasBlob(c, 'image/png') : await canvasBlob(c, 'image/jpeg', 0.85);
  page.outW = r.w; page.outH = r.h; page.outMode = page.mode;
  page.rendered = snapKey(snap(page));
  const ts = 260 / Math.max(r.w, r.h);
  const tc = makeCanvas(Math.round(r.w * ts), Math.round(r.h * ts));
  const tctx = tc.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(c, 0, 0, tc.width, tc.height);
  page.thumb = await canvasBlob(tc, 'image/jpeg', 0.8);
  c.width = c.height = 0;
  // Le cache OpenCV peut conserver plusieurs dizaines de Mo (base + normalisations).
  // Après un rendu final on préfère libérer cette RAM ; les aperçus interactifs gardent leur cache.
  await cvw.call('clear').catch(() => {});
}

/* ================================================================ brouillon (IndexedDB) */

const Draft = {
  db: null,
  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open('fscan', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pages', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return this.db;
  },
  async tx(fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('pages', 'readwrite');
      const st = t.objectStore('pages');
      const out = fn(st);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  async save() {
    if (!settings.draft) return;
    try {
      await this.tx((st) => {
        st.clear();
        state.pages.forEach((p, i) => st.put({
          id: p.id, idx: i, orig: p.orig, ow: p.ow, oh: p.oh, quad: p.quad, autoQuad: p.autoQuad, curves: p.curves || null, autoCurves: p.autoCurves || null, grid: p.grid || null, lines: !!p.lines, rot: p.rot, autoOrient: !!p.autoOrient, orientationInfo: p.orientationInfo || null,
          mode: p.mode, intensity: p.intensity, rendered: p.rendered || null, out: p.out, outW: p.outW, outH: p.outH, outMode: p.outMode, thumb: p.thumb,
        }));
      });
    } catch (e) { console.warn('brouillon', e); }
  },
  async putPage(p, idx) {
    if (!settings.draft) return;
    try {
      await this.tx((st) => st.put({
        id: p.id, idx, orig: p.orig, ow: p.ow, oh: p.oh, quad: p.quad, autoQuad: p.autoQuad, curves: p.curves || null, autoCurves: p.autoCurves || null, grid: p.grid || null, lines: !!p.lines, rot: p.rot, autoOrient: !!p.autoOrient, orientationInfo: p.orientationInfo || null,
        mode: p.mode, intensity: p.intensity, rendered: p.rendered || null, out: p.out, outW: p.outW, outH: p.outH, outMode: p.outMode, thumb: p.thumb,
      }));
    } catch (e) { console.warn('brouillon page', e); }
  },
  async load() {
    try {
      const all = await this.tx((st) => st.getAll());
      return (all || []).sort((a, b) => a.idx - b.idx).map((p) => ({
        ...p,
        // Brouillons antérieurs à 2.4.2 : si aucune décision d'orientation n'était persistée,
        // une page non rendue sera analysée par le nouveau classifieur au prochain rendu.
        autoOrient: typeof p.autoOrient === 'boolean' ? p.autoOrient : (!!settings.autoRotate && !p.rendered),
      }));
    } catch (e) { return []; }
  },
  async clear() { try { await this.tx((st) => st.clear()); } catch (e) { /* ignore */ } },
};

/**
 * Libère les données lourdes du document en cours sans toucher au cache statique
 * de l'application (OpenCV, DocCornerNet, Tesseract, CSS/JS). Les gros blobs de
 * photos/rendus sont dans state + IndexedDB ; une fois les références supprimées,
 * le navigateur peut réellement récupérer l'espace.
 */
async function clearWorkingData({ render = true } = {}) {
  // URLs blob créées pour les vignettes / crop.
  for (const v of thumbUrls.values()) {
    try { URL.revokeObjectURL(v.url); } catch (e) { /* ignore */ }
  }
  thumbUrls.clear();
  if (crop && crop.url) {
    try { URL.revokeObjectURL(crop.url); } catch (e) { /* ignore */ }
    crop.url = null;
  }

  // Supprime les blobs persistés puis toutes les références mémoire.
  await Draft.clear();
  state.pages = [];
  state.page = null;
  state.snapshot = null;
  state.cropQuad = null;
  state.replaceIndex = null;
  state.replaceOriginal = null;
  state.replaceWasNew = false;
  state.source = null;
  saveSource();

  // Les workers peuvent garder des dizaines de Mo de heap/WASM après un gros lot.
  // Les terminer libère la RAM ; ils seront recréés à la prochaine utilisation.
  cvw.terminate();
  cvLive.terminate();
  ocrw.terminate();
  mlw.terminate();
  oriw.terminate();
  ml.state = 'idle';
  ml.warm = null;
  ori.state = 'idle';
  ori.warm = null;

  // Réinitialise les inputs fichier afin qu'ils ne gardent pas de File/Blob vivant.
  const cam = $('#in-camera'), imp = $('#in-import');
  if (cam) cam.value = '';
  if (imp) imp.value = '';

  if (render) renderHome();
}

async function storageEstimateText() {
  if (!navigator.storage || !navigator.storage.estimate) return '';
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return `Stockage du site : ${fmtSize(usage)}${quota ? ` / ${fmtSize(quota)}` : ''}`;
  } catch (e) { return ''; }
}

/* ================================================================ accueil */

const thumbUrls = new Map();
function thumbUrl(p) {
  if (!p.thumb) return '';
  const cur = thumbUrls.get(p.id);
  if (cur && cur.blob === p.thumb) return cur.url;
  if (cur) URL.revokeObjectURL(cur.url);
  const url = URL.createObjectURL(p.thumb);
  thumbUrls.set(p.id, { blob: p.thumb, url });
  return url;
}

function setTab(tab) {
  if (sel.on && sel.tab !== tab) exitSelect();
  state.tab = tab;
  for (const b of $$('.tabs [data-tab]')) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  $('#pane-scan').hidden = tab !== 'scan';
  $('#pane-docs').hidden = tab !== 'docs';
  if (tab === 'docs') loadDocs();
}

function renderHome() {
  const box = $('#pages');
  box.textContent = '';
  const n = state.pages.length;
  $('#empty').hidden = n > 0;
  $('#empty-docs').hidden = n > 0 || !histDocs.length;
  $('#btn-finish').disabled = n === 0;
  $('#page-count').hidden = n === 0;
  $('#page-count').textContent = n;
  $('#tab-scan-n').hidden = n === 0;
  $('#tab-scan-n').textContent = n;
  $('#scan-select').hidden = n === 0 || sel.on;
  $('#scan-info').textContent = n === 0 ? '' : (state.source ? `Modification de « ${state.source.title} »` : (n > 1 ? `${n} pages · appui long pour déplacer` : '1 page'));
  if (sel.on && sel.tab === 'scan') for (const id of [...sel.ids]) if (!state.pages.some((p) => p.id === id)) sel.ids.delete(id);
  state.pages.forEach((p, i) => {
    const tile = el('div', { class: 'tile' + (sel.on && sel.tab === 'scan' && sel.ids.has(p.id) ? ' selected' : ''), 'data-id': p.id, role: 'button', tabindex: '0', 'aria-label': 'Page ' + (i + 1) },
      el('div', { class: 'thumb' }, el('img', { src: thumbUrl(p), alt: '', draggable: 'false' })),
      el('span', { class: 'num' }, i + 1),
      el('span', { class: 'selmark', 'aria-hidden': 'true' }, icon('check')));
    box.append(tile);
  });
  box.classList.toggle('selecting', sel.on && sel.tab === 'scan');
  for (const [id, v] of thumbUrls) {
    if (!state.pages.some((p) => p.id === id)) { URL.revokeObjectURL(v.url); thumbUrls.delete(id); }
  }
  if (sel.on) renderSelBar();
}

/* ================================================================ sélection multiple */

const sel = { on: false, tab: null, ids: new Set() };

function selKeys() { return sel.tab === 'docs' ? visibleDocs().map((d) => d.id) : state.pages.map((p) => p.id); }

function enterSelect(tab, firstId = null) {
  sel.on = true; sel.tab = tab; sel.ids = new Set(firstId ? [firstId] : []);
  $('#bar-main').hidden = true;
  $('#bar-sel').hidden = false;
  $('#docs-select').hidden = true;
  if (tab === 'scan') renderHome(); else renderDocs();
  renderSelBar();
}

function exitSelect() {
  if (!sel.on) return;
  const tab = sel.tab;
  sel.on = false; sel.tab = null; sel.ids.clear();
  $('#bar-main').hidden = false;
  $('#bar-sel').hidden = true;
  $('#docs-select').hidden = false;
  if (tab === 'scan') renderHome(); else renderDocs();
}

/** Met à jour l'état visuel sans reconstruire la liste (glissé de sélection). */
function setSelected(ids) {
  sel.ids = new Set(ids);
  const box = sel.tab === 'docs' ? $('#hist-list') : $('#pages');
  for (const e of box.querySelectorAll('[data-id]')) e.classList.toggle('selected', sel.ids.has(e.dataset.id));
  renderSelBar();
}

function toggleSelected(id) {
  const s = new Set(sel.ids);
  if (s.has(id)) s.delete(id); else s.add(id);
  setSelected(s);
}

function renderSelBar() {
  const n = sel.ids.size, total = selKeys().length;
  const noun = sel.tab === 'docs' ? 'document' : 'page';
  $('#sel-count').textContent = n ? `${n} ${noun}${n > 1 ? 's' : ''}` : `Touchez ou glissez →`;
  $('#sel-all').textContent = n === total && total ? 'Aucun' : 'Tout';
  const box = $('#sel-actions');
  box.textContent = '';
  const act = (ic, label, fn, cls = '') => el('button', { class: 'tool ' + cls, disabled: !n, onclick: fn }, icon(ic), el('span', {}, label));
  if (sel.tab === 'scan') {
    box.append(
      act('rotate', 'Pivoter', () => bulkRotate()),
      act('filter', 'Filtre', () => bulkMode()),
      act('curve', 'Aplatir', () => bulkFlatten()),
      act('trash', 'Supprimer', () => bulkDeletePages(), 'danger'));
  } else {
    box.append(
      act('merge', n > 1 ? 'Assembler' : 'Modifier', () => openDocsInScan(selectedDocs())),
      act('trash', 'Supprimer', () => bulkDeleteDocs(), 'danger'));
  }
}

function selectedPages() { return state.pages.filter((p) => sel.ids.has(p.id)); }

async function bulkRotate() {
  const list = selectedPages();
  try {
    for (let i = 0; i < list.length; i++) {
      busy(true, `Rotation ${i + 1}/${list.length}...`);
      list[i].rot = (list[i].rot + 90) % 360;
      list[i].autoOrient = false;
      await finalizePage(list[i]);
    }
  } catch (e) { toast('Erreur : ' + e.message, 'error'); }
  busy(false);
  renderHome();
  Draft.save();
}

/**
 * v2.5.4 : aplatissement IA des pages sélectionnées. Le modèle est chargé une seule fois pour tout
 * le lot, libéré avant les rendus finaux (un seul moteur ONNX à la fois sur iPhone).
 */
async function bulkFlatten() {
  const list = selectedPages().filter((p) => !p.grid && !p.lines);
  if (!list.length) { toast('Pages déjà aplaties.'); return; }
  let done = 0;
  const noText = [];
  // 1) redressement des lignes de texte (rapide, sans modèle)
  try {
    for (let k = 0; k < list.length; k++) {
      busy(true, `Aplatissement ${k + 1}/${list.length}...`);
      list[k].lines = true;
      list[k].linesFound = undefined;
      await finalizePage(list[k]);
      if (list[k].linesFound === 0) { list[k].lines = false; noText.push(list[k]); } else done++;
    }
  } catch (e) { toast('Erreur : ' + e.message, 'error'); }
  // 2) pages sans texte : UVDoc (modèle chargé une fois pour le lot)
  if (noText.length) {
    const ok = [];
    try {
      for (let k = 0; k < noText.length; k++) {
        if (await aiFlattenPage(noText[k], { keep: true, label: `Aplatissement IA ${k + 1}/${noText.length}...` })) ok.push(noText[k]);
        else break;
      }
    } finally {
      uvw.terminate();
      uvLoaded = false;
    }
    try {
      for (let k = 0; k < ok.length; k++) {
        busy(true, `Rendu ${k + 1}/${ok.length}...`);
        await finalizePage(ok[k]);
        done++;
      }
    } catch (e) { toast('Erreur : ' + e.message, 'error'); }
  }
  busy(false);
  renderHome();
  Draft.save();
  if (done) toast(`${done} page${done > 1 ? 's' : ''} aplatie${done > 1 ? 's' : ''}.`);
}

async function bulkMode() {
  const modes = [['auto', 'Auto (magique)'], ['color', 'Couleur'], ['gray', 'Gris'], ['bw', 'N&B'], ['original', 'Original']];
  const i = await sheet({ title: `Filtre pour ${sel.ids.size} page${sel.ids.size > 1 ? 's' : ''}`, items: modes.map(([, l]) => ({ label: l })) });
  if (i === null) return;
  const list = selectedPages();
  try {
    for (let k = 0; k < list.length; k++) {
      busy(true, `Filtre ${k + 1}/${list.length}...`);
      list[k].mode = modes[i][0];
      await finalizePage(list[k]);
    }
  } catch (e) { toast('Erreur : ' + e.message, 'error'); }
  busy(false);
  renderHome();
  Draft.save();
}

/** Supprime des pages avec possibilité d'annuler. */
function removePages(ids) {
  const removed = [];
  state.pages.forEach((p, i) => { if (ids.has(p.id)) removed.push([i, p]); });
  if (!removed.length) return;
  state.pages = state.pages.filter((p) => !ids.has(p.id));
  renderHome();
  Draft.save();
  const n = removed.length;
  toast(`${n} page${n > 1 ? 's' : ''} supprimée${n > 1 ? 's' : ''}`, '', {
    label: 'Annuler',
    fn: () => {
      for (const [i, p] of removed) state.pages.splice(Math.min(i, state.pages.length), 0, p);
      renderHome();
      Draft.save();
    },
  });
}

function bulkDeletePages() {
  const ids = new Set(sel.ids);
  const all = ids.size === state.pages.length;
  removePages(ids);
  if (all || !state.pages.length) exitSelect(); else setSelected([]);
}

/* ================================================================ gestes (appui long, glisser, sélection) */

/**
 * Gestes tactiles type Photos iOS sur une liste :
 * - toucher : action / bascule de sélection
 * - appui long : soulève l'élément (ou le bloc sélectionné) pour le déplacer ; relâché sans bouger = sélection
 * - en mode sélection, glissé horizontal : sélection en série (puis on peut descendre/monter)
 */
function attachGestures(box, opt) {
  const LP = 360, SLOP = 9;
  let g = null, suppress = false, raf = 0;
  const scroller = opt.scroller;

  box.addEventListener('contextmenu', (e) => e.preventDefault());
  box.addEventListener('touchmove', (e) => { if (g && (g.mode === 'drag' || g.mode === 'paint')) e.preventDefault(); }, { passive: false });
  box.addEventListener('click', (e) => {
    const item = e.target.closest('[data-id]');
    if (suppress) { suppress = false; e.preventDefault(); e.stopPropagation(); return; }
    if (!item || !box.contains(item)) return;
    if (e.target.closest('a,button')) return;
    if (sel.on && sel.tab === opt.tab) {
      if (e.shiftKey && opt.lastTap) {
        const keys = selKeys(), a = keys.indexOf(opt.lastTap), b = keys.indexOf(item.dataset.id);
        if (a >= 0 && b >= 0) { const s = new Set(sel.ids); for (let i = Math.min(a, b); i <= Math.max(a, b); i++) s.add(keys[i]); setSelected(s); return; }
      }
      opt.lastTap = item.dataset.id;
      toggleSelected(item.dataset.id);
    } else opt.onTap(item.dataset.id);
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { const it = e.target.closest('[data-id]'); if (it) { e.preventDefault(); it.click(); } }
  });

  box.addEventListener('pointerdown', (e) => {
    if (g || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const item = e.target.closest('[data-id]');
    if (!item || !box.contains(item) || e.target.closest('a,button')) return;
    g = { pid: e.pointerId, item, key: item.dataset.id, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, mode: 'pending', type: e.pointerType, moved: false };
    if (e.pointerType !== 'mouse') g.timer = setTimeout(onLong, LP);
  });
  window.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.pid) return;
    g.x = e.clientX; g.y = e.clientY;
    const dx = g.x - g.x0, dy = g.y - g.y0;
    if (g.mode === 'pending') {
      if (Math.hypot(dx, dy) < SLOP) return;
      clearTimeout(g.timer);
      const selecting = sel.on && sel.tab === opt.tab;
      if (g.type === 'mouse') {
        if (selecting) startPaint();
        else if (opt.canDrag()) startDrag();
        else { g = null; return; }
      } else if (selecting && Math.abs(dx) > Math.abs(dy) * 1.2) startPaint();
      else { g = null; return; } // défilement natif
    }
    if (Math.hypot(dx, dy) >= SLOP) g.moved = true;
    if (g.mode === 'drag') moveDrag();
    else if (g.mode === 'paint') movePaint();
  }, { passive: true });
  const end = (e) => {
    if (!g || e.pointerId !== g.pid) return;
    clearTimeout(g.timer);
    const cur = g;
    if (cur.mode === 'drag') { finishDrag(e.type === 'pointercancel'); holdSuppress(); if (!cur.moved && e.type !== 'pointercancel' && !(sel.on && sel.tab === opt.tab)) enterSelect(opt.tab, cur.key); }
    else if (cur.mode === 'paint') { holdSuppress(); }
    else if (cur.mode === 'long') { holdSuppress(); }
    g = null;
    cancelAnimationFrame(raf); raf = 0;
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);

  function holdSuppress() { suppress = true; setTimeout(() => { suppress = false; }, 450); }

  function onLong() {
    if (!g || g.mode !== 'pending') return;
    if (opt.canDrag()) startDrag();
    else {
      // listes non réordonnables : l'appui long entre en sélection
      g.mode = 'long';
      if (!(sel.on && sel.tab === opt.tab)) enterSelect(opt.tab, g.key); else toggleSelected(g.key);
    }
  }

  function autoScroll() {
    if (!g || (g.mode !== 'drag' && g.mode !== 'paint')) { raf = 0; return; }
    const r = scroller.getBoundingClientRect(), edge = 70;
    let v = 0;
    if (g.y < r.top + edge) v = -Math.ceil((r.top + edge - g.y) / 5);
    else if (g.y > r.bottom - edge) v = Math.ceil((g.y - (r.bottom - edge)) / 5);
    if (v) {
      const before = scroller.scrollTop;
      scroller.scrollTop += Math.max(-24, Math.min(24, v));
      if (scroller.scrollTop !== before) { if (g.mode === 'drag') moveDrag(); else movePaint(); }
    }
    raf = requestAnimationFrame(autoScroll);
  }

  /* ---------- glisser-déposer */
  function startDrag() {
    const selecting = sel.on && sel.tab === opt.tab;
    const ids = selecting && sel.ids.has(g.key) ? selKeys().filter((k) => sel.ids.has(k)) : [g.key];
    g.mode = 'drag'; g.ids = ids;
    const rect = g.item.getBoundingClientRect();
    g.offX = g.x - rect.left; g.offY = g.y - rect.top;
    const ghost = g.item.cloneNode(true);
    ghost.classList.add('ghost');
    ghost.classList.remove('selected');
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    if (ids.length > 1) ghost.append(el('b', { class: 'ghost-n' }, ids.length));
    document.body.append(ghost);
    g.ghost = ghost;
    const ph = el('div', { class: 'tile placeholder' });
    ph.style.height = rect.height + 'px';
    box.insertBefore(ph, g.item);
    g.ph = ph;
    flip(() => { for (const id of ids) { const it = box.querySelector(`[data-id="${CSS.escape(id)}"]`); if (it) it.classList.add('lifted'); } });
    box.classList.add('dragging');
    placeGhost();
    if (!raf) raf = requestAnimationFrame(autoScroll);
  }
  function placeGhost() { g.ghost.style.transform = `translate(${g.x - g.offX}px, ${g.y - g.offY}px) scale(1.06)`; }
  function moveDrag() {
    placeGhost();
    const items = [...box.children].filter((c) => c !== g.ph && !c.classList.contains('lifted'));
    let target = null, after = false;
    for (const it of items) {
      const r = it.getBoundingClientRect();
      if (g.x >= r.left && g.x <= r.right && g.y >= r.top && g.y <= r.bottom) { target = it; after = g.x > r.left + r.width / 2; break; }
    }
    if (!target && items.length) {
      const last = items[items.length - 1].getBoundingClientRect();
      if (g.y > last.bottom || (g.y > last.top && g.x > last.right)) { target = items[items.length - 1]; after = true; }
    }
    if (!target) return;
    const ref = after ? target.nextSibling : target;
    if (ref === g.ph || (after && target.nextSibling === g.ph) || (!after && target.previousSibling === g.ph)) return;
    flip(() => box.insertBefore(g.ph, ref));
  }
  function finishDrag(cancel) {
    const { ghost, ph, ids } = g;
    box.classList.remove('dragging');
    let order = null;
    if (!cancel) {
      order = [];
      for (const c of box.children) {
        if (c === ph) order.push(...ids);
        else if (c.dataset.id && !c.classList.contains('lifted')) order.push(c.dataset.id);
      }
    }
    const r = ph.getBoundingClientRect();
    ghost.style.transition = 'transform .16s ease';
    ghost.style.transform = `translate(${r.left}px, ${r.top}px) scale(1)`;
    setTimeout(() => { ghost.remove(); opt.onReorder(order); }, 160);
  }
  function flip(mutate) {
    const els = [...box.children].filter((c) => !c.classList.contains('lifted'));
    const r0 = new Map(els.map((e) => [e, e.getBoundingClientRect()]));
    mutate();
    for (const e of els) {
      if (!e.isConnected || e.classList.contains('lifted')) continue;
      const a = r0.get(e), b = e.getBoundingClientRect();
      const dx = a.left - b.left, dy = a.top - b.top;
      if (!dx && !dy) continue;
      e.style.transition = 'none';
      e.style.transform = `translate(${dx}px, ${dy}px)`;
      void e.offsetWidth;
      e.style.transition = 'transform .18s ease';
      e.style.transform = '';
    }
  }

  /* ---------- sélection glissée */
  function startPaint() {
    g.mode = 'paint';
    g.base = new Set(sel.ids);
    g.target = !g.base.has(g.key);
    const keys = selKeys();
    g.anchor = keys.indexOf(g.key);
    g.cur = g.anchor;
    applyPaint();
    if (!raf) raf = requestAnimationFrame(autoScroll);
  }
  function movePaint() {
    const hit = document.elementFromPoint(g.x, g.y);
    const it = hit && hit.closest('[data-id]');
    if (it && box.contains(it)) {
      const i = selKeys().indexOf(it.dataset.id);
      if (i >= 0 && i !== g.cur) { g.cur = i; applyPaint(); }
    }
  }
  function applyPaint() {
    const keys = selKeys(), s = new Set(g.base);
    for (let i = Math.min(g.anchor, g.cur); i <= Math.max(g.anchor, g.cur); i++) { if (g.target) s.add(keys[i]); else s.delete(keys[i]); }
    setSelected(s);
  }
}

/* ================================================================ capture */

function newPage(n) {
  return {
    id: uid(), orig: n.blob, ow: n.w, oh: n.h, quad: FULL_QUAD, autoQuad: null, curves: null, autoCurves: null, rot: 0, autoOrient: settings.autoRotate,
    mode: settings.mode, intensity: 50, detectInfo: null, out: null, outW: 0, outH: 0, outMode: null, thumb: n.thumb || null,
  };
}

/** Courbure automatique volontairement très conservatrice.
 * Une homographie à 4 coins suffit aux documents plans, même très en perspective.
 * Le dewarp non linéaire n'est appliqué automatiquement que si l'utilisateur a activé
 * l'option expérimentale ET si plusieurs indices de courbure sont forts.
 */
function safeAutoCurves(det) {
  if (!settings.flatten || !det || !det.quad || !det.curves || !det.quality) return null;
  if ((det.confidence || 0) < 0.62 || (det.quality.support || 0) < 0.52) return null;
  const c = cleanCurves(det.curves);
  if (!c) return null;
  const mags = c.map((x) => Math.max(Math.abs(x.a || 0), Math.abs(x.b || 0) * 0.7));
  const strong = mags.filter((v) => v >= 0.028).length;
  if (Math.max(...mags) < 0.035 || strong < 2) return null;
  // Une estimation extravagante est presque toujours un bord de table / ombre pris pour la feuille.
  if (c.some((x) => Math.abs(x.a || 0) > 0.11 || Math.abs(x.b || 0) > 0.14)) return null;
  return c;
}

/** Applique le résultat de détection à une page (coins + courbure éventuelle). */
function applyDetection(p, det, fallbackQuad = null) {
  p.autoQuad = det.quad || fallbackQuad;
  p.autoCurves = det.quad ? safeAutoCurves(det) : null;
  if (det.quality) p.detectInfo = { confidence: det.confidence || 0, quality: det.quality };
  p.quad = p.autoQuad || FULL_QUAD;
  p.curves = settings.flatten ? p.autoCurves : null;
}

async function onCamera(file, intent = { mode: 'new' }) {
  busy(true, 'Analyse de la photo...');
  try {
    const n = await normalizeFile(file);
    const p = newPage(n);
    applyDetection(p, await detectDocument(n.small, false, null, n.ml224));
    if (intent && intent.mode === 'retake') {
      state.replaceIndex = Number.isInteger(intent.index) ? intent.index : -1;
      state.replaceOriginal = intent.original || null;
      state.replaceWasNew = !!intent.wasNew;
    } else {
      clearReplacement();
    }
    busy(false);
    const conf = p.detectInfo ? p.detectInfo.confidence : 0;
    const reliable = !!p.autoQuad && conf >= 0.46;
    if (p.autoQuad && !reliable) toast('Recadrage automatique incertain : vérifiez les 4 coins.');
    if (settings.quick && reliable) openAdjust(p, true);
    else openCrop(p, true);
  } catch (e) {
    busy(false);
    toast(e.message, 'error');
  }
}

function isPdf(f) { return f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''); }

async function onImport(files) {
  const list = [...files];
  let done = 0;
  for (let k = 0; k < list.length; k++) {
    const f = list[k];
    busy(true, `Import ${k + 1}/${list.length}...`);
    try {
      if (isPdf(f)) {
        const pages = await pagesFromPdf(await f.arrayBuffer(), (i, n) => busy(true, `Import ${k + 1}/${list.length} : page ${i}/${n}...`));
        state.pages.push(...pages);
        done += pages.length;
        continue;
      }
      const n = await normalizeFile(f);
      const p = newPage(n);
      const tsmall = cloneImageData(n.small);
      applyDetection(p, await detectDocument(n.small, false, null, n.ml224));
      // V2.4 : rendu HD différé. En import multiple, encoder chaque page immédiatement
      // doublait le travail et la mémoire sans bénéfice pour l'utilisateur.
      p.thumb = p.thumb || n.thumb;
      await quickThumb(p, tsmall);
      state.pages.push(p);
      done++;
    } catch (e) {
      toast(`${f.name} : ${e.message}`, 'error');
    }
  }
  busy(false);
  renderHome();
  Draft.save();
  if (done) toast(`${done} page${done > 1 ? 's' : ''} ajoutée${done > 1 ? 's' : ''}. Touchez une page pour l'ajuster.`);
}

/**
 * V2.4.3 : vignette recadrée ET traitée dès la prise de vue / l'import, calculée sur l'image
 * de détection (≈1200 px, pas la photo HD) : quelques dizaines de ms, sans toucher au rendu final.
 */
function cloneImageData(d) {
  return new ImageData(new Uint8ClampedArray(d.data), d.width, d.height);
}

async function quickThumb(page, small) {
  if (!small || !small.data || !small.data.buffer.byteLength) return;
  try {
    const r = await cvw.call('thumb', {
      w: small.width, h: small.height, buf: small.data.buffer, quad: page.quad || FULL_QUAD, curves: null,
      rot: page.rot, mode: page.mode, intensity: page.intensity, maxSide: 400, trim: settings.trimBg !== false,
    }, [small.data.buffer]);
    if (suspiciousRender(r)) return;
    const c = makeCanvas(r.w, r.h);
    drawResult(c, r);
    page.thumb = await thumbFrom(c, r.w, r.h);
    c.width = c.height = 0;
  } catch (e) { console.warn('vignette', e); }
}

/* ---------------------------------------------------------------- PDF -> pages */

async function thumbFrom(canvasOrImg, w, h) {
  const ts = 260 / Math.max(w, h);
  const tc = makeCanvas(Math.max(1, Math.round(w * ts)), Math.max(1, Math.round(h * ts)));
  const tctx = tc.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(canvasOrImg, 0, 0, tc.width, tc.height);
  return canvasBlob(tc, 'image/jpeg', 0.8);
}

/** Pages déjà traitées (issues d'un PDF) : conservées telles quelles, modifiables ensuite. */
async function pagesFromPdf(buffer, onProgress) {
  const { extractPdfImages } = await import(`./pdfreader.js?v=${VERSION}`);
  const imgs = await extractPdfImages(buffer);
  const out = [];
  for (let i = 0; i < imgs.length; i++) {
    if (onProgress) onProgress(i + 1, imgs.length);
    const im = imgs[i];
    let blob, w, h, bw = im.kind === 'bw';
    if (im.kind === 'jpeg') {
      const { img, url } = await decodeBlob(im.blob);
      try {
        w = img.naturalWidth; h = img.naturalHeight;
        if (Math.max(w, h) > MAX_ORIG) {
          const n = await normalizeFile(im.blob);
          blob = n.blob; w = n.w; h = n.h;
        } else blob = im.blob;
      } finally { URL.revokeObjectURL(url); }
    } else {
      const c = makeCanvas(im.w, im.h);
      c.getContext('2d').putImageData(new ImageData(im.rgba, im.w, im.h), 0, 0);
      blob = await canvasBlob(c, bw ? 'image/png' : 'image/jpeg', 0.92);
      w = im.w; h = im.h;
      c.width = c.height = 0;
    }
    const p = newPage({ blob, w, h });
    p.autoOrient = false;
    p.mode = bw ? 'bw' : 'original';
    p.out = blob; p.outW = w; p.outH = h; p.outMode = bw ? 'bw' : 'original';
    const { img, url } = await decodeBlob(blob);
    try { p.thumb = await thumbFrom(img, w, h); } finally { URL.revokeObjectURL(url); }
    out.push(p);
  }
  return out;
}

let cameraIntent = { mode: 'new' };

function triggerCamera(intent = { mode: 'new' }) {
  cameraIntent = intent || { mode: 'new' };
  const i = $('#in-camera');
  i.value = '';
  i.click();
}

function clearReplacement() {
  state.replaceIndex = null;
  state.replaceOriginal = null;
  state.replaceWasNew = false;
}

function retakeCurrentPage() {
  if (!state.page) return;
  const index = state.isNew ? -1 : state.pages.indexOf(state.page);
  cameraIntent = { mode: 'retake', original: state.page, wasNew: state.isNew, index };
  triggerCamera(cameraIntent);
}


/* ================================================================ scanner en rafale */

const live = {
  stream: null, track: null, running: false, detecting: false, lastDetect: 0,
  quad: null, rawQuad: null, history: [], jitter: 1, stableSince: 0, misses: 0,
  quality: null, frame: null, ready: false, hint: 'Visez le document',
  armed: true, lastSig: null, sig: null, lastCapture: 0, capturing: false,
  queue: [], processing: false, count: 0, torch: false,
};

function shoot() {
  if (settings.capture === 'native' || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) triggerCamera();
  else openLive();
}

async function openLive() {
  show('live');
  const video = $('#live-video');
  $('#live-hint').textContent = 'Ouverture de la caméra...';
  try {
    live.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560, max: 3072 }, height: { ideal: 1920, max: 2304 } },
    });
  } catch (e) {
    show('home');
    toast('Caméra en direct indisponible (' + (e.name || e.message) + '). Appareil photo iOS utilisé.', 'error');
    triggerCamera();
    return;
  }
  live.track = live.stream.getVideoTracks()[0];
  video.srcObject = live.stream;
  try { await video.play(); } catch (e) { /* autoplay muet : ok */ }
  await new Promise((r) => (video.readyState >= 2 ? r() : video.addEventListener('loadeddata', r, { once: true })));
  $('#live-res').textContent = `${video.videoWidth}×${video.videoHeight}`;
  let caps = {};
  try { caps = live.track.getCapabilities ? live.track.getCapabilities() : {}; } catch (e) { caps = {}; }
  live.torchCap = !!caps.torch;
  $('#live-torch').hidden = !live.torchCap;
  syncFlashBtn();
  mlWarmup();
  cvLive.call('init').catch(() => {});
  // Mise au point / exposition continues quand le navigateur l'expose
  const adv = {};
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
  if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) adv.exposureMode = 'continuous';
  if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) adv.whiteBalanceMode = 'continuous';
  if (Object.keys(adv).length) live.track.applyConstraints({ advanced: [adv] }).catch(() => {});
  live.count = 0;
  live.quad = live.rawQuad = null;
  live.curves = null;
  live.history = []; live.jitter = 1; live.quality = null; live.frame = null; live.ready = false; live.hint = 'Visez le document';
  live.stableSince = 0;
  live.armed = true;
  live.lastSig = null;
  updateLiveCounter();
  syncLiveAuto();
  live.running = true;
  requestAnimationFrame(liveTick);
}

function stopLive() {
  live.running = false;
  if (live.stream) for (const t of live.stream.getTracks()) t.stop();
  live.stream = live.track = null;
  $('#live-video').srcObject = null;
}

async function closeLive() {
  stopLive();
  cvLive.terminate(); // libère la mémoire du moteur temps réel
  if (live.processing || live.queue.length) {
    busy(true, 'Finalisation des pages...');
    while (live.processing || live.queue.length) await new Promise((r) => setTimeout(r, 150));
    busy(false);
  }
  renderHome();
  show('home');
  // La rafale est terminée : on peut charger tranquillement le petit modèle d'orientation
  // sans concurrencer le viseur/capture. Cela évite le délai au premier rendu de page.
  if (settings.autoRotate) setTimeout(() => oriWarmup(), 80);
}

function syncLiveAuto() {
  const b = $('#live-auto');
  b.classList.toggle('on', settings.liveAuto);
  b.setAttribute('aria-pressed', settings.liveAuto ? 'true' : 'false');
  b.textContent = settings.liveAuto ? 'Auto' : 'Manuel';
}

function updateLiveCounter() {
  const n = live.count;
  $('#live-count').hidden = n === 0;
  $('#live-count').textContent = n;
}

/** Signature 16×16 en niveaux de gris : sert à détecter un changement de page. */
function frameSig(ctx, w, h) {
  const t = makeCanvas(16, 16);
  const tctx = t.getContext('2d', { willReadFrequently: true });
  tctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, 16, 16);
  const d = tctx.getImageData(0, 0, 16, 16).data;
  const out = new Uint8Array(256);
  for (let i = 0; i < 256; i++) out[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  return out;
}

function sigDiff(a, b) {
  if (!a || !b) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

function quadDist(a, b) {
  if (!a || !b) return 1;
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}


function medianNumber(a) {
  if (!a.length) return 0;
  const b = [...a].sort((x, y) => x - y);
  const m = b.length >> 1;
  return b.length & 1 ? b[m] : (b[m - 1] + b[m]) / 2;
}

function medianQuad(history) {
  if (!history.length) return null;
  return [0, 1, 2, 3].map((i) => [
    medianNumber(history.map((q) => q[i][0])),
    medianNumber(history.map((q) => q[i][1])),
  ]);
}

function quadJitter(history, center) {
  if (!center || history.length < 2) return 1;
  let sum = 0;
  for (const q of history) sum += quadDist(q, center);
  return sum / history.length;
}

/** V2 : transforme les métriques CV en consigne utilisateur et en gate d'auto-capture. */
function liveQualityGate(q, quality, jitter, frame = null) {
  if (!q || !quality) {
    if (frame && frame.mean < 45) return { ok: false, hint: 'Ajoutez de la lumière', score: 0 };
    return { ok: false, hint: 'Cadrez tout le document', score: 0 };
  }
  if (quality.area < 0.16) return { ok: false, hint: 'Rapprochez-vous du document', score: 0.15 };
  if (quality.area > 0.975 || quality.margin < 0.004) return { ok: false, hint: quality.cut ? `Bord ${quality.cut} coupé : reculez` : 'Éloignez-vous : un bord est coupé', score: 0.18 };
  if (quality.brightness < 48 || quality.exposure < 0.28) return { ok: false, hint: 'Ajoutez de la lumière', score: 0.25 };
  if (quality.sharpness < 0.20 && quality.area > 0.7) return { ok: false, hint: 'Image floue : reculez un peu (mise au point)', score: 0.35 };
  if (quality.sharpness < 0.20 || jitter > 0.016) return { ok: false, hint: 'Stabilisez le téléphone', score: 0.35 };
  if (quality.perspective < 0.34) return { ok: false, hint: 'Placez le téléphone plus face au document', score: 0.42 };
  if (quality.confidence < 0.40) return { ok: false, hint: 'Cadrez mieux les quatre bords', score: 0.48 };
  if (quality.glare > 0.05) return { ok: false, hint: 'Reflet sur la page : inclinez un peu le téléphone', score: 0.5 };
  const score = Math.max(0, Math.min(1,
    quality.confidence * 0.46 + quality.sharpness * 0.20 + quality.perspective * 0.16 +
    Math.min(1, quality.area / 0.55) * 0.10 + Math.max(0, 1 - jitter / 0.02) * 0.08));
  const curvedHint = quality.curved > 0.02 && settings.flatten ? 'Page courbe : elle sera aplatie' : null;
  return { ok: score >= 0.56, hint: score >= 0.72 ? (curvedHint || 'Prêt') : 'Ne bougez plus…', score };
}

const detectCanvas = makeCanvas(1, 1);

function liveTick() {
  if (!live.running) return;
  const video = $('#live-video');
  const now = performance.now();
  // iOS met parfois la vidéo en pause (lampe, changement d'exposition) : on relance
  if (video.paused && video.srcObject && now - (live.lastPlay || 0) > 800) { live.lastPlay = now; video.play().catch(() => {}); }
  if (!live.detecting && !live.capturing && video.readyState >= 2 && now - live.lastDetect > 190) {
    live.detecting = true;
    live.lastDetect = now;
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = 512 / Math.max(vw, vh);
    const w = Math.round(vw * s), h = Math.round(vh * s);
    detectCanvas.width = w; detectCanvas.height = h;
    const ctx = detectCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const sig = frameSig(ctx, w, h);
    const m224 = settings.neural && ml.state === 'ready' ? mlInput(detectCanvas, w, h) : null;
    mlCorners(m224)
      .then((mlr) => withTimeout(cvLive.call('detect', { w, h, buf: img.data.buffer, fast: true, ml: mlr }, [img.data.buffer]), 5000)
        .catch((e) => { if (/délai/.test(e.message)) cvLive.terminate(); throw e; })) // chien de garde : moteur relancé
      .then((r) => onLiveDetection(r, sig))
      .catch(() => onLiveDetection({ quad: null, quality: null, confidence: 0 }, sig))
      .finally(() => { live.detecting = false; });
  }
  drawLiveOverlay();
  requestAnimationFrame(liveTick);
}

function onLiveDetection(result, sig) {
  if (!live.running) return;
  const q = result && result.quad;
  const quality = result && result.quality;
  live.sig = sig;
  live.frame = result && result.frame ? result.frame : live.frame;
  const now = performance.now();

  if (q) {
    live.misses = 0;
    live.rawQuad = q;
    live.history.push(q.map((p) => [...p]));
    if (live.history.length > 8) live.history.shift();
    const med = medianQuad(live.history);
    live.jitter = quadJitter(live.history, med);

    // Filtre temporel : médiane sur 8 images + zone morte (le cadre ne bouge pas
    // tant que le téléphone reste stable) + lissage progressif, saut direct si la page change.
    const d = live.quad ? quadDist(med, live.quad) : 1;
    if (d > 0.11) live.quad = med;
    else if (d > 0.005) {
      const k = d > 0.03 ? 0.5 : 0.2;
      live.quad = live.quad.map((p, i) => [p[0] * (1 - k) + med[i][0] * k, p[1] * (1 - k) + med[i][1] * k]);
    }
    live.quality = quality || null;
  } else if (++live.misses > 2) {
    live.quad = live.rawQuad = null;
    live.curves = null;
    live.history = [];
    live.jitter = 1;
    live.quality = null;
    live.ready = false;
    live.stableSince = 0;
  }

  // Réarmement : la scène a changé depuis la dernière capture (page tournée).
  if (!live.armed && (sigDiff(sig, live.lastSig) > 16 || (!q && live.misses > 3))) {
    live.armed = true;
    live.stableSince = 0;
  }

  const gate = liveQualityGate(live.quad, live.quality, live.jitter, live.frame);
  live.ready = !!(live.armed && gate.ok);
  live.hint = settings.liveAuto ? (!live.armed ? 'Page suivante…' : gate.hint) : (gate.ok ? 'Appuyez pour capturer' : gate.hint);

  if (live.ready) {
    if (!live.stableSince) live.stableSince = now;
  } else live.stableSince = 0;

  const stableMs = live.stableSince ? now - live.stableSince : 0;
  if (settings.liveAuto && live.armed && live.ready && stableMs > 850 && now - live.lastCapture > 1350 && !live.capturing) liveCapture();
  $('#live-hint').textContent = live.hint;
  $('#live-hint').dataset.state = live.ready ? 'ready' : (live.quad ? 'warn' : 'idle');
}

function drawLiveOverlay() {
  const cvs = $('#live-overlay');
  const video = $('#live-video');
  const stage = $('#live-stage');
  const dpr = window.devicePixelRatio || 1;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  if (cvs.width !== Math.round(sw * dpr) || cvs.height !== Math.round(sh * dpr)) { cvs.width = Math.round(sw * dpr); cvs.height = Math.round(sh * dpr); }
  const ctx = cvs.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, sw, sh);
  const vw = video.videoWidth, vh = video.videoHeight;
  const ring = $('#live-ring');
  const stableMs = live.quad && live.stableSince ? performance.now() - live.stableSince : 0;
  const prog = settings.liveAuto && live.ready ? Math.min(1, stableMs / 850) : 0;
  ring.style.strokeDashoffset = String(276.5 * (1 - prog));
  if (!vw || !live.quad) return;
  const sc = Math.min(sw / vw, sh / vh), ox = (sw - vw * sc) / 2, oy = (sh - vh * sc) / 2;
  const pts = live.quad.map(([x, y]) => [ox + x * vw * sc, oy + y * vh * sc]);
  const ok = settings.liveAuto ? live.ready : !!(live.quality && liveQualityGate(live.quad, live.quality, live.jitter, live.frame).ok);
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = ok ? 'rgba(62, 207, 142, 0.22)' : (live.quad ? 'rgba(255, 183, 77, 0.18)' : 'rgba(91, 140, 255, 0.18)');
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = ok ? '#3ecf8e' : (live.quad ? '#ffb74d' : '#5b8cff');
  ctx.stroke();
  for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill(); }
}

async function setTorch(on) {
  if (!live.track || !live.torchCap) return false;
  try { await live.track.applyConstraints({ advanced: [{ torch: on }] }); return true; } catch (e) { return false; }
}

function syncFlashBtn() {
  const b = $('#live-torch');
  b.classList.toggle('on', !!settings.flash);
  b.setAttribute('aria-pressed', settings.flash ? 'true' : 'false');
  b.title = settings.flash ? 'Flash à la prise de vue : activé' : 'Flash à la prise de vue : désactivé';
}

/* ---------- retour de prise de vue : son + coche */
let audioCtx = null;
function shutterSound() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t = audioCtx.currentTime, sr = audioCtx.sampleRate;

    // V2.4.2 : obturateur court, doux et plus « premium ».
    // Un petit impact grave donne la sensation mécanique ; deux snaps très courts
    // apportent le clic sans le bruit blanc agressif de l'ancienne version.
    const thump = audioCtx.createOscillator();
    const tg = audioCtx.createGain();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(185, t);
    thump.frequency.exponentialRampToValueAtTime(115, t + 0.028);
    tg.gain.setValueAtTime(0.0001, t);
    tg.gain.exponentialRampToValueAtTime(0.11, t + 0.003);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.034);
    thump.connect(tg); tg.connect(audioCtx.destination);
    thump.start(t); thump.stop(t + 0.04);

    const snap = (at, freq, gain, dur) => {
      const n = Math.max(1, Math.round(sr * dur));
      const buf = audioCtx.createBuffer(1, n, sr);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) {
        const env = Math.pow(1 - i / n, 5);
        d[i] = (Math.random() * 2 - 1) * env;
      }
      const src = audioCtx.createBufferSource(); src.buffer = buf;
      const hp = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 520;
      const bp = audioCtx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 1.4;
      const g = audioCtx.createGain(); g.gain.value = gain;
      src.connect(hp); hp.connect(bp); bp.connect(g); g.connect(audioCtx.destination);
      src.start(t + at);
    };
    snap(0.004, 1500, 0.17, 0.020);
    snap(0.052, 920, 0.095, 0.026);
    try { if (navigator.vibrate) navigator.vibrate(7); } catch (_) { /* ignore */ }
  } catch (e) { /* audio indisponible */ }
}

function captureConfirm(n, thumbCanvas) {
  const ok = $('#live-ok');
  $('#live-ok-n').textContent = 'Page ' + n;
  ok.hidden = false;
  ok.classList.remove('go'); void ok.offsetWidth; ok.classList.add('go');
  clearTimeout(captureConfirm.t);
  captureConfirm.t = setTimeout(() => { ok.hidden = true; }, 900);
  if (thumbCanvas) {
    const img = $('#live-thumb-img');
    img.src = thumbCanvas.toDataURL('image/jpeg', 0.7);
    img.hidden = false;
    const th = $('#live-thumb');
    th.classList.remove('pop'); void th.offsetWidth; th.classList.add('pop');
  }
}

/** Netteté rapide (énergie du laplacien) sur une vignette 320 px du flux. */
const sharpCanvas = makeCanvas(1, 1);
function frameSharpness(video) {
  const vw = video.videoWidth, vh = video.videoHeight, s = 320 / Math.max(vw, vh);
  const w = Math.round(vw * s), h = Math.round(vh * s);
  sharpCanvas.width = w; sharpCanvas.height = h;
  const ctx = sharpCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  let sum = 0, n = 0;
  for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
    const i = (y * w + x) * 4;
    const v = 4 * d[i + 1] - d[i - 3] - d[i + 5] - d[i - w * 4 + 1] - d[i + w * 4 + 1];
    sum += v * v; n++;
  }
  return n ? sum / n : 0;
}

/** Rafale très courte : garde la meilleure frame sans bloquer la prise suivante. */
async function grabSharpest(video, w, h, ms) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  let best = -1;
  const t0 = performance.now();
  do {
    const sc = frameSharpness(video);
    if (sc > best * 1.03) { best = sc; ctx.drawImage(video, 0, 0, w, h); }
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
  } while (performance.now() - t0 < ms);
  return c;
}

function canvasQuickStats(c) {
  const t = makeCanvas(32, 32), x = t.getContext('2d', { willReadFrequently: true });
  x.drawImage(c, 0, 0, 32, 32);
  const d = x.getImageData(0, 0, 32, 32).data;
  let sum = 0, sum2 = 0;
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; sum += v; sum2 += v * v; }
  t.width = t.height = 0;
  const n = 1024, mean = sum / n;
  return { mean, sd: Math.sqrt(Math.max(0, sum2 / n - mean * mean)) };
}

/** Safari/iOS peut ponctuellement livrer une frame noire lors d'un changement de lampe/exposition. */
async function ensureValidCapture(video, c, w, h) {
  const st = canvasQuickStats(c);
  const expected = live.frame && Number.isFinite(live.frame.mean) ? live.frame.mean : 40;
  if ((st.mean < 3 || (st.mean < 7 && st.sd < 2)) && expected > 15) {
    c.width = c.height = 0;
    await new Promise((r) => setTimeout(r, 100));
    const retry = makeCanvas(w, h);
    retry.getContext('2d').drawImage(video, 0, 0, w, h);
    const rs = canvasQuickStats(retry);
    if (rs.mean < 3 && expected > 15) { retry.width = retry.height = 0; throw new Error('Frame caméra noire, reprenez la photo'); }
    return retry;
  }
  return c;
}

async function liveCapture() {
  if (live.capturing || !live.running) return;
  live.capturing = true;
  const video = $('#live-video');
  const fl = $('#live-flash');
  const shutter = $('#live-shutter');
  shutterSound(); // dans le geste utilisateur : autorisé par iOS
  shutter.classList.add('busy');
  // Flash : lampe allumée seulement le temps de la prise (l'exposition s'adapte ~0,5 s)
  let lit = false;
  if (settings.flash && live.torchCap) {
    lit = await setTorch(true);
    if (lit) await new Promise((r) => setTimeout(r, 280));
  }
  try {
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.min(1, MAX_ORIG / Math.max(vw, vh));
    const w = Math.round(vw * s), h = Math.round(vh * s);
    let c = await grabSharpest(video, w, h, lit ? 160 : 190);
    c = await ensureValidCapture(video, c, w, h);
    if (lit) { setTorch(false); lit = false; }
    fl.hidden = false;
    fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
    setTimeout(() => { fl.hidden = true; }, 350);
    const tc = makeCanvas(Math.round(w * 144 / Math.max(w, h)), Math.round(h * 144 / Math.max(w, h)));
    tc.getContext('2d').drawImage(c, 0, 0, tc.width, tc.height);
    captureConfirm(live.count + 1, tc);
    const thumb = await canvasBlob(tc, 'image/jpeg', 0.76);
    const blob = await canvasBlob(c, 'image/jpeg', 0.90);
    const ds = Math.min(1, DETECT_SIDE / Math.max(w, h));
    const dc = makeCanvas(Math.round(w * ds), Math.round(h * ds));
    const dctx = dc.getContext('2d', { willReadFrequently: true });
    dctx.drawImage(c, 0, 0, dc.width, dc.height);
    const small = dctx.getImageData(0, 0, dc.width, dc.height);
    const ml224 = settings.neural ? mlInput(dc, dc.width, dc.height) : null;
    c.width = c.height = 0;
    const page = newPage({ blob, w, h, thumb });
    page.liveQuad = live.quad ? live.quad.map((p) => [...p]) : null;
    page.liveCurves = live.curves ? live.curves.map((c) => ({ ...c })) : null;
    page.detectInfo = live.quality ? { confidence: live.quality.confidence || 0, quality: { ...live.quality } } : null;
    live.lastSig = live.sig;
    live.armed = false;
    live.lastCapture = performance.now();
    live.stableSince = 0; live.history = []; live.jitter = 1; live.ready = false;
    live.count++;
    updateLiveCounter();
    live.queue.push({ page, small, ml224 });
    setTimeout(processLiveQueue, 60);
  } catch (e) {
    toast('Capture impossible : ' + e.message, 'error');
  } finally {
    if (lit) setTorch(false);
    shutter.classList.remove('busy');
    live.capturing = false;
  }
}

async function processLiveQueue() {
  if (live.processing) return;
  // Ne lançons pas l'analyse lourde exactement pendant une nouvelle prise : sur mobile
  // cela provoquait contention CPU/RAM, viseur saccadé et parfois des canvas noirs.
  if (live.running && performance.now() - live.lastCapture < 420) {
    setTimeout(processLiveQueue, 180);
    return;
  }
  live.processing = true;
  while (live.queue.length) {
    const { page, small, ml224 } = live.queue.shift();
    const tsmall = cloneImageData(small);
    try {
      applyDetection(page, await detectDocument(small, true, page.liveQuad, ml224), page.liveQuad);
      await quickThumb(page, tsmall);
      // V2.4 : PAS de rendu HD pendant la rafale. Le JPEG original et une petite vignette
      // suffisent ; le rendu final sera calculé à l'édition ou à l'export.
      state.pages.push(page);
      $('#live-thumb-img').src = thumbUrl(page);
      $('#live-thumb-img').hidden = false;
      if (Draft.putPage) Draft.putPage(page, state.pages.length - 1); else Draft.save();
    } catch (e) {
      // La photo reste récupérable même si la détection échoue : crop plein cadre / contour live.
      page.quad = page.liveQuad || FULL_QUAD;
      page.autoQuad = page.liveQuad || null;
      page.curves = page.autoCurves = null;
      await quickThumb(page, tsmall);
      state.pages.push(page);
      if (Draft.putPage) Draft.putPage(page, state.pages.length - 1); else Draft.save();
      toast('Détection incertaine : page conservée à vérifier.', 'error');
    }
    // Rend la main au navigateur entre deux pages : crucial sur iPhone.
    await new Promise((r) => setTimeout(r, 30));
  }
  live.processing = false;
}

function initLiveEvents() {
  $('#live-shutter').onclick = () => liveCapture();
  // Toucher l'image : relance la mise au point quand le navigateur le permet
  $('#live-stage').addEventListener('click', (e) => {
    if (!live.track || !live.track.getCapabilities) return;
    let caps = {};
    try { caps = live.track.getCapabilities(); } catch (err) { return; }
    const r = e.currentTarget.getBoundingClientRect();
    const adv = {};
    if (caps.pointsOfInterest !== undefined || 'pointsOfInterest' in caps) adv.pointsOfInterest = [{ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }];
    if (Array.isArray(caps.focusMode)) adv.focusMode = caps.focusMode.includes('single-shot') ? 'single-shot' : (caps.focusMode.includes('continuous') ? 'continuous' : undefined);
    if (!adv.focusMode) delete adv.focusMode;
    if (Object.keys(adv).length) live.track.applyConstraints({ advanced: [adv] }).then(() => {
      if (adv.focusMode === 'single-shot' && caps.focusMode.includes('continuous')) setTimeout(() => live.track && live.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}), 1200);
    }).catch(() => {});
  });
  $('#live-done').onclick = closeLive;
  $('#live-thumb').onclick = closeLive;
  $('#live-close').onclick = closeLive;
  $('#live-auto').onclick = () => { settings.liveAuto = !settings.liveAuto; saveSettings(); syncLiveAuto(); };
  $('#live-native').onclick = async () => { await closeLive(); triggerCamera(); };
  $('#live-torch').onclick = () => { settings.flash = !settings.flash; saveSettings(); syncFlashBtn(); toast(settings.flash ? 'Flash à la prise de vue activé' : 'Flash désactivé'); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && live.running) closeLive();
  });
}

/* ================================================================ recadrage */

const crop = { scale: 1, dispW: 0, dispH: 0, active: -1, url: null, lastMid: -1, lastMidT: 0 };

function openCrop(page, isNew) {
  state.page = page;
  state.isNew = isNew;
  state.cropQuad = page.quad.map((p) => [...p]);
  state.cropCurves = page.curves ? page.curves.map((c) => ({ ...c })) : null;
  if (!isNew && !state.snapshot) state.snapshot = snap(page);
  const img = $('#crop-img');
  if (crop.url) URL.revokeObjectURL(crop.url);
  crop.url = URL.createObjectURL(page.orig);
  img.onload = () => layoutCrop();
  img.src = crop.url;
  show('crop');
}

function layoutCrop() {
  const stage = $('#crop-stage');
  const img = $('#crop-img');
  const svg = $('#crop-svg');
  const p = state.page;
  if (!p) return;
  const pad = 26;
  const sw = stage.clientWidth - pad * 2, sh = stage.clientHeight - pad * 2;
  crop.scale = Math.min(sw / p.ow, sh / p.oh);
  crop.dispW = Math.round(p.ow * crop.scale);
  crop.dispH = Math.round(p.oh * crop.scale);
  const left = Math.round((stage.clientWidth - crop.dispW) / 2), top = Math.round((stage.clientHeight - crop.dispH) / 2);
  for (const e of [img, svg]) {
    e.style.left = left + 'px'; e.style.top = top + 'px';
    e.style.width = crop.dispW + 'px'; e.style.height = crop.dispH + 'px';
  }
  svg.setAttribute('viewBox', `0 0 ${crop.dispW} ${crop.dispH}`);
  drawCrop();
}

function cropDispQuad() { return state.cropQuad.map(([x, y]) => [x * crop.dispW, y * crop.dispH]); }

/** 0-3 : coins ; 4-7 : milieux des côtés (courbure). */
function cropHandles() {
  const q = cropDispQuad();
  return [...q, ...[0, 1, 2, 3].map((i) => sidePoint(q, state.cropCurves, i, 0.5))];
}

function drawCrop() {
  const q = cropDispQuad();
  $('#crop-poly').setAttribute('points', outlinePts(q, state.cropCurves, 24).map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' '));
  const g = $('#crop-handles');
  if (g.childElementCount !== 8) {
    g.textContent = '';
    for (let i = 0; i < 8; i++) {
      const h = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      h.classList.add('handle');
      if (i >= 4) h.classList.add('mid');
      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      hit.setAttribute('r', i < 4 ? '26' : '20'); hit.classList.add('hit');
      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('r', i < 4 ? '11' : '7'); dot.classList.add('dot');
      h.append(hit, dot);
      g.append(h);
    }
  }
  const hs = cropHandles();
  [...g.children].forEach((h, i) => {
    h.setAttribute('transform', `translate(${hs[i][0]},${hs[i][1]})`);
    h.classList.toggle('active', i === crop.active);
    h.classList.toggle('bent', i >= 4 && !!(state.cropCurves && state.cropCurves[i - 4] && (state.cropCurves[i - 4].a || state.cropCurves[i - 4].b)));
  });
  $('#crop-straight').hidden = !hasCurves(state.cropCurves);
}

function cropPoint(e) {
  const r = $('#crop-svg').getBoundingClientRect();
  return [(e.clientX - r.left), (e.clientY - r.top)];
}

function drawLoupe(pt) {
  const L = $('#loupe');
  const img = $('#crop-img');
  const size = L.width;
  const zoom = 2.6;
  const srcSize = size / (crop.scale * zoom);
  const cx = pt[0] / crop.scale, cy = pt[1] / crop.scale;
  const ctx = L.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, cx - srcSize / 2, cy - srcSize / 2, srcSize, srcSize, 0, 0, size, size);
  ctx.strokeStyle = '#5b8cff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(size / 2, size / 2 - 16); ctx.lineTo(size / 2, size / 2 + 16);
  ctx.moveTo(size / 2 - 16, size / 2); ctx.lineTo(size / 2 + 16, size / 2);
  ctx.stroke();
  const svgR = $('#crop-svg').getBoundingClientRect();
  const stR = $('#crop-stage').getBoundingClientRect();
  const fx = svgR.left - stR.left + pt[0], fy = svgR.top - stR.top + pt[1];
  let lx = fx - size / 2, ly = fy - size - 48;
  if (ly < 6) ly = fy + 48;
  lx = Math.max(6, Math.min(stR.width - size - 6, lx));
  L.style.left = lx + 'px';
  L.style.top = ly + 'px';
  L.hidden = false;
}

function setCropCurve(i, a, b) {
  const c = state.cropCurves ? state.cropCurves.map((x) => ({ ...x })) : [0, 1, 2, 3].map(() => ({ a: 0, b: 0 }));
  c[i] = { a, b };
  state.cropCurves = hasCurves(c) ? c : null;
}

function initCropEvents() {
  const svg = $('#crop-svg');
  svg.addEventListener('pointerdown', (e) => {
    const pt = cropPoint(e);
    let best = -1, bd = 56;
    cropHandles().forEach(([x, y], i) => {
      const d = Math.hypot(x - pt[0], y - pt[1]) + (i >= 4 ? 8 : 0); // priorité aux coins
      if (d < bd) { bd = d; best = i; }
    });
    if (best < 0) return;
    e.preventDefault();
    if (best >= 4) {
      const now = performance.now();
      if (crop.lastMid === best && now - crop.lastMidT < 320) { // double-tap : bord droit
        setCropCurve(best - 4, 0, 0);
        crop.lastMid = -1;
        drawCrop();
        return;
      }
      crop.lastMid = best; crop.lastMidT = now;
    }
    crop.active = best;
    const h = cropHandles()[best];
    crop.grab = [h[0] - pt[0], h[1] - pt[1]];
    svg.setPointerCapture(e.pointerId);
    drawCrop();
    drawLoupe(h);
  });
  svg.addEventListener('pointermove', (e) => {
    if (crop.active < 0) return;
    const pt = cropPoint(e);
    const x = Math.max(0, Math.min(crop.dispW, pt[0] + crop.grab[0]));
    const y = Math.max(0, Math.min(crop.dispH, pt[1] + crop.grab[1]));
    if (crop.active < 4) {
      state.cropQuad[crop.active] = [x / crop.dispW, y / crop.dispH];
    } else {
      const i = crop.active - 4;
      const sf = sideFrame(cropDispQuad(), i);
      const mx = sf.a[0] + sf.dx / 2, my = sf.a[1] + sf.dy / 2;
      let a = ((x - mx) * sf.nx + (y - my) * sf.ny) / sf.L;
      a = Math.max(-0.25, Math.min(0.25, a));
      if (Math.abs(a) < 0.004) a = 0;
      const old = state.cropCurves && state.cropCurves[i];
      setCropCurve(i, a, a === 0 ? 0 : (old ? old.b : 0));
    }
    drawCrop();
    drawLoupe(cropHandles()[crop.active]);
  });
  const end = () => { crop.active = -1; $('#loupe').hidden = true; drawCrop(); };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => { if ($('#screen-crop').classList.contains('active')) layoutCrop(); });

  $('#crop-auto').onclick = () => {
    if (!state.page.autoQuad) { toast('Aucun contour détecté : ajustez les coins à la main.'); return; }
    state.cropQuad = state.page.autoQuad.map((p) => [...p]);
    state.cropCurves = state.page.autoCurves ? state.page.autoCurves.map((c) => ({ ...c })) : null;
    drawCrop();
  };
  $('#crop-full').onclick = () => { state.cropQuad = FULL_QUAD.map((p) => [...p]); state.cropCurves = null; drawCrop(); };
  $('#crop-straight').onclick = () => { state.cropCurves = null; drawCrop(); };
  $('#crop-ok').onclick = () => {
    const q0 = state.cropQuad;
    const q = orderQuad(q0);
    const area = polyArea(q.map(([x, y]) => [x * state.page.ow, y * state.page.oh]));
    if (area < state.page.ow * state.page.oh * 0.02) { toast('Zone trop petite.', 'error'); return; }
    state.page.quad = q;
    state.page.grid = null; // nouveau cadrage : l'aplatissement IA est à refaire
    // coins réordonnés (croisement) : la courbure n'a plus de sens
    state.page.curves = q.every((p, i) => p === q0[i]) ? cleanCurves(state.cropCurves) : null;
    openAdjust(state.page, state.isNew, true);
  };
  $('#crop-cancel').onclick = () => {
    if (state.replaceOriginal) { cancelReplacement(); return; }
    if (state.isNew) { state.page = null; show('home'); }
    else openAdjust(state.page, false, true);
  };
}

function orderQuad(pts) {
  const bySum = [...pts].sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]));
  const byDiff = [...pts].sort((a, b) => (a[0] - a[1]) - (b[0] - b[1]));
  const q = [bySum[0], byDiff[3], bySum[3], byDiff[0]];
  return new Set(q.map(String)).size === 4 ? q : pts;
}

function polyArea(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) { const a = q[i], b = q[(i + 1) % q.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}

/* ================================================================ réglage page */

/* ================================================================ aplatissement IA (UVDoc) */

const UV_W = 496, UV_H = 720;

/**
 * 1) pré-redressement par homographie des 4 coins (+6 % de marge) vers 496 × 720 ;
 * 2) UVDoc prédit une grille 45 × 31 dans cette image ;
 * 3) composition des deux transformations (grille exprimée dans la photo d'origine),
 *    recalage du pourtour sur les bords détectés, puis un seul rééchantillonnage pleine résolution.
 */
async function aiFlattenPage(page, { keep = false, label = 'Aplatissement IA...' } = {}) {
  const firstLoad = !uvLoaded;
  busy(true, firstLoad ? 'Chargement du modèle IA...' : label);
  try {
    if (firstLoad) {
      // iOS limite l'espace mémoire réservé aux moteurs WASM : un seul moteur ONNX à la fois.
      // Les autres (coins, orientation, OCR, suivi live) sont libérés et se relanceront d'eux-mêmes.
      releaseSideEngines();
      await withTimeout(uvw.call('init'), 180000);
      uvLoaded = true;
      busy(true, label);
    }
    const { img, url } = await decodeBlob(page.orig);
    let d;
    try {
      const s = Math.min(1, 2000 / Math.max(page.ow, page.oh));
      const w = Math.round(page.ow * s), h = Math.round(page.oh * s);
      const c = makeCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      d = ctx.getImageData(0, 0, w, h);
      c.width = c.height = 0;
    } finally { URL.revokeObjectURL(url); }
    const full = page.quad.every((p, i) => Math.abs(p[0] - FULL_QUAD[i][0]) < 0.01 && Math.abs(p[1] - FULL_QUAD[i][1]) < 0.01);
    const pw = await cvw.call('prewarp', { w: d.width, h: d.height, buf: d.data.buffer, quad: page.quad, outW: UV_W, outH: UV_H, margin: full ? 1 : 1.06 }, [d.data.buffer]);
    const r = await withTimeout(uvw.call('grid', { buf: pw.buf }, [pw.buf]), 60000);
    const M = pw.M, g = r.grid, nx = r.gw, ny = r.gh, n = nx * ny;
    const pts = new Array(2 * n);
    for (let k = 0; k < n; k++) {
      const u = (g[k] + 1) / 2 * (UV_W - 1), v = (g[n + k] + 1) / 2 * (UV_H - 1);
      const z = M[6] * u + M[7] * v + M[8];
      pts[2 * k] = ((M[0] * u + M[1] * v + M[2]) / z) / d.width;
      pts[2 * k + 1] = ((M[3] * u + M[4] * v + M[5]) / z) / d.height;
    }
    if (!full) snapGridToOutline(pts, nx, ny, page.quad, page.curves || page.autoCurves || null, d.width, d.height);
    page.grid = { id: uid(), nx, ny, pts };
    page.lines = false;
    return true;
  } catch (e) {
    const oom = /out of memory|memory/i.test(e.message || '');
    toast(oom ? 'Aplatissement IA impossible : mémoire insuffisante. Fermez les autres onglets et réessayez.' : 'Aplatissement IA impossible : ' + e.message, 'error');
    return false;
  } finally {
    // v2.5.3 : moteur UVDoc libéré tout de suite (RAM iPhone) ; rechargé depuis le cache au besoin.
    // v2.5.4 : gardé chargé pendant un traitement par lot (keep), libéré à la fin du lot.
    if (!keep) { uvw.terminate(); uvLoaded = false; }
    busy(false);
  }
}

/** Libère les moteurs ONNX / OCR / suivi live secondaires (recréés automatiquement au besoin). */
function releaseSideEngines() {
  cvLive.terminate();
  ocrw.terminate();
  mlw.terminate();
  oriw.terminate();
  ml.state = 'idle';
  ml.warm = null;
  ori.state = 'idle';
  ori.warm = null;
}

/**
 * Recale le pourtour de la grille UVDoc sur le contour précis (coins + bords, courbes comprises) :
 * chaque nœud de bord est projeté sur le bord correspondant (le glissement le long du bord, qui
 * encode la perspective, est conservé), les coins sont fixés, puis la correction est propagée
 * à l'intérieur (interpolation transfinie de Coons).
 */
function snapGridToOutline(pts, nx, ny, quad, curves, W, H) {
  const q = quad.map(([x, y]) => [x * W, y * H]);
  const N = 240;
  const sides = [0, 1, 2, 3].map((i) => { const a = []; for (let k = 0; k <= N; k++) a.push(sidePoint(q, curves, i, k / N)); return a; });
  const P = (i, j) => { const k = j * nx + i; return [pts[2 * k] * W, pts[2 * k + 1] * H]; };
  const nearest = (poly, p) => {
    let best = poly[0], bd = Infinity;
    for (let k = 0; k < poly.length - 1; k++) {
      const a = poly[k], b = poly[k + 1], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
      const c = [a[0] + dx * t, a[1] + dy * t], dd = (c[0] - p[0]) ** 2 + (c[1] - p[1]) ** 2;
      if (dd < bd) { bd = dd; best = c; }
    }
    return best;
  };
  const disp = (p, target) => [target[0] - p[0], target[1] - p[1]];
  const dT = [], dB = [], dL = [], dR = [];
  for (let i = 0; i < nx; i++) { dT.push(disp(P(i, 0), nearest(sides[0], P(i, 0)))); dB.push(disp(P(i, ny - 1), nearest(sides[2], P(i, ny - 1)))); }
  for (let j = 0; j < ny; j++) { dL.push(disp(P(0, j), nearest(sides[3], P(0, j)))); dR.push(disp(P(nx - 1, j), nearest(sides[1], P(nx - 1, j)))); }
  const c00 = disp(P(0, 0), q[0]), c10 = disp(P(nx - 1, 0), q[1]);
  const c11 = disp(P(nx - 1, ny - 1), q[2]), c01 = disp(P(0, ny - 1), q[3]);
  // v2.5.5 : le cadrage (coins + bords, courbes comprises, réglables dans Recadrer) fait foi :
  // le pourtour prédit par UVDoc est souvent décalé de plusieurs % (bande de clavier / table en
  // haut de page). Tous les bords sont donc recalés ; UVDoc ne fournit que la déformation intérieure.
  const thr = Infinity;
  const guard = (arr, a, b) => {
    const m = Math.max(...arr.map(([x, y]) => Math.hypot(x, y)));
    const n = arr.length;
    if (m > thr) for (let k = 0; k < n; k++) { const t = k / (n - 1); arr[k] = [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t]; }
    arr[0] = a; arr[n - 1] = b;
  };
  guard(dT, c00, c10); guard(dB, c01, c11); guard(dL, c00, c01); guard(dR, c10, c11);
  for (let j = 0; j < ny; j++) {
    const v = j / (ny - 1);
    for (let i = 0; i < nx; i++) {
      const u = i / (nx - 1), k = j * nx + i;
      const dx = (1 - v) * dT[i][0] + v * dB[i][0] + (1 - u) * dL[j][0] + u * dR[j][0]
        - ((1 - u) * (1 - v) * c00[0] + u * (1 - v) * c10[0] + u * v * c11[0] + (1 - u) * v * c01[0]);
      const dy = (1 - v) * dT[i][1] + v * dB[i][1] + (1 - u) * dL[j][1] + u * dR[j][1]
        - ((1 - u) * (1 - v) * c00[1] + u * (1 - v) * c10[1] + u * v * c11[1] + (1 - u) * v * c01[1]);
      pts[2 * k] += dx / W;
      pts[2 * k + 1] += dy / H;
    }
  }
}

/**
 * v2.5.6 : « Aplatir la page » = d'abord redressement des lignes de texte (rapide, sans modèle,
 * le plus efficace sur les pages de livre) ; UVDoc seulement si aucune ligne de texte n'est trouvée
 * (photo, schéma, formulaire).
 */
async function toggleAiFlatten() {
  const p = state.page;
  if (!p) return;
  if (p.grid || p.lines) { p.grid = null; p.lines = false; syncAdjustUi(); renderPreview(); return; }
  p.lines = true;
  p.linesFound = undefined;
  syncAdjustUi();
  await renderPreview();
  if (state.page === p && p.lines && p.linesFound === 0) {
    p.lines = false;
    toast('Pas de lignes de texte : aplatissement par le modèle IA...');
    if (await aiFlattenPage(p)) renderPreview();
    syncAdjustUi();
  }
}

/* ================================================================ réglage page */

function snap(p) { return { quad: p.quad, curves: p.curves, rot: p.rot, mode: p.mode, intensity: p.intensity, grid: p.grid || null, lines: !!p.lines }; }
/** Empreinte texte d'un état de page (la grille UVDoc n'y figure que par son identifiant). */
function snapKey(s) {
  const { grid, lines, ...rest } = s;
  const o = grid ? { ...rest, grid: grid.id } : rest;
  return JSON.stringify(lines ? { ...o, lines: 1 } : o);
}

let previewToken = 0;
let previewRunning = false;
let previewAgain = false;

async function renderPreview() {
  if (previewRunning) { previewAgain = true; return; }
  previewRunning = true;
  const tok = ++previewToken;
  const busyTimer = setTimeout(() => { $('#adj-busy').hidden = false; }, 180);
  try {
    const side = Math.min(PREVIEW_SIDE, Math.round(Math.max(window.innerWidth, window.innerHeight) * (window.devicePixelRatio || 1)));
    const r = await runProcess(state.page, side);
    if (tok === previewToken) drawResult($('#adj-canvas'), r);
  } catch (e) {
    toast('Traitement impossible : ' + e.message, 'error');
  } finally {
    clearTimeout(busyTimer);
    $('#adj-busy').hidden = true;
    previewRunning = false;
    if (previewAgain) { previewAgain = false; renderPreview(); }
  }
}

function syncAdjustUi() {
  const p = state.page;
  for (const b of $$('#adj-modes button')) {
    const on = b.dataset.mode === p.mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  $('#adj-intensity-wrap').hidden = p.mode === 'original';
  $('#adj-intensity-label').textContent = p.mode === 'bw' ? 'Seuil' : 'Intensité';
  $('#adj-intensity').value = p.intensity;
  const idx = state.pages.indexOf(p);
  if (state.replaceOriginal) {
    const n = state.replaceIndex >= 0 ? state.replaceIndex + 1 : state.pages.length + 1;
    $('#adj-title').textContent = `Page ${n} (reprise)`;
  } else {
    $('#adj-title').textContent = state.isNew ? `Page ${state.pages.length + 1}/${state.pages.length + 1} (nouvelle)` : `Page ${idx + 1}/${state.pages.length}`;
  }
  const ai = $('#adj-ai');
  const flat = !!(p.grid || p.lines);
  ai.classList.toggle('on', flat);
  ai.classList.toggle('suggest', !flat && hasCurves(p.autoCurves));
  $('#adj-ai-label').textContent = p.grid ? 'Aplatie par IA - touchez pour annuler' : p.lines ? 'Lignes redressées - touchez pour annuler' : 'Aplatir la page';
}

function openAdjust(page, isNew, keepSnapshot = false) {
  state.page = page;
  state.isNew = isNew;
  if (!isNew && !keepSnapshot) state.snapshot = snap(page);
  syncAdjustUi();
  const c = $('#adj-canvas');
  show('adjust');
  // Page déjà rendue et inchangée : affichage direct du rendu final (instantané)
  if (!isNew && page.out && !pageDirty(page)) { showOut(page); return; }
  c.width = c.height = 1;
  renderPreview();
  // Au tout premier usage, le modèle (~7 Mo) peut encore être en téléchargement. On ne bloque
  // pas l'UI : dès qu'il est prêt, on relance silencieusement l'aperçu si cette page attend
  // toujours son orientation automatique.
  if (page.autoOrient && settings.autoRotate) {
    oriWarmup().then((ok) => {
      if (ok && state.page === page && page.autoOrient && $('#screen-adjust').classList.contains('active')) renderPreview();
    }).catch(() => {});
  }
}

/** Une page a-t-elle été modifiée depuis son dernier rendu final ? */
function pageDirty(p) {
  if (!p.out || p.autoOrient || p.outMode !== p.mode) return true;
  const r = p.rendered;
  if (!r) return !!state.snapshot && snapKey(snap(p)) !== snapKey(state.snapshot);
  return snapKey(snap(p)) !== r;
}

let showToken = 0;
async function showOut(p) {
  const tok = ++showToken;
  const { img, url } = await decodeBlob(p.out).catch(() => ({}));
  if (!img) { renderPreview(); return; }
  try {
    if (tok !== showToken || state.page !== p) return;
    const side = Math.min(PREVIEW_SIDE, Math.round(Math.max(window.innerWidth, window.innerHeight) * (window.devicePixelRatio || 1)));
    const s = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const c = $('#adj-canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
  } finally { URL.revokeObjectURL(url); }
}

async function validatePage(thenCamera) {
  const p = state.page;
  const needRender = state.isNew || state.replaceIndex >= 0 || pageDirty(p);
  if (needRender) busy(true, 'Rendu de la page...');
  try {
    if (needRender) { await nextFrame(); await finalizePage(p); }
    if (state.replaceIndex >= 0) state.pages[state.replaceIndex] = p;
    else if (state.isNew) state.pages.push(p);
    state.page = null;
    state.snapshot = null;
    state.isNew = false;
    clearReplacement();
    renderHome();
    Draft.save();
    show('home');
    busy(false);
    if (thenCamera) shoot();
  } catch (e) {
    busy(false);
    toast('Erreur : ' + e.message, 'error');
  }
}


let adjustNavigating = false;

async function navigateAdjust(delta) {
  if (adjustNavigating || state.isNew || state.replaceOriginal || !state.page) return;
  const i = state.pages.indexOf(state.page);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= state.pages.length) return;
  adjustNavigating = true;
  const dirty = pageDirty(state.page);
  if (dirty) busy(true, 'Enregistrement de la page...');
  try {
    if (dirty) { await finalizePage(state.page); await Draft.save(); }
    state.snapshot = null;
    openAdjust(state.pages[j], false);
  } catch (e) {
    toast('Impossible de changer de page : ' + e.message, 'error');
  } finally {
    busy(false);
    adjustNavigating = false;
  }
}

function cancelReplacement() {
  if (!state.replaceOriginal) return false;
  const original = state.replaceOriginal;
  const wasNew = state.replaceWasNew;
  clearReplacement();
  state.page = original;
  state.isNew = wasNew;
  openAdjust(original, wasNew, true);
  return true;
}

function deleteCurrentPage() {
  if (!state.page) return;
  let target = null;
  if (state.replaceIndex >= 0) target = state.pages[state.replaceIndex];
  else if (!state.isNew) {
    target = state.page;
    if (state.snapshot) Object.assign(state.page, state.snapshot);
  }
  state.page = null;
  state.snapshot = null;
  state.isNew = false;
  clearReplacement();
  show('home');
  if (target) removePages(new Set([target.id])); else renderHome();
}

function initAdjustSwipe() {
  const stage = $('#screen-adjust .stage');
  const canvas = $('#adj-canvas');
  let active = false, id = null, x0 = 0, y0 = 0, dx = 0, dy = 0;
  const reset = () => {
    canvas.style.transition = 'transform .18s ease, opacity .18s ease';
    canvas.style.transform = '';
    canvas.style.opacity = '';
    setTimeout(() => { canvas.style.transition = ''; }, 200);
  };
  stage.addEventListener('pointerdown', (e) => {
    if (state.isNew || state.replaceOriginal || state.pages.length < 2 || e.pointerType === 'mouse' && e.button !== 0) return;
    active = true; id = e.pointerId; x0 = e.clientX; y0 = e.clientY; dx = dy = 0;
    try { stage.setPointerCapture(id); } catch (_) { /* ignore */ }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== id) return;
    dx = e.clientX - x0; dy = e.clientY - y0;
    if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.15) return;
    e.preventDefault();
    const i = state.pages.indexOf(state.page);
    const blocked = (dx > 0 && i <= 0) || (dx < 0 && i >= state.pages.length - 1);
    const tx = dx * (blocked ? 0.12 : 0.38);
    canvas.style.transform = `translateX(${tx}px)`;
    canvas.style.opacity = String(Math.max(.58, 1 - Math.abs(tx) / Math.max(220, stage.clientWidth)));
  });
  const end = (e) => {
    if (!active || (e && e.pointerId !== id)) return;
    active = false;
    const threshold = Math.max(54, stage.clientWidth * 0.14);
    const horizontal = Math.abs(dx) > threshold && Math.abs(dx) > Math.abs(dy) * 1.2;
    reset();
    if (horizontal) navigateAdjust(dx < 0 ? 1 : -1);
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
}

function initAdjustEvents() {
  for (const b of $$('#adj-modes button')) {
    b.onclick = () => {
      state.page.mode = b.dataset.mode;
      syncAdjustUi();
      renderPreview();
    };
  }
  let t = null;
  $('#adj-intensity').oninput = (e) => {
    state.page.intensity = +e.target.value;
    clearTimeout(t);
    t = setTimeout(renderPreview, 60);
  };
  $('#adj-rotate').onclick = () => { state.page.rot = (state.page.rot + 90) % 360; renderPreview(); };
  $('#adj-crop').onclick = () => {
    if (state.page.grid) toast('Recadrer annulera l\'aplatissement IA.');
    openCrop(state.page, state.isNew);
  };
  $('#adj-ai').onclick = () => toggleAiFlatten();
  $('#adj-retake').onclick = retakeCurrentPage;
  $('#adj-delete-tool').onclick = deleteCurrentPage;
  $('#adj-ok').onclick = () => validatePage(false);
  $('#adj-next').onclick = () => validatePage(true);
  $('#adj-back').onclick = () => {
    if (cancelReplacement()) return;
    if (!state.isNew && state.snapshot) Object.assign(state.page, state.snapshot);
    state.page = null; state.snapshot = null;
    show('home');
  };
  $('#adj-delete').onclick = deleteCurrentPage;
  initAdjustSwipe();
}

/* ================================================================ finalisation */

function sanitizeTitle(t) {
  return t.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().replace(/\.pdf$/i, '').slice(0, 120);
}

function setStep(key, stateName, text) {
  let li = $(`#fin-steps li[data-k="${key}"]`);
  if (!li) { li = el('li', { 'data-k': key }); $('#fin-steps').append(li); }
  li.className = stateName;
  li.textContent = text;
}

function setProgress(v) {
  const p = $('#fin-progress');
  p.hidden = v === null;
  if (v !== null) p.firstElementChild.style.width = Math.round(v * 100) + '%';
}

function openFinish() {
  if (!state.pages.length) return;
  const st = state.status || {};
  const dlg = $('#dlg-finish');
  const title = $('#fin-title');
  if (state.source && !title.dataset.touched) title.value = state.source.title;
  else if (!title.dataset.touched) title.value = `${ymd()}_Scan`;
  $('#fin-replace-wrap').hidden = !state.source;
  $('#fin-replace').checked = !!state.source;
  if (state.source) $('#fin-replace-label').textContent = `Remplacer « ${state.source.title} » sur le serveur`;
  $('#fin-ocr').checked = settings.ocr;
  for (const p of ['dropbox', 'gdrive']) {
    const box = $('#fin-' + p);
    const ok = st[p] && st[p].connected;
    box.disabled = !ok;
    box.checked = !!ok && settings[p];
    box.parentElement.classList.toggle('disabled', !ok);
    box.parentElement.title = ok ? '' : 'Non connecté (voir Réglages)';
  }
  $('#fin-local').checked = settings.local;
  $('#fin-size').value = settings.pdfSize;
  $('#fin-steps').textContent = '';
  $('#fin-steps').hidden = true;
  $('#fin-error').hidden = true;
  $('#fin-actions').hidden = false;
  $('#fin-done').hidden = true;
  $('#finish-form').classList.remove('running');
  setProgress(null);
  dlg.showModal();
  title.focus();
  const u = title.value.indexOf('_');
  title.setSelectionRange(u >= 0 ? u + 1 : 0, title.value.length);
}

/* Niveaux de compression du PDF (côté long de l'image en pixels, qualité JPEG).
 * A4 : 1754 px ≈ 150 dpi, 1240 px ≈ 105 dpi. Le N&B reste en 1 bit (très compact). */
const PDF_LEVELS = {
  std: null,
  compact: { side: 1754, q: 0.7, bwSide: 2480 },
  min: { side: 1240, q: 0.5, bwSide: 1754 },
};

async function pageImageForPdf(p, level = 'std') {
  const L = PDF_LEVELS[level] || null;
  if (p.outMode === 'bw') {
    const { img, url } = await decodeBlob(p.out);
    try {
      const s = L ? Math.min(1, L.bwSide / Math.max(p.outW, p.outH)) : 1;
      const w = Math.max(1, Math.round(p.outW * s)), h = Math.max(1, Math.round(p.outH * s));
      const c = makeCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const { packBW } = await import(`./pdfwriter.js?v=${VERSION}`);
      const packed = await packBW(ctx.getImageData(0, 0, w, h).data, w, h);
      if (packed) { c.width = c.height = 0; return { kind: 'bw', data: packed, w, h }; }
      const jpg = await canvasBlob(c, 'image/jpeg', 0.9);
      c.width = c.height = 0;
      return { kind: 'jpeg', data: new Uint8Array(await jpg.arrayBuffer()), w, h };
    } finally { URL.revokeObjectURL(url); }
  }
  if (!L) return { kind: 'jpeg', data: new Uint8Array(await p.out.arrayBuffer()) };
  const { img, url } = await decodeBlob(p.out);
  try {
    const s = Math.min(1, L.side / Math.max(p.outW, p.outH));
    const w = Math.max(1, Math.round(p.outW * s)), h = Math.max(1, Math.round(p.outH * s));
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const jpg = await canvasBlob(c, 'image/jpeg', L.q);
    c.width = c.height = 0;
    // si le recodage n'apporte rien (page déjà très légère), on garde l'original
    if (jpg.size >= p.out.size && s === 1) return { kind: 'jpeg', data: new Uint8Array(await p.out.arrayBuffer()) };
    return { kind: 'jpeg', data: new Uint8Array(await jpg.arrayBuffer()), w, h };
  } finally { URL.revokeObjectURL(url); }
}

async function runFinish() {
  const title = sanitizeTitle($('#fin-title').value) || `${ymd()}_Scan`;
  const doOcr = $('#fin-ocr').checked;
  const targets = ['dropbox', 'gdrive'].filter((p) => $('#fin-' + p).checked && !$('#fin-' + p).disabled);
  const local = $('#fin-local').checked;
  const replaceId = state.source && $('#fin-replace').checked ? state.source.id : null;
  const level = $('#fin-size').value;
  settings.pdfSize = level;
  settings.ocr = doOcr; settings.local = local;
  for (const p of ['dropbox', 'gdrive']) if (!$('#fin-' + p).disabled) settings[p] = $('#fin-' + p).checked;
  saveSettings();

  $('#finish-form').classList.add('running');
  $('#fin-actions').hidden = true;
  $('#fin-steps').hidden = false;
  $('#fin-error').hidden = true;
  const n = state.pages.length;
  let pdf;
  try {
    // 0. Orientation + rendus différés (rafale/import). On charge le petit modèle une seule
    // fois avant le lot afin que la toute première page ne parte pas dans le PDF avant que
    // l'orientation automatique soit disponible.
    if (settings.autoRotate && state.pages.some((p) => p.autoOrient)) {
      setStep('pdf', 'active', 'Détection de l’orientation des pages...');
      await withTimeout(oriWarmup(), 30000).catch(() => false);
    }
    const todo = state.pages.filter((p) => !p.out || pageDirty(p));
    if (todo.length) {
      setStep('pdf', 'active', `Préparation des pages (0/${todo.length})...`);
      for (let i = 0; i < todo.length; i++) {
        setStep('pdf', 'active', `Préparation des pages (${i + 1}/${todo.length})...`);
        setProgress(i / todo.length);
        await finalizePage(todo[i]);
        await nextFrame();
      }
      setProgress(null);
      Draft.save();
    }
    // 1. OCR
    const words = [];
    if (doOcr) {
      setStep('ocr', 'active', 'Chargement de l\'OCR...');
      ocrw.onprogress = null;
      await ocrw.call('init', { langs: settings.lang });
      for (let i = 0; i < n; i++) {
        setStep('ocr', 'active', `OCR page ${i + 1}/${n}...`);
        setProgress(i / n);
        ocrw.onprogress = (pc) => setProgress((i + Math.min(1, pc / 100)) / n);
        const bytes = await state.pages[i].out.arrayBuffer();
        const r = await ocrw.call('recognize', { langs: settings.lang, bytes }, [bytes]);
        words.push(r.words);
      }
      ocrw.onprogress = null;
      setStep('ocr', 'done', `OCR terminé (${words.reduce((a, w) => a + w.length, 0)} mots)`);
    }
    // 2. PDF
    setStep('pdf', 'active', 'Assemblage du PDF...');
    setProgress(null);
    const { buildPdf } = await import(`./pdfwriter.js?v=${VERSION}`);
    const pages = [];
    for (let i = 0; i < n; i++) {
      const p = state.pages[i];
      setStep('pdf', 'active', `Assemblage du PDF (${i + 1}/${n})...`);
      pages.push({ w: p.outW, h: p.outH, image: await pageImageForPdf(p, level), words: words[i] || [] });
    }
    pdf = await buildPdf({ title, producer: `FLOWIM Scan ${VERSION}`, pages });
    setStep('pdf', 'done', `PDF prêt (${n} page${n > 1 ? 's' : ''}, ${fmtSize(pdf.size)})`);

    if (local) downloadBlob(pdf, title + '.pdf');

    // 3. Serveur + clouds
    const max = state.status ? state.status.maxUpload : 0;
    if (max && pdf.size > max) throw new Error(`PDF trop lourd pour le serveur (${fmtSize(pdf.size)} > ${fmtSize(max)}). Passez en qualité Standard ou en N&B.`);
    setStep('up', 'active', 'Envoi sécurisé au serveur...');
    const fields = { title, pages: n, ocr: doOcr ? '1' : '', targets: JSON.stringify(targets) };
    if (state.pages[0] && state.pages[0].thumb) fields.thumb = state.pages[0].thumb;
    const res = await uploadPdf(pdf, fields, (v) => {
      setProgress(v);
      if (v >= 1) setStep('up', 'active', targets.length ? 'Transfert vers ' + targets.map(provName).join(' et ') + '...' : 'Enregistrement...');
    });
    setProgress(null);
    setStep('up', 'done', `Enregistré sur le serveur : ${res.doc.title}.pdf`);
    histDocs = [res.doc, ...histDocs.filter((d) => d.id !== res.doc.id)];
    if (replaceId) {
      try {
        await api('delete', { method: 'POST', body: { id: replaceId } });
        histDocs = histDocs.filter((d) => d.id !== replaceId);
        setStep('rep', 'done', 'Ancienne version supprimée');
      } catch (e) { setStep('rep', 'error', 'Ancienne version conservée : ' + e.message); }
      state.source = null;
    }
    updateDocsCount();
    let allOk = true;
    for (const p of targets) {
      const r = res.push[p];
      if (r && r.ok) setStep(p, 'done', `${provName(p)} : envoyé`);
      else { allOk = false; setStep(p, 'error', `${provName(p)} : échec (${r ? r.error : '?'}). Renvoi possible depuis l'historique.`); }
    }
    $('#fin-done').hidden = false;
    $('#fin-title').dataset.touched = '';
    toast(allOk ? 'Document envoyé.' : 'Document enregistré, envoi cloud incomplet.', allOk ? 'ok' : 'error');

    // Le PDF est désormais enregistré côté serveur. Les photos sources, rendus HD,
    // vignettes et brouillon local ne sont plus nécessaires. On les purge sans
    // toucher au cache statique de l'app, afin d'éviter l'accumulation de centaines
    // de Mo dans IndexedDB après plusieurs scans.
    if (settings.autoCleanup) await clearWorkingData({ render: false });
  } catch (e) {
    setProgress(null);
    $('#fin-error').textContent = e.message;
    $('#fin-error').hidden = false;
    $('#fin-actions').hidden = false;
    $('#finish-form').classList.remove('running');
    for (const li of $$('#fin-steps li.active')) li.className = 'error';
    if (pdf && !local) {
      const b = el('button', { type: 'button', class: 'btn small', onclick: () => downloadBlob(pdf, title + '.pdf') }, 'Récupérer le PDF sur l\'appareil');
      $('#fin-error').append(el('br'), b);
    }
  }
}

function provName(p) { return p === 'dropbox' ? 'Dropbox' : 'Google Drive'; }

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function newDocument() {
  await clearWorkingData({ render: true });
}

function initFinishEvents() {
  $('#btn-finish').onclick = openFinish;
  $('#fin-cancel').onclick = () => $('#dlg-finish').close();
  $('#fin-close').onclick = () => $('#dlg-finish').close();
  $('#fin-go').onclick = runFinish;
  $('#fin-new').onclick = async () => { $('#dlg-finish').close(); await newDocument(); toast('Prêt pour un nouveau document.'); };
  $('#fin-title').oninput = (e) => { e.target.dataset.touched = '1'; };
  $('#fin-title-clear').onclick = () => { const t = $('#fin-title'); t.value = ''; t.dataset.touched = '1'; t.focus(); };
  $('#fin-title').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!$('#finish-form').classList.contains('running')) runFinish(); } };
  $('#dlg-finish').addEventListener('cancel', (e) => { if ($('#finish-form').classList.contains('running') && $('#fin-done').hidden) e.preventDefault(); });
}

/* ================================================================ feuille d'actions */

/** Feuille d'actions iOS-like. Résout l'index choisi, ou null. */
function sheet({ title, subtitle = '', items }) {
  return new Promise((resolve) => {
    const dlg = $('#dlg-sheet'), body = $('#sheet-body');
    body.textContent = '';
    let done = false;
    const finish = (v) => { if (done) return; done = true; if (dlg.open) dlg.close(); resolve(v); };
    body.append(el('div', { class: 'sheet-head' }, el('b', {}, title), subtitle ? el('span', { class: 'muted small' }, subtitle) : null));
    const list = el('div', { class: 'sheet-list' });
    items.forEach((it, i) => {
      const inner = [it.icon ? icon(it.icon) : null, el('span', {}, it.label)];
      const cls = 'sheet-item' + (it.danger ? ' danger' : '');
      list.append(it.href
        ? el('a', { class: cls, href: it.href, target: it.download ? null : '_blank', rel: 'noopener', download: it.download || null, onclick: () => finish(null) }, ...inner)
        : el('button', { type: 'button', class: cls, disabled: !!it.disabled, onclick: () => finish(i) }, ...inner));
    });
    body.append(list, el('button', { type: 'button', class: 'sheet-item cancel', onclick: () => finish(null) }, 'Annuler'));
    // un « close » différé de la feuille précédente ne doit pas fermer celle-ci
    dlg.onclose = () => { if (!dlg.open) finish(null); };
    dlg.onclick = (e) => { if (e.target === dlg) finish(null); };
    dlg.showModal();
  });
}

/* ================================================================ mes documents */

let histDocs = [];
let docsLoaded = false, docsLoading = null;

function updateDocsCount() {
  $('#tab-docs-n').hidden = !histDocs.length;
  $('#tab-docs-n').textContent = histDocs.length;
  $('#empty-docs').hidden = state.pages.length > 0 || !histDocs.length;
}

function loadDocs(quiet = false) {
  if (docsLoading) return docsLoading;
  const box = $('#hist-list');
  if (!docsLoaded && !quiet) { box.textContent = ''; box.append(el('p', { class: 'muted center' }, 'Chargement...')); }
  docsLoading = (async () => {
    try {
      const [j] = await Promise.all([api('list'), state.status ? null : refreshStatus()]);
      histDocs = j.docs;
      docsLoaded = true;
      if (sel.on && sel.tab === 'docs') for (const id of [...sel.ids]) if (!histDocs.some((d) => d.id === id)) sel.ids.delete(id);
      renderDocs();
      updateDocsCount();
    } catch (e) {
      if (!quiet) { box.textContent = ''; box.append(el('p', { class: 'error' }, e.message)); }
    } finally { docsLoading = null; }
  })();
  return docsLoading;
}

function visibleDocs() {
  const q = $('#hist-search').value.trim().toLowerCase();
  return histDocs.filter((d) => !q || d.title.toLowerCase().includes(q));
}

function selectedDocs() { return visibleDocs().filter((d) => sel.ids.has(d.id)); }

function badge(doc, p) {
  const r = doc[p];
  const name = p === 'dropbox' ? 'Dropbox' : 'Drive';
  if (!r) return null;
  return el('span', { class: 'tag ' + (r.ok ? 'ok' : 'ko'), title: r.ok ? (r.ref || '') : (r.error || '') }, name + (r.ok ? ' ✓' : ' ✗'));
}

function docThumb(d) {
  if (!d.thumb) return icon('pdf');
  const img = el('img', { src: `api.php?action=thumb&id=${encodeURIComponent(d.id)}`, alt: '', loading: 'lazy', draggable: 'false' });
  img.onerror = () => img.replaceWith(icon('pdf'));
  return img;
}

function renderDocs() {
  const box = $('#hist-list');
  const q = $('#hist-search').value.trim();
  box.textContent = '';
  const selecting = sel.on && sel.tab === 'docs';
  box.classList.toggle('selecting', selecting);
  const docs = visibleDocs();
  if (!docs.length) {
    if (docsLoaded) box.append(el('p', { class: 'muted center' }, q ? 'Aucun résultat.' : 'Aucun document pour l\'instant.'));
    if (sel.on && sel.tab === 'docs') renderSelBar();
    return;
  }
  for (const d of docs) {
    box.append(el('div', { class: 'doc' + (selecting && sel.ids.has(d.id) ? ' selected' : '') + (state.source && state.source.id === d.id ? ' editing' : ''), 'data-id': d.id, role: 'button', tabindex: '0' },
      el('div', { class: 'doc-thumb' }, docThumb(d)),
      el('div', { class: 'doc-main' },
        el('div', { class: 'doc-title' }, d.title),
        el('div', { class: 'doc-meta muted' }, `${fmtDate(d.created)} · ${d.pages} p. · ${fmtSize(d.size)}${d.ocr ? ' · OCR' : ''}`),
        el('div', { class: 'hist-tags' }, badge(d, 'dropbox'), badge(d, 'gdrive'))),
      el('span', { class: 'selmark', 'aria-hidden': 'true' }, icon('check'))));
  }
  if (sel.on && sel.tab === 'docs') renderSelBar();
}

async function openDocSheet(d) {
  const st = state.status || {};
  const fileUrl = `api.php?action=file&id=${encodeURIComponent(d.id)}`;
  // iOS exige un geste utilisateur pour partager : on précharge le PDF pendant que la feuille est ouverte
  const canShare = typeof navigator.canShare === 'function';
  let shareFile = null;
  const pre = canShare ? fetch(fileUrl, { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => (r.ok ? r.blob() : null))
    .then((b) => { if (b) shareFile = new File([b], d.title + '.pdf', { type: 'application/pdf' }); })
    .catch(() => {}) : Promise.resolve();
  const items = [
    { label: 'Voir', icon: 'eye', href: fileUrl + '&inline=1' },
    canShare ? { label: 'Partager…', icon: 'share', key: 'share' } : null,
    { label: 'Télécharger', icon: 'download', href: fileUrl, download: d.title + '.pdf' },
    { label: 'Modifier les pages', icon: 'edit', key: 'edit' },
    state.pages.length && !(state.source && state.source.id === d.id) ? { label: 'Ajouter au scan en cours', icon: 'merge', key: 'append' } : null,
    { label: 'Renommer', icon: 'edit', key: 'rename' },
    ...['dropbox', 'gdrive'].filter((p) => st[p] && st[p].connected && !(d[p] && d[p].ok)).map((p) => ({ label: 'Envoyer vers ' + provName(p), icon: 'send', key: 'push:' + p })),
    { label: 'Supprimer', icon: 'trash', danger: true, key: 'delete' },
  ].filter(Boolean);
  const i = await sheet({ title: d.title, subtitle: `${fmtDate(d.created)} · ${d.pages} page${d.pages > 1 ? 's' : ''} · ${fmtSize(d.size)}`, items });
  if (i === null) return;
  const key = items[i].key;
  if (key === 'share') {
    if (!shareFile) {
      busy(true, 'Préparation du PDF...');
      await pre;
      busy(false);
      if (!shareFile) { toast('PDF indisponible.', 'error'); return; }
      // l'attente réseau a consommé le geste : une seconde touche est nécessaire
      const k = await sheet({ title: d.title, items: [{ label: 'Partager maintenant', icon: 'share' }] });
      if (k === null) return;
    }
    try { await navigator.share({ files: [shareFile], title: d.title }); } catch (e) { if (e.name !== 'AbortError') toast('Partage impossible : ' + e.message, 'error'); }
  } else if (key === 'edit') openDocsInScan([d], state.pages.length ? null : 'replace');
  else if (key === 'append') openDocsInScan([d], 'append');
  else if (key === 'rename') renameDoc(d);
  else if (key === 'delete') deleteDoc(d);
  else if (key && key.startsWith('push:')) pushDoc(d, key.slice(5));
}

/** Rouvre un ou plusieurs PDF du serveur comme pages modifiables. */
async function openDocsInScan(docs, mode = null) {
  if (!docs.length) return;
  if (sel.on) exitSelect();
  if (!mode) {
    const n = state.pages.length;
    const i = await sheet({
      title: docs.length > 1 ? `Assembler ${docs.length} documents` : `Modifier « ${docs[0].title} »`,
      subtitle: n ? `Le scan en cours contient ${n} page${n > 1 ? 's' : ''}.` : '',
      items: n ? [{ label: 'Ajouter à la suite du scan en cours', icon: 'plus' }, { label: 'Remplacer le scan en cours', icon: 'trash', danger: true }]
        : [{ label: docs.length > 1 ? 'Assembler dans un nouveau scan' : 'Ouvrir les pages', icon: 'edit' }],
    });
    if (i === null) return;
    mode = n && i === 0 ? 'append' : 'replace';
  }
  const pages = [];
  try {
    for (let k = 0; k < docs.length; k++) {
      busy(true, `Ouverture ${k + 1}/${docs.length}...`);
      const r = await fetch(`api.php?action=file&id=${encodeURIComponent(docs[k].id)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (r.status === 401) { location.reload(); return; }
      if (!r.ok) throw new Error(`« ${docs[k].title} » : téléchargement impossible (${r.status})`);
      pages.push(...await pagesFromPdf(await r.arrayBuffer(), (i, n) => busy(true, `Ouverture ${k + 1}/${docs.length} : page ${i}/${n}...`)));
    }
  } catch (e) { busy(false); toast(e.message, 'error'); return; }
  busy(false);
  const prev = { pages: state.pages, source: state.source };
  if (mode === 'replace') {
    state.pages = pages;
    state.source = docs.length === 1 ? { id: docs[0].id, title: docs[0].title } : null;
    $('#fin-title').dataset.touched = '';
  } else state.pages = [...state.pages, ...pages];
  saveSource();
  renderHome();
  Draft.save();
  setTab('scan');
  const msg = `${pages.length} page${pages.length > 1 ? 's' : ''} ${mode === 'replace' ? 'ouverte' : 'ajoutée'}${pages.length > 1 ? 's' : ''}`;
  if (mode === 'replace' && prev.pages.length) {
    toast(msg, '', { label: 'Annuler', fn: () => { state.pages = prev.pages; state.source = prev.source; saveSource(); renderHome(); Draft.save(); } });
  } else toast(msg + '. Touchez une page pour la modifier.');
}

function saveSource() { try { localStorage.setItem('fscan.source', JSON.stringify(state.source)); } catch (e) { /* ignore */ } }

async function pushDoc(d, p) {
  busy(true, 'Envoi vers ' + provName(p) + '...');
  try {
    const r = await api('push', { method: 'POST', body: { id: d.id, provider: p } });
    d[p] = r.result;
    toast(`${provName(p)} : envoyé.`, 'ok');
  } catch (e) {
    d[p] = { ok: false, error: e.message };
    toast(`${provName(p)} : ${e.message}`, 'error');
  }
  busy(false);
  renderDocs();
}

async function renameDoc(d) {
  const t = prompt('Nouveau titre', d.title);
  if (t === null) return;
  const clean = sanitizeTitle(t);
  if (!clean) return;
  try {
    const r = await api('rename', { method: 'POST', body: { id: d.id, title: clean } });
    d.title = r.title;
    if (state.source && state.source.id === d.id) { state.source.title = r.title; saveSource(); renderHome(); }
    renderDocs();
  } catch (e) { toast(e.message, 'error'); }
}

async function deleteDoc(d) {
  const i = await sheet({ title: `Supprimer « ${d.title} » du serveur ?`, subtitle: 'Les copies Dropbox / Drive ne sont pas touchées. Action définitive.', items: [{ label: 'Supprimer définitivement', icon: 'trash', danger: true }] });
  if (i === null) return;
  try {
    await api('delete', { method: 'POST', body: { id: d.id } });
    histDocs = histDocs.filter((x) => x.id !== d.id);
    if (state.source && state.source.id === d.id) { state.source = null; saveSource(); renderHome(); }
    renderDocs();
    updateDocsCount();
    toast('Document supprimé du serveur.');
  } catch (e) { toast(e.message, 'error'); }
}

async function bulkDeleteDocs() {
  const ids = [...sel.ids];
  const n = ids.length;
  const i = await sheet({ title: `Supprimer ${n} document${n > 1 ? 's' : ''} du serveur ?`, subtitle: 'Les copies Dropbox / Drive ne sont pas touchées. Action définitive.', items: [{ label: 'Supprimer définitivement', icon: 'trash', danger: true }] });
  if (i === null) return;
  busy(true, 'Suppression...');
  try {
    const r = await api('delete_many', { method: 'POST', body: { ids: JSON.stringify(ids) } });
    const gone = new Set(r.deleted);
    histDocs = histDocs.filter((d) => !gone.has(d.id));
    if (state.source && gone.has(state.source.id)) { state.source = null; saveSource(); }
    toast(`${gone.size} document${gone.size > 1 ? 's' : ''} supprimé${gone.size > 1 ? 's' : ''}.`);
  } catch (e) { toast(e.message, 'error'); }
  busy(false);
  exitSelect();
  renderHome();
  updateDocsCount();
}

/* ================================================================ réglages */

async function renderSettings() {
  $('#set-mode').value = settings.mode;
  $('#set-quality').value = settings.quality;
  $('#set-lang').value = settings.lang;
  $('#set-quick').checked = settings.quick;
  $('#set-capture').value = settings.capture;
  $('#set-rotate').checked = settings.autoRotate;
  $('#set-flatten').checked = settings.flatten;
  $('#set-trimbg').checked = settings.trimBg !== false;
  $('#set-neural').checked = settings.neural;
  $('#set-flash').checked = settings.flash;
  $('#set-liveauto').checked = settings.liveAuto;
  $('#set-draft').checked = settings.draft;
  $('#set-cleanup').checked = settings.autoCleanup;
  const su = $('#storage-usage');
  if (su) su.textContent = await storageEstimateText();
  const st = await refreshStatus();
  for (const p of ['dropbox', 'gdrive']) {
    const box = $('#conn-' + p);
    box.textContent = '';
    const s = st ? st[p] : null;
    const head = el('div', { class: 'conn-head' }, el('b', {}, provName(p)));
    let info, btn = null;
    if (!s || !s.configured) {
      info = el('span', { class: 'muted small' }, 'Non configuré (clés à renseigner dans private/config.php)');
    } else if (s.connected) {
      info = el('span', { class: 'ok small' }, 'Connecté' + (s.since ? ' depuis le ' + fmtDate(s.since) : ''));
      btn = el('button', { class: 'btn small', onclick: () => disconnect(p) }, 'Déconnecter');
    } else {
      info = el('span', { class: s.broken ? 'error small' : 'muted small' }, s.broken ? 'Autorisation expirée : reconnectez' : 'Non connecté');
      btn = el('a', { class: 'btn small primary', href: `api.php?action=oauth_start&provider=${p}&csrf=${encodeURIComponent(CSRF)}` }, 'Connecter');
    }
    box.append(head, info);
    if (btn) box.append(btn);
  }
  render2fa(st);
  const si = $('#server-info');
  si.textContent = '';
  if (st) {
    si.append(
      el('div', { class: 'row' }, 'Chiffrement des PDF', el('b', {}, st.encrypt ? 'Activé' : 'Désactivé')),
      el('div', { class: 'row' }, 'Double authentification', el('b', {}, st.totp ? 'Activée' : 'Désactivée')),
      el('div', { class: 'row' }, 'Taille max. d\'un PDF', el('b', {}, fmtSize(st.maxUpload))),
      el('div', { class: 'row' }, 'Conservation', el('b', {}, st.retention ? st.retention + ' jours' : 'Illimitée')),
      el('div', { class: 'row' }, 'Version', el('b', {}, st.version)));
  }
}

/* ---------------------------------------------------------------- 2FA */

function render2fa(st) {
  const box = $('#conn-2fa');
  box.textContent = '';
  box.append(el('div', { class: 'conn-head' }, el('b', {}, 'Double authentification')));
  if (!st) return;
  if (st.totp) {
    box.append(el('span', { class: 'ok small' }, 'Activée : un code à 6 chiffres est demandé à la connexion'));
    const row = el('div', { class: 'btn-row' },
      el('button', { class: 'btn small', onclick: () => open2fa('show') }, 'Ajouter sur un autre appareil'));
    if (st.totpSource === 'app') row.append(el('button', { class: 'btn small danger', onclick: () => open2fa('disable') }, 'Désactiver'));
    box.append(row);
  } else {
    box.append(el('span', { class: 'warn small' }, 'Désactivée : recommandé pour des documents sensibles'),
      el('button', { class: 'btn small primary', onclick: () => open2fa('enable') }, 'Activer (QR code)'));
  }
}

function drawQr(canvas, text) {
  if (typeof window.qrcode !== 'function') return false;
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), q = 4, cell = Math.max(4, Math.floor(240 / (n + q * 2)));
  const size = (n + q * 2) * cell;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + q) * cell, (r + q) * cell, cell, cell);
  return true;
}

function open2fa(mode) {
  const dlg = $('#dlg-2fa');
  const f = $('#tfa-form');
  f.textContent = '';
  const err = el('p', { class: 'error', hidden: true });
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  const close = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Annuler');

  if (mode === 'disable') {
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Mot de passe' });
    const code = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '7', placeholder: 'Code à 6 chiffres' });
    const go = el('button', { type: 'button', class: 'btn danger' }, 'Désactiver');
    go.onclick = async () => {
      go.disabled = true;
      try {
        await api('totp_disable', { method: 'POST', body: { password: pw.value, code: code.value } });
        dlg.close(); toast('Double authentification désactivée.'); renderSettings();
      } catch (e) { fail(e.message); go.disabled = false; }
    };
    f.append(el('h2', {}, 'Désactiver la 2FA'), el('div', { class: 'card tfa-fields' }, pw, code), err, el('div', { class: 'sheet-actions' }, close, go));
    dlg.showModal(); pw.focus();
    return;
  }

  // Étape 1 : mot de passe
  const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Mot de passe' });
  const next = el('button', { type: 'button', class: 'btn primary' }, 'Continuer');
  f.append(el('h2', {}, mode === 'enable' ? 'Activer la double authentification' : 'Ajouter sur un autre appareil'),
    el('p', { class: 'muted small' }, 'Confirmez d\'abord votre mot de passe.'),
    el('div', { class: 'card tfa-fields' }, pw), err, el('div', { class: 'sheet-actions' }, close, next));
  pw.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); next.click(); } };
  next.onclick = async () => {
    next.disabled = true;
    let r;
    try { r = await api('totp_begin', { method: 'POST', body: { password: pw.value } }); } catch (e) { fail(e.message); next.disabled = false; return; }
    // Étape 2 : QR + lien direct
    f.textContent = '';
    const canvas = el('canvas', { class: 'qr' });
    const qrOk = drawQr(canvas, r.uri);
    const secret = el('code', { class: 'tfa-secret' }, r.secret.replace(/(.{4})/g, '$1 ').trim());
    const copy = el('button', { type: 'button', class: 'btn small' }, 'Copier la clé');
    copy.onclick = async () => { try { await navigator.clipboard.writeText(r.secret); toast('Clé copiée.'); } catch (e) { toast('Copie impossible', 'error'); } };
    f.append(el('h2', {}, r.mode === 'new' ? 'Ajoutez FLOWIM Scan à votre téléphone' : 'Ajouter sur un autre appareil'),
      el('a', { class: 'btn primary wide-btn', href: r.uri }, 'Ajouter sur ce téléphone'),
      el('p', { class: 'muted small' }, 'Ouvre directement l\'app Mots de passe (iPhone) ou votre app d\'authentification.'),
      qrOk ? el('div', { class: 'qr-wrap' }, canvas, el('p', { class: 'muted small' }, 'Depuis un ordinateur : scannez ce QR avec l\'appareil photo du téléphone.')) : null,
      el('details', { class: 'small' }, el('summary', {}, 'Saisie manuelle'), el('div', { class: 'tfa-manual' }, secret, copy)));
    if (r.mode === 'new') {
      const code = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '7', placeholder: 'Code à 6 chiffres affiché' });
      const ok = el('button', { type: 'button', class: 'btn primary' }, 'Activer');
      const err2 = el('p', { class: 'error', hidden: true });
      code.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } };
      ok.onclick = async () => {
        ok.disabled = true;
        try {
          await api('totp_confirm', { method: 'POST', body: { code: code.value } });
          dlg.close(); toast('Double authentification activée.', 'ok'); renderSettings();
        } catch (e) { err2.textContent = e.message; err2.hidden = false; ok.disabled = false; }
      };
      f.append(el('p', { class: 'small' }, 'Puis saisissez le code affiché pour confirmer :'), el('div', { class: 'card tfa-fields' }, code), err2,
        el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Annuler'), ok));
    } else {
      f.append(el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn primary', onclick: () => dlg.close() }, 'Terminé')));
    }
  };
  dlg.showModal();
  pw.focus();
}

async function disconnect(p) {
  if (!confirm(`Déconnecter ${provName(p)} ? L'autorisation sera révoquée.`)) return;
  try { await api('disconnect', { method: 'POST', body: { provider: p } }); toast(provName(p) + ' déconnecté.'); } catch (e) { toast(e.message, 'error'); }
  renderSettings();
}

function initSettingsEvents() {
  $('#set-mode').onchange = (e) => { settings.mode = e.target.value; saveSettings(); };
  $('#set-quality').onchange = (e) => { settings.quality = e.target.value; saveSettings(); };
  $('#set-lang').onchange = (e) => { settings.lang = e.target.value; saveSettings(); };
  $('#set-quick').onchange = (e) => { settings.quick = e.target.checked; saveSettings(); };
  $('#set-capture').onchange = (e) => { settings.capture = e.target.value; saveSettings(); };
  $('#set-rotate').onchange = (e) => { settings.autoRotate = e.target.checked; saveSettings(); };
  $('#set-flatten').onchange = (e) => { settings.flatten = e.target.checked; saveSettings(); };
  $('#set-trimbg').onchange = (e) => { settings.trimBg = e.target.checked; saveSettings(); };
  $('#set-neural').onchange = (e) => { settings.neural = e.target.checked; saveSettings(); if (settings.neural) { if (ml.state === 'failed') { ml.state = 'idle'; ml.warm = null; } mlWarmup(); } };
  $('#set-flash').onchange = (e) => { settings.flash = e.target.checked; saveSettings(); };
  $('#set-liveauto').onchange = (e) => { settings.liveAuto = e.target.checked; saveSettings(); };
  $('#set-draft').onchange = (e) => {
    settings.draft = e.target.checked; saveSettings();
    if (!settings.draft) Draft.clear(); else Draft.save();
  };
  $('#set-cleanup').onchange = (e) => { settings.autoCleanup = e.target.checked; saveSettings(); };
  $('#btn-clear-work').onclick = async () => {
    if (state.pages.length && !confirm('Supprimer les photos et le brouillon du document en cours de cet appareil ? Les PDF déjà enregistrés sur le serveur ne sont pas touchés.')) return;
    busy(true, 'Libération de l’espace local...');
    await clearWorkingData({ render: true });
    busy(false);
    const su = $('#storage-usage');
    if (su) su.textContent = await storageEstimateText();
    toast('Données de travail locales supprimées.', 'ok');
  };
  $('#btn-logout').onclick = async () => {
    try { await api('logout', { method: 'POST' }); } catch (e) { /* ignore */ }
    await Draft.clear();
    state.source = null; saveSource();
    try { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); } catch (e) { /* ignore */ }
    location.replace(location.pathname);
  };
}

/* ================================================================ démarrage */

async function boot() {
  for (const b of $$('[data-go]')) b.onclick = () => show(b.dataset.go);
  $('#btn-shoot').onclick = shoot;
  initLiveEvents();
  $('#btn-import').onclick = () => { const i = $('#in-import'); i.value = ''; i.click(); };
  $('#in-camera').onchange = (e) => {
    const f = e.target.files[0];
    const intent = cameraIntent || { mode: 'new' };
    cameraIntent = { mode: 'new' };
    if (f) onCamera(f, intent);
  };
  $('#in-import').onchange = (e) => { if (e.target.files.length) onImport(e.target.files); };
  $('#hist-search').oninput = () => { renderDocs(); };
  for (const b of $$('.tabs [data-tab]')) b.onclick = () => setTab(b.dataset.tab);
  $('#empty-docs').onclick = () => setTab('docs');
  $('#scan-select').onclick = () => enterSelect('scan');
  $('#docs-select').onclick = () => enterSelect('docs');
  $('#sel-cancel').onclick = exitSelect;
  $('#sel-all').onclick = () => { const keys = selKeys(); setSelected(sel.ids.size === keys.length ? [] : keys); };
  document.addEventListener('keydown', (e) => {
    if (!$('#screen-home').classList.contains('active') || $('#dlg-sheet').open) return;
    if (e.key === 'Escape' && sel.on) exitSelect();
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.on && sel.ids.size && !e.target.closest('input')) {
      e.preventDefault();
      if (sel.tab === 'scan') bulkDeletePages(); else bulkDeleteDocs();
    }
  });
  attachGestures($('#pages'), {
    tab: 'scan', scroller: $('#pane-scan'),
    canDrag: () => state.pages.length > 1,
    onTap: (id) => { const p = state.pages.find((x) => x.id === id); if (p) openAdjust(p, false); },
    onReorder: (order) => {
      if (order && order.length === state.pages.length) {
        const map = new Map(state.pages.map((p) => [p.id, p]));
        const next = order.map((id) => map.get(id)).filter(Boolean);
        const changed = next.some((p, i) => p !== state.pages[i]);
        state.pages = next;
        if (changed) Draft.save();
      }
      renderHome();
    },
  });
  attachGestures($('#hist-list'), {
    tab: 'docs', scroller: $('#pane-docs'),
    canDrag: () => false,
    onTap: (id) => { const d = histDocs.find((x) => x.id === id); if (d) openDocSheet(d); },
    onReorder: () => {},
  });
  initCropEvents();
  initAdjustEvents();
  initFinishEvents();
  initSettingsEvents();

  // Retour OAuth
  const qs = new URLSearchParams(location.search);
  if (qs.has('oauth')) {
    if (qs.get('oauth') === 'ok') toast(provName(qs.get('provider')) + ' connecté.', 'ok');
    else toast('Connexion refusée : ' + (qs.get('msg') || 'erreur'), 'error');
    history.replaceState(null, '', location.pathname);
    show('settings');
  }

  // Brouillon
  try { state.source = JSON.parse(localStorage.getItem('fscan.source') || 'null'); } catch (e) { state.source = null; }
  if (settings.draft) {
    const saved = await Draft.load();
    if (saved.length) {
      state.pages = saved.filter((p) => p.out && p.thumb);
      if (state.pages.length) toast(`Document en cours restauré (${state.pages.length} page${state.pages.length > 1 ? 's' : ''}).`);
    }
  }
  if (!state.pages.length) state.source = null;
  renderHome();
  refreshStatus();
  loadDocs(true);

  // Pré-chargement du moteur d'image (le temps de viser)
  setTimeout(() => cvw.call('init').catch((e) => console.warn(e)), 300);
  setTimeout(() => mlWarmup(), 1500);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch((e) => console.warn('SW', e));
  }
}

boot();
