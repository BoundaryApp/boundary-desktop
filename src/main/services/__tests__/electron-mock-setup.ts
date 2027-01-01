import path from 'path';
import os from 'os';
import { vi } from 'vitest';

const memoryStores: Record<string, Record<string, unknown>> = {};

vi.mock('electron-store', () => ({
  default: vi.fn().mockImplementation(function (options?: { name?: string; defaults?: Record<string, unknown> }) {
    const name = options?.name ?? 'default';
    memoryStores[name] ??= {};
    const data = memoryStores[name];
    // Like electron-store, each new store fills in the defaults the data lacks and keeps the
    // values it holds, so opening a store without defaults first doesn't hide them from later ones.
    for (const [key, value] of Object.entries(options?.defaults ?? {})) {
      if (data[key] === undefined) data[key] = value;
    }
    return {
      get: (key: string) => data[key],
      has: (key: string) => data[key] !== undefined,
      set: (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === 'object') {
          Object.assign(data, key);
          return;
        }
        if (value === undefined) {
          delete data[key];
        } else {
          data[key] = value;
        }
      },
      delete: (key: string) => {
        delete data[key];
      },
      clear: () => {
        for (const key of Object.keys(data)) {
          delete data[key];
        }
        Object.assign(data, options?.defaults ?? {});
      },
      get store() {
        return data;
      },
    };
  }),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') {
        return path.join(os.tmpdir(), 'boundary-desktop-vitest-userdata');
      }
      return path.join(os.tmpdir(), 'boundary-electron-mock', name);
    },
    getAppPath: () => path.join(os.tmpdir(), 'boundary-electron-mock', 'app'),
  },
  BrowserWindow: {
    getAllWindows: (): Electron.BrowserWindow[] => [],
  },
  ipcMain: {
    handle: vi.fn(),
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf-8'),
    decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf-8'), shouldReEncrypt: false }),
  },
}));
