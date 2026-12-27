import { vi } from 'vitest';

const USER_AGENTS = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
};

/**
 * A fresh copy of a module as a window on that system loads it, for a test of the other system's
 * wording: `product/thisHost.ts` fixes its words when it loads. The file's own imports keep theirs.
 */
export async function loadOn<T>(os: keyof typeof USER_AGENTS, load: () => Promise<T>): Promise<T> {
  const before = window.navigator.userAgent;
  const setUserAgent = (value: string) => Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value });
  vi.resetModules();
  setUserAgent(USER_AGENTS[os]);
  try {
    return await load();
  } finally {
    setUserAgent(before);
    vi.resetModules();
  }
}
