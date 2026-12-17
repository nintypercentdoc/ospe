/* Service worker for the Derma Visual Quiz site.
 *
 * What it does:
 *   - keeps the app shell (index.html, this page's own files, the icons) so the
 *     site opens with no connection;
 *   - keeps one copy of the question bank (questions.json) so the quiz still
 *     has questions offline;
 *   - NEVER answers with that copy while the network is reachable. The bank is
 *     fetched from the network on every load, and the stored copy is only a
 *     fallback when the request actually fails. If the server answers with an
 *     error (404 and so on) that error goes to the page, never the stored bank.
 *   - leaves everything on another origin alone (Firebase, the PDF.js CDN), so
 *     sign-in, sync and the leaderboard behave exactly as before.
 *
 * Bump VERSION when the shell files change; old caches are dropped on activate.
 */
const VERSION = "v1";
const SHELL_CACHE = "ospe-shell-" + VERSION;
const BANK_CACHE = "ospe-bank-" + VERSION;
const MEDIA_CACHE = "ospe-media-" + VERSION;
const CURRENT_CACHES = [SHELL_CACHE, BANK_CACHE, MEDIA_CACHE];

const SHELL_FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./pwa.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-192.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon-180.png",
  "./icons/favicon-32.png"
];
const BANK_URL = "./questions.json";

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
