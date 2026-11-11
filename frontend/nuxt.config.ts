// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  // Authenticated dashboard: render on the client; Nitro still serves the app and proxies /api.
  ssr: false,
  devtools: { enabled: false },
  css: ['leaflet/dist/leaflet.css', '~/assets/css/main.css'],
  runtimeConfig: {
    // Where the Nuxt server proxies /api/** to. Override with NUXT_API_BASE.
    apiBase: 'http://localhost:4000',
  },
  app: {
    head: {
      title: 'EMS · Network Monitor',
      htmlAttrs: { lang: 'en' },
      meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap',
        },
      ],
    },
  },
  typescript: { strict: true },
});
