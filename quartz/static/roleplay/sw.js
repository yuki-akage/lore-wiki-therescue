/*
 * The Rescue PWA service worker — STATIC APP SHELL ONLY.
 *
 * Deliberately narrow: only same-origin GET requests for static files are
 * cached. Every cross-origin request (Supabase REST/Auth) is left completely
 * untouched, and same-origin /rest/ or /auth/ paths are never intercepted.
 * No private post, profile or token response can end up in CacheStorage.
 */
// v20 makes restoration administrator-only (migration 0013): the suspended
// member screen has no self-return control and explains the admin-only policy;
// admin-led inactivity is shown as «Система». v19 added game-zone management,
// FlashForward / Episode stories, close/reopen zones; closed zones are read-only.
// v18 added writing in game zones (roots, replies, drafts, idempotent retry);
// v17 the archive/directory UI; v16 atlas links; v15 photos; v14 moderation.
const CACHE = 'the-rescue-shell-v20';

const SHELL = [
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './css/fonts.css',
  './js/theme-init.js',
  './js/config.js',
  './js/utils.js',
  './js/model.js',
  './js/errors.js',
  './js/auth.js',
  './js/api.js',
  './js/dom.js',
  './js/app.js',
  './assets/fonts/oswald-normal-cyrillic.woff2',
  './assets/fonts/oswald-normal-latin.woff2',
  './assets/fonts/source-sans-3-normal-cyrillic.woff2',
  './assets/fonts/source-sans-3-normal-latin.woff2',
  './assets/fonts/source-sans-3-italic-cyrillic.woff2',
  './assets/fonts/source-sans-3-italic-latin.woff2',
  './assets/brand/rose-symbol.svg',
  './assets/brand/rose-mark.png',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
  './assets/icons/apple-touch-icon-180.png',
  './assets/icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function isPrivateApiPath(pathname) {
  return /^\/(rest|auth|realtime|storage|functions)\/v\d+\//.test(pathname) || /\/(rest|auth)\/v\d+\//.test(pathname);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  // API/back-end traffic is always live: never intercepted, never cached.
  if (url.origin !== self.location.origin) return;
  if (isPrivateApiPath(url.pathname)) return;

  if (request.mode === 'navigate') {
    // Only the roleplay app shell belongs in the cache. Other pages in scope
    // (notably ./map/ — the interactive atlas) must never overwrite the shell
    // or be replaced by it when offline: let the browser handle them normally.
    const scopePath = new URL(self.registration.scope).pathname;
    const isShell = url.pathname === scopePath || url.pathname === scopePath + 'index.html';
    if (!isShell) return;
    // Network-first for the HTML shell so deploys are picked up; cached shell offline.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put('./index.html', copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => (await caches.match('./index.html')) || Response.error()),
    );
    return;
  }

  // Static same-origin assets: cache-first with background fill-on-miss.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      });
    }),
  );
});
