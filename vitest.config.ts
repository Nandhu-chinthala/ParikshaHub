import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Tests import the shared package from source so no build step is needed before `npm test`.
export default defineConfig({
  resolve: {
    alias: Object.fromEntries(['shared', 'domain', 'event-contracts', 'platform', 'database'].map((p) => [`@parikshahub/${p}`, path.resolve(__dirname, `packages/${p}/src/index.ts`)])),
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'simulators/*/test/**/*.test.ts', 'tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
