// Application d'entrée Sonar Sessions (bénévoles).
// - Le téléphone envoie le texte du QR au serveur ; le serveur décide (le secret n'est jamais dans l'appli).
// - Hors-ligne : on garde la liste des billets en mémoire du téléphone ; les scans faits sans réseau sont
//   mis en file et rejoués dès que le réseau revient (chaque scan a un identifiant unique : pas de doublon).
(function () {
  'use strict';

  var API = (window.SS_CONFIG && window.SS_CONFIG.api) || '';
  var CLE_JETON = 'ss_jeton', CLE_EVENEMENT = 'ss_evenement', CLE_LISTE = 'ss_liste', CLE_FILE = 'ss_file', CLE_ROLE = 'ss_role';

  var $ = function (id) { return document.getElementById(id); };
  var enLigne = navigator.onLine;
  var dernierQr = '', dernierQrLe = 0, resultatOuvert = false, minuteurResultat = null;
  var enCoursDeRejeu = false;

  // ---------- stockage local ----------
  function lire(cle, defaut) {
    try { var v = localStorage.getItem(cle); return v ? JSON.parse(v) : defaut; } catch (e) { return defaut; }
  }
  function ecrire(cle, val) { try { localStorage.setItem(cle, JSON.stringify(val)); } catch (e) { /* stockage plein : on continue */ } }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var o = crypto.getRandomValues(new Uint8Array(16));
    return Array.prototype.map.call(o, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }

  // ---------- réseau ----------
  function appel(methode, chemin, corps) {
    var jeton = lire(CLE_JETON, null);
    var ctrl = new AbortController();
    var minuteur = setTimeout(function () { ctrl.abort(); }, 6000);
    return fetch(API + chemin, {
      method: methode,
      headers: Object.assign({ 'content-type': 'application/json' }, jeton ? { authorization: 'Bearer ' + jeton } : {}),
      body: corps ? JSON.stringify(corps) : undefined,
      signal: ctrl.signal,
    }).then(function (r) {
      clearTimeout(minuteur);
      return r.json().catch(function () { return {}; }).then(function (data) { return { statut: r.status, data: data }; });
    }, function (e) { clearTimeout(minuteur); throw e; }); // erreur réseau : on la laisse remonter
  }

  function majBandeau() {
    $('bandeau-hors-ligne').hidden = enLigne;
    majCompteur();
  }
  function majCompteur() {
    var liste = lire(CLE_LISTE, []);
    var file = lire(CLE_FILE, []);
    var entres = liste.filter(function (b) { return b.etat === 'utilise'; }).length;
    var txt = entres + ' / ' + liste.length + ' entrés';
    if (file.length) txt += ' · ' + file.length + ' à envoyer';
    $('compteur').textContent = txt;
  }

  // ---------- connexion ----------
  function montrer(ecran) {
    $('ecran-connexion').hidden = ecran !== 'connexion';
    $('ecran-scan').hidden = ecran !== 'scan';
    $('ecran-vente').hidden = ecran !== 'vente';
    if (ecran === 'scan') demarrerCamera();
    else arreterCamera();
  }

  $('form-connexion').addEventListener('submit', function (e) {
    e.preventDefault();
    $('erreur-connexion').textContent = '';
    appel('POST', '/api/entree/connexion', { code: $('code').value, nom_appareil: nomAppareil() }).then(function (r) {
      if (r.statut === 200) {
        ecrire(CLE_JETON, r.data.jeton);
        ecrire(CLE_EVENEMENT, r.data.evenement);
        ecrire(CLE_ROLE, r.data.role === 'caisse' ? 'caisse' : 'scan');
        $('code').value = '';
        demarrerSession();
      } else if (r.statut === 429) {
        $('erreur-connexion').textContent = 'Trop d\'essais. Attendez 15 minutes.';
      } else {
        $('erreur-connexion').textContent = 'Code incorrect.';
      }
    }, function () { $('erreur-connexion').textContent = 'Pas de réseau. Réessayez avec une connexion.'; });
  });

  function nomAppareil() {
    var ua = navigator.userAgent;
    return /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : 'Appareil';
  }

  $('bouton-deconnexion').addEventListener('click', function () {
    if (lire(CLE_FILE, []).length && !confirm('Des scans ne sont pas encore envoyés. Quitter quand même ?')) return;
    [CLE_JETON, CLE_EVENEMENT, CLE_LISTE, CLE_FILE, CLE_ROLE].forEach(function (k) { localStorage.removeItem(k); });
    montrer('connexion');
  });

  function demarrerSession() {
    var ev = lire(CLE_EVENEMENT, null);
    $('titre-evenement').textContent = ev ? ev.nom : 'Entrée';
    montrer('scan');
    $('bouton-vendre').hidden = lire(CLE_ROLE, 'scan') !== 'caisse';
    majBandeau();
    rafraichirListe();
    rejouerFile();
  }

  // ---------- liste hors-ligne ----------
  function rafraichirListe() {
    if (!enLigne) return;
    appel('GET', '/api/entree/liste').then(function (r) {
      if (r.statut === 401) return sessionExpiree();
      if (r.statut !== 200) return;
      // On garde la marque « entré » des scans locaux pas encore envoyés.
      var enAttente = {};
      lire(CLE_FILE, []).forEach(function (s) { if (s.billet_id) enAttente[s.billet_id] = s.scanne_le; });
      r.data.billets.forEach(function (b) { if (enAttente[b.id] && b.etat === 'valide') b.etat = 'utilise'; });
      ecrire(CLE_LISTE, r.data.billets);
      majCompteur();
      if ($('recherche').value) afficherRecherche();
    }, function () { /* hors ligne : on garde l'ancienne liste */ });
  }

  function sessionExpiree() {
    localStorage.removeItem(CLE_JETON);
    montrer('connexion');
    $('erreur-connexion').textContent = 'Cet appareil n\'est plus autorisé. Entrez le code à nouveau.';
  }

  // ---------- scan ----------
  function lireIdDepuisQr(texte) {
    var p = String(texte).trim().split('.');
    return p.length === 3 && p[0] === 'SS1' && /^[A-Za-z0-9_-]{22}$/.test(p[1]) ? p[1] : null;
  }

  // demande : { qr } (caméra) ou { billet_id } (recherche par nom)
  function traiter(demande) {
    var scan = { uuid_client: uuid(), scanne_le: new Date().toISOString() };
    if (demande.qr) scan.qr = demande.qr; else scan.billet_id = demande.billet_id;
    var tentative = enLigne
      ? appel('POST', '/api/entree/scan', scan).then(function (r) {
          if (r.statut === 401) { sessionExpiree(); return null; }
          if (r.statut !== 200) return { resultat: 'invalide' };
          return r.data;
        })
      : Promise.reject(new Error('hors ligne'));
    tentative.then(function (rep) { if (rep) afficherResultat(rep, false); },
      function () { traiterHorsLigne(scan); });
  }

  function traiterHorsLigne(scan) {
    enLigne = false; majBandeau();
    var id = scan.billet_id || lireIdDepuisQr(scan.qr);
    var liste = lire(CLE_LISTE, []);
    var b = id && liste.filter(function (x) { return x.id === id; })[0];
    if (!b) return afficherResultat({ resultat: 'invalide', raison: 'inconnu_hors_ligne' }, true);
    if (b.etat === 'utilise') return afficherResultat({ resultat: 'deja_utilise', nom: b.nom, tarif: b.type, utilise_a: b.utilise_a || 'plus tôt' }, true);
    if (b.etat !== 'valide') return afficherResultat({ resultat: 'invalide', raison: 'annule' }, true);
    // Valide « sous réserve » : le serveur confirmera au retour du réseau.
    b.etat = 'utilise';
    b.utilise_a = new Date().toLocaleTimeString('fr-BE', { hour: '2-digit', minute: '2-digit' });
    ecrire(CLE_LISTE, liste);
    var file = lire(CLE_FILE, []);
    file.push({ uuid_client: scan.uuid_client, qr: scan.qr, billet_id: id, manuel: !scan.qr, nom: b.nom, scanne_le: scan.scanne_le });
    ecrire(CLE_FILE, file);
    majCompteur();
    afficherResultat({ resultat: 'valide', nom: b.nom, tarif: b.type, cd_a_remettre: b.cd }, true);
  }

  function rejouerFile() {
    if (enCoursDeRejeu || !enLigne) return;
    var file = lire(CLE_FILE, []);
    if (!file.length) return;
    enCoursDeRejeu = true;
    (function suivant() {
      file = lire(CLE_FILE, []);
      if (!file.length) { enCoursDeRejeu = false; majCompteur(); rafraichirListe(); return; }
      var s = file[0];
      var corps = { uuid_client: s.uuid_client, scanne_le: s.scanne_le };
      if (s.manuel) corps.billet_id = s.billet_id; else corps.qr = s.qr;
      appel('POST', '/api/entree/scan', corps).then(function (r) {
        if (r.statut === 401) { enCoursDeRejeu = false; return sessionExpiree(); }
        if (r.statut >= 500) { enCoursDeRejeu = false; return; }
        if (r.data && r.data.resultat && r.data.resultat !== 'valide') signalerConflit(s, r.data);
        ecrire(CLE_FILE, lire(CLE_FILE, []).slice(1));
        majCompteur();
        suivant();
      }, function () { enCoursDeRejeu = false; enLigne = false; majBandeau(); });
    })();
  }

  // Un billet accepté hors ligne s'est révélé déjà utilisé (ou annulé) ailleurs : on prévient l'équipe.
  function signalerConflit(scan, rep) {
    var b = $('bandeau-conflit');
    b.hidden = false;
    var ligne = 'ATTENTION : le billet de ' + (scan.nom || 'quelqu\'un') + ' accepté hors ligne était ' +
      (rep.resultat === 'deja_utilise' ? 'déjà utilisé' + (rep.utilise_a ? ' à ' + rep.utilise_a : '') : 'invalide') + '.';
    b.textContent = (b.textContent ? b.textContent + ' ' : '') + ligne;
    b.onclick = function () { b.hidden = true; b.textContent = ''; };
  }

  // ---------- grand écran de résultat ----------
  function afficherResultat(rep, horsLigne) {
    var zone = $('resultat');
    var classe = rep.resultat === 'valide' ? 'valide' : rep.resultat === 'deja_utilise' ? 'deja_utilise' : 'invalide';
    zone.className = classe;
    var titre = { valide: 'VALIDE', deja_utilise: 'DÉJÀ UTILISÉ' + (rep.utilise_a ? ' à ' + rep.utilise_a : ''), invalide: 'INVALIDE' }[classe];
    $('resultat-titre').textContent = titre;
    $('resultat-nom').textContent = rep.nom || '';
    $('resultat-detail').textContent = rep.tarif || '';
    $('resultat-cd').hidden = !(classe === 'valide' && rep.cd_a_remettre > 0);
    if (rep.cd_a_remettre > 1) $('resultat-cd').textContent = rep.cd_a_remettre + ' CD À REMETTRE';
    else $('resultat-cd').textContent = 'CD À REMETTRE';
    var sous = '';
    if (classe === 'invalide') {
      sous = rep.raison === 'annule' ? 'Billet annulé ou remboursé.'
        : rep.raison === 'autre_evenement' ? 'Ce billet est pour un autre événement.'
        : rep.raison === 'inconnu_hors_ligne' ? 'Billet inconnu (liste hors ligne pas à jour).' : 'QR code non reconnu.';
    }
    if (horsLigne && classe === 'valide') sous = 'Hors ligne : sera confirmé au retour du réseau.';
    $('resultat-sous').textContent = sous;
    zone.hidden = false;
    resultatOuvert = true;
    if (navigator.vibrate) navigator.vibrate(classe === 'valide' ? 80 : [120, 60, 120]);
    clearTimeout(minuteurResultat);
    if (classe === 'valide') minuteurResultat = setTimeout(fermerResultat, 3500);
  }
  function fermerResultat() {
    clearTimeout(minuteurResultat);
    $('resultat').hidden = true;
    resultatOuvert = false;
    dernierQrLe = Date.now(); // petite pause avant de relire le même QR
  }
  $('resultat-fermer').addEventListener('click', fermerResultat);
  $('resultat').addEventListener('click', function (e) { if (e.target === $('resultat')) fermerResultat(); });

  // ---------- caméra et lecture du QR (jsQR : fonctionne aussi sur iPhone) ----------
  var flux = null, boucle = null;
  var canvas = document.createElement('canvas');
  var ctx = canvas.getContext('2d', { willReadFrequently: true });

  function demarrerCamera() {
    if (flux) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('aide-camera').textContent = 'Caméra indisponible : utilisez la recherche par nom.';
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }).then(function (f) {
      flux = f;
      $('video').srcObject = f;
      $('bouton-camera').hidden = true;
      $('video').play().then(function () { boucle = setInterval(lireImage, 160); });
    }, function () {
      $('aide-camera').textContent = 'Caméra refusée. Autorisez-la dans les réglages, ou utilisez la recherche par nom.';
      $('bouton-camera').hidden = false;
    });
  }
  function arreterCamera() {
    clearInterval(boucle); boucle = null;
    if (flux) { flux.getTracks().forEach(function (t) { t.stop(); }); flux = null; }
  }
  $('bouton-camera').addEventListener('click', demarrerCamera);

  function lireImage() {
    var v = $('video');
    if (resultatOuvert || !v.videoWidth) return;
    var l = Math.min(640, v.videoWidth);
    var h = Math.round(l * v.videoHeight / v.videoWidth);
    canvas.width = l; canvas.height = h;
    ctx.drawImage(v, 0, 0, l, h);
    var img = ctx.getImageData(0, 0, l, h);
    var code = window.jsQR(img.data, l, h, { inversionAttempts: 'dontInvert' });
    if (!code || !code.data) return;
    // Évite de renvoyer le même QR plusieurs fois de suite.
    if (code.data === dernierQr && Date.now() - dernierQrLe < 4000) return;
    dernierQr = code.data; dernierQrLe = Date.now();
    traiter({ qr: code.data });
  }

  // ---------- recherche par nom ----------
  function sansAccent(t) { return String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }
  function afficherRecherche() {
    var q = sansAccent($('recherche').value.trim());
    var zone = $('resultats-recherche');
    zone.textContent = '';
    if (q.length < 2) return;
    lire(CLE_LISTE, []).filter(function (b) { return sansAccent(b.nom).indexOf(q) !== -1; }).slice(0, 12).forEach(function (b) {
      var fiche = document.createElement('div'); fiche.className = 'fiche';
      var gauche = document.createElement('div');
      var nom = document.createElement('strong'); nom.textContent = b.nom;
      var detail = document.createElement('span');
      var etat = b.etat === 'valide' ? 'Pas encore entré' : b.etat === 'utilise' ? 'Déjà entré' + (b.utilise_a ? ' à ' + b.utilise_a : '') : 'Annulé';
      detail.textContent = b.type + (b.cd ? ' · CD à remettre' : '') + ' · ' + etat;
      if (b.etat !== 'valide') detail.className = 'etat-' + (b.etat === 'utilise' ? 'utilise' : 'annule');
      gauche.appendChild(nom); gauche.appendChild(detail); fiche.appendChild(gauche);
      if (b.etat === 'valide') {
        var bouton = document.createElement('button'); bouton.className = 'petit'; bouton.textContent = 'Faire entrer';
        bouton.addEventListener('click', function () { $('recherche').value = ''; afficherRecherche(); traiter({ billet_id: b.id }); });
        fiche.appendChild(bouton);
      }
      zone.appendChild(fiche);
    });
  }
  $('recherche').addEventListener('input', afficherRecherche);


  // ---------- vente sur place (rôle « caisse ») ----------
  // Le serveur recalcule tout : cet écran n'envoie que des identifiants de tarif et des quantités (jamais un prix).
  var tarifsCaisse = [], quantites = {}, venteEnCours = null, minuteurVente = null;
  var euros = function (c) { return (c / 100).toFixed(2).replace('.', ',') + ' €'; };

  $('bouton-vendre').addEventListener('click', function () {
    if (!enLigne) return alert('La vente sur place demande une connexion internet.');
    quantites = {}; $('vente-email').value = ''; $('vente-erreur').textContent = '';
    $('vente-choix').hidden = false; $('vente-paiement').hidden = true;
    montrer('vente');
    appel('GET', '/api/entree/tarifs').then(function (r) {
      if (r.statut === 401) return sessionExpiree();
      if (r.statut !== 200) { $('vente-erreur').textContent = 'Ce code ne permet pas de vendre.'; return; }
      tarifsCaisse = r.data.tarifs; dessinerTarifs();
    }, function () { $('vente-erreur').textContent = 'Pas de réseau.'; });
  });
  $('vente-retour').addEventListener('click', function () { arreterSuiviVente(); montrer('scan'); });

  function dessinerTarifs() {
    var zone = $('vente-tarifs'); zone.textContent = '';
    tarifsCaisse.forEach(function (t) {
      var ligne = document.createElement('div'); ligne.className = 'ligne-tarif';
      var g = document.createElement('div');
      var n = document.createElement('strong'); n.textContent = t.nom;
      var p = document.createElement('span'); p.textContent = euros(t.prix_centimes);
      g.appendChild(n); g.appendChild(p);
      var pas = document.createElement('div'); pas.className = 'pas';
      var moins = document.createElement('button'); moins.type = 'button'; moins.textContent = '−'; moins.className = 'secondaire';
      var sortie = document.createElement('output'); sortie.textContent = '0';
      var plus = document.createElement('button'); plus.type = 'button'; plus.textContent = '+';
      function maj(delta) {
        var v = Math.max(0, Math.min(6, (quantites[t.id] || 0) + delta));
        quantites[t.id] = v; sortie.textContent = String(v); majTotalVente();
      }
      moins.addEventListener('click', function () { maj(-1); });
      plus.addEventListener('click', function () { maj(1); });
      pas.appendChild(moins); pas.appendChild(sortie); pas.appendChild(plus);
      ligne.appendChild(g); ligne.appendChild(pas); zone.appendChild(ligne);
    });
    majTotalVente();
  }
  function majTotalVente() {
    var total = 0, places = 0;
    tarifsCaisse.forEach(function (t) {
      var q = quantites[t.id] || 0; total += q * t.prix_centimes; if (t.type === 'billet') places += q;
    });
    $('vente-total').textContent = 'Total : ' + euros(total);   // affichage seulement ; le serveur recalcule
    $('vente-creer').disabled = places < 1;
  }

  $('vente-creer').addEventListener('click', function () {
    var lignes = tarifsCaisse.filter(function (t) { return (quantites[t.id] || 0) > 0; })
      .map(function (t) { return { tarif_id: t.id, quantite: quantites[t.id] }; });
    var corps = { lignes: lignes };
    var mail = $('vente-email').value.trim(); if (mail) corps.email = mail;
    $('vente-creer').disabled = true; $('vente-erreur').textContent = '';
    appel('POST', '/api/entree/vente', corps).then(function (r) {
      if (r.statut === 401) return sessionExpiree();
      if (r.statut !== 200) {
        $('vente-erreur').textContent = r.data && r.data.erreur ? r.data.erreur : 'Impossible de créer le paiement.';
        $('vente-creer').disabled = false; return;
      }
      venteEnCours = r.data;
      $('vente-choix').hidden = true; $('vente-paiement').hidden = false;
      $('vente-montant').textContent = euros(r.data.total_centimes) + ' · ' + r.data.places + ' place' + (r.data.places > 1 ? 's' : '');
      var qr = qrcode(0, 'M'); qr.addData(r.data.url_paiement); qr.make();
      $('vente-qr').innerHTML = qr.createSvgTag({ scalable: true, margin: 0 });
      var etat = $('vente-etat'); etat.className = 'etat-vente'; etat.textContent = 'En attente du paiement…'; $('vente-annuler').textContent = 'Annuler cette vente';
      suivreVente();
    }, function () { $('vente-erreur').textContent = 'Pas de réseau.'; $('vente-creer').disabled = false; });
  });
  $('vente-ouvrir').addEventListener('click', function () { if (venteEnCours) window.open(venteEnCours.url_paiement, '_blank', 'noopener'); });
  $('vente-annuler').addEventListener('click', function () {
    // Annulation côté serveur (le lien de paiement cesse de marcher et la place est libérée) ; si le réseau manque, la vente expirera seule.
    if (venteEnCours) appel('POST', '/api/entree/vente/' + encodeURIComponent(venteEnCours.commande_id) + '/annuler', {}).then(function () {}, function () {});
    arreterSuiviVente(); venteEnCours = null; quantites = {}; dessinerTarifs(); $('vente-choix').hidden = false; $('vente-paiement').hidden = true; $('vente-creer').disabled = false; majTotalVente();
  });

  function arreterSuiviVente() { clearInterval(minuteurVente); minuteurVente = null; }
  function suivreVente() {
    arreterSuiviVente();
    minuteurVente = setInterval(function () {
      if (!venteEnCours) return;
      appel('GET', '/api/entree/vente/' + encodeURIComponent(venteEnCours.commande_id)).then(function (r) {
        if (r.statut !== 200) return;
        var etat = $('vente-etat');
        if (r.data.statut === 'payee') {
          arreterSuiviVente();
          etat.className = 'etat-vente paye';
          etat.textContent = 'PAYÉ — ' + r.data.places + ' entrée' + (r.data.places > 1 ? 's' : '') + ' validée' + (r.data.places > 1 ? 's' : '') + '. Le client peut entrer.';
          if (navigator.vibrate) navigator.vibrate(120);
          $('vente-annuler').textContent = 'Nouvelle vente';
        } else if (['expiree', 'echouee', 'a_rembourser', 'remboursee'].indexOf(r.data.statut) !== -1) {
          arreterSuiviVente();
          etat.className = 'etat-vente rate';
          etat.textContent = r.data.statut === 'a_rembourser' ? 'Paiement reçu mais plus de place : prévenez l\'organisateur.' : 'Paiement non abouti. Recommencez la vente.';
        }
      }, function () { /* réseau coupé : on réessaie au prochain tour */ });
    }, 3000);
  }

  // ---------- réseau revenu / parti ----------
  window.addEventListener('online', function () { enLigne = true; majBandeau(); rejouerFile(); rafraichirListe(); });
  window.addEventListener('offline', function () { enLigne = false; majBandeau(); });
  setInterval(function () {
    // Filet de sécurité : le navigateur ne signale pas toujours le retour du réseau.
    if (!$('ecran-scan').hidden) { if (!enLigne && navigator.onLine) enLigne = true; majBandeau(); rejouerFile(); }
  }, 15000);
  setInterval(rafraichirListe, 60000);

  // ---------- démarrage ----------
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(function () {});
  // Connexion par QR : l'adresse contient le code après le « # » (jamais envoyé au serveur). On l'efface tout de suite de la barre d'adresse.
  var viaQr = /^#c=([A-Za-z0-9]{10,64})$/.exec(location.hash || '');
  if (viaQr) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} }
  if (lire(CLE_JETON, null)) demarrerSession(); else montrer('connexion');
  if (viaQr && !lire(CLE_JETON, null)) {
    $('code').value = viaQr[1];
    $('form-connexion').dispatchEvent(new Event('submit', { cancelable: true }));
  }
  if (viaQr && lire(CLE_JETON, null)) {
    var info = $('bandeau-conflit');
    info.hidden = false;
    info.textContent = 'Ce téléphone est déjà connecté : le nouveau QR a été ignoré. Pour changer de rôle, déconnecte-toi d\'abord. (Touche pour fermer)';
    info.onclick = function () { info.hidden = true; info.textContent = ''; };
  }
  majBandeau();
})();
