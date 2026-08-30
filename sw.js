// 小口現金レシート入力アプリ用の Service Worker
// アプリ本体(シェル)だけをキャッシュし、Google API等の通信はキャッシュしない
// (常にネットワーク経由の最新の保存処理を行うため)

const CACHE_NAME = "dkhk-petty-cash-shell-v1";
const SHELL_FILES = [
  "./index.html",
  "./manifest.json",
  "./app.js",
  "./style.css",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // 同一オリジンのアプリ本体ファイルだけキャッシュ優先。それ以外(外部CDN/Google API)は素通し。
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request).then((cached) => cached || fetch(event.request))
    );
  }
});
