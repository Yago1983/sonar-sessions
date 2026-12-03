// Calcul de la TVA, ligne par ligne, en centimes entiers.
//
// Règle : on part du prix TTC (le prix payé), on calcule le HT arrondi au centime,
// et la TVA est la différence (TTC - HT). Ainsi HT + TVA = TTC, toujours, sans reste.
// Taux en « points de base » : 600 = 6 %, 2100 = 21 %, 0 = pas de TVA (don).

export function calculerLigne(ttcCentimes, tauxBp) {
  if (!Number.isInteger(ttcCentimes) || ttcCentimes < 0) throw new Error('ttc invalide');
  if (!Number.isInteger(tauxBp) || tauxBp < 0) throw new Error('taux invalide');
  const diviseur = 10000 + tauxBp;
  // ht = ttc / (1 + taux), arrondi à l'entier le plus proche (0,5 vers le haut), en calcul entier exact.
  const ht = Math.floor((2 * ttcCentimes * 10000 + diviseur) / (2 * diviseur));
  return { ttc: ttcCentimes, ht, tva: ttcCentimes - ht };
}
