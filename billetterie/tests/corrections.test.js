// Tests des corrections demandées par le relecteur de sécurité (un test au moins par correction).
// Toutes les données sont fictives ; aucun appel réel (faux Stripe, faux mail, fausse base).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  avancer, commandePayee, commander, creerAppareil, creerContexte, envoyerWebhook, evenementPaiement, qrDe,
  SECRET_QR, stripeDitPaye,
} from './aide.js';
import { tacheplanifiee } from '../worker/index.js';
import { ESSAIS_MAIL_MAX, finaliser } from '../worker/finaliser.js';
import { MAX_PANIERS_PAR_EVENEMENT, MAX_PANIERS_PAR_IP } from '../worker/commande.js';
import { authentifierAppareil, hacherCode, MAX_ECHECS_GLOBAL } from '../worker/entree.js';
import { ALPHABET_CODE, bilanEntreesVersTexte, construireSqlRevocation, genererCode, REQUETE_BILAN_ENTREES, refuserCode } from '../worker/admin.js';
import { lignesVersCsv } from '../worker/export.js';
import { secretCode, secretIp, secretQr, empreinteIp } from '../worker/secrets.js';
import { MOIS_AVANT_ANONYMISATION } from '../worker/rgpd.js';

const compter = (ctx, sql, ...a) => ctx.sql.prepare(sql).get(...a).n;
const ALERTE = 'alerte-organisateur@exemple.invalid';
const avecAlerte = { envSupp: { ALERTE_EMAIL: ALERTE } };

// ---------------------------------------------------------------- 1. tâche planifiée et Stripe
describe('1. tâche planifiée : Stripe est interrogé avant d\'expirer un panier', () => {
  it('panier périmé mais payé chez Stripe : finalisé (billets + mail), jamais passé en « expirée »', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    stripeDitPaye(ctx, corps.commande_id);
    avancer(ctx, 40);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('payee');
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(1);
    expect(ctx.mailer.envoyes).toHaveLength(1);
  });

  it('panier périmé, Stripe dit « non payé » : expiré ; Stripe injoignable : on attend (pas expiré)', async () => {
    const ctx = creerContexte();
    await commander(ctx);
    avancer(ctx, 40);
    const vrai = ctx.stripe.recupererSession;
    ctx.stripe.recupererSession = async () => { throw new Error('stripe_indisponible'); };
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('en_attente');
    ctx.stripe.recupererSession = vrai;
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('expiree');
  });

  it('paiement tardif (commande expirée depuis moins de 24 h) rattrapé : billets et mail', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    avancer(ctx, 40);
    await tacheplanifiee(ctx.env, ctx.deps); // expirée, rien de payé
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('expiree');
    stripeDitPaye(ctx, corps.commande_id);
    avancer(ctx, 61);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('payee');
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(1);
    expect(ctx.mailer.envoyes).toHaveLength(1);
  });

  it('paiement tardif alors que la place a été reprise : « a_rembourser », alerte, aucun billet', async () => {
    const ctx = creerContexte({ jauge: 1 });
    const a = await commander(ctx);
    avancer(ctx, 40);
    await tacheplanifiee(ctx.env, ctx.deps);
    const b = await commander(ctx); // quelqu'un d'autre prend la place...
    await envoyerWebhook(ctx, evenementPaiement(ctx, b.corps.commande_id)); // ... et la paie
    stripeDitPaye(ctx, a.corps.commande_id);
    avancer(ctx, 61);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes WHERE id=?').get(a.corps.commande_id).statut).toBe('a_rembourser');
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets WHERE commande_id = ?', a.corps.commande_id)).toBe(0);
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE evenement='paiement_sans_place_a_rembourser'")).toBe(1);
  });

  it('commande expirée depuis plus de 24 h : plus revérifiée', async () => {
    const ctx = creerContexte();
    const { corps } = await commander(ctx);
    avancer(ctx, 40);
    await tacheplanifiee(ctx.env, ctx.deps);
    stripeDitPaye(ctx, corps.commande_id);
    avancer(ctx, 25 * 60);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT statut FROM commandes').get().statut).toBe('expiree');
  });
});

// ---------------------------------------------------------------- 2. alertes par e-mail
describe('2. les alertes sortent de D1 par e-mail récapitulatif', () => {
  it('place reprise : un e-mail à ALERTE_EMAIL, avec l\'identifiant de commande et sans donnée personnelle ; une seule fois', async () => {
    const ctx = creerContexte({ jauge: 1, ...avecAlerte });
    const a = await commander(ctx);
    avancer(ctx, 40);
    await commander(ctx);
    await envoyerWebhook(ctx, evenementPaiement(ctx, a.corps.commande_id)); // paiement tardif, place reprise
    await tacheplanifiee(ctx.env, ctx.deps);
    const alertes = ctx.mailer.envoyes.filter((m) => m.to === ALERTE);
    expect(alertes).toHaveLength(1);
    expect(alertes[0].texte).toContain(a.corps.commande_id);
    expect(alertes[0].texte).toContain('paiement_sans_place_a_rembourser');
    expect(alertes[0].texte + alertes[0].html + alertes[0].sujet).not.toMatch(/Test Personne|test@exemple\.invalid/);
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE evenement='paiement_sans_place_a_rembourser' AND alerte_envoyee_le IS NOT NULL")).toBe(1);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.mailer.envoyes.filter((m) => m.to === ALERTE)).toHaveLength(1);
  });

  it('webhook incohérent, remboursement partiel et litige : tous dans le même récapitulatif', async () => {
    const ctx = creerContexte(avecAlerte);
    const { commandeId } = await commandePayee(ctx);
    const { corps } = await commander(ctx);
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, { amount_total: 1 }, undefined, 'e_incoh'));
    await envoyerWebhook(ctx, { id: 'r1', type: 'charge.refunded', livemode: false, data: { object: { payment_intent: 'pi_test_1', refunded: false } } });
    await envoyerWebhook(ctx, { id: 'd1', type: 'charge.dispute.created', livemode: false, data: { object: { payment_intent: 'pi_test_1' } } });
    ctx.mailer.envoyes.length = 0;
    await tacheplanifiee(ctx.env, ctx.deps);
    const alertes = ctx.mailer.envoyes.filter((m) => m.to === ALERTE);
    expect(alertes).toHaveLength(1);
    for (const nom of ['webhook_incoherent', 'remboursement_partiel_a_traiter', 'litige_charge']) expect(alertes[0].texte).toContain(nom);
    expect(alertes[0].texte).toContain(commandeId);
    expect(alertes[0].texte).not.toMatch(/Test Personne|exemple\.invalid\b.*Test/);
  });

  it('envoi du récapitulatif en échec : l\'alerte n\'est pas marquée, elle repart au passage suivant', async () => {
    const ctx = creerContexte({ jauge: 1, ...avecAlerte });
    await commander(ctx);
    const b = await commander(ctx, {}, {}); // refusé (complet), pas d'alerte : on crée une vraie alerte autrement
    expect(b.statut).toBe(409);
    await envoyerWebhook(ctx, { id: 'd1', type: 'charge.dispute.created', livemode: false, data: { object: { payment_intent: 'pi_inconnu' } } });
    ctx.mailer.echec = true;
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM journal WHERE alerte_envoyee_le IS NOT NULL')).toBe(0);
    ctx.mailer.echec = false;
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.mailer.envoyes.filter((m) => m.to === ALERTE)).toHaveLength(1);
  });

  it('sans ALERTE_EMAIL, rien n\'est envoyé ; un code d\'équipe refusé ne déclenche pas de mail', async () => {
    const sans = creerContexte({ envSupp: { ALERTE_EMAIL: '' } });
    await envoyerWebhook(sans, { id: 'd1', type: 'charge.dispute.created', livemode: false, data: { object: {} } });
    await tacheplanifiee(sans.env, sans.deps);
    expect(sans.mailer.envoyes).toHaveLength(0);
    const avec = creerContexte(avecAlerte);
    await avec.appel('POST', '/api/entree/connexion', { code: 'MAUVAISCODE1' });
    await tacheplanifiee(avec.env, avec.deps);
    expect(avec.mailer.envoyes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- 3. limite de débit des commandes
describe('3. limite de débit sur POST /api/commande', () => {
  it('au-delà de 3 paniers ouverts pour une même adresse : refus neutre, aucune session Stripe en plus', async () => {
    const ctx = creerContexte({ jauge: 50 });
    const ip = { 'cf-connecting-ip': '5.5.5.5' };
    for (let i = 0; i < MAX_PANIERS_PAR_IP; i++) expect((await commander(ctx, {}, ip)).statut).toBe(200);
    const refus = await commander(ctx, {}, ip);
    expect(refus.statut).toBe(429);
    expect(JSON.stringify(refus.corps)).not.toMatch(/ip|adresse|limite/i);
    expect(ctx.stripe.creees).toHaveLength(MAX_PANIERS_PAR_IP);
    expect((await commander(ctx, {}, { 'cf-connecting-ip': '6.6.6.6' })).statut).toBe(200); // une autre adresse n'est pas touchée
    // l'adresse n'est stockée que hachée
    expect(JSON.stringify(ctx.sql.prepare('SELECT ip_hash FROM commandes').all())).not.toContain('5.5.5.5');
  });

  it('les paniers expirés ou payés ne comptent plus dans la limite', async () => {
    const ctx = creerContexte({ jauge: 50 });
    const ip = { 'cf-connecting-ip': '5.5.5.5' };
    for (let i = 0; i < MAX_PANIERS_PAR_IP; i++) await commander(ctx, {}, ip);
    expect((await commander(ctx, {}, ip)).statut).toBe(429);
    avancer(ctx, 40);
    expect((await commander(ctx, {}, ip)).statut).toBe(200);
  });

  it('plafond global par événement', async () => {
    const ctx = creerContexte({ jauge: 500 });
    for (let i = 0; i < MAX_PANIERS_PAR_EVENEMENT; i++) {
      expect((await commander(ctx, {}, { 'cf-connecting-ip': `10.0.${Math.floor(i / 200)}.${i % 200}` })).statut).toBe(200);
    }
    const refus = await commander(ctx, {}, { 'cf-connecting-ip': '10.9.9.9' });
    expect(refus.statut).toBe(429);
    expect(ctx.stripe.creees).toHaveLength(MAX_PANIERS_PAR_EVENEMENT);
  });

  it('demandes simultanées depuis la même adresse : le plafond tient (atomique)', async () => {
    const ctx = creerContexte({ jauge: 50 });
    const res = await Promise.all(Array.from({ length: 10 }, () => commander(ctx, {}, { 'cf-connecting-ip': '7.7.7.7' })));
    expect(res.filter((r) => r.statut === 200)).toHaveLength(MAX_PANIERS_PAR_IP);
    expect(ctx.stripe.creees).toHaveLength(MAX_PANIERS_PAR_IP);
  });
});

// ---------------------------------------------------------------- 4. appareils : expiration et code actif
describe('4. jetons d\'appareil', () => {
  const requete = (jeton) => new Request('https://api.test/x', { headers: { authorization: `Bearer ${jeton}` } });

  it('le jeton expire à la date de l\'événement + 12 h', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx);
    const h = { authorization: `Bearer ${a.jeton}` };
    ctx.horloge.maintenant = new Date('2026-12-11T06:29:00.000Z'); // événement 10/12 18:30 UTC + 12 h = 11/12 06:30
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(200);
    ctx.horloge.maintenant = new Date('2026-12-11T06:31:00.000Z');
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(401);
    expect(await authentifierAppareil(requete(a.jeton), ctx.env, new Date('2026-12-11T06:31:00.000Z'))).toBeNull();
  });

  it('désactiver le code d\'équipe coupe les appareils déjà connectés (liste ET scan)', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx);
    const h = { authorization: `Bearer ${a.jeton}` };
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(200);
    ctx.sql.prepare('UPDATE codes_equipe SET actif = 0').run();
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h)).status).toBe(401);
    expect((await ctx.appel('POST', '/api/entree/scan', { qr: 'x', uuid_client: 'uuid-coupe-1' }, h)).status).toBe(401);
  });

  it('script de révocation : le SQL généré révoque les appareils (tous, par nom, par identifiant) et peut couper les codes', async () => {
    const ctx = creerContexte();
    const a = await creerAppareil(ctx, 'EQUIPE-TEST', 'jam', { nomAppareil: 'Tel A' });
    const b = await creerAppareil(ctx, 'AUTRE-CODE1', 'jam', { nomAppareil: 'Tel B' });
    const h = (x) => ({ authorization: `Bearer ${x.jeton}` });
    const executer = (sql) => sql.forEach((ligne) => ctx.sql.exec(ligne));
    executer(construireSqlRevocation({ evenement: 'jam', nom: 'Tel A', maintenant: ctx.deps.maintenant() }));
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h(a))).status).toBe(401);
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h(b))).status).toBe(200);
    executer(construireSqlRevocation({ evenement: 'jam', appareilId: b.appareil_id }));
    expect((await ctx.appel('GET', '/api/entree/liste', undefined, h(b))).status).toBe(401);
    const sql = construireSqlRevocation({ evenement: 'jam', desactiverCodes: true });
    expect(sql).toHaveLength(2);
    executer(sql);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM codes_equipe WHERE actif = 1')).toBe(0);
  });

  it('script de révocation : les valeurs dangereuses sont refusées (pas d\'injection SQL)', () => {
    expect(() => construireSqlRevocation({ evenement: "jam'; DROP TABLE billets;--" })).toThrow();
    expect(() => construireSqlRevocation({ evenement: 'jam', appareilId: "x' OR '1'='1" })).toThrow();
    expect(() => construireSqlRevocation({ evenement: 'jam', nom: "x'; DELETE FROM scans;--" })).toThrow();
  });
});

// ---------------------------------------------------------------- 5. connexion, codes, secrets
describe('5. connexion par code d\'équipe', () => {
  const essai = (ctx, code, ip) => ctx.appel('POST', '/api/entree/connexion', { code }, { 'cf-connecting-ip': ip });

  it('l\'essai est enregistré AVANT la vérification : des essais simultanés ne dépassent pas la limite', async () => {
    const ctx = creerContexte();
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => essai(ctx, `MAUVAISCODE${i}`, '9.9.9.9')));
    const statuts = res.map((r) => r.status);
    expect(statuts.filter((s) => s === 401)).toHaveLength(5);
    expect(statuts.filter((s) => s === 429)).toHaveLength(7);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM tentatives')).toBe(5);
  });

  it('un bon code ne consomme pas d\'essai (6 téléphones derrière le même wifi)', async () => {
    const ctx = creerContexte();
    await creerAppareil(ctx);
    for (let i = 0; i < 8; i++) expect((await essai(ctx, 'EQUIPE-TEST', '4.4.4.4')).status).toBe(200);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM tentatives')).toBe(0);
  });

  it('limite globale : trop d\'essais ratés toutes adresses confondues, même le bon code est bloqué un moment', async () => {
    const ctx = creerContexte();
    await creerAppareil(ctx);
    for (let i = 0; i < MAX_ECHECS_GLOBAL; i++) expect((await essai(ctx, 'MAUVAISCODE0', `20.0.${Math.floor(i / 100)}.${i % 100}`)).status).toBe(401);
    expect((await essai(ctx, 'EQUIPE-TEST', '21.1.1.1')).status).toBe(429);
    avancer(ctx, 16);
    expect((await essai(ctx, 'EQUIPE-TEST', '21.1.1.1')).status).toBe(200);
  });

  it('un code de moins de 10 caractères est refusé, même s\'il existe en base', async () => {
    const ctx = creerContexte();
    ctx.sql.prepare('INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le) VALUES (?,?,?,1,?)')
      .run('court', 'jam', await hacherCode(secretCode(ctx.env), 'COURT123'), '2026-12-01T00:00:00.000Z');
    expect((await essai(ctx, 'COURT123', '3.3.3.3')).status).toBe(401);
  });

  it('générateur : 10 caractères, alphabet sans 0/O/1/I/L, tirages différents ; refus des codes courts', () => {
    expect(ALPHABET_CODE).not.toMatch(/[01OIL]/);
    const codes = new Set(Array.from({ length: 200 }, () => genererCode()));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    expect(refuserCode('ABCDEFGHJ')).toMatch(/au moins 10/);
    expect(refuserCode('ABCDE-FGHJK')).toBeNull();
    expect(refuserCode('AB CD EF GH')).toMatch(/au moins 10/); // les espaces ne comptent pas
  });

  it('secrets dédiés avec repli : CODE_SECRET et IP_SECRET séparés de QR_SECRET', async () => {
    const seul = { QR_SECRET: 'q' };
    expect([secretQr(seul), secretCode(seul), secretIp(seul)]).toEqual(['q', 'q', 'q']);
    const code = { QR_SECRET: 'q', CODE_SECRET: 'c' };
    expect([secretCode(code), secretIp(code)]).toEqual(['c', 'c']);
    const tous = { QR_SECRET: 'q', CODE_SECRET: 'c', IP_SECRET: 'i' };
    expect([secretQr(tous), secretCode(tous), secretIp(tous)]).toEqual(['q', 'c', 'i']);
    const req = new Request('https://x.test', { headers: { 'cf-connecting-ip': '1.1.1.1' } });
    expect(await empreinteIp(tous, req)).not.toBe(await empreinteIp(code, req));
    // avec CODE_SECRET posé, un code haché avec QR_SECRET n'est plus accepté
    const ctx = creerContexte({ envSupp: { CODE_SECRET: 'secret-code-de-test' } });
    ctx.sql.prepare('INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le) VALUES (?,?,?,1,?)')
      .run('x1', 'jam', await hacherCode(SECRET_QR, 'EQUIPE-TEST'), '2026-12-01T00:00:00.000Z');
    expect((await essai(ctx, 'EQUIPE-TEST', '1.1.1.1')).status).toBe(401);
    expect((await creerAppareil(ctx, 'AUTRE-CODE1')).statut).toBe(200);
  });
});

// ---------------------------------------------------------------- 6. mode du scan et bilan
describe('6. mode du scan (qr / manuel) et bilan par appareil', () => {
  it('le mode est enregistré et le bilan compte les entrées manuelles par appareil', async () => {
    const ctx = creerContexte();
    const { billets } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 3 }] });
    const a = await creerAppareil(ctx, 'EQUIPE-TEST', 'jam', { nomAppareil: 'Tel A' });
    const b = await creerAppareil(ctx, 'AUTRE-CODE1', 'jam', { nomAppareil: 'Tel B' });
    const envoyer = async (x, corps) => (await ctx.appel('POST', '/api/entree/scan', corps, { authorization: `Bearer ${x.jeton}` })).json();
    await envoyer(a, { qr: await qrDe(billets[0].id), uuid_client: 'uuid-qr-0001' });
    await envoyer(b, { billet_id: billets[1].id, uuid_client: 'uuid-man-0001' });
    await envoyer(b, { billet_id: billets[2].id, uuid_client: 'uuid-man-0002' });
    await envoyer(b, { billet_id: billets[2].id, uuid_client: 'uuid-man-0003' }); // déjà utilisé
    expect(ctx.sql.prepare("SELECT mode FROM scans WHERE uuid_client = 'uuid-qr-0001'").get().mode).toBe('qr');
    expect(ctx.sql.prepare("SELECT mode FROM scans WHERE uuid_client = 'uuid-man-0001'").get().mode).toBe('manuel');
    const bilan = ctx.sql.prepare(REQUETE_BILAN_ENTREES).all();
    const parNom = Object.fromEntries(bilan.map((l) => [l.appareil, l]));
    expect(parNom['Tel A']).toMatchObject({ entrees_qr: 1, entrees_manuelles: 0 });
    expect(parNom['Tel B']).toMatchObject({ entrees_qr: 0, entrees_manuelles: 2, essais_manuels: 3, deja_utilises: 1 });
    const texte = bilanEntreesVersTexte(bilan);
    expect(texte).toContain('Tel B');
    expect(texte).toContain('100 %');
    expect(texte).not.toMatch(/Test Personne/);
  });
});

// ---------------------------------------------------------------- 7. RGPD
describe('7. RGPD : anonymisation, appareils et scans anciens', () => {
  it('6 mois après l\'événement : nom et e-mail anonymisés, montants/TVA/identifiants Stripe conservés ; appareils et scans effacés', async () => {
    expect(MOIS_AVANT_ANONYMISATION).toBe(6);
    const ctx = creerContexte();
    const { commandeId, billets } = await commandePayee(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }, { tarif_id: 'cd', quantite: 1 }] }, 'evt_rgpd');
    const a = await creerAppareil(ctx);
    await ctx.appel('POST', '/api/entree/scan', { qr: await qrDe(billets[0].id), uuid_client: 'uuid-rgpd-001' }, { authorization: `Bearer ${a.jeton}` });
    const avant = ctx.sql.prepare('SELECT total_centimes, stripe_session_id, stripe_paiement_id FROM commandes WHERE id = ?').get(commandeId);
    const lignesAvant = JSON.stringify(ctx.sql.prepare('SELECT * FROM lignes_commande ORDER BY id').all());

    // 5 mois après : rien ne bouge (sauf les appareils expirés depuis plus de 7 jours)
    ctx.horloge.maintenant = new Date('2027-05-09T12:00:00.000Z');
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT nom, email FROM commandes WHERE id = ?').get(commandeId)).toEqual({ nom: 'Test Personne', email: 'test@exemple.invalid' });
    expect(compter(ctx, 'SELECT COUNT(*) n FROM appareils')).toBe(0);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM scans')).toBe(1);

    // 6 mois et 1 jour après la date de l'événement (10/12/2026) : tout est anonymisé
    ctx.horloge.maintenant = new Date('2027-06-11T12:00:00.000Z');
    await tacheplanifiee(ctx.env, ctx.deps);
    const c = ctx.sql.prepare('SELECT * FROM commandes WHERE id = ?').get(commandeId);
    expect(c.nom).not.toContain('Test');
    expect(c.email).not.toContain('exemple.invalid');
    expect(c.ip_hash).toBeNull();
    expect({ total_centimes: c.total_centimes, stripe_session_id: c.stripe_session_id, stripe_paiement_id: c.stripe_paiement_id }).toEqual(avant);
    expect(JSON.stringify(ctx.sql.prepare('SELECT * FROM lignes_commande ORDER BY id').all())).toBe(lignesAvant);
    expect(compter(ctx, "SELECT COUNT(*) n FROM billets WHERE nom LIKE '%Test%'")).toBe(0);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM billets')).toBe(2);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM scans')).toBe(0);
    // idempotent
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT nom FROM commandes WHERE id = ?').get(commandeId).nom).toBe(c.nom);
  });

  it('un événement récent n\'est pas touché ; les appareils d\'une soirée récente non plus', async () => {
    const ctx = creerContexte();
    await commandePayee(ctx);
    await creerAppareil(ctx);
    ctx.horloge.maintenant = new Date('2026-12-12T12:00:00.000Z');
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.sql.prepare('SELECT nom FROM commandes').get().nom).toBe('Test Personne');
    expect(compter(ctx, 'SELECT COUNT(*) n FROM appareils')).toBe(1); // expiré mais encore dans le délai de 7 jours
    ctx.horloge.maintenant = new Date('2026-12-18T06:00:00.000Z');
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM appareils')).toBe(1);
    ctx.horloge.maintenant = new Date('2026-12-19T12:00:00.000Z');
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(compter(ctx, 'SELECT COUNT(*) n FROM appareils')).toBe(0);
  });
});

// ---------------------------------------------------------------- 8. finalisation et mail
describe('8. finalisation : essais de mail, reprise, finalisee_le', () => {
  it('plafond d\'essais d\'envoi puis alerte (une seule fois, par e-mail)', async () => {
    const ctx = creerContexte(avecAlerte);
    ctx.mailer.echec = true;
    const { commandeId } = await commandePayee(ctx);
    for (let i = 0; i < 8; i++) await tacheplanifiee(ctx.env, ctx.deps);
    const c = ctx.sql.prepare('SELECT mail_essais, mail_envoye_le FROM commandes WHERE id = ?').get(commandeId);
    expect(c.mail_essais).toBe(ESSAIS_MAIL_MAX);
    expect(c.mail_envoye_le).toBeNull();
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE evenement='mail_abandon'")).toBe(1);
    ctx.mailer.echec = false;
    await tacheplanifiee(ctx.env, ctx.deps);
    const alertes = ctx.mailer.envoyes.filter((m) => m.to === ALERTE);
    expect(alertes).toHaveLength(1);
    expect(alertes[0].texte).toContain('mail_abandon');
    expect(ctx.mailer.envoyes.filter((m) => m.to === 'test@exemple.invalid')).toHaveLength(0); // plus d'essai : à renvoyer à la main
  });

  it('Worker arrêté entre la réservation et l\'envoi : nouvel essai possible après 15 minutes seulement', async () => {
    const ctx = creerContexte();
    ctx.mailer.echec = true;
    const { commandeId } = await commandePayee(ctx);
    ctx.mailer.echec = false;
    // on simule l'arrêt : l'essai est « réservé » à l'instant, mais le mail n'est jamais parti
    ctx.sql.prepare("UPDATE commandes SET mail_reserve_le = ?, mail_essais = 1, mail_envoye_le = NULL WHERE id = ?").run(ctx.deps.maintenant().toISOString(), commandeId);
    await finaliser(ctx.env, ctx.deps, commandeId);
    expect(ctx.mailer.envoyes).toHaveLength(0);
    avancer(ctx, 10);
    await finaliser(ctx.env, ctx.deps, commandeId);
    expect(ctx.mailer.envoyes).toHaveLength(0);
    avancer(ctx, 6);
    await finaliser(ctx.env, ctx.deps, commandeId);
    expect(ctx.mailer.envoyes).toHaveLength(1);
    expect(ctx.sql.prepare('SELECT mail_envoye_le, mail_reserve_le FROM commandes WHERE id = ?').get(commandeId).mail_envoye_le).not.toBeNull();
    await finaliser(ctx.env, ctx.deps, commandeId);
    expect(ctx.mailer.envoyes).toHaveLength(1);
  });

  it('finalisee_le n\'est posé que si le nombre de billets = le nombre de places ; sinon alerte, pas de mail', async () => {
    const ctx = creerContexte(avecAlerte);
    const { corps } = await commander(ctx, { lignes: [{ tarif_id: 'normal', quantite: 2 }] });
    ctx.sql.prepare("UPDATE lignes_commande SET quantite = 1 WHERE commande_id = ?").run(corps.commande_id); // incohérence volontaire
    await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id));
    const c = ctx.sql.prepare('SELECT * FROM commandes WHERE id = ?').get(corps.commande_id);
    expect(c.statut).toBe('payee');
    expect(c.finalisee_le).toBeNull();
    expect(ctx.mailer.envoyes).toHaveLength(0);
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE evenement='paiement_sans_billet'")).toBe(1);
    await tacheplanifiee(ctx.env, ctx.deps);
    expect(ctx.mailer.envoyes.filter((m) => m.to === ALERTE)[0].texte).toContain('paiement_sans_billet');
    expect(compter(ctx, "SELECT COUNT(*) n FROM journal WHERE evenement='paiement_sans_billet'")).toBe(1);
  });

  it('page de retour : ne brûle pas les essais de mail à chaque rechargement', async () => {
    const ctx = creerContexte();
    ctx.mailer.echec = true;
    const { commandeId } = await commandePayee(ctx);
    for (let i = 0; i < 6; i++) await ctx.appel('GET', `/api/commande/${commandeId}`);
    expect(ctx.sql.prepare('SELECT mail_essais FROM commandes WHERE id = ?').get(commandeId).mail_essais).toBe(1);
  });
});

// ---------------------------------------------------------------- mineurs
describe('points mineurs', () => {
  async function preparer() {
    const ctx = creerContexte();
    const { billets } = await commandePayee(ctx);
    const a = await creerAppareil(ctx);
    const b = await creerAppareil(ctx, 'AUTRE-CODE1');
    const envoyer = async (x, corps) => { const r = await ctx.appel('POST', '/api/entree/scan', corps, { authorization: `Bearer ${x.jeton}` }); return { statut: r.status, ...(await r.json()) }; };
    return { ctx, billets, a, b, envoyer };
  }

  it('billet d\'un autre événement : refusé, sans nom ni tarif', async () => {
    const { ctx, billets, a, envoyer } = await preparer();
    ctx.sql.exec("INSERT INTO evenements (id,nom,debut_le,lieu,jauge,quota_invites,vente_ouverte,cree_le) VALUES ('autre','Autre','2027-01-22T19:00:00.000Z','x',10,0,1,'2026-12-01T00:00:00.000Z')");
    ctx.sql.prepare("UPDATE billets SET evenement_id = 'autre'").run();
    for (const corps of [{ qr: await qrDe(billets[0].id), uuid_client: 'uuid-autre-01' }, { billet_id: billets[0].id, uuid_client: 'uuid-autre-02' }]) {
      const r = await envoyer(a, corps);
      expect(r).toMatchObject({ resultat: 'invalide', raison: 'autre_evenement' });
      expect(JSON.stringify(r)).not.toMatch(/Test Personne|Billet normal/);
    }
    // et le rejeu du même identifiant ne révèle rien non plus
    const rejeu = await envoyer(a, { qr: await qrDe(billets[0].id), uuid_client: 'uuid-autre-01' });
    expect(JSON.stringify(rejeu)).not.toMatch(/Test Personne|Billet normal/);
  });

  it('rejeu lié à l\'appareil : un autre appareil ne peut pas relire un scan par son uuid', async () => {
    const { billets, a, b, envoyer } = await preparer();
    const qr = await qrDe(billets[0].id);
    expect((await envoyer(a, { qr, uuid_client: 'uuid-lie-0001' })).resultat).toBe('valide');
    const autre = await envoyer(b, { qr, uuid_client: 'uuid-lie-0001' });
    expect(autre.statut).toBe(409);
    expect(autre.nom).toBeUndefined();
    expect((await envoyer(a, { qr, uuid_client: 'uuid-lie-0001' })).rejoue).toBe(true);
  });

  it('heure d\'un scan : au plus 12 h en arrière', async () => {
    const { ctx, billets, a, envoyer } = await preparer();
    await envoyer(a, { qr: await qrDe(billets[0].id), uuid_client: 'uuid-heure-01', scanne_le: '2026-12-03T00:00:00.000Z' }); // 12 h pile avant : accepté
    expect(ctx.sql.prepare('SELECT utilise_le FROM billets WHERE id = ?').get(billets[0].id).utilise_le).toBe('2026-12-03T00:00:00.000Z');
    const c2 = creerContexte();
    const p = await commandePayee(c2);
    const x = await creerAppareil(c2);
    await c2.appel('POST', '/api/entree/scan', { qr: await qrDe(p.billets[0].id), uuid_client: 'uuid-heure-02', scanne_le: '2026-12-02T20:00:00.000Z' }, { authorization: `Bearer ${x.jeton}` });
    expect(c2.sql.prepare('SELECT utilise_le FROM billets WHERE id = ?').get(p.billets[0].id).utilise_le).toBe('2026-12-03T12:00:00.000Z'); // 16 h : ignorée
  });

  it('export : remboursement en négatif, cellules dangereuses neutralisées, nombres intacts', () => {
    const base = { date_paiement: '2026-12-03T12:00:00.000Z', commande: 'C1', evenement: 'Jam', libelle: 'Billet', type: 'billet', quantite: 2, prix_unitaire_ttc: 1300, total_ttc: 2600, taux_tva_bp: 600, total_ht: 2453, total_tva: 147 };
    const csv = lignesVersCsv([{ ...base, statut: 'remboursee' }, { ...base, commande: 'C2', statut: 'payee' }]).split('\r\n');
    expect(csv[1]).toBe('2026-12-03T12:00:00.000Z;C1;Jam;Billet;billet;2;13,00;26,00;6;24,53;1,47;payee');
    expect(csv[2]).toBe('2026-12-03T12:00:00.000Z;C1;Jam;Billet;billet;-2;13,00;-26,00;6;-24,53;-1,47;remboursee');
    expect(csv[3]).toContain(';C2;');
    const piege = lignesVersCsv([{ ...base, libelle: '\t=1+1', evenement: '\r@x', commande: '=HYPERLINK("x")', statut: 'payee' }]);
    expect(piege).toContain("'\t=1+1"); // tabulation neutralisée par une apostrophe
    expect(piege).not.toMatch(/;\t=/);
    expect(piege).not.toMatch(/;\r@/);
    expect(piege).toContain("'=HYPERLINK");
  });

  it('en-tête X-Content-Type-Options: nosniff sur toutes les réponses du Worker', async () => {
    const ctx = creerContexte();
    for (const [m, chemin] of [['GET', '/api/evenement/jam'], ['GET', '/api/evenement/inconnu'], ['GET', '/nimporte'], ['POST', '/api/commande']]) {
      expect((await ctx.appel(m, chemin, m === 'POST' ? {} : undefined)).headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('CSP et referrer en meta sur billet/, entree/ et vente.html, sans script en ligne', () => {
    for (const f of ['../../billet/index.html', '../../entree/index.html', '../vente.html']) {
      const html = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(html).toMatch(/<meta http-equiv="Content-Security-Policy" content="[^"]*script-src 'self'[^"]*">/);
      expect(html).not.toMatch(/script-src [^;"]*unsafe-inline/);
      expect(html).toContain('<meta name="referrer" content="no-referrer">');
      // aucun <script> sans src, aucun gestionnaire onclick= en ligne
      expect([...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/g)]).toHaveLength(0);
      expect(html).not.toMatch(/\son[a-z]+=/i);
    }
  });

  it('webhook litige : alerte notée, rien n\'est modifié sur la commande', async () => {
    const ctx = creerContexte();
    const { commandeId } = await commandePayee(ctx);
    const r = await envoyerWebhook(ctx, { id: 'd9', type: 'charge.dispute.created', livemode: false, data: { object: { payment_intent: 'pi_test_1' } } });
    expect(r.statut).toBe(200);
    expect(ctx.sql.prepare("SELECT commande_id FROM journal WHERE evenement='litige_charge'").get().commande_id).toBe(commandeId);
    expect(ctx.sql.prepare('SELECT statut FROM commandes WHERE id = ?').get(commandeId).statut).toBe('payee');
  });
});

describe('vente refusée sans configuration des alertes et des mails', () => {
  it.each(['ALERTE_EMAIL', 'MAIL_EXPEDITEUR', 'RESEND_API_KEY'])('refuse la commande si %s manque, sans rien créer', async (cle) => {
    const ctx = creerContexte({ envSupp: { [cle]: '' } });
    const r = await ctx.appel('POST', '/api/commande', {
      nom: 'Test', email: 'a@b.be', evenement_id: 'jam', lignes: [{ tarif_id: 'normal', quantite: 1 }],
    });
    expect(r.status).toBe(503);
    const n = ctx.env.DB.brut.prepare('SELECT COUNT(*) AS n FROM commandes').get().n;
    expect(n).toBe(0);
  });
});

// ---------------------------------------------------------------- mise en page du mail des billets
describe('mail des billets : mise en page', () => {
  it('un billet par place, un QR joint par billet, QR lisible et signé', async () => {
    const { construireMailBillets } = await import('../worker/mail.js');
    const { verifierQr } = await import('../worker/qr.js');
    const secretQr = 'x'.repeat(40);
    const m = await construireMailBillets({
      commande: { nom: 'Test <b>' }, evenement: { nom: 'Jam', debut_le: '2026-12-10T19:00:00.000Z', lieu: 'Le 5' },
      billets: [{ id: 'AAAAAAAAAAAAAAAAAAAAAA', tarif_nom: 'Normal' }, { id: 'BBBBBBBBBBBBBBBBBBBBBB', tarif_nom: 'Solidaire' }],
      urlBase: 'https://exemple.invalid', secretQr,
    });
    expect(m.pieces).toHaveLength(4); // logo + 2 QR + fichier agenda
    expect(m.pieces[1].content_id).toBe('qr-billet-1');
    expect(m.html).toContain('cid:qr-billet-2');
    expect(m.html).not.toContain('<b>'); // nom échappé
    expect(m.html).toContain('20h00');
    expect(m.texte).toContain('https://exemple.invalid/billet/?b=AAAAAAAAAAAAAAAAAAAAAA');
    expect(typeof (await verifierQr(secretQr, `SS1.AAAAAAAAAAAAAAAAAAAAAA.${'A'.repeat(22)}`))).not.toBe('string');
  });
});

describe('Turnstile (anti-robots, vente en ligne)', () => {
  const corps = { evenement_id: 'jam', nom: 'Test', email: 'a@test.invalid', lignes: [{ tarif_id: 'solidaire', quantite: 1 }] };

  it('inactif sans secret : la commande passe comme avant', async () => {
    const c = creerContexte();
    const r = await c.appel('POST', '/api/commande', corps);
    expect(r.status).toBe(200);
  });

  it('actif : refuse sans jeton ou avec un mauvais jeton, accepte avec un bon', async () => {
    const c = creerContexte({ envSupp: { TURNSTILE_SECRET: 'secret-de-test-123' } });
    c.deps.turnstile = async (env, jeton) => jeton === 'bon-jeton-turnstile';
    expect((await c.appel('POST', '/api/commande', corps)).status).toBe(403);
    expect((await c.appel('POST', '/api/commande', { ...corps, turnstile: 'mauvais-jeton-xx' })).status).toBe(403);
    expect((await c.appel('POST', '/api/commande', { ...corps, turnstile: 'bon-jeton-turnstile' })).status).toBe(200);
  });

  it('actif : la vente à la porte (caisse) n\'est pas concernée par Turnstile', async () => {
    const c = creerContexte({ envSupp: { TURNSTILE_SECRET: 'secret-de-test-123' } });
    const r = await c.appel('POST', '/api/entree/vente', {}); // sans appareil : 401, pas 403 Turnstile
    expect(r.status).toBe(401);
  });
});
