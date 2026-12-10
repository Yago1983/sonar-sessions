// Communication automatique : agenda, rappel, remerciement, alertes de seuil. Données fictives.
import { describe, expect, it } from 'vitest';
import { avancer, commandePayee, creerAppareil, creerContexte, qrDe } from './aide.js';
import { tacheplanifiee } from '../worker/index.js';
import { construireIcs } from '../worker/mail.js';

const debutJam = '2026-12-10T18:30:00.000Z';

describe('fichier agenda', () => {
  it('construit un .ics valide, échappé, et le joint au mail des billets', async () => {
    const ics = construireIcs({ id: 'jam', nom: 'Jam; "test", soirée', lieu: 'Le 5, Liège', debut_le: debutJam }, new Date('2026-12-03T12:00:00Z'));
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).toContain('DTSTART:20261210T183000Z');
    expect(ics).toContain('DTEND:20261210T213000Z');
    expect(ics).toContain('SUMMARY:Jam\\; "test"\\, soirée');
    expect(ics.split('\r\n').every((l) => !/[\u0000-\u0008]/.test(l))).toBe(true);
    const c = creerContexte();
    await commandePayee(c);
    const pj = c.mailer.envoyes.at(-1).pieces.find((p) => p.filename === 'evenement.ics');
    expect(pj).toBeTruthy();
    expect(pj.content_type).toBe('text/calendar');
    expect(construireIcs({ id: 'x', nom: 'x', debut_le: 'pas une date' })).toBeNull();
  });
});

describe('rappel et remerciement automatiques', () => {
  async function avecBillets() {
    const c = creerContexte({ jauge: 10 });
    await commandePayee(c, { email: 'un@test.invalid', nom: 'Un', lignes: [{ tarif_id: 'normal', quantite: 2 }] }, 'evt_a');
    await commandePayee(c, { email: 'deux@test.invalid', nom: 'Deux' }, 'evt_b');
    c.mailer.envoyes.length = 0;
    return c;
  }
  const nbMessages = (c, sujet) => c.mailer.envoyes.filter((m) => m.sujet.includes(sujet)).length;

  it('rien par défaut ; rappel seulement quand il est activé et dans les 24 h', async () => {
    const c = await avecBillets();
    c.horloge.maintenant = new Date('2026-12-09T20:00:00.000Z');   // 22 h 30 avant
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Demain')).toBe(0);                          // désactivé
    c.sql.exec("UPDATE evenements SET rappel_actif = 1");
    c.horloge.maintenant = new Date('2026-12-08T10:00:00.000Z');   // trop tôt
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Demain')).toBe(0);
    c.horloge.maintenant = new Date('2026-12-09T20:00:00.000Z');
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Demain')).toBe(2);                          // une adresse = un mail
    const pour_un = c.mailer.envoyes.find((m) => m.to === 'un@test.invalid');
    expect((pour_un.texte.match(/billet\/\?b=/g) || []).length).toBe(2);   // ses deux billets
    avancer(c, 5);
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Demain')).toBe(2);                          // pas de doublon au passage suivant
  });

  it('rappel : si rien ne part, on réessaie au passage suivant ; départ partiel = alerte', async () => {
    const c = await avecBillets();
    c.sql.exec("UPDATE evenements SET rappel_actif = 1");
    c.horloge.maintenant = new Date('2026-12-09T20:00:00.000Z');
    c.mailer.echec = true;
    await tacheplanifiee(c.env, c.deps);
    expect(c.sql.prepare('SELECT rappel_envoye_le AS r FROM evenements').get().r).toBeNull();
    c.mailer.echec = false;
    avancer(c, 5);
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Demain')).toBe(2);
  });

  it('remerciement le lendemain, aux seuls billets scannés', async () => {
    const c = await avecBillets();
    c.sql.exec("UPDATE evenements SET merci_actif = 1");
    const b = c.sql.prepare("SELECT b.id FROM billets b JOIN commandes o ON o.id = b.commande_id WHERE o.email = 'deux@test.invalid'").get();
    const a = await creerAppareil(c, 'SCAN-0000009');
    c.horloge.maintenant = new Date(debutJam);
    const s = await c.appel('POST', '/api/entree/scan', { qr: await qrDe(b.id), uuid_client: 'uuid-merci-001', scanne_le: debutJam }, { authorization: `Bearer ${a.jeton}` });
    expect((await s.json()).resultat).toBe('valide');
    c.horloge.maintenant = new Date('2026-12-11T05:00:00.000Z');   // événement + 10 h : trop tôt
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Merci')).toBe(0);
    c.horloge.maintenant = new Date('2026-12-11T09:00:00.000Z');   // + 14 h 30
    await tacheplanifiee(c.env, c.deps);
    expect(c.mailer.envoyes.filter((m) => m.sujet.includes('Merci')).map((m) => m.to)).toEqual(['deux@test.invalid']);
    avancer(c, 5);
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Merci')).toBe(1);
    c.horloge.maintenant = new Date('2026-12-20T09:00:00.000Z');   // trop tard pour un autre événement : rien de plus
    await tacheplanifiee(c.env, c.deps);
    expect(nbMessages(c, 'Merci')).toBe(1);
  });
});

describe('alertes de seuil et repère de la tâche', () => {
  it('alerte à 80 % puis « complet », une seule fois chacune, avec e-mail à l\'organisateur', async () => {
    const c = creerContexte({ jauge: 5 });
    for (let i = 0; i < 4; i++) {
      const r = await c.appel('POST', '/api/commande', { evenement_id: 'jam', nom: 'X', email: `x${i}@test.invalid`, lignes: [{ tarif_id: 'normal', quantite: 1 }] }, { 'cf-connecting-ip': `3.3.3.${i}` });
      expect(r.status).toBe(200);
    }
    await tacheplanifiee(c.env, c.deps);
    await tacheplanifiee(c.env, c.deps);
    const seuil = c.sql.prepare("SELECT COUNT(*) AS n FROM journal WHERE evenement = 'seuil_80'").get().n;
    expect(seuil).toBe(1);
    expect(c.mailer.envoyes.some((m) => m.to === 'alerte@test.invalid' && /80 %/.test(m.texte))).toBe(true);
    await c.appel('POST', '/api/commande', { evenement_id: 'jam', nom: 'Y', email: 'y@test.invalid', lignes: [{ tarif_id: 'normal', quantite: 1 }] }, { 'cf-connecting-ip': '3.3.3.9' });
    await tacheplanifiee(c.env, c.deps);
    expect(c.sql.prepare("SELECT COUNT(*) AS n FROM journal WHERE evenement = 'evenement_complet'").get().n).toBe(1);
  });

  it('la tâche note son dernier passage', async () => {
    const c = creerContexte();
    await tacheplanifiee(c.env, c.deps);
    expect(c.sql.prepare("SELECT valeur FROM etat WHERE cle = 'cron_dernier'").get().valeur).toBe(c.horloge.maintenant.toISOString());
  });
});
