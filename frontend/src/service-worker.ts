/// <reference types="@sveltejs/kit" />
/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;

// Self-destructing Service Worker to programmatically clear old PWA caches and unregister
self.addEventListener('install', (event: ExtendableEvent) => {
    event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event: ExtendableEvent) => {
    event.waitUntil(
        (async () => {
            try {
                const keys = await caches.keys();
                await Promise.all(keys.filter((key) => key === 'voiddrop' || key.startsWith('voiddrop-'))
                    .map((key) => caches.delete(key)));
            } finally {
                await self.registration.unregister();
            }
        })()
    );
});
