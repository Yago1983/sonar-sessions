// Création d'une commande : validation, prix recalculés côté serveur, réservation atomique des places,
// puis création de la session de paiement Stripe (via le module stripe.js remplaçable).

import { calculerLigne } from './tva.js';
import { ajouterSecondes, egalTempsConstant, hacherCodeTarif, idAleatoire, iso, venteOuverte, MESSAGE_PAIEMENT_INDISPONIBLE } from './outils.js';
import { noter } from './journal.js';
import { empreinteIp, secretCode } from './secrets.js';

export const MAX_PLACES = 6;       // billets par commande
export const MAX_CD = 6;           // CD par commande
export const DON_MAX_CENTIMES = 50000; // 500 € de don maximum par commande
export const PANIER_MINUTES = 31;  // Stripe impose au moins 30 min de durée de session
export const MARGE_PANIER_SECONDES = 120; // la commande expire un peu APRÈS la session Stripe
// Limite de débit applicative (en plus de la règle Cloudflare à activer par Kevin, voir LISEZMOI.md) :
// nombre maximum de paniers « en attente » non expirés, par adresse IP (hachée) et par événement.
export const MAX_PANIERS_PAR_IP = 3;
export const MAX_PANIERS_PAR_EVENEMENT = 40;
export const MAX_ESSAIS_CODE_TARIF = 10;   // mauvais codes de tarif par adresse et par fenêtre de 15 minutes
export const MESSAGE_TROP_DE_DEMANDES = 'Trop de demandes en cours. Merci de réessayer dans quelques minutes.';

/**
 * Condition SQL « il reste de la place » (utilisée par la réservation ET par la confirmation tardive).
 * Compte : commandes payées + paniers en attente non expirés (+ éventuellement la commande elle-même),
 * et le compare à la jauge moins le quota d'invités.
 * Paramètres attendus, dans l'ordre : evenement_id, maintenant, places_demandees, evenement_id.
 */
export const SQL_PLACE_DISPONIBLE = `
  (SELECT COALESCE(SUM(c.places), 0) FROM commandes c
     WHERE c.evenement_id = ? AND c.invite = 0
       AND (c.statut = 'payee' OR (c.statut = 'en_attente' AND c.expire_le > ?)))
  + ? <= (SELECT e.jauge - e.quota_invites FROM evenements e WHERE e.id = ?)`;

const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function nettoyerTexte(t, max) {
  return String(t ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * Valide la demande du navigateur. Le navigateur ne choisit QUE : l'événement, des identifiants de
 * tarif, des quantités, un don. Aucun prix, aucun mode (test/live) ne vient de lui.
 * Renvoie { erreur } ou { valeurs }.
 */
export function validerDemande(corps, { porte = false } = {}) {
  if (!corps || typeof corps !== 'object') return { erreur: 'Demande invalide.' };
  // Vente sur place : nom et e-mail facultatifs (si une adresse est donnée, elle doit être valide : le billet y est envoyé).
  const nom = nettoyerTexte(corps.nom, 100) || (porte ? 'Vente à la porte' : '');
  const email = nettoyerTexte(corps.email, 200).toLowerCase();
  if (!nom) return { erreur: 'Merci d\'indiquer votre nom.' };
  if (!(porte && !email) && !REGEX_EMAIL.test(email)) return { erreur: 'Merci d\'indiquer une adresse e-mail valide.' };
  if (typeof corps.evenement_id !== 'string' || !corps.evenement_id) return { erreur: 'Événement manquant.' };
  if (!Array.isArray(corps.lignes) || corps.lignes.length === 0 || corps.lignes.length > 10) {
    return { erreur: 'Merci de choisir au moins un billet.' };
  }
  const quantites = new Map();
  for (const l of corps.lignes) {
    if (!l || typeof l.tarif_id !== 'string' || !Number.isInteger(l.quantite) || l.quantite < 1 || l.quantite > MAX_PLACES) {
      return { erreur: 'Quantité invalide.' };
    }
    quantites.set(l.tarif_id, (quantites.get(l.tarif_id) || 0) + l.quantite);
  }
  let don = 0;
  if (corps.don_centimes !== undefined && corps.don_centimes !== null) {
    if (!Number.isInteger(corps.don_centimes) || corps.don_centimes < 0 || corps.don_centimes > DON_MAX_CENTIMES) {
      return { erreur: 'Montant du don invalide.' };
    }
    don = corps.don_centimes;
  }
  const remarque = nettoyerTexte(corps.remarque, 300);
  const newsletter = corps.newsletter === true ? 1 : 0;
  const source = /^[A-Za-z0-9_-]{1,40}$/.test(String(corps.source ?? '')) ? String(corps.source).toLowerCase() : '';
  const codeAcces = nettoyerTexte(corps.code_acces, 40);
  return { valeurs: { nom, email, evenement_id: corps.evenement_id, quantites, don, remarque, newsletter, source, codeAcces } };
}

/**
 * `porte` = { appareil } pour une vente sur place par un appareil « caisse » (rôle vérifié par l'appelant) :
 * la vente en ligne peut être fermée, nom et e-mail sont facultatifs, la limite de paniers par adresse ne s'applique pas
 * (toute l'équipe est sur le même wifi) ; la jauge, les prix serveur et la réservation atomique restent identiques.
 */
export async function creerCommande(env, deps, corps, request = null, porte = null) {
  const verif = validerDemande(corps, { porte: !!porte });
  if (verif.erreur) return { statut: 400, corps: { erreur: verif.erreur } };
  const { nom, email, evenement_id, quantites, don, remarque, newsletter, source, codeAcces } = verif.valeurs;

  // Pas de vente tant que les alertes et l'envoi des billets ne sont pas configurés : un paiement sans billet ni alerte serait invisible.
  if (!env.ALERTE_EMAIL || !env.MAIL_EXPEDITEUR || !env.RESEND_API_KEY) {
    return { statut: 503, corps: { erreur: MESSAGE_PAIEMENT_INDISPONIBLE } };
  }

  const maintenant = deps.maintenant();
  const ipHash = request ? await empreinteIp(env, request) : null;
  const mode = env.STRIPE_MODE === 'live' ? 'live' : 'test'; // jamais décidé par le navigateur

  const evenement = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(evenement_id).first();
  if (!evenement || (!porte && !venteOuverte(evenement, maintenant))) {
    return { statut: 409, corps: { erreur: 'La vente en ligne n\'est pas ouverte pour cet événement.' } };
  }
  const { results: tousTarifs } = await env.DB.prepare(
    'SELECT * FROM tarifs WHERE evenement_id = ? AND actif = 1').bind(evenement_id).all();
  // Tarifs réservés : visibles seulement avec le bon code (essais limités par adresse, comme pour le code d'équipe).
  const acces = await tarifsAccessibles(env, tousTarifs, codeAcces, ipHash, maintenant);
  if (acces.limite) return { statut: 429, corps: { erreur: MESSAGE_TROP_DE_DEMANDES } };
  const tarifs = acces.tarifs;
  const parId = new Map(tarifs.map((t) => [t.id, t]));

  // Construction des lignes : prix et TVA lus dans la table tarifs.
  const lignes = [];
  let places = 0;
  let cd = 0;
  for (const [tarifId, quantite] of quantites) {
    const t = parId.get(tarifId);
    if (!t || t.type === 'don') return { statut: 400, corps: { erreur: 'Tarif inconnu.' } };
    if (t.type === 'billet') places += quantite;
    if (t.type === 'cd') cd += quantite;
    const total = t.prix_centimes * quantite;
    const { ht, tva } = calculerLigne(total, t.taux_tva_bp);
    lignes.push({
      tarif_id: t.id, type: t.type, libelle: t.nom, quantite,
      prix_unitaire_ttc: t.prix_centimes, total_ttc: total, taux_tva_bp: t.taux_tva_bp, total_ht: ht, total_tva: tva,
    });
  }
  if (places < 1 || places > MAX_PLACES) return { statut: 400, corps: { erreur: `Vous pouvez commander de 1 à ${MAX_PLACES} places.` } };
  if (cd > MAX_CD) return { statut: 400, corps: { erreur: `Maximum ${MAX_CD} CD par commande.` } };
  if (don > 0) {
    const tarifDon = tarifs.find((t) => t.type === 'don');
    if (!tarifDon) return { statut: 400, corps: { erreur: 'Les dons ne sont pas ouverts pour cet événement.' } };
    const { ht, tva } = calculerLigne(don, tarifDon.taux_tva_bp);
    lignes.push({
      tarif_id: tarifDon.id, type: 'don', libelle: tarifDon.nom, quantite: 1,
      prix_unitaire_ttc: don, total_ttc: don, taux_tva_bp: tarifDon.taux_tva_bp, total_ht: ht, total_tva: tva,
    });
  }
  const totalCentimes = lignes.reduce((s, l) => s + l.total_ttc, 0);
  if (totalCentimes <= 0) return { statut: 400, corps: { erreur: 'Montant invalide.' } };

  const commandeId = idAleatoire();
  const expireStripe = ajouterSecondes(maintenant, PANIER_MINUTES * 60);
  const expireCommande = ajouterSecondes(expireStripe, MARGE_PANIER_SECONDES);
  const t = iso(maintenant);

  // RÉSERVATION ATOMIQUE : une seule requête INSERT ... SELECT ... WHERE (place disponible ET plafonds de paniers).
  // Si la condition est fausse, aucune ligne n'est insérée (changes = 0) : plus de place, ou trop de paniers ouverts.
  // Le plafond est dans la même instruction : deux requêtes simultanées ne peuvent pas le dépasser.
  // Aucune session Stripe n'est créée dans ce cas.
  // Les lignes sont insérées dans le même lot (transaction) et seulement si la commande existe.
  const reservation = env.DB.prepare(
    `INSERT INTO commandes (id, evenement_id, statut, nom, email, places, total_centimes, devise, mode, expire_le, cree_le, ip_hash, canal, appareil_id, remarque, newsletter, source)
     SELECT ?, ?, 'en_attente', ?, ?, ?, ?, 'eur', ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ((SELECT vente_ouverte FROM evenements WHERE id = ?) = 1 OR ? = 1) AND ${SQL_PLACE_DISPONIBLE}
       AND (SELECT COUNT(*) FROM commandes WHERE ip_hash IS ? AND canal = 'en_ligne' AND statut = 'en_attente' AND expire_le > ?) < ?
       AND (SELECT COUNT(*) FROM commandes WHERE evenement_id = ? AND canal = 'en_ligne' AND statut = 'en_attente' AND expire_le > ?) < ?`,
  ).bind(
    commandeId, evenement_id, nom, email, places, totalCentimes, mode, iso(expireCommande), t, porte ? null : ipHash,
    porte ? 'porte' : 'en_ligne', porte ? porte.appareil.id : null, remarque || null, newsletter, source || null,
    evenement_id, porte ? 1 : 0,
    evenement_id, t, places, evenement_id,
    ipHash, t, porte ? 1000000 : MAX_PANIERS_PAR_IP,
    evenement_id, t, porte ? 1000000 : MAX_PANIERS_PAR_EVENEMENT,
  );
  // Quota par tarif : la condition est dans l'INSERT de la ligne (atomique). Une ligne refusée annule toute la commande.
  const insertionsLignes = lignes.map((l) => {
    const quota = parId.get(l.tarif_id) && parId.get(l.tarif_id).quota;
    const limite = (quota === null || quota === undefined) ? '' :
      ` AND (SELECT COALESCE(SUM(li.quantite), 0) FROM lignes_commande li JOIN commandes co ON co.id = li.commande_id
           WHERE li.tarif_id = ? AND co.id != ? AND (co.statut = 'payee' OR (co.statut = 'en_attente' AND co.expire_le > ?))) + ? <= ?`;
    const liens = [commandeId, l.tarif_id, l.type, l.libelle, l.quantite, l.prix_unitaire_ttc, l.total_ttc,
      l.taux_tva_bp, l.total_ht, l.total_tva, commandeId];
    if (limite) liens.push(l.tarif_id, commandeId, t, l.quantite, quota);
    return env.DB.prepare(
      `INSERT INTO lignes_commande (commande_id, tarif_id, type, libelle, quantite, prix_unitaire_ttc, total_ttc, taux_tva_bp, total_ht, total_tva)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM commandes WHERE id = ? AND statut = 'en_attente')${limite}`).bind(...liens);
  });

  const resultats = await env.DB.batch([reservation, ...insertionsLignes]);
  if (resultats[0].meta.changes !== 1) {
    // Refus : trop de paniers ouverts (réponse neutre, sans dire quelle limite) ou plus de place ?
    const { n: parIp } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM commandes WHERE ip_hash IS ? AND canal = 'en_ligne' AND statut = 'en_attente' AND expire_le > ?").bind(ipHash, t).first();
    const { n: parEvt } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM commandes WHERE evenement_id = ? AND canal = 'en_ligne' AND statut = 'en_attente' AND expire_le > ?").bind(evenement_id, t).first();
    if (!porte && (parIp >= MAX_PANIERS_PAR_IP || parEvt >= MAX_PANIERS_PAR_EVENEMENT)) {
      return { statut: 429, corps: { erreur: MESSAGE_TROP_DE_DEMANDES } };
    }
    return { statut: 409, corps: { erreur: 'Il ne reste pas assez de places pour cette commande.', complet: true } };
  }

  if (resultats.slice(1).some((r) => r.meta.changes !== 1)) {
    // Un tarif a atteint son quota entre-temps : on libère tout de suite la réservation.
    await env.DB.prepare("UPDATE commandes SET statut = 'echouee' WHERE id = ? AND statut = 'en_attente'").bind(commandeId).run();
    return { statut: 409, corps: { erreur: 'Ce tarif n\'est plus disponible en quantité suffisante. Choisissez-en un autre ou réduisez le nombre de places.' } };
  }

  // Création de la session de paiement. Toute erreur Stripe -> réponse neutre + place libérée.
  const urlSite = (env.SITE_URL || '').replace(/\/$/, '');
  try {
    const session = await deps.stripe.creerSessionCheckout(env, {
      commande: { id: commandeId, email },
      lignes,
      expiresAt: expireStripe,
      successUrl: `${urlSite}/billet/?c=${encodeURIComponent(commandeId)}`,
      cancelUrl: `${env.URL_VENTE || `${urlSite}/billetterie/vente.html`}?annule=1`,
    });
    await env.DB.prepare('UPDATE commandes SET stripe_session_id = ? WHERE id = ?').bind(session.id, commandeId).run();
    return { statut: 200, corps: { commande_id: commandeId, url_paiement: session.url } };
  } catch (e) {
    await env.DB.prepare("UPDATE commandes SET statut = 'echouee' WHERE id = ? AND statut = 'en_attente'").bind(commandeId).run();
    await noter(env, maintenant, 'erreur', 'stripe_creation_session', commandeId, String(e && e.message || 'echec').slice(0, 120));
    return { statut: 502, corps: { erreur: MESSAGE_PAIEMENT_INDISPONIBLE } };
  }
}

/**
 * Garde les tarifs ouverts à tous, plus ceux dont le code est le bon. Un mauvais code compte comme un essai
 * (10 par 15 minutes et par adresse). Renvoie { tarifs } ou { limite: true }.
 */
export async function tarifsAccessibles(env, tousTarifs, codeAcces, ipHash, maintenant) {
  const ouverts = tousTarifs.filter((t) => !t.code_acces_hash);
  if (!codeAcces || ouverts.length === tousTarifs.length) return { tarifs: ouverts };
  const empreinteCode = await hacherCodeTarif(secretCode(env), codeAcces);
  const reserves = tousTarifs.filter((t) => t.code_acces_hash && egalTempsConstant(t.code_acces_hash, empreinteCode));
  if (reserves.length) return { tarifs: ouverts.concat(reserves) };
  if (ipHash) {
    const fenetre = iso(ajouterSecondes(maintenant, -15 * 60));
    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash = ? AND cree_le > ?').bind(`tc:${ipHash}`, fenetre).first();
    if (n >= MAX_ESSAIS_CODE_TARIF) return { limite: true };
    await env.DB.prepare('INSERT INTO tentatives (ip_hash, cree_le) VALUES (?,?)').bind(`tc:${ipHash}`, iso(maintenant)).run();
  }
  return { tarifs: ouverts };
}

/** Quantités déjà vendues ou en panier valide, par tarif (pour les quotas). */
export async function vendusParTarif(env, evenementId, maintenant) {
  const { results } = await env.DB.prepare(
    `SELECT l.tarif_id, SUM(l.quantite) AS n FROM lignes_commande l JOIN commandes c ON c.id = l.commande_id
     WHERE c.evenement_id = ? AND (c.statut = 'payee' OR (c.statut = 'en_attente' AND c.expire_le > ?)) GROUP BY l.tarif_id`,
  ).bind(evenementId, iso(maintenant)).all();
  return new Map(results.map((r) => [r.tarif_id, r.n]));
}
