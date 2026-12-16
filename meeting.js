// Herr Schmidt LIGHT im Meeting (Weg A). Zwei Ansichten:
//  #m=<schein>  -> laeuft im Recall-Bot-Browser: Meeting-Ton -> Dienst (WebSocket), Antwort-PCM -> Anam.
//  sonst        -> Steuerung fuer Dennis: oben direkt mit Herrn Schmidt sprechen, darunter
//                  Bot einladen / rausholen (persoenlicher Zugang wie in der App).
// Alle Schluessel bleiben im Modal-Dienst cloud/schmidt_meeting.py. Diese Seite haelt nur Scheine.

import { linkFinden } from "./meeting-link.js?v=0.7.1";

const DIENST = "https://dennis-beichert--schmidt-light-meeting-web.us-east.modal.run";
const SDK_URL = "./vendor/anam-sdk-4.30.1.js";
const ZUGANG_KEY = "hs.gpuZugang"; // derselbe Speicherplatz wie in app.js
const BOT_KEY = "hs.meetingBot";
const $ = (id) => document.getElementById(id);

const frag = new URLSearchParams(location.hash.slice(1));
if (frag.get("zugang")) {
  localStorage.setItem(ZUGANG_KEY, frag.get("zugang"));
  history.replaceState(null, "", location.pathname);
}

if (frag.get("m")) botStarten(frag.get("m"), frag.get("anrede") === "du" ? "du" : "sie", frag.get("avatar") !== "0");
else steuerung();

// ------------------------------------------------------------- Sprechverbindung --
// Gemeinsam fuer Bot-Ansicht (modus "meeting": Meeting-Ton, Namens-Tor) und das Direktgespraech
// auf der Steuerseite (modus "direkt": Mikrofon von Dennis mit Echounterdrueckung, kein Namens-Tor).
// ctx: auf Mobilgeraeten (iOS) muss der AudioContext im Klick selbst entstehen, sonst bleibt er stumm.
async function sprechen({ schein, anrede, mitAvatar, modus, video, zeig, melden = () => {}, ctx = null }) {
  let strom = null, client = null, offen = false, aus = false, ws = null, wartezeit = 1000;

  async function anamAn(token) {
    try {
      const { createClient } = await import(SDK_URL);
      client = createClient(token, { disableInputAudio: true }); // Anam hoert nicht zu, nur Gesicht
      await client.streamToVideoElement(video.id);
      strom = client.createAgentAudioInputStream({ encoding: "pcm_s16le", sampleRate: 16000, channels: 1 });
      video.classList.add("an");
      video.muted = false;
      if (video.paused) {
        await video.play().catch(() => {
          // iOS kann Ton blockieren: einmal Tippen gibt ihn frei.
          zeig("Zum Hören einmal auf Herrn Schmidt tippen.");
          video.addEventListener("click", () => { video.play().catch(() => {}); zeig(""); }, { once: true });
        });
      }
      zeig("");
      melden({ typ: "bereit" });
    } catch (e) {
      zeig(`Anam aus: ${e?.message || e}`);
    }
  }

  const direkt = modus === "direkt";
  // Meeting: Recall gibt den Ton der anderen als Mikrofon frei (roh). Direkt: echtes Mikrofon, Echo raus.
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: direkt, noiseSuppression: direkt, autoGainControl: direkt, channelCount: 1 },
  });
  ctx = ctx || new AudioContext();
  await ctx.resume().catch(() => {});
  const faktor = ctx.sampleRate / 16000; // Mikrofon laeuft meist mit 44,1/48 kHz, Dienst will 16 kHz

  function verbinden() {
    const u = new URL(DIENST.replace("https://", "wss://") + "/ws");
    u.searchParams.set("m", schein);
    u.searchParams.set("anrede", anrede);
    u.searchParams.set("avatar", mitAvatar ? "1" : "0");
    if (direkt) u.searchParams.set("modus", "direkt");
    ws = new WebSocket(u);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => { wartezeit = 1000; zeig(""); if (!mitAvatar) melden({ typ: "bereit" }); };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") {
        if (strom) { strom.sendAudioChunk(new Uint8Array(ev.data)); offen = true; }
        else if (!mitAvatar) direktAbspielen(ev.data);
        return;
      }
      const d = JSON.parse(ev.data);
      if (d.typ === "anam" && !client) anamAn(d.sessionToken);
      else if (d.typ === "ende" && strom && offen) { strom.endSequence(); offen = false; }
      else if (d.typ === "status") zeig(d.text);
      melden(d);
    };
    ws.onclose = (ev) => {
      if (aus) return;
      if (ev.code === 4401) { zeig("Schein abgelaufen"); melden({ typ: "zu" }); return; }
      zeig("Verbindung weg, neuer Versuch …");
      setTimeout(verbinden, wartezeit);
      wartezeit = Math.min(wartezeit * 2, 15000);
    };
  }
  verbinden();

  // Ohne Avatar: Antwort-PCM (16 kHz s16le) lueckenlos hintereinander abspielen.
  let naechster = 0;
  function direktAbspielen(buf) {
    const i16 = new Int16Array(buf);
    const ab = ctx.createBuffer(1, i16.length, 16000);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 32768;
    const q = ctx.createBufferSource();
    q.buffer = ab;
    q.connect(ctx.destination);
    naechster = Math.max(naechster, ctx.currentTime + 0.05);
    q.start(naechster);
    naechster += ab.duration;
  }

  // Float (Geraeterate) -> 16 kHz Int16 (lineare Interpolation), Pakete je ca. 85-256 ms an den Dienst.
  const quelle = ctx.createMediaStreamSource(mic);
  const proz = ctx.createScriptProcessor(4096, 1, 1);
  let pos = 0, letzterPegel = 0;
  proz.onaudioprocess = (e) => {
    const f = e.inputBuffer.getChannelData(0);
    const jetzt = performance.now();
    if (jetzt - letzterPegel > 150) {
      let q = 0;
      for (let i = 0; i < f.length; i += 4) q += f[i] * f[i];
      melden({ typ: "pegel", wert: Math.min(1, Math.sqrt(q / (f.length / 4)) * 6) });
      letzterPegel = jetzt;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) { pos = 0; return; }
    const n = Math.ceil((f.length - pos) / faktor); // alle Stellen x = pos + k*faktor < Laenge
    const i16 = new Int16Array(Math.max(0, n));
    for (let k = 0; k < n; k++) {
      const x = pos + k * faktor, i = Math.floor(x), t = x - i;
      const v = f[i] * (1 - t) + (f[i + 1] ?? f[i]) * t;
      i16[k] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    pos = pos + n * faktor - f.length;
    if (pos < 0) pos = 0;
    ws.send(i16.buffer);
  };
  const stumm = ctx.createGain();
  stumm.gain.value = 0; // eigenes Mikrofon nicht wieder abspielen
  quelle.connect(proz);
  proz.connect(stumm);
  stumm.connect(ctx.destination);

  return {
    stoppen() {
      aus = true;
      try { ws?.close(); } catch {}
      try { client?.stopStreaming(); } catch {}
      mic.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
      video.classList.remove("an");
    },
  };
}

// --------------------------------------------------------------------- Bot-Ansicht --
function botStarten(schein, anrede, mitAvatar) {
  $("bot").hidden = false;
  const zeig = (t) => { $("botstatus").textContent = t; };
  sprechen({ schein, anrede, mitAvatar, modus: "meeting", video: $("gesicht"), zeig })
    .catch((e) => zeig(`Start fehlgeschlagen: ${e?.message || e}`));
}

// ---------------------------------------------------------------------- Steuerung --
const STATUS_TEXT = {
  ready: ["Bereit", "warten"], joining_call: ["Wählt sich ein …", "warten"],
  in_waiting_room: ["Im Wartebereich – bitte zulassen", "warten"],
  in_call_not_recording: ["Im Meeting", "drin"], in_call_recording: ["Im Meeting", "drin"],
  recording_permission_allowed: ["Im Meeting", "drin"], call_ended: ["Meeting beendet", "aus"],
  done: ["Hat das Meeting verlassen", "aus"], fatal: ["Fehler beim Beitreten", "aus"],
  recording_permission_denied: ["Im Meeting abgelehnt", "aus"],
};
const ENDE = new Set(["call_ended", "done", "fatal", "recording_permission_denied"]);

function steuerung() {
  $("steuerung").hidden = false;
  const zeig = (t) => { $("status").textContent = t; };
  const zugang = localStorage.getItem(ZUGANG_KEY);
  if (!zugang) {
    zeig("Kein persönlicher Zugang auf diesem Gerät. Einmal den persönlichen Link öffnen.");
    return;
  }
  let anrede = localStorage.getItem("hs.meetingAnrede") || "sie";
  let gefunden = null, abfrage = null;

  async function post(pfad, daten) {
    const r = await fetch(DIENST + pfad, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ zugang, ...daten }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.fehler || `HTTP ${r.status}`);
    return d;
  }

  // Schritt 1: Link (ganze Einladung erlaubt)
  function linkPruefen() {
    gefunden = linkFinden($("link").value);
    const p = $("plattform");
    if (gefunden) { p.textContent = `✓ ${gefunden.plattform} erkannt`; p.className = "hinweis ok"; }
    else if ($("link").value.trim()) { p.textContent = "Kein Teams-, Meet-, Zoom- oder Webex-Link gefunden."; p.className = "hinweis fehler"; }
    else { p.textContent = ""; p.className = "hinweis"; }
    $("einladen").disabled = !gefunden;
  }
  $("link").addEventListener("input", linkPruefen);
  async function einfuegen(ziel, danach) {
    try { $(ziel).value = await navigator.clipboard.readText(); danach?.(); }
    catch { zeig("Zwischenablage nicht lesbar – bitte lange tippen und Einfügen wählen."); }
  }
  $("linkEinfuegen").onclick = () => einfuegen("link", linkPruefen);

  // Schritt 2: Briefing
  const zaehlen = () => { $("zeichen").textContent = $("briefing").value.length; };
  $("briefing").addEventListener("input", zaehlen);
  $("briefingEinfuegen").onclick = () => einfuegen("briefing", () => {
    $("briefing").value = $("briefing").value.slice(0, 1500); zaehlen();
  });

  // Schritt 3: Sie/Du + ohne Avatar
  const anredeZeigen = () => document.querySelectorAll("[data-anrede]")
    .forEach((b) => b.classList.toggle("an", b.dataset.anrede === anrede));
  document.querySelectorAll("[data-anrede]").forEach((b) => {
    b.onclick = () => { anrede = b.dataset.anrede; localStorage.setItem("hs.meetingAnrede", anrede); anredeZeigen(); };
  });
  anredeZeigen();
  $("ohneAvatar").checked = localStorage.getItem("hs.meetingOhneAvatar") === "1";
  $("ohneAvatar").onchange = () => localStorage.setItem("hs.meetingOhneAvatar", $("ohneAvatar").checked ? "1" : "0");

  // Direktgespraech oben auf der Seite (wie Frau Schmidt in Jarvis)
  let sitzung = null, ruheUhr = null;
  const RUHE_MS = 5 * 60 * 1000; // ohne Wortwechsel nach 5 Min. beenden (Anam-Minuten)
  const gzeig = (t) => { $("gStatus").textContent = t; };
  function zeile(wer, text) {
    const p = document.createElement("p");
    p.className = wer;
    p.textContent = text;
    $("verlaufG").append(p);
    while ($("verlaufG").children.length > 12) $("verlaufG").firstElementChild.remove();
    $("verlaufG").scrollTop = $("verlaufG").scrollHeight;
  }
  function ruheNeu() { clearTimeout(ruheUhr); ruheUhr = setTimeout(() => gespraechAus("Nach 5 Minuten Ruhe beendet."), RUHE_MS); }
  function gespraechAus(grund = "") {
    clearTimeout(ruheUhr);
    sitzung?.stoppen();
    sitzung = null;
    $("pegel").style.transform = "scaleX(0)";
    $("sprechen").textContent = "Mit Herrn Schmidt sprechen";
    $("sprechen").classList.remove("gefahr");
    $("sprechen").classList.add("haupt");
    $("sprechen").disabled = false;
    gzeig(grund);
  }
  $("sprechen").onclick = async () => {
    if (sitzung) return gespraechAus("Gespräch beendet.");
    $("sprechen").disabled = true;
    gzeig("Verbinde …");
    const ctx = new AudioContext(); // im Klick anlegen: iOS gibt Ton nur so frei
    ctx.resume().catch(() => {});
    try {
      const { schein } = await post("/gespraech", {});
      const mitAvatar = !$("ohneAvatar").checked;
      sitzung = await sprechen({
        schein, anrede, mitAvatar, modus: "direkt", video: $("gGesicht"), zeig: gzeig, ctx,
        melden: (d) => {
          if (d.typ === "pegel") $("pegel").style.transform = `scaleX(${d.wert.toFixed(2)})`;
          else if (d.typ === "bereit") gzeig("Ich höre zu – sprechen Sie einfach los.");
          else if (d.typ === "gehoert") { zeile("du", d.text); gzeig("Denkt nach …"); ruheNeu(); }
          else if (d.typ === "antwort") { zeile("er", d.text); gzeig("Spricht …"); ruheNeu(); }
          else if (d.typ === "ende") gzeig("Ich höre zu.");
          else if (d.typ === "zu") gespraechAus("Verbindung beendet.");
        },
      });
      $("sprechen").textContent = "Gespräch beenden";
      $("sprechen").classList.remove("haupt");
      $("sprechen").classList.add("gefahr");
      $("sprechen").disabled = false;
      ruheNeu();
    } catch (e) {
      ctx.close().catch(() => {});
      gespraechAus(e?.name === "NotAllowedError" ? "Mikrofon nicht erlaubt." : `Fehler: ${e?.message || e}`);
    }
  };

  // Laufendes Meeting
  function laufend(an) {
    $("karteNeu").hidden = an;
    $("karteLaeuft").hidden = !an;
    clearInterval(abfrage);
    if (an) { statusHolen(); abfrage = setInterval(statusHolen, 5000); }
  }
  async function statusHolen() {
    const bot = localStorage.getItem(BOT_KEY);
    if (!bot) return laufend(false);
    try {
      const { status } = await post("/status", { bot_id: bot });
      const [text, art] = STATUS_TEXT[status] || [status, "warten"];
      $("botStatus").textContent = text;
      $("punkt").className = `punkt ${art}`;
      $("botInfo").textContent = localStorage.getItem("hs.meetingInfo") || "";
      if (ENDE.has(status)) {
        clearInterval(abfrage);
        $("verlassen").textContent = "Neues Meeting";
        $("verlassen").dataset.neu = "1";
      }
    } catch (e) {
      $("botStatus").textContent = `Status nicht abrufbar (${e.message})`;
    }
  }

  $("einladen").onclick = async () => {
    if (!gefunden) return;
    $("einladen").disabled = true;
    zeig("Herr Schmidt wählt sich ein …");
    try {
      const d = await post("/einladen", {
        meeting_url: gefunden.url, anrede, briefing: $("briefing").value.trim(), avatar: !$("ohneAvatar").checked,
      });
      localStorage.setItem(BOT_KEY, d.bot_id);
      const info = [gefunden.plattform, anrede === "du" ? "Du" : "Sie",
        $("ohneAvatar").checked ? "ohne Avatar" : "mit Avatar",
        $("briefing").value.trim() ? "mit Briefing" : "ohne Briefing"].join(" · ");
      localStorage.setItem("hs.meetingInfo", info);
      $("briefing").value = ""; zaehlen();
      zeig("");
      laufend(true);
    } catch (e) {
      zeig(`Fehler: ${e.message}`);
      $("einladen").disabled = false;
    }
  };

  $("verlassen").onclick = async () => {
    const bot = localStorage.getItem(BOT_KEY);
    if ($("verlassen").dataset.neu !== "1" && bot) {
      try { await post("/verlassen", { bot_id: bot }); }
      catch (e) { zeig(`Fehler: ${e.message}`); return; }
    }
    localStorage.removeItem(BOT_KEY);
    localStorage.removeItem("hs.meetingInfo");
    delete $("verlassen").dataset.neu;
    $("verlassen").textContent = "Herrn Schmidt rausholen";
    zeig("Herr Schmidt ist raus.");
    laufend(false);
  };

  linkPruefen();
  laufend(!!localStorage.getItem(BOT_KEY));
}
