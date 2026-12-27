import { defineConfig, mergeConfig, type ViteUserConfig } from 'vitest/config';
import { canShareWorker, isPlainLogic, pickTestFiles } from './src/__tests__/unitTestGroups.ts';
import main from './src/main/vitest.main-services.config.ts';
import renderer from './src/renderer/vitest.renderer-unit.config.ts';

const root = import.meta.dirname;

const shared = pickTestFiles(root, main.test?.include ?? [], (_file, source) => canShareWorker(source));
const logic = pickTestFiles(root, renderer.test?.include ?? [], isPlainLogic);

/** `base` running only `files`. Replaces `include`, which mergeConfig would add to. */
const only = (base: ViteUserConfig, files: string[], test: ViteUserConfig['test']): ViteUserConfig => ({
  ...base,
  test: { ...base.test, include: files, ...test },
});
const without = (base: ViteUserConfig, files: string[]) => mergeConfig(base, { test: { exclude: files } });

/**
 * Plain `vitest` runs both unit suites: main-process services (node, Electron mocked) and
 * renderer (happy-dom). Each is split in two. Files that src/__tests__/unitTestGroups.ts finds
 * safe share worker processes, and renderer logic among them runs without a DOM; the rest get a
 * process each. Either suite's own config still runs all of its files in a process each.
 */
export default defineConfig({
  test: {
    projects: [
      only(main, shared, { name: 'main-shared', isolate: false }),
      without(main, shared),
      only(renderer, logic, { name: 'renderer-logic', isolate: false, environment: 'node' }),
      without(renderer, logic),
    ],
  },
});
