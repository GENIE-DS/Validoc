import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = process.env.API_URL ?? 'http://localhost:3001';
const proxy = Object.fromEntries(
  ['/documents', '/values', '/versions', '/runs', '/meta', '/health'].map((p) => [p, { target: api, changeOrigin: true }]),
);

export default defineConfig({ plugins: [react()], server: { port: 5173, proxy } });
