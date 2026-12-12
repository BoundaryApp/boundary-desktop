import { beforeEach, describe, expect, it } from 'vitest';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import { moveFolderProjectsOutOfLibrary } from '../hermesFolderProjectMigration';
import {
  listStoredHermesProjects,
  replaceStoredHermesProjects,
  resetHermesProjectsStoreForTests,
} from '../hermesProjectStore';

function record(partial: Partial<HermesProjectRecord> & Pick<HermesProjectRecord, 'id' | 'slug'>): HermesProjectRecord {
  return {
    name: partial.slug,
    hostPath: `/Users/a/${partial.slug}`,
    containerPath: `/opt/projects/${partial.slug}`,
    kind: 'host-folder',
    hermesProjectId: `fs:/opt/projects/${partial.slug}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

beforeEach(() => resetHermesProjectsStoreForTests());

describe('moveFolderProjectsOutOfLibrary (ADR 0080 §8)', () => {
  it('moves each folder project to its own path and keeps the old one', () => {
    replaceStoredHermesProjects([
      record({ id: 'fs', slug: 'site' }),
      record({ id: 'db', slug: 'blog', hermesProjectId: 'p_aaaaaaaa' }),
    ]);
    expect(moveFolderProjectsOutOfLibrary('darwin')).toBe(true);
    const [site, blog] = listStoredHermesProjects();
    expect(site).toMatchObject({
      containerPath: '/Users/a/site',
      legacyContainerPath: '/opt/projects/site',
      hermesProjectId: null,
    });
    expect(blog).toMatchObject({
      containerPath: '/Users/a/blog',
      legacyContainerPath: '/opt/projects/blog',
      hermesProjectId: 'p_aaaaaaaa',
    });
  });

  it('leaves empty projects, reserved paths and moved projects alone', () => {
    const unchanged = [
      record({ id: 'e', slug: 'notes', kind: 'empty', hostPath: '/Users/a/Data/projects/notes' }),
      record({ id: 'r', slug: 'tmp', hostPath: '/tmp/work' }),
      record({ id: 'm', slug: 'done', containerPath: '/Users/a/done', legacyContainerPath: '/opt/projects/done' }),
    ];
    replaceStoredHermesProjects(unchanged);
    expect(moveFolderProjectsOutOfLibrary('linux')).toBe(true);
    expect(listStoredHermesProjects()).toEqual(unchanged);
  });
});
