import { defineConfig } from 'vitest/config';

/* The test files share one test schema (.env.test, DB_SCHEMA), so they run one after the other; each resets it. */
export default defineConfig({
  test: {
    environment: 'node',
    /* Subscriptions on, as most tests exercise plans; tests/subscriptions-off.test.ts switches them off. */
    env: { NODE_ENV: 'test', SUBSCRIPTIONS_ENABLED: 'true' },
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/helpers/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
