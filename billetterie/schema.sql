-- Schéma D1 de la billetterie Sonar Sessions (version de test).
-- Règles : montants en centimes entiers, dates en UTC au format ISO 8601
-- (ex. 2026-12-10T19:30:00.000Z), identifiants aléatoires de 128 bits en base64url.
-- Aucune donnée réelle dans ce fichier.

PRAGMA foreign_keys = ON;

-- Un événement = une jam, un concert... "jauge" = capacité totale de la salle,
-- "quota_invites" = places gardées pour les invités (jamais vendues en ligne).
-- Places vendables en ligne = jauge - quota_invites.
CREATE TABLE IF NOT EXISTS evenements (
  id            TEXT PRIMARY KEY,
  nom           TEXT NOT NULL,
  debut_le      TEXT NOT NULL,
  lieu          TEXT,
  jauge         INTEGER NOT NULL CHECK (jauge >= 0),
  quota_invites INTEGER NOT NULL DEFAULT 0 CHECK (quota_invites >= 0),
  vente_ouverte INTEGER NOT NULL DEFAULT 0 CHECK (vente_ouverte IN (0,1)),
  cree_le       TEXT NOT NULL,
  vente_ouvre_le  TEXT,   -- ouverture programmée (NULL = dès que vente_ouverte = 1)
  vente_ferme_le  TEXT,   -- fermeture programmée (NULL = jamais automatique)
  rappel_actif    INTEGER NOT NULL DEFAULT 0,   -- 1 = mail de rappel la veille
  merci_actif     INTEGER NOT NULL DEFAULT 0,   -- 1 = mail de remerciement le lendemain
  rappel_envoye_le TEXT,
  merci_envoye_le  TEXT
);

-- Les prix et la TVA viennent TOUJOURS de cette table, jamais du navigateur.
-- type : 'billet' (compte dans la jauge), 'cd' (à remettre à l'entrée), 'don' (montant libre).
CREATE TABLE IF NOT EXISTS tarifs (
  id             TEXT PRIMARY KEY,
  evenement_id   TEXT NOT NULL REFERENCES evenements(id),
  nom            TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('billet','cd','don')),
  prix_centimes  INTEGER NOT NULL CHECK (prix_centimes >= 0),  -- TTC ; 0 pour le don (montant libre)
  taux_tva_bp    INTEGER NOT NULL CHECK (taux_tva_bp >= 0),    -- points de base : 600 = 6 %, 2100 = 21 %, 0 = pas de TVA
  actif          INTEGER NOT NULL DEFAULT 1 CHECK (actif IN (0,1)),
  quota          INTEGER,   -- nombre maximum vendable pour ce tarif (NULL = pas de limite propre)
  code_acces_hash TEXT      -- tarif réservé : visible et achetable seulement avec le bon code (HMAC, jamais en clair)
);

-- statut : en_attente -> payee | echouee | expiree ; payee -> remboursee ;
-- a_rembourser = payée alors que la place n'existait plus (à traiter À LA MAIN : le Worker ne rembourse jamais).
CREATE TABLE IF NOT EXISTS commandes (
  id                TEXT PRIMARY KEY,
  evenement_id      TEXT NOT NULL REFERENCES evenements(id),
  statut            TEXT NOT NULL CHECK (statut IN ('en_attente','payee','echouee','expiree','remboursee','a_rembourser')),
  nom               TEXT NOT NULL,
  email             TEXT NOT NULL,
  places            INTEGER NOT NULL CHECK (places BETWEEN 1 AND 6),  -- billets (jauge) de la commande
  total_centimes    INTEGER NOT NULL CHECK (total_centimes >= 0),
  devise            TEXT NOT NULL DEFAULT 'eur',
  mode              TEXT NOT NULL CHECK (mode IN ('test','live')),
  stripe_session_id TEXT UNIQUE,
  stripe_paiement_id TEXT,
  expire_le         TEXT NOT NULL,
  cree_le           TEXT NOT NULL,
  payee_le          TEXT,
  finalisee_le      TEXT,   -- billets créés (posé seulement si le nombre de billets = le nombre de places)
  mail_envoye_le    TEXT,   -- mail des billets PARTI (posé seulement après un envoi réussi)
  mail_essais       INTEGER NOT NULL DEFAULT 0,  -- nombre d'essais d'envoi du mail (plafond, puis alerte)
  mail_reserve_le   TEXT,   -- essai en cours : si le Worker s'arrête, un nouvel essai est permis après un délai
  ip_hash           TEXT,   -- empreinte (HMAC) de l'adresse IP : limite de paniers ; effacée à l'anonymisation
  verif_stripe_le   TEXT,   -- dernière question posée à Stripe sur une commande expirée (rattrapage des paiements tardifs)
  canal             TEXT NOT NULL DEFAULT 'en_ligne' CHECK (canal IN ('en_ligne','porte')),  -- 'porte' = vente sur place par un appareil « caisse »
  appareil_id       TEXT,   -- appareil « caisse » qui a vendu (canal 'porte')
  remarque          TEXT,   -- message du client (place PMR, allergie, question), 300 caractères maximum
  newsletter        INTEGER NOT NULL DEFAULT 0,  -- 1 = case « newsletter » cochée par le client (jamais pré-cochée)
  source            TEXT,   -- provenance du lien (instagram, newsletter, affiche...), 40 caractères maximum
  invite            INTEGER NOT NULL DEFAULT 0   -- 1 = invitation gratuite créée depuis l'admin (canal 'porte', total 0)
);
CREATE INDEX IF NOT EXISTS idx_commandes_jauge ON commandes (evenement_id, statut, expire_le);
CREATE INDEX IF NOT EXISTS idx_commandes_paiement ON commandes (stripe_paiement_id);
CREATE INDEX IF NOT EXISTS idx_commandes_ip ON commandes (ip_hash, statut, expire_le);

CREATE TABLE IF NOT EXISTS lignes_commande (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  commande_id        TEXT NOT NULL REFERENCES commandes(id),
  tarif_id           TEXT NOT NULL REFERENCES tarifs(id),
  type               TEXT NOT NULL CHECK (type IN ('billet','cd','don')),
  libelle            TEXT NOT NULL,
  quantite           INTEGER NOT NULL CHECK (quantite >= 1),
  prix_unitaire_ttc  INTEGER NOT NULL,
  total_ttc          INTEGER NOT NULL,
  taux_tva_bp        INTEGER NOT NULL,
  total_ht           INTEGER NOT NULL,
  total_tva          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lignes_commande ON lignes_commande (commande_id);

-- id = 128 bits aléatoires (base64url). "rang" (1..N dans la commande) évite les doublons
-- si la finalisation tourne deux fois en même temps.
CREATE TABLE IF NOT EXISTS billets (
  id             TEXT PRIMARY KEY,
  commande_id    TEXT NOT NULL REFERENCES commandes(id),
  evenement_id   TEXT NOT NULL REFERENCES evenements(id),
  rang           INTEGER NOT NULL,
  tarif_nom      TEXT NOT NULL,
  nom            TEXT NOT NULL,
  cd_a_remettre  INTEGER NOT NULL DEFAULT 0,
  statut         TEXT NOT NULL DEFAULT 'valide' CHECK (statut IN ('valide','annule','rembourse')),
  utilise_le     TEXT,
  utilise_par    TEXT,
  cree_le        TEXT NOT NULL,
  UNIQUE (commande_id, rang)
);
CREATE INDEX IF NOT EXISTS idx_billets_evenement ON billets (evenement_id);

CREATE TABLE IF NOT EXISTS appareils (
  id           TEXT PRIMARY KEY,
  evenement_id TEXT NOT NULL REFERENCES evenements(id),
  nom          TEXT NOT NULL,
  jeton_hash   TEXT NOT NULL UNIQUE,   -- SHA-256 du jeton ; le jeton lui-même n'est jamais stocké
  cree_le      TEXT NOT NULL,
  revoque_le   TEXT,                   -- pour retirer un téléphone : renseigner cette date
  role         TEXT NOT NULL DEFAULT 'scan' CHECK (role IN ('scan','caisse')),  -- copié du code d'équipe utilisé
  code_id      TEXT    -- code d'équipe utilisé pour se connecter : le désactiver coupe CET appareil (NULL = anciens appareils)
);

CREATE TABLE IF NOT EXISTS codes_equipe (
  id           TEXT PRIMARY KEY,
  evenement_id TEXT NOT NULL REFERENCES evenements(id),
  code_hash    TEXT NOT NULL UNIQUE,   -- HMAC du code ; le code lui-même n'est jamais stocké
  actif        INTEGER NOT NULL DEFAULT 1 CHECK (actif IN (0,1)),
  cree_le      TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'scan' CHECK (role IN ('scan','caisse'))
  -- scan   : contrôle des billets uniquement (équipe d'entrée, bénévoles partenaires)
  -- caisse : contrôle + vente sur place par carte / Bancontact (équipe Sonar de confiance)
);

-- billet_id est NULL quand le QR était illisible ou falsifié.
-- uuid_client est unique : rejouer deux fois le même scan hors-ligne ne crée rien de plus.
-- mode : 'qr' = QR lu par la caméra ; 'manuel' = billet choisi dans la liste (recherche par nom, sans QR).
CREATE TABLE IF NOT EXISTS scans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  billet_id   TEXT,
  appareil_id TEXT NOT NULL,
  uuid_client TEXT NOT NULL UNIQUE,
  resultat    TEXT NOT NULL CHECK (resultat IN ('valide','deja_utilise','invalide')),
  scanne_le   TEXT NOT NULL,
  recu_le     TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'qr' CHECK (mode IN ('qr','manuel'))
);

-- Essais de saisie du code d'équipe : 5 par 15 minutes par adresse + une limite globale (adresse stockée hachée).
-- L'essai est enregistré AVANT la vérification du code ; il est retiré si le code est bon.
CREATE TABLE IF NOT EXISTS tentatives (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  cree_le TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tentatives ON tentatives (ip_hash, cree_le);

-- Idempotence du webhook : un événement Stripe n'est traité qu'une fois.
CREATE TABLE IF NOT EXISTS stripe_evenements (
  event_id  TEXT PRIMARY KEY,
  type      TEXT NOT NULL,
  recu_le   TEXT NOT NULL,
  traite_le TEXT,
  resultat  TEXT
);

-- Journal technique. JAMAIS d'e-mail ni de nom ici.
CREATE TABLE IF NOT EXISTS journal (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  quand       TEXT NOT NULL,
  niveau      TEXT NOT NULL CHECK (niveau IN ('info','alerte','erreur')),
  evenement   TEXT NOT NULL,
  commande_id TEXT,
  detail      TEXT,
  alerte_envoyee_le TEXT   -- alertes : date d'envoi du mail récapitulatif à l'organisateur (NULL = pas encore envoyée)
);
CREATE INDEX IF NOT EXISTS idx_journal_alertes ON journal (alerte_envoyee_le, niveau);

-- Liste d'attente : quelqu'un laisse son e-mail quand c'est complet ; on le prévient une fois si des places se libèrent.
CREATE TABLE IF NOT EXISTS attente (
  id           TEXT PRIMARY KEY,
  evenement_id TEXT NOT NULL REFERENCES evenements(id),
  email        TEXT NOT NULL,
  cree_le      TEXT NOT NULL,
  prevenu_le   TEXT,
  UNIQUE (evenement_id, email)
);

-- Petits repères techniques (dernier passage de la tâche planifiée, envois groupés déjà faits...). Jamais de donnée personnelle.
CREATE TABLE IF NOT EXISTS etat (
  cle    TEXT PRIMARY KEY,
  valeur TEXT NOT NULL
);
