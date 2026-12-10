// Anti-robots Cloudflare Turnstile pour la vente EN LIGNE (pas pour la caisse de l'équipe).
// Inactif tant que le secret TURNSTILE_SECRET n'est pas posé dans Cloudflare : aucun changement de comportement.
// Le secret est saisi par Kevin lui-même ; il n'est jamais écrit dans le dépôt.

const URL_VERIF = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function turnstileActif(env) {
  return typeof env.TURNSTILE_SECRET === 'string' && env.TURNSTILE_SECRET.length >= 10;
}

/** Vérifie un jeton auprès de Cloudflare. Renvoie true seulement si Cloudflare répond « success ». En cas de doute : false. */
export async function verifierTurnstile(env, jeton, ip = null) {
  if (typeof jeton !== 'string' || jeton.length < 10 || jeton.length > 2048) return false;
  try {
    const formulaire = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: jeton });
    if (ip) formulaire.set('remoteip', ip);
    const r = await fetch(URL_VERIF, { method: 'POST', body: formulaire, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return false;
    const d = await r.json();
    return d && d.success === true;
  } catch {
    return false;
  }
}
