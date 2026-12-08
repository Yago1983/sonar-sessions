-- Migration du 08/12/2026 : rôles des appareils (scan / caisse) et vente sur place.
-- À exécuter UNE fois sur la base D1 déjà créée (console D1 du tableau de bord Cloudflare, une ligne à la fois si besoin).
ALTER TABLE codes_equipe ADD COLUMN role TEXT NOT NULL DEFAULT 'scan' CHECK (role IN ('scan','caisse'));
ALTER TABLE appareils ADD COLUMN role TEXT NOT NULL DEFAULT 'scan' CHECK (role IN ('scan','caisse'));
ALTER TABLE commandes ADD COLUMN canal TEXT NOT NULL DEFAULT 'en_ligne' CHECK (canal IN ('en_ligne','porte'));
ALTER TABLE commandes ADD COLUMN appareil_id TEXT;
