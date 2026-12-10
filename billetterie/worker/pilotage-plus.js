// Outils d'organisation ajoutés le 10/12/2026 (même protection que pilotage.js : l'appelant a déjà contrôlé le jeton admin).
// Invitations, correction et réémission de billets, rapport de clôture, mail groupé, programmation, quotas, tarifs à code,
// journal, état du système, liste d'attente.
import { genererCode } from './admin.js';
import { chargerCommande, finaliser } from './finaliser.js';
import { construireMailMessage } from './mail.js';
import { noter } from './journal.js';
import { hacherCodeTarif, idAleatoire, iso, reponseJson } from './outils.js';
import { secretCode } from './secrets.js';
import { lignesVersCsvRapport } from './rapport.js';

const REGEX_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REGEX_ID22 = /^[A-Za-z0-9_-]{22}$/;
const REGEX_EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export const MAX_DESTINATAIRES_MESSAGE = 400;   // 4 appels Resend (100 par lot) : sous la limite de requêtes d'un Worker
export const MAX_PLACES_INVITATION = 6;

const texte = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
async function corpsJson(request) {
  try { const c = await request.json(); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}
const dateOuNull = (v) => {
  if (v === null || v === undefined || v === '') return { ok: true, valeur: null };
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? { ok: false } : { ok: true, valeur: d.toISOString() };
};

/** Renvoie une Response si la route est gérée ici, sinon null. */
export async function pilotagePlus(request, env, deps, chemin) {
  const m = request.method;
  const maintenant = deps.maintenant();
  let r;
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((x) => x.results);

  // ---------- Lectures ----------
  if (m === 'GET' && chemin === '/api/admin/journal') {
    const lignes = await q('SELECT quand, niveau, evenement, commande_id, detail FROM journal ORDER BY id DESC LIMIT 100');
    return reponseJson({ journal: lignes });
  }

  if (m === 'GET' && chemin === '/api/admin/etat') {
    const hier = iso(new Date(maintenant.getTime() - 24 * 3600 * 1000));
    const un = (sql, ...a) => env.DB.prepare(sql).bind(...a).first().then((x) => x.n);
    const cron = await env.DB.prepare("SELECT valeur FROM etat WHERE cle = 'cron_dernier'").first();
    const presents = (...noms) => Object.fromEntries(noms.map((n) => [n, typeof env[n] === 'string' && env[n].length > 0]));
    return reponseJson({
      mode_stripe: env.STRIPE_MODE === 'live' ? 'live' : 'test',
      secrets: presents('QR_SECRET', 'CODE_SECRET', 'IP_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY', 'ALERTE_EMAIL', 'ADMIN_TOKEN', 'TURNSTILE_SECRET'),
      dernier_passage_tache: cron ? cron.valeur : null,
      mails_non_partis: await un("SELECT COUNT(*) AS n FROM commandes WHERE statut = 'payee' AND email != '' AND mail_envoye_le IS NULL"),
      paiements_sans_billets: await un("SELECT COUNT(*) AS n FROM commandes WHERE statut = 'payee' AND finalisee_le IS NULL"),
      a_rembourser: await un("SELECT COUNT(*) AS n FROM commandes WHERE statut = 'a_rembourser'"),
      erreurs_24h: await un("SELECT COUNT(*) AS n FROM journal WHERE niveau = 'erreur' AND quand > ?", hier),
      alertes_24h: await un("SELECT COUNT(*) AS n FROM journal WHERE niveau = 'alerte' AND quand > ?", hier),
      paniers_en_cours: await un("SELECT COUNT(*) AS n FROM commandes WHERE statut = 'en_attente' AND expire_le > ?", iso(maintenant)),
    });
  }

  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/billets$/.exec(chemin))) {
    const url = new URL(request.url);
    const recherche = texte(url.searchParams.get('q'), 60);
    const lignes = await q(
      `SELECT b.id, b.commande_id, b.nom, b.tarif_nom, b.statut, b.utilise_le, c.invite, c.remarque
         FROM billets b JOIN commandes c ON c.id = b.commande_id
        WHERE b.evenement_id = ? AND (? = '' OR b.nom LIKE ? ESCAPE '\\' OR b.id LIKE ? ESCAPE '\\')
        ORDER BY b.nom COLLATE NOCASE, b.rang LIMIT 50`,
      r[1], recherche, `%${recherche.replace(/[\\%_]/g, '\\$&')}%`, `${recherche.replace(/[\\%_]/g, '\\$&')}%`);
    return reponseJson({ billets: lignes.map((b) => ({ ...b, ref: b.id.slice(0, 6), invite: !!b.invite, utilise: !!b.utilise_le })) });
  }

  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/rapport$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT id, nom, debut_le, lieu, jauge, quota_invites FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const ventes = await q(
      `SELECT l.libelle, l.type, l.taux_tva_bp, CASE WHEN c.invite = 1 THEN 'invitation' ELSE c.canal END AS canal,
              SUM(l.quantite) AS quantite, SUM(l.total_ttc) AS ttc, SUM(l.total_ht) AS ht, SUM(l.total_tva) AS tva
         FROM lignes_commande l JOIN commandes c ON c.id = l.commande_id
        WHERE c.evenement_id = ? AND c.statut = 'payee' GROUP BY l.libelle, l.type, l.taux_tva_bp, canal ORDER BY l.type, l.libelle, canal`, e.id);
    const remboursees = (await q(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_centimes), 0) AS ttc FROM commandes WHERE evenement_id = ? AND statut = 'remboursee'`, e.id))[0];
    const aRembourser = (await q(`SELECT COUNT(*) AS n FROM commandes WHERE evenement_id = ? AND statut = 'a_rembourser'`, e.id))[0].n;
    const sources = await q(
      `SELECT COALESCE(source, '(direct)') AS source, COUNT(*) AS commandes, SUM(places) AS places, SUM(total_centimes) AS ttc
         FROM commandes WHERE evenement_id = ? AND statut = 'payee' AND canal = 'en_ligne' GROUP BY COALESCE(source, '(direct)') ORDER BY places DESC`, e.id);
    const jours = await q(
      `SELECT substr(payee_le, 1, 10) AS jour, SUM(places) AS places, SUM(total_centimes) AS ttc
         FROM commandes WHERE evenement_id = ? AND statut = 'payee' AND canal = 'en_ligne' GROUP BY substr(payee_le, 1, 10) ORDER BY jour`, e.id);
    const divers = (await q(
      `SELECT SUM(CASE WHEN newsletter = 1 THEN 1 ELSE 0 END) AS newsletter, SUM(CASE WHEN remarque IS NOT NULL AND remarque != '' THEN 1 ELSE 0 END) AS remarques
         FROM commandes WHERE evenement_id = ? AND statut = 'payee'`, e.id))[0];
    const entres = (await q("SELECT COUNT(*) AS n FROM billets WHERE evenement_id = ? AND statut = 'valide' AND utilise_le IS NOT NULL", e.id))[0].n;
    const total = ventes.filter((v) => v.canal !== 'invitation').reduce((s, v) => ({ ttc: s.ttc + v.ttc, ht: s.ht + v.ht, tva: s.tva + v.tva }), { ttc: 0, ht: 0, tva: 0 });
    const corps = {
      evenement: e, genere_le: iso(maintenant), ventes, total, entres,
      remboursees: { commandes: remboursees.n, ttc: remboursees.ttc }, a_rembourser: aRembourser,
      sources, jours, newsletter: divers.newsletter || 0, remarques: divers.remarques || 0,
    };
    if (new URL(request.url).searchParams.get('format') === 'csv') {
      return new Response(lignesVersCsvRapport(corps), { status: 200, headers: {
        'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="rapport-${e.id}.csv"` } });
    }
    return reponseJson(corps);
  }

  if (m === 'GET' && (r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/attente$/.exec(chemin))) {
    const n = (await q('SELECT COUNT(*) AS n, SUM(CASE WHEN prevenu_le IS NULL THEN 1 ELSE 0 END) AS a_prevenir FROM attente WHERE evenement_id = ?', r[1]))[0];
    return reponseJson({ inscrits: n.n, a_prevenir: n.a_prevenir || 0 });
  }

  if (m !== 'POST') return null;
  const corps = await corpsJson(request.clone());   // clone : si la route n'est pas ici, pilotage.js relit le corps

  // ---------- Invitation gratuite ----------
  if ((r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/inviter$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT id, jauge, quota_invites FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const nom = texte(corps.nom, 100);
    const places = Number(corps.places ?? 1);
    const email = texte(corps.email, 254).toLowerCase();
    if (!nom || !Number.isInteger(places) || places < 1 || places > MAX_PLACES_INVITATION) return reponseJson({ erreur: 'Nom ou nombre de places invalide.' }, 400);
    if (email && !REGEX_EMAIL.test(email)) return reponseJson({ erreur: 'Adresse e-mail invalide.' }, 400);
    const deja = (await q("SELECT COALESCE(SUM(places), 0) AS n FROM commandes WHERE evenement_id = ? AND invite = 1 AND statut = 'payee'", e.id))[0].n;
    if (deja + places > e.quota_invites && corps.forcer !== true) {
      return reponseJson({ erreur: `Le quota d'invités est atteint (${deja} sur ${e.quota_invites}). Confirmez pour dépasser.`, quota: e.quota_invites, deja }, 409);
    }
    // Même « forcé », jamais au-delà de la jauge physique de la salle (toutes les places, invitations comprises).
    const occupees = (await q("SELECT COALESCE(SUM(places), 0) AS n FROM commandes WHERE evenement_id = ? AND (statut = 'payee' OR (statut = 'en_attente' AND expire_le > ?))", e.id, iso(maintenant)))[0].n;
    if (occupees + places > e.jauge) return reponseJson({ erreur: `La salle est pleine (${occupees} places sur ${e.jauge}) : impossible d'ajouter une invitation.` }, 409);
    // Tarif « Invitation » (prix 0, jamais en vente) : créé une fois par événement.
    let tarif = await env.DB.prepare("SELECT id, nom FROM tarifs WHERE evenement_id = ? AND nom = 'Invitation' AND prix_centimes = 0 AND type = 'billet'").bind(e.id).first();
    if (!tarif) {
      const id = idAleatoire();
      await env.DB.prepare("INSERT INTO tarifs (id, evenement_id, nom, type, prix_centimes, taux_tva_bp, actif) VALUES (?,?,'Invitation','billet',0,0,0)").bind(id, e.id).run();
      tarif = { id, nom: 'Invitation' };
    }
    const id = idAleatoire();
    const t = iso(maintenant);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO commandes (id, evenement_id, statut, nom, email, places, total_centimes, devise, mode, expire_le, cree_le, payee_le, canal, invite, remarque)
         VALUES (?,?, 'payee', ?, ?, ?, 0, 'eur', ?, ?, ?, ?, 'porte', 1, ?)`)
        .bind(id, e.id, nom, email, places, env.STRIPE_MODE === 'live' ? 'live' : 'test', t, t, t, texte(corps.note, 300) || null),
      env.DB.prepare(
        `INSERT INTO lignes_commande (commande_id, tarif_id, type, libelle, quantite, prix_unitaire_ttc, total_ttc, taux_tva_bp, total_ht, total_tva)
         VALUES (?,?, 'billet', 'Invitation', ?, 0, 0, 0, 0, 0)`).bind(id, tarif.id, places),
    ]);
    await finaliser(env, deps, id);
    const apres = await chargerCommande(env, id);
    await noter(env, maintenant, 'info', corps.forcer === true && deja + places > e.quota_invites ? 'admin_invitation_hors_quota' : 'admin_invitation', id, `${places} place(s)`);
    return reponseJson({ commande_id: id, places, mail_envoye: !!(email && apres.mail_envoye_le) }, 201);
  }

  // ---------- Correction d'un billet ----------
  if ((r = /^\/api\/admin\/billet\/([A-Za-z0-9_-]{22})\/(nom|annuler|reemettre)$/.exec(chemin))) {
    const b = await env.DB.prepare('SELECT * FROM billets WHERE id = ?').bind(r[1]).first();
    if (!b) return reponseJson({ erreur: 'Billet introuvable.' }, 404);
    if (r[2] === 'nom') {
      const nom = texte(corps.nom, 100);
      if (!nom) return reponseJson({ erreur: 'Nom invalide.' }, 400);
      await env.DB.prepare('UPDATE billets SET nom = ? WHERE id = ?').bind(nom, b.id).run();
      await noter(env, maintenant, 'info', 'admin_billet_renomme', b.commande_id, b.id.slice(0, 6));
      return reponseJson({ ok: true });
    }
    if (b.statut !== 'valide') return reponseJson({ erreur: 'Ce billet n\'est plus valable.' }, 409);
    if (r[2] === 'annuler') {
      await env.DB.prepare("UPDATE billets SET statut = 'annule' WHERE id = ? AND statut = 'valide'").bind(b.id).run();
      await noter(env, maintenant, 'info', 'admin_billet_annule', b.commande_id, b.id.slice(0, 6));
      return reponseJson({ ok: true });
    }
    // Réémission : l'ancien QR est annulé, un nouveau billet (même commande, même tarif) est créé. Si l'ancien avait déjà
    // servi à l'entrée, on refuse : ce serait une seconde entrée.
    if (b.utilise_le) return reponseJson({ erreur: 'Ce billet a déjà servi à l\'entrée : impossible de le réémettre.' }, 409);
    const nouveau = idAleatoire();
    const rang = (await env.DB.prepare('SELECT COALESCE(MAX(rang), 0) + 1 AS r FROM billets WHERE commande_id = ?').bind(b.commande_id).first()).r;
    await env.DB.batch([
      env.DB.prepare("UPDATE billets SET statut = 'annule' WHERE id = ? AND statut = 'valide' AND utilise_le IS NULL").bind(b.id),
      env.DB.prepare(
        `INSERT INTO billets (id, commande_id, evenement_id, rang, tarif_nom, nom, cd_a_remettre, statut, cree_le)
         SELECT ?, commande_id, evenement_id, ?, tarif_nom, nom, cd_a_remettre, 'valide', ? FROM billets WHERE id = ? AND statut = 'annule'`)
        .bind(nouveau, rang, iso(maintenant), b.id),
    ]);
    const cree = await env.DB.prepare('SELECT 1 AS x FROM billets WHERE id = ?').bind(nouveau).first();
    if (!cree) return reponseJson({ erreur: 'Réémission impossible (le billet a changé entre-temps).' }, 409);
    await noter(env, maintenant, 'info', 'admin_billet_reemis', b.commande_id, b.id.slice(0, 6));
    // Renvoi du mail (tous les billets valables de la commande), si une adresse existe.
    const c = await chargerCommande(env, b.commande_id);
    let envoye = false;
    if (c.email && corps.envoyer !== false && c.statut === 'payee') {
      await env.DB.prepare('UPDATE commandes SET mail_envoye_le = NULL, mail_essais = 0, mail_reserve_le = NULL WHERE id = ?').bind(c.id).run();
      await finaliser(env, deps, c.id);
      envoye = !!(await chargerCommande(env, c.id)).mail_envoye_le;
    }
    return reponseJson({ nouveau_billet: nouveau.slice(0, 6), mail_envoye: envoye });
  }

  // ---------- Programmation d'un événement ----------
  if ((r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/programme$/.exec(chemin))) {
    const ouvre = dateOuNull(corps.ouvre_le); const ferme = dateOuNull(corps.ferme_le);
    if (!ouvre.ok || !ferme.ok || (ouvre.valeur && ferme.valeur && ferme.valeur <= ouvre.valeur)) return reponseJson({ erreur: 'Dates invalides.' }, 400);
    const res = await env.DB.prepare(
      'UPDATE evenements SET vente_ouvre_le = ?, vente_ferme_le = ?, rappel_actif = ?, merci_actif = ? WHERE id = ?')
      .bind(ouvre.valeur, ferme.valeur, corps.rappel_actif === true ? 1 : 0, corps.merci_actif === true ? 1 : 0, r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    await noter(env, maintenant, 'info', 'admin_programme', null, r[1]);
    return reponseJson({ ok: true });
  }

  // ---------- Quota et code d'un tarif ----------
  if ((r = /^\/api\/admin\/tarif\/([A-Za-z0-9_-]{1,64})\/quota$/.exec(chemin))) {
    const quota = corps.quota === null || corps.quota === undefined || corps.quota === '' ? null : Number(corps.quota);
    if (quota !== null && (!Number.isInteger(quota) || quota < 0 || quota > 5000)) return reponseJson({ erreur: 'Quota invalide.' }, 400);
    const res = await env.DB.prepare('UPDATE tarifs SET quota = ? WHERE id = ?').bind(quota, r[1]).run();
    if (res.meta.changes !== 1) return reponseJson({ erreur: 'Tarif introuvable.' }, 404);
    await noter(env, maintenant, 'info', 'admin_tarif_quota', null, r[1]);
    return reponseJson({ ok: true });
  }
  if ((r = /^\/api\/admin\/tarif\/([A-Za-z0-9_-]{1,64})\/code$/.exec(chemin))) {
    const tarif = await env.DB.prepare('SELECT type FROM tarifs WHERE id = ?').bind(r[1]).first();
    if (!tarif) return reponseJson({ erreur: 'Tarif introuvable.' }, 404);
    if (corps.retirer === true) {
      await env.DB.prepare('UPDATE tarifs SET code_acces_hash = NULL WHERE id = ?').bind(r[1]).run();
      await noter(env, maintenant, 'info', 'admin_tarif_code_retire', null, r[1]);
      return reponseJson({ ok: true });
    }
    if (tarif.type === 'don') return reponseJson({ erreur: 'Un don ne peut pas être réservé par code.' }, 400);
    // Code montré UNE fois (10 caractères sans lettres ambiguës) ; seule son empreinte est stockée.
    const code = genererCode();
    await env.DB.prepare('UPDATE tarifs SET code_acces_hash = ? WHERE id = ?').bind(await hacherCodeTarif(secretCode(env), code), r[1]).run();
    await noter(env, maintenant, 'info', 'admin_tarif_code_cree', null, r[1]);
    return reponseJson({ code }, 201);
  }

  // ---------- Mail groupé aux détenteurs d'un billet ----------
  if ((r = /^\/api\/admin\/evenement\/([A-Za-z0-9_-]{1,64})\/message$/.exec(chemin))) {
    const e = await env.DB.prepare('SELECT id, nom FROM evenements WHERE id = ?').bind(r[1]).first();
    if (!e) return reponseJson({ erreur: 'Événement introuvable.' }, 404);
    const sujet = texte(corps.sujet, 150);
    const contenu = String(corps.texte ?? '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, 5000);
    if (!sujet || contenu.length < 5) return reponseJson({ erreur: 'Sujet et message obligatoires.' }, 400);
    // Une adresse = un seul mail, même avec plusieurs commandes. Seulement les commandes payées qui ont un billet valable.
    const dest = await q(
      `SELECT lower(c.email) AS email, MIN(c.nom) AS nom FROM commandes c
        WHERE c.evenement_id = ? AND c.statut = 'payee' AND c.email != ''
          AND EXISTS (SELECT 1 FROM billets b WHERE b.commande_id = c.id AND b.statut = 'valide')
        GROUP BY lower(c.email) ORDER BY email`, e.id);
    if (corps.test_vers !== undefined) {
      // Envoi d'essai à UNE adresse choisie par l'organisateur (pas aux clients).
      const vers = texte(corps.test_vers, 254).toLowerCase();
      if (!REGEX_EMAIL.test(vers)) return reponseJson({ erreur: 'Adresse de test invalide.' }, 400);
      try { await deps.mailer.envoyer({ to: vers, ...construireMailMessage({ sujet: `[ESSAI] ${sujet}`, texte: contenu, evenement: e, nom: 'Prénom' }) }); } catch { return reponseJson({ erreur: 'Envoi d\'essai impossible.' }, 502); }
      return reponseJson({ essai_envoye: true });
    }
    if (corps.envoyer !== true) return reponseJson({ destinataires: dest.length, exemple: dest.slice(0, 3).map((d) => d.email.replace(/^(.).*(@.*)$/, '$1***$2')) });
    if (dest.length === 0) return reponseJson({ erreur: 'Aucun destinataire.' }, 409);
    if (dest.length > MAX_DESTINATAIRES_MESSAGE) return reponseJson({ erreur: `Trop de destinataires (${dest.length}) pour un envoi : maximum ${MAX_DESTINATAIRES_MESSAGE}.` }, 409);
    if (corps.confirmation !== dest.length) return reponseJson({ erreur: 'Le nombre de destinataires a changé : refaites l\'aperçu.', destinataires: dest.length }, 409);
    const envoiId = String(corps.envoi_id ?? '');
    if (!REGEX_ID22.test(envoiId)) return reponseJson({ erreur: 'Identifiant d\'envoi manquant.' }, 400);
    // Une seule exécution par identifiant d'envoi (double clic, rechargement) : réservation atomique AVANT l'envoi.
    const reserve = await env.DB.prepare("INSERT OR IGNORE INTO etat (cle, valeur) VALUES (?, ?)").bind(`message:${envoiId}`, iso(maintenant)).run();
    if (reserve.meta.changes !== 1) return reponseJson({ erreur: 'Cet envoi a déjà été fait.' }, 409);
    try {
      await deps.mailer.envoyerLot(dest.map((d) => ({ to: d.email, ...construireMailMessage({ sujet, texte: contenu, evenement: e, nom: d.nom }) })));
    } catch {
      // La réservation est GARDÉE : des lots ont pu partir, un nouvel essai avec le même envoi ferait des doublons.
      await noter(env, maintenant, 'erreur', 'message_groupe_echec', null, e.id);
      return reponseJson({ erreur: 'L\'envoi a échoué (certains messages ont pu partir). Vérifiez dans Resend avant de réessayer.' }, 502);
    }
    await noter(env, maintenant, 'info', 'admin_message_groupe', null, `${e.id} : ${dest.length} destinataire(s)`);
    return reponseJson({ envoyes: dest.length });
  }

  return null;
}
