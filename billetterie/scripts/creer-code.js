// Fabrique la commande SQL qui ajoute un code d'équipe (le code n'est jamais stocké, seulement son empreinte).
// Usage :
//   CODE_SECRET=... node scripts/creer-code.js <evenement_id>            -> génère un code aléatoire de 10 caractères
//   CODE_SECRET=... node scripts/creer-code.js <evenement_id> <code>      -> utilise votre code (10 caractères minimum)
// (Si CODE_SECRET n'est pas posé sur le Worker, utiliser la valeur de QR_SECRET : c'est le repli, voir LISEZMOI.md.)
// Le code généré est affiché UNE fois (à donner à l'équipe) ; le secret n'est jamais affiché.
// Puis exécuter le SQL affiché avec : npx wrangler d1 execute sonar-billets --remote --command "<SQL>"
import { hacherCode } from '../worker/entree.js';
import { genererCode, refuserCode } from '../worker/admin.js';
import { idAleatoire } from '../worker/outils.js';

const [evenement, codeDonne] = process.argv.slice(2);
const secret = process.env.CODE_SECRET || process.env.QR_SECRET;
if (!secret || !evenement) {
  console.error('Usage : CODE_SECRET=... node scripts/creer-code.js <evenement_id> [code]');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]+$/.test(evenement)) {
  console.error('Identifiant d\'événement invalide.');
  process.exit(1);
}
const code = codeDonne ?? genererCode();
const refus = refuserCode(code);
if (refus) {
  console.error(refus);
  process.exit(1);
}
const empreinte = await hacherCode(secret, code);
if (!codeDonne) console.error(`Code d'équipe généré (à donner à l'équipe, il ne sera plus affiché) : ${code}`);
console.log(`INSERT INTO codes_equipe (id, evenement_id, code_hash, actif, cree_le) VALUES ('${idAleatoire()}', '${evenement}', '${empreinte}', 1, '${new Date().toISOString()}');`);
