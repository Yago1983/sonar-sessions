# Billetterie Sonar Sessions - version de test

Ce dossier contient la billetterie « maison » pour la jam du 10 décembre 2026
(et, plus tard, les Vipers du 22 janvier 2027).
Tout est en version de TEST : rien n'est branché sur le site public, rien n'est en ligne,
aucun vrai paiement n'est possible.

## Ce qui existe

| Quoi | Où |
|---|---|
| La base de données (les tables) | `billetterie/schema.sql` |
| Des données fictives pour essayer (jam, tarifs) | `billetterie/seed-jam-test.sql` |
| Le « cerveau » (Worker Cloudflare `sonar-billets`) | `billetterie/worker/` |
| La page de vente (formulaire) | `billetterie/vente.html` |
| La page du billet (QR code + reçu) | `billet/` |
| L'application des bénévoles à l'entrée | `entree/` |
| L'export pour la comptabilité (CSV) | `billetterie/scripts/export-csv.js` |
| Le bilan des entrées par appareil | `billetterie/scripts/bilan-entrees.js` |
| Créer un code d'équipe / retirer des téléphones | `billetterie/scripts/creer-code.js`, `billetterie/scripts/revoquer-appareils.js` |
| Les tests automatiques | `billetterie/tests/` |

Comment ça marche, en bref :
1. La personne remplit le formulaire (nom, e-mail, tarif, nombre de places, CD en option, don en option).
2. Le serveur recalcule le prix lui-même (le navigateur ne décide jamais du prix), réserve les places,
   puis envoie la personne payer chez Stripe (Bancontact ou carte).
3. Quand Stripe confirme le paiement, le serveur crée les billets et envoie un e-mail avec le lien de chaque billet.
4. À l'entrée, les bénévoles ouvrent l'application, entrent le code d'équipe et scannent les QR codes.
   Vert = valide, orange = déjà utilisé, rouge = invalide. Un bandeau « CD À REMETTRE » s'affiche si besoin.

## Ce qui est testé (86 tests automatiques, tous verts)

- Jauge : 20 achats en même temps pour 2 places = exactement 2 réussis.
- Le quota d'invités réduit bien les places vendables.
- Les prix viennent toujours du serveur ; un prix ou un mode « live » envoyé par le navigateur est ignoré.
- Le webhook Stripe : double envoi = un seul jeu de billets ; fausse signature rejetée ; montant, devise,
  mode ou session incohérents rejetés ; paiement différé ; échec ; expiration ; remboursement.
- Un panier non payé expire et libère la place.
- Un paiement qui arrive trop tard, alors que la place a été reprise : la commande passe en « à rembourser »
  (c'est vous qui remboursez à la main, le programme ne rembourse jamais).
- Scan : deux téléphones en même temps sur le même billet = un seul « valide » ; QR falsifié rejeté ;
  scan rejoué hors-ligne sans doublon.
- Code d'équipe : 5 essais ratés en 15 minutes = blocage (l'essai est compté AVANT la vérification, donc même des essais
  simultanés sont bloqués), plus une limite globale ; code d'au moins 10 caractères ; un code désactivé coupe les appareils connectés ;
  un jeton d'appareil expire 12 h après le début de l'événement.
- Un panier non payé n'est passé en « expirée » qu'après avoir demandé à Stripe ; un paiement tardif (moins de 24 h) est rattrapé.
- Les alertes (à rembourser, webhook incohérent, litige, mail abandonné...) partent par e-mail récapitulatif, sans donnée personnelle.
- Limite de paniers ouverts par adresse (3) et par événement (40).
- RGPD : nom et e-mail anonymisés 6 mois après l'événement ; appareils et scans anciens effacés.
- TVA : 13 € = 12,26 + 0,74 ; 10 € = 9,43 + 0,57 ; CD 12 € = 9,92 + 2,08 ; 2 billets à 13 € = TVA 1,47.
- Le QR affiché sur la page du billet est bien relu par la bibliothèque de lecture de l'application d'entrée.
- Le Worker a aussi été démarré en local avec la vraie base D1 simulée de Cloudflare : la réservation fonctionne.

Pour relancer les tests : ouvrir un terminal dans le dossier `billetterie` puis `npm install` (une fois) et `npm test`.

## Ce qui N'a PAS été testé

- Aucun vrai appel à Stripe, Resend ou Cloudflare n'a été fait. Les tests utilisent de faux Stripe et de faux e-mails.
- L'application d'entrée n'a pas été essayée sur un vrai téléphone (caméra, iPhone, mode hors-ligne réel).
  À tester vous-même (voir plus bas).
- Le vrai format des événements Stripe a été reproduit de mémoire à partir de leur documentation :
  à confirmer avec une vraie session en mode test.

## Ce qu'il reste à faire par vous (Kevin)

1. Accès Cloudflare : fournir l'accès (ou créer vous-même) à un compte Cloudflare gratuit pour créer
   la base (`wrangler d1 create sonar-billets`) et déployer le Worker. Remplacer `database_id` dans `worker/wrangler.toml`.
2. Stripe en MODE TEST : dans le tableau de bord Stripe, activer le mode test, copier la clé secrète de test
   (`sk_test_...`) et la poser avec `npx wrangler secret put STRIPE_SECRET_KEY`.
   Ne jamais la coller dans un fichier ni dans une conversation.
3. Secret du webhook : dans Stripe (mode test), créer un « endpoint » webhook vers
   `https://<adresse-du-worker>/api/stripe/webhook` avec les événements
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`. Stripe donne un secret `whsec_...` :
   `npx wrangler secret put STRIPE_WEBHOOK_SECRET`.
4. Les trois secrets du Worker (trois longues phrases au hasard, DIFFÉRENTES, jamais dans un fichier ni dans une conversation) :
   - `npx wrangler secret put QR_SECRET` : signature des QR codes. Ne le changez plus ensuite : tous les billets déjà émis deviendraient invalides.
   - `npx wrangler secret put CODE_SECRET` : empreinte des codes d'équipe. Si absent, le Worker utilise QR_SECRET (repli).
     À poser AVANT de créer les codes d'équipe : le changer plus tard oblige à recréer les codes.
   - `npx wrangler secret put IP_SECRET` : empreinte des adresses IP (limites). Si absent : CODE_SECRET, puis QR_SECRET (repli).
   Seul QR_SECRET est obligatoire, mais un secret par usage est plus sûr : posez les trois.
   - `npx wrangler secret put ALERTE_EMAIL` : l'adresse qui reçoit les alertes (voir « Alertes » plus bas). Elle n'est écrite
     dans aucun fichier du dépôt. Sans elle, les alertes restent dans la base et personne n'est prévenu.
5. E-mails : valider dans Resend le domaine d'envoi (SPF/DKIM) et l'adresse d'expédition, la renseigner dans
   `MAIL_EXPEDITEUR` (`wrangler.toml`), puis `npx wrangler secret put RESEND_API_KEY`.
6. Confirmer la jauge réelle de la jam et le quota d'invités (dans `seed-jam-test.sql` : 60 et 10, valeurs inventées).
7. Créer les pages légales (conditions de vente, vie privée, mentions légales) : la page de vente pointe vers
   `conditions-de-vente.html`, `vie-privee.html` et `mentions-legales.html`, qui n'existent pas encore.
8. Créer le code d'équipe : `CODE_SECRET=... node scripts/creer-code.js jam-2026-12-10` génère un code aléatoire de
   10 caractères (sans 0/O/1/I/L), l'affiche une fois pour l'équipe, et affiche une commande SQL à exécuter
   (le code n'est jamais stocké en clair). Vous pouvez aussi donner votre propre code (10 caractères minimum).
   Si CODE_SECRET n'est pas posé sur le Worker, mettez la valeur de QR_SECRET à la place.
9. Régler l'adresse du Worker dans `entree/config.js` et `billet/config.js`.
10. Activer la protection contre les abus dans Cloudflare (gratuit, à faire par vous, le code seul ne suffit pas) :
    - une **règle de limitation de débit** (Sécurité > WAF > Règles de limitation de débit) sur `POST /api/commande`
      et `POST /api/entree/connexion` (par exemple 10 requêtes par minute et par adresse, action « Bloquer ») ;
    - **Turnstile** (anti-robot gratuit de Cloudflare) : le code est prêt (formulaire `vente.js` + vérification dans
      `worker/turnstile.js`) mais **inactif** tant que deux choses ne sont pas posées par vous : (1) dans Cloudflare >
      Turnstile, créer un widget pour `sonarsessions.sonarartists.be`, puis poser le **secret** sur le Worker sous le
      nom `TURNSTILE_SECRET` ; (2) mettre la **clé de site** (publique) dans `billet/config.js` : `turnstile: '0x...'`.
      Sans le secret, rien ne change ; avec le secret mais sans la clé de site, la vente en ligne serait refusée :
      posez toujours les deux ensemble. La caisse de l'équipe n'est pas concernée.
    Le Worker a déjà ses propres plafonds (3 paniers ouverts par adresse, 40 par événement), mais ils ne remplacent pas cette règle.
11. Décider quand brancher la vente sur la page publique (ce n'est PAS fait).

## Essayer en local, sans rien payer

Dans le dossier `billetterie/worker` :
```
npx wrangler d1 execute sonar-billets --local --file=../schema.sql
npx wrangler d1 execute sonar-billets --local --file=../seed-jam-test.sql
npx wrangler dev --local --var QR_SECRET:une-phrase-de-test --var STRIPE_SECRET_KEY:sk_test_... --var STRIPE_WEBHOOK_SECRET:whsec_...
```
Puis ouvrir `billetterie/vente.html` avec un petit serveur local (par exemple `npx serve` à la racine du dépôt).

## Cartes de test Stripe (mode test uniquement)

Dans la page de paiement Stripe en mode test :
- Paiement réussi : carte `4242 4242 4242 4242`, date future quelconque, CVC quelconque.
- Paiement refusé : `4000 0000 0000 0002`.
- Authentification 3D Secure : `4000 0027 6000 3184`.
- Bancontact : choisir Bancontact, puis « Autoriser le paiement de test » (ou « Échec ») sur la page simulée.
Aucun vrai argent n'est prélevé tant que la clé commence par `sk_test_`.
Le programme refuse de démarrer un paiement si la clé ne correspond pas au mode (`STRIPE_MODE` dans `wrangler.toml`).

## Tester l'application d'entrée

1. Faire un achat de test, payer avec la carte de test, ouvrir le billet reçu.
2. Sur un téléphone, ouvrir `entree/` (en HTTPS ou localhost, sinon la caméra est bloquée), entrer le code d'équipe.
3. Scanner le QR : vert. Le scanner une deuxième fois : orange avec l'heure.
4. Couper le wifi et les données, scanner un autre billet : bandeau « HORS LIGNE », écran vert.
   Remettre le réseau : le scan est envoyé tout seul (le compteur « à envoyer » retombe à zéro).
5. « Installer » l'application depuis le menu du navigateur pour l'avoir comme une appli.

## Alertes par e-mail

Toutes les 5 minutes, le Worker envoie UN e-mail récapitulatif à l'adresse `ALERTE_EMAIL` pour les alertes non encore envoyées :
commande payée sans place (à rembourser à la main dans Stripe), webhook incohérent, remboursement partiel, litige
(`charge.dispute.created`), paiement sans billets, mail des billets abandonné après 5 essais. Le message ne contient que des
identifiants de commande (retrouvez la personne dans Stripe ou la base), jamais de nom ni d'adresse e-mail.
Si l'envoi échoue, l'alerte repart au passage suivant.

## Protection des données (RGPD)

Les durées sont des constantes en tête de `worker/rgpd.js` : nom et e-mail des commandes et des billets sont remplacés par un texte
anonyme 6 mois après la date de l'événement (les montants, lignes, TVA et identifiants Stripe sont gardés pour la comptabilité) ;
les scans sont effacés après 6 mois ; les appareils d'entrée sont effacés 7 jours après l'expiration de leur jeton.
Pensez à faire l'export comptable avant ces échéances si vous avez besoin des noms.

## Limite à connaître

Hors ligne, deux téléphones sans réseau pourraient chacun accepter le même billet.
Dès que le réseau revient, le serveur le détecte et un bandeau rouge prévient les bénévoles.
Pour éviter cela, gardez au moins un téléphone avec du réseau à l'entrée.

## Retirer un téléphone de l'équipe

Si un téléphone est perdu : `node scripts/revoquer-appareils.js jam-2026-12-10 --nom "iPhone"` affiche le SQL à exécuter
avec `npx wrangler d1 execute sonar-billets --remote --command "<SQL>"`. Avec `--coupe-tout`, tous les appareils sont révoqués
ET les codes d'équipe désactivés : plus personne ne peut scanner tant que vous n'avez pas créé un nouveau code.
Désactiver le code coupe aussi immédiatement les téléphones déjà connectés. Un jeton d'appareil expire de toute façon 12 h après le début de l'événement.

## Bilan des entrées

`node scripts/bilan-entrees.js bilan.json` (mode d'emploi en tête du fichier) : entrées par QR et entrées « manuelles »
(billet choisi dans la liste, sans QR) par appareil. Un appareil avec beaucoup d'entrées manuelles est à vérifier.

## Mise à jour d'une base déjà créée

Une base neuve se crée avec `schema.sql`. Une base créée avant le 3 décembre 2026 doit recevoir `migration-2026-12-03.sql`.

## Export comptable

`node scripts/export-csv.js lignes.json > export.csv` : une ligne par ligne de commande, avec HT, TVA et TTC,
sans nom ni e-mail. Une commande remboursée donne deux lignes : la vente (statut `payee`) puis son annulation en montants négatifs
(statut `remboursee`), pour que les totaux soient justes. Le mode d'emploi est en tête du fichier `scripts/export-csv.js`.
