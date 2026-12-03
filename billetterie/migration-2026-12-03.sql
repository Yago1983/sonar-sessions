-- À exécuter UNE SEULE FOIS sur une base D1 créée AVANT le 3 décembre 2026 (relecture de sécurité).
-- Une base neuve créée avec schema.sql n'en a pas besoin. Si une commande échoue avec « duplicate column name »,
-- la colonne existe déjà : passer à la suivante.
--   npx wrangler d1 execute sonar-billets --remote --file=migration-2026-12-03.sql   (depuis le dossier billetterie/worker, chemin ../migration-2026-12-03.sql)
ALTER TABLE commandes ADD COLUMN mail_essais INTEGER NOT NULL DEFAULT 0;
ALTER TABLE commandes ADD COLUMN mail_reserve_le TEXT;
ALTER TABLE commandes ADD COLUMN ip_hash TEXT;
ALTER TABLE commandes ADD COLUMN verif_stripe_le TEXT;
CREATE INDEX IF NOT EXISTS idx_commandes_ip ON commandes (ip_hash, statut, expire_le);
ALTER TABLE journal ADD COLUMN alerte_envoyee_le TEXT;
CREATE INDEX IF NOT EXISTS idx_journal_alertes ON journal (alerte_envoyee_le, niveau);
ALTER TABLE scans ADD COLUMN mode TEXT NOT NULL DEFAULT 'qr' CHECK (mode IN ('qr','manuel'));
