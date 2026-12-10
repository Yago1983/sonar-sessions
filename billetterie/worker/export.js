// Export comptable : une ligne par ligne de commande (billets, CD, dons), commandes payées uniquement.
// Pas de nom ni d'e-mail dans l'export. Montants en euros avec virgule, séparateur « ; » (Excel belge).
// Commande remboursée : deux lignes. La vente d'origine (statut « payee ») puis une ligne d'annulation
// aux montants NÉGATIFS (statut « remboursee »), pour que les totaux du tableur soient justes.

const BASE_EXPORT = `
SELECT c.payee_le AS date_paiement, c.id AS commande, e.nom AS evenement, l.libelle, l.type,
       l.quantite, l.prix_unitaire_ttc, l.total_ttc, l.taux_tva_bp, l.total_ht, l.total_tva, c.statut
FROM lignes_commande l
JOIN commandes c ON c.id = l.commande_id
JOIN evenements e ON e.id = c.evenement_id
WHERE c.statut IN ('payee','remboursee')`;
const TRI_EXPORT = `
ORDER BY c.payee_le, c.id, l.id`;
export const REQUETE_EXPORT = `${BASE_EXPORT}${TRI_EXPORT}`;
/** Même export pour un seul événement (un paramètre : l'identifiant de l'événement). */
export const REQUETE_EXPORT_EVENEMENT = `${BASE_EXPORT}
  AND c.evenement_id = ?${TRI_EXPORT}`;

export const euros = (centimes) => `${centimes < 0 ? '-' : ''}${Math.floor(Math.abs(centimes) / 100)},${String(Math.abs(centimes) % 100).padStart(2, '0')}`;

export function cellule(v) {
  const t = String(v ?? '');
  // Protège contre l'injection de formules dans un tableur et échappe les guillemets.
  // (aussi les cellules qui commencent par une tabulation ou un retour chariot, que certains tableurs ignorent avant « = »).
  const sur = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
  return /[";\n\r]/.test(sur) ? `"${sur.replace(/"/g, '""')}"` : sur;
}

export function lignesVersCsv(lignes) {
  const entete = ['Date paiement (UTC)', 'Commande', 'Événement', 'Libellé', 'Type', 'Quantité',
    'Prix unitaire TTC', 'Total TTC', 'Taux TVA %', 'Total HT', 'TVA', 'Statut'];
  // Une commande remboursée donne la vente d'origine + son annulation en négatif.
  const developpees = lignes.flatMap((l) => (l.statut === 'remboursee'
    ? [{ ...l, statut: 'payee' }, {
      ...l, statut: 'remboursee', quantite: -l.quantite, total_ttc: -l.total_ttc, total_ht: -l.total_ht, total_tva: -l.total_tva,
    }]
    : [l]));
  // Les nombres (fabriqués ici, jamais saisis par quelqu'un) passent tels quels : un montant négatif commence par « - »
  // et ne doit PAS être neutralisé. Seuls les textes passent par cellule().
  const texte = cellule;
  const nombre = (v) => String(v);
  const corps = developpees.map((l) => [
    texte(l.date_paiement), texte(l.commande), texte(l.evenement), texte(l.libelle), texte(l.type), nombre(l.quantite),
    nombre(euros(l.prix_unitaire_ttc)), nombre(euros(l.total_ttc)), nombre(String(l.taux_tva_bp / 100).replace('.', ',')),
    nombre(euros(l.total_ht)), nombre(euros(l.total_tva)), texte(l.statut),
  ].join(';'));
  return `﻿${[entete.join(';'), ...corps].join('\r\n')}\r\n`;
}
