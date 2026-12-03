// Export CSV comptable (une ligne par ligne de commande).
// Deux façons de l'utiliser :
//  1) Données réelles de Cloudflare D1 :
//       npx wrangler d1 execute sonar-billets --remote --json --command "$(node -e "import('./worker/export.js').then(m=>console.log(m.REQUETE_EXPORT))")" > lignes.json
//       node scripts/export-csv.js lignes.json > export.csv
//  2) Base SQLite locale de test :  node scripts/export-csv.js --sqlite ma-base.db > export.csv
import { readFileSync } from 'node:fs';
import { lignesVersCsv, REQUETE_EXPORT } from '../worker/export.js';

const args = process.argv.slice(2);
let lignes;
if (args[0] === '--sqlite') {
  const { DatabaseSync } = await import('node:sqlite');
  lignes = new DatabaseSync(args[1], { readOnly: true }).prepare(REQUETE_EXPORT).all();
} else if (args[0]) {
  const json = JSON.parse(readFileSync(args[0], 'utf8'));
  // Format de « wrangler d1 execute --json » : [ { results: [...] } ]
  lignes = Array.isArray(json) ? json[0].results : json.results;
} else {
  console.error('Usage : node scripts/export-csv.js lignes.json   ou   node scripts/export-csv.js --sqlite base.db');
  process.exit(1);
}
process.stdout.write(lignesVersCsv(lignes));
