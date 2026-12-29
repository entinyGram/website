import { defineConfig, sessionDrivers } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';

// https://astro.build/config
export default defineConfig({
    output: 'server',
    trailingSlash: 'ignore',
    redirects: {
        '/entinygram': '/',
        '/entinyGram': '/',
        '/entinygram/:path*': '/:path*',
    },
    // the site has no sessions; without a driver the adapter asks for a KV namespace
    session: { driver: sessionDrivers.lruCache() },
    adapter: cloudflare({ imageService: 'passthrough' }),
    vite: {
    define: { 'import.meta.env.PUBLIC_SITE_URL': JSON.stringify('https://entinygram.exp.dog'), __BUILD_ID__: JSON.stringify(Date.now().toString(36)) },
        plugins: [tailwindcss()],
    },
});
