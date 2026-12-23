import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 15000,
    include: ['backend/tests/**/*.test.js', 'tests/**/*.test.js'],
  },
});
