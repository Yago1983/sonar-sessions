# À faire relire (relecteur)

Branche : `billetterie-test` (locale, rien n'est poussé). Tous les chemins sont dans `billetterie/worker/` sauf mention contraire.
Les tests vitest passent (`npm test` dans `billetterie/`), mais ils tournent sur SQLite synchrone (node:sqlite) : voir le point 1.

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
   - Idempotence via `stripe_evenements` ; réponse 422 (volontaire) pour les événements incohérents afin qu'ils restent
     visibles dans Stripe ; 500 pour les erreurs internes (Stripe réessaie).
   - Gestion de `charge.refunded` (remboursement total seulement ; partiel = alerte).
4. **Scan** : `entree.js` -> `scan`.
   - UPDATE conditionnel unique (`utilise_le IS NULL AND statut='valide' AND evenement_id=?`).
   - Rejeu par `uuid_client`. Heure du téléphone acceptée seulement si plausible (futur +5 min, passé 48 h).
   - Écart au plan : option `billet_id` (secours par recherche de nom, sans QR) : accessible à tout appareil authentifié. À valider.
5. **Code d'équipe et appareils** : `entree.js` -> `connexion`, `authentifierAppareil`, `hacherCode`.
   - Limite 5 échecs / 15 min / adresse (adresse hachée par HMAC) ; le bon code est aussi bloqué pendant la fenêtre.
   - Code et jeton jamais stockés en clair (HMAC / SHA-256). Le code est protégé par la clé `QR_SECRET` (même secret que les QR) : à confirmer.
   - Le jeton d'appareil n'a pas de date d'expiration (révocation manuelle seulement).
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
