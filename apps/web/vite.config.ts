import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

// Build only: no dotenv discovery, dev server, private configs or runtime providers.
export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: false,
  cacheDir: 'node_modules/.vite-staff',
  publicDir: false,
  resolve: {
    alias: [
      {
        find: '@practicehub/platform',
        replacement: fileURLToPath(
          new URL('../../packages/platform/src/index.ts', import.meta.url),
        ),
      },
      {
        find: '@practicehub/contracts',
        replacement: fileURLToPath(
          new URL('../../packages/contracts/src/index.ts', import.meta.url),
        ),
      },
      {
        find: /^@practicehub\/([a-z-]+)$/,
        replacement: fileURLToPath(new URL('../../modules/', import.meta.url)) + '$1/src/index.ts',
      },
    ],
  },
  ssr: { noExternal: /^@practicehub\// },
  build:
    mode === 'staff-server'
      ? {
          ssr: true,
          outDir: '../server/dist',
          emptyOutDir: false,
          rolldownOptions: {
            input: {
              index: fileURLToPath(new URL('../server/src/index.ts', import.meta.url)),
              'staff-main': fileURLToPath(new URL('../server/src/staff-main.ts', import.meta.url)),
            },
            output: { entryFileNames: '[name].js' },
          },
        }
      : {
          outDir: 'dist',
          emptyOutDir: false,
          // Two pages: the staff workspace and the activation administrator's matrix.
          rolldownOptions: {
            input: {
              index: fileURLToPath(new URL('./index.html', import.meta.url)),
              'activation-admin': fileURLToPath(
                new URL('./activation-admin.html', import.meta.url),
              ),
            },
          },
        },
}));
