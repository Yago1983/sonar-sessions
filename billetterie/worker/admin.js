// Outils d'administration (utilisés par les scripts de billetterie/scripts/ et testés automatiquement).
// Ils fabriquent du SQL ou du texte ; rien ici ne se connecte à un service.

import { LONGUEUR_CODE_MIN, normaliserCode } from './entree.js';

// Alphabet des codes d'équipe : 31 caractères, sans 0/O, 1/I/L (ni minuscules) : pas d'ambiguïté à la lecture.
export const ALPHABET_CODE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const LONGUEUR_CODE_GENEREE = 10;

/** Code d'équipe aléatoire (10 caractères, source cryptographique, sans caractères ambigus). */
export function genererCode(longueur = LONGUEUR_CODE_GENEREE) {
  let code = '';
  while (code.length < longueur) {
    for (const o of crypto.getRandomValues(new Uint8Array(longueur * 2))) {
      if (o < 248 && code.length < longueur) code += ALPHABET_CODE[o % ALPHABET_CODE.length]; // 248 = 31 x 8 : pas de biais
    }
  }
  return code;
}

/** Renvoie un message d'erreur si le code est refusé, sinon null. */
export function refuserCode(code) {
  if (normaliserCode(code).length < LONGUEUR_CODE_MIN) return `Code trop court : au moins ${LONGUEUR_CODE_MIN} caractères.`;
  return null;
}

const REGEX_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * SQL pour retirer les téléphones d'un événement : révoque les appareils connectés (tous, ou ceux d'un nom donné,
 * ou un seul identifiant) et, avec `desactiverCodes`, désactive aussi les codes d'équipe (ce qui coupe immédiatement
 * tous les appareils, voir authentifierAppareil). Les valeurs sont validées puis écrites entre apostrophes.
 */
export function construireSqlRevocation({ evenement, nom = null, appareilId = null, desactiverCodes = false, maintenant = new Date() }) {
  if (!REGEX_ID.test(String(evenement ?? ''))) throw new Error('Identifiant d\'événement invalide.');
  if (appareilId !== null && !REGEX_ID.test(String(appareilId))) throw new Error('Identifiant d\'appareil invalide.');
  if (nom !== null && !/^[\p{L}\p{N} ._'-]{1,40}$/u.test(String(nom))) throw new Error('Nom d\'appareil invalide (lettres, chiffres, espaces).');
  const t = maintenant.toISOString();
  const filtres = [`evenement_id = '${evenement}'`, 'revoque_le IS NULL'];
  if (appareilId !== null) filtres.push(`id = '${appareilId}'`);
  if (nom !== null) filtres.push(`nom = '${String(nom).replace(/'/g, "''")}'`);
  const sql = [`UPDATE appareils SET revoque_le = '${t}' WHERE ${filtres.join(' AND ')};`];
  if (desactiverCodes) sql.push(`UPDATE codes_equipe SET actif = 0 WHERE evenement_id = '${evenement}';`);
  return sql;
}

/** Bilan des entrées par appareil : surtout les entrées « manuelles » (sans QR), à contrôler. */
export const REQUETE_BILAN_ENTREES = `
SELECT s.appareil_id AS appareil_id, COALESCE(a.nom, '(appareil effacé)') AS appareil,
       SUM(CASE WHEN s.mode = 'qr' AND s.resultat = 'valide' THEN 1 ELSE 0 END) AS entrees_qr,
       SUM(CASE WHEN s.mode = 'manuel' AND s.resultat = 'valide' THEN 1 ELSE 0 END) AS entrees_manuelles,
       SUM(CASE WHEN s.mode = 'manuel' THEN 1 ELSE 0 END) AS essais_manuels,
       SUM(CASE WHEN s.resultat = 'deja_utilise' THEN 1 ELSE 0 END) AS deja_utilises,
       SUM(CASE WHEN s.resultat = 'invalide' THEN 1 ELSE 0 END) AS invalides
FROM scans s
LEFT JOIN appareils a ON a.id = s.appareil_id
GROUP BY s.appareil_id, a.nom
ORDER BY entrees_manuelles DESC, appareil`;

/** Texte lisible du bilan (une ligne par appareil, avec le pourcentage d'entrées manuelles). */
export function bilanEntreesVersTexte(lignes) {
  if (lignes.length === 0) return 'Aucun scan enregistré.\n';
  const sortie = ['Appareil | entrées QR | entrées manuelles | essais manuels | déjà utilisés | invalides | % manuelles'];
  for (const l of lignes) {
    const valides = l.entrees_qr + l.entrees_manuelles;
    const pct = valides === 0 ? 0 : Math.round((l.entrees_manuelles / valides) * 100);
    sortie.push(`${l.appareil} (${String(l.appareil_id).slice(0, 6)}) | ${l.entrees_qr} | ${l.entrees_manuelles} | ${l.essais_manuels} | ${l.deja_utilises} | ${l.invalides} | ${pct} %`);
  }
  return `${sortie.join('\n')}\n`;
}

