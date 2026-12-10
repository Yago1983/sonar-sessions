/*
  Sonar Sessions : la liste des événements, partagée par la page d'accueil et la page du QR code.
  Pour ajouter un événement : copier une ligne, changer la date (AAAA-MM-JJ) et les infos.
  groupe:false = pas de groupe précis (jam session) -> pas de bouton « Découvrir ».
  lienDon : lien de paiement Bancontact Pro propre à l'événement (sinon LIEN_DON_GENERAL).
*/
const SESSIONS = [
  { photo:"/assets/photos/2027-02-04-jam.jpg", date:"2026-10-15", serie:"Let's Jam", artiste:"Jam session", groupe:false, lieu:"", heure:"", prix:"Prix libre", lienGroupe:"", lienDon:"" },
  { photo:"/assets/photos/2026-11-08-vipers-duo.jpg", date:"2026-11-08", serie:"Let's Swing", artiste:"The Viper's Rhythm Band", groupe:true, lieu:"Brasserie Sauvenière, Liège", heure:"Dès 15h30", prix:"10 €", lienGroupe:"https://thevipersrhythmband.com/", lienDon:"" },
  { photo:"/assets/photos/2026-12-10-jam-le5.jpg", date:"2026-12-10", serie:"Let's Jam", artiste:"Jam session", groupe:false, lieu:"Le 5 Bar, rue Souverain-Pont 26, Liège", heure:"Dès 19h", prix:"Prix libre", lienGroupe:"", lienDon:"", liensSuivre:[{ label:"Suivre les Jeunesses Musicales de Liège sur Facebook", url:"https://www.facebook.com/share/1KtFVe311c/", btn:"Suivre" }] },
  { photo:"/assets/photos/2026-12-13-sam-gerstmans-trio.jpg", date:"2026-12-13", serie:"Let's Swing", artiste:"Sam Gerstmans Trio", groupe:true, lieu:"Brasserie Sauvenière, Liège", heure:"Dès 15h30", prix:"10 €", lienGroupe:"https://samgerstmans.be/", lienDon:"" },
  { photo:"/assets/photos/2027-01-22-vipers-rhythm-band.jpg", date:"2027-01-22", serie:"Release d'album", artiste:"The Viper's Rhythm Band", groupe:true, lieu:"Brasserie Sauvenière, Liège", heure:"21h", prix:"10 €", lienGroupe:"https://thevipersrhythmband.com/", lienInsta:"https://www.instagram.com/thevipersrhythmband/", lienFacebook:"https://www.facebook.com/thevipersrhythmband", lienDon:"" },
  { photo:"/assets/photos/2027-02-04-jam.jpg", date:"2027-02-04", serie:"Let's Jam", artiste:"Jam session", groupe:false, lieu:"Brasserie Sauvenière, Liège", heure:"20h30", prix:"Prix libre", lienGroupe:"", lienDon:"" },
];
const LIENS = [
  { label:"Suivre Sonar sur Instagram", url:"https://www.instagram.com/sonar_artists/", btn:"Suivre" },
  { label:"Suivre Sonar sur Facebook", url:"https://www.facebook.com/sonar.management", btn:"Suivre" },
  { label:"Tous les événements Sonar", url:"https://sonarsessions.sonarartists.be/", btn:"Voir" },
];
const IBAN = "BE56 1030 5642 6988";  // Crelan, Sonar Artists ASBL
// Lien Bancontact Pro testé le 18/11/2026 : ne s'ouvre pas depuis le téléphone (Pixel, apps Bancontact et Belfius). Gardé pour mémoire :
// https://pay.bancontact.net/t/1/6afd8442eb50db8e223abb05?A=1000&D=Don%20Sonar%20Sessions&R=DON%20SONAR%20SESSIONS
const LIEN_DON_GENERAL = "https://pay.bancontact.net/t/1/6afd8442eb50db8e223abb05?A=1000&D=Don%20Sonar%20Sessions&R=DON%20SONAR%20SESSIONS";  // lien Bancontact Pro (10 €) utilisé si l'événement n'a pas le sien
/* lienDon : lien de paiement (ex. Bancontact Pro). Vide = on affiche le compte à copier. */
// Formulaire Brevo « Sonar Sessions - Prochaines dates » (liste B, double confirmation)
const LIEN_NEWSLETTER = "https://a6c91df1.sibforms.com/serve/MUIFACmn5wgT2v_yXXq08RS406osw01RMf8qUoOTh86e0vrt4J-hNwgrW8Dg7Q83zmUuosIi2jzeP3XQoPcbg8wzx2MJFCLGkNAe2lQYhxsBfveUIrvhBY6NKHmbGWiFgi_I89bGWZVYdRHppbRk6ISkGYfizR-zRVfy_3j6Vx3hWqtsINaYRE_3VWr8x36-1dDY-U3nUcu__-gzPQ==";

// Sur Android, on demande directement au téléphone d'ouvrir une app de paiement (Bancontact, Belfius, KBC…)
// au lieu de passer par la page web de Bancontact, qui revient en arrière. Sur iPhone, le lien normal suffit.
function lienPaiement(url){
  if (!url || !/Android/i.test(navigator.userAgent)) return url;
  const u = new URL(url);
  return "intent://" + u.host + u.pathname + u.search + "#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;S.browser_fallback_url=" + encodeURIComponent(url) + ";end";
}

/* ---------- Don en un bouton (Bancontact Pro, produit « Écran ») ----------
   API_DON = adresse du Worker Cloudflare (cloudflare/don-worker.js). Vide = pas de bouton, virement seul. */
const API_DON = "https://sonar-don-stripe.plain-brook-0a90.workers.dev/";
const MONTANTS_DON = [5, 10, 20];

function monterDon(box, ref){
  if (!API_DON || !box) return false;
  box.innerHTML = `
    <div class="don-mts" role="group" aria-label="Montant du don">
      ${MONTANTS_DON.map((m,i) => `<button type="button" class="don-mt${i===1?" on":""}" data-m="${m}">${m} €</button>`).join("")}
      <label class="don-autre"><input type="number" inputmode="decimal" min="1" max="500" step="1" placeholder="Autre" aria-label="Autre montant en euros"> €</label>
    </div>
    <button type="button" class="don-go">Donner 10 € avec Bancontact</button>
    <p class="don-msg" aria-live="polite"></p>
    <img class="don-qr" alt="QR code à scanner avec votre app de paiement" hidden width="200" height="200">`;
  let euros = 10;
  const go = box.querySelector(".don-go"), msg = box.querySelector(".don-msg"), qr = box.querySelector(".don-qr");
  const autre = box.querySelector(".don-autre input");
  const maj = () => { go.textContent = euros >= 1 ? `Donner ${euros} €` : "Choisissez un montant"; go.disabled = !(euros >= 1 && euros <= 500); };
  box.querySelectorAll(".don-mt").forEach(b => b.addEventListener("click", () => {
    box.querySelectorAll(".don-mt").forEach(x => x.classList.toggle("on", x === b)); autre.value = ""; euros = +b.dataset.m; maj();
  }));
  autre.addEventListener("input", () => {
    box.querySelectorAll(".don-mt").forEach(x => x.classList.remove("on"));
    euros = Math.round(parseFloat(String(autre.value).replace(",", ".")) || 0); maj();
  });
  go.addEventListener("click", async () => {
    go.disabled = true; msg.textContent = "Ouverture de votre app de paiement…"; qr.hidden = true;
    try {
      const r = await fetch(API_DON, { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({ montant: euros * 100, ref: ref || "", retour: location.origin + location.pathname }) });
      const d = await r.json();
      if (r.ok && d.url) { location.href = d.url; return; }   // Stripe : page de paiement hébergée
      if (!r.ok || !d.lien) throw new Error(d.erreur || r.status);
      const retour = location.origin + location.pathname + "?merci=1";
      const lien = d.lien + "?returnUrl=" + encodeURIComponent(retour);
      const ua = navigator.userAgent;
      if (/Android/i.test(ua)) {
        const u = new URL(lien);
        location.href = "intent://" + u.host + u.pathname + u.search + "#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;S.browser_fallback_url=" + encodeURIComponent(d.checkout || lien) + ";end";
      } else if (/iPhone|iPad|iPod/i.test(ua)) {
        location.href = lien;
      } else {
        // Ordinateur : on affiche un QR à scanner avec le téléphone (valable 2 minutes).
        if (d.qr) { qr.src = d.qr; qr.hidden = false; msg.textContent = "Scannez ce code avec votre app de paiement (valable 2 minutes)."; }
        else { location.href = d.checkout || lien; }
      }
    } catch (e) {
      msg.textContent = "Le paiement n'a pas pu démarrer. Réessayez, ou faites un virement ci-dessous.";
    } finally { setTimeout(maj, 1500); }
  });
  const q = new URLSearchParams(location.search);
  if (q.get("merci") === "1") msg.textContent = "Merci pour votre don !";
  else if (/^pi_/.test(q.get("payment_intent") || "")) {
    fetch(API_DON + "?pi=" + encodeURIComponent(q.get("payment_intent"))).then(r => r.json()).then(d => {
      msg.textContent = d.paye ? `Merci pour votre don de ${(d.montant/100).toLocaleString("fr-BE")} € !` : "Le paiement n'a pas abouti. Vous pouvez réessayer.";
    }).catch(() => {});
  } else if (/^cs_/.test(q.get("merci") || "")) {
    fetch(API_DON + "?session=" + encodeURIComponent(q.get("merci"))).then(r => r.json()).then(d => {
      msg.textContent = d.paye ? `Merci pour votre don de ${(d.montant/100).toLocaleString("fr-BE")} € !` : "Le paiement n'a pas été confirmé.";
    }).catch(() => {});
  } else if (q.get("annule") === "1") msg.textContent = "Paiement annulé. Vous pouvez réessayer quand vous voulez.";
  maj();
  return true;
}
