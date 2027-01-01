import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildFolderServiceYaml,
  codingInstallId,
  ensureFolderContainerDirs,
  folderContainerId,
  folderContainerPaths,
  folderServiceName,
  folderServiceRevision,
  folderUpArgs,
  isFolderContainerId,
  serializeFolderServers,
  writeFolderServers,
  type FolderServer,
  type FolderServiceSpec,
} from '../folderContainers';
import { buildHermesProjectsOverlayYaml } from '../../hermes/hermesProjectsOverlay';
import { resolveContainerFromProgressId } from '../../composeEvents';

const ID = 'a1b2c3d4e5f6';

function spec(partial: Partial<FolderServiceSpec> = {}): FolderServiceSpec {
  return {
    id: ID,
    installId: '0123456789ab',
    root: '/Users/me/site',
    shadows: [],
    shadowSource: '/home-dir/coding/empty-env',
    maskedDataDirs: [],
    maskSource: '/home-dir/coding/empty-dir',
    openCodeConfigFile: '/home-dir/opencode.local.json',
    sessionsDir: `/data/opencode-folders/${ID}`,
    ...partial,
  };
}

interface Mount {
  source: string;
  target: string;
  read_only: boolean;
  bind: { create_host_path: boolean };
}
interface Service {
  volumes: Mount[];
  ports: string[];
  restart: string;
  init: boolean;
  environment: Record<string, string>;
  labels: Record<string, string>;
  working_dir: string;
}

const plain = (text: string) => load(text.replaceAll(/!(override|reset)\b/g, '')) as { services: Record<string, unknown> };

function service(s: FolderServiceSpec): Service {
  return plain(buildFolderServiceYaml(s, 'rev')).services[folderServiceName(s.id)] as Service;
}

describe('folder container ids', () => {
  it('differ by folder and by install, and are stable', () => {
    const id = folderContainerId('/Users/me/site', 'one');
    expect(folderContainerId('/Users/me/site/', 'one')).toBe(id);
    expect(folderContainerId('/Users/me/site2', 'one')).not.toBe(id);
    expect(folderContainerId('/Users/me/site', 'two')).not.toBe(id);
    expect(isFolderContainerId(id)).toBe(true);
    expect(isFolderContainerId('../../etc')).toBe(false);
    expect(codingInstallId('/a')).not.toBe(codingInstallId('/b'));
  });

  it("name a service the start progress doesn't take for the stack's opencode", () => {
    expect(resolveContainerFromProgressId(`boundary-${folderServiceName(ID)}`)).toBeNull();
    expect(resolveContainerFromProgressId(`boundary-assistant-${folderServiceName(ID)}-1`)).toBeNull();
  });
});

describe('buildFolderServiceYaml', () => {
  it('mounts only the one folder of the user, its config and its sessions', () => {
    const { volumes, working_dir } = service(spec());
    expect(volumes.map(({ source, target, read_only }) => [source, target, read_only])).toEqual([
      ['/Users/me/site', '/Users/me/site', false],
      ['/home-dir/opencode.local.json', '/etc/opencode/opencode.json', true],
      [`/data/opencode-folders/${ID}`, '/home/opencode/.local/share/opencode', false],
    ]);
    expect(working_dir).toBe('/Users/me/site');
  });

  it('replaces the inherited mounts, ports, profile, build and dependencies', () => {
    const text = buildFolderServiceYaml(spec(), 'rev');
    for (const line of [
      'volumes: !override',
      'ports: !override',
      'profiles: !override',
      'build: !reset',
      'depends_on: !reset',
    ]) {
      expect(text).toContain(`\n    ${line}`);
    }
  });

  it('hides .env files and stack checkouts, and never has the engine create a missing folder', () => {
    const { volumes } = service(
      spec({
        shadows: ['/Users/me/site/.env'],
        maskedDataDirs: ['/Users/me/site/stack/data', '/Users/me/other/data'],
      })
    );
    expect(volumes).toContainEqual(
      expect.objectContaining({ source: '/home-dir/coding/empty-env', target: '/Users/me/site/.env', read_only: true })
    );
    expect(volumes).toContainEqual(
      expect.objectContaining({ source: '/home-dir/coding/empty-dir', target: '/Users/me/site/stack/data', read_only: true })
    );
    expect(volumes.some(({ target }) => target.includes('other'))).toBe(false);
    expect(volumes.every(({ bind }) => bind.create_host_path === false)).toBe(true);
  });

  it('never restarts by itself, listens on loopback at a port the engine picks, and carries both labels', () => {
    const { restart, ports, labels } = service(spec());
    expect(restart).toBe('no');
    expect(ports).toEqual(['127.0.0.1::4096']);
    expect(labels).toEqual({
      'com.boundary.coding-folder': ID,
      'com.boundary.coding-install': '0123456789ab',
      'com.boundary.coding-revision': 'rev',
    });
  });

  it("takes everything the Boundary overlay sets on opencode's process", () => {
    const overlay = plain(
      fs.readFileSync(path.join(__dirname, '../../../../../../resources/assistant/docker-compose.boundary.yml'), 'utf8')
    ).services.opencode as { environment: string[]; init: boolean };
    const { environment, init } = service(spec());
    expect(init).toBe(overlay.init);
    expect(overlay.environment.length).toBeGreaterThan(0);
    for (const line of overlay.environment) {
      const [name, value] = [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)];
      expect(environment[name]).toBe(value);
    }
  });

  it('keeps a $ in a path from being read as a variable, and holds no password', () => {
    const text = buildFolderServiceYaml(spec({ root: '/Users/me/$HOME "x"' }), 'rev');
    expect(text).toContain(String.raw`"source":"/Users/me/$$HOME \"x\""`);
    expect(text).toContain('OPENCODE_SERVER_PASSWORD: ${BOUNDARY_FOLDER_PASSWORD:?}');
  });

  it('has a new revision when a mount or the OpenCode config changes', () => {
    const before = folderServiceRevision(spec(), '{"model":"a"}');
    expect(folderServiceRevision(spec(), '{"model":"a"}')).toBe(before);
    expect(folderServiceRevision(spec(), '{"model":"b"}')).not.toBe(before);
    expect(folderServiceRevision(spec({ shadows: ['/Users/me/site/.env'] }), '{"model":"a"}')).not.toBe(before);
  });

  it('is started alone, without its dependencies or a build', () => {
    expect(folderUpArgs('/f.yml', ID)).toEqual([
      '-f', '/f.yml', '--profile', 'boundary-coding-folder', 'up', '-d', '--no-deps', '--no-build', `coding-folder-${ID}`,
    ]);
  });
});

describe('servers.json', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-containers-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('gives an address and a password only for a folder that is ready', () => {
    const base: Omit<FolderServer, 'id'> = { root: '/a', password: null, waiting: false, error: null };
    expect(
      JSON.parse(
        serializeFolderServers([
          { ...base, id: 'a', password: 'secret' },
          { ...base, id: 'b', waiting: true },
          { ...base, id: 'c', error: { text: 'It didn’t start.', lease: 'x1' } },
        ])
      )
    ).toEqual({
      version: 1,
      folders: [
        { id: 'a', root: '/a', url: 'http://coding-folder-a:4096', password: 'secret', ready: true },
        { id: 'b', root: '/a', ready: false, waiting: true },
        { id: 'c', root: '/a', ready: false, error: 'It didn’t start.', error_lease: 'x1' },
      ],
    });
  });

  it.skipIf(process.platform === 'win32')('is readable, and leases writable, for a container user but no other account', async () => {
    const paths = folderContainerPaths(home);
    await ensureFolderContainerDirs(paths);
    await writeFolderServers([], paths);
    const mode = (file: string) => fs.statSync(file).mode & 0o777;
    expect(mode(path.dirname(paths.serversDir))).toBe(0o700);
    expect(mode(path.join(paths.serversDir, 'servers.json'))).toBe(0o644);
    expect(mode(paths.leasesDir)).toBe(0o777);
  });
});

describe('the projects overlay with a server per folder', () => {
  const coding = { roots: ['/Users/me/site'], shadows: ['/Users/me/site/.env'], shadowSource: '/empty' };
  const overlay = (folderServers: { serversDir: string; leasesDir: string } | null) =>
    plain(buildHermesProjectsOverlayYaml([], [], coding, null, null, folderServers)).services as Record<
      string,
      { volumes: string[]; environment?: Record<string, string> }
    >;

  it('leaves the granted folders off opencode and gives opencode-mcp the two folders', () => {
    const services = overlay({ serversDir: '/h/servers', leasesDir: '/h/leases' });
    expect(services.opencode).toBeUndefined();
    expect(services['opencode-mcp']).toEqual({
      environment: {
        CODING_SERVERS_FILE: '/coding-folders/servers/servers.json',
        CODING_LEASES_DIR: '/coding-folders/leases',
      },
      volumes: ['/h/servers:/coding-folders/servers:ro', '/h/leases:/coding-folders/leases'],
    });
    expect(services['hermes-worker'].volumes).toContain('/Users/me/site:/Users/me/site');
  });

  it('is unchanged without support', () => {
    const services = overlay(null);
    expect(services.opencode.volumes).toContain('/Users/me/site:/Users/me/site');
    expect(services['opencode-mcp']).toBeUndefined();
  });
});
