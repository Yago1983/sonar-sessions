// Alertes : sortent de la base D1 par un e-mail récapitulatif à l'organisateur.
// L'adresse vient de la variable ALERTE_EMAIL (jamais écrite dans le dépôt).
// Le mail ne contient AUCUNE donnée personnelle : seulement des identifiants de commande, des codes et des dates.
// Une alerte est marquée « envoyée » (journal.alerte_envoyee_le) seulement si le mail est bien parti ;
// sinon elle sera reprise au prochain passage de la tâche planifiée.

import { echapperHtml } from './mail.js';
import { ALERTES_PAR_MAIL } from './journal.js';
import { iso } from './outils.js';

export const MAX_ALERTES_PAR_MAIL = 50;

export async function envoyerAlertes(env, deps) {
  const adresse = String(env.ALERTE_EMAIL || '').trim();
  if (!adresse) return { envoyees: 0, raison: 'ALERTE_EMAIL non configuree' };

  const noms = Object.keys(ALERTES_PAR_MAIL);
  const { results } = await env.DB.prepare(
    `SELECT id, quand, evenement, commande_id, detail FROM journal
     WHERE alerte_envoyee_le IS NULL AND niveau = 'alerte' AND evenement IN (${noms.map(() => '?').join(',')})
     ORDER BY id LIMIT ?`,
  ).bind(...noms, MAX_ALERTES_PAR_MAIL).all();
  if (results.length === 0) return { envoyees: 0 };

  const lignes = results.map((a) => {
    const base = `#${a.id} | ${a.quand} | ${a.evenement}${a.commande_id ? ` | ${['seuil_80', 'evenement_complet', 'rappel_partiel', 'merci_partiel'].includes(a.evenement) ? 'événement' : 'commande'} ${a.commande_id}` : ''}${a.detail ? ` | ${a.detail}` : ''}`;
    return { base, conseil: ALERTES_PAR_MAIL[a.evenement] };
  });
  const sujet = `Billetterie Sonar Sessions : ${results.length} alerte${results.length > 1 ? 's' : ''} à traiter`;
  const texte = [
    'Bonjour,',
    '',
    `${results.length} alerte${results.length > 1 ? 's' : ''} de la billetterie à traiter. Les identifiants de commande se retrouvent dans le tableau de bord Stripe et dans la base (aucun nom ni e-mail dans ce message).`,
    '',
    ...lignes.flatMap((l) => [l.base, `   -> ${l.conseil}`, '']),
    'Ce message est automatique.',
  ].join('\n');
  const html = `<p>Bonjour,</p><p>${results.length} alerte${results.length > 1 ? 's' : ''} de la billetterie à traiter (aucun nom ni e-mail dans ce message).</p>
<ul>${lignes.map((l) => `<li><code>${echapperHtml(l.base)}</code><br>${echapperHtml(l.conseil)}</li>`).join('')}</ul>
<p>Ce message est automatique.</p>`;

  try {
    await deps.mailer.envoyer({ to: adresse, sujet, texte, html });
  } catch {
    return { envoyees: 0, raison: 'envoi_echoue' }; // on réessaiera au prochain passage
  }
  const t = iso(deps.maintenant());
  await env.DB.prepare(
    `UPDATE journal SET alerte_envoyee_le = ? WHERE alerte_envoyee_le IS NULL AND id IN (${results.map(() => '?').join(',')})`,
  ).bind(t, ...results.map((a) => a.id)).run();
  return { envoyees: results.length };
}
