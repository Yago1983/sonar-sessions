/*
  Sonar Sessions – création d'un don Bancontact Pro (produit « Écran »).
  À installer comme Cloudflare Worker. Secret à définir dans Cloudflare : BANCONTACT_API_KEY.
  La clé ne va JAMAIS dans le site : la page appelle ce Worker, qui appelle Bancontact.

  POST /  { "montant": 1000, "ref": "2026-12-10" }   (montant en centimes)
  → { "lien": "https://pay.bancontact.net/pay/2/…", "checkout": "…", "qr": "…" }
*/
const SITE = "https://sonarsessions.sonarartists.be";
const API = "https://merchant.api.bancontact.net/v3/payments";
const MIN = 100, MAX = 50000; // de 1 € à 500 €

function cors(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": SITE,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return cors(null, 204);
    if (request.method !== "POST") return cors({ erreur: "méthode" }, 405);
    const origin = request.headers.get("Origin");
    if (origin && origin !== SITE) return cors({ erreur: "origine" }, 403);

    let data;
    try { data = await request.json(); } catch { return cors({ erreur: "format" }, 400); }
    const montant = Math.round(Number(data.montant));
    if (!Number.isFinite(montant) || montant < MIN || montant > MAX) return cors({ erreur: "montant" }, 400);
    const ref = String(data.ref || "").replace(/[^0-9-]/g, "").slice(0, 10);

    const corps = JSON.stringify({
      amount: montant,
      currency: "EUR",
      description: ("Don Sonar Sessions " + ref).trim().slice(0, 35),
      reference: ("DON-SONAR-SESSIONS-" + ref).slice(0, 35),
    });
    const appel = auth => fetch(API, { method: "POST", headers: { "Authorization": auth, "Content-Type": "application/json" }, body: corps });
    let r = await appel("Bearer " + env.BANCONTACT_API_KEY);
    if (r.status === 401) r = await appel(env.BANCONTACT_API_KEY);
    const p = await r.json().catch(() => ({}));
    if (!r.ok || !p._links || !p._links.deeplink) {
      console.log("Bancontact", r.status, JSON.stringify(p).slice(0, 300));
      return cors({ erreur: "bancontact", code: p.code || r.status }, 502);
    }
    return cors({
      lien: p._links.deeplink.href,
      checkout: p._links.checkout ? p._links.checkout.href : null,
      qr: p._links.qrcode ? p._links.qrcode.href : null,
    });
  },
};
