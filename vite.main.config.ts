import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';
import { mainExternals } from './build/externals';

// https://vitejs.dev/config
export default defineConfig({
  plugins: [],
  define: {
    __BOUNDARY_UPDATE_FEED_URL__: JSON.stringify(process.env.BOUNDARY_UPDATE_FEED_URL ?? ''),
    __BOUNDARY_UPDATE_KEY_REQUIRED__: JSON.stringify(process.env.BOUNDARY_UPDATE_KEY_REQUIRED === '1'),
    __BOUNDARY_CHANNEL_BASE_URL__: JSON.stringify(process.env.BOUNDARY_CHANNEL_BASE_URL ?? ''),
    __BOUNDARY_APP_ID__: JSON.stringify(process.env.BOUNDARY_APP_ID ?? ''),
    __BOUNDARY_APP_NAME__: JSON.stringify(process.env.BOUNDARY_APP_NAME ?? ''),
    __BOUNDARY_INSTANCE__: JSON.stringify(process.env.BOUNDARY_INSTANCE ?? ''),
    __BOUNDARY_SENTRY_DSN__: JSON.stringify(process.env.SENTRY_DSN ?? ''),
  },
  build: {
    lib: {
      entry: 'src/main/index.ts',
      formats: ['es'],
      fileName: 'index'
    },
    rolldownOptions: {
      // The bundle is ESM, so CommonJS dependencies (electron-squirrel-startup, debug) have no
      // `require` for Node built-ins; on the node platform Rolldown makes one with createRequire.
      platform: 'node',
      output: {
        // One file, so src/main/squirrelGate.ts (imported first) runs before any other module.
        // Shared chunks would be imported by index.js and evaluated ahead of its own code.
        codeSplitting: false,
      },
      external: [
        'electron',
        ...mainExternals,
        // Subpath imports such as @sentry/electron/main stay external with their package.
        ...mainExternals.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/`)),
        ...builtinModules,
        ...builtinModules.map((name) => `node:${name}`),
      ],
    },
  },
  optimizeDeps: {
    exclude: ['dockerode', 'ssh2']
  }
});