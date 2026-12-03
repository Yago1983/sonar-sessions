// POST /api/stripe/webhook
// 1. Signature vérifiée sur le CORPS BRUT (avant tout JSON.parse) : 400 si fausse.
// 2. Idempotence : chaque event_id n'est traité qu'une fois (table stripe_evenements).
// 3. Contrôles : mode (test/live), devise, montant, identifiant de session, metadata.commande_id.
// 4. Un montant ou un mode incohérent ne crée AUCUN billet. On répond 200 (pas de rejeu inutile de Stripe) et une ALERTE
//    est écrite dans le journal puis envoyée par e-mail à l'organisateur : le journal et le mail font foi.

import { verifierSignatureWebhook } from './stripe.js';
import { iso, reponseJson } from './outils.js';
import { noter } from './journal.js';
import { chargerCommande, confirmerPaiement, controlerSession, finaliser } from './finaliser.js';

export async function traiterWebhook(request, env, deps) {
  const corpsBrut = await request.text();
  const maintenant = deps.maintenant();

  const ok = await verifierSignatureWebhook(
    corpsBrut, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET, maintenant);
  if (!ok) {
    await noter(env, maintenant, 'alerte', 'webhook_signature_refusee');
    return reponseJson({ erreur: 'signature' }, 400);
  }

  let evenement;
  try {
    evenement = JSON.parse(corpsBrut);
  } catch {
    return reponseJson({ erreur: 'corps' }, 400);
  }
  if (!evenement || typeof evenement.id !== 'string' || typeof evenement.type !== 'string') {
    return reponseJson({ erreur: 'corps' }, 400);
  }

  // Idempotence.
  const ins = await env.DB.prepare(
    'INSERT OR IGNORE INTO stripe_evenements (event_id, type, recu_le) VALUES (?,?,?)',
  ).bind(evenement.id, evenement.type, iso(maintenant)).run();
  if (ins.meta.changes === 0) {
    const deja = await env.DB.prepare('SELECT traite_le FROM stripe_evenements WHERE event_id = ?').bind(evenement.id).first();
    if (deja?.traite_le) return reponseJson({ recu: true, doublon: true });
  }

  let resultat;
  try {
    resultat = await router(evenement, env, deps);
  } catch {
    await noter(env, maintenant, 'erreur', 'webhook_exception', null, evenement.type);
    return reponseJson({ erreur: 'interne' }, 500); // Stripe réessaiera
  }

  if (resultat.startsWith('rejete')) {
    await env.DB.prepare('UPDATE stripe_evenements SET traite_le = ?, resultat = ? WHERE event_id = ?')
      .bind(iso(deps.maintenant()), resultat, evenement.id).run();
    return reponseJson({ recu: true, traite: false });
  }
  await env.DB.prepare('UPDATE stripe_evenements SET traite_le = ?, resultat = ? WHERE event_id = ?')
    .bind(iso(deps.maintenant()), resultat, evenement.id).run();
  return reponseJson({ recu: true, traite: true });
}

async function router(evenement, env, deps) {
  const maintenant = deps.maintenant();
  const modeLive = env.STRIPE_MODE === 'live';
  // Un événement du mauvais mode n'est jamais traité (clé test sur site live, ou l'inverse).
  if (typeof evenement.livemode === 'boolean' && evenement.livemode !== modeLive) {
    await noter(env, maintenant, 'alerte', 'webhook_mauvais_mode', null, evenement.type);
    return 'rejete:mode';
  }
  const objet = evenement.data?.object ?? {};

  switch (evenement.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const commande = await chargerCommande(env, objet.metadata?.commande_id ?? '');
      if (!commande) return 'ignore:commande_inconnue';
      const probleme = controlerSession(env, objet, commande);
      if (probleme) {
        await noter(env, maintenant, 'alerte', 'webhook_incoherent', commande.id, probleme);
        return `rejete:${probleme}`;
      }
      // Paiement différé (ex. virement) : on attend async_payment_succeeded.
      if (objet.payment_status !== 'paid') return 'attente_paiement';
      const pi = typeof objet.payment_intent === 'string' ? objet.payment_intent : objet.payment_intent?.id ?? null;
      await confirmerPaiement(env, deps, commande.id, pi);
      await finaliser(env, deps, commande.id);
      return 'paye';
    }
    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired': {
      const commande = await chargerCommande(env, objet.metadata?.commande_id ?? '');
      if (!commande || commande.stripe_session_id !== objet.id) return 'ignore:commande_inconnue';
      const nouveau = evenement.type === 'checkout.session.expired' ? 'expiree' : 'echouee';
      // Libère la place, sauf si la commande est déjà payée.
      await env.DB.prepare("UPDATE commandes SET statut = ? WHERE id = ? AND statut = 'en_attente'").bind(nouveau, commande.id).run();
      return nouveau;
    }
    case 'charge.refunded': {
      const paiementId = typeof objet.payment_intent === 'string' ? objet.payment_intent : objet.payment_intent?.id;
      if (!paiementId) return 'ignore:sans_paiement';
      const commande = await env.DB.prepare('SELECT * FROM commandes WHERE stripe_paiement_id = ?').bind(paiementId).first();
      if (!commande) return 'ignore:commande_inconnue';
      if (objet.refunded === true) {
        // Remboursement total : la commande et ses billets deviennent inutilisables.
        await env.DB.batch([
          env.DB.prepare("UPDATE commandes SET statut = 'remboursee' WHERE id = ? AND statut IN ('payee','a_rembourser')").bind(commande.id),
          env.DB.prepare("UPDATE billets SET statut = 'rembourse' WHERE commande_id = ? AND statut = 'valide'").bind(commande.id),
        ]);
        await noter(env, maintenant, 'info', 'commande_remboursee', commande.id);
        return 'rembourse';
      }
      await noter(env, maintenant, 'alerte', 'remboursement_partiel_a_traiter', commande.id);
      return 'remboursement_partiel';
    }
    case 'charge.dispute.created': {
      // Litige (contestation de paiement par le client) : alerte à l'organisateur, rien n'est modifié automatiquement.
      const paiementId = typeof objet.payment_intent === 'string' ? objet.payment_intent : objet.payment_intent?.id;
      const commande = paiementId
        ? await env.DB.prepare('SELECT id FROM commandes WHERE stripe_paiement_id = ?').bind(paiementId).first()
        : null;
      await noter(env, maintenant, 'alerte', 'litige_charge', commande?.id ?? null, commande ? 'litige ouvert' : 'litige ouvert, commande non retrouvee');
      return 'litige';
    }
    default:
      return 'ignore:type';
  }
}
