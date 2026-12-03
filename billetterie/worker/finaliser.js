// Confirmation d'un paiement et finalisation d'une commande (création des billets + mail).
// Tout est IDEMPOTENT : on peut appeler ces fonctions plusieurs fois (webhook rejoué, page de retour,
// tâche planifiée) sans créer deux jeux de billets ni envoyer deux mails.

import { idAleatoire, iso } from './outils.js';
import { noter } from './journal.js';
import { construireMailBillets } from './mail.js';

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
 * Crée les billets (une seule fois) puis envoie le mail (une seule fois).
 * Peut être appelée par le webhook, la page de retour et la tâche planifiée.
 */
export async function finaliser(env, deps, commandeId) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  const c = await chargerCommande(env, commandeId);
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
    const marque = env.DB.prepare(
      "UPDATE commandes SET finalisee_le = ? WHERE id = ? AND finalisee_le IS NULL AND statut = 'payee'",
    ).bind(t, commandeId);
    await env.DB.batch([...insertions, marque]);
  }

  // Mail : on « réserve » l'envoi par une mise à jour atomique, puis on envoie.
  // Si l'envoi échoue, on libère la réservation : la tâche planifiée réessaiera.
  const reservationMail = await env.DB.prepare(
    'UPDATE commandes SET mail_envoye_le = ? WHERE id = ? AND mail_envoye_le IS NULL AND finalisee_le IS NOT NULL',
  ).bind(t, commandeId).run();
  if (reservationMail.meta.changes === 1) {
    try {
      const { results: billets } = await env.DB.prepare('SELECT id FROM billets WHERE commande_id = ? ORDER BY rang').bind(commandeId).all();
      const evenement = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(c.evenement_id).first();
      const message = construireMailBillets({ commande: c, evenement, billets, urlBase: (env.SITE_URL || '').replace(/\/$/, '') });
      await deps.mailer.envoyer({ to: c.email, ...message });
    } catch {
      await env.DB.prepare('UPDATE commandes SET mail_envoye_le = NULL WHERE id = ?').bind(commandeId).run();
      await noter(env, maintenant, 'erreur', 'mail_echec', commandeId, 'nouvel essai par la tache planifiee');
    }
  }
  return { etat: 'finalisee' };
}

/** Si la commande est en attente, demande à Stripe où en est la session (page de retour, tâche planifiée). */
export async function verifierSessionStripe(env, deps, commande) {
  if (!commande.stripe_session_id || commande.statut !== 'en_attente') return;
  let session;
  try {
    session = await deps.stripe.recupererSession(env, commande.stripe_session_id);
  } catch {
    return; // Stripe injoignable : on réessaiera plus tard
  }
  if (!session) return;
  if (session.payment_status === 'paid') {
    const probleme = controlerSession(env, session, commande);
    if (probleme) {
      await noter(env, deps.maintenant(), 'alerte', 'session_incoherente', commande.id, probleme);
      return;
    }
    const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
    await confirmerPaiement(env, deps, commande.id, pi);
    await finaliser(env, deps, commande.id);
  }
}
