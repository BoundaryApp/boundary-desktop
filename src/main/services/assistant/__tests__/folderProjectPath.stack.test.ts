/**
 * Stack contract: a folder project bound at its own path (ADR 0080). Runs only under
 * `bun run test:stack`.
 *
 * The mount: `writeHermesProjectsOverlay` writes the overlay into the test's own stack home,
 * then a throwaway container on the live `hermes-worker`'s image, with that container's mounts
 * plus the overlay's `hermes-worker` lines, runs `pwd` in the project's folder and reads a file
 * there. The live containers are never recreated, so an agent turn in that folder is an in-app
 * check, not this one.
 *
 * The row: on the live gateway, `projects.create` with the folder as primary path, re-pointing it
 * with `projects.add_folder` / `projects.remove_folder`, and `projects.delete` dropping it from
 * `projects.list` even though its folder still exists (Hermes v0.23.2 keeps rows outside the
 * library listed). The row is deleted again after the run.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { HermesGatewaySession } from '../hermes/hermesGatewaySession';
import { folderProjectContainerPath, isLibraryContainerPath, writeHermesProjectsOverlay } from '../hermes/hermesProjectsOverlay';
import { probeStack, skipNote, type StackTarget } from './stackHarness';

const run = promisify(execFile);
const probe = await probeStack();

async function workerContainer(target: StackTarget): Promise<string | null> {
  const { stdout } = await run(target.docker, [
    'ps',
    '--filter',
    'label=com.docker.compose.service=hermes-worker',
    '--filter',
    `label=com.docker.compose.project.working_dir=${target.root}`,
    '--format',
    '{{.Names}}',
  ]);
  return stdout.split('\n').map((line) => line.trim()).find(Boolean) ?? null;
}

async function containerFacts(target: StackTarget, container: string): Promise<{ image: string; user: string }> {
  const { stdout } = await run(target.docker, [
    'inspect',
    '-f',
    '{{json .Config.Image}} {{json .Config.User}} {{json .Config.Env}}',
    container,
  ]);
  const [image, user, env] = stdout.trim().split(' ').map((part) => JSON.parse(part)) as [string, string, string[] | null];
  const vars = new Map((env ?? []).map((line) => [line.split('=')[0], line.split('=')[1]]));
  const uid = vars.get('HERMES_UID');
  const gid = vars.get('HERMES_GID');
  return { image, user: uid && gid ? `${uid}:${gid}` : user };
}

describe.skipIf(!probe.ok)(`folder project at its own path${skipNote(probe)}`, () => {
  const slug = `boundary-test-${randomUUID().slice(0, 8)}`;
  const session = new HermesGatewaySession();
  let folder = '';
  let other = '';
  let containerPath = '';
  let rowId: string | null = null;

  beforeAll(() => {
    // realpath: on macOS os.tmpdir() sits behind the /var symlink, and binds use the real path.
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-folder-project-')));
    other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-folder-other-')));
    fs.writeFileSync(path.join(folder, 'hello.txt'), 'hello from the project folder\n');
    containerPath = folderProjectContainerPath(folder, slug);
  });

  afterAll(async () => {
    if (rowId) await session.deleteProject(rowId).catch((): void => undefined);
    session.dispose();
    for (const dir of [folder, other]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('runs pwd and reads a file at the host path in the worker', async (context) => {
    // A Linux host's /tmp is a path the containers use, so the project keeps its library bind.
    if (isLibraryContainerPath(containerPath)) context.skip();
    if (!probe.ok) throw new Error('unreachable');
    const container = await workerContainer(probe.target);
    if (!container) context.skip();
    const project: HermesProjectRecord = {
      id: 'test',
      name: 'Test',
      slug,
      hostPath: folder,
      containerPath,
      kind: 'host-folder',
      createdAt: '',
      updatedAt: '',
    };
    const overlayPath = await writeHermesProjectsOverlay([project], [], { roots: [], shadows: [], shadowSource: '' });
    const overlay = (load(fs.readFileSync(overlayPath, 'utf8')) as { services: Record<string, { volumes?: string[] }> })
      .services;
    const volumes = overlay['hermes-worker']?.volumes ?? [];
    expect(volumes).toContain(`${folder}:${containerPath}`);

    const { image, user } = await containerFacts(probe.target, container!);
    const { stdout } = await run(probe.target.docker, [
      'run',
      '--rm',
      '--network',
      'none',
      '--volumes-from',
      container!,
      ...(user ? ['--user', user] : []),
      ...volumes.flatMap((line) => ['-v', line]),
      '-w',
      containerPath,
      '--entrypoint',
      'sh',
      image,
      '-c',
      'pwd; cat hello.txt',
    ]);
    expect(stdout.trim().split('\n')).toEqual([folder, 'hello from the project folder']);
  });

  it('creates, re-points, renames and deletes a row outside the library', async () => {
    rowId = await session.createProject({ name: slug, slug, path: folder });
    let listed = await session.listProjects();
    expect(listed.projects.find((row) => row.id === rowId)?.primaryPath).toBe(folder);

    await expect(session.createProject({ name: slug, slug, path: folder })).rejects.toThrow(
      new RegExp(`folder already belongs to project '[^']*' \\(${rowId}\\)`)
    );

    await session.addProjectFolder(rowId, other);
    await session.removeProjectFolder(rowId, folder);
    listed = await session.listProjects();
    expect(listed.projects.find((row) => row.id === rowId)?.primaryPath).toBe(other);

    await session.renameProject(rowId, `${slug} renamed`);
    listed = await session.listProjects();
    expect(listed.projects.find((row) => row.id === rowId)).toMatchObject({ name: `${slug} renamed`, primaryPath: other });

    await session.deleteProject(rowId);
    listed = await session.listProjects();
    expect(listed.projects.some((row) => row.id === rowId)).toBe(false);
    rowId = null;
  });
});
