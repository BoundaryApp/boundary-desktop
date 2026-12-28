// @own-worker: loads the network entry, which starts once per process.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { networkProcessHarness } from './networkProcessHarness';

/**
 * The real network entry under Node, with a fake parent port standing in for main and no DHT
 * bootstrap nodes, so nothing leaves the machine. It loads the same native addons the packaged
 * app does, from node_modules.
 */

const { posted, send, postedType, load, restore } = networkProcessHarness();

describe('circles network process', () => {
  let storageDir = '';

  beforeAll(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'circles-network-'));
    await load();
  });

  afterAll(async () => {
    // The process exits on the tick after it posts `stopped`; let that run against the stand-in.
    await restore();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('answers a shared-model request with an error while Circles aren’t running', async () => {
    send({
      type: 'shared-request',
      id: 9,
      key: 'c'.repeat(64),
      provider: 'a'.repeat(64),
      request: { method: 'POST', path: '/v1/chat/completions' },
    });
    await postedType('shared-end');
    expect(posted.find((m) => m.type === 'shared-end')).toEqual({ type: 'shared-end', id: 9, error: 'Circles are not running.' });
    expect(posted.find((m) => m.type === 'shared-head')).toBeUndefined();
  });

  it('starts Circles with every native addon ADR 0032 names', async () => {
    send({
      type: 'circles-start',
      storageDir,
      identitySeed: 'a'.repeat(64),
      deviceSeed: 'b'.repeat(64),
      name: 'Ada',
      circles: [],
      bootstrap: [],
    });
    await postedType('circles-ready', 'start-failed');

    expect(posted.find((m) => m.type === 'start-failed')).toBeUndefined();
    // require-addon loads each addon through `require`, so a loaded one is in the module cache.
    const loaded = Object.keys(createRequire(import.meta.url).cache)
      .filter((file) => file.endsWith('.node'))
      .map((file) => path.basename(file, '.node'));
    expect(loaded).toEqual(expect.arrayContaining(['sodium-native', 'udx-native', 'rocksdb-native']));
  });

  it('closes Circles on stop', async () => {
    send({ type: 'stop' });
    await postedType('stopped');

    expect(posted.find((m) => m.type === 'log' && m.message === 'close failed')).toBeUndefined();
    expect(posted.at(-1)).toEqual({ type: 'stopped' });
  });
});
