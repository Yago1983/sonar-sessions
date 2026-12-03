import { hmacSha256, versHex } from './outils.js';

// Trois secrets distincts, un par usage. Si un secret dédié n'est pas posé, on retombe sur le précédent
// (repli documenté dans LISEZMOI.md) : QR_SECRET est le seul obligatoire.
//   QR_SECRET   : signature des QR codes des billets (NE JAMAIS le changer : les billets déjà émis deviendraient invalides)
//   CODE_SECRET : empreinte (HMAC) des codes d'équipe. Repli : QR_SECRET.
//   IP_SECRET   : empreinte (HMAC) des adresses IP (limites de débit). Repli : CODE_SECRET puis QR_SECRET.
// Attention : poser CODE_SECRET APRÈS avoir créé des codes d'équipe change leur empreinte : il faut alors les recréer.

export const secretQr = (env) => env.QR_SECRET;
export const secretCode = (env) => env.CODE_SECRET || env.QR_SECRET;
export const secretIp = (env) => env.IP_SECRET || env.CODE_SECRET || env.QR_SECRET;

/** Empreinte de l'adresse IP de la requête (jamais l'adresse elle-même en base). */
export async function empreinteIp(env, request) {
  const ip = request.headers.get('cf-connecting-ip') || 'inconnue';
  return versHex(await hmacSha256(secretIp(env), `ip:${ip}`));
}
