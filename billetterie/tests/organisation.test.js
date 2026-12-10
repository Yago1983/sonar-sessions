// Outils d'organisation (admin) : invitations, correction de billets, rapport, mail groupé, état, journal, programmation,
// liste d'attente. Données fictives.
import { describe, expect, it } from 'vitest';
import { avancer, commandePayee, creerAppareil, creerContexte, qrDe } from './aide.js';
import { prevenirListeAttente } from '../worker/attente.js';

const TOKEN = 'jeton-admin-de-test-0123456789-abcdefghij';
const adm = { authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': '9.9.9.9' };
const ctxAdmin = ({ envSupp = {}, ...opts } = {}) => creerContexte({ envSupp: { ADMIN_TOKEN: TOKEN, ...envSupp }, ...opts });
const post = (c, chemin, corps) => c.appel('POST', chemin, corps, adm);
const get = (c, chemin) => c.appel('GET', chemin, undefined, adm);

describe('invitations', () => {
  it('crée une invitation validable, envoie le mail, ne réduit pas les places vendables', async () => {
    const c = ctxAdmin({ jauge: 10, quotaInvites: 2 });
    const r = await post(c, '/api/admin/evenement/jam/inviter', { nom: 'Invité Un', email: 'invite@test.invalid', places: 2 });
    expect(r.status).toBe(201);
    expect((await r.json()).mail_envoye).toBe(true);
    expect(c.mailer.envoyes.at(-1).sujet).toMatch(/invitation/i);
    const billets = c.sql.prepare("SELECT * FROM billets WHERE statut = 'valide'").all();
    expect(billets).toHaveLength(2);
    expect(billets.every((b) => b.utilise_le === null)).toBe(true); // pas validés d'office comme une vente à la porte
    // 8 places vendables (10 - 2 invités) : l'invitation n'en mange aucune
    const libre = await (await c.appel('GET', '/api/evenement/jam')).json();
    expect(libre.complet).toBe(false);
    for (let i = 0; i < 8; i++) {
      const rr = await c.appel('POST', '/api/commande', { evenement_id: 'jam', nom: 'X', email: `x${i}@test.invalid`, lignes: [{ tarif_id: 'normal', quantite: 1 }] }, { 'cf-connecting-ip': `5.5.5.${i}` });
      expect(rr.status).toBe(200);
    }
    // et le billet d'invitation passe au scan
    const a = await creerAppareil(c, 'SCAN-0000001');
    const s = await c.appel('POST', '/api/entree/scan', { qr: await qrDe(billets[0].id), uuid_client: 'uuid-inv-0001', scanne_le: c.horloge.maintenant.toISOString() }, { authorization: `Bearer ${a.jeton}` });
    const sj = await s.json();
    expect(sj, JSON.stringify(sj)).toMatchObject({ resultat: 'valide' });
  });

  it('refuse au-delà du quota sauf confirmation (journalisée)', async () => {
    const c = ctxAdmin({ jauge: 10, quotaInvites: 1 });
    expect((await post(c, '/api/admin/evenement/jam/inviter', { nom: 'A', places: 1 })).status).toBe(201);
    const refus = await post(c, '/api/admin/evenement/jam/inviter', { nom: 'B', places: 1 });
    expect(refus.status).toBe(409);
    const ok = await post(c, '/api/admin/evenement/jam/inviter', { nom: 'B', places: 1, forcer: true });
    expect(ok.status).toBe(201);
    const j = c.sql.prepare("SELECT evenement FROM journal WHERE evenement = 'admin_invitation_hors_quota'").all();
    expect(j).toHaveLength(1);
  });

  it('sans e-mail : billet créé, aucun mail ; entrées invalides refusées', async () => {
    const c = ctxAdmin({ quotaInvites: 5 });
    const r = await post(c, '/api/admin/evenement/jam/inviter', { nom: 'Sans mail', places: 1 });
    expect((await r.json()).mail_envoye).toBe(false);
    expect(c.mailer.envoyes).toHaveLength(0);
    expect((await post(c, '/api/admin/evenement/jam/inviter', { nom: '', places: 1 })).status).toBe(400);
    expect((await post(c, '/api/admin/evenement/jam/inviter', { nom: 'A', places: 99 })).status).toBe(400);
    expect((await post(c, '/api/admin/evenement/jam/inviter', { nom: 'A', places: 1, email: 'pas-un-mail' })).status).toBe(400);
    expect((await post(c, '/api/admin/evenement/inconnu/inviter', { nom: 'A', places: 1 })).status).toBe(404);
  });
});

describe('correction de billets', () => {
  it('renomme, annule, et réémet un billet (l\'ancien QR ne passe plus)', async () => {
    const c = ctxAdmin();
    const { billets } = await commandePayee(c);
    const ancien = billets[0];
    expect((await post(c, `/api/admin/billet/${ancien.id}/nom`, { nom: 'Nouveau Nom' })).status).toBe(200);
    expect(c.sql.prepare('SELECT nom FROM billets WHERE id = ?').get(ancien.id).nom).toBe('Nouveau Nom');
    const avant = c.mailer.envoyes.length;
    const r = await post(c, `/api/admin/billet/${ancien.id}/reemettre`, {});
    expect(r.status).toBe(200);
    expect((await r.json()).mail_envoye).toBe(true);
    expect(c.mailer.envoyes.length).toBe(avant + 1);
    const valides = c.sql.prepare("SELECT * FROM billets WHERE statut = 'valide'").all();
    expect(valides).toHaveLength(1);
    expect(valides[0].id).not.toBe(ancien.id);
    expect(valides[0].nom).toBe('Nouveau Nom');
    const a = await creerAppareil(c, 'SCAN-0000002');
    const vieux = await c.appel('POST', '/api/entree/scan', { qr: await qrDe(ancien.id), uuid_client: 'uuid-vieux-01', scanne_le: c.horloge.maintenant.toISOString() }, { authorization: `Bearer ${a.jeton}` });
    expect((await vieux.json()).resultat).not.toBe('valide');
    const neuf = await c.appel('POST', '/api/entree/scan', { qr: await qrDe(valides[0].id), uuid_client: 'uuid-neuf-001', scanne_le: c.horloge.maintenant.toISOString() }, { authorization: `Bearer ${a.jeton}` });
    expect((await neuf.json()).resultat).toBe('valide');
  });

  it('refuse de réémettre un billet déjà entré, ou déjà annulé', async () => {
    const c = ctxAdmin();
    const { billets } = await commandePayee(c);
    c.sql.prepare("UPDATE billets SET utilise_le = '2026-12-03T19:00:00.000Z' WHERE id = ?").run(billets[0].id);
    expect((await post(c, `/api/admin/billet/${billets[0].id}/reemettre`, {})).status).toBe(409);
    c.sql.prepare("UPDATE billets SET utilise_le = NULL, statut = 'annule' WHERE id = ?").run(billets[0].id);
    expect((await post(c, `/api/admin/billet/${billets[0].id}/annuler`, {})).status).toBe(409);
    expect((await post(c, '/api/admin/billet/AAAAAAAAAAAAAAAAAAAAAA/nom', { nom: 'x' })).status).toBe(404);
  });

  it('la recherche de billets ne casse pas avec des caractères spéciaux', async () => {
    const c = ctxAdmin();
    await commandePayee(c, { nom: '100% Dupont_Test' });
    const r = await (await get(c, '/api/admin/evenement/jam/billets?q=100%25%20Dup')).json();
    expect(r.billets).toHaveLength(1);
    const aucun = await (await get(c, "/api/admin/evenement/jam/billets?q=zzz%25")).json();
    expect(aucun.billets).toHaveLength(0);
  });
});

describe('rapport, journal, état', () => {
  it('rapport de clôture : totaux par taux de TVA, provenance, newsletter, CSV', async () => {
    const c = ctxAdmin();
    await commandePayee(c, { lignes: [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }], source: 'instagram', newsletter: true }, 'evt_r1');
    const rap = await (await get(c, '/api/admin/evenement/jam/rapport')).json();
    expect(rap.total.ttc).toBe(2600 + 1200);
    expect(rap.total.ttc).toBe(rap.total.ht + rap.total.tva);
    expect(rap.ventes.find((v) => v.type === 'cd').taux_tva_bp).toBe(2100);
    expect(rap.sources[0].source).toBe('instagram');
    expect(rap.newsletter).toBe(1);
    const csv = await (await get(c, '/api/admin/evenement/jam/rapport?format=csv')).text();
    expect(csv).toContain('TOTAL (hors invitations)');
    expect(csv).toContain('38,00');
    expect((await get(c, '/api/admin/evenement/inconnu/rapport')).status).toBe(404);
  });

  it('journal et état : booléens seulement pour les secrets, jamais leur valeur', async () => {
    const c = ctxAdmin({ envSupp: { STRIPE_SECRET_KEY: 'sk_test_secret' } });
    await post(c, '/api/admin/evenement/jam/vente', { ouverte: true });
    const j = await (await get(c, '/api/admin/journal')).json();
    expect(j.journal.some((x) => x.evenement === 'admin_vente_ouverte')).toBe(true);
    const e = await get(c, '/api/admin/etat');
    const texte = await e.text();
    expect(texte).not.toContain('sk_test_secret');
    expect(texte).not.toContain(TOKEN);
    const etat = JSON.parse(texte);
    expect(etat.secrets.STRIPE_SECRET_KEY).toBe(true);
    expect(etat.secrets.TURNSTILE_SECRET).toBe(false);
    expect(etat.mode_stripe).toBe('test');
  });

  it('tout est refusé sans le jeton admin', async () => {
    const c = ctxAdmin();
    let n = 1;
    for (const ch of ['/api/admin/journal', '/api/admin/etat', '/api/admin/evenement/jam/rapport', '/api/admin/evenement/jam/billets', '/api/admin/evenement/jam/attente']) {
      expect((await c.appel('GET', ch, undefined, { 'cf-connecting-ip': `6.6.6.${n++}` })).status).toBe(401);
    }
    for (const ch of ['/api/admin/evenement/jam/inviter', '/api/admin/evenement/jam/message', '/api/admin/evenement/jam/programme', '/api/admin/tarif/normal/quota', '/api/admin/tarif/normal/code']) {
      expect((await c.appel('POST', ch, {}, { 'cf-connecting-ip': `6.6.6.${n++}` })).status).toBe(401);
    }
  });
});

describe('programmation, quota et code de tarif depuis l\'admin', () => {
  it('programme l\'ouverture, refuse des dates incohérentes', async () => {
    const c = ctxAdmin();
    expect((await post(c, '/api/admin/evenement/jam/programme', { ouvre_le: '2026-12-05T10:00:00Z', ferme_le: '2026-12-04T10:00:00Z' })).status).toBe(400);
    expect((await post(c, '/api/admin/evenement/jam/programme', { ouvre_le: 'nimporte quoi' })).status).toBe(400);
    expect((await post(c, '/api/admin/evenement/jam/programme', { ouvre_le: '2026-12-05T10:00:00Z', rappel_actif: true })).status).toBe(200);
    const e = c.sql.prepare('SELECT vente_ouvre_le, rappel_actif, merci_actif FROM evenements').get();
    expect(e.vente_ouvre_le).toBe('2026-12-05T10:00:00.000Z');
    expect(e.rappel_actif).toBe(1);
    expect(e.merci_actif).toBe(0);
  });

  it('quota modifiable ; code de tarif généré une seule fois et utilisable', async () => {
    const c = ctxAdmin({ envSupp: { CODE_SECRET: 'secret-de-code-de-test' } });
    expect((await post(c, '/api/admin/tarif/solidaire/quota', { quota: -3 })).status).toBe(400);
    expect((await post(c, '/api/admin/tarif/solidaire/quota', { quota: 5 })).status).toBe(200);
    const r = await post(c, '/api/admin/tarif/solidaire/code', {});
    expect(r.status).toBe(201);
    const { code } = await r.json();
    expect(code).toHaveLength(10);
    const stocke = c.sql.prepare("SELECT code_acces_hash FROM tarifs WHERE id = 'solidaire'").get().code_acces_hash;
    expect(stocke).not.toContain(code);
    const sans = await (await c.appel('GET', '/api/evenement/jam')).json();
    expect(sans.tarifs.some((t) => t.id === 'solidaire')).toBe(false);
    const avec = await (await c.appel('GET', '/api/evenement/jam', undefined, { 'x-code-acces': code })).json();
    expect(avec.tarifs.some((t) => t.id === 'solidaire')).toBe(true);
    expect((await post(c, '/api/admin/tarif/don/code', {})).status).toBe(400);
    expect((await post(c, '/api/admin/tarif/solidaire/code', { retirer: true })).status).toBe(200);
  });
});

describe('mail groupé', () => {
  async function avecAcheteurs() {
    const c = ctxAdmin();
    await commandePayee(c, { email: 'un@test.invalid', nom: 'Un' }, 'evt_m1');
    await commandePayee(c, { email: 'UN@test.invalid', nom: 'Un bis' }, 'evt_m2');
    await commandePayee(c, { email: 'deux@test.invalid', nom: 'Deux' }, 'evt_m3');
    c.mailer.envoyes.length = 0;
    return c;
  }
  it('aperçu masquant les adresses, doublons fusionnés, rien n\'est envoyé', async () => {
    const c = await avecAcheteurs();
    const r = await (await post(c, '/api/admin/evenement/jam/message', { sujet: 'Info', texte: 'Le lieu change.' })).json();
    expect(r.destinataires).toBe(2);
    expect(JSON.stringify(r.exemple)).not.toContain('un@test.invalid');
    expect(c.mailer.envoyes).toHaveLength(0);
  });
  it('envoi : demande confirmation du nombre, une seule fois par identifiant, texte échappé', async () => {
    const c = await avecAcheteurs();
    const base = { sujet: 'Info', texte: 'Le lieu change <script>alert(1)</script>\n\nMerci.', envoyer: true, envoi_id: 'AAAAAAAAAAAAAAAAAAAAAA' };
    expect((await post(c, '/api/admin/evenement/jam/message', { ...base, confirmation: 5 })).status).toBe(409);
    expect((await post(c, '/api/admin/evenement/jam/message', { ...base, envoi_id: 'court', confirmation: 2 })).status).toBe(400);
    const ok = await post(c, '/api/admin/evenement/jam/message', { ...base, confirmation: 2 });
    expect(ok.status).toBe(200);
    expect(c.mailer.envoyes).toHaveLength(2);
    expect(c.mailer.envoyes[0].html).not.toContain('<script>');
    expect((await post(c, '/api/admin/evenement/jam/message', { ...base, confirmation: 2 })).status).toBe(409);
    expect(c.mailer.envoyes).toHaveLength(2);
  });
  it('mail d\'essai : un seul destinataire, celui indiqué', async () => {
    const c = await avecAcheteurs();
    const r = await post(c, '/api/admin/evenement/jam/message', { sujet: 'Info', texte: 'Bonjour à tous', test_vers: 'kevin@test.invalid' });
    expect((await r.json()).essai_envoye).toBe(true);
    expect(c.mailer.envoyes).toHaveLength(1);
    expect(c.mailer.envoyes[0].to).toBe('kevin@test.invalid');
  });
  it('un échec d\'envoi garde l\'identifiant (jamais de doublon : on vérifie dans Resend)', async () => {
    const c = await avecAcheteurs();
    c.mailer.echec = true;
    const base = { sujet: 'Info', texte: 'Bonjour à tous', envoyer: true, envoi_id: 'BBBBBBBBBBBBBBBBBBBBBB', confirmation: 2 };
    expect((await post(c, '/api/admin/evenement/jam/message', base)).status).toBe(502);
    c.mailer.echec = false;
    expect((await post(c, '/api/admin/evenement/jam/message', base)).status).toBe(409);
  });
});

describe('corrections de relecture', () => {
  it('invitation forcée : jamais au-delà de la jauge', async () => {
    const c = ctxAdmin({ jauge: 2, quotaInvites: 0 });
    await commandePayee(c);
    const r = await post(c, '/api/admin/evenement/jam/inviter', { nom: 'X', places: 2, forcer: true });
    expect(r.status).toBe(409);
  });
  it('le tarif Invitation ne peut pas être remis en vente', async () => {
    const c = ctxAdmin({ jauge: 10, quotaInvites: 3 });
    expect((await post(c, '/api/admin/evenement/jam/inviter', { nom: 'Y', places: 1 })).status).toBe(201);
    const t = c.sql.prepare("SELECT id FROM tarifs WHERE nom = 'Invitation'").get();
    expect((await post(c, `/api/admin/tarif/${t.id}/actif`, { actif: true })).status).toBe(409);
  });
});

describe('liste d\'attente', () => {
  async function evenementComplet() {
    const c = ctxAdmin({ jauge: 1 });
    const { commandeId } = await commandePayee(c);
    return { c, commandeId };
  }
  it('inscription seulement quand c\'est complet ; réponse neutre pour un doublon', async () => {
    const c = ctxAdmin({ jauge: 2 });
    const ins = (mail) => c.appel('POST', '/api/attente', { evenement_id: 'jam', email: mail }, { 'cf-connecting-ip': '8.8.8.8' });
    expect((await ins('a@test.invalid')).status).toBe(409); // il reste des places
    const { c: cc } = await evenementComplet();
    const ins2 = (mail) => cc.appel('POST', '/api/attente', { evenement_id: 'jam', email: mail }, { 'cf-connecting-ip': '8.8.8.8' });
    expect((await ins2('a@test.invalid')).status).toBe(200);
    expect((await ins2('A@test.invalid')).status).toBe(200);
    expect(cc.sql.prepare('SELECT COUNT(*) AS n FROM attente').get().n).toBe(1);
    expect((await ins2('pas-un-mail')).status).toBe(400);
  });
  it('limite par adresse IP', async () => {
    const { c } = await evenementComplet();
    let dernier = 0;
    for (let i = 0; i < 7; i++) dernier = (await c.appel('POST', '/api/attente', { evenement_id: 'jam', email: `p${i}@test.invalid` }, { 'cf-connecting-ip': '4.4.4.4' })).status;
    expect(dernier).toBe(429);
  });
  it('prévient une seule fois quand une place se libère (panier expiré), jamais s\'il n\'y a pas de place', async () => {
    const c = ctxAdmin({ jauge: 1 });
    const { corps } = await (async () => { const r = await c.appel('POST', '/api/commande', { evenement_id: 'jam', nom: 'X', email: 'x@test.invalid', lignes: [{ tarif_id: 'normal', quantite: 1 }] }, { 'cf-connecting-ip': '1.1.1.1' }); return { corps: await r.json() }; })();
    expect(corps.commande_id).toBeTruthy();
    await c.appel('POST', '/api/attente', { evenement_id: 'jam', email: 'attend@test.invalid' }, { 'cf-connecting-ip': '8.8.8.8' });
    expect(await prevenirListeAttente(c.env, c.deps, 'jam')).toBe(0);   // le panier occupe la place
    avancer(c, 60);                                                      // le panier expire
    expect(await prevenirListeAttente(c.env, c.deps, 'jam')).toBe(1);
    expect(c.mailer.envoyes.at(-1).to).toBe('attend@test.invalid');
    expect(await prevenirListeAttente(c.env, c.deps, 'jam')).toBe(0);   // déjà prévenu
    const n = (await (await get(c, '/api/admin/evenement/jam/attente')).json());
    expect(n.inscrits).toBe(1);
    expect(n.a_prevenir).toBe(0);
  });
});
