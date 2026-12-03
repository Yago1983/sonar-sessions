-- Données FICTIVES pour tester en local (jam du 10/12/2026). Jauge à CONFIRMER par Kevin avant la vraie mise en service.
-- Utilisation locale : npx wrangler d1 execute sonar-billets --local --file=schema.sql  puis  --file=seed-jam-test.sql
INSERT INTO evenements (id, nom, debut_le, lieu, jauge, quota_invites, vente_ouverte, cree_le)
VALUES ('jam-2026-12-10', 'Jam Sonar Sessions', '2026-12-10T18:30:00.000Z', 'Le 5, Liège', 60, 10, 1, '2026-12-03T00:00:00.000Z');

INSERT INTO tarifs (id, evenement_id, nom, type, prix_centimes, taux_tva_bp, actif) VALUES
  ('jam-solidaire', 'jam-2026-12-10', 'Billet solidaire', 'billet', 1000, 600, 1),
  ('jam-normal',    'jam-2026-12-10', 'Billet normal',    'billet', 1300, 600, 1),
  ('jam-cd',        'jam-2026-12-10', 'CD',               'cd',     1200, 2100, 1),
  ('jam-don',       'jam-2026-12-10', 'Don libre',        'don',    0,    0,    1);
