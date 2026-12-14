// Frau und Herr Schmidt – Web-App fuer Safari (iPhone) und Desktop-Browser. Alles im Browser:
// Spracherkennung (Browser) -> WebLLM (WebGPU, im Worker) -> Azure-Stimme (Emma2 / Steffan) -> WebAudio,
// Mund aus dem MuseTalk-Atlas, im Browser ueber den Idle-Clip gezeichnet.
// Modus "beide": Turn-Koordination wie LIGHT V4 (koordination.js) – nie zwei KI gleichzeitig hoerbar.

import { CreateWebWorkerMLCEngine, prebuiltAppConfig, deleteModelAllInfoInCache } from "./vendor/web-llm.js";
import { Mundformen } from "./lip.js?v=0.4.2";
import { begruessung, peerNachricht, PERSONAS, Satzteiler, ssml, systemprompt } from "./persona.js?v=0.4.2";
import { Art, TurnKoordinator } from "./koordination.js?v=0.4.2";
import { GPU_URL, GpuRender } from "./gpu.js?v=0.4.2";
import { AnamFigur } from "./anam.js?v=0.4.2";

const MODELLE = [
  { id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC", name: "Qwen 2.5 1,5B – schnell, ca. 1 GB" },
  { id: "gemma-2-2b-it-q4f16_1-MLC", name: "Gemma 2 2B – besseres Deutsch, ca. 1,5 GB (empfohlen)" },
  { id: "Llama-3.2-3B-Instruct-q4f16_1-MLC", name: "Llama 3.2 3B – ca. 2 GB, iPhone mit 8 GB" },
];
const STANDARD_MODELL = "gemma-2-2b-it-q4f16_1-MLC";
const PARAM = new URLSearchParams(location.search);
const TEST = PARAM.has("test"); // lokale Pruefung ohne Azure
const DIAG = PARAM.has("diag") || TEST; // Messwerte anzeigen
const BLEND = PARAM.get("blend") !== "0"; // weiche Mundueberblendung (A/B-Vergleich mit ?blend=0)
if (TEST) MODELLE.unshift({ id: "Qwen2.5-0.5B-Instruct-q4f16_1-MLC", name: "TEST Qwen 0,5B" });
const SPEICHER = {
  gpuZugang: "hs.gpuZugang", schluessel: "hs.azureKey", region: "hs.azureRegion", modell: "hs.modell", anrede: "hs.anrede", anredeFrau: "hs.anredeFrau", modus: "hs.modus",
};
const $ = (id) => document.getElementById(id);
// Persoenlicher Link .../#zugang=... legt den GPU-Zugang auf dem Geraet ab (kein Passwort)
{
  const frag = new URLSearchParams(location.hash.slice(1));
  const z = frag.get("zugang");
  if (z && /^[A-Za-z0-9_-]{20,100}$/.test(z)) localStorage.setItem("hs.gpuZugang", z);
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
}
const PIDS = ["frau-schmidt", "herr-schmidt"];

const zustand = {
  engine: null, modell: "", anrede: { "frau-schmidt": "sie", "herr-schmidt": "sie" }, modus: "herr", gen: 0,
  ctx: null, stimme: null, wakeLock: null, hoert: false, mess: null,
  koord: null, aktiv: null, gpu: null, // aktiv = pid, die gerade erzeugt/spricht
  fig: {}, // pid -> {spieler, mund, atlas, patches, verlauf, canvas, video, kachel}
};

// ------------------------------------------------------------------ Status --
function status(text) { $("status").textContent = text; }
const aktivePids = () => (zustand.modus === "beide" ? PIDS : [zustand.modus === "frau" ? "frau-schmidt" : "herr-schmidt"]);

// ------------------------------------------------------------------ Stimme --
class Stimme {
  constructor(schluessel, region) {
    const SDK = window.SpeechSDK;
    if (!SDK) throw new Error("Azure Speech SDK nicht geladen");
    const cfg = SDK.SpeechConfig.fromSubscription(schluessel, region);
    cfg.speechSynthesisOutputFormat = SDK.SpeechSynthesisOutputFormat.Raw24Khz16BitMonoPcm;
    this.SDK = SDK;
    this.syn = new SDK.SpeechSynthesizer(cfg, null); // null: keine SDK-Wiedergabe, wir spielen selbst
    // Verbindung sofort oeffnen: spart den TLS-/WebSocket-Aufbau beim ersten Satz
    try { SDK.Connection.fromSynthesizer(this.syn).openConnection(); } catch { /* REST-Weg bleibt */ }
    this.schluessel = schluessel;
    this.region = region;
  }

  /** Text -> Float32Array PCM 24 kHz mono in der festen Stimme der Persona. Kein Ersatz. */
  async sprich(text, stimme) {
    try {
      return await this._sdk(text, stimme);
    } catch (e) {
      if (/Schlüssel/.test(e.message)) throw e;
      return await this._rest(text, stimme);
    }
  }

  async _rest(text, stimme) {
    const r = await fetch(`https://${this.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": this.schluessel,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm",
      },
      body: ssml(text, stimme),
    });
    if (r.status === 401 || r.status === 403) throw new Error(azureFehlerText("401"));
    if (!r.ok) throw new Error(azureFehlerText(`HTTP ${r.status}`));
    return pcm16(await r.arrayBuffer());
  }

  _sdk(text, stimme) {
    return new Promise((ok, fehler) => {
      this.syn.speakSsmlAsync(ssml(text, stimme), (r) => {
        if (r.reason === this.SDK.ResultReason.SynthesizingAudioCompleted) ok(pcm16(r.audioData));
        else fehler(new Error(azureFehlerText(r.errorDetails || "Azure-Fehler")));
      }, (e) => fehler(new Error(azureFehlerText(String(e)))));
    });
  }
}

function pcm16(buf) {
  const i16 = new Int16Array(buf), f = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
  return f;
}

function azureFehlerText(t) {
  if (/401|403|authenticat|unauthori/i.test(t)) return "Azure lehnt den Schlüssel ab (Schlüssel oder Region prüfen).";
  return "Azure-Stimme nicht erreichbar: " + t.slice(0, 120);
}

/** Nur ?test: spielt avatar/test.wav statt Azure (gleicher Weg ueber Spieler + Mundformen). */
class TestStimme {
  constructor(ctx) { this.ctx = ctx; this.pcm = null; }
  async sprich() {
    if (!this.pcm) {
      const roh = await (await fetch("avatar/test.wav")).arrayBuffer();
      const b = await this.ctx.decodeAudioData(roh);
      const n = Math.round(b.duration * 24000), src = b.getChannelData(0), out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = src[Math.min(src.length - 1, Math.floor((i * b.sampleRate) / 24000))];
      this.pcm = out;
    }
    return PARAM.has("kurz") ? this.pcm.subarray(0, 24000 * 2) : this.pcm;
  }
}

// ----------------------------------------------------------------- Spieler --
class Spieler {
  constructor(ctx) {
    this.ctx = ctx;
    this.naechste = 0;
    this.segmente = [];
    this.quellen = new Set();
  }

  spiele(pcm, formen, sr = 24000, frueheste = 0) {
    const buf = this.ctx.createBuffer(1, pcm.length, sr);
    buf.copyToChannel(pcm, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    const start = Math.max(this.ctx.currentTime + 0.06, this.naechste, frueheste);
    src.start(start);
    this.naechste = start + buf.duration;
    this.segmente.push({ start, dauer: buf.duration, formen });
    this.quellen.add(src);
    src.onended = () => this.quellen.delete(src);
    return start;
  }

  /** Mund fuer das gerade Hoerbare: Form a, naechste Form b, Anteil w (0..1). null = still. */
  mundJetzt() {
    const t = this.ctx.currentTime - (this.ctx.outputLatency || this.ctx.baseLatency || 0);
    while (this.segmente.length && this.segmente[0].start + this.segmente[0].dauer < t - 0.5) this.segmente.shift();
    for (const s of this.segmente) {
      if (t >= s.start && t < s.start + s.dauer) {
        const x = (t - s.start) * 25, i = Math.floor(x);
        const a = s.formen[i] ?? -1, b = s.formen[i + 1] ?? -1;
        if (a < 0 && b < 0) return null;
        return { a, b, w: x - i };
      }
    }
    return null;
  }

  formJetzt() { const m = this.mundJetzt(); return m ? m.a : -1; }

  /** AudioContext-Zeit -> performance.now()-Zeit des Erklingens */
  perfZeit(ctxZeit) {
    return performance.now() + (ctxZeit - this.ctx.currentTime + (this.ctx.outputLatency || this.ctx.baseLatency || 0)) * 1000;
  }

  spricht() { return this.ctx.currentTime < this.naechste; }

  /** Wartet, bis alles Geplante erklungen ist (oder gestoppt wurde). */
  async fertig(gen) {
    while (this.spricht() && gen === zustand.gen) await new Promise((r) => setTimeout(r, 50));
  }

  stopp() {
    for (const s of this.quellen) { try { s.stop(); } catch { /* schon beendet */ } }
    this.quellen.clear();
    this.segmente = [];
    this.naechste = 0;
  }
}

// ------------------------------------------------------------------ Avatar --
async function avatarLaden(fig, basis) {
  const r = await fetch(basis + "atlas.json", { cache: "no-cache" });
  if (!r.ok) throw new Error("Avatar-Atlas fehlt");
  const atlas = await r.json();
  fig.patches = await Promise.all(atlas.basen.map((b) => Promise.all(
    Array.from({ length: atlas.k }, (_, k) => new Promise((ok, fehler) => {
      const img = new Image();
      img.onload = () => ok(img);
      img.onerror = () => fehler(new Error(`Atlasbild b${b}_k${k} fehlt`));
      img.src = `${basis}atlas/b${b}_k${k}.webp`;
    })))));
  fig.atlas = atlas;
  fig.mund = new Mundformen(atlas);
  // Bildausschnitt aufs Gesicht legen
  const cb = atlas.crop_box;
  const cx = cb.reduce((s, c) => s + (c[0] + c[2]) / 2, 0) / cb.length;
  const cy = cb.reduce((s, c) => s + (c[1] + c[3]) / 2, 0) / cb.length;
  fig.canvas.style.objectPosition = `${((cx / atlas.breite) * 100).toFixed(1)}% ${((cy / atlas.hoehe) * 100).toFixed(1)}%`;
}

function naechsteBasis(atlas, i) {
  let best = 0, bestD = 1e9;
  atlas.basen.forEach((b, j) => {
    const d = Math.min(Math.abs(b - i), atlas.frames - Math.abs(b - i));
    if (d < bestD) { bestD = d; best = j; }
  });
  return best;
}

// ------------------------------------------------------------- GPU-Lippen --
function gpuBereit(fig) { return !!(zustand.gpu && zustand.gpu.status === "bereit" && fig.atlas); }

/** Idle-Frame, an dem der gerenderte Strom ansetzt: etwas voraus, weil Ton + Bild erst folgen. */
function startPos(fig) {
  const a = fig.atlas;
  return Math.floor(fig.video.currentTime * a.fps_idle) + Math.round(0.8 * a.fps_idle);
}

function stroemeLeeren(fig) {
  if (!fig?.stroeme) return;
  for (const x of fig.stroeme) zustand.gpu?.verwerfen(x.s);
  fig.stroeme = [];
  fig.letztesBild = null;
}

/** Zeichnet das GPU-Bild zur gerade hoerbaren Stelle. true = gezeichnet. */
function zeichneStrom(fig) {
  if (!fig.stroeme?.length) return false;
  const sp = fig.spieler, ctx = sp.ctx;
  const t = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
  while (fig.stroeme.length && t > fig.stroeme[0].start + fig.stroeme[0].dauer + 0.08) {
    const alt = fig.stroeme.shift();
    zustand.gpu?.verwerfen(alt.s);
  }
  const akt = fig.stroeme[0];
  let b = null;
  if (akt && t >= akt.start) b = akt.s.bild(Math.floor((t - akt.start) * 25));
  if (b) {
    fig.ctx2d.drawImage(b, 0, 0, fig.canvas.width, fig.canvas.height);
    fig.letztesBild = { b, nr: Math.floor((t - akt.start) * 25), s: akt.s };
    return true;
  }
  if (fig.letztesBild && sp.spricht()) { // Luecke zwischen Saetzen: Bild halten statt Sprung
    try { fig.ctx2d.drawImage(fig.letztesBild.b, 0, 0, fig.canvas.width, fig.canvas.height); return true; } catch { return false; }
  }
  if (!fig.stroeme.length && fig.letztesBild) { // Ende: Idle-Video an der passenden Stelle fortsetzen
    const { s, nr } = fig.letztesBild, a = fig.atlas;
    if (a && s.pos0 != null) fig.video.currentTime = ((s.pos0 + nr + 1) % a.frames) / a.fps_idle;
    fig.letztesBild = null;
  }
  return false;
}

function zeichneFigur(fig) {
  const video = fig.video, g = fig.ctx2d;
  if (!video || video.readyState < 2) return;
  if (zeichneStrom(fig)) return;
  g.drawImage(video, 0, 0, fig.canvas.width, fig.canvas.height);
  const a = fig.atlas;
  const m = a && fig.spieler ? fig.spieler.mundJetzt() : null;
  if (!m) return;
  const i = Math.min(a.frames - 1, Math.floor(video.currentTime * a.fps_idle));
  const basis = fig.patches[naechsteBasis(a, i)];
  const [xs, ys, xe, ye] = a.crop_box[i];
  const patch = (f, alpha) => {
    if (f < 0 || alpha <= 0.01) return;
    g.globalAlpha = Math.min(1, alpha);
    g.drawImage(basis[f], xs, ys, xe - xs, ye - ys);
  };
  // Weiche Ueberblendung zur naechsten 40-ms-Form (smoothstep), auch in/aus der Stille
  const w = BLEND ? m.w * m.w * (3 - 2 * m.w) : 0;
  if (m.a >= 0 && m.b >= 0) { patch(m.a, 1); if (m.b !== m.a) patch(m.b, w); }
  else if (m.a >= 0) patch(m.a, 1 - w);
  else patch(m.b, w);
  g.globalAlpha = 1;
}

function zeichnen() {
  const schleife = () => {
    for (const pid of PIDS) { const f = zustand.fig[pid]; if (f?.atlas) zeichneFigur(f); }
    requestAnimationFrame(schleife);
  };
  requestAnimationFrame(schleife);
}

function figurZustand(pid, z) {
  const k = zustand.fig[pid]?.kachel;
  if (!k) return;
  k.dataset.zustand = z;
  k.querySelector(".zustand").textContent = { bereit: "", denkt: "denkt …", spricht: "spricht", stumm: "stumm" }[z] ?? z;
}

// ------------------------------------------------------------------ Messung --
const messungen = [];
function p50(xs) { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN; }
/** Zeiten ab Absenden der Frage: erstes Token, erster Satz, erste Stimme (PCM), erster Ton hoerbar. */
function messungMelden(m) {
  const r = (x) => (x ? Math.round(x - m.t0) : null);
  const e = { pid: m.pid, token: r(m.token), satz: r(m.satz), pcm: r(m.pcm), ton: r(m.ton) };
  messungen.push(e);
  if (messungen.length > 200) messungen.shift();
  if (DIAG) {
    const t = messungen.map((x) => x.ton).filter((x) => x != null);
    $("diag").hidden = false;
    $("diag").textContent = `Token ${e.token} · Satz ${e.satz} · Stimme ${e.pcm} · Ton ${e.ton} ms · p50 Ton ${Math.round(p50(t))} ms (n=${t.length})`;
  }
}

// ---------------------------------------------------------------- Gespraech --
function nachrichten(pid, inhalt) {
  const sys = systemprompt(zustand.anrede[pid], pid, zustand.modus === "beide");
  const verlauf = zustand.fig[pid].verlauf.slice(-12);
  if (zustand.modell.startsWith("gemma")) {
    // Gemma kennt keine System-Rolle: Regeln vor die erste Nutzernachricht
    const alle = [...verlauf, { role: "user", content: inhalt }];
    alle[0] = { role: "user", content: sys + "\n\n" + alle[0].content };
    return alle;
  }
  return [{ role: "system", content: sys }, ...verlauf, { role: "user", content: inhalt }];
}

/** Alles sofort still: Generierung, Audio beider Figuren. */
function stoppen() {
  zustand.gen++;
  for (const pid of PIDS) { zustand.fig[pid]?.spieler?.stopp(); zustand.fig[pid]?.anam?.unterbrechen(); stroemeLeeren(zustand.fig[pid]); }
  try { zustand.engine?.interruptGenerate(); } catch { /* nichts laeuft */ }
  if (zustand.aktiv) figurZustand(zustand.aktiv, "bereit");
  zustand.aktiv = null;
}

/** Saetze der Reihe nach synthetisieren und abspielen (Reihenfolge bleibt). */
function sprecher(pid, gen) {
  const fig = zustand.fig[pid];
  let kette = Promise.resolve();
  // GPU-Auftraege in Satzreihenfolge, sobald der Ton da ist (nicht erst beim Abspielen)
  let pos = null, auftraege = Promise.resolve();
  return (satz) => {
    const tts = zustand.stimme.sprich(satz, PERSONAS[pid].stimme); // sofort anfordern (parallel), spielen in Reihenfolge
    const strom = (auftraege = auftraege.then(async () => {
      const pcm = await tts;
      if (gen !== zustand.gen || !gpuBereit(fig)) return null;
      if (pos === null) pos = startPos(fig);
      const s = zustand.gpu.rendern(pcm, 24000, pos);
      pos += s.erwartet;
      return s;
    }).catch(() => null));
    kette = kette.then(async () => {
      const pcm = await tts;
      if (gen !== zustand.gen) return;
      const m = zustand.mess;
      if (m && !m.pcm) m.pcm = performance.now();
      if (fig.anam) { // Anam-Gesicht wie Jarvis: Ton UND Bild kommen aus Anam, lokal stumm
        try {
          const start = await fig.anam.sprich(pcm, 24000);
          if (gen !== zustand.gen) { fig.anam.unterbrechen(); return; }
          figurZustand(pid, "spricht");
          if (m && !m.ton) { m.ton = start; m.bild = start; messungMelden(m); }
          return;
        } catch (e) {
          status("Anam aus: " + e.message + " – einfacher Mund");
          fig.anam = null;
        }
      }
      const s = await strom;
      let gpuOk = false;
      if (s) {
        gpuOk = (await s.bereit(4, 6000)) && !s.fehler; // GPU rechnet ~35 fps > 25 fps Wiedergabe: kurzer Vorlauf reicht
        if (!gpuOk) { zustand.gpu.verwerfen(s); status("GPU-Lippen ausgefallen – einfacher Mund"); }
        if (m && !m.bild) m.bild = performance.now();
      }
      if (gen !== zustand.gen) { if (s) zustand.gpu.verwerfen(s); return; }
      const start = fig.spieler.spiele(pcm, gpuOk || !fig.mund ? [] : fig.mund.folge(pcm, 24000));
      if (gpuOk) fig.stroeme.push({ start, dauer: pcm.length / 24000, s });
      figurZustand(pid, "spricht");
      if (m && !m.ton) { m.ton = fig.spieler.perfZeit(start); messungMelden(m); }
    }).catch((e) => { if (gen === zustand.gen) status(e.message); });
    return kette;
  };
}

/**
 * Eine Persona antwortet. `inhalt` ist die Nutzernachricht an das LLM (Frage oder Peer-Beitrag).
 * Liefert {gesagt, abgebrochen} nach dem Erklingen des letzten Satzes.
 */
async function antworten(pid, inhalt, anzeige) {
  const gen = zustand.gen;
  const fig = zustand.fig[pid];
  zustand.aktiv = pid;
  zustand.koord?.kiTurnStart(pid);
  const mess = { t0: performance.now(), pid };
  zustand.mess = mess;
  $("du").textContent = anzeige;
  $("er").textContent = "";
  $("wer").textContent = PERSONAS[pid].name;
  figurZustand(pid, "denkt");
  status(`${PERSONAS[pid].name} denkt …`);
  const sag = sprecher(pid, gen);
  const teiler = new Satzteiler();
  let antwort = "", gesagt = "", letzte = Promise.resolve();
  const satzRaus = (satz) => {
    $("er").textContent += (($("er").textContent ? " " : "") + satz);
    if (!mess.satz) mess.satz = performance.now();
    gesagt += (gesagt ? " " : "") + satz;
    letzte = sag(satz);
  };
  try {
    const strom = await zustand.engine.chat.completions.create({
      messages: nachrichten(pid, inhalt), stream: true, temperature: 0.6, top_p: 0.9, max_tokens: 220,
    });
    for await (const teil of strom) {
      if (gen !== zustand.gen) break;
      const d = teil.choices?.[0]?.delta?.content || "";
      if (d && !mess.token) mess.token = performance.now();
      antwort += d;
      for (const satz of teiler.futter(d)) satzRaus(satz);
    }
    if (gen === zustand.gen) for (const satz of teiler.ende()) satzRaus(satz);
    await letzte;
    await fig.spieler.fertig(gen);
    await fig.anam?.fertig(() => gen === zustand.gen);
  } catch (e) {
    if (gen === zustand.gen) status("Fehler: " + (e.message || e));
  }
  const abgebrochen = gen !== zustand.gen;
  if (!abgebrochen) {
    fig.verlauf.push({ role: "user", content: inhalt }, { role: "assistant", content: antwort.trim() });
    fig.verlauf = fig.verlauf.slice(-12);
    figurZustand(pid, zustand.koord?.stummAn[pid] ? "stumm" : "bereit");
    zustand.aktiv = null;
  }
  return { gesagt, abgebrochen };
}

/** Aktionen der Turn-Koordination ausfuehren; KI-zu-KI-Folgen nur ueber die Koordination. */
async function ausfuehren(aktionen, vorher = null) {
  let start = null;
  for (const a of aktionen) {
    if (a.art === Art.STOPPEN) stoppen();
    else if (a.art === Art.VORMERKEN) status(`${PERSONAS[a.persona].name} ist gleich dran`);
    else if (a.art === Art.ANTWORTEN && !start) start = a;
  }
  if (!start) return;
  if (!vorher) zustand.thema = start.grund === "beide_angesprochen" ? start.frage : "";
  const inhalt = vorher
    ? peerNachricht(vorher.pid, vorher.gesagt, start.frage, start.grund, start.persona, zustand.thema)
    : start.frage;
  const anzeige = vorher ? `${PERSONAS[vorher.pid].name} → ${PERSONAS[start.persona].name}` : start.frage;
  const { gesagt, abgebrochen } = await antworten(start.persona, inhalt, anzeige);
  const folge = zustand.koord.kiTurnEnde(start.persona, gesagt, performance.now() / 1000, abgebrochen);
  if (!abgebrochen) status(folge.length ? "" : "bereit");
  if (folge.length) await ausfuehren(folge, { pid: start.persona, gesagt });
}

/** Menschliche Eingabe (getippt oder gesprochen). */
async function frage(text) {
  text = text.trim().slice(0, 600);
  if (!text || !zustand.engine) return;
  if (zustand.modus !== "beide") {
    stoppen();
    const pid = aktivePids()[0];
    const r = await antworten(pid, text, text);
    if (!r.abgebrochen) status("bereit");
    return;
  }
  const k = zustand.koord;
  const akt = k.eingang({ text, ende_s: performance.now() / 1000, teilnehmer_id: "mensch" });
  $("du").textContent = text;
  if (akt.every((a) => a.art === Art.IGNORIEREN)) {
    const g = akt[0]?.grund;
    status(g === "gesperrt" ? "gestoppt – Stopp-Taste zum Freigeben"
      : g === "stumm" ? "stumm geschaltet"
      : "Bitte mit Namen ansprechen: „Frau Schmidt, …“, „Herr Schmidt, …“ oder „Frau und Herr Schmidt, …“");
    if (akt.some((a) => a.grund === "notaus_global")) stoppen();
    return;
  }
  if (akt.some((a) => a.grund === "notaus_global")) { stoppen(); status("beide gestoppt – Stopp-Taste gibt frei"); return; }
  await ausfuehren(akt);
}

// ------------------------------------------------------------------- Hoeren --
function hoeren() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { status("Spracherkennung fehlt – bitte tippen"); return; }
  if (zustand.hoert) { zustand.rec?.stop(); return; }
  // Mensch spricht: laufende KI-Ausgabe endet (Vorrang Mensch), niemand startet neu
  if (zustand.koord) zustand.koord.menschUnterbricht();
  stoppen();
  setzeAudioSession("play-and-record");
  const rec = new SR();
  zustand.rec = rec;
  rec.lang = "de-DE";
  rec.interimResults = true;
  rec.continuous = false;
  let final = "";
  zustand.hoert = true;
  $("sprechen").classList.add("aktiv");
  $("sprechen").textContent = "Ich höre … (tippen = fertig)";
  status("hört zu");
  rec.onresult = (ev) => {
    let vorl = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) final += r[0].transcript; else vorl += r[0].transcript;
    }
    $("du").textContent = (final + " " + vorl).trim();
  };
  rec.onerror = (ev) => {
    if (ev.error === "not-allowed") status("Mikrofon/Spracherkennung nicht erlaubt (Einstellungen > Safari)");
    else if (ev.error !== "no-speech" && ev.error !== "aborted") status("Spracherkennung: " + ev.error);
  };
  rec.onend = () => {
    zustand.hoert = false;
    $("sprechen").classList.remove("aktiv");
    $("sprechen").textContent = "Tippen & sprechen";
    setzeAudioSession("playback");
    const text = (final || $("du").textContent || "").trim();
    if (text) frage(text); else status("bereit");
  };
  rec.start();
}

function setzeAudioSession(typ) {
  // iOS: ohne das spielt WebAudio nach dem Mikrofon leise ueber den Hoerer
  try { if (navigator.audioSession) navigator.audioSession.type = typ; } catch { /* aeltere Safari */ }
  zustand.ctx?.resume?.();
}

// ------------------------------------------------------------------- Buehne --
function buehneAufbauen() {
  const pids = aktivePids();
  $("buehne").dataset.modus = zustand.modus;
  for (const pid of PIDS) {
    const k = document.querySelector(`.figur[data-pid="${pid}"]`);
    k.hidden = !pids.includes(pid);
    const fig = (zustand.fig[pid] ||= { verlauf: [] });
    fig.kachel = k;
    fig.canvas = k.querySelector("canvas");
    fig.video = k.querySelector("video");
    fig.ctx2d = fig.canvas?.getContext("2d");
    fig.spieler ||= new Spieler(zustand.ctx);
    fig.stroeme ||= [];
    k.classList.toggle("ohne-bild", !PERSONAS[pid].avatar);
  }
  document.title = zustand.modus === "beide" ? "Frau & Herr Schmidt" : PERSONAS[pids[0]].name;
}

// --------------------------------------------------------------- Einrichtung --
function einrichtungAnzeigen() {
  const sel = $("modell");
  const vorhanden = new Set(prebuiltAppConfig.model_list.map((m) => m.model_id));
  sel.innerHTML = "";
  for (const m of MODELLE.filter((x) => vorhanden.has(x.id))) {
    const o = document.createElement("option");
    o.value = m.id;
    o.textContent = m.name;
    sel.appendChild(o);
  }
  sel.value = localStorage.getItem(SPEICHER.modell) || STANDARD_MODELL;
  if (!sel.value) sel.value = STANDARD_MODELL; // gespeichertes Modell nicht (mehr) in der Liste
  $("region").value = localStorage.getItem(SPEICHER.region) || "swedencentral";
  $("anrede").value = localStorage.getItem(SPEICHER.anrede) || "sie";
  $("anredeFrau").value = localStorage.getItem(SPEICHER.anredeFrau) || "sie";
  const anredeZeilen = () => {
    const m = $("modus").value;
    $("anredeHerrZeile").hidden = m === "frau";
    $("anredeFrauZeile").hidden = m === "herr";
  };
  $("modus").onchange = anredeZeilen;
  $("modus").value = localStorage.getItem(SPEICHER.modus) || "herr";
  if (!$("modus").value) $("modus").value = "herr";
  anredeZeilen();
  if (localStorage.getItem(SPEICHER.schluessel)) $("schluessel").placeholder = "gespeichert (leer lassen = behalten)";
}

async function starten() {
  const knopf = $("laden");
  knopf.disabled = true;
  try {
    const neu = $("schluessel").value.trim();
    const schluessel = neu || localStorage.getItem(SPEICHER.schluessel) || "";
    const region = $("region").value.trim().toLowerCase();
    if (schluessel.length < 16 && !TEST) throw new Error("Bitte den Azure-Speech-Schlüssel eingeben.");
    if (!/^[a-z0-9]{3,30}$/.test(region)) throw new Error("Region ungültig (z. B. swedencentral).");
    if (!navigator.gpu) throw new Error("WebGPU fehlt. Bitte iOS/Safari aktualisieren (ab iOS 26).");
    zustand.ctx = zustand.ctx || new AudioContext();
    zustand.ctx.resume().catch(() => {}); // nicht warten: ohne Nutzergeste bleibt das Promise offen
    setzeAudioSession("playback");
    stoppen();
    zustand.anrede = { "herr-schmidt": $("anrede").value, "frau-schmidt": $("anredeFrau").value };
    zustand.modell = $("modell").value;
    zustand.modus = $("modus").value;
    buehneAufbauen();
    zustand.koord = zustand.modus === "beide" ? new TurnKoordinator() : null;
    for (const pid of PIDS) if (zustand.fig[pid]) zustand.fig[pid].verlauf = [];

    $("ladeText").textContent = "Avatar laden …";
    for (const pid of aktivePids()) {
      const fig = zustand.fig[pid], basis = PERSONAS[pid].avatar;
      if (basis && !fig.atlas) await avatarLaden(fig, basis);
      fig.video?.play().catch(() => {});
    }

    $("ladeText").textContent = "Azure-Stimme prüfen …";
    const gruesse = [];
    zustand.stimme = TEST ? new TestStimme(zustand.ctx) : new Stimme(schluessel, region);
    const gpuZugang = localStorage.getItem(SPEICHER.gpuZugang);
    for (const pid of aktivePids()) { // Anam-Gesicht wie Jarvis, Schein ueber eigenen Modal-Dienst
      const fig = zustand.fig[pid];
      // Nur Herr Schmidt: Frau Schmidt laeuft getrennt in Jarvis (Dennis 14.12.).
      if (pid === "herr-schmidt" && gpuZugang && !PARAM.has("ohneanam") && !fig.anam) {
        fig.anam = new AnamFigur({ pid, video: fig.kachel.querySelector("video.anam"), zugang: gpuZugang,
          modell: PARAM.get("anammodell"), beiStatus: status });
      }
    }
    if (gpuZugang && PARAM.has("musetalk") && aktivePids().some((p) => PERSONAS[p].avatar)) {
      zustand.gpu ||= new GpuRender(PARAM.get("gpu") || GPU_URL, gpuZugang);
      status("GPU-Lippen starten …");
      zustand.gpu.verbinden() // Kaltstart laeuft parallel zum Modell-Laden
        .then(() => status("bereit · GPU-Lippen an"))
        .catch((e) => status("GPU-Lippen aus: " + e.message));
    }
    for (const pid of aktivePids()) {
      const text = begruessung(zustand.anrede[pid], pid, zustand.modus === "beide");
      gruesse.push({ pid, text, pcm: TEST ? null : await zustand.stimme.sprich(text, PERSONAS[pid].stimme) }); // prueft Schluessel
    }
    if (!TEST) localStorage.setItem(SPEICHER.schluessel, schluessel);
    localStorage.setItem(SPEICHER.region, region);
    localStorage.setItem(SPEICHER.modell, zustand.modell);
    localStorage.setItem(SPEICHER.anrede, zustand.anrede["herr-schmidt"]);
    localStorage.setItem(SPEICHER.anredeFrau, zustand.anrede["frau-schmidt"]);
    localStorage.setItem(SPEICHER.modus, zustand.modus);
    $("schluessel").value = "";

    // Ohne shader-f16 (aeltere GPUs) die f32-Variante desselben Modells nehmen
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("Keine WebGPU-Grafik verfügbar.");
    let modellId = zustand.modell;
    if (!adapter.features.has("shader-f16")) {
      const f32 = modellId.replace("q4f16_1", "q4f32_1");
      if (prebuiltAppConfig.model_list.some((m) => m.model_id === f32)) modellId = f32;
    }
    if (!zustand.engine || zustand.engine.__modell !== modellId) {
      $("fortschritt").hidden = false;
      const worker = new Worker(new URL("./llm-worker.js", import.meta.url), { type: "module" });
      zustand.engine = await CreateWebWorkerMLCEngine(worker, modellId, {
        initProgressCallback: (r) => {
          $("fortschritt").value = r.progress || 0;
          $("ladeText").textContent = r.text || "";
        },
      });
      zustand.engine.__modell = modellId;
    }
    $("fortschritt").hidden = true;
    $("einrichtung").hidden = true;
    $("gespraech").hidden = false;
    status("bereit");
    try { zustand.wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* optional */ }
    // Begruessung nacheinander, nie gleichzeitig
    let ab = 0;
    for (const g of gruesse) {
      if (!g.pcm) continue;
      const fig = zustand.fig[g.pid];
      if (fig.anam) {
        try { await fig.anam.sprich(g.pcm, 24000); continue; } catch (e) { status("Anam aus: " + e.message); fig.anam = null; }
      }
      const start = fig.spieler.spiele(g.pcm, fig.mund ? fig.mund.folge(g.pcm, 24000) : [], 24000, ab);
      ab = start + g.pcm.length / 24000 + 0.25;
    }
    $("wer").textContent = gruesse.length > 1 ? "" : PERSONAS[gruesse[0].pid].name;
    $("er").textContent = gruesse.map((g) => g.text).join(" ");
  } catch (e) {
    $("ladeText").textContent = e.message || String(e);
    $("fortschritt").hidden = true;
  } finally {
    knopf.disabled = false;
  }
}

async function vergessen() {
  stoppen();
  for (const k of Object.values(SPEICHER)) localStorage.removeItem(k);
  for (const m of MODELLE) {
    for (const id of [m.id, m.id.replace("q4f16_1", "q4f32_1")]) {
      try { await deleteModelAllInfoInCache(id); } catch { /* nicht da */ }
    }
  }
  $("ladeText").textContent = "Schlüssel und Modelle gelöscht.";
  $("schluessel").placeholder = "wird nur auf diesem Gerät gespeichert";
}

/** Tippen auf eine Figur (nur Modus beide): stumm schalten / wieder freigeben. */
function figurAntippen(pid) {
  const k = zustand.koord;
  if (!k) return;
  const an = !k.stummAn[pid];
  const akt = k.stumm(pid, an);
  if (akt.some((a) => a.art === Art.STOPPEN)) stoppen();
  figurZustand(pid, an ? "stumm" : "bereit");
}

// ------------------------------------------------------------------- Start --
if (TEST) window.__hs = { zustand, frage, stoppen, messungen, figurAntippen };
einrichtungAnzeigen();
zeichnen();
$("laden").addEventListener("click", starten);
$("vergessen").addEventListener("click", vergessen);
$("sprechen").addEventListener("click", () => { zustand.ctx?.resume(); hoeren(); });
$("stopp").addEventListener("click", () => {
  // Regie-Stopp: alles sofort still; gibt eine durch „Schmidt, stopp“ gesetzte Sperre wieder frei
  zustand.koord?.notaus(null);
  stoppen();
  zustand.koord?.regieFreigabe();
  status("gestoppt");
});
$("tippen").addEventListener("submit", (ev) => {
  ev.preventDefault();
  zustand.ctx?.resume();
  const t = $("eingabe").value;
  $("eingabe").value = "";
  frage(t);
});
$("zurEinrichtung").addEventListener("click", () => {
  stoppen();
  $("gespraech").hidden = true;
  $("einrichtung").hidden = false;
});
for (const pid of PIDS) document.querySelector(`.figur[data-pid="${pid}"]`).addEventListener("click", () => figurAntippen(pid));
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && zustand.wakeLock?.released === true && !$("gespraech").hidden) {
    try { zustand.wakeLock = await navigator.wakeLock.request("screen"); } catch { /* optional */ }
  }
});
