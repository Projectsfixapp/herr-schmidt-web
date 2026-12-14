// GPU-Lippen: Satz-PCM an den eigenen Modal-Renderer, fertige Videobilder (WebP) zurueck.
// Protokoll (WebSocket, eine Verbindung je Geraet):
//   -> {"zugang": "..."}                      einmal nach dem Oeffnen
//   <- {"bereit": true, "fps": 25, "frames_idle": N}
//   -> {"auftrag": id, "pos0": n}  danach binaer: Int16-PCM 16 kHz mono
//   <- binaer: u32 auftrag, u32 nr, WebP      je Bild
//   <- {"auftrag": id, "fertig": true, "frames": F, "ms": t}
//   <- {"fehler": "..."}

export const GPU_URL = "wss://dennis-beichert--schmidt-light-render-renderer-web.us-east.modal.run/ws";

function auf16k(pcm, sr) {
  const n = Math.floor((pcm.length * 16000) / sr), out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * sr) / 16000, j = Math.floor(x), w = x - j;
    const v = (pcm[j] ?? 0) * (1 - w) + (pcm[j + 1] ?? pcm[j] ?? 0) * w;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}

export class Strom {
  constructor(id, erwartet) {
    this.id = id;
    this.erwartet = erwartet; // Bilder laut Tonlaenge
    this.bilder = new Map(); // nr -> ImageBitmap
    this.angekommen = 0;
    this.fertig = false;
    this.fehler = null;
    this._warten = [];
  }
  _melden() { for (const w of this._warten.splice(0)) w(); }
  /** Wartet, bis `n` Bilder da sind (oder alles fertig/fehlgeschlagen) - hoechstens `ms`. */
  bereit(n, ms) {
    return new Promise((ok) => {
      const pruefen = () => {
        if (this.angekommen >= Math.min(n, this.erwartet) || this.fertig || this.fehler) { clearTimeout(t); ok(true); return; }
        this._warten.push(pruefen);
      };
      const t = setTimeout(() => ok(false), ms);
      pruefen();
    });
  }
  /** Bild fuer Index k (oder das letzte davor), alte Bilder freigeben. */
  bild(k) {
    let best = -1;
    for (const nr of this.bilder.keys()) if (nr <= k && nr > best) best = nr;
    if (best < 0) return null;
    for (const [nr, b] of this.bilder) if (nr < best) { b.close?.(); this.bilder.delete(nr); }
    return this.bilder.get(best);
  }
  freigeben() { for (const b of this.bilder.values()) b.close?.(); this.bilder.clear(); }
}

export class GpuRender {
  constructor(url, zugang) {
    this.url = url;
    this.zugang = zugang;
    this.ws = null;
    this.stroeme = new Map();
    this.naechste = 1;
    this.framesIdle = 0;
    this.status = "aus";
  }

  verbinden(ms = 180000) {
    if (this.ws && this.ws.readyState <= 1 && this._offen) return this._offen;
    this.status = "verbindet";
    this._offen = new Promise((ok, fehler) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      const t = setTimeout(() => { fehler(new Error("GPU antwortet nicht (Zeitlimit)")); ws.close(); }, ms);
      ws.onopen = () => ws.send(JSON.stringify({ zugang: this.zugang }));
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return this._bild(ev.data);
        const m = JSON.parse(ev.data);
        if (m.bereit) { clearTimeout(t); this.framesIdle = m.frames_idle; this.status = "bereit"; ok(m); return; }
        if (m.fehler) {
          const s = m.auftrag ? this.stroeme.get(m.auftrag) : null;
          if (s) { s.fehler = m.fehler; s._melden(); } else { clearTimeout(t); this.status = "fehler"; fehler(new Error(m.fehler)); }
          return;
        }
        if (m.fertig) {
          const s = this.stroeme.get(m.auftrag);
          if (s) { s.fertig = true; s.ms = m.ms; s._melden(); }
        }
      };
      ws.onclose = () => {
        clearTimeout(t);
        this.status = "aus";
        for (const s of this.stroeme.values()) { if (!s.fertig) { s.fehler = "Verbindung getrennt"; s._melden(); } }
        fehler(new Error("GPU-Verbindung getrennt"));
      };
    });
    this._offen.catch(() => { this._offen = null; });
    return this._offen;
  }

  async _bild(buf) {
    const v = new DataView(buf);
    const id = v.getUint32(0, true), nr = v.getUint32(4, true);
    const s = this.stroeme.get(id);
    if (!s) return;
    s.angekommen++;
    try {
      const b = await createImageBitmap(new Blob([new Uint8Array(buf, 8)], { type: "image/webp" }));
      if (this.stroeme.has(id)) s.bilder.set(nr, b); else b.close?.();
    } catch { /* einzelnes Bild defekt: das vorige bleibt stehen */ }
    s._melden();
  }

  /** PCM (Float32, Rate sr) -> Strom; Bild k gehoert zu t = k/25 s ab Tonbeginn. */
  rendern(pcm, sr, pos0) {
    const id = this.naechste++;
    const s = new Strom(id, Math.floor((pcm.length / sr) * 25));
    s.pos0 = pos0;
    this.stroeme.set(id, s);
    if (!this.ws || this.ws.readyState !== 1) { s.fehler = "GPU nicht verbunden"; return s; }
    this.ws.send(JSON.stringify({ auftrag: id, pos0 }));
    this.ws.send(auf16k(pcm, sr).buffer);
    return s;
  }

  verwerfen(s) { if (s) { s.freigeben(); this.stroeme.delete(s.id); } }
  schliessen() { try { this.ws?.close(); } catch { /* egal */ } this.ws = null; this._offen = null; }
}
