// Page de vente de TEST (formulaire). Sorti de vente.html pour que la politique de sécurité du contenu
// (CSP) puisse interdire les scripts en ligne.
(function () {
  'use strict';
  var API = window.SS_CONFIG.api, EVT = window.SS_CONFIG.evenement;
  var $ = function (id) { return document.getElementById(id); };
  var euros = function (c) { return (c / 100).toFixed(2).replace('.', ',') + ' €'; };
  var tarifs = [];

  if (new URLSearchParams(location.search).get('annule')) $('annule').hidden = false;

  fetch(API + '/api/evenement/' + encodeURIComponent(EVT)).then(function (r) { return r.json(); }).then(function (d) {
    if (!d.evenement) { $('erreur').textContent = 'Événement introuvable.'; return; }
    tarifs = d.tarifs;
    $('titre').textContent = d.evenement.nom;
    $('quand').textContent = new Date(d.evenement.debut_le).toLocaleString('fr-BE', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Europe/Brussels' })
      + (d.evenement.lieu ? ' · ' + d.evenement.lieu : '');
    if (d.complet || !d.evenement.vente_ouverte) { $('complet').hidden = false; $('formulaire').hidden = true; }

    var zone = $('tarifs-billets');
    tarifs.filter(function (t) { return t.type === 'billet'; }).forEach(function (t) {
      var l = document.createElement('div'); l.className = 'ligne-choix';
      var lab = document.createElement('label');
      var radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'tarif'; radio.value = t.id; radio.required = true;
      var txt = document.createElement('span'); txt.textContent = t.nom + ' : ' + euros(t.prix_centimes);
      lab.appendChild(radio); lab.appendChild(txt); l.appendChild(lab); zone.appendChild(l);
    });
    var cd = tarifs.filter(function (t) { return t.type === 'cd'; })[0];
    if (cd) { $('bloc-cd').hidden = false; $('cd-libelle').textContent = 'Ajouter le CD : ' + euros(cd.prix_centimes) + ' (à retirer à l\'entrée)'; }
    if (tarifs.some(function (t) { return t.type === 'don'; })) $('bloc-don').hidden = false;
    for (var i = 1; i <= 6; i++) { var o = document.createElement('option'); o.value = i; o.textContent = i; $('places').appendChild(o); }
    calculer();
  }, function () { $('erreur').textContent = 'Impossible de charger la vente. Réessayez plus tard.'; });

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
  var jetonTurnstile = '';
  if (window.SS_CONFIG.turnstile) {
    var zone = document.createElement('div');
    zone.id = 'zone-turnstile';
    $('payer').parentNode.insertBefore(zone, $('payer'));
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
    var corps = { evenement_id: EVT, nom: $('nom').value, email: $('email').value, lignes: lignes, don_centimes: donCentimes() };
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
        if (window.SS_CONFIG.turnstile && window.turnstile) { jetonTurnstile = ''; try { window.turnstile.reset(); } catch (e) {} }
      }, function () { $('erreur').textContent = 'Pas de connexion. Réessayez.'; $('payer').disabled = false; });
  });
})();
