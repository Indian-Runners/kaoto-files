// Build de la page "Kaoto + selecteur de worker" pour NYX.
// Meme chaine que le webview de Kaoto (plugin react, defines de build), entree propre.
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { getBuildInfoDefines } from '../../scripts/build-info.mjs';

const buildInfoDefines = await getBuildInfoDefines();

export default defineConfig({
  // servi sous /kaoto/files/ : les assets doivent pointer la, sinon le navigateur les demande
  // a la racine du site (le SPA Kaoto y repond, mais pas notre build).
  base: '/kaoto/files/',
  plugins: [react()],
  define: buildInfoDefines,
  resolve: {
    conditions: ['@kaoto/source'],
    // meme alias que vite.config.mjs du paquet : les .scss de PatternFly sont importes en `~`
    alias: [{ find: /^~/, replacement: '' }],
  },
  css: {
    preprocessorOptions: {
      scss: { silenceDeprecations: ['if-function'] },
    },
  },
  build: {
    outDir: 'dist-nyxhost',
    emptyOutDir: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: 'nyx-host.html',
      output: {
        entryFileNames: 'NyxKaoto.js',
        chunkFileNames: '[name].bundle.js',
        assetFileNames: (assetInfo) =>
          assetInfo.name?.endsWith('.css') ? 'NyxKaoto.css' : '[name][extname]',
      },
    },
  },
});
