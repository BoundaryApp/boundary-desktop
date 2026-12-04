import { describe, expect, it } from 'vitest';
import { foreignWorkspaceLinks } from '../../scripts/workspace-install.mjs';

/** A realpath over a made-up tree: `links` maps a path to its target, anything else is missing. */
function fakeRealpath(links: Record<string, string>) {
  return (path: string) => {
    if (path in links) return links[path];
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };
}

const root = '/repo/.claude/worktrees/w';
const link = `${root}/node_modules/@boundary/circles`;

describe('foreignWorkspaceLinks', () => {
  it('passes a link into this checkout', () => {
    const realpath = fakeRealpath({ [root]: root, [link]: `${root}/packages/circles` });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual([]);
  });

  it('names a package with no link here, which Node would find in the root checkout', () => {
    const realpath = fakeRealpath({ [root]: root });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });

  it('names a link that points into another checkout', () => {
    const realpath = fakeRealpath({ [root]: root, [link]: '/repo/packages/circles' });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });

  it('does not take a sibling folder sharing the prefix for this checkout', () => {
    const realpath = fakeRealpath({ [root]: root, [link]: `${root}-other/packages/circles` });
    expect(foreignWorkspaceLinks(root, realpath)).toEqual(['@boundary/circles']);
  });
});
