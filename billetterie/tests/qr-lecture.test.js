// Vérifie que le QR affiché sur la page du billet (billet/lib/qrcode.js) est bien lu
// par la bibliothèque de lecture de l'application d'entrée (entree/lib/jsQR.js).
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { construireQr } from '../worker/qr.js';
import { idAleatoire } from '../worker/outils.js';

const require = createRequire(import.meta.url);
const qrcode = require('../../billet/lib/qrcode.js');
const jsQR = require('../../entree/lib/jsQR.js');

function dessiner(texte, module = 6, marge = 4) {
  const qr = qrcode(0, 'M');
  qr.addData(texte);
  qr.make();
  const n = qr.getModuleCount();
  const taille = (n + 2 * marge) * module;
  const px = new Uint8ClampedArray(taille * taille * 4).fill(255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.isDark(r, c)) continue;
    for (let y = 0; y < module; y++) for (let x = 0; x < module; x++) {
      const i = (((r + marge) * module + y) * taille + (c + marge) * module + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  return { px, taille };
}

describe('QR : affichage puis lecture', () => {
  it('le QR d\'un billet est relu à l\'identique', async () => {
    for (let i = 0; i < 5; i++) {
      const texte = await construireQr('secret-de-test', idAleatoire());
      const { px, taille } = dessiner(texte);
      const lu = jsQR(px, taille, taille);
      expect(lu?.data).toBe(texte);
    }
  });
});
