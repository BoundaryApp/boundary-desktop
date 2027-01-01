/**
 * Stack contract: the image key behind each add-on Boundary shows a version for
 * (`ADDON_IMAGES`). Runs only under `bun run test:stack`.
 *
 * Read-only: `docker compose config` renders a temp copy of the pinned tag. Needs the stack's git
 * checkout and the `docker` CLI, not a running stack. Not covered: what a running container uses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import { ADDON_IDS } from '../../../../shared/types/addons';
import { UPDATABLE_ADDONS, type UpdatableAddonId } from '../../../../shared/types/addonUpdates';
import { ADDON_IMAGES, defaultImageRef, installedAddonVersion, parseImageRef, versionOfTag } from '../../addons/addonImages';
import { localStackFiles } from '../../stackHost/localStackHost';
import { pinnedStackCheckout, renderPinnedStack, writePinnedStackTree, type RenderedService } from './pinnedStackTree';

const checkout = pinnedStackCheckout();

/** Services on an add-on's image that run once and exit, so an update doesn't recreate them. */
const ONE_SHOTS: Partial<Record<UpdatableAddonId, string[]>> = { n8n: ['n8n-import'] };

const imageFor = (id: UpdatableAddonId) => `example.test/${id}:9.9.9`;

describe.skipIf(!checkout)(
  `add-on images at ${SOVEREIGN_AGENT_STACK_VERSION}${checkout ? '' : ' (skipped: no such tag in the stack checkout)'}`,
  () => {
    let tree = '';
    let services: Record<string, RenderedService> = {};
    const files = () => localStackFiles({ stackRoot: tree, userContentRoot: () => path.join(tree, 'data') });

    beforeAll(async () => {
      tree = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-addon-images-'));
      writePinnedStackTree(checkout!, tree);
      services = await renderPinnedStack(tree, {
        COMPOSE_PROFILES: '*',
        ...Object.fromEntries(UPDATABLE_ADDONS.map((id) => [ADDON_IMAGES[id].key, imageFor(id)])),
      });
    });

    afterAll(() => {
      if (tree) fs.rmSync(tree, { recursive: true, force: true });
    });

    it.each([...UPDATABLE_ADDONS])('has a default for %s whose tag is a version', async (id) => {
      const ref = parseImageRef((await defaultImageRef(files(), id)) ?? '');
      expect(ref?.tag).toBeTruthy();
      expect(versionOfTag(ref!.tag!)).not.toBeNull();
    });

    it.each([...UPDATABLE_ADDONS])('moves exactly the listed services with %s’s key', (id) => {
      const moved = Object.keys(services).filter((name) => services[name].image === imageFor(id));
      expect(moved.sort()).toEqual([...ADDON_IMAGES[id].services, ...(ONE_SHOTS[id] ?? [])].sort());
      for (const name of ADDON_IMAGES[id].restartAfter) expect(services[name]).toBeDefined();
    });

    it.each([...ADDON_IDS])('names a version for %s', async (id) => {
      expect(await installedAddonVersion(files(), id)).toMatch(/^\d+(\.\d+)+$/);
    });
  }
);
