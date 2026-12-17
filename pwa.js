/* Installable-app support for the Derma Visual Quiz site.
 *
 * Two jobs:
 *   1. register the service worker (sw.js) that keeps the shell and the
 *      question bank for offline use;
 *   2. put an install button in the page's top bar. On Chrome, Edge and
 *      Android it uses the browser's own install prompt; on iPhone and iPad,
 *      which never offer that prompt, it opens a short "add to home screen"
 *      explanation instead. The button is removed once the site is running as
 *      an installed app.
 *
 * Nothing here touches the quiz, the bank, the saved data or the layout: the
 * button reuses the site's own top-bar button class, and it is mounted into the
 * top bar that the app draws after each render.
 */
(function () {
  "use strict";

  const INSTALL_BTN_ID = "pwa-install-btn";
  const IOS_HINT_ID = "pwa-ios-hint";
  const STANDALONE_QUERIES = [
    "(display-mode: standalone)",
    "(display-mode: fullscreen)",
    "(display-mode: minimal-ui)"
  ];

  let deferredPrompt = null; /* the browser's install event, when it offers one */
  let promptUsed = false;    /* that event can only be used once */
  let installed = false;     /* set when the browser reports the app installed */

  /* ---------- state ---------- */

  function matchesStandalone() {
    if (installed) return true;
    if (navigator.standalone === true) return true; /* iOS home-screen web app */
    return STANDALONE_QUERIES.some(function (query) {
      try {
        return window.matchMedia(query).matches;
      } catch (err) {
        return false;
      }
    });
  }

  function isIosDevice() {
    const ua = navigator.userAgent || "";
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    /* iPadOS 13 and later report themselves as a Mac */
    return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  }

  function canPrompt() {
    return Boolean(deferredPrompt) && !promptUsed;
  }

  function shouldShow() {
    if (matchesStandalone()) return false;
    if (canPrompt()) return true;
    if (isIosDevice()) return true; /* iOS never fires beforeinstallprompt */
    return false;
  }

  /* ---------- the button ---------- */

  function buildButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = INSTALL_BTN_ID;
    btn.className = "tb tb-accent";
    btn.title = canPrompt()
      ? "ثبّت الموقع كتطبيق على جهازك"
      : "إضافة الموقع للشاشة الرئيسية";
    btn.innerHTML = '<span class="tb-ic">\u2B07\uFE0F</span><span class="tb-label">تثبيت</span>';
    btn.addEventListener("click", onInstallClick);
    return btn;
  }

  async function onInstallClick() {
    if (canPrompt()) {
      const ev = deferredPrompt;
      deferredPrompt = null;
      promptUsed = true;
      try {
        await ev.prompt();
        await ev.userChoice;
      } catch (err) {
        /* the browser may refuse the prompt; the appinstalled event decides */
      }
      sync();
      return;
    }
    showIosHint();
  }

  /* Mount into the top bar of whatever screen the app is showing. */
  function sync() {
    const end = document.querySelector("#app .topbar .topbar-end");
    const existing = document.getElementById(INSTALL_BTN_ID);
    if (!end || !shouldShow()) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.parentElement === end) return;
    if (existing) existing.remove();
    end.insertBefore(buildButton(), end.firstChild);
  }

  /* ---------- the iPhone / iPad explanation ---------- */

  function closeIosHint() {
    const open = document.getElementById(IOS_HINT_ID);
    if (open) open.remove();
  }

  function showIosHint() {
    if (document.getElementById(IOS_HINT_ID)) return;
    const wrap = document.createElement("div");
    wrap.id = IOS_HINT_ID;
    wrap.className = "modal-backdrop";
    wrap.innerHTML = [
      '<div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="pwa-ios-title">',
      '<h2 id="pwa-ios-title" style="margin:0;font-size:1.05rem">ثبّت الموقع على شاشة جهازك</h2>',
      '<div class="small muted" style="line-height:2">',
      "<div>١. افتح الموقع من <strong>سفاري</strong> على الآيفون أو الآيباد.</div>",
      "<div>٢. اضغط زر <strong>المشاركة</strong> (المربع اللي فوقه سهم) في شريط المتصفح.</div>",
      "<div>٣. اختار <strong>«إضافة إلى الشاشة الرئيسية»</strong> وبعدها <strong>«إضافة»</strong>.</div>",
      '<div style="margin-top:8px">بعد كده هتلاقي أيقونة الموقع مع تطبيقاتك، وهتفتح على طول من غير شريط المتصفح، وشغالة كمان من غير إنترنت.</div>',
      "</div>",
      '<button class="btn btn-primary" type="button" id="pwa-ios-close">تمام</button>',
      "</div>"
    ].join("");
    document.body.appendChild(wrap);
    wrap.addEventListener("click", function (event) {
      if (event.target === wrap) closeIosHint();
    });
    const closeBtn = wrap.querySelector("#pwa-ios-close");
    if (closeBtn) closeBtn.addEventListener("click", closeIosHint);
  }

  /* ---------- browser chrome colour follows the site theme ---------- */

  function syncThemeColor() {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    let bg = "";
    try {
      bg = (window.getComputedStyle(document.documentElement).getPropertyValue("--bg") || "").trim();
    } catch (err) {
      bg = "";
    }
    meta.setAttribute("content", bg || "#000000");
  }

  /* ---------- wiring ---------- */

  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    deferredPrompt = event;
    promptUsed = false;
    sync();
  });

  window.addEventListener("appinstalled", function () {
    installed = true;
    deferredPrompt = null;
    closeIosHint();
    sync();
  });

  if (window.matchMedia) {
    STANDALONE_QUERIES.forEach(function (query) {
      try {
        const mq = window.matchMedia(query);
        if (mq.addEventListener) mq.addEventListener("change", sync);
      } catch (err) {
        /* older Safari has only addListener; the next render syncs anyway */
      }
    });
  }

  if (window.MutationObserver) {
    new MutationObserver(syncThemeColor).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"]
    });
  }

  /* The app redraws its screens itself, so it calls this after each render. */
  window.__pwaSync = sync;
  /* the notification row uses the same "add to home screen" explanation */
  window.__pwaShowIosHint = showIosHint;
  window.__pwaState = function () {
    return {
      installed: matchesStandalone(),
      canPrompt: canPrompt(),
      ios: isIosDevice(),
      button: Boolean(document.getElementById(INSTALL_BTN_ID))
    };
  };

  function start() {
    syncThemeColor();
    sync();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(function () {
        /* no offline copy then; the site still works as before */
      });
    });
  }
})();
