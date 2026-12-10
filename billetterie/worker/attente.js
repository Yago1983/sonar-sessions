// Liste d'attente : quand c'est complet, quelqu'un laisse son e-mail ; si des places se libèrent (paniers expirés,
// billets annulés), on le prévient UNE fois par mail avec le lien de la vente. Premier arrivé, premier prévenu.
// Aucun billet n'est réservé : la vente reste ouverte à tous (la jauge protège toujours).
import { construireMailMessage } from './mail.js';
import { noter } from './journal.js';
import { ajouterSecondes, iso, idAleatoire, venteOuverte } from './outils.js';
import { empreinteIp } from './secrets.js';

export const MAX_ATTENTE_PAR_EVENEMENT = 500;
export const MAX_PREVENUS_PAR_PASSAGE = 15;   // limite de requêtes d'un Worker : 1 mail + 1 mise à jour par personne
export const MAX_INSCRIPTIONS_PAR_IP = 5;     // par fenêtre de 15 minutes

/** Places vendables encore libres (jauge - invités réservés - commandes payées ou paniers valides). */
export async function placesLibres(env, evenement, maintenant) {
  const { n } = await env.DB.prepare(
    `SELECT COALESCE(SUM(places), 0) AS n FROM commandes
      WHERE evenement_id = ? AND invite = 0 AND (statut = 'payee' OR (statut = 'en_attente' AND expire_le > ?))`,
  ).bind(evenement.id, iso(maintenant)).first();
  return evenement.jauge - evenement.quota_invites - n;
}

export async function prevenirListeAttente(env, deps, evenementId) {
  const maintenant = deps.maintenant();
  const e = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(evenementId).first();
  if (!e || !venteOuverte(e, maintenant) || e.debut_le <= iso(maintenant)) return 0;
  const libres = await placesLibres(env, e, maintenant);
  if (libres < 1) return 0;
  const nombre = Math.min(libres * 2, MAX_PREVENUS_PAR_PASSAGE);   // un peu plus de monde que de places : tous ne viennent pas
  const { results } = await env.DB.prepare(
    'SELECT id, email FROM attente WHERE evenement_id = ? AND prevenu_le IS NULL ORDER BY cree_le, id LIMIT ?').bind(e.id, nombre).all();
  const url = `${(env.SITE_URL || '').replace(/\/$/, '')}/billetterie/vente.html?e=${encodeURIComponent(e.id)}&src=attente`;
  let envoyes = 0;
  for (const p of results) {
    // Réservation atomique avant l'envoi : jamais deux mails à la même personne.
    const pris = await env.DB.prepare('UPDATE attente SET prevenu_le = ? WHERE id = ? AND prevenu_le IS NULL').bind(iso(deps.maintenant()), p.id).run();
    if (pris.meta.changes !== 1) continue;
    try {
      await deps.mailer.envoyer({ to: p.email, ...construireMailMessage({
        sujet: `Des places se sont libérées - ${e.nom}`,
        texte: `Des places viennent de se libérer pour « ${e.nom} ».\n\nLes billets partent vite et sont attribués dans l'ordre des commandes : ${url}\n\nVous ne recevrez pas d'autre message de la liste d'attente.`,
        evenement: e, titre: 'Liste d\'attente' }) });
      envoyes++;
    } catch {
      await env.DB.prepare('UPDATE attente SET prevenu_le = NULL WHERE id = ?').bind(p.id).run();
      await noter(env, maintenant, 'erreur', 'attente_mail_echec', null, e.id);
      break;
    }
  }
  if (envoyes) await noter(env, maintenant, 'info', 'attente_prevenus', null, `${e.id} : ${envoyes}`);
  return envoyes;
}

const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Inscription publique à la liste d'attente (seulement quand l'événement est complet). Réponse identique que l'adresse soit déjà inscrite ou non. */
export async function inscrireAttente(env, deps, corps, request) {
  const maintenant = deps.maintenant();
  const email = String(corps && corps.email || '').replace(/[\u0000-\u001f]/g, ' ').trim().toLowerCase().slice(0, 200);
  const evenementId = String(corps && corps.evenement_id || '');
  if (!REGEX_EMAIL.test(email) || !/^[A-Za-z0-9_-]{1,64}$/.test(evenementId)) return { statut: 400, corps: { erreur: 'Adresse e-mail invalide.' } };
  const e = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(evenementId).first();
  if (!e || !venteOuverte(e, maintenant) || e.debut_le <= iso(maintenant)) return { statut: 409, corps: { erreur: 'La liste d\'attente n\'est pas ouverte pour cet événement.' } };
  if ((await placesLibres(env, e, maintenant)) >= 1) return { statut: 409, corps: { erreur: 'Il reste des places : vous pouvez acheter directement.' } };
  const ipHash = `at:${await empreinteIp(env, request)}`;
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash = ? AND cree_le > ?').bind(ipHash, iso(ajouterSecondes(maintenant, -15 * 60))).first();
  if (n >= MAX_INSCRIPTIONS_PAR_IP) return { statut: 429, corps: { erreur: 'Trop de demandes. Réessayez dans quelques minutes.' } };
  await env.DB.prepare('INSERT INTO tentatives (ip_hash, cree_le) VALUES (?,?)').bind(ipHash, iso(maintenant)).run();
  const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM attente WHERE evenement_id = ?').bind(e.id).first()).n;
  if (total >= MAX_ATTENTE_PAR_EVENEMENT) return { statut: 409, corps: { erreur: 'La liste d\'attente est pleine.' } };
  await env.DB.prepare('INSERT OR IGNORE INTO attente (id, evenement_id, email, cree_le) VALUES (?,?,?,?)').bind(idAleatoire(), e.id, email, iso(maintenant)).run();
  return { statut: 200, corps: { ok: true } };
}
