// Journal technique. Règle : jamais d'e-mail ni de nom dans le journal.
// Le "detail" ne doit contenir que des codes, des identifiants de commande ou des nombres.

/**
 * Événements du journal qui déclenchent un e-mail récapitulatif à l'organisateur (variable ALERTE_EMAIL).
 * Les autres alertes (ex. code d'équipe refusé) restent dans le journal, sans e-mail, pour ne pas noyer la boîte.
 * Pour chaque événement : ce que l'organisateur doit faire (texte fixe, sans donnée personnelle).
 */
export const ALERTES_PAR_MAIL = {
  paiement_sans_place_a_rembourser: 'Commande payée alors que la place n\'existait plus : à rembourser À LA MAIN dans Stripe.',
  webhook_incoherent: 'Stripe a signalé un paiement dont le montant, la devise ou la session ne correspond pas : aucun billet créé, à vérifier dans Stripe.',
  session_incoherente: 'Une session Stripe payée ne correspond pas à la commande : aucun billet créé, à vérifier dans Stripe.',
  remboursement_partiel_a_traiter: 'Remboursement partiel fait dans Stripe : décider à la main du sort des billets.',
  paiement_sans_billet: 'Commande payée mais les billets n\'ont pas pu être créés correctement : à vérifier.',
  mail_abandon: 'Le mail des billets n\'a pas pu partir après plusieurs essais : renvoyer les liens à la main.',
  seuil_80: 'Plus de 80 % des places vendables sont prises (ou réservées en panier) : penser à la communication et à la porte.',
  evenement_complet: 'L\'événement est complet : les places en ligne sont toutes prises ou réservées (une liste d\'attente reçoit les inscriptions).',
  rappel_partiel: 'Le rappel automatique n\'est pas parti pour tout le monde (échec d\'envoi ou trop de destinataires) : vérifier dans Resend et prévenir les autres à la main.',
  merci_partiel: 'Le mail de remerciement n\'est pas parti pour tout le monde (échec d\'envoi ou trop de destinataires) : vérifier dans Resend.',
  litige_charge: 'Un litige (contestation de paiement) a été ouvert chez Stripe : à traiter dans Stripe avant la date limite.',
};

export async function noter(env, maintenant, niveau, evenement, commandeId = null, detail = null) {
  try {
    await env.DB.prepare(
      'INSERT INTO journal (quand, niveau, evenement, commande_id, detail) VALUES (?,?,?,?,?)',
    ).bind(maintenant.toISOString(), niveau, evenement, commandeId, detail ? String(detail).slice(0, 300) : null).run();
  } catch {
    // Le journal ne doit jamais faire échouer une opération.
  }
}

/** Comme noter, mais une seule fois par (événement, commande) : évite un mail d'alerte toutes les 5 minutes. */
export async function noterUneFois(env, maintenant, niveau, evenement, commandeId, detail = null) {
  try {
    await env.DB.prepare(
      `INSERT INTO journal (quand, niveau, evenement, commande_id, detail)
       SELECT ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM journal WHERE evenement = ? AND commande_id IS ?)`,
    ).bind(maintenant.toISOString(), niveau, evenement, commandeId, detail ? String(detail).slice(0, 300) : null,
      evenement, commandeId).run();
  } catch {
    // idem
  }
}
