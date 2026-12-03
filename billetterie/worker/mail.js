// Envoi des e-mails derrière une interface remplaçable.
// Interface : un « mailer » est un objet { envoyer({ to, sujet, texte, html }) } qui renvoie une promesse.
//  - creerMailerBrevo(env) : vrai envoi via Brevo (clé dans env.BREVO_API_KEY, expéditeur dans env.MAIL_EXPEDITEUR)
//  - creerFauxMailer()      : pour les tests, garde les messages en mémoire, n'envoie rien.
// Le contenu du mail est construit par construireMailBillets (fonction pure).

export function creerMailerBrevo(env) {
  return {
    async envoyer({ to, sujet, texte, html }) {
      if (!env.BREVO_API_KEY || !env.MAIL_EXPEDITEUR) throw new Error('mail_non_configure');
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: env.MAIL_EXPEDITEUR, name: env.MAIL_NOM_EXPEDITEUR || 'Sonar Sessions' },
          to: [{ email: to }],
          subject: sujet,
          textContent: texte,
          htmlContent: html,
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

/** Construit le mail de confirmation : un lien par billet (la page du billet affiche le QR). */
export function construireMailBillets({ commande, evenement, billets, urlBase }) {
  const liens = billets.map((b, i) => ({ n: i + 1, url: `${urlBase}/billet/?b=${encodeURIComponent(b.id)}` }));
  const texte = [
    `Bonjour ${commande.nom},`,
    '',
    `Merci ! Votre commande pour « ${evenement.nom} » est confirmée.`,
    'Voici le lien de chaque billet. Présentez le QR code à l\'entrée (sur téléphone ou imprimé) :',
    '',
    ...liens.map((l) => `Billet ${l.n} : ${l.url}`),
    '',
    'À bientôt, l\'équipe Sonar Sessions.',
  ].join('\n');
  const html = `<p>Bonjour ${echapperHtml(commande.nom)},</p>
<p>Merci ! Votre commande pour « ${echapperHtml(evenement.nom)} » est confirmée.</p>
<p>Voici le lien de chaque billet. Présentez le QR code à l'entrée (sur téléphone ou imprimé) :</p>
<ul>${liens.map((l) => `<li><a href="${echapperHtml(l.url)}">Billet ${l.n}</a></li>`).join('')}</ul>
<p>À bientôt, l'équipe Sonar Sessions.</p>`;
  return { sujet: `Vos billets - ${evenement.nom}`, texte, html };
}
