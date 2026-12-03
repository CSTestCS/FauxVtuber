import { defineConfig } from 'vite';

// Tauri expects a fixed port in dev and a relative build.
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: 'es2022', outDir: 'build', chunkSizeWarningLimit: 2000 },
});
