import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

// On Windows host folders appear at /mnt/<drive>/... inside the containers. This stands in for
// that mapping with POSIX paths, so the test checks every bind and mask follows the container
// path rather than the host path, on any platform.
vi.mock('../../stackPaths', () => ({
  stackPathForHost: (hostPath: string) => `/mnt/c${hostPath}`,
}));

const { buildHermesProjectsOverlayYaml } = await import('../hermesProjectsOverlay');

type Overlay = { services: Record<string, { volumes: string[] }> };

describe('buildHermesProjectsOverlayYaml when container paths differ from host paths', () => {
  const source = '/stack/coding/empty-dir';
  const shadowSource = '/stack/coding/empty-file';

  it('binds context and coding roots, .env shadows and data masks at the container path', () => {
    const doc = load(
      buildHermesProjectsOverlayYaml(
        [],
        ['/Users/me/notes'],
        {
          roots: ['/Users/me/code'],
          shadows: ['/Users/me/code/.env'],
          shadowSource,
        },
        { dataDirs: ['/Users/me/code/stack/data', '/Users/me/notes/stack/data'], source }
      )
    ) as Overlay;
    expect(doc.services.opencode.volumes).toEqual([
      '/Users/me/code:/mnt/c/Users/me/code',
      `${shadowSource}:/mnt/c/Users/me/code/.env:ro`,
      `${source}:/mnt/c/Users/me/code/stack/data:ro`,
    ]);
    expect(doc.services['hermes-worker'].volumes).toEqual([
      '/Users/me/notes:/mnt/c/Users/me/notes:ro',
      '/Users/me/code:/mnt/c/Users/me/code',
      `${shadowSource}:/mnt/c/Users/me/code/.env:ro`,
      `${source}:/mnt/c/Users/me/notes/stack/data:ro`,
      `${source}:/mnt/c/Users/me/code/stack/data:ro`,
    ]);
  });
});
