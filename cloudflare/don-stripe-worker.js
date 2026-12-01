/*
  Sonar Sessions – dons Stripe, Bancontact en direct (sans page intermédiaire, sans nom ni e-mail à taper).
  Cloudflare Worker. Secret : STRIPE_SECRET_KEY (clé limitée : PaymentIntents en écriture).
  POST /          { "montant": 1000, "ref": "2026-12-10", "retour": "https://sonarsessions.sonarartists.be/scan/" } → { "url": "…" }
  GET  /?pi=pi_…  → { "paye": true|false, "montant": 1000 }
  (Ancienne version avec page Stripe Checkout : don-stripe-checkout-worker.js)
*/
const SITE = "https://sonarsessions.sonarartists.be";
const MIN = 100, MAX = 50000;

function rep(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": SITE,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
    },
  });
}

function stripe(env, chemin, params, methode = "POST") {
  return fetch("https://api.stripe.com/v1/" + chemin, {
    method: methode,
    headers: { "Authorization": "Bearer " + env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" },
    body: methode === "POST" ? new URLSearchParams(params).toString() : undefined,
  }).then(r => r.json().then(j => ({ ok: r.ok, status: r.status, j })));
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return rep(null, 204);
    const origin = request.headers.get("Origin");
    if (origin && origin !== SITE) return rep({ erreur: "origine" }, 403);
    const url = new URL(request.url);
    if (request.method === "GET") {
      const id = url.searchParams.get("pi") || "";
      if (!/^pi_[A-Za-z0-9]+$/.test(id)) return rep({ erreur: "pi" }, 400);
      const s = await stripe(env, "payment_intents/" + id, null, "GET");
      if (!s.ok) return rep({ erreur: "stripe" }, 502);
      return rep({ paye: s.j.status === "succeeded", montant: s.j.amount });
    }
    if (request.method !== "POST") return rep({ erreur: "méthode" }, 405);
    let data;
    try { data = await request.json(); } catch { return rep({ erreur: "format" }, 400); }
    const montant = Math.round(Number(data.montant));
    if (!Number.isFinite(montant) || montant < MIN || montant > MAX) return rep({ erreur: "montant" }, 400);
    const ref = String(data.ref || "").replace(/[^0-9-]/g, "").slice(0, 10);
    let retour = SITE + "/";
    try { const u = new URL(String(data.retour || "")); if (u.origin === SITE) retour = u.origin + u.pathname; } catch {}
    const s = await stripe(env, "payment_intents", {
      "amount": String(montant),
      "currency": "eur",
      "payment_method_data[type]": "bancontact",
      "payment_method_data[billing_details][name]": "Donateur Sonar Sessions",
      "payment_method_options[bancontact][preferred_language]": "fr",
      "confirm": "true",
      "return_url": retour,
      "description": "Don Sonar Sessions " + (ref || ""),
      "metadata[type]": "don",
      "metadata[evenement]": ref || "general",
    });
    const lien = s.j && s.j.next_action && s.j.next_action.redirect_to_url && s.j.next_action.redirect_to_url.url;
    if (!s.ok || !lien) {
      console.log("Stripe", s.status, JSON.stringify(s.j).slice(0, 300));
      return rep({ erreur: "stripe" }, 502);
    }
    return rep({ url: lien });
  },
};
