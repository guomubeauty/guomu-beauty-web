// 果沐預約管理 PWA service worker：只處理後台，官網與 API 不攔截快取
const CACHE = "guomu-admin-v1";
const ASSETS = ["/admin.html", "/admin-manifest.json", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  const isAdmin = url.pathname === "/admin.html" || url.pathname === "/admin" || url.pathname === "/admin-manifest.json" || url.pathname.startsWith("/icons/");
  if (!isAdmin || e.request.method !== "GET") return; // 官網、/api/ 全部直通網路，資料即時
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request).then(m => m || caches.match("/admin.html"))));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.includes("/admin")) { c.focus(); c.postMessage({ type: "open-orders" }); return; } }
    return clients.openWindow("/admin.html");
  }));
});
