/* FLOWIM Scan - worker de traitement d'image (OpenCV.js)
 * detect  : trouve les 4 coins du document
 * process : redresse (perspective), oriente, blanchit / contraste / N&B
 * v2.0 : pipeline hybride CV renforcé : segmentation fond/document, scoring structurel,
 *        estimation de confiance/qualité, suivi live stabilisé côté UI.
 * v2.1 : raffinement sous-pixel des côtés sur le gradient (IRLS robuste), modèle de bord
 *        courbe + aplatissement (homographie + patch de Coons), juge textuel anti-coupe,
 *        cohérence avec le contour live, détection de reflets et de bord coupé.
 * v2.4 : chemin rapide quand DocCornerNet est très confiant + garde-fous du dewarp courbe.
 * v2.4.3 : suppression des restes de fond au pourtour de la page redressée (trimBackground),
 * v2.4.4 : + liserés de bord de feuille quand le fond ressemble au papier (markEdgeLines),
 * v2.5.2 : aplatissement IA UVDoc (prewarp + gridWarp), restes de fond traités aussi sur grille,
 *          commande « thumb » (vignette recadrée et traitée dès la prise de vue).
 */
'use strict';

const V = new URL(self.location.href).searchParams.get('v') || '';
let cv = null;
let readyP = null;
let cache = null;
let orientDebug = null; // { key, w, h, base: Uint8Array RGBA, norm: { gray, color } }

function ready() {
  if (!readyP) {
    readyP = (async () => {
      self.importScripts('../vendor/opencv/opencv.js?v=' + V);
      let c = self.cv;
      if (c && typeof c.then === 'function' && !c.Mat) c = await c;
      if (!c.Mat) await new Promise((r) => { c.onRuntimeInitialized = r; });
      cv = c;
    })();
  }
  return readyP;
}

/* ------------------------------------------------------------ utilitaires */

function matFromBuf(w, h, buf) {
  const m = new cv.Mat(h, w, cv.CV_8UC4);
  m.data.set(new Uint8Array(buf));
  return m;
}

function del(...mats) { for (const m of mats) { try { if (m && !m.isDeleted()) m.delete(); } catch (e) { /* ignore */ } } }

function orderQuad(pts) {
  // TL = min(x+y), BR = max(x+y), TR = max(x-y), BL = max(y-x)
  const bySum = [...pts].sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]));
  const byDiff = [...pts].sort((a, b) => (a[0] - a[1]) - (b[0] - b[1]));
  return [bySum[0], byDiff[3], bySum[3], byDiff[0]];
}

function angleOk(q) {
  for (let i = 0; i < 4; i++) {
    const p0 = q[(i + 3) % 4], p1 = q[i], p2 = q[(i + 1) % 4];
    const v1 = [p0[0] - p1[0], p0[1] - p1[1]], v2 = [p2[0] - p1[0], p2[1] - p1[1]];
    const c = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) + 1e-9);
    const a = Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
    if (a < 45 || a > 135) return false;
  }
  return true;
}

function polyArea(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) { const a = q[i], b = q[(i + 1) % q.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}

function median(mat) {
  const hist = new Uint32Array(256), d = mat.data;
  for (let i = 0; i < d.length; i++) hist[d[i]]++;
  let acc = 0; const half = d.length / 2;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= half) return v; }
  return 128;
}

/* ------------------------------------------------------------- détection */

function quadRectScore(q) {
  let err = 0;
  for (let i = 0; i < 4; i++) {
    const p0 = q[(i + 3) % 4], p1 = q[i], p2 = q[(i + 1) % 4];
    const v1 = [p0[0] - p1[0], p0[1] - p1[1]], v2 = [p2[0] - p1[0], p2[1] - p1[1]];
    const den = Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1]) + 1e-9;
    const c = Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / den));
    err += Math.abs(Math.acos(c) - Math.PI / 2);
  }
  return Math.max(0, 1 - err / (Math.PI * 0.72));
}

function collectQuads(bin, W, H, out, minAreaFrac = 0.10) {
  const contours = new cv.MatVector(), hier = new cv.Mat();
  cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);
  const minArea = W * H * minAreaFrac;
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    const area = cv.contourArea(c);
    if (area < minArea) { c.delete(); continue; }
    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    const peri = cv.arcLength(hull, true);
    for (const eps of [0.012, 0.018, 0.026, 0.038, 0.055, 0.075]) {
      const ap = new cv.Mat();
      cv.approxPolyDP(hull, ap, eps * peri, true);
      if (ap.rows === 4 && cv.isContourConvex(ap)) {
        const d = ap.data32S;
        const q = orderQuad([[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]]);
        const qa = polyArea(q);
        const nearFrame = q.every(([x, y]) => x < W * 0.018 || x > W * 0.982 || y < H * 0.018 || y > H * 0.982);
        const frame = qa > W * H * 0.985 && nearFrame;
        if (!frame && angleOk(q)) {
          const fill = Math.min(1, area / Math.max(1, qa));
          const cd = c.data32S, pts = [];
          const step = Math.max(1, Math.floor(cd.length / 2 / 1800));
          for (let k = 0; k < cd.length; k += 2 * step) pts.push([cd[k], cd[k + 1]]);
          const af = qa / (W * H);
          const rect = quadRectScore(q);
          out.push({ q, pts, score: 1.15 * af + 0.32 * fill + 0.38 * rect, fill, rect });
        }
        ap.delete();
        break;
      }
      ap.delete();
    }
    hull.delete();
    c.delete();
  }
  contours.delete(); hier.delete();
}


function angleDiffPi(a, b) {
  let d = Math.abs(a - b) % Math.PI;
  if (d > Math.PI / 2) d = Math.PI - d;
  return Math.abs(d);
}

/**
 * Génère des quadrilatères à partir de longues lignes Hough.
 * Utile lorsque le bord de la feuille est discontinu (ombre, texte au bord, texture du bureau)
 * et que findContours ne produit aucun contour fermé satisfaisant.
 */
function collectHoughQuads(edge, W, H, out, minAreaFrac = 0.10, fast = false) {
  if (typeof cv.HoughLinesP !== 'function') return;
  const lines = new cv.Mat();
  try {
    const md = Math.min(W, H);
    cv.HoughLinesP(edge, lines, 1, Math.PI / 180, fast ? 48 : 42, md * (fast ? 0.28 : 0.20), md * 0.045);
    const ls = [];
    for (let i = 0; i < lines.rows; i++) {
      const k = i * 4, x1 = lines.data32S[k], y1 = lines.data32S[k + 1], x2 = lines.data32S[k + 2], y2 = lines.data32S[k + 3];
      const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
      if (len < md * (fast ? 0.25 : 0.17)) continue;
      const ang = Math.atan2(dy, dx) < 0 ? Math.atan2(dy, dx) + Math.PI : Math.atan2(dy, dx);
      ls.push({ p: [(x1 + x2) / 2, (y1 + y2) / 2], d: [dx / len, dy / len], ang, len, ends: [[x1, y1], [x2, y2]] });
    }
    ls.sort((a, b) => b.len - a.len);
    ls.length = Math.min(ls.length, fast ? 18 : 30);
    if (ls.length < 4) return;

    const tol = (fast ? 16 : 19) * Math.PI / 180;
    const maxSeedA = Math.min(ls.length, fast ? 8 : 12);
    const maxSeedB = Math.min(ls.length, fast ? 14 : 20);
    let produced = 0;
    for (let ia = 0; ia < maxSeedA && produced < (fast ? 5 : 10); ia++) {
      for (let ib = ia + 1; ib < maxSeedB && produced < (fast ? 5 : 10); ib++) {
        const da = angleDiffPi(ls[ia].ang, ls[ib].ang);
        if (da < 58 * Math.PI / 180 || da > 90 * Math.PI / 180) continue;
        const A = ls.filter((l) => angleDiffPi(l.ang, ls[ia].ang) < tol);
        const B = ls.filter((l) => angleDiffPi(l.ang, ls[ib].ang) < tol);
        if (A.length < 2 || B.length < 2) continue;

        const extremes = (arr, ref) => {
          let dx = ref.d[0], dy = ref.d[1];
          // normal cohérente avec l'orientation de référence
          const nx = -dy, ny = dx;
          const sorted = arr.map((l) => ({ l, r: l.p[0] * nx + l.p[1] * ny })).sort((u, v) => u.r - v.r);
          return [sorted[0].l, sorted[sorted.length - 1].l, sorted[sorted.length - 1].r - sorted[0].r];
        };
        const [a0, a1, sepA] = extremes(A, ls[ia]);
        const [b0, b1, sepB] = extremes(B, ls[ib]);
        if (Math.abs(sepA) < md * 0.16 || Math.abs(sepB) < md * 0.16) continue;
        const p00 = intersect(a0, b0), p10 = intersect(a1, b0), p11 = intersect(a1, b1), p01 = intersect(a0, b1);
        if (!p00 || !p10 || !p11 || !p01) continue;
        const q = orderQuad([p00, p10, p11, p01]);
        if (!q.every(([x, y]) => x > -0.12 * W && x < 1.12 * W && y > -0.12 * H && y < 1.12 * H)) continue;
        if (!angleOk(q)) continue;
        const af = polyArea(q) / (W * H);
        if (af < minAreaFrac || af > 1.08) continue;
        const rect = quadRectScore(q);
        const cover = Math.min(1, (a0.len + a1.len + b0.len + b1.len) / (2 * (W + H)));
        const pts = [...a0.ends, ...a1.ends, ...b0.ends, ...b1.ends];
        out.push({ q, pts, score: 1.05 * Math.min(1, af) + 0.42 * rect + 0.28 * cover, fill: 0.90, rect, hough: true });
        produced++;
      }
    }
  } finally { lines.delete(); }
}

function grayAt(gray, w, h, x, y) {
  const xx = Math.max(0, Math.min(w - 1, Math.round(x)));
  const yy = Math.max(0, Math.min(h - 1, Math.round(y)));
  return gray.data[yy * w + xx];
}

/** Contraste local juste de part et d'autre des 4 côtés du document. */
function borderContrast(q, gray, w, h) {
  const cx = q.reduce((a, p) => a + p[0], 0) / 4;
  const cy = q.reduce((a, p) => a + p[1], 0) / 4;
  let contrast = 0, lightBias = 0, count = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    let nx = -dy / L, ny = dx / L;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny; }
    const off = Math.max(3, Math.min(14, Math.min(w, h) * 0.012));
    const n = Math.max(10, Math.min(42, Math.round(L / 18)));
    for (let k = 1; k < n - 1; k++) {
      const t = k / (n - 1);
      const x = a[0] + dx * t, y = a[1] + dy * t;
      const vi = grayAt(gray, w, h, x + nx * off, y + ny * off);
      const vo = grayAt(gray, w, h, x - nx * off, y - ny * off);
      contrast += Math.abs(vi - vo);
      lightBias += vi - vo;
      count++;
    }
  }
  if (!count) return { contrast: 0, light: 0 };
  return { contrast: contrast / count / 255, light: lightBias / count / 255 };
}


function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function qSideLengths(q) {
  return q.map((p, i) => Math.hypot(q[(i + 1) % 4][0] - p[0], q[(i + 1) % 4][1] - p[1]));
}

/** Mesure simple de la perspective : 1 = côtés opposés de longueur comparable. */
function perspectiveScore(q) {
  const l = qSideLengths(q);
  const h = Math.min(l[0], l[2]) / Math.max(1, Math.max(l[0], l[2]));
  const v = Math.min(l[1], l[3]) / Math.max(1, Math.max(l[1], l[3]));
  return Math.sqrt(h * v);
}

/** Énergie Laplacienne échantillonnée. Très peu coûteuse et utile comme indicateur de bougé/flou. */
function laplacianVariance(gray, w, h) {
  const d = gray.data;
  const step = Math.max(1, Math.round(Math.max(w, h) / 360));
  let n = 0, sum = 0, sum2 = 0;
  for (let y = step; y < h - step; y += step) {
    for (let x = step; x < w - step; x += step) {
      const i = y * w + x;
      const v = 4 * d[i] - d[i - step] - d[i + step] - d[i - step * w] - d[i + step * w];
      sum += v; sum2 += v * v; n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return Math.max(0, sum2 / n - mean * mean);
}

function imageStats(gray, w, h) {
  const d = gray.data;
  const step = Math.max(1, Math.round(Math.max(w, h) / 420));
  let n = 0, sum = 0, dark = 0, bright = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const v = d[y * w + x];
      sum += v; n++;
      if (v < 18) dark++;
      if (v > 250) bright++;
    }
  }
  return { mean: n ? sum / n : 128, dark: n ? dark / n : 0, bright: n ? bright / n : 0, lapVar: laplacianVariance(gray, w, h) };
}

/**
 * Segmentation "document vs fond" sans modèle appris : on modélise la couleur du fond
 * à partir des quatre coins, puis on cherche les grandes régions qui s'en écartent.
 * Cette passe complète Canny et aide sur les bureaux texturés / fonds colorés.
 */
function collectBackgroundDistanceQuads(rgb, w, h, cands, minAreaFrac) {
  // Cette passe comporte une boucle JS par pixel : on la borne à ~760 px puis on
  // remonte les coordonnées, ce qui garde un coût stable sur les photos 12/48 MP.
  const sc = Math.min(1, 760 / Math.max(w, h));
  if (sc < 0.999) {
    const sw = Math.max(1, Math.round(w * sc)), sh = Math.max(1, Math.round(h * sc));
    const sm = new cv.Mat();
    cv.resize(rgb, sm, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
    const tmp = [];
    collectBackgroundDistanceQuads(sm, sw, sh, tmp, minAreaFrac);
    sm.delete();
    for (const c of tmp) {
      c.q = c.q.map(([x, y]) => [x / sc, y / sc]);
      c.pts = c.pts.map(([x, y]) => [x / sc, y / sc]);
      c.score *= 0.98; // léger malus : candidat produit à plus basse résolution
      cands.push(c);
    }
    return;
  }
  const data = rgb.data;
  const patch = Math.max(3, Math.round(Math.min(w, h) * 0.055));
  const models = [];
  const rects = [
    [0, 0, patch, patch], [w - patch, 0, w, patch],
    [w - patch, h - patch, w, h], [0, h - patch, patch, h],
  ];
  for (const [x0, y0, x1, y1] of rects) {
    let sr = 0, sg = 0, sb = 0, n = 0;
    const st = Math.max(1, Math.floor(patch / 12));
    for (let y = y0; y < y1; y += st) for (let x = x0; x < x1; x += st) {
      const i = (y * w + x) * 3;
      sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++;
    }
    models.push([sr / n, sg / n, sb / n]);
  }
  const dist = new cv.Mat(h, w, cv.CV_8UC1);
  const dd = dist.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i3 = (y * w + x) * 3;
      const r = data[i3], g = data[i3 + 1], b = data[i3 + 2];
      const ds = [];
      for (const m of models) {
        const dr = r - m[0], dg = g - m[1], db = b - m[2];
        ds.push(Math.sqrt(dr * dr + dg * dg + db * db));
      }
      // Le 2e plus petit écart tolère qu'un coin de la photo soit déjà occupé
      // par la feuille (un modèle de coin contaminé ne neutralise pas le document entier).
      ds.sort((a, b) => a - b);
      dd[y * w + x] = Math.min(255, Math.round(ds[1] * 1.85));
    }
  }
  const mask = new cv.Mat();
  const k5 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5));
  const kc = Math.max(7, Math.round(Math.min(w, h) / 38)) | 1;
  const kl = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kc, kc));
  try {
    cv.GaussianBlur(dist, dist, new cv.Size(7, 7), 0);
    cv.threshold(dist, mask, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(mask, mask, cv.MORPH_OPEN, k5, new cv.Point(-1, -1), 1);
    cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kl, new cv.Point(-1, -1), 2);
    collectQuads(mask, w, h, cands, minAreaFrac);
    // Cas inverse : les coins appartiennent au document ou le fond est très clair.
    cv.bitwise_not(mask, mask);
    collectQuads(mask, w, h, cands, minAreaFrac);
  } finally { del(dist, mask, k5, kl); }
}

/** Carte de structures ressemblant à du texte : dark-on-light + connexions horizontales. */
function makeStructureMap(gray, w, h) {
  const bh = new cv.Mat(), th = new cv.Mat();
  const kw = Math.max(9, Math.round(w / 65)) | 1;
  const kh = Math.max(3, Math.round(h / 220)) | 1;
  const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kw, kh));
  const kc = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.max(5, Math.round(w / 120)) | 1, 3));
  cv.medianBlur(gray, bh, 3);
  cv.morphologyEx(bh, bh, cv.MORPH_BLACKHAT, k);
  // seuil plancher : le grain d'un fond uni ne doit pas passer pour du texte
  const otsu = cv.threshold(bh, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  if (otsu < 24) cv.threshold(bh, th, 24, 255, cv.THRESH_BINARY);
  cv.morphologyEx(th, th, cv.MORPH_CLOSE, kc, new cv.Point(-1, -1), 1);
  del(bh, k, kc);
  return th;
}

/* ------------------------------------------- v2.1 : raffinement par gradient
 * Principe inspiré des scanners récents (CamScanner & co) : une première passe
 * « sémantique » propose un quadrilatère approximatif, puis chaque côté est
 * recherché précisément dans une bande étroite, au sous-pixel, sur le profil de
 * gradient perpendiculaire. Le modèle de côté accepte une flèche (page courbe) :
 *   d(t) = c0 + c1·t + a·4t(1-t) + b·k·t(1-t)(2t-1)
 * La corde (c0 + c1·t) donne les coins, (a, b) la courbure du bord.
 */

function bilin(d, w, h, x, y) {
  if (x < 0) x = 0; else if (x > w - 1.001) x = w - 1.001;
  if (y < 0) y = 0; else if (y > h - 1.001) y = h - 1.001;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + w] * (1 - fx) + d[i + w + 1] * fx) * fy;
}

const CUB_K = 1 / 0.096225; // 1 / max|t(1-t)(2t-1)|
function bulgeBasis(t) { return [4 * t * (1 - t), t * (1 - t) * (2 * t - 1) * CUB_K]; }

function solveN(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    if (Math.abs(M[i][i]) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r][i] / M[i][i];
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Moindres carrés robustes (IRLS, Tukey) : y ≈ Σ c_k · f_k(t). */
function robustFit(S, basis, iters = 5) {
  const k = basis(0.5).length;
  let wts = S.map((s) => s.wt), coef = null, scale = 2;
  for (let it = 0; it < iters; it++) {
    const A = Array.from({ length: k }, () => new Array(k).fill(0)), b = new Array(k).fill(0);
    for (let i = 0; i < S.length; i++) {
      const wi = wts[i];
      if (wi <= 0) continue;
      const f = basis(S[i].t);
      for (let r = 0; r < k; r++) { b[r] += wi * f[r] * S[i].d; for (let c = 0; c < k; c++) A[r][c] += wi * f[r] * f[c]; }
    }
    const nc = solveN(A, b);
    if (!nc) break;
    coef = nc;
    const res = S.map((s) => { const f = basis(s.t); let v = 0; for (let r = 0; r < k; r++) v += coef[r] * f[r]; return s.d - v; });
    const abs = res.map(Math.abs).sort((x, y) => x - y);
    scale = Math.max(0.7, 1.4826 * abs[abs.length >> 1]);
    const cT = 4.685 * scale;
    wts = S.map((s, i) => { const u = res[i] / cT; return Math.abs(u) >= 1 ? 0 : s.wt * (1 - u * u) * (1 - u * u); });
  }
  if (!coef) return null;
  let inl = 0;
  for (const s of S) {
    const f = basis(s.t); let v = 0; for (let r = 0; r < f.length; r++) v += coef[r] * f[r];
    if (Math.abs(s.d - v) < 2.5 * scale) inl++;
  }
  return { coef, scale, inliers: inl / Math.max(1, S.length) };
}

/**
 * Cherche le bord réel le long d'un côté estimé, sur un canal (gris ou « papier »).
 * Renvoie la corde affinée (droite), la courbure et un indice de support.
 */
function fitSideGradient(chan, w, h, a, b, inward, band, n, allowCurve, prior = null) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  const [nx, ny] = inward;
  const B = Math.max(2, Math.ceil(band));
  const prof = new Float32Array(2 * B + 3);
  const g = new Float32Array(2 * B + 1);
  const raw = [];
  let sumP = 0, sumN = 0;
  for (let k = 0; k < n; k++) {
    const t = 0.04 + 0.92 * k / (n - 1);
    const off = prior ? prior(t) : 0;
    const px = a[0] + dx * t + nx * off, py = a[1] + dy * t + ny * off;
    for (let j = -B - 1; j <= B + 1; j++) prof[j + B + 1] = bilin(chan, w, h, px + nx * j, py + ny * j);
    let bp = 0, ip = 0, bn = 0, iN = 0;
    for (let j = -B; j <= B; j++) {
      const v = (prof[j + B + 2] - prof[j + B]) * 0.5; // intérieur - extérieur
      g[j + B] = v;
      const wd = 1 / (1 + Math.abs(j) / (B * 2.5));
      if (v * wd > bp) { bp = v * wd; ip = j; }
      if (-v * wd > bn) { bn = -v * wd; iN = j; }
    }
    const sub = (j, sgn) => {
      const i = j + B;
      if (i <= 0 || i >= 2 * B) return j;
      const y0 = sgn * g[i - 1], y1 = sgn * g[i], y2 = sgn * g[i + 1];
      const den = y0 - 2 * y1 + y2;
      return Math.abs(den) > 1e-6 ? j + Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : j;
    };
    raw.push({ t, off, p: [sub(ip, 1), bp], n: [sub(iN, -1), bn] });
    sumP += bp; sumN += bn;
  }
  const pol = sumP >= sumN ? 'p' : 'n';
  const strengths = raw.map((r) => r[pol][1]).sort((x, y) => x - y);
  const med = strengths[strengths.length >> 1] || 0;
  const thr = Math.max(3.5, med * 0.35);
  const S = [];
  let sumS = 0;
  for (const r of raw) {
    const [d, s] = r[pol];
    if (s < thr || Math.abs(d) >= B - 0.5) continue;
    S.push({ t: r.t, d: d + r.off, wt: Math.min(1, s / Math.max(8, med)) });
    sumS += s;
  }
  const res = { score: 0, support: 0, line: null, curve: { a: 0, b: 0 }, L };
  if (S.length < Math.max(6, n * 0.3)) return res;
  const lin = robustFit(S, (t) => [1, t]);
  if (!lin) return res;
  let c0 = lin.coef[0], c1 = lin.coef[1], ca = 0, cb = 0;
  if (allowCurve && (S.length >= n * 0.55 || (prior && S.length >= n * 0.4))) {
    const cur = robustFit(S, (t) => { const [b1, b2] = bulgeBasis(t); return [1, t, b1, b2]; });
    if (cur) {
      const [, , A, Bc] = cur.coef;
      const sig = Math.max(1.8, 0.008 * L);
      // courbure retenue seulement si nettement au-dessus du bruit et si le modèle explique mieux les points
      if ((Math.abs(A) > sig || Math.abs(Bc) > sig * 1.4) && cur.scale < lin.scale * 0.92 && Math.abs(A) < 0.22 * L && Math.abs(Bc) < 0.22 * L) {
        [c0, c1, ca, cb] = cur.coef;
      }
    }
  }
  const P0 = [a[0] + nx * c0, a[1] + ny * c0];
  const P1 = [b[0] + nx * (c0 + c1), b[1] + ny * (c0 + c1)];
  const ld = Math.hypot(P1[0] - P0[0], P1[1] - P0[1]) || 1;
  const keep = S.length / n;
  const meanS = sumS / S.length;
  res.support = clamp01(keep * lin.inliers * Math.min(1, meanS / 22));
  res.score = keep * meanS;
  res.line = { p: P0, d: [(P1[0] - P0[0]) / ld, (P1[1] - P0[1]) / ld] };
  // d est mesuré vers l'intérieur : flèche positive = bord bombé vers l'extérieur
  res.curve = { a: -ca / L, b: -cb / L };
  return res;
}

function quadCenter(q) { return [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4]; }

/**
 * Forme de chaque côté d'après les points du contour candidat (non convexifié) :
 * permet de suivre un bord concave/convexe dont la flèche dépasse la bande de recherche.
 */
function contourPriors(q, pts) {
  if (!pts || pts.length < 60) return null;
  const [cx, cy] = quadCenter(q);
  const sides = q.map((a, i) => {
    const b = q[(i + 1) % 4], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    let nx = -dy / L, ny = dx / L;
    if ((cx - (a[0] + b[0]) / 2) * nx + (cy - (a[1] + b[1]) / 2) * ny < 0) { nx = -nx; ny = -ny; }
    return { a, dx, dy, L, nx, ny, S: [] };
  });
  for (const p of pts) {
    let bi = -1, bd = Infinity, bt = 0, bdd = 0;
    for (let i = 0; i < 4; i++) {
      const s = sides[i], vx = p[0] - s.a[0], vy = p[1] - s.a[1];
      const t = (vx * s.dx + vy * s.dy) / (s.L * s.L), d = vx * s.nx + vy * s.ny;
      if (t < 0.03 || t > 0.97 || Math.abs(d) > 0.2 * s.L) continue;
      if (Math.abs(d) < bd) { bd = Math.abs(d); bi = i; bt = t; bdd = d; }
    }
    if (bi >= 0) sides[bi].S.push({ t: bt, d: bdd, wt: 1 });
  }
  let any = false;
  const out = sides.map((s) => {
    if (s.S.length < 24) return null;
    const f = robustFit(s.S, (t) => { const [b1, b2] = bulgeBasis(t); return [1, t, b1, b2]; });
    if (!f) return null;
    const [c0, c1, A, B] = f.coef;
    if (Math.abs(A) < 0.012 * s.L && Math.abs(B) < 0.016 * s.L) return null;
    any = true;
    return (t) => { const [b1, b2] = bulgeBasis(t); return c0 + c1 * t + A * b1 + B * b2; };
  });
  return any ? out : null;
}

function bulgePriors(q, curves) {
  if (!hasCurves(curves)) return null;
  return curves.map((c, i) => {
    if (!c || (!c.a && !c.b)) return null;
    const L = Math.hypot(q[(i + 1) % 4][0] - q[i][0], q[(i + 1) % 4][1] - q[i][1]);
    return (t) => { const [b1, b2] = bulgeBasis(t); return -(c.a * b1 + c.b * b2) * L; };
  });
}

function refineByGradient(chans, w, h, q, fast, bandScale = 1, allowCurve = true, priors = null) {
  const [cx, cy] = quadCenter(q);
  const diag = Math.hypot(q[2][0] - q[0][0], q[2][1] - q[0][1]) || 1;
  const sides = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    let nx = -dy / L, ny = dx / L;
    if ((cx - (a[0] + b[0]) / 2) * nx + (cy - (a[1] + b[1]) / 2) * ny < 0) { nx = -nx; ny = -ny; }
    const band = Math.max(3, Math.min(fast ? 14 : 30, L * (fast ? 0.028 : 0.042))) * bandScale;
    const n = fast ? 22 : Math.max(40, Math.min(120, Math.round(L / 10)));
    let best = null;
    for (const ch of chans) {
      const r = fitSideGradient(ch, w, h, a, b, [nx, ny], band, n, allowCurve, priors ? priors[i] : null);
      if (!best || r.score > best.score) best = r;
    }
    sides.push(best);
  }
  const out = q.map((old, i) => {
    const s1 = sides[(i + 3) % 4], s2 = sides[i];
    if (!s1.line || !s2.line) return old;
    const p = intersect(s1.line, s2.line);
    if (!p || p[0] < -w * 0.03 || p[0] > w * 1.03 || p[1] < -h * 0.03 || p[1] > h * 1.03) return old;
    if (Math.hypot(p[0] - old[0], p[1] - old[1]) > diag * 0.07) return old;
    return p;
  });
  const valid = angleOk(out) && polyArea(out) > w * h * 0.05;
  const fq = valid ? out : q;
  const curves = sides.map((s) => (s.line && s.support > 0.33 ? s.curve : { a: 0, b: 0 }));
  const support = sides.reduce((acc, s) => acc + s.support, 0) / 4;
  return { q: fq, curves, support, sides: sides.map((s) => s.support) };
}

/** Canaux de recherche du bord : luminance lissée + « papier » (1 - saturation). */
function gradientChannels(gray, rgb, fast) {
  const g = new cv.Mat(), hsv = new cv.Mat(), s = new cv.Mat(), pl = new cv.MatVector();
  const k = new cv.Size(fast ? 3 : 5, fast ? 3 : 5);
  try {
    cv.GaussianBlur(gray, g, k, 0);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    cv.split(hsv, pl);
    const sat = pl.get(1);
    cv.GaussianBlur(sat, s, k, 0);
    sat.delete();
    const a = new Uint8Array(g.data), b = new Uint8Array(s.data);
    for (let i = 0; i < b.length; i++) b[i] = 255 - b[i];
    return [a, b];
  } finally { del(g, hsv, s); pl.delete(); }
}

function hasCurves(c) { return Array.isArray(c) && c.some((s) => s && (Math.abs(s.a) > 1e-4 || Math.abs(s.b) > 1e-4)); }

function pointInQuad(q, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (c !== 0) { const s = c > 0 ? 1 : -1; if (sign && s !== sign) return false; sign = s; }
  }
  return true;
}

/** Reflets : proportion de pixels saturés à l'intérieur du document. */
function glareScore(gray, w, h, q) {
  const d = gray.data, step = Math.max(2, Math.round(Math.max(w, h) / 220));
  let n = 0, hot = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    if (!pointInQuad(q, x, y)) continue;
    n++;
    if (d[y * w + x] >= 251) hot++;
  }
  return n ? hot / n : 0;
}

function cutSide(nq) {
  const e = 0.006;
  if (Math.min(nq[0][1], nq[1][1]) < e) return 'haut';
  if (Math.max(nq[2][1], nq[3][1]) > 1 - e) return 'bas';
  if (Math.min(nq[0][0], nq[3][0]) < e) return 'gauche';
  if (Math.max(nq[1][0], nq[2][0]) > 1 - e) return 'droite';
  return '';
}

function buildQuality(best, second, gray, w, h, q) {
  const st = imageStats(gray, w, h);
  const area = polyArea(q) / (w * h);
  const persp = perspectiveScore(q);
  const normQ = q.map(([x, y]) => [x / w, y / h]);
  let margin = 1;
  for (const [x, y] of normQ) margin = Math.min(margin, x, y, 1 - x, 1 - y);
  const bc = best.borderContrast || 0;
  const geom = clamp01((best.rect - 0.55) / 0.42);
  const edge = clamp01(bc / 0.115);
  const sep = second ? clamp01(((best.final ?? best.score) - (second.final ?? second.score) + 0.04) / 0.34) : 0.82;
  const areaScore = area < 0.10 ? clamp01(area / 0.10) : area > 0.975 ? clamp01((1 - area) / 0.025) : 1;
  const support = best.support || 0;
  const confidence = clamp01(0.28 * geom + 0.24 * edge + 0.16 * sep + 0.12 * areaScore + 0.20 * clamp01(support / 0.6));
  const sharpness = clamp01(Math.max(st.lapVar / 260, bc / 0.085));
  const exposure = st.mean < 48 ? clamp01(st.mean / 48) : st.mean > 244 ? clamp01((255 - st.mean) / 11) : 1;
  const curves = best.curves || null;
  const curved = curves ? Math.max(...curves.map((c) => Math.max(Math.abs(c.a), Math.abs(c.b) * 0.7))) : 0;
  return {
    confidence, area, perspective: persp, margin, sharpness, exposure, support,
    brightness: st.mean, darkClip: st.dark, brightClip: st.bright,
    curved, glare: glareScore(gray, w, h, q), cut: cutSide(normQ),
  };
}

function detect({ w, h, buf, fast, prior, ml }) {
  const src = matFromBuf(w, h, buf);
  const gray = new cv.Mat(), closed = new cv.Mat(), blur = new cv.Mat(), rawBlur = new cv.Mat(), edges = new cv.Mat(), rawEdges = new cv.Mat(), th = new cv.Mat();
  const hsv = new cv.Mat(), rgb = new cv.Mat(), planes = new cv.MatVector(), rgbPlanes = new cv.MatVector();
  const kc = Math.max(5, Math.round(Math.max(w, h) / 105)) | 1;
  const ka = Math.max(17, Math.round(Math.min(w, h) / 18)) | 1;
  const k9 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kc, kc));
  const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  const k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  const cands = [];
  const mlOk = !!(ml && ml.quad && ml.score >= 0.3);
  const mlStrong = !!(mlOk && ml.score >= 0.78);
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, rawBlur, new cv.Size(5, 5), 0);

    // 1) Forme globale : fermeture morphologique pour effacer texte et petits détails.
    cv.morphologyEx(gray, closed, cv.MORPH_CLOSE, k9, new cv.Point(-1, -1), fast ? 1 : 2);
    cv.GaussianBlur(closed, blur, new cv.Size(5, 5), 0);

    const med = median(blur);
    const passes = fast ? [[0.66 * med, 1.33 * med], [20, 60]] : [[0.58 * med, 1.25 * med], [0.78 * med, 1.55 * med], [30, 90], [12, 42]];
    for (const [lo, hi] of passes) {
      cv.Canny(blur, edges, Math.max(0, lo), Math.min(255, hi));
      cv.dilate(edges, edges, k3, new cv.Point(-1, -1), fast ? 1 : 2);
      collectQuads(edges, w, h, cands, fast ? 0.12 : 0.075);
    }

    // 2) Canny sur l'image non "fermée" : meilleur accrochage aux vrais bords fins.
    const rawMed = median(rawBlur);
    cv.Canny(rawBlur, rawEdges, Math.max(8, rawMed * 0.45), Math.min(255, Math.max(35, rawMed * 1.35)));
    cv.dilate(rawEdges, edges, k3, new cv.Point(-1, -1), 1);
    collectQuads(edges, w, h, cands, fast ? 0.13 : 0.075);
    if ((!fast && !mlStrong) || cands.length < 2) collectHoughQuads(rawEdges, w, h, cands, fast ? 0.12 : 0.07, fast);

    // 2b) v2.1 : bords faibles (feuille blanche sur fond clair, bruit/texture).
    // Le filtre médian supprime grain et texture sans émousser le bord ; seuils Canny bas.
    if ((!fast && !mlStrong) || cands.length < 2) {
      const mb = new cv.Mat(), me = new cv.Mat();
      try {
        cv.medianBlur(gray, mb, fast ? 5 : 7);
        cv.GaussianBlur(mb, mb, new cv.Size(5, 5), 0);
        cv.Canny(mb, me, 10, 30);
        collectHoughQuads(me, w, h, cands, fast ? 0.12 : 0.07, fast);
        cv.dilate(me, me, k3, new cv.Point(-1, -1), 1);
        collectQuads(me, w, h, cands, fast ? 0.12 : 0.075);
      } finally { del(mb, me); }
    }

    // 3) Seuillage global (papier clair sur fond plus sombre).
    cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_CLOSE, k5, new cv.Point(-1, -1), 1);
    collectQuads(th, w, h, cands, fast ? 0.12 : 0.075);

    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    if (!fast && !mlStrong) {
      // 4) Seuillage adaptatif : feuille ombrée ou éclairée de travers.
      cv.adaptiveThreshold(rawBlur, th, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, ka, 7);
      cv.morphologyEx(th, th, cv.MORPH_CLOSE, k9, new cv.Point(-1, -1), 1);
      collectQuads(th, w, h, cands, 0.075);
      cv.bitwise_not(th, th);
      collectQuads(th, w, h, cands, 0.075);

      // 5) Contours couleur : feuille blanche sur fond clair mais teinté (bois, beige...).
      cv.split(rgb, rgbPlanes);
      const acc = cv.Mat.zeros(h, w, cv.CV_8UC1), e = new cv.Mat(), c2 = new cv.Mat();
      for (let i = 0; i < 3; i++) {
        const p = rgbPlanes.get(i);
        cv.morphologyEx(p, c2, cv.MORPH_CLOSE, k9, new cv.Point(-1, -1), 2);
        cv.GaussianBlur(c2, c2, new cv.Size(5, 5), 0);
        const m = median(c2);
        cv.Canny(c2, e, Math.max(0, 0.45 * m), Math.min(255, Math.max(35, 1.15 * m)));
        cv.bitwise_or(acc, e, acc);
        p.delete();
      }
      cv.dilate(acc, acc, k3, new cv.Point(-1, -1), 2);
      collectQuads(acc, w, h, cands, 0.075);
      del(acc, e, c2);

      // 6) Saturation faible = papier sur un fond coloré.
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      cv.split(hsv, planes);
      const sat = planes.get(1);
      cv.GaussianBlur(sat, sat, new cv.Size(7, 7), 0);
      cv.threshold(sat, th, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      cv.morphologyEx(th, th, cv.MORPH_OPEN, k5, new cv.Point(-1, -1), 1);
      cv.morphologyEx(th, th, cv.MORPH_CLOSE, k9, new cv.Point(-1, -1), 1);
      collectQuads(th, w, h, cands, 0.075);
      sat.delete();
    } else if (!cands.length) {
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      cv.split(hsv, planes);
      const sat = planes.get(1);
      cv.GaussianBlur(sat, sat, new cv.Size(7, 7), 0);
      cv.threshold(sat, th, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      collectQuads(th, w, h, cands, 0.12);
      sat.delete();
    }

    // 7) Segmentation fond/document par distance colorimétrique aux quatre coins.
    if ((!fast && !mlStrong) || cands.length < 2) collectBackgroundDistanceQuads(rgb, w, h, cands, fast ? 0.11 : 0.065);

    // 8) v2.2 : candidat neuronal (DocCornerNet) : compréhension globale de la scène,
    // la précision géométrique vient ensuite du raffinement sur les bords réels.
    if (mlOk) {
      const q = orderQuad(ml.quad.map(([x, y]) => [x * w, y * h]));
      const af = polyArea(q) / (w * h);
      if (angleOk(q) && af > 0.03) {
        const rect = quadRectScore(q);
        cands.push({ q, pts: null, score: 1.05 * Math.min(1, af) + 0.38 * rect, fill: 0.9, rect, ml: true });
      }
    }

    rescore(cands, gray, w, h, prior, mlOk ? ml : null);
    const frameStats = imageStats(gray, w, h);
    if (!cands.length) return { quad: null, confidence: 0, quality: null, frame: frameStats };
    cands.sort((a, b) => b.score - a.score);

    // 8) Raffinement précis des meilleurs candidats sur le gradient réel, puis arbitrage.
    const chans = gradientChannels(gray, rgb, fast);
    const K = fast ? 1 : Math.min(3, cands.length);
    for (let k = 0; k < K; k++) {
      const c = cands[k];
      const q0 = refineQuad(c.q, c.pts);
      // live : bords droits uniquement (affichage stable, pas de « splines » qui ondulent)
      let r = refineByGradient(chans, w, h, q0, fast, 1, !fast, fast ? null : contourPriors(q0, c.pts));
      if (!fast) {
        const r2 = refineByGradient(chans, w, h, r.q, false, 0.5, true, bulgePriors(r.q, r.curves));
        if (r2.support >= r.support * 0.9) r = r2;
      }
      c.fq = r.q; c.curves = r.curves; c.support = r.support;
      c.final = c.score + (fast ? 0.2 : 0.6) * r.support;
    }
    const top = cands.slice(0, K).sort((a, b) => b.final - a.final);
    const best = top[0];
    const second = top[1] || cands[K] || null;
    const qPx = best.fq;
    const quality = buildQuality(best, second, gray, w, h, qPx);
    const q = qPx.map(([x, y]) => [Math.min(1, Math.max(0, x / w)), Math.min(1, Math.max(0, y / h))]);
    return {
      quad: q, curves: hasCurves(best.curves) ? best.curves : null,
      score: best.final, confidence: quality.confidence, quality, frame: frameStats,
      source: best.ml ? 'ml' : 'cv', mlScore: mlOk ? ml.score : null,
    };
  } finally {
    del(src, gray, closed, blur, rawBlur, edges, rawEdges, th, hsv, rgb, k9, k3, k5);
    planes.delete(); rgbPlanes.delete();
  }
}

function scaleQuad(q, f) {
  const [cx, cy] = quadCenter(q);
  return q.map(([x, y]) => [cx + (x - cx) * f, cy + (y - cy) * f]);
}

/**
 * Départage les candidats : géométrie, contraste de bord, luminance, contenu.
 * v2.1 : « troisième juge » textuel (un crop qui coupe du texte est pénalisé)
 * et cohérence avec le contour suivi en direct (prior).
 */
function rescore(cands, gray, w, h, prior, ml = null) {
  const mq = ml ? orderQuad(ml.quad.map((p) => [...p])) : null;
  if (!cands.length) return;
  cands.sort((a, b) => b.score - a.score);
  const uniq = [];
  const tol = 0.018 * Math.max(w, h);
  for (const c of cands) {
    if (uniq.some((u) => u.q.every((p, i) => Math.hypot(p[0] - c.q[i][0], p[1] - c.q[i][1]) < tol))) continue;
    uniq.push(c);
    if (uniq.length >= 22) break;
  }
  const mask = new cv.Mat.zeros(h, w, cv.CV_8UC1), inv = new cv.Mat(), outer = new cv.Mat.zeros(h, w, cv.CV_8UC1), ring = new cv.Mat();
  const structure = makeStructureMap(gray, w, h);
  const totalStruct = cv.countNonZero(structure);
  const inter = new cv.Mat();
  const fill = (m, q) => {
    m.setTo(new cv.Scalar(0));
    const pts = cv.matFromArray(4, 1, cv.CV_32SC2, q.flat().map(Math.round));
    const vec = new cv.MatVector();
    vec.push_back(pts);
    cv.fillPoly(m, vec, new cv.Scalar(255));
    vec.delete(); pts.delete();
  };
  for (const c of uniq) {
    fill(mask, c.q);
    cv.bitwise_not(mask, inv);
    const mi = cv.mean(gray, mask)[0];
    const mo = cv.countNonZero(inv) > w * h * 0.01 ? cv.mean(gray, inv)[0] : mi;
    const bc = borderContrast(c.q, gray, w, h);
    const af = polyArea(c.q) / (w * h);
    c.borderContrast = bc.contrast;
    c.lightBias = bc.light;

    let structKeep = 0, cutPenalty = 0;
    if (totalStruct > 40) {
      cv.bitwise_and(structure, mask, inter);
      const sIn = cv.countNonZero(inter);
      structKeep = sIn / totalStruct;
      // Anneau juste à l'extérieur : s'il contient autant de texte que l'intérieur,
      // le candidat est probablement un cadre / tableau interne au document.
      const rad = Math.sqrt(polyArea(c.q)) / 2 || 1;
      fill(outer, scaleQuad(c.q, 1 + Math.min(0.12, 0.028 * Math.min(w, h) / rad)));
      cv.bitwise_xor(outer, mask, ring);
      const ringArea = cv.countNonZero(ring);
      if (ringArea > 50) {
        cv.bitwise_and(structure, ring, inter);
        const inDens = sIn / Math.max(1, cv.countNonZero(mask));
        const ringDens = cv.countNonZero(inter) / ringArea;
        if (inDens > 0.008) cutPenalty = clamp01((ringDens / inDens - 0.25) / 0.75);
      }
    }
    c.structureKeep = structKeep;
    c.cutPenalty = cutPenalty;

    c.score += 1.18 * bc.contrast + 0.34 * Math.max(-0.2, bc.light) + 0.24 * Math.max(0, (mi - mo) / 255) + 0.24 * c.rect;
    if (totalStruct > 40) c.score += 0.18 * Math.pow(structKeep, 0.65);
    c.score -= 0.5 * cutPenalty;
    if (af > 0.90) c.score += 0.06;
    if (af > 0.985) c.score -= 0.18;
    if (prior) {
      let m = 0;
      for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(c.q[i][0] / w - prior[i][0], c.q[i][1] / h - prior[i][1]));
      c.score += 0.4 * clamp01(1 - m / 0.07);
    }
    if (mq) {
      // accord avec le réseau de neurones (pondéré par sa confiance)
      let m = 0;
      for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(c.q[i][0] / w - mq[i][0], c.q[i][1] / h - mq[i][1]));
      c.mlAgree = clamp01(1 - m / 0.06);
      c.score += 0.7 * ml.score * c.mlAgree;
      // désaccord franc avec un réseau très confiant : candidat peu plausible (cadre, fond...)
      if (ml.score > 0.85) c.score -= 0.45 * ml.score * clamp01((m - 0.2) / 0.15);
    }
  }
  del(mask, inv, outer, ring, structure, inter);
  // Bloc de contenu (plus sombre que son entourage) contenu dans un candidat clair plus grand :
  // c'est le texte/tableau de la page, pas la page.
  for (const b of uniq) {
    if (!(b.lightBias < -0.015)) continue;
    const ab = polyArea(b.q);
    const host = uniq.find((a) => a !== b && a.lightBias > 0.015 && a.borderContrast > 0.025 &&
      polyArea(a.q) > ab * 1.15 && b.q.every(([x, y]) => pointInQuad(a.q, x, y)));
    if (host) b.score -= 0.6;
  }
  cands.length = 0;
  cands.push(...uniq);
}

/** Affine les coins : régression d'une droite par côté sur les points du contour, puis intersections. */
function fitSide(a, b, pts) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  const ux = dx / L, uy = dy / L;
  const band = Math.max(3, 0.025 * L);
  const sel = [];
  for (const p of pts) {
    const vx = p[0] - a[0], vy = p[1] - a[1];
    const t = vx * ux + vy * uy, dn = Math.abs(-vx * uy + vy * ux);
    if (t > 0.08 * L && t < 0.92 * L && dn < band) sel.push(p);
  }
  if (sel.length < 8) return { p: a, d: [ux, uy] };
  return pcaLine(sel, [ux, uy], a);
}

function pcaLine(sel, expectedDir, fallbackPoint) {
  if (!sel || sel.length < 6) return { p: fallbackPoint, d: expectedDir };
  let mx = 0, my = 0;
  for (const p of sel) { mx += p[0]; my += p[1]; }
  mx /= sel.length; my /= sel.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of sel) { const x = p[0] - mx, y = p[1] - my; sxx += x * x; sxy += x * y; syy += y * y; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let d = [Math.cos(ang), Math.sin(ang)];
  if (d[0] * expectedDir[0] + d[1] * expectedDir[1] < 0) d = [-d[0], -d[1]];
  return { p: [mx, my], d };
}

function intersect(l1, l2) {
  const [x1, y1] = l1.p, [dx1, dy1] = l1.d, [x2, y2] = l2.p, [dx2, dy2] = l2.d;
  const den = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((x2 - x1) * dy2 - (y2 - y1) * dx2) / den;
  return [x1 + t * dx1, y1 + t * dy1];
}

function refineQuad(q, pts) {
  if (!pts || pts.length < 40) return q;
  const lines = [0, 1, 2, 3].map((i) => fitSide(q[i], q[(i + 1) % 4], pts));
  const diag = Math.hypot(q[2][0] - q[0][0], q[2][1] - q[0][1]);
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  return q.map((old, i) => {
    const p = intersect(lines[(i + 3) % 4], lines[i]);
    if (!p || Math.hypot(p[0] - old[0], p[1] - old[1]) > diag * 0.08) return old;
    const vx = cx - p[0], vy = cy - p[1], vl = Math.hypot(vx, vy) || 1;
    return [p[0] + vx / vl * 1.5, p[1] + vy / vl * 1.5];
  });
}

/* ---------------------------------------------------------- redressement */

function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

/** Longueur d'un côté courbe (approximation de l'arc parabolique). */
function arcLen(L, c) { return c ? L * (1 + (8 / 3) * c.a * c.a + 0.6 * c.b * c.b) : L; }

function straightWarp(src, pts, W, H) {
  const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, pts.flat());
  const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W - 1, 0, W - 1, H - 1, 0, H - 1]);
  const M = cv.getPerspectiveTransform(srcTri, dstTri);
  const dst = new cv.Mat();
  cv.warpPerspective(src, dst, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
  del(srcTri, dstTri, M);
  return dst;
}

/* -------------------------------------------- v2.4.3 : restes de fond au pourtour */

function medianOf(a) {
  if (!a.length) return 0;
  const s = Float32Array.from(a).sort();
  return s[s.length >> 1];
}

/** Couleurs par segment d'un côté : interpolation entre centres de segments, trous comblés. */
function fillSegs(segs) {
  const n = segs.length;
  if (!segs.some(Boolean)) return null;
  const out = segs.slice();
  for (let k = 0; k < n; k++) {
    if (out[k]) continue;
    let best = null, bd = 1e9;
    for (let j = 0; j < n; j++) if (segs[j] && Math.abs(j - k) < bd) { bd = Math.abs(j - k); best = segs[j]; }
    out[k] = best;
  }
  return out;
}

function segColor(segs, t) {
  const n = segs.length, f = Math.min(n - 1, Math.max(0, t * n - 0.5));
  const k = Math.floor(f), u = f - k, a = segs[k], b = segs[Math.min(n - 1, k + 1)];
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}

/**
 * Supprime les restes de fond (table, ombre) sur le pourtour de la page redressée.
 * - couleur du FOND : échantillonnée dans la photo, juste à l'extérieur de chaque côté du quadrilatère ;
 * - couleur du PAPIER : échantillonnée dans la page redressée, un peu à l'intérieur de chaque côté ;
 * - un pixel du pourtour (≤ 5 %) plus proche du fond que du papier, relié au bord de l'image,
 *   est repeint couleur papier (plus un liseré de 2-3 px pour la transition / l'ombre).
 * Côtés sans fond visible (page qui touche le cadre) ou fond de même couleur que le papier : ignorés.
 * src, dst : RGBA. pts : coins dans src (haut-gauche, haut-droit, bas-droit, bas-gauche).
 */
function trimBackground(src, pts, dst) {
  const W = dst.cols, H = dst.rows, sw = src.cols, sh = src.rows;
  if (W < 24 || H < 24) return;
  const sd = src.data, dd = dst.data;
  const SEG = 8;
  const m = Math.min(W, H);
  // v2.5.5 : profondeur traitée portée de 5 à 8 % (bande de clavier / table au-dessus de la page,
  // cadrage un peu large), coins jusqu'à 10 % ; liserés de bord (markEdgeLines) : 5 %.
  const D = Math.max(3, Math.round(m * 0.08));
  const D2 = Math.max(D, Math.min(Math.round(m * 0.10), Math.floor(m / 2) - 12));
  const DE = Math.max(3, Math.round(m * 0.05));
  const P0 = Math.round(m * 0.11), P1 = Math.round(m * 0.15); // bande de référence papier
  const SH = Math.max(2, Math.round(m * 0.009));         // liseré d'ombre collé au bord
  const [cx, cy] = quadCenter(pts);
  const sdiag = Math.hypot(sw, sh);

  // pixel (côté s, abscisse t ∈ [0,1], profondeur d) -> coordonnées dans dst
  const at = (s, t, d) => {
    if (s === 0) return [t * (W - 1), d];
    if (s === 1) return [W - 1 - d, t * (H - 1)];
    if (s === 2) return [(1 - t) * (W - 1), H - 1 - d];
    return [d, (1 - t) * (H - 1)];
  };

  const bgS = [], paperS = [];
  for (let s = 0; s < 4; s++) {
    const a = pts[s], b = pts[(s + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    let nx = -dy / L, ny = dx / L;
    if ((cx - (a[0] + b[0]) / 2) * nx + (cy - (a[1] + b[1]) / 2) * ny > 0) { nx = -nx; ny = -ny; } // vers l'extérieur
    const bgSeg = [], pSeg = [];
    for (let k = 0; k < SEG; k++) {
      const R = [], G = [], B = [];
      for (let i = 0; i < 12; i++) {
        const t = (k + 0.08 + 0.84 * i / 11) / SEG;
        const px = a[0] + dx * t, py = a[1] + dy * t;
        for (const off of [0.012, 0.02, 0.03, 0.04]) {
          const x = Math.round(px + nx * off * sdiag), y = Math.round(py + ny * off * sdiag);
          if (x < 0 || y < 0 || x >= sw || y >= sh) continue;
          const o = (y * sw + x) * 4;
          R.push(sd[o]); G.push(sd[o + 1]); B.push(sd[o + 2]);
        }
      }
      bgSeg.push(R.length >= 16 ? [medianOf(R), medianOf(G), medianOf(B)] : null);
      // papier : pixels clairs de la bande de référence (le texte est écarté)
      const S = [];
      for (let i = 0; i < 16; i++) {
        const t = (k + 0.06 + 0.88 * i / 15) / SEG;
        for (let d = P0; d <= P1; d += Math.max(1, Math.round((P1 - P0) / 4))) {
          const [x, y] = at(s, t, d);
          const o = (Math.round(y) * W + Math.round(x)) * 4;
          S.push([dd[o], dd[o + 1], dd[o + 2], dd[o] * 0.3 + dd[o + 1] * 0.59 + dd[o + 2] * 0.11]);
        }
      }
      S.sort((u, v) => v[3] - u[3]);
      const top = S.slice(0, Math.max(4, Math.round(S.length * 0.3)));
      pSeg.push([medianOf(top.map((v) => v[0])), medianOf(top.map((v) => v[1])), medianOf(top.map((v) => v[2]))]);
    }
    // papier : un segment très différent du reste du côté (bandeau coloré, photo) prend la valeur du côté
    const pm = [0, 1, 2].map((c) => medianOf(pSeg.map((v) => v[c])));
    for (let k = 0; k < SEG; k++) {
      const v = pSeg[k];
      if (Math.hypot(v[0] - pm[0], v[1] - pm[1], v[2] - pm[2]) > 35) pSeg[k] = pm;
    }
    bgS.push(fillSegs(bgSeg));
    paperS.push(pSeg);
  }

  const mask = new cv.Mat.zeros(H, W, cv.CV_8UC1);
  const md = mask.data;
  const GAP = Math.max(1, Math.round(m * 0.0015)); // tolérance (grain du bois, bruit)
  let any = false;
  for (let s = 0; s < 4; s++) {
    const bg = bgS[s], pp = paperS[s];
    if (!bg) continue;
    // fond et papier distincts ? (sinon le reste de fond est invisible : rien à faire)
    let sep = 0;
    for (let k = 0; k < SEG; k++) sep += Math.hypot(bg[k][0] - pp[k][0], bg[k][1] - pp[k][1], bg[k][2] - pp[k][2]);
    if (sep / SEG < 24) continue;
    const len = s % 2 === 0 ? W : H;
    const step = s === 0 ? W : s === 1 ? -1 : s === 2 ? -W : 1;
    let marked = 0;
    for (let i = 0; i < len; i++) {
      const t = i / (len - 1);
      const p0 = s === 0 ? i : s === 1 ? i * W + W - 1 : s === 2 ? (H - 1) * W + (W - 1 - i) : (H - 1 - i) * W;
      const B = segColor(bg, t), Pc = segColor(pp, t);
      const Lp = Pc[0] * 0.3 + Pc[1] * 0.59 + Pc[2] * 0.11;
      const thr = Math.max(20, 0.3 * Math.hypot(B[0] - Pc[0], B[1] - Pc[1], B[2] - Pc[2])), thr2 = thr * thr;
      // plage continue de « fond » partant du bord ; une plage qui atteint la limite D
      // signale un contenu coloré du document (bandeau, photo), pas du fond : ignorée
      const corner = i < D2 + GAP || i > len - 1 - D2 - GAP;
      const Dl = corner ? D2 : D;
      let last = -1, gap = 0, d = 0;
      for (; d < Dl; d++) {
        const o = (p0 + d * step) * 4;
        const r = dd[o], g = dd[o + 1], b = dd[o + 2];
        const pr = r - Pc[0], pg = g - Pc[1], pb = b - Pc[2];
        const dP2 = pr * pr + pg * pg + pb * pb;
        let isBg = false;
        if (dP2 >= thr2) {
          const br = r - B[0], bg2 = g - B[1], bb = b - B[2];
          isBg = br * br + bg2 * bg2 + bb * bb < 0.5625 * dP2 || (d < SH && r * 0.3 + g * 0.59 + b * 0.11 < 0.8 * Lp);
        }
        if (isBg) { last = d; gap = 0; } else if (++gap > GAP) break;
      }
      // coins : la ligne longe le reste de fond de l'autre côté, elle peut légitimement atteindre D
      if (last < 0 || (!corner && d >= D && last >= D - 1 - GAP)) continue;
      for (let k = 0; k <= last; k++) md[p0 + k * step] = 255;
      marked += last + 1;
    }
    // garde-fou : trop de « fond » sur ce côté = contenu du document, pas du fond
    if (marked > 0.6 * len * D) {
      for (let i = 0; i < len; i++) {
        const p0 = s === 0 ? i : s === 1 ? i * W + W - 1 : s === 2 ? (H - 1) * W + (W - 1 - i) : (H - 1 - i) * W;
        for (let k = 0; k < D2; k++) md[p0 + k * step] = 0;
      }
    } else if (marked) any = true;
  }
  // v2.4.4 : bord de feuille « fantôme » quand le fond ressemble au papier (autre feuille dessous,
  // table blanche) : seul reste visible le liseré du bord (ombre grise/beige, souvent ondulé).
  if (markEdgeLines(dd, md, W, H, paperS, DE, m)) any = true;
  if (!any) { mask.delete(); return; }

  // fermeture : relie les lignes voisines (grain du fond, lignes isolées rejetées)
  const kc = Math.max(3, Math.round(m * 0.004)) | 1;
  const k1 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kc, kc));
  // opérations limitées aux 4 bandes du pourtour (l'image entière coûterait ~10x plus)
  const kd = Math.max(3, Math.round(m * 0.003) * 2 + 1);
  const BW = Math.min(Math.floor(m / 2), D2 + kc + kd + 2);
  const rects = [[0, 0, W, BW], [0, H - BW, W, BW], [0, 0, BW, H], [W - BW, 0, BW, H]];
  const onBands = (fn) => {
    for (const [x, y, w, h] of rects) {
      const r = mask.roi(new cv.Rect(x, y, w, h));
      try { fn(r); } finally { r.delete(); }
    }
  };
  onBands((r) => cv.morphologyEx(r, r, cv.MORPH_CLOSE, k1));
  // liseré de transition (bord flou / ombre de la feuille)
  const k2 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kd, kd));
  onBands((r) => cv.dilate(r, r, k2));

  // repeint : chaque ligne perpendiculaire au bord reprend la couleur du premier pixel
  // de page qui suit la zone masquée (papier, ou bandeau coloré prolongé), lissée le long du bord
  const lim = Math.min(D2 + kd, Math.floor(m / 2) - 10);
  // plusieurs passes : les coins (deux restes de fond qui se croisent) se remplissent une fois
  // les côtés repeints
  for (let pass = 0; pass < 3; pass++) for (let s = 0; s < 4; s++) {
    const len = s % 2 === 0 ? W : H;
    const step = s === 0 ? W : s === 1 ? -1 : s === 2 ? -W : 1;
    const first = new Int32Array(len), col = new Float32Array(len * 3);
    let n = 0;
    for (let i = 0; i < len; i++) {
      const p0 = s === 0 ? i : s === 1 ? i * W + W - 1 : s === 2 ? (H - 1) * W + (W - 1 - i) : (H - 1 - i) * W;
      let d = 0;
      while (d < lim && md[p0 + d * step]) d++;
      first[i] = d >= lim ? 0 : d;
      if (!first[i]) continue;
      n++;
      // pixel le plus clair juste après la zone (évite de prolonger un caractère)
      let bo = -1, bl = -1;
      for (let k = d + 1; k <= d + 8 && k < m / 2; k++) {
        const o = (p0 + k * step) * 4, L = dd[o] * 0.3 + dd[o + 1] * 0.59 + dd[o + 2] * 0.11;
        if (L > bl) { bl = L; bo = o; }
      }
      if (bo < 0) { first[i] = 0; continue; }
      col[i * 3] = dd[bo]; col[i * 3 + 1] = dd[bo + 1]; col[i * 3 + 2] = dd[bo + 2];
    }
    if (!n) continue;
    const R = 4;
    for (let i = 0; i < len; i++) {
      if (!first[i]) continue;
      let r = 0, g = 0, b = 0, c = 0;
      for (let j = Math.max(0, i - R); j <= Math.min(len - 1, i + R); j++) {
        if (!first[j]) continue;
        r += col[j * 3]; g += col[j * 3 + 1]; b += col[j * 3 + 2]; c++;
      }
      r /= c; g /= c; b /= c;
      const p0 = s === 0 ? i : s === 1 ? i * W + W - 1 : s === 2 ? (H - 1) * W + (W - 1 - i) : (H - 1 - i) * W;
      for (let d = 0; d < first[i]; d++) { const q = p0 + d * step, o = q * 4; dd[o] = r; dd[o + 1] = g; dd[o + 2] = b; md[q] = 0; }
    }
  }
  del(mask, k1, k2);
}

/**
 * Liserés parallèles au bord, à moins de D du bord : ombre / tranche d'une feuille (la sienne ou
 * celles empilées dessous).
 * v2.5.4 (plus prudent : un titre courant gris avait été entamé) :
 * - « contenu » = tout pixel nettement plus sombre que le papier (< 60 %) : encre, texte gris, filets ;
 * - liseré candidat = non-papier mais clair, à plus de 3 px de tout contenu (les bords
 *   anticrénelés des lettres sont exclus) ;
 * - liseré retenu = structure longue et continue le long du bord (le texte, fragmenté, est rejeté) ;
 * - effacement uniquement d'une suite continue « fond clair / liserés retenus » partant du bord :
 *   dès qu'autre chose apparaît (contenu, texture), on s'arrête. Rien d'imprimé n'est jamais touché.
 */
function markEdgeLines(dd, md, W, H, paperS, D, m) {
  const TH = Math.max(1, Math.round(m * 0.0012));        // tolérance perpendiculaire (ondulation)
  const WMAX = Math.max(3, Math.round(m * 0.008));       // épaisseur maximale d'un liseré
  const R = 3;                                           // distance minimale au contenu
  let total = 0;
  for (let s = 0; s < 4; s++) {
    const pp = paperS[s];
    const len = s % 2 === 0 ? W : H;
    const step = s === 0 ? W : s === 1 ? -1 : s === 2 ? -W : 1;
    const L0 = Math.max(12, Math.round(len * 0.035));    // longueur minimale d'un liseré
    const p0Of = (i) => (s === 0 ? i : s === 1 ? i * W + W - 1 : s === 2 ? (H - 1) * W + (W - 1 - i) : (H - 1 - i) * W);
    // 0 = papier / fond clair, 1 = liseré candidat, 2 = contenu
    const cls = new Uint8Array(len * D);
    let nc = 0;
    for (let i = 0; i < len; i++) {
      const Pc = segColor(pp, i / (len - 1));
      const Lp = Pc[0] * 0.3 + Pc[1] * 0.59 + Pc[2] * 0.11;
      const p0 = p0Of(i);
      for (let d = 0; d < D; d++) {
        const o = (p0 + d * step) * 4;
        const r = dd[o], g = dd[o + 1], b = dd[o + 2];
        const L = r * 0.3 + g * 0.59 + b * 0.11;
        if (L < 0.6 * Lp) { cls[i * D + d] = 2; continue; }
        const pr = r - Pc[0], pg = g - Pc[1], pb = b - Pc[2];
        if (pr * pr + pg * pg + pb * pb > 324 && L < Lp + 6) cls[i * D + d] = 1;
      }
    }
    // candidats trop proches d'un contenu -> contenu (franges de lettres, bavures)
    for (let i = 0; i < len; i++) {
      for (let d = 0; d < D; d++) {
        if (cls[i * D + d] !== 1) continue;
        let near = false;
        for (let di = -R; di <= R && !near; di++) {
          const ii = i + di;
          if (ii < 0 || ii >= len) continue;
          for (let e = Math.max(0, d - R); e <= Math.min(D - 1, d + R); e++) if (cls[ii * D + e] === 2) { near = true; break; }
        }
        if (near) cls[i * D + d] = 3; // 3 = frange de contenu (traitée comme contenu)
        else nc++;
      }
    }
    if (nc < L0) continue;
    // épaississement perpendiculaire (±TH) des candidats, puis plages longues le long du bord
    const thick = new Uint8Array(len * D);
    for (let i = 0; i < len; i++) {
      for (let d = 0; d < D; d++) {
        if (cls[i * D + d] !== 1) continue;
        for (let e = Math.max(0, d - TH); e <= Math.min(D - 1, d + TH); e++) thick[i * D + e] = 1;
      }
    }
    const kept = new Uint8Array(len * D);
    for (let d = 0; d < D; d++) {
      let start = -1;
      for (let i = 0; i <= len; i++) {
        const on = i < len && thick[i * D + d];
        if (on && start < 0) start = i;
        else if (!on && start >= 0) {
          if (i - start >= L0) {
            for (let j = start; j < i; j++) {
              for (let e = Math.max(0, d - TH); e <= Math.min(D - 1, d + TH); e++) if (cls[j * D + e] === 1) kept[j * D + e] = 1;
            }
          }
          start = -1;
        }
      }
    }
    // effacement : suite continue depuis le bord de pixels clairs (0) et de liserés retenus
    let marked = 0;
    for (let i = 0; i < len; i++) {
      let last = -1, run = 0, gap = 0, d = 0;
      for (; d < D; d++) {
        const k = i * D + d, c = cls[k];
        if (kept[k]) { last = d; run++; if (run > WMAX) { last = -1; break; } gap = 0; continue; }
        run = 0;
        if (c === 0) { gap = 0; continue; }
        if (c === 1 && ++gap <= TH + 1) continue; // petite coupure dans un liseré
        break;                                     // contenu, frange ou texture : stop
      }
      if (last < 0 || last >= D - 2 - TH) continue;
      const end = Math.min(D - 1, last + TH + 1);
      const p0 = p0Of(i);
      for (let e = 0; e <= end; e++) md[p0 + e * step] = 255;
      marked += end + 1;
    }
    total += marked;
  }
  return total > 0;
}

function warp(w, h, buf, quad, rot, maxSide, curves, trim = true) {
  let src = matFromBuf(w, h, buf);
  let pts = quad.map(([x, y]) => [x * w, y * h]);
  const cv4 = hasCurves(curves) ? curves : null;
  const c = cv4 || [null, null, null, null];
  let W = Math.max(arcLen(dist(pts[0], pts[1]), c[0]), arcLen(dist(pts[3], pts[2]), c[2]));
  let H = Math.max(arcLen(dist(pts[1], pts[2]), c[1]), arcLen(dist(pts[0], pts[3]), c[3]));
  // pré-réduction de la source (antialiasing) si la sortie est plus petite
  const s = Math.min(1, maxSide / Math.max(W, H));
  if (s < 0.95) {
    const small = new cv.Mat();
    cv.resize(src, small, new cv.Size(Math.round(w * s), Math.round(h * s)), 0, 0, cv.INTER_AREA);
    src.delete(); src = small;
    pts = pts.map(([x, y]) => [x * s, y * s]);
    W *= s; H *= s;
  }
  // accroche au format A4 seulement si vraiment proche (±3,5 %) : évite de déformer reçus/cartes
  const r = H / W, A4 = Math.SQRT2;
  if (Math.abs(r - A4) / A4 < 0.035) H = W * A4;
  else if (Math.abs(r - 1 / A4) * A4 < 0.035) H = W / A4;
  W = Math.max(8, Math.round(W)); H = Math.max(8, Math.round(H));

  let dst;
  if (cv4) {
    try { dst = curvedWarp(src, pts, W, H, cv4); }
    catch (e) { dst = straightWarp(src, pts, W, H); } // sécurité : jamais sacrifier une page plane à un dewarp instable
  } else dst = straightWarp(src, pts, W, H);
  if (trim) {
    try { trimBackground(src, pts, dst); } catch (e) { /* jamais bloquant */ }
  }
  del(src);

  const out = rotateMat(dst, rot);
  const res = { w: out.cols, h: out.rows, base: new Uint8Array(out.data) };
  out.delete();
  return res;
}

/**
 * v2.5 : page aplatie par grille UVDoc (nœuds normalisés 0-1 dans la photo d'origine).
 * v2.5.2 : + suppression des restes de fond au pourtour (même traitement que warp()).
 */
function gridWarp(w, h, buf, grid, rot, maxSide, trim = true) {
  const { nx, ny, pts } = grid;
  let src = matFromBuf(w, h, buf);
  const X = new Float32Array(nx * ny), Y = new Float32Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) { X[k] = pts[2 * k] * w; Y[k] = pts[2 * k + 1] * h; }
  // taille de sortie : longueur moyenne des lignes / colonnes de la grille
  let rl = 0, cl = 0;
  for (let j = 0; j < ny; j++) for (let i = 1; i < nx; i++) { const k = j * nx + i; rl += Math.hypot(X[k] - X[k - 1], Y[k] - Y[k - 1]); }
  for (let i = 0; i < nx; i++) for (let j = 1; j < ny; j++) { const k = j * nx + i; cl += Math.hypot(X[k] - X[k - nx], Y[k] - Y[k - nx]); }
  let W = rl / ny, H = cl / nx;
  const s = Math.min(1, maxSide / Math.max(W, H));
  if (s < 0.95) {
    const small = new cv.Mat();
    cv.resize(src, small, new cv.Size(Math.round(w * s), Math.round(h * s)), 0, 0, cv.INTER_AREA);
    src.delete(); src = small;
    for (let k = 0; k < X.length; k++) { X[k] *= s; Y[k] *= s; }
    W *= s; H *= s;
  }
  const r = H / W, A4 = Math.SQRT2;
  if (Math.abs(r - A4) / A4 < 0.035) H = W * A4;
  else if (Math.abs(r - 1 / A4) * A4 < 0.035) H = W / A4;
  W = Math.max(8, Math.round(W)); H = Math.max(8, Math.round(H));
  const dst = remapGrid(src, X, Y, nx, ny, W, H);
  if (trim) {
    // pourtour de la grille ≈ quadrilatère des 4 nœuds d'angle (pour échantillonner le fond)
    const c = [0, nx - 1, nx * ny - 1, nx * (ny - 1)].map((k) => [X[k], Y[k]]);
    try { trimBackground(src, c, dst); } catch (e) { /* jamais bloquant */ }
  }
  del(src);
  const out = rotateMat(dst, rot);
  const res = { w: out.cols, h: out.rows, base: new Uint8Array(out.data) };
  out.delete();
  return res;
}

/**
 * Pré-redressement pour UVDoc : homographie des 4 coins élargis (marge) vers outW × outH.
 * Renvoie l'image et la matrice M (pixel pré-redressé -> pixel source).
 */
function prewarp({ w, h, buf, quad, outW, outH, margin }) {
  const src = matFromBuf(w, h, buf);
  const q = quad.map(([x, y]) => [x * w, y * h]);
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const e = q.map(([x, y]) => [cx + (x - cx) * margin, cy + (y - cy) * margin]);
  const a = cv.matFromArray(4, 1, cv.CV_32FC2, e.flat());
  const b = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW - 1, 0, outW - 1, outH - 1, 0, outH - 1]);
  const Mf = cv.getPerspectiveTransform(a, b);
  const Mi = cv.getPerspectiveTransform(b, a);
  const dst = new cv.Mat();
  cv.warpPerspective(src, dst, Mf, new cv.Size(outW, outH), cv.INTER_AREA, cv.BORDER_REPLICATE, new cv.Scalar());
  const res = { w: outW, h: outH, buf: new Uint8ClampedArray(dst.data).buffer, M: Array.from(Mi.data64F) };
  del(src, a, b, Mf, Mi, dst);
  return res;
}

/**
 * Aplatissement d'une page courbe : homographie des 4 coins (perspective) + correction
 * des bords courbes interpolée à l'intérieur (patch de Coons sur les déplacements).
 * Remappage par bandes pour limiter la mémoire (iPhone).
 */
function curvedWarp(src, pts, W, H, curves) {
  const a = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W - 1, 0, W - 1, H - 1, 0, H - 1]);
  const b = cv.matFromArray(4, 1, cv.CV_32FC2, pts.flat());
  const Mm = cv.getPerspectiveTransform(a, b); // sortie -> source
  const M = Array.from(Mm.data64F);
  del(a, b, Mm);
  const proj = (x, y) => { const z = M[6] * x + M[7] * y + M[8]; return [(M[0] * x + M[1] * y + M[2]) / z, (M[3] * x + M[4] * y + M[5]) / z]; };
  const [cx, cy] = quadCenter(pts);
  const S = [0, 1, 2, 3].map((i) => {
    const p = pts[i], q = pts[(i + 1) % 4];
    const dx = q[0] - p[0], dy = q[1] - p[1], L = Math.hypot(dx, dy) || 1;
    let nx = dy / L, ny = -dx / L;
    if (((p[0] + q[0]) / 2 - cx) * nx + ((p[1] + q[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
    const cc = curves[i] || { a: 0, b: 0 };
    return { p, dx, dy, L, nx, ny, ca: cc.a || 0, cb: cc.b || 0 };
  });
  const disp = (s, pt) => {
    if (!s.ca && !s.cb) return [0, 0];
    const t = clamp01(((pt[0] - s.p[0]) * s.dx + (pt[1] - s.p[1]) * s.dy) / (s.L * s.L));
    const [b1, b2] = bulgeBasis(t);
    const o = (s.ca * b1 + s.cb * b2) * s.L;
    return [s.nx * o, s.ny * o];
  };
  const gw = 64, gh = Math.max(8, Math.round(64 * H / W));
  const GX = new Float32Array((gw + 1) * (gh + 1)), GY = new Float32Array((gw + 1) * (gh + 1));
  for (let j = 0; j <= gh; j++) {
    const v = j / gh, y = v * (H - 1);
    const dL = disp(S[3], proj(0, y)), dR = disp(S[1], proj(W - 1, y));
    for (let i = 0; i <= gw; i++) {
      const u = i / gw, x = u * (W - 1);
      const p = proj(x, y);
      const dT = disp(S[0], proj(x, 0)), dB = disp(S[2], proj(x, H - 1));
      const k = j * (gw + 1) + i;
      const xx = p[0] + (1 - v) * dT[0] + v * dB[0] + (1 - u) * dL[0] + u * dR[0];
      const yy = p[1] + (1 - v) * dT[1] + v * dB[1] + (1 - u) * dL[1] + u * dR[1];
      if (!Number.isFinite(xx) || !Number.isFinite(yy) || xx < -src.cols * 0.12 || xx > src.cols * 1.12 || yy < -src.rows * 0.12 || yy > src.rows * 1.12) {
        throw new Error('grille de dewarp invalide');
      }
      GX[k] = xx; GY[k] = yy;
    }
  }
  return remapGrid(src, GX, GY, gw + 1, gh + 1, W, H);
}

/**
 * Remappage piloté par une grille grossière (nx × ny nœuds = coordonnées source en pixels),
 * interpolée bilinéairement à la taille de sortie W × H, par bandes (mémoire iPhone).
 */
function remapGrid(src, GX, GY, nx, ny, W, H) {
  const gw = nx - 1, gh = ny - 1;
  const colI = new Int32Array(W), colF = new Float32Array(W);
  for (let x = 0; x < W; x++) { const g = x / Math.max(1, W - 1) * gw; const i0 = Math.min(gw - 1, Math.floor(g)); colI[x] = i0; colF[x] = g - i0; }
  const dst = new cv.Mat(H, W, src.type());
  const SH = 192;
  for (let y0 = 0; y0 < H; y0 += SH) {
    const rows = Math.min(SH, H - y0);
    const mx = new cv.Mat(rows, W, cv.CV_32FC1), my = new cv.Mat(rows, W, cv.CV_32FC1);
    const fx = mx.data32F, fy = my.data32F;
    for (let r = 0; r < rows; r++) {
      const g = (y0 + r) / Math.max(1, H - 1) * gh;
      const j0 = Math.min(gh - 1, Math.floor(g)), ty = g - j0;
      const r0 = j0 * nx, r1 = r0 + nx, o = r * W;
      for (let x = 0; x < W; x++) {
        const i0 = colI[x], tx = colF[x];
        const a0 = r0 + i0, a1 = r1 + i0;
        fx[o + x] = (GX[a0] * (1 - tx) + GX[a0 + 1] * tx) * (1 - ty) + (GX[a1] * (1 - tx) + GX[a1 + 1] * tx) * ty;
        fy[o + x] = (GY[a0] * (1 - tx) + GY[a0 + 1] * tx) * (1 - ty) + (GY[a1] * (1 - tx) + GY[a1 + 1] * tx) * ty;
      }
    }
    const part = new cv.Mat();
    cv.remap(src, part, mx, my, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    const roi = dst.roi(new cv.Rect(0, y0, W, rows));
    part.copyTo(roi);
    del(mx, my, part, roi);
  }
  return dst;
}

/** Rotation horaire de 0/90/180/270 ; libère la source si une nouvelle matrice est créée. */
function rotateMat(m, rot) {
  const code = { 90: cv.ROTATE_90_CLOCKWISE, 180: cv.ROTATE_180, 270: cv.ROTATE_90_COUNTERCLOCKWISE }[rot];
  if (code === undefined) return m;
  const out = new cv.Mat();
  cv.rotate(m, out, code);
  m.delete();
  return out;
}

/* ------------------------------------------------------ orientation auto */

/** Estime la rotation horaire (0/90/180/270) à appliquer pour remettre le texte à l'endroit. */
function detectOrientation(base, w, h) {
  const f = Math.min(1, 1600 / Math.max(w, h));
  const src = matFromBuf(w, h, base.buffer.slice(0));
  const g = new cv.Mat(), small = new cv.Mat();
  cv.cvtColor(src, g, cv.COLOR_RGBA2GRAY);
  cv.resize(g, small, new cv.Size(Math.max(8, Math.round(w * f)), Math.max(8, Math.round(h * f))), 0, 0, cv.INTER_AREA);
  const n = normPlane(small);
  const W = n.cols, H = n.rows, d = n.data;
  const ink = new Uint8Array(W * H);
  let total = 0;
  const mx = Math.round(W * 0.03), my = Math.round(H * 0.03);
  for (let yy = my; yy < H - my; yy++) {
    for (let xx = mx; xx < W - mx; xx++) { const i = yy * W + xx; if (d[i] < 150) { ink[i] = 1; total++; } }
  }
  del(src, g, small, n);
  const frac = total / (W * H);
  if (frac < 0.004 || frac > 0.25) return 0;

  const profile = (mask, mw, mh, rows) => {
    const p = new Float64Array(rows ? mh : mw);
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (mask[y * mw + x]) p[rows ? y : x]++;
    return p;
  };
  const structure = (p) => {
    let m = 0; for (const v of p) m += v; m /= p.length;
    if (m <= 0) return 0;
    let v2 = 0; for (const v of p) v2 += (v - m) * (v - m);
    return v2 / p.length / (m * m);
  };
  const sh = structure(profile(ink, W, H, true)), sv = structure(profile(ink, W, H, false));
  orientDebug = { sh, sv, frac };

  let mask = ink, mw = W, mh = H, base90 = 0;
  if (sv > sh * 1.25) {
    // lignes de texte verticales : on tourne de 90° pour les remettre à l'horizontale
    const r = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) r[x * H + (H - 1 - y)] = ink[y * W + x];
    mask = r; mw = H; mh = W; base90 = 90;
  } else if (!(sh > sv * 1.25)) {
    return 0; // pas de structure de lignes claire
  }
  // haut / bas : les ascendantes et majuscules pèsent plus que les descendantes
  const rows = profile(mask, mw, mh, true);
  const on = Math.max(2, mw * 0.003);
  let above = 0, below = 0, lines = 0, y = 0;
  while (y < mh) {
    if (rows[y] > on) {
      const y0 = y;
      while (y < mh && rows[y] > on) y++;
      const y1 = y - 1;
      if (y1 - y0 < 4) continue;
      let lm = 0; for (let k = y0; k <= y1; k++) lm = Math.max(lm, rows[k]);
      let c0 = y0, c1 = y1;
      while (c0 < y1 && rows[c0] < lm * 0.5) c0++;
      while (c1 > y0 && rows[c1] < lm * 0.5) c1--;
      for (let k = y0; k < c0; k++) above += rows[k];
      for (let k = c1 + 1; k <= y1; k++) below += rows[k];
      lines++;
    } else y++;
  }
  Object.assign(orientDebug, { lines, above, below });
  if (lines < 3 || above + below < 50) return base90;
  const ratio = above / Math.max(1, below);
  let flip = 0;
  if (ratio < 0.72) flip = 180;
  else if (ratio < 1.25) return base90; // incertain : on ne retourne pas
  return (base90 + flip) % 360;
}

/* ------------------------------------------------------------ blanchiment */

/** Ajustement robuste d'une surface quadratique sur les pixels « papier ». */
function evalFit(c, x, y) { return c[0] + c[1] * x + c[2] * y + c[3] * x * x + c[4] * x * y + c[5] * y * y; }

function solve6(A, b) {
  const n = 6, M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    if (Math.abs(M[i][i]) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r][i] / M[i][i];
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

function paperFit(d, w, h) {
  const step = Math.max(2, Math.round(Math.sqrt((w * h) / 5000)));
  const S = [];
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) S.push([x / w, y / h, d[y * w + x]]);
  // départ : les pixels les plus clairs (papier probable)
  const vals = S.map((s) => s[2]).sort((a, b) => a - b);
  let keep = S.filter((s) => s[2] >= vals[Math.floor(vals.length * 0.3)]);
  let c = null;
  for (let it = 0; it < 4; it++) {
    if (keep.length < 30) break;
    const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), b = new Array(6).fill(0);
    for (const [x, y, v] of keep) {
      const t = [1, x, y, x * x, x * y, y * y];
      for (let i = 0; i < 6; i++) { b[i] += t[i] * v; for (let j = 0; j < 6; j++) A[i][j] += t[i] * t[j]; }
    }
    const nc = solve6(A, b);
    if (!nc) break;
    c = nc;
    keep = S.filter(([x, y, v]) => v >= 0.9 * evalFit(c, x, y));
  }
  return c;
}

/** Divise un plan par une estimation du fond (papier) : supprime ombres et dégradés. */
function normPlane(plane) {
  const f = Math.min(1, 640 / Math.max(plane.cols, plane.rows));
  const small = new cv.Mat(), bg = new cv.Mat(), out = new cv.Mat();
  const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7));
  cv.resize(plane, small, new cv.Size(Math.max(1, Math.round(plane.cols * f)), Math.max(1, Math.round(plane.rows * f))), 0, 0, cv.INTER_AREA);
  cv.dilate(small, small, k, new cv.Point(-1, -1), 2);
  cv.medianBlur(small, small, 15);
  // plancher : un fond lisse (polynôme) ajusté sur le papier ; les grands aplats sombres
  // (photos, logos, blocs) ne sont pas pris pour du fond et restent sombres
  const d = small.data, sw = small.cols, sh = small.rows;
  const fit = paperFit(d, sw, sh);
  if (fit) {
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const i = y * sw + x, f = 0.7 * evalFit(fit, x / sw, y / sh);
        if (d[i] < f) d[i] = f;
      }
    }
  }
  cv.GaussianBlur(small, small, new cv.Size(5, 5), 0);
  cv.resize(small, bg, new cv.Size(plane.cols, plane.rows), 0, 0, cv.INTER_LINEAR);
  cv.divide(plane, bg, out, 255);
  del(small, bg, k);
  return out;
}

/** Accentuation (masque flou) adaptée à la résolution. */
function sharpen(m, amount) {
  const b = new cv.Mat();
  const sigma = Math.max(0.8, Math.max(m.cols, m.rows) / 2400);
  cv.GaussianBlur(m, b, new cv.Size(0, 0), sigma);
  const out = new cv.Mat();
  cv.addWeighted(m, 1 + amount, b, -amount, 0, out);
  b.delete();
  return out;
}

function buildNorm(kind) {
  const src = matFromBuf(cache.w, cache.h, cache.base.buffer.slice(0));
  const rgb = new cv.Mat();
  cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
  let res;
  if (kind === 'gray') {
    const g = new cv.Mat();
    cv.cvtColor(rgb, g, cv.COLOR_RGB2GRAY);
    const n = normPlane(g);
    const sn = sharpen(n, 0.8);
    res = new Uint8Array(sn.data);
    del(g, n, sn);
  } else {
    const planes = new cv.MatVector(), outs = new cv.MatVector();
    cv.split(rgb, planes);
    for (let i = 0; i < 3; i++) { const p = planes.get(i); const n = normPlane(p); outs.push_back(n); p.delete(); n.delete(); }
    const merged = new cv.Mat();
    cv.merge(outs, merged);
    const sm = sharpen(merged, 0.6);
    res = new Uint8Array(sm.data); // RGB
    del(merged, sm);
    planes.delete(); outs.delete();
  }
  del(src, rgb);
  return res;
}

function levelsLut(lo, hi, g) {
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const y = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    lut[v] = Math.round(255 * Math.pow(y, g));
  }
  return lut;
}

/** Bande de bord blanchie (restes de fond / ombre de la feuille). */
function cleanBorder(out, w, h) {
  const b = Math.max(2, Math.round(Math.min(w, h) * 0.006));
  for (let y = 0; y < h; y++) {
    const edgeY = y < b || y >= h - b;
    for (let x = 0; x < w; x++) {
      if (edgeY || x < b || x >= w - b) { const o = (y * w + x) * 4; out[o] = out[o + 1] = out[o + 2] = 255; }
    }
  }
}

function render(mode, intensity) {
  const n = cache.w * cache.h;
  const out = new Uint8ClampedArray(n * 4);
  const t = Math.max(0, Math.min(100, intensity)) / 100;
  if (mode === 'original') {
    out.set(cache.base);
    return out;
  }
  if (mode === 'color') {
    const src = cache.norm.color || (cache.norm.color = buildNorm('color'));
    const lut = levelsLut(8 + 55 * t, 252 - 50 * t, 1 + 0.6 * t);
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const o = i * 4;
      out[o] = lut[src[j]]; out[o + 1] = lut[src[j + 1]]; out[o + 2] = lut[src[j + 2]]; out[o + 3] = 255;
    }
    return out;
  }
  if (mode === 'auto') {
    // Auto (magique) : papier blanc pur, texte noir neutre, couleurs (tampons, logos) ravivées
    const src = cache.norm.color || (cache.norm.color = buildNorm('color'));
    const lut = levelsLut(20 + 50 * t, 238 - 45 * t, 1 + 0.45 * t);
    const sat = 1.25 + 0.3 * t;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const r = src[j], g = src[j + 1], b = src[j + 2], o = i * 4;
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b), mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const L = (r * 77 + g * 150 + b * 29) >> 8;
      const Ln = lut[L];
      const w = Math.min(1, Math.max(0, (mx - mn - 14) / 22));
      if (w <= 0) { out[o] = out[o + 1] = out[o + 2] = Ln; }
      else {
        const m = (r + g + b) / 3;
        const cr = lut[Math.max(0, Math.min(255, m + (r - m) * sat)) | 0];
        const cg = lut[Math.max(0, Math.min(255, m + (g - m) * sat)) | 0];
        const cb = lut[Math.max(0, Math.min(255, m + (b - m) * sat)) | 0];
        out[o] = Ln + (cr - Ln) * w; out[o + 1] = Ln + (cg - Ln) * w; out[o + 2] = Ln + (cb - Ln) * w;
      }
      out[o + 3] = 255;
    }
    cleanBorder(out, cache.w, cache.h);
    return out;
  }
  const g = cache.norm.gray || (cache.norm.gray = buildNorm('gray'));
  if (mode === 'gray') {
    const lut = levelsLut(15 + 50 * t, 240 - 45 * t, 1 + 0.45 * t);
    for (let i = 0; i < n; i++) { const v = lut[g[i]], o = i * 4; out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255; }
    cleanBorder(out, cache.w, cache.h);
    return out;
  }
  // N&B : seuil global sur l'image normalisée et accentuée
  const T = 120 + 110 * t;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[o] = out[o + 1] = out[o + 2] = g[i] < T ? 0 : 255; out[o + 3] = 255;
  }
  cleanBorder(out, cache.w, cache.h);
  return out;
}

/* ------------------------------------------- v2.5.6 : redressement des lignes de texte */

/** Moindres carrés polynomiaux (degré deg) robustes : 3 itérations avec rejet des écarts. */
function polyFitRobust(X, Y, deg, tol) {
  let idx = X.map((_, i) => i), c = null;
  for (let it = 0; it < 3; it++) {
    const n = deg + 1, A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
    for (const i of idx) {
      const p = [1];
      for (let k = 1; k < n; k++) p.push(p[k - 1] * X[i]);
      for (let r = 0; r < n; r++) { b[r] += p[r] * Y[i]; for (let q = 0; q < n; q++) A[r][q] += p[r] * p[q]; }
    }
    const nc = solveN(A, b);
    if (!nc) break;
    c = nc;
    const ev = (x) => { let v = 0, t = 1; for (let k = 0; k < n; k++) { v += c[k] * t; t *= x; } return v; };
    const keep = idx.filter((i) => Math.abs(ev(X[i]) - Y[i]) < tol);
    if (keep.length < n + 3 || keep.length === idx.length) break;
    idx = keep;
  }
  return c;
}

function polyEval(c, x) { let v = 0, t = 1; for (let k = 0; k < c.length; k++) { v += c[k] * t; t *= x; } return v; }

/**
 * Détecte les lignes de texte de la page redressée (bandes horizontales obtenues en « étalant »
 * les mots), modélise chacune par un polynôme de degré 3, puis déplace verticalement chaque
 * colonne pour que toutes les lignes deviennent droites (champ de déplacement interpolé entre
 * lignes, nul au bord haut/bas du cadrage). Corrige la courbure des pages de livre là où le
 * texte la révèle. Renvoie null s'il n'y a pas assez de lignes (photo, formulaire...).
 */
const LN_NX = 49, LN_NY = 97;

/**
 * Champ de déplacement vertical (normalisé, LN_NX × LN_NY) qui rend droites les lignes de texte
 * de l'image de gris « small » (WS × HS). null si pas assez de lignes.
 */
function lineField(small, WS, HS) {
  const bin = new cv.Mat(), lab = new cv.Mat(), st = new cv.Mat(), cen = new cv.Mat();
  const lines = [];
  try {
    const blk = Math.max(15, Math.round(WS / 40)) | 1;
    cv.adaptiveThreshold(small, bin, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, blk, 12);
    // étalement horizontal : les lettres d'une même ligne fusionnent, pas les lignes voisines
    const kw = Math.max(9, Math.round(WS * 0.03));
    const kh = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kw, 3));
    cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, kh);
    const kv = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(1, 3));
    cv.morphologyEx(bin, bin, cv.MORPH_OPEN, kv);
    del(kh, kv);
    const n = cv.connectedComponentsWithStats(bin, lab, st, cen, 8, cv.CV_32S);
    const S = st.data32S, Lb = lab.data32S;
    for (let k = 1; k < n; k++) {
      const x = S[k * 5], y = S[k * 5 + 1], ww = S[k * 5 + 2], hh = S[k * 5 + 3], area = S[k * 5 + 4];
      if (ww < WS * 0.22 || hh > HS * 0.06 || hh < 3 || ww < hh * 6 || area < ww * hh * 0.25) continue;
      const X = [], Y = [];
      const step = Math.max(2, Math.round(ww / 120));
      for (let xx = x; xx < x + ww; xx += step) {
        let top = -1, bot = -1;
        for (let yy = y; yy < y + hh; yy++) if (Lb[yy * WS + xx] === k) { if (top < 0) top = yy; bot = yy; }
        if (top < 0) continue;
        X.push(xx / WS); Y.push((top + bot) / 2 / HS);
      }
      if (X.length < 12) continue;
      const co = polyFitRobust(X, Y, ww > WS * 0.45 ? 3 : 2, (hh * 0.35) / HS);
      if (!co) continue;
      const x0 = x / WS, x1 = (x + ww) / WS;
      let ym = 0;
      for (let i = 0; i <= 20; i++) ym += polyEval(co, x0 + (x1 - x0) * i / 20);
      lines.push({ co, x0, x1, ym: ym / 21 });
    }
  } finally { del(bin, lab, st, cen); }
  if (lines.length < 4) return null;
  lines.sort((p, q) => p.ym - q.ym);
  const gaps = [];
  for (let i = 1; i < lines.length; i++) gaps.push(lines[i].ym - lines[i - 1].ym);
  const gs = gaps.slice().sort((p, q) => p - q), gmed = gs[gs.length >> 1] || 0.02;
  const kept = [];
  for (const l of lines) {
    const prev = kept[kept.length - 1];
    if (prev && l.ym - prev.ym < gmed * 0.45) { if (l.x1 - l.x0 > prev.x1 - prev.x0) kept[kept.length - 1] = l; continue; }
    kept.push(l);
  }
  if (kept.length < 4) return null;
  const NX = LN_NX, NY = LN_NY;
  // déplacement de chaque ligne selon x ; hors de son étendue : prolongement selon la pente de
  // bout (fin de ligne qui remonte vers la reliure), limité à 3 % de la hauteur
  const dsp = kept.map((l) => {
    const a = new Float32Array(NX), e = 0.01;
    const s0 = (polyEval(l.co, l.x0 + e) - polyEval(l.co, l.x0)) / e, s1 = (polyEval(l.co, l.x1) - polyEval(l.co, l.x1 - e)) / e;
    for (let i = 0; i < NX; i++) {
      const x = i / (NX - 1);
      let y;
      if (x < l.x0) y = polyEval(l.co, l.x0) + Math.max(-0.03, Math.min(0.03, s0 * (x - l.x0)));
      else if (x > l.x1) y = polyEval(l.co, l.x1) + Math.max(-0.03, Math.min(0.03, s1 * (x - l.x1)));
      else y = polyEval(l.co, x);
      a[i] = y - l.ym;
    }
    return a;
  });
  // lissage entre lignes voisines (médiane sur 3) : une ligne mal ajustée ne crée pas de pli
  const sm = dsp.map((a, j) => {
    if (j === 0 || j === dsp.length - 1) return a;
    const o = new Float32Array(NX);
    for (let i = 0; i < NX; i++) { const t = [dsp[j - 1][i], a[i], dsp[j + 1][i]].sort((p, q) => p - q); o[i] = t[1]; }
    return o;
  });
  let mx = 0;
  for (const a of sm) for (let i = 0; i < NX; i++) mx = Math.max(mx, Math.abs(a[i]));
  if (mx > 0.06) return null;          // garde-fou : déplacement maximal 6 % de la hauteur
  // champ : d interpolé entre lignes, ramené à 0 aux bords haut / bas du cadrage
  const D = new Float32Array(NX * NY), ys = kept.map((l) => l.ym);
  for (let j = 0; j < NY; j++) {
    const v = j / (NY - 1);
    let lo = -1;
    while (lo + 1 < ys.length && ys[lo + 1] <= v) lo++;
    for (let i = 0; i < NX; i++) {
      let d;
      if (lo < 0) d = sm[0][i] * (ys[0] > 0 ? v / ys[0] : 1);
      else if (lo >= ys.length - 1) { const last = ys.length - 1; d = sm[last][i] * (ys[last] < 1 ? (1 - v) / (1 - ys[last]) : 1); }
      else { const t = (v - ys[lo]) / (ys[lo + 1] - ys[lo]); d = sm[lo][i] * (1 - t) + sm[lo + 1][i] * t; }
      D[j * NX + i] = d;
    }
  }
  return { D, lines: kept.length, max: mx };
}

/** Valeur interpolée (bilinéaire) du champ normalisé D en (u, v) ∈ [0,1]². */
function fieldAt(D, u, v) {
  const NX = LN_NX, NY = LN_NY;
  const gx = Math.min(NX - 1.0001, Math.max(0, u * (NX - 1))), gy = Math.min(NY - 1.0001, Math.max(0, v * (NY - 1)));
  const i = Math.floor(gx), j = Math.floor(gy), tx = gx - i, ty = gy - j;
  const a = D[j * NX + i], b = D[j * NX + i + 1], c = D[(j + 1) * NX + i], d = D[(j + 1) * NX + i + 1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

/**
 * v2.5.6 : redressement des lignes de texte (pages de livre). Détection sur une image réduite,
 * 2 passes (la 2e rattrape les fins de ligne très courbées une fois le gros corrigé), champs
 * composés puis UN seul rééchantillonnage pleine résolution. Renvoie null sans lignes exploitables.
 */
function straightenLines(base, w, h) {
  const WS = Math.min(1100, w), f = WS / w, HS = Math.max(8, Math.round(h * f));
  const src = matFromBuf(w, h, base.buffer.slice(0));
  const gray = new cv.Mat(), small = new cv.Mat();
  let total = null, nLines = 0;
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.resize(gray, small, new cv.Size(WS, HS), 0, 0, cv.INTER_AREA);
    let cur = small.clone();
    for (let pass = 0; pass < 2; pass++) {
      const F = lineField(cur, WS, HS);
      if (!F) break;
      if (pass === 0) nLines = F.lines;
      if (F.max < 0.0008) break;
      // composition : srcY = y + d_new(x, y) + d_tot(x, y + d_new(x, y))
      if (!total) total = F.D;
      else {
        const T = new Float32Array(LN_NX * LN_NY);
        for (let j = 0; j < LN_NY; j++) for (let i = 0; i < LN_NX; i++) {
          const u = i / (LN_NX - 1), v = j / (LN_NY - 1), dn = F.D[j * LN_NX + i];
          T[j * LN_NX + i] = dn + fieldAt(total, u, v + dn);
        }
        total = T;
      }
      if (pass === 1) break;
      // image réduite corrigée pour la passe suivante
      const GX = new Float32Array(LN_NX * LN_NY), GY = new Float32Array(LN_NX * LN_NY);
      for (let j = 0; j < LN_NY; j++) for (let i = 0; i < LN_NX; i++) {
        const k = j * LN_NX + i, v = j / (LN_NY - 1);
        GX[k] = i / (LN_NX - 1) * (WS - 1);
        GY[k] = Math.min(HS - 1, Math.max(0, (v + total[k]) * (HS - 1)));
      }
      const nxt = remapGrid(small, GX, GY, LN_NX, LN_NY, WS, HS);
      cur.delete(); cur = nxt;
    }
    cur.delete();
  } finally { del(gray, small); }
  if (!total) { del(src); return nLines ? { base, lines: nLines } : null; } // texte déjà droit : rien à corriger
  const GX = new Float32Array(LN_NX * LN_NY), GY = new Float32Array(LN_NX * LN_NY);
  for (let j = 0; j < LN_NY; j++) for (let i = 0; i < LN_NX; i++) {
    const k = j * LN_NX + i, v = j / (LN_NY - 1);
    GX[k] = i / (LN_NX - 1) * (w - 1);
    GY[k] = Math.min(h - 1, Math.max(0, (v + total[k]) * (h - 1)));
  }
  const out = remapGrid(src, GX, GY, LN_NX, LN_NY, w, h);
  del(src);
  const res = { base: new Uint8Array(out.data), lines: nLines };
  out.delete();
  return res;
}

function cacheKey(key, quad, rot, maxSide, curves, trim, grid, lines) {
  const cs = hasCurves(curves) ? curves.map((c) => `${c.a.toFixed(4)}:${c.b.toFixed(4)}`).join(',') : '';
  return [key, quad.flat().map((v) => v.toFixed(4)).join(','), rot, maxSide, cs, trim ? 't' : '', grid ? grid.id : '', lines ? 'L' : ''].join('|');
}

function process({ key, w, h, buf, quad, curves, grid, lines = false, rot, mode, intensity, maxSide, autoOrient, trim = true }) {
  let ck = cacheKey(key, quad, rot, maxSide, curves, trim, grid, lines);
  let finalRot = rot;
  if (!cache || cache.key !== ck) {
    if (!buf) return { needBuf: true };
    cache = null;
    const r = grid ? gridWarp(w, h, buf, grid, rot, maxSide, trim) : warp(w, h, buf, quad, rot, maxSide, curves, trim);
    let base = r.base, bw = r.w, bh = r.h, nLines = 0;
    if (lines) {
      try {
        const sl = straightenLines(base, bw, bh);
        if (sl) { base = sl.base; nLines = sl.lines; }
      } catch (e) { /* jamais bloquant */ }
    }
    if (autoOrient) {
      const delta = detectOrientation(base, bw, bh);
      if (delta) {
        const m = rotateMat(matFromBuf(bw, bh, base.buffer), delta);
        base = new Uint8Array(m.data); bw = m.cols; bh = m.rows;
        m.delete();
        finalRot = (rot + delta) % 360;
        ck = cacheKey(key, quad, finalRot, maxSide, curves, trim, grid, lines);
      }
    }
    cache = { key: ck, w: bw, h: bh, base, norm: {}, lines: nLines };
  }
  const out = render(mode, intensity);
  return { w: cache.w, h: cache.h, buf: out.buffer, rot: finalRot, lines: cache.lines || 0 };
}

/**
 * v2.4.3 : vignette recadrée + traitée (petite taille) sans toucher au cache de la page en cours
 * d'édition. Source : l'image de détection (≈1200 px), pas la photo pleine résolution.
 */
function thumb(data) {
  const saved = cache;
  cache = null;
  try {
    return process({ ...data, key: '__thumb', autoOrient: false });
  } finally {
    cache = saved;
  }
}

/* ---------------------------------------------------------------- messages */

self.onmessage = async (e) => {
  const { id, cmd, data } = e.data;
  try {
    await ready();
    let result;
    if (cmd === 'init') result = { ok: true };
    else if (cmd === 'detect') result = detect(data);
    else if (cmd === 'process') result = process(data);
    else if (cmd === 'thumb') result = thumb(data);
    else if (cmd === 'prewarp') result = prewarp(data);
    else if (cmd === 'clear') { cache = null; result = { ok: true }; }
    else throw new Error('Commande inconnue ' + cmd);
    self.postMessage({ id, ok: true, result }, result && result.buf ? [result.buf] : []);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
