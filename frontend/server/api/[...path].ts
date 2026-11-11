// Proxies every /api/** request to the Express API so the browser only ever talks to one origin
// (no CORS, and the httpOnly refresh-token cookie stays first-party).
export default defineEventHandler((event) => {
  const { apiBase } = useRuntimeConfig(event);
  const url = getRequestURL(event);
  return proxyRequest(event, `${apiBase}${url.pathname}${url.search}`);
});
