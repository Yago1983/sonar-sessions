// Service worker de l'application d'entrée. Sa portée est limitée au dossier /entree/ (là où il se trouve).
// Il garde en mémoire les fichiers de l'application pour qu'elle s'ouvre sans réseau.
// Il ne touche JAMAIS aux appels vers l'API (billets, scans, listes) : ceux-ci sont gérés par app.js.
const VERSION = 'entree-v4';
const FICHIERS = ['./', 'index.html', 'app.js', 'style.css', 'config.js', 'lib/jsQR.js', 'lib/qrcode.js', 'manifest.webmanifest', 'icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FICHIERS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((cles) => Promise.all(cles.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Uniquement nos propres fichiers, en lecture.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL('./', self.location).pathname)) return;
  // Réseau d'abord (pour recevoir les mises à jour), mémoire en secours.
  e.respondWith(
    fetch(req)
      .then((rep) => {
        const copie = rep.clone();
        caches.open(VERSION).then((c) => c.put(req, copie));
        return rep;
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('index.html'))),
  );
});
