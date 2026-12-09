// Page d'administration : aucune donnée n'est écrite dans le HTML par concaténation (tout passe par textContent).
(() => {
  'use strict';
  if (window.top !== window.self) { document.documentElement.hidden = true; return; } // jamais dans un cadre d'une autre page
  const API = (window.SS_CONFIG && window.SS_CONFIG.api) || '';
  const CLE = 'ss_admin';
  const $ = (id) => document.getElementById(id);
  let evenementCourant = null;
  const jeton = () => { try { return sessionStorage.getItem(CLE) || ''; } catch { return ''; } };

  const montrer = (vue) => { for (const v of ['connexion', 'liste', 'evenement', 'impression']) $('vue-' + v).hidden = v !== vue; $('deconnexion').hidden = vue === 'connexion'; };
  const dire = (texte, type = '') => { const m = $('message'); m.textContent = texte; m.className = type; };
  const euros = (c) => (c / 100).toLocaleString('fr-BE', { style: 'currency', currency: 'EUR' });
  const quand = (iso) => iso ? new Date(iso).toLocaleString('fr-BE', { timeZone: 'Europe/Brussels', dateStyle: 'short', timeStyle: 'short' }) : '';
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
      el('div', {}, el('strong', {}, t.nom), el('span', {}, `${t.type === 'don' ? 'montant libre' : euros(t.prix_centimes)} · TVA ${t.taux_tva_bp / 100} % · ${t.id}`)),
      el('div', { class: 'rang' },
        el('span', { class: 'pastille ' + (t.actif ? 'ok' : 'non') }, t.actif ? 'en vente' : 'retiré'),
        bouton(t.actif ? 'Retirer' : 'Remettre', () => agir(async () => { await appel('POST', `/api/admin/tarif/${t.id}/actif`, { actif: !t.actif }); await ouvrir(id); }))));
    $('liste-tarifs').replaceChildren(...d.tarifs.map(ligneTarif));
    const ligneCommande = (c) => {
      const mail = c.statut !== 'payee' ? '' : c.mail_envoye_le ? 'mail envoyé' : c.email ? 'mail PAS ENCORE envoyé' : 'sans e-mail';
      const detail = [quand(c.cree_le), c.canal === 'porte' ? 'sur place' : 'en ligne', c.statut, mail, c.email].filter(Boolean).join(' · ');
      return el('div', { class: 'carte' },
        el('div', {}, el('strong', {}, `${c.nom} · ${c.places} place(s) · ${euros(c.total_centimes)}`), el('span', {}, detail)),
        c.statut === 'payee' && c.finalisee_le ? bouton('Renvoyer le mail', () => renvoyer(c)) : el('span', {}, ''));
    };
    $('liste-commandes').replaceChildren(...(d.commandes.length ? d.commandes.map(ligneCommande) : [el('p', { class: 'doux' }, 'Aucune commande.')]));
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
