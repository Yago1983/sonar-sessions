// Communication automatique (tâche planifiée) : liste d'attente, rappel la veille, remerciement le lendemain, alertes de seuil.
// Rappel et remerciement sont désactivés par défaut : l'organisateur les active événement par événement depuis l'admin.
// Chaque envoi est réservé AVANT d'être fait (une seule exécution même si deux passages se chevauchent).
import { construireMailMessage } from './mail.js';
import { noter, noterUneFois } from './journal.js';
import { prevenirListeAttente, placesLibres } from './attente.js';
import { ajouterSecondes, iso, venteOuverte } from './outils.js';

export const HEURES_RAPPEL_AVANT = 24;          // le rappel part dans les 24 h qui précèdent l'événement
export const HEURES_MERCI_APRES = 14;           // le remerciement part le lendemain matin (événement + 14 h)
export const HEURES_MERCI_MAX_APRES = 72;       // au-delà de 3 jours, on ne remercie plus
export const MAX_DESTINATAIRES_AUTO = 300;      // 3 lots Resend de 100
export const SEUIL_ALERTE_POURCENT = 80;

const dateLongue = (isoDate) => {
  const d = new Date(isoDate);
  const f = new Intl.DateTimeFormat('fr-BE', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Brussels' }).format(d);
  return f;
};

/** Une ligne par adresse : { email, nom, billets: [id...] } (billets valables ; seulement ceux entrés si `seulementEntres`). */
async function destinataires(env, evenementId, seulementEntres) {
  const { results } = await env.DB.prepare(
    `SELECT lower(c.email) AS email, c.nom AS nom, b.id AS billet FROM billets b JOIN commandes c ON c.id = b.commande_id
      WHERE b.evenement_id = ? AND b.statut = 'valide' AND c.statut = 'payee' AND c.email != ''
        ${seulementEntres ? 'AND b.utilise_le IS NOT NULL' : ''}
      ORDER BY lower(c.email), b.rang`).bind(evenementId).all();
  const par = new Map();
  for (const r of results) {
    if (!par.has(r.email)) par.set(r.email, { email: r.email, nom: r.nom, billets: [] });
    par.get(r.email).billets.push(r.billet);
  }
  return [...par.values()];
}

/** Envoie par lots ; renvoie le nombre de messages partis (même si un lot échoue en cours de route). */
async function envoyerParLots(deps, messages) {
  let partis = 0;
  for (let i = 0; i < messages.length; i += 100) {
    const lot = messages.slice(i, i + 100);
    try { await deps.mailer.envoyerLot(lot); partis += lot.length; } catch { return { partis, echec: true }; }
  }
  return { partis, echec: false };
}

async function envoiAutomatique(env, deps, evenement, { colonne, cle, destinatairesListe, fabriquer }) {
  const maintenant = deps.maintenant();
  // Réservation atomique : le premier passage qui pose la date est le seul à envoyer.
  const pris = await env.DB.prepare(`UPDATE evenements SET ${colonne} = ? WHERE id = ? AND ${colonne} IS NULL`).bind(iso(maintenant), evenement.id).run();
  if (pris.meta.changes !== 1) return;
  const liste = destinatairesListe.slice(0, MAX_DESTINATAIRES_AUTO);
  const { partis, echec } = await envoyerParLots(deps, liste.map((d) => ({ to: d.email, ...fabriquer(d) })));
  if (echec && partis === 0) {
    await env.DB.prepare(`UPDATE evenements SET ${colonne} = NULL WHERE id = ?`).bind(evenement.id).run();   // rien n'est parti : on réessaiera
    await noter(env, maintenant, 'erreur', `${cle}_echec`, null, evenement.id);
    return;
  }
  if (echec || destinatairesListe.length > liste.length) {
    await noterUneFois(env, maintenant, 'alerte', `${cle}_partiel`, evenement.id, `${evenement.id} : ${partis} envoyé(s) sur ${destinatairesListe.length}`);
  }
  await noter(env, maintenant, 'info', `${cle}_envoye`, null, `${evenement.id} : ${partis}`);
}

export async function tacheCommunication(env, deps) {
  const maintenant = deps.maintenant();
  const t = iso(maintenant);
  const urlBase = (env.SITE_URL || '').replace(/\/$/, '');
  try {
    await env.DB.prepare("INSERT INTO etat (cle, valeur) VALUES ('cron_dernier', ?) ON CONFLICT (cle) DO UPDATE SET valeur = excluded.valeur").bind(t).run();
  } catch { /* le repère ne doit jamais bloquer la tâche */ }

  // Événements concernés : à venir ou terminés depuis moins de 4 jours (5 au plus par passage : budget de requêtes d'un Worker gratuit).
  const { results: evenements } = await env.DB.prepare(
    'SELECT * FROM evenements WHERE debut_le > ? ORDER BY debut_le LIMIT 5').bind(iso(ajouterSecondes(maintenant, -4 * 24 * 3600))).all();

  for (const e of evenements) {
    // 1. Liste d'attente (seulement s'il y a des inscrits non prévenus)
    const att = await env.DB.prepare('SELECT COUNT(*) AS n FROM attente WHERE evenement_id = ? AND prevenu_le IS NULL').bind(e.id).first();
    if (att.n > 0) await prevenirListeAttente(env, deps, e.id);

    // 2. Rappel la veille
    if (e.rappel_actif && !e.rappel_envoye_le && e.debut_le > t && e.debut_le <= iso(ajouterSecondes(maintenant, HEURES_RAPPEL_AVANT * 3600))) {
      const liste = await destinataires(env, e.id, false);
      await envoiAutomatique(env, deps, e, {
        colonne: 'rappel_envoye_le', cle: 'rappel', destinatairesListe: liste,
        fabriquer: (d) => construireMailMessage({
          sujet: `Demain : ${e.nom}`, evenement: e, nom: d.nom, titre: 'Rappel',
          texte: `Rappel : « ${e.nom} » a lieu ${dateLongue(e.debut_le)}${e.lieu ? ` (${e.lieu})` : ''}.\n\nPensez à votre billet (téléphone ou imprimé) :\n${d.billets.map((b) => `${urlBase}/billet/?b=${encodeURIComponent(b)}`).join('\n')}\n\nÀ demain !`,
        }),
      });
    }

    // 3. Remerciement le lendemain (seulement ceux dont le billet a été scanné)
    const debutMs = new Date(e.debut_le).getTime();
    if (e.merci_actif && !e.merci_envoye_le && maintenant.getTime() >= debutMs + HEURES_MERCI_APRES * 3600 * 1000
      && maintenant.getTime() <= debutMs + HEURES_MERCI_MAX_APRES * 3600 * 1000) {
      const liste = await destinataires(env, e.id, true);
      await envoiAutomatique(env, deps, e, {
        colonne: 'merci_envoye_le', cle: 'merci', destinatairesListe: liste,
        fabriquer: (d) => construireMailMessage({
          sujet: `Merci d'être venu - ${e.nom}`, evenement: e, nom: d.nom, titre: 'Merci',
          texte: `Merci d'avoir été des nôtres à « ${e.nom} ». Votre présence fait vivre ces soirées.\n\nNous espérons vous revoir très bientôt : toutes les prochaines dates sont sur sonarartists.be.`,
        }),
      });
    }

    // 4. Alertes de seuil (une seule fois par événement et par seuil, avec e-mail à l'organisateur)
    if (venteOuverte(e, maintenant) && e.debut_le > t) {
      const vendables = e.jauge - e.quota_invites;
      if (vendables > 0) {
        const libres = await placesLibres(env, e, maintenant);
        const occupees = vendables - libres;
        if (libres <= 0) await noterUneFois(env, maintenant, 'alerte', 'evenement_complet', e.id, `${e.id} : complet`);
        else if (occupees * 100 >= SEUIL_ALERTE_POURCENT * vendables) await noterUneFois(env, maintenant, 'alerte', 'seuil_80', e.id, `${e.id} : ${occupees} sur ${vendables}`);
      }
    }
  }
}
