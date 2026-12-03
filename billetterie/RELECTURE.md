# À faire relire (relecteur)

Branche : `billetterie-test` (locale, rien n'est poussé). Tous les chemins sont dans `billetterie/worker/` sauf mention contraire.
Les tests vitest passent (86 tests, `npm test` dans `billetterie/`), mais ils tournent sur SQLite synchrone (node:sqlite) : voir le point 1.

## Ce qui a changé après le premier verdict du relecteur (à revoir en priorité)

Tests : `tests/corrections.test.js` (un ou plusieurs tests par correction). Deux tests existants ont changé volontairement :
les webhooks incohérents répondent maintenant 200 (et non 422), et les codes d'équipe des tests font 10 caractères ou plus.

1. **Tâche planifiée** (`index.js` -> `tacheplanifiee`, `finaliser.js` -> `verifierSessionStripe`) : Stripe est interrogé AVANT de passer
   un panier en « expirée » ; payé => `confirmerPaiement` + `finaliser`. Stripe injoignable ou paiement différé en cours : le panier
   reste « en_attente » (au plus 24 h après sa péremption, puis il est expiré). Les commandes « expirées » depuis moins de 24 h sont
   revérifiées une fois par heure (colonne `verif_stripe_le`) : place libre => payée ; place reprise => `a_rembourser` + alerte.
   Budget : 30 appels Stripe et 10 finalisations par passage (limite de ~50 appels sortants d'un Worker gratuit).
   *À vérifier* : le raisonnement sur `confirmerPaiement` appelé sur une commande « expiree » ; le fait qu'une session Stripe
   `status = complete` mais non payée soit traitée comme « incertain ».
2. **Alertes par e-mail** (`journal.js`, `alertes.js`) : liste des événements concernés dans `ALERTES_PAR_MAIL` ; un e-mail récapitulatif
   par passage, à `env.ALERTE_EMAIL`, via l'interface `mail.js` ; colonne `journal.alerte_envoyee_le`, posée seulement si l'envoi a réussi.
   Aucune donnée personnelle (le `detail` ne contient que des codes). `noterUneFois` évite un mail toutes les 5 minutes pour la même commande.
   Les alertes « code d'équipe refusé », « signature refusée », « mauvais mode » ne partent PAS par mail (volontaire : bruit).
3. **Limite de débit** (`commande.js`) : 3 paniers `en_attente` non expirés par adresse hachée, 40 par événement, DANS l'`INSERT ... SELECT`
   de réservation (atomique, pas de session Stripe en cas de refus, réponse 429 neutre). Colonne `commandes.ip_hash`. Turnstile et la règle
   Cloudflare restent à faire par Kevin (LISEZMOI.md). *À vérifier* : plusieurs personnes derrière la même adresse (wifi du lieu) partagent les 3 paniers.
4. **Appareils** (`entree.js` -> `authentifierAppareil`) : jeton valable jusqu'à `debut_le` + 12 h ; chaque appel vérifie qu'un code d'équipe
   actif existe encore pour l'événement. `scripts/revoquer-appareils.js` (SQL généré par `admin.js` : valeurs validées par expression régulière).
5. **Connexion** : l'essai est inséré AVANT la vérification et recompté (concurrence), retiré si le code est bon ; limite globale (40 / 15 min,
   toutes adresses) ; un essai déjà refusé par la limite n'est plus enregistré. `creer-code.js` génère 10 caractères sur un alphabet de 31 signes
   (sans 0/O/1/I/L), refus sous 10 caractères (aussi dans `connexion`). Secrets : `secrets.js` (QR_SECRET / CODE_SECRET / IP_SECRET, repli en cascade).
   *Risque connu* : la limite globale peut être utilisée pour empêcher une équipe de SE CONNECTER pendant 15 minutes (les téléphones déjà connectés
   ne sont pas touchés). C'est le compromis demandé ; la règle Cloudflare est la vraie parade.
6. **Mode du scan** : colonne `scans.mode`, bilan par appareil (`admin.js`, `scripts/bilan-entrees.js`). **La recherche par nom (billet_id) est
   conservée : Kevin doit la valider séparément (garder, restreindre ou supprimer).**
7. **RGPD** (`rgpd.js`) : constantes en tête (6 mois, 6 mois, 7 jours) ; anonymisation de `commandes.nom/email/ip_hash` et `billets.nom` ;
   suppression des appareils expirés depuis 7 jours (délai gardé pour le bilan) et des scans anciens. Idempotent, lancée à chaque passage.
   *À vérifier* : `journal` n'est pas purgé (il ne contient que des identifiants).
8. **Finalisation** (`finaliser.js`) : `finalisee_le` seulement si `COUNT(billets) = places` (sous-requête dans le même lot) sinon alerte
   `paiement_sans_billet` ; colonnes `mail_essais` (plafond 5, puis alerte `mail_abandon`) et `mail_reserve_le` (reprise après 15 min si le Worker
   s'arrête) ; `mail_envoye_le` n'est posé qu'APRÈS l'envoi réussi. Conséquence assumée : si le Worker s'arrête juste après l'envoi et avant
   cette mise à jour, le mail peut partir deux fois (mieux qu'un oubli). La page de retour ne relance plus l'envoi après un premier échec.

Mineurs : billet d'un autre événement non décrit (`decrireBillet` filtre par événement) ; rejeu `uuid_client` lié à l'appareil (409 sinon) ;
`export.js` : une commande remboursée donne deux lignes (vente, puis annulation en négatif), cellules commençant par tabulation ou retour chariot
neutralisées, nombres jamais préfixés ; `X-Content-Type-Options: nosniff` sur toutes les réponses ; CSP + `referrer: no-referrer` en meta sur
`billet/`, `entree/`, `vente.html` (le script de `vente.html` est sorti dans `vente.js` pour interdire les scripts en ligne ; `style-src` garde
`'unsafe-inline'` car les pages utilisent des attributs `style=` ; `connect-src` autorise https: car l'adresse du Worker n'est pas connue ici : à
resserrer sur l'adresse réelle au déploiement) ; webhook incohérent : 200 + alerte ; trois secrets distincts ; heure d'un scan bornée à 12 h en arrière ;
webhook `charge.dispute.created` (alerte seulement, aucune modification de la commande).

Non fait / à décider : Turnstile (code non écrit), règle Cloudflare, sort de la recherche par nom, resserrer le CSP, tester sur un vrai D1
(les nouvelles requêtes `INSERT ... WHERE (sous-requêtes)` et `UPDATE ... (SELECT COUNT(*))` sont du SQLite standard mais n'ont tourné que sur node:sqlite).

## Points prioritaires

1. **Requête de jauge** : `commande.js` -> `SQL_PLACE_DISPONIBLE` et l'`INSERT ... SELECT ... WHERE` dans `creerCommande`.
   - Vérifier que la condition et l'insertion sont bien UNE seule instruction (atomique dans D1).
   - Le test des 20 achats simultanés ne prouve pas la concurrence réelle (SQLite de test sérialise tout) : le relecteur doit
     raisonner sur l'atomicité d'une instruction D1. Vérifier aussi que les lignes (`lignes_commande`) dans le même `batch`
     ne s'insèrent que si la commande existe (`WHERE EXISTS`).
   - Le compte inclut `payee` + `en_attente` non expirées ; `a_rembourser`, `echouee`, `expiree` ne comptent pas.
2. **confirmerPaiement et finaliser** : `finaliser.js`.
   - `confirmerPaiement` : un seul UPDATE avec contrôle de jauge (hors la commande elle-même) ; sinon `a_rembourser` + alerte.
   - `finaliser` : idempotence (UNIQUE `commande_id, rang` + `INSERT OR IGNORE`), réservation du mail par UPDATE atomique,
     remise à NULL si l'envoi échoue. Vérifier qu'aucun chemin ne peut envoyer deux mails ni créer deux jeux de billets.
   - `controlerSession` : mode, devise, montant, session, metadata.
3. **Webhook** : `webhook.js` et `stripe.js` (`verifierSignatureWebhook`).
   - Signature sur le corps brut, comparaison à temps constant, tolérance 5 min, plusieurs `v1` acceptés.
   - Idempotence via `stripe_evenements` ; réponse 200 + alerte pour les événements incohérents (le journal et l'e-mail font foi) ; 500 pour les erreurs internes (Stripe réessaie).
   - Gestion de `charge.refunded` (remboursement total seulement ; partiel = alerte).
4. **Scan** : `entree.js` -> `scan`.
   - UPDATE conditionnel unique (`utilise_le IS NULL AND statut='valide' AND evenement_id=?`).
   - Rejeu par `uuid_client`. Heure du téléphone acceptée seulement si plausible (futur +5 min, passé 12 h).
   - Écart au plan : option `billet_id` (secours par recherche de nom, sans QR) : accessible à tout appareil authentifié. À valider.
5. **Code d'équipe et appareils** : `entree.js` -> `connexion`, `authentifierAppareil`, `hacherCode`.
   - Limite 5 échecs / 15 min / adresse (adresse hachée par HMAC) ; le bon code est aussi bloqué pendant la fenêtre.
   - Code et jeton jamais stockés en clair (HMAC / SHA-256). Le code est protégé par `CODE_SECRET` (repli : `QR_SECRET`).
   - Le jeton d'appareil expire à l'événement + 12 h (voir « ce qui a changé »).
6. **QR** : `qr.js` : `SS1.<id>.<HMAC tronqué 16 octets>`, comparaison à temps constant ; le secret n'est jamais envoyé au navigateur.
7. **Hors-ligne** : `entree/app.js` (`traiterHorsLigne`, `rejouerFile`, `signalerConflit`), `entree/sw.js`.
   - Hors ligne, la validité d'un billet n'est pas vérifiée cryptographiquement (le secret n'est pas dans l'appli) : on se fie
     à la liste en cache ; le serveur tranche au rejeu. Limite documentée dans LISEZMOI.md.
   - Le service worker ne met en cache que les fichiers de `/entree/` et ne touche jamais à l'API.
   - Données personnelles en cache sur le téléphone : noms des billets (localStorage), effacés à « Changer de code ».
8. **Absence de secrets** : rechercher `sk_`, `whsec_`, `api-key`, `Bearer` dans tout le dépôt. Les seules valeurs présentes
   sont des chaînes fictives dans `tests/aide.js` et des exemples dans `LISEZMOI.md`. `wrangler.toml` ne contient que des variables
   non secrètes (`database_id` est un texte à remplacer).
9. **Journal sans données personnelles** : `journal.js` + tous les appels à `noter(...)` (aucun nom ni e-mail ; test dédié).
10. **Cohérence mode test/live** : `stripe.js` -> `verifierCle` (préfixe de la clé = `STRIPE_MODE`), `index.js` (mode lu dans `env`).

## Autres points à regarder

- `index.js` : routes, CORS (origine unique `ALLOWED_ORIGIN`), `GET /api/commande/:id` (retour de paiement : finalise sans attendre
  le webhook, ajouté au plan), `GET /api/evenement/:id` (tarifs publics, ajouté au plan).
- `GET /api/billet/:id` et `GET /api/commande/:id` : l'identifiant de 128 bits sert de « clé » d'accès (pas d'autre authentification).
  Pas de limitation de débit sur ces deux routes.
- `commande.js` : validation des entrées, limites (6 places, 6 CD, don 500 € max), expiration (31 min + 2 min de marge).
- `export.js` : neutralisation des formules de tableur dans le CSV.
- `billet/billet.js`, `entree/app.js`, `billetterie/vente.html` : aucune donnée injectée par `innerHTML` (sauf le SVG fabriqué
  par la bibliothèque qrcode-generator).
- Bibliothèques copiées : `entree/lib/jsQR.js` (Apache-2.0, licence jointe), `billet/lib/qrcode.js` (MIT, licence jointe).
- `npm audit` signale des alertes sur des outils de développement (wrangler/miniflare/ws, vitest) : jamais déployés.

## Fichiers à lire (ordre conseillé)

`schema.sql`, `worker/commande.js`, `worker/finaliser.js`, `worker/webhook.js`, `worker/stripe.js`, `worker/entree.js`, `worker/qr.js`,
`worker/index.js`, `worker/mail.js`, `worker/export.js`, `entree/app.js`, `entree/sw.js`, `billet/billet.js`, `billetterie/vente.html`,
`tests/*.test.js`.
