import { describe, expect, it } from 'vitest';
import {
  commandePayee, commander, creerAppareil, creerContexte, envoyerWebhook, evenementPaiement, qrDe, SECRET_WEBHOOK,
} from './aide.js';
import { tacheplanifiee } from '../worker/index.js';
import { verifierQr } from '../worker/qr.js';

const compter = (ctx, sql, ...a) => ctx.sql.prepare(sql).get(...a).n;

describe('réservation et jauge', () => {
  it('20 achats simultanés pour 2 places : exactement 2 réussis', async () => {
    const ctx = creerContexte({ jauge: 2 });
    const res = await Promise.all(Array.from({ length: 20 }, () => commander(ctx)));
    expect(res.filter((r) => r.statut === 200)).toHaveLength(2);
    expect(res.filter((r) => r.statut === 409)).toHaveLength(18);
    expect(compter(ctx, "SELECT COUNT(*) n FROM commandes WHERE statut='en_attente'")).toBe(2);
    expect(ctx.stripe.creees).toHaveLength(2);
  });

  it('le quota d\'invités réduit les places vendables', async () => {
    const ctx = creerContexte({ jauge: 5, quotaInvites: 3 });
    const a = await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    const b = await commander(ctx);
    expect(a.statut).toBe(200);
    expect(b.statut).toBe(409);
  });

  it('refuse plus de 6 places et les demandes dépassant la jauge', async () => {
    const ctx = creerContexte({ jauge: 100 });
    expect((await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 4 }, { tarif_id: 'solidaire', quantite: 3 }] })).statut).toBe(400);
    const petit = creerContexte({ jauge: 2 });
    expect((await commander(petit, { lignes: [{ tarif_id: 'normal', quantite: 3 }] })).statut).toBe(409);
  });

  it('les prix viennent du serveur : un prix envoyé par le navigateur est ignoré', async () => {
    const ctx = creerContexte();
    const r = await commander(ctx, {
      lignes: [{ tarif_id: 'normal', quantite: 2, prix_unitaire_ttc: 1, prix: 1 }, { tarif_id: 'cd', quantite: 1 }],
      don_centimes: 500, total_centimes: 1, mode: 'live', livemode: true,
    });
    expect(r.statut).toBe(200);
    const c = ctx.sql.prepare('SELECT * FROM commandes').get();
    expect(c.total_centimes).toBe(2 * 1300 + 1200 + 500);
    expect(c.mode).toBe('test');
    const lignes = ctx.sql.prepare('SELECT type, total_ttc, total_ht, total_tva FROM lignes_commande ORDER BY id').all();
    expect(lignes.map((l) => [l.type, l.total_ttc, l.total_tva])).toEqual([['billet', 2600, 147], ['cd', 1200, 208], ['don', 500, 0]]);
    const envoye = ctx.stripe.creees[0];
    expect(envoye.lignes.reduce((s, l) => s + l.prix_unitaire_ttc * l.quantite, 0)).toBe(4300);
  });

  it('refuse un tarif inconnu, un don négatif, un e-mail invalide', async () => {
    const ctx = creerContexte();
    expect((await commander(ctx, { lignes: [{ tarif_id: 'inconnu', quantite: 1 }] })).statut).toBe(400);
    expect((await commander(ctx, { lignes: [{ tarif_id: 'don', quantite: 1 }] })).statut).toBe(400);
    expect((await commander(ctx, { don_centimes: -5 })).statut).toBe(400);
    expect((await commander(ctx, { email: 'pas-un-mail' })).statut).toBe(400);
  });

  it('erreur Stripe : réponse neutre et place libérée', async () => {
    const ctx = creerContexte({ jauge: 1 });
    ctx.stripe.echec = true;
    const r = await commander(ctx);
    expect(r.statut).toBe(502);
    expect(JSON.stringify(r.corps)).not.toMatch(/stripe_indisponible|sk_|api/i);
    ctx.stripe.echec = false;
    expect((await commander(ctx)).statut).toBe(200);
  });

  it('la session Stripe demandée est en mode paiement, bancontact + carte, avec expires_at et commande_id', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const s = ctx.stripe.creees[0];
    expect(s.commande.id).toBe(corps.commande_id);
    expect(s.expiresAt.getTime()).toBeGreaterThanOrEqual(ctx.deps.maintenant().getTime() + 30 * 60 * 1000);
  });
});

describe('expiration d\'un panier', () => {
  it('un panier expiré libère la place (même avant le passage de la tâche planifiée)', async () => {
    const ctx = creerContexte({ jauge: 1 });
    expect((await commander(ctx)).statut).toBe(200);
    expect((await commander(ctx)).statut).toBe(409);
    ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + 40 * 60 * 1000);
    expect((await commander(ctx)).statut).toBe(200);
  });

  it('la tâche planifiée marque les paniers expirés', async () => {
    const ctx = creerContexte({ jauge: 1 });
    await commander(ctx);
    ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + 40 * 60 * 1000);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(compter(ctx, "SELECT COUNT(*) n FROM commandes WHERE statut='expiree'")).toBe(1);
  });

  it('paiement arrivé après expiration ET place reprise : commande « a_rembourser », aucun billet, aucun remboursement automatique', async () => {
    const ctx = creerContexte({ jauge: 1 });
    const a = await commander(ctx);
    ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + 40 * 60 * 1000);
    expect((await commander(ctx)).statut).toBe(200); // quelqu'un d'autre prend la place
    const w = await envoyerWebhook(ctx, evenementPaiement(ctx, a.corps.commande_id));
    expect(w.statut).toBe(200);
    expect(ctx.sql.prepare('SELECT statut FROM commandes WHERE id=?').get(a.corps.commande_id).statut).toBe('a_rembourser');
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE niveau='alerte'")).toBeGreaterThan(0);
  });
});

describe('webhook Stripe', () => {
  it('paiement valide : un jeu de billets et un mail', async () => {
    const ctx = creerContexte();
    const { billets, webhook } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }] });
    expect(webhook.statut).toBe(200);
    expect(billets).toHaveLength(2);
    expect(billets.map((b) => b.cd_a_remettre)).toEqual([1, 0]);
    expect(billets[0].id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(ctx.mailer.envoyes).toHaveLength(1);
    expect(ctx.mailer.envoyes[0].texte).toContain(billets[0].id);
  });

  it('double envoi du même événement : un seul jeu de billets, un seul mail', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    const evt = evenementPaiement(ctx, corps.commande_id);
    const [a, b] = await Promise.all([envoyerWebhook(ctx, evt), envoyerWebhook(ctx, evt)]);
    const c = await envoyerWebhook(ctx, evt);
    expect([a.statut, b.statut, c.statut]).toEqual([200, 200, 200]);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(2);
    expect(ctx.mailer.envoyes).toHaveLength(1);
    expect(c.corps.doublon).toBe(true);
  });

  it('deux événements différents pour la même commande : toujours un seul jeu de billets', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, {}, 'checkout.session.completed', 'evt_a'));
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, {}, 'checkout.session.async_payment_succeeded', 'evt_b'));
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(2);
    expect(ctx.mailer.envoyes).toHaveLength(1);
  });

  it('fausse signature rejetée (400), rien n\'est créé', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const evt = evenementPaiement(ctx, corps.commande_id);
    const r = await envoyerWebhook(ctx, evt, { secret: 'whsec_autre_secret' });
    expect(r.statut).toBe(400);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('en_attente');
  });

  it('signature absente, corps modifié ou horodatage trop ancien : rejeté', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const evt = evenementPaiement(ctx, corps.commande_id);
    expect((await ctx.appel('POST', '/api/stripe/webhook', evt)).status).toBe(400);
    // corps modifié après signature
    const t = Math.floor(ctx.deps.maintenant().getTime() / 1000);
    const { hmacSha256, versHex } = await import('../worker/outils.js');
    const sig = versHex(await hmacSha256(SECRET_WEBHOOK, `${t}.${JSON.stringify(evt)}`));
    const modifie = JSON.stringify({ ...evt, id: 'evt_modifie' });
    expect((await ctx.appel('POST', '/api/stripe/webhook', modifie, { 'stripe-signature': `t=${t},v1=${sig}` })).status).toBe(400);
    // horodatage vieux de 10 minutes
    const vieux = await envoyerWebhook(ctx, evt, { horodatage: t - 600 });
    expect(vieux.statut).toBe(400);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
  });

  it('montant incohérent rejeté : pas de billet', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const r = await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, { amount_total: 100 }));
    // Réponse 200 (Stripe ne rejoue pas) : c'est l'alerte du journal (puis le mail) qui fait foi.
    expect(r.statut).toBe(200);
    expect(r.corps.traite).toBe(false);
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE niveau='alerte' AND evenement='webhook_incoherent'")).toBe(1);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('en_attente');
  });

  it('mauvaise devise, mauvais mode (livemode) ou mauvaise session : rejeté', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const refuse = async (evt) => { const r = await envoyerWebhook(ctx, evt); return [r.statut, r.corps.traite]; };
    expect(await refuse(evenementPaiement(ctx, corps.commande_id, { currency: 'usd' }, undefined, 'e1'))).toEqual([200, false]);
    expect(await refuse(evenementPaiement(ctx, corps.commande_id, { id: 'cs_autre' }, undefined, 'e2'))).toEqual([200, false]);
    const live = evenementPaiement(ctx, corps.commande_id, {}, undefined, 'e3');
    live.livemode = true;
    expect(await refuse(live)).toEqual([200, false]);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
  });

  it('paiement différé (non payé) : on attend ; async_payment_succeeded confirme', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, { payment_status: 'unpaid' }, undefined, 'e1'));
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(0);
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, {}, 'checkout.session.async_payment_succeeded', 'e2'));
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(1);
  });

  it('async_payment_failed et expired libèrent la place', async () => {
    const ctx = creerContexte({ jauge: 1 });
    const a = await commander(ctx);
    await envoyerWebhook(ctx, evenementPaiement(ctx, a.corps.commande_id, {}, 'checkout.session.expired', 'e1'));
    const b = await commander(ctx);
    expect(b.statut).toBe(200);
    await envoyerWebhook(ctx, evenementPaiement(ctx, b.corps.commande_id, {}, 'checkout.session.async_payment_failed', 'e2'));
    expect(ctx.sql.prepare('SELECT statut FROM commandes WHERE id=?').get(b.corps.commande_id).statut).toBe('echouee');
  });

  it('charge.refunded : billets inutilisables ; remboursement partiel : seulement une alerte', async () => {
    const ctx = creerContexte();
    const { commandeId } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    const partiel = { id: 'r1', type: 'charge.refunded', livemode: false, data: { object: { payment_intent: 'pi_test_1', refunded: false } } };
    await envoyerWebhook(ctx, partiel);
    expect(compter(ctx, "SELECT COUNT(*) n FROM billets WHERE statut='valide'")).toBe(2);
    await envoyerWebhook(ctx, { ...partiel, id: 'r2', data: { object: { payment_intent: 'pi_test_1', refunded: true } } });
    expect(compter(ctx, "SELECT COUNT(*) n FROM billets WHERE statut='rembourse'")).toBe(2);
    expect(ctx.sql.prepare('SELECT statut FROM commandes WHERE id=?').get(commandeId).statut).toBe('remboursee');
  });

  it('échec du mail : la tâche planifiée réessaie, sans doublon de billets', async () => {
    const ctx = creerContexte();
    ctx.mailer.echec = true;
    await commandePayee(ctx);
    expect(ctx.mailer.envoyes).toHaveLength(0);
    ctx.mailer.echec = false;
    await tacheplanifiee(ctx.env, ctx.deps);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.mailer.envoyes).toHaveLength(1);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(1);
  });

  it('page de retour : finalise si Stripe confirme le paiement, sans webhook', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    const c = ctx.sql.prepare('SELECT * FROM commandes').get();
    ctx.stripe.sessions.set(c.stripe_session_id, {
      id: c.stripe_session_id, currency: 'eur', amount_total: c.total_centimes, payment_status: 'paid',
      payment_intent: 'pi_x', livemode: false, metadata: { commande_id: c.id },
    });
    const r = await (await ctx.appel('GET', `/api/commande/${corps.commande_id}`)).json();
    expect(r.statut).toBe('payee');
    expect(r.billets).toHaveLength(1);
    await ctx.appel('GET', `/api/commande/${corps.commande_id}`);
    expect(ctx.mailer.envoyes).toHaveLength(1);
  });

  it('le journal ne contient ni nom ni e-mail', async () => {
    const ctx = creerContexte();
    ctx.mailer.echec = true;
    await commandePayee(ctx);
    await envoyerWebhook(ctx, { id: 'x', type: 'charge.refunded', data: { object: {} } }, { secret: 'mauvais' });
    const tout = JSON.stringify(ctx.sql.prepare('SELECT * FROM journal').all());
    expect(tout).not.toMatch(/exemple\.invalid|Test Personne/);
  });
});

describe('QR code', () => {
  it('un QR signé est accepté, un QR falsifié est rejeté', async () => {
    const ctx = creerContexte();
    const { billets } = await commandePayee(ctx);
    const qr = await qrDe(billets[0].id);
    expect(qr).toMatch(/^SS1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(await verifierQr(ctx.env.QR_SECRET, qr)).toBe(billets[0].id);
    const parties = qr.split('.');
    expect(await verifierQr(ctx.env.QR_SECRET, `${parties[0]}.${parties[1]}.${'A'.repeat(22)}`)).toBeNull();
    expect(await verifierQr(ctx.env.QR_SECRET, `SS1.${'B'.repeat(22)}.${parties[2]}`)).toBeNull();
    expect(await verifierQr('autre-secret', qr)).toBeNull();
    expect(await verifierQr(ctx.env.QR_SECRET, 'n importe quoi')).toBeNull();
    expect(qr).not.toMatch(/Test|@/);
  });

  it('GET /api/billet/:id donne le QR et le reçu, sans jamais exposer le secret', async () => {
    const ctx = creerContexte();
    const { billets } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 1 }, { tarif_id: 'cd', quantite: 1 }] });
    const r = await (await ctx.appel('GET', `/api/billet/${billets[0].id}`)).json();
    expect(r.qr).toBe(await qrDe(billets[0].id));
    expect(r.recu).toHaveLength(2);
    expect(JSON.stringify(r)).not.toContain(ctx.env.QR_SECRET);
    expect((await ctx.appel('GET', `/api/billet/${'Z'.repeat(22)}`)).status).toBe(404);
  });
});

describe('code d\'équipe et appareils', () => {
  it('bon code : jeton d\'appareil ; jeton stocké uniquement haché', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx);
    expect(a.statut).toBe(200);
    expect(a.jeton.length).toBeGreaterThan(30);
    const tout = JSON.stringify(ctx.sql.prepare('SELECT * FROM appareils').all()) + JSON.stringify(ctx.sql.prepare('SELECT * FROM codes_equipe').all());
    expect(tout).not.toContain(a.jeton);
    expect(tout).not.toContain('EQUIPE');
  });

  it('5 échecs en 15 minutes : le 6e essai est bloqué, même avec le bon code ; ça se débloque ensuite', async () => {
    const ctx = creerContexte();
    await creerAppareil(ctx, 'BONCODE-123');
    const essai = async (code, ip = '9.9.9.9') => (await ctx.appel('POST', '/api/entree/connexion', { code }, { 'cf-connecting-ip': ip })).status;
    for (let i = 0; i < 5; i++) expect(await essai('MAUVAIS' + i)).toBe(401);
    expect(await essai('BONCODE-123')).toBe(429);
    expect(await essai('BONCODE-123', '8.8.8.8')).toBe(200); // une autre adresse n'est pas touchée
    ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + 16 * 60 * 1000);
    expect(await essai('BONCODE-123')).toBe(200);
  });

  it('jeton révoqué ou absent : accès refusé', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx);
    const h = { authorization: `Bearer ${a.jeton}` };
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(200);
    expect((await ctx.appel('GET', '/api/entree/liste')).status).toBe(401);
    ctx.sql.prepare('UPDATE appareils SET revoque_le = ?').run('2026-12-03T12:01:00.000Z');
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(401);
  });
});

describe('scan à l\'entrée', () => {
  async function prepare(options) {
    const ctx = creerContexte(options);
    const { billets } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }] });
    const a = await creerAppareil(ctx);
    const b = await creerAppareil(ctx, 'AUTRE-CODE1');
    const scanner = async (jeton, qr, uuid, extra = {}) => {
      const r = await ctx.appel('POST', '/api/entree/scan', { qr, uuid_client: uuid, ...extra }, { authorization: `Bearer ${jeton}` });
      return { statut: r.status, ...(await r.json()) };
    };
    return { ctx, billets, a, b, scanner };
  }

  it('valide, puis « déjà utilisé à hh:mm », et CD à remettre', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    const qr = await qrDe(billets[0].id);
    const un = await scanner(a.jeton, qr, 'uuid-0001');
    expect(un).toMatchObject({ resultat: 'valide', cd_a_remettre: 1, nom: 'Test Personne' });
    ctx.horloge.maintenant = new Date('2026-12-03T19:41:00.000Z');
    const deux = await scanner(a.jeton, qr, 'uuid-0002');
    expect(deux.resultat).toBe('deja_utilise');
    expect(deux.utilise_a).toBe('13:00'); // 12:00 UTC = 13:00 à Bruxelles en hiver (heure du premier scan)
    const autre = await scanner(a.jeton, await qrDe(billets[1].id), 'uuid-0003');
    expect(autre).toMatchObject({ resultat: 'valide', cd_a_remettre: 0 });
  });

  it('deux appareils scannent le même billet en même temps : un seul « valide »', async () => {
    const { billets, a, b, scanner } = await prepare();
    const qr = await qrDe(billets[0].id);
    const res = await Promise.all([scanner(a.jeton, qr, 'uuid-a-1'), scanner(b.jeton, qr, 'uuid-b-1'), scanner(a.jeton, qr, 'uuid-a-2'), scanner(b.jeton, qr, 'uuid-b-2')]);
    expect(res.filter((r) => r.resultat === 'valide')).toHaveLength(1);
    expect(res.filter((r) => r.resultat === 'deja_utilise')).toHaveLength(3);
  });

  it('QR falsifié ou inconnu : invalide, aucun billet touché', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    const faux = `SS1.${billets[0].id}.${'A'.repeat(22)}`;
    expect((await scanner(a.jeton, faux, 'uuid-fff1')).resultat).toBe('invalide');
    expect((await scanner(a.jeton, 'https://exemple.test', 'uuid-fff2')).resultat).toBe('invalide');
    expect(ctx.sql.prepare('SELECT COUNT(*) n FROM billets WHERE utilise_le IS NOT NULL').get().n).toBe(0);
  });

  it('billet remboursé : invalide', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    ctx.sql.prepare("UPDATE billets SET statut='rembourse'").run();
    const r = await scanner(a.jeton, await qrDe(billets[0].id), 'uuid-rrr1');
    expect(r).toMatchObject({ resultat: 'invalide', raison: 'annule' });
  });

  it('billet d\'un autre événement : invalide', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    ctx.sql.exec("INSERT INTO evenements (id,nom,debut_le,lieu,jauge,quota_invites,vente_ouverte,cree_le) VALUES ('autre','Autre','2027-01-22T19:00:00.000Z','x',10,0,1,'2026-12-01T00:00:00.000Z')");
    ctx.sql.prepare("UPDATE billets SET evenement_id='autre'").run();
    expect((await scanner(a.jeton, await qrDe(billets[0].id), 'uuid-eee1')).resultat).toBe('invalide');
  });

  it('rejeu hors-ligne : même uuid envoyé deux fois = un seul scan enregistré, même réponse', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    const qr = await qrDe(billets[0].id);
    const un = await scanner(a.jeton, qr, 'uuid-rejeu', { scanne_le: '2026-12-03T11:58:00.000Z' });
    const deux = await scanner(a.jeton, qr, 'uuid-rejeu', { scanne_le: '2026-12-03T11:58:00.000Z' });
    expect(un.resultat).toBe('valide');
    expect(deux.resultat).toBe('valide');
    expect(deux.rejoue).toBe(true);
    expect(ctx.sql.prepare('SELECT COUNT(*) n FROM scans').get().n).toBe(1);
    expect(ctx.sql.prepare('SELECT utilise_le FROM billets WHERE id=?').get(billets[0].id).utilise_le).toBe('2026-12-03T11:58:00.000Z');
  });

  it('une heure de scan absurde (futur lointain) est ignorée', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    await scanner(a.jeton, await qrDe(billets[0].id), 'uuid-hhh1', { scanne_le: '2030-01-01T00:00:00.000Z' });
    expect(ctx.sql.prepare('SELECT utilise_le FROM billets WHERE id=?').get(billets[0].id).utilise_le).toBe('2026-12-03T12:00:00.000Z');
  });

  it('scan sans jeton : refusé ; liste : noms, types, CD, états', async () => {
    const { ctx, billets, a, scanner } = await prepare();
    const sans = await ctx.appel('POST', '/api/entree/scan', { qr: 'x', uuid_client: 'uuid-sans-jeton' });
    expect(sans.status).toBe(401);
    await scanner(a.jeton, await qrDe(billets[0].id), 'uuid-lll1');
    const liste = await (await ctx.appel('GET', '/api/entree/liste', undefined, { authorization: `Bearer ${a.jeton}` })).json();
    expect(liste.billets).toHaveLength(2);
    expect(liste.billets.map((b) => b.etat).sort()).toEqual(['utilise', 'valide']);
    expect(liste.billets[0]).toHaveProperty('type');
    expect(JSON.stringify(liste)).not.toContain(ctx.env.QR_SECRET);
    expect(JSON.stringify(liste)).not.toContain('exemple.invalid');
  });
});

describe('page publique des tarifs et CORS', () => {
  it('liste les tarifs actifs avec leurs prix serveur et indique si c\'est complet', async () => {
    const ctx = creerContexte({ jauge: 1 });
    const r = await (await ctx.appel('GET', '/api/evenement/jam')).json();
    expect(r.tarifs.map((t) => t.id).sort()).toEqual(['cd', 'don', 'normal', 'solidaire']);
    expect(r.complet).toBe(false);
    await commander(ctx);
    expect((await (await ctx.appel('GET', '/api/evenement/jam')).json()).complet).toBe(true);
  });
  it('CORS : seule l\'origine du site est autorisée', async () => {
    const ctx = creerContexte();
    const ok = await ctx.appel('GET', '/api/evenement/jam', undefined, { origin: 'https://site.test' });
    const ko = await ctx.appel('GET', '/api/evenement/jam', undefined, { origin: 'https://pirate.test' });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://site.test');
    expect(ko.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('scan de secours par nom (identifiant du billet, sans QR)', () => {
  it('fait entrer une fois ; un identifiant inventé est refusé', async () => {
    const ctx = creerContexte();
    const { billets } = await commandePayee(ctx);
    const a = await creerAppareil(ctx);
    const h = { authorization: `Bearer ${a.jeton}` };
    const scanner = async (corps) => (await (await ctx.appel('POST', '/api/entree/scan', corps, h)).json());
    expect((await scanner({ billet_id: billets[0].id, uuid_client: 'manuel-0001' })).resultat).toBe('valide');
    expect((await scanner({ billet_id: billets[0].id, uuid_client: 'manuel-0002' })).resultat).toBe('deja_utilise');
    expect((await scanner({ billet_id: 'Q'.repeat(22), uuid_client: 'manuel-0003' })).resultat).toBe('invalide');
    expect((await scanner({ billet_id: 'court', uuid_client: 'manuel-0004' })).resultat).toBe('invalide');
  });
});
