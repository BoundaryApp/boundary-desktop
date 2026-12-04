import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';
import { circlesNetworkExternals } from './build/externals';

// The Circles network utilityProcess (ADR 0032 §1), bundled to .vite/build/circlesNetwork.js
// next to the main bundle. Its externals are in build/externals.ts.
export default defineConfig({
  plugins: [],
  define: {
    __BOUNDARY_APP_NAME__: JSON.stringify(process.env.BOUNDARY_APP_NAME ?? ''),
    __BOUNDARY_INSTANCE__: JSON.stringify(process.env.BOUNDARY_INSTANCE ?? ''),
  },
  resolve: {
    conditions: ['node'],
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    lib: {
      entry: 'packages/circles/src/main/networkProcess.ts',
      formats: ['es'],
      fileName: 'circlesNetwork',
    },
    rolldownOptions: {
      // ESM bundle: lets CommonJS dependencies require Node built-ins (see vite.main.config.ts).
      platform: 'node',
      external: ['electron', ...circlesNetworkExternals, ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    },
  },
});
