// 果沐預約管理 PWA service worker：只處理後台，官網與 API 不攔截快取
const CACHE = "guomu-admin-v3";
const ASSETS = ["/admin.html", "/admin-manifest.json", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  const isAdmin = url.pathname === "/admin.html" || url.pathname === "/admin" || url.pathname === "/admin-manifest.json" || url.pathname.startsWith("/icons/");
  if (!isAdmin || e.request.method !== "GET") return; // 官網、/api/ 全部直通網路，資料即時
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request).then(m => m || caches.match("/admin.html"))));
});

// APP 推播：後台關閉時伺服器推播新訂單，點通知開後台訂單頁
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : "" }; }
  const title = d.title || "新預約進來了｜預約管理";
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || "有新的客人預約，點開查看。",
    icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
    tag: d.tag || "guomu-order", renotify: true,
    vibrate: [200, 100, 200],
    data: { url: d.url || "/admin.html", orderId: d.orderId || "" }
  }).then(() => { if (navigator.setAppBadge) return navigator.setAppBadge(1).catch(() => {}); }));
});
self.addEventListener("pushsubscriptionchange", e => {
  // 訂閱被瀏覽器換掉時，通知已開著的後台重新訂閱同步到伺服器
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list =>
    list.forEach(c => c.postMessage({ type: "push-resubscribe" }))));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.includes("/admin")) { c.focus(); c.postMessage({ type: "open-orders" }); return; } }
    return clients.openWindow((e.notification.data&&e.notification.data.url)||"/admin.html");
  }));
});
