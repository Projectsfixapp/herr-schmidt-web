// Meeting-Link aus einer ganzen Einladung fischen (wie Jarvis meeting-einfuegen.js, eigene Umsetzung).
// Rueckgabe {url, plattform} oder null.

const MUSTER = [
  ["Microsoft Teams", /https:\/\/teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet|v2\/\?meetingjoin)[^\s<>"')\]]*/i],
  ["Google Meet", /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:\?[^\s<>"')\]]*)?/i],
  ["Zoom", /https:\/\/(?:[\w-]+\.)?zoom\.us\/(?:j|my|w)\/[^\s<>"')\]]+/i],
  ["Webex", /https:\/\/[\w-]+\.webex\.com\/[^\s<>"')\]]+/i],
];

export function linkFinden(text) {
  const t = String(text || "").replace(/&amp;/g, "&");
  for (const [plattform, re] of MUSTER) {
    const m = t.match(re);
    if (m) return { url: m[0].replace(/[.,;:]+$/, ""), plattform };
  }
  return null;
}
