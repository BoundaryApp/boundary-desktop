import { describe, expect, it, vi } from 'vitest';
import { testCirclesHost } from './testHost';

describe("Circles' host", () => {
  it('circlesHost throws before configureCircles', async () => {
    vi.resetModules();
    const { circlesHost } = await import('../circlesHost');
    expect(() => circlesHost()).toThrow('Circles host is not configured');
  });

  it('importing the main entry reads no host', async () => {
    vi.resetModules();
    await expect(import('../index')).resolves.toBeDefined();
    const { circlesHost } = await import('../circlesHost');
    expect(() => circlesHost()).toThrow('Circles host is not configured');
  });

  it("circlesSharing is the configured host's sharing", async () => {
    const { circlesSharing, configureCircles } = await import('../circlesHost');
    const host = testCirclesHost();
    configureCircles(host);
    expect(circlesSharing()).toBe(host.sharing);
  });
});
