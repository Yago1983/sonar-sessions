// Fabrique l'image PNG d'un QR code (noir sur blanc) pour l'e-mail : les e-mails n'acceptent pas le SVG,
// et le navigateur de la personne n'est pas là pour dessiner le QR. Aucune donnée personnelle dans l'image.
import qrcode from 'qrcode-generator';

const TABLE_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(octets) {
  let c = 0xffffffff;
  for (let i = 0; i < octets.length; i++) c = TABLE_CRC[(c ^ octets[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function bloc(type, donnees) {
  const out = new Uint8Array(12 + donnees.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, donnees.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(donnees, 8);
  v.setUint32(8 + donnees.length, crc32(out.subarray(4, 8 + donnees.length)));
  return out;
}

async function deflate(octets) {
  const flux = new Blob([octets]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(flux).arrayBuffer());
}

/** Renvoie les octets d'un PNG (noir et blanc) du QR du texte donné. `module` = pixels par carré, `marge` en carrés. */
export async function qrEnPng(texte, { module = 8, marge = 4 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(texte);
  qr.make();
  const n = qr.getModuleCount();
  const taille = (n + 2 * marge) * module;
  const octetsParLigne = Math.ceil(taille / 8);
  const brut = new Uint8Array((octetsParLigne + 1) * taille).fill(0xff); // 1 = blanc
  for (let y = 0; y < taille; y++) {
    const ligne = y * (octetsParLigne + 1);
    brut[ligne] = 0; // filtre « aucun »
    const r = Math.floor(y / module) - marge;
    if (r < 0 || r >= n) continue;
    for (let x = 0; x < taille; x++) {
      const c = Math.floor(x / module) - marge;
      if (c >= 0 && c < n && qr.isDark(r, c)) brut[ligne + 1 + (x >> 3)] &= ~(0x80 >> (x & 7));
    }
  }
  const entete = new Uint8Array(13);
  const v = new DataView(entete.buffer);
  v.setUint32(0, taille);
  v.setUint32(4, taille);
  entete[8] = 1; // 1 bit par pixel
  entete[9] = 0; // niveaux de gris
  const signature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parties = [signature, bloc('IHDR', entete), bloc('IDAT', await deflate(brut)), bloc('IEND', new Uint8Array(0))];
  const total = new Uint8Array(parties.reduce((s, p) => s + p.length, 0));
  let pos = 0;
  for (const p of parties) { total.set(p, pos); pos += p.length; }
  return total;
}

export function versBase64(octets) {
  let s = '';
  for (let i = 0; i < octets.length; i += 0x8000) s += String.fromCharCode(...octets.subarray(i, i + 0x8000));
  return btoa(s);
}
