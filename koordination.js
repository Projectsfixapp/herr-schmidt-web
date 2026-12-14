// Namens-Tor und Turn-Koordination fuer Frau UND Herr Schmidt im Browser.
// 1:1-Portierung von engine/fs_light/namens_tor.py und engine/fs_light/v4/turn_koordinator.py
// (Paritaetstest: engine/tests/test_web_koordination.py). Rein, ohne Uhr, ohne Zufall.

// ---------------------------------------------------------------- Namens-Tor --
const TITEL = { frau: "frau", herr: "herrn?" };
const SCHMIDT = "(?:schmidt|schmitt)";
const name = (t) => "\\b" + TITEL[t] + "\\s*[.,]?\\s*" + SCHMIDT + "\\b(?!-)";
const VORLAUF = "(?:(?:hallo|hey|hi|ja|also|okay|ok|so|und|liebe|gute|guten\\s+morgen|guten\\s+tag|na)\\s*[,.!]?\\s*){0,3}";
const STOPP_RE = /^\s*[,.!]?\s*(?:bitte\s+)?(?:stopp?|halt|aufh(?:oe|ö)ren|ruhe|pause)\b[\s.!,]*(?:bitte)?[\s.!]*$/i;
const SATZZEICHEN_RE = /^[\s,.;:!?\-–—]+|[\s,;:\-–—]+$/g;

export const Entscheid = { IGNORIEREN: "ignorieren", FRAGE: "frage", WARTEN: "warten", STOPP: "stopp" };

export class NamensTor {
  constructor(titel = "frau", fensterNachName = 6.0, fensterNachFrau = 2.0) {
    if (!(titel in TITEL)) throw new Error("titel muss 'frau' oder 'herr' sein");
    this.titel = titel;
    this.fensterNachName = fensterNachName;
    this.fensterNachFrau = fensterNachFrau;
    this.anfang = new RegExp("^\\s*" + VORLAUF + name(titel) + "(?<rest>[\\s\\S]*)$", "i");
    this.ende = new RegExp("^(?<frage>[\\s\\S]+?)[,]\\s*" + name(titel) + "\\s*[?!.]*\\s*$", "i");
    this.nurTitel = new RegExp("^\\s*" + TITEL[titel] + "\\s*[.,!?]*\\s*$", "i");
    this.nameRe = new RegExp(name(titel), "i");
    this.zuruecksetzen();
  }

  zuruecksetzen() { this.offenBis = -1; this.offenSprecher = null; this.offenArt = ""; }

  oeffnen(seg, dauer, art) { this.offenBis = seg.ende_s + dauer; this.offenSprecher = seg.sprecher ?? null; this.offenArt = art; }

  /** seg = {text, ende_s, sprecher?} -> {entscheid, frage, grund} */
  pruefe(seg, beginnS = null) {
    const text = (seg.text || "").trim();
    const E = (entscheid, frage = "", grund = "") => ({ entscheid, frage, grund });
    if (!text) return E(Entscheid.IGNORIEREN, "", "leer");
    const sprecher = seg.sprecher ?? null;
    const beginn = beginnS === null ? seg.ende_s : beginnS;

    if (this.offenBis >= 0) {
      const imFenster = beginn <= this.offenBis;
      let gleicher = this.offenSprecher === null || sprecher === null || sprecher === this.offenSprecher;
      if (this.offenArt === "frau" && this.offenSprecher !== null && sprecher === null) gleicher = false;
      if (imFenster && gleicher) {
        const art = this.offenArt;
        this.zuruecksetzen();
        let rest = text;
        if (art === "frau") rest = rest.replace(new RegExp("^\\s*" + SCHMIDT + "\\b(?!-)", "i"), "");
        rest = rest.replace(SATZZEICHEN_RE, "").trim();
        if (!rest) return E(Entscheid.IGNORIEREN, "", "fenster_leer");
        if (STOPP_RE.test(rest)) return E(Entscheid.STOPP, "", `fenster_${art}`);
        return E(Entscheid.FRAGE, rest, `fenster_${art}`);
      }
      if (!imFenster) this.zuruecksetzen();
    }

    if (this.nurTitel.test(text)) {
      this.oeffnen({ ende_s: seg.ende_s, sprecher }, this.fensterNachFrau, "frau");
      return E(Entscheid.WARTEN, "", "namensluecke");
    }
    let m = this.anfang.exec(text);
    if (m) {
      const rest = (m.groups.rest || "").replace(SATZZEICHEN_RE, "").trim();
      if (!rest) {
        this.oeffnen({ ende_s: seg.ende_s, sprecher }, this.fensterNachName, "name");
        return E(Entscheid.WARTEN, "", "name_allein");
      }
      if (STOPP_RE.test(rest)) return E(Entscheid.STOPP, "", "anrede_stopp");
      return E(Entscheid.FRAGE, rest, "anrede_anfang");
    }
    m = this.ende.exec(text);
    if (m) {
      const frage = m.groups.frage.replace(SATZZEICHEN_RE, "").trim();
      if (frage && STOPP_RE.test(frage)) return E(Entscheid.STOPP, "", "vokativ_stopp");
      if (frage) return E(Entscheid.FRAGE, frage + "?", "anrede_ende");
    }
    if (this.nameRe.test(text)) return E(Entscheid.IGNORIEREN, "", "erwaehnung");
    return E(Entscheid.IGNORIEREN, "", "nicht_angesprochen");
  }
}

// ----------------------------------------------------------- Koordination --
export const PERSONAS = ["frau-schmidt", "herr-schmidt"];
const P_TITEL = { "frau-schmidt": "frau", "herr-schmidt": "herr" };
export const Art = { ANTWORTEN: "antworten", VORMERKEN: "vormerken", STOPPEN: "stoppen", IGNORIEREN: "ignorieren" };
export const Zustand = { BEREIT: "bereit", ZUHOEREN: "zuhoeren", DENKEN: "denken", SPRECHEN: "sprechen", STUMM: "stumm", GESPERRT: "gesperrt" };

const BEIDE_RE = new RegExp(
  "^\\s*" + VORLAUF +
  "(?:(?:frau\\s+und\\s+herr|herr\\s+und\\s+frau)\\s+" + SCHMIDT +
  "|frau\\s+" + SCHMIDT + "\\s+und\\s+herr\\s+" + SCHMIDT +
  "|herr\\s+" + SCHMIDT + "\\s+und\\s+frau\\s+" + SCHMIDT +
  "|(?:beide\\s+)?" + SCHMIDT + "s)\\b\\s*[,.!:]?\\s*(?<rest>[\\s\\S]*)$", "i");
const ERST_HERR_RE = new RegExp("^\\s*" + VORLAUF + "herr", "i");
const GLOBAL_STOPP_RE = new RegExp(
  "^\\s*(?:(?:frau\\s+und\\s+herr|herr\\s+und\\s+frau|beide)\\s+)?(?:" + SCHMIDT + "s?|beide)\\s*[,.!]?\\s*" +
  "(?:bitte\\s+)?(?:stopp?|halt|aufh(?:oe|ö)ren|ruhe)\\b[\\s.!,]*(?:bitte)?[\\s.!]*$", "i");
const SATZ_RE = /(?<=[.!?])\s+/;

function woerter(t) {
  const n = t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_äöüß]+/gu, " ").trim();
  return new Set(n ? n.split(" ") : []);
}

const A = (persona, art, frage = "", grund = "", turn_id = 0) => ({ persona, art, frage, grund, turn_id });
const andere = (p) => (p === PERSONAS[0] ? PERSONAS[1] : PERSONAS[0]);

export class TurnKoordinator {
  constructor({ botIds = {}, maxWechsel = 6, maxDauerS = 90, echoFensterS = 20, herzschlagTimeoutS = 5 } = {}) {
    Object.assign(this, { maxWechsel, maxDauerS, echoFensterS, herzschlagTimeoutS });
    this.tor = Object.fromEntries(PERSONAS.map((p) => [p, new NamensTor(P_TITEL[p])]));
    this.z = Object.fromEntries(PERSONAS.map((p) => [p, Zustand.BEREIT]));
    this.stummAn = Object.fromEntries(PERSONAS.map((p) => [p, false]));
    this.sprecher = null;
    this.vorgemerkt = [];
    this.turn = 0;
    this.kiWechsel = 0;
    this.seitMenschS = null;
    this.diskussion = false;
    this.gesperrt = false;
    this.letzterHerzschlag = null;
    this.kiText = [];
    this.botUmgekehrt = Object.fromEntries(Object.entries(botIds).map(([k, v]) => [v, k]));
  }

  zustand(p) { return this.gesperrt ? Zustand.GESPERRT : this.stummAn[p] ? Zustand.STUMM : this.z[p]; }

  pruefeP(p) { if (!PERSONAS.includes(p)) throw new Error(`unbekannte Persona ${p}`); }

  stumm(p, an) {
    this.pruefeP(p);
    this.stummAn[p] = an;
    if (an) {
      this.vorgemerkt = this.vorgemerkt.filter((v) => v[0] !== p);
      if (this.sprecher === p) return [this.stoppen(p, "stumm")];
    }
    return [];
  }

  notaus(p = null) {
    if (p === null) {
      this.gesperrt = true;
      this.vorgemerkt = [];
      this.diskussion = false;
      return PERSONAS.map((x) => this.stoppen(x, "notaus_global"));
    }
    this.pruefeP(p);
    const r = this.stumm(p, true);
    return r.length ? r : [A(p, Art.STOPPEN, "", "notaus")];
  }

  regieFreigabe() { this.gesperrt = false; for (const p of PERSONAS) this.tor[p].zuruecksetzen(); }

  herzschlag(jetzt) { this.letzterHerzschlag = jetzt; }

  pruefeHerzschlag(jetzt) {
    if (this.letzterHerzschlag === null || this.gesperrt) return [];
    if (jetzt - this.letzterHerzschlag > this.herzschlagTimeoutS) {
      return this.notaus(null).map((a) => A(a.persona, a.art, "", "herzschlag_ausfall"));
    }
    return [];
  }

  kiTurnStart(p) {
    this.pruefeP(p);
    if (this.sprecher !== null && this.sprecher !== p) throw new Error(`${p} darf nicht starten, ${this.sprecher} spricht`);
    this.sprecher = p;
    this.z[p] = Zustand.SPRECHEN;
    const o = andere(p);
    if (this.z[o] !== Zustand.DENKEN) this.z[o] = Zustand.ZUHOEREN;
  }

  kiTurnEnde(p, text, jetzt, abgebrochen = false) {
    this.pruefeP(p);
    if (this.sprecher === p) this.sprecher = null;
    this.z[p] = Zustand.ZUHOEREN;
    if (text.trim()) this.kiText.push([jetzt, woerter(text)]);
    this.kiWechsel += 1;
    if (this.gesperrt || abgebrochen) return [];
    const v = this.naechsteVormerkung();
    if (v.length) return v;
    if (!this.budgetOk(jetzt)) { this.diskussion = false; return []; }
    const o = andere(p);
    const saetze = text.trim().split(SATZ_RE).filter((s) => s.trim());
    for (const satz of saetze.slice(-2).reverse()) {
      const e = this.tor[o].pruefe({ text: satz, ende_s: jetzt, sprecher: `ki:${p}` });
      this.tor[o].zuruecksetzen();
      if (e.entscheid === Entscheid.FRAGE && !this.stummAn[o]) return this.starten(o, e.frage, "ki_anrede");
    }
    if (this.diskussion && !this.stummAn[o]) return this.starten(o, text, "diskussion");
    this.diskussion = false;
    return [];
  }

  menschUnterbricht() {
    if (this.sprecher === null) return [];
    const p = this.sprecher;
    this.diskussion = false;
    this.vorgemerkt = [];
    return [this.stoppen(p, "unterbrochen")];
  }

  /** seg = {text, ende_s, teilnehmer_id?, beginn_s?} */
  eingang(seg) {
    const text = (seg.text || "").trim();
    if (!text) return [];
    const tid = seg.teilnehmer_id ?? null;
    if (tid !== null && tid in this.botUmgekehrt) return [A(this.botUmgekehrt[tid], Art.IGNORIEREN, "", "bot_echo")];
    if (tid === null && this.istEcho(text, seg.ende_s)) return PERSONAS.map((p) => A(p, Art.IGNORIEREN, "", "echo"));

    this.kiWechsel = 0;
    this.seitMenschS = seg.ende_s;
    this.diskussion = false;

    if (GLOBAL_STOPP_RE.test(text)) return this.notaus(null);
    if (this.gesperrt) return PERSONAS.map((p) => A(p, Art.IGNORIEREN, "", "gesperrt"));

    const m = BEIDE_RE.exec(text);
    if (m) {
      const rest = (m.groups.rest || "").trim();
      if (!rest) return PERSONAS.map((p) => A(p, Art.IGNORIEREN, "", "beide_name_allein"));
      let erste = ERST_HERR_RE.test(text) ? "herr-schmidt" : "frau-schmidt";
      if (this.stummAn[erste]) {
        erste = andere(erste);
        if (this.stummAn[erste]) return PERSONAS.map((p) => A(p, Art.IGNORIEREN, "", "stumm"));
      }
      this.diskussion = !Object.values(this.stummAn).some(Boolean);
      return [...this.unterbrechenFuerMensch(), ...this.starten(erste, rest, "beide_angesprochen")];
    }

    const aktionen = [];
    for (const p of PERSONAS) {
      const e = this.tor[p].pruefe({ text, ende_s: seg.ende_s, sprecher: tid }, seg.beginn_s ?? null);
      if (e.entscheid === Entscheid.STOPP) {
        const laeuft = this.sprecher === p || this.z[p] === Zustand.DENKEN; // auch Antwort in Vorbereitung
        aktionen.push(laeuft ? this.stoppen(p, "anrede_stopp") : A(p, Art.IGNORIEREN, "", "stopp_still"));
        this.vorgemerkt = this.vorgemerkt.filter((v) => v[0] !== p);
      } else if (e.entscheid === Entscheid.FRAGE) {
        aktionen.push(this.stummAn[p] ? A(p, Art.IGNORIEREN, "", "stumm") : A(p, Art.ANTWORTEN, e.frage, e.grund));
      }
    }
    const fragen = aktionen.filter((a) => a.art === Art.ANTWORTEN);
    const rest = aktionen.filter((a) => a.art !== Art.ANTWORTEN);
    if (!fragen.length) return rest.length ? rest : PERSONAS.map((p) => A(p, Art.IGNORIEREN, "", "nicht_angesprochen"));
    const out = [...rest, ...this.unterbrechenFuerMensch(fragen[0].persona), ...this.starten(fragen[0].persona, fragen[0].frage, fragen[0].grund)];
    for (const f of fragen.slice(1)) {
      this.vorgemerkt.push([f.persona, f.frage, f.grund]);
      out.push(A(f.persona, Art.VORMERKEN, f.frage, f.grund));
    }
    return out;
  }

  stoppen(p, grund) {
    if (this.sprecher === p) this.sprecher = null;
    this.z[p] = Zustand.ZUHOEREN;
    return A(p, Art.STOPPEN, "", grund, this.turn);
  }

  unterbrechenFuerMensch(ausser = null) {
    return this.sprecher !== null && this.sprecher !== ausser ? [this.stoppen(this.sprecher, "mensch_vorrang")] : [];
  }

  starten(p, frage, grund) {
    if (this.gesperrt || this.stummAn[p]) return [A(p, Art.IGNORIEREN, "", this.gesperrt ? "gesperrt" : "stumm")];
    if (this.sprecher !== null && this.sprecher !== p) {
      this.vorgemerkt.push([p, frage, grund]);
      return [A(p, Art.VORMERKEN, frage, grund)];
    }
    this.turn += 1;
    this.z[p] = Zustand.DENKEN;
    return [A(p, Art.ANTWORTEN, frage, grund, this.turn)];
  }

  naechsteVormerkung() {
    while (this.vorgemerkt.length) {
      const [p, frage, grund] = this.vorgemerkt.shift();
      if (!this.stummAn[p]) return this.starten(p, frage, grund);
    }
    return [];
  }

  budgetOk(jetzt) {
    if (this.kiWechsel >= this.maxWechsel) return false;
    if (this.seitMenschS !== null && jetzt - this.seitMenschS > this.maxDauerS) return false;
    return true;
  }

  istEcho(text, jetzt) {
    this.kiText = this.kiText.filter(([t]) => jetzt - t <= this.echoFensterS);
    const w = woerter(text);
    if (w.size < 3) return false;
    for (const [, k] of this.kiText) {
      if (!k.size) continue;
      let n = 0;
      for (const x of w) if (k.has(x)) n++;
      if (n / w.size >= 0.8) return true;
    }
    return false;
  }
}
