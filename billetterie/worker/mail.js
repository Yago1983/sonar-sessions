import { qrEnPng, versBase64 } from './qrpng.js';
import { construireQr } from './qr.js';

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
  };
}

export function echapperHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const MAUVE = '#9b62d1';
const FOND = '#0e0b10';
const CARTE = '#19141c';
const POLICE = "'Helvetica Neue',Helvetica,Arial,sans-serif";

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
  const pieces = [];
  const cartes = [];
  for (let i = 0; i < total; i++) {
    const b = billets[i];
    const n = i + 1;
    const cid = `qr-billet-${n}`;
    const png = await qrEnPng(await construireQr(secretQr, b.id));
    pieces.push({ filename: `billet-${n}.png`, content: versBase64(png), content_type: 'image/png', content_id: cid });
    const lien = `${urlBase}/billet/?b=${encodeURIComponent(b.id)}`;
    cartes.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${CARTE};border:1px solid #2c2431;margin:0 0 18px 0;">
<tr><td style="background:${MAUVE};padding:9px 20px;font:700 12px ${POLICE};letter-spacing:2px;text-transform:uppercase;color:#ffffff;">Billet ${n} sur ${total}</td></tr>
<tr><td style="padding:20px 20px 6px 20px;font-family:${POLICE};color:#f6f3f8;">
<div style="font-size:22px;line-height:1.25;font-weight:800;">${echapperHtml(evenement.nom)}</div>
${quand ? `<div style="font-size:15px;margin-top:8px;color:#e4dcea;">${echapperHtml(quand.jour)} · ${echapperHtml(quand.heure)}</div>` : ''}
${evenement.lieu ? `<div style="font-size:14px;margin-top:3px;color:#a9a0b0;">${echapperHtml(evenement.lieu)}</div>` : ''}
<div style="font-size:13px;margin-top:12px;color:#a9a0b0;">${echapperHtml(b.tarif_nom || 'Billet')}${b.cd_a_remettre ? ' · CD à retirer à l\'entrée' : ''}</div>
</td></tr>
<tr><td align="center" style="padding:14px 20px 8px 20px;">
<table role="presentation" cellpadding="0" cellspacing="0" style="background:#ffffff;"><tr><td style="padding:10px;"><img src="cid:${cid}" width="220" height="220" alt="QR code du billet ${n}" style="display:block;width:220px;height:220px;"></td></tr></table>
</td></tr>
<tr><td align="center" style="padding:6px 20px 20px 20px;font:13px/1.5 ${POLICE};color:#a9a0b0;">À présenter à l'entrée, sur téléphone ou imprimé.<br>
<a href="${echapperHtml(lien)}" style="color:#c9a2ee;">Ouvrir ce billet sur le web</a></td></tr>
</table>`);
  }
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>Vos billets - ${echapperHtml(evenement.nom)}</title></head>
<body style="margin:0;padding:0;background:${FOND};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${FOND};"><tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
<tr><td style="padding:0 4px 22px 4px;font-family:${POLICE};">
<div style="font-size:13px;font-weight:700;letter-spacing:5px;text-transform:uppercase;color:${MAUVE};">Sonar Sessions</div>
<div style="font-size:28px;line-height:1.2;font-weight:800;color:#f6f3f8;margin-top:10px;">Vos billets sont là.</div>
<div style="font-size:15px;line-height:1.6;color:#cfc6d6;margin-top:12px;">Bonjour ${echapperHtml(commande.nom)}, votre commande est confirmée. ${total > 1 ? `Chaque personne a son propre billet ci-dessous : transférez-lui simplement ce mail.` : 'Votre billet se trouve ci-dessous.'} Les QR codes sont aussi joints à ce mail en images.</div>
</td></tr>
<tr><td>${cartes.join('\n')}</td></tr>
<tr><td style="padding:10px 4px 0 4px;font:13px/1.6 ${POLICE};color:#8f869a;">Un billet ne peut être scanné qu'une fois : ne le partagez pas sur les réseaux sociaux.<br>Une question ? Répondez à ce mail ou écrivez à sonar@sonar.management.<br><br>Sonar Artists ASBL</td></tr>
</table></td></tr></table></body></html>`;
  const texte = [
    `Bonjour ${commande.nom},`,
    '',
    `Votre commande pour « ${evenement.nom} » est confirmée.`,
    quand ? `${quand.jour} à ${quand.heure}${evenement.lieu ? ' - ' + evenement.lieu : ''}` : '',
    '',
    'Présentez le QR code de chaque billet à l\'entrée (sur téléphone ou imprimé). Les QR codes sont joints à ce mail ; chaque billet est aussi consultable ici :',
    '',
    ...billets.map((b, i) => `Billet ${i + 1} : ${urlBase}/billet/?b=${encodeURIComponent(b.id)}`),
    '',
    'À bientôt, l\'équipe Sonar Sessions.',
  ].join('\n');
  return { sujet: `Vos billets - ${evenement.nom}`, texte, html, pieces };
}
