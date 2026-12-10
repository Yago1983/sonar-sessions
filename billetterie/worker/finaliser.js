// Confirmation d'un paiement et finalisation d'une commande (création des billets + mail).
// Tout est IDEMPOTENT : on peut appeler ces fonctions plusieurs fois (webhook rejoué, page de retour,
// tâche planifiée) sans créer deux jeux de billets ni envoyer deux mails.

import { ajouterSecondes, idAleatoire, iso } from './outils.js';
import { noter, noterUneFois } from './journal.js';
import { construireMailBillets } from './mail.js';
import { secretQr } from './secrets.js';

/** Contrôles de cohérence entre une session Stripe et notre commande. Renvoie null si tout va bien, sinon un code. */
export function controlerSession(env, session, commande) {
  const modeAttendu = env.STRIPE_MODE === 'live';
  if (typeof session.livemode === 'boolean' && session.livemode !== modeAttendu) return 'mode';
  if (String(session.currency || '').toLowerCase() !== commande.devise) return 'devise';
  if (session.amount_total !== commande.total_centimes) return 'montant';
  if (session.id !== commande.stripe_session_id) return 'session';
  if (session.metadata?.commande_id !== commande.id) return 'metadata';
  return null;
}

/** Mail des billets : au plus 5 essais, puis alerte. Un essai « en cours » bloque les autres pendant 15 minutes. */
export const DELAI_VALIDATION_PORTE_MINUTES = 10;
export const ESSAIS_MAIL_MAX = 5;
export const DELAI_REPRISE_MAIL_MINUTES = 15;

export async function chargerCommande(env, id) {
  return env.DB.prepare('SELECT * FROM commandes WHERE id = ?').bind(id).first();
}

/**
 * Passe une commande à « payée », si la place existe encore.
 * Une seule requête : la commande est acceptée si elle tient dans la jauge en ne comptant
 * QUE les autres commandes payées / paniers valides (protège contre une panier expiré dont la place a été reprise).
 * Si la place n'existe plus : statut « a_rembourser » (alerte). Le Worker ne rembourse JAMAIS lui-même.
 */
export async function confirmerPaiement(env, deps, commandeId, paiementId = null) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  const c = await chargerCommande(env, commandeId);
  if (!c) return { etat: 'inconnue' };
  if (c.statut === 'payee') return { etat: 'payee' };
  if (!['en_attente', 'expiree', 'echouee'].includes(c.statut)) return { etat: c.statut };

  const r = await env.DB.prepare(
    `UPDATE commandes SET statut = 'payee', payee_le = COALESCE(payee_le, ?), stripe_paiement_id = COALESCE(?, stripe_paiement_id)
     WHERE id = ? AND statut IN ('en_attente','expiree','echouee')
       AND (SELECT COALESCE(SUM(o.places), 0) FROM commandes o
              WHERE o.evenement_id = commandes.evenement_id AND o.id <> commandes.id
                AND (o.statut = 'payee' OR (o.statut = 'en_attente' AND o.expire_le > ?)))
           + commandes.places <= (SELECT e.jauge - e.quota_invites FROM evenements e WHERE e.id = commandes.evenement_id)`,
  ).bind(t, paiementId, commandeId, t).run();

  if (r.meta.changes === 1) return { etat: 'payee' };

  const apres = await chargerCommande(env, commandeId);
  if (apres.statut === 'payee') return { etat: 'payee' }; // un autre appel a gagné la course
  await env.DB.prepare(
    `UPDATE commandes SET statut = 'a_rembourser', payee_le = COALESCE(payee_le, ?), stripe_paiement_id = COALESCE(?, stripe_paiement_id)
     WHERE id = ? AND statut IN ('en_attente','expiree','echouee')`,
  ).bind(t, paiementId, commandeId).run();
  await noter(env, maintenant, 'alerte', 'paiement_sans_place_a_rembourser', commandeId, 'remboursement manuel necessaire');
  return { etat: 'a_rembourser' };
}

/**
 * Crée les billets (une seule fois) puis envoie le mail (une seule fois, au moins une fois).
 * Peut être appelée par le webhook, la page de retour et la tâche planifiée.
 *  - `finalisee_le` n'est posé que si le nombre de billets créés est égal au nombre de places ; sinon alerte.
 *  - Mail : au plus ESSAIS_MAIL_MAX essais (puis alerte). Si le Worker s'arrête entre la réservation et l'envoi,
 *    un nouvel essai est permis après DELAI_REPRISE_MAIL_MINUTES. `mail_envoye_le` n'est posé qu'après un envoi réussi.
 *    (Si le Worker s'arrête juste APRÈS l'envoi, le mail peut partir deux fois : mieux vaut un doublon qu'un oubli.)
 */
export async function finaliser(env, deps, commandeId) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  let c = await chargerCommande(env, commandeId);
  if (!c) return { etat: 'inconnue' };
  if (c.statut !== 'payee') return { etat: c.statut };

  if (!c.finalisee_le) {
    const { results: lignes } = await env.DB.prepare('SELECT * FROM lignes_commande WHERE commande_id = ? ORDER BY id').bind(commandeId).all();
    // Un billet par place. Les CD sont répartis sur les billets (premier billet d'abord, puis le suivant...).
    const tarifsBillets = [];
    for (const l of lignes.filter((x) => x.type === 'billet')) for (let i = 0; i < l.quantite; i++) tarifsBillets.push(l.libelle);
    const nbCd = lignes.filter((x) => x.type === 'cd').reduce((s, x) => s + x.quantite, 0);
    const cdParBillet = tarifsBillets.map(() => 0);
    for (let i = 0; i < nbCd && cdParBillet.length > 0; i++) cdParBillet[i % cdParBillet.length]++;

    // Insertion idempotente : UNIQUE (commande_id, rang) + INSERT OR IGNORE. Si deux appels tournent
    // en même temps, un seul jeu de billets est conservé.
    const insertions = tarifsBillets.map((tarifNom, i) => env.DB.prepare(
      `INSERT OR IGNORE INTO billets (id, commande_id, evenement_id, rang, tarif_nom, nom, cd_a_remettre, statut, cree_le)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'valide', ?
       WHERE EXISTS (SELECT 1 FROM commandes WHERE id = ? AND statut = 'payee')`,
    ).bind(idAleatoire(), commandeId, c.evenement_id, i + 1, tarifNom, c.nom, cdParBillet[i], t, commandeId));
    // La commande n'est « finalisée » que si le nombre de billets créés = le nombre de places payées.
    const marque = env.DB.prepare(
      `UPDATE commandes SET finalisee_le = ?
       WHERE id = ? AND finalisee_le IS NULL AND statut = 'payee'
         AND (SELECT COUNT(*) FROM billets WHERE commande_id = ?) = places`,
    ).bind(t, commandeId, commandeId);
    await env.DB.batch([...insertions, marque]);
    c = await chargerCommande(env, commandeId);
    if (!c.finalisee_le) {
      await noterUneFois(env, maintenant, 'alerte', 'paiement_sans_billet', commandeId, 'nombre de billets different du nombre de places');
      return { etat: 'billets_incomplets' };
    }
  }

  // Vente sur place : la personne est déjà à la porte, le billet est validé d'office (le scan est un cas particulier de « utilisé »).
  // Sans adresse e-mail, il n'y a rien à envoyer : on marque le mail comme « traité » pour que la tâche planifiée ne le réessaie pas.
  // Seulement si le paiement est arrivé peu après la création : sinon le client est reparti, on garde le billet valable.
  if (c.canal === 'porte' && !c.invite) {
    const delaiMs = new Date(c.payee_le || t).getTime() - new Date(c.cree_le).getTime();
    if (delaiMs <= DELAI_VALIDATION_PORTE_MINUTES * 60 * 1000) {
      await env.DB.prepare('UPDATE billets SET utilise_le = ?, utilise_par = ? WHERE commande_id = ? AND utilise_le IS NULL')
        .bind(t, c.appareil_id, commandeId).run();
    } else {
      await noterUneFois(env, maintenant, 'info', 'vente_porte_payee_tard', commandeId, 'billets laissés valables');
    }
  }
  if (!c.email && !c.mail_envoye_le) {
    await env.DB.prepare('UPDATE commandes SET mail_envoye_le = ? WHERE id = ? AND mail_envoye_le IS NULL').bind(t, commandeId).run();
    return { etat: 'finalisee' };
  }

  // Mail : on « réserve » l'essai par une mise à jour atomique (compteur + date), puis on envoie.
  const reprise = iso(ajouterSecondes(maintenant, -DELAI_REPRISE_MAIL_MINUTES * 60));
  const reservationMail = await env.DB.prepare(
    `UPDATE commandes SET mail_reserve_le = ?, mail_essais = mail_essais + 1
     WHERE id = ? AND mail_envoye_le IS NULL AND finalisee_le IS NOT NULL AND mail_essais < ?
       AND (mail_reserve_le IS NULL OR mail_reserve_le <= ?)`,
  ).bind(t, commandeId, ESSAIS_MAIL_MAX, reprise).run();
  if (reservationMail.meta.changes === 1) {
    try {
      const { results: billets } = await env.DB.prepare("SELECT id, tarif_nom, cd_a_remettre FROM billets WHERE commande_id = ? AND statut = 'valide' ORDER BY rang").bind(commandeId).all();
      const evenement = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(c.evenement_id).first();
      const message = await construireMailBillets({ commande: c, evenement, billets, urlBase: (env.SITE_URL || '').replace(/\/$/, ''), secretQr: secretQr(env) });
      await deps.mailer.envoyer({ to: c.email, ...message });
      await env.DB.prepare('UPDATE commandes SET mail_envoye_le = ?, mail_reserve_le = NULL WHERE id = ?').bind(iso(deps.maintenant()), commandeId).run();
    } catch {
      // Échec : on libère l'essai (la tâche planifiée réessaiera), le compteur reste.
      await env.DB.prepare('UPDATE commandes SET mail_reserve_le = NULL WHERE id = ? AND mail_envoye_le IS NULL').bind(commandeId).run();
      const apres = await chargerCommande(env, commandeId);
      await noter(env, maintenant, 'erreur', 'mail_echec', commandeId, `essai ${apres.mail_essais} sur ${ESSAIS_MAIL_MAX}`);
      if (apres.mail_essais >= ESSAIS_MAIL_MAX) await noterUneFois(env, maintenant, 'alerte', 'mail_abandon', commandeId, 'plafond atteint');
    }
  } else if (!c.mail_envoye_le && c.mail_essais >= ESSAIS_MAIL_MAX) {
    await noterUneFois(env, maintenant, 'alerte', 'mail_abandon', commandeId, 'plafond atteint');
  }
  return { etat: 'finalisee' };
}

/**
 * Demande à Stripe où en est la session d'une commande « en_attente » ou « expiree » (page de retour,
 * tâche planifiée, rattrapage des paiements tardifs). Si Stripe dit « payé » : on confirme et on finalise.
 * Renvoie : 'paye' | 'a_rembourser' | 'non_paye' | 'incertain' (Stripe injoignable, paiement différé en cours)
 *           | 'incoherent' (session payée mais qui ne correspond pas à la commande) | 'ignore'.
 */
export async function verifierSessionStripe(env, deps, commande) {
  if (!commande.stripe_session_id || !['en_attente', 'expiree'].includes(commande.statut)) return 'ignore';
  let session;
  try {
    session = await deps.stripe.recupererSession(env, commande.stripe_session_id);
  } catch {
    return 'incertain'; // Stripe injoignable : on réessaiera plus tard
  }
  if (!session) return 'non_paye';
  if (session.payment_status === 'paid') {
    const probleme = controlerSession(env, session, commande);
    if (probleme) {
      await noterUneFois(env, deps.maintenant(), 'alerte', 'session_incoherente', commande.id, probleme);
      return 'incoherent';
    }
    const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
    const { etat } = await confirmerPaiement(env, deps, commande.id, pi);
    if (etat === 'payee') {
      await finaliser(env, deps, commande.id);
      return 'paye';
    }
    return etat; // 'a_rembourser' : alerte déjà notée par confirmerPaiement
  }
  if (session.status === 'complete') return 'incertain'; // session terminée mais paiement pas encore reçu (paiement différé)
  return 'non_paye';
}
