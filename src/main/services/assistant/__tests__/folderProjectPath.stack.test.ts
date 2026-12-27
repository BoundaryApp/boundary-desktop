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
 *
 * The write root (CR 0056 R3): `HERMES_EXTRA_WRITE_ROOTS` goes through the pinned tag's `env.sh`
 * into a temp copy of its tree, `docker compose config` renders it, and Hermes's own write check in
 * the pinned image reads the result. Needs the stack's git checkout and Docker, not a running
 * stack. An agent's `write_file` in the folder is an in-app check.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { localRunScript } from '../../stackHost/localScript';
import { localStackFiles } from '../../stackHost/localStackHost';
import { persistFolderStackEnv } from '../coding/codingMounts';
import { HermesGatewaySession } from '../hermes/hermesGatewaySession';
import { folderProjectContainerPath, isLibraryContainerPath, writeHermesProjectsOverlay } from '../hermes/hermesProjectsOverlay';
import { resetHermesProjectsStoreForTests, upsertStoredHermesProject } from '../hermes/hermesProjectStore';
import { projectEnvVia } from '../projectEnv';
import { upsertEnvLines } from '../stackEnv';
import { defaultStackRoot, probeStack, skipNote, type StackTarget } from './stackHarness';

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

const checkout = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
const hasTag = (() => {
  try {
    execFileSync('git', ['-C', checkout!, 'rev-parse', '--verify', `${SOVEREIGN_AGENT_STACK_VERSION}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

type RenderedService = { image?: string; environment?: Record<string, string | null> };

describe.skipIf(!hasTag)(
  `folder projects as write roots at ${SOVEREIGN_AGENT_STACK_VERSION}${hasTag ? '' : ' (skipped: no such tag in the stack checkout)'}`,
  () => {
    const docker = process.env.BOUNDARY_STACK_DOCKER?.trim() || 'docker';
    // An apostrophe and a space: the value has to survive `.env` quoting too.
    const folder = "/Users/sam/Sam's Notes";
    let tree = '';
    let services: Record<string, RenderedService> = {};

    beforeAll(async () => {
      tree = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-write-roots-'));
      execFileSync('bash', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'archive', checkout!, SOVEREIGN_AGENT_STACK_VERSION, tree]);
      // Made-up values for what compose requires, as the stack's scripts/ci-stub-env.sh sets them.
      const required = ['NEO4J_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'LIGHTRAG_API_KEY', 'N8N_ENCRYPTION_KEY', 'N8N_USER_MANAGEMENT_JWT_SECRET', 'HERMES_DASHBOARD_PASSWORD', 'HERMES_DASHBOARD_AUTH_SECRET', 'SEARXNG_SECRET', 'LLM_PROXY_ADMIN_TOKEN'];
      fs.writeFileSync(
        path.join(tree, '.env'),
        upsertEnvLines(fs.readFileSync(path.join(tree, '.env.example'), 'utf8'), {
          ...Object.fromEntries(required.map((key) => [key, 'test-value'])),
          OPENCODE_WORKSPACE_HOST: '/Users/sam/workspace',
        })
      );
      for (const name of ['api-server', 'browser']) {
        fs.copyFileSync(path.join(tree, `compose/hermes/${name}.env.example`), path.join(tree, `compose/hermes/${name}.env`));
      }

      resetHermesProjectsStoreForTests();
      upsertStoredHermesProject({ id: 'p1', name: 'Notes', slug: 'notes', hostPath: folder, containerPath: folder, kind: 'host-folder', createdAt: '', updatedAt: '' });
      await persistFolderStackEnv(
        projectEnvVia(
          { runScript: localRunScript(tree), scriptEnv: async () => ({ PATH: process.env.PATH }) },
          localStackFiles({ stackRoot: tree, userContentRoot: () => path.join(tree, 'data') })
        )
      );
      const { stdout } = await run(docker, ['compose', '-f', 'docker-compose.yml', 'config', '--format', 'json'], {
        cwd: tree,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_PROFILES: 'core,coding', ASSISTANT_DATA_ROOT: './data' },
        maxBuffer: 32 * 1024 * 1024,
      });
      services = (JSON.parse(stdout) as { services: Record<string, RenderedService> }).services;
    });

    afterAll(() => {
      resetHermesProjectsStoreForTests();
      if (tree) fs.rmSync(tree, { recursive: true, force: true });
    });

    it('puts the folder on HERMES_WRITE_SAFE_ROOT and in no other setting', () => {
      const safeRoots = services.hermes.environment?.HERMES_WRITE_SAFE_ROOT?.split(':') ?? [];
      expect(safeRoots).toContain(folder);
      expect(safeRoots).toContain('/opt/projects');
      expect(services['opencode-mcp']).toBeDefined();
      const named = Object.entries(services).flatMap(([service, { environment }]) =>
        Object.entries(environment ?? {})
          .filter(([, value]) => value?.includes(folder))
          .map(([key]) => `${service} ${key}`)
      );
      expect(named).toEqual(['hermes HERMES_WRITE_SAFE_ROOT']);
    });

    it('passes Hermes’s own write check in the folder, and not beside it', async (context) => {
      const image = services.hermes.image!;
      const local = await run(docker, ['image', 'inspect', image]).then(() => true, () => false);
      if (!local) context.skip();
      const check = [
        'import json, sys',
        'from agent.file_safety import get_write_denied_error',
        'print(json.dumps([get_write_denied_error(p) for p in sys.argv[1:]]))',
      ].join('\n');
      const { stdout } = await run(docker, [
        'run', '--rm', '--pull', 'never', '--network', 'none', '-w', '/opt/hermes',
        '-e', `HERMES_WRITE_SAFE_ROOT=${services.hermes.environment!.HERMES_WRITE_SAFE_ROOT}`,
        '--entrypoint', '/opt/hermes/.venv/bin/python', image,
        '-c', check, `${folder}/new.md`, '/Users/sam/Other/new.md',
      ]);
      const [inside, beside] = JSON.parse(stdout.trim().split('\n').at(-1)!) as Array<string | null>;
      expect(inside).toBeNull();
      expect(beside).toContain('outside HERMES_WRITE_SAFE_ROOT');
    });
  }
);
