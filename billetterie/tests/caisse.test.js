// Rôles des appareils (scan / caisse) et vente sur place. Données fictives, faux Stripe, faux mail.
import { describe, it, expect } from 'vitest';
import { creerContexte, creerAppareil, envoyerWebhook, evenementPaiement } from './aide.js';

const aut = (jeton) => ({ authorization: `Bearer ${jeton}` });
const lignes = [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }];

describe('rôles des appareils', () => {
  it('un code « scan » est connecté en rôle scan ; un code « caisse » en rôle caisse', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx, 'CODE-SCAN-0001', 'jam', { role: 'scan' });
    const b = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse', ip: '5.5.5.5' });
    expect(a.role).toBe('scan');
    expect(b.role).toBe('caisse');
  });

  it('un appareil « scan » ne peut ni lister les tarifs de caisse ni vendre (403)', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx, 'CODE-SCAN-0001');
    expect((await ctx.appel('GET', '/api/entree/tarifs', undefined, aut(a.jeton))).status).toBe(403);
    const r = await ctx.appel('POST', '/api/entree/vente', { lignes }, aut(a.jeton));
    expect(r.status).toBe(403);
    expect(ctx.stripe.creees).toHaveLength(0);
    expect(ctx.sql.prepare('SELECT COUNT(*) n FROM commandes').get().n).toBe(0);
  });

  it('sans jeton : 401', async () => {
    const ctx = creerContexte();
    expect((await ctx.appel('POST', '/api/entree/vente', { lignes })).status).toBe(401);
  });

  it('un appareil « scan » peut toujours scanner et lister', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx, 'CODE-SCAN-0001');
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, aut(a.jeton))).status).toBe(200);
  });
});

describe('vente sur place (caisse)', () => {
  it('liste seulement les billets et CD (pas de don)', async () => {
    const ctx = creerContexte();
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    const r = await ctx.appel('GET', '/api/entree/tarifs', undefined, aut(c.jeton));
    const { tarifs } = await r.json();
    expect(tarifs.map((t) => t.id).sort()).toEqual(['cd', 'normal', 'solidaire']);
  });

  it('crée un paiement avec les prix du serveur, même si la vente en ligne est fermée ; sans e-mail', async () => {
    const ctx = creerContexte();
    ctx.sql.exec("UPDATE evenements SET vente_ouverte = 0");
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    const r = await ctx.appel('POST', '/api/entree/vente', { lignes, evenement_id: 'autre', prix: 1 }, aut(c.jeton));
    expect(r.status).toBe(200);
    const corps = await r.json();
    expect(corps.url_paiement).toMatch(/^https:\/\/stripe\.test\/pay\//);
    expect(corps.total_centimes).toBe(2 * 1300 + 1200);
    const cmd = ctx.sql.prepare('SELECT * FROM commandes WHERE id = ?').get(corps.commande_id);
    expect(cmd.canal).toBe('porte');
    expect(cmd.evenement_id).toBe('jam');            // jamais celui envoyé par le client
    expect(cmd.appareil_id).toBe(c.appareil_id);
    expect(cmd.email).toBe('');
    expect(ctx.stripe.creees[0].commande.email).toBe('');
  });

  it('après paiement : billets créés ET déjà validés, aucun mail si pas d\'adresse, jauge respectée', async () => {
    const ctx = creerContexte({ jauge: 3 });
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    const corps = await (await ctx.appel('POST', '/api/entree/vente', { lignes }, aut(c.jeton))).json();
    const w = await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    expect(w.statut).toBe(200);
    const billets = ctx.sql.prepare('SELECT * FROM billets WHERE commande_id = ?').all(corps.commande_id);
    expect(billets).toHaveLength(2);
    expect(billets.every((b) => b.utilise_le && b.utilise_par === c.appareil_id)).toBe(true);
    expect(ctx.mailer.envoyes).toHaveLength(0);
    const etat = await (await ctx.appel('GET', `/api/entree/vente/${corps.commande_id}`, undefined, aut(c.jeton))).json();
    expect(etat.statut).toBe('payee');
    expect(etat.finalisee).toBe(true);
    // 2 places vendues sur 3 : il en reste 1, pas 2
    const trop = await ctx.appel('POST', '/api/entree/vente', { lignes }, aut(c.jeton));
    expect(trop.status).toBe(409);
  });

  it('avec une adresse e-mail valide : le billet est envoyé par mail ; adresse invalide : refus', async () => {
    const ctx = creerContexte();
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    expect((await ctx.appel('POST', '/api/entree/vente', { lignes, email: 'pas-une-adresse' }, aut(c.jeton))).status).toBe(400);
    const corps = await (await ctx.appel('POST', '/api/entree/vente', { lignes, email: 'client@exemple.invalid', nom: 'Client' }, aut(c.jeton))).json();
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    expect(ctx.mailer.envoyes).toHaveLength(1);
    expect(ctx.mailer.envoyes[0].to).toBe('client@exemple.invalid');
  });

  it('une caisse ne voit pas les ventes en ligne ni celles d\'un autre événement', async () => {
    const ctx = creerContexte();
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    const enLigne = await (await ctx.appel('POST', '/api/commande', {
      evenement_id: 'jam', nom: 'X', email: 'x@exemple.invalid', lignes: [{ tarif_id: 'normal', quantite: 1 }] })).json();
    const r = await ctx.appel('GET', `/api/entree/vente/${enLigne.commande_id}`, undefined, aut(c.jeton));
    expect(r.status).toBe(404);
  });

  it('plusieurs ventes sur place d\'affilée ne sont pas bloquées par la limite de paniers par adresse', async () => {
    const ctx = creerContexte({ jauge: 50 });
    const c = await creerAppareil(ctx, 'CODE-CAISSE-001', 'jam', { role: 'caisse' });
    for (let i = 0; i < 6; i++) {
      const r = await ctx.appel('POST', '/api/entree/vente', { lignes: [{ tarif_id: 'normal', quantite: 1 }] }, { ...aut(c.jeton), 'cf-connecting-ip': '7.7.7.7' });
      expect(r.status).toBe(200);
    }
  });
});
