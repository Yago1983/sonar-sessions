// Fabrique la commande SQL qui ajoute un code d'équipe (le code n'est jamais stocké, seulement son empreinte).
// Usage : QR_SECRET=... node scripts/creer-code.js <evenement_id> <code>
// Puis exécuter le SQL affiché avec : npx wrangler d1 execute sonar-billets --remote --command "<SQL>"
// Le secret est lu dans l'environnement et n'est jamais affiché.
import { hacherCode } from '../worker/entree.js';
import { idAleatoire } from '../worker/outils.js';

const [evenement, code] = process.argv.slice(2);
if (!process.env.QR_SECRET || !evenement || !code) {
  console.error('Usage : QR_SECRET=... node scripts/creer-code.js <evenement_id> <code>');
  process.exit(1);
}
if (code.replace(/[\s-]/g, '').length < 6) {
  console.error('Code trop court : au moins 6 caractères.');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]+$/.test(evenement)) {
  console.error('Identifiant d\'événement invalide.');
  process.exit(1);
}
const empreinte = await hacherCode(process.env.QR_SECRET, code);
console.log(`INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le) VALUES ('${idAleatoire()}', '${evenement}', '${empreinte}', 1, '${new Date().toISOString()}');`);
