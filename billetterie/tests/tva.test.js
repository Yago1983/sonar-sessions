import { describe, expect, it } from 'vitest';
import { calculerLigne } from '../worker/tva.js';
import { lignesVersCsv } from '../worker/export.js';

describe('calcul de la TVA', () => {
  it('billet à 13 € (6 %) : 1226 HT + 74 TVA', () => {
    expect(calculerLigne(1300, 600)).toEqual({ ttc: 1300, ht: 1226, tva: 74 });
  });
  it('billet à 10 € (6 %) : 943 HT + 57 TVA', () => {
    expect(calculerLigne(1000, 600)).toEqual({ ttc: 1000, ht: 943, tva: 57 });
  });
  it('CD à 12 € (21 %) : 992 HT + 208 TVA', () => {
    expect(calculerLigne(1200, 2100)).toEqual({ ttc: 1200, ht: 992, tva: 208 });
  });
  it('2 billets à 13 € : calcul par ligne (2600) donne 147 de TVA', () => {
    expect(calculerLigne(2600, 600)).toEqual({ ttc: 2600, ht: 2453, tva: 147 });
  });
  it('don : pas de TVA', () => {
    expect(calculerLigne(500, 0)).toEqual({ ttc: 500, ht: 500, tva: 0 });
  });
  it('HT + TVA = TTC pour tous les montants de 0 à 20 000 centimes', () => {
    for (let c = 0; c <= 20000; c++) for (const taux of [0, 600, 2100]) {
      const l = calculerLigne(c, taux);
      expect(l.ht + l.tva).toBe(c);
    }
  });
  it('refuse les valeurs non entières ou négatives', () => {
    expect(() => calculerLigne(12.5, 600)).toThrow();
    expect(() => calculerLigne(-1, 600)).toThrow();
  });
});

describe('export CSV', () => {
  it('une ligne par ligne de commande, virgule décimale, sans nom ni e-mail', () => {
    const csv = lignesVersCsv([{
      date_paiement: '2026-12-10T10:00:00.000Z', commande: 'abc', evenement: 'Jam', libelle: 'Billet normal', type: 'billet',
      quantite: 2, prix_unitaire_ttc: 1300, total_ttc: 2600, taux_tva_bp: 600, total_ht: 2453, total_tva: 147, statut: 'payee',
    }]);
    const lignes = csv.replace('﻿', '').trim().split('\r\n');
    expect(lignes).toHaveLength(2);
    expect(lignes[1]).toBe('2026-12-10T10:00:00.000Z;abc;Jam;Billet normal;billet;2;13,00;26,00;6;24,53;1,47;payee');
    expect(lignes[0]).not.toMatch(/mail|nom,/i);
  });
  it('neutralise une formule de tableur dans un libellé', () => {
    const csv = lignesVersCsv([{ date_paiement: 'x', commande: 'c', evenement: 'e', libelle: '=1+1', type: 'billet',
      quantite: 1, prix_unitaire_ttc: 100, total_ttc: 100, taux_tva_bp: 600, total_ht: 94, total_tva: 6, statut: 'payee' }]);
    expect(csv).toContain(";'=1+1;");
  });
});
