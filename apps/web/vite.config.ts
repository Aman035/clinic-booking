import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * We write plain React, but production builds swap in Preact's compatible runtime. It cuts the
 * JavaScript a patient downloads from ~73 KB to ~15 KB gzipped, which matters on a cheap phone
 * on 3G. Dev keeps real React for its tooling. Set VITE_REAL_REACT=true to build with React.
 *
 * VITE_BASE is the path the app is served from, e.g. "/clinic-booking/" on GitHub Pages.
 */
export default defineConfig(({ command }) => {
  const usePreact = command === 'build' && process.env.VITE_REAL_REACT !== 'true';
  return {
    base: process.env.VITE_BASE ?? '/',
    plugins: [react()],
    resolve: usePreact
      ? {
          alias: [
            { find: /^react-dom\/client$/, replacement: 'preact/compat/client' },
            { find: /^react-dom$/, replacement: 'preact/compat' },
            { find: /^react\/jsx-runtime$/, replacement: 'preact/jsx-runtime' },
            { find: /^react$/, replacement: 'preact/compat' },
          ],
        }
      : {},
    build: { target: 'es2020', sourcemap: false },
    server: { port: 5173 },
  };
});
