import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, PROJECT_ROOT, 'VITE_');
  const apiUrl = (process.env.VITE_API_URL !== undefined ? process.env.VITE_API_URL : env.VITE_API_URL || '').trim();

  // Fail Vercel builds loudly if VITE_API_URL is missing.
  if (command === 'build' && process.env.VERCEL && !apiUrl) {
    throw new Error(
      'VITE_API_URL is required for Vercel builds. Set it in your Vercel project environment variables (e.g. https://your-backend.onrender.com).'
    );
  }

  return {
    envDir: PROJECT_ROOT,
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      strictPort: true,
    },
  };
});
