// Administration (/api/admin/...) : accès, création de codes, ventes, renvoi de mail. Données fictives.
import { describe, it, expect } from 'vitest';
import { creerContexte, commander, creerAppareil, envoyerWebhook, evenementPaiement } from './aide.js';

const TOKEN = 'jeton-admin-de-test-0123456789-abcdefghij';
const adm = (t = TOKEN) => ({ authorization: `Bearer ${t}`, 'cf-connecting-ip': '9.9.9.9' });
const ctxAdmin = () => creerContexte({ envSupp: { ADMIN_TOKEN: TOKEN } });

describe('accès administrateur', () => {
  it('sans ADMIN_TOKEN sur le serveur : 404 comme si la route n\'existait pas', async () => {
    const ctx = creerContexte();
    expect((await ctx.appel('GET', '/api/admin/evenements', undefined, adm())).status).toBe(404);
  });
  it('ADMIN_TOKEN trop court : 404', async () => {
    const ctx = creerContexte({ envSupp: { ADMIN_TOKEN: 'court' } });
    expect((await ctx.appel('GET', '/api/admin/evenements', undefined, adm('court'))).status).toBe(404);
  });
  it('mauvais jeton : 401, puis blocage (429) après 5 essais, même avec le bon jeton', async () => {
    const ctx = ctxAdmin();
    for (let i = 0; i < 5; i++) expect((await ctx.appel('GET', '/api/admin/evenements', undefined, adm('x'.repeat(40)))).status).toBe(401);
    expect((await ctx.appel('GET', '/api/admin/evenements', undefined, adm())).status).toBe(429);
    ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + 16 * 60000);
    expect((await ctx.appel('GET', '/api/admin/evenements', undefined, adm())).status).toBe(200);
  });
  it('sans en-tête : 401 ; les mauvais essais admin ne bloquent pas la connexion des équipes', async () => {
    const ctx = ctxAdmin();
    expect((await ctx.appel('GET', '/api/admin/evenements')).status).toBe(401);
    for (let i = 0; i < 5; i++) await ctx.appel('GET', '/api/admin/evenements', undefined, { authorization: 'Bearer ' + 'y'.repeat(40), 'cf-connecting-ip': `7.7.7.${i}` });
    const a = await creerAppareil(ctx, 'CODE-SCAN-0001');
    expect(a.jeton).toBeTruthy();
  });
});

describe('codes d\'équipe créés depuis l\'administration', () => {
  it('crée un code caisse utilisable pour se connecter ; la base ne contient que l\'empreinte', async () => {
    const ctx = ctxAdmin();
    const r = await ctx.appel('POST', '/api/admin/code', { evenement: 'jam', role: 'caisse' }, adm());
    expect(r.status).toBe(201);
    const { code, role } = await r.json();
    expect(role).toBe('caisse');
    expect(code).toHaveLength(10);
    expect(JSON.stringify(ctx.sql.prepare('SELECT * FROM codes_equipe').all())).not.toContain(code);
    const c = await ctx.appel('POST', '/api/entree/connexion', { code, nom_appareil: 'Tel' }, { 'cf-connecting-ip': '4.4.4.4' });
    expect(c.status).toBe(200);
    expect((await c.json()).role).toBe('caisse');
  });
  it('désactiver un code coupe les appareils ; rôle invalide refusé', async () => {
    const ctx = ctxAdmin();
    const { code } = await (await ctx.appel('POST', '/api/admin/code', { evenement: 'jam', role: 'scan' }, adm())).json();
    const co = await (await ctx.appel('POST', '/api/entree/connexion', { code }, { 'cf-connecting-ip': '4.4.4.4' })).json();
    const id = ctx.sql.prepare('SELECT id FROM codes_equipe').get().id;
    expect((await ctx.appel('POST', `/api/admin/code/${id}/desactiver`, {}, adm())).status).toBe(200);
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, { authorization: `Bearer ${co.jeton}` })).status).toBe(401);
    expect((await ctx.appel('POST', '/api/admin/code', { evenement: 'jam', role: 'admin' }, adm())).status).toBe(400);
    expect((await ctx.appel('POST', '/api/admin/code', { evenement: 'inconnu', role: 'scan' }, adm())).status).toBe(404);
  });
  it('retirer un appareil', async () => {
    const ctx = ctxAdmin();
    const a = await creerAppareil(ctx, 'CODE-SCAN-0001');
    expect((await ctx.appel('POST', `/api/admin/appareil/${a.appareil_id}/revoquer`, {}, adm())).status).toBe(200);
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, { authorization: `Bearer ${a.jeton}` })).status).toBe(401);
    expect((await ctx.appel('POST', `/api/admin/appareil/${a.appareil_id}/revoquer`, {}, adm())).status).toBe(404);
  });
});

describe('événements, tarifs, vente', () => {
  it('crée un événement (vente fermée) et un tarif ; refuse les valeurs absurdes', async () => {
    const ctx = ctxAdmin();
    const ev = { id: 'vipers-2027', nom: 'Release Vipers', debut_le: '2027-01-22T19:30:00Z', lieu: 'Sauvenière', jauge: 250, quota_invites: 20 };
    expect((await ctx.appel('POST', '/api/admin/evenement', ev, adm())).status).toBe(200);
    expect((await ctx.appel('POST', '/api/admin/evenement', ev, adm())).status).toBe(409);
    expect((await ctx.appel('POST', '/api/admin/evenement', { ...ev, id: 'x y' }, adm())).status).toBe(400);
    expect((await ctx.appel('POST', '/api/admin/evenement', { ...ev, id: 'e2', jauge: 0 }, adm())).status).toBe(400);
    expect(ctx.sql.prepare("SELECT vente_ouverte v FROM evenements WHERE id='vipers-2027'").get().v).toBe(0);
    const t = { id: 'vip-normal', evenement: 'vipers-2027', nom: 'Normal', type: 'billet', prix_centimes: 1300, taux_tva_bp: 600 };
    expect((await ctx.appel('POST', '/api/admin/tarif', t, adm())).status).toBe(200);
    expect((await ctx.appel('POST', '/api/admin/tarif', { ...t, id: 'bad', taux_tva_bp: 777 }, adm())).status).toBe(400);
    expect((await ctx.appel('POST', '/api/admin/tarif', { ...t, id: 'bad2', prix_centimes: 0 }, adm())).status).toBe(400);
  });
  it('ouvrir / fermer la vente et activer / désactiver un tarif', async () => {
    const ctx = ctxAdmin();
    await ctx.appel('POST', '/api/admin/evenement/jam/vente', { ouverte: false }, adm());
    expect((await commander(ctx)).statut).toBe(409);
    await ctx.appel('POST', '/api/admin/evenement/jam/vente', { ouverte: true }, adm());
    expect((await commander(ctx)).statut).toBe(200);
    await ctx.appel('POST', '/api/admin/tarif/normal/actif', { actif: false }, adm());
    expect(ctx.sql.prepare("SELECT actif a FROM tarifs WHERE id='normal'").get().a).toBe(0);
  });
  it('vue d\'ensemble : vendus, entrés, chiffre ; liste des commandes', async () => {
    const ctx = ctxAdmin();
    const { corps } = await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    const r = await (await ctx.appel('GET', '/api/admin/evenement/jam', undefined, adm())).json();
    expect(r.stats.vendus_en_ligne).toBe(2);
    expect(r.stats.chiffre_centimes).toBe(2600);
    expect(r.stats.entres).toBe(0);
    expect(r.commandes).toHaveLength(1);
    expect(r.codes).toEqual([]);
    const l = await (await ctx.appel('GET', '/api/admin/evenements', undefined, adm())).json();
    expect(l.evenements[0].stats.vendus_en_ligne).toBe(2);
  });
});

describe('renvoi du mail', () => {
  it('renvoie le mail, à une autre adresse si demandé ; refuse une commande non payée', async () => {
    const ctx = ctxAdmin();
    const { corps } = await commander(ctx);
    expect((await ctx.appel('POST', `/api/admin/commande/${corps.commande_id}/renvoyer-mail`, {}, adm())).status).toBe(409);
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    const avant = ctx.mailer.envoyes.length;
    const r = await ctx.appel('POST', `/api/admin/commande/${corps.commande_id}/renvoyer-mail`, { email: 'nouveau@exemple.invalid' }, adm());
    expect((await r.json()).envoye).toBe(true);
    expect(ctx.mailer.envoyes.length).toBe(avant + 1);
    expect(ctx.mailer.envoyes.at(-1).to).toBe('nouveau@exemple.invalid');
    expect((await ctx.appel('POST', `/api/admin/commande/${corps.commande_id}/renvoyer-mail`, { email: 'pas-un-mail' }, adm())).status).toBe(400);
  });
});

describe('liste de secours', () => {
  it('liste les billets valides par nom, sans identifiant complet', async () => {
    const ctx = ctxAdmin();
    const { corps } = await commander(ctx, { nom: 'Zoé Test', lignes: [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }] });
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    const r = await (await ctx.appel('GET', '/api/admin/evenement/jam/liste', undefined, adm())).json();
    expect(r.billets).toHaveLength(2);
    expect(r.billets[0].ref).toHaveLength(6);
    expect(r.billets.reduce((n, b) => n + b.cd, 0)).toBe(1);
    expect((await ctx.appel('GET', '/api/admin/evenement/inconnu/liste', undefined, adm())).status).toBe(404);
    expect((await ctx.appel('GET', '/api/admin/evenement/jam/liste')).status).toBe(401);
  });
});

describe('export comptable', () => {
  it('exporte les lignes payées de l\'événement, sans nom ni e-mail', async () => {
    const ctx = ctxAdmin();
    const { corps } = await commander(ctx, { nom: 'Zoé Secrète', email: 'secret@exemple.invalid', lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    const r = await ctx.appel('GET', '/api/admin/evenement/jam/export', undefined, adm());
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/csv');
    const t = await r.text();
    expect(t).toContain('Billet normal');
    expect(t).not.toContain('Secrète');
    expect(t).not.toContain('secret@');
    const autre = await (await ctx.appel('GET', '/api/admin/evenement/autre/export', undefined, adm())).text();
    expect(autre.trim().split('\n')).toHaveLength(1);
    expect((await ctx.appel('GET', '/api/admin/evenement/jam/export')).status).toBe(401);
  });
});
