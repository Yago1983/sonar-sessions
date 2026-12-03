// Génère le SQL qui retire des téléphones de l'équipe d'entrée (rien n'est exécuté ici).
// Usage :
//   node scripts/revoquer-appareils.js <evenement_id>                         tous les appareils de l'événement
//   node scripts/revoquer-appareils.js <evenement_id> --nom "iPhone de X"     les appareils portant ce nom
//   node scripts/revoquer-appareils.js <evenement_id> --appareil <id>         un seul appareil
//   node scripts/revoquer-appareils.js <evenement_id> --coupe-tout            révoque tout ET désactive les codes d'équipe
// Puis exécuter chaque ligne affichée avec : npx wrangler d1 execute sonar-billets --remote --command "<SQL>"
import { construireSqlRevocation } from '../worker/admin.js';

const args = process.argv.slice(2);
const evenement = args[0];
const option = (nom) => { const i = args.indexOf(nom); return i >= 0 ? args[i + 1] : null; };
if (!evenement || evenement.startsWith('--')) {
  console.error('Usage : node scripts/revoquer-appareils.js <evenement_id> [--nom "..."] [--appareil <id>] [--coupe-tout]');
  process.exit(1);
}
try {
  const sql = construireSqlRevocation({
    evenement, nom: option('--nom'), appareilId: option('--appareil'), desactiverCodes: args.includes('--coupe-tout'),
  });
  console.log(sql.join('\n'));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
