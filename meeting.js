// Herr Schmidt LIGHT im Meeting (Weg A). Zwei Ansichten:
//  #m=<schein>  -> laeuft im Recall-Bot-Browser: Meeting-Ton -> Dienst (WebSocket), Antwort-PCM -> Anam.
//  sonst        -> Steuerung fuer Dennis: Bot einladen / rausholen (persoenlicher Zugang wie in der App).
// Alle Schluessel bleiben im Modal-Dienst cloud/schmidt_meeting.py. Diese Seite haelt nur Scheine.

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

if (frag.get("m")) botStarten(frag.get("m"), frag.get("anrede") === "du" ? "du" : "sie");
else steuerung();

// --------------------------------------------------------------------- Bot-Ansicht --
async function botStarten(schein, anrede) {
  $("bot").hidden = false;
  const zeig = (t) => { $("botstatus").textContent = t; };
  let strom = null, client = null, offen = false;

  async function anamAn(token) {
    try {
      const { createClient } = await import(SDK_URL);
      client = createClient(token, { disableInputAudio: true }); // Anam hoert nicht zu, nur Gesicht
      await client.streamToVideoElement("gesicht");
      strom = client.createAgentAudioInputStream({ encoding: "pcm_s16le", sampleRate: 16000, channels: 1 });
      $("gesicht").classList.add("an");
      zeig("");
    } catch (e) {
      zeig(`Anam aus: ${e?.message || e}`);
    }
  }

  // Meeting-Ton: Recall gibt den Ton der anderen Teilnehmer als Mikrofon frei.
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  const ctx = new AudioContext({ sampleRate: 16000 });
  await ctx.resume().catch(() => {});

  let ws = null, wartezeit = 1000;
  function verbinden() {
    const u = new URL(DIENST.replace("https://", "wss://") + "/ws");
    u.searchParams.set("m", schein);
    u.searchParams.set("anrede", anrede);
    ws = new WebSocket(u);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => { wartezeit = 1000; zeig(""); };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") {
        if (strom) { strom.sendAudioChunk(new Uint8Array(ev.data)); offen = true; }
        return;
      }
      const d = JSON.parse(ev.data);
      if (d.typ === "anam" && !client) anamAn(d.sessionToken);
      else if (d.typ === "ende" && strom && offen) { strom.endSequence(); offen = false; }
      else if (d.typ === "status") zeig(d.text);
    };
    ws.onclose = (ev) => {
      if (ev.code === 4401) { zeig("Schein abgelaufen"); return; }
      zeig("Verbindung weg, neuer Versuch …");
      setTimeout(verbinden, wartezeit);
      wartezeit = Math.min(wartezeit * 2, 15000);
    };
  }
  verbinden();

  // 16 kHz Float -> Int16, ca. 256 ms je Paket an den Dienst.
  const quelle = ctx.createMediaStreamSource(mic);
  const proz = ctx.createScriptProcessor(4096, 1, 1);
  proz.onaudioprocess = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const f = e.inputBuffer.getChannelData(0);
    const i16 = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767)));
    ws.send(i16.buffer);
  };
  const stumm = ctx.createGain();
  stumm.gain.value = 0; // Meeting-Ton nicht zurueck ins Meeting spielen
  quelle.connect(proz);
  proz.connect(stumm);
  stumm.connect(ctx.destination);
}

// ---------------------------------------------------------------------- Steuerung --
function steuerung() {
  $("steuerung").hidden = false;
  const zeig = (t) => { $("status").textContent = t; };
  const zugang = localStorage.getItem(ZUGANG_KEY);
  if (!zugang) {
    zeig("Kein persönlicher Zugang auf diesem Gerät. Einmal den persönlichen Link öffnen.");
    $("einladen").disabled = true;
    return;
  }
  const bot = () => localStorage.getItem(BOT_KEY);
  $("verlassen").hidden = !bot();

  async function post(pfad, daten) {
    const r = await fetch(DIENST + pfad, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ zugang, ...daten }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.fehler || `HTTP ${r.status}`);
    return d;
  }

  $("einladen").onclick = async () => {
    const link = $("link").value.trim();
    if (!link.startsWith("https://")) { zeig("Bitte den kompletten Meeting-Link einfügen."); return; }
    $("einladen").disabled = true;
    zeig("Herr Schmidt geht ins Meeting …");
    try {
      const d = await post("/einladen", { meeting_url: link, anrede: $("anrede").value });
      localStorage.setItem(BOT_KEY, d.bot_id);
      $("verlassen").hidden = false;
      zeig("Eingeladen. Im Meeting ggf. aus dem Wartebereich zulassen: „Herr Schmidt (KI)“.");
    } catch (e) {
      zeig(`Fehler: ${e.message}`);
    } finally {
      $("einladen").disabled = false;
    }
  };

  $("verlassen").onclick = async () => {
    try {
      await post("/verlassen", { bot_id: bot() });
      localStorage.removeItem(BOT_KEY);
      $("verlassen").hidden = true;
      zeig("Herr Schmidt hat das Meeting verlassen.");
    } catch (e) {
      zeig(`Fehler: ${e.message}`);
    }
  };
}
