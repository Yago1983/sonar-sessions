// Administration de la billetterie (page /admin/). Tout est protégé par ADMIN_TOKEN :
//  - si ADMIN_TOKEN n'est pas posé (ou fait moins de 32 caractères), ces routes répondent « Introuvable » comme si elles n'existaient pas ;
//  - comparaison à temps constant ; 5 mauvais essais par adresse (hachée) et par 15 minutes, puis blocage ;
//  - le jeton n'est jamais stocké ni écrit dans le journal.
// Les actions sont simples et réversibles : jamais de suppression, jamais de remboursement (Stripe reste à la main).

import { ajouterSecondes, egalTempsConstant, idAleatoire, iso, reponseJson, versHex, hmacSha256 } from './outils.js';
import { genererCode } from './admin.js';
import { hacherCode } from './entree.js';
import { pilotagePlus } from './pilotage-plus.js';
import { secretCode, secretIp } from './secrets.js';
import { noter } from './journal.js';
import { chargerCommande, finaliser } from './finaliser.js';
import { REQUETE_EXPORT_EVENEMENT, lignesVersCsv } from './export.js';

export const LONGUEUR_ADMIN_MIN = 32;
export const MAX_ECHECS_ADMIN = 5;
export const MAX_ECHECS_ADMIN_GLOBAL = 60;
export const FENETRE_ADMIN_MINUTES = 15;
const REGEX_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REGEX_EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

/** Renvoie null si l'accès est accordé, sinon la réponse à renvoyer. */
async function controlerAcces(request, env, deps) {
  const attendu = env.ADMIN_TOKEN;
  if (typeof attendu !== 'string' || attendu.length < LONGUEUR_ADMIN_MIN) return reponseJson({ erreur: 'Introuvable.' }, 404);
  const maintenant = deps.maintenant();
  const ip = request.headers.get('cf-connecting-ip') || 'inconnue';
  const empreinte = `adm:${versHex(await hmacSha256(secretIp(env), `admin:${ip}`))}`;
  const depuis = iso(ajouterSecondes(maintenant, -FENETRE_ADMIN_MINUTES * 60));
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash = ? AND cree_le > ?').bind(empreinte, depuis).first();
  const { n: global } = await env.DB.prepare("SELECT COUNT(*) AS n FROM tentatives WHERE ip_hash LIKE 'adm:%' AND cree_le > ?").bind(depuis).first();
  if (n >= MAX_ECHECS_ADMIN || global >= MAX_ECHECS_ADMIN_GLOBAL) return reponseJson({ erreur: 'Trop d\'essais. Patientez 15 minutes.' }, 429);
  const m = /^Bearer (.{1,200})$/.exec(request.headers.get('authorization') || '');
  if (m && egalTempsConstant(m[1], attendu)) return null;
  await env.DB.prepare('INSERT INTO tentatives (ip_hash, cree_le) VALUES (?,?)').bind(empreinte, iso(maintenant)).run();
  if (n === 0) await noter(env, maintenant, 'alerte', 'admin_refuse'); // une seule trace par adresse et par fenêtre
  return reponseJson({ erreur: 'Accès refusé.' }, 401);
}

async function corpsJson(request) {
  try { const c = await request.json(); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}
const texte = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

/** Statistiques de tous les événements (ou d'un seul) en 4 requêtes, quel que soit leur nombre (limite de requêtes d'un Worker gratuit). */
async function statistiques(env, maintenant, evenementId = null) {
  const filtre = evenementId ? ' AND evenement_id = ?' : '';
  const lier = (st) => (evenementId ? st.bind(evenementId) : st);
  const lierAvec = (st, ...a) => (evenementId ? st.bind(...a, evenementId) : st.bind(...a));
  const vendus = await lier(env.DB.prepare(
    `SELECT evenement_id, COALESCE(SUM(CASE WHEN canal = 'en_ligne' THEN places END), 0) AS en_ligne,
            COALESCE(SUM(CASE WHEN canal = 'porte' AND invite = 0 THEN places END), 0) AS porte,
            COALESCE(SUM(CASE WHEN invite = 1 THEN places END), 0) AS invites,
            COALESCE(SUM(total_centimes), 0) AS total_centimes, COUNT(*) AS commandes
       FROM commandes WHERE statut = 'payee'${filtre} GROUP BY evenement_id`)).all();
  const entres = await lier(env.DB.prepare(
    `SELECT evenement_id, COUNT(*) AS n FROM billets WHERE statut = 'valide' AND utilise_le IS NOT NULL${filtre} GROUP BY evenement_id`)).all();
  const attente = await lierAvec(env.DB.prepare(
    `SELECT evenement_id, COALESCE(SUM(places), 0) AS n FROM commandes WHERE statut = 'en_attente' AND expire_le > ?${filtre} GROUP BY evenement_id`), iso(maintenant)).all();
  const rembourser = await lier(env.DB.prepare(
    `SELECT evenement_id, COUNT(*) AS n FROM commandes WHERE statut = 'a_rembourser'${filtre} GROUP BY evenement_id`)).all();
  const par = (res) => new Map(res.results.map((x) => [x.evenement_id, x]));
  const V = par(vendus); const E = par(entres); const A = par(attente); const R = par(rembourser);
  return (id) => {
    const v = V.get(id);
    return {
      vendus_en_ligne: v ? v.en_ligne : 0, vendus_porte: v ? v.porte : 0, invites: v ? v.invites : 0, commandes_payees: v ? v.commandes : 0,
      chiffre_centimes: v ? v.total_centimes : 0, en_cours_de_paiement: A.get(id)?.n ?? 0, entres: E.get(id)?.n ?? 0, a_rembourser: R.get(id)?.n ?? 0,
    };
  };
}

export async function pilotage(request, env, deps, chemin) {
  const refus = await controlerAcces(request, env, deps);
  if (refus) return refus;
  const m = request.method;
  const maintenant = deps.maintenant();
  let r;

  const plus = await pilotagePlus(request, env, deps, chemin);
  if (plus) return plus;

  if (m === 'GET' && chemin === '/api/admin/evenements') {
    const { results } = await env.DB.prepare('SELECT id, nom, debut_le, lieu, jauge, quota_invites, vente_ouverte FROM evenements ORDER BY debut_le DESC LIMIT 50').all();
    const stats = await statistiques(env, maintenant);
    return reponseJson({ evenements: results.map((e) => ({ ...e, vente_ouverte: !!e.vente_ouverte, stats: stats(e.id) })) });
  }

  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT * FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((x) => x.results);
    return reponseJson({
      evenement: { ...e, vente_ouverte: !!e.vente_ouverte },
      stats: (await statistiques(env, maintenant, e.id))(e.id),
      tarifs: await q('SELECT id, nom, type, prix_centimes, taux_tva_bp, actif, quota, (code_acces_hash IS NOT NULL) AS reserve FROM tarifs WHERE evenement_id = ? ORDER BY prix_centimes', e.id),
      codes: await q('SELECT id, role, actif, cree_le FROM codes_equipe WHERE evenement_id = ? ORDER BY cree_le DESC', e.id),
      appareils: await q('SELECT id, nom, role, cree_le, revoque_le FROM appareils WHERE evenement_id = ? ORDER BY cree_le DESC LIMIT 50', e.id),
      commandes: await q(
        `SELECT id, statut, nom, email, places, total_centimes, canal, invite, remarque, source, cree_le, finalisee_le, mail_envoye_le, mail_essais
           FROM commandes WHERE evenement_id = ? AND statut != 'expiree' ORDER BY cree_le DESC LIMIT 60`, e.id),
    });
  }

  // Export comptable CSV d'un événement (mêmes colonnes que le script d'export : sans nom ni e-mail).
  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/export$/.exec(chemin))) {
    const { results } = await env.DB.prepare(REQUETE_EXPORT_EVENEMENT).bind(r[1]).all();
    return new Response(lignesVersCsv(results), { status: 200, headers: {
      'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="ventes-${r[1]}.csv"` } });
  }

  // Liste de secours (à imprimer) : tous les billets valides de l'événement, par ordre alphabétique.
  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/liste$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT nom, debut_le, lieu FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const { results } = await env.DB.prepare(
      `SELECT b.id, b.nom, b.tarif_nom, b.cd_a_remettre, b.utilise_le FROM billets b
         WHERE b.evenement_id = ? AND b.statut = 'valide' ORDER BY b.nom COLLATE NOCASE, b.rang`).bind(r[1]).all();
    return reponseJson({ evenement: e, imprime_le: iso(maintenant), billets: results.map((b) => ({
      ref: b.id.slice(0, 6), nom: b.nom, tarif: b.tarif_nom, cd: b.cd_a_remettre, deja_entre: !!b.utilise_le })) });
  }

  if (m !== 'POST') return reponseJson({ erreur: 'Introuvable.' }, 404);
  const corps = await corpsJson(request);

  // Créer un événement (vente fermée au départ).
  if (chemin === '/api/admin/evenement') {
    const id = String(corps.id ?? '');
    const debut = new Date(corps.debut_le);
    const jauge = Number(corps.jauge); const quota = Number(corps.quota_invites ?? 0);
    const nom = texte(corps.nom, 120);
    if (!REGEX_ID.test(id) || !nom || Number.isNaN(debut.getTime()) || !Number.isInteger(jauge) || jauge < 1 || jauge > 5000
      || !Number.isInteger(quota) || quota < 0 || quota > jauge) return reponseJson({ erreur: 'Informations invalides.' }, 400);
    const existe = await env.DB.prepare('SELECT 1 AS x FROM evenements WHERE id = ?').bind(id).first();
    if (existe) return reponseJson({ erreur: 'Cet identifiant existe déjà.' }, 409);
    await env.DB.prepare('INSERT INTO evenements (id, nom, debut_le, lieu, jauge, quota_invites, vente_ouverte, cree_le) VALUES (?,?,?,?,?,?,0,?)')
      .bind(id, nom, debut.toISOString(), texte(corps.lieu, 160) || null, jauge, quota, iso(maintenant)).run();
    await noter(env, maintenant, 'info', 'admin_evenement_cree', null, id);
    return reponseJson({ id });
  }

  // Créer un tarif.
  if (chemin === '/api/admin/tarif') {
    const type = corps.type;
    const prix = Number(corps.prix_centimes); const tva = Number(corps.taux_tva_bp);
    const nom = texte(corps.nom, 80);
    const id = String(corps.id ?? '');
    if (!REGEX_ID.test(id) || !REGEX_ID.test(String(corps.evenement ?? '')) || !nom || !['billet', 'cd', 'don'].includes(type)
      || !Number.isInteger(prix) || prix < 0 || prix > 100000 || ![0, 600, 1200, 2100].includes(tva)
      || (type !== 'don' && prix === 0)) return reponseJson({ erreur: 'Informations invalides.' }, 400);
    const e = await env.DB.prepare('SELECT 1 AS x FROM evenements WHERE id = ?').bind(corps.evenement).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    if (await env.DB.prepare('SELECT 1 AS x FROM tarifs WHERE id = ?').bind(id).first()) return reponseJson({ erreur: 'Cet identifiant existe déjà.' }, 409);
    await env.DB.prepare('INSERT INTO tarifs (id, evenement_id, nom, type, prix_centimes, taux_tva_bp, actif) VALUES (?,?,?,?,?,?,1)')
      .bind(id, corps.evenement, nom, type, type === 'don' ? 0 : prix, tva).run();
    await noter(env, maintenant, 'info', 'admin_tarif_cree', null, id);
    return reponseJson({ id });
  }

  if ((r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/vente$/.exec(chemin))) {
    const res = await env.DB.prepare('UPDATE evenements SET vente_ouverte = ? WHERE id = ?').bind(corps.ouverte === true ? 1 : 0, r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    await noter(env, maintenant, 'info', corps.ouverte === true ? 'admin_vente_ouverte' : 'admin_vente_fermee', null, r[1]);
    return reponseJson({ ok: true });
  }

  if ((r = /^\/api\/admin\/tarif\/([A-Za-z0-9_-]{1,64})\/actif$/.exec(chemin))) {
    if (corps.actif === true) {
      const t = await env.DB.prepare('SELECT nom, prix_centimes FROM tarifs WHERE id = ?').bind(r[1]).first();
      if (t && t.nom === 'Invitation' && t.prix_centimes === 0) return reponseJson({ erreur: 'Le tarif Invitation ne se vend jamais au public.' }, 409);
    }
    const res = await env.DB.prepare('UPDATE tarifs SET actif = ? WHERE id = ?').bind(corps.actif === true ? 1 : 0, r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Tarif introuvable.' }, 404);
    await noter(env, maintenant, 'info', corps.actif === true ? 'admin_tarif_remis' : 'admin_tarif_retire', null, r[1]);
    return reponseJson({ ok: true });
  }

  // Nouveau code d'équipe : le code est montré UNE seule fois dans cette réponse, seule son empreinte est stockée.
  if (chemin === '/api/admin/code') {
    const role = corps.role === 'caisse' ? 'caisse' : corps.role === 'scan' ? 'scan' : null;
    if (!role || !REGEX_ID.test(String(corps.evenement ?? ''))) return reponseJson({ erreur: 'Informations invalides.' }, 400);
    const e = await env.DB.prepare('SELECT 1 AS x FROM evenements WHERE id = ?').bind(corps.evenement).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const code = genererCode();
    await env.DB.prepare('INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le, role) VALUES (?,?,?,1,?,?)')
      .bind(idAleatoire(), corps.evenement, await hacherCode(secretCode(env), code), iso(maintenant), role).run();
    await noter(env, maintenant, 'info', 'admin_code_cree', null, `${role} ${corps.evenement}`);
    return reponseJson({ code, role }, 201);
  }

  if ((r = /^\/api\/admin\/code\/([A-Za-z0-9_-]{22})\/(desactiver|activer)$/.exec(chemin))) {
    const res = await env.DB.prepare('UPDATE codes_equipe SET actif = ? WHERE id = ?').bind(r[2] === 'activer' ? 1 : 0, r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Code introuvable.' }, 404);
    await noter(env, maintenant, 'info', r[2] === 'activer' ? 'admin_code_active' : 'admin_code_desactive', null, r[1]);
    return reponseJson({ ok: true });
  }

  if ((r = /^\/api\/admin\/appareil\/([A-Za-z0-9_-]{22})\/revoquer$/.exec(chemin))) {
    const res = await env.DB.prepare('UPDATE appareils SET revoque_le = ? WHERE id = ? AND revoque_le IS NULL').bind(iso(maintenant), r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Appareil introuvable ou déjà retiré.' }, 404);
    await noter(env, maintenant, 'info', 'admin_appareil_revoque', null, r[1]);
    return reponseJson({ ok: true });
  }

  // Renvoyer le mail des billets (éventuellement à une autre adresse) : on remet les compteurs à zéro et on renvoie tout de suite.
  if ((r = /^\/api\/admin\/commande\/([A-Za-z0-9_-]{22})\/renvoyer-mail$/.exec(chemin))) {
    const c = await chargerCommande(env, r[1]);
    if (!c) return reponseJson({ erreur: 'Commande introuvable.' }, 404);
    if (c.statut !== 'payee' || !c.finalisee_le) return reponseJson({ erreur: 'Cette commande n\'est pas payée.' }, 409);
    if (c.mail_reserve_le && c.mail_reserve_le > iso(ajouterSecondes(maintenant, -15 * 60))) return reponseJson({ erreur: 'Un envoi est déjà en cours. Patientez quelques minutes.' }, 409);
    let email = c.email;
    if (corps.email !== undefined) {
      email = texte(corps.email, 254);
      if (!REGEX_EMAIL.test(email)) return reponseJson({ erreur: 'Adresse e-mail invalide.' }, 400);
    }
    if (!email) return reponseJson({ erreur: 'Aucune adresse e-mail : indiquez-en une.' }, 400);
    await env.DB.prepare('UPDATE commandes SET email = ?, mail_envoye_le = NULL, mail_essais = 0, mail_reserve_le = NULL WHERE id = ?').bind(email, c.id).run();
    await finaliser(env, deps, c.id);
    const apres = await chargerCommande(env, c.id);
    await noter(env, maintenant, 'info', 'admin_mail_renvoye', c.id);
    return reponseJson({ envoye: !!apres.mail_envoye_le });
  }

  return reponseJson({ erreur: 'Introuvable.' }, 404);
}
