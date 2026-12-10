// Page d'administration : aucune donnée n'est écrite dans le HTML par concaténation (tout passe par textContent).
(() => {
  'use strict';
  if (window.top !== window.self) { document.documentElement.hidden = true; return; } // jamais dans un cadre d'une autre page
  const API = (window.SS_CONFIG && window.SS_CONFIG.api) || '';
  const CLE = 'ss_admin';
  const $ = (id) => document.getElementById(id);
  let evenementCourant = null;
  const jeton = () => { try { return sessionStorage.getItem(CLE) || ''; } catch { return ''; } };

  const montrer = (vue) => { for (const v of ['connexion', 'liste', 'evenement', 'impression', 'rapport', 'etat']) $('vue-' + v).hidden = v !== vue; $('deconnexion').hidden = vue === 'connexion'; };
  const dire = (texte, type = '') => { const m = $('message'); m.textContent = texte; m.className = type; };
  const euros = (c) => (c / 100).toLocaleString('fr-BE', { style: 'currency', currency: 'EUR' });
  const quand = (iso) => iso ? new Date(iso).toLocaleString('fr-BE', { timeZone: 'Europe/Brussels', dateStyle: 'short', timeStyle: 'short' }) : '';
  const versLocal = (iso) => { if (!iso) return ''; const d = new Date(iso); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  function el(tag, props = {}, ...enfants) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); }
    for (const c of enfants) e.append(c);
    return e;
  }
  const bouton = (libelle, fn, classe = 'petit secondaire') => el('button', { type: 'button', class: classe, onclick: fn }, libelle);

  async function appel(methode, chemin, corps) {
    let r;
    try {
      r = await fetch(API + chemin, { method: methode, headers: { authorization: 'Bearer ' + jeton(), 'content-type': 'application/json' }, body: corps === undefined ? undefined : JSON.stringify(corps) });
    } catch { throw new Error('Impossible de joindre le serveur.'); }
    let donnees = {};
    try { donnees = await r.json(); } catch { /* corps vide */ }
    if (r.status === 401) { try { sessionStorage.removeItem(CLE); } catch { /* ignoré */ } montrer('connexion'); }
    if (!r.ok) throw new Error(donnees.erreur || 'Erreur ' + r.status);
    return donnees;
  }
  const agir = async (fn, ok) => { try { await fn(); if (ok) dire(ok, 'ok'); else dire(''); } catch (e) { dire(e.message, 'erreur'); } };

  // ----- Liste des événements -----
  async function chargerListe() {
    const { evenements } = await appel('GET', '/api/admin/evenements');
    const conteneur = $('liste-evenements'); conteneur.replaceChildren();
    if (evenements.length === 0) conteneur.append(el('p', { class: 'doux' }, 'Aucun événement.'));
    for (const e of evenements) {
      const vendus = e.stats.vendus_en_ligne + e.stats.vendus_porte;
      conteneur.append(el('div', { class: 'carte' },
        el('div', {}, el('strong', {}, e.nom), el('span', {}, `${quand(e.debut_le)} · ${e.lieu || ''} · ${vendus} / ${e.jauge - e.quota_invites} places vendues · vente ${e.vente_ouverte ? 'ouverte' : 'fermée'}`)),
        bouton('Ouvrir', () => agir(() => ouvrir(e.id)), 'petit')));
    }
    montrer('liste');
  }

  // ----- Détail d'un événement -----
  async function ouvrir(id, garderCode = false) {
    evenementCourant = id;
    const d = await appel('GET', '/api/admin/evenement/' + encodeURIComponent(id));
    const e = d.evenement, s = d.stats;
    $('titre').textContent = `${e.nom} · ${quand(e.debut_le)}`;
    const places = e.jauge - e.quota_invites;
    const stats = [
      [`${s.vendus_en_ligne + s.vendus_porte} / ${places}`, 'places vendues'],
      [s.vendus_porte, 'dont vendues sur place'],
      [`${s.invites || 0} / ${e.quota_invites}`, 'invités'],
      [s.en_cours_de_paiement, 'en cours de paiement'],
      [`${s.entres}`, 'entrées contrôlées'],
      [euros(s.chiffre_centimes), 'encaissé (TTC)'],
      [s.a_rembourser, 'à rembourser à la main'],
    ];
    $('stats').replaceChildren(...stats.map(([v, l]) => el('div', { class: 'stat' }, el('b', {}, String(v)), el('span', {}, l))));
    $('etat-vente').textContent = e.vente_ouverte ? 'Vente en ligne : OUVERTE' : 'Vente en ligne : fermée';
    const b = $('bascule-vente'); b.textContent = e.vente_ouverte ? 'Fermer la vente' : 'Ouvrir la vente';
    b.onclick = () => agir(async () => { await appel('POST', `/api/admin/evenement/${encodeURIComponent(id)}/vente`, { ouverte: !e.vente_ouverte }); await ouvrir(id); }, e.vente_ouverte ? 'Vente fermée.' : 'Vente ouverte.');

    const ligneCode = (c) => el('div', { class: 'carte' },
      el('div', {}, el('strong', {}, `Code « ${c.role} »`), el('span', {}, `créé le ${quand(c.cree_le)}`)),
      el('div', { class: 'rang' },
        el('span', { class: 'pastille ' + (c.actif ? 'ok' : 'non') }, c.actif ? 'actif' : 'désactivé'),
        bouton(c.actif ? 'Désactiver' : 'Réactiver', () => agir(async () => {
          await appel('POST', `/api/admin/code/${c.id}/${c.actif ? 'desactiver' : 'activer'}`, {});
          await ouvrir(id);
        }))));
    $('liste-codes').replaceChildren(...(d.codes.length ? d.codes.map(ligneCode) : [el('p', { class: 'doux' }, 'Aucun code pour le moment.')]));
    const ligneAppareil = (a) => el('div', { class: 'carte' },
      el('div', {}, el('strong', {}, a.nom), el('span', {}, `${a.role} · connecté le ${quand(a.cree_le)}`)),
      a.revoque_le ? el('span', { class: 'pastille non' }, 'retiré')
        : bouton('Retirer ce téléphone', () => agir(async () => { await appel('POST', `/api/admin/appareil/${a.id}/revoquer`, {}); await ouvrir(id); }, 'petit danger')));
    $('liste-appareils').replaceChildren(...(d.appareils.length ? d.appareils.map(ligneAppareil) : [el('p', { class: 'doux' }, 'Aucun téléphone connecté.')]));
    const ligneTarif = (t) => el('div', { class: 'carte' },
      el('div', {}, el('strong', {}, t.nom), el('span', {}, `${t.type === 'don' ? 'montant libre' : euros(t.prix_centimes)} · TVA ${t.taux_tva_bp / 100} % · ${t.id}${t.quota !== null && t.quota !== undefined ? ` · quota ${t.quota}` : ''}${t.reserve ? ' · réservé par code' : ''}`)),
      el('div', { class: 'rang' },
        el('span', { class: 'pastille ' + (t.actif ? 'ok' : 'non') }, t.actif ? 'en vente' : 'retiré'),
        t.nom === 'Invitation' && !t.actif ? el('span', {}, '') : bouton(t.actif ? 'Retirer' : 'Remettre', () => agir(async () => { await appel('POST', `/api/admin/tarif/${t.id}/actif`, { actif: !t.actif }); await ouvrir(id); })),
        t.type === 'don' || t.nom === 'Invitation' ? el('span', {}, '') : bouton('Quota', () => changerQuota(t)),
        t.type === 'don' || t.nom === 'Invitation' ? el('span', {}, '') : (t.reserve
          ? bouton('Retirer le code', () => agir(async () => { await appel('POST', `/api/admin/tarif/${t.id}/code`, { retirer: true }); await ouvrir(id); }, 'Le tarif est de nouveau ouvert à tous.'))
          : bouton('Réserver par code', () => nouveauCodeTarif(t)))));
    $('liste-tarifs').replaceChildren(...d.tarifs.map(ligneTarif));
    const ligneCommande = (c) => {
      const mail = c.statut !== 'payee' ? '' : c.mail_envoye_le ? 'mail envoyé' : c.email ? 'mail PAS ENCORE envoyé' : 'sans e-mail';
      const detail = [quand(c.cree_le), c.invite ? 'invitation' : c.canal === 'porte' ? 'sur place' : 'en ligne', c.source ? 'via ' + c.source : '', c.statut, mail, c.email, c.remarque ? 'remarque : ' + c.remarque : ''].filter(Boolean).join(' · ');
      return el('div', { class: 'carte' },
        el('div', {}, el('strong', {}, `${c.nom} · ${c.places} place(s) · ${euros(c.total_centimes)}`), el('span', {}, detail)),
        c.statut === 'payee' && c.finalisee_le ? bouton('Renvoyer le mail', () => renvoyer(c)) : el('span', {}, ''));
    };
    $('liste-commandes').replaceChildren(...(d.commandes.length ? d.commandes.map(ligneCommande) : [el('p', { class: 'doux' }, 'Aucune commande.')]));
    const fp = $('form-programme');
    fp.elements.ouvre.value = versLocal(e.vente_ouvre_le); fp.elements.ferme.value = versLocal(e.vente_ferme_le);
    fp.elements.rappel.checked = !!e.rappel_actif; fp.elements.merci.checked = !!e.merci_actif;
    $('info-invites').textContent = `${s.invites || 0} place(s) d'invitation créée(s) sur ${e.quota_invites} gardées pour les invités. Elles ne réduisent jamais les places vendues en ligne.`;
    appel('GET', `/api/admin/evenement/${encodeURIComponent(id)}/attente`).then((w) => {
      $('info-attente').textContent = `${w.inscrits} personne(s) inscrite(s), dont ${w.a_prevenir} pas encore prévenue(s). Elles sont prévenues automatiquement, une seule fois, quand des places se libèrent.`;
    }, () => { $('info-attente').textContent = ''; });
    $('liste-billets').replaceChildren(); $('msg-resultat').replaceChildren();
    if (!garderCode) $('code-neuf').hidden = true;
    montrer('evenement');
  }

  async function renvoyer(c) {
    const saisi = window.prompt('Envoyer à quelle adresse e-mail ?', c.email || '');
    if (saisi === null) return;
    await agir(async () => { const r = await appel('POST', `/api/admin/commande/${c.id}/renvoyer-mail`, { email: saisi.trim() }); if (!r.envoye) throw new Error('Le mail n\'a pas pu partir, réessayez.'); await ouvrir(evenementCourant); }, 'Mail renvoyé.');
  }

  async function nouveauCode(role) {
    const r = await appel('POST', '/api/admin/code', { evenement: evenementCourant, role });
    const z = $('code-neuf');
    const qr = window.qrcode(0, 'M'); qr.addData(`${location.origin}/entree/#c=${r.code}`); qr.make();
    const consigne = r.role === 'caisse' ? 'Ce QR permet de contrôler ET de vendre sur place : à montrer seulement à l\'équipe de caisse.' : 'Les bénévoles scannent ce QR avec l\'appareil photo de leur téléphone : l\'appli s\'ouvre et se connecte toute seule.';
    z.replaceChildren(el('p', {}, `Code « ${r.role} » : notez-le maintenant, il ne sera plus affiché.`), el('b', {}, r.code.replace(/(.{5})/, '$1 ')),
      el('img', { src: qr.createDataURL(6, 4), alt: 'QR de connexion', width: '240', height: '240' }), el('p', {}, consigne),
      el('button', { type: 'button', class: 'petit secondaire', onclick: () => { z.hidden = true; z.replaceChildren(); } }, 'Cacher ce QR'));
    z.hidden = false;
    await ouvrir(evenementCourant, true);
  }

  async function changerQuota(t) {
    const saisi = window.prompt('Nombre maximum de places pour ce tarif (laisser vide = pas de limite) :', t.quota ?? '');
    if (saisi === null) return;
    await agir(async () => { await appel('POST', `/api/admin/tarif/${t.id}/quota`, { quota: saisi.trim() === '' ? null : Number(saisi) }); await ouvrir(evenementCourant); }, 'Quota enregistré.');
  }

  async function nouveauCodeTarif(t) {
    await agir(async () => {
      const r = await appel('POST', `/api/admin/tarif/${t.id}/code`, {});
      await ouvrir(evenementCourant, true);
      const z = $('code-neuf');
      z.replaceChildren(el('p', {}, `Code du tarif « ${t.nom} » : notez-le maintenant, il ne sera plus affiché.`), el('b', {}, r.code),
        el('p', {}, 'Ce tarif est invisible sur la page de vente sans ce code. Donnez-le seulement aux personnes concernées (adhérents, partenaires, pré-vente).'),
        el('button', { type: 'button', class: 'petit secondaire', onclick: () => { z.hidden = true; z.replaceChildren(); } }, 'Cacher ce code'));
      z.hidden = false;
    });
  }

  async function chercherBillets(q) {
    const d = await appel('GET', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/billets?q=${encodeURIComponent(q)}`);
    const zone = $('liste-billets');
    if (!d.billets.length) { zone.replaceChildren(el('p', { class: 'doux' }, 'Aucun billet trouvé.')); return; }
    zone.replaceChildren(...d.billets.map((b) => el('div', { class: 'carte' },
      el('div', {}, el('strong', {}, b.nom), el('span', {}, `${b.tarif_nom} · réf. ${b.ref} · ${b.invite ? 'invitation · ' : ''}${b.statut !== 'valide' ? b.statut : b.utilise ? 'déjà entré' : 'valable'}`)),
      b.statut === 'valide' ? el('div', { class: 'rang' },
        bouton('Changer le nom', () => agir(async () => {
          const n = window.prompt('Nouveau nom sur le billet :', b.nom); if (n === null || !n.trim()) return;
          await appel('POST', `/api/admin/billet/${b.id}/nom`, { nom: n.trim() }); await chercherBillets(q);
        }, 'Nom modifié.')),
        b.utilise ? el('span', {}, '') : bouton('Réémettre', () => agir(async () => {
          if (!window.confirm('Annuler ce billet et en envoyer un nouveau ? L\'ancien QR ne fonctionnera plus.')) return;
          const r = await appel('POST', `/api/admin/billet/${b.id}/reemettre`, {}); await chercherBillets(q);
          dire(r.mail_envoye ? 'Nouveau billet créé et envoyé par mail.' : 'Nouveau billet créé (pas de mail envoyé : pas d\'adresse, ou envoi impossible).', 'ok');
        })),
        b.utilise ? el('span', {}, '') : bouton('Annuler le billet', () => agir(async () => {
          if (!window.confirm('Annuler ce billet ? Il ne passera plus à l\'entrée. Aucun remboursement n\'est fait par la billetterie.')) return;
          await appel('POST', `/api/admin/billet/${b.id}/annuler`, {}); await chercherBillets(q);
        }, 'Billet annulé.'), 'petit danger')) : el('span', {}, ''))));
  }

  const tableau = (entetes, lignes) => el('table', { class: 'rapport' }, el('tr', {}, ...entetes.map((h) => el('th', {}, h))), ...lignes.map((l) => el('tr', {}, ...l.map((c) => el('td', {}, String(c ?? ''))))));
  async function voirRapport() {
    const r = await appel('GET', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/rapport`);
    $('rapport-titre').textContent = `Rapport · ${r.evenement.nom} · ${quand(r.evenement.debut_le)}`;
    const taux = (bp) => `${bp / 100} %`;
    $('rapport-corps').replaceChildren(
      el('h3', {}, 'Ventes par ligne'),
      tableau(['Ligne', 'Canal', 'TVA', 'Quantité', 'TTC', 'HT', 'TVA'], [
        ...r.ventes.map((v) => [v.libelle, v.canal, taux(v.taux_tva_bp), v.quantite, euros(v.ttc), euros(v.ht), euros(v.tva)]),
        ['TOTAL (hors invitations)', '', '', '', euros(r.total.ttc), euros(r.total.ht), euros(r.total.tva)]]),
      el('p', {}, `${r.entres} entrée(s) contrôlée(s) · ${r.remboursees.commandes} commande(s) remboursée(s) · ${r.a_rembourser} à rembourser à la main`),
      el('h3', {}, 'Provenance des ventes en ligne'),
      r.sources.length ? tableau(['Provenance', 'Commandes', 'Places', 'TTC'], r.sources.map((s) => [s.source, s.commandes, s.places, euros(s.ttc)])) : el('p', { class: 'doux' }, 'Aucune vente en ligne.'),
      el('h3', {}, 'Ventes par jour'),
      r.jours.length ? tableau(['Jour (UTC)', 'Places', 'TTC'], r.jours.map((j) => [j.jour, j.places, euros(j.ttc)])) : el('p', { class: 'doux' }, 'Aucune vente en ligne.'),
      el('p', {}, `${r.newsletter} case(s) newsletter cochée(s) · ${r.remarques} commande(s) avec remarque`));
    montrer('rapport');
  }
  async function telechargerRapport() {
    let r;
    try { r = await fetch(`${API}/api/admin/evenement/${encodeURIComponent(evenementCourant)}/rapport?format=csv`, { headers: { authorization: 'Bearer ' + jeton() } }); } catch { throw new Error('Impossible de joindre le serveur.'); }
    if (!r.ok) throw new Error('Rapport impossible (' + r.status + ').');
    const url = URL.createObjectURL(await r.blob());
    const a = el('a', { href: url, download: `rapport-${evenementCourant}.csv` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function voirEtat() {
    const s = await appel('GET', '/api/admin/etat');
    const ok = (b) => (b ? 'oui' : 'NON');
    $('etat-titre').textContent = 'État du système';
    $('etat-corps').replaceChildren(
      el('p', {}, `Mode de paiement : ${s.mode_stripe === 'live' ? 'RÉEL (live)' : 'test (fausse monnaie)'}`),
      el('p', {}, `Dernier passage de la tâche automatique : ${s.dernier_passage_tache ? quand(s.dernier_passage_tache) : 'jamais vu'} (elle passe toutes les 5 minutes)`),
      tableau(['À surveiller', 'Valeur'], [
        ['Mails de billets pas encore partis', s.mails_non_partis], ['Paiements sans billets créés', s.paiements_sans_billets],
        ['Commandes à rembourser à la main', s.a_rembourser], ['Erreurs (24 h)', s.erreurs_24h], ['Alertes (24 h)', s.alertes_24h], ['Paniers en cours', s.paniers_en_cours]]),
      el('h3', {}, 'Configuration (présent ou non, jamais la valeur)'),
      tableau(['Secret', 'Présent'], Object.entries(s.secrets).map(([k, v]) => [k, ok(v)])));
    montrer('etat');
  }
  async function voirJournal() {
    const d = await appel('GET', '/api/admin/journal');
    $('etat-titre').textContent = 'Journal (100 derniers événements)';
    $('etat-corps').replaceChildren(d.journal.length ? tableau(['Quand', 'Niveau', 'Événement', 'Référence', 'Détail'], d.journal.map((j) => [quand(j.quand), j.niveau, j.evenement, j.commande_id ? String(j.commande_id).slice(0, 8) : '', j.detail || ''])) : el('p', { class: 'doux' }, 'Journal vide.'));
    montrer('etat');
  }

  const idEnvoi = () => { const o = crypto.getRandomValues(new Uint8Array(16)); return btoa(String.fromCharCode(...o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  async function apercuMessage() {
    const f = new FormData($('form-message'));
    const base = { sujet: f.get('sujet'), texte: f.get('texte') };
    const r = await appel('POST', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/message`, base);
    const zone = $('msg-resultat');
    if (!r.destinataires) { zone.replaceChildren(el('p', {}, 'Aucun destinataire pour le moment.')); return; }
    const envoi = idEnvoi();
    zone.replaceChildren(el('p', {}, `Ce message partira à ${r.destinataires} adresse(s) (ex. ${r.exemple.join(', ')}). Une adresse qui a plusieurs commandes ne le reçoit qu'une fois.`),
      el('button', { type: 'button', class: 'petit danger', onclick: () => agir(async () => {
        const res = await appel('POST', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/message`, { ...base, envoyer: true, confirmation: r.destinataires, envoi_id: envoi });
        zone.replaceChildren(el('p', {}, `Envoyé à ${res.envoyes} adresse(s).`));
      }, 'Message envoyé.') }, `Envoyer à ${r.destinataires} personne(s)`));
  }

  async function listeSecours() {
    const d = await appel('GET', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/liste`);
    $('impr-titre').textContent = `${d.evenement.nom} · liste d'entrée`;
    $('impr-info').textContent = `${d.billets.length} billet(s) · imprimée le ${quand(d.imprime_le)} · à ne pas diffuser`;
    const t = $('impr-table'); t.replaceChildren(el('tr', {}, ...['Entré', 'Nom', 'Billet', 'CD', 'Réf.'].map((h) => el('th', {}, h))));
    for (const b of d.billets) t.append(el('tr', {}, el('td', {}, b.deja_entre ? '✔' : el('span', { class: 'case' })), el('td', {}, b.nom), el('td', {}, b.tarif), el('td', {}, b.cd ? 'CD' : ''), el('td', {}, b.ref)));
    montrer('impression');
  }

  async function telechargerCsv() {
    let r;
    try { r = await fetch(`${API}/api/admin/evenement/${encodeURIComponent(evenementCourant)}/export`, { headers: { authorization: 'Bearer ' + jeton() } }); } catch { throw new Error('Impossible de joindre le serveur.'); }
    if (!r.ok) throw new Error('Export impossible (' + r.status + ').');
    const url = URL.createObjectURL(await r.blob());
    const a = el('a', { href: url, download: `ventes-${evenementCourant}.csv` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ----- Formulaires -----
  $('export-csv').addEventListener('click', () => agir(telechargerCsv, 'Fichier téléchargé.'));
  $('liste-secours').addEventListener('click', () => agir(listeSecours));
  $('voir-rapport').addEventListener('click', () => agir(voirRapport));
  $('fermer-rapport').addEventListener('click', () => montrer('evenement'));
  $('rapport-csv').addEventListener('click', () => agir(telechargerRapport, 'Fichier téléchargé.'));
  $('rapport-imprimer').addEventListener('click', () => window.print());
  $('voir-etat').addEventListener('click', () => agir(voirEtat));
  $('voir-journal').addEventListener('click', () => agir(voirJournal));
  $('fermer-etat').addEventListener('click', () => agir(chargerListe));
  $('form-recherche').addEventListener('submit', (ev) => { ev.preventDefault(); agir(() => chercherBillets($('recherche').value.trim())); });
  $('msg-apercu').addEventListener('click', () => agir(apercuMessage));
  $('msg-essai').addEventListener('click', () => agir(async () => {
    const f = new FormData($('form-message'));
    const r = await appel('POST', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/message`, { sujet: f.get('sujet'), texte: f.get('texte'), test_vers: f.get('essai') });
    if (!r.essai_envoye) throw new Error('Essai non envoyé.');
  }, 'Essai envoyé à l\'adresse indiquée.'));
  $('form-programme').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    agir(async () => {
      await appel('POST', `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/programme`, {
        ouvre_le: f.ouvre.value ? new Date(f.ouvre.value).toISOString() : null, ferme_le: f.ferme.value ? new Date(f.ferme.value).toISOString() : null,
        rappel_actif: f.rappel.checked, merci_actif: f.merci.checked });
      await ouvrir(evenementCourant);
    }, 'Programmation enregistrée.');
  });
  $('form-invitation').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const corps = { nom: f.get('nom'), email: f.get('email'), places: Number(f.get('places')), note: f.get('note') };
    const url = `/api/admin/evenement/${encodeURIComponent(evenementCourant)}/inviter`;
    agir(async () => {
      let r;
      try { r = await appel('POST', url, corps); } catch (e) {
        if (!/quota/i.test(e.message) || !window.confirm(e.message + '\n\nCréer quand même cette invitation ?')) throw e;
        r = await appel('POST', url, { ...corps, forcer: true });
      }
      ev.target.reset(); await ouvrir(evenementCourant);
      void r;
    }, 'Invitation créée (le billet part par mail si une adresse est indiquée).');
  });
  $('fermer-impression').addEventListener('click', () => montrer('evenement'));
  $('lancer-impression').addEventListener('click', () => window.print());
  $('form-connexion').addEventListener('submit', (ev) => {
    ev.preventDefault();
    try { sessionStorage.setItem(CLE, $('jeton').value.trim()); } catch { /* ignoré */ }
    $('jeton').value = '';
    agir(chargerListe);
  });
  $('deconnexion').addEventListener('click', () => { try { sessionStorage.removeItem(CLE); } catch { /* ignoré */ } dire(''); montrer('connexion'); });
  $('retour').addEventListener('click', () => agir(chargerListe));
  $('code-scan').addEventListener('click', () => agir(() => nouveauCode('scan')));
  $('code-caisse').addEventListener('click', () => agir(() => nouveauCode('caisse')));
  $('form-evenement').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    agir(async () => {
      await appel('POST', '/api/admin/evenement', { id: f.get('id'), nom: f.get('nom'), debut_le: new Date(f.get('debut')).toISOString(), lieu: f.get('lieu'), jauge: Number(f.get('jauge')), quota_invites: Number(f.get('quota')) });
      ev.target.reset(); await chargerListe();
    }, 'Événement créé (la vente est fermée).');
  });
  $('form-tarif').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    agir(async () => {
      await appel('POST', '/api/admin/tarif', { id: f.get('id'), evenement: evenementCourant, nom: f.get('nom'), type: f.get('type'), prix_centimes: Math.round(Number(f.get('prix')) * 100), taux_tva_bp: Number(f.get('tva')) });
      ev.target.reset(); await ouvrir(evenementCourant);
    }, 'Tarif ajouté.');
  });

  if (jeton()) agir(chargerListe); else montrer('connexion');
})();
