// Vente sur place (rôle « caisse » uniquement) : la personne sans billet paie avec SON téléphone (QR de paiement
// affiché par l'appareil de l'équipe) ou en tapant sa carte sur la page de paiement Stripe.
// Les prix, la TVA et la jauge sont ceux du serveur, comme pour la vente en ligne.
import { creerCommande } from './commande.js';
import { authentifierAppareil } from './entree.js';
import { chargerCommande, finaliser, verifierSessionStripe } from './finaliser.js';
import { ajouterSecondes, iso, reponseJson } from './outils.js';

async function appareilCaisse(request, env, deps) {
  const appareil = await authentifierAppareil(request, env, deps.maintenant());
  if (!appareil) return { refus: reponseJson({ erreur: 'Appareil non autorisé.' }, 401) };
  if (appareil.role !== 'caisse') return { refus: reponseJson({ erreur: 'Ce code ne permet pas de vendre.' }, 403) };
  return { appareil };
}

/** Tarifs vendables sur place pour l'événement de l'appareil (billets, CD ; pas de don en caisse). */
export async function tarifsCaisse(request, env, deps) {
  const { appareil, refus } = await appareilCaisse(request, env, deps);
  if (refus) return refus;
  const { results } = await env.DB.prepare(
    "SELECT id, nom, type, prix_centimes FROM tarifs WHERE evenement_id = ? AND actif = 1 AND code_acces_hash IS NULL AND type IN ('billet','cd') ORDER BY type, prix_centimes",
  ).bind(appareil.evenement_id).all();
  return reponseJson({ tarifs: results });
}

export async function venteSurPlace(request, env, deps) {
  const { appareil, refus } = await appareilCaisse(request, env, deps);
  if (refus) return refus;
  let corps;
  try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
  if (!corps || typeof corps !== 'object') return reponseJson({ erreur: 'Demande invalide.' }, 400);
  // L'événement est TOUJOURS celui de l'appareil ; pas de don en caisse ; le client n'envoie aucun prix.
  const demande = { nom: corps.nom, email: corps.email, evenement_id: appareil.evenement_id, lignes: corps.lignes };
  const r = await creerCommande(env, deps, demande, request, { appareil });
  if (r.statut !== 200) return reponseJson(r.corps, r.statut);
  const c = await chargerCommande(env, r.corps.commande_id);
  return reponseJson({ ...r.corps, total_centimes: c.total_centimes, places: c.places });
}

export async function etatVente(request, env, deps, commandeId) {
  const { appareil, refus } = await appareilCaisse(request, env, deps);
  if (refus) return refus;
  let c = await chargerCommande(env, commandeId);
  // Une caisse ne voit que les ventes sur place de SON événement.
  if (!c || c.canal !== 'porte' || c.evenement_id !== appareil.evenement_id) return reponseJson({ erreur: 'Vente introuvable.' }, 404);
  if (c.statut === 'en_attente') {
    // Le téléphone demande l'état toutes les 3 s : on n'interroge Stripe qu'une fois toutes les 10 s (le webhook fait le reste).
    const maintenant = deps.maintenant();
    if (!c.verif_stripe_le || c.verif_stripe_le <= iso(ajouterSecondes(maintenant, -10))) {
      await env.DB.prepare('UPDATE commandes SET verif_stripe_le = ? WHERE id = ?').bind(iso(maintenant), c.id).run();
      await verifierSessionStripe(env, deps, c);
      c = await chargerCommande(env, commandeId);
    }
  } else if (c.statut === 'payee' && !c.finalisee_le) {
    await finaliser(env, deps, c.id);
    c = await chargerCommande(env, commandeId);
  }
  return reponseJson({ statut: c.statut, places: c.places, total_centimes: c.total_centimes, finalisee: !!c.finalisee_le });
}

/** « Annuler cette vente » : on coupe le lien de paiement chez Stripe, puis la place est libérée tout de suite. */
export async function annulerVente(request, env, deps, commandeId) {
  const { appareil, refus } = await appareilCaisse(request, env, deps);
  if (refus) return refus;
  let c = await chargerCommande(env, commandeId);
  if (!c || c.canal !== 'porte' || c.evenement_id !== appareil.evenement_id) return reponseJson({ erreur: 'Vente introuvable.' }, 404);
  if (c.statut === 'en_attente' && c.stripe_session_id) {
    try {
      await deps.stripe.expirerSession(env, c.stripe_session_id);
    } catch {
      // Déjà payée (ou Stripe injoignable) : on vérifie avant de décider.
      await verifierSessionStripe(env, deps, c);
      c = await chargerCommande(env, commandeId);
      if (c.statut === 'en_attente') return reponseJson({ erreur: 'Annulation impossible pour le moment. Réessayez.' }, 502);
    }
  }
  if (c.statut === 'en_attente') {
    await env.DB.prepare("UPDATE commandes SET statut = 'expiree' WHERE id = ? AND statut = 'en_attente'").bind(c.id).run();
    c = await chargerCommande(env, commandeId);
  }
  return reponseJson({ statut: c.statut });
}
