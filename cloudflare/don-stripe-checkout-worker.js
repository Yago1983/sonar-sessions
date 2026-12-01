/*
  Sonar Sessions – dons via Stripe Checkout (Bancontact + cartes).
  Cloudflare Worker. Secret à définir dans Cloudflare : STRIPE_SECRET_KEY (clé « sk_live_… » ou « sk_test_… »).
  La clé ne va JAMAIS dans le site.

  POST /                 { "montant": 1000, "ref": "2026-12-10", "retour": "https://sonarsessions.sonarartists.be/scan/" }
                         → { "url": "https://checkout.stripe.com/…" }   (page de paiement Stripe)
  GET  /?session=cs_…    → { "paye": true|false, "montant": 1000 }       (vérifie qu'un don est vraiment payé)
*/
const SITE = "https://sonarsessions.sonarartists.be";
const MIN = 100, MAX = 50000; // de 1 € à 500 €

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
  const corps = params ? new URLSearchParams(params).toString() : undefined;
  return fetch("https://api.stripe.com/v1/" + chemin, {
    method: methode,
    headers: { "Authorization": "Bearer " + env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" },
    body: methode === "POST" ? corps : undefined,
  }).then(r => r.json().then(j => ({ ok: r.ok, status: r.status, j })));
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return rep(null, 204);
    const origin = request.headers.get("Origin");
    if (origin && origin !== SITE) return rep({ erreur: "origine" }, 403);
    const url = new URL(request.url);

    if (request.method === "GET") {
      const id = url.searchParams.get("session") || "";
      if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return rep({ erreur: "session" }, 400);
      const s = await stripe(env, "checkout/sessions/" + id, null, "GET");
      if (!s.ok) return rep({ erreur: "stripe" }, 502);
      return rep({ paye: s.j.payment_status === "paid", montant: s.j.amount_total });
    }
    if (request.method !== "POST") return rep({ erreur: "méthode" }, 405);

    let data;
    try { data = await request.json(); } catch { return rep({ erreur: "format" }, 400); }
    const montant = Math.round(Number(data.montant));
    if (!Number.isFinite(montant) || montant < MIN || montant > MAX) return rep({ erreur: "montant" }, 400);
    const ref = String(data.ref || "").replace(/[^0-9-]/g, "").slice(0, 10);
    let retour = SITE + "/";
    try { const u = new URL(String(data.retour || "")); if (u.origin === SITE) retour = u.origin + u.pathname; } catch {}

    const s = await stripe(env, "checkout/sessions", {
      "mode": "payment",
      "submit_type": "donate",
      "locale": "fr",
      "allowed_payment_method_types[0]": "bancontact",
      "allowed_payment_method_types[1]": "card",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "eur",
      "line_items[0][price_data][unit_amount]": String(montant),
      "line_items[0][price_data][product_data][name]": "Don aux Sonar Sessions" + (ref ? " – " + ref.split("-").reverse().join("/") : ""),
      "metadata[type]": "don",
      "metadata[evenement]": ref || "general",
      "payment_intent_data[metadata][type]": "don",
      "payment_intent_data[metadata][evenement]": ref || "general",
      "payment_intent_data[description]": "Don Sonar Sessions " + (ref || ""),
      "success_url": retour + "?merci={CHECKOUT_SESSION_ID}",
      "cancel_url": retour + "?annule=1",
    });
    if (!s.ok || !s.j.url) {
      console.log("Stripe", s.status, JSON.stringify(s.j).slice(0, 300));
      return rep({ erreur: "stripe" }, 502);
    }
    return rep({ url: s.j.url });
  },
};
