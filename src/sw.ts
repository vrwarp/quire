/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
};

const TIER2_CACHE = 'quire-tier2-assets-v1';
const SHARE_STAGING_CACHE = 'quire-share-staging-v1';

// The pdf-lib + fontkit export chunks (~2.3 MB) are Tier-2: a first install must not pull them in
// next to the app shell. Unknown chunk names simply stay in the Tier-1 precache.
const EXPORT_CHUNK_RE = /\/(?:exportEngine|export\.worker|pdfVectorBuilder)-[^/]+\.js$/;

const precacheEntries: Array<PrecacheEntry | string> = [];
const exportChunkUrls: string[] = [];
for (const entry of self.__WB_MANIFEST) {
  const href = new URL(typeof entry === 'string' ? entry : entry.url, self.location.href).href;
  if (EXPORT_CHUNK_RE.test(href)) exportChunkUrls.push(href);
  else precacheEntries.push(entry);
}

// Tier-1 eager precache (App Shell, InkWorker, StorageWorker, sqlite3.wasm, icons)
cleanupOutdatedCaches();
// Query strings carry no meaning for static shell files. Without this, `/?shared=1` misses the
// precache and falls through to the runtime cache, which serves an index.html from an older
// release whose hashed chunks no longer exist (blank screen) or nothing at all when offline.
precacheAndRoute(precacheEntries, { ignoreURLParametersMatching: [/./] });
clientsClaim();

// Tier-2 downloads in progress. The warm-up and the PDF workers can ask for the same 4.6 MB file at
// once; late callers wait for the first download and then read it from the cache.
const tier2InFlight = new Map<string, Promise<unknown>>();

function trackTier2(href: string, download: Promise<unknown>): void {
  const settled = download
    .catch(() => undefined)
    .then(() => {
      if (tier2InFlight.get(href) === settled) tier2InFlight.delete(href);
    });
  tier2InFlight.set(href, settled);
}

function cacheTier2(href: string): Promise<void> {
  const inFlight = tier2InFlight.get(href);
  const download = (async () => {
    await inFlight;
    const cache = await caches.open(TIER2_CACHE);
    if (await cache.match(href)) return;
    const resp = await fetch(href);
    if (!resp.ok) throw new Error(`Tier-2 fetch failed (${resp.status}): ${href}`);
    await cache.put(href, resp);
  })();
  trackTier2(href, download);
  return download;
}

// Hashed Tier-2 files of earlier releases (up to 7 MB each time) are never requested again. A pending
// update shares this cache, so leave it alone until that update has taken over.
async function pruneTier2(wanted: Set<string>): Promise<void> {
  const cache = await caches.open(TIER2_CACHE);
  const keys = await cache.keys();
  // Checked after listing: an update that starts installing later cannot have its files in `keys`.
  if (self.registration.installing || self.registration.waiting) return;
  for (const req of keys) {
    if (!wanted.has(req.url)) await cache.delete(req);
  }
}

// An update may be applied right before going offline, so it only installs once its export chunks
// are cached too (content-hashed: unchanged chunks are not downloaded again).
self.addEventListener('install', (event) => {
  if (!self.registration.active) return;
  event.waitUntil(Promise.all(exportChunkUrls.map(cacheTier2)));
});

// Tier-2 runtime cache for PDFium-WASM, export chunks and Unicode export fonts (warmed in requestIdleCallback)
const tier2Strategy = new CacheFirst({ cacheName: TIER2_CACHE });
registerRoute(
  ({ url }) =>
    url.origin === self.location.origin &&
    (url.pathname.endsWith('.wasm') ||
      url.pathname.includes('/fonts/') ||
      exportChunkUrls.includes(url.href)),
  async (options) => {
    const href = options.url.href;
    // Loop: several requests can be waiting, and the first to resume may have started a new download.
    let pending: Promise<unknown> | undefined;
    while ((pending = tier2InFlight.get(href))) await pending;
    const [response, done] = tier2Strategy.handleAll(options);
    trackTier2(href, done);
    return response;
  }
);

// Same-origin assets fallback (stale-while-revalidate)
registerRoute(
  ({ request, url }) =>
    request.method === 'GET' && url.origin === self.location.origin && !url.searchParams.has('share-target'),
  new StaleWhileRevalidate({ cacheName: 'quire-runtime-v1' })
);

// Intercept POST ?share-target=1 on static hosts (GitHub Pages) -> stage file & redirect
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (
    request.method === 'POST' &&
    url.origin === self.location.origin &&
    url.searchParams.get('share-target') === '1'
  ) {
    event.respondWith(
      (async () => {
        let outcome = '1';
        try {
          const formData = await request.formData();
          const files = formData.getAll('file').filter((f): f is File => f instanceof File);
          const cache = await caches.open(SHARE_STAGING_CACHE);
          for (const file of files) {
            // Unique key per file: a multi-file share, or a second share made before the app
            // imported the first, must not overwrite an earlier file.
            const stagedUrl = new URL(
              `./__shared_file__-${crypto.randomUUID()}`,
              self.registration.scope
            ).href;
            const headers = new Headers({
              'Content-Type': file.type || 'application/octet-stream',
              'X-Quire-File-Name': encodeURIComponent(file.name || 'shared-file'),
            });
            // Pass the File itself: reading a large PDF into an ArrayBuffer first copies it all into memory.
            await cache.put(stagedUrl, new Response(file, { headers }));
          }
        } catch {
          // Unreadable upload or storage quota: tell the app so it can tell the user
          outcome = 'failed';
        }
        return Response.redirect(new URL(`./?shared=${outcome}`, self.registration.scope).href, 303);
      })()
    );
  }
});

// Safe update lifecycle + Tier-2 idle asset warm-up
self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; urls?: string[] } | null;
  if (!data?.type) return;

  if (data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
    return;
  }

  if (data.type === 'WARM_TIER2' && Array.isArray(data.urls)) {
    event.waitUntil(
      (async () => {
        let complete = true;
        const wanted = new Set([...exportChunkUrls, ...data.urls!]);
        for (const u of wanted) {
          try {
            await cacheTier2(u);
          } catch {
            complete = false;
            // Retry next online session
          }
        }
        if (complete) await pruneTier2(wanted);
      })()
    );
  }
});
