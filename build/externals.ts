/**
 * Packages the Vite builds leave external, besides Electron and Node built-ins. Each config
 * imports its list, and forge.config.ts copies every package named here (with its dependency
 * tree) into the packaged app, because Forge's Vite plugin copies no node_modules. A package
 * missing from a list breaks the packaged app only at launch.
 */

/** The main-process bundle (vite.main.config.ts). */
export const mainExternals = [
  'better-sqlite3',
  'dockerode',
  'ssh2',
  // Prem's attestation verifier; loads reticle_bg.wasm from its own folder.
  '@premai/reticle',
  // Privatemode's client; loads dist/wasm.js and privatemode.wasm from its own folder by path.
  'privatemode-ai',
  // Crash reports; its preload injection resolves preload/default.js from its own folder.
  '@sentry/electron',
];

/**
 * The Circles network process (vite.circlesNetwork.config.ts). The Holepunch modules stay
 * external because require-addon finds each native addon's prebuild beside its package.
 */
export const circlesNetworkExternals = [
  'autobase',
  'blind-pairing',
  'compact-encoding',
  'corestore',
  'hyperbee',
  'hyperdht',
  'hypercore-crypto',
  'hyperswarm',
  'protomux',
  'z32',
];
