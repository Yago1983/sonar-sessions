// Page de vente (formulaire). Sorti de vente.html pour que la politique de sécurité du contenu (CSP) interdise les scripts en ligne.
// Paramètres d'adresse acceptés : ?e=<événement> (sinon celui de config.js), ?src=<provenance> (instagram, newsletter, affiche...), ?annule=1.
(function () {
  'use strict';
  var API = window.SS_CONFIG.api;
  var params = new URLSearchParams(location.search);
  var EVT = /^[A-Za-z0-9_-]{1,64}$/.test(params.get('e') || '') ? params.get('e') : window.SS_CONFIG.evenement;
  var SRC = (params.get('src') || params.get('utm_source') || '').toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(SRC)) SRC = '';
  var $ = function (id) { return document.getElementById(id); };
  var euros = function (c) { return (c / 100).toFixed(2).replace('.', ',') + ' €'; };
  var tarifs = [];
  var codeAcces = '';
  var jetonTurnstile = '';
  var dejaConstruit = false;

  if (params.get('annule')) $('annule').hidden = false;

  function quand(d) {
    return new Date(d).toLocaleString('fr-BE', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Europe/Brussels' });
  }

  function charger() {
    var entetes = codeAcces ? { 'x-code-acces': codeAcces } : {};
    return fetch(API + '/api/evenement/' + encodeURIComponent(EVT), { headers: entetes }).then(function (r) {
      return r.json().then(function (d) { return { statut: r.status, data: d }; });
    });
  }

  function afficher(d) {
    var choixPrecedent = document.querySelector('input[name=tarif]:checked');
    var idChoisi = choixPrecedent ? choixPrecedent.value : null;
    tarifs = d.tarifs;
    $('titre').textContent = d.evenement.nom;
    $('quand').textContent = quand(d.evenement.debut_le) + (d.evenement.lieu ? ' · ' + d.evenement.lieu : '');
    $('complet').hidden = true; $('ferme').hidden = true; $('bientot').hidden = true; $('attente').hidden = true;
    $('formulaire').hidden = false;
    if (d.evenement.ouvre_le) {
      $('bientot').textContent = 'La vente ouvrira le ' + quand(d.evenement.ouvre_le) + '.';
      $('bientot').hidden = false; $('formulaire').hidden = true;
    } else if (!d.evenement.vente_ouverte) {
      $('ferme').hidden = false; $('formulaire').hidden = true;
    } else if (d.complet) {
      $('complet').hidden = false; $('formulaire').hidden = true; $('attente').hidden = false;
    }
    var zone = $('tarifs-billets');
    while (zone.firstChild) zone.removeChild(zone.firstChild);
    tarifs.filter(function (t) { return t.type === 'billet'; }).forEach(function (t) {
      var l = document.createElement('div'); l.className = 'ligne-choix';
      var lab = document.createElement('label');
      var radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'tarif'; radio.value = t.id; radio.required = true;
      if (t.epuise) radio.disabled = true;
      if (t.id === idChoisi && !t.epuise) radio.checked = true;
      var txt = document.createElement('span');
      txt.textContent = t.nom + ' : ' + euros(t.prix_centimes) + (t.epuise ? ' (épuisé)' : '') + (t.reserve ? ' (tarif réservé)' : '');
      lab.appendChild(radio); lab.appendChild(txt); l.appendChild(lab); zone.appendChild(l);
    });
    var cd = tarifs.filter(function (t) { return t.type === 'cd'; })[0];
    $('bloc-cd').hidden = !cd;
    if (cd) $('cd-libelle').textContent = 'Ajouter le CD : ' + euros(cd.prix_centimes) + ' (à retirer à l\'entrée)';
    $('bloc-don').hidden = !tarifs.some(function (t) { return t.type === 'don'; });
    if (!dejaConstruit) {
      for (var i = 1; i <= 6; i++) { var o = document.createElement('option'); o.value = i; o.textContent = i; $('places').appendChild(o); }
      dejaConstruit = true;
    }
    calculer();
  }

  charger().then(function (r) {
    if (!r.data.evenement) { $('erreur').textContent = 'Événement introuvable.'; $('formulaire').hidden = true; return; }
    afficher(r.data);
  }, function () { $('erreur').textContent = 'Impossible de charger la vente. Réessayez plus tard.'; });

  // Code de tarif réservé (adhérents, partenaires, pré-vente)
  $('lien-code').addEventListener('click', function (e) { e.preventDefault(); $('bloc-code').hidden = !$('bloc-code').hidden; });
  $('appliquer-code').addEventListener('click', function () {
    var v = $('code').value.trim();
    $('erreur').textContent = '';
    if (!v) return;
    codeAcces = v;
    charger().then(function (r) {
      if (r.statut === 429) { $('erreur').textContent = 'Trop d\'essais. Réessayez dans quelques minutes.'; codeAcces = ''; return; }
      if (!r.data.evenement) return;
      var reserve = r.data.tarifs.some(function (t) { return t.reserve; });
      afficher(r.data);
      $('erreur').textContent = reserve ? '' : 'Ce code n\'est pas reconnu.';
      if (!reserve) codeAcces = '';
    });
  });

  // Liste d'attente quand c'est complet
  $('form-attente').addEventListener('submit', function (e) {
    e.preventDefault();
    var mail = $('mail-attente').value.trim();
    $('msg-attente').textContent = '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail)) { $('msg-attente').textContent = 'Merci d\'indiquer une adresse e-mail valide.'; return; }
    fetch(API + '/api/attente', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ evenement_id: EVT, email: mail }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (r) { $('msg-attente').textContent = r.ok ? 'C\'est noté : vous recevrez un e-mail si des places se libèrent.' : (r.d.erreur || 'Une erreur est survenue.'); },
        function () { $('msg-attente').textContent = 'Pas de connexion. Réessayez.'; });
  });

  function tarifChoisi() {
    var r = document.querySelector('input[name=tarif]:checked');
    return r && tarifs.filter(function (t) { return t.id === r.value; })[0];
  }
  function donCentimes() { var v = parseFloat(String($('don').value).replace(',', '.')); return isFinite(v) && v > 0 ? Math.round(v * 100) : 0; }
  // Total indicatif seulement : le serveur recalcule tout.
  function calculer() {
    var t = tarifChoisi(), n = parseInt($('places').value, 10) || 1, cd = tarifs.filter(function (x) { return x.type === 'cd'; })[0];
    var total = (t ? t.prix_centimes * n : 0) + ($('cd').checked && cd ? cd.prix_centimes : 0) + donCentimes();
    $('total').textContent = euros(total);
  }
  $('formulaire').addEventListener('input', calculer);

  // Anti-robots Turnstile : actif seulement si une clé de site publique est mise dans billet/config.js (turnstile: '...').
  if (window.SS_CONFIG.turnstile) {
    var zoneT = document.createElement('div');
    zoneT.id = 'zone-turnstile';
    $('payer').parentNode.insertBefore(zoneT, $('payer'));
    window.onloadTurnstile = function () {
      window.turnstile.render('#zone-turnstile', {
        sitekey: window.SS_CONFIG.turnstile, language: 'fr',
        callback: function (j) { jetonTurnstile = j; },
        'expired-callback': function () { jetonTurnstile = ''; },
        'error-callback': function () { jetonTurnstile = ''; }
      });
    };
    var sc = document.createElement('script');
    sc.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onloadTurnstile';
    sc.async = true; sc.defer = true;
    document.head.appendChild(sc);
  }

  $('formulaire').addEventListener('submit', function (e) {
    e.preventDefault();
    $('erreur').textContent = '';
    var t = tarifChoisi();
    if (!$('nom').value.trim()) return ($('erreur').textContent = 'Merci d\'indiquer votre nom.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test($('email').value.trim())) return ($('erreur').textContent = 'Merci d\'indiquer une adresse e-mail valide.');
    if (!t) return ($('erreur').textContent = 'Merci de choisir un tarif.');
    if (!$('accord').checked) return ($('erreur').textContent = 'Merci d\'accepter les conditions de vente.');
    var lignes = [{ tarif_id: t.id, quantite: parseInt($('places').value, 10) }];
    var cd = tarifs.filter(function (x) { return x.type === 'cd'; })[0];
    if ($('cd').checked && cd) lignes.push({ tarif_id: cd.id, quantite: 1 });
    // On n'envoie JAMAIS de prix : seulement des identifiants de tarif et des quantités.
    var corps = {
      evenement_id: EVT, nom: $('nom').value, email: $('email').value, lignes: lignes, don_centimes: donCentimes(),
      remarque: $('remarque').value, newsletter: $('newsletter').checked
    };
    if (SRC) corps.source = SRC;
    if (codeAcces) corps.code_acces = codeAcces;
    if (window.SS_CONFIG.turnstile) {
      if (!jetonTurnstile) return ($('erreur').textContent = 'Merci de patienter pendant la vérification anti-robots, puis de réessayer.');
      corps.turnstile = jetonTurnstile;
    }
    $('payer').disabled = true;
    fetch(API + '/api/commande', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corps) })
      .then(function (r) { return r.json().then(function (d) { return { statut: r.status, data: d }; }); })
      .then(function (r) {
        if (r.statut === 200 && /^https:\/\//.test(r.data.url_paiement)) { location.href = r.data.url_paiement; return; }
        $('erreur').textContent = r.data.erreur || 'Une erreur est survenue. Réessayez.';
        $('payer').disabled = false;
        if (window.SS_CONFIG.turnstile && window.turnstile) { jetonTurnstile = ''; try { window.turnstile.reset(); } catch (x) {} }
      }, function () { $('erreur').textContent = 'Pas de connexion. Réessayez.'; $('payer').disabled = false; });
  });
})();
