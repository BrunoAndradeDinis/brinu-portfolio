import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: 'server/contact/main.ts',
    outDir: 'dist-contact',
    rollupOptions: { output: { entryFileNames: 'contact.mjs' } },
  },
});
