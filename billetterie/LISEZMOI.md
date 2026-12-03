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
| Les tests automatiques | `billetterie/tests/` |

Comment ça marche, en bref :
1. La personne remplit le formulaire (nom, e-mail, tarif, nombre de places, CD en option, don en option).
2. Le serveur recalcule le prix lui-même (le navigateur ne décide jamais du prix), réserve les places,
   puis envoie la personne payer chez Stripe (Bancontact ou carte).
3. Quand Stripe confirme le paiement, le serveur crée les billets et envoie un e-mail avec le lien de chaque billet.
4. À l'entrée, les bénévoles ouvrent l'application, entrent le code d'équipe et scannent les QR codes.
   Vert = valide, orange = déjà utilisé, rouge = invalide. Un bandeau « CD À REMETTRE » s'affiche si besoin.

## Ce qui est testé (49 tests automatiques, tous verts)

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
- Code d'équipe : 5 essais ratés en 15 minutes = blocage.
- TVA : 13 € = 12,26 + 0,74 ; 10 € = 9,43 + 0,57 ; CD 12 € = 9,92 + 2,08 ; 2 billets à 13 € = TVA 1,47.
- Le QR affiché sur la page du billet est bien relu par la bibliothèque de lecture de l'application d'entrée.
- Le Worker a aussi été démarré en local avec la vraie base D1 simulée de Cloudflare : la réservation fonctionne.

Pour relancer les tests : ouvrir un terminal dans le dossier `billetterie` puis `npm install` (une fois) et `npm test`.

## Ce qui N'a PAS été testé

- Aucun vrai appel à Stripe, Brevo ou Cloudflare n'a été fait. Les tests utilisent de faux Stripe et de faux e-mails.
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
   `checkout.session.expired`, `charge.refunded`. Stripe donne un secret `whsec_...` :
   `npx wrangler secret put STRIPE_WEBHOOK_SECRET`.
4. Secret des QR : choisir une longue phrase au hasard, `npx wrangler secret put QR_SECRET`.
   Ne changez plus ce secret ensuite : tous les billets déjà émis deviendraient invalides.
5. E-mails : valider dans Brevo le domaine d'envoi (SPF/DKIM) et l'adresse d'expédition, la renseigner dans
   `MAIL_EXPEDITEUR` (`wrangler.toml`), puis `npx wrangler secret put BREVO_API_KEY`.
6. Confirmer la jauge réelle de la jam et le quota d'invités (dans `seed-jam-test.sql` : 60 et 10, valeurs inventées).
7. Créer les pages légales (conditions de vente, vie privée, mentions légales) : la page de vente pointe vers
   `conditions-de-vente.html`, `vie-privee.html` et `mentions-legales.html`, qui n'existent pas encore.
8. Choisir un code d'équipe d'au moins 6 caractères et l'enregistrer :
   `QR_SECRET=... node scripts/creer-code.js jam-2026-12-10 MONCODE` affiche une commande SQL à exécuter
   (le code n'est jamais stocké en clair).
9. Régler l'adresse du Worker dans `entree/config.js` et `billet/config.js`.
10. Décider quand brancher la vente sur la page publique (ce n'est PAS fait).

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

## Limite à connaître

Hors ligne, deux téléphones sans réseau pourraient chacun accepter le même billet.
Dès que le réseau revient, le serveur le détecte et un bandeau rouge prévient les bénévoles.
Pour éviter cela, gardez au moins un téléphone avec du réseau à l'entrée.

## Retirer un téléphone de l'équipe

Si un téléphone est perdu : `npx wrangler d1 execute sonar-billets --remote --command "UPDATE appareils SET revoque_le = datetime('now') WHERE nom = 'iPhone'"`
(ou désactiver le code : `UPDATE codes_equipe SET actif = 0`).

## Export comptable

`node scripts/export-csv.js lignes.json > export.csv` : une ligne par ligne de commande, avec HT, TVA et TTC,
sans nom ni e-mail. Le mode d'emploi est en tête du fichier `scripts/export-csv.js`.
