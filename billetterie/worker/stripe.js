// Module Stripe : SEUL endroit qui parle à Stripe. Les tests le remplacent par un faux.
// Interface attendue par le reste du code :
//   creerSessionCheckout(env, { commande, lignes, expiresAt, successUrl, cancelUrl }) -> { id, url }
//   recupererSession(env, sessionId) -> objet session Stripe (ou null)
// La clé secrète vient de env.STRIPE_SECRET_KEY (jamais écrite dans le dépôt).
// Le mode (test/live) vient de env.STRIPE_MODE, jamais du navigateur.

import { egalTempsConstant, hmacSha256, versHex } from './outils.js';

const API = 'https://api.stripe.com/v1';

/** Garde-fou : la clé doit correspondre au mode annoncé (sk_test_ pour test, sk_live_ pour live). */
function verifierCle(env) {
  const mode = env.STRIPE_MODE === 'live' ? 'live' : 'test';
  const cle = env.STRIPE_SECRET_KEY || '';
  if (!cle.startsWith(`sk_${mode}_`) && !cle.startsWith(`rk_${mode}_`)) {
    throw new Error('configuration_stripe');
  }
  return cle;
}

async function appelStripe(env, chemin, { methode = 'GET', corps } = {}) {
  const cle = verifierCle(env);
  const reponse = await fetch(`${API}${chemin}`, {
    method: methode,
    headers: {
      authorization: `Bearer ${cle}`,
      ...(corps !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: corps,
  });
  if (!reponse.ok) {
    // Réponse au client toujours neutre ; mais le journal garde le CODE d'erreur Stripe (jamais la clé) pour pouvoir diagnostiquer.
    let code = '';
    try {
      const e = (await reponse.json()).error || {};
      code = [e.type, e.code, e.param].filter((x) => typeof x === 'string' && /^[\w.\[\]-]{1,60}$/.test(x)).join('/');
    } catch { /* corps illisible */ }
    throw new Error(`stripe_${reponse.status}${code ? ':' + code : ''}`);
  }
  return reponse.json();
}

export async function creerSessionCheckout(env, { commande, lignes, expiresAt, successUrl, cancelUrl }) {
  const p = new URLSearchParams();
  p.set('mode', 'payment');
  // Pas de liste imposée : Stripe propose les moyens de paiement activés dans le tableau de bord (Bancontact, carte…),
  // ce qui évite un refus si l'un d'eux n'est pas encore activé sur le compte.
  p.set('expires_at', String(Math.floor(expiresAt.getTime() / 1000)));
  p.set('success_url', successUrl);
  p.set('cancel_url', cancelUrl);
  p.set('client_reference_id', commande.id);
  if (commande.email) p.set('customer_email', commande.email); // vente sur place : l'e-mail est facultatif
  p.set('metadata[commande_id]', commande.id);
  lignes.forEach((l, i) => {
    p.set(`line_items[${i}][quantity]`, String(l.quantite));
    p.set(`line_items[${i}][price_data][currency]`, 'eur');
    p.set(`line_items[${i}][price_data][unit_amount]`, String(l.prix_unitaire_ttc));
    p.set(`line_items[${i}][price_data][product_data][name]`, l.libelle);
  });
  const s = await appelStripe(env, '/checkout/sessions', { methode: 'POST', corps: p.toString() });
  return { id: s.id, url: s.url };
}

/** Annule une session de paiement non payée (le lien cesse de fonctionner). Échoue si elle est déjà payée ou terminée. */
export async function expirerSession(env, sessionId) {
  return appelStripe(env, `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, { methode: 'POST', corps: '' });
}

export async function recupererSession(env, sessionId) {
  return appelStripe(env, `/checkout/sessions/${encodeURIComponent(sessionId)}`);
}

/**
 * Vérifie l'en-tête Stripe-Signature (« t=1700000000,v1=abcdef... »).
 * Signature = HMAC-SHA256(secret_webhook, `${t}.${corps_brut}`), comparée à temps constant.
 * Tolérance : 5 minutes. Renvoie true/false.
 */
export async function verifierSignatureWebhook(corpsBrut, enTete, secret, maintenant, toleranceSecondes = 300) {
  if (!enTete || !secret) return false;
  let t = null;
  const v1 = [];
  for (const morceau of enTete.split(',')) {
    const [cle, valeur] = morceau.split('=');
    if (cle === 't') t = valeur;
    else if (cle === 'v1' && valeur) v1.push(valeur);
  }
  if (!t || !/^\d+$/.test(t) || v1.length === 0) return false;
  if (Math.abs(maintenant.getTime() / 1000 - Number(t)) > toleranceSecondes) return false;
  const attendue = versHex(await hmacSha256(secret, `${t}.${corpsBrut}`));
  // On compare avec toutes les signatures v1 (Stripe peut en envoyer plusieurs lors d'une rotation de secret).
  let ok = false;
  for (const candidate of v1) if (egalTempsConstant(attendue, candidate)) ok = true;
  return ok;
}
