// Petits outils partagés : identifiants, empreintes, comparaison à temps constant, réponses JSON.
// Tout repose sur Web Crypto (disponible dans Cloudflare Workers et dans Node 22).

const encodeur = new TextEncoder();

/** Octets -> texte base64url (sans « = »). */
export function versBase64url(octets) {
  let s = '';
  for (const o of octets) s += String.fromCharCode(o);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Texte base64url -> octets. Renvoie null si le texte est invalide. */
export function depuisBase64url(texte) {
  if (typeof texte !== 'string' || !/^[A-Za-z0-9_-]*$/.test(texte)) return null;
  const b64 = texte.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((texte.length + 3) % 4);
  try {
    const bin = atob(b64);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Identifiant aléatoire de 128 bits (16 octets) en base64url = 22 caractères. */
export function idAleatoire() {
  return versBase64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** Jeton d'appareil : 256 bits aléatoires. */
export function jetonAleatoire() {
  return versBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function versHex(octets) {
  return [...octets].map((o) => o.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(texte) {
  const h = await crypto.subtle.digest('SHA-256', encodeur.encode(texte));
  return versHex(new Uint8Array(h));
}

/** HMAC-SHA256 -> octets. */
export async function hmacSha256(secret, message) {
  const cle = await crypto.subtle.importKey(
    'raw', encodeur.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cle, encodeur.encode(message)));
}

/** Comparaison à temps constant de deux textes (ne s'arrête pas au premier écart). */
export function egalTempsConstant(a, b) {
  const x = encodeur.encode(String(a));
  const y = encodeur.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Date UTC ISO à partir d'un objet Date. */
export function iso(date) {
  return date.toISOString();
}

export function ajouterSecondes(date, s) {
  return new Date(date.getTime() + s * 1000);
}

/** « hh:mm » à l'heure de Bruxelles, pour afficher « déjà utilisé à 20:41 ». */
export function heureBruxelles(isoUtc) {
  return new Intl.DateTimeFormat('fr-BE', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Europe/Brussels',
  }).format(new Date(isoUtc));
}

export function reponseJson(corps, statut = 200, entetes = {}) {
  return new Response(JSON.stringify(corps), {
    status: statut,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...entetes },
  });
}

/** Message neutre pour toute erreur côté paiement : on ne montre jamais le détail de Stripe. */
export const MESSAGE_PAIEMENT_INDISPONIBLE =
  'Le paiement est momentanément indisponible. Merci de réessayer dans quelques minutes.';

/**
 * La vente en ligne est ouverte si l'interrupteur est sur « ouvert » ET si on est dans la fenêtre programmée
 * (ouverture / fermeture facultatives). Les dates sont des dates ISO en UTC : la comparaison de texte suffit.
 */
export function venteOuverte(evenement, maintenant) {
  if (!evenement || !evenement.vente_ouverte) return false;
  const t = iso(maintenant);
  if (evenement.vente_ouvre_le && t < evenement.vente_ouvre_le) return false;
  if (evenement.vente_ferme_le && t >= evenement.vente_ferme_le) return false;
  return true;
}

/** Empreinte d'un code de tarif réservé (espace de noms distinct de celui des codes d'équipe). */
export async function hacherCodeTarif(secret, code) {
  const propre = String(code ?? '').toUpperCase().replace(/[\s-]/g, '');
  return versHex(await hmacSha256(secret, `tarif:${propre}`));
}
