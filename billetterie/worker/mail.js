import { qrEnPng, versBase64 } from './qrpng.js';
import { construireQr } from './qr.js';
import { LOGO_BLANC_PNG_BASE64 } from './assets/logo-blanc.js';

// Envoi des e-mails derrière une interface remplaçable.
// Interface : un « mailer » est un objet { envoyer({ to, sujet, texte, html }) } qui renvoie une promesse.
//  - creerMailerResend(env) : vrai envoi via Resend (clé dans env.RESEND_API_KEY, expéditeur dans env.MAIL_EXPEDITEUR)
//  - creerFauxMailer()      : pour les tests, garde les messages en mémoire, n'envoie rien.
// Le contenu du mail est construit par construireMailBillets. `pieces` = images jointes (QR codes), format Resend.

export function creerMailerResend(env) {
  return {
    async envoyer({ to, sujet, texte, html, pieces }) {
      if (!env.RESEND_API_KEY || !env.MAIL_EXPEDITEUR) throw new Error('mail_non_configure');
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: `${env.MAIL_NOM_EXPEDITEUR || 'Sonar Sessions'} <${env.MAIL_EXPEDITEUR}>`,
          to: [to],
          subject: sujet,
          text: texte,
          html,
          ...(pieces && pieces.length ? { attachments: pieces } : {}),
        }),
      });
      if (!r.ok) throw new Error('mail_refuse');
    },
    /** Envoi groupé (jusqu'à 100 messages par appel Resend, sans pièces jointes). Lève une erreur si un lot est refusé. */
    async envoyerLot(messages) {
      if (!env.RESEND_API_KEY || !env.MAIL_EXPEDITEUR) throw new Error('mail_non_configure');
      for (let i = 0; i < messages.length; i += 100) {
        const lot = messages.slice(i, i + 100).map((x) => ({
          from: `${env.MAIL_NOM_EXPEDITEUR || 'Sonar Sessions'} <${env.MAIL_EXPEDITEUR}>`, to: [x.to], subject: x.sujet, text: x.texte, html: x.html,
        }));
        const r = await fetch('https://api.resend.com/emails/batch', {
          method: 'POST', headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(lot),
        });
        if (!r.ok) throw new Error('mail_refuse');
      }
    },
  };
}

export function creerFauxMailer({ echec = false } = {}) {
  const envoyes = [];
  return {
    envoyes,
    echec,
    async envoyer(message) {
      if (this.echec) throw new Error('mail_echec_simule');
      envoyes.push(message);
    },
    async envoyerLot(messages) {
      if (this.echec) throw new Error('mail_echec_simule');
      for (const x of messages) envoyes.push(x);
    },
  };
}

/** Fichier agenda (.ics) d'un événement : durée supposée de 3 heures (l'heure de fin n'est pas connue de la billetterie). */
export function construireIcs(evenement, maintenant = new Date()) {
  const debut = new Date(evenement.debut_le);
  if (Number.isNaN(debut.getTime())) return null;
  const fin = new Date(debut.getTime() + 3 * 3600 * 1000);
  const f = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (t) => String(t ?? '').replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, '\\n').replace(/[\u0000-\u001f]/g, ' ');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sonar Artists//Billetterie//FR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    `UID:${String(evenement.id || 'evenement').replace(/[^A-Za-z0-9_-]/g, '')}@sonarartists.be`, `DTSTAMP:${f(maintenant)}`, `DTSTART:${f(debut)}`, `DTEND:${f(fin)}`,
    `SUMMARY:${esc(evenement.nom)}`, ...(evenement.lieu ? [`LOCATION:${esc(evenement.lieu)}`] : []), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n') + '\r\n';
}

export function echapperHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Gabarit repris de celui des e-mails de la plateforme : bandeau foncé avec logo blanc et mot de catégorie,
// corps blanc (texte 16 px), encadré crème avec filet à gauche, pied crème. Tableaux de 600 px, styles en ligne.
const BANDEAU = '#11011C';
const MAUVE = '#6C199B';
const CREME = '#F6F3EE';
const TEXTE = '#1d1a22';
const DOUX = '#6b6573';
const POLICE = "Arial,'Helvetica Neue',Helvetica,sans-serif";

function dateLisible(isoDate) {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '';
  const jour = new Intl.DateTimeFormat('fr-BE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Brussels' }).format(d);
  const heure = new Intl.DateTimeFormat('fr-BE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Brussels' }).format(d).replace(':', 'h');
  return { jour, heure };
}

/**
 * Construit le mail de confirmation : un « billet » par place, avec son QR code (image jointe, affichée dans le mail
 * et téléchargeable) et le lien vers la page du billet. Renvoie { sujet, texte, html, pieces }.
 */
export async function construireMailBillets({ commande, evenement, billets, urlBase, secretQr }) {
  const quand = dateLisible(evenement.debut_le);
  const total = billets.length;
  const pieces = [{ filename: 'logo-sonar-artists.png', content: LOGO_BLANC_PNG_BASE64, content_type: 'image/png', content_id: 'logo-sonar' }];
  const ics = construireIcs(evenement);
  const cartes = [];
  for (let i = 0; i < total; i++) {
    const b = billets[i];
    const n = i + 1;
    const cid = `qr-billet-${n}`;
    const png = await qrEnPng(await construireQr(secretQr, b.id));
    pieces.push({ filename: `billet-${n}.png`, content: versBase64(png), content_type: 'image/png', content_id: cid });
    const lien = `${urlBase}/billet/?b=${encodeURIComponent(b.id)}`;
    cartes.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px 0;">
<tr><td style="background:${CREME};border-left:4px solid ${MAUVE};padding:18px 20px;font-family:${POLICE};color:${TEXTE};">
<div style="font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:${MAUVE};">Billet ${n} sur ${total}</div>
<div style="font-size:20px;line-height:1.3;font-weight:700;margin-top:6px;">${echapperHtml(evenement.nom)}</div>
${quand ? `<div style="font-size:16px;margin-top:8px;">${echapperHtml(quand.jour)}, ${echapperHtml(quand.heure)}</div>` : ''}
${evenement.lieu ? `<div style="font-size:15px;margin-top:2px;color:${DOUX};">${echapperHtml(evenement.lieu)}</div>` : ''}
<div style="font-size:14px;margin-top:10px;color:${DOUX};">${echapperHtml(b.tarif_nom || 'Billet')}${b.cd_a_remettre ? ' · CD à retirer à l\'entrée' : ''}</div>
</td></tr>
<tr><td align="center" style="padding:18px 0 4px 0;">
<table role="presentation" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #d9d3dd;"><tr><td style="padding:10px;"><img src="cid:${cid}" width="220" height="220" alt="QR code du billet ${n}" style="display:block;width:220px;height:220px;"></td></tr></table>
</td></tr>
<tr><td align="center" style="padding:8px 0 0 0;font:14px/1.5 ${POLICE};color:${DOUX};">À présenter à l'entrée, sur téléphone ou imprimé.<br>
<a href="${echapperHtml(lien)}" style="color:${MAUVE};">Ouvrir ce billet sur le web</a></td></tr>
</table>`);
  }
  if (ics) pieces.push({ filename: 'evenement.ics', content: versBase64(new TextEncoder().encode(ics)), content_type: 'text/calendar' });
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>Vos billets - ${echapperHtml(evenement.nom)}</title></head>
<body style="margin:0;padding:0;background:#ebe7ee;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ebe7ee;"><tr><td align="center" style="padding:24px 10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;">
<tr><td style="background:${BANDEAU};padding:22px 28px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td align="left"><img src="cid:logo-sonar" width="150" alt="Sonar Artists" style="display:block;width:150px;height:auto;"></td>
<td align="right" style="font:700 12px ${POLICE};letter-spacing:3px;text-transform:uppercase;color:#ffffff;">Billets</td>
</tr></table></td></tr>
<tr><td style="padding:30px 28px 8px 28px;font-family:${POLICE};color:${TEXTE};">
<div style="font-size:24px;line-height:1.25;font-weight:700;">${commande.invite ? 'Votre invitation est prête' : 'Vos billets sont prêts'}</div>
<div style="font-size:16px;line-height:1.6;margin-top:14px;">Bonjour ${echapperHtml(commande.nom)},<br>${commande.invite ? 'vous êtes invité(e) à cet événement.' : 'votre commande est confirmée.'} ${total > 1 ? 'Chaque place a son propre billet ci-dessous : vous pouvez transférer ce mail aux personnes qui viennent avec vous.' : 'Votre billet se trouve ci-dessous.'} Les QR codes sont aussi joints à ce mail, en images, avec un fichier pour ajouter la date à votre agenda.</div>
</td></tr>
<tr><td style="padding:18px 28px 6px 28px;">${cartes.join('\n')}</td></tr>
<tr><td style="padding:0 28px 28px 28px;font:14px/1.6 ${POLICE};color:${DOUX};">Chaque billet ne peut être scanné qu'une seule fois : évitez de le publier sur les réseaux sociaux.</td></tr>
<tr><td style="background:${CREME};padding:20px 28px;font:13px/1.6 ${POLICE};color:${DOUX};">
<strong style="color:${TEXTE};">Sonar Artists ASBL</strong><br>
Une question ? Répondez à ce mail ou écrivez à <a href="mailto:info@sonarartists.be" style="color:${MAUVE};">info@sonarartists.be</a>.<br>
${commande.invite ? 'Vous recevez ce message parce que Sonar Artists vous a invité(e) à cet événement.' : 'Vous recevez ce message parce qu\'un achat de billets a été fait avec cette adresse.'}
</td></tr>
</table></td></tr></table></body></html>`;
  const texte = [
    `Bonjour ${commande.nom},`,
    '',
    commande.invite ? `Vous êtes invité(e) à « ${evenement.nom} ».` : `Votre commande pour « ${evenement.nom} » est confirmée.`,
    quand ? `${quand.jour} à ${quand.heure}${evenement.lieu ? ' - ' + evenement.lieu : ''}` : '',
    '',
    'Présentez le QR code de chaque billet à l\'entrée (sur téléphone ou imprimé). Les QR codes sont joints à ce mail ; chaque billet est aussi consultable ici :',
    '',
    ...billets.map((b, i) => `Billet ${i + 1} : ${urlBase}/billet/?b=${encodeURIComponent(b.id)}`),
    '',
    'Sonar Artists ASBL - info@sonarartists.be',
  ].join('\n');
  return { sujet: `${commande.invite ? 'Votre invitation' : 'Vos billets'} - ${evenement.nom}`, texte, html, pieces };
}

/**
 * Mail simple de l'organisateur aux personnes qui ont un billet (changement de lieu, info pratique, remerciement, rappel).
 * `texte` est du texte brut : il est échappé, les retours à la ligne sont conservés. Renvoie { sujet, texte, html }.
 */
export function construireMailMessage({ sujet, texte, evenement, nom = null, titre = 'Information' }) {
  const bonjour = nom ? `Bonjour ${nom},` : 'Bonjour,';
  const paragraphes = String(texte).split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 14px 0;">${echapperHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${echapperHtml(sujet)}</title></head>
<body style="margin:0;padding:0;background:#ebe7ee;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ebe7ee;"><tr><td align="center" style="padding:24px 10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;">
<tr><td style="background:${BANDEAU};padding:22px 28px;font:700 12px ${POLICE};letter-spacing:3px;text-transform:uppercase;color:#ffffff;">Sonar Artists &middot; ${echapperHtml(titre)}</td></tr>
<tr><td style="padding:28px;font:16px/1.6 ${POLICE};color:${TEXTE};">
<p style="margin:0 0 14px 0;">${echapperHtml(bonjour)}</p>${paragraphes}
${evenement ? `<p style="margin:18px 0 0 0;font-size:14px;color:${DOUX};">À propos de : ${echapperHtml(evenement.nom)}</p>` : ''}
</td></tr>
<tr><td style="background:${CREME};padding:20px 28px;font:13px/1.6 ${POLICE};color:${DOUX};"><strong style="color:${TEXTE};">Sonar Artists ASBL</strong><br>
Une question ? Écrivez à <a href="mailto:info@sonarartists.be" style="color:${MAUVE};">info@sonarartists.be</a>.<br>Vous recevez ce message parce que vous avez un billet pour cet événement.</td></tr>
</table></td></tr></table></body></html>`;
  const brut = [bonjour, '', String(texte), '', 'Sonar Artists ASBL - info@sonarartists.be'].join('\n');
  return { sujet, texte: brut, html };
}
