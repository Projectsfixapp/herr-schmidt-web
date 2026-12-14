// Lippen im Browser: Audio-Merkmale je Videoframe (25 fps) -> Mundform aus dem Atlas.
// Merkmale identisch zu engine/fs_light/avatar/lipmerkmale.py (Paritaetstest in CI).

export const SR = 16000;
export const FPS = 25;
const HOP = SR / FPS; // 640

const _tabellen = new Map();
function tabellen(n) {
  let t = _tabellen.get(n);
  if (!t) {
    const rev = new Uint32Array(n);
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      rev[i] = j;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) { cos[k] = Math.cos((-2 * Math.PI * k) / n); sin[k] = Math.sin((-2 * Math.PI * k) / n); }
    t = { rev, cos, sin };
    _tabellen.set(n, t);
  }
  return t;
}

function fftLeistung(re, im) {
  // In-place radix-2 FFT, Laenge Zweierpotenz. Drehfaktoren und Bitumkehr einmal je n vorberechnet.
  const n = re.length, { rev, cos, sin } = tabellen(n);
  for (let i = 1; i < n; i++) {
    const j = rev[i];
    if (i < j) {
      let x = re[i]; re[i] = re[j]; re[j] = x;
      x = im[i]; im[i] = im[j]; im[j] = x;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const halb = len >> 1, schritt = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < halb; k++) {
        const c = cos[k * schritt], s = sin[k * schritt];
        const a = i + k, b = a + halb;
        const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
  const p = new Float64Array(n / 2 + 1);
  for (let k = 0; k <= n / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k];
  return p;
}

export function kantenBins(m) {
  const out = [];
  for (let i = 0; i <= m.baender; i++) {
    const hz = m.f_min * Math.pow(m.f_max / m.f_min, i / m.baender);
    out.push(Math.round((hz * m.nfft) / SR));
  }
  return out;
}

/** pcm16k Float32Array -> {loge: Float64Array, anteile: Array<Float64Array>} */
export function roh(pcm, m) {
  const n = Math.floor(pcm.length / HOP);
  const N = m.fenster, k = kantenBins(m);
  const hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const loge = new Float64Array(n), anteile = [];
  for (let t = 0; t < n; t++) {
    const a = t * HOP + HOP / 2 - N / 2;
    const re = new Float64Array(m.nfft), im = new Float64Array(m.nfft);
    for (let i = 0; i < N; i++) {
      const q = a + i;
      if (q >= 0 && q < pcm.length) re[i] = pcm[q] * hann[i];
    }
    const p = fftLeistung(re, im);
    const b = new Float64Array(m.baender);
    let e = 0;
    for (let i = 0; i < m.baender; i++) {
      let s = 0;
      for (let q = k[i]; q < k[i + 1]; q++) s += p[q];
      b[i] = s; e += s;
    }
    loge[t] = Math.log10(e + 1e-9);
    for (let i = 0; i < m.baender; i++) b[i] = b[i] / (e + 1e-12);
    anteile.push(b);
  }
  return { loge, anteile };
}

function perzentil(werte, q) {
  const s = Array.from(werte).sort((x, y) => x - y);
  if (!s.length) return 0;
  const pos = (s.length - 1) * (q / 100), lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function referenz(loge) {
  if (!loge.length) return 0;
  const max = Math.max(...loge);
  return perzentil(loge.filter((v) => v > max - 4.0), 95);
}

/** Merkmale (F x 13) wie lipmerkmale.merkmale. */
export function merkmale(pcm, m, ref = null) {
  const { loge, anteile } = roh(pcm, m);
  const r = ref === null ? referenz(loge) : ref;
  return anteile.map((b, t) => {
    const laut = Math.min(0.5, Math.max(-4.0, loge[t] - r));
    return [laut * m.gewicht_laut, ...b];
  });
}

/** Linear auf 16 kHz (wie renderer.resample_16k). */
export function auf16k(pcm, sr) {
  if (sr === SR) return pcm;
  const n = Math.round((pcm.length * SR) / sr);
  const out = new Float32Array(n);
  const f = (pcm.length - 1) / Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const x = i * f, j = Math.floor(x), w = x - j;
    out[i] = pcm[j] * (1 - w) + (pcm[Math.min(j + 1, pcm.length - 1)] || 0) * w;
  }
  return out;
}

/** kNN-Klassifikator gegen die Trainingspaare aus atlas.json. -1 = still. */
export class Mundformen {
  constructor(atlas, k = 7) {
    this.m = atlas.merkmale;
    this.x = atlas.train_x.map((v) => Float32Array.from(v));
    this.y = atlas.train_y;
    this.k = k;
    this.formen = atlas.k;
    this.oeffnung = Array.isArray(atlas.oeffnung) && atlas.oeffnung.length === atlas.k ? atlas.oeffnung : null;
  }

  form(f) {
    if (f[0] / this.m.gewicht_laut < this.m.stille) return -1;
    const best = [];
    for (let i = 0; i < this.x.length; i++) {
      const x = this.x[i];
      let d = 0;
      for (let j = 0; j < f.length; j++) { const u = f[j] - x[j]; d += u * u; }
      if (best.length < this.k) { best.push([d, i]); best.sort((a, b) => a[0] - b[0]); }
      else if (d < best[this.k - 1][0]) { best[this.k - 1] = [d, i]; best.sort((a, b) => a[0] - b[0]); }
    }
    const stimmen = new Map();
    for (const [d, i] of best) {
      const y = this.y[i];
      stimmen.set(y, (stimmen.get(y) || 0) + 1 / (1e-3 + Math.sqrt(d)));
    }
    let bestY = -1, bestW = -1;
    for (const [y, w] of stimmen) if (w > bestW) { bestW = w; bestY = y; }
    return bestY;
  }

  /** PCM (beliebige Rate) -> Folge von Formen je 40 ms, zeitlich geglaettet. */
  folge(pcm, sr) {
    const f = merkmale(auf16k(pcm, sr), this.m).map((v) => this.form(v));
    if (this.oeffnung) return glaetten(f, this.oeffnung);
    return f.map((v, i) => {
      const a = f[i - 1] ?? v, c = f[i + 1] ?? v;
      return a === c ? a : v; // Ausreisser (einzelner Frame) glaetten
    });
  }
}

/**
 * Formfolge beruhigen (gegen Flackern). Der Satz liegt vollstaendig vor, also darf
 * die Glaettung in beide Richtungen schauen.
 * 1. Kurze Pausen im Satz (< luecke Frames) bleiben sichtbar: geschlossener Mund statt
 *    Umschalten auf das Originalvideo.
 * 2. Mundoeffnung (0..1 je Form) mit Dreiecksfenster glaetten.
 * 3. Schluesselbilder an den Wendepunkten auf/zu (Hysterese `hub`, Abstand >= `halten`),
 *    dazu Anfang und Ende jedes Sprachstuecks. So folgt der Mund den Silben statt dem Rauschen.
 * 4. Form je Schluesselbild: kNN-Form, wenn ihre Oeffnung passt, sonst naechste Oeffnung.
 *    Dazwischen gilt das naechstgelegene Schluesselbild (Wechsel in der Mitte, die
 *    Ueberblendung im Renderer macht ihn weich).
 */
export function glaetten(roh, oeffnung, { luecke = 6, radius = 1, toleranz = 0.08, hub = 0.1, halten = 3 } = {}) {
  const n = roh.length;
  if (!n) return [];
  const zu = oeffnung.indexOf(Math.min(...oeffnung));
  const f = roh.slice();
  for (let i = 0; i < n; ) { // 1) kurze Pausen zwischen Sprache fuellen
    if (f[i] >= 0) { i++; continue; }
    let j = i;
    while (j < n && f[j] < 0) j++;
    if (i > 0 && j < n && j - i < luecke) for (let t = i; t < j; t++) f[t] = zu;
    i = j;
  }
  const o = f.map((v) => (v < 0 ? -1 : oeffnung[v]));
  const g = o.map((v, i) => { // 2) glaetten innerhalb der Sprache
    if (v < 0) return -1;
    let s = 0, w = 0;
    for (let d = -radius; d <= radius; d++) {
      const u = o[i + d];
      if (u === undefined || u < 0) continue;
      const k = radius + 1 - Math.abs(d);
      s += u * k; w += k;
    }
    return s / w;
  });
  const nahe = (ziel) => {
    let best = zu, bd = 9;
    oeffnung.forEach((v, k) => { const d = Math.abs(v - ziel); if (d < bd) { bd = d; best = k; } });
    return best;
  };
  const formAn = (i) => (Math.abs(oeffnung[f[i]] - g[i]) <= toleranz ? f[i] : nahe(g[i]));
  const out = f.map((v) => (v < 0 ? -1 : 0));
  for (let i = 0; i < n; ) { // 3) je Sprachstueck Schluesselbilder
    if (g[i] < 0) { i++; continue; }
    let j = i;
    while (j < n && g[j] >= 0) j++;
    const keys = [i];
    let ext = i, richtung = 0;
    for (let t = i + 1; t < j; t++) {
      if (richtung >= 0 && g[t] >= g[ext]) { ext = t; richtung = 1; continue; }
      if (richtung <= 0 && g[t] <= g[ext]) { ext = t; richtung = -1; continue; }
      if (Math.abs(g[t] - g[ext]) >= hub && ext - keys[keys.length - 1] >= halten) {
        keys.push(ext);
        richtung = g[t] > g[ext] ? 1 : -1;
        ext = t;
      }
    }
    if (j - 1 - keys[keys.length - 1] >= halten) keys.push(j - 1);
    const formen = keys.map(formAn); // 4)
    let k = 0;
    for (let t = i; t < j; t++) {
      while (k + 1 < keys.length && t - keys[k] > keys[k + 1] - t) k++;
      out[t] = formen[k];
    }
    i = j;
  }
  return out;
}
