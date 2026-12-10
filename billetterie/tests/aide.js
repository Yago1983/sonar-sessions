// Outils de test : fausse base D1 (SQLite en mémoire via node:sqlite), faux Stripe, faux mail, horloge réglable.
// Rien ici ne touche à un vrai service. Toutes les données sont fictives.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { gerer } from '../worker/index.js';
import { creerFauxMailer } from '../worker/mail.js';
import { hmacSha256, versHex } from '../worker/outils.js';
import { hacherCode } from '../worker/entree.js';
import { secretCode } from '../worker/secrets.js';
import { idAleatoire } from '../worker/outils.js';
import { construireQr } from '../worker/qr.js';

/** Imite l'interface D1 : prepare().bind().first()/all()/run() et batch() transactionnel. */
export function fausseD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => prepare(sql, args)._executer(),
    _executer: () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return {
    brut: db,
    prepare: (sql) => prepare(sql),
    async batch(instructions) {
      db.exec('BEGIN');
      try {
        const res = instructions.map((i) => i._executer());
        db.exec('COMMIT');
        return res;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

export const SECRET_QR = 'secret-de-test-qr-0123456789';
export const SECRET_WEBHOOK = 'whsec_test_fictif';

/** Faux module Stripe : compte les appels, peut échouer, peut simuler une session « payée ». */
export function fauxStripe() {
  const f = {
    creees: [],
    sessions: new Map(),
    echec: false,
    async creerSessionCheckout(_env, params) {
      if (f.echec) throw new Error('stripe_indisponible');
      const id = `cs_test_${f.creees.length + 1}`;
      f.creees.push({ id, ...params });
      return { id, url: `https://stripe.test/pay/${id}` };
    },
    expirees: [],
    async expirerSession(_env, id) {
      if (f.echec) throw new Error('stripe_indisponible');
      const s = f.sessions.get(id);
      if (s && s.payment_status === 'paid') throw new Error('stripe_400');
      f.expirees.push(id);
      return { id, status: 'expired' };
    },
    async recupererSession(_env, id) {
      return f.sessions.get(id) ?? null;
    },
  };
  return f;
}

export function creerContexte({ jauge = 10, quotaInvites = 0, mode = 'test', envSupp = {} } = {}) {
  const DB = fausseD1();
  const horloge = { maintenant: new Date('2026-12-03T12:00:00.000Z') };
  const stripe = fauxStripe();
  const mailer = creerFauxMailer();
  const deps = { maintenant: () => new Date(horloge.maintenant), stripe, mailer };
  const env = {
    DB, QR_SECRET: SECRET_QR, STRIPE_WEBHOOK_SECRET: SECRET_WEBHOOK, STRIPE_MODE: mode,
    SITE_URL: 'https://site.test', ALLOWED_ORIGIN: 'https://site.test',
    ALERTE_EMAIL: 'alerte@test.invalid', MAIL_EXPEDITEUR: 'billets@test.invalid', RESEND_API_KEY: 're_test', ...envSupp,
  };
  DB.brut.exec(`
    INSERT INTO evenements (id,nom,debut_le,lieu,jauge,quota_invites,vente_ouverte,cree_le) VALUES ('jam','Jam de test','2026-12-10T18:30:00.000Z','Lieu test',${jauge},${quotaInvites},1,'2026-12-01T00:00:00.000Z');
    INSERT INTO tarifs (id,evenement_id,nom,type,prix_centimes,taux_tva_bp,actif) VALUES ('solidaire','jam','Billet solidaire','billet',1000,600,1);
    INSERT INTO tarifs (id,evenement_id,nom,type,prix_centimes,taux_tva_bp,actif) VALUES ('normal','jam','Billet normal','billet',1300,600,1);
    INSERT INTO tarifs (id,evenement_id,nom,type,prix_centimes,taux_tva_bp,actif) VALUES ('cd','jam','CD','cd',1200,2100,1);
    INSERT INTO tarifs (id,evenement_id,nom,type,prix_centimes,taux_tva_bp,actif) VALUES ('don','jam','Don libre','don',0,0,1);
  `);
  const appel = (methode, chemin, corps, entetes = {}) => gerer(
    new Request(`https://api.test${chemin}`, {
      method: methode,
      headers: { 'content-type': 'application/json', ...entetes },
      body: corps === undefined ? undefined : (typeof corps === 'string' ? corps : JSON.stringify(corps)),
    }), env, deps);
  return { env, deps, DB, horloge, stripe, mailer, appel, sql: DB.brut };
}

export async function commander(ctx, surcharge = {}, entetes = {}) {
  const r = await ctx.appel('POST', '/api/commande', {
    evenement_id: 'jam', nom: 'Test Personne', email: 'test@exemple.invalid',
    lignes: [{ tarif_id: 'normal', quantite: 1 }], ...surcharge,
  }, entetes);
  return { statut: r.status, corps: await r.json() };
}

/** Fabrique et envoie un événement Stripe correctement signé. */
export async function envoyerWebhook(ctx, evenement, { secret = SECRET_WEBHOOK, horodatage, corpsBrut } = {}) {
  const corps = corpsBrut ?? JSON.stringify(evenement);
  const t = horodatage ?? Math.floor(ctx.deps.maintenant().getTime() / 1000);
  const sig = versHex(await hmacSha256(secret, `${t}.${corps}`));
  const r = await ctx.appel('POST', '/api/stripe/webhook', corps, { 'stripe-signature': `t=${t},v1=${sig}` });
  return { statut: r.status, corps: await r.json() };
}

export function evenementPaiement(ctx, commandeId, surcharge = {}, type = 'checkout.session.completed', idEvenement = 'evt_1') {
  const c = ctx.sql.prepare('SELECT * FROM commandes WHERE id = ?').get(commandeId);
  return {
    id: idEvenement, type, livemode: false,
    data: { object: {
      id: c.stripe_session_id, currency: 'eur', amount_total: c.total_centimes, payment_status: 'paid',
      payment_intent: 'pi_test_1', livemode: false, metadata: { commande_id: commandeId }, ...surcharge,
    } },
  };
}

export async function creerAppareil(ctx, code = 'EQUIPE-TEST', evenement = 'jam', { nomAppareil = 'Tel test', ip = '1.2.3.4', role = 'scan' } = {}) {
  ctx.sql.prepare('INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le, role) VALUES (?,?,?,1,?,?)')
    .run(idAleatoire(), evenement, await hacherCode(secretCode(ctx.env), code), '2026-12-01T00:00:00.000Z', role);
  const r = await ctx.appel('POST', '/api/entree/connexion', { code, nom_appareil: nomAppareil }, { 'cf-connecting-ip': ip });
  return { statut: r.status, ...(await r.json()) };
}

/** Une commande payée et finalisée -> renvoie les billets. */
export async function commandePayee(ctx, surcharge = {}, idEvt = 'evt_pay') {
  const { corps } = await commander(ctx, surcharge);
  const w = await envoyerWebhook(ctx, evenementPaiement(ctx, corps.commande_id, {}, 'checkout.session.completed', idEvt));
  const billets = ctx.sql.prepare('SELECT * FROM billets WHERE commande_id = ? ORDER BY rang').all(corps.commande_id);
  return { commandeId: corps.commande_id, webhook: w, billets };
}

export const qrDe = (idBillet) => construireQr(SECRET_QR, idBillet);

export const avancer = (ctx, minutes) => { ctx.horloge.maintenant = new Date(ctx.horloge.maintenant.getTime() + minutes * 60 * 1000); };

/** Fait dire « payé » à Stripe pour la session d'une commande (sans webhook). */
export function stripeDitPaye(ctx, commandeId, surcharge = {}) {
  const c = ctx.sql.prepare('SELECT * FROM commandes WHERE id = ?').get(commandeId);
  ctx.stripe.sessions.set(c.stripe_session_id, {
    id: c.stripe_session_id, currency: 'eur', amount_total: c.total_centimes, payment_status: 'paid',
    payment_intent: `pi_${commandeId.slice(0, 6)}`, livemode: false, metadata: { commande_id: c.id }, ...surcharge,
  });
}
