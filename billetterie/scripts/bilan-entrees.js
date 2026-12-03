// Bilan des entrées par appareil, avec le nombre d'entrées « manuelles » (billet choisi dans la liste, sans QR).
// Deux façons de l'utiliser (comme export-csv.js) :
//  1) Données réelles de Cloudflare D1 :
//       npx wrangler d1 execute sonar-billets --remote --json --command "$(node -e "import('./worker/admin.js').then(m=>console.log(m.REQUETE_BILAN_ENTREES))")" > bilan.json
//       node scripts/bilan-entrees.js bilan.json
//  2) Base SQLite locale de test :  node scripts/bilan-entrees.js --sqlite ma-base.db
// Aucun nom de personne dans ce bilan : seulement le nom des appareils et des compteurs.
import { readFileSync } from 'node:fs';
import { bilanEntreesVersTexte, REQUETE_BILAN_ENTREES } from '../worker/admin.js';

const args = process.argv.slice(2);
let lignes;
if (args[0] === '--sqlite') {
  const { DatabaseSync } = await import('node:sqlite');
  lignes = new DatabaseSync(args[1], { readOnly: true }).prepare(REQUETE_BILAN_ENTREES).all();
} else if (args[0]) {
  const json = JSON.parse(readFileSync(args[0], 'utf8'));
  lignes = Array.isArray(json) ? json[0].results : json.results;
} else {
  console.error('Usage : node scripts/bilan-entrees.js bilan.json   ou   node scripts/bilan-entrees.js --sqlite base.db');
  process.exit(1);
}
process.stdout.write(bilanEntreesVersTexte(lignes));
