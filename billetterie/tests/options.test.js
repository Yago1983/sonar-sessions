// Tests des options de vente ajoutées le 10/12/2026 : ouverture programmée, quota par tarif, tarifs à code,
// remarque, newsletter, provenance. Données fictives, aucun appel réel.
import { describe, expect, it } from 'vitest';
import { creerContexte } from './aide.js';
import { hacherCodeTarif } from '../worker/outils.js';

const base = { evenement_id: 'jam', nom: 'Test', email: 'a@test.invalid' };
const commande = (lignes, plus = {}) => ({ ...base, lignes, ...plus });

describe('ouverture et fermeture programmées', () => {
  it('refuse avant l\'ouverture, accepte après, refuse après la fermeture', async () => {
    const c = creerContexte();
    c.sql.exec("UPDATE evenements SET vente_ouvre_le = '2026-12-03T13:00:00.000Z', vente_ferme_le = '2026-12-03T15:00:00.000Z'");
    const l = [{ tarif_id: 'solidaire', quantite: 1 }];
    expect((await c.appel('POST', '/api/commande', commande(l))).status).toBe(409); // 12:00 : trop tôt
    const e1 = await (await c.appel('GET', '/api/evenement/jam')).json();
    expect(e1.evenement.vente_ouverte).toBe(false);
    expect(e1.evenement.ouvre_le).toBe('2026-12-03T13:00:00.000Z');
    c.horloge.maintenant = new Date('2026-12-03T13:00:01.000Z');
    expect((await c.appel('POST', '/api/commande', commande(l))).status).toBe(200);
    expect((await (await c.appel('GET', '/api/evenement/jam')).json()).evenement.vente_ouverte).toBe(true);
    c.horloge.maintenant = new Date('2026-12-03T15:00:00.000Z');
    expect((await c.appel('POST', '/api/commande', commande(l))).status).toBe(409);
  });

  it('l\'interrupteur « fermé » l\'emporte toujours', async () => {
    const c = creerContexte();
    c.sql.exec("UPDATE evenements SET vente_ouverte = 0, vente_ouvre_le = '2026-01-01T00:00:00.000Z'");
    expect((await c.appel('POST', '/api/commande', commande([{ tarif_id: 'solidaire', quantite: 1 }]))).status).toBe(409);
  });
});

describe('quota par tarif', () => {
  it('limite un tarif sans bloquer les autres, et libère la réservation refusée', async () => {
    const c = creerContexte({ jauge: 20 });
    c.sql.exec("UPDATE tarifs SET quota = 2 WHERE id = 'solidaire'");
    expect((await c.appel('POST', '/api/commande', commande([{ tarif_id: 'solidaire', quantite: 2 }]))).status).toBe(200);
    const refus = await c.appel('POST', '/api/commande', commande([{ tarif_id: 'solidaire', quantite: 1 }]));
    expect(refus.status).toBe(409);
    expect((await c.appel('POST', '/api/commande', commande([{ tarif_id: 'normal', quantite: 1 }]))).status).toBe(200);
    // la commande refusée ne garde pas de place
    const n = c.sql.prepare("SELECT COUNT(*) AS n FROM commandes WHERE statut = 'en_attente'").get().n;
    expect(n).toBe(2);
    const e = await (await c.appel('GET', '/api/evenement/jam')).json();
    expect(e.tarifs.find((t) => t.id === 'solidaire').epuise).toBe(true);
    expect(e.tarifs.find((t) => t.id === 'normal').epuise).toBeUndefined();
  });
});

describe('tarifs à code', () => {
  async function avecCode() {
    const c = creerContexte({ envSupp: { CODE_SECRET: 'secret-de-code-de-test' } });
    const h = await hacherCodeTarif('secret-de-code-de-test', 'ADHERENT25');
    c.sql.prepare("INSERT INTO tarifs (id, evenement_id, nom, type, prix_centimes, taux_tva_bp, actif, code_acces_hash) VALUES ('adh','jam','Adhérent','billet',800,600,1,?)").run(h);
    return c;
  }
  it('invisible sans code, visible avec, achetable seulement avec', async () => {
    const c = await avecCode();
    const sans = await (await c.appel('GET', '/api/evenement/jam')).json();
    expect(sans.tarifs.some((t) => t.id === 'adh')).toBe(false);
    const avec = await (await c.appel('GET', '/api/evenement/jam', undefined, { 'x-code-acces': 'adherent-25' })).json();
    expect(avec.tarifs.find((t) => t.id === 'adh').reserve).toBe(true);
    const l = [{ tarif_id: 'adh', quantite: 1 }];
    expect((await c.appel('POST', '/api/commande', commande(l))).status).toBe(400);
    expect((await c.appel('POST', '/api/commande', commande(l, { code_acces: 'mauvais' }))).status).toBe(400);
    expect((await c.appel('POST', '/api/commande', commande(l, { code_acces: 'ADHERENT25' }))).status).toBe(200);
    const total = c.sql.prepare("SELECT total_centimes AS t FROM commandes ORDER BY cree_le DESC LIMIT 1").get().t;
    expect(total).toBe(800);
  });
  it('les mauvais codes sont limités par adresse', async () => {
    const c = await avecCode();
    const ip = { 'cf-connecting-ip': '203.0.113.9', 'x-code-acces': 'faux-code' };
    let dernier = 0;
    for (let i = 0; i < 12; i++) dernier = (await c.appel('GET', '/api/evenement/jam', undefined, ip)).status;
    expect(dernier).toBe(429);
  });
});

describe('remarque, newsletter, provenance', () => {
  it('enregistre la remarque (nettoyée), la case newsletter et la provenance', async () => {
    const c = creerContexte();
    const r = await c.appel('POST', '/api/commande', commande([{ tarif_id: 'solidaire', quantite: 1 }],
      { remarque: 'Place PMR svp\u0000', newsletter: true, source: 'Instagram' }));
    expect(r.status).toBe(200);
    const l = c.sql.prepare('SELECT remarque, newsletter, source FROM commandes').get();
    expect(l.remarque).toBe('Place PMR svp');
    expect(l.newsletter).toBe(1);
    expect(l.source).toBe('instagram');
  });
  it('ignore une provenance bizarre et une newsletter non booléenne', async () => {
    const c = creerContexte();
    await c.appel('POST', '/api/commande', commande([{ tarif_id: 'solidaire', quantite: 1 }], { source: '<script>', newsletter: 'oui' }));
    const l = c.sql.prepare('SELECT newsletter, source FROM commandes').get();
    expect(l.newsletter).toBe(0);
    expect(l.source).toBeNull();
  });
});
