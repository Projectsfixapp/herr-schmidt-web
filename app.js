// Herr Schmidt – Web-App fuer Safari (iPhone). Alles im Browser:
// Safari-Spracherkennung -> WebLLM (WebGPU, im Worker) -> Azure-Stimme (Steffan) -> WebAudio,
// Mund aus dem MuseTalk-Atlas, auf dem iPhone ueber den Idle-Clip gezeichnet.

import { CreateWebWorkerMLCEngine, prebuiltAppConfig, deleteModelAllInfoInCache } from "./vendor/web-llm.js";
import { Mundformen } from "./lip.js";
import { begruessung, Satzteiler, ssml, systemprompt } from "./persona.js";

const MODELLE = [
  { id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC", name: "Qwen 2.5 1,5B – schnell, ca. 1 GB" },
  { id: "gemma-2-2b-it-q4f16_1-MLC", name: "Gemma 2 2B – besseres Deutsch, ca. 1,5 GB (empfohlen)" },
  { id: "Llama-3.2-3B-Instruct-q4f16_1-MLC", name: "Llama 3.2 3B – ca. 2 GB, iPhone mit 8 GB" },
];
const STANDARD_MODELL = "gemma-2-2b-it-q4f16_1-MLC";
const TEST = new URLSearchParams(location.search).has("test"); // lokale Pruefung ohne Azure
if (TEST) MODELLE.unshift({ id: "Qwen2.5-0.5B-Instruct-q4f16_1-MLC", name: "TEST Qwen 0,5B" });
const SPEICHER = { schluessel: "hs.azureKey", region: "hs.azureRegion", modell: "hs.modell", anrede: "hs.anrede" };
const $ = (id) => document.getElementById(id);

const zustand = {
  engine: null, modell: "", anrede: "sie", verlauf: [], gen: 0,
  ctx: null, spieler: null, stimme: null, atlas: null, mund: null, patches: null,
  wakeLock: null, hoert: false,
};

// ------------------------------------------------------------------ Status --
function status(text) { $("status").textContent = text; }

// ------------------------------------------------------------------ Stimme --
class Stimme {
  constructor(schluessel, region) {
    const SDK = window.SpeechSDK;
    if (!SDK) throw new Error("Azure Speech SDK nicht geladen");
    const cfg = SDK.SpeechConfig.fromSubscription(schluessel, region);
    cfg.speechSynthesisOutputFormat = SDK.SpeechSynthesisOutputFormat.Raw24Khz16BitMonoPcm;
    this.SDK = SDK;
    this.syn = new SDK.SpeechSynthesizer(cfg, null); // null: keine SDK-Wiedergabe, wir spielen selbst
    this.schluessel = schluessel;
    this.region = region;
  }

  /** Text -> Float32Array PCM 24 kHz mono. Erst SDK (WebSocket), bei Nicht-Auth-Fehler REST. */
  async sprich(text) {
    try {
      return await this._sdk(text);
    } catch (e) {
      if (/Schlüssel/.test(e.message)) throw e;
      return await this._rest(text);
    }
  }

  async _rest(text) {
    const r = await fetch(`https://${this.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": this.schluessel,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm",
      },
      body: ssml(text),
    });
    if (r.status === 401 || r.status === 403) throw new Error(azureFehlerText("401"));
    if (!r.ok) throw new Error(azureFehlerText(`HTTP ${r.status}`));
    const i16 = new Int16Array(await r.arrayBuffer());
    const f = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
    return f;
  }

  _sdk(text) {
    return new Promise((ok, fehler) => {
      this.syn.speakSsmlAsync(ssml(text), (r) => {
        if (r.reason === this.SDK.ResultReason.SynthesizingAudioCompleted) {
          const i16 = new Int16Array(r.audioData);
          const f = new Float32Array(i16.length);
          for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
          ok(f);
        } else {
          fehler(new Error(azureFehlerText(r.errorDetails || "Azure-Fehler")));
        }
      }, (e) => fehler(new Error(azureFehlerText(String(e)))));
    });
  }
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
      // auf 24 kHz bringen, damit der restliche Weg identisch bleibt
      const n = Math.round(b.duration * 24000), src = b.getChannelData(0), out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = src[Math.min(src.length - 1, Math.floor((i * b.sampleRate) / 24000))];
      this.pcm = out;
    }
    return this.pcm;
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

  spiele(pcm, formen, sr = 24000) {
    const buf = this.ctx.createBuffer(1, pcm.length, sr);
    buf.copyToChannel(pcm, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    const start = Math.max(this.ctx.currentTime + 0.06, this.naechste);
    src.start(start);
    this.naechste = start + buf.duration;
    this.segmente.push({ start, dauer: buf.duration, formen });
    this.quellen.add(src);
    src.onended = () => this.quellen.delete(src);
  }

  /** Mundform fuer das gerade Hoerbare (-1 = still). */
  formJetzt() {
    const t = this.ctx.currentTime - (this.ctx.outputLatency || this.ctx.baseLatency || 0);
    while (this.segmente.length && this.segmente[0].start + this.segmente[0].dauer < t - 0.5) this.segmente.shift();
    for (const s of this.segmente) {
      if (t >= s.start && t < s.start + s.dauer) {
        const f = s.formen[Math.floor((t - s.start) * 25)];
        return f === undefined ? -1 : f;
      }
    }
    return -1;
  }

  spricht() { return this.ctx.currentTime < this.naechste; }

  stopp() {
    for (const s of this.quellen) { try { s.stop(); } catch { /* schon beendet */ } }
    this.quellen.clear();
    this.segmente = [];
    this.naechste = 0;
  }
}

// ------------------------------------------------------------------ Avatar --
async function avatarLaden() {
  const r = await fetch("avatar/atlas.json", { cache: "no-cache" });
  if (!r.ok) throw new Error("Avatar-Atlas fehlt");
  const atlas = await r.json();
  const patches = await Promise.all(atlas.basen.map((b) => Promise.all(
    Array.from({ length: atlas.k }, (_, k) => new Promise((ok, fehler) => {
      const img = new Image();
      img.onload = () => ok(img);
      img.onerror = () => fehler(new Error(`Atlasbild b${b}_k${k} fehlt`));
      img.src = `avatar/atlas/b${b}_k${k}.webp`;
    })))));
  zustand.atlas = atlas;
  zustand.patches = patches;
  zustand.mund = new Mundformen(atlas);
  // Hochkant: Bildausschnitt aufs Gesicht legen
  const cb = atlas.crop_box;
  const cx = cb.reduce((s, c) => s + (c[0] + c[2]) / 2, 0) / cb.length;
  const cy = cb.reduce((s, c) => s + (c[1] + c[3]) / 2, 0) / cb.length;
  $("avatar").style.objectPosition = `${((cx / atlas.breite) * 100).toFixed(1)}% ${((cy / atlas.hoehe) * 100).toFixed(1)}%`;
}

function naechsteBasis(i) {
  const { basen, frames } = zustand.atlas;
  let best = 0, bestD = 1e9;
  basen.forEach((b, j) => {
    const d = Math.min(Math.abs(b - i), frames - Math.abs(b - i));
    if (d < bestD) { bestD = d; best = j; }
  });
  return best;
}

function zeichnen() {
  const video = $("idle"), g = $("avatar").getContext("2d");
  const schleife = () => {
    if (video.readyState >= 2) {
      g.drawImage(video, 0, 0, 1280, 720);
      const a = zustand.atlas;
      if (a && zustand.spieler) {
        const f = zustand.spieler.formJetzt();
        if (f >= 0) {
          const i = Math.min(a.frames - 1, Math.floor(video.currentTime * a.fps_idle));
          const img = zustand.patches[naechsteBasis(i)][f];
          const [xs, ys, xe, ye] = a.crop_box[i];
          g.drawImage(img, xs, ys, xe - xs, ye - ys);
        }
      }
    }
    requestAnimationFrame(schleife);
  };
  requestAnimationFrame(schleife);
}

// ---------------------------------------------------------------- Gespraech --
function nachrichten(frage) {
  const sys = systemprompt(zustand.anrede);
  const verlauf = zustand.verlauf.slice(-12);
  if (zustand.modell.startsWith("gemma")) {
    // Gemma kennt keine System-Rolle: Regeln vor die erste Nutzernachricht
    const erste = verlauf.length ? verlauf : [];
    const alle = [...erste, { role: "user", content: frage }];
    alle[0] = { role: "user", content: sys + "\n\n" + alle[0].content };
    return alle;
  }
  return [{ role: "system", content: sys }, ...verlauf, { role: "user", content: frage }];
}

function stoppen() {
  zustand.gen++;
  zustand.spieler?.stopp();
  try { zustand.engine?.interruptGenerate(); } catch { /* nichts laeuft */ }
}

/** Saetze der Reihe nach synthetisieren und abspielen (Reihenfolge bleibt). */
function sprecher(gen) {
  let kette = Promise.resolve();
  return (satz) => {
    const tts = zustand.stimme.sprich(satz); // sofort anfordern (parallel), spielen in Reihenfolge
    kette = kette.then(async () => {
      const pcm = await tts;
      if (gen !== zustand.gen) return;
      zustand.spieler.spiele(pcm, zustand.mund.folge(pcm, 24000));
    }).catch((e) => { if (gen === zustand.gen) status(e.message); });
    return kette;
  };
}

async function frage(text) {
  text = text.trim().slice(0, 600);
  if (!text || !zustand.engine) return;
  stoppen();
  const gen = zustand.gen;
  $("du").textContent = text;
  $("er").textContent = "";
  status("denkt …");
  const sag = sprecher(gen);
  const teiler = new Satzteiler();
  let antwort = "", letzte = Promise.resolve();
  try {
    const strom = await zustand.engine.chat.completions.create({
      messages: nachrichten(text), stream: true, temperature: 0.6, top_p: 0.9, max_tokens: 220,
    });
    for await (const teil of strom) {
      if (gen !== zustand.gen) return;
      const d = teil.choices?.[0]?.delta?.content || "";
      antwort += d;
      for (const satz of teiler.futter(d)) {
        $("er").textContent += (($("er").textContent ? " " : "") + satz);
        letzte = sag(satz);
        status("spricht");
      }
    }
    for (const satz of teiler.ende()) {
      $("er").textContent += (($("er").textContent ? " " : "") + satz);
      letzte = sag(satz);
    }
    await letzte;
    if (gen !== zustand.gen) return;
    zustand.verlauf.push({ role: "user", content: text }, { role: "assistant", content: antwort.trim() });
    zustand.verlauf = zustand.verlauf.slice(-12);
    status("bereit");
  } catch (e) {
    if (gen === zustand.gen) status("Fehler: " + (e.message || e));
  }
}

// ------------------------------------------------------------------- Hoeren --
function hoeren() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { status("Spracherkennung fehlt – bitte tippen"); return; }
  if (zustand.hoert) { zustand.rec?.stop(); return; }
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
    zustand.spieler = zustand.spieler || new Spieler(zustand.ctx);
    zustand.anrede = $("anrede").value;
    zustand.modell = $("modell").value;

    $("ladeText").textContent = "Avatar laden …";
    if (!zustand.atlas) await avatarLaden();
    $("idle").play().catch(() => {});

    $("ladeText").textContent = "Azure-Stimme prüfen …";
    let gruss = null;
    if (TEST) {
      zustand.stimme = new TestStimme(zustand.ctx);
    } else {
      zustand.stimme = new Stimme(schluessel, region);
      gruss = await zustand.stimme.sprich(begruessung(zustand.anrede)); // prueft Schluessel
    }
    if (!TEST) localStorage.setItem(SPEICHER.schluessel, schluessel);
    localStorage.setItem(SPEICHER.region, region);
    localStorage.setItem(SPEICHER.modell, zustand.modell);
    localStorage.setItem(SPEICHER.anrede, zustand.anrede);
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
    if (gruss) zustand.spieler.spiele(gruss, zustand.mund.folge(gruss, 24000));
    $("er").textContent = begruessung(zustand.anrede);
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

// ------------------------------------------------------------------- Start --
if (TEST) window.__hs = { zustand, frage, stoppen };
einrichtungAnzeigen();
zeichnen();
$("laden").addEventListener("click", starten);
$("vergessen").addEventListener("click", vergessen);
$("sprechen").addEventListener("click", () => { zustand.ctx?.resume(); hoeren(); });
$("stopp").addEventListener("click", () => { stoppen(); status("gestoppt"); });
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
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && zustand.wakeLock?.released === true && !$("gespraech").hidden) {
    try { zustand.wakeLock = await navigator.wakeLock.request("screen"); } catch { /* optional */ }
  }
});
