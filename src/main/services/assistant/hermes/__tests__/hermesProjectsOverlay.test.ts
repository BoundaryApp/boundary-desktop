import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  buildHermesProjectsOverlayYaml,
  containerPathForSlug,
  ensureProjectMountPoints,
  folderProjectContainerPath,
  rewriteHermesProjectsOverlay,
  isLibraryContainerPath,
  slugifyProjectName,
  uniqueProjectSlug,
} from '../hermesProjectsOverlay';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import { localStackFiles } from '../../../stackHost/localStackHost';
import { mapUsageSnapshot } from '../hermesUsageMap';

function project(
  partial: Partial<HermesProjectRecord> & Pick<HermesProjectRecord, 'id' | 'name' | 'slug'>
): HermesProjectRecord {
  return {
    hostPath: `/Users/me/${partial.slug}`,
    containerPath: containerPathForSlug(partial.slug),
    kind: 'host-folder',
    hermesProjectId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('folderProjectContainerPath (ADR 0080 §1)', () => {
  it('binds a folder project at its own path', () => {
    expect(folderProjectContainerPath('/Users/a/site', 'site', 'darwin')).toBe('/Users/a/site');
    expect(folderProjectContainerPath('/home/a/x', 'x', 'linux')).toBe('/home/a/x');
    expect(folderProjectContainerPath('C:\\Users\\a\\site', 'site', 'win32')).toBe('/mnt/c/Users/a/site');
  });

  it('keeps the library path for a path the containers already use', () => {
    for (const p of ['/opt/work', '/tmp/x', '/var/www', '/usr/src/app', '/data/x', '/app', '/bootstrap/x', '/root/x', '/'])
      expect(folderProjectContainerPath(p, 'x', 'linux')).toBe('/opt/projects/x');
    expect(folderProjectContainerPath('/optional/x', 'x', 'linux')).toBe('/optional/x');
  });

  it("keeps the library path for the container users' homes and a folder that holds one", () => {
    for (const p of ['/home/hermes', '/home/hermes/site', '/home/hermeswebui', '/home/hermeswebui/x', '/home', '/home/'])
      expect(folderProjectContainerPath(p, 'x', 'linux')).toBe('/opt/projects/x');
    expect(folderProjectContainerPath('/home/hermes-site', 'x', 'linux')).toBe('/home/hermes-site');
    expect(folderProjectContainerPath('/home/a/x', 'x', 'linux')).toBe('/home/a/x');
  });

  it('isLibraryContainerPath is true only for one folder under /opt/projects', () => {
    expect(isLibraryContainerPath('/opt/projects/x')).toBe(true);
    expect(isLibraryContainerPath('/opt/projects/x/y')).toBe(false);
    expect(isLibraryContainerPath('/opt/projects/..')).toBe(false);
    expect(isLibraryContainerPath('/Users/a/x')).toBe(false);
  });
});

describe('hermesProjectsOverlay', () => {
  it('slugifies project names', () => {
    expect(slugifyProjectName('Job Search')).toBe('job-search');
    expect(slugifyProjectName('  Notes!!  ')).toBe('notes');
  });

  it('ensures unique slugs', () => {
    const existing = [project({ id: '1', name: 'Job', slug: 'job-search' })];
    expect(uniqueProjectSlug('Job Search', existing)).toBe('job-search-2');
  });

  it('adds host-folder binds only, merging into the other mounts by container path', () => {
    const yaml = buildHermesProjectsOverlayYaml([
      project({
        id: '1',
        name: 'Job Search',
        slug: 'job-search',
        hostPath: '/Users/me/Documents/Job Search',
      }),
      project({
        id: '2',
        name: 'Scratch',
        slug: 'scratch',
        kind: 'empty',
        hostPath: '/tmp/data/projects/scratch',
      }),
    ]);
    expect(yaml).toContain('"/Users/me/Documents/Job Search:/opt/projects/job-search"');
    expect(yaml).not.toContain('/tmp/data/projects/scratch');
    expect(yaml).toContain('hermes-webui:');
    // No restated base list: upstream's patch and data mounts stay in charge.
    expect(yaml).not.toContain('!override');
    expect(yaml).not.toContain('/opt/data');
    expect(yaml).not.toContain('BOUNDARY_HERMES_PATCHES_DIR');
  });

  const jobSearch = () =>
    project({
      id: '1',
      name: 'Job Search',
      slug: 'job-search',
      hostPath: '/Users/me/Documents/Job Search',
    });
  type Overlay = { services: Record<string, { volumes: string[] }> };

  it('with the ssh worker, gives it the writable binds and context roots', () => {
    const doc = load(
      buildHermesProjectsOverlayYaml([jobSearch()], ['/Users/ada/My Notes'])
    ) as Overlay;
    expect(doc.services['hermes-worker'].volumes).toEqual([
      '/Users/me/Documents/Job Search:/opt/projects/job-search',
      '/Users/ada/My Notes:/Users/ada/My Notes:ro',
    ]);
    // hermes reads project folders in-process for projects.list / projects.tree only.
    expect(doc.services.hermes.volumes).toEqual([
      '/Users/me/Documents/Job Search:/opt/projects/job-search:ro',
    ]);
    expect(doc.services['hermes-webui'].volumes).toEqual([
      '/Users/me/Documents/Job Search:/opt/projects/job-search',
    ]);
  });

  it('drops a context root bind at a project path, keeping the read-write one (ADR 0080 §5)', () => {
    const own = jobSearch();
    own.containerPath = own.hostPath;
    const doc = load(buildHermesProjectsOverlayYaml([own], [own.hostPath])) as Overlay;
    expect(doc.services['hermes-worker'].volumes).toEqual([
      '/Users/me/Documents/Job Search:/Users/me/Documents/Job Search',
    ]);
  });

  it('makes no placeholder for a project outside the library', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-'));
    const own = jobSearch();
    own.containerPath = own.hostPath;
    await ensureProjectMountPoints([own], localStackFiles({ stackRoot: root, userContentRoot: () => root }));
    expect(fs.existsSync(path.join(root, 'projects'))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes an empty services map with nothing to bind', () => {
    expect(load(buildHermesProjectsOverlayYaml([]))).toEqual({ services: {} });
  });

  it('creates mount points under data/projects for host-folder projects only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-'));
    const dir = path.join(root, 'projects');
    await ensureProjectMountPoints(
      [
        jobSearch(),
        project({ id: '2', name: 'Scratch', slug: 'scratch', kind: 'empty' }),
        project({ id: '3', name: 'Odd', slug: 'odd', containerPath: '/opt/projects/../escape' }),
      ],
      localStackFiles({ stackRoot: root, userContentRoot: () => root })
    );
    expect(fs.readdirSync(dir)).toEqual(['job-search']);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is a valid empty overlay with no host-folder projects', () => {
    const yaml = buildHermesProjectsOverlayYaml([]);
    expect(yaml).toContain('services: {}');
    expect(yaml).not.toContain('volumes:');
  });

  it('adds identity :ro extra binds on hermes only and omits home and root', () => {
    const yaml = buildHermesProjectsOverlayYaml(
      [
        project({
          id: '1',
          name: 'Job Search',
          slug: 'job-search',
          hostPath: '/Users/me/Documents/Job Search',
        }),
      ],
      ['/Users/ada/Notes/this-project', '/', os.homedir()]
    );
    expect(yaml).toContain(
      '"/Users/ada/Notes/this-project:/Users/ada/Notes/this-project:ro"'
    );
    expect(yaml).not.toMatch(
      /hermes-webui:[\s\S]*\/Users\/ada\/Notes\/this-project/
    );
    expect(yaml).not.toContain('"/Users/ada/Notes/this-project":/opt/projects');
    expect(yaml).toContain('"/Users/me/Documents/Job Search:/opt/projects/job-search"');
    expect(yaml).not.toContain(`"${os.homedir()}":${os.homedir()}:ro`);
    expect(yaml).not.toContain('"/":/:ro');
  });

  it('quotes identity binds when the extra path has spaces', () => {
    const yaml = buildHermesProjectsOverlayYaml(
      [],
      ['/Users/you/Documents/Work/Acme/Acme Notes']
    );
    expect(yaml).toContain(
      '"/Users/you/Documents/Work/Acme/Acme Notes:/Users/you/Documents/Work/Acme/Acme Notes:ro"'
    );
    expect(yaml).not.toContain(
      '"/Users/you/Documents/Work/Acme/Acme Notes":/Users/you/Documents/Work/Acme/Acme Notes:ro'
    );
  });

  it('keeps extra binds when rewriting from host-folder projects alone', () => {
    const extras = ['/Users/ada/Notes/this-project'];
    const first = buildHermesProjectsOverlayYaml(
      [
        project({
          id: '1',
          name: 'Job Search',
          slug: 'job-search',
          hostPath: '/Users/me/Documents/Job Search',
        }),
      ],
      extras
    );
    const rewritten = buildHermesProjectsOverlayYaml(
      [
        project({
          id: '1',
          name: 'Job Search',
          slug: 'job-search',
          hostPath: '/Users/me/Documents/Job Search',
        }),
      ],
      extras
    );
    expect(rewritten).toContain(
      '"/Users/ada/Notes/this-project:/Users/ada/Notes/this-project:ro"'
    );
    expect(rewritten).toContain('"/Users/me/Documents/Job Search:/opt/projects/job-search"');
    expect(first).toContain(
      '"/Users/ada/Notes/this-project:/Users/ada/Notes/this-project:ro"'
    );
  });

  describe('coding mounts (ADR 0028)', () => {
    const coding = {
      roots: ['/Users/me/Code/design tokens', '/Users/me/Documents/Job Search'],
      shadows: ['/Users/me/Code/design tokens/.env'],
      shadowSource: '/Users/me/Library/Application Support/Boundary/assistant-stack/coding/empty-env',
    };
    const expected = [
      '/Users/me/Code/design tokens:/Users/me/Code/design tokens',
      '/Users/me/Documents/Job Search:/Users/me/Documents/Job Search',
      '/Users/me/Library/Application Support/Boundary/assistant-stack/coding/empty-env:/Users/me/Code/design tokens/.env:ro',
    ];

    it('with the ssh worker, binds coding roots read-write on opencode and the worker only', () => {
      const doc = load(
        buildHermesProjectsOverlayYaml([jobSearch()], [], coding)
      ) as Overlay;
      expect(doc.services.opencode.volumes).toEqual(expected);
      expect(doc.services['hermes-worker'].volumes).toEqual([
        '/Users/me/Documents/Job Search:/opt/projects/job-search',
        ...expected,
      ]);
      // A granted project folder keeps its /opt/projects bind and gains its host path.
      expect(doc.services.hermes.volumes).toEqual([
        '/Users/me/Documents/Job Search:/opt/projects/job-search:ro',
      ]);
      expect(doc.services['hermes-webui'].volumes).toEqual([
        '/Users/me/Documents/Job Search:/opt/projects/job-search',
      ]);
    });

    it('gives a project at its own path that is also a coding root one read-write bind (ADR 0080 §5)', () => {
      const own = jobSearch();
      own.containerPath = own.hostPath;
      const doc = load(buildHermesProjectsOverlayYaml([own], [], coding)) as Overlay;
      // The project's bind keeps its place at the front.
      expect(doc.services['hermes-worker'].volumes).toEqual([expected[1], expected[0], expected[2]]);
      expect(doc.services.hermes.volumes).toEqual([
        '/Users/me/Documents/Job Search:/Users/me/Documents/Job Search:ro',
      ]);
      expect(doc.services['hermes-webui'].volumes).toEqual([
        '/Users/me/Documents/Job Search:/Users/me/Documents/Job Search',
      ]);
    });

    it('keeps a project folder’s .env visible to the agent in the worker, as before the move', () => {
      const own = jobSearch();
      own.containerPath = own.hostPath;
      const env = '/Users/me/Documents/Job Search/.env';
      const withEnv = { ...coding, shadows: [...coding.shadows, env] };
      const doc = load(buildHermesProjectsOverlayYaml([own], [], withEnv)) as Overlay;
      expect(doc.services['hermes-worker'].volumes.some((line) => line.endsWith(`:${env}:ro`))).toBe(false);
      expect(doc.services.opencode.volumes.some((line) => line.endsWith(`:${env}:ro`))).toBe(true);
    });

    describe('stack checkout data masks (CR 0040 stack reply)', () => {
      const source = '/Users/me/Library/Application Support/Boundary/assistant-stack/coding/empty-dir';
      const masks = {
        dataDirs: ['/Users/me/Code/design tokens/stack/data', '/Users/me/Documents/Job Search/data'],
        source,
      };
      const mask = (target: string) => `${source}:${target}:ro`;

      it('hides each checkout data/ at the path every service sees it', () => {
        const doc = load(
          buildHermesProjectsOverlayYaml(
            [jobSearch()],
            ['/Users/me/Code/design tokens/stack'],
            coding,
            masks
          )
        ) as Overlay;
        expect(doc.services.hermes.volumes).toEqual([
          '/Users/me/Documents/Job Search:/opt/projects/job-search:ro',
          mask('/opt/projects/job-search/data'),
        ]);
        expect(doc.services['hermes-webui'].volumes).toEqual([
          '/Users/me/Documents/Job Search:/opt/projects/job-search',
          mask('/opt/projects/job-search/data'),
        ]);
        expect(doc.services.opencode.volumes).toEqual([
          ...expected,
          mask('/Users/me/Code/design tokens/stack/data'),
          mask('/Users/me/Documents/Job Search/data'),
        ]);
        // The context root and the coding root show the same checkout: one mask, not two.
        expect(doc.services['hermes-worker'].volumes).toEqual([
          '/Users/me/Documents/Job Search:/opt/projects/job-search',
          '/Users/me/Code/design tokens/stack:/Users/me/Code/design tokens/stack:ro',
          ...expected,
          mask('/opt/projects/job-search/data'),
          mask('/Users/me/Code/design tokens/stack/data'),
          mask('/Users/me/Documents/Job Search/data'),
        ]);
      });

      it('masks a checkout under a read-only context root', () => {
        const doc = load(
          buildHermesProjectsOverlayYaml([], ['/Users/me/Code/design tokens'], null, masks)
        ) as Overlay;
        expect(doc.services['hermes-worker'].volumes).toEqual([
          '/Users/me/Code/design tokens:/Users/me/Code/design tokens:ro',
          mask('/Users/me/Code/design tokens/stack/data'),
        ]);
      });

      it('adds nothing when no mounted folder holds a checkout', () => {
        const doc = load(
          buildHermesProjectsOverlayYaml([jobSearch()], [], null, { dataDirs: [], source })
        ) as Overlay;
        expect(doc.services.hermes.volumes).toEqual([
          '/Users/me/Documents/Job Search:/opt/projects/job-search:ro',
        ]);
      });
    });

    it('adds no opencode block without grants', () => {
      const doc = load(
        buildHermesProjectsOverlayYaml([jobSearch()], [], {
          roots: [],
          shadows: [],
          shadowSource: '/x',
        })
      ) as Overlay;
      expect(doc.services.opencode).toBeUndefined();
    });
  });
});

describe('mapUsageSnapshot', () => {
  it('maps context fields and leaves percent null when max missing', () => {
    const snap = mapUsageSnapshot({
      context_used: 100,
      avg_tps: 12.5,
      prompt: 80,
      completion: 20,
    });
    expect(snap.contextUsed).toBe(100);
    expect(snap.contextMax).toBeNull();
    expect(snap.contextPercent).toBeNull();
    expect(snap.avgTps).toBe(12.5);
  });

  it('preserves context_max and percent when present', () => {
    const snap = mapUsageSnapshot({
      context_used: 18823,
      context_max: 32000,
      context_percent: 58.8,
      context_estimated: true,
    });
    expect(snap.contextMax).toBe(32000);
    expect(snap.contextPercent).toBe(58.8);
    expect(snap.contextEstimated).toBe(true);
  });
});

describe('rewriteHermesProjectsOverlay (ADR 0080 §8)', () => {
  it('says whether the overlay on disk changed, so a running stack gets recreated', async () => {
    const own = project({ id: 'm', name: 'Moved', slug: 'moved', hostPath: '/Users/me/moved' });
    await rewriteHermesProjectsOverlay([own]);
    expect(await rewriteHermesProjectsOverlay([own])).toEqual({ changed: false });
    expect(await rewriteHermesProjectsOverlay([{ ...own, containerPath: own.hostPath }])).toEqual({ changed: true });
  });
});

describe('integration keys folder (ADR 0082 §4)', () => {
  const keysDir = '/Users/me/Library/Application Support/Boundary/assistant-stack/integration-keys';

  it('mounts the keys folder read-only on hermes-worker only', () => {
    const doc = load(buildHermesProjectsOverlayYaml([], [], null, null, keysDir)) as {
      services: Record<string, { volumes: string[] }>;
    };
    expect(doc.services['hermes-worker'].volumes).toEqual([`${keysDir}:/opt/boundary/keys:ro`]);
    expect(Object.keys(doc.services)).toEqual(['hermes-worker']);
  });

  it('adds nothing without a keys folder', () => {
    expect(buildHermesProjectsOverlayYaml([], [], null, null)).toContain('services: {}');
  });
});
