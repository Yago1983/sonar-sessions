// Export comptable : une ligne par ligne de commande (billets, CD, dons), commandes payées uniquement.
// Pas de nom ni d'e-mail dans l'export. Montants en euros avec virgule, séparateur « ; » (Excel belge).

export const REQUETE_EXPORT = `
SELECT c.payee_le AS date_paiement, c.id AS commande, e.nom AS evenement, l.libelle, l.type,
       l.quantite, l.prix_unitaire_ttc, l.total_ttc, l.taux_tva_bp, l.total_ht, l.total_tva, c.statut
FROM lignes_commande l
JOIN commandes c ON c.id = l.commande_id
JOIN evenements e ON e.id = c.evenement_id
WHERE c.statut IN ('payee','remboursee')
ORDER BY c.payee_le, c.id, l.id`;

const euros = (centimes) => `${centimes < 0 ? '-' : ''}${Math.floor(Math.abs(centimes) / 100)},${String(Math.abs(centimes) % 100).padStart(2, '0')}`;

function cellule(v) {
  const t = String(v ?? '');
  // Protège contre l'injection de formules dans un tableur et échappe les guillemets.
  const sur = /^[=+\-@]/.test(t) ? `'${t}` : t;
  return /[";\n]/.test(sur) ? `"${sur.replace(/"/g, '""')}"` : sur;
}

export function lignesVersCsv(lignes) {
  const entete = ['Date paiement (UTC)', 'Commande', 'Événement', 'Libellé', 'Type', 'Quantité',
    'Prix unitaire TTC', 'Total TTC', 'Taux TVA %', 'Total HT', 'TVA', 'Statut'];
  const corps = lignes.map((l) => [
    l.date_paiement, l.commande, l.evenement, l.libelle, l.type, l.quantite,
    euros(l.prix_unitaire_ttc), euros(l.total_ttc), String(l.taux_tva_bp / 100).replace('.', ','),
    euros(l.total_ht), euros(l.total_tva), l.statut,
  ].map(cellule).join(';'));
  return `﻿${[entete.join(';'), ...corps].join('\r\n')}\r\n`;
}
