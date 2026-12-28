import { describe, expect, it } from 'vitest';
import {
  brokenLinkDependencies,
  foreignWorkspaceLinks,
  sharedNodeModules,
  staleExactDependencies,
  unlinkedWorkspaces,
} from '../../scripts/workspace-install.mjs';

/** A realpath over a made-up tree: `links` maps a path to its target, anything else is missing. */
function fakeRealpath(links: Record<string, string>) {
  return (path: string) => {
    if (path in links) return links[path];
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };
}

const root = '/repo/.claude/worktrees/w';
const link = `${root}/node_modules/@boundary/circles`;
/** This checkout, with its other workspace package linked as it should be. */
const checkout = { [root]: root, [`${root}/node_modules/@boundaryapp/ui`]: `${root}/packages/ui` };

describe('foreignWorkspaceLinks', () => {
  it('passes a link into this checkout', () => {
    const realpath = fakeRealpath({ ...checkout, [link]: `${root}/packages/circles` });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual([]);
  });

  it('names a package with no link here, which Node would find in the root checkout', () => {
    const realpath = fakeRealpath({ ...checkout });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });

  it('names a link that points into another checkout', () => {
    const realpath = fakeRealpath({ ...checkout, [link]: '/repo/packages/circles' });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });

  it('names every package with no link here', () => {
    expect(foreignWorkspaceLinks(root, fakeRealpath({ [root]: root }))).toEqual(['@boundary/circles', '@boundaryapp/ui']);
  });

  it('does not take a sibling folder sharing the prefix for this checkout', () => {
    const realpath = fakeRealpath({ ...checkout, [link]: `${root}-other/packages/circles` });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });
});

describe('brokenLinkDependencies', () => {
  const manifest = JSON.stringify({
    dependencies: { '@scope/linked': 'link:@scope/linked', 'left-pad': '^1.0.0' },
    devDependencies: { 'dev-linked': 'link:dev-linked' },
  });
  const readText = () => manifest;
  const linked = `${root}/node_modules/@scope/linked/package.json`;
  const devLinked = `${root}/node_modules/dev-linked/package.json`;

  it('passes link: dependencies that resolve and ignores registry ones', () => {
    const realpath = fakeRealpath({ [linked]: '/elsewhere/linked/package.json', [devLinked]: '/elsewhere/dev/package.json' });
    expect(brokenLinkDependencies(root, realpath, readText)).toEqual([]);
  });

  it('names a link: dependency whose link points nowhere, as one copied from another checkout does', () => {
    const realpath = fakeRealpath({ [devLinked]: '/elsewhere/dev/package.json' });
    expect(brokenLinkDependencies(root, realpath, readText)).toEqual(['@scope/linked']);
  });
});

describe('sharedNodeModules', () => {
  const lstatOf = (entries: Record<string, boolean>) => (path: string) => {
    if (path in entries) return { isSymbolicLink: () => entries[path] };
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };

  it('is true when node_modules is a symlink to another checkout', () => {
    expect(sharedNodeModules(root, lstatOf({ [`${root}/node_modules`]: true }))).toBe(true);
  });

  it('is false for a folder of its own', () => {
    expect(sharedNodeModules(root, lstatOf({ [`${root}/node_modules`]: false }))).toBe(false);
  });

  it('is false when there is no node_modules', () => {
    expect(sharedNodeModules(root, lstatOf({}))).toBe(false);
  });
});

/** A readText over made-up files; anything else is missing. */
function fakeFiles(files: Record<string, unknown>) {
  return (path: string) => {
    if (path in files) return JSON.stringify(files[path]);
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };
}

describe('unlinkedWorkspaces', () => {
  const files = fakeFiles({
    [`${root}/package.json`]: { workspaces: ['packages/*', 'tools/single'] },
    [`${root}/packages/a/package.json`]: { name: '@scope/a' },
    [`${root}/packages/b/package.json`]: { name: 'b' },
    [`${root}/tools/single/package.json`]: { name: 'single' },
  });
  const listDir = (path: string) => {
    if (path === `${root}/packages`) return ['a', 'b', 'notes'];
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };
  const folders = {
    [`${root}/packages/a`]: `${root}/packages/a`,
    [`${root}/packages/b`]: `${root}/packages/b`,
    [`${root}/tools/single`]: `${root}/tools/single`,
  };

  it('passes when every workspace, from a glob or a plain folder, is linked to its folder here', () => {
    const realpath = fakeRealpath({
      ...folders,
      [`${root}/node_modules/@scope/a`]: `${root}/packages/a`,
      [`${root}/node_modules/b`]: `${root}/packages/b`,
      [`${root}/node_modules/single`]: `${root}/tools/single`,
    });
    expect(unlinkedWorkspaces(root, realpath, files, listDir)).toEqual([]);
  });

  it('names a workspace main added after this install, which has no link', () => {
    const realpath = fakeRealpath({
      ...folders,
      [`${root}/node_modules/@scope/a`]: `${root}/packages/a`,
      [`${root}/node_modules/single`]: `${root}/tools/single`,
    });
    expect(unlinkedWorkspaces(root, realpath, files, listDir)).toEqual(['b']);
  });

  it('names a link that points at another folder', () => {
    const realpath = fakeRealpath({
      ...folders,
      [`${root}/node_modules/@scope/a`]: '/repo/packages/a',
      [`${root}/node_modules/b`]: `${root}/packages/b`,
      [`${root}/node_modules/single`]: `${root}/tools/single`,
    });
    expect(unlinkedWorkspaces(root, realpath, files, listDir)).toEqual(['@scope/a']);
  });

  it('skips folders without a package.json and a glob whose folder is missing', () => {
    const none = fakeFiles({ [`${root}/package.json`]: { workspaces: ['missing/*'] } });
    expect(unlinkedWorkspaces(root, fakeRealpath({}), none, listDir)).toEqual([]);
  });
});

describe('staleExactDependencies', () => {
  const manifest = {
    dependencies: { pinned: '1.66.0', ranged: '^2.0.0', pre: '2.0.0-rc.2' },
    devDependencies: { tool: '6.43.0' },
    optionalDependencies: { optional: '1.0.0' },
  };

  it('passes when every exact pin is installed at its version and ignores ranges and optional ones', () => {
    const files = fakeFiles({
      [`${root}/package.json`]: manifest,
      [`${root}/node_modules/pinned/package.json`]: { version: '1.66.0' },
      [`${root}/node_modules/pre/package.json`]: { version: '2.0.0-rc.2' },
      [`${root}/node_modules/tool/package.json`]: { version: '6.43.0' },
    });
    expect(staleExactDependencies(root, files)).toEqual([]);
  });

  it('names a pin installed at an older version or not at all', () => {
    const files = fakeFiles({
      [`${root}/package.json`]: manifest,
      [`${root}/node_modules/pinned/package.json`]: { version: '1.64.0' },
      [`${root}/node_modules/pre/package.json`]: { version: '2.0.0-rc.2' },
    });
    expect(staleExactDependencies(root, files)).toEqual([
      'pinned (installed 1.64.0, wants 1.66.0)',
      'tool (installed none, wants 6.43.0)',
    ]);
  });
});
