import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    testTimeout: 15000,
    include: [
      'backend/tests/**/*.test.js',
      'tests/**/*.test.js',
      'web/tests/**/*.test.jsx',
    ],
  },
});
