import { describe, expect, it } from 'vitest';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import {
  hostPathForLibrarySlug,
  isLibraryContainerPath,
  resolveActiveProjectId,
  slugFromLibraryContainerPath,
  syncProjectsFromGateway,
} from '../hermesProjectsMerge';

const DATA_ROOT = '/Users/me/AssistantData';
const NOW = '2026-09-21T12:00:00.000Z';

function stored(
  partial: Partial<HermesProjectRecord> &
    Pick<HermesProjectRecord, 'id' | 'name' | 'slug' | 'kind'>
): HermesProjectRecord {
  return {
    hostPath:
      partial.kind === 'host-folder'
        ? `/Users/me/Documents/${partial.slug}`
        : hostPathForLibrarySlug(DATA_ROOT, partial.slug),
    containerPath: `/opt/projects/${partial.slug}`,
    hermesProjectId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('hermesProjectsMerge', () => {
  it('recognizes library container paths', () => {
    expect(isLibraryContainerPath('/opt/projects/career')).toBe(true);
    expect(isLibraryContainerPath('/opt/projects')).toBe(false);
    expect(isLibraryContainerPath('/opt/projects/a/b')).toBe(false);
    expect(slugFromLibraryContainerPath('/opt/projects/career')).toBe('career');
  });

  it('upserts disk-discovered library projects and preserves Boundary UUID', () => {
    const existing = stored({
      id: 'boundary-uuid-1',
      name: 'Career',
      slug: 'career',
      kind: 'empty',
      hermesProjectId: 'fs:/opt/projects/career',
    });

    const { projects, activeId } = syncProjectsFromGateway({
      stored: [existing],
      previousActiveId: 'boundary-uuid-1',
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: 'p_materialized',
        projects: [
          {
            id: 'p_materialized',
            slug: 'career',
            name: 'Career',
            primaryPath: '/opt/projects/career',
          },
          {
            id: 'fs:/opt/projects/scratch',
            slug: 'scratch',
            name: 'scratch',
            primaryPath: '/opt/projects/scratch',
          },
        ],
      },
    });

    expect(projects).toHaveLength(2);
    const career = projects.find((p) => p.slug === 'career')!;
    expect(career.id).toBe('boundary-uuid-1');
    expect(career.hermesProjectId).toBe('p_materialized');
    expect(career.hostPath).toBe(hostPathForLibrarySlug(DATA_ROOT, 'career'));

    const scratch = projects.find((p) => p.slug === 'scratch')!;
    expect(scratch.kind).toBe('empty');
    expect(scratch.hermesProjectId).toBe('fs:/opt/projects/scratch');
    expect(scratch.hostPath).toBe(hostPathForLibrarySlug(DATA_ROOT, 'scratch'));

    expect(activeId).toBe('boundary-uuid-1');
  });

  it('defaults inference inherit on new gateway rows and preserves existing pins', () => {
    const pinned = stored({
      id: 'boundary-uuid-1',
      name: 'Career',
      slug: 'career',
      kind: 'empty',
      hermesProjectId: 'fs:/opt/projects/career',
      inference: { mode: 'local', modelId: 'qwen3:14b' },
    });

    const { projects } = syncProjectsFromGateway({
      stored: [pinned],
      previousActiveId: 'boundary-uuid-1',
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: 'p_materialized',
        projects: [
          {
            id: 'p_materialized',
            slug: 'career',
            name: 'Career',
            primaryPath: '/opt/projects/career',
          },
          {
            id: 'fs:/opt/projects/scratch',
            slug: 'scratch',
            name: 'scratch',
            primaryPath: '/opt/projects/scratch',
          },
        ],
      },
    });

    const career = projects.find((p) => p.slug === 'career')!;
    expect(career.inference).toEqual({ mode: 'local', modelId: 'qwen3:14b' });
    const scratch = projects.find((p) => p.slug === 'scratch')!;
    expect(scratch.inference).toEqual({ mode: 'inherit' });
  });

  it('drops stale empty library rows absent from gateway', () => {
    const stale = stored({
      id: 'gone',
      name: 'Gone',
      slug: 'gone',
      kind: 'empty',
    });
    const keep = stored({
      id: 'keep',
      name: 'Keep',
      slug: 'keep',
      kind: 'empty',
    });

    const { projects } = syncProjectsFromGateway({
      stored: [stale, keep],
      previousActiveId: 'gone',
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: 'fs:/opt/projects/keep',
        projects: [
          {
            id: 'fs:/opt/projects/keep',
            slug: 'keep',
            name: 'keep',
            primaryPath: '/opt/projects/keep',
          },
        ],
      },
    });

    expect(projects.map((p) => p.slug)).toEqual(['keep']);
    expect(projects[0].id).toBe('keep');
  });

  it('keeps unmatched host-folder rows when gateway is incomplete', () => {
    const host = stored({
      id: 'host-1',
      name: 'External',
      slug: 'external',
      kind: 'host-folder',
      hostPath: '/Users/me/Documents/External',
    });

    const { projects } = syncProjectsFromGateway({
      stored: [host],
      previousActiveId: 'host-1',
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [
          {
            id: 'fs:/opt/projects/lib-only',
            slug: 'lib-only',
            name: 'lib-only',
            primaryPath: '/opt/projects/lib-only',
          },
        ],
      },
    });

    expect(projects.map((p) => p.slug).sort()).toEqual(['external', 'lib-only']);
    const external = projects.find((p) => p.slug === 'external')!;
    expect(external.hostPath).toBe('/Users/me/Documents/External');
    expect(external.kind).toBe('host-folder');
  });

  it('preserves out-of-tree hostPath when gateway lists the same slug', () => {
    const host = stored({
      id: 'host-1',
      name: 'Job',
      slug: 'job-search',
      kind: 'host-folder',
      hostPath: '/Users/me/Documents/Job Search',
      hermesProjectId: 'fs:/opt/projects/job-search',
    });

    const { projects } = syncProjectsFromGateway({
      stored: [host],
      previousActiveId: 'host-1',
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: 'fs:/opt/projects/job-search',
        projects: [
          {
            id: 'fs:/opt/projects/job-search',
            slug: 'job-search',
            name: 'Job Search',
            primaryPath: '/opt/projects/job-search',
          },
        ],
      },
    });

    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe('host-1');
    expect(projects[0].kind).toBe('host-folder');
    expect(projects[0].hostPath).toBe('/Users/me/Documents/Job Search');
    expect(projects[0].name).toBe('Job Search');
  });

  it('maps gateway active_id when previous active is gone', () => {
    const activeId = resolveActiveProjectId({
      previousActiveId: 'missing',
      gatewayActiveId: 'fs:/opt/projects/a',
      projects: [
        stored({
          id: 'a',
          name: 'A',
          slug: 'a',
          kind: 'empty',
          hermesProjectId: 'fs:/opt/projects/a',
        }),
      ],
    });
    expect(activeId).toBe('a');
  });

  it('preserves explicit no-project across gateway sync', () => {
    const activeId = resolveActiveProjectId({
      previousActiveId: null,
      gatewayActiveId: 'fs:/opt/projects/a',
      projects: [
        stored({
          id: 'a',
          name: 'A',
          slug: 'a',
          kind: 'empty',
          hermesProjectId: 'fs:/opt/projects/a',
        }),
      ],
    });
    expect(activeId).toBeNull();
  });

  it('does not fall back to the first project when previous active is gone', () => {
    const activeId = resolveActiveProjectId({
      previousActiveId: 'missing',
      gatewayActiveId: null,
      projects: [
        stored({
          id: 'a',
          name: 'A',
          slug: 'a',
          kind: 'empty',
          hermesProjectId: 'fs:/opt/projects/a',
        }),
      ],
    });
    expect(activeId).toBeNull();
  });

  it('skips archived gateway projects', () => {
    const { projects } = syncProjectsFromGateway({
      stored: [],
      previousActiveId: null,
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [
          {
            id: 'fs:/opt/projects/old',
            slug: 'old',
            name: 'old',
            primaryPath: '/opt/projects/old',
            archived: true,
          },
          {
            id: 'fs:/opt/projects/live',
            slug: 'live',
            name: 'live',
            primaryPath: '/opt/projects/live',
          },
        ],
      },
    });
    expect(projects.map((p) => p.slug)).toEqual(['live']);
  });

  it('keeps each row’s updatedAt when the gateway lists it unchanged (G09-4)', () => {
    const garden = stored({
      id: 'b-garden',
      name: 'Garden',
      slug: 'garden',
      kind: 'host-folder',
      hermesProjectId: 'p_garden',
      updatedAt: '2026-03-01T00:00:00.000Z',
    });
    const notes = stored({
      id: 'b-notes',
      name: 'Notes',
      slug: 'notes',
      kind: 'empty',
      hermesProjectId: 'p_notes',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
    const { projects } = syncProjectsFromGateway({
      stored: [garden, notes],
      previousActiveId: null,
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [
          { id: 'p_notes', slug: 'notes', name: 'Notes', primaryPath: '/opt/projects/notes' },
          { id: 'p_garden', slug: 'garden', name: 'Garden', primaryPath: '/opt/projects/garden' },
        ],
      },
    });
    expect(projects.find((p) => p.id === 'b-garden')?.updatedAt).toBe('2026-03-01T00:00:00.000Z');
    expect(projects.find((p) => p.id === 'b-notes')?.updatedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('stamps updatedAt only when a name, slug or path the user sees changed', () => {
    const notes = stored({
      id: 'b-notes',
      name: 'Notes',
      slug: 'notes',
      kind: 'empty',
      hermesProjectId: 'fs:/opt/projects/notes',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
    const renamed = syncProjectsFromGateway({
      stored: [notes],
      previousActiveId: null,
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [
          { id: 'p_notes', slug: 'notes', name: 'Field notes', primaryPath: '/opt/projects/notes' },
        ],
      },
    });
    expect(renamed.projects[0]).toMatchObject({ name: 'Field notes', updatedAt: NOW });

    // A materialized id alone is not something the user sees.
    const materialized = syncProjectsFromGateway({
      stored: [notes],
      previousActiveId: null,
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [{ id: 'p_notes', slug: 'notes', name: 'Notes', primaryPath: '/opt/projects/notes' }],
      },
    });
    expect(materialized.projects[0]).toMatchObject({
      hermesProjectId: 'p_notes',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
  });
});

describe('the name the user gave a project', () => {
  const merge = (name: string, id = 'p_notes', kind: HermesProjectRecord['kind'] = 'empty') =>
    syncProjectsFromGateway({
      stored: [
        stored({
          id: 'b-notes',
          name: 'Field Notes',
          slug: 'field-notes',
          kind,
          hermesProjectId: 'fs:/opt/projects/field-notes',
        }),
      ],
      previousActiveId: null,
      dataRoot: DATA_ROOT,
      now: NOW,
      gateway: {
        activeId: null,
        projects: [{ id, slug: 'field-notes', name, primaryPath: '/opt/projects/field-notes' }],
      },
    }).projects[0];

  it('stays when Hermes only has the folder’s name for it', () => {
    // Listed before it was ever active, and after set_active made its row (projects_library.py).
    for (const id of ['fs:/opt/projects/field-notes', 'p_notes']) {
      expect(merge('field-notes', id)).toMatchObject({
        name: 'Field Notes',
        hermesProjectId: id,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    expect(merge('field-notes', 'p_notes', 'host-folder').name).toBe('Field Notes');
  });

  it('gives way to a name set in Hermes', () => {
    expect(merge('Garden notes')).toMatchObject({ name: 'Garden notes', updatedAt: NOW });
  });
});

describe('folder projects at their own path (ADR 0080)', () => {
  const own = (partial: Partial<HermesProjectRecord> = {}) =>
    stored({
      id: 'site-id',
      name: 'Site',
      slug: 'site',
      kind: 'host-folder',
      hostPath: '/Users/me/site',
      containerPath: '/Users/me/site',
      hermesProjectId: 'p_aaaaaaaa',
      ...partial,
    });
  const sync = (rows: Array<{ id: string; slug: string; name: string; primaryPath: string | null }>, list: HermesProjectRecord[]) =>
    syncProjectsFromGateway({
      stored: list,
      previousActiveId: null,
      gateway: { projects: rows, activeId: null },
      dataRoot: DATA_ROOT,
      now: NOW,
    }).projects;

  it('keeps the path of a record its row matches by id', () => {
    const [merged] = sync([{ id: 'p_aaaaaaaa', slug: 'site', name: 'Site', primaryPath: '/Users/me/site' }], [own()]);
    expect(merged).toMatchObject({ id: 'site-id', containerPath: '/Users/me/site', hostPath: '/Users/me/site', kind: 'host-folder' });
  });

  it('keeps a moved record when its row still names the library path', () => {
    const merged = sync(
      [{ id: 'p_aaaaaaaa', slug: 'site', name: 'Site', primaryPath: '/opt/projects/site' }],
      [own({ legacyContainerPath: '/opt/projects/site' })]
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ containerPath: '/Users/me/site', kind: 'host-folder', hermesProjectId: 'p_aaaaaaaa' });
  });

  it('neither re-points a moved record nor adds an Empty project for its leftover library row', () => {
    const merged = sync(
      [{ id: 'fs:/opt/projects/site', slug: 'site', name: 'site', primaryPath: '/opt/projects/site' }],
      [own({ legacyContainerPath: '/opt/projects/site' })]
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ containerPath: '/Users/me/site', hermesProjectId: 'p_aaaaaaaa' });
  });

  it('does not match a library row to a record outside the library by slug', () => {
    const merged = sync(
      [{ id: 'fs:/opt/projects/site', slug: 'site', name: 'site', primaryPath: '/opt/projects/site' }],
      [own()]
    );
    expect(merged.find((p) => p.id === 'site-id')).toMatchObject({ containerPath: '/Users/me/site', hermesProjectId: 'p_aaaaaaaa' });
  });

  it('lists a leftover library folder as its own Empty project once no legacy path claims it', () => {
    // After Change folder clears `legacyContainerPath`, a placeholder with files in it is a
    // leftover like one Remove leaves (ADR 0067 §2.4): shown, so its files aren't hidden.
    const merged = sync(
      [{ id: 'fs:/opt/projects/site', slug: 'site', name: 'site', primaryPath: '/opt/projects/site' }],
      [own()]
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((p) => p.id === 'site-id')).toMatchObject({ containerPath: '/Users/me/site' });
    expect(merged.find((p) => p.id !== 'site-id')).toMatchObject({
      kind: 'empty',
      containerPath: '/opt/projects/site',
      hermesProjectId: 'fs:/opt/projects/site',
    });
  });

  it('does not add a row outside the library that no record has', () => {
    expect(sync([{ id: 'p_bbbbbbbb', slug: 'gone', name: 'Gone', primaryPath: '/Users/me/gone' }], [])).toEqual([]);
  });
});
