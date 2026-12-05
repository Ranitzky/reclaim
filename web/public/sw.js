self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.mode !== "navigate" || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(fetch(request).catch(() => {
    const german = request.headers.get("Accept-Language")?.startsWith("de");
    const language = german ? "de" : "en";
    const message = german ? "Reclaim ist gerade nicht erreichbar." : "Reclaim is currently unreachable.";
    const retry = german ? "Erneut versuchen" : "Retry";
    return new Response(`<!doctype html><html lang="${language}"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>reclaim</title></head><body><main><h1>${message}</h1><a href="/">${retry}</a></main></body></html>`, {
      status: 503,
      headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"},
    });
  }));
});
