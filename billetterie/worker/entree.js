// Contrôle à l'entrée : connexion par code d'équipe, scan (le serveur valide), liste pour le mode hors-ligne.

import {
  ajouterSecondes, heureBruxelles, hmacSha256, idAleatoire, iso, jetonAleatoire,
  reponseJson, sha256Hex, versHex,
} from './outils.js';
import { verifierQr } from './qr.js';
import { noter } from './journal.js';
import { empreinteIp, secretCode, secretQr } from './secrets.js';
import { HEURES_VALIDITE_JETON } from './rgpd.js';

export const LONGUEUR_CODE_MIN = 10;        // un code d'équipe fait au moins 10 caractères (une fois normalisé)
export const MAX_ECHECS = 5;                // essais par adresse (hachée) et par fenêtre
export const MAX_ECHECS_GLOBAL = 40;        // essais, toutes adresses confondues, par fenêtre (contre les attaques réparties)
export const FENETRE_ECHECS_MINUTES = 15;
export const HEURES_SCAN_PASSE_MAX = 12;    // l'heure d'un scan envoyé après coup ne peut pas remonter plus loin

/** Un code d'équipe se saisit en majuscules, sans espaces ni tirets. */
export function normaliserCode(code) {
  return String(code ?? '').toUpperCase().replace(/[\s-]/g, '');
}

/** Empreinte stockée en base : HMAC du code avec CODE_SECRET (le code n'est jamais stocké). */
export async function hacherCode(secret, code) {
  return versHex(await hmacSha256(secret, `code:${normaliserCode(code)}`));
}

// ---------- Connexion ----------
// L'essai est enregistré AVANT de vérifier le code (deux essais simultanés se voient donc l'un l'autre) ;
// il est retiré si le code est bon (une équipe de 6 téléphones sur le même wifi ne doit pas se bloquer).
// Un essai déjà refusé pour cause de limite n'est plus enregistré : un attaquant ne peut pas prolonger le blocage
// ni remplir la limite globale depuis une seule adresse.
export async function connexion(request, env, deps) {
  const maintenant = deps.maintenant();
  let corps;
  try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
  const ipHash = await empreinteIp(env, request);
  const depuis = iso(ajouterSecondes(maintenant, -FENETRE_ECHECS_MINUTES * 60));
  const trop = () => reponseJson({ erreur: 'Trop d\'essais. Patientez 15 minutes avant de réessayer.' }, 429);
  const compterIp = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash = ? AND cree_le > ?').bind(ipHash, depuis).first()).n;

  if (await compterIp() >= MAX_ECHECS) return trop();
  const ins = await env.DB.prepare('INSERT INTO tentatives (ip_hash, cree_le) VALUES (?,?)').bind(ipHash, iso(maintenant)).run();
  const tentativeId = ins.meta.last_row_id;
  const { n: total } = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE cree_le > ? AND ip_hash NOT LIKE \'adm:%\'').bind(depuis).first();
  if (await compterIp() > MAX_ECHECS || total > MAX_ECHECS_GLOBAL) return trop();

  const code = normaliserCode(corps?.code);
  const ligne = code.length >= LONGUEUR_CODE_MIN && code.length <= 64
    ? await env.DB.prepare('SELECT * FROM codes_equipe WHERE code_hash = ? AND actif = 1').bind(await hacherCode(secretCode(env), code)).first()
    : null;
  if (!ligne) {
    await noter(env, maintenant, 'alerte', 'code_equipe_refuse');
    return reponseJson({ erreur: 'Code incorrect.' }, 401);
  }
  await env.DB.prepare('DELETE FROM tentatives WHERE id = ?').bind(tentativeId).run();

  const evenement = await env.DB.prepare('SELECT id, nom FROM evenements WHERE id = ?').bind(ligne.evenement_id).first();
  const jeton = jetonAleatoire();
  const appareilId = idAleatoire();
  const nomAppareil = String(corps?.nom_appareil ?? 'Téléphone').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40) || 'Téléphone';
  const role = ligne.role === 'caisse' ? 'caisse' : 'scan';
  await env.DB.prepare('INSERT INTO appareils (id, evenement_id, nom, jeton_hash, cree_le, role, code_id) VALUES (?,?,?,?,?,?,?)')
    .bind(appareilId, ligne.evenement_id, nomAppareil, await sha256Hex(jeton), iso(maintenant), role, ligne.id).run();
  await noter(env, maintenant, 'info', 'appareil_connecte', null, appareilId);
  return reponseJson({ jeton, appareil_id: appareilId, evenement, role });
}

// ---------- Authentification d'un appareil ----------
// Le jeton expire à la date de l'événement + 12 h, et chaque appel vérifie qu'au moins un code d'équipe de
// l'événement est encore actif : désactiver le code coupe les appareils déjà connectés.
export async function authentifierAppareil(request, env, maintenant) {
  const en = request.headers.get('authorization') || '';
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(en);
  if (!m) return null;
  const a = await env.DB.prepare(
    `SELECT a.id, a.evenement_id, a.nom, a.role, e.debut_le FROM appareils a
       JOIN evenements e ON e.id = a.evenement_id
      WHERE a.jeton_hash = ? AND a.revoque_le IS NULL
        AND (
          (a.code_id IS NOT NULL AND EXISTS (SELECT 1 FROM codes_equipe c WHERE c.id = a.code_id AND c.actif = 1))
          OR (a.code_id IS NULL AND EXISTS (SELECT 1 FROM codes_equipe c WHERE c.evenement_id = a.evenement_id AND c.actif = 1))
        )`,
  ).bind(await sha256Hex(m[1])).first();
  if (!a) return null;
  const fin = new Date(a.debut_le).getTime() + HEURES_VALIDITE_JETON * 3600 * 1000;
  if (!(maintenant.getTime() < fin)) return null; // expiré (ou date illisible : par prudence, refusé)
  return { id: a.id, evenement_id: a.evenement_id, nom: a.nom, role: a.role === 'caisse' ? 'caisse' : 'scan' };
}

function horodatageClient(valeur, maintenant) {
  // Pour un scan rejoué après coup, on garde l'heure du téléphone si elle est plausible.
  const d = new Date(valeur);
  if (Number.isNaN(d.getTime())) return iso(maintenant);
  if (d.getTime() > maintenant.getTime() + 5 * 60 * 1000) return iso(maintenant);
  if (d.getTime() < maintenant.getTime() - HEURES_SCAN_PASSE_MAX * 3600 * 1000) return iso(maintenant);
  return iso(d);
}

// ---------- Scan ----------
export async function scan(request, env, deps) {
  const maintenant = deps.maintenant();
  const appareil = await authentifierAppareil(request, env, maintenant);
  if (!appareil) return reponseJson({ erreur: 'Appareil non autorisé.' }, 401);
  let corps;
  try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
  const uuid = corps?.uuid_client;
  if (typeof uuid !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(uuid)) return reponseJson({ erreur: 'Demande invalide.' }, 400);

  // Rejeu d'un scan déjà enregistré (file hors-ligne envoyée deux fois) : même réponse, rien de nouveau.
  // Le rejeu est lié à l'appareil : un identifiant de scan déjà utilisé par un AUTRE appareil est refusé
  // (sinon un appareil pourrait relire les informations d'un scan qui ne lui appartient pas).
  const ancien = await env.DB.prepare('SELECT billet_id, appareil_id, resultat FROM scans WHERE uuid_client = ?').bind(uuid).first();
  if (ancien) {
    if (ancien.appareil_id !== appareil.id) return reponseJson({ erreur: 'Demande invalide.' }, 409);
    return reponseJson({ ...(await decrireBillet(env, ancien.billet_id, appareil.evenement_id)), resultat: ancien.resultat, rejoue: true });
  }

  // Cas normal : QR signé. Cas de secours (recherche par nom) : l'appareil, déjà autorisé par le code d'équipe,
  // envoie directement l'identifiant du billet choisi dans la liste.
  // Le mode est enregistré (« qr » ou « manuel ») : le bilan des entrées manuelles par appareil sert à repérer les abus.
  const mode = typeof corps?.billet_id === 'string' ? 'manuel' : 'qr';
  const idBillet = mode === 'manuel'
    ? (/^[A-Za-z0-9_-]{22}$/.test(corps.billet_id) ? corps.billet_id : null)
    : await verifierQr(secretQr(env), corps?.qr);
  const instant = horodatageClient(corps?.scanne_le, maintenant);
  let resultat = 'invalide';
  let raison = 'qr';

  if (idBillet) {
    // SCAN ATOMIQUE : un seul UPDATE conditionnel. Si deux téléphones scannent en même temps,
    // un seul obtient changes = 1 ; l'autre voit « déjà utilisé ».
    const maj = await env.DB.prepare(
      `UPDATE billets SET utilise_le = ?, utilise_par = ?
       WHERE id = ? AND evenement_id = ? AND utilise_le IS NULL AND statut = 'valide'`,
    ).bind(instant, appareil.id, idBillet, appareil.evenement_id).run();
    if (maj.meta.changes === 1) {
      resultat = 'valide';
      raison = null;
    } else {
      const b = await env.DB.prepare('SELECT * FROM billets WHERE id = ?').bind(idBillet).first();
      if (!b) raison = 'inconnu';
      else if (b.evenement_id !== appareil.evenement_id) raison = 'autre_evenement';
      else if (b.utilise_le) { resultat = 'deja_utilise'; raison = null; }
      else raison = 'annule';
    }
  }

  await env.DB.prepare(
    'INSERT OR IGNORE INTO scans (billet_id, appareil_id, uuid_client, resultat, scanne_le, recu_le, mode) VALUES (?,?,?,?,?,?,?)',
  ).bind(idBillet, appareil.id, uuid, resultat, instant, iso(maintenant), mode).run();

  // On ne décrit (nom, tarif...) que les billets de l'événement de l'appareil : jamais ceux d'un autre événement.
  const infos = idBillet ? await decrireBillet(env, idBillet, appareil.evenement_id) : {};
  return reponseJson({ resultat, ...(raison ? { raison } : {}), ...infos });
}

async function decrireBillet(env, idBillet, evenementId) {
  if (!idBillet) return {};
  const b = await env.DB.prepare('SELECT nom, tarif_nom, cd_a_remettre, utilise_le FROM billets WHERE id = ? AND evenement_id = ?')
    .bind(idBillet, evenementId).first();
  if (!b) return {};
  return {
    nom: b.nom, tarif: b.tarif_nom, cd_a_remettre: b.cd_a_remettre,
    ...(b.utilise_le ? { utilise_a: heureBruxelles(b.utilise_le) } : {}),
  };
}

// ---------- Liste pour le cache hors-ligne ----------
export async function liste(request, env, deps) {
  const appareil = await authentifierAppareil(request, env, deps.maintenant());
  if (!appareil) return reponseJson({ erreur: 'Appareil non autorisé.' }, 401);
  const { results } = await env.DB.prepare(
    'SELECT id, nom, tarif_nom, cd_a_remettre, statut, utilise_le FROM billets WHERE evenement_id = ? ORDER BY nom',
  ).bind(appareil.evenement_id).all();
  return reponseJson({
    billets: results.map((b) => ({
      id: b.id, nom: b.nom, type: b.tarif_nom, cd: b.cd_a_remettre,
      etat: b.statut !== 'valide' ? b.statut : b.utilise_le ? 'utilise' : 'valide',
      ...(b.utilise_le ? { utilise_a: heureBruxelles(b.utilise_le) } : {}),
    })),
  });
}
