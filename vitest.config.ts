import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { resolve } from 'node:path';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(resolve(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        main: './src/worker/index.ts',
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, SECRET_KEY: 'test-secret-key-0123456789abcdef0123456789abcdef', RIFFOLOGY_VAULT: 'true' },
        },
      }),
    ],
    // The package's ES module wrapper reads a default export that the test runner doesn't provide.
    resolve: { alias: { obscenity: resolve(import.meta.dirname, 'node_modules/obscenity/dist/index.js') } },
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
