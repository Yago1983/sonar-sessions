// Worker Cloudflare « sonar-billets ».
// Routes :
//   GET  /api/evenement/:id           tarifs publics d'un événement (pour le formulaire de vente)
//   POST /api/commande                réservation + création de la session de paiement
//   GET  /api/commande/:id            page de retour : état + billets (finalise si le paiement est confirmé)
//   POST /api/stripe/webhook          événements Stripe (signature obligatoire)
//   GET  /api/billet/:id              infos d'un billet + texte du QR
//   POST /api/entree/connexion        code d'équipe -> jeton d'appareil
//   POST /api/entree/scan             validation d'un QR (le serveur décide)
//   GET  /api/entree/liste            liste des billets pour le cache hors-ligne
// Tâche planifiée (toutes les 5 minutes) : expire les paniers, finalise les commandes payées, réessaie les mails.

import { creerCommande, SQL_PLACE_DISPONIBLE } from './commande.js';
import { chargerCommande, finaliser, verifierSessionStripe } from './finaliser.js';
import { traiterWebhook } from './webhook.js';
import { connexion, liste, scan } from './entree.js';
import { construireQr } from './qr.js';
import { ajouterSecondes, iso, reponseJson } from './outils.js';
import * as stripe from './stripe.js';
import { creerMailerBrevo } from './mail.js';
import { noter } from './journal.js';

/** Dépendances par défaut (les tests les remplacent par des faux : Stripe, e-mail, horloge). */
export function dependancesParDefaut(env) {
  return { maintenant: () => new Date(), stripe, mailer: creerMailerBrevo(env) };
}

function entetesCors(request, env) {
  const origine = request.headers.get('origin');
  const permises = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origine && permises.includes(origine)) {
    return {
      'access-control-allow-origin': origine,
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      vary: 'origin',
    };
  }
  return {};
}

export async function gerer(request, env, deps) {
  const url = new URL(request.url);
  const chemin = url.pathname;
  const cors = entetesCors(request, env);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  let reponse;
  try {
    reponse = await router(request, env, deps, chemin);
  } catch {
    await noter(env, deps.maintenant(), 'erreur', 'exception_non_geree', null, `${request.method} ${chemin}`.slice(0, 100));
    reponse = reponseJson({ erreur: 'Une erreur est survenue. Merci de réessayer.' }, 500);
  }
  for (const [k, v] of Object.entries(cors)) reponse.headers.set(k, v);
  return reponse;
}

async function router(request, env, deps, chemin) {
  const m = request.method;
  let r;

  if (m === 'POST' && chemin === '/api/commande') {
    let corps;
    try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
    const res = await creerCommande(env, deps, corps);
    return reponseJson(res.corps, res.statut);
  }
  if (m === 'POST' && chemin === '/api/stripe/webhook') return traiterWebhook(request, env, deps);
  if (m === 'POST' && chemin === '/api/entree/connexion') return connexion(request, env, deps);
  if (m === 'POST' && chemin === '/api/entree/scan') return scan(request, env, deps);
  if (m === 'GET' && chemin === '/api/entree/liste') return liste(request, env);

  if (m === 'GET' && (r = /^\/api\/evenement\/([A-Za-z0-9_-]{1,64})$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT id, nom, debut_le, lieu, vente_ouverte, jauge, quota_invites FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const { results } = await env.DB.prepare(
      'SELECT id, nom, type, prix_centimes FROM tarifs WHERE evenement_id = ? AND actif = 1 ORDER BY prix_centimes').bind(e.id).all();
    // « complet » = plus aucune place pour 1 billet (même condition que la réservation).
    const t = iso(deps.maintenant());
    const libre = await env.DB.prepare(`SELECT (${SQL_PLACE_DISPONIBLE}) AS ok`).bind(e.id, t, 1, e.id).first();
    return reponseJson({
      evenement: { id: e.id, nom: e.nom, debut_le: e.debut_le, lieu: e.lieu, vente_ouverte: !!e.vente_ouverte },
      tarifs: results, complet: !libre.ok,
    });
  }

  if (m === 'GET' && (r = /^\/api\/commande\/([A-Za-z0-9_-]{22})$/.exec(chemin))) {
    let c = await chargerCommande(env, r[1]);
    if (!c) return reponseJson({ erreur: 'Commande introuvable.' }, 404);
    // Page de retour : si Stripe confirme le paiement, on finalise tout de suite (sans attendre le webhook).
    if (c.statut === 'en_attente') await verifierSessionStripe(env, deps, c);
    else if (c.statut === 'payee' && !c.mail_envoye_le) await finaliser(env, deps, c.id);
    c = await chargerCommande(env, r[1]);
    const { results: billets } = await env.DB.prepare('SELECT id FROM billets WHERE commande_id = ? ORDER BY rang').bind(c.id).all();
    return reponseJson({ statut: c.statut, billets: billets.map((b) => b.id) });
  }

  if (m === 'GET' && (r = /^\/api\/billet\/([A-Za-z0-9_-]{22})$/.exec(chemin))) {
    const b = await env.DB.prepare(
      `SELECT b.*, e.nom AS evenement_nom, e.debut_le, e.lieu FROM billets b JOIN evenements e ON e.id = b.evenement_id WHERE b.id = ?`,
    ).bind(r[1]).first();
    if (!b) return reponseJson({ erreur: 'Billet introuvable.' }, 404);
    const { results: lignes } = await env.DB.prepare(
      'SELECT libelle, quantite, prix_unitaire_ttc, total_ttc, taux_tva_bp FROM lignes_commande WHERE commande_id = ? ORDER BY id').bind(b.commande_id).all();
    return reponseJson({
      id: b.id, nom: b.nom, tarif: b.tarif_nom, cd_a_remettre: b.cd_a_remettre,
      statut: b.statut, utilise: !!b.utilise_le,
      evenement: { nom: b.evenement_nom, debut_le: b.debut_le, lieu: b.lieu },
      qr: await construireQr(env.QR_SECRET, b.id),
      recu: lignes,
    });
  }

  return reponseJson({ erreur: 'Introuvable.' }, 404);
}

/** Tâche planifiée : expire les paniers, rattrape les paiements ratés, finalise, réessaie les mails. */
export async function tacheplanifiee(env, deps) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  // 1. Paniers expirés : la place est libérée.
  await env.DB.prepare("UPDATE commandes SET statut = 'expiree' WHERE statut = 'en_attente' AND expire_le <= ?").bind(t).run();
  // 2. Paniers encore ouverts depuis plus de 2 minutes : on demande à Stripe si le paiement a eu lieu.
  const { results: attente } = await env.DB.prepare(
    "SELECT * FROM commandes WHERE statut = 'en_attente' AND stripe_session_id IS NOT NULL AND cree_le < ? LIMIT 50",
  ).bind(iso(ajouterSecondes(maintenant, -120))).all();
  for (const c of attente) await verifierSessionStripe(env, deps, c);
  // 3. Commandes payées pas encore finalisées, ou dont le mail n'est pas parti.
  const { results: afinir } = await env.DB.prepare(
    "SELECT id FROM commandes WHERE statut = 'payee' AND (finalisee_le IS NULL OR mail_envoye_le IS NULL) LIMIT 50").all();
  for (const c of afinir) await finaliser(env, deps, c.id);
  // 4. Ménage : anciennes tentatives de code.
  await env.DB.prepare('DELETE FROM tentatives WHERE cree_le < ?').bind(iso(ajouterSecondes(maintenant, -24 * 3600))).run();
}

export default {
  async fetch(request, env) {
    return gerer(request, env, dependancesParDefaut(env));
  },
  async scheduled(_evenement, env, ctx) {
    ctx.waitUntil(tacheplanifiee(env, dependancesParDefaut(env)));
  },
};
