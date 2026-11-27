import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { resolve } from 'node:path';

// One build produces the Worker and the admin console (served from /admin by the Worker).
export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: { admin: resolve(__dirname, 'admin/index.html') },
        },
      },
    },
  },
});
