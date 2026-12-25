/* Service worker for the Derma Visual Quiz site.
 *
 * What it does:
 *   - keeps the app shell (index.html, this page's own files, the icons) so the
 *     site opens with no connection;
 *   - keeps a copy of the bank file while one exists in the repo; there is
 *     none right now, so nothing is cached and the bank comes from the cloud;
 *   - NEVER answers with that copy while the network is reachable. The bank is
 *     fetched from the network on every load, and the stored copy is only a
 *     fallback when the request actually fails. If the server answers with an
 *     error (404 and so on) that error goes to the page, never the stored bank.
 *   - leaves everything on another origin alone (Firebase, the PDF.js CDN), so
 *     sign-in, sync and the leaderboard behave exactly as before.
 *
 * Bump VERSION when the shell files change; old caches are dropped on activate.
 */
const VERSION = "v44";
const SHELL_CACHE = "ospe-shell-" + VERSION;
const BANK_CACHE = "ospe-bank-" + VERSION;
const MEDIA_CACHE = "ospe-media-" + VERSION;
const CURRENT_CACHES = [SHELL_CACHE, BANK_CACHE, MEDIA_CACHE];

const SHELL_FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./pwa.js",
  "./icons/app-192.png",
  "./icons/app-512.png",
  "./icons/app-maskable-192.png",
  "./icons/app-maskable-512.png",
  /* the old file names are kept as copies of the new art: a device still
     running an older worker asks for these and must not get a 404 */
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-192.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon-180.png",
  "./icons/favicon-32.png",
  "./icons/badge-96.png"
];
const BANK_URL = "./questions.json";

/* Delivery and open receipts go straight to Firestore from here, so the owner's
   status table shows what actually reached a device and what was tapped. The
   writes are tiny: one document per (message, device). */
const FS_PROJECT = "nms-derma-quiz";
const FS_API_KEY = "AIzaSyAHMZFF4bvfkQ81UjHmivWdIQK9POc_3aY";
const FS_DEFAULT_APP = "derma-visual-quiz-v1";
const FS_IDB_NAME = "ospe_push_fs";
const FS_IDB_STORE = "auth";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL_FILES.map(async (url) => {
      try {
        await shell.add(new Request(url, { cache: "reload" }));
      } catch (err) {
        /* one missing file must not abort the whole install */
      }
    }));
    /* Seed the offline copy of the bank now, so the first offline open works
       even before the page itself has fetched it. */
    try {
      const bank = await caches.open(BANK_CACHE);
      const res = await fetch(BANK_URL, { cache: "no-store" });
      if (res && res.ok) await bank.put(BANK_URL, res);
    } catch (err) {
      /* offline at install time: the page's own fetch fills this later */
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => (
      key.startsWith("ospe-") && !CURRENT_CACHES.includes(key) ? caches.delete(key) : Promise.resolve()
    )));
    await self.clients.claim();
    /* A page that is already open keeps running the previous shell, and the
       previous shell holds the bank it pulled before. Hand every open window
       the new shell once, so an emptied bank reaches it without waiting for a
       manual reload. The page saves a live attempt before it unloads, so a
       sitting in progress comes back where it was. */
    try {
      const windows = await self.clients.matchAll({ type: "window" });
      /* Fired, never awaited: a navigation asked for inside activate would wait
         for a page load this worker has to answer itself, and the two wait on
         each other. Let activation finish first, then the windows reload. */
      windows.forEach((client) => {
        try {
          client.navigate(client.url);
        } catch (err) {
          /* a client that cannot be navigated keeps its page */
        }
      });
    } catch (err) {
      /* no window clients: nothing to hand over */
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch (err) {
    return;
  }
  /* Other origins (Firebase, gstatic, cdnjs) are not touched. */
  if (url.origin !== self.location.origin) return;

  /* The question bank: network first, cached copy only when the network fails. */
  if (url.pathname.endsWith("/questions.json")) {
    event.respondWith(networkFirstBank(req));
    return;
  }

  /* Page loads: network first, cached shell only when the network fails. */
  if (req.mode === "navigate") {
    event.respondWith(networkFirstShell(req));
    return;
  }

  /* Same-origin files (icons, question images, pwa.js, manifest): serve the
     stored copy at once and refresh it in the background. */
  event.respondWith(staleWhileRevalidate(req));
});

async function networkFirstBank(req) {
  const cache = await caches.open(BANK_CACHE);
  let fresh = null;
  try {
    fresh = await fetch(req, { cache: "no-store" });
  } catch (err) {
    fresh = null;
  }
  if (fresh && fresh.ok) {
    try {
      await cache.put(BANK_URL, fresh.clone());
    } catch (err) {
      /* a failed cache write must not break the response */
    }
    return fresh;
  }
  /* The network answered, but with an error: pass that through as it is.
     Never substitute the stored bank while the site is online. */
  if (fresh) return fresh;

  const cached = await cache.match(BANK_URL);
  if (cached) return cached;

  return new Response(JSON.stringify({ lectures: [], offline: true }), {
    status: 503,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

async function networkFirstShell(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      try {
        await cache.put(req, fresh.clone());
        await cache.put("./index.html", fresh.clone());
      } catch (err) {
        /* ignore quota / cache errors */
      }
    }
    return fresh;
  } catch (err) {
    const cached = (await cache.match(req))
      || (await cache.match("./index.html"))
      || (await cache.match("./"));
    if (cached) return cached;
    return new Response(
      "<!doctype html><html lang=\"ar\" dir=\"rtl\"><meta charset=\"utf-8\">" +
      "<title>مفيش اتصال</title><body style=\"background:#000;color:#f5f5f7;font-family:system-ui;padding:24px\">" +
      "<h1 style=\"font-size:1.2rem\">مفيش اتصال بالإنترنت</h1>" +
      "<p>افتح الموقع مرة واحدة وانت متصل عشان يتحفظ على جهازك.</p></body></html>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(req);
  const network = fetch(req).then((res) => {
    if (res && res.ok) {
      cache.put(req, res.clone()).catch(() => {});
    }
    return res;
  }).catch(() => null);
  if (cached) return cached;
  const fresh = await network;
  if (fresh) return fresh;
  return new Response("", { status: 504, statusText: "Offline" });
}

/* ---------- web push ---------- */
/* A message from the owner's sender. The payload is JSON: {title, body, url}. */
function fsIdbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FS_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FS_IDB_STORE)) db.createObjectStore(FS_IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function fsIdbGet(key) {
  try {
    const db = await fsIdbOpen();
    return await new Promise((resolve) => {
      const tx = db.transaction(FS_IDB_STORE, "readonly");
      const rq = tx.objectStore(FS_IDB_STORE).get(key);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => resolve(null);
    });
  } catch (err) {
    return null;
  }
}

async function fsIdbSet(key, value) {
  try {
    const db = await fsIdbOpen();
    await new Promise((resolve) => {
      const tx = db.transaction(FS_IDB_STORE, "readwrite");
      tx.objectStore(FS_IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch (err) {}
}

/* One anonymous identity for this browser, reused across pushes. */
async function firestoreToken() {
  const cached = await fsIdbGet("auth");
  try {
    if (cached && cached.refreshToken) {
      const res = await fetch("https://securetoken.googleapis.com/v1/token?key=" + FS_API_KEY, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(cached.refreshToken)
      });
      if (res.ok) {
        const data = await res.json();
        const refreshToken = data.refresh_token || cached.refreshToken;
        await fsIdbSet("auth", { refreshToken });
        return data.id_token;
      }
    }
    const res = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + FS_API_KEY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ returnSecureToken: true })
    });
    if (!res.ok) return null;
    const data = await res.json();
    await fsIdbSet("auth", { refreshToken: data.refreshToken });
    return data.idToken;
  } catch (err) {
    return null;
  }
}

async function fsPatchEvent(appId, eventId, fields) {
  const token = await firestoreToken();
  if (!token) return false;
  const mask = Object.keys(fields).map((key) => "updateMask.fieldPaths=" + key).join("&");
  const url = "https://firestore.googleapis.com/v1/projects/" + FS_PROJECT + "/databases/(default)/documents/artifacts/" +
    (appId || FS_DEFAULT_APP) + "/public/data/pushEvents/" + encodeURIComponent(eventId) + "?" + mask;
  try {
    const res = await fetch(url, {
      method: "PATCH",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: fields })
    });
    return res.ok;
  } catch (err) {
    return false;
  }
}

function recordEvent(payload, kind) {
  const msgId = payload && payload.msgId;
  const subId = payload && payload.subId;
  if (!msgId || !subId) return Promise.resolve(false);
  const fields = {
    msgId: { stringValue: String(msgId) },
    subId: { stringValue: String(subId) },
    nameKey: { stringValue: String((payload && payload.nameKey) || "") },
    name: { stringValue: String((payload && payload.name) || "") }
  };
  if (kind === "delivered") fields.deliveredAt = { integerValue: String(Date.now()) };
  if (kind === "opened") fields.openedAt = { integerValue: String(Date.now()) };
  return fsPatchEvent(payload.app, String(msgId) + "__" + String(subId), fields);
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (err) {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = (payload && payload.title) || "كويز الجلدية";
  const body = (payload && payload.body) || "";
  /* Absolute URLs built from the registration scope: a relative path here is
     resolved against the worker's own URL, and a push shown from a different
     base (or an installed app with a different scope) then points at nothing
     and the phone draws a placeholder instead of our icon. */
  const scope = self.registration.scope;
  const iconUrl = new URL("icons/app-192.png", scope).href;
  const badgeUrl = new URL("icons/badge-96.png", scope).href;
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body: body,
      icon: iconUrl,
      badge: badgeUrl,
      dir: "rtl",
      lang: "ar",
      /* one tag per message: with a shared tag each new notification replaces
         the previous one, so two messages sent together left only the newest.
         A unique tag keeps them side by side, and the fallback keeps it unique
         even when a payload carries no id. */
      tag: "ospe-" + ((payload && payload.msgId) ? String(payload.msgId) : "n" + Date.now()),
      renotify: true,
      data: {
        url: (payload && payload.url) || "./",
        msgId: (payload && payload.msgId) || "",
        subId: (payload && payload.subId) || "",
        nameKey: (payload && payload.nameKey) || "",
        name: (payload && payload.name) || "",
        app: (payload && payload.app) || ""
      }
    }),
    recordEvent(payload, "delivered")
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = data.url || "./";
  if (data.msgId && data.subId) recordEvent(data, "opened");
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        try {
          await client.focus();
          return;
        } catch (err) {}
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
