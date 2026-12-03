// Contrôle à l'entrée : connexion par code d'équipe, scan (le serveur valide), liste pour le mode hors-ligne.

import {
  ajouterSecondes, heureBruxelles, hmacSha256, idAleatoire, iso, jetonAleatoire,
  reponseJson, sha256Hex, versHex,
} from './outils.js';
import { verifierQr } from './qr.js';
import { noter } from './journal.js';

export const MAX_ECHECS = 5;
export const FENETRE_ECHECS_MINUTES = 15;

/** Un code d'équipe se saisit en majuscules, sans espaces ni tirets. */
export function normaliserCode(code) {
  return String(code ?? '').toUpperCase().replace(/[\s-]/g, '');
}

/** Empreinte stockée en base : HMAC du code avec le secret du Worker (le code n'est jamais stocké). */
export async function hacherCode(secret, code) {
  return versHex(await hmacSha256(secret, `code:${normaliserCode(code)}`));
}

async function hacherIp(secret, request) {
  const ip = request.headers.get('cf-connecting-ip') || 'inconnue';
  return versHex(await hmacSha256(secret, `ip:${ip}`));
}

// ---------- Connexion ----------
export async function connexion(request, env, deps) {
  const maintenant = deps.maintenant();
  let corps;
  try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
  const ipHash = await hacherIp(env.QR_SECRET, request);
  const depuis = iso(ajouterSecondes(maintenant, -FENETRE_ECHECS_MINUTES * 60));

  // Limite : 5 échecs par 15 minutes et par adresse. Au-delà, même le bon code est refusé un moment.
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash = ? AND cree_le > ?').bind(ipHash, depuis).first();
  if (n >= MAX_ECHECS) {
    return reponseJson({ erreur: 'Trop d\'essais. Patientez 15 minutes avant de réessayer.' }, 429);
  }

  const code = normaliserCode(corps?.code);
  const ligne = code.length >= 4 && code.length <= 64
    ? await env.DB.prepare('SELECT * FROM codes_equipe WHERE code_hash = ? AND actif = 1').bind(await hacherCode(env.QR_SECRET, code)).first()
    : null;
  if (!ligne) {
    await env.DB.prepare('INSERT INTO tentatives (ip_hash, cree_le) VALUES (?,?)').bind(ipHash, iso(maintenant)).run();
    await noter(env, maintenant, 'alerte', 'code_equipe_refuse');
    return reponseJson({ erreur: 'Code incorrect.' }, 401);
  }

  const evenement = await env.DB.prepare('SELECT id, nom FROM evenements WHERE id = ?').bind(ligne.evenement_id).first();
  const jeton = jetonAleatoire();
  const appareilId = idAleatoire();
  const nomAppareil = String(corps?.nom_appareil ?? 'Téléphone').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40) || 'Téléphone';
  await env.DB.prepare('INSERT INTO appareils (id, evenement_id, nom, jeton_hash, cree_le) VALUES (?,?,?,?,?)')
    .bind(appareilId, ligne.evenement_id, nomAppareil, await sha256Hex(jeton), iso(maintenant)).run();
  await noter(env, maintenant, 'info', 'appareil_connecte', null, appareilId);
  return reponseJson({ jeton, appareil_id: appareilId, evenement });
}

// ---------- Authentification d'un appareil ----------
export async function authentifierAppareil(request, env) {
  const en = request.headers.get('authorization') || '';
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(en);
  if (!m) return null;
  return env.DB.prepare(
    'SELECT id, evenement_id, nom FROM appareils WHERE jeton_hash = ? AND revoque_le IS NULL',
  ).bind(await sha256Hex(m[1])).first();
}

function horodatageClient(valeur, maintenant) {
  // Pour un scan rejoué après coup, on garde l'heure du téléphone si elle est plausible.
  const d = new Date(valeur);
  if (Number.isNaN(d.getTime())) return iso(maintenant);
  if (d.getTime() > maintenant.getTime() + 5 * 60 * 1000) return iso(maintenant);
  if (d.getTime() < maintenant.getTime() - 48 * 3600 * 1000) return iso(maintenant);
  return iso(d);
}

// ---------- Scan ----------
export async function scan(request, env, deps) {
  const appareil = await authentifierAppareil(request, env);
  if (!appareil) return reponseJson({ erreur: 'Appareil non autorisé.' }, 401);
  const maintenant = deps.maintenant();
  let corps;
  try { corps = await request.json(); } catch { return reponseJson({ erreur: 'Demande invalide.' }, 400); }
  const uuid = corps?.uuid_client;
  if (typeof uuid !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(uuid)) return reponseJson({ erreur: 'Demande invalide.' }, 400);

  // Rejeu d'un scan déjà enregistré (file hors-ligne envoyée deux fois) : même réponse, rien de nouveau.
  const ancien = await env.DB.prepare('SELECT billet_id, resultat FROM scans WHERE uuid_client = ?').bind(uuid).first();
  if (ancien) return reponseJson({ ...(await decrireBillet(env, ancien.billet_id)), resultat: ancien.resultat, rejoue: true });

  // Cas normal : QR signé. Cas de secours (recherche par nom) : l'appareil, déjà autorisé par le code d'équipe,
  // envoie directement l'identifiant du billet choisi dans la liste.
  const idBillet = typeof corps?.billet_id === 'string'
    ? (/^[A-Za-z0-9_-]{22}$/.test(corps.billet_id) ? corps.billet_id : null)
    : await verifierQr(env.QR_SECRET, corps?.qr);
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
    'INSERT OR IGNORE INTO scans (billet_id, appareil_id, uuid_client, resultat, scanne_le, recu_le) VALUES (?,?,?,?,?,?)',
  ).bind(idBillet, appareil.id, uuid, resultat, instant, iso(maintenant)).run();

  const infos = idBillet ? await decrireBillet(env, idBillet) : {};
  return reponseJson({ resultat, ...(raison ? { raison } : {}), ...infos });
}

async function decrireBillet(env, idBillet) {
  if (!idBillet) return {};
  const b = await env.DB.prepare('SELECT nom, tarif_nom, cd_a_remettre, utilise_le FROM billets WHERE id = ?').bind(idBillet).first();
  if (!b) return {};
  return {
    nom: b.nom, tarif: b.tarif_nom, cd_a_remettre: b.cd_a_remettre,
    ...(b.utilise_le ? { utilise_a: heureBruxelles(b.utilise_le) } : {}),
  };
}

// ---------- Liste pour le cache hors-ligne ----------
export async function liste(request, env) {
  const appareil = await authentifierAppareil(request, env);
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
