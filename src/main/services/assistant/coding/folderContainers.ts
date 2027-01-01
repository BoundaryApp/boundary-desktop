import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { resolveAssistantStackHome } from '../assistantPaths';
import { stackDataMaskTargets } from './codingGrantRules';
import { stackPathForHost } from '../stackPaths';
import { writeFileAtomic } from '../../../fsAtomic';

/**
 * One disposable OpenCode container per granted folder (ADR 0028 §14): its id, its compose
 * service, and the files `opencode-mcp` finds it through (change request 0071).
 */

/** The compose profile of every folder service. No other compose call names it, so `up` starts none. */
const FOLDER_PROFILE = 'boundary-coding-folder';
/** The folder's id. A container is Boundary's to remove only with this and {@link INSTALL_LABEL}. */
export const FOLDER_LABEL = 'com.boundary.coding-folder';
/** The install that started it, so two copies of Boundary on one computer keep apart. */
export const INSTALL_LABEL = 'com.boundary.coding-install';
/** The revision of the service and the OpenCode config it was started with. */
export const REVISION_LABEL = 'com.boundary.coding-revision';
export const OPENCODE_CONTAINER_PORT = 4096;

function shortHash(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 12);
}

/** This install, by its stack home: builds that share a compose project have their own. */
export function codingInstallId(stackHome = resolveAssistantStackHome()): string {
  return shortHash(path.resolve(stackHome));
}

/** A granted folder's id. The install is part of it, so no two installs use one service name. */
export function folderContainerId(root: string, installId = codingInstallId()): string {
  return shortHash(installId, path.resolve(root));
}

export function isFolderContainerId(value: string): boolean {
  return /^[0-9a-f]{12}$/.test(value);
}

/**
 * The service, and its host name on the stack's network. Not `opencode-<id>`: the start
 * progress reads any name holding `-opencode-` as the stack's own `opencode`.
 */
export function folderServiceName(id: string): string {
  return `coding-folder-${id}`;
}

/** Where the files for folder containers live on the host. */
export interface FolderContainerPaths {
  /** Holds `servers.json`; mounted read-only on `opencode-mcp`. */
  serversDir: string;
  /** Lease files; the one folder `opencode-mcp` can write to. */
  leasesDir: string;
  /** The generated compose files, one per folder. */
  servicesDir: string;
  /** When each folder that still has sessions was last granted. */
  removedFile: string;
}

export function folderContainerPaths(stackHome = resolveAssistantStackHome()): FolderContainerPaths {
  const base = path.join(stackHome, 'coding', 'folders');
  return {
    serversDir: path.join(base, 'servers'),
    leasesDir: path.join(base, 'leases'),
    servicesDir: path.join(base, 'services'),
    removedFile: path.join(base, 'removed.json'),
  };
}

/** Each folder's OpenCode sessions, kept when its container goes. */
export function folderSessionsRoot(dataRoot: string): string {
  return path.join(dataRoot, 'opencode-folders');
}

/**
 * `opencode-mcp` runs as `nobody`, so it can read `servers.json` and write leases only through
 * the modes for others. The parent is the user's alone, which keeps both from other accounts.
 */
export async function ensureFolderContainerDirs(paths = folderContainerPaths()): Promise<void> {
  const base = path.dirname(paths.serversDir);
  for (const [dir, mode] of [
    [base, 0o700],
    [paths.serversDir, 0o755],
    [paths.leasesDir, 0o777],
    [paths.servicesDir, 0o700],
  ] as const) {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.chmod(dir, mode);
  }
}

// --- The compose service ------------------------------------------------------

/**
 * What Boundary's overlay sets on `opencode` and `extends` doesn't carry, since it reads only the
 * stack's own file. A test holds it to resources/assistant/docker-compose.boundary.yml: without
 * the provider limit, an OpenCode that can't read its config uses a hosted model.
 */
const OVERLAY_ENVIRONMENT = { OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["local"]}' };

export interface FolderServiceSpec {
  id: string;
  installId: string;
  /** The granted folder on the host. */
  root: string;
  /** Host paths hidden behind an empty read-only file (ADR 0028 §6). */
  shadows: readonly string[];
  shadowSource: string;
  /** Stack checkouts' `data/` folders, hidden behind an empty read-only folder. */
  maskedDataDirs: readonly string[];
  maskSource: string;
  openCodeConfigFile: string;
  /** This folder's own session folder. */
  sessionsDir: string;
}

/** JSON is YAML. `$` is doubled, since compose would read it as a variable. */
function yaml(value: unknown): string {
  return JSON.stringify(value).replaceAll('$', '$$$$');
}

/** Long form, so a colon can't split it and the engine never creates a folder that is gone. */
function mount(source: string, target: string, readOnly = false) {
  return { type: 'bind', source, target, read_only: readOnly, bind: { create_host_path: false } };
}

function serviceBody(spec: FolderServiceSpec): string {
  const root = stackPathForHost(spec.root);
  const mounts = [
    mount(spec.root, root),
    ...spec.shadows.map((file) => mount(spec.shadowSource, stackPathForHost(file), true)),
    ...stackDataMaskTargets(spec.root, root, spec.maskedDataDirs).map((target) =>
      mount(spec.maskSource, target, true)
    ),
    mount(spec.openCodeConfigFile, '/etc/opencode/opencode.json', true),
    mount(spec.sessionsDir, '/home/opencode/.local/share/opencode'),
  ];
  return `    extends:
      file: ./addons/opencode/compose.yml
      service: opencode
    # The image is the one \`opencode\` runs. \`extends\` resolves its build folder wrongly.
    build: !reset null
    pull_policy: never
    profiles: !override [${yaml(FOLDER_PROFILE)}]
    container_name: ${'${CONTAINER_PREFIX:-}'}${folderServiceName(spec.id)}
    restart: "no"
    init: true
    depends_on: !reset {}
    working_dir: ${yaml(root)}
    ports: !override
      - "127.0.0.1::${OPENCODE_CONTAINER_PORT}"
    environment:
      OPENCODE_SERVER_PASSWORD: ${'${BOUNDARY_FOLDER_PASSWORD:?}'}
      OPENCODE_CONFIG_CONTENT: ${yaml(OVERLAY_ENVIRONMENT.OPENCODE_CONFIG_CONTENT)}
    volumes: !override
${mounts.map((item) => `      - ${yaml(item)}`).join('\n')}
`;
}

/** Changes when the mounts, the service or the OpenCode config do, which makes a container out of date. */
export function folderServiceRevision(spec: FolderServiceSpec, openCodeConfig: string): string {
  return shortHash(serviceBody(spec), openCodeConfig);
}

/**
 * The compose file that adds one folder's service, given after the stack's own files. The service
 * mounts this folder and nothing else of the user's. Its password comes from the environment, so
 * the file holds no secret.
 */
export function buildFolderServiceYaml(spec: FolderServiceSpec, revision: string): string {
  return `# Generated by ${APP_NAME}. Do not edit by hand.
services:
  ${folderServiceName(spec.id)}:
${serviceBody(spec)}    labels:
      ${FOLDER_LABEL}: ${yaml(spec.id)}
      ${INSTALL_LABEL}: ${yaml(spec.installId)}
      ${REVISION_LABEL}: ${yaml(revision)}
`;
}

export async function writeFolderService(
  spec: FolderServiceSpec,
  revision: string,
  paths = folderContainerPaths()
): Promise<string> {
  const file = path.join(paths.servicesDir, `${spec.id}.yml`);
  await writeFileAtomic(file, buildFolderServiceYaml(spec, revision), { mode: 0o600 });
  return file;
}

/** The compose arguments that start one folder's service, after the stack's own `-f` files. */
export function folderUpArgs(file: string, id: string): string[] {
  return ['-f', file, '--profile', FOLDER_PROFILE, 'up', '-d', '--no-deps', '--no-build', folderServiceName(id)];
}

// --- servers.json -------------------------------------------------------------

/** One granted folder as `opencode-mcp` reads it. */
export interface FolderServer {
  id: string;
  root: string;
  /** Set while the container answers. */
  password: string | null;
  /** Queued behind other folders. */
  waiting: boolean;
  /** Why the task that holds this lease can't go on. */
  error: { text: string; lease: string } | null;
}

/** Change request 0071 R1. `url` and `password` are there only for a server that is ready. */
export function serializeFolderServers(servers: readonly FolderServer[]): string {
  const folders = servers.map(({ id, root, password, waiting, error }) => ({
    id,
    root: stackPathForHost(root),
    ...(password === null
      ? { ready: false }
      : { url: `http://${folderServiceName(id)}:${OPENCODE_CONTAINER_PORT}`, password, ready: true }),
    ...(waiting ? { waiting: true } : {}),
    ...(error === null ? {} : { error: error.text, error_lease: error.lease }),
  }));
  return `${JSON.stringify({ version: 1, folders }, null, 2)}\n`;
}

/** Replaced by rename, which `opencode-mcp` follows because the folder is what's mounted. */
export async function writeFolderServers(
  servers: readonly FolderServer[],
  paths = folderContainerPaths()
): Promise<void> {
  await writeFileAtomic(path.join(paths.serversDir, 'servers.json'), serializeFolderServers(servers), { mode: 0o644 });
}
