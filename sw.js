/* TM MASSAGE — service worker: швидке відкриття і робота без інтернету. Генерується під час збирання сайту. */
const VERSION = "tm-8d8fb195";
const CORE = ["./", "./index.html", "./css/style.css?v=8d8fb195", "./js/script.js?v=8d8fb195", "./js/config.js?v=8d8fb195", "./screenshots/icons/logo2.webp", "./screenshots/icons/icon-192.png", "./manifest.webmanifest", "./fonts/cormorant-garamond-cyrillic-500-italic.woff2", "./fonts/cormorant-garamond-cyrillic-500-normal.woff2", "./fonts/cormorant-garamond-cyrillic-600-normal.woff2", "./fonts/cormorant-garamond-cyrillic-700-normal.woff2", "./fonts/cormorant-garamond-latin-500-italic.woff2", "./fonts/cormorant-garamond-latin-500-normal.woff2", "./fonts/cormorant-garamond-latin-600-normal.woff2", "./fonts/cormorant-garamond-latin-700-normal.woff2", "./fonts/inter-cyrillic-400-normal.woff2", "./fonts/inter-cyrillic-500-normal.woff2", "./fonts/inter-cyrillic-600-normal.woff2", "./fonts/inter-latin-400-normal.woff2", "./fonts/inter-latin-500-normal.woff2", "./fonts/inter-latin-600-normal.woff2"];
const PAGES = VERSION + "-pages", FILES = VERSION + "-files", IMAGES = VERSION + "-img";

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(FILES).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function trim(name, max) {
  const c = await caches.open(name), keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (/\.(mp4|webm)$/i.test(url.pathname) || req.headers.has("range")) return;

  // Сторінки та налаштування: спершу мережа (завжди свіже), без мережі — збережена копія
  if (req.mode === "navigate" || url.pathname.endsWith("/js/config.js")) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(PAGES).then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("./index.html")))
    );
    return;
  }

  // Стилі, скрипти, шрифти, фото: з кешу, а в фоні оновлюємо
  const isImg = req.destination === "image";
  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(isImg ? IMAGES : FILES).then((c) => c.put(req, copy)).then(() => isImg && trim(IMAGES, 120));
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
