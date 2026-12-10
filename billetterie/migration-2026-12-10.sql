-- Migration du 10/12/2026 : à exécuter UNE SEULE FOIS, une instruction à la fois, dans la console D1.
ALTER TABLE evenements ADD COLUMN vente_ouvre_le TEXT;
ALTER TABLE evenements ADD COLUMN vente_ferme_le TEXT;
ALTER TABLE evenements ADD COLUMN rappel_actif INTEGER NOT NULL DEFAULT 0;
ALTER TABLE evenements ADD COLUMN merci_actif INTEGER NOT NULL DEFAULT 0;
ALTER TABLE evenements ADD COLUMN rappel_envoye_le TEXT;
ALTER TABLE evenements ADD COLUMN merci_envoye_le TEXT;
ALTER TABLE tarifs ADD COLUMN quota INTEGER;
ALTER TABLE tarifs ADD COLUMN code_acces_hash TEXT;
ALTER TABLE commandes ADD COLUMN remarque TEXT;
ALTER TABLE commandes ADD COLUMN newsletter INTEGER NOT NULL DEFAULT 0;
ALTER TABLE commandes ADD COLUMN source TEXT;
ALTER TABLE commandes ADD COLUMN invite INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS attente (id TEXT PRIMARY KEY, evenement_id TEXT NOT NULL REFERENCES evenements(id), email TEXT NOT NULL, cree_le TEXT NOT NULL, prevenu_le TEXT, UNIQUE (evenement_id, email));
CREATE TABLE IF NOT EXISTS etat (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL);
