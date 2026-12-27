import { describe, expect, it } from 'vitest';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { ACTUAL_ENTRY, TWENTY_ENTRY, VIKUNJA_ENTRY } from '../addonCatalog';
import { readAddonPort } from '../addonPort';

const env = (contents: string) => createFakeStackFiles({ 'stack:.env': contents });

describe('readAddonPort', () => {
  it("reads each add-on's port key from the stack .env", async () => {
    const files = env('TWENTY_PORT=13000\nACTUAL_PORT=15006\nVIKUNJA_PORT=13456\n');
    expect(await readAddonPort(files, TWENTY_ENTRY.port!)).toBe(13000);
    expect(await readAddonPort(files, ACTUAL_ENTRY.port!)).toBe(15006);
    expect(await readAddonPort(files, VIKUNJA_ENTRY.port!)).toBe(13456);
  });

  it('falls back to the catalog default when the key is missing or not a port number', async () => {
    expect(await readAddonPort(createFakeStackFiles(), TWENTY_ENTRY.port!)).toBe(3000);
    for (const value of ['70000', '0', 'x', '3000.5', '']) {
      expect(await readAddonPort(env(`ACTUAL_PORT=${value}\n`), ACTUAL_ENTRY.port!)).toBe(5006);
    }
  });
});
