import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { resolve } from 'node:path';

// One build produces the Worker and the admin console (served from /admin by the Worker).
// PODKIT_CONFIG picks a per-show Wrangler config (e.g. wrangler.myshow.jsonc); default wrangler.jsonc.
const configPath = process.env.PODKIT_CONFIG || 'wrangler.jsonc';

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare({ configPath })],
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: { admin: resolve(import.meta.dirname, 'admin/index.html') },
        },
      },
    },
  },
});
