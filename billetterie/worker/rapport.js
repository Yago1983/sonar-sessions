// Rapport de clôture d'un événement en CSV (séparateur « ; », virgule décimale : s'ouvre directement dans Excel belge).
import { cellule, euros } from './export.js';

export function lignesVersCsvRapport(rap) {
  const taux = (bp) => String(bp / 100).replace('.', ',');
  const l = [];
  l.push(['Rapport de clôture', cellule(rap.evenement.nom), cellule(rap.evenement.debut_le), `généré le ${cellule(rap.genere_le)}`].join(';'));
  l.push('');
  l.push('Ventes par ligne;Type;Canal;Taux TVA %;Quantité;Total TTC;Total HT;TVA');
  for (const v of rap.ventes) {
    l.push([cellule(v.libelle), cellule(v.type), cellule(v.canal), taux(v.taux_tva_bp), v.quantite, euros(v.ttc), euros(v.ht), euros(v.tva)].join(';'));
  }
  l.push(['TOTAL (hors invitations)', '', '', '', '', euros(rap.total.ttc), euros(rap.total.ht), euros(rap.total.tva)].join(';'));
  l.push('');
  l.push(`Entrées contrôlées;${rap.entres}`);
  l.push(`Commandes remboursées;${rap.remboursees.commandes};${euros(rap.remboursees.ttc)}`);
  l.push(`Commandes à rembourser à la main;${rap.a_rembourser}`);
  l.push('');
  l.push('Provenance (ventes en ligne);Commandes;Places;Total TTC');
  for (const s of rap.sources) l.push([cellule(s.source), s.commandes, s.places, euros(s.ttc)].join(';'));
  l.push('');
  l.push('Jour de paiement (UTC);Places;Total TTC');
  for (const j of rap.jours) l.push([cellule(j.jour), j.places, euros(j.ttc)].join(';'));
  l.push('');
  l.push(`Cases newsletter cochées;${rap.newsletter}`);
  l.push(`Commandes avec remarque;${rap.remarques}`);
  return `﻿${l.join('\r\n')}\r\n`;
}
