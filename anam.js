// Anam-Gesicht wie in Jarvis (apps/jarvis-console/web/src/anam.js + useAnam.js), ohne React.
//
// Weg: Azure-PCM (24 kHz) -> 16 kHz Int16 -> Anams AgentAudioInputStream (Passthrough).
// Anam spielt Bild UND Ton ueber sein Videoelement. Der lokale Spieler bleibt dann stumm,
// sonst spricht die Figur doppelt und versetzt.
//
// Kosten: Anam rechnet Sitzungszeit ab, nicht Sprechzeit -> Sitzung erst beim ersten Satz,
// nach LEERLAUF_MS Stille wieder zu.

export const SCHEIN_URL = "https://dennis-beichert--schmidt-light-anam-web.us-east.modal.run/schein";
const SDK_URL = "./vendor/anam-sdk-4.30.1.js";
const VORLAUF_MS = 800; // Anam braucht 800 ms Ton im Puffer bis zum ersten Lippenbild
const LEERLAUF_MS = 60_000;
const STUECK = 3200; // 100 ms bei 16 kHz

/** Float32 beliebiger Rate -> Int16 16 kHz (lineare Interpolation). */
export function auf16kInt16(pcm, sr) {
  const n = Math.floor(pcm.length * 16000 / sr);
  const out = new Int16Array(n);
  const f = sr / 16000;
  for (let i = 0; i < n; i++) {
    const x = i * f, j = Math.floor(x), t = x - j;
    const a = pcm[j] ?? 0, b = pcm[j + 1] ?? a;
    out[i] = Math.max(-32768, Math.min(32767, Math.round((a + (b - a) * t) * 32767)));
  }
  return out;
}

export class AnamFigur {
  constructor({ pid, video, zugang, modell = null, url = SCHEIN_URL, beiStatus = () => {} }) {
    Object.assign(this, { pid, video, zugang, modell, url, beiStatus });
    this.client = null; this.strom = null; this.aufbau = null;
    this.endeMs = 0; this.leerlauf = null; this.laeuft = false;
  }

  /** Eine Sitzung, gleichzeitige Aufrufe teilen denselben Aufbau (sonst doppelte Abrechnung). */
  oeffnen() {
    if (this.strom) return Promise.resolve(this.strom);
    this.aufbau ||= this._aufbauen().finally(() => { this.aufbau = null; });
    return this.aufbau;
  }

  async _aufbauen() {
    this.beiStatus("Anam verbindet …");
    const r = await fetch(this.url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ zugang: this.zugang, pid: this.pid, modell: this.modell }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.sessionToken) throw new Error(d.fehler || `Anam-Schein HTTP ${r.status}`);
    const { createClient } = await import(SDK_URL);
    const client = createClient(d.sessionToken, { disableInputAudio: true }); // Anam hoert nicht zu
    this.client = client;
    if (!this.video.id) this.video.id = `anam-${this.pid}`;
    await client.streamToVideoElement(this.video.id);
    this.strom = client.createAgentAudioInputStream(d.audio || { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 });
    this.laeuft = true;
    this.video.hidden = false;
    this.beiStatus(`Anam an (${d.modell})`);
    return this.strom;
  }

  /** Einen Satz sprechen. Liefert die geschaetzte Startzeit (performance.now) des Tons. */
  async sprich(pcm, sr) {
    const strom = await this.oeffnen();
    clearTimeout(this.leerlauf);
    const i16 = auf16kInt16(pcm, sr);
    try {
      for (let i = 0; i < i16.length; i += STUECK) {
        const teil = i16.subarray(i, i + STUECK);
        strom.sendAudioChunk(new Uint8Array(teil.buffer, teil.byteOffset, teil.byteLength));
      }
    } finally {
      strom.endSequence(); // sonst friert der Avatar mit offenem Mund ein
    }
    const jetzt = performance.now();
    const start = Math.max(jetzt + VORLAUF_MS, this.endeMs);
    this.endeMs = start + (i16.length / 16);
    this._leerlaufStellen();
    return start;
  }

  /** Wartet, bis der zuletzt geschickte Ton (geschaetzt) verklungen ist. */
  async fertig(istAktuell = () => true) {
    while (istAktuell() && performance.now() < this.endeMs + 150) await new Promise((r) => setTimeout(r, 50));
  }

  spricht() { return performance.now() < this.endeMs; }

  unterbrechen() {
    this.endeMs = 0;
    try { this.client?.interruptPersona?.(); } catch { /* Sitzung schon zu */ }
  }

  _leerlaufStellen() {
    clearTimeout(this.leerlauf);
    const rest = Math.max(0, this.endeMs - performance.now()) + LEERLAUF_MS;
    this.leerlauf = setTimeout(() => this.schliessen(), rest);
  }

  schliessen() {
    clearTimeout(this.leerlauf);
    const c = this.client;
    this.client = null; this.strom = null; this.laeuft = false; this.endeMs = 0;
    this.video.hidden = true;
    try { c?.stopStreaming?.()?.catch?.(() => {}); } catch { /* egal */ }
    if (c) this.beiStatus("Anam pausiert (Leerlauf)");
  }
}
