/* 有網路時抓最新版，沒網路時用上次存下來的版本 */
const CACHE = "chladni-v1";
const FILES = ["./", "index.html", "style.css", "dsp.js", "csv.js", "meter.js", "demo.js", "app.js"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("chladni-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(url.pathname, copy))); }
      return res;
    }).catch(() => caches.open(CACHE).then((c) => c.match(url.pathname)).then((r) => r || Response.error()))
  );
});
