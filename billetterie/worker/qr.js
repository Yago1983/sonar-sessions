// Format du QR : SS1.<idBillet>.<signature>
//  - idBillet : 128 bits aléatoires en base64url (22 caractères)
//  - signature : HMAC-SHA256(QR_SECRET, "SS1." + idBillet), tronqué à 16 octets, en base64url
// Aucune donnée personnelle dans le QR. Le secret reste dans le Worker : l'appli de scan
// envoie le texte lu au serveur, qui valide. Le secret n'est jamais envoyé à un téléphone.

import { depuisBase64url, egalTempsConstant, hmacSha256, versBase64url } from './outils.js';

const PREFIXE = 'SS1';

async function signature(secret, idBillet) {
  const h = await hmacSha256(secret, `${PREFIXE}.${idBillet}`);
  return versBase64url(h.slice(0, 16));
}

export async function construireQr(secret, idBillet) {
  return `${PREFIXE}.${idBillet}.${await signature(secret, idBillet)}`;
}

/** Vérifie un texte de QR. Renvoie l'id du billet, ou null si le QR est faux ou falsifié. */
export async function verifierQr(secret, texte) {
  if (typeof texte !== 'string' || texte.length > 100) return null;
  const parties = texte.trim().split('.');
  if (parties.length !== 3 || parties[0] !== PREFIXE) return null;
  const [, id, sig] = parties;
  const octetsId = depuisBase64url(id);
  if (!octetsId || octetsId.length !== 16) return null;
  const attendue = await signature(secret, id);
  return egalTempsConstant(attendue, sig) ? id : null;
}
