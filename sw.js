/* Can — service worker: çevrimdışı çalışma ve bildirim gösterme.
 * - Uygulama sayfası: önce ağ, yoksa önbellek (güncellemeler hemen gelir).
 * - Uygulama dosyaları: önbellekten hızlı, arkada yenile.
 * - ARASAAC sembolleri, yazı tipleri, kamera modelleri: ilk indirmeden sonra önbellekten.
 * - AWS (giriş, veri) istekleri önbelleğe ALINMAZ.
 */
const V = 'can-v5';
const SHELL = ['./', 'index.html', 'sync.js', 'clip-tr.json', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/favicon.svg'];
const RUNTIME = 'can-rt-v1';
const RUNTIME_HOSTS = ['static.arasaac.org', 'fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net', 'storage.googleapis.com', 'tessdata.projectnaptha.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== V && k !== RUNTIME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate' || url.pathname.endsWith('/index.html')) {
      e.respondWith(
        fetch(req)
          .then((r) => {
            const copy = r.clone();
            caches.open(V).then((c) => c.put('index.html', copy));
            return r;
          })
          .catch(() => caches.match('index.html')),
      );
      return;
    }
    e.respondWith(
      caches.match(req).then((hit) => {
        const net = fetch(req)
          .then((r) => {
            if (r.ok) {
              const copy = r.clone();
              caches.open(V).then((c) => c.put(req, copy));
            }
            return r;
          })
          .catch(() => hit);
        return hit || net;
      }),
    );
    return;
  }

  if (RUNTIME_HOSTS.includes(url.hostname)) {
    e.respondWith(
      caches.open(RUNTIME).then((c) =>
        c.match(req).then(
          (hit) =>
            hit ||
            fetch(req).then((r) => {
              if (r.ok || r.type === 'opaque') c.put(req, r.clone());
              return r;
            }),
        ),
      ),
    );
  }
  // Diğer her şey (AWS, YouTube…) doğrudan ağa gider.
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
      for (const c of cs) if ('focus' in c) return c.focus();
      return self.clients.openWindow('./');
    }),
  );
});
