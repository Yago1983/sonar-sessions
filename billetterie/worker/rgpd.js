// RGPD : durées de conservation des données personnelles (modifiables ici, en un seul endroit).
//  - Nom et e-mail des commandes et des billets : anonymisés 6 mois après la date de l'événement.
//    On GARDE les montants, les lignes, la TVA et les identifiants Stripe (obligations comptables).
//  - Appareils d'entrée : effacés quand leur jeton a expiré (événement + 12 h) depuis plus de 7 jours
//    (le délai permet encore le bilan des entrées par appareil juste après la soirée).
//  - Scans : effacés 6 mois après l'événement.
//  - Empreinte d'adresse IP des commandes : effacée en même temps que le nom et l'e-mail.
// Cette tâche est lancée par la tâche planifiée ; elle peut être relancée sans danger (idempotente).

import { iso } from './outils.js';

export const MOIS_AVANT_ANONYMISATION = 6;
export const MOIS_CONSERVATION_SCANS = 6;
export const JOURS_AVANT_EFFACEMENT_APPAREILS = 7;
export const HEURES_VALIDITE_JETON = 12; // jeton d'appareil valable jusqu'à la date de l'événement + 12 h
export const TEXTE_ANONYME = '[anonymise]';
export const EMAIL_ANONYME = 'anonymise@anonymise.invalid';

function moinsMois(date, mois) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() - mois);
  return d;
}

export async function nettoyerDonneesPersonnelles(env, maintenant) {
  const limiteAnonymisation = iso(moinsMois(maintenant, MOIS_AVANT_ANONYMISATION));
  const limiteScans = iso(moinsMois(maintenant, MOIS_CONSERVATION_SCANS));
  // Un jeton expire à debut_le + 12 h ; on efface l'appareil JOURS_AVANT_EFFACEMENT_APPAREILS jours plus tard.
  const limiteAppareils = iso(new Date(maintenant.getTime()
    - (HEURES_VALIDITE_JETON * 3600 + JOURS_AVANT_EFFACEMENT_APPAREILS * 86400) * 1000));

  const commandes = await env.DB.prepare(
    `UPDATE commandes SET nom = ?, email = ?, ip_hash = NULL, remarque = NULL, source = NULL
     WHERE evenement_id IN (SELECT id FROM evenements WHERE debut_le < ?)
       AND (nom <> ? OR email <> ? OR ip_hash IS NOT NULL OR remarque IS NOT NULL)`,
  ).bind(TEXTE_ANONYME, EMAIL_ANONYME, limiteAnonymisation, TEXTE_ANONYME, EMAIL_ANONYME).run();
  const billets = await env.DB.prepare(
    `UPDATE billets SET nom = ?
     WHERE evenement_id IN (SELECT id FROM evenements WHERE debut_le < ?) AND nom <> ?`,
  ).bind(TEXTE_ANONYME, limiteAnonymisation, TEXTE_ANONYME).run();
  const appareils = await env.DB.prepare(
    'DELETE FROM appareils WHERE evenement_id IN (SELECT id FROM evenements WHERE debut_le < ?)',
  ).bind(limiteAppareils).run();
  await env.DB.prepare('DELETE FROM attente WHERE evenement_id IN (SELECT id FROM evenements WHERE debut_le < ?)').bind(limiteAnonymisation).run();
  const scans = await env.DB.prepare('DELETE FROM scans WHERE recu_le < ?').bind(limiteScans).run();
  return {
    commandes: commandes.meta.changes, billets: billets.meta.changes,
    appareils: appareils.meta.changes, scans: scans.meta.changes,
  };
}
