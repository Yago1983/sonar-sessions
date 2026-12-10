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
//   GET  /api/entree/tarifs           (rôle caisse) tarifs vendables sur place
//   POST /api/entree/vente            (rôle caisse) crée un paiement sur place (renvoie le lien à afficher en QR)
//   GET  /api/entree/vente/:id        (rôle caisse) état de ce paiement
//   POST /api/entree/vente/:id/annuler (rôle caisse) annule la vente non payée (le lien de paiement cesse de marcher)
//   /api/admin/...                    administration (ADMIN_TOKEN obligatoire ; 404 s'il n'est pas posé), voir pilotage.js
// Tâche planifiée (toutes les 5 minutes) : expire les paniers, finalise les commandes payées, réessaie les mails.

import { creerCommande, SQL_PLACE_DISPONIBLE, tarifsAccessibles, vendusParTarif, MESSAGE_TROP_DE_DEMANDES } from './commande.js';
import { chargerCommande, finaliser, verifierSessionStripe } from './finaliser.js';
import { traiterWebhook } from './webhook.js';
import { connexion, liste, scan } from './entree.js';
import { annulerVente, etatVente, tarifsCaisse, venteSurPlace } from './caisse.js';
import { construireQr } from './qr.js';
import { ajouterSecondes, iso, reponseJson, venteOuverte } from './outils.js';
import * as stripe from './stripe.js';
import { creerMailerResend } from './mail.js';
import { noter, noterUneFois } from './journal.js';
import { envoyerAlertes } from './alertes.js';
import { nettoyerDonneesPersonnelles } from './rgpd.js';
import { ESSAIS_MAIL_MAX } from './finaliser.js';
import { empreinteIp, secretQr } from './secrets.js';
import { pilotage } from './pilotage.js';
import { inscrireAttente } from './attente.js';
import { tacheCommunication } from './communication.js';
import { turnstileActif, verifierTurnstile } from './turnstile.js';

/** Dépendances par défaut (les tests les remplacent par des faux : Stripe, e-mail, horloge). */
export function dependancesParDefaut(env) {
  return { maintenant: () => new Date(), stripe, mailer: creerMailerResend(env), turnstile: verifierTurnstile };
}

function entetesCors(request, env) {
  const origine = request.headers.get('origin');
  const permises = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origine && permises.includes(origine)) {
    return {
      'access-control-allow-origin': origine,
      'access-control-allow-headers': 'content-type, authorization, x-code-acces',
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
  reponse.headers.set('x-content-type-options', 'nosniff');
  return reponse;
}

async function router(request, env, deps, chemin) {
  const m = request.method;
  let r;

  if (chemin.startsWith('/api/admin/')) return pilotage(request, env, deps, chemin);
  if (m === 'POST' && chemin === '/api/commande') {
    let corps;
    try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
    if (turnstileActif(env)) {
      const verifier = deps.turnstile || verifierTurnstile;
      const ok = await verifier(env, corps && corps.turnstile, request.headers.get('cf-connecting-ip'));
      if (!ok) return reponseJson({ erreur: 'Vérification anti-robots échouée. Rechargez la page et réessayez.' }, 403);
    }
    const res = await creerCommande(env, deps, corps, request);
    return reponseJson(res.corps, res.statut);
  }
  if (m === 'POST' && chemin === '/api/attente') {
    let corps;
    try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
    const res = await inscrireAttente(env, deps, corps, request);
    return reponseJson(res.corps, res.statut);
  }
  if (m === 'POST' && chemin === '/api/stripe/webhook') return traiterWebhook(request, env, deps);
  if (m === 'POST' && chemin === '/api/entree/connexion') return connexion(request, env, deps);
  if (m === 'POST' && chemin === '/api/entree/scan') return scan(request, env, deps);
  if (m === 'GET' && chemin === '/api/entree/liste') return liste(request, env, deps);
  if (m === 'GET' && chemin === '/api/entree/tarifs') return tarifsCaisse(request, env, deps);
  if (m === 'POST' && chemin === '/api/entree/vente') return venteSurPlace(request, env, deps);
  if (m === 'GET' && (r = /^\/api\/entree\/vente\/([A-Za-z0-9_-]{22})$/.exec(chemin))) return etatVente(request, env, deps, r[1]);
  if (m === 'POST' && (r = /^\/api\/entree\/vente\/([A-Za-z0-9_-]{22})\/annuler$/.exec(chemin))) return annulerVente(request, env, deps, r[1]);

  if (m === 'GET' && (r = /^\/api\/evenement\/([A-Za-z0-9_-]{1,64})$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT id, nom, debut_le, lieu, vente_ouverte, vente_ouvre_le, vente_ferme_le, jauge, quota_invites FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const maintenant = deps.maintenant();
    const { results: tous } = await env.DB.prepare(
      'SELECT id, nom, type, prix_centimes, quota, code_acces_hash FROM tarifs WHERE evenement_id = ? AND actif = 1 ORDER BY prix_centimes').bind(e.id).all();
    // Tarifs réservés : visibles seulement avec le bon code (en-tête x-code-acces, jamais dans l'adresse).
    const ipHash = await empreinteIp(env, request);
    const acces = await tarifsAccessibles(env, tous, (request.headers.get('x-code-acces') || '').slice(0, 40), ipHash, maintenant);
    if (acces.limite) return reponseJson({ erreur: MESSAGE_TROP_DE_DEMANDES }, 429);
    const vendus = await vendusParTarif(env, e.id, maintenant);
    const tarifs = acces.tarifs.map((t) => ({
      id: t.id, nom: t.nom, type: t.type, prix_centimes: t.prix_centimes,
      ...(t.code_acces_hash ? { reserve: true } : {}),
      ...((t.quota !== null && t.quota !== undefined && (vendus.get(t.id) || 0) >= t.quota) ? { epuise: true } : {}),
    }));
    // « complet » = plus aucune place pour 1 billet (même condition que la réservation).
    const t = iso(maintenant);
    const libre = await env.DB.prepare(`SELECT (${SQL_PLACE_DISPONIBLE}) AS ok`).bind(e.id, t, 1, e.id).first();
    return reponseJson({
      evenement: {
        id: e.id, nom: e.nom, debut_le: e.debut_le, lieu: e.lieu, vente_ouverte: venteOuverte(e, maintenant),
        ouvre_le: e.vente_ouverte && e.vente_ouvre_le && t < e.vente_ouvre_le ? e.vente_ouvre_le : null,
      },
      tarifs, complet: !libre.ok,
    });
  }

  if (m === 'GET' && (r = /^\/api\/commande\/([A-Za-z0-9_-]{22})$/.exec(chemin))) {
    let c = await chargerCommande(env, r[1]);
    if (!c) return reponseJson({ erreur: 'Commande introuvable.' }, 404);
    // Page de retour : si Stripe confirme le paiement, on finalise tout de suite (sans attendre le webhook).
    // (Après un échec d'envoi du mail, seule la tâche planifiée réessaie : on ne brûle pas les essais à chaque rechargement.)
    if (c.statut === 'en_attente') await verifierSessionStripe(env, deps, c);
    else if (c.statut === 'payee' && (!c.finalisee_le || (!c.mail_envoye_le && c.mail_essais === 0))) await finaliser(env, deps, c.id);
    c = await chargerCommande(env, r[1]);
    const { results: billets } = await env.DB.prepare("SELECT id FROM billets WHERE commande_id = ? AND statut = 'valide' ORDER BY rang").bind(c.id).all();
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
      qr: await construireQr(secretQr(env), b.id),
      recu: lignes,
    });
  }

  return reponseJson({ erreur: 'Introuvable.' }, 404);
}

/** Limites d'une exécution de la tâche planifiée (un Worker gratuit n'a droit qu'à ~50 appels sortants par passage). */
export const MAX_APPELS_STRIPE_PAR_TACHE = 30;
export const MAX_FINALISATIONS_PAR_TACHE = 10;
export const HEURES_RATTRAPAGE_PAIEMENT_TARDIF = 24;
export const MINUTES_ENTRE_VERIFICATIONS_TARDIVES = 60;

/**
 * Tâche planifiée (toutes les 5 minutes) :
 *  1. paniers dont l'heure est passée : on interroge Stripe AVANT de les passer en « expirée » (si Stripe dit « payé »,
 *     on finalise) ;
 *  2. commandes expirées depuis moins de 24 h : on repasse une fois par heure pour rattraper un paiement tardif
 *     (si la place a été reprise entre-temps : « a_rembourser » + alerte) ;
 *  3. paniers encore ouverts depuis plus de 2 minutes : on demande à Stripe si le paiement a eu lieu ;
 *  4. commandes payées pas encore finalisées / dont le mail n'est pas parti ;
 *  5. alertes -> e-mail récapitulatif à l'organisateur ; 6. ménage et RGPD.
 */
export async function tacheplanifiee(env, deps) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  let appelsStripe = 0;
  const verifier = async (c) => {
    appelsStripe++;
    return verifierSessionStripe(env, deps, c);
  };
  const budgetRestant = () => MAX_APPELS_STRIPE_PAR_TACHE - appelsStripe;

  // 1. Paniers périmés : question à Stripe d'abord, « expirée » seulement si Stripe confirme que rien n'a été payé.
  const { results: perimes } = await env.DB.prepare(
    "SELECT * FROM commandes WHERE statut = 'en_attente' AND expire_le <= ? ORDER BY expire_le LIMIT ?",
  ).bind(t, MAX_APPELS_STRIPE_PAR_TACHE).all();
  const limiteAbandon = iso(ajouterSecondes(maintenant, -HEURES_RATTRAPAGE_PAIEMENT_TARDIF * 3600));
  for (const c of perimes) {
    if (!c.stripe_session_id) { // la session n'a jamais été créée : rien à demander à Stripe
      await env.DB.prepare("UPDATE commandes SET statut = 'expiree' WHERE id = ? AND statut = 'en_attente'").bind(c.id).run();
      continue;
    }
    if (budgetRestant() <= 0) break;
    const verdict = await verifier(c);
    // Stripe injoignable ou paiement différé en cours : on attend, sauf si le panier est périmé depuis plus de 24 h.
    const peutExpirer = verdict === 'non_paye' || ((verdict === 'incertain' || verdict === 'incoherent') && c.expire_le <= limiteAbandon);
    if (peutExpirer) {
      await env.DB.prepare("UPDATE commandes SET statut = 'expiree', verif_stripe_le = ? WHERE id = ? AND statut = 'en_attente'").bind(t, c.id).run();
    }
  }

  // 2. Paiements tardifs : commandes expirées depuis moins de 24 h, revérifiées au plus une fois par heure.
  if (budgetRestant() > 0) {
    const { results: tardives } = await env.DB.prepare(
      `SELECT * FROM commandes WHERE statut = 'expiree' AND stripe_session_id IS NOT NULL AND expire_le > ?
         AND (verif_stripe_le IS NULL OR verif_stripe_le <= ?) ORDER BY expire_le DESC LIMIT ?`,
    ).bind(limiteAbandon, iso(ajouterSecondes(maintenant, -MINUTES_ENTRE_VERIFICATIONS_TARDIVES * 60)), budgetRestant()).all();
    for (const c of tardives) {
      await env.DB.prepare('UPDATE commandes SET verif_stripe_le = ? WHERE id = ?').bind(t, c.id).run();
      await verifier(c);
    }
  }

  // 3. Paniers encore ouverts depuis plus de 2 minutes : Stripe a-t-il reçu le paiement ?
  if (budgetRestant() > 0) {
    const { results: attente } = await env.DB.prepare(
      "SELECT * FROM commandes WHERE statut = 'en_attente' AND stripe_session_id IS NOT NULL AND expire_le > ? AND cree_le < ? LIMIT ?",
    ).bind(t, iso(ajouterSecondes(maintenant, -120)), budgetRestant()).all();
    for (const c of attente) await verifier(c);
  }

  // 4. Commandes payées pas encore finalisées, ou dont le mail n'est pas parti (dans la limite des essais).
  const { results: afinir } = await env.DB.prepare(
    `SELECT id FROM commandes WHERE statut = 'payee'
       AND (finalisee_le IS NULL OR (mail_envoye_le IS NULL AND mail_essais < ?)) LIMIT ?`,
  ).bind(ESSAIS_MAIL_MAX, MAX_FINALISATIONS_PAR_TACHE).all();
  for (const c of afinir) await finaliser(env, deps, c.id);
  // Mails abandonnés (plafond atteint, y compris après des arrêts du Worker) : alerte, une seule fois.
  const { results: abandonnes } = await env.DB.prepare(
    `SELECT id FROM commandes WHERE statut = 'payee' AND finalisee_le IS NOT NULL AND mail_envoye_le IS NULL AND mail_essais >= ? LIMIT 20`,
  ).bind(ESSAIS_MAIL_MAX).all();
  for (const c of abandonnes) await noterUneFois(env, maintenant, 'alerte', 'mail_abandon', c.id, 'plafond atteint');

  // 4 bis. Liste d'attente, rappel, remerciement, seuils : un souci ici ne doit jamais bloquer le reste de la tâche.
  // 6. Ménage : anciennes tentatives de code, puis RGPD (anonymisation, appareils et scans anciens).
  await env.DB.prepare('DELETE FROM tentatives WHERE cree_le < ?').bind(iso(ajouterSecondes(maintenant, -24 * 3600))).run();
  await nettoyerDonneesPersonnelles(env, maintenant);

  // 6 bis. Liste d'attente, rappel, remerciement, seuils : en dernier (budget de requêtes d'un Worker gratuit : ~50 par passage),
  // un souci ou un manque de budget ici ne bloque jamais le reste de la tâche.
  try { await tacheCommunication(env, deps); } catch (e) { try { await noter(env, maintenant, 'erreur', 'communication_exception', null, String(e && e.message || 'echec').slice(0, 100)); } catch { /* budget épuisé */ } }

  // 5. Les alertes sortent de la base : un e-mail récapitulatif à l'organisateur (variable ALERTE_EMAIL).
  await envoyerAlertes(env, deps);
}

export default {
  async fetch(request, env) {
    return gerer(request, env, dependancesParDefaut(env));
  },
  async scheduled(_evenement, env, ctx) {
    ctx.waitUntil(tacheplanifiee(env, dependancesParDefaut(env)));
  },
};
