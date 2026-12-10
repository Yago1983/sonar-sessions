// Page du billet : affiche le QR (généré dans le navigateur à partir du texte signé par le serveur).
(function () {
  'use strict';
  var API = window.SS_CONFIG.api;
  var params = new URLSearchParams(location.search);
  var $ = function (id) { return document.getElementById(id); };
  var evenementCourant = null;
  function ics(e) {
    var f = function (d) { return new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); };
    var esc = function (t) { return String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); };
    var debut = new Date(e.debut_le);
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sonar Artists//Billetterie//FR', 'BEGIN:VEVENT',
      'UID:' + (e.id || 'evt') + '@sonarsessions.sonarartists.be', 'DTSTAMP:' + f(new Date()), 'DTSTART:' + f(debut),
      'DTEND:' + f(new Date(debut.getTime() + 3 * 3600000)), 'SUMMARY:' + esc(e.nom), 'LOCATION:' + esc(e.lieu), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  }
  if ($('agenda')) $('agenda').addEventListener('click', function () {
    if (!evenementCourant) return;
    var url = URL.createObjectURL(new Blob([ics(evenementCourant)], { type: 'text/calendar' }));
    var a = document.createElement('a'); a.href = url; a.download = 'concert.ics'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  });
  if ($('imprimer')) $('imprimer').addEventListener('click', function () { window.print(); });
  var euros = function (c) { return (c / 100).toFixed(2).replace('.', ',') + ' €'; };

  function erreur(t) { $('erreur').textContent = t; }
  function voir(id) { ['vue-attente', 'vue-liste', 'vue-billet'].forEach(function (v) { $(v).hidden = v !== id; }); }
  function json(chemin) {
    return fetch(API + chemin).then(function (r) { return r.json().then(function (d) { return { statut: r.status, data: d }; }); });
  }

  function afficherBillet(id) {
    json('/api/billet/' + encodeURIComponent(id)).then(function (r) {
      if (r.statut !== 200) { voir('none'); return erreur('Billet introuvable. Vérifiez le lien reçu par e-mail.'); }
      var b = r.data;
      $('evenement-nom').textContent = b.evenement.nom;
      evenementCourant = b.evenement;
      $('evenement-quand').textContent = new Date(b.evenement.debut_le).toLocaleString('fr-BE', {
        dateStyle: 'full', timeStyle: 'short', timeZone: 'Europe/Brussels' }) + (b.evenement.lieu ? ' · ' + b.evenement.lieu : '');
      $('billet-nom').textContent = b.nom;
      $('billet-tarif').textContent = b.tarif;
      $('billet-cd').hidden = !(b.cd_a_remettre > 0);
      if (b.cd_a_remettre > 1) $('billet-cd').firstChild.textContent = b.cd_a_remettre + ' CD vous attendent à l\'entrée.';
      var etat = $('etat-billet');
      if (b.statut !== 'valide') { etat.hidden = false; etat.className = 'etat mauvais'; etat.textContent = 'Ce billet n\'est plus valable (annulé ou remboursé).'; }
      else if (b.utilise) { etat.hidden = false; etat.className = 'etat mauvais'; etat.textContent = 'Ce billet a déjà été utilisé.'; }
      var qr = qrcode(0, 'M'); qr.addData(b.qr); qr.make();
      $('qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true }); // SVG fabriqué par la bibliothèque
      var t = $('recu'); t.textContent = '';
      b.recu.forEach(function (l) {
        var tr = document.createElement('tr');
        var a = document.createElement('td'); a.textContent = l.quantite + ' × ' + l.libelle;
        var c = document.createElement('td'); c.textContent = euros(l.total_ttc);
        tr.appendChild(a); tr.appendChild(c); t.appendChild(tr);
      });
      voir('vue-billet');
    }, function () { erreur('Impossible de charger le billet. Vérifiez votre connexion.'); });
  }

  // Retour de paiement : on interroge le serveur quelques secondes, le temps que le paiement soit confirmé.
  function suivreCommande(id, essai) {
    json('/api/commande/' + encodeURIComponent(id)).then(function (r) {
      if (r.statut !== 200) { voir('none'); return erreur('Commande introuvable.'); }
      if (r.data.statut === 'payee' && r.data.billets.length) {
        if (r.data.billets.length === 1) return afficherBillet(r.data.billets[0]);
        var zone = $('liens-billets'); zone.textContent = '';
        r.data.billets.forEach(function (b, i) {
          var a = document.createElement('a'); a.href = '?b=' + encodeURIComponent(b); a.textContent = 'Ouvrir le billet ' + (i + 1);
          a.style.cssText = 'display:block;background:#19141c;border:1px solid #2c2431;border-radius:12px;padding:16px;font-weight:700;text-decoration:none';
          zone.appendChild(a);
        });
        return voir('vue-liste');
      }
      if (r.data.statut === 'a_rembourser') { voir('none'); return erreur('Votre paiement a bien été reçu mais la place n\'est plus disponible. Nous vous contactons pour le remboursement.'); }
      if (['expiree', 'echouee', 'remboursee'].indexOf(r.data.statut) !== -1) { voir('none'); return erreur('Cette commande n\'a pas abouti. Vous pouvez réessayer depuis la page de vente.'); }
      if (essai > 30) { $('attente-texte').textContent = 'La confirmation prend plus de temps que prévu. Vous recevrez vos billets par e-mail dès qu\'elle arrive.'; return; }
      setTimeout(function () { suivreCommande(id, essai + 1); }, 3000);
    }, function () { setTimeout(function () { suivreCommande(id, essai + 1); }, 4000); });
  }

  if (params.get('b')) afficherBillet(params.get('b'));
  else if (params.get('c')) { voir('vue-attente'); suivreCommande(params.get('c'), 0); }
  else erreur('Lien incomplet. Ouvrez le lien reçu par e-mail.');
})();
